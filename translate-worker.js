/* translate-pdf.js - Pure-JS Layout-Preserving & Editable PDF Translator for The PDF Mechanic.
 * Zero Pyodide startup delay: uses pdf.js for instant text+coordinate extraction and high-res page rendering,
 * 3-tier per-language on-device AI (Chrome/Edge native Translator -> lightweight opus-mt -> opt-in NLLB),
 * smart background-color sampling to replace text in-place on original PDF pages, plus pure-JS DOCX/TXT export.
 */
(function () {
  'use strict';

  /* [nllbCode, English name, native name, BCP-47 tag] */
  var LANGS = [
    ['eng_Latn', 'English', 'English', 'en'],
    ['hin_Deva', 'Hindi', 'हिन्दी', 'hi'],
    ['spa_Latn', 'Spanish', 'Español', 'es'],
    ['fra_Latn', 'French', 'Français', 'fr'],
    ['deu_Latn', 'German', 'Deutsch', 'de'],
    ['zho_Hans', 'Chinese (Simplified)', '简体中文', 'zh-Hans'],
    ['zho_Hant', 'Chinese (Traditional)', '繁體中文', 'zh-Hant'],
    ['arb_Arab', 'Arabic', 'العربية', 'ar'],
    ['ben_Beng', 'Bengali', 'বাংলা', 'bn'],
    ['por_Latn', 'Portuguese', 'Português', 'pt'],
    ['rus_Cyrl', 'Russian', 'Русский', 'ru'],
    ['ind_Latn', 'Indonesian', 'Bahasa Indonesia', 'id'],
    ['urd_Arab', 'Urdu', 'اردو', 'ur'],
    ['jpn_Jpan', 'Japanese', '日本語', 'ja'],
    ['kor_Hang', 'Korean', '한국어', 'ko'],
    ['tur_Latn', 'Turkish', 'Türkçe', 'tr'],
    ['vie_Latn', 'Vietnamese', 'Tiếng Việt', 'vi'],
    ['ita_Latn', 'Italian', 'Italiano', 'it'],
    ['tam_Taml', 'Tamil', 'தமிழ்', 'ta'],
    ['tel_Telu', 'Telugu', 'తెలుగు', 'te'],
    ['mar_Deva', 'Marathi', 'मराठी', 'mr'],
    ['tha_Thai', 'Thai', 'ไทย', 'th'],
    ['pol_Latn', 'Polish', 'Polski', 'pl'],
    ['nld_Latn', 'Dutch', 'Nederlands', 'nl'],
    ['pes_Arab', 'Persian (Farsi)', 'فارسی', 'fa']
  ];

  var RTL = { arb_Arab: 1, urd_Arab: 1, pes_Arab: 1 };
  var NO_SPACES = { zho_Hans: 1, zho_Hant: 1, jpn_Jpan: 1, tha_Thai: 1 };
  var OPUS_EN_TO_SUPPORTED = {
    hin_Deva: 1, spa_Latn: 1, fra_Latn: 1, deu_Latn: 1, arb_Arab: 1,
    zho_Hans: 1, zho_Hant: 1, rus_Cyrl: 1, ita_Latn: 1, ind_Latn: 1,
    vie_Latn: 1, nld_Latn: 1, urd_Arab: 1, mar_Deva: 1
  };

  var FONT_STACK = 'system-ui, "Segoe UI", "Nirmala UI", "Noto Sans Devanagari", "Noto Sans Bengali", "Noto Sans Tamil", "Noto Sans Telugu", "Noto Sans Arabic", "Microsoft YaHei", "PingFang SC", Arial, sans-serif';
  var PDFJS_JS = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js';
  var PDFJS_WORKER = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
  var JSPDF_JS = 'https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js';
  var JSZIP_JS = 'https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js';
  var MAX_PAGES = 200;

  var $ = function (id) { return document.getElementById(id); };
  var dropZone = $('dropZone'), fileInput = $('pdfFileInput'), uploadBox = $('uploadBox');
  var controlsPanel = $('controlsPanel'), resultBox = $('resultBox'), statusBox = $('statusBox');
  var alertBox = $('toolAlert'), alertText = $('toolAlertText');
  var runBtn = $('runBtn'), cancelBtn = $('cancelBtn');
  var srcSel = $('srcLang'), tgtSel = $('tgtLang');
  var engineBadge = $('engineBadge'), engineBadgeText = $('engineBadgeText'), engineIcon = $('engineIcon');
  var nllbConfirmBox = $('nllbConfirmBox'), confirmNllbBtn = $('confirmNllbBtn'), dismissNllbBtn = $('dismissNllbBtn');

  var libCache = {};
  var tw = null, cur = null, nativeAbort = null;
  var nativeCache = new Map();
  var file = null, fileBytes = null, pdfDoc = null, extracted = null;
  var downloadUrl = null, session = 0, running = false;
  var detectedTier = { tier: 'opus' };

  LANGS.forEach(function (l) {
    var label = l[1] + (l[2] !== l[1] ? ' - ' + l[2] : '');
    srcSel.add(new Option(label, l[0]));
    tgtSel.add(new Option(label, l[0]));
  });
  srcSel.value = 'eng_Latn';
  tgtSel.value = 'hin_Deva';

  function langInfo(code) { for (var i = 0; i < LANGS.length; i++) if (LANGS[i][0] === code) return LANGS[i]; return LANGS[0]; }
  function showAlert(html) { alertText.innerHTML = html; alertBox.classList.remove('hidden'); }
  function hideAlert() { alertBox.classList.add('hidden'); alertText.textContent = ''; }
  function setStatus(pct, label) {
    statusBox.classList.remove('hidden');
    pct = Math.max(0, Math.min(100, pct || 0));
    $('progressFill').style.width = pct + '%';
    $('statusPercent').textContent = Math.round(pct) + '%';
    if (label) $('statusLabel').textContent = label;
  }
  function fmt(n) {
    if (window.PDFM && typeof window.PDFM.formatBytes === 'function') return window.PDFM.formatBytes(n);
    if (!n || n < 1024) return (n || 0) + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1048576).toFixed(2) + ' MB';
  }
  function radioValue(name) { var el = document.querySelector('input[name="' + name + '"]:checked'); return el ? el.value : ''; }
  function syncSegments(groupId) {
    var items = document.querySelectorAll('#' + groupId + ' .seg-item');
    for (var i = 0; i < items.length; i++) items[i].classList.toggle('is-active', items[i].querySelector('input').checked);
    var bilingualRow = $('bilingualRow');
    if (bilingualRow) {
      bilingualRow.classList.toggle('hidden', radioValue('fmt') === 'pdf-layout');
    }
  }
  function tick() { return new Promise(function (r) { setTimeout(r, 0); }); }

  function loadScript(src, check) {
    if (check && check()) return Promise.resolve();
    if (libCache[src]) return libCache[src];
    libCache[src] = new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = src; s.async = true;
      s.onload = resolve;
      s.onerror = function () { delete libCache[src]; reject(new Error('LOAD_FAILED:' + src)); };
      document.head.appendChild(s);
    });
    return libCache[src];
  }
  function ensurePdfJs() {
    return loadScript(PDFJS_JS, function () { return !!window.pdfjsLib; }).then(function () {
      if (window.pdfjsLib && window.pdfjsLib.GlobalWorkerOptions) window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER;
    });
  }
  function ensureJsPdf() { return loadScript(JSPDF_JS, function () { return !!(window.jspdf && window.jspdf.jsPDF); }); }
  function ensureJsZip() { return loadScript(JSZIP_JS, function () { return !!window.JSZip; }); }

  function hasOpusSupport(src, tgt) {
    if (src === tgt) return false;
    if (tgt === 'eng_Latn') return true;
    return !!OPUS_EN_TO_SUPPORTED[tgt];
  }

  /* ---------- Tier Detection ---------- */
  async function checkNativeAvailability(srcTag, tgtTag) {
    if (typeof self === 'undefined' || !('Translator' in self) || typeof self.Translator.availability !== 'function') return 'unavailable';
    try { return (await self.Translator.availability({ sourceLanguage: srcTag, targetLanguage: tgtTag })) || 'unavailable'; }
    catch (e) { return 'unavailable'; }
  }

  async function refreshEngineBadge() {
    if (nllbConfirmBox) nllbConfirmBox.classList.add('hidden');
    var src = srcSel.value, tgt = tgtSel.value;
    if (src === tgt) {
      detectedTier = { tier: 'same' };
      engineBadge.className = 'tr-engine-badge is-warn';
      engineIcon.className = 'fa-solid fa-circle-info mt-0.5 shrink-0';
      engineBadgeText.textContent = 'Source and target languages are identical. Pick two different languages.';
      return;
    }
    var srcInfo = langInfo(src), tgtInfo = langInfo(tgt);
    var nativeStatus = await checkNativeAvailability(srcInfo[3], tgtInfo[3]);

    if (nativeStatus === 'available' || nativeStatus === 'downloadable' || nativeStatus === 'downloading') {
      detectedTier = { tier: 'native', status: nativeStatus };
      engineBadge.className = 'tr-engine-badge is-fast';
      engineIcon.className = 'fa-solid fa-bolt mt-0.5 shrink-0';
      engineBadgeText.textContent = nativeStatus === 'available'
        ? 'Instant On-Device Mode: ' + srcInfo[1] + ' \u2192 ' + tgtInfo[1] + ' is already installed in your browser (0 MB download, zero lag).'
        : 'Fast Browser Mode: Downloads only the ' + srcInfo[1] + ' \u2192 ' + tgtInfo[1] + ' pack (~15-25 MB natively, zero browser hang).';
      return;
    }
    if (hasOpusSupport(src, tgt)) {
      var isPivot = src !== 'eng_Latn' && tgt !== 'eng_Latn';
      detectedTier = { tier: 'opus', isPivot: isPivot };
      engineBadge.className = 'tr-engine-badge';
      engineIcon.className = 'fa-solid fa-feather-pointed mt-0.5 shrink-0';
      engineBadgeText.textContent = isPivot
        ? 'Lightweight Per-Language Pack: ' + srcInfo[1] + ' \u2192 English \u2192 ' + tgtInfo[1] + ' (~110 MB total, cached for reuse).'
        : 'Lightweight Per-Language Pack: Downloads only ' + srcInfo[1] + ' \u2192 ' + tgtInfo[1] + ' (~55-75 MB once).';
      return;
    }
    detectedTier = { tier: 'nllb' };
    engineBadge.className = 'tr-engine-badge is-warn';
    engineIcon.className = 'fa-solid fa-triangle-exclamation mt-0.5 shrink-0';
    engineBadgeText.textContent = 'Rare pair on this browser: requires the universal ~900 MB model (opt-in before download), or use Chrome/Edge for ~20 MB.';
  }

  function friendly(err) {
    var m = String((err && err.message) || err || '');
    if (/PasswordException|password/i.test(m)) return 'This PDF is password-protected. Unlock it first with <a class="content-link" href="unlock-pdf.html">Unlock PDF</a>.';
    if (/InvalidPDFException|INVALID_PDF/i.test(m)) return 'This file could not be read as a valid PDF. Try re-saving it or choosing another file.';
    if (/NO_TEXT_LAYER/i.test(m)) return 'No selectable text was found (looks like a scanned PDF). Run <a class="content-link" href="ocr.html">OCR PDF</a> first, then translate the result.';
    if (/TOO_MANY_PAGES/i.test(m)) return 'This PDF has more than ' + MAX_PAGES + ' pages. Split it first with <a class="content-link" href="splitter.html">Split PDF</a>.';
    if (/LOAD_FAILED|Failed to fetch|NetworkError|fetch/i.test(m)) return 'Could not load the local translation library or language pack. Check your connection and try again.';
    if (/memory|allocation|RangeError/i.test(m)) return 'Your browser ran low on memory. Try fewer pages or close extra tabs.';
    return 'Translation could not finish. Please try fewer pages or reload and try again.';
  }

  /* ---------- Fast Pure-JS Text Block Extraction with Exact Layout Coordinates ---------- */
  function extractPageBlocks(textContent, viewport) {
    var items = textContent.items || [];
    var raw = [];
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      var str = String(it.str || '');
      if (!str.trim()) continue;
      /* Transform PDF coords to top-left viewport coords (1pt = 1px at scale 1) */
      var tx = window.pdfjsLib.Util.transform(viewport.transform, it.transform);
      var fontH = Math.hypot(tx[2], tx[3]) || Math.abs(it.height) || 10;
      var x = tx[4];
      var baselineY = tx[5];
      var y = baselineY - fontH * 0.85;
      var w = Math.max(2, (it.width || 0) * viewport.scale);
      raw.push({ str: str, x: x, y: y, w: w, h: fontH, baselineY: baselineY });
    }
    if (!raw.length) return [];

    /* 1. Group items on the same horizontal line (respecting column gaps!) */
    raw.sort(function (a, b) {
      var dy = a.baselineY - b.baselineY;
      if (Math.abs(dy) > Math.min(a.h, b.h) * 0.45) return dy;
      return a.x - b.x;
    });

    var lines = [];
    for (var r = 0; r < raw.length; r++) {
      var curItem = raw[r];
      var placed = false;
      for (var l = lines.length - 1; l >= Math.max(0, lines.length - 6); l--) {
        var ln = lines[l];
        var sameRow = Math.abs(curItem.baselineY - ln.baselineY) <= Math.max(curItem.h, ln.h) * 0.45;
        var gapX = curItem.x - (ln.x + ln.w);
        /* Keep separate columns / table cells as separate line segments! */
        var closeX = gapX >= -Math.max(curItem.h, ln.h) * 0.5 && gapX <= Math.max(curItem.h, ln.h) * 2.2;
        if (sameRow && closeX) {
          var needSpace = gapX > Math.max(curItem.h, ln.h) * 0.14 && !/\s$/.test(ln.text) && !/^\s/.test(curItem.str);
          ln.text += (needSpace ? ' ' : '') + curItem.str;
          var newRight = Math.max(ln.x + ln.w, curItem.x + curItem.w);
          ln.x = Math.min(ln.x, curItem.x);
          ln.w = newRight - ln.x;
          ln.y = Math.min(ln.y, curItem.y);
          ln.h = Math.max(ln.h, curItem.h);
          placed = true;
          break;
        }
      }
      if (!placed) {
        lines.push({
          text: curItem.str,
          x: curItem.x,
          y: curItem.y,
          w: curItem.w,
          h: curItem.h,
          baselineY: curItem.baselineY,
          fontSize: curItem.h
        });
      }
    }

    /* 2. Merge stacked lines that belong to the same paragraph box (same left edge & font size) */
    var blocks = [];
    for (var k = 0; k < lines.length; k++) {
      var line = lines[k];
      line.text = line.text.replace(/\s+/g, ' ').trim();
      if (!line.text) continue;
      var merged = false;
      if (blocks.length) {
        var prev = blocks[blocks.length - 1];
        var vGap = line.y - (prev.y + prev.h);
        var sameSize = Math.abs(line.fontSize - prev.fontSize) <= prev.fontSize * 0.18;
        var sameCol = Math.abs(line.x - prev.x) <= prev.fontSize * 2.5 &&
          Math.abs((line.x + line.w) - (prev.x + prev.w)) <= Math.max(prev.w, line.w) * 0.55;
        var notBullet = !/^(?:[•●○▪■–—\-\*]|\(?\d{1,3}[.)])\s+/.test(line.text);
        if (sameSize && sameCol && notBullet && vGap >= -prev.fontSize * 0.3 && vGap <= prev.fontSize * 0.95 && prev.text.length < 320) {
          var prevText = prev.text;
          if (prevText.endsWith('-') && /^[a-z]/.test(line.text)) {
            prev.text = prevText.slice(0, -1) + line.text;
          } else {
            prev.text = prevText + ' ' + line.text;
          }
          var right = Math.max(prev.x + prev.w, line.x + line.w);
          var bottom = Math.max(prev.y + prev.h, line.y + line.h);
          prev.x = Math.min(prev.x, line.x);
          prev.y = Math.min(prev.y, line.y);
          prev.w = right - prev.x;
          prev.h = bottom - prev.y;
          prev.lineCount += 1;
          merged = true;
        }
      }
      if (!merged) {
        blocks.push({
          text: line.text,
          x: line.x,
          y: line.y,
          w: line.w,
          h: line.h,
          fontSize: line.fontSize,
          lineCount: 1
        });
      }
    }
    return blocks;
  }

  function cleanupPdf() {
    if (pdfDoc) {
      try { pdfDoc.destroy(); } catch (e) {}
      pdfDoc = null;
    }
  }

  /* ---------- Accept PDF (< 0.5s instant inspection!) ---------- */
  async function acceptFile(f) {
    hideAlert();
    if (!f) return;
    if (!(f.type === 'application/pdf' || /\.pdf$/i.test(f.name))) {
      fileInput.value = '';
      showAlert('"' + f.name + '" does not look like a PDF file. Please choose a .pdf file.');
      return;
    }
    if (f.size === 0) {
      fileInput.value = '';
      showAlert('The selected PDF file is empty (0 bytes).');
      return;
    }

    var my = ++session;
    cleanupPdf();
    file = f;
    extracted = null;

    $('selectedFileName').textContent = f.name;
    $('selectedFileMeta').textContent = fmt(f.size) + ' \u2022 Reading PDF layout...';
    $('infoBanner').classList.add('hidden');
    uploadBox.classList.add('hidden');
    resultBox.classList.add('hidden');
    controlsPanel.classList.remove('hidden');
    runBtn.disabled = true;
    refreshEngineBadge();
    setStatus(15, 'Inspecting PDF pages locally...');

    try {
      fileBytes = new Uint8Array(await f.arrayBuffer());
      if (my !== session) return;
      var head = String.fromCharCode.apply(null, fileBytes.subarray(0, Math.min(1024, fileBytes.length)));
      if (head.indexOf('%PDF-') === -1) throw new Error('INVALID_PDF');

      await ensurePdfJs();
      if (my !== session) return;

      pdfDoc = await window.pdfjsLib.getDocument({ data: fileBytes.slice(0) }).promise;
      if (my !== session) { cleanupPdf(); return; }

      var total = pdfDoc.numPages;
      if (total > MAX_PAGES) throw new Error('TOO_MANY_PAGES');

      var pagesData = [], totalBlocks = 0, totalChars = 0, pagesWithText = 0;
      for (var p = 1; p <= total; p++) {
        if (my !== session) return;
        setStatus(15 + (80 * p) / total, 'Reading page ' + p + ' of ' + total + '...');
        var page = await pdfDoc.getPage(p);
        var vp = page.getViewport({ scale: 1 });
        var tc = await page.getTextContent();
        var blocks = extractPageBlocks(tc, vp);
        if (blocks.length) pagesWithText++;
        for (var b = 0; b < blocks.length; b++) {
          totalBlocks++;
          totalChars += blocks[b].text.length;
        }
        pagesData.push({ pageNum: p, width: vp.width, height: vp.height, blocks: blocks });
      }

      if (!totalBlocks) throw new Error('NO_TEXT_LAYER');

      extracted = { pages: total, pagesWithText: pagesWithText, pagesData: pagesData, totalBlocks: totalBlocks, totalChars: totalChars };
      statusBox.classList.add('hidden');
      runBtn.disabled = false;
      $('selectedFileMeta').textContent = fmt(f.size) + ' \u2022 ' + total + (total === 1 ? ' page' : ' pages') + ' \u2022 ' + totalChars.toLocaleString() + ' characters';

      if (pagesWithText < total) {
        $('infoText').textContent = (total - pagesWithText) + ' of ' + total + ' pages have no selectable text (images/scans) and will stay as original graphics.';
        $('infoBanner').classList.remove('hidden');
      }
    } catch (err) {
      if (my !== session) return;
      statusBox.classList.add('hidden');
      cleanupPdf();
      controlsPanel.classList.add('hidden');
      uploadBox.classList.remove('hidden');
      fileInput.value = '';
      showAlert(friendly(err));
    }
  }

  /* ---------- Translation Engines (Tier 1 Native -> Tier 2 OPUS -> Tier 3 Opt-In NLLB) ---------- */
  async function translateWithNative(texts, srcTag, tgtTag, mySession) {
    var key = srcTag + '>' + tgtTag;
    var translator = nativeCache.get(key);
    nativeAbort = new AbortController();

    if (!translator) {
      setStatus(2, 'Preparing native ' + srcTag.toUpperCase() + ' \u2192 ' + tgtTag.toUpperCase() + ' pack...');
      translator = await self.Translator.create({
        sourceLanguage: srcTag,
        targetLanguage: tgtTag,
        signal: nativeAbort.signal,
        monitor: function (m) {
          m.addEventListener('downloadprogress', function (ev) {
            if (mySession !== session) return;
            var pct = Math.round((ev.loaded || 0) * 100);
            setStatus(pct, 'Downloading browser language pack: ' + pct + '%');
          });
        }
      });
      nativeCache.set(key, translator);
    }

    var results = [];
    for (var i = 0; i < texts.length; i++) {
      if (mySession !== session || (nativeAbort && nativeAbort.signal.aborted)) throw new Error('CANCELLED');
      /* Skip pure numbers/URLs/punctuation to keep layouts super clean & fast */
      var t = texts[i];
      if (/^[\d\s.,:%$€£₹+\-–—/()|]+$/.test(t) || /^https?:\/\/\S+$/i.test(t) || /^www\.\S+$/i.test(t)) {
        results.push(t);
      } else {
        var tr = await translator.translate(t);
        results.push(tr || t);
      }
      setStatus((100 * (i + 1)) / texts.length, 'Translating: ' + (i + 1) + ' of ' + texts.length + ' text blocks');
      if (i % 6 === 0) await tick();
    }
    return results;
  }

  function startWorker() {
    if (tw) return tw;
    tw = new Worker(new URL('translate-worker.js?v=2', location.href).href, { type: 'module' });
    tw.onmessage = function (e) {
      var m = e.data;
      if (!cur) return;
      if (m.type === 'load-progress') { if (cur.onLoad) cur.onLoad(m.payload); }
      else if (m.type === 'chunk-done') { if (cur.onChunk) cur.onChunk(m.payload); }
      else if (m.type === 'batch-done') cur.resolve(m.payload.results);
      else if (m.type === 'error') cur.reject(new Error(m.payload));
    };
    tw.onerror = function (e) { if (cur) cur.reject(new Error((e && e.message) || 'Translation worker failed')); };
    return tw;
  }

  function stopWorker() {
    if (tw) { tw.terminate(); tw = null; }
    cur = null;
  }

  function translateWithWorker(texts, src, tgt, mode) {
    startWorker();
    var stepLabel = mode === 'opus' ? 'lightweight language pack' : 'universal model';
    setStatus(1, 'Loading ' + stepLabel + '...');
    return new Promise(function (resolve, reject) {
      cur = {
        resolve: resolve,
        reject: reject,
        onLoad: function (p) {
          if (!p || !p.total) return;
          var pct = (100 * p.loaded) / p.total;
          setStatus(pct, 'Downloading ' + stepLabel + ': ' + fmt(p.loaded) + ' / ' + fmt(p.total));
        },
        onChunk: function (p) {
          setStatus((100 * p.current) / p.total, 'Translating: ' + p.current + ' of ' + p.total + ' text blocks');
        }
      };
      tw.postMessage({ type: 'translate-batch', payload: { chunks: texts, srcLang: src, tgtLang: tgt, mode: mode } });
    });
  }

  /* ---------- Smart In-Place Layout-Preserving PDF Builder (Google Translate Style!) ---------- */
  function sampleEdgeBackground(ctx, x, y, w, h, canvasW, canvasH) {
    var pad = 2;
    var pts = [
      [x - pad, y - pad], [x + w + pad, y - pad],
      [x - pad, y + h + pad], [x + w + pad, y + h + pad],
      [x + w / 2, y - pad], [x + w / 2, y + h + pad]
    ];
    var rSum = 0, gSum = 0, bSum = 0, cnt = 0;
    for (var i = 0; i < pts.length; i++) {
      var px = Math.max(0, Math.min(canvasW - 1, Math.round(pts[i][0])));
      var py = Math.max(0, Math.min(canvasH - 1, Math.round(pts[i][1])));
      var d = ctx.getImageData(px, py, 1, 1).data;
      rSum += d[0]; gSum += d[1]; bSum += d[2]; cnt++;
    }
    var r = Math.round(rSum / (cnt || 1));
    var g = Math.round(gSum / (cnt || 1));
    var b = Math.round(bSum / (cnt || 1));
    var lum = 0.299 * r + 0.587 * g + 0.114 * b;
    return {
      bg: 'rgb(' + r + ',' + g + ',' + b + ')',
      fg: lum < 135 ? '#ffffff' : '#111827'
    };
  }

  function wrapLines(ctx, text, maxW, code) {
    var tokens, joiner;
    if (NO_SPACES[code]) {
      joiner = '';
      tokens = Array.from(text);
    } else {
      joiner = ' ';
      tokens = text.split(/\s+/);
    }
    var lines = [], curLine = '';
    for (var i = 0; i < tokens.length; i++) {
      var tok = tokens[i];
      if (!tok) continue;
      var cand = curLine ? (curLine + joiner + tok) : tok;
      if (ctx.measureText(cand).width <= maxW) {
        curLine = cand;
      } else {
        if (curLine) lines.push(curLine);
        curLine = tok;
      }
    }
    if (curLine) lines.push(curLine);
    return lines;
  }

  function drawFittedBlock(ctx, text, boxX, boxY, boxW, boxH, baseFontPx, fgColor, code, tgtTag, isRtl) {
    var fontPx = Math.max(7, baseFontPx * 0.94);
    var minPx = Math.max(6, fontPx * 0.56);
    var lines = [];
    var lineH = fontPx * 1.24;

    while (fontPx >= minPx) {
      ctx.font = fontPx.toFixed(1) + 'px ' + FONT_STACK;
      lineH = fontPx * 1.24;
      lines = wrapLines(ctx, text, Math.max(20, boxW * 1.04), code);
      if (lines.length * lineH <= boxH * 1.22 || fontPx <= minPx) break;
      fontPx -= 1;
    }

    ctx.fillStyle = fgColor;
    ctx.textBaseline = 'top';
    if ('lang' in ctx) ctx.lang = tgtTag;
    ctx.direction = isRtl ? 'rtl' : 'ltr';
    ctx.textAlign = isRtl ? 'right' : 'left';

    var drawX = isRtl ? (boxX + boxW) : boxX;
    var startY = boxY + Math.max(0, (boxH - lines.length * lineH) * 0.25);
    for (var i = 0; i < lines.length; i++) {
      ctx.fillText(lines[i], drawX, startY + i * lineH, Math.max(20, boxW * 1.08));
    }
  }

  async function buildLayoutPreservingPdf(pagesSubset, tgtCode, title, onProgress) {
    await ensureJsPdf();
    var jsPDF = window.jspdf.jsPDF;
    var tgtInfo = langInfo(tgtCode);
    var isRtl = !!RTL[tgtCode];
    var doc = null;
    var renderScale = 2;

    for (var pIdx = 0; pIdx < pagesSubset.length; pIdx++) {
      var pObj = pagesSubset[pIdx];
      var page = await pdfDoc.getPage(pObj.pageNum);
      var vp = page.getViewport({ scale: renderScale });

      var canvas = document.createElement('canvas');
      canvas.width = Math.round(vp.width);
      canvas.height = Math.round(vp.height);
      var ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx, viewport: vp }).promise;

      /* First pass: sample background colors cleanly BEFORE any masking alters neighbors */
      var colors = [];
      for (var b = 0; b < pObj.blocks.length; b++) {
        var blk = pObj.blocks[b];
        colors.push(sampleEdgeBackground(
          ctx,
          blk.x * renderScale,
          blk.y * renderScale,
          blk.w * renderScale,
          blk.h * renderScale,
          canvas.width,
          canvas.height
        ));
      }

      /* Second pass: mask original text boxes cleanly */
      for (var m = 0; m < pObj.blocks.length; m++) {
        var mb = pObj.blocks[m];
        if (!mb.translated || mb.translated === mb.text) continue;
        ctx.fillStyle = colors[m].bg;
        ctx.fillRect(
          Math.max(0, mb.x * renderScale - 2),
          Math.max(0, mb.y * renderScale - 2),
          mb.w * renderScale + 5,
          mb.h * renderScale + 5
        );
      }

      /* Third pass: draw translated text fitted neatly inside original boxes */
      for (var d = 0; d < pObj.blocks.length; d++) {
        var db = pObj.blocks[d];
        if (!db.translated || db.translated === db.text) continue;
        drawFittedBlock(
          ctx,
          db.translated,
          db.x * renderScale,
          db.y * renderScale,
          db.w * renderScale,
          db.h * renderScale,
          db.fontSize * renderScale,
          colors[d].fg,
          tgtCode,
          tgtInfo[3],
          isRtl
        );
      }

      var orientation = pObj.width > pObj.height ? 'landscape' : 'portrait';
      var imgData = canvas.toDataURL('image/jpeg', 0.90);

      if (!doc) {
        doc = new jsPDF({ orientation: orientation, unit: 'pt', format: [pObj.width, pObj.height], compress: true });
        doc.setProperties({ title: title || 'Translated PDF', subject: 'Layout-preserving local translation by The PDF Mechanic' });
      } else {
        doc.addPage([pObj.width, pObj.height], orientation);
      }
      doc.addImage(imgData, 'JPEG', 0, 0, pObj.width, pObj.height, undefined, 'FAST');

      canvas.width = 1; canvas.height = 1;
      onProgress((100 * (pIdx + 1)) / pagesSubset.length);
      await tick();
    }

    return new Uint8Array(doc.output('arraybuffer'));
  }

  /* ---------- Pure-JS Editable Word (.docx) & Plain Text (.txt) Builders ---------- */
  function xmlEscape(s) {
    return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
  }

  async function buildDocxBytes(pagesSubset, tgtCode, bilingual) {
    await ensureJsZip();
    var zip = new window.JSZip();
    var isRtl = !!RTL[tgtCode];
    var bodyXml = '';

    pagesSubset.forEach(function (pObj) {
      if (!pObj.blocks.length) return;
      bodyXml += '<w:p><w:pPr><w:spacing w:before="200" w:after="80"/></w:pPr>' +
        '<w:r><w:rPr><w:color w:val="64748B"/><w:sz w:val="18"/></w:rPr><w:t>Page ' + pObj.pageNum + '</w:t></w:r></w:p>';

      pObj.blocks.forEach(function (blk) {
        var pPr = '<w:pPr><w:spacing w:after="' + (bilingual ? '40' : '120') + '"/>' + (isRtl ? '<w:bidi/><w:jc w:val="right"/>' : '') + '</w:pPr>';
        var rPr = '<w:rPr><w:sz w:val="22"/>' + (isRtl ? '<w:rtl/>' : '') + '</w:rPr>';
        bodyXml += '<w:p>' + pPr + '<w:r>' + rPr + '<w:t xml:space="preserve">' + xmlEscape(blk.translated || blk.text) + '</w:t></w:r></w:p>';
        if (bilingual) {
          bodyXml += '<w:p><w:pPr><w:spacing w:after="140"/></w:pPr><w:r><w:rPr><w:color w:val="64748B"/><w:sz w:val="18"/></w:rPr>' +
            '<w:t xml:space="preserve">' + xmlEscape(blk.text) + '</w:t></w:r></w:p>';
        }
      });
    });

    if (!bodyXml) bodyXml = '<w:p><w:r><w:t></w:t></w:r></w:p>';

    zip.file('[Content_Types].xml',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
      '</Types>');
    zip.file('_rels/.rels',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
      '</Relationships>');
    zip.file('word/_rels/document.xml.rels',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>');
    zip.file('word/document.xml',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' + bodyXml + '<w:sectPr/></w:body></w:document>');

    return zip.generateAsync({ type: 'uint8array' });
  }

  function buildTxtBytes(pagesSubset, bilingual) {
    var lines = [];
    pagesSubset.forEach(function (pObj) {
      if (!pObj.blocks.length) return;
      lines.push('--- Page ' + pObj.pageNum + ' ---');
      pObj.blocks.forEach(function (blk) {
        lines.push(blk.translated || blk.text);
        if (bilingual) lines.push('[' + blk.text + ']');
        lines.push('');
      });
    });
    return new TextEncoder().encode(lines.join('\n').trim() + '\n');
  }

  /* ---------- Main Flow ---------- */
  function setBusy(b) {
    running = b;
    runBtn.disabled = b;
    cancelBtn.classList.toggle('hidden', !b);
    srcSel.disabled = tgtSel.disabled = b;
  }

  async function translate(forceNllb) {
    if (!file || !extracted || running) return;
    hideAlert();
    if (nllbConfirmBox) nllbConfirmBox.classList.add('hidden');

    var src = srcSel.value, tgt = tgtSel.value;
    if (src === tgt) { showAlert('The source and target languages are the same. Pick two different languages.'); return; }

    var my = session;
    var fmtSel = radioValue('fmt') || 'pdf-layout';
    var bilingual = $('bilingual').checked;
    var limit = parseInt($('pageLimit').value, 10) || 0;

    var pagesSubset = (limit ? extracted.pagesData.slice(0, limit) : extracted.pagesData).map(function (p) {
      return {
        pageNum: p.pageNum,
        width: p.width,
        height: p.height,
        blocks: p.blocks.map(function (b) { return Object.assign({}, b); })
      };
    });

    var flatBlocks = [];
    pagesSubset.forEach(function (p) {
      p.blocks.forEach(function (b) { flatBlocks.push(b); });
    });
    if (!flatBlocks.length) {
      showAlert('The selected pages have no selectable text. Try all pages or run OCR first.');
      return;
    }

    if (!forceNllb && detectedTier.tier === 'nllb') {
      nllbConfirmBox.classList.remove('hidden');
      return;
    }

    var srcInfo = langInfo(src), tgtInfo = langInfo(tgt);
    var texts = flatBlocks.map(function (b) { return b.text; });

    setBusy(true);
    try {
      var results = null;
      if (!forceNllb && detectedTier.tier === 'native') {
        try {
          results = await translateWithNative(texts, srcInfo[3], tgtInfo[3], my);
        } catch (nativeErr) {
          if (String(nativeErr && nativeErr.message).indexOf('CANCELLED') !== -1 || (nativeErr && nativeErr.name === 'AbortError')) throw new Error('CANCELLED');
          if (hasOpusSupport(src, tgt)) results = await translateWithWorker(texts, src, tgt, 'opus');
          else throw nativeErr;
        }
      } else if (!forceNllb && hasOpusSupport(src, tgt)) {
        try {
          results = await translateWithWorker(texts, src, tgt, 'opus');
        } catch (opusErr) {
          if (String(opusErr && opusErr.message).indexOf('OPUS_PAIR_UNAVAILABLE') !== -1) {
            nllbConfirmBox.classList.remove('hidden');
            statusBox.classList.add('hidden');
            return;
          }
          throw opusErr;
        }
      } else {
        results = await translateWithWorker(texts, src, tgt, 'nllb');
      }

      if (my !== session || !results) return;

      for (var i = 0; i < flatBlocks.length; i++) {
        flatBlocks[i].translated = String(results[i] || flatBlocks[i].text).trim();
      }

      setStatus(5, fmtSel === 'pdf-layout' ? 'Rendering layout-preserved PDF pages...' : 'Building translated file...');
      var base = file.name.replace(/\.pdf$/i, '') || 'translated';
      var tag = '-' + tgt.split('_')[0];
      var data, mime, ext;

      if (fmtSel === 'pdf-layout') {
        data = await buildLayoutPreservingPdf(pagesSubset, tgt, base + ' (' + tgtInfo[1] + ')', function (p) {
          setStatus(p, 'Preserving original layout & placing translated text...');
        });
        mime = 'application/pdf'; ext = '.pdf';
      } else if (fmtSel === 'docx') {
        data = await buildDocxBytes(pagesSubset, tgt, bilingual);
        mime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'; ext = '.docx';
      } else {
        data = buildTxtBytes(pagesSubset, bilingual);
        mime = 'text/plain;charset=utf-8'; ext = '.txt';
      }

      if (my !== session) return;

      $('statPages').textContent = pagesSubset.length;
      $('statParas').textContent = flatBlocks.length;
      $('statSize').textContent = fmt(data.length);

      var pv = $('previewBox');
      pv.textContent = '';
      flatBlocks.slice(0, 4).forEach(function (blk) {
        var p = document.createElement('p');
        var t = blk.translated || blk.text;
        p.textContent = t.length > 260 ? t.slice(0, 260) + '...' : t;
        p.setAttribute('lang', tgtInfo[3]);
        p.setAttribute('dir', RTL[tgt] ? 'rtl' : 'ltr');
        pv.appendChild(p);
      });

      $('resultNote').textContent = fmtSel === 'pdf-layout'
        ? 'Original slide/page design, images, tables, and colors were preserved with translated text placed directly in-place.'
        : 'Clean editable translation ready. Proofread names, numbers, and technical terms before official use.';

      if (downloadUrl) URL.revokeObjectURL(downloadUrl);
      var blob = new Blob([data], { type: mime });
      downloadUrl = URL.createObjectURL(blob);
      var dlBtn = $('downloadBtn');
      dlBtn.href = downloadUrl;
      dlBtn.download = base + tag + ext;

      controlsPanel.classList.add('hidden');
      resultBox.classList.remove('hidden');
      statusBox.classList.add('hidden');
    } catch (err) {
      if (my !== session) return;
      statusBox.classList.add('hidden');
      if (String(err && err.message).indexOf('CANCELLED') === -1 && (!err || err.name !== 'AbortError')) {
        showAlert(friendly(err));
      }
    } finally {
      nativeAbort = null;
      setBusy(false);
    }
  }

  function cancel() {
    if (!running) return;
    if (nativeAbort) { try { nativeAbort.abort(); } catch (e) {} nativeAbort = null; }
    var rej = cur && cur.reject;
    stopWorker();
    if (rej) rej(new Error('CANCELLED'));
    statusBox.classList.add('hidden');
  }

  function resetAll() {
    session++;
    if (running) cancel();
    cleanupPdf();
    if (downloadUrl) { URL.revokeObjectURL(downloadUrl); downloadUrl = null; }
    file = null; fileBytes = null; extracted = null;
    fileInput.value = '';
    if (nllbConfirmBox) nllbConfirmBox.classList.add('hidden');
    controlsPanel.classList.add('hidden');
    resultBox.classList.add('hidden');
    statusBox.classList.add('hidden');
    hideAlert();
    setBusy(false);
    uploadBox.classList.remove('hidden');
  }

  dropZone.addEventListener('click', function () { fileInput.click(); });
  dropZone.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); } });
  dropZone.addEventListener('dragover', function (e) { e.preventDefault(); dropZone.classList.add('drag-active'); });
  dropZone.addEventListener('dragleave', function () { dropZone.classList.remove('drag-active'); });
  dropZone.addEventListener('drop', function (e) {
    e.preventDefault(); dropZone.classList.remove('drag-active');
    if (e.dataTransfer.files && e.dataTransfer.files[0]) acceptFile(e.dataTransfer.files[0]);
  });
  fileInput.addEventListener('change', function () { if (fileInput.files && fileInput.files[0]) acceptFile(fileInput.files[0]); });
  $('changeFileBtn').addEventListener('click', resetAll);
  $('anotherBtn').addEventListener('click', resetAll);
  $('swapBtn').addEventListener('click', function () {
    var a = srcSel.value; srcSel.value = tgtSel.value; tgtSel.value = a;
    refreshEngineBadge();
  });
  srcSel.addEventListener('change', refreshEngineBadge);
  tgtSel.addEventListener('change', refreshEngineBadge);
  runBtn.addEventListener('click', function () { translate(false); });
  if (confirmNllbBtn) confirmNllbBtn.addEventListener('click', function () { translate(true); });
  if (dismissNllbBtn) dismissNllbBtn.addEventListener('click', function () { nllbConfirmBox.classList.add('hidden'); });
  cancelBtn.addEventListener('click', cancel);
  $('fmtGroup').addEventListener('change', function () { syncSegments('fmtGroup'); });

  syncSegments('fmtGroup');
  refreshEngineBadge();

  window.translatePdfTool = {
    acceptFile: acceptFile,
    translate: translate,
    cancel: cancel,
    resetAll: resetAll,
    extractPageBlocks: extractPageBlocks
  };
})();
