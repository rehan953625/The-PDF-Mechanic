"""pdf-editor.py - browser-side PDF editing engine (Pyodide + pypdfium2 + Pillow).

Runs inside the Web Worker started by py-tool.js. Public functions take (json_string, bytes_or_None):
    open_doc(opts_json, data)    open a PDF for viewing; returns page sizes and rotations
    render(opts_json, None)      draw one page (or a thumbnail) as a JPEG
    hit_text(opts_json, None)    find the existing text line under a tap, so it can be replaced
    export(opts_json, None)      apply the edits and return the new PDF bytes

Coordinates the page sends are in points, measured on the page exactly as it is shown on screen
(origin top-left, y down, after the page's own /Rotate). This module maps them back to PDF space.

What is written into the PDF
    text      real text in a standard font (Helvetica, Times, Courier). Text that standard fonts cannot
              draw (Hindi, Arabic, Chinese...) is sent by the page as a transparent picture instead.
    rect      filled and/or outlined rectangles (highlights, white-out boxes, frames)
    paths     lines, pen strokes, arrows and ticks as vector paths
    image     pictures and signatures
    replace   when an edit replaces existing text, the original text object is removed from the page,
              so the old words are really gone (not just covered).
Pages can be rotated, deleted, duplicated, reordered and inserted blank.
Not covered: form-field filling, editing images, bookmarks when pages are reordered.
Nothing is uploaded: the PDF is read from browser memory.
"""
import base64
import ctypes
import gc
import io
import json
import math

import pypdfium2 as pdfium
import pypdfium2.raw as pdfium_c
from PIL import Image

_MAX_PAGES = 500
_DOC = None
_BYTES = None
_FONTS = {}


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


def _open_bytes(raw):
    if not raw:
        raise ValueError("INVALID_PDF")
    try:
        return pdfium.PdfDocument(raw)
    except Exception as e:
        if "password" in str(e).lower():
            raise ValueError("ENCRYPTED_PDF")
        raise ValueError("INVALID_PDF")


# ------------------------------------------------------------------ coordinates

def _geom(page):
    """crop box and rotation of a page in PDF space"""
    l, b, r, t = page.get_cropbox()
    return {"l": l, "b": b, "W": r - l, "H": t - b, "rot": page.get_rotation() % 360}


def _to_pdf(g, x, y):
    """screen point (points, y down) -> PDF user space"""
    rot = g["rot"]
    if rot == 0:
        return g["l"] + x, g["b"] + g["H"] - y
    if rot == 90:
        return g["l"] + y, g["b"] + x
    if rot == 180:
        return g["l"] + g["W"] - x, g["b"] + y
    return g["l"] + g["W"] - y, g["b"] + g["H"] - x


def _to_view(g, X, Y):
    """PDF user space -> screen point"""
    rot = g["rot"]
    Xp, Yp = X - g["l"], Y - g["b"]
    if rot == 0:
        return Xp, g["H"] - Yp
    if rot == 90:
        return Yp, Xp
    if rot == 180:
        return g["W"] - Xp, Yp
    return g["H"] - Yp, g["W"] - Xp


def _rot_matrix(g):
    a = math.radians(g["rot"])
    return math.cos(a), math.sin(a)


def _rgb(hex_color, default=(0, 0, 0)):
    try:
        h = (hex_color or "").lstrip("#")
        if len(h) == 3:
            h = "".join(c * 2 for c in h)
        return int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16)
    except Exception:
        return default


def _alpha(v, default=1.0):
    try:
        return max(0, min(255, int(round(float(v) * 255))))
    except Exception:
        return int(default * 255)


# ------------------------------------------------------------------ open / render

def open_doc(opts_json, data):
    global _DOC, _BYTES
    raw = _as_bytes(data)
    doc = _open_bytes(raw)
    n = len(doc)
    if n > _MAX_PAGES:
        doc.close()
        raise ValueError("TOO_MANY_PAGES")
    if _DOC is not None:
        try:
            _DOC.close()
        except Exception:
            pass
    _DOC, _BYTES = doc, raw
    try:
        doc.init_forms()
    except Exception:
        pass
    pages = []
    for i in range(n):
        p = doc[i]
        g = _geom(p)
        w, h = p.get_size()
        pages.append({"w": round(w, 2), "h": round(h, 2), "rot": g["rot"]})
        p.close()
    return {"pages": pages, "count": n}


def render(opts_json, _):
    o = json.loads(opts_json)
    if _DOC is None:
        raise ValueError("NO_DOCUMENT")
    idx = int(o["index"])
    scale = max(0.1, min(float(o.get("scale", 1.5)), 6.0))
    page = _DOC[idx]
    try:
        w, h = page.get_size()
        # keep very large pages inside a sane pixel budget
        longest = max(w, h) * scale
        if longest > 4200:
            scale *= 4200.0 / longest
        bm = page.render(scale=scale)
        im = bm.to_pil()
        if im.mode != "RGB":
            im = im.convert("RGB")
        buf = io.BytesIO()
        im.save(buf, "JPEG", quality=int(o.get("quality", 88)), optimize=False)
        out = {"data": buf.getvalue(), "mime": "image/jpeg", "w": im.width, "h": im.height, "scale": scale}
        bm.close()
        return out
    finally:
        page.close()


# ------------------------------------------------------------------ existing text

def _fill_rgb(obj):
    r, g, b, a = ctypes.c_uint(), ctypes.c_uint(), ctypes.c_uint(), ctypes.c_uint()
    try:
        if pdfium_c.FPDFPageObj_GetFillColor(obj.raw, ctypes.byref(r), ctypes.byref(g), ctypes.byref(b), ctypes.byref(a)):
            return "#%02x%02x%02x" % (r.value & 255, g.value & 255, b.value & 255)
    except Exception:
        pass
    return "#000000"


def _look(base_name):
    import re
    raw = re.sub(r"^[A-Z]{6}\+", "", base_name or "")
    low = raw.lower()
    bold = any(k in low for k in ("bold", "black", "heavy", "semibold", "demi"))
    italic = any(k in low for k in ("italic", "oblique"))
    if any(k in low for k in ("times", "serif", "georgia", "garamond", "cambria", "roman")) and "sans" not in low:
        fam = "times"
    elif any(k in low for k in ("courier", "mono", "consolas")):
        fam = "cour"
    else:
        fam = "helv"
    return fam, bold, italic


def _text_info(obj):
    """dict for an upright, visible text object, else None"""
    try:
        if pdfium_c.FPDFTextObj_GetTextRenderMode(obj.raw) in (3, 7):
            return None
    except Exception:
        pass
    m = obj.get_matrix()
    a, b, c, d = m.a, m.b, m.c, m.d
    if abs(b) > 0.02 * abs(a) or abs(c) > 0.2 * abs(d) or a * d <= 0:
        return None
    text = (obj.extract() or "").replace("\r", " ").replace("\n", " ").strip("\x00")
    if not text.strip():
        return None
    l, bt, r, t = obj.get_bounds()
    size = float(obj.get_font_size()) * math.sqrt(abs(a * d - b * c))
    if size < 1.5:
        return None
    try:
        fname = obj.get_font().get_base_name()
    except Exception:
        fname = ""
    fam, bold, italic = _look(fname)
    return {"text": text, "l": l, "b": bt, "r": r, "t": t, "ox": m.e, "oy": m.f, "size": size,
            "font": fam, "bold": bold, "italic": italic, "color": _fill_rgb(obj)}


def hit_text(opts_json, _):
    o = json.loads(opts_json)
    if _DOC is None:
        raise ValueError("NO_DOCUMENT")
    idx = int(o["index"])
    x, y = float(o["x"]), float(o["y"])
    page = _DOC[idx]
    tp = page.get_textpage()
    objs = []
    best = None
    try:
        g = _geom(page)
        if g["rot"] != 0:
            return {"found": False, "reason": "rotated"}
        objs = list(page.get_objects(filter=[pdfium_c.FPDF_PAGEOBJ_TEXT], max_depth=0, textpage=tp))
        for i, obj in enumerate(objs):
            try:
                info = _text_info(obj)
            except Exception:
                info = None
            if not info:
                continue
            x0, y0 = _to_view(g, info["l"], info["t"])
            x1, y1 = _to_view(g, info["r"], info["b"])
            pad = 2.0
            if x0 - pad <= x <= x1 + pad and y0 - pad <= y <= y1 + pad:
                area = (x1 - x0) * (y1 - y0)
                if best is None or area < best["area"]:
                    bx, by = _to_view(g, info["ox"], info["oy"])
                    best = {"area": area, "index": i, "text": info["text"], "x": bx, "baseline": by,
                            "bx": x0, "by": y0, "bw": x1 - x0, "bh": y1 - y0, "size": info["size"],
                            "font": info["font"], "bold": info["bold"], "italic": info["italic"], "color": info["color"]}
    finally:
        for ob in objs:
            try:
                ob.close()
            except Exception:
                pass
        objs = []
        gc.collect()
        tp.close()
        page.close()
    if not best:
        return {"found": False, "reason": "none"}
    best.pop("area")
    best["found"] = True
    return best


# ------------------------------------------------------------------ drawing

_STD = {
    ("helv", False, False): b"Helvetica", ("helv", True, False): b"Helvetica-Bold",
    ("helv", False, True): b"Helvetica-Oblique", ("helv", True, True): b"Helvetica-BoldOblique",
    ("times", False, False): b"Times-Roman", ("times", True, False): b"Times-Bold",
    ("times", False, True): b"Times-Italic", ("times", True, True): b"Times-BoldItalic",
    ("cour", False, False): b"Courier", ("cour", True, False): b"Courier-Bold",
    ("cour", False, True): b"Courier-Oblique", ("cour", True, True): b"Courier-BoldOblique",
}


def _font(doc, fam, bold, italic):
    key = (id(doc), fam, bool(bold), bool(italic))
    if key not in _FONTS:
        name = _STD.get((fam if fam in ("times", "cour") else "helv", bool(bold), bool(italic)), b"Helvetica")
        _FONTS[key] = pdfium_c.FPDFText_LoadStandardFont(doc.raw, name)
    return _FONTS[key]


def _wide(s):
    b = s.encode("utf-16-le") + b"\x00\x00"
    arr = (ctypes.c_ushort * (len(b) // 2)).from_buffer_copy(b)
    return arr


def _to_winansi(s):
    """text the standard fonts can draw (Latin-1 plus a few common symbols)"""
    return s


def _add_text(doc, page, g, a, keep):
    size = max(1.0, float(a.get("size", 14)))
    lines = str(a.get("text", "")).split("\n")
    r, gr, b = _rgb(a.get("color"))
    al = _alpha(a.get("opacity", 1))
    c, s = _rot_matrix(g)
    font = _font(doc, a.get("font", "helv"), a.get("bold"), a.get("italic"))
    x = float(a["x"])
    top = float(a["y"])
    for i, line in enumerate(lines):
        if not line.strip():
            continue
        base_y = top + size * 0.9 + i * size * 1.2
        X, Y = _to_pdf(g, x, base_y)
        obj = pdfium_c.FPDFPageObj_CreateTextObj(doc.raw, font, size)
        w = _wide(line)
        keep.append(w)
        pdfium_c.FPDFText_SetText(obj, w)
        pdfium_c.FPDFPageObj_SetFillColor(obj, r, gr, b, al)
        pdfium_c.FPDFPageObj_Transform(obj, c, s, -s, c, X, Y)
        pdfium_c.FPDFPage_InsertObject(page.raw, obj)
        if a.get("underline"):
            _line_path(page, g, [[x, base_y + size * 0.12], [x + float(a.get("w", len(line) * size * 0.5)), base_y + size * 0.12]],
                       a.get("color"), max(0.6, size / 16.0), 1, False, None)


def _add_rect(page, g, a):
    x, y, w, h = float(a["x"]), float(a["y"]), float(a["w"]), float(a["h"])
    X0, Y0 = _to_pdf(g, x, y)
    X1, Y1 = _to_pdf(g, x + w, y + h)
    left, bottom = min(X0, X1), min(Y0, Y1)
    obj = pdfium_c.FPDFPageObj_CreateNewRect(left, bottom, abs(X1 - X0), abs(Y1 - Y0))
    fill, stroke = a.get("fill"), a.get("stroke")
    if fill:
        fr, fg, fb = _rgb(fill)
        pdfium_c.FPDFPageObj_SetFillColor(obj, fr, fg, fb, _alpha(a.get("fillOpacity", 1)))
    if stroke:
        sr, sg, sb = _rgb(stroke)
        pdfium_c.FPDFPageObj_SetStrokeColor(obj, sr, sg, sb, _alpha(a.get("strokeOpacity", 1)))
        pdfium_c.FPDFPageObj_SetStrokeWidth(obj, float(a.get("strokeWidth", 1)))
    pdfium_c.FPDFPath_SetDrawMode(obj, 1 if fill else 0, bool(stroke))
    pdfium_c.FPDFPage_InsertObject(page.raw, obj)


def _line_path(page, g, pts, color, width, opacity, closed, fill):
    if not pts:
        return
    pts = [list(map(float, p)) for p in pts]
    if len(pts) == 1:
        pts.append([pts[0][0] + 0.01, pts[0][1]])
    X, Y = _to_pdf(g, pts[0][0], pts[0][1])
    obj = pdfium_c.FPDFPageObj_CreateNewPath(X, Y)
    for p in pts[1:]:
        X, Y = _to_pdf(g, p[0], p[1])
        pdfium_c.FPDFPath_LineTo(obj, X, Y)
    if closed:
        pdfium_c.FPDFPath_Close(obj)
    r, gr, b = _rgb(color)
    al = _alpha(opacity)
    pdfium_c.FPDFPageObj_SetStrokeColor(obj, r, gr, b, al)
    pdfium_c.FPDFPageObj_SetStrokeWidth(obj, max(0.1, float(width)))
    pdfium_c.FPDFPageObj_SetLineCap(obj, 1)
    pdfium_c.FPDFPageObj_SetLineJoin(obj, 1)
    if fill:
        fr, fg, fb = _rgb(fill)
        pdfium_c.FPDFPageObj_SetFillColor(obj, fr, fg, fb, al)
    pdfium_c.FPDFPath_SetDrawMode(obj, 1 if fill else 0, True)
    pdfium_c.FPDFPage_InsertObject(page.raw, obj)


def _add_paths(page, g, a):
    for pts in a.get("paths", []):
        _line_path(page, g, pts, a.get("color"), a.get("width", 2), a.get("opacity", 1), a.get("closed"), a.get("fill"))


def _add_image(doc, page, g, a):
    raw = a.get("data", "")
    if "," in raw:
        raw = raw.split(",", 1)[1]
    im = Image.open(io.BytesIO(base64.b64decode(raw)))
    im.load()
    if im.mode not in ("RGB", "RGBA"):
        im = im.convert("RGBA" if "transparency" in im.info or im.mode in ("LA", "P") else "RGB")
    x, y, w, h = float(a["x"]), float(a["y"]), float(a["w"]), float(a["h"])
    c, s = _rot_matrix(g)
    X, Y = _to_pdf(g, x, y + h)             # bottom-left corner of the picture as seen on screen
    bm = pdfium.PdfBitmap.from_pil(im)
    pimg = pdfium.PdfImage.new(doc)
    pimg.set_bitmap(bm)
    pimg.set_matrix(pdfium.PdfMatrix(w * c, w * s, -h * s, h * c, X, Y))
    page.insert_obj(pimg)
    bm.close()


def _apply_page(doc, page, entry, keep):
    g = _geom(page)
    removals = sorted(set(int(i) for i in entry.get("remove", [])))
    if removals:
        tp = page.get_textpage()
        objs = list(page.get_objects(filter=[pdfium_c.FPDF_PAGEOBJ_TEXT], max_depth=0, textpage=tp))
        for i in removals:
            if 0 <= i < len(objs):
                try:
                    page.remove_obj(objs[i])
                except Exception:
                    pass
        for i, ob in enumerate(objs):
            if i not in removals:
                try:
                    ob.close()
                except Exception:
                    pass
        objs = []
        gc.collect()
        tp.close()
    for a in entry.get("anns", []):
        t = a.get("type")
        if t == "text":
            _add_text(doc, page, g, a, keep)
        elif t == "rect":
            _add_rect(page, g, a)
        elif t == "paths":
            _add_paths(page, g, a)
        elif t == "image":
            _add_image(doc, page, g, a)
    page.gen_content()
    extra = int(entry.get("rot", 0)) % 360
    if extra:
        page.set_rotation((g["rot"] + extra) % 360)


def export(opts_json, _):
    o = json.loads(opts_json)
    if _BYTES is None:
        raise ValueError("NO_DOCUMENT")
    entries = o["pages"]
    if not entries:
        raise ValueError("NO_PAGES")
    src = _open_bytes(_BYTES)
    srcs = [e.get("src") for e in entries]
    in_place = all(s is not None for s in srcs) and all(srcs[i] < srcs[i + 1] for i in range(len(srcs) - 1))
    keep = []
    _progress(5, "Applying your edits...")
    if in_place:
        doc = src
        wanted = set(srcs)
        for i in range(len(doc) - 1, -1, -1):
            if i not in wanted:
                del doc[i]
    else:
        doc = pdfium.PdfDocument.new()
        for e in entries:
            if e.get("src") is None:
                doc.new_page(float(e.get("w", 595.28)), float(e.get("h", 841.89)))
            else:
                doc.import_pages(src, [int(e["src"])])
    total = len(entries)
    for k, e in enumerate(entries):
        page = doc[k]
        try:
            _apply_page(doc, page, e, keep)
        finally:
            page.close()
        _progress(5 + 85.0 * (k + 1) / total, "Page %d of %d" % (k + 1, total))
    buf = io.BytesIO()
    doc.save(buf)
    out = buf.getvalue()
    doc.close()
    if doc is not src:
        src.close()
    keep.clear()
    _progress(100, "Done")
    return {"data": out, "pages": total, "size": len(out)}
