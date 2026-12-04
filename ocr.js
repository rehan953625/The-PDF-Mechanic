/* ocr.js - Ultra-fast 100% Pure-JS Client-Side OCR Engine for The PDF Mechanic (ocr.html).
 * Zero Pyodide overhead: uses native Canvas + pdf.js (PDFs only) + Tesseract.js v5 (tessdata_fast)
 * and builds Searchable PDF (pdf-lib), Word (.docx), Excel (.xlsx with table detection), and TXT locally.
 * Optional translation uses the 3-tier smart engine (Chrome/Edge built-in Translator -> opus-mt -> opt-in NLLB).
 */
(function () {
  'use strict';

  /* [tessCode, floresCode, englishName, nativeName, bcp47, rtl] */
  var LANGS = [
    ['eng', 'eng_Latn', 'English', 'English', 'en', 0],
    ['hin', 'hin_Deva', 'Hindi', 'हिन्दी', 'hi', 0],
    ['spa', 'spa_Latn', 'Spanish', 'Español', 'es', 0],
    ['fra', 'fra_Latn', 'French', 'Français', 'fr', 0],
    ['deu', 'deu_Latn', 'German', 'Deutsch', 'de', 0],
    ['chi_sim', 'zho_Hans', 'Chinese (Simplified)', '简体中文', 'zh-Hans', 0],
    ['chi_tra', 'zho_Hant', 'Chinese (Traditional)', '繁體中文', 'zh-Hant', 0],
    ['ara', 'arb_Arab', 'Arabic', 'العربية', 'ar', 1],
    ['ben', 'ben_Beng', 'Bengali', 'বাংলা', 'bn', 0],
    ['por', 'por_Latn', 'Portuguese', 'Português', 'pt', 0],
    ['rus', 'rus_Cyrl', 'Russian', 'Русский', 'ru', 0],
    ['ind', 'ind_Latn', 'Indonesian', 'Bahasa Indonesia', 'id', 0],
    ['urd', 'urd_Arab', 'Urdu', 'اردو', 'ur', 1],
    ['jpn', 'jpn_Jpan', 'Japanese', '日本語', 'ja', 0],
    ['kor', 'kor_Hang', 'Korean', '한국어', 'ko', 0],
    ['tur', 'tur_Latn', 'Turkish', 'Türkçe', 'tr', 0],
    ['vie', 'vie_Latn', 'Vietnamese', 'Tiếng Việt', 'vi', 0],
    ['ita', 'ita_Latn', 'Italian', 'Italiano', 'it', 0],
    ['tam', 'tam_Taml', 'Tamil', 'தமிழ்', 'ta', 0],
    ['tel', 'tel_Telu', 'Telugu', 'తెలుగు', 'te', 0],
    ['mar', 'mar_Deva', 'Marathi', 'मराठी', 'mr', 0],
    ['tha', 'tha_Thai', 'Thai', 'ไทย', 'th', 0],
    ['pol', 'pol_Latn', 'Polish', 'Polski', 'pl', 0],
    ['nld', 'nld_Latn', 'Dutch', 'Nederlands', 'nl', 0],
    ['fas', 'pes_Arab', 'Persian (Farsi)', 'فارسی', 'fa', 1]
  ];

  /* Pairs covered by lightweight ~55-75 MB Xenova/opus-mt models in translate-worker.js */
  var OPUS_EN_TARGETS = {
    hin_Deva: 1, spa_Latn: 1, fra_Latn: 1, deu_Latn: 1, zho_Hans: 1, arb_Arab: 1,
    rus_Cyrl: 1, ind_Latn: 1, urd_Arab: 1, jpn_Jpan: 1, ita_Latn: 1, nld_Latn: 1,
    vie_Latn: 1, mar_Deva: 1
  };
  var NO_SPACES = { zho_Hans: 1, zho_Hant: 1, jpn_Jpan: 1, tha_Thai: 1 };

  var TESS_JS = 'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js';
  var TESS_FAST_LANG = 'https://tessdata.projectnaptha.com/4.0.0_fast';
  var PDFJS_JS = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js';
  var PDFJS_WORKER = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
  var PDFLIB_JS = 'https://unpkg.com/pdf-lib@1.17.1/dist/pdf-lib.min.js';
  var JSZIP_JS = 'https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js';

  var MAX_PAGES = 200;
  var TARGET_OCR_DIM = 1900;

  var MIME = {
    pdf: 'application/pdf',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    txt: 'text/plain;charset=utf-8'
  };

  var $ = function (id) { return document.getElementById(id); };
  var dropZone = $('dropZone'), fileInput = $('ocrFileInput'), uploadBox = $('uploadBox');
  var controlsPanel = $('controlsPanel'), resultBox = $('resultBox');
  var alertBox = $('toolAlert'), alertText = $('toolAlertText');
  var runBtn = $('runBtn'), cancelBtn = $('cancelBtn');
  var langSel = $('ocrLang'), transSel = $('transLang'), rotSel = $('ocrRotate');

  var libCache = {};
  var file = null, fileBytes = null, imgBitmap = null, pdfDoc = null;
  var docInfo = null; /* { kind: 'pdf'|'img', count, pages:[{w,h}], textPages:[bool] } */
  var pageResults = []; /* [{ page, widthPt, heightPt, words:[{t,x0,y0,x1,y1,c}], text, native }] */
  var stats = null, session = 0, running = false, cancelled = false;

  /* Translation state */
  var translating = false, tw = null, curReq = null, transAbort = null;
  var transItems = null, transTarget = '', pendingNllbRun = null;

  /* Populate language dropdowns */
  LANGS.forEach(function (l) {
    var label = l[2] + (l[3] !== l[2] ? ' - ' + l[3] : '');
    langSel.add(new Option(label, l[0]));
    transSel.add(new Option(label, l[1]));
  });
  langSel.value = 'eng';
  transSel.value = 'hin_Deva';

  function byTess(code) { for (var i = 0; i < LANGS.length; i++) if (LANGS[i][0] === code) return LANGS[i]; return LANGS[0]; }
  function byFlores(code) { for (var i = 0; i < LANGS.length; i++) if (LANGS[i][1] === code) return LANGS[i]; return LANGS[0]; }
  function fmtBytes(n) {
    if (window.PDFM && typeof window.PDFM.formatBytes === 'function') return window.PDFM.formatBytes(n);
    if (!n || n < 1024) return (n || 0) + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1048576).toFixed(2) + ' MB';
  }
  function tick() { return new Promise(function (r) { setTimeout(r, 0); }); }

  function showAlert(html) {
    alertText.innerHTML = html;
    alertBox.classList.remove('hidden');
  }
  function hideAlert() {
    alertBox.classList.add('hidden');
    alertText.textContent = '';
  }

  function setStatus(prefix, pct, label) {
    $(prefix + 'Box').classList.remove('hidden');
    pct = Math.max(0, Math.min(100, pct || 0));
    $(prefix + 'Fill').style.width = pct + '%';
    $(prefix + 'Percent').textContent = Math.round(pct) + '%';
    if (label) $(prefix + 'Label').textContent = label;
  }
  function hideStatus(prefix) {
    var b = $(prefix + 'Box');
    if (b) b.classList.add('hidden');
  }

  function loadScript(src, globalCheck) {
    if (globalCheck && globalCheck()) return Promise.resolve();
    if (libCache[src]) return libCache[src];
    libCache[src] = new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = src;
      s.async = true;
      s.onload = function () { resolve(); };
      s.onerror = function () {
        delete libCache[src];
        reject(new Error('LOAD_FAILED:' + src));
      };
      document.head.appendChild(s);
    });
    return libCache[src];
  }

  function ensurePdfJs() {
    return loadScript(PDFJS_JS, function () { return !!window.pdfjsLib; }).then(function () {
      if (window.pdfjsLib && window.pdfjsLib.GlobalWorkerOptions) {
        window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER;
      }
    });
  }

  function ensureTesseract() {
    return loadScript(window.PDFM_TESS_SRC || TESS_JS, function () { return !!window.Tesseract; });
  }

  function ensurePdfLib() {
    return loadScript(PDFLIB_JS, function () { return !!window.PDFLib; });
  }

  function ensureJsZip() {
    return loadScript(JSZIP_JS, function () { return !!window.JSZip; });
  }

  function friendlyError(err) {
    var m = String((err && err.message) || err || '');
    if (/PasswordException|password/i.test(m)) {
      return 'This PDF is password-protected. Unlock it first with the <a class="content-link" href="unlock-pdf.html">Unlock PDF</a> tool, then run OCR.';
    }
    if (/InvalidPDFException|INVALID_PDF/i.test(m)) {
      return 'This PDF appears damaged or invalid. Try re-saving it or choosing another file.';
    }
    if (/TOO_MANY_PAGES/i.test(m)) {
      return 'This PDF has more than ' + MAX_PAGES + ' pages. Split it first with <a class="content-link" href="splitter.html">Split PDF</a>.';
    }
    if (/LOAD_FAILED/i.test(m)) {
      return 'Could not download the local OCR library. Check your internet connection once so your browser can cache it.';
    }
    if (/TESS_LANG/i.test(m)) {
      return 'Could not download the selected language pack (~2-4 MB, first use only). Check your connection and try again.';
    }
    if (/memory|allocation|RangeError/i.test(m)) {
      return 'Your browser ran low on memory. Try selecting fewer pages or closing extra tabs.';
    }
    return 'Could not complete OCR on this file. Please try again with a clearer image or PDF.';
  }

  /* ---------- File selection & fast inspection (< 0.2s) ---------- */
  function isPdf(f) { return f.type === 'application/pdf' || /\.pdf$/i.test(f.name); }
  function isImage(f) { return /^image\/(jpeg|png|webp|bmp|gif)$/i.test(f.type) || /\.(jpe?g|png|webp|bmp|gif)$/i.test(f.name); }

  function decodeImage(blob) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(blob);
      var img = new Image();
      img.onload = function () {
        URL.revokeObjectURL(url);
        resolve(img);
      };
      img.onerror = function () {
        URL.revokeObjectURL(url);
        reject(new Error('INVALID_IMAGE'));
      };
      img.src = url;
    });
  }

  function cleanupDoc() {
    if (pdfDoc) {
      try { pdfDoc.destroy(); } catch (e) {}
      pdfDoc = null;
    }
    imgBitmap = null;
  }

  async function acceptFile(f) {
    hideAlert();
    if (!f) return;
    if (!(isPdf(f) || isImage(f))) {
      fileInput.value = '';
      showAlert('"' + f.name + '" is not a PDF or image. Please choose a PDF, JPG, PNG, WebP, or BMP file.');
      return;
    }
    if (f.size === 0) {
      fileInput.value = '';
      showAlert('The selected file is empty (0 bytes).');
      return;
    }

    var my = ++session;
    cleanupDoc();
    file = f;
    docInfo = null;
    stats = null;
    pageResults = [];

    $('selectedFileName').textContent = f.name;
    $('selectedFileMeta').textContent = fmtBytes(f.size) + ' \u2022 Preparing...';
    $('infoBanner').classList.add('hidden');
    $('skipRow').classList.add('hidden');
    $('limitRow').classList.add('hidden');
    uploadBox.classList.add('hidden');
    resultBox.classList.add('hidden');
    controlsPanel.classList.remove('hidden');
    runBtn.disabled = true;

    try {
      fileBytes = new Uint8Array(await f.arrayBuffer());
      if (my !== session) return;

      if (isPdf(f)) {
        /* Quick %PDF- signature check */
        var head = String.fromCharCode.apply(null, fileBytes.subarray(0, Math.min(1024, fileBytes.length)));
        if (head.indexOf('%PDF-') === -1) throw new Error('INVALID_PDF');

        setStatus('status', 20, 'Inspecting PDF pages locally...');
        await ensurePdfJs();
        if (my !== session) return;

        /* Clone buffer so pdf.js worker does not detach our original fileBytes */
        var task = window.pdfjsLib.getDocument({ data: fileBytes.slice(0) });
        pdfDoc = await task.promise;
        if (my !== session) { cleanupDoc(); return; }

        var count = pdfDoc.numPages;
        if (count > MAX_PAGES) throw new Error('TOO_MANY_PAGES');

        var pages = [], textPages = [];
        var probeCount = Math.min(count, 40);
        for (var i = 1; i <= count; i++) {
          var pg = await pdfDoc.getPage(i);
          var vp = pg.getViewport({ scale: 1 });
          pages.push({ w: vp.width, h: vp.height });
          var hasText = false;
          if (i <= probeCount) {
            try {
              var tc = await pg.getTextContent();
              var chars = 0;
              for (var k = 0; k < tc.items.length; k++) chars += (tc.items[k].str || '').trim().length;
              hasText = chars >= 25;
            } catch (e) { hasText = false; }
          }
          textPages.push(hasText);
        }

        docInfo = { kind: 'pdf', count: count, pages: pages, textPages: textPages };
        hideStatus('status');
        runBtn.disabled = false;
        $('limitRow').classList.toggle('hidden', count < 2);
        $('selectedFileMeta').textContent = fmtBytes(f.size) + ' \u2022 ' + count + (count === 1 ? ' page PDF' : ' pages PDF');

        var withText = textPages.filter(Boolean).length;
        if (withText > 0) {
          $('infoText').textContent = withText === count
            ? 'This PDF already contains selectable text. Tick "Skip pages that already have text" for instant extraction, or keep it unchecked to re-OCR.'
            : withText + ' of ' + count + ' pages already have selectable text. Tick "Skip pages that already have text" to save time.';
          $('infoBanner').classList.remove('hidden');
          $('skipRow').classList.remove('hidden');
          $('skipText').checked = withText < count;
        }
      } else {
        /* Instant image decode in native browser (< 30 ms) */
        imgBitmap = await decodeImage(f);
        if (my !== session) return;

        var longest = Math.max(imgBitmap.naturalWidth, imgBitmap.naturalHeight) || 1;
        var ptScale = Math.min(0.48, 842 / longest);
        docInfo = {
          kind: 'img',
          count: 1,
          pages: [{ w: Math.round(imgBitmap.naturalWidth * ptScale), h: Math.round(imgBitmap.naturalHeight * ptScale) }],
          textPages: [false]
        };
        hideStatus('status');
        runBtn.disabled = false;
        $('selectedFileMeta').textContent = fmtBytes(f.size) + ' \u2022 ' + imgBitmap.naturalWidth + '\u00D7' + imgBitmap.naturalHeight + ' image';
      }
    } catch (err) {
      if (my !== session) return;
      hideStatus('status');
      cleanupDoc();
      controlsPanel.classList.add('hidden');
      uploadBox.classList.remove('hidden');
      fileInput.value = '';
      showAlert(friendlyError(err));
    }
  }

  /* ---------- Fast Canvas Rendering & Contrast Cleanup (< 40ms) ---------- */
  function enhanceCanvasContrast(canvas) {
    var ctx = canvas.getContext('2d', { willReadFrequently: true });
    var w = canvas.width, h = canvas.height;
    var imgData = ctx.getImageData(0, 0, w, h);
    var d = imgData.data;
    var hist = new Uint32Array(256);
    var i, lum;

    /* Convert to luminance & build histogram */
    for (i = 0; i < d.length; i += 4) {
      lum = (d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) >> 8;
      d[i] = d[i + 1] = d[i + 2] = lum;
      hist[lum]++;
    }

    /* Stretch 1% dark point to 0 and 98% paper point to 255 */
    var total = w * h;
    var lowCut = total * 0.01, highCut = total * 0.98;
    var acc = 0, lo = 0, hi = 255;
    for (i = 0; i < 256; i++) {
      acc += hist[i];
      if (acc >= lowCut) { lo = i; break; }
    }
    acc = 0;
    for (i = 0; i < 256; i++) {
      acc += hist[i];
      if (acc >= highCut) { hi = i; break; }
    }

    if (hi > lo + 12) {
      var scale = 255 / (hi - lo);
      for (i = 0; i < d.length; i += 4) {
        var v = (d[i] - lo) * scale;
        if (v < 0) v = 0;
        else if (v > 255) v = 255;
        d[i] = d[i + 1] = d[i + 2] = v;
      }
    }
    ctx.putImageData(imgData, 0, 0);
  }

  function rotateCanvas(srcCanvas, deg) {
    deg = ((deg % 360) + 360) % 360;
    if (!deg) return srcCanvas;
    var out = document.createElement('canvas');
    var swap = (deg === 90 || deg === 270);
    out.width = swap ? srcCanvas.height : srcCanvas.width;
    out.height = swap ? srcCanvas.width : srcCanvas.height;
    var ctx = out.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, out.width, out.height);
    ctx.translate(out.width / 2, out.height / 2);
    ctx.rotate((deg * Math.PI) / 180);
    ctx.drawImage(srcCanvas, -srcCanvas.width / 2, -srcCanvas.height / 2);
    return out;
  }

  async function renderPageToCanvas(pageIndex, enhance, rotDeg) {
    var canvas = document.createElement('canvas');
    var pg = docInfo.pages[pageIndex];

    if (docInfo.kind === 'pdf') {
      var pdfPage = await pdfDoc.getPage(pageIndex + 1);
      var longestPt = Math.max(pg.w, pg.h) || 792;
      var scale = Math.max(1.5, Math.min(2.6, TARGET_OCR_DIM / longestPt));
      var vp = pdfPage.getViewport({ scale: scale });
      canvas.width = Math.round(vp.width);
      canvas.height = Math.round(vp.height);
      var ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await pdfPage.render({ canvasContext: ctx, viewport: vp }).promise;
    } else {
      var nw = imgBitmap.naturalWidth, nh = imgBitmap.naturalHeight;
      var longest = Math.max(nw, nh) || 1;
      var ratio = 1;
      if (longest > TARGET_OCR_DIM) ratio = TARGET_OCR_DIM / longest;
      else if (longest < 1000) ratio = Math.min(2, 1400 / longest);
      canvas.width = Math.max(1, Math.round(nw * ratio));
      canvas.height = Math.max(1, Math.round(nh * ratio));
      var ictx = canvas.getContext('2d');
      ictx.fillStyle = '#ffffff';
      ictx.fillRect(0, 0, canvas.width, canvas.height);
      ictx.drawImage(imgBitmap, 0, 0, canvas.width, canvas.height);
    }

    if (rotDeg) canvas = rotateCanvas(canvas, rotDeg);
    if (enhance) enhanceCanvasContrast(canvas);

    var shownW = (rotDeg === 90 || rotDeg === 270) ? pg.h : pg.w;
    var shownH = (rotDeg === 90 || rotDeg === 270) ? pg.w : pg.h;
    return {
      canvas: canvas,
      pxPerPt: canvas.width / (shownW || 1),
      widthPt: shownW,
      heightPt: shownH
    };
  }

  function extractWords(data, pxPerPt) {
    var words = [];
    var s = pxPerPt || 1;
    function pushWord(w, lineY0, lineY1, baseY) {
      if (!w || !w.bbox) return;
      var t = String(w.text || '').trim();
      if (!t) return;
      var c = typeof w.confidence === 'number' ? w.confidence : 0;
      if (c < 8) return;
      var wy0 = w.bbox.y0 / s;
      var wy1 = w.bbox.y1 / s;
      var ly0 = typeof lineY0 === 'number' ? lineY0 / s : wy0;
      var ly1 = typeof lineY1 === 'number' ? lineY1 / s : wy1;
      var lh = Math.max(4, ly1 - ly0);
      var by = typeof baseY === 'number' ? baseY / s : (ly1 - 0.22 * lh);
      words.push({
        t: t,
        x0: w.bbox.x0 / s,
        y0: wy0,
        x1: w.bbox.x1 / s,
        y1: wy1,
        lh: lh,
        by: by,
        c: c
      });
    }
    if (data && data.blocks && data.blocks.length) {
      for (var i = 0; i < data.blocks.length; i++) {
        var ps = data.blocks[i].paragraphs || [];
        for (var j = 0; j < ps.length; j++) {
          var ls = ps[j].lines || [];
          for (var k = 0; k < ls.length; k++) {
            var ln = ls[k];
            var ws = ln.words || [];
            var ly0 = ln.bbox ? ln.bbox.y0 : undefined;
            var ly1 = ln.bbox ? ln.bbox.y1 : undefined;
            var baseY = (ln.baseline && typeof ln.baseline.y0 === 'number' && typeof ln.baseline.y1 === 'number')
              ? (ln.baseline.y0 + ln.baseline.y1) / 2
              : undefined;
            for (var l = 0; l < ws.length; l++) pushWord(ws[l], ly0, ly1, baseY);
          }
        }
      }
    } else if (data && data.words) {
      for (var m = 0; m < data.words.length; m++) pushWord(data.words[m]);
    }
    return words;
  }

  function buildReadingText(data) {
    if (!data || !data.blocks || !data.blocks.length) return (data && data.text ? data.text : '').trim();
    var lines = [];
    for (var i = 0; i < data.blocks.length; i++) {
      var ps = data.blocks[i].paragraphs || [];
      for (var j = 0; j < ps.length; j++) {
        var ls = ps[j].lines || [];
        for (var k = 0; k < ls.length; k++) {
          var txt = String(ls[k].text || '').replace(/\s+/g, ' ').trim();
          if (txt && ls[k].bbox) {
            lines.push({ t: txt, y0: ls[k].bbox.y0, y1: ls[k].bbox.y1, first: k === 0 });
          }
        }
      }
    }
    if (!lines.length) return (data.text || '').trim();
    var heights = lines.map(function (l) { return l.y1 - l.y0; }).sort(function (a, b) { return a - b; });
    var med = heights[Math.floor(heights.length / 2)] || 12;
    var out = lines[0].t;
    for (var n = 1; n < lines.length; n++) {
      var gap = lines[n].y0 - lines[n - 1].y1;
      out += (lines[n].first || gap > 0.65 * med ? '\n\n' : '\n') + lines[n].t;
    }
    return out.trim();
  }

  /* ---------- Main OCR Runner (Fast Single-Pass + tessdata_fast) ---------- */
  function setBusy(busy) {
    running = busy;
    runBtn.disabled = busy;
    cancelBtn.classList.toggle('hidden', !busy);
    langSel.disabled = busy;
    if (rotSel) rotSel.disabled = busy;
    $('alsoEng').disabled = busy;
    $('enhance').disabled = busy;
  }

  function killWorker(w) {
    if (w) {
      try { w.terminate(); } catch (e) {}
    }
  }

  async function runOcr() {
    if (!file || !docInfo || running) return;
    hideAlert();

    var my = session;
    var primary = langSel.value;
    var also = $('alsoEng').checked;
    var enhance = $('enhance').checked;
    var rotDeg = rotSel ? parseInt(rotSel.value, 10) || 0 : 0;
    var skip = !$('skipRow').classList.contains('hidden') && $('skipText').checked;
    var limit = parseInt($('pageLimit').value, 10) || 0;
    var count = limit ? Math.min(limit, docInfo.count) : docInfo.count;

    var todo = [];
    for (var i = 0; i < count; i++) {
      todo.push({ index: i, native: !!(skip && docInfo.textPages && docInfo.textPages[i]) });
    }
    var needOcr = todo.some(function (t) { return !t.native; });

    cancelled = false;
    pageResults = [];
    setBusy(true);

    var worker = null;
    var startMs = Date.now();
    var totalWords = 0, confSum = 0, confN = 0, nativePages = 0, ocrPages = 0, done = 0;

    try {
      var share = 100 / todo.length;
      var currentIdx = 0;

      if (needOcr) {
        setStatus('status', 3, 'Loading fast OCR engine...');
        await ensureTesseract();
        if (my !== session || cancelled) return;

        var langCode = (also && primary !== 'eng') ? primary + '+eng' : primary;
        var opts = {
          langPath: TESS_FAST_LANG,
          logger: function (m) {
            if (!m || cancelled || my !== session) return;
            if (m.status === 'recognizing text') {
              setStatus('status', done * share + (m.progress || 0) * share * 0.92,
                'Reading page ' + (currentIdx + 1) + ' of ' + todo.length + '...');
            } else if (/loading language/i.test(m.status || '')) {
              setStatus('status', Math.max(8, done * share),
                'Downloading fast language pack (~2-4 MB, cached after first use)...');
            } else if (/loading tesseract|initializing/i.test(m.status || '')) {
              setStatus('status', Math.max(5, done * share), 'Starting OCR engine...');
            }
          }
        };
        if (window.PDFM_TESS_OPTS) {
          for (var k in window.PDFM_TESS_OPTS) opts[k] = window.PDFM_TESS_OPTS[k];
        }

        try {
          worker = await window.Tesseract.createWorker(langCode, 1, opts);
        } catch (e) {
          throw new Error('TESS_LANG ' + ((e && e.message) || e));
        }
        if (my !== session || cancelled) return;
      }

      for (var n = 0; n < todo.length; n++) {
        if (my !== session || cancelled) return;
        currentIdx = n;
        var item = todo[n];

        if (item.native) {
          setStatus('status', done * share, 'Extracting existing text on page ' + (item.index + 1) + '...');
          var pdfPg = await pdfDoc.getPage(item.index + 1);
          var tc = await pdfPg.getTextContent();
          var nativeTxt = tc.items.map(function (it) { return it.str; }).join(' ').replace(/\s+/g, ' ').trim();
          var pgDims = docInfo.pages[item.index];
          pageResults.push({
            page: item.index + 1,
            widthPt: pgDims.w,
            heightPt: pgDims.h,
            words: [],
            text: nativeTxt,
            native: true
          });
          nativePages++;
        } else {
          setStatus('status', done * share, 'Preparing page ' + (item.index + 1) + ' of ' + todo.length + '...');
          var rendered = await renderPageToCanvas(item.index, enhance, rotDeg);
          if (my !== session || cancelled) return;

          var res = await worker.recognize(rendered.canvas, {}, { blocks: true });
          if (my !== session || cancelled) return;

          /* Release canvas memory immediately */
          rendered.canvas.width = 1;
          rendered.canvas.height = 1;

          var words = extractWords(res.data, rendered.pxPerPt);
          var txt = buildReadingText(res.data);

          var sumC = 0, cntC = 0;
          for (var w = 0; w < words.length; w++) {
            if (words[w].c) { sumC += words[w].c; cntC++; }
          }
          totalWords += words.length;
          if (cntC) { confSum += sumC; confN += cntC; }

          pageResults.push({
            page: item.index + 1,
            widthPt: rendered.widthPt,
            heightPt: rendered.heightPt,
            words: words,
            text: txt,
            native: false
          });
          ocrPages++;
        }

        done++;
        setStatus('status', done * share, 'Finished page ' + (item.index + 1) + ' of ' + todo.length);
        await tick();
      }

      killWorker(worker);
      worker = null;

      var fullText = buildFullPlainText();
      var cleanCheck = fullText.replace(/---\s*Page \d+\s*---/g, '').trim();
      if (!cleanCheck) {
        hideStatus('status');
        showAlert('No readable text was found. Try checking "Clean up the scan", picking the exact language, or rotating the page if it is sideways.');
        return;
      }

      var elapsedSec = ((Date.now() - startMs) / 1000).toFixed(1);
      stats = {
        pages: todo.length,
        ocrPages: ocrPages,
        nativePages: nativePages,
        words: totalWords,
        conf: confN ? confSum / confN : 0,
        lang: primary,
        text: fullText,
        elapsedSec: elapsedSec
      };
      showResult();
    } catch (err) {
      if (my !== session || cancelled) return;
      hideStatus('status');
      showAlert(friendlyError(err));
    } finally {
      killWorker(worker);
      setBusy(false);
    }
  }

  function cancelOcr() {
    if (!running) return;
    cancelled = true;
    hideStatus('status');
    setBusy(false);
  }

  function buildFullPlainText() {
    var multi = pageResults.length > 1;
    return pageResults.map(function (p) {
      return multi ? ('--- Page ' + p.page + ' ---\n' + p.text) : p.text;
    }).join('\n\n').trim() + '\n';
  }

  /* ---------- Result Screen ---------- */
  function showResult() {
    var lg = byTess(stats.lang);
    $('statPages').textContent = stats.pages;
    $('statWords').textContent = stats.ocrPages ? stats.words.toLocaleString() : '-';
    $('statConf').textContent = stats.ocrPages && stats.conf ? Math.round(stats.conf) + '%' : '-';
    var timeEl = $('statTime');
    if (timeEl) timeEl.textContent = stats.elapsedSec + 's';

    var out = $('textOut');
    out.value = stats.text.trim();
    out.setAttribute('lang', lg[4]);
    out.setAttribute('dir', lg[5] ? 'rtl' : 'ltr');

    var note = 'Completed locally in ' + stats.elapsedSec + 's. Proofread numbers, names, and handwriting before relying on them.';
    if (stats.ocrPages && stats.conf && stats.conf < 65) {
      note = 'Reading confidence is low (' + Math.round(stats.conf) + '%). Try a sharper image, the correct language, or the Rotate option. ' + note;
    }
    if (stats.nativePages) {
      note += ' ' + stats.nativePages + (stats.nativePages === 1 ? ' page kept its' : ' pages kept their') + ' existing selectable text.';
    }
    $('resultNote').textContent = note;

    transSel.value = (lg[1] === 'eng_Latn') ? 'hin_Deva' : 'eng_Latn';
    updateTransEngineBadge();
    $('transOutWrap').classList.add('hidden');
    $('transActions').classList.add('hidden');
    $('nllbConfirmBox').classList.add('hidden');
    hideStatus('trans');
    transItems = null;

    controlsPanel.classList.add('hidden');
    resultBox.classList.remove('hidden');
    hideStatus('status');
    $('dlPdfNote').textContent = docInfo && docInfo.kind === 'img' ? 'Picture + hidden text' : 'Scan + hidden text';
  }

  /* ---------- Export Helpers (100% Pure JS — Instant!) ---------- */
  var blobUrls = [];
  function deliverBlob(blob, filename) {
    var url = URL.createObjectURL(blob);
    blobUrls.push(url);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(function () {
      if (a.parentNode) a.parentNode.removeChild(a);
    }, 0);
    if (blobUrls.length > 8) URL.revokeObjectURL(blobUrls.shift());
  }

  function baseName() {
    return (file ? file.name : 'document').replace(/\.[A-Za-z0-9]+$/, '') || 'document';
  }

  function xmlEscape(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;');
  }

  /* 1. Searchable PDF via pdf-lib (invisible text layer) */
  async function buildSearchablePdf() {
    await ensurePdfLib();
    var PDFLib = window.PDFLib;
    var pdfOut;

    if (docInfo.kind === 'pdf') {
      pdfOut = await PDFLib.PDFDocument.load(fileBytes.slice(0), { ignoreEncryption: true });
    } else {
      pdfOut = await PDFLib.PDFDocument.create();
      /* Embed image as JPEG via canvas to support WebP/BMP/PNG uniformly */
      var c = document.createElement('canvas');
      var maxSide = 2400;
      var nw = imgBitmap.naturalWidth, nh = imgBitmap.naturalHeight;
      var f = Math.max(nw, nh) > maxSide ? maxSide / Math.max(nw, nh) : 1;
      c.width = Math.max(1, Math.round(nw * f));
      c.height = Math.max(1, Math.round(nh * f));
      var ctx = c.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, c.width, c.height);
      ctx.drawImage(imgBitmap, 0, 0, c.width, c.height);
      var dataUrl = c.toDataURL('image/jpeg', 0.88);
      var jpgBytes = Uint8Array.from(atob(dataUrl.split(',')[1]), function (ch) { return ch.charCodeAt(0); });
      var embeddedImg = await pdfOut.embedJpg(jpgBytes);
      var pgDims = docInfo.pages[0];
      var newPg = pdfOut.addPage([pgDims.w, pgDims.h]);
      newPg.drawImage(embeddedImg, { x: 0, y: 0, width: pgDims.w, height: pgDims.h });
      c.width = 1; c.height = 1;
    }

    var font = await pdfOut.embedFont(PDFLib.StandardFonts.Helvetica);
    var pdfPages = pdfOut.getPages();

    for (var i = 0; i < pageResults.length; i++) {
      var pr = pageResults[i];
      if (pr.native || !pr.words.length) continue;
      var page = pdfPages[pr.page - 1];
      if (!page) continue;
      var sz = page.getSize();
      var sx = sz.width / (pr.widthPt || sz.width);
      var sy = sz.height / (pr.heightPt || sz.height);

      var canTransform = typeof PDFLib.pushGraphicsState === 'function' &&
        typeof PDFLib.concatTransformationMatrix === 'function' &&
        typeof PDFLib.popGraphicsState === 'function';

      for (var j = 0; j < pr.words.length; j++) {
        var w = pr.words[j];
        /* StandardFonts.Helvetica supports WinAnsi (0x20-0xFF); safely filter non-WinAnsi chars so drawText never throws */
        var safeText = w.t.replace(/[^\x20-\x7E\xA0-\xFF]/g, '');
        if (!safeText) continue;

        /* Use uniform line height & exact Tesseract baseline so words on the same line match height & alignment */
        var lineHPt = Math.max(4, (w.lh || (w.y1 - w.y0)) * sy);
        var fontSize = Math.max(4, Math.min(72, lineHPt * 0.82));
        var xPt = Math.max(0, w.x0 * sx);
        var baseFromTop = (typeof w.by === 'number' ? w.by : (w.y1 - 0.22 * (w.y1 - w.y0))) * sy;
        var yPt = Math.max(0, sz.height - baseFromTop);

        /* Horizontally scale text to match exact pixel-box width so selection highlight fits word 1:1 */
        var targetWidthPt = Math.max(1, (w.x1 - w.x0) * sx);
        var naturalWidthPt = 0;
        try { naturalWidthPt = font.widthOfTextAtSize(safeText, fontSize); } catch (e) { naturalWidthPt = 0; }
        var hScale = naturalWidthPt > 0 ? Math.max(0.45, Math.min(2.4, targetWidthPt / naturalWidthPt)) : 1;

        try {
          if (canTransform) {
            page.pushOperators(
              PDFLib.pushGraphicsState(),
              PDFLib.concatTransformationMatrix(hScale, 0, 0, 1, xPt, yPt)
            );
            page.drawText(safeText, {
              x: 0,
              y: 0,
              size: fontSize,
              font: font,
              opacity: 0
            });
            page.pushOperators(PDFLib.popGraphicsState());
          } else {
            page.drawText(safeText, {
              x: xPt,
              y: yPt,
              size: fontSize,
              font: font,
              opacity: 0
            });
          }
        } catch (e) { /* skip unencodable glyph */ }
      }
    }

    var outBytes = await pdfOut.save();
    return new Blob([outBytes], { type: MIME.pdf });
  }

  /* 2. Word (.docx) via JSZip — Full Unicode + RTL support */
  async function buildDocxBlob(items, isRtl, title) {
    await ensureJsZip();
    var zip = new window.JSZip();

    var contentTypes = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
      '</Types>';

    var rels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
      '</Relationships>';

    var docRels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>';

    var bodyXml = '';
    var multi = items.length > 1 && items.some(function (it) { return it.page !== items[0].page; });
    var lastPage = null;

    items.forEach(function (it) {
      if (multi && it.page !== lastPage) {
        lastPage = it.page;
        bodyXml += '<w:p><w:pPr><w:spacing w:before="200" w:after="80"/></w:pPr>' +
          '<w:r><w:rPr><w:color w:val="64748B"/><w:sz w:val="18"/></w:rPr>' +
          '<w:t>Page ' + it.page + '</w:t></w:r></w:p>';
      }
      var pPr = '<w:pPr><w:spacing w:after="120"/>' + (isRtl ? '<w:bidi/><w:jc w:val="right"/>' : '') + '</w:pPr>';
      var rPr = '<w:rPr><w:sz w:val="22"/>' + (isRtl ? '<w:rtl/>' : '') + '</w:rPr>';
      bodyXml += '<w:p>' + pPr + '<w:r>' + rPr + '<w:t xml:space="preserve">' + xmlEscape(it.text) + '</w:t></w:r></w:p>';
    });

    if (!bodyXml) bodyXml = '<w:p><w:r><w:t></w:t></w:r></w:p>';

    var documentXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
      '<w:body>' + bodyXml + '<w:sectPr/></w:body></w:document>';

    zip.file('[Content_Types].xml', contentTypes);
    zip.file('_rels/.rels', rels);
    zip.file('word/_rels/document.xml.rels', docRels);
    zip.file('word/document.xml', documentXml);

    return zip.generateAsync({ type: 'blob', mimeType: MIME.docx });
  }

  /* 3. Excel (.xlsx) via JSZip — Pure JS Table Column Gutter Detection */
  function detectTableRows(words) {
    var clean = words.filter(function (w) { return !/^[~|_=<>^*\\/`'"\u2022\u00b7]+$/.test(w.t); });
    if (!clean.length) return { rows: [], ncols: 1 };

    var heights = clean.map(function (w) { return Math.max(1, w.y1 - w.y0); }).sort(function (a, b) { return a - b; });
    var med = heights[Math.floor(heights.length / 2)] || 10;

    var sorted = clean.slice().sort(function (a, b) { return ((a.y0 + a.y1) / 2) - ((b.y0 + b.y1) / 2); });
    var rows = [], cur = [], ySum = 0;
    for (var i = 0; i < sorted.length; i++) {
      var yc = (sorted[i].y0 + sorted[i].y1) / 2;
      if (cur.length && Math.abs(yc - ySum / cur.length) > 0.55 * med) {
        rows.push(cur);
        cur = []; ySum = 0;
      }
      cur.push(sorted[i]);
      ySum += yc;
    }
    if (cur.length) rows.push(cur);

    var plain = rows.map(function (r) {
      return [r.slice().sort(function (a, b) { return a.x0 - b.x0; }).map(function (w) { return w.t; }).join(' ')];
    });
    if (rows.length < 3) return { rows: plain, ncols: 1 };

    var minX = Infinity, maxX = -Infinity;
    rows.forEach(function (r) {
      r.forEach(function (w) {
        if (w.x0 < minX) minX = w.x0;
        if (w.x1 > maxX) maxX = w.x1;
      });
    });
    var width = Math.ceil(maxX - minX) + 1;
    if (width < 20) return { rows: plain, ncols: 1 };

    var cov = new Uint16Array(width);
    rows.forEach(function (r) {
      var seen = new Uint8Array(width);
      r.forEach(function (w) {
        var s = Math.max(0, Math.floor(w.x0 - minX));
        var e = Math.min(width - 1, Math.ceil(w.x1 - minX));
        for (var x = s; x <= e; x++) seen[x] = 1;
      });
      for (var x = 0; x < width; x++) if (seen[x]) cov[x]++;
    });

    var low = Math.max(1, Math.floor(0.25 * rows.length));
    var need = Math.max(3, 0.8 * med);
    var gutters = [], start = null;
    for (var x = 0; x <= width; x++) {
      var isLow = x < width && cov[x] <= low;
      if (isLow && start === null) start = x;
      else if (!isLow && start !== null) {
        if (start > 0 && x < width && (x - start) >= need) gutters.push([minX + start, minX + x]);
        start = null;
      }
    }
    if (!gutters.length) return { rows: plain, ncols: 1 };

    var ncols = gutters.length + 1;
    function colOf(w) {
      var mid = (w.x0 + w.x1) / 2;
      var c = 0;
      for (var g = 0; g < gutters.length; g++) if (mid > gutters[g][1]) c++;
      return c;
    }

    var out = [], multiCols = 0;
    rows.forEach(function (r) {
      var ws = r.slice().sort(function (a, b) { return a.x0 - b.x0; });
      var line = new Array(ncols).fill('');
      for (var k = 0; k < ws.length; k++) {
        var col = colOf(ws[k]);
        line[col] = line[col] ? (line[col] + ' ' + ws[k].t) : ws[k].t;
      }
      var nonEmpty = line.filter(Boolean).length;
      if (nonEmpty >= 2) multiCols++;
      out.push(line);
    });

    if (multiCols < 2) return { rows: plain, ncols: 1 };
    return { rows: out, ncols: ncols };
  }

  function colLetter(idx) {
    var s = '', n = idx + 1;
    while (n > 0) {
      var rem = (n - 1) % 26;
      s = String.fromCharCode(65 + rem) + s;
      n = Math.floor((n - 1) / 26);
    }
    return s;
  }

  async function buildXlsxBlob() {
    await ensureJsZip();
    var zip = new window.JSZip();
    var numRe = /^-?\d{1,3}(,\d{3})+(\.\d+)?$|^-?(0|[1-9]\d{0,14})(\.\d+)?$/;
    var sheetsXml = [], sheetRels = [], sheetOverrides = [], tablesCount = 0;

    pageResults.forEach(function (pr, idx) {
      var sheetNum = idx + 1;
      var detected = pr.native
        ? { rows: pr.text.split('\n').filter(function (l) { return l.trim(); }).map(function (l) { return [l.trim()]; }), ncols: 1 }
        : detectTableRows(pr.words);
      if (detected.ncols > 1) tablesCount++;

      var rowsXml = '';
      detected.rows.forEach(function (row, rIdx) {
        var cells = '';
        row.forEach(function (val, cIdx) {
          if (!val) return;
          var ref = colLetter(cIdx) + (rIdx + 1);
          var trimmed = val.trim();
          if (numRe.test(trimmed)) {
            cells += '<c r="' + ref + '"><v>' + trimmed.replace(/,/g, '') + '</v></c>';
          } else {
            cells += '<c r="' + ref + '" t="inlineStr"><is><t>' + xmlEscape(trimmed) + '</t></is></c>';
          }
        });
        if (cells) rowsXml += '<row r="' + (rIdx + 1) + '">' + cells + '</row>';
      });

      if (!rowsXml) rowsXml = '<row r="1"><c r="A1" t="inlineStr"><is><t>No text recognised</t></is></c></row>';

      var wsXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
        '<sheetData>' + rowsXml + '</sheetData></worksheet>';

      zip.file('xl/worksheets/sheet' + sheetNum + '.xml', wsXml);
      sheetsXml.push('<sheet name="Page ' + pr.page + '" sheetId="' + sheetNum + '" r:id="rId' + sheetNum + '"/>');
      sheetRels.push('<Relationship Id="rId' + sheetNum + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet' + sheetNum + '.xml"/>');
      sheetOverrides.push('<Override PartName="/xl/worksheets/sheet' + sheetNum + '.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>');
    });

    zip.file('[Content_Types].xml',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
      sheetOverrides.join('') + '</Types>');

    zip.file('_rels/.rels',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
      '</Relationships>');

    zip.file('xl/workbook.xml',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
      '<sheets>' + sheetsXml.join('') + '</sheets></workbook>');

    zip.file('xl/_rels/workbook.xml.rels',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      sheetRels.join('') + '</Relationships>');

    var blob = await zip.generateAsync({ type: 'blob', mimeType: MIME.xlsx });
    return { blob: blob, tables: tablesCount };
  }

  function paragraphsForDocx() {
    var items = [];
    pageResults.forEach(function (pr) {
      var blocks = pr.text.split(/\n\s*\n/);
      blocks.forEach(function (b) {
        var clean = b.replace(/\s+/g, ' ').trim();
        if (clean) items.push({ page: pr.page, text: clean });
      });
    });
    return items;
  }

  async function handleDownload(format, btn) {
    if (!stats || btn.disabled) return;
    hideAlert();
    var sub = btn.querySelector('.dl-sub');
    var origSub = btn.getAttribute('data-sub') || (sub ? sub.textContent : '');
    btn.disabled = true;
    if (sub) sub.textContent = 'Building...';

    try {
      var lg = byTess(stats.lang);
      if (format === 'txt') {
        deliverBlob(new Blob([stats.text], { type: MIME.txt }), baseName() + '.txt');
      } else if (format === 'docx') {
        var docxBlob = await buildDocxBlob(paragraphsForDocx(), !!lg[5], baseName());
        deliverBlob(docxBlob, baseName() + '.docx');
      } else if (format === 'xlsx') {
        var xRes = await buildXlsxBlob();
        deliverBlob(xRes.blob, baseName() + '.xlsx');
        $('resultNote').textContent = xRes.tables
          ? xRes.tables + (xRes.tables === 1 ? ' page had' : ' pages had') + ' a table layout split into Excel columns. Check numbers before relying on totals.'
          : 'No clear multi-column table was detected, so each page was saved one line per row.';
      } else if (format === 'pdf') {
        var pdfBlob = await buildSearchablePdf();
        deliverBlob(pdfBlob, baseName() + '-searchable.pdf');
      }
    } catch (err) {
      showAlert(friendlyError(err));
    } finally {
      if (sub) sub.textContent = origSub;
      btn.disabled = false;
    }
  }

  function copyText() {
    var ta = $('textOut');
    var btn = $('copyBtn');
    var origHtml = btn.getAttribute('data-orig') || btn.innerHTML;
    btn.setAttribute('data-orig', origHtml);
    function flash(ok) {
      btn.innerHTML = ok
        ? '<i class="fa-solid fa-check" aria-hidden="true"></i> Copied!'
        : '<i class="fa-solid fa-copy" aria-hidden="true"></i> Press Ctrl+C';
      setTimeout(function () { btn.innerHTML = origHtml; }, 1800);
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(ta.value).then(function () { flash(true); }, function () {
        ta.focus(); ta.select();
        try { flash(document.execCommand('copy')); } catch (e) { flash(false); }
      });
    } else {
      ta.focus(); ta.select();
      try { flash(document.execCommand('copy')); } catch (e) { flash(false); }
    }
  }

  /* ---------- 3-Tier Smart Translation (No Forced 900 MB!) ---------- */
  function hasNativeTranslator() {
    return typeof self !== 'undefined' && typeof self.Translator !== 'undefined' && typeof self.Translator.create === 'function';
  }

  function classifyTransTier(srcFlores, tgtFlores) {
    if (hasNativeTranslator()) return 'native';
    if (srcFlores === 'eng_Latn' && OPUS_EN_TARGETS[tgtFlores]) return 'opus';
    if (tgtFlores === 'eng_Latn' && srcFlores !== 'eng_Latn') return 'opus';
    if (OPUS_EN_TARGETS[tgtFlores]) return 'opus-pivot';
    return 'nllb';
  }

  function updateTransEngineBadge() {
    var badge = $('transEngineBadge');
    if (!badge || !stats) return;
    var src = byTess(stats.lang)[1];
    var tgt = transSel.value;
    var tier = classifyTransTier(src, tgt);
    if (tier === 'native') {
      badge.textContent = 'Fast Mode: Browser Built-in Translator (~15–25 MB)';
      badge.className = 'ocr-engine-badge badge-fast';
    } else if (tier === 'opus' || tier === 'opus-pivot') {
      badge.textContent = 'Lightweight Per-Language AI (~55–75 MB, cached)';
      badge.className = 'ocr-engine-badge badge-lite';
    } else {
      badge.textContent = 'Universal Multilingual Model (opt-in ~900 MB)';
      badge.className = 'ocr-engine-badge badge-heavy';
    }
  }

  function stopTransWorker() {
    if (tw) { tw.terminate(); tw = null; }
    curReq = null;
  }

  function startTransWorker() {
    if (tw) return tw;
    tw = new Worker(new URL('translate-worker.js?v=2', location.href).href, { type: 'module' });
    tw.onmessage = function (e) {
      var m = e.data;
      if (!curReq) return;
      if (m.type === 'load-progress') { if (curReq.onLoad) curReq.onLoad(m.payload); }
      else if (m.type === 'ready') curReq.resolve();
      else if (m.type === 'chunk-done') { if (curReq.onChunk) curReq.onChunk(m.payload); }
      else if (m.type === 'batch-done') curReq.resolve(m.payload.results);
      else if (m.type === 'error') curReq.reject(new Error(m.payload));
    };
    tw.onerror = function (e) {
      if (curReq) curReq.reject(new Error((e && e.message) || 'Translation worker failed'));
    };
    return tw;
  }

  function askWorker(msg, hooks) {
    return new Promise(function (resolve, reject) {
      curReq = { resolve: resolve, reject: reject, onLoad: hooks && hooks.onLoad, onChunk: hooks && hooks.onChunk };
      tw.postMessage(msg);
    });
  }

  function chunkParagraphs(paras) {
    var chunks = [];
    paras.forEach(function (p, idx) {
      var txt = p.text;
      if (txt.length <= 380) {
        chunks.push({ para: idx, text: txt });
      } else {
        for (var i = 0; i < txt.length; i += 380) {
          chunks.push({ para: idx, text: txt.slice(i, i + 380) });
        }
      }
    });
    return chunks;
  }

  async function runTranslation(allowHeavyNllb) {
    if (!stats || translating || running) return;
    hideAlert();
    $('nllbConfirmBox').classList.add('hidden');

    var srcLang = byTess(stats.lang);
    var tgtLang = byFlores(transSel.value);
    var src = srcLang[1], tgt = tgtLang[1];
    if (src === tgt) {
      showAlert('The text is already in that language. Choose a different target language.');
      return;
    }

    var tier = classifyTransTier(src, tgt);
    if (tier === 'nllb' && !allowHeavyNllb) {
      pendingNllbRun = true;
      $('nllbConfirmBox').classList.remove('hidden');
      return;
    }

    var my = session;
    translating = true;
    $('transBtn').disabled = true;
    $('transCancelBtn').classList.remove('hidden');

    try {
      var paras = paragraphsForDocx();
      var chunks = chunkParagraphs(paras);
      if (!chunks.length) {
        showAlert('No text available to translate.');
        return;
      }

      var results = null;
      if (tier === 'native') {
        try {
          var avail = await self.Translator.availability({ sourceLanguage: srcLang[4].split('-')[0], targetLanguage: tgtLang[4].split('-')[0] });
          if (avail !== 'unavailable') {
            transAbort = new AbortController();
            setStatus('trans', 5, 'Preparing browser built-in translator...');
            var translator = await self.Translator.create({
              sourceLanguage: srcLang[4].split('-')[0],
              targetLanguage: tgtLang[4].split('-')[0],
              signal: transAbort.signal,
              monitor: function (mon) {
                mon.addEventListener('downloadprogress', function (ev) {
                  setStatus('trans', (ev.loaded || 0) * 100, 'Downloading compact browser language pack (~15-25 MB)...');
                });
              }
            });
            results = [];
            for (var i = 0; i < chunks.length; i++) {
              if (my !== session || (transAbort && transAbort.signal.aborted)) throw new Error('CANCELLED');
              results.push(await translator.translate(chunks[i].text));
              setStatus('trans', ((i + 1) / chunks.length) * 100, 'Translating: ' + (i + 1) + ' of ' + chunks.length);
            }
          }
        } catch (nativeErr) {
          if (String(nativeErr && nativeErr.message).indexOf('CANCELLED') !== -1 || (nativeErr && nativeErr.name === 'AbortError')) {
            throw new Error('CANCELLED');
          }
          results = null; /* gracefully fall through to lightweight worker */
        }
      }

      if (!results) {
        startTransWorker();
        var files = {};
        setStatus('trans', 2, 'Loading per-language translation model...');
        results = await askWorker({
          type: 'translate-batch',
          payload: {
            chunks: chunks.map(function (c) { return c.text; }),
            srcLang: src,
            tgtLang: tgt,
            allowHeavyNllb: !!allowHeavyNllb
          }
        }, {
          onLoad: function (p) {
            if (!p || p.status !== 'progress' || !p.file) return;
            files[p.file] = { loaded: p.loaded || 0, total: p.total || 0 };
            var l = 0, t = 0;
            for (var k in files) { l += files[k].loaded; t += files[k].total; }
            if (t > 0) setStatus('trans', (100 * l) / t, 'Downloading language model: ' + fmtBytes(l) + ' / ' + fmtBytes(t));
          },
          onChunk: function (p) {
            setStatus('trans', (100 * p.current) / p.total, 'Translating: ' + p.current + ' of ' + p.total);
          }
        });
      }

      if (my !== session) return;

      var grouped = {};
      for (var cIdx = 0; cIdx < chunks.length; cIdx++) {
        (grouped[chunks[cIdx].para] = grouped[chunks[cIdx].para] || []).push(String(results[cIdx] || '').trim());
      }
      var sep = NO_SPACES[tgt] ? '' : ' ';
      transItems = paras.map(function (p, idx) {
        return { page: p.page, text: (grouped[idx] || []).filter(Boolean).join(sep) };
      }).filter(function (it) { return it.text; });
      transTarget = tgt;

      var ta = $('transOut');
      ta.value = transItems.map(function (it) { return it.text; }).join('\n\n');
      ta.setAttribute('lang', tgtLang[4]);
      ta.setAttribute('dir', tgtLang[5] ? 'rtl' : 'ltr');
      $('transOutWrap').classList.remove('hidden');
      $('transActions').classList.remove('hidden');
      hideStatus('trans');
    } catch (err) {
      if (my !== session) return;
      hideStatus('trans');
      if (String(err && err.message).indexOf('CANCELLED') === -1) {
        showAlert('Translation could not complete. Check your connection or try another language.');
      }
    } finally {
      translating = false;
      transAbort = null;
      $('transBtn').disabled = false;
      $('transCancelBtn').classList.add('hidden');
    }
  }

  function cancelTranslate() {
    if (!translating) return;
    if (transAbort) { try { transAbort.abort(); } catch (e) {} }
    var rej = curReq && curReq.reject;
    stopTransWorker();
    if (rej) rej(new Error('CANCELLED'));
  }

  async function downloadTranslation(format, btn) {
    if (!transItems || btn.disabled) return;
    btn.disabled = true;
    try {
      var lg = byFlores(transTarget);
      var suffix = '-' + transTarget.split('_')[0];
      if (format === 'txt') {
        var txt = transItems.map(function (it) { return it.text; }).join('\n\n') + '\n';
        deliverBlob(new Blob([txt], { type: MIME.txt }), baseName() + suffix + '.txt');
      } else {
        var blob = await buildDocxBlob(transItems, !!lg[5], baseName() + ' (' + lg[2] + ')');
        deliverBlob(blob, baseName() + suffix + '.docx');
      }
    } catch (err) {
      showAlert(friendlyError(err));
    } finally {
      btn.disabled = false;
    }
  }

  /* ---------- Reset ---------- */
  function resetAll() {
    session++;
    cancelled = true;
    if (translating) cancelTranslate();
    stopTransWorker();
    cleanupDoc();
    file = null;
    fileBytes = null;
    docInfo = null;
    stats = null;
    pageResults = [];
    transItems = null;
    fileInput.value = '';
    $('textOut').value = '';
    $('transOut').value = '';
    controlsPanel.classList.add('hidden');
    resultBox.classList.add('hidden');
    $('nllbConfirmBox').classList.add('hidden');
    hideStatus('status');
    hideStatus('trans');
    hideAlert();
    setBusy(false);
    translating = false;
    $('transBtn').disabled = false;
    $('transCancelBtn').classList.add('hidden');
    uploadBox.classList.remove('hidden');
  }

  /* ---------- Event Wiring ---------- */
  dropZone.addEventListener('click', function () { fileInput.click(); });
  dropZone.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); }
  });
  dropZone.addEventListener('dragover', function (e) { e.preventDefault(); dropZone.classList.add('drag-active'); });
  dropZone.addEventListener('dragleave', function () { dropZone.classList.remove('drag-active'); });
  dropZone.addEventListener('drop', function (e) {
    e.preventDefault();
    dropZone.classList.remove('drag-active');
    if (e.dataTransfer.files && e.dataTransfer.files[0]) acceptFile(e.dataTransfer.files[0]);
  });
  fileInput.addEventListener('change', function () {
    if (fileInput.files && fileInput.files[0]) acceptFile(fileInput.files[0]);
  });

  $('changeFileBtn').addEventListener('click', resetAll);
  $('anotherBtn').addEventListener('click', resetAll);
  runBtn.addEventListener('click', runOcr);
  cancelBtn.addEventListener('click', cancelOcr);
  $('copyBtn').addEventListener('click', copyText);

  transSel.addEventListener('change', updateTransEngineBadge);
  $('transBtn').addEventListener('click', function () { runTranslation(false); });
  $('transCancelBtn').addEventListener('click', cancelTranslate);
  $('confirmNllbBtn').addEventListener('click', function () { runTranslation(true); });
  $('cancelNllbBtn').addEventListener('click', function () {
    pendingNllbRun = null;
    $('nllbConfirmBox').classList.add('hidden');
  });

  [['dlPdf', 'pdf'], ['dlDocx', 'docx'], ['dlXlsx', 'xlsx'], ['dlTxt', 'txt']].forEach(function (pair) {
    var b = $(pair[0]);
    var sub = b.querySelector('.dl-sub');
    if (sub) b.setAttribute('data-sub', sub.textContent);
    b.addEventListener('click', function () { handleDownload(pair[1], b); });
  });

  $('dlTransDocx').addEventListener('click', function () { downloadTranslation('docx', this); });
  $('dlTransTxt').addEventListener('click', function () { downloadTranslation('txt', this); });

  /* Expose hooks for E2E verification */
  window.ocrTool = {
    acceptFile: acceptFile,
    runOcr: runOcr,
    cancelOcr: cancelOcr,
    resetAll: resetAll,
    detectTableRows: detectTableRows,
    buildDocxBlob: buildDocxBlob,
    buildXlsxBlob: buildXlsxBlob
  };
})();
