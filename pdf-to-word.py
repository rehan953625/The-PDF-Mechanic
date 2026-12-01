"""
pdf-to-word.py — Client-side Python PDF to Word (.docx) engine for The PDF Mechanic.
Runs in-browser via Pyodide WebAssembly using only pypdfium2 + Python standard library.

Supports two conversion modes:
  - 'exact'   : Layout-preserving editable DOCX. Places editable, borderless, transparent
                Word textboxes (DrawingML + VML fallback) at exact PDF (x, y) coordinates
                with preserved font family, font size, bold/italic, and RGB color, layered
                over the page's non-text graphics/images/borders.
  - 'flowing' : Clean reflowable DOCX with headings, styled paragraphs, alignment,
                auto-detected Word tables, and extracted inline images.
"""

import ctypes
import io
import re
import struct
import zipfile
import zlib
from xml.sax.saxutils import escape as xml_escape

import pypdfium2 as pdfium
import pypdfium2.raw as pdfium_c

MAX_PAGES = 300
EMU_PER_PT = 12700
TWIPS_PER_PT = 20

# FPDF_PAGEOBJ constants
OBJ_TEXT = 1
OBJ_PATH = 2
OBJ_IMAGE = 3
OBJ_SHADING = 4
OBJ_FORM = 5

# Font flag bitmasks from PDF spec
FLAG_FIXED_PITCH = 1 << 0
FLAG_SERIF = 1 << 1
FLAG_ITALIC = 1 << 6

_XML_INVALID_RE = re.compile(r"[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]")


def _clean_xml_text(s):
    if not s:
        return ""
    return _XML_INVALID_RE.sub("", s)


def _normalize_args(*args, **kwargs):
    """Accept flexible py-tool.js argument ordering and Pyodide JsProxy objects."""
    data = kwargs.get("data") or kwargs.get("file_bytes") or kwargs.get("pdf_bytes")
    options = kwargs.get("options") or kwargs.get("opts")
    progress = kwargs.get("progress") or kwargs.get("on_progress") or kwargs.get("cb")

    for a in args:
        if a is None:
            continue
        if callable(a):
            progress = a
            continue
        if hasattr(a, "to_py"):
            try:
                a = a.to_py()
            except Exception:
                pass
        if isinstance(a, dict):
            options = a
        elif isinstance(a, (bytes, bytearray, memoryview)):
            data = bytes(a)

    if data is not None and not isinstance(data, bytes):
        data = bytes(data)
    return data, (options if isinstance(options, dict) else {}), progress


def _report(progress, pct, label):
    if callable(progress):
        try:
            progress(float(pct), str(label))
        except Exception:
            pass


def _open_pdf(data):
    if not data:
        raise ValueError("INVALID_PDF")
    try:
        doc = pdfium.PdfDocument(data)
    except Exception as exc:
        msg = str(exc).lower()
        if "password" in msg or "encrypt" in msg or "security" in msg:
            raise ValueError("ENCRYPTED_PDF") from exc
        raise ValueError("INVALID_PDF") from exc
    if len(doc) == 0:
        doc.close()
        raise ValueError("INVALID_PDF")
    if len(doc) > MAX_PAGES:
        doc.close()
        raise ValueError("TOO_MANY_PAGES")
    return doc


def _parse_page_range(spec, total_pages):
    if not spec or str(spec).strip().lower() == "all":
        return list(range(total_pages))
    selected = []
    seen = set()
    parts = [p.strip() for p in str(spec).split(",") if p.strip()]
    if not parts:
        raise ValueError("BAD_PAGE_RANGE")
    for part in parts:
        if "-" in part:
            bounds = part.split("-", 1)
            try:
                start = int(bounds[0].strip())
                end = int(bounds[1].strip())
            except ValueError as exc:
                raise ValueError("BAD_PAGE_RANGE") from exc
            if start < 1 or end < start or end > total_pages:
                raise ValueError("BAD_PAGE_RANGE")
            for p in range(start - 1, end):
                if p not in seen:
                    seen.add(p)
                    selected.append(p)
        else:
            try:
                idx = int(part)
            except ValueError as exc:
                raise ValueError("BAD_PAGE_RANGE") from exc
            if idx < 1 or idx > total_pages:
                raise ValueError("BAD_PAGE_RANGE")
            if (idx - 1) not in seen:
                seen.add(idx - 1)
                selected.append(idx - 1)
    if not selected:
        raise ValueError("BAD_PAGE_RANGE")
    return selected


def _map_font_family(font_name, flags):
    low = (font_name or "").lower()
    if (flags & FLAG_FIXED_PITCH) or any(k in low for k in ("courier", "mono", "consolas", "menlo", "code")):
        return "Courier New"
    if (flags & FLAG_SERIF) or any(k in low for k in ("times", "georgia", "garamond", "cambria", "serif", "palatino", "book")):
        return "Times New Roman"
    if "calibri" in low:
        return "Calibri"
    return "Arial"


def _detect_bold_italic(font_name, flags, weight):
    low = (font_name or "").lower()
    is_bold = (weight >= 600) or any(k in low for k in ("bold", "black", "heavy", "semibold", "demi", "extrabold"))
    is_italic = bool(flags & FLAG_ITALIC) or any(k in low for k in ("italic", "oblique", "slant"))
    return is_bold, is_italic


def _extract_page_chars(page):
    """Extract characters with exact bounding boxes, font size, family, style, and RGB color."""
    page_w, page_h = page.get_size()
    textpage = page.get_textpage()
    raw_tp = textpage.raw
    n = pdfium_c.FPDFText_CountChars(raw_tp)
    if n <= 0:
        textpage.close()
        return [], page_w, page_h

    chars = []
    left_c = ctypes.c_double()
    right_c = ctypes.c_double()
    bottom_c = ctypes.c_double()
    top_c = ctypes.c_double()
    r_c = ctypes.c_uint()
    g_c = ctypes.c_uint()
    b_c = ctypes.c_uint()
    a_c = ctypes.c_uint()
    flags_c = ctypes.c_int()
    name_buf = ctypes.create_string_buffer(128)

    for i in range(n):
        uni = pdfium_c.FPDFText_GetUnicode(raw_tp, i)
        if uni == 0 or uni in (0xFEFF,):
            continue
        ch = chr(uni)
        if ch in ("\r", "\n"):
            continue

        ok_box = pdfium_c.FPDFText_GetCharBox(
            raw_tp, i,
            ctypes.byref(left_c), ctypes.byref(right_c),
            ctypes.byref(bottom_c), ctypes.byref(top_c),
        )
        if not ok_box:
            continue

        x0 = float(left_c.value)
        x1 = float(right_c.value)
        y_top = page_h - float(top_c.value)
        y_bot = page_h - float(bottom_c.value)

        if x1 < x0:
            x0, x1 = x1, x0
        if y_bot < y_top:
            y_top, y_bot = y_bot, y_top

        fsize = float(pdfium_c.FPDFText_GetFontSize(raw_tp, i))
        if fsize <= 0.5 or fsize > 200:
            fsize = max(6.0, min(72.0, (y_bot - y_top) * 1.15))

        flags_c.value = 0
        flen = pdfium_c.FPDFText_GetFontInfo(raw_tp, i, name_buf, 128, ctypes.byref(flags_c))
        fname = name_buf.raw[: max(0, flen - 1)].decode("latin-1", errors="ignore") if flen > 1 else ""
        flags = int(flags_c.value)

        weight = int(pdfium_c.FPDFText_GetFontWeight(raw_tp, i))
        family = _map_font_family(fname, flags)
        bold, italic = _detect_bold_italic(fname, flags, weight)

        ok_col = pdfium_c.FPDFText_GetFillColor(
            raw_tp, i,
            ctypes.byref(r_c), ctypes.byref(g_c), ctypes.byref(b_c), ctypes.byref(a_c),
        )
        if ok_col:
            color = f"{int(r_c.value):02X}{int(g_c.value):02X}{int(b_c.value):02X}"
        else:
            color = "000000"

        chars.append({
            "ch": ch,
            "x0": x0,
            "x1": x1,
            "top": y_top,
            "bot": y_bot,
            "size": round(fsize * 2) / 2.0,  # 0.5pt precision
            "family": family,
            "bold": bold,
            "italic": italic,
            "color": color,
        })

    textpage.close()
    # Calibrate page-level CTM font scaling (e.g. Chromium PDFs report 96-DPI size with 0.75 CTM)
    ratios = []
    for c in chars:
        ch = c["ch"]
        if ch in "ABCDEFGHIKLMNOPRSTUVWXYZ0123456789":
            bh = c["bot"] - c["top"]
            if bh > 2.5 and c["size"] > 2.0:
                ratios.append((bh / 0.715) / c["size"])
    if ratios:
        ratios.sort()
        med_ratio = ratios[len(ratios) // 2]
        if 0.68 <= med_ratio <= 0.82:
            scale_f = 0.75
        elif med_ratio < 0.88 or med_ratio > 1.14:
            scale_f = med_ratio
        else:
            scale_f = 1.0
        if scale_f != 1.0:
            for c in chars:
                c["size"] = max(5.5, round(c["size"] * scale_f * 2) / 2.0)
    return chars, page_w, page_h


def _group_chars_into_spans(chars):
    """Group characters into horizontal lines, then split by wide column gaps into positioned spans."""
    if not chars:
        return []

    # Sort roughly top-to-bottom, then left-to-right
    sorted_chars = sorted(chars, key=lambda c: (round(c["top"] / 2.0), c["x0"]))
    lines = []

    for c in sorted_chars:
        if c["ch"].isspace() and (c["x1"] - c["x0"]) < 0.01:
            continue
        cy = 0.5 * (c["top"] + c["bot"])
        placed = False
        for line in reversed(lines[-12:]):
            tol = max(2.5, min(line["avg_size"], c["size"]) * 0.45)
            if abs(cy - line["cy"]) <= tol:
                line["chars"].append(c)
                n = len(line["chars"])
                line["cy"] = (line["cy"] * (n - 1) + cy) / n
                line["avg_size"] = (line["avg_size"] * (n - 1) + c["size"]) / n
                placed = True
                break
        if not placed:
            lines.append({"cy": cy, "avg_size": c["size"], "chars": [c]})

    lines.sort(key=lambda ln: ln["cy"])

    spans = []
    for line in lines:
        lchars = sorted(line["chars"], key=lambda c: c["x0"])
        if not lchars:
            continue

        # Split line into separate positioned blocks whenever horizontal gap is wide (columns / table cells)
        segments = []
        cur = [lchars[0]]
        for prev, nxt in zip(lchars, lchars[1:]):
            gap = nxt["x0"] - prev["x1"]
            ref_size = max(prev["size"], nxt["size"], 8.0)
            # Wide column gap threshold (~1.35 * font size)
            if gap > ref_size * 1.35:
                segments.append(cur)
                cur = [nxt]
            else:
                cur.append(nxt)
        segments.append(cur)

        for seg in segments:
            # Trim leading/trailing pure whitespace
            while seg and seg[0]["ch"].isspace():
                seg.pop(0)
            while seg and seg[-1]["ch"].isspace():
                seg.pop()
            if not seg:
                continue

            runs = []
            cur_run = None
            prev_c = None
            for c in seg:
                # Insert synthetic space if two non-space chars have a word gap
                need_space = False
                if prev_c is not None and not prev_c["ch"].isspace() and not c["ch"].isspace():
                    gap = c["x0"] - prev_c["x1"]
                    if gap > max(2.0, prev_c["size"] * 0.26):
                        need_space = True

                style_key = (c["family"], c["size"], c["bold"], c["italic"], c["color"])
                if cur_run is None or cur_run["key"] != style_key:
                    if need_space and cur_run is not None:
                        cur_run["text"] += " "
                    cur_run = {
                        "key": style_key,
                        "family": c["family"],
                        "size": c["size"],
                        "bold": c["bold"],
                        "italic": c["italic"],
                        "color": c["color"],
                        "text": c["ch"],
                    }
                    runs.append(cur_run)
                else:
                    if need_space:
                        cur_run["text"] += " "
                    cur_run["text"] += c["ch"]
                prev_c = c

            full_text = "".join(r["text"] for r in runs).strip()
            if not full_text:
                continue

            x0 = min(c["x0"] for c in seg)
            x1 = max(c["x1"] for c in seg)
            top = min(c["top"] for c in seg)
            bot = max(c["bot"] for c in seg)
            max_size = max(r["size"] for r in runs)

            spans.append({
                "x0": x0,
                "x1": x1,
                "top": top,
                "bot": bot,
                "size": max_size,
                "text": full_text,
                "runs": runs,
            })

    return spans


def _encode_png_rgba(width, height, bgra_bytes, stride):
    """Pure-Python PNG encoder from BGRA bitmap buffer (zero Pillow dependency)."""
    raw_rows = bytearray()
    row_bytes = width * 4
    for y in range(height):
        raw_rows.append(0)  # PNG filter type 0 (None)
        offset = y * stride
        row = bgra_bytes[offset : offset + row_bytes]
        # Convert BGRA -> RGBA in fast slice steps
        rgba = bytearray(row)
        rgba[0::4], rgba[2::4] = row[2::4], row[0::4]
        raw_rows.extend(rgba)

    def _chunk(ctype, payload):
        crc = zlib.crc32(ctype + payload) & 0xFFFFFFFF
        return struct.pack(">I", len(payload)) + ctype + payload + struct.pack(">I", crc)

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    idat = zlib.compress(bytes(raw_rows), level=6)
    return b"\x89PNG\r\n\x1a\n" + _chunk(b"IHDR", ihdr) + _chunk(b"IDAT", idat) + _chunk(b"IEND", b"")


def _encode_png_rgb_from_bgra(width, height, buf_bytes, stride, n_channels=4):
    """Pure-Python RGB PNG encoder supporting both 3-channel BGR and 4-channel BGRA bitmaps."""
    raw_rows = bytearray()
    step = 3 if n_channels == 3 else 4
    row_bytes = width * step
    for y in range(height):
        raw_rows.append(0)
        offset = y * stride
        row = buf_bytes[offset : offset + row_bytes]
        rgb = bytearray(width * 3)
        rgb[0::3] = row[2::step]  # R
        rgb[1::3] = row[1::step]  # G
        rgb[2::3] = row[0::step]  # B
        raw_rows.extend(rgb)

    def _chunk(ctype, payload):
        crc = zlib.crc32(ctype + payload) & 0xFFFFFFFF
        return struct.pack(">I", len(payload)) + ctype + payload + struct.pack(">I", crc)

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    idat = zlib.compress(bytes(raw_rows), level=6)
    return b"\x89PNG\r\n\x1a\n" + _chunk(b"IHDR", ihdr) + _chunk(b"IDAT", idat) + _chunk(b"IEND", b"")


def _render_non_text_background_png(data, page_index, dpi=150):
    """Clone doc, remove text objects on page_index, and render remaining graphics/images as PNG."""
    doc = pdfium.PdfDocument(data)
    try:
        page = doc[page_index]
        raw_page = page.raw
        obj_count = pdfium_c.FPDFPage_CountObjects(raw_page)
        has_non_text = False
        to_remove = []

        for idx in range(obj_count):
            obj = pdfium_c.FPDFPage_GetObject(raw_page, idx)
            otype = pdfium_c.FPDFPageObj_GetType(obj)
            if otype == OBJ_TEXT:
                to_remove.append(obj)
            elif otype in (OBJ_PATH, OBJ_IMAGE, OBJ_SHADING, OBJ_FORM):
                has_non_text = True

        if not has_non_text:
            page.close()
            return None

        for obj in to_remove:
            pdfium_c.FPDFPage_RemoveObject(raw_page, obj)
        if to_remove:
            pdfium_c.FPDFPage_GenerateContent(raw_page)

        scale = dpi / 72.0
        bitmap = page.render(scale=scale)
        w = bitmap.width
        h = bitmap.height
        stride = bitmap.stride
        buf_bytes = bytes(bitmap.buffer)
        png = _encode_png_rgb_from_bgra(w, h, buf_bytes, stride, getattr(bitmap, 'n_channels', 3))
        bitmap.close()
        page.close()
        return png
    finally:
        doc.close()


def _render_full_page_png(page, dpi=150):
    """Render entire page (for scanned pages with no selectable text)."""
    scale = dpi / 72.0
    bitmap = page.render(scale=scale)
    w = bitmap.width
    h = bitmap.height
    stride = bitmap.stride
    buf_bytes = bytes(bitmap.buffer)
    png = _encode_png_rgb_from_bgra(w, h, buf_bytes, stride, getattr(bitmap, 'n_channels', 3))
    bitmap.close()
    return png


def _extract_embedded_images(doc, page):
    """Extract embedded images on a page for flowing mode."""
    raw_page = page.raw
    raw_doc = doc.raw
    obj_count = pdfium_c.FPDFPage_CountObjects(raw_page)
    page_w, page_h = page.get_size()
    results = []

    l_c, b_c, r_c, t_c = ctypes.c_float(), ctypes.c_float(), ctypes.c_float(), ctypes.c_float()
    for idx in range(obj_count):
        obj = pdfium_c.FPDFPage_GetObject(raw_page, idx)
        if pdfium_c.FPDFPageObj_GetType(obj) != OBJ_IMAGE:
            continue
        if not pdfium_c.FPDFPageObj_GetBounds(obj, ctypes.byref(l_c), ctypes.byref(b_c), ctypes.byref(r_c), ctypes.byref(t_c)):
            continue
        w_pt = max(1.0, float(r_c.value - l_c.value))
        h_pt = max(1.0, float(t_c.value - b_c.value))
        if w_pt < 18 or h_pt < 18:
            continue
        bmp = pdfium_c.FPDFImageObj_GetRenderedBitmap(raw_doc, raw_page, obj)
        if not bmp:
            continue
        try:
            bw = pdfium_c.FPDFBitmap_GetWidth(bmp)
            bh = pdfium_c.FPDFBitmap_GetHeight(bmp)
            stride = pdfium_c.FPDFBitmap_GetStride(bmp)
            buf_ptr = pdfium_c.FPDFBitmap_GetBuffer(bmp)
            if bw > 0 and bh > 0 and buf_ptr:
                raw_bytes = ctypes.string_at(buf_ptr, stride * bh)
                png = _encode_png_rgba(bw, bh, raw_bytes, stride)
                results.append({
                    "png": png,
                    "w_pt": min(w_pt, page_w - 72.0),
                    "h_pt": min(h_pt, page_h - 72.0),
                    "top": page_h - float(t_c.value),
                })
        finally:
            pdfium_c.FPDFBitmap_Destroy(bmp)
    return results


def _run_xml(run, ensure_dark_on_white=False):
    text = _clean_xml_text(run["text"])
    if not text:
        return ""
    color = run["color"]
    if ensure_dark_on_white and len(color) == 6:
        try:
            r_v, g_v, b_v = int(color[0:2], 16), int(color[2:4], 16), int(color[4:6], 16)
            if r_v > 215 and g_v > 215 and b_v > 215:
                color = "0F172A"
        except ValueError:
            pass
    sz = max(10, int(round(run["size"] * 2)))  # half-points
    fam = xml_escape(run["family"])
    rpr = [
        f'<w:rFonts w:ascii="{fam}" w:hAnsi="{fam}" w:cs="{fam}"/>',
        f'<w:sz w:val="{sz}"/>',
        f'<w:szCs w:val="{sz}"/>',
        f'<w:color w:val="{color}"/>',
    ]
    if run["bold"]:
        rpr.append("<w:b/><w:bCs/>")
    if run["italic"]:
        rpr.append("<w:i/><w:iCs/>")
    return f'<w:r><w:rPr>{"".join(rpr)}</w:rPr><w:t xml:space="preserve">{xml_escape(text)}</w:t></w:r>'


def _bg_anchor_xml(rid, doc_pr_id, w_pt, h_pt):
    cx = int(round(w_pt * EMU_PER_PT))
    cy = int(round(h_pt * EMU_PER_PT))
    return (
        f'<w:r><w:drawing>'
        f'<wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" '
        f'relativeHeight="251658240" behindDoc="1" locked="0" layoutInCell="1" allowOverlap="1">'
        f'<wp:simplePos x="0" y="0"/>'
        f'<wp:positionH relativeFrom="page"><wp:posOffset>0</wp:posOffset></wp:positionH>'
        f'<wp:positionV relativeFrom="page"><wp:posOffset>0</wp:posOffset></wp:positionV>'
        f'<wp:extent cx="{cx}" cy="{cy}"/>'
        f'<wp:effectExtent l="0" t="0" r="0" b="0"/>'
        f'<wp:wrapNone/>'
        f'<wp:docPr id="{doc_pr_id}" name="PageBackground{doc_pr_id}"/>'
        f'<wp:cNvGraphicFramePr><a:graphicFrameLocks xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" noChangeAspect="1"/></wp:cNvGraphicFramePr>'
        f'<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">'
        f'<a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">'
        f'<pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">'
        f'<pic:nvPicPr><pic:cNvPr id="0" name="bg.png"/><pic:cNvPicPr/></pic:nvPicPr>'
        f'<pic:blipFill><a:blip r:embed="{rid}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>'
        f'<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="{cx}" cy="{cy}"/></a:xfrm>'
        f'<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>'
        f'</pic:pic></a:graphicData></a:graphic></wp:anchor></w:drawing></w:r>'
    )


def _inline_image_xml(rid, doc_pr_id, w_pt, h_pt):
    cx = int(round(w_pt * EMU_PER_PT))
    cy = int(round(h_pt * EMU_PER_PT))
    return (
        f'<w:p><w:pPr><w:spacing w:before="80" w:after="120"/></w:pPr><w:r><w:drawing>'
        f'<wp:inline distT="0" distB="0" distL="0" distR="0">'
        f'<wp:extent cx="{cx}" cy="{cy}"/>'
        f'<wp:docPr id="{doc_pr_id}" name="Image{doc_pr_id}"/>'
        f'<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">'
        f'<a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">'
        f'<pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">'
        f'<pic:nvPicPr><pic:cNvPr id="0" name="img.png"/><pic:cNvPicPr/></pic:nvPicPr>'
        f'<pic:blipFill><a:blip r:embed="{rid}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>'
        f'<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="{cx}" cy="{cy}"/></a:xfrm>'
        f'<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>'
        f'</pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>'
    )


def _textbox_xml(span, doc_pr_id, page_w, page_h, max_right_pt=None):
    """Build dual DrawingML (Word/Google Docs) + VML (LibreOffice) borderless positioned textbox."""
    x_pt = max(0.0, span["x0"] - 1.0)
    # Offset upward slightly for standard font ascent/leading above cap-height
    y_pt = max(0.0, span["top"] - max(1.5, span["size"] * 0.22))
    raw_w = max(10.0, span["x1"] - span["x0"])
    limit_right = max_right_pt if max_right_pt is not None else (page_w - 4.0)
    avail_w = max(raw_w + 8.0, limit_right - x_pt)
    w_pt = min(avail_w, max(raw_w * 1.28 + 14.0, raw_w + 18.0))
    raw_h = max(span["bot"] - span["top"], span["size"] * 1.15)
    h_pt = min(page_h - y_pt, raw_h * 1.45 + 4.0)

    x_emu = int(round(x_pt * EMU_PER_PT))
    y_emu = int(round(y_pt * EMU_PER_PT))
    cx = int(round(w_pt * EMU_PER_PT))
    cy = int(round(h_pt * EMU_PER_PT))

    runs_xml = "".join(_run_xml(r) for r in span["runs"])
    inner_p = f'<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="240" w:lineRule="auto"/></w:pPr>{runs_xml}</w:p>'

    # DrawingML (modern Microsoft Word & Google Docs)
    dml = (
        f'<w:drawing>'
        f'<wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" '
        f'relativeHeight="{251659264 + doc_pr_id}" behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1">'
        f'<wp:simplePos x="0" y="0"/>'
        f'<wp:positionH relativeFrom="page"><wp:posOffset>{x_emu}</wp:posOffset></wp:positionH>'
        f'<wp:positionV relativeFrom="page"><wp:posOffset>{y_emu}</wp:posOffset></wp:positionV>'
        f'<wp:extent cx="{cx}" cy="{cy}"/>'
        f'<wp:effectExtent l="0" t="0" r="0" b="0"/>'
        f'<wp:wrapNone/>'
        f'<wp:docPr id="{doc_pr_id}" name="TextBox{doc_pr_id}"/>'
        f'<wp:cNvGraphicFramePr><a:graphicFrameLocks xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"/></wp:cNvGraphicFramePr>'
        f'<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">'
        f'<a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape">'
        f'<wps:wsp>'
        f'<wps:cNvSpPr txBox="1"/>'
        f'<wps:spPr>'
        f'<a:xfrm><a:off x="0" y="0"/><a:ext cx="{cx}" cy="{cy}"/></a:xfrm>'
        f'<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>'
        f'<a:noFill/>'
        f'<a:ln><a:noFill/></a:ln>'
        f'</wps:spPr>'
        f'<wps:txbx><w:txbxContent>{inner_p}</w:txbxContent></wps:txbx>'
        f'<wps:bodyPr rot="0" vert="horz" wrap="none" lIns="0" tIns="0" rIns="0" bIns="0" anchor="t" anchorCtr="0">'
        f'<a:spAutoFit/>'
        f'</wps:bodyPr>'
        f'</wps:wsp>'
        f'</a:graphicData></a:graphic></wp:anchor></w:drawing>'
    )

    # VML fallback (LibreOffice Writer & legacy Word)
    vml_style = (
        f"position:absolute;margin-left:{x_pt:.2f}pt;margin-top:{y_pt:.2f}pt;"
        f"width:{w_pt:.2f}pt;height:{h_pt:.2f}pt;z-index:{doc_pr_id};"
        f"mso-position-horizontal-relative:page;mso-position-vertical-relative:page"
    )
    vml = (
        f'<w:pict>'
        f'<v:shape id="tb_{doc_pr_id}" type="#_x0000_t202" style="{vml_style}" filled="f" stroked="f">'
        f'<v:textbox inset="0,0,0,0"><w:txbxContent>{inner_p}</w:txbxContent></v:textbox>'
        f'</v:shape></w:pict>'
    )

    return (
        f'<w:r><mc:AlternateContent>'
        f'<mc:Choice Requires="wps">{dml}</mc:Choice>'
        f'<mc:Fallback>{vml}</mc:Fallback>'
        f'</mc:AlternateContent></w:r>'
    )


def _sect_pr_xml(w_pt, h_pt, margins_twips=0):
    w_tw = max(1440, int(round(w_pt * TWIPS_PER_PT)))
    h_tw = max(1440, int(round(h_pt * TWIPS_PER_PT)))
    orient = ' w:orient="landscape"' if w_pt > h_pt else ""
    m = int(margins_twips)
    return (
        f'<w:sectPr>'
        f'<w:pgSz w:w="{w_tw}" w:h="{h_tw}"{orient}/>'
        f'<w:pgMar w:top="{m}" w:right="{m}" w:bottom="{m}" w:left="{m}" w:header="0" w:footer="0" w:gutter="0"/>'
        f'</w:sectPr>'
    )


def _build_flowing_page_xml(spans, page_w, images, rels, media, doc_pr_counter):
    """Build clean reflowable paragraphs and auto-detected Word tables for one page."""
    body_parts = []
    tables_found = 0

    # Group spans by vertical line (same Y within 4pt)
    rows = []
    for sp in spans:
        placed = False
        for row in reversed(rows[-6:]):
            if abs(sp["top"] - row["top"]) <= max(3.5, sp["size"] * 0.45):
                row["spans"].append(sp)
                placed = True
                break
        if not placed:
            rows.append({"top": sp["top"], "bot": sp["bot"], "spans": [sp]})

    for row in rows:
        row["spans"].sort(key=lambda s: s["x0"])

    # Detect consecutive multi-column rows as Word tables
    i = 0
    while i < len(rows):
        if len(rows[i]["spans"]) >= 2:
            j = i
            target_cols = len(rows[i]["spans"])
            while j < len(rows) and len(rows[j]["spans"]) == target_cols:
                j += 1
            if (j - i) >= 2:
                tbl_rows = rows[i:j]
                max_cols = max(len(r["spans"]) for r in tbl_rows)
                usable_tw = max(4000, int((page_w - 108.0) * TWIPS_PER_PT))
                col_w = max(800, usable_tw // max_cols)
                tbl_xml = [
                    '<w:tbl><w:tblPr>'
                    '<w:tblBorders>'
                    '<w:top w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>'
                    '<w:left w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>'
                    '<w:bottom w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>'
                    '<w:right w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>'
                    '<w:insideH w:val="single" w:sz="4" w:space="0" w:color="E2E8F0"/>'
                    '<w:insideV w:val="single" w:sz="4" w:space="0" w:color="E2E8F0"/>'
                    '</w:tblBorders>'
                    '</w:tblPr>'
                ]
                for r_idx, r in enumerate(tbl_rows):
                    tbl_xml.append("<w:tr>")
                    for c_idx in range(max_cols):
                        cell_runs = ""
                        if c_idx < len(r["spans"]):
                            cell_runs = "".join(_run_xml(rn, ensure_dark_on_white=True) for rn in r["spans"][c_idx]["runs"])
                        shd = '<w:shd w:val="clear" w:color="auto" w:fill="F1F5F9"/>' if r_idx == 0 else ""
                        tbl_xml.append(
                            f'<w:tc><w:tcPr><w:tcW w:w="{col_w}" w:type="dxa"/>{shd}</w:tcPr>'
                            f'<w:p><w:pPr><w:spacing w:before="40" w:after="40"/></w:pPr>{cell_runs}</w:p></w:tc>'
                        )
                    tbl_xml.append("</w:tr>")
                tbl_xml.append("</w:tbl>")
                body_parts.append("".join(tbl_xml))
                tables_found += 1
                i = j
                continue

        # Standard styled paragraph
        sp = rows[i]["spans"][0]
        all_runs = []
        for s_idx, item in enumerate(rows[i]["spans"]):
            if s_idx > 0:
                all_runs.append({"family": item["runs"][0]["family"], "size": item["size"], "bold": False, "italic": False, "color": "000000", "text": "    "})
            all_runs.extend(item["runs"])

        # Infer horizontal alignment from page coordinates
        left_margin = sp["x0"]
        right_margin = max(0.0, page_w - rows[i]["spans"][-1]["x1"])
        jc = "left"
        if left_margin > page_w * 0.18 and abs(left_margin - right_margin) < page_w * 0.08:
            jc = "center"
        elif left_margin > page_w * 0.55 and right_margin < page_w * 0.15:
            jc = "right"

        after_tw = 140 if sp["size"] >= 14 else 90
        runs_xml = "".join(_run_xml(r, ensure_dark_on_white=True) for r in all_runs)
        body_parts.append(
            f'<w:p><w:pPr><w:jc w:val="{jc}"/><w:spacing w:before="40" w:after="{after_tw}"/></w:pPr>{runs_xml}</w:p>'
        )
        i += 1

    # Append extracted images for this page
    for img in images:
        rid = f"rId{len(rels) + 2}"
        mname = f"media/img_{doc_pr_counter[0]}.png"
        rels.append((rid, mname))
        media[mname] = img["png"]
        body_parts.append(_inline_image_xml(rid, doc_pr_counter[0], img["w_pt"], img["h_pt"]))
        doc_pr_counter[0] += 1

    return "".join(body_parts), tables_found


def _package_docx(body_xml, rels, media):
    """Assemble a valid OOXML .docx zip archive in memory."""
    content_types = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        '<Default Extension="xml" ContentType="application/xml"/>'
        '<Default Extension="png" ContentType="image/png"/>'
        '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
        '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>'
        '</Types>'
    )

    root_rels = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
        '</Relationships>'
    )

    doc_rels_items = [
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'
    ]
    for rid, target in rels:
        doc_rels_items.append(
            f'<Relationship Id="{rid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="{target}"/>'
        )
    doc_rels = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        + "".join(doc_rels_items)
        + '</Relationships>'
    )

    styles_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
        '<w:docDefaults><w:rPrDefault><w:rPr>'
        '<w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:cs="Arial"/>'
        '<w:sz w:val="22"/><w:szCs w:val="22"/>'
        '</w:rPr></w:rPrDefault></w:docDefaults>'
        '<w:style w:type="paragraph" w:default="1" w:styleId="Normal">'
        '<w:name w:val="Normal"/>'
        '</w:style>'
        '</w:styles>'
    )

    document_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<w:document '
        'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" '
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" '
        'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" '
        'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
        'xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture" '
        'xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape" '
        'xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" '
        'xmlns:v="urn:schemas-microsoft-com:vml" '
        'mc:Ignorable="wps">'
        f'<w:body>{body_xml}</w:body>'
        '</w:document>'
    )

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("[Content_Types].xml", content_types.encode("utf-8"))
        zf.writestr("_rels/.rels", root_rels.encode("utf-8"))
        zf.writestr("word/document.xml", document_xml.encode("utf-8"))
        zf.writestr("word/_rels/document.xml.rels", doc_rels.encode("utf-8"))
        zf.writestr("word/styles.xml", styles_xml.encode("utf-8"))
        for mname, mbytes in media.items():
            zf.writestr(f"word/{mname}", mbytes)
    return buf.getvalue()


def analyze_pdf(*args, **kwargs):
    """Inspect PDF page count, dimensions, and whether pages contain selectable text."""
    data, _options, _progress = _normalize_args(*args, **kwargs)
    doc = _open_pdf(data)
    try:
        total = len(doc)
        sample_count = min(total, 5)
        text_pages = 0
        w_pt, h_pt = 595.0, 842.0

        for idx in range(sample_count):
            page = doc[idx]
            if idx == 0:
                w_pt, h_pt = page.get_size()
            tp = page.get_textpage()
            cnt = pdfium_c.FPDFText_CountChars(tp.raw)
            tp.close()
            page.close()
            if cnt >= 10:
                text_pages += 1

        return {
            "pages": total,
            "sampled": sample_count,
            "text_pages": text_pages,
            "likely_scanned": text_pages == 0,
            "width_pt": round(w_pt, 1),
            "height_pt": round(h_pt, 1),
        }
    finally:
        doc.close()


def convert_pdf(*args, **kwargs):
    """Convert PDF bytes to layout-faithful or flowing DOCX bytes."""
    data, options, progress = _normalize_args(*args, **kwargs)
    mode = str(options.get("mode", "exact")).lower()
    if mode not in ("exact", "flowing"):
        mode = "exact"
    page_spec = options.get("pages", "all")
    include_bg = bool(options.get("include_background", True))

    doc = _open_pdf(data)
    try:
        total = len(doc)
        selected = _parse_page_range(page_spec, total)
        num_sel = len(selected)

        body_chunks = []
        rels = []
        media = {}
        doc_pr_counter = [10]
        total_blocks = 0
        total_images = 0
        total_tables = 0
        pages_without_text = 0
        last_size = (595.0, 842.0)

        for step_idx, p_idx in enumerate(selected):
            pct = 8 + int(((step_idx) / max(1, num_sel)) * 84)
            _report(progress, pct, f"Converting page {step_idx + 1} of {num_sel}...")

            page = doc[p_idx]
            chars, page_w, page_h = _extract_page_chars(page)
            last_size = (page_w, page_h)
            spans = _group_chars_into_spans(chars)

            if not spans:
                pages_without_text += 1

            is_last = (step_idx == num_sel - 1)

            if mode == "exact":
                page_runs = []
                # 1. Background visual layer (non-text graphics, borders, banners, images)
                if not spans:
                    # Scanned page: keep crisp full-page image so page isn't blank
                    png = _render_full_page_png(page, dpi=150)
                    rid = f"rId{len(rels) + 2}"
                    mname = f"media/bg_p{p_idx + 1}.png"
                    rels.append((rid, mname))
                    media[mname] = png
                    page_runs.append(_bg_anchor_xml(rid, doc_pr_counter[0], page_w, page_h))
                    doc_pr_counter[0] += 1
                    total_images += 1
                elif include_bg:
                    bg_png = _render_non_text_background_png(data, p_idx, dpi=150)
                    if bg_png:
                        rid = f"rId{len(rels) + 2}"
                        mname = f"media/bg_p{p_idx + 1}.png"
                        rels.append((rid, mname))
                        media[mname] = bg_png
                        page_runs.append(_bg_anchor_xml(rid, doc_pr_counter[0], page_w, page_h))
                        doc_pr_counter[0] += 1
                        total_images += 1

                # 2. Editable positioned textboxes matching exact PDF font size, style, color & (x, y)
                for idx_sp, sp in enumerate(spans):
                    next_x = None
                    for other in spans:
                        if other is sp:
                            continue
                        if abs(other["top"] - sp["top"]) <= max(4.0, sp["size"] * 0.5) and other["x0"] > sp["x1"]:
                            if next_x is None or other["x0"] < next_x:
                                next_x = other["x0"] - 2.0
                    page_runs.append(_textbox_xml(sp, doc_pr_counter[0], page_w, page_h, max_right_pt=next_x))
                    doc_pr_counter[0] += 1
                    total_blocks += 1

                if not is_last:
                    # Per-page section break preserves individual portrait/landscape page dimensions
                    sect = _sect_pr_xml(page_w, page_h, margins_twips=0)
                    body_chunks.append(f'<w:p><w:pPr>{sect}</w:pPr>{"".join(page_runs)}</w:p>')
                else:
                    body_chunks.append(f'<w:p><w:pPr><w:spacing w:before="0" w:after="0"/></w:pPr>{"".join(page_runs)}</w:p>')
            else:
                # Flowing mode: clean editable paragraphs, detected tables, and extracted images
                images = _extract_embedded_images(doc, page)
                total_images += len(images)
                total_blocks += len(spans)
                page_xml, tbl_cnt = _build_flowing_page_xml(spans, page_w, images, rels, media, doc_pr_counter)
                total_tables += tbl_cnt
                body_chunks.append(page_xml)
                if not is_last:
                    body_chunks.append('<w:p><w:r><w:br w:type="page"/></w:r></w:p>')

            page.close()

        if mode == "flowing" and total_blocks == 0 and total_images == 0:
            raise ValueError("NO_TEXT_LAYER")

        _report(progress, 94, "Packaging Word (.docx) file...")
        final_margins = 0 if mode == "exact" else 1080  # 0.75 in for flowing mode
        body_chunks.append(_sect_pr_xml(last_size[0], last_size[1], margins_twips=final_margins))
        docx_bytes = _package_docx("".join(body_chunks), rels, media)
        _report(progress, 100, "Done")

        return {
            "data": docx_bytes,
            "pages": num_sel,
            "text_blocks": total_blocks,
            "images": total_images,
            "tables": total_tables,
            "pages_without_text": pages_without_text,
            "mode": mode,
        }
    finally:
        doc.close()