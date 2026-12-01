"""pdf-to-excel.py - browser-side PDF table extraction to .xlsx (Pyodide + pypdfium2 + XlsxWriter).

Runs inside the Web Worker started by py-tool.js. Public functions take (json_string, bytes_or_None):
    analyze_pdf(opts_json, data)   page count and how many pages have a real text layer
    convert_pdf(opts_json, data)   build the workbook; returns {"data": xlsx_bytes, ...stats}

How it works (no OCR, no uploads)
    1. pdfium gives every character with its position on the page.
    2. Characters are grouped into lines, and lines are split into cells at wide horizontal gaps.
    3. Consecutive lines that have two or more cells form a table block; column bands are taken from
       the most complete rows, and every cell is assigned to the band it overlaps most.
    4. Numbers become real Excel numbers; leading-zero codes, long IDs and dates stay text on purpose.
Scanned PDFs have no text layer, so there is nothing to read: the caller is told with NO_TEXT_LAYER.
"""
import io
import json
import re
import statistics

import pypdfium2 as pdfium
import xlsxwriter

_MAX_PAGES = 400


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
    except Exception as e:  # pdfium raises PdfiumError
        msg = str(e).lower()
        if "password" in msg:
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
        a = int(m.group(1))
        b = int(m.group(2) or a)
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
    text_pages = 0
    sample = 0
    for i in range(min(n, 60)):
        page = pdf[i]
        tp = page.get_textpage()
        c = tp.count_chars()
        sample += 1
        if c > 20:
            text_pages += 1
        tp.close()
        page.close()
    pdf.close()
    return {"pages": n, "sampled": sample, "text_pages": text_pages,
            "likely_scanned": sample > 0 and text_pages == 0}


# ---------------------------------------------------------------- characters -> lines -> cells

def _page_chars(page):
    """Return a list of (char, left, bottom, right, top) in page space, whitespace removed."""
    tp = page.get_textpage()
    n = tp.count_chars()
    text = tp.get_text_range(0, n) if n else ""
    out = []
    limit = min(n, len(text))
    for i in range(limit):
        ch = text[i]
        if ch in "\r\n\x00￾￿" or ch.isspace() or (ord(ch) < 32):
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


def _lines_from_chars(chars):
    """Group characters into lines (top to bottom), each a list of chars sorted left to right."""
    if not chars:
        return []
    heights = [c[4] - c[2] for c in chars]
    med_h = statistics.median(heights) or 10.0
    order = sorted(chars, key=lambda c: -((c[2] + c[4]) / 2.0))
    lines = []
    cur = [order[0]]
    cur_mid = (order[0][2] + order[0][4]) / 2.0
    for c in order[1:]:
        mid = (c[2] + c[4]) / 2.0
        if abs(mid - cur_mid) <= 0.45 * max(med_h, (c[4] - c[2]) * 0.6):
            cur.append(c)
            cur_mid = sum((x[2] + x[4]) / 2.0 for x in cur) / len(cur)
        else:
            lines.append(cur)
            cur = [c]
            cur_mid = mid
    lines.append(cur)
    return [sorted(ln, key=lambda c: c[1]) for ln in lines]


def _cells_from_line(line, gap_factor):
    """Split one line of chars into cells at wide gaps; narrow gaps become single spaces."""
    h = statistics.median([c[4] - c[2] for c in line]) or 10.0
    cells = []
    cur = [line[0]]
    text = line[0][0]
    for prev, c in zip(line, line[1:]):
        gap = c[1] - prev[3]
        if gap > gap_factor * h:
            cells.append((text, cur[0][1], cur[-1][3]))
            cur, text = [c], c[0]
        else:
            if gap > 0.12 * h:
                text += " "
            text += c[0]
            cur.append(c)
    cells.append((text, cur[0][1], cur[-1][3]))
    mid = sum((c[2] + c[4]) / 2.0 for c in line) / len(line)
    return {"cells": cells, "y": mid, "h": h}


# ---------------------------------------------------------------- table blocks

def _overlap(a0, a1, b0, b1):
    return max(0.0, min(a1, b1) - max(a0, b0))


def _bands_for_block(rows):
    """Column bands (x0, x1) from the rows that have the most cells."""
    counts = [len(r["cells"]) for r in rows]
    top = max(counts)
    ref = [r for r in rows if len(r["cells"]) >= max(2, int(top * 0.7 + 0.5))]
    spans = sorted((c[1], c[2]) for r in ref for c in r["cells"])
    bands = []
    for x0, x1 in spans:
        if bands and x0 <= bands[-1][1] + 1.0:
            bands[-1][1] = max(bands[-1][1], x1)
        else:
            bands.append([x0, x1])
    return [(a, b) for a, b in bands]


def _band_index(bands, x0, x1):
    best, best_ov = None, 0.0
    for i, (b0, b1) in enumerate(bands):
        ov = _overlap(x0, x1, b0, b1)
        if ov > best_ov:
            best, best_ov = i, ov
    if best is not None:
        return best
    mid = (x0 + x1) / 2.0
    return min(range(len(bands)), key=lambda i: abs(mid - (bands[i][0] + bands[i][1]) / 2.0))


def _aligned(r1, r2):
    """How many cells of r1 line up one-to-one with a cell of r2 (same column)."""
    hits = 0
    for t1, a0, a1 in r1["cells"]:
        ov = [k for k, (t2, b0, b1) in enumerate(r2["cells"]) if _overlap(a0, a1, b0, b1) > 0]
        if len(ov) != 1:
            continue
        back = [1 for t1b, c0, c1 in r1["cells"] if _overlap(c0, c1, r2["cells"][ov[0]][1], r2["cells"][ov[0]][2]) > 0]
        if len(back) == 1:
            hits += 1
    return hits


def _build_page_items(lines, gap_factor=0.6):
    """Return ordered items for a page: ('table', rows[list[list[str]]]) or ('text', str)."""
    rows = [_cells_from_line(ln, gap_factor) for ln in lines]
    if not rows:
        return []
    med_h = statistics.median([r["h"] for r in rows]) or 10.0
    items = []
    i = 0
    n = len(rows)
    while i < n:
        if len(rows[i]["cells"]) < 2:
            items.append(("text", rows[i]["cells"][0][0]))
            i += 1
            continue
        nxt = rows[i + 1] if i + 1 < n else None
        a = len(rows[i]["cells"])
        b = len(nxt["cells"]) if nxt else 0
        if b < 2 or min(a, b) < 0.6 * max(a, b) or _aligned(rows[i], nxt) < max(2, int(0.6 * min(a, b))):
            # a lone multi-cell line (e.g. 'Customer ... IFSC ... Account') is text, not a table row
            items.append(("text", "   ".join(c[0] for c in rows[i]["cells"])))
            i += 1
            continue
        block = [rows[i]]
        j = i + 1
        while j < n:
            r = rows[j]
            gap = block[-1]["y"] - r["y"]
            if gap > 2.6 * med_h:
                break
            if len(r["cells"]) >= 2:
                block.append(r)
                j += 1
                continue
            # a single-cell row inside a table (section label, sparse row) if another table row follows
            if j + 1 < n and len(rows[j + 1]["cells"]) >= 2 and (r["y"] - rows[j + 1]["y"]) <= 2.0 * med_h:
                block.append(r)
                j += 1
                continue
            break
        multi = [r for r in block if len(r["cells"]) >= 2]
        if len(multi) < 2:
            for r in block:
                items.append(("text", " ".join(c[0] for c in r["cells"])))
            i = j
            continue
        bands = _bands_for_block(block)
        grid = []
        for r in block:
            row = [""] * len(bands)
            for text, x0, x1 in r["cells"]:
                k = _band_index(bands, x0, x1)
                row[k] = (row[k] + " " + text).strip() if row[k] else text
            grid.append(row)
        # drop empty columns
        keep = [c for c in range(len(bands)) if any(row[c] for row in grid)]
        grid = [[row[c] for c in keep] for row in grid]
        items.append(("table", grid))
        i = j
    return items


# ---------------------------------------------------------------- values

_NUM = re.compile(r"""^
    (?P<neg1>[-−(])?\s*
    (?P<cur>(?:Rs\.?|INR|USD|EUR|GBP|[$₹€£¥]))?\s*
    (?P<neg2>[-−])?
    (?P<num>\d{1,3}(?:,\d{2,3})+(?:\.\d+)?|\d+(?:\.\d+)?|\.\d+)
    \s*(?P<pct>%)?
    (?P<close>\))?
    $""", re.X | re.I)


def _to_number(s):
    """Return (value, decimals, is_percent) or None when the text should stay text."""
    t = s.strip()
    if not t or len(t) > 24:
        return None
    m = _NUM.match(t)
    if not m:
        return None
    num = m.group("num")
    plain = num.replace(",", "")
    if "," not in num and "." not in num and "." not in plain:
        # digits only: keep leading zeros (codes, pincodes, phone numbers) and very long IDs as text
        if (len(plain) > 1 and plain.startswith("0")) or len(plain) > 15:
            return None
    if m.group("neg1") == "(" and not m.group("close"):
        return None
    if m.group("close") and m.group("neg1") != "(":
        return None
    try:
        val = float(plain)
    except ValueError:
        return None
    if m.group("neg1") in ("-", "−") or m.group("neg2") or (m.group("neg1") == "(" and m.group("close")):
        val = -val
    dec = len(plain.split(".")[1]) if "." in plain else 0
    pct = bool(m.group("pct"))
    if pct:
        val /= 100.0
        dec += 2
    return val, min(dec, 6), pct


# ---------------------------------------------------------------- workbook

def _sheet_name(base, used):
    name = re.sub(r"[\[\]\:\*\?\/\\]", " ", base).strip()[:31] or "Sheet"
    cand, k = name, 2
    while cand.lower() in used:
        suffix = " (%d)" % k
        cand = name[: 31 - len(suffix)] + suffix
        k += 1
    used.add(cand.lower())
    return cand


class _Writer:
    def __init__(self, wb):
        self.wb = wb
        self.fmts = {}
        self.numeric = 0
        self.rows = 0

    def fmt(self, key, **props):
        f = self.fmts.get(key)
        if f is None:
            f = self.fmts[key] = self.wb.add_format(props)
        return f

    def write_cell(self, ws, r, c, text, header=False):
        conv = None if header else _to_number(text)
        if conv:
            val, dec, pct = conv
            if pct:
                nf = "0." + "0" * (dec - 2) + "%" if dec > 2 else "0%"
            elif dec:
                nf = "#,##0." + "0" * dec
            else:
                nf = "#,##0"
            ws.write_number(r, c, val, self.fmt("n" + nf, num_format=nf))
            self.numeric += 1
        elif header:
            ws.write_string(r, c, text, self.fmt("h", bold=True, bg_color="#E8F0FE", bottom=1, text_wrap=False, valign="vcenter"))
        else:
            ws.write_string(r, c, text)


def _is_header(grid):
    if len(grid) < 2:
        return False
    first = grid[0]
    if not any(first):
        return False
    if any(_to_number(x) for x in first if x):
        return False
    return any(_to_number(x) for row in grid[1:4] for x in row if x)


def _autowidth(ws, widths):
    for c, w in widths.items():
        ws.set_column(c, c, max(8, min(60, w * 1.1 + 2)))


def convert_pdf(opts_json, data):
    o = json.loads(opts_json) if opts_json else {}
    layout = o.get("layout", "per_page")           # per_page | single | per_table
    include_text = bool(o.get("include_text", True))
    gap_factor = {"tight": 0.45, "normal": 0.6, "loose": 1.0}.get(o.get("gap", "normal"), 0.6)

    pdf = _open(data)
    total = len(pdf)
    if total > _MAX_PAGES:
        raise ValueError("TOO_MANY_PAGES")
    pages = _parse_pages(o.get("pages"), total)

    out = io.BytesIO()
    wb = xlsxwriter.Workbook(out, {"in_memory": True, "strings_to_numbers": False,
                                   "strings_to_formulas": False, "strings_to_urls": False})
    wb.set_properties({"title": "Converted from PDF", "comments": "Created in your browser by The PDF Mechanic"})
    w = _Writer(wb)
    used = set()
    stats = {"tables": 0, "rows": 0, "pages_with_text": 0, "pages_without_text": 0}

    sheet = None
    row_ptr = 0
    widths = {}
    last_header = None

    def new_sheet(name):
        nonlocal sheet, row_ptr, widths
        if sheet is not None:
            _autowidth(sheet, widths)
        sheet = wb.add_worksheet(_sheet_name(name, used))
        row_ptr, widths = 0, {}
        return sheet

    def put(ws, r, c, text, header=False):
        w.write_cell(ws, r, c, text, header)
        widths[c] = max(widths.get(c, 0), min(60, len(text)))

    if layout == "single":
        new_sheet("Converted Data")

    for n, pi in enumerate(pages):
        _progress(5 + int(85 * n / max(1, len(pages))), "Reading page %d of %d..." % (pi + 1, total))
        page = pdf[pi]
        chars = _page_chars(page)
        page.close()
        if not chars:
            stats["pages_without_text"] += 1
            continue
        stats["pages_with_text"] += 1
        items = _build_page_items(_lines_from_chars(chars), gap_factor)

        if layout == "per_page":
            new_sheet("Page %d" % (pi + 1))
        elif layout == "single" and n > 0 and row_ptr:
            pass

        for kind, payload in items:
            if kind == "text":
                if include_text and layout != "per_table":
                    put(sheet, row_ptr, 0, payload)
                    row_ptr += 1
                continue
            grid = payload
            header = _is_header(grid)
            if layout == "per_table":
                new_sheet("Table %d (p%d)" % (stats["tables"] + 1, pi + 1))
            elif row_ptr:
                row_ptr += 1  # blank row between blocks
            first_header_row = tuple(grid[0]) if header else None
            start = 0
            if layout == "single" and header and last_header is not None and first_header_row == last_header:
                start = 1       # repeated header on a continued table
                if row_ptr:
                    row_ptr -= 1  # no blank row before a continued table
            for ri in range(start, len(grid)):
                for ci, text in enumerate(grid[ri]):
                    if text:
                        put(sheet, row_ptr, ci, text, header=(header and ri == 0))
                row_ptr += 1
            if header:
                last_header = first_header_row
            stats["tables"] += 1
            stats["rows"] += len(grid) - start

    if stats["pages_with_text"] == 0:
        wb.close()
        pdf.close()
        raise ValueError("NO_TEXT_LAYER")
    if sheet is None:
        new_sheet("Converted Data")
    _autowidth(sheet, widths)
    if stats["tables"] == 0:
        # still deliver the text, but tell the page no table was recognised
        pass
    _progress(96, "Building the Excel file...")
    wb.close()
    pdf.close()
    return {"data": out.getvalue(), "tables": stats["tables"], "rows": stats["rows"],
            "numeric_cells": w.numeric, "pages_with_text": stats["pages_with_text"],
            "pages_without_text": stats["pages_without_text"], "pages_total": total,
            "pages_selected": len(pages)}
