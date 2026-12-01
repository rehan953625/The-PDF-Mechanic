"""pdf-to-pptx.py - browser-side PDF to PowerPoint engine (Pyodide + pypdfium2 + python-pptx + Pillow).

Runs inside the Web Worker started by py-tool.js. Public functions take (json_string, bytes_or_None):
    analyze_pdf(opts_json, data)   page count, page size, whether the pages have real (editable) text
    convert_pdf(opts_json, data)   build the .pptx; returns {"data": pptx_bytes, ...stats}

Two modes
    image     one slide per page, the page drawn as a sharp picture. Looks exactly like the PDF.
    editable  text that sits at the top level of the page becomes real PowerPoint text boxes, and the
              rest of the page (images, shapes, backgrounds) is drawn behind it as a picture. Text that
              is rotated, nested inside form objects, or invisible OCR text stays in the picture.
In both modes the page text is also saved in the slide notes, so it stays searchable.
Nothing is uploaded: the PDF is read from browser memory.
"""
import ctypes
import gc
import io
import json
import math
import re

import pypdfium2 as pdfium
import pypdfium2.raw as pdfium_c
from PIL import Image
from pptx import Presentation
from pptx.dml.color import RGBColor
from pptx.enum.text import MSO_AUTO_SIZE
from pptx.util import Emu, Pt

_MAX_PAGES = 300
_MAX_SIDE_PX = 3600
_LONG_SIDE_IN = 13.333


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


def _parse_pages(spec, total):
    spec = (spec or "all").strip().lower()
    if spec in ("", "all"):
        return list(range(total))
    out = []
    for part in re.split(r"[,\s]+", spec):
        if not part:
            continue
        m = re.fullmatch(r"(\d+)(?:-(\d+))?", part)
        if not m:
            raise ValueError("BAD_PAGE_RANGE")
        a, b = int(m.group(1)), int(m.group(2) or m.group(1))
        if a > b:
            a, b = b, a
        for p in range(a, b + 1):
            if 1 <= p <= total and (p - 1) not in out:
                out.append(p - 1)
    if not out:
        raise ValueError("BAD_PAGE_RANGE")
    return sorted(out)


def analyze_pdf(opts_json, data):
    pdf = _open(data)
    n = len(pdf)
    w, h = pdf[0].get_size() if n else (0, 0)
    text_pages, sample = 0, min(n, 20)
    for i in range(sample):
        page = pdf[i]
        tp = page.get_textpage()
        if tp.count_chars() > 20:
            text_pages += 1
        tp.close()
        page.close()
    pdf.close()
    return {"pages": n, "width_in": round(w / 72.0, 2), "height_in": round(h / 72.0, 2),
            "sampled": sample, "text_pages": text_pages}


# ------------------------------------------------------------------ text objects

def _fill_rgb(obj):
    r, g, b, a = ctypes.c_uint(), ctypes.c_uint(), ctypes.c_uint(), ctypes.c_uint()
    try:
        ok = pdfium_c.FPDFPageObj_GetFillColor(obj.raw, ctypes.byref(r), ctypes.byref(g), ctypes.byref(b), ctypes.byref(a))
        if ok:
            return (r.value & 255, g.value & 255, b.value & 255)
    except Exception:
        pass
    return (0, 0, 0)


def _render_mode(obj):
    try:
        return pdfium_c.FPDFTextObj_GetTextRenderMode(obj.raw)
    except Exception:
        return 0


_FAMILY = (
    (("helvetica", "arial", "liberation sans", "nimbussans", "dejavusans"), "Arial"),
    (("times", "liberation serif", "nimbusrom", "georgia", "garamond", "cambria"), "Times New Roman"),
    (("courier", "consolas", "mono"), "Courier New"),
    (("calibri", "carlito"), "Calibri"),
    (("verdana",), "Verdana"),
    (("tahoma",), "Tahoma"),
)


def _font_look(base_name):
    raw = re.sub(r"^[A-Z]{6}\+", "", base_name or "")
    low = raw.lower()
    bold = any(k in low for k in ("bold", "black", "heavy", "semibold", "demi"))
    italic = any(k in low for k in ("italic", "oblique"))
    family = None
    for keys, fam in _FAMILY:
        if any(k in low for k in keys):
            family = fam
            break
    if family is None:
        fam = re.split(r"[-,]", raw)[0]
        fam = re.sub(r"(?<=[a-z])(?=[A-Z])", " ", fam).strip()
        family = fam or "Calibri"
    return family, bold, italic


def _collect_text_objects(page, textpage):
    """Top-level, upright, visible text objects as dicts. Objects we skip are closed straight away."""
    found = []
    for obj in page.get_objects(filter=[pdfium_c.FPDF_PAGEOBJ_TEXT], max_depth=0, textpage=textpage):
        keep = None
        try:
            if _render_mode(obj) not in (3, 7):            # skip invisible (OCR layer) and clip-only text
                m = obj.get_matrix()
                a, b, c, d = m.a, m.b, m.c, m.d
                upright = not (abs(b) > 0.02 * abs(a) or abs(c) > 0.2 * abs(d) or a * d <= 0)
                if upright:
                    text = (obj.extract() or "").replace("\r", " ").replace("\n", " ").strip("\x00")
                    l, bt, r, t = obj.get_bounds()
                    size = float(obj.get_font_size()) * math.sqrt(abs(a * d - b * c))
                    if text.strip() and size >= 1.5 and r - l >= 0.5:
                        try:
                            fname = obj.get_font().get_base_name()
                        except Exception:
                            fname = ""
                        keep = {"obj": obj, "text": text, "l": l, "b": bt, "r": r, "t": t, "size": size,
                                "font": fname, "rgb": _fill_rgb(obj)}
        except Exception:
            keep = None
        if keep:
            found.append(keep)
        else:
            try:
                obj.close()
            except Exception:
                pass
    return found


# ------------------------------------------------------------------ conversion

def _render_jpeg(page, px_scale, quality):
    bm = page.render(scale=px_scale)
    im = bm.to_pil()
    if im.mode != "RGB":
        im = im.convert("RGB")
    buf = io.BytesIO()
    im.save(buf, "JPEG", quality=quality, optimize=True, subsampling=0 if quality >= 90 else 2)
    out = buf.getvalue()
    bm.close()
    return out


def convert_pdf(opts_json, data):
    o = json.loads(opts_json) if opts_json else {}
    mode = o.get("mode", "image")                       # image | editable
    dpi = max(72, min(300, int(o.get("dpi", 150))))
    quality = max(40, min(95, int(o.get("quality", 85))))
    title = (o.get("title") or "Converted from PDF")[:120]

    pdf = _open(data)
    total = len(pdf)
    if total == 0:
        raise ValueError("INVALID_PDF")
    if total > _MAX_PAGES:
        raise ValueError("TOO_MANY_PAGES")
    pages = _parse_pages(o.get("pages"), total)

    w0, h0 = pdf[0].get_size()
    long_in = max(w0, h0) / 72.0
    fit = min(1.0, _LONG_SIDE_IN / long_in) if long_in else 1.0
    prs = Presentation()
    prs.slide_width = Emu(int(w0 / 72.0 * fit * 914400))
    prs.slide_height = Emu(int(h0 / 72.0 * fit * 914400))
    blank = prs.slide_layouts[6]
    prs.core_properties.title = title
    prs.core_properties.author = ""
    prs.core_properties.comments = "Created in your browser by The PDF Mechanic"

    stats = {"slides": 0, "text_boxes": 0, "pages_with_live_text": 0}
    for n, pi in enumerate(pages):
        _progress(4 + int(90 * n / len(pages)), "Converting page %d of %d..." % (pi + 1, total))
        page = pdf[pi]
        pw, ph = page.get_size()
        px_scale = dpi / 72.0
        longest = max(pw, ph) * px_scale
        if longest > _MAX_SIDE_PX:
            px_scale *= _MAX_SIDE_PX / longest

        # slide size follows page 1; other pages are scaled to fit it (kept centred, no stretching)
        slide = prs.slides.add_slide(blank)
        sw, sh = prs.slide_width, prs.slide_height
        k = min(sw / (pw / 72.0 * 914400), sh / (ph / 72.0 * 914400))   # EMU per slide-scale
        draw_w, draw_h = int(pw / 72.0 * 914400 * k), int(ph / 72.0 * 914400 * k)
        off_x, off_y = (sw - draw_w) // 2, (sh - draw_h) // 2
        emu_per_pt = 914400 / 72.0 * k

        tp = page.get_textpage()
        try:
            page_text = tp.get_text_range() or ""
        except Exception:
            page_text = ""

        boxes = []
        if mode == "editable":
            boxes = _collect_text_objects(page, tp)
            if boxes:
                for b in boxes:
                    page.remove_obj(b["obj"])
                page.gen_content()
        jpeg = _render_jpeg(page, px_scale, quality)
        slide.shapes.add_picture(io.BytesIO(jpeg), off_x, off_y, draw_w, draw_h)

        if boxes:
            stats["pages_with_live_text"] += 1
        for b in boxes:
            size_pt = b["size"] * k * (914400 / 72.0) / 12700.0   # slide points
            left = off_x + int(b["l"] * emu_per_pt)
            top = off_y + int((ph - b["t"]) * emu_per_pt) - int(0.1 * size_pt * 12700)
            width = int((b["r"] - b["l"]) * emu_per_pt * 1.06) + 12700
            height = int(size_pt * 1.35 * 12700)
            tb = slide.shapes.add_textbox(left, top, width, height)
            tf = tb.text_frame
            tf.word_wrap = False
            tf.auto_size = MSO_AUTO_SIZE.NONE
            tf.margin_left = tf.margin_right = tf.margin_top = tf.margin_bottom = 0
            run = tf.paragraphs[0].add_run()
            run.text = b["text"]
            fam, bold, italic = _font_look(b["font"])
            run.font.name = fam
            run.font.size = Pt(max(1, round(size_pt * 2) / 2.0))
            run.font.bold = bold
            run.font.italic = italic
            run.font.color.rgb = RGBColor(*b["rgb"])
            stats["text_boxes"] += 1

        if page_text.strip():
            slide.notes_slide.notes_text_frame.text = page_text.strip()[:6000]
        for b in boxes:         # release object handles before their page and textpage are closed
            try:
                b["obj"].close()
            except Exception:
                pass
        boxes = None
        gc.collect()
        tp.close()
        page.close()
        stats["slides"] += 1

    _progress(96, "Saving the PowerPoint file...")
    out = io.BytesIO()
    prs.save(out)
    pdf.close()
    return {"data": out.getvalue(), "slides": stats["slides"], "text_boxes": stats["text_boxes"],
            "pages_with_live_text": stats["pages_with_live_text"], "mode": mode, "pages_total": total,
            "slide_w_in": round(prs.slide_width / 914400.0, 2), "slide_h_in": round(prs.slide_height / 914400.0, 2)}
