"""translate-pdf.py - browser-side PDF reading and document building for the Translate PDF tool.

Runs inside the Web Worker started by py-tool.js (Pyodide + pypdfium2 + python-docx).
Python does everything except the neural translation itself:
    extract_paragraphs(opts_json, data)   read the PDF, rebuild paragraphs (columns, wrapped lines, hyphens)
                                          and cut them into short chunks the translation model handles well
    build_docx(opts_json, None)           build an editable Word file from the translated chunks
    build_txt(opts_json, None)            plain-text version
The translation model (NLLB-200, ONNX) needs a machine-learning runtime that Pyodide does not ship, so it
runs in a separate JavaScript worker on the page; the page passes the chunks to it and hands the results
back here. Nothing is uploaded.
"""
import io
import json
import re
import statistics

import pypdfium2 as pdfium

_MAX_PAGES = 200
_MAX_CHARS = 380

_RTL = {"arb_Arab", "urd_Arab", "pes_Arab"}
# Fonts written into the .docx. Word substitutes automatically when one is not installed.
_CS_FONT = {
    "arb_Arab": "Arial", "urd_Arab": "Arial", "pes_Arab": "Arial",
    "hin_Deva": "Nirmala UI", "mar_Deva": "Nirmala UI", "ben_Beng": "Nirmala UI",
    "tam_Taml": "Nirmala UI", "tel_Telu": "Nirmala UI", "tha_Thai": "Leelawadee UI",
}
_EA_FONT = {"zho_Hans": "Microsoft YaHei", "zho_Hant": "Microsoft JhengHei",
            "jpn_Jpan": "Yu Gothic", "kor_Hang": "Malgun Gothic"}

_CJK = re.compile(r"[⺀-鿿가-힯豈-﫿぀-ヿ]")
_BULLET = re.compile(r"^(?:[•●○▪■–—\-\*]|\(?\d{1,3}[.)]|\(?[a-zA-Z][.)])\s+")


def _as_bytes(x):
    if x is None:
        return b""
    if isinstance(x, (bytes, bytearray)):
        return bytes(x)
    if hasattr(x, "to_py"):
        return bytes(x.to_py())
    return bytes(x)


def _progress(pct, label):
    try:
        import js  # type: ignore
        js.reportProgress(pct, label)
    except Exception:
        pass


def _open(data):
    raw = _as_bytes(data)
    if not raw:
        raise ValueError("INVALID_PDF")
    try:
        return pdfium.PdfDocument(raw)
    except Exception as e:
        if "password" in str(e).lower():
            raise ValueError("ENCRYPTED_PDF")
        raise ValueError("INVALID_PDF")


# ------------------------------------------------------------------ reading

def _page_chars(page):
    tp = page.get_textpage()
    n = tp.count_chars()
    text = tp.get_text_range(0, n) if n else ""
    out = []
    for i in range(min(n, len(text))):
        ch = text[i]
        if ch in "\r\n\x00￾￿" or ch.isspace() or ord(ch) < 32:
            continue
        try:
            l, b, r, t = tp.get_charbox(i, loose=True)
        except Exception:
            continue
        if r - l <= 0.01 or t - b <= 0.01:
            continue
        out.append((ch, l, b, r, t))
    tp.close()
    return out


def _split_columns(chars, page_w):
    """Return a list of char groups in reading order: one group, or left column then right column."""
    if len(chars) < 80 or page_w <= 0:
        return [chars]
    bins = 120
    cover = [0] * bins
    for _c, l, _b, r, _t in chars:
        a = max(0, min(bins - 1, int(l / page_w * bins)))
        z = max(0, min(bins - 1, int(r / page_w * bins)))
        for k in range(a, z + 1):
            cover[k] += 1
    lo, hi = int(bins * 0.3), int(bins * 0.7)
    best, run = None, 0
    for k in range(lo, hi + 1):
        if cover[k] == 0:
            run += 1
            if run >= 3:
                best = k - run // 2
        else:
            run = 0
    if best is None:
        return [chars]
    cut = (best + 0.5) / bins * page_w
    left = [c for c in chars if (c[1] + c[3]) / 2 < cut]
    right = [c for c in chars if (c[1] + c[3]) / 2 >= cut]
    if len(left) < 0.25 * len(chars) or len(right) < 0.25 * len(chars):
        return [chars]
    # both sides must share rows, otherwise it is just an indented block
    def rows(group):
        return {int(((c[2] + c[4]) / 2) // 8) for c in group}
    ra, rb = rows(left), rows(right)
    if len(ra & rb) < 0.4 * min(len(ra), len(rb)):
        return [chars]
    return [left, right]


def _lines(chars):
    if not chars:
        return []
    med_h = statistics.median([c[4] - c[2] for c in chars]) or 10.0
    order = sorted(chars, key=lambda c: -((c[2] + c[4]) / 2.0))
    groups, cur = [], [order[0]]
    cur_mid = (order[0][2] + order[0][4]) / 2.0
    for c in order[1:]:
        mid = (c[2] + c[4]) / 2.0
        if abs(mid - cur_mid) <= 0.45 * med_h:
            cur.append(c)
            cur_mid = sum((x[2] + x[4]) / 2.0 for x in cur) / len(cur)
        else:
            groups.append(cur)
            cur, cur_mid = [c], mid
    groups.append(cur)
    out = []
    for g in groups:
        g.sort(key=lambda c: c[1])
        h = statistics.median([c[4] - c[2] for c in g]) or med_h
        text = g[0][0]
        for prev, c in zip(g, g[1:]):
            gap = c[1] - prev[3]
            if gap > 0.12 * h and not (_CJK.match(prev[0]) and _CJK.match(c[0])):
                text += " "
            text += c[0]
        out.append({"text": text.strip(), "x0": g[0][1], "x1": g[-1][3], "y": sum((c[2] + c[4]) / 2.0 for c in g) / len(g), "h": h})
    return [ln for ln in out if ln["text"]]


def _join(prev, nxt):
    if prev.endswith("-") and len(prev) > 1 and prev[-2].isalpha() and nxt[:1].islower():
        return prev[:-1] + nxt
    if _CJK.match(prev[-1:] or "") and _CJK.match(nxt[:1] or ""):
        return prev + nxt
    return prev + " " + nxt


def _paragraphs_from_lines(lines, page_h):
    # drop lone page numbers in the top or bottom margin
    kept = []
    for ln in lines:
        if re.fullmatch(r"[\-– ]*\d{1,4}[\-– ]*|page \d+( of \d+)?", ln["text"], re.I) and (ln["y"] < page_h * 0.08 or ln["y"] > page_h * 0.92):
            continue
        kept.append(ln)
    if not kept:
        return []
    widths = sorted(ln["x1"] - ln["x0"] for ln in kept)
    full = widths[int(len(widths) * 0.85)] if widths else 1.0
    gaps = [kept[i]["y"] - kept[i + 1]["y"] for i in range(len(kept) - 1) if 0 < kept[i]["y"] - kept[i + 1]["y"] < 3.0 * kept[i]["h"]]
    pitch = statistics.median(gaps) if gaps else (kept[0]["h"] * 1.3)
    paras, cur, prev = [], "", None
    for ln in kept:
        text = ln["text"]
        new_para = prev is None
        if prev is not None:
            gap = prev["y"] - ln["y"]
            short_prev = (prev["x1"] - prev["x0"]) < 0.6 * full and re.search(r"[.!?:;。！？।]$", prev["text"])
            if gap > 1.4 * pitch or short_prev or _BULLET.match(text) or abs(ln["h"] - prev["h"]) > 0.25 * prev["h"] and gap > 1.1 * pitch:
                new_para = True
        if new_para and cur:
            paras.append(cur)
            cur = text
        elif new_para:
            cur = text
        else:
            cur = _join(cur, text)
        prev = ln
    if cur:
        paras.append(cur)
    return [re.sub(r"\s+", " ", p).strip() for p in paras if len(p.strip()) > 0]


_SENT = re.compile(r"[^.!?।。！？]+[.!?।。！？]*")


def _chunks(paragraph):
    if len(paragraph) <= _MAX_CHARS:
        return [paragraph]
    out, buf = [], ""
    for s in _SENT.findall(paragraph) or [paragraph]:
        if len(s) > _MAX_CHARS:
            if buf:
                out.append(buf.strip())
                buf = ""
            for i in range(0, len(s), _MAX_CHARS):
                out.append(s[i:i + _MAX_CHARS].strip())
            continue
        if buf and len(buf) + len(s) > _MAX_CHARS:
            out.append(buf.strip())
            buf = s
        else:
            buf += s
    if buf.strip():
        out.append(buf.strip())
    return [c for c in out if c]


def extract_paragraphs(opts_json, data):
    o = json.loads(opts_json) if opts_json else {}
    pdf = _open(data)
    total = len(pdf)
    if total == 0:
        raise ValueError("INVALID_PDF")
    if total > _MAX_PAGES:
        raise ValueError("TOO_MANY_PAGES")
    limit = int(o.get("max_pages", 0)) or total
    paragraphs, chunks = [], []
    pages_with_text = 0
    for pi in range(min(total, limit)):
        _progress(4 + int(90 * pi / max(1, min(total, limit))), "Reading page %d of %d..." % (pi + 1, total))
        page = pdf[pi]
        pw, ph = page.get_size()
        chars = _page_chars(page)
        page.close()
        if not chars:
            continue
        pages_with_text += 1
        for group in _split_columns(chars, pw):
            for text in _paragraphs_from_lines(_lines(group), ph):
                idx = len(paragraphs)
                paragraphs.append({"page": pi + 1, "text": text})
                for c in _chunks(text):
                    chunks.append({"para": idx, "page": pi + 1, "text": c})
    pdf.close()
    if not chunks:
        raise ValueError("NO_TEXT_LAYER")
    return {"pages": total, "pages_with_text": pages_with_text, "paragraphs": paragraphs, "chunks": chunks,
            "chars": sum(len(c["text"]) for c in chunks)}


# ------------------------------------------------------------------ building

def _reassemble(opts):
    """paragraphs[i] original text + translated text per paragraph from the translated chunks."""
    paras = opts["paragraphs"]
    parts = {}
    for ch, tr in zip(opts["chunks"], opts["translated"]):
        parts.setdefault(ch["para"], []).append((tr or "").strip())
    out = []
    for i, p in enumerate(paras):
        pieces = parts.get(i, [])
        sep = "" if _CJK.match((pieces[0] if pieces else "")[-1:] or "") else " "
        out.append({"page": p["page"], "orig": p["text"], "text": sep.join(x for x in pieces if x)})
    return out


def build_txt(opts_json, _data=None):
    o = json.loads(opts_json)
    items = _reassemble(o)
    lines, page = [], None
    for it in items:
        if it["page"] != page:
            page = it["page"]
            if lines:
                lines.append("")
            lines.append("--- Page %d ---" % page)
        lines.append(it["text"])
        if o.get("bilingual"):
            lines.append("[%s]" % it["orig"])
        lines.append("")
    return {"data": ("\n".join(lines).strip() + "\n").encode("utf-8"), "paragraphs": len(items)}


def build_docx(opts_json, _data=None):
    from docx import Document
    from docx.enum.text import WD_ALIGN_PARAGRAPH
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn
    from docx.shared import Pt, RGBColor

    o = json.loads(opts_json)
    lang = o.get("target", "eng_Latn")
    rtl = lang in _RTL
    items = _reassemble(o)
    bilingual = bool(o.get("bilingual"))

    doc = Document()
    doc.core_properties.title = (o.get("title") or "Translated document")[:120]
    doc.core_properties.author = ""
    doc.core_properties.comments = "Machine translation created in your browser by The PDF Mechanic. Review before use."
    st = doc.styles["Normal"]
    st.font.name = "Calibri"
    st.font.size = Pt(11)
    rpr = st.element.get_or_add_rPr()
    fonts = rpr.find(qn("w:rFonts"))
    if fonts is None:
        fonts = OxmlElement("w:rFonts")
        rpr.append(fonts)
    if lang in _CS_FONT:
        fonts.set(qn("w:cs"), _CS_FONT[lang])
    if lang in _EA_FONT:
        fonts.set(qn("w:eastAsia"), _EA_FONT[lang])

    def style_run(run, grey=False, size=None):
        if size:
            run.font.size = Pt(size)
        if grey:
            run.font.color.rgb = RGBColor(0x6B, 0x72, 0x80)
        r = run._r.get_or_add_rPr()
        if rtl and not grey:
            r.append(OxmlElement("w:rtl"))
        f = r.find(qn("w:rFonts"))
        if f is None:
            f = OxmlElement("w:rFonts")
            r.insert(0, f)
        if lang in _CS_FONT and not grey:
            f.set(qn("w:cs"), _CS_FONT[lang])
        if lang in _EA_FONT and not grey:
            f.set(qn("w:eastAsia"), _EA_FONT[lang])
            f.set(qn("w:hint"), "eastAsia")

    def mark_rtl(p):
        ppr = p._p.get_or_add_pPr()
        ppr.append(OxmlElement("w:bidi"))
        p.alignment = WD_ALIGN_PARAGRAPH.RIGHT

    page = None
    for it in items:
        if it["page"] != page:
            page = it["page"]
            h = doc.add_paragraph()
            r = h.add_run("Page %d" % page)
            style_run(r, grey=True, size=9)
            h.paragraph_format.space_before = Pt(10)
            h.paragraph_format.keep_with_next = True
        p = doc.add_paragraph()
        r = p.add_run(it["text"])
        style_run(r)
        if rtl:
            mark_rtl(p)
        p.paragraph_format.space_after = Pt(6 if not bilingual else 2)
        if bilingual:
            q = doc.add_paragraph()
            rr = q.add_run(it["orig"])
            style_run(rr, grey=True, size=9)
            q.paragraph_format.space_after = Pt(8)

    out = io.BytesIO()
    doc.save(out)
    return {"data": out.getvalue(), "paragraphs": len(items)}
