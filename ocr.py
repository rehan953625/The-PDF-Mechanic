"""ocr.py - browser-side engine for the OCR tool (Pyodide + pypdfium2 + Pillow + python-docx + XlsxWriter + fontTools).

Runs inside the Web Worker started by py-tool.js. The letters themselves are recognised by Tesseract (WebAssembly),
because Pyodide has no OCR engine; this file does everything around it:
    open_input(opts_json, data)       open the PDF or picture, report page sizes and which pages already have text
    render_page(opts_json, None)      draw one page as a clean, high-resolution picture for the recogniser
    add_result(opts_json, None)       store the words (with positions) the recogniser found on one page
    translation_units(opts_json,None) cut the recognised text into short pieces for the optional translation step
    build(opts_json, None)            write the result: searchable PDF, Word, Excel (tables) or plain text

Searchable PDF: the original pages (or your picture) stay exactly as they are; every recognised word is added as
invisible text at the position where it was read. The text uses a tiny generated font that has one empty glyph per
character, so any script (Latin, Devanagari, Arabic, Chinese...) can be searched and copied from the PDF.
Nothing is uploaded: files are read from browser memory.
"""
import io
import json
import math
import re
import statistics

import pypdfium2 as pdfium
import pypdfium2.raw as pdfium_c
from PIL import Image, ImageChops, ImageFilter, ImageOps

_MAX_PAGES = 200
_STATE = {"kind": None, "pdf": None, "raw": b"", "img": None, "pages": [], "res": {}, "name": ""}

_CJK = re.compile(r"[⺀-鿿가-힯豈-﫿぀-ヿ฀-๿]")
_SENT = re.compile(r"[^.!?।。！？]+[.!?।。！？]*\s*")
_MAX_CHARS = 380
_RTL_FONT = "Arial"
_STRAY = set("~|_=<>^*\\/`'\"\u2022\u00b7")


# ------------------------------------------------------------------ helpers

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


def _geom(page):
    l, b, r, t = page.get_cropbox()
    return {"l": l, "b": b, "W": r - l, "H": t - b, "rot": page.get_rotation() % 360}


def _to_pdf(g, x, y):
    """position on the page as shown (points, y down) -> PDF user space"""
    rot = g["rot"]
    if rot == 0:
        return g["l"] + x, g["b"] + g["H"] - y
    if rot == 90:
        return g["l"] + y, g["b"] + x
    if rot == 180:
        return g["l"] + g["W"] - x, g["b"] + y
    return g["l"] + g["W"] - y, g["b"] + g["H"] - x


# unit vectors of "text direction" and "up" for the page as shown, expressed in PDF space
_BASIS = {0: ((1, 0), (0, 1)), 90: ((0, 1), (-1, 0)), 180: ((-1, 0), (0, -1)), 270: ((0, -1), (1, 0))}


def _close_state():
    if _STATE["pdf"] is not None:
        try:
            _STATE["pdf"].close()
        except Exception:
            pass
    _STATE.update({"kind": None, "pdf": None, "raw": b"", "img": None, "pages": [], "res": {}})


# ------------------------------------------------------------------ open

def open_input(opts_json, data):
    raw = _as_bytes(data)
    if not raw:
        raise ValueError("EMPTY_FILE")
    opts = json.loads(opts_json or "{}")
    _close_state()
    _STATE["name"] = opts.get("name", "")
    if raw[:5] == b"%PDF-" or b"%PDF-" in raw[:1024]:
        try:
            doc = pdfium.PdfDocument(raw)
        except Exception as e:
            if "password" in str(e).lower():
                raise ValueError("ENCRYPTED_PDF")
            raise ValueError("INVALID_PDF")
        n = len(doc)
        if n > _MAX_PAGES:
            doc.close()
            raise ValueError("TOO_MANY_PAGES")
        pages, text_pages = [], []
        for i in range(n):
            p = doc[i]
            w, h = p.get_size()
            pages.append({"w": round(w, 2), "h": round(h, 2)})
            try:
                tp = p.get_textpage()
                has = tp.count_chars() >= 25
                tp.close()
            except Exception:
                has = False
            text_pages.append(bool(has))
            p.close()
        _STATE.update({"kind": "pdf", "pdf": doc, "raw": raw, "pages": pages})
        return {"kind": "pdf", "pages": pages, "count": n, "text_pages": text_pages}
    try:
        im = Image.open(io.BytesIO(raw))
        im.load()
    except Exception:
        raise ValueError("INVALID_FILE")
    im = ImageOps.exif_transpose(im)
    if im.mode in ("RGBA", "LA", "P"):
        bg = Image.new("RGB", im.size, (255, 255, 255))
        rgba = im.convert("RGBA")
        bg.paste(rgba, mask=rgba.split()[3])
        im = bg
    else:
        im = im.convert("RGB")
    longest = max(im.size)
    k = min(0.48, 1000.0 / longest)  # picture pixels -> page points
    pages = [{"w": round(im.size[0] * k, 2), "h": round(im.size[1] * k, 2)}]
    _STATE.update({"kind": "img", "img": im, "pages": pages})
    return {"kind": "img", "pages": pages, "count": 1, "text_pages": [False], "px": [im.size[0], im.size[1]]}


# ------------------------------------------------------------------ render for recognition

def _enhance(im):
    """grey, even out uneven light and shadows (phone photos, yellowed paper), then stretch the contrast gently"""
    g = ImageOps.grayscale(im)
    w, h = g.size
    k = max(1, min(w, h) // 220)
    small = g.resize((max(1, w // k), max(1, h // k)), Image.BILINEAR)
    bg = small.filter(ImageFilter.MaxFilter(9)).filter(ImageFilter.GaussianBlur(3)).resize((w, h), Image.BILINEAR)
    g = ImageChops.add(g, ImageOps.invert(bg))  # paper level becomes white, text stays dark
    return ImageOps.autocontrast(g, cutoff=0)


def render_page(opts_json, _data=None):
    o = json.loads(opts_json)
    i = int(o.get("index", 0))
    enhance = bool(o.get("enhance", True))
    rotate = int(o.get("rotate", 0)) % 360
    pg = _STATE["pages"][i]
    if _STATE["kind"] == "pdf":
        page = _STATE["pdf"][i]
        longest_pt = max(pg["w"], pg["h"])
        scale = max(1.5, min(4.0, 2800.0 / longest_pt))
        im = page.render(scale=scale).to_pil().convert("RGB")
        page.close()
    else:
        im = _STATE["img"]
        longest = max(im.size)
        f = 1.0
        if longest > 4000:
            f = 4000.0 / longest
        elif longest < 1400:
            f = min(2.0, 1800.0 / longest)
        if f != 1.0:
            im = im.resize((max(1, round(im.size[0] * f)), max(1, round(im.size[1] * f))), Image.LANCZOS)
    if rotate:
        im = im.rotate(rotate, expand=True)  # counter-clockwise, so sideways text becomes upright
    shown_w = pg["h"] if rotate in (90, 270) else pg["w"]
    px_per_pt = im.size[0] / shown_w
    if enhance:
        im = _enhance(im)
    out = io.BytesIO()
    im.save(out, "PNG", compress_level=1)
    return {"data": out.getvalue(), "scale": px_per_pt, "w": im.size[0], "h": im.size[1]}


# ------------------------------------------------------------------ results

def add_result(opts_json, _data=None):
    o = json.loads(opts_json)
    i = int(o["index"])
    s = float(o.get("scale") or 1.0)
    words = []
    for w in o.get("words", []):
        t = (w.get("t") or "").strip()
        if not t:
            continue
        words.append({"t": t, "x0": w["x0"] / s, "y0": w["y0"] / s, "x1": w["x1"] / s, "y1": w["y1"] / s, "c": w.get("c", 0)})
    _STATE["res"][i] = {"text": (o.get("text") or "").strip("\n"), "words": words, "rot": int(o.get("rotate", 0)) % 360}
    confs = [w["c"] for w in words if w["c"]]
    return {"words": len(words), "chars": sum(len(w["t"]) for w in words),
            "conf": round(sum(confs) / len(confs), 1) if confs else 0}


def native_page(opts_json, _data=None):
    """a PDF page that already has selectable text: keep its own text, no recognition needed"""
    i = int(json.loads(opts_json)["index"])
    if _STATE["kind"] != "pdf":
        raise ValueError("NO_DOCUMENT")
    page = _STATE["pdf"][i]
    tp = page.get_textpage()
    text = tp.get_text_range()
    tp.close()
    page.close()
    text = re.sub(r"\n{3,}", "\n\n", text.replace("\r\n", "\n").replace("\r", "\n")).strip("\n")
    _STATE["res"][i] = {"text": text, "words": [], "native": True}
    return {"chars": len(text)}


def _page_numbers():
    return sorted(_STATE["res"].keys())


def _join_lines(lines):
    out = ""
    for ln in lines:
        if not out:
            out = ln
        elif out.endswith("-") and ln[:1].islower() and len(out) > 2 and out[-2].isalpha():
            out = out[:-1] + ln
        elif _CJK.match(out[-1:]) or _CJK.match(ln[:1]):
            out += ln
        else:
            out += " " + ln
    return out


def _paragraphs(text):
    out = []
    for block in re.split(r"\n\s*\n", text.strip()):
        lines = [l.strip() for l in block.split("\n") if l.strip()]
        if lines:
            out.append(_join_lines(lines))
    return out


def _chunks(paragraph):
    if len(paragraph) <= _MAX_CHARS:
        return [paragraph]
    out, buf = [], ""
    for s in _SENT.findall(paragraph) or [paragraph]:
        if len(s) > _MAX_CHARS:
            if buf:
                out.append(buf.strip())
                buf = ""
            for k in range(0, len(s), _MAX_CHARS):
                out.append(s[k:k + _MAX_CHARS].strip())
            continue
        if buf and len(buf) + len(s) > _MAX_CHARS:
            out.append(buf.strip())
            buf = s
        else:
            buf += s
    if buf.strip():
        out.append(buf.strip())
    return [c for c in out if c]


def translation_units(opts_json, _data=None):
    paras, chunks = [], []
    for n in _page_numbers():
        for p in _paragraphs(_STATE["res"][n]["text"]):
            idx = len(paras)
            paras.append({"page": n + 1, "text": p})
            for c in _chunks(p):
                chunks.append({"para": idx, "text": c})
    return {"paragraphs": paras, "chunks": chunks}


# ------------------------------------------------------------------ text output

def _plain_text(multi):
    parts = []
    for n in _page_numbers():
        t = _STATE["res"][n]["text"].strip()
        if multi:
            parts.append("--- Page %d ---\n%s" % (n + 1, t))
        else:
            parts.append(t)
    return "\n\n".join(parts).strip() + "\n"


def _rtl_font_runs(run, rtl):
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn
    if rtl:
        run._r.get_or_add_rPr().append(OxmlElement("w:rtl"))


def _docx(items, rtl, title):
    from docx import Document
    from docx.enum.text import WD_ALIGN_PARAGRAPH
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn
    from docx.shared import Pt, RGBColor

    doc = Document()
    doc.core_properties.title = (title or "Scanned document")[:120]
    doc.core_properties.author = ""
    doc.core_properties.comments = "Text recognised in your browser by The PDF Mechanic. Check numbers and names against the original."
    st = doc.styles["Normal"]
    st.font.name = "Calibri"
    st.font.size = Pt(11)
    rpr = st.element.get_or_add_rPr()
    fonts = rpr.find(qn("w:rFonts"))
    if fonts is None:
        fonts = OxmlElement("w:rFonts")
        rpr.append(fonts)
    fonts.set(qn("w:cs"), "Arial")
    fonts.set(qn("w:eastAsia"), "Microsoft YaHei")
    page = None
    multi = len({it["page"] for it in items}) > 1
    for it in items:
        if multi and it["page"] != page:
            page = it["page"]
            h = doc.add_paragraph()
            r = h.add_run("Page %d" % page)
            r.font.size = Pt(9)
            r.font.color.rgb = RGBColor(0x6B, 0x72, 0x80)
            h.paragraph_format.space_before = Pt(10)
            h.paragraph_format.keep_with_next = True
        p = doc.add_paragraph()
        r = p.add_run(it["text"])
        if rtl:
            r._r.get_or_add_rPr().append(OxmlElement("w:rtl"))
            p._p.get_or_add_pPr().append(OxmlElement("w:bidi"))
            p.alignment = WD_ALIGN_PARAGRAPH.RIGHT
        p.paragraph_format.space_after = Pt(6)
    if not items:
        doc.add_paragraph("")
    out = io.BytesIO()
    doc.save(out)
    return out.getvalue()


# ------------------------------------------------------------------ tables -> Excel

_NUM = re.compile(r"^-?\d{1,3}(,\d{3})+(\.\d+)?$|^-?(0|[1-9]\d{0,14})(\.\d+)?$")


def _cell_value(text):
    t = text.strip()
    neg = False
    if len(t) > 2 and t[0] == "(" and t[-1] == ")":
        t, neg = t[1:-1].strip(), True
    if _NUM.match(t):
        try:
            v = float(t.replace(",", ""))
            return -v if neg else v
        except ValueError:
            return text.strip()
    return text.strip()


def _word_rows(words):
    """group words into text rows by vertical position"""
    if not words:
        return [], 10.0
    med = statistics.median([max(1.0, w["y1"] - w["y0"]) for w in words])
    ws = sorted(words, key=lambda w: (w["y0"] + w["y1"]) / 2)
    rows, cur, ysum = [], [], 0.0
    for w in ws:
        yc = (w["y0"] + w["y1"]) / 2
        if cur and abs(yc - ysum / len(cur)) > 0.55 * med:
            rows.append(cur)
            cur, ysum = [], 0.0
        cur.append(w)
        ysum += yc
    if cur:
        rows.append(cur)
    return rows, med


def _gutters(rows, med):
    """vertical white bands that stay empty in (nearly) every row = the gaps between table columns"""
    n = len(rows)
    xs0 = min(w["x0"] for r in rows for w in r)
    xs1 = max(w["x1"] for r in rows for w in r)
    width = int(math.ceil(xs1 - xs0)) + 1
    if width < 20:
        return []
    cov = [0] * width
    for r in rows:
        seen = set()
        for w in r:
            for x in range(int(w["x0"] - xs0), min(width, int(math.ceil(w["x1"] - xs0)) + 1)):
                seen.add(x)
        for x in seen:
            cov[x] += 1
    low = max(1, int(0.25 * n))
    need = max(3.0, 0.8 * med)
    out, start = [], None
    for x in range(width + 1):
        is_low = x < width and cov[x] <= low
        if is_low and start is None:
            start = x
        elif not is_low and start is not None:
            if start > 0 and x < width and (x - start) >= need:
                out.append((xs0 + start, xs0 + x))
            start = None
    return out


def table_rows(words):
    """rows of cell values for one page. Pages without a table come back as one column of text lines."""
    # stray marks that the recogniser invents in the gaps between columns would hide the gaps
    words = [w for w in words if not all(c in _STRAY for c in w["t"])]
    rows, med = _word_rows(words)
    if not rows:
        return [], 1
    plain = [[" ".join(w["t"] for w in sorted(r, key=lambda w: w["x0"]))] for r in rows]
    if len(rows) < 3:
        return plain, 1
    gut = _gutters(rows, med)
    if not gut:
        return plain, 1
    ncols = len(gut) + 1

    def col_of(w):
        mid = (w["x0"] + w["x1"]) / 2
        return sum(1 for g in gut if mid > g[1])

    out, multi = [], 0
    for r in rows:
        ws = sorted(r, key=lambda w: w["x0"])
        # a heading or sentence that runs across a gutter has normal word spacing between words in different columns
        spanning = any(b["x0"] - a["x1"] < 0.8 * med and col_of(a) != col_of(b) for a, b in zip(ws, ws[1:]))
        line = [""] * ncols
        if spanning:
            line[col_of(ws[0])] = " ".join(w["t"] for w in ws)
        else:
            for w in ws:
                k = col_of(w)
                line[k] = (line[k] + " " + w["t"]) if line[k] else w["t"]
            if sum(1 for v in line if v) >= 2:
                multi += 1
        out.append(line)
    if multi < 2:
        return plain, 1
    while ncols > 1 and not any(l[ncols - 1] for l in out):
        ncols -= 1
        out = [l[:ncols] for l in out]
    return out, ncols


def _xlsx():
    import xlsxwriter
    out = io.BytesIO()
    wb = xlsxwriter.Workbook(out, {"in_memory": True, "strings_to_numbers": False, "strings_to_formulas": False,
                                   "strings_to_urls": False})
    wb.set_properties({"title": "Recognised text and tables", "comments": "Created in your browser by The PDF Mechanic."})
    head = wb.add_format({"bold": True})
    tables = 0
    for n in _page_numbers():
        res = _STATE["res"][n]
        if res.get("native"):
            rows, ncols = [[l.strip()] for l in res["text"].split("\n") if l.strip()], 1
        else:
            rows, ncols = table_rows(res["words"])
        if ncols > 1:
            tables += 1
        ws = wb.add_worksheet("Page %d" % (n + 1))
        widths = [8] * max(ncols, 1)
        for r, line in enumerate(rows):
            for c, v in enumerate(line):
                if v == "":
                    continue
                val = _cell_value(v)
                if isinstance(val, float):
                    ws.write_number(r, c, val)
                else:
                    ws.write_string(r, c, val)
                    widths[c] = max(widths[c], min(60, len(val) + 2))
        for c, w in enumerate(widths):
            ws.set_column(c, c, w)
        if not rows:
            ws.write_string(0, 0, "No text was recognised on this page.", head)
    if not _page_numbers():
        wb.add_worksheet("Page 1").write_string(0, 0, "No text was recognised.", head)
    wb.close()
    return out.getvalue(), tables


# ------------------------------------------------------------------ searchable PDF

def _make_font(chars):
    """a TrueType font with one empty glyph for every character in `chars` (so text can be searched and copied)"""
    from fontTools.fontBuilder import FontBuilder
    from fontTools.pens.ttGlyphPen import TTGlyphPen
    chars = sorted(set(chars))
    names = [".notdef"] + ["g%d" % i for i in range(len(chars))]
    fb = FontBuilder(1000, isTTF=True)
    fb.setupGlyphOrder(names)
    fb.setupCharacterMap({ord(c): "g%d" % i for i, c in enumerate(chars) if ord(c) <= 0xFFFF})
    glyph = TTGlyphPen(None).glyph()
    fb.setupGlyf({n: glyph for n in names})
    fb.setupHorizontalMetrics({n: (500, 0) for n in names})
    fb.setupHorizontalHeader(ascent=800, descent=-200)
    fb.setupNameTable({"familyName": "OcrInvisible", "styleName": "Regular"})
    fb.setupOS2(sTypoAscender=800, sTypoDescender=-200, usWinAscent=800, usWinDescent=200)
    fb.setupPost()
    b = io.BytesIO()
    fb.save(b)
    return b.getvalue()


def _add_invisible_words(doc, page, font, words, g):
    import ctypes
    ex, up = _BASIS[g["rot"]]
    for w in words:
        t = w["t"]
        if not t:
            continue
        t = "".join(c for c in t if 0x20 <= ord(c) <= 0xFFFF)
        if not t:
            continue
        h = max(1.0, w["y1"] - w["y0"])
        size = max(3.0, h * 0.9)
        width = max(1.0, w["x1"] - w["x0"])
        a = width / (len(t) * 0.5 * size)
        px, py = _to_pdf(g, w["x0"], w["y1"] - 0.2 * h)
        obj = pdfium_c.FPDFPageObj_CreateTextObj(doc, font, size)
        if not obj:
            continue
        u = t.encode("utf-16-le")
        arr = (ctypes.c_ushort * (len(t) + 1))(*[int.from_bytes(u[k:k + 2], "little") for k in range(0, len(u), 2)], 0)
        pdfium_c.FPDFText_SetText(obj, arr)
        pdfium_c.FPDFTextObj_SetTextRenderMode(obj, 3)  # invisible
        pdfium_c.FPDFPageObj_Transform(obj, ex[0] * a, ex[1] * a, up[0], up[1], px, py)
        pdfium_c.FPDFPage_InsertObject(page, obj)


def _searchable_pdf():
    import ctypes
    chars = "".join(w["t"] for n in _page_numbers() for w in _STATE["res"][n]["words"])
    fdata = _make_font(chars or " ")
    buf = (ctypes.c_uint8 * len(fdata)).from_buffer_copy(fdata)
    if _STATE["kind"] == "pdf":
        doc = pdfium.PdfDocument(_STATE["raw"])
        font = pdfium_c.FPDFText_LoadFont(doc, buf, len(fdata), pdfium_c.FPDF_FONT_TRUETYPE, True)
        for k, n in enumerate(_page_numbers()):
            page = doc[n]
            rot = _STATE["res"][n].get("rot", 0)
            if rot:  # the page was read after turning it upright, so turn the saved page the same way
                page.set_rotation((page.get_rotation() - rot) % 360)
            _add_invisible_words(doc, page, font, _STATE["res"][n]["words"], _geom(page))
            page.gen_content()
            page.close()
            _progress(100.0 * (k + 1) / max(1, len(_page_numbers())), "Adding the text layer...")
    else:
        im = _STATE["img"]
        pg = _STATE["pages"][0]
        longest = max(im.size)
        if longest > 3000:
            f = 3000.0 / longest
            im = im.resize((round(im.size[0] * f), round(im.size[1] * f)), Image.LANCZOS)
        jb = io.BytesIO()
        im.save(jb, "JPEG", quality=86, optimize=True)
        jb.seek(0)
        doc = pdfium.PdfDocument.new()
        page = doc.new_page(pg["w"], pg["h"])
        font = pdfium_c.FPDFText_LoadFont(doc, buf, len(fdata), pdfium_c.FPDF_FONT_TRUETYPE, True)
        pimg = pdfium.PdfImage.new(doc)
        pimg.load_jpeg(jb, inline=False)
        pimg.set_matrix(pdfium.PdfMatrix(pg["w"], 0, 0, pg["h"], 0, 0))
        page.insert_obj(pimg)
        r0 = _STATE["res"].get(0, {"words": []})
        if r0.get("rot"):
            page.set_rotation((-r0["rot"]) % 360)
        _add_invisible_words(doc, page, font, r0["words"], _geom(page))
        page.gen_content()
        page.close()
    out = io.BytesIO()
    doc.save(out)
    doc.close()
    return out.getvalue()


# ------------------------------------------------------------------ build

def build(opts_json, _data=None):
    o = json.loads(opts_json)
    fmt = o.get("format", "txt")
    rtl = bool(o.get("rtl"))
    title = o.get("title", "")
    if _STATE["kind"] is None:
        raise ValueError("NO_DOCUMENT")
    if fmt == "pdf":
        data = _searchable_pdf()
        return {"data": data, "pages": len(_page_numbers())}
    if fmt == "xlsx":
        data, tables = _xlsx()
        return {"data": data, "pages": len(_page_numbers()), "tables": tables}
    if fmt == "docx":
        items = o.get("items")
        if items is None:
            items = [{"page": n + 1, "text": p} for n in _page_numbers() for p in _paragraphs(_STATE["res"][n]["text"])]
        return {"data": _docx(items, rtl, title), "paragraphs": len(items)}
    # txt
    items = o.get("items")
    if items is not None:
        lines, page = [], None
        multi = len({it["page"] for it in items}) > 1
        for it in items:
            if multi and it["page"] != page:
                page = it["page"]
                if lines:
                    lines.append("")
                lines.append("--- Page %d ---" % page)
            lines.append(it["text"])
            lines.append("")
        text = "\n".join(lines).strip() + "\n"
    else:
        text = _plain_text(len(_page_numbers()) > 1)
    return {"data": text.encode("utf-8"), "chars": len(text)}


def full_text(opts_json, _data=None):
    return {"text": _plain_text(len(_page_numbers()) > 1).strip(), "pages": len(_page_numbers())}


def reset_results(opts_json=None, _data=None):
    _STATE["res"] = {}
    return {"ok": True}


def reset(opts_json=None, _data=None):
    _close_state()
    return {"ok": True}
