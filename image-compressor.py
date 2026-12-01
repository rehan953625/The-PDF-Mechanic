"""image-compressor.py - browser-side image compression engine (Pyodide + Pillow).

Runs inside the Web Worker started by py-tool.js. The page calls the public functions
below with (json_string, bytes_or_None) and receives plain dicts back. Nothing is uploaded.

Public functions
    load_image(opts_json, data)    decode once, fix orientation, remember the image
    render_image(opts_json, _)     encode with an explicit scale / quality / format
    fit_to_target(opts_json, _)    search for the best scale + quality under a target size in KB
    clear_image(_, __)             free memory

Design notes
    * EXIF orientation is applied, then all metadata (GPS, camera, ICC) is dropped. Wide-gamut
      ICC profiles are converted to sRGB first so colours do not look dull.
    * 16-bit grayscale images (I;16) are scaled down to 8-bit before RGB conversion so pixels
      do not clip to pure white.
    * JPEG output is baseline (not progressive) because several government and job portals
      reject progressive JPEG files.
    * PNG is lossless at 100 percent; below that it is palette-quantised, which is how PNG
      files get genuinely smaller.
"""
import io
import json
import math

from PIL import Image, ImageOps

try:  # lcms2 may be missing in some builds
    from PIL import ImageCms
except Exception:  # pragma: no cover
    ImageCms = None

Image.MAX_IMAGE_PIXELS = 120_000_000
MAX_PIXELS = 100_000_000

_S = {"base": None, "alpha": False, "name": "", "w": 0, "h": 0, "cache_key": None, "cache_img": None, "src_fmt": ""}

_RES = getattr(Image, "Resampling", Image).LANCZOS


def _as_bytes(x):
    if x is None:
        return b""
    if isinstance(x, (bytes, bytearray)):
        return bytes(x)
    if hasattr(x, "to_py"):
        return bytes(x.to_py())
    return bytes(x)


def _opts(js):
    return json.loads(js) if js else {}


def _register_heif():
    try:
        import pillow_heif  # type: ignore
        pillow_heif.register_heif_opener()
        return True
    except Exception:
        return False


def _to_srgb(im):
    """Convert an embedded ICC profile to sRGB when there is one (quietly skip on any problem)."""
    icc = im.info.get("icc_profile")
    if not icc or ImageCms is None or im.mode not in ("RGB", "RGBA"):
        return im
    try:
        src = ImageCms.ImageCmsProfile(io.BytesIO(icc))
        desc = (ImageCms.getProfileDescription(src) or "").lower()
        if "srgb" in desc:
            return im
        dst = ImageCms.createProfile("sRGB")
        mode = im.mode
        out = ImageCms.profileToProfile(im, src, dst, outputMode=mode)
        return out if out is not None else im
    except Exception:
        return im


def clear_image(_a=None, _b=None):
    _S.update({"base": None, "cache_key": None, "cache_img": None, "w": 0, "h": 0})
    return {"ok": True}


def load_image(opts_json, data):
    raw = _as_bytes(data)
    if not raw:
        raise ValueError("EMPTY_IMAGE")
    opts = _opts(opts_json)
    name = opts.get("name", "")
    if name.lower().endswith((".heic", ".heif")) or raw[4:12] in (b"ftypheic", b"ftypheix", b"ftypmif1", b"ftypmsf1"):
        _register_heif()
    try:
        im = Image.open(io.BytesIO(raw))
        src_fmt = (im.format or "").upper()
        im.load()
    except Exception:
        raise ValueError("INVALID_IMAGE")
    if im.width * im.height > MAX_PIXELS:
        raise ValueError("TOO_LARGE")

    animated = getattr(im, "n_frames", 1) > 1
    try:
        im = ImageOps.exif_transpose(im)
    except Exception:
        pass

    alpha = im.mode in ("RGBA", "LA", "PA") or (im.mode == "P" and "transparency" in im.info)
    if im.mode == "P":
        im = im.convert("RGBA" if alpha else "RGB")
    elif im.mode in ("I;16", "I;16B", "I;16L", "I;16N"):
        im = im.point(lambda i: i * (1.0 / 256.0)).convert("L")
    elif im.mode in ("CMYK", "YCbCr", "LAB", "HSV", "I", "F", "1"):
        im = im.convert("RGB" if im.mode != "1" else "L")
    elif im.mode in ("PA", "LA"):
        im = im.convert("RGBA")
    im = _to_srgb(im)
    # an RGBA image whose alpha channel is fully opaque is not really transparent
    if im.mode == "RGBA":
        lo, _hi = im.getchannel("A").getextrema()
        alpha = lo < 255

    _S.update({"base": im, "alpha": alpha, "name": name, "w": im.width, "h": im.height,
               "cache_key": None, "cache_img": None, "src_fmt": src_fmt})
    return {"width": im.width, "height": im.height, "alpha": bool(alpha), "format": src_fmt,
            "animated": bool(animated), "mode": im.mode, "bytes": len(raw)}


def _box_scale(max_w, max_h):
    """Scale that fits the image inside max_w x max_h pixels (never enlarges)."""
    w, h = _S["w"], _S["h"]
    s = 1.0
    if max_w and max_w > 0:
        s = min(s, max_w / w)
    if max_h and max_h > 0:
        s = min(s, max_h / h)
    return s


def _resized(scale):
    im = _S["base"]
    w = max(1, int(round(_S["w"] * scale)))
    h = max(1, int(round(_S["h"] * scale)))
    key = (w, h)
    if _S["cache_key"] == key:
        return _S["cache_img"]
    out = im if (w, h) == im.size else im.resize((w, h), _RES, reducing_gap=3.0)
    _S["cache_key"], _S["cache_img"] = key, out
    return out


def _flatten(im, bg=(255, 255, 255)):
    if im.mode == "RGBA":
        canvas = Image.new("RGB", im.size, bg)
        canvas.paste(im, mask=im.getchannel("A"))
        return canvas
    if im.mode not in ("RGB", "L"):
        return im.convert("RGB")
    return im


def _encode(im, fmt, quality):
    buf = io.BytesIO()
    q = max(1, min(100, int(quality)))
    if fmt == "jpeg":
        im = _flatten(im)
        im.save(buf, "JPEG", quality=q, optimize=True, progressive=False,
                subsampling=(0 if q >= 90 else 2) if im.mode == "RGB" else 0)
    elif fmt == "webp":
        if im.mode not in ("RGB", "RGBA", "L"):
            im = im.convert("RGBA" if _S["alpha"] else "RGB")
        if im.mode == "L":
            im = im.convert("RGB")
        im.save(buf, "WEBP", quality=q, method=4)
    elif fmt == "png":
        has_a = im.mode == "RGBA"
        if q >= 100:
            im.save(buf, "PNG", optimize=True)
        else:
            colors = int(round(8 + (q / 100.0) ** 1.5 * 248))
            colors = max(8, min(256, colors))
            src = im if im.mode in ("RGB", "RGBA") else im.convert("RGB")
            method = Image.Quantize.FASTOCTREE if has_a else Image.Quantize.MEDIANCUT
            pal = src.quantize(colors=colors, method=method, dither=Image.Dither.FLOYDSTEINBERG)
            pal.save(buf, "PNG", optimize=True)
    else:
        raise ValueError("BAD_FORMAT")
    return buf.getvalue()


def _fmt(opts):
    f = (opts.get("format") or "jpeg").lower()
    return "jpeg" if f in ("jpg", "jpeg") else f


def render_image(opts_json, _data=None):
    if _S["base"] is None:
        raise ValueError("NO_IMAGE")
    o = _opts(opts_json)
    fmt = _fmt(o)
    scale = float(o.get("scale", 1.0)) * _box_scale(o.get("max_w"), o.get("max_h"))
    scale = max(0.02, min(1.0, scale))
    im = _resized(scale)
    data = _encode(im, fmt, o.get("quality", 80))
    return {"data": data, "width": im.width, "height": im.height, "size": len(data), "format": fmt,
            "quality": int(o.get("quality", 80)), "scale": round(scale, 4)}


def fit_to_target(opts_json, _data=None):
    """Find the largest dimensions and quality that stay at or under target_kb.

    Strategy: (1) try full size at the highest sensible quality (including lossless 100 for PNG);
    (2) otherwise find the largest scale whose size at a 'good' quality is under the target,
    using bisection on a log scale; (3) spend any leftover room on higher quality at that scale.
    """
    if _S["base"] is None:
        raise ValueError("NO_IMAGE")
    o = _opts(opts_json)
    fmt = _fmt(o)
    target = max(1.0, float(o.get("target_kb", 50))) * 1024.0
    box = _box_scale(o.get("max_w"), o.get("max_h"))
    q_low, q_good, q_high = (35, 78, 95) if fmt != "png" else (20, 60, 100)
    tries = {"n": 0}

    def size_at(scale, q):
        tries["n"] += 1
        im = _resized(max(0.02, min(1.0, scale * box)))
        return len(_encode(im, fmt, q))

    def progress(pct, label):
        try:
            import js  # type: ignore
            js.reportProgress(pct, label)
        except Exception:
            pass

    best = None  # (scale, quality, size)
    progress(8, "Trying full size...")
    s_full = size_at(1.0, q_high)
    if s_full <= target:
        best = (1.0, q_high, s_full)
    else:
        # largest scale that fits at a good quality
        s_at_good_full = size_at(1.0, q_good)
        if s_at_good_full <= target:
            lo_q, hi_q, bq, bs = q_good, q_high, q_good, s_at_good_full
            for _ in range(5):
                mid = (lo_q + hi_q) // 2
                if mid in (lo_q, hi_q):
                    break
                sz = size_at(1.0, mid)
                if sz <= target:
                    lo_q, bq, bs = mid, mid, sz
                else:
                    hi_q = mid
            best = (1.0, bq, bs)
        else:
            progress(30, "Finding the best dimensions...")
            guess = max(0.03, min(1.0, math.sqrt(target / float(s_at_good_full)) * 1.1))
            lo, hi = max(0.02, guess * 0.5), 1.0
            found = None
            for i in range(8):
                mid = math.sqrt(lo * hi) if i else guess
                sz = size_at(mid, q_good)
                if sz <= target:
                    found = (mid, q_good, sz)
                    lo = mid
                else:
                    hi = mid
                if found and hi / lo < 1.04:
                    break
                progress(30 + i * 6, "Finding the best dimensions...")
            if not found:
                # even the smallest dimensions at q_good are too big: lower quality as a last resort
                sc = lo
                fallback_qs = (45, q_low) if fmt == "png" else (60, 45, q_low)
                sz = size_at(sc, q_good)
                for q in fallback_qs:
                    sz = size_at(sc, q)
                    if sz <= target:
                        found = (sc, q, sz)
                        break
                if not found:
                    for _ in range(6):
                        sc *= 0.8
                        sz = size_at(sc, q_low)
                        if sz <= target:
                            found = (sc, q_low, sz)
                            break
                    if not found:
                        found = (sc, q_low, sz)
            # use the leftover room for quality
            sc, bq, bs = found
            if bs <= target and bq < q_high:
                lo_q, hi_q = bq, q_high
                for _ in range(5):
                    mid = (lo_q + hi_q) // 2
                    if mid in (lo_q, hi_q):
                        break
                    sz = size_at(sc, mid)
                    if sz <= target:
                        lo_q, bq, bs = mid, mid, sz
                    else:
                        hi_q = mid
            best = (sc, bq, bs)

    progress(92, "Finalising...")
    sc, bq, bs = best
    im = _resized(max(0.02, min(1.0, sc * box)))
    data = _encode(im, fmt, bq)
    return {"data": data, "width": im.width, "height": im.height, "size": len(data), "format": fmt,
            "quality": int(bq), "scale": round(sc * box, 4), "hit_target": len(data) <= target,
            "target_bytes": int(target), "encodes": tries["n"]}