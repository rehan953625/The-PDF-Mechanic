/* ocr.js - page controls for the OCR tool (ocr.html).
 * Text is recognised by Tesseract.js (WebAssembly) in a worker; everything else (page rendering, the invisible
 * text layer, Word, Excel and text files, table detection) is done by Python in ocr.py, running in the browser.
 * Nothing is uploaded: the file, the page pictures and the recognised text stay on this device.
 */
(function () {
  'use strict';

  /* Tesseract code, FLORES code (translation model), English name, native name, BCP-47 tag, right to left */
  var LANGS = [
    ['eng', 'eng_Latn', 'English', 'English', 'en', 0],
    ['chi_sim', 'zho_Hans', 'Chinese (Simplified)', '简体中文', 'zh-Hans', 0],
    ['chi_tra', 'zho_Hant', 'Chinese (Traditional)', '繁體中文', 'zh-Hant', 0],
    ['hin', 'hin_Deva', 'Hindi', 'हिन्दी', 'hi', 0],
    ['spa', 'spa_Latn', 'Spanish', 'Español', 'es', 0],
    ['ara', 'arb_Arab', 'Arabic', 'العربية', 'ar', 1],
    ['fra', 'fra_Latn', 'French', 'Français', 'fr', 0],
    ['ben', 'ben_Beng', 'Bengali', 'বাংলা', 'bn', 0],
    ['por', 'por_Latn', 'Portuguese', 'Português', 'pt', 0],
    ['rus', 'rus_Cyrl', 'Russian', 'Русский', 'ru', 0],
    ['ind', 'ind_Latn', 'Indonesian', 'Bahasa Indonesia', 'id', 0],
    ['urd', 'urd_Arab', 'Urdu', 'اردو', 'ur', 1],
    ['deu', 'deu_Latn', 'German', 'Deutsch', 'de', 0],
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
  var NO_SPACES = { zho_Hans: 1, zho_Hant: 1, jpn_Jpan: 1, tha_Thai: 1 };
  var TESS_URL = 'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js';
  var MIME = {
    pdf: 'application/pdf',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    txt: 'text/plain;charset=utf-8'
  };

  var $ = function (id) { return document.getElementById(id); };
  var dropZone = $('dropZone'), fileInput = $('ocrFileInput'), uploadBox = $('uploadBox');
  var controlsPanel = $('controlsPanel'), resultBox = $('resultBox'), alertBox = $('toolAlert'), alertText = $('toolAlertText');
  var runBtn = $('runBtn'), cancelBtn = $('cancelBtn'), langSel = $('ocrLang'), transSel = $('transLang');

  var tool = null, tw = null, cur = null, modelReady = false, tess = null;
  var file = null, fileBytes = null, info = null, session = 0, running = false, cancelled = false, translating = false;
  var stats = null, transItems = null, transTarget = '';

  LANGS.forEach(function (l) {
    var label = l[2] + (l[3] !== l[2] ? ' - ' + l[3] : '');
    langSel.add(new Option(label, l[0]));
    transSel.add(new Option(label, l[1]));
  });
  langSel.value = 'eng';
  transSel.value = 'hin_Deva';

  function byTess(code) { for (var i = 0; i < LANGS.length; i++) if (LANGS[i][0] === code) return LANGS[i]; return LANGS[0]; }
  function byFlores(code) { for (var i = 0; i < LANGS.length; i++) if (LANGS[i][1] === code) return LANGS[i]; return LANGS[0]; }
  function fmt(n) { return window.PDFM.formatBytes(n); }
  function tick() { return new Promise(function (r) { setTimeout(r, 0); }); }
  function showAlert(html) { alertText.innerHTML = html; alertBox.classList.remove('hidden'); }
  function hideAlert() { alertBox.classList.add('hidden'); alertText.textContent = ''; }

  function setStatus(prefix, pct, label) {
    $(prefix + 'Box').classList.remove('hidden');
    pct = Math.max(0, Math.min(100, pct || 0));
    $(prefix + 'Fill').style.width = pct + '%';
    $(prefix + 'Percent').textContent = Math.round(pct) + '%';
    if (label) $(prefix + 'Label').textContent = label;
  }
  function hideStatus(prefix) { $(prefix + 'Box').classList.add('hidden'); }

  function friendly(err) {
    var m = String((err && err.message) || err || '');
    if (window.console && console.error) console.error(err);
    if (m.indexOf('ENCRYPTED_PDF') !== -1) return 'This PDF is password-protected. Unlock it first with the <a class="content-link" href="unlock-pdf.html">Unlock PDF</a> tool, then run OCR.';
    if (m.indexOf('INVALID_PDF') !== -1) return 'This file could not be read as a PDF. It may be damaged. Try opening and re-saving it, or choose another file.';
    if (m.indexOf('INVALID_FILE') !== -1) return 'This file could not be read as a PDF or a picture. Please choose a PDF, JPG, PNG, WebP or BMP file.';
    if (m.indexOf('EMPTY_FILE') !== -1) return 'The selected file is empty.';
    if (m.indexOf('TOO_MANY_PAGES') !== -1) return 'This PDF has more than 200 pages. Split it into smaller parts first with the <a class="content-link" href="splitter.html">Split PDF</a> tool.';
    if (m.indexOf('TESS_LIB') !== -1) return 'The text recognition engine could not be loaded. Check your internet connection and try again.';
    if (m.indexOf('TESS_LANG') !== -1) return 'The language data could not be downloaded. Check your internet connection and try again. It is only needed once per language.';
    if (/translation model|NLLB|onnx/i.test(m) || (translating && /Failed to fetch|NetworkError|Load failed|network|fetch/i.test(m))) {
      return 'The translation model could not be downloaded. Check your internet connection and try again. The download is about 900 MB and is only needed once.';
    }
    if (/memory|allocation|out of bounds|RangeError/i.test(m)) return 'This device ran out of memory. Close other tabs, choose fewer pages, or try a computer.';
    return window.PDFM.engineError(err, 'The text could not be read. Try fewer pages or reload the page and try again.');
  }

  /* ---------- Python engine ---------- */
  function ensureEngine() {
    if (!tool) tool = new window.PyTool({ packages: ['pillow', 'lxml', 'fonttools'], pip: ['pypdfium2', 'python-docx', 'XlsxWriter'], source: 'ocr.py?v=1' });
    return tool.start(function (pct, label) { setStatus('status', pct, label); });
  }
  function py(fn, obj, bytes) { return tool.call(fn, obj || {}, bytes || null, function (p, l) { setStatus('status', p, l); }); }

  /* ---------- text recognition engine (Tesseract.js, loaded only when it is needed) ---------- */
  function loadTesseract() {
    if (window.Tesseract) return Promise.resolve();
    if (tess) return tess;
    tess = new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = window.PDFM_TESS_SRC || TESS_URL;
      s.onload = resolve;
      s.onerror = function () { tess = null; reject(new Error('TESS_LIB')); };
      document.head.appendChild(s);
    });
    return tess;
  }

  function langString(primary, alsoEnglish) {
    return (alsoEnglish && primary !== 'eng') ? primary + '+eng' : primary;
  }

  function flattenWords(data) {
    var out = [], i, j, k, l;
    function add(w) {
      if (!w || !w.bbox || !String(w.text || '').trim()) return;
      var c = typeof w.confidence === 'number' ? w.confidence : 0;
      if (c < 8) return;
      out.push({ t: w.text, x0: w.bbox.x0, y0: w.bbox.y0, x1: w.bbox.x1, y1: w.bbox.y1, c: c });
    }
    if (data.blocks && data.blocks.length) {
      for (i = 0; i < data.blocks.length; i++) {
        var ps = data.blocks[i].paragraphs || [];
        for (j = 0; j < ps.length; j++) {
          var ls = ps[j].lines || [];
          for (k = 0; k < ls.length; k++) {
            var ws = ls[k].words || [];
            for (l = 0; l < ws.length; l++) add(ws[l]);
          }
        }
      }
    } else if (data.words) {
      for (i = 0; i < data.words.length; i++) add(data.words[i]);
    }
    return out;
  }

  /* text in reading order. Lines that sit close together stay in one paragraph; a bigger gap, or a new block, starts a new one */
  function pageText(data) {
    if (!data.blocks || !data.blocks.length) return data.text || '';
    var lines = [], i, j, k;
    for (i = 0; i < data.blocks.length; i++) {
      var ps = data.blocks[i].paragraphs || [];
      for (j = 0; j < ps.length; j++) {
        var ls = ps[j].lines || [];
        for (k = 0; k < ls.length; k++) {
          var t = String(ls[k].text || '').replace(/\s+/g, ' ').trim();
          if (t && ls[k].bbox) lines.push({ t: t, y0: ls[k].bbox.y0, y1: ls[k].bbox.y1, first: k === 0 });
        }
      }
    }
    if (!lines.length) return data.text || '';
    var hs = lines.map(function (l) { return l.y1 - l.y0; }).sort(function (a, b) { return a - b; });
    var med = hs[Math.floor(hs.length / 2)] || 1;
    var out = lines[0].t;
    for (i = 1; i < lines.length; i++) {
      var gap = lines[i].y0 - lines[i - 1].y1;
      out += (lines[i].first || gap > 0.6 * med ? '\n\n' : '\n') + lines[i].t;
    }
    return out;
  }

  /* ---------- picking a file ---------- */
  function isPdf(f) { return f.type === 'application/pdf' || /\.pdf$/i.test(f.name); }
  function isPicture(f) { return /^image\/(jpeg|png|webp|bmp|gif|tiff)$/i.test(f.type) || /\.(jpe?g|png|webp|bmp|gif|tiff?)$/i.test(f.name); }

  async function acceptFile(f) {
    hideAlert();
    if (!f) return;
    if (!(isPdf(f) || isPicture(f))) { showAlert('"' + f.name + '" is not a PDF or a picture. Please choose a PDF, JPG, PNG, WebP or BMP file.'); return; }
    if (f.size === 0) { showAlert('The selected file is empty.'); return; }
    var my = ++session;
    file = f; info = null; stats = null;
    try { fileBytes = new Uint8Array(await f.arrayBuffer()); }
    catch (e) { file = null; showAlert('Could not read this file from your device. Please try again.'); return; }
    $('selectedFileName').textContent = f.name;
    $('selectedFileMeta').textContent = fmt(f.size) + ' • Opening the file...';
    $('infoBanner').classList.add('hidden');
    $('skipRow').classList.add('hidden');
    uploadBox.classList.add('hidden'); resultBox.classList.add('hidden');
    controlsPanel.classList.remove('hidden');
    runBtn.disabled = true;
    setStatus('status', 3, 'Starting the Python engine...');
    try {
      await ensureEngine();
      info = await py('open_input', { name: f.name }, fileBytes);
      if (my !== session) return;
      hideStatus('status');
      runBtn.disabled = false;
      var isImg = info.kind === 'img';
      $('limitRow').classList.toggle('hidden', isImg || info.count < 2);
      $('selectedFileMeta').textContent = fmt(f.size) + ' • ' + (isImg ? 'Picture' : info.count + (info.count === 1 ? ' page' : ' pages'));
      var withText = (info.text_pages || []).filter(Boolean).length;
      if (!isImg && withText > 0) {
        $('infoText').textContent = withText === info.count
          ? 'All pages of this PDF already have selectable text. OCR is meant for scans and pictures. You can still run it, or tick "Skip pages that already have text" to keep the existing text.'
          : withText + ' of ' + info.count + ' pages already have selectable text. Tick "Skip pages that already have text" to save time.';
        $('infoBanner').classList.remove('hidden');
        $('skipRow').classList.remove('hidden');
        $('skipText').checked = withText < info.count;
      }
    } catch (err) {
      if (my !== session) return;
      hideStatus('status');
      showAlert(friendly(err));
      controlsPanel.classList.add('hidden'); uploadBox.classList.remove('hidden'); fileInput.value = '';
    }
  }

  /* ---------- reading one page, turning it upright when the first try looks like garbage ---------- */
  var turn = { last: 0, search: true };
  function avgConf(words) {
    if (!words.length) return 0;
    var s = 0;
    for (var i = 0; i < words.length; i++) s += words[i].c;
    return s / words.length;
  }
  function score(words) {
    // long, confident words count most; single marks and symbols (what sideways text turns into) count for nothing
    var s = 0;
    for (var i = 0; i < words.length; i++) {
      var n = String(words[i].t).replace(/[^\p{L}\p{N}]/gu, '').length;
      if (words[i].c >= 60 && n >= 2) s += words[i].c * Math.min(n, 8);
    }
    return s;
  }
  async function readPage(worker, index, enhance, stale) {
    var order = [turn.last].concat([0, 90, 270, 180].filter(function (r) { return r !== turn.last; }));
    var best = null, tried = 0;
    for (var a = 0; a < order.length; a++) {
      var rot = order[a];
      var img = await py('render_page', { index: index, enhance: enhance, rotate: rot });
      if (stale()) return null;
      var r = await worker.recognize(new Blob([img.data], { type: 'image/png' }), {}, { blocks: true });
      if (stale()) return null;
      tried++;
      var words = flattenWords(r.data);
      var cand = { rot: rot, scale: img.scale, words: words, text: pageText(r.data), score: score(words), conf: avgConf(words) };
      if (!best || cand.score > best.score) best = cand;
      if (a === 0 && (cand.conf >= 60 || !words.length || !turn.search)) break;
      if (best.conf >= 60) break;
    }
    if (tried > 1 && best.rot === order[0] && best.conf < 60) turn.search = false;  // turning did not help, so do not try again on later pages
    turn.last = best.rot;
    return best;
  }

  /* ---------- running OCR ---------- */
  function setBusy(b) {
    running = b;
    runBtn.disabled = b;
    cancelBtn.classList.toggle('hidden', !b);
    langSel.disabled = b;
  }

  function killTess(w) { if (w) { try { w.terminate(); } catch (e) { /* already stopped */ } } }

  async function runOcr() {
    if (!file || !info || running) return;
    hideAlert();
    var my = session;
    var primary = langSel.value, also = $('alsoEng').checked, enhance = $('enhance').checked;
    var skip = !$('skipRow').classList.contains('hidden') && $('skipText').checked;
    var limit = parseInt($('pageLimit').value, 10) || 0;
    var count = limit ? Math.min(limit, info.count) : info.count;
    var todo = [], i;
    for (i = 0; i < count; i++) todo.push({ index: i, native: !!(skip && info.text_pages && info.text_pages[i]) });
    var ocrCount = todo.filter(function (t) { return !t.native; }).length;
    cancelled = false;
    turn.last = 0; turn.search = true;
    function isStale() { return my !== session || cancelled; }
    setBusy(true);
    var worker = null, totalWords = 0, confSum = 0, confN = 0, nativePages = 0, ocrPages = 0, done = 0;
    try {
      await py('reset_results', {}).catch(function () { return null; });
      if (ocrCount) {
        setStatus('status', 1, 'Loading the text recognition engine...');
        await loadTesseract();
        if (my !== session || cancelled) return;
      }
      var share = 100 / todo.length, stage = 0;
      function logger(m) {
        if (!m || cancelled || my !== session) return;
        if (m.status === 'recognizing text') {
          setStatus('status', done * share + (m.progress || 0) * share * 0.9, 'Reading page ' + (stage + 1) + ' of ' + todo.length + '...');
        } else if (/loading language/i.test(m.status || '')) {
          setStatus('status', done * share, 'Downloading language data (first use of this language only)...');
        } else if (/loading tesseract core|initializing/i.test(m.status || '')) {
          setStatus('status', done * share, 'Starting the recognition engine...');
        }
      }
      if (ocrCount) {
        var opts = { logger: logger };
        var extra = window.PDFM_TESS_OPTS || {};
        for (var k in extra) opts[k] = extra[k];
        try { worker = await window.Tesseract.createWorker(langString(primary, also), 1, opts); }
        catch (e) { throw new Error('TESS_LANG ' + ((e && e.message) || e)); }
        if (my !== session || cancelled) return;
      }
      for (var n = 0; n < todo.length; n++) {
        if (my !== session || cancelled) return;
        stage = n;
        var t = todo[n];
        if (t.native) {
          setStatus('status', done * share, 'Keeping the existing text on page ' + (t.index + 1) + '...');
          await py('native_page', { index: t.index });
          nativePages++;
        } else {
          setStatus('status', done * share, 'Preparing page ' + (t.index + 1) + ' of ' + todo.length + '...');
          var best = await readPage(worker, t.index, enhance, isStale);
          if (!best) return;
          var add = await py('add_result', { index: t.index, scale: best.scale, rotate: best.rot, words: best.words, text: best.text });
          totalWords += add.words;
          if (add.conf) { confSum += add.conf * add.words; confN += add.words; }
          ocrPages++;
        }
        done++;
        setStatus('status', done * share, 'Finished page ' + (t.index + 1) + ' of ' + todo.length);
        await tick();
      }
      killTess(worker); worker = null;
      var ft = await py('full_text', {});
      if (my !== session || cancelled) return;
      var hasText = ft.text && ft.text.replace(/---\s*Page \d+\s*---/g, '').trim().length > 0;
      if (!hasText) {
        hideStatus('status');
        showAlert('No text was found. Try the "Clean up the scan" option, choose the correct language, or use a sharper, straighter picture.');
        return;
      }
      stats = { pages: todo.length, ocrPages: ocrPages, nativePages: nativePages, words: totalWords, conf: confN ? confSum / confN : 0, lang: primary, text: ft.text };
      showResult();
    } catch (err) {
      if (my !== session || cancelled) return;
      hideStatus('status');
      showAlert(friendly(err));
    } finally {
      killTess(worker);
      setBusy(false);
    }
  }

  function cancelOcr() {
    if (!running) return;
    cancelled = true;
    hideStatus('status');
    setBusy(false);
  }

  /* ---------- results ---------- */
  function showResult() {
    var lg = byTess(stats.lang);
    $('statPages').textContent = stats.pages;
    $('statWords').textContent = stats.ocrPages ? stats.words.toLocaleString() : '-';
    $('statConf').textContent = stats.ocrPages && stats.conf ? Math.round(stats.conf) + '%' : '-';
    var out = $('textOut');
    out.value = stats.text;
    out.setAttribute('lang', lg[4]);
    out.setAttribute('dir', lg[5] ? 'rtl' : 'ltr');
    var note = 'Proofread the text before you rely on it, especially numbers, names and handwriting.';
    if (stats.ocrPages && stats.conf && stats.conf < 65) note = 'The reading confidence is low. A sharper, straighter scan, the "Clean up the scan" option or the right language usually helps. ' + note;
    if (stats.nativePages) note += ' ' + stats.nativePages + (stats.nativePages === 1 ? ' page kept its' : ' pages kept their') + ' existing text.';
    $('resultNote').textContent = note;
    transSel.value = (lg[1] === 'eng_Latn') ? 'hin_Deva' : 'eng_Latn';
    $('transOutWrap').classList.add('hidden');
    $('transActions').classList.add('hidden');
    hideStatus('trans');
    transItems = null;
    controlsPanel.classList.add('hidden');
    resultBox.classList.remove('hidden');
    hideStatus('status');
    // pictures have one page, so the searchable PDF is the picture plus its hidden text
    $('dlPdfNote').textContent = info && info.kind === 'img' ? 'Picture + hidden text' : 'Scan + hidden text';
  }

  var urls = [];
  function deliver(data, mime, name) {
    var a = document.createElement('a');
    var url = window.PDFM.setDownload(a, data, mime, name, null);
    urls.push(url);
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { document.body.removeChild(a); }, 0);
    if (urls.length > 8) URL.revokeObjectURL(urls.shift());
  }
  function baseName() { return (file ? file.name : 'document').replace(/\.[A-Za-z0-9]+$/, '') || 'document'; }

  async function download(format, btn) {
    if (!stats || btn.disabled) return;
    hideAlert();
    var my = session, label = btn.innerHTML;
    btn.disabled = true;
    btn.querySelector('.dl-sub').textContent = 'Building...';
    try {
      var lg = byTess(stats.lang);
      var res = await py('build', { format: format, rtl: !!lg[5], title: baseName() });
      if (my !== session) return;
      var ext = { pdf: '-searchable.pdf', docx: '.docx', xlsx: '.xlsx', txt: '.txt' }[format];
      deliver(res.data, MIME[format], baseName() + ext);
      if (format === 'xlsx') {
        $('resultNote').textContent = res.tables
          ? res.tables + (res.tables === 1 ? ' page had' : ' pages had') + ' a table layout that was split into columns. Text-only pages are listed one line per row. Check the numbers before you use them.'
          : 'No clear table was found, so each page was saved as a list of text lines, one per row. Tables work best when the columns have clear gaps between them.';
        if (stats.nativePages) $('resultNote').textContent += ' Pages that kept their existing text are listed as text lines.';
      }
    } catch (err) {
      if (my === session) showAlert(friendly(err));
    } finally {
      btn.querySelector('.dl-sub').textContent = btn.getAttribute('data-sub');
      btn.disabled = false;
    }
  }

  function copyText() {
    var ta = $('textOut'), ok = false;
    function done() { var b = $('copyBtn'); var o = b.getAttribute('data-label') || b.textContent; b.setAttribute('data-label', o); b.textContent = ok ? 'Copied!' : 'Press Ctrl+C to copy'; setTimeout(function () { b.textContent = o; }, 1800); }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(ta.value).then(function () { ok = true; done(); }, function () { fallback(); });
    } else fallback();
    function fallback() {
      ta.focus(); ta.select();
      try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
      done();
    }
  }

  /* ---------- optional translation of the recognised text ---------- */
  function startWorker() {
    if (tw) return tw;
    tw = new Worker(new URL('translate-worker.js?v=1', location.href).href, { type: 'module' });
    tw.onmessage = function (e) {
      var m = e.data;
      if (!cur) return;
      if (m.type === 'load-progress') { if (cur.onLoad) cur.onLoad(m.payload); }
      else if (m.type === 'ready') cur.resolve();
      else if (m.type === 'chunk-done') { if (cur.onChunk) cur.onChunk(m.payload); }
      else if (m.type === 'batch-done') cur.resolve(m.payload.results);
      else if (m.type === 'error') cur.reject(new Error(m.payload));
    };
    tw.onerror = function (e) { if (cur) cur.reject(new Error((e && e.message) || 'translation model worker failed')); };
    return tw;
  }
  function ask(msg, hooks) {
    return new Promise(function (resolve, reject) {
      cur = { resolve: resolve, reject: reject, onLoad: hooks && hooks.onLoad, onChunk: hooks && hooks.onChunk };
      tw.postMessage(msg);
    });
  }
  function stopWorker() { if (tw) { tw.terminate(); tw = null; } cur = null; modelReady = false; }

  async function loadModel() {
    if (modelReady) return;
    startWorker();
    var files = {};
    setStatus('trans', 1, 'Preparing the translation model...');
    await ask({ type: 'load' }, { onLoad: function (p) {
      if (!p || p.status !== 'progress' || !p.file) return;
      files[p.file] = { loaded: p.loaded || 0, total: p.total || 0 };
      var l = 0, t = 0;
      for (var k in files) { l += files[k].loaded; t += files[k].total; }
      if (t > 0) setStatus('trans', 100 * l / t, 'Downloading the translation model (first use only): ' + fmt(l) + ' of ' + fmt(t));
    } });
    modelReady = true;
  }

  function reassemble(paragraphs, chunks, translated, tgt) {
    var parts = {};
    for (var i = 0; i < chunks.length; i++) (parts[chunks[i].para] = parts[chunks[i].para] || []).push(String(translated[i] || '').trim());
    var sp = NO_SPACES[tgt] ? '' : ' ';
    return paragraphs.map(function (p, idx) { return { page: p.page, text: (parts[idx] || []).filter(Boolean).join(sp) }; })
      .filter(function (it) { return it.text; });
  }

  async function translate() {
    if (!stats || translating || running) return;
    hideAlert();
    var src = byTess(stats.lang)[1], tgt = transSel.value;
    if (src === tgt) { showAlert('The text is already in that language. Choose a different language to translate into.'); return; }
    var my = session;
    translating = true;
    $('transBtn').disabled = true; $('transCancelBtn').classList.remove('hidden');
    try {
      var units = await py('translation_units', {});
      if (!units.chunks.length) { showAlert('There is no text to translate.'); return; }
      await loadModel();
      if (my !== session) return;
      setStatus('trans', 0, 'Translating: 0 of ' + units.chunks.length + ' pieces of text');
      var results = await ask({ type: 'translate-batch', payload: { chunks: units.chunks.map(function (c) { return c.text; }), srcLang: src, tgtLang: tgt } }, {
        onChunk: function (p) { setStatus('trans', 100 * p.current / p.total, 'Translating: ' + p.current + ' of ' + p.total + ' pieces of text'); }
      });
      if (my !== session) return;
      transItems = reassemble(units.paragraphs, units.chunks, results, tgt);
      transTarget = tgt;
      var lg = byFlores(tgt), ta = $('transOut');
      ta.value = transItems.map(function (it) { return it.text; }).join('\n\n');
      ta.setAttribute('lang', lg[4]);
      ta.setAttribute('dir', lg[5] ? 'rtl' : 'ltr');
      $('transOutWrap').classList.remove('hidden');
      $('transActions').classList.remove('hidden');
      hideStatus('trans');
    } catch (err) {
      if (my !== session) return;
      hideStatus('trans');
      if (String(err && err.message).indexOf('CANCELLED') === -1) showAlert(friendly(err));
    } finally {
      translating = false;
      $('transBtn').disabled = false; $('transCancelBtn').classList.add('hidden');
    }
  }

  function cancelTranslate() {
    if (!translating) return;
    var rej = cur && cur.reject;
    stopWorker();
    if (rej) rej(new Error('CANCELLED'));
  }

  async function downloadTranslation(format, btn) {
    if (!transItems || btn.disabled) return;
    var my = session;
    btn.disabled = true;
    try {
      var lg = byFlores(transTarget);
      var res = await py('build', { format: format, rtl: !!lg[5], title: baseName() + ' (' + lg[2] + ')', items: transItems });
      if (my !== session) return;
      deliver(res.data, MIME[format], baseName() + '-' + transTarget.split('_')[0] + (format === 'docx' ? '.docx' : '.txt'));
    } catch (err) {
      if (my === session) showAlert(friendly(err));
    } finally { btn.disabled = false; }
  }

  /* ---------- reset ---------- */
  function resetAll() {
    session++;
    cancelled = true;
    if (translating) cancelTranslate();
    stopWorker();
    file = null; fileBytes = null; info = null; stats = null; transItems = null;
    fileInput.value = '';
    $('textOut').value = ''; $('transOut').value = '';
    controlsPanel.classList.add('hidden'); resultBox.classList.add('hidden');
    hideStatus('status'); hideStatus('trans');
    hideAlert();
    setBusy(false); translating = false;
    $('transBtn').disabled = false; $('transCancelBtn').classList.add('hidden');
    uploadBox.classList.remove('hidden');
    if (tool) py('reset', {}).catch(function () { return null; });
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
  runBtn.addEventListener('click', runOcr);
  cancelBtn.addEventListener('click', cancelOcr);
  $('copyBtn').addEventListener('click', copyText);
  $('transBtn').addEventListener('click', translate);
  $('transCancelBtn').addEventListener('click', cancelTranslate);
  [['dlPdf', 'pdf'], ['dlDocx', 'docx'], ['dlXlsx', 'xlsx'], ['dlTxt', 'txt']].forEach(function (p) {
    var b = $(p[0]);
    b.setAttribute('data-sub', b.querySelector('.dl-sub').textContent);
    b.addEventListener('click', function () { download(p[1], b); });
  });
  $('dlTransDocx').addEventListener('click', function () { downloadTranslation('docx', this); });
  $('dlTransTxt').addEventListener('click', function () { downloadTranslation('txt', this); });
})();
