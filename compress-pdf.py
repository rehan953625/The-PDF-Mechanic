"""
compress-pdf.py  --  The PDF Mechanic
Runs inside Pyodide (Python + WebAssembly) in the visitor's browser. Nothing is uploaded.

What it does
  * finds every raster image inside the PDF (pages and nested Form XObjects),
  * works out how large each image is actually drawn on the page (from the content stream),
  * downsamples it to a target DPI that depends on the slider level, re-encodes it as JPEG,
  * only keeps the new image when it is genuinely smaller,
  * compresses uncompressed content streams, merges duplicate objects, drops thumbnails/metadata.
Vector text, fonts, links, forms and bookmarks are never rasterised.

Public API used by compress-pdf.html (unchanged):
  load_pdf_for_session(pdf_bytes) -> dict
  estimate_size_for_level(level)  -> int
  compress_pdf_bytes(pdf_bytes, level, strip_metadata) -> dict

This file deliberately does NOT use pypdf's private image helpers (pypdf._xobj_to_image and friends),
which are moved or removed between pypdf releases and broke the previous version. Images are decoded
here with public pypdf API + Pillow only, so it keeps working with whatever pypdf micropip installs.
"""

import io
import math
import zlib

from PIL import Image, ImageChops, ImageOps
from pypdf import PdfReader, PdfWriter
from pypdf.generic import ContentStream, NameObject, NumberObject, StreamObject

LANCZOS = getattr(getattr(Image, "Resampling", Image), "LANCZOS", Image.BICUBIC)

MIN_IMAGE_BYTES = 3000          # ignore tiny images, nothing to gain
MIN_IMAGE_SIDE = 48             # ignore icons / bullets
KEEP_IF_SMALLER_THAN = 0.95     # replace an image only if new <= 95% of old
MAX_CONTENT_OPS = 300000        # safety budget when measuring displayed image sizes
SAMPLE_MAX_IMAGES = 6           # images used for the live size estimate

_SESSION = {
    "orig_total": 0,
    "floor_bytes": 0,
    "candidate_bytes": 0,
    "sample": [],
    "est_cache": {},
}


# --------------------------------------------------------------------------------------
# Level -> parameters
# --------------------------------------------------------------------------------------

def _params_for_level(level):
    """Slider 0.1..1.0  ->  (target DPI, JPEG quality, zlib level).

    0.10 -> 100 dpi / q36    0.20 -> 122 dpi / q42   (Max Shrink)
    0.50 -> 189 dpi / q60    (Balanced)
    0.82 -> 260 dpi / q79    (High Quality)       1.00 -> 300 dpi / q90
    """
    clamped = max(0.1, min(1.0, float(level)))
    norm = (clamped - 0.1) / 0.9
    dpi = int(round(100 + norm * 200))
    quality = int(round(36 + norm * 54))
    return dpi, quality, 9


# --------------------------------------------------------------------------------------
# Small helpers
# --------------------------------------------------------------------------------------

def _resolve(obj):
    try:
        return obj.get_object() if hasattr(obj, "get_object") else obj
    except Exception:
        return None


def _filters(xobj):
    f = _resolve(xobj.get("/Filter"))
    if f is None:
        return []
    if isinstance(f, (list, tuple)) or hasattr(f, "__iter__") and not isinstance(f, (str, bytes)):
        out = []
        for item in f:
            item = _resolve(item)
            out.append(str(item))
        return out
    return [str(f)]


def _stream_len(obj):
    data = getattr(obj, "_data", None)
    return len(data) if data else 0


def _is_true(value):
    value = _resolve(value)
    return value is True or str(value).lower() == "true"


# --------------------------------------------------------------------------------------
# Colour space description (only 8-bit Gray / RGB / Indexed-RGB are re-encoded)
# --------------------------------------------------------------------------------------

def _cs_desc(cs, depth=0):
    """Return ('L'|'RGB'|'P'|'CMYK', ncomp, extra) or None when unsupported."""
    cs = _resolve(cs)
    if cs is None or depth > 3:
        return None

    if isinstance(cs, str):
        name = str(cs)
        if name in ("/DeviceGray", "/G", "/CalGray"):
            return ("L", 1, None)
        if name in ("/DeviceRGB", "/RGB", "/CalRGB"):
            return ("RGB", 3, None)
        if name in ("/DeviceCMYK", "/CMYK"):
            return ("CMYK", 4, None)
        return None

    try:
        items = list(cs)
    except Exception:
        return None
    if not items:
        return None
    if len(items) == 1:
        return _cs_desc(items[0], depth + 1)

    kind = str(_resolve(items[0]))
    if kind == "/CalGray":
        return ("L", 1, None)
    if kind == "/CalRGB":
        return ("RGB", 3, None)
    if kind == "/ICCBased":
        stream = _resolve(items[1])
        try:
            n = int(stream.get("/N", 0))
        except Exception:
            return None
        return {1: ("L", 1, "icc"), 3: ("RGB", 3, "icc"), 4: ("CMYK", 4, "icc")}.get(n)
    if kind in ("/Indexed", "/I") and len(items) >= 4:
        base = _cs_desc(items[1], depth + 1)
        if base is None or base[0] not in ("L", "RGB"):
            return None
        try:
            hival = int(_resolve(items[2]))
        except Exception:
            return None
        lookup = _resolve(items[3])
        raw = None
        if isinstance(lookup, (bytes, bytearray)):
            raw = bytes(lookup)
        elif hasattr(lookup, "original_bytes"):
            raw = lookup.original_bytes
        elif isinstance(lookup, str):
            try:
                raw = lookup.encode("latin-1")
            except Exception:
                raw = None
        elif hasattr(lookup, "get_data"):
            raw = lookup.get_data()
        if raw is None:
            return None
        ncomp = base[1]
        need = (hival + 1) * ncomp
        if len(raw) < need:
            return None
        raw = raw[:need]
        if ncomp == 1:  # gray palette -> RGB palette
            raw = b"".join(bytes((v, v, v)) for v in raw)
        return ("P", 1, raw)
    return None


# --------------------------------------------------------------------------------------
# Candidate detection (cheap, no pixel decoding)
# --------------------------------------------------------------------------------------

_SUPPORTED_LAST_FILTERS = (None, "/DCTDecode", "/FlateDecode", "/LZWDecode",
                           "/ASCII85Decode", "/ASCIIHexDecode", "/RunLengthDecode")


def _candidate_info(xobj):
    """Return a dict describing the image when it can be safely re-encoded, else None."""
    if not isinstance(xobj, StreamObject):
        return None
    if _is_true(xobj.get("/ImageMask")) or "/Mask" in xobj:
        return None

    try:
        w = int(_resolve(xobj.get("/Width", 0)) or 0)
        h = int(_resolve(xobj.get("/Height", 0)) or 0)
    except Exception:
        return None
    if max(w, h) <= MIN_IMAGE_SIDE or w * h < 4096:
        return None

    orig_len = _stream_len(xobj)
    if orig_len < MIN_IMAGE_BYTES:
        return None

    flt = _filters(xobj)
    last = flt[-1] if flt else None
    if last not in _SUPPORTED_LAST_FILTERS:
        return None
    if last == "/DCTDecode" and len(flt) > 1 and any(f not in ("/ASCII85Decode", "/ASCIIHexDecode", "/FlateDecode", "/LZWDecode") for f in flt[:-1]):
        return None  # only text-armour / generic wrappers around a JPEG are handled

    try:
        bpc = int(_resolve(xobj.get("/BitsPerComponent", 8)) or 8)
    except Exception:
        return None
    if bpc != 8:
        return None

    desc = _cs_desc(xobj.get("/ColorSpace"))
    if desc is None or desc[0] == "CMYK":
        # CMYK needs colour-managed conversion; leaving it untouched is safer than shifting colours.
        return None

    if "/SMaskInData" in xobj:
        return None

    smask = None
    smask_len = 0
    sm = _resolve(xobj.get("/SMask")) if "/SMask" in xobj else None
    if sm is not None:
        if not isinstance(sm, StreamObject) or "/Matte" in sm:
            return None
        sdesc = _cs_desc(sm.get("/ColorSpace"))
        sflt = _filters(sm)
        try:
            sbpc = int(_resolve(sm.get("/BitsPerComponent", 8)) or 8)
        except Exception:
            sbpc = 0
        if sdesc is not None and sdesc[0] == "L" and sbpc == 8 and (sflt[-1] if sflt else None) in _SUPPORTED_LAST_FILTERS:
            smask = sm
            smask_len = _stream_len(sm)

    return {"obj": xobj, "w": w, "h": h, "orig_len": orig_len, "desc": desc,
            "smask": smask, "smask_len": smask_len, "has_smask_key": sm is not None}


# --------------------------------------------------------------------------------------
# Pixel decoding
# --------------------------------------------------------------------------------------

def _apply_decode(im, decode):
    """Honour a simple inverted /Decode array. Returns the image, or None if the array is exotic."""
    decode = _resolve(decode)
    if decode is None:
        return im
    try:
        vals = [float(_resolve(v)) for v in decode]
    except Exception:
        return None
    pairs = list(zip(vals[0::2], vals[1::2]))
    if all(p == (0.0, 1.0) for p in pairs):
        return im
    if all(p == (1.0, 0.0) for p in pairs) and im.mode in ("L", "RGB"):
        return ImageOps.invert(im)
    return None


def _decode_pixels(xobj, desc, want=None):
    """Decode an image XObject to a Pillow image in mode 'L' or 'RGB' (None if not possible).

    want: optional (w, h) hint so JPEG decoding can use Pillow's fast scaled decode.
    """
    w = int(_resolve(xobj.get("/Width")))
    h = int(_resolve(xobj.get("/Height")))
    flt = _filters(xobj)
    last = flt[-1] if flt else None

    if last == "/DCTDecode":
        # a bare JPEG stream is stored as-is; [/ASCII85Decode /DCTDecode] style chains are unwrapped by pypdf
        raw = xobj._data if len(flt) == 1 else xobj.get_data()
        im = Image.open(io.BytesIO(raw))
        if want is not None and im.mode in ("L", "RGB"):
            try:
                im.draft(None, (max(1, int(want[0])), max(1, int(want[1]))))
            except Exception:
                pass
        im.load()
        if im.mode == "CMYK" or im.mode not in ("L", "RGB"):
            if im.mode == "CMYK":
                return None
            im = im.convert("RGB")
        return _apply_decode(im, xobj.get("/Decode"))

    mode, ncomp, extra = desc
    data = xobj.get_data()
    if isinstance(data, str):
        data = data.encode("latin-1")
    expected = w * h * ncomp
    if len(data) < expected:
        return None
    data = bytes(data[:expected])

    if mode == "P":
        im = Image.frombytes("P", (w, h), data)
        im.putpalette(extra)
        return im.convert("RGB")

    im = Image.frombytes(mode, (w, h), data)
    return _apply_decode(im, xobj.get("/Decode"))


def _decode_alpha(smask, want=None):
    desc = _cs_desc(smask.get("/ColorSpace"))
    if desc is None or desc[0] != "L":
        return None
    im = _decode_pixels(smask, desc, want)
    if im is None:
        return None
    return im if im.mode == "L" else im.convert("L")


# --------------------------------------------------------------------------------------
# Measuring how big each image is drawn on the page
# --------------------------------------------------------------------------------------

def _mat_mul(m, n):
    a1, b1, c1, d1, e1, f1 = m
    a2, b2, c2, d2, e2, f2 = n
    return (a1 * a2 + b1 * c2, a1 * b2 + b1 * d2,
            c1 * a2 + d1 * c2, c1 * b2 + d1 * d2,
            e1 * a2 + f1 * c2 + e2, e1 * b2 + f1 * d2 + f2)


def _inherited_resources(page):
    node = page
    for _ in range(32):
        res = node.get("/Resources") if node is not None else None
        if res is not None:
            return _resolve(res)
        parent = node.get("/Parent") if node is not None else None
        node = _resolve(parent)
        if node is None:
            break
    return None


def _collect_images(writer):
    """Return {id(obj): entry} for every image XObject.

    entry = {"obj", "disp": (w_pt, h_pt) or None}. disp is the largest size at which the image
    is drawn anywhere in the document (None when it could not be measured).
    """
    entries = {}
    budget = [MAX_CONTENT_OPS]
    seen_forms = set()

    def register(obj):
        key = id(obj)
        if key not in entries:
            entries[key] = {"obj": obj, "disp": None}
        return entries[key]

    def walk_resources(res, depth=0):
        """Find images that are only reachable through resource dictionaries."""
        res = _resolve(res)
        if not hasattr(res, "get") or depth > 8:
            return
        xobjs = _resolve(res.get("/XObject"))
        if not hasattr(xobjs, "items"):
            return
        for _, ref in list(xobjs.items()):
            obj = _resolve(ref)
            if obj is None or not hasattr(obj, "get"):
                continue
            sub = obj.get("/Subtype")
            if sub == "/Image":
                register(obj)
            elif sub == "/Form":
                if id(obj) in seen_forms:
                    continue
                seen_forms.add(id(obj))
                walk_resources(obj.get("/Resources"), depth + 1)

    def walk_content(stream, resources, ctm, depth):
        if depth > 6 or budget[0] <= 0:
            return
        resources = _resolve(resources)
        xobjs = _resolve(resources.get("/XObject")) if hasattr(resources, "get") else None
        try:
            cs = stream if isinstance(stream, ContentStream) else ContentStream(stream, writer)
            ops = cs.operations
        except Exception:
            return
        stack = []
        for operands, op in ops:
            budget[0] -= 1
            if budget[0] <= 0:
                return
            if op == b"q":
                stack.append(ctm)
            elif op == b"Q":
                if stack:
                    ctm = stack.pop()
            elif op == b"cm" and len(operands) == 6:
                try:
                    ctm = _mat_mul(tuple(float(x) for x in operands), ctm)
                except Exception:
                    pass
            elif op == b"Do" and operands and hasattr(xobjs, "get"):
                obj = _resolve(xobjs.get(operands[0]))
                if obj is None or not hasattr(obj, "get"):
                    continue
                sub = obj.get("/Subtype")
                if sub == "/Image":
                    entry = register(obj)
                    a, b, c, d = ctm[0], ctm[1], ctm[2], ctm[3]
                    wpt, hpt = math.hypot(a, b), math.hypot(c, d)
                    if wpt > 0 and hpt > 0:
                        cur = entry["disp"]
                        entry["disp"] = (wpt, hpt) if cur is None else (max(cur[0], wpt), max(cur[1], hpt))
                elif sub == "/Form":
                    try:
                        fm = tuple(float(_resolve(x)) for x in (obj.get("/Matrix") or (1, 0, 0, 1, 0, 0)))
                        if len(fm) != 6:
                            fm = (1, 0, 0, 1, 0, 0)
                    except Exception:
                        fm = (1, 0, 0, 1, 0, 0)
                    walk_content(obj, obj.get("/Resources") or resources, _mat_mul(fm, ctm), depth + 1)

    for page in writer.pages:
        res = _inherited_resources(page)
        walk_resources(res)
        try:
            contents = page.get_contents()
            if contents is not None and budget[0] > 0:
                walk_content(contents, res, (1, 0, 0, 1, 0, 0), 0)
        except Exception:
            pass
    return entries


def _target_size(w, h, disp, dpi):
    """New pixel size so the image is at most `dpi` pixels per inch where it is drawn."""
    if disp:
        tw = disp[0] / 72.0 * dpi
        th = disp[1] / 72.0 * dpi
        sx = min(1.0, tw / w)
        sy = min(1.0, th / h)
    else:
        # unknown placement: assume it fills the long side of an A4 page
        cap = dpi * 11.7
        s = min(1.0, cap / float(max(w, h)))
        sx = sy = s
    if sx > 0.9 and sy > 0.9:
        return w, h  # not worth softening the image for < 10 % fewer pixels
    nw = max(1, int(round(w * sx)))
    nh = max(1, int(round(h * sy)))
    # keep tiny results from collapsing, but never upscale
    nw = min(w, max(nw, min(w, 24)))
    nh = min(h, max(nh, min(h, 24)))
    return nw, nh


# --------------------------------------------------------------------------------------
# Encoding
# --------------------------------------------------------------------------------------

def _looks_gray(im):
    """True for an RGB image whose three channels are (almost) identical."""
    if im.mode != "RGB":
        return False
    r, g, b = im.split()
    return (ImageChops.difference(r, g).getextrema()[1] <= 2 and
            ImageChops.difference(g, b).getextrema()[1] <= 2)


def _jpeg_bytes(im, quality):
    buf = io.BytesIO()
    kwargs = {"format": "JPEG", "quality": int(quality), "optimize": True}
    if im.mode == "RGB":
        kwargs["subsampling"] = 2 if quality < 85 else 0  # 4:2:0 normally, 4:4:4 for top quality
    im.save(buf, **kwargs)
    return buf.getvalue()


def _build_replacement(im, alpha, target, quality, zlib_level):
    """Resize to `target` (never upscale) and encode. Returns the JPEG bytes plus optional mask bytes."""
    tw, th = target
    if im.width > tw and im.height > th:
        im = im.resize((tw, th), LANCZOS, reducing_gap=2.0)
    elif im.width > tw or im.height > th:
        im = im.resize((min(im.width, tw), min(im.height, th)), LANCZOS, reducing_gap=2.0)
    if im.mode == "RGB" and _looks_gray(im):
        im = im.convert("L")
    jpeg = _jpeg_bytes(im, quality)

    mask_bytes = None
    mask_size = None
    if alpha is not None:
        aw, ah = alpha.size
        sw, sh = min(aw, im.width), min(ah, im.height)
        a = alpha if (sw, sh) == (aw, ah) else alpha.resize((sw, sh), LANCZOS, reducing_gap=2.0)
        mask_bytes = zlib.compress(a.tobytes(), zlib_level)
        mask_size = a.size
    return {"jpeg": jpeg, "mode": im.mode, "size": im.size, "mask": mask_bytes, "mask_size": mask_size}


# --------------------------------------------------------------------------------------
# PDF clean-up helpers
# --------------------------------------------------------------------------------------

def _contents_need_flate(page):
    contents = _resolve(page.get("/Contents"))
    if contents is None:
        return False
    items = contents if isinstance(contents, (list, tuple)) or (
        hasattr(contents, "__iter__") and not hasattr(contents, "get_data")) else [contents]
    for item in items:
        item = _resolve(item)
        if item is not None and hasattr(item, "get") and "/Filter" not in item:
            return True
    return False


def _strip_bloat(writer, strip_metadata=True):
    for page in writer.pages:
        for k in ("/Thumb", "/PieceInfo"):
            if NameObject(k) in page:
                try:
                    del page[NameObject(k)]
                except Exception:
                    pass
        # Only touch content streams that are stored uncompressed; already-compressed ones are left byte-exact.
        try:
            if _contents_need_flate(page):
                page.compress_content_streams(level=9)
        except TypeError:
            try:
                page.compress_content_streams()
            except Exception:
                pass
        except Exception:
            pass

    if strip_metadata:
        try:
            info = writer._info
            if info is not None:
                for k in list(info.keys()):
                    del info[k]
        except Exception:
            pass
        try:
            root = writer._root_object
            for k in ("/Metadata", "/PieceInfo"):
                if NameObject(k) in root:
                    del root[NameObject(k)]
        except Exception:
            pass


def _dedup_writer(writer):
    try:
        writer.compress_identical_objects(remove_identicals=True, remove_orphans=True)
        return
    except TypeError:
        pass
    except Exception:
        return
    try:
        writer.compress_identical_objects(remove_duplicates=True, remove_unreferenced=True)
    except Exception:
        pass


def _open_reader(pdf_bytes):
    try:
        reader = PdfReader(io.BytesIO(pdf_bytes), strict=False)
    except Exception:
        raise ValueError("INVALID_PDF")
    if getattr(reader, "is_encrypted", False):
        ok = 0
        try:
            ok = int(reader.decrypt(""))  # many "protected" PDFs only restrict printing/editing
        except Exception:
            ok = 0
        if not ok:
            raise ValueError("ENCRYPTED_PDF")
    try:
        page_total = len(reader.pages)
    except Exception:
        raise ValueError("INVALID_PDF")
    if page_total == 0:
        raise ValueError("EMPTY_PDF")
    return reader


def _clone_writer(reader):
    try:
        return PdfWriter(clone_from=reader)
    except Exception:
        writer = PdfWriter()
        for page in reader.pages:
            writer.add_page(page)
        return writer


def _set_stream(obj, data, filter_name, width, height, colorspace, bpc=8):
    obj._data = data
    if hasattr(obj, "decoded_self"):
        obj.decoded_self = None  # drop pypdf's cached decoded copy of the old stream
    obj[NameObject("/Filter")] = NameObject(filter_name)
    obj[NameObject("/Width")] = NumberObject(width)
    obj[NameObject("/Height")] = NumberObject(height)
    if colorspace is not None:
        obj[NameObject("/ColorSpace")] = NameObject(colorspace)
    obj[NameObject("/BitsPerComponent")] = NumberObject(bpc)
    for k in ("/DecodeParms", "/Decode", "/ColorTransform", "/DP"):
        if NameObject(k) in obj:
            del obj[NameObject(k)]


# --------------------------------------------------------------------------------------
# Session (analysis + live estimate)
# --------------------------------------------------------------------------------------

def clear_session():
    """Free the cached sample images (called when the visitor picks another file)."""
    _SESSION["orig_total"] = 0
    _SESSION["floor_bytes"] = 0
    _SESSION["candidate_bytes"] = 0
    _SESSION["sample"] = []
    _SESSION["est_cache"] = {}


def load_pdf_for_session(pdf_bytes):
    """Analyse the PDF once: size breakdown + a small cache that powers the live slider estimate."""
    reader = _open_reader(pdf_bytes)
    page_count = len(reader.pages)
    writer = _clone_writer(reader)

    text_chars = 0
    for idx, page in enumerate(writer.pages):
        if idx >= 3:
            break
        try:
            text_chars += len((page.extract_text() or "").strip())
        except Exception:
            pass

    _strip_bloat(writer, strip_metadata=True)
    _dedup_writer(writer)

    buf = io.BytesIO()
    writer.write(buf)
    structural_total = buf.tell()
    buf = None

    entries = _collect_images(writer)
    candidates = []
    for entry in entries.values():
        info = _candidate_info(entry["obj"])
        if info is not None:
            info["disp"] = entry["disp"]
            candidates.append(info)

    candidate_bytes = sum(c["orig_len"] + c["smask_len"] for c in candidates)
    candidates.sort(key=lambda c: c["orig_len"] + c["smask_len"], reverse=True)

    sample = []
    covered = 0
    for info in candidates:
        if len(sample) >= SAMPLE_MAX_IMAGES or (candidate_bytes and covered >= 0.97 * candidate_bytes):
            break
        total = info["orig_len"] + info["smask_len"]
        covered += total
        try:
            top_w, top_h = _target_size(info["w"], info["h"], info["disp"], 300)
            im = _decode_pixels(info["obj"], info["desc"], (top_w, top_h))
            if im is None:
                continue
            if im.size != (top_w, top_h) and (top_w, top_h) != (info["w"], info["h"]):
                im = im.resize((top_w, top_h), LANCZOS, reducing_gap=2.0)
            alpha = None
            if info["smask"] is not None:
                alpha = _decode_alpha(info["smask"], (top_w, top_h))
            sample.append({"im": im, "alpha": alpha, "disp": info["disp"], "orig": total,
                           "w": info["w"], "h": info["h"], "smask_len": info["smask_len"]})
        except Exception:
            continue

    floor_bytes = max(0, structural_total - candidate_bytes)

    _SESSION["orig_total"] = len(pdf_bytes)
    _SESSION["floor_bytes"] = floor_bytes
    _SESSION["candidate_bytes"] = candidate_bytes
    _SESSION["sample"] = sample
    _SESSION["est_cache"] = {}

    return {
        "pages": page_count,
        "image_count": len(entries),
        "compressible_images": len(candidates),
        "has_text": text_chars > 120,
        "image_bytes": candidate_bytes,
        "non_image_bytes": floor_bytes,
    }


def estimate_size_for_level(level):
    """Estimated output size in bytes for a slider level, from real encodes of the biggest images."""
    orig_total = _SESSION["orig_total"]
    if orig_total <= 0:
        return 0

    key = round(float(level), 2)
    cached = _SESSION["est_cache"].get(key)
    if cached is not None:
        return cached

    floor_bytes = _SESSION["floor_bytes"]
    candidate_bytes = _SESSION["candidate_bytes"]
    sample = _SESSION["sample"]

    if not sample or candidate_bytes <= 0:
        est = min(orig_total, floor_bytes + candidate_bytes) if (floor_bytes + candidate_bytes) > 0 else orig_total
        _SESSION["est_cache"][key] = est
        return est

    dpi, quality, zlib_level = _params_for_level(level)
    sampled_orig = 0
    sampled_new = 0
    for item in sample:
        sampled_orig += item["orig"]
        try:
            target = _target_size(item["w"], item["h"], item["disp"], dpi)
            rep = _build_replacement(item["im"], item["alpha"], target, quality, zlib_level)
            mask_len = item["smask_len"]
            if rep["mask"] is not None:
                mask_len = min(mask_len, len(rep["mask"]))
            new_total = len(rep["jpeg"]) + mask_len
            sampled_new += new_total if new_total < item["orig"] * KEEP_IF_SMALLER_THAN else item["orig"]
        except Exception:
            sampled_new += item["orig"]

    ratio = (sampled_new / float(sampled_orig)) if sampled_orig > 0 else 1.0
    est = int(round(floor_bytes + candidate_bytes * ratio))
    est = min(orig_total, max(floor_bytes, est))
    _SESSION["est_cache"][key] = est
    return est


# --------------------------------------------------------------------------------------
# Real compression
# --------------------------------------------------------------------------------------

def compress_pdf_bytes(pdf_bytes, level=0.5, strip_metadata=True):
    dpi, quality, zlib_level = _params_for_level(level)

    reader = _open_reader(pdf_bytes)
    page_count = len(reader.pages)
    writer = _clone_writer(reader)

    entries = _collect_images(writer)
    found = 0
    compressed = 0
    skipped_unsupported = 0

    for entry in entries.values():
        xobj = entry["obj"]
        info = _candidate_info(xobj)
        if info is None:
            skipped_unsupported += 1
            continue
        found += 1
        try:
            disp = entry["disp"]
            tw, th = _target_size(info["w"], info["h"], disp, dpi)
            im = _decode_pixels(xobj, info["desc"], (tw, th))
            if im is None:
                continue
            alpha = _decode_alpha(info["smask"], (tw, th)) if info["smask"] is not None else None

            rep = _build_replacement(im, alpha, (tw, th), quality, zlib_level)

            total_orig = info["orig_len"] + info["smask_len"]
            mask_ok = rep["mask"] is not None and len(rep["mask"]) < info["smask_len"]
            total_new = len(rep["jpeg"]) + (len(rep["mask"]) if mask_ok else info["smask_len"])
            if total_new >= total_orig * KEEP_IF_SMALLER_THAN:
                continue

            base_desc = info["desc"]
            same_space = (base_desc[2] == "icc" and
                          ((rep["mode"] == "L" and base_desc[0] == "L") or
                           (rep["mode"] == "RGB" and base_desc[0] == "RGB")))
            cs_name = None if same_space else ("/DeviceGray" if rep["mode"] == "L" else "/DeviceRGB")
            _set_stream(xobj, rep["jpeg"], "/DCTDecode", rep["size"][0], rep["size"][1], cs_name)

            if mask_ok:
                _set_stream(info["smask"], rep["mask"], "/FlateDecode",
                            rep["mask_size"][0], rep["mask_size"][1], "/DeviceGray")
            compressed += 1
        except Exception:
            continue

    _strip_bloat(writer, strip_metadata=strip_metadata)
    _dedup_writer(writer)

    out = io.BytesIO()
    writer.write(out)

    return {
        "bytes": out.getvalue(),
        "pages": page_count,
        "images_found": found,
        "images_compressed": compressed,
        "images_skipped": skipped_unsupported,
        "target_dpi": dpi,
        "jpeg_quality": quality,
        "max_side": int(round(dpi * 11.7)),
    }