/* pdf-editor.js - page UI of the PDF editor. The PDF is read, drawn and rewritten by Python (pdf-editor.py, run by py-tool.js);
 * this file only handles the screen: tools, touch and mouse input, the edit list, undo/redo and page order.
 * Page coordinates are always PDF points measured on the page as shown (origin top-left). */
(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var NS = 'http://www.w3.org/2000/svg';
  var FONTS = {
    helv: 'Helvetica, Arial, "Liberation Sans", sans-serif',
    times: '"Times New Roman", Times, "Liberation Serif", serif',
    cour: '"Courier New", Courier, "Liberation Mono", monospace'
  };
  var SWATCHES = ['#111827', '#dc2626', '#2563eb', '#16a34a', '#f59e0b', '#ffffff'];
  var SHAPE_TOOLS = { pen: 1, rect: 1, ellipse: 1, line: 1, arrow: 1, highlight: 1, whiteout: 1 };

  /* per-tool look; also applied to the selected edit when a control changes */
  var ts = {
    text: { color: '#111827', size: 16, font: 'helv', bold: false, italic: false },
    pen: { color: '#dc2626', width: 3 },
    highlight: { color: '#fde047', opacity: 0.4 },
    rect: { color: '#2563eb', width: 2, fill: false },
    ellipse: { color: '#2563eb', width: 2, fill: false },
    line: { color: '#111827', width: 2 },
    arrow: { color: '#111827', width: 2 },
    whiteout: {},
    tick: { color: '#16a34a', width: 3 },
    cross: { color: '#dc2626', width: 3 }
  };

  var el = {};
  ['uploadBox', 'dropZone', 'pdfFileInput', 'editorPanel', 'toolAlert', 'toolAlertText', 'peFile', 'undoBtn', 'redoBtn', 'downloadBtn',
    'peTools', 'peProps', 'peHint', 'peStage', 'peBox', 'peInner', 'peBg', 'peSvg', 'pePrev', 'peNext', 'pePageNo', 'zoomOut', 'zoomIn', 'zoomFit',
    'rotL', 'rotR', 'delPage', 'pagesBtn', 'pagesPanel', 'peThumbs', 'addBlank', 'statusBox', 'statusLabel', 'statusPercent', 'progressFill',
    'resultBox', 'statPages', 'statSize', 'keepEditing', 'anotherBtn', 'saveLink', 'imgInput', 'sigModal', 'sigCanvas', 'sigName', 'sigUse',
    'sigClear', 'sigCancel', 'changeFileBtn'
  ].forEach(function (id) { el[id] = $(id); });
  if (!el.dropZone) return;

  var tool = null, fileName = 'document.pdf', fileBytes = null;
  var pages = [], anns = {}, imgs = {}, uidSeq = 1, idSeq = 1;
  var cur = 0, zoom = 1, sel = null, activeTool = 'select', editing = null;
  var hist = [], histPos = -1, dirty = false;
  var renderCache = [], renderSeq = 0, downloadUrl = null, thumbUrls = {}, sigDrawn = false, lastSig = null;
  var drag = null;

  /* ---------------------------------------------------------------- helpers */
  function fmt(n) { return window.PDFM.formatBytes(n); }
  function showAlert(html) { el.toolAlertText.innerHTML = html; el.toolAlert.classList.remove('hidden'); }
  function hideAlert() { el.toolAlert.classList.add('hidden'); el.toolAlertText.textContent = ''; }
  function hint(t) { el.peHint.textContent = t || ''; }
  function setStatus(pct, label) {
    el.statusBox.classList.remove('hidden');
    pct = Math.max(0, Math.min(100, pct));
    el.progressFill.style.width = pct + '%';
    el.statusPercent.textContent = Math.round(pct) + '%';
    if (label) el.statusLabel.textContent = label;
  }
  function clone(o) { return JSON.parse(JSON.stringify(o)); }
  function svgEl(name, attrs) {
    var e = document.createElementNS(NS, name);
    for (var k in attrs) e.setAttribute(k, attrs[k]);
    return e;
  }
  function page() { return pages[cur]; }
  function pageAnns() { var p = page(); return p ? (anns[p.uid] = anns[p.uid] || []) : []; }
  function findAnn(id) { var l = pageAnns(); for (var i = 0; i < l.length; i++) if (l[i].id === id) return l[i]; return null; }
  function selAnn() { return sel ? findAnn(sel) : null; }
  function viewDims(p) { return (p.rot % 180) ? { w: p.h, h: p.w } : { w: p.w, h: p.h }; }
  function latin1(s) { return /^[ -~ -ÿ\n]*$/.test(s); }

  function friendly(err) {
    var m = String((err && err.message) || err || '');
    if (window.console && console.error) console.error(err);
    if (m.indexOf('ENCRYPTED_PDF') !== -1) return 'This PDF is password-protected. Unlock it first with the <a class="content-link" href="unlock-pdf.html">Unlock PDF</a> tool, then open it here.';
    if (m.indexOf('INVALID_PDF') !== -1) return 'This file could not be read as a PDF. It may be damaged. Try another file.';
    if (m.indexOf('TOO_MANY_PAGES') !== -1) return 'This PDF has more than 500 pages. Split it first with the <a class="content-link" href="splitter.html">Split PDF</a> tool.';
    return window.PDFM.engineError(err, 'Something went wrong while working on the PDF. Reload the page and try again.');
  }

  /* ---------------------------------------------------------------- history */
  function snapshot() { return JSON.stringify({ pages: pages, anns: anns, cur: cur }); }
  function commit() {
    hist = hist.slice(0, histPos + 1);
    hist.push(snapshot());
    if (hist.length > 80) hist.shift();
    histPos = hist.length - 1;
    dirty = true;
    syncUndo();
  }
  function restore(s) {
    var o = JSON.parse(s);
    pages = o.pages; anns = o.anns; cur = Math.min(o.cur, pages.length - 1);
    sel = null; finishEdit(true);
    showPage(cur);
    if (!el.pagesPanel.classList.contains('hidden')) buildThumbs();
  }
  function undo() { if (histPos > 0) { histPos--; restore(hist[histPos]); syncUndo(); } }
  function redo() { if (histPos < hist.length - 1) { histPos++; restore(hist[histPos]); syncUndo(); } }
  function syncUndo() { el.undoBtn.disabled = histPos <= 0; el.redoBtn.disabled = histPos >= hist.length - 1; }

  /* ---------------------------------------------------------------- engine */
  function ensureEngine() {
    if (!tool) tool = new window.PyTool({ packages: ['pillow'], pip: ['pypdfium2'], source: 'pdf-editor.py?v=1' });
    return tool.start(function (pct, label) { setStatus(pct, label); });
  }

  async function loadFile(f) {
    hideAlert();
    if (!f) return;
    if (!(f.type === 'application/pdf' || /\.pdf$/i.test(f.name))) { showAlert('"' + f.name + '" does not look like a PDF file. Please choose a .pdf file.'); return; }
    if (!f.size) { showAlert('The selected PDF file is empty.'); return; }
    try { fileBytes = new Uint8Array(await f.arrayBuffer()); }
    catch (e) { showAlert('Could not read this file from your device. Please try again.'); return; }
    fileName = f.name;
    el.uploadBox.classList.add('hidden');
    setStatus(3, 'Starting the Python engine...');
    try {
      await ensureEngine();
      var info = await tool.call('open_doc', {}, fileBytes, function (p, l) { setStatus(p, l); });
      el.statusBox.classList.add('hidden');
      pages = info.pages.map(function (p, i) { return { uid: uidSeq++, src: i, rot: 0, w: p.w, h: p.h }; });
      anns = {}; imgs = {}; sel = null; cur = 0; hist = []; histPos = -1; dirty = false;
      renderCache.forEach(function (c) { URL.revokeObjectURL(c.url); }); renderCache = [];
      Object.keys(thumbUrls).forEach(function (k) { URL.revokeObjectURL(thumbUrls[k]); }); thumbUrls = {};
      el.peFile.textContent = fileName;
      el.editorPanel.classList.remove('hidden');
      el.resultBox.classList.add('hidden');
      setTool('select');
      commit();
      zoom = fitZoom();
      showPage(0);
      hint('Pick a tool above. Use "Edit Text" and tap a line of text to change it.');
    } catch (err) {
      el.statusBox.classList.add('hidden');
      el.uploadBox.classList.remove('hidden');
      el.pdfFileInput.value = '';
      showAlert(friendly(err));
    }
  }

  /* ---------------------------------------------------------------- page display */
  function fitZoom() {
    var p = page(); if (!p) return 1;
    var vw = viewDims(p).w;
    var avail = Math.max(120, el.peStage.clientWidth - 20);
    return Math.max(0.15, Math.min(4, avail / vw));
  }

  function layout() {
    var p = page(); if (!p) return;
    var v = viewDims(p);
    el.peBox.style.width = Math.round(v.w * zoom) + 'px';
    el.peBox.style.height = Math.round(v.h * zoom) + 'px';
    el.peInner.style.width = Math.round(p.w * zoom) + 'px';
    el.peInner.style.height = Math.round(p.h * zoom) + 'px';
    el.peInner.style.transform = 'translate(-50%,-50%) rotate(' + p.rot + 'deg)';
    el.peSvg.setAttribute('viewBox', '0 0 ' + p.w + ' ' + p.h);
    el.pePageNo.textContent = 'Page ' + (cur + 1) + ' of ' + pages.length;
    el.pePrev.disabled = cur === 0;
    el.peNext.disabled = cur === pages.length - 1;
    el.delPage.disabled = pages.length <= 1;
  }

  function showPage(i) {
    cur = Math.max(0, Math.min(pages.length - 1, i));
    finishEdit(true);
    layout();
    drawAnns();
    renderBg();
  }

  function renderBg() {
    var p = page(); if (!p) return;
    if (p.src === null) { el.peBg.removeAttribute('src'); el.peBg.style.display = 'none'; return; }
    el.peBg.style.display = 'block';
    var dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    var scale = Math.max(0.5, Math.min(3, Math.round(zoom * dpr * 4) / 4));
    var key = p.src + ':' + scale;
    for (var i = 0; i < renderCache.length; i++) {
      if (renderCache[i].key === key) { el.peBg.src = renderCache[i].url; return; }
    }
    var mySeq = ++renderSeq, uid = p.uid;
    tool.call('render', { index: p.src, scale: scale, quality: 86 }, null, null).then(function (r) {
      var url = URL.createObjectURL(new Blob([r.data], { type: 'image/jpeg' }));
      renderCache.push({ key: key, url: url });
      if (renderCache.length > 8) { var old = renderCache.shift(); if (old.url !== el.peBg.src) URL.revokeObjectURL(old.url); }
      if (mySeq === renderSeq && page() && page().uid === uid) el.peBg.src = url;
    }).catch(function (err) { showAlert(friendly(err)); });
  }

  /* ---------------------------------------------------------------- drawing annotations */
  function textLines(a) { return String(a.text || '').split('\n'); }

  function makeEl(a) {
    var g = svgEl('g', { 'data-id': a.id, 'class': 'pe-ann' });
    if (a.type === 'text') {
      if (a.cover) g.appendChild(svgEl('rect', { x: a.cover.x - 1, y: a.cover.y - 1, width: a.cover.w + 2, height: a.cover.h + 2, fill: '#ffffff' }));
      var lines = textLines(a), t = svgEl('text', {
        'font-size': a.size, fill: a.color, 'font-family': FONTS[a.font] || FONTS.helv,
        'font-weight': a.bold ? '700' : '400', 'font-style': a.italic ? 'italic' : 'normal', 'xml:space': 'preserve'
      });
      t.style.whiteSpace = 'pre';
      lines.forEach(function (ln, i) {
        var s = svgEl('tspan', { x: a.x, y: a.y + a.size * 0.9 + i * a.size * 1.2 });
        s.textContent = ln === '' ? ' ' : ln;
        t.appendChild(s);
      });
      g.appendChild(t);
      g._text = t;
    } else if (a.type === 'rect') {
      g.appendChild(svgEl('rect', {
        x: a.x, y: a.y, width: a.w, height: a.h, fill: a.fill || 'none', 'fill-opacity': a.fillOpacity == null ? 1 : a.fillOpacity,
        stroke: a.stroke || 'none', 'stroke-width': a.strokeWidth || 0
      }));
    } else if (a.type === 'paths') {
      a.paths.forEach(function (pts) {
        var d = pts.map(function (q, i) { return (i ? 'L' : 'M') + q[0] + ' ' + q[1]; }).join(' ') + (a.closed ? ' Z' : '');
        g.appendChild(svgEl('path', {
          d: d, fill: a.fill ? a.fill : 'none', 'fill-opacity': a.opacity == null ? 1 : a.opacity, stroke: a.color, 'stroke-width': a.width,
          'stroke-opacity': a.opacity == null ? 1 : a.opacity, 'stroke-linecap': 'round', 'stroke-linejoin': 'round'
        }));
        /* wider invisible stroke so thin lines are easy to hit with a finger */
        g.appendChild(svgEl('path', { d: d, fill: 'none', stroke: 'transparent', 'stroke-width': Math.max(a.width, 14 / zoom), 'stroke-linecap': 'round' }));
      });
    } else if (a.type === 'image') {
      g.appendChild(svgEl('image', { x: a.x, y: a.y, width: a.w, height: a.h, href: imgs[a.img] || '', preserveAspectRatio: 'none' }));
    }
    return g;
  }

  function bbox(a, g) {
    if (a.type === 'text') {
      var b = g && g._text ? g._text.getBBox() : { x: a.x, y: a.y, width: 20, height: a.size * 1.2 };
      a.w = b.width;
      return { x: a.x, y: a.y, w: Math.max(b.width, a.size), h: textLines(a).length * a.size * 1.2 };
    }
    if (a.type === 'rect' || a.type === 'image') return { x: a.x, y: a.y, w: a.w, h: a.h };
    var x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9, pad = (a.width || 2) / 2;
    a.paths.forEach(function (pts) { pts.forEach(function (q) { x0 = Math.min(x0, q[0]); y0 = Math.min(y0, q[1]); x1 = Math.max(x1, q[0]); y1 = Math.max(y1, q[1]); }); });
    return { x: x0 - pad, y: y0 - pad, w: Math.max(x1 - x0 + 2 * pad, 2), h: Math.max(y1 - y0 + 2 * pad, 2) };
  }

  function drawAnns() {
    var svg = el.peSvg;
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    var selBox = null;
    pageAnns().forEach(function (a) {
      var g = makeEl(a);
      svg.appendChild(g);
      if (a.id === sel) selBox = bbox(a, g);
    });
    if (editing) { var ea = findAnn(editing.id); if (ea) { var eg = svg.querySelector('[data-id="' + ea.id + '"]'); if (eg) eg.style.opacity = '0'; } }
    if (selBox) {
      var k = 1 / zoom, r = 9 * k;
      var s = svgEl('g', { 'class': 'pe-sel' });
      s.appendChild(svgEl('rect', { x: selBox.x - 2 * k, y: selBox.y - 2 * k, width: selBox.w + 4 * k, height: selBox.h + 4 * k, fill: 'none', stroke: '#2563eb', 'stroke-width': 1.5 * k, 'stroke-dasharray': (5 * k) + ' ' + (3 * k), 'pointer-events': 'none' }));
      var h = svgEl('circle', { cx: selBox.x + selBox.w + 2 * k, cy: selBox.y + selBox.h + 2 * k, r: r, fill: '#ffffff', stroke: '#2563eb', 'stroke-width': 2 * k, 'data-handle': 'se' });
      h.style.cursor = 'nwse-resize'; h.style.touchAction = 'none';
      s.appendChild(h);
      svg.appendChild(s);
    }
    syncProps();
  }

  /* ---------------------------------------------------------------- pointer input */
  function pt(e) {
    var m = el.peSvg.getScreenCTM();
    if (!m) return { x: 0, y: 0 };
    var p = el.peSvg.createSVGPoint(); p.x = e.clientX; p.y = e.clientY;
    var q = p.matrixTransform(m.inverse());
    return { x: q.x, y: q.y };
  }
  function clampPt(q) { var p = page(); return { x: Math.max(0, Math.min(p.w, q.x)), y: Math.max(0, Math.min(p.h, q.y)) }; }

  function move(a, dx, dy) {
    if (a.type === 'paths') a.paths = a.paths.map(function (pts) { return pts.map(function (q) { return [q[0] + dx, q[1] + dy]; }); });
    else { a.x += dx; a.y += dy; if (a.cover) { a.cover.x += dx; a.cover.y += dy; } }
  }

  function newAnn(extra) { var a = { id: idSeq++ }; for (var k in extra) a[k] = extra[k]; pageAnns().push(a); return a; }

  function shapeFor(tl, p0, p1, shift) {
    var x = Math.min(p0.x, p1.x), y = Math.min(p0.y, p1.y), w = Math.abs(p1.x - p0.x), h = Math.abs(p1.y - p0.y);
    var s = ts[tl];
    if (tl === 'rect') return { type: 'rect', x: x, y: y, w: w, h: h, stroke: s.color, strokeWidth: s.width, fill: s.fill ? s.color : null, fillOpacity: s.fill ? 0.3 : 1 };
    if (tl === 'highlight') return { type: 'rect', x: x, y: y, w: w, h: h, fill: s.color, fillOpacity: s.opacity, kind: 'highlight' };
    if (tl === 'whiteout') return { type: 'rect', x: x, y: y, w: w, h: h, fill: '#ffffff', fillOpacity: 1, kind: 'whiteout' };
    if (tl === 'ellipse') {
      var pts = [], n = 48, cx = x + w / 2, cy = y + h / 2;
      for (var i = 0; i < n; i++) { var t = 2 * Math.PI * i / n; pts.push([cx + w / 2 * Math.cos(t), cy + h / 2 * Math.sin(t)]); }
      return { type: 'paths', paths: [pts], closed: true, color: s.color, width: s.width, opacity: 1, fill: s.fill ? s.color : null };
    }
    var paths = [[[p0.x, p0.y], [p1.x, p1.y]]];
    if (tl === 'arrow') {
      var ang = Math.atan2(p1.y - p0.y, p1.x - p0.x), L = Math.max(8, s.width * 4);
      paths.push([[p1.x - L * Math.cos(ang - 0.45), p1.y - L * Math.sin(ang - 0.45)], [p1.x, p1.y], [p1.x - L * Math.cos(ang + 0.45), p1.y - L * Math.sin(ang + 0.45)]]);
    }
    return { type: 'paths', paths: paths, color: s.color, width: s.width, opacity: 1 };
  }

  el.peSvg.addEventListener('pointerdown', function (e) {
    if (editing) { finishEdit(); }
    if (e.button !== undefined && e.button > 0) return;
    var p = clampPt(pt(e));
    var handle = e.target.getAttribute && e.target.getAttribute('data-handle');
    var holder = e.target.closest ? e.target.closest('[data-id]') : null;

    if (activeTool === 'select' || handle) {
      if (handle && sel) {
        var a = selAnn(); if (!a) return;
        var g = el.peSvg.querySelector('[data-id="' + a.id + '"]');
        drag = { mode: 'resize', id: a.id, orig: clone(a), box: bbox(a, g), start: p, moved: false };
        el.peSvg.setPointerCapture(e.pointerId);
        e.preventDefault();
        return;
      }
      if (holder) {
        var id = parseInt(holder.getAttribute('data-id'), 10);
        var wasSel = sel === id;
        sel = id;
        var an = selAnn();
        drag = { mode: 'move', id: id, orig: clone(an), start: p, moved: false, wasSel: wasSel };
        el.peSvg.setPointerCapture(e.pointerId);
        drawAnns();
        e.preventDefault();
      } else if (sel) { sel = null; drawAnns(); }
      return;
    }

    if (activeTool === 'text') { e.preventDefault(); addText(p); return; }
    if (activeTool === 'edittext') { e.preventDefault(); editExisting(p); return; }
    if (activeTool === 'tick' || activeTool === 'cross') { e.preventDefault(); addStamp(activeTool, p); return; }
    if (activeTool === 'pen') {
      var s = ts.pen;
      var a2 = newAnn({ type: 'paths', paths: [[[p.x, p.y]]], color: s.color, width: s.width, opacity: 1 });
      drag = { mode: 'pen', id: a2.id, moved: false };
      sel = null;
      el.peSvg.setPointerCapture(e.pointerId); e.preventDefault(); drawAnns();
      return;
    }
    if (SHAPE_TOOLS[activeTool]) {
      drag = { mode: 'shape', tool: activeTool, start: p, id: null, moved: false };
      sel = null;
      el.peSvg.setPointerCapture(e.pointerId); e.preventDefault();
    }
  });

  el.peSvg.addEventListener('pointermove', function (e) {
    if (!drag) return;
    var p = clampPt(pt(e));
    drag.moved = true;
    var list = pageAnns();
    if (drag.mode === 'move') {
      var a = findAnn(drag.id); if (!a) return;
      var o = clone(drag.orig); move(o, p.x - drag.start.x, p.y - drag.start.y);
      replaceAnn(a, o);
    } else if (drag.mode === 'resize') {
      var a3 = findAnn(drag.id); if (!a3) return;
      var o2 = clone(drag.orig), b = drag.box;
      var sx = Math.max(0.05, (p.x - b.x) / Math.max(b.w, 1)), sy = Math.max(0.05, (p.y - b.y) / Math.max(b.h, 1));
      if (o2.type === 'text') { o2.size = Math.max(4, Math.min(200, drag.orig.size * Math.max(sx, sy))); }
      else if (o2.type === 'image') { var f = Math.max(sx, sy); o2.w = drag.orig.w * f; o2.h = drag.orig.h * f; }
      else if (o2.type === 'rect') { o2.w = Math.max(2, drag.orig.w * sx); o2.h = Math.max(2, drag.orig.h * sy); }
      else if (o2.type === 'paths') { o2.paths = drag.orig.paths.map(function (pts) { return pts.map(function (q) { return [b.x + (q[0] - b.x) * sx, b.y + (q[1] - b.y) * sy]; }); }); }
      replaceAnn(a3, o2);
    } else if (drag.mode === 'pen') {
      var pa = findAnn(drag.id), pts = pa.paths[0], last = pts[pts.length - 1];
      if (Math.hypot(p.x - last[0], p.y - last[1]) > 1.2 / zoom) pts.push([p.x, p.y]);
    } else if (drag.mode === 'shape') {
      var shp = shapeFor(drag.tool, drag.start, p);
      if (!drag.id) { var na = newAnn(shp); drag.id = na.id; } else replaceAnn(findAnn(drag.id), shp);
    }
    drawAnns();
    void list;
  });

  function replaceAnn(target, repl) { var keep = target.id; for (var k in target) delete target[k]; for (var j in repl) target[j] = repl[j]; target.id = keep; }

  function endDrag(e) {
    if (!drag) return;
    var d = drag; drag = null;
    try { el.peSvg.releasePointerCapture(e.pointerId); } catch (x) { /* already released */ }
    if (d.mode === 'move' || d.mode === 'resize') { if (d.moved) commit(); else if (d.mode === 'move' && d.wasSel) { var a = selAnn(); if (a && a.type === 'text') startEdit(a); } }
    else if (d.mode === 'pen') {
      var pa = findAnn(d.id);
      if (pa) { sel = pa.id; commit(); drawAnns(); }
    } else if (d.mode === 'shape') {
      if (d.id) {
        var sa = findAnn(d.id);
        var b = bbox(sa, null);
        if ((sa.type === 'rect' || sa.type === 'paths') && b.w < 3 && b.h < 3) {
          pageAnns().splice(pageAnns().indexOf(sa), 1);
        } else { sel = sa.id; commit(); }
        drawAnns();
      }
    }
  }
  el.peSvg.addEventListener('pointerup', endDrag);
  el.peSvg.addEventListener('pointercancel', function (e) {
    if (drag && (drag.mode === 'move' || drag.mode === 'resize') && drag.moved) { endDrag(e); return; }
    drag = null; drawAnns();
  });
  el.peSvg.addEventListener('dblclick', function (e) {
    var holder = e.target.closest ? e.target.closest('[data-id]') : null;
    if (!holder) return;
    var a = findAnn(parseInt(holder.getAttribute('data-id'), 10));
    if (a && a.type === 'text') { sel = a.id; startEdit(a); }
  });

  /* ---------------------------------------------------------------- text */
  function addText(p) {
    var s = ts.text;
    var a = newAnn({ type: 'text', x: p.x, y: Math.max(0, p.y - s.size * 0.5), text: '', size: s.size, color: s.color, font: s.font, bold: s.bold, italic: s.italic });
    sel = a.id;
    drawAnns();
    startEdit(a, true);
  }

  function startEdit(a, isNew) {
    finishEdit();
    var ta = document.createElement('textarea');
    ta.className = 'pe-ta';
    ta.value = a.text;
    ta.setAttribute('aria-label', 'Edit the text');
    ta.setAttribute('autocapitalize', 'sentences');
    el.peInner.appendChild(ta);
    editing = { id: a.id, ta: ta, isNew: !!isNew, before: a.text };
    function fit() {
      var lines = ta.value.split('\n'), longest = 0;
      lines.forEach(function (l) { longest = Math.max(longest, l.length); });
      ta.style.fontSize = (a.size * zoom) + 'px';
      ta.style.fontFamily = FONTS[a.font] || FONTS.helv;
      ta.style.fontWeight = a.bold ? '700' : '400';
      ta.style.fontStyle = a.italic ? 'italic' : 'normal';
      ta.style.color = a.color === '#ffffff' ? '#111827' : a.color;
      ta.style.left = (a.x * zoom) + 'px';
      ta.style.top = (a.y * zoom) + 'px';
      ta.rows = lines.length;
      ta.style.height = (lines.length * a.size * 1.2 * zoom + 2) + 'px';
      ta.style.width = (Math.max(6, longest + 2) * a.size * 0.55 * zoom) + 'px';
    }
    fit();
    ta.addEventListener('input', function () { a.text = ta.value; fit(); });
    ta.addEventListener('keydown', function (e) {
      e.stopPropagation();
      if (e.key === 'Escape') { e.preventDefault(); finishEdit(); }
      else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); finishEdit(); }
    });
    drawAnns();
    ta.focus();
    if (!isNew) ta.select();
    syncProps();
  }

  function finishEdit(silent) {
    if (!editing) return;
    var e = editing; editing = null;
    var a = findAnn(e.id);
    if (e.ta.parentNode) e.ta.parentNode.removeChild(e.ta);
    if (!a) return;
    a.text = e.ta.value;
    if (e.isNew && a.replace != null && a.text === e.before) {
      /* opened an existing line and closed it without changing anything: leave the PDF as it was */
      pageAnns().splice(pageAnns().indexOf(a), 1);
      if (sel === a.id) sel = null;
    } else if (!a.text.trim()) {
      pageAnns().splice(pageAnns().indexOf(a), 1);
      if (sel === a.id) sel = null;
      if (!silent) { commit(); }
    } else if (!silent && (e.isNew || a.text !== e.before)) commit();
    drawAnns();
  }

  async function editExisting(p) {
    var pg = page();
    if (pg.src === null) { hint('This is a blank page you added, so it has no existing text. Use "Add Text".'); return; }
    var list = pageAnns();
    for (var i = list.length - 1; i >= 0; i--) {
      var c = list[i];
      if (c.type === 'text' && c.replace != null && c.cover && p.x >= c.cover.x && p.x <= c.cover.x + c.cover.w && p.y >= c.cover.y && p.y <= c.cover.y + c.cover.h) { sel = c.id; drawAnns(); startEdit(c); return; }
    }
    hint('Looking for text here...');
    var uid = pg.uid;
    try {
      var r = await tool.call('hit_text', { index: pg.src, x: p.x, y: p.y }, null, null);
      if (!page() || page().uid !== uid) return;
      if (!r.found) {
        hint(r.reason === 'rotated' ? 'Text on rotated pages cannot be replaced. Use "Add Text" instead.' : 'No editable text here. If this PDF is a scan, use "Add Text" with a white-out box.');
        return;
      }
      for (var j = 0; j < list.length; j++) if (list[j].replace === r.index) { sel = list[j].id; drawAnns(); startEdit(list[j]); return; }
      var a = newAnn({
        type: 'text', x: r.x, y: r.baseline - 0.9 * r.size, text: r.text, size: Math.round(r.size * 10) / 10, color: r.color, font: r.font, bold: r.bold, italic: r.italic,
        replace: r.index, cover: { x: r.bx, y: r.by, w: r.bw, h: r.bh }
      });
      sel = a.id;
      hint('Change the text, then tap Done. The original words are removed from the PDF.');
      drawAnns();
      startEdit(a, true);
    } catch (err) { hint(''); showAlert(friendly(err)); }
  }

  /* ---------------------------------------------------------------- stamps, images, signature */
  function addStamp(kind, p) {
    var s = ts[kind], sz = 24, x = p.x - sz / 2, y = p.y - sz / 2;
    var shapes = kind === 'tick' ? [[[0.1, 0.55], [0.4, 0.85], [0.92, 0.12]]] : [[[0.12, 0.12], [0.88, 0.88]], [[0.88, 0.12], [0.12, 0.88]]];
    var paths = shapes.map(function (pts) { return pts.map(function (q) { return [x + q[0] * sz, y + q[1] * sz]; }); });
    var a = newAnn({ type: 'paths', paths: paths, color: s.color, width: s.width, opacity: 1 });
    sel = a.id; commit(); drawAnns();
  }

  function placeImage(dataUrl, w, h) {
    var p = page(), maxW = p.w * 0.45, f = Math.min(1, maxW / w, (p.h * 0.45) / h);
    var id = 'i' + (idSeq++); imgs[id] = dataUrl;
    var a = newAnn({ type: 'image', img: id, x: (p.w - w * f) / 2, y: (p.h - h * f) / 3, w: w * f, h: h * f });
    sel = a.id; setTool('select'); commit(); drawAnns();
  }

  function loadImageFile(f) {
    if (!f) return;
    var url = URL.createObjectURL(f), im = new Image();
    im.onload = function () {
      var max = 1600, k = Math.min(1, max / Math.max(im.naturalWidth, im.naturalHeight));
      var c = document.createElement('canvas'); c.width = Math.max(1, Math.round(im.naturalWidth * k)); c.height = Math.max(1, Math.round(im.naturalHeight * k));
      c.getContext('2d').drawImage(im, 0, 0, c.width, c.height);
      var png = /png|webp|gif|svg/i.test(f.type);
      placeImage(c.toDataURL(png ? 'image/png' : 'image/jpeg', 0.9), c.width, c.height);
      URL.revokeObjectURL(url);
    };
    im.onerror = function () { URL.revokeObjectURL(url); showAlert('That picture could not be opened. Try a JPG or PNG file.'); };
    im.src = url;
  }

  function openSig() {
    el.sigModal.classList.remove('hidden');
    var c = el.sigCanvas, r = c.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
    c.width = Math.round(r.width * dpr); c.height = Math.round(r.height * dpr);
    var x = c.getContext('2d'); x.setTransform(dpr, 0, 0, dpr, 0, 0); x.clearRect(0, 0, r.width, r.height);
    x.lineWidth = 2.6; x.lineCap = 'round'; x.lineJoin = 'round'; x.strokeStyle = '#1e3a8a';
    sigDrawn = false; el.sigName.value = '';
    if (lastSig) { el.sigUse.setAttribute('data-has-last', '1'); }
    el.sigName.focus();
  }
  function closeSig() { el.sigModal.classList.add('hidden'); if (activeTool === 'sign') setTool('select'); }

  (function sigPad() {
    var c = el.sigCanvas, down = false;
    function p(e) { var r = c.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; }
    c.addEventListener('pointerdown', function (e) { down = true; c.setPointerCapture(e.pointerId); var q = p(e), x = c.getContext('2d'); x.beginPath(); x.moveTo(q.x, q.y); x.lineTo(q.x + 0.1, q.y + 0.1); x.stroke(); sigDrawn = true; e.preventDefault(); });
    c.addEventListener('pointermove', function (e) { if (!down) return; var q = p(e), x = c.getContext('2d'); x.lineTo(q.x, q.y); x.stroke(); });
    c.addEventListener('pointerup', function () { down = false; });
    c.addEventListener('pointercancel', function () { down = false; });
  })();

  function trimmed(canvas) {
    var ctx = canvas.getContext('2d'), w = canvas.width, h = canvas.height, d = ctx.getImageData(0, 0, w, h).data, x0 = w, y0 = h, x1 = 0, y1 = 0;
    for (var y = 0; y < h; y++) for (var x = 0; x < w; x++) if (d[(y * w + x) * 4 + 3] > 8) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    if (x1 <= x0 || y1 <= y0) return null;
    var pad = 6, c = document.createElement('canvas');
    c.width = x1 - x0 + 1 + 2 * pad; c.height = y1 - y0 + 1 + 2 * pad;
    c.getContext('2d').drawImage(canvas, x0, y0, x1 - x0 + 1, y1 - y0 + 1, pad, pad, x1 - x0 + 1, y1 - y0 + 1);
    return c;
  }

  function useSig() {
    var out = null, name = el.sigName.value.trim();
    if (sigDrawn) out = trimmed(el.sigCanvas);
    else if (name) {
      var c = document.createElement('canvas'), x = c.getContext('2d');
      var font = '64px "Segoe Script","Brush Script MT","Lucida Handwriting","Snell Roundhand",cursive';
      x.font = font; c.width = Math.ceil(x.measureText(name).width) + 40; c.height = 120;
      x = c.getContext('2d'); x.font = font; x.fillStyle = '#1e3a8a'; x.textBaseline = 'alphabetic'; x.fillText(name, 20, 80);
      out = trimmed(c);
    }
    if (!out) { showAlert('Draw your signature in the box, or type your name.'); return; }
    hideAlert();
    lastSig = out.toDataURL('image/png');
    var w = out.width, h = out.height, k = 160 / Math.max(w, h * 2.5);
    el.sigModal.classList.add('hidden');
    placeImage(lastSig, w * k * 1.0, h * k * 1.0);
  }

  /* ---------------------------------------------------------------- tools and properties */
  function setTool(t) {
    finishEdit();
    activeTool = t;
    el.peStage.setAttribute('data-tool', t);
    Array.prototype.forEach.call(el.peTools.querySelectorAll('[data-tool]'), function (b) {
      var on = b.getAttribute('data-tool') === t;
      b.classList.toggle('is-active', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    if (t !== 'select') sel = null;
    var tips = {
      select: 'Tap an item to move or resize it. Drag the background to scroll.',
      edittext: 'Tap a line of text on the page to change it.',
      text: 'Tap where the new text should go.',
      pen: 'Draw with a finger, stylus or mouse.',
      highlight: 'Drag a box over the words to highlight.',
      rect: 'Drag to draw a rectangle.', ellipse: 'Drag to draw an oval.', line: 'Drag to draw a line.', arrow: 'Drag to draw an arrow.',
      whiteout: 'Drag a white box over what you want to hide. For private data, use Redact PDF instead.',
      tick: 'Tap to place a tick mark.', cross: 'Tap to place a cross.'
    };
    hint(tips[t] || '');
    if (t === 'image') { el.imgInput.value = ''; el.imgInput.click(); }
    if (t === 'sign') { openSig(); }
    drawAnns();
  }

  function mkRow(parent, label, node) {
    var d = document.createElement('div'); d.className = 'pe-prop';
    if (label) { var s = document.createElement('span'); s.textContent = label; d.appendChild(s); }
    d.appendChild(node); parent.appendChild(d); return d;
  }
  function mkBtn(text, icon, cls, fn, aria) {
    var b = document.createElement('button'); b.type = 'button'; b.className = 'pe-btn' + (cls ? ' ' + cls : '');
    b.innerHTML = '<i class="fa-solid ' + icon + '" aria-hidden="true"></i>' + (text ? '<span>' + text + '</span>' : '');
    if (aria) b.setAttribute('aria-label', aria);
    b.addEventListener('click', fn); return b;
  }

  function syncProps() {
    var box = el.peProps;
    if (editing && document.activeElement === editing.ta) { /* keep the editor focused; rebuild only the controls */ }
    box.textContent = '';
    var a = selAnn();
    var kind = a ? (a.type === 'text' ? 'text' : a.type === 'rect' ? (a.kind || 'rect') : a.type === 'image' ? 'image' : 'paths') : activeTool;
    var target = a, settings = ts[kind] || (a && a.type === 'paths' ? ts.pen : null);

    function apply(prop, val, annProp) {
      if (settings) settings[prop] = val;
      if (target) { target[annProp || prop] = val; if (annProp === 'color' && target.type === 'rect') { target.fill = val; } drawAnns(); commit(); }
    }

    if (kind === 'text' || (target && target.type === 'text')) {
      var s = ts.text, src = target || s;
      var sz = document.createElement('input'); sz.type = 'range'; sz.min = 6; sz.max = 96; sz.value = src.size; sz.className = 'pe-range'; sz.setAttribute('aria-label', 'Text size');
      var szl = document.createElement('span'); szl.textContent = Math.round(src.size) + ' pt';
      sz.addEventListener('input', function () { szl.textContent = sz.value + ' pt'; s.size = +sz.value; if (target) { target.size = +sz.value; } });
      sz.addEventListener('change', function () { if (target) { drawAnns(); commit(); } });
      var wrap = document.createElement('span'); wrap.style.display = 'flex'; wrap.style.alignItems = 'center'; wrap.style.gap = '0.4rem'; wrap.appendChild(sz); wrap.appendChild(szl);
      mkRow(box, 'Size', wrap);
      var fs = document.createElement('select'); fs.setAttribute('aria-label', 'Font');
      [['helv', 'Sans'], ['times', 'Serif'], ['cour', 'Mono']].forEach(function (o) { fs.add(new Option(o[1], o[0])); });
      fs.value = src.font || 'helv';
      fs.addEventListener('change', function () { apply('font', fs.value); });
      mkRow(box, 'Font', fs);
      box.appendChild(mkBtn('', 'fa-bold', src.bold ? 'is-active' : '', function () { apply('bold', !src.bold); syncProps(); }, 'Bold'));
      box.appendChild(mkBtn('', 'fa-italic', src.italic ? 'is-active' : '', function () { apply('italic', !src.italic); syncProps(); }, 'Italic'));
    }
    if (kind === 'highlight' || (target && target.kind === 'highlight')) {
      var op = document.createElement('input'); op.type = 'range'; op.min = 10; op.max = 90; op.className = 'pe-range'; op.setAttribute('aria-label', 'Highlight strength');
      op.value = Math.round(((target && target.fillOpacity) || ts.highlight.opacity) * 100);
      op.addEventListener('change', function () { ts.highlight.opacity = op.value / 100; if (target) { target.fillOpacity = op.value / 100; drawAnns(); commit(); } });
      mkRow(box, 'Strength', op);
    }
    var needsWidth = kind === 'pen' || kind === 'rect' && !(target && target.kind) || kind === 'ellipse' || kind === 'line' || kind === 'arrow' || kind === 'tick' || kind === 'cross' || (target && target.type === 'paths');
    if (needsWidth && kind !== 'highlight' && kind !== 'whiteout' && kind !== 'image') {
      var wd = document.createElement('input'); wd.type = 'range'; wd.min = 1; wd.max = 16; wd.className = 'pe-range'; wd.setAttribute('aria-label', 'Line thickness');
      var cw = target ? (target.type === 'rect' ? target.strokeWidth : target.width) : (settings && settings.width) || 2;
      wd.value = cw;
      wd.addEventListener('change', function () {
        if (settings) settings.width = +wd.value;
        if (target) { if (target.type === 'rect') target.strokeWidth = +wd.value; else target.width = +wd.value; drawAnns(); commit(); }
      });
      mkRow(box, 'Thickness', wd);
    }
    var showColor = kind !== 'whiteout' && kind !== 'image' && kind !== 'select' && kind !== 'edittext' && kind !== 'sign';
    if (showColor && (settings || target)) {
      var cur0 = target ? (target.type === 'text' ? target.color : target.type === 'rect' ? (target.kind ? target.fill : target.stroke) : target.color) : (settings && settings.color);
      var sw = document.createElement('div'); sw.className = 'pe-swatches'; sw.setAttribute('role', 'group'); sw.setAttribute('aria-label', 'Color');
      var list = SWATCHES.slice();
      if (kind === 'highlight' || (target && target.kind === 'highlight')) list = ['#fde047', '#86efac', '#93c5fd', '#f9a8d4', '#fdba74'];
      list.forEach(function (c) {
        var b = document.createElement('button'); b.type = 'button'; b.className = 'pe-sw' + (cur0 === c ? ' is-active' : ''); b.style.background = c; b.setAttribute('aria-label', 'Color ' + c);
        b.addEventListener('click', function () { setColor(c); });
        sw.appendChild(b);
      });
      var ci = document.createElement('input'); ci.type = 'color'; ci.className = 'pe-color'; ci.value = /^#[0-9a-f]{6}$/i.test(cur0 || '') ? cur0 : '#111827'; ci.setAttribute('aria-label', 'Custom color');
      ci.addEventListener('change', function () { setColor(ci.value); });
      sw.appendChild(ci);
      mkRow(box, 'Color', sw);
    }
    if ((kind === 'rect' || kind === 'ellipse') && !(target && target.kind)) {
      var cur1 = target ? (target.type === 'rect' ? !!target.fill : !!target.fill) : ts[kind].fill;
      box.appendChild(mkBtn('Fill', 'fa-fill-drip', cur1 ? 'is-active' : '', function () {
        var nv = !cur1; ts.rect.fill = ts.ellipse.fill = nv;
        if (target) { var col = target.type === 'rect' ? target.stroke : target.color; target.fill = nv ? col : null; target.fillOpacity = nv ? 0.3 : 1; drawAnns(); commit(); } else syncProps();
      }, 'Fill the shape'));
    }
    if (editing) {
      box.appendChild(mkBtn('Done', 'fa-check', 'is-primary', function () { finishEdit(); }, 'Finish editing the text'));
    } else if (a) {
      if (a.type === 'text') box.appendChild(mkBtn('Edit text', 'fa-pen', '', function () { startEdit(a); }, 'Edit the text'));
      box.appendChild(mkBtn('Copy', 'fa-clone', '', duplicateSel, 'Duplicate'));
      box.appendChild(mkBtn('Delete', 'fa-trash', 'is-danger', deleteSel, 'Delete this item'));
    }
    if (!box.firstChild) {
      var t = document.createElement('span'); t.className = 'pe-prop'; t.textContent = 'Choose a tool above, or tap an item on the page to change it.';
      box.appendChild(t);
    }
  }

  function setColor(c) {
    var a = selAnn(), kind = a ? (a.type === 'text' ? 'text' : a.type === 'rect' ? (a.kind || 'rect') : 'paths') : activeTool;
    if (ts[kind]) ts[kind].color = c;
    if (a) {
      if (a.type === 'text' || a.type === 'paths') { a.color = c; if (a.type === 'paths' && a.fill) a.fill = c; }
      else if (a.type === 'rect') { if (a.kind === 'highlight') a.fill = c; else { a.stroke = c; if (a.fill) a.fill = c; } }
      drawAnns(); commit();
    } else syncProps();
  }

  function deleteSel() {
    var a = selAnn(); if (!a) return;
    pageAnns().splice(pageAnns().indexOf(a), 1);
    sel = null; commit(); drawAnns();
  }
  function duplicateSel() {
    var a = selAnn(); if (!a) return;
    var c = clone(a); c.id = idSeq++; move(c, 12, 12); delete c.replace; delete c.cover;
    pageAnns().push(c); sel = c.id; commit(); drawAnns();
  }

  /* ---------------------------------------------------------------- pages panel */
  function thumbQueue(src, cb) {
    if (thumbUrls[src]) { cb(thumbUrls[src]); return; }
    tool.call('render', { index: src, scale: 0.28, quality: 70 }, null, null).then(function (r) {
      thumbUrls[src] = URL.createObjectURL(new Blob([r.data], { type: 'image/jpeg' }));
      cb(thumbUrls[src]);
    }).catch(function () { /* thumbnails are optional */ });
  }

  function buildThumbs() {
    var box = el.peThumbs; box.textContent = '';
    pages.forEach(function (p, i) {
      var d = document.createElement('div'); d.className = 'pe-thumb' + (i === cur ? ' is-current' : '');
      var im = document.createElement('div'); im.className = 'pe-thumb-img'; im.setAttribute('role', 'button'); im.setAttribute('tabindex', '0'); im.setAttribute('aria-label', 'Go to page ' + (i + 1));
      if (p.src === null) { im.style.aspectRatio = p.w + ' / ' + p.h; im.textContent = 'Blank'; }
      else {
        var img = document.createElement('img'); img.alt = ''; img.style.transform = 'rotate(' + p.rot + 'deg)'; im.appendChild(img);
        thumbQueue(p.src, function (u) { img.src = u; });
      }
      im.addEventListener('click', function () { showPage(i); buildThumbs(); });
      im.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); showPage(i); buildThumbs(); } });
      d.appendChild(im);
      var ops = document.createElement('div'); ops.className = 'pe-thumb-ops';
      var b1 = mkBtn('', 'fa-arrow-left', '', function () { movePage(i, -1); }, 'Move page ' + (i + 1) + ' earlier'); b1.disabled = i === 0;
      var b2 = mkBtn('', 'fa-arrow-right', '', function () { movePage(i, 1); }, 'Move page ' + (i + 1) + ' later'); b2.disabled = i === pages.length - 1;
      var b3 = mkBtn('', 'fa-rotate-right', '', function () { pages[i].rot = (pages[i].rot + 90) % 360; afterPageOp(i); }, 'Rotate page ' + (i + 1));
      var b4 = mkBtn('', 'fa-copy', '', function () { dupPage(i); }, 'Duplicate page ' + (i + 1));
      var b5 = mkBtn('', 'fa-trash', 'is-danger', function () { removePage(i); }, 'Delete page ' + (i + 1)); b5.disabled = pages.length <= 1;
      [b1, b2, b3, b4, b5].forEach(function (b) { ops.appendChild(b); });
      d.appendChild(ops);
      var lab = document.createElement('small'); lab.textContent = 'Page ' + (i + 1) + (p.src === null ? ' (new)' : ''); d.appendChild(lab);
      box.appendChild(d);
    });
  }

  function afterPageOp(i) { commit(); cur = Math.max(0, Math.min(pages.length - 1, i)); showPage(cur); buildThumbs(); }
  function movePage(i, dir) { var j = i + dir; if (j < 0 || j >= pages.length) return; var t = pages[i]; pages[i] = pages[j]; pages[j] = t; afterPageOp(j); }
  function removePage(i) { if (pages.length <= 1) return; var uid = pages[i].uid; pages.splice(i, 1); delete anns[uid]; afterPageOp(Math.min(i, pages.length - 1)); }
  function dupPage(i) {
    var p = clone(pages[i]); p.uid = uidSeq++;
    var list = clone(anns[pages[i].uid] || []); list.forEach(function (a) { a.id = idSeq++; });
    anns[p.uid] = list; pages.splice(i + 1, 0, p); afterPageOp(i + 1);
  }
  function addBlankPage() {
    var p = page(); var v = { w: p.w, h: p.h };
    pages.splice(cur + 1, 0, { uid: uidSeq++, src: null, rot: 0, w: v.w, h: v.h });
    afterPageOp(cur + 1);
  }

  /* ---------------------------------------------------------------- export */
  function rasterText(a) {
    var s = a.size * 4, lines = textLines(a), c = document.createElement('canvas'), x = c.getContext('2d');
    var font = (a.italic ? 'italic ' : '') + (a.bold ? '700 ' : '400 ') + s + 'px ' + (FONTS[a.font] || FONTS.helv);
    x.font = font;
    var w = 0; lines.forEach(function (l) { w = Math.max(w, x.measureText(l).width); });
    c.width = Math.max(4, Math.ceil(w) + 8); c.height = Math.max(4, Math.ceil(lines.length * s * 1.2));
    x = c.getContext('2d'); x.font = font; x.fillStyle = a.color; x.textBaseline = 'alphabetic';
    lines.forEach(function (l, i) { x.fillText(l, 0, s * 0.9 + i * s * 1.2); });
    return { type: 'image', x: a.x, y: a.y, w: c.width / 4, h: c.height / 4, data: c.toDataURL('image/png') };
  }

  function buildEntries() {
    return pages.map(function (p) {
      var out = [], remove = [];
      (anns[p.uid] || []).forEach(function (a) {
        if (a.type === 'text') {
          if (!String(a.text || '').trim()) { if (a.replace != null) remove.push(a.replace); return; }
          if (a.replace != null) remove.push(a.replace);
          out.push(latin1(a.text) ? { type: 'text', x: a.x, y: a.y, text: a.text, size: a.size, color: a.color, font: a.font, bold: a.bold, italic: a.italic } : rasterText(a));
        } else if (a.type === 'rect') {
          out.push({ type: 'rect', x: a.x, y: a.y, w: a.w, h: a.h, fill: a.fill, fillOpacity: a.fillOpacity, stroke: a.stroke, strokeWidth: a.strokeWidth });
        } else if (a.type === 'paths') {
          out.push({ type: 'paths', paths: a.paths, color: a.color, width: a.width, opacity: a.opacity, closed: a.closed, fill: a.fill });
        } else if (a.type === 'image') {
          out.push({ type: 'image', x: a.x, y: a.y, w: a.w, h: a.h, data: imgs[a.img] });
        }
      });
      return { src: p.src, rot: p.rot, w: p.w, h: p.h, anns: out, remove: remove };
    });
  }

  async function exportPdf() {
    finishEdit();
    hideAlert();
    el.downloadBtn.disabled = true;
    setStatus(2, 'Preparing your edits...');
    try {
      var res = await tool.call('export', { pages: buildEntries() }, null, function (p, l) { setStatus(p, l); });
      var base = fileName.replace(/\.pdf$/i, '') || 'document';
      downloadUrl = window.PDFM.setDownload(el.saveLink, res.data, 'application/pdf', base + '-edited.pdf', downloadUrl);
      el.statPages.textContent = res.pages;
      el.statSize.textContent = fmt(res.data.length);
      el.statusBox.classList.add('hidden');
      el.editorPanel.classList.add('hidden');
      el.resultBox.classList.remove('hidden');
      dirty = false;
    } catch (err) {
      el.statusBox.classList.add('hidden');
      showAlert(friendly(err));
    } finally { el.downloadBtn.disabled = false; }
  }

  /* ---------------------------------------------------------------- wiring */
  el.dropZone.addEventListener('click', function () { el.pdfFileInput.click(); });
  el.dropZone.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); el.pdfFileInput.click(); } });
  el.dropZone.addEventListener('dragover', function (e) { e.preventDefault(); el.dropZone.classList.add('drag-active'); });
  el.dropZone.addEventListener('dragleave', function () { el.dropZone.classList.remove('drag-active'); });
  el.dropZone.addEventListener('drop', function (e) { e.preventDefault(); el.dropZone.classList.remove('drag-active'); if (e.dataTransfer.files && e.dataTransfer.files[0]) loadFile(e.dataTransfer.files[0]); });
  el.pdfFileInput.addEventListener('change', function () { if (el.pdfFileInput.files && el.pdfFileInput.files[0]) loadFile(el.pdfFileInput.files[0]); });

  el.peTools.addEventListener('click', function (e) {
    var b = e.target.closest ? e.target.closest('[data-tool]') : null;
    if (b) setTool(b.getAttribute('data-tool'));
  });
  el.undoBtn.addEventListener('click', undo);
  el.redoBtn.addEventListener('click', redo);
  el.downloadBtn.addEventListener('click', exportPdf);
  el.pePrev.addEventListener('click', function () { showPage(cur - 1); });
  el.peNext.addEventListener('click', function () { showPage(cur + 1); });
  function setZoom(z) { zoom = Math.max(0.15, Math.min(4, z)); layout(); drawAnns(); clearTimeout(setZoom.t); setZoom.t = setTimeout(renderBg, 150); }
  el.zoomIn.addEventListener('click', function () { setZoom(zoom * 1.25); });
  el.zoomOut.addEventListener('click', function () { setZoom(zoom / 1.25); });
  el.zoomFit.addEventListener('click', function () { setZoom(fitZoom()); });
  el.rotL.addEventListener('click', function () { page().rot = (page().rot + 270) % 360; commit(); layout(); drawAnns(); });
  el.rotR.addEventListener('click', function () { page().rot = (page().rot + 90) % 360; commit(); layout(); drawAnns(); });
  el.delPage.addEventListener('click', function () { removePage(cur); });
  el.pagesBtn.addEventListener('click', function () {
    var open = el.pagesPanel.classList.toggle('hidden');
    el.pagesBtn.classList.toggle('is-active', !open);
    if (!open) buildThumbs();
  });
  el.addBlank.addEventListener('click', addBlankPage);
  el.imgInput.addEventListener('change', function () { if (el.imgInput.files && el.imgInput.files[0]) loadImageFile(el.imgInput.files[0]); else setTool('select'); });
  el.imgInput.addEventListener('cancel', function () { setTool('select'); });
  el.sigUse.addEventListener('click', useSig);
  el.sigClear.addEventListener('click', function () {
    var c = el.sigCanvas, x = c.getContext('2d'); x.save(); x.setTransform(1, 0, 0, 1, 0, 0); x.clearRect(0, 0, c.width, c.height); x.restore(); sigDrawn = false;
  });
  el.sigCancel.addEventListener('click', closeSig);

  function reset() {
    finishEdit(true);
    el.editorPanel.classList.add('hidden'); el.resultBox.classList.add('hidden'); el.statusBox.classList.add('hidden'); el.pagesPanel.classList.add('hidden');
    el.uploadBox.classList.remove('hidden');
    el.pdfFileInput.value = ''; hideAlert();
    if (downloadUrl) { URL.revokeObjectURL(downloadUrl); downloadUrl = null; }
    fileBytes = null; pages = []; anns = {}; imgs = {}; hist = []; histPos = -1; dirty = false; sel = null;
  }
  el.changeFileBtn.addEventListener('click', function () {
    if (dirty && !window.confirm('You have edits that are not downloaded yet. Open a different PDF and lose them?')) return;
    reset();
  });
  el.anotherBtn.addEventListener('click', reset);
  el.keepEditing.addEventListener('click', function () { el.resultBox.classList.add('hidden'); el.editorPanel.classList.remove('hidden'); showPage(cur); });

  document.addEventListener('keydown', function (e) {
    if (el.editorPanel.classList.contains('hidden') || editing) return;
    var tg = e.target && e.target.tagName;
    if (tg === 'INPUT' || tg === 'TEXTAREA' || tg === 'SELECT') return;
    var mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === 'z') { e.preventDefault(); if (e.shiftKey) redo(); else undo(); }
    else if (mod && e.key.toLowerCase() === 'y') { e.preventDefault(); redo(); }
    else if ((e.key === 'Delete' || e.key === 'Backspace') && sel) { e.preventDefault(); deleteSel(); }
    else if (e.key === 'Escape') { sel = null; drawAnns(); }
    else if (sel && /^Arrow/.test(e.key)) {
      e.preventDefault();
      var a = selAnn(), st = e.shiftKey ? 10 : 1;
      move(a, e.key === 'ArrowLeft' ? -st : e.key === 'ArrowRight' ? st : 0, e.key === 'ArrowUp' ? -st : e.key === 'ArrowDown' ? st : 0);
      drawAnns(); clearTimeout(document._nudge); document._nudge = setTimeout(commit, 400);
    }
  });
  window.addEventListener('beforeunload', function (e) { if (dirty) { e.preventDefault(); e.returnValue = ''; } });
  window.addEventListener('resize', function () { if (pages.length && !el.editorPanel.classList.contains('hidden')) { layout(); drawAnns(); } });
})();
