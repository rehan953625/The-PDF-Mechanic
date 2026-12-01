/* Extract Images from PDF — Client-side PDF.js + JSZip extraction engine */
(function () {
  'use strict';

  var PDFJS_URL = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js';
  var PDFJS_WORKER_URL = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
  var JSZIP_URL = 'https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js';
  var OBJ_TIMEOUT_MS = 4000;

  var toolAlert = document.getElementById('toolAlert');
  var toolAlertText = document.getElementById('toolAlertText');
  var uploadBox = document.getElementById('uploadBox');
  var dropZone = document.getElementById('dropZone');
  var fileInput = document.getElementById('fileInput');
  var libraryLoading = document.getElementById('libraryLoading');
  var controlsPanel = document.getElementById('controlsPanel');
  var fileNameEl = document.getElementById('fileName');
  var pageCountEl = document.getElementById('pageCount');
  var changeFileBtn = document.getElementById('changeFileBtn');
  var skipTinyToggle = document.getElementById('skipTinyToggle');
  var dedupToggle = document.getElementById('dedupToggle');
  var runBtn = document.getElementById('runBtn');
  var statusBox = document.getElementById('statusBox');
  var statusLabel = document.getElementById('statusLabel');
  var statusPercent = document.getElementById('statusPercent');
  var progressFill = document.getElementById('progressFill');
  var resultBox = document.getElementById('resultBox');
  var resultSummary = document.getElementById('resultSummary');
  var statExtracted = document.getElementById('statExtracted');
  var statDuplicates = document.getElementById('statDuplicates');
  var statTiny = document.getElementById('statTiny');
  var resultNote = document.getElementById('resultNote');
  var downloadAllBtn = document.getElementById('downloadAllBtn');
  var imageGallery = document.getElementById('imageGallery');
  var anotherBtn = document.getElementById('anotherBtn');

  var selectedFile = null;
  var extractedImages = [];
  var activeSession = 0;
  var pdfJsLoadPromise = null;
  var jsZipLoadPromise = null;

  /* Bug 3 fix: remove failed script tag on error so retries don't hang forever */
  function loadScriptOnce(src) {
    return new Promise(function (resolve, reject) {
      var existing = document.querySelector('script[src="' + src + '"]');
      if (existing) {
        if (existing.dataset.loaded === 'true') {
          resolve();
          return;
        }
        if (existing.dataset.failed === 'true') {
          existing.parentNode.removeChild(existing);
        } else {
          existing.addEventListener('load', function () { resolve(); });
          existing.addEventListener('error', function () { reject(new Error('Failed to load ' + src)); });
          return;
        }
      }

      var s = document.createElement('script');
      s.src = src;
      s.async = true;
      s.onload = function () {
        s.dataset.loaded = 'true';
        resolve();
      };
      s.onerror = function () {
        s.dataset.failed = 'true';
        if (s.parentNode) s.parentNode.removeChild(s);
        reject(new Error('Failed to load ' + src));
      };
      document.head.appendChild(s);
    });
  }

  function ensurePdfJsLoaded() {
    if (window.pdfjsLib) return Promise.resolve();
    if (!pdfJsLoadPromise) {
      pdfJsLoadPromise = loadScriptOnce(PDFJS_URL)
        .then(function () {
          window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_URL;
        })
        .catch(function (err) {
          pdfJsLoadPromise = null;
          throw err;
        });
    }
    return pdfJsLoadPromise;
  }

  function ensureJsZipLoaded() {
    if (window.JSZip) return Promise.resolve();
    if (!jsZipLoadPromise) {
      jsZipLoadPromise = loadScriptOnce(JSZIP_URL)
        .catch(function (err) {
          jsZipLoadPromise = null;
          throw err;
        });
    }
    return jsZipLoadPromise;
  }

  function showAlert(htmlMsg) {
    if (!toolAlert || !toolAlertText) return;
    toolAlertText.innerHTML = htmlMsg;
    toolAlert.classList.remove('hidden');
  }

  function hideAlert() {
    if (!toolAlert) return;
    toolAlert.classList.add('hidden');
    if (toolAlertText) toolAlertText.innerHTML = '';
  }

  function setStatus(pct, label) {
    var clamped = Math.max(0, Math.min(100, Math.round(pct)));
    if (statusLabel) statusLabel.textContent = label || 'Scanning pages...';
    if (statusPercent) statusPercent.textContent = clamped + '%';
    if (progressFill) progressFill.style.width = clamped + '%';
  }

  function revokeExtractedUrls() {
    for (var i = 0; i < extractedImages.length; i++) {
      try {
        URL.revokeObjectURL(extractedImages[i].url);
      } catch (e) {}
    }
    extractedImages = [];
  }

  function resetTool() {
    activeSession++;
    selectedFile = null;
    revokeExtractedUrls();
    hideAlert();

    if (fileInput) fileInput.value = '';
    if (imageGallery) imageGallery.innerHTML = '';
    if (uploadBox) uploadBox.classList.remove('hidden');
    if (dropZone) dropZone.classList.remove('drag-active');
    if (libraryLoading) libraryLoading.classList.add('hidden');
    if (controlsPanel) controlsPanel.classList.add('hidden');
    if (statusBox) statusBox.classList.add('hidden');
    if (resultBox) resultBox.classList.add('hidden');
    if (runBtn) {
      runBtn.classList.remove('hidden');
      runBtn.disabled = false;
    }
    setStatus(0, 'Preparing...');
  }

  /* Bug 4 fix: accept PDFs by MIME type or .pdf extension fallback + reject empty files */
  function isLikelyPdf(file) {
    if (!file) return false;
    if (file.type === 'application/pdf') return true;
    return /\.pdf$/i.test(file.name || '');
  }

  function formatBytes(bytes) {
    if (!bytes) return '0 KB';
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / (1024 * 1024)).toFixed(2) + ' MB';
  }

  async function processFile(file) {
    hideAlert();
    if (!isLikelyPdf(file)) {
      showAlert('That file does not look like a PDF. Please select a valid <strong>.pdf</strong> document.');
      return;
    }
    if (file.size === 0) {
      showAlert('This file appears to be empty (0 bytes). Please select a valid PDF.');
      return;
    }

    var mySession = ++activeSession;
    revokeExtractedUrls();
    selectedFile = file;

    if (!window.pdfjsLib) {
      uploadBox.classList.add('hidden');
      libraryLoading.classList.remove('hidden');
    }

    var pdf = null;
    try {
      await ensurePdfJsLoaded();
      if (mySession !== activeSession) return;
      libraryLoading.classList.add('hidden');

      var arrayBuffer = await file.arrayBuffer();
      if (mySession !== activeSession) return;

      pdf = await window.pdfjsLib.getDocument({ data: new Uint8Array(arrayBuffer) }).promise;
      if (mySession !== activeSession) return;

      fileNameEl.textContent = file.name;
      pageCountEl.textContent = pdf.numPages + ' page' + (pdf.numPages > 1 ? 's' : '') + ' · ' + formatBytes(file.size);

      uploadBox.classList.add('hidden');
      dropZone.classList.remove('drag-active');
      resultBox.classList.add('hidden');
      statusBox.classList.add('hidden');
      controlsPanel.classList.remove('hidden');
      runBtn.classList.remove('hidden');
      runBtn.disabled = false;
    } catch (err) {
      if (mySession !== activeSession) return;
      selectedFile = null;
      libraryLoading.classList.add('hidden');
      uploadBox.classList.remove('hidden');

      if (err && /Failed to load/i.test(err.message)) {
        showAlert('Could not load the PDF engine. Please check your connection and try again.');
      } else if (err && (err.name === 'PasswordException' || /password/i.test(err.message || ''))) {
        showAlert('This PDF is password-protected. Please <a href="unlock-pdf.html" class="content-link">unlock your PDF first</a>, then extract its images.');
      } else {
        showAlert('Could not open this PDF. It may be corrupted or not a standard PDF file.');
      }
    } finally {
      if (pdf) {
        try { pdf.destroy(); } catch (e) {}
      }
    }
  }

  /* Bug 2 fix: paint white background before drawing bitmap/pixel data so transparent PNGs don't turn black in JPEG */
  function imageObjectToCanvas(imgObj) {
    var width = imgObj.width;
    var height = imgObj.height;
    if (!width || !height) return null;

    var canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    var ctx = canvas.getContext('2d');
    if (!ctx) return null;

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);

    if (imgObj.bitmap) {
      ctx.drawImage(imgObj.bitmap, 0, 0, width, height);
      return canvas;
    }

    var src = imgObj.data;
    if (!src) return null;

    var numPixels = width * height;
    var rgba;
    if (src.length === numPixels * 4) {
      rgba = new Uint8ClampedArray(src);
    } else if (src.length === numPixels * 3) {
      rgba = new Uint8ClampedArray(numPixels * 4);
      for (var p = 0; p < numPixels; p++) {
        rgba[p * 4] = src[p * 3];
        rgba[p * 4 + 1] = src[p * 3 + 1];
        rgba[p * 4 + 2] = src[p * 3 + 2];
        rgba[p * 4 + 3] = 255;
      }
    } else if (src.length === numPixels) {
      rgba = new Uint8ClampedArray(numPixels * 4);
      for (var g = 0; g < numPixels; g++) {
        var v = src[g];
        rgba[g * 4] = v;
        rgba[g * 4 + 1] = v;
        rgba[g * 4 + 2] = v;
        rgba[g * 4 + 3] = 255;
      }
    } else {
      return null;
    }

    var tempCanvas = document.createElement('canvas');
    tempCanvas.width = width;
    tempCanvas.height = height;
    var tempCtx = tempCanvas.getContext('2d');
    if (!tempCtx) return null;
    tempCtx.putImageData(new ImageData(rgba, width, height), 0, 0);
    ctx.drawImage(tempCanvas, 0, 0);
    return canvas;
  }

  /* Bug 1 fix: check page.commonObjs for g_* keys / fallback, and enforce timeout so extraction never hangs */
  function getObjWithTimeout(store, key) {
    return new Promise(function (resolve) {
      if (!store) {
        resolve(null);
        return;
      }
      var settled = false;
      var timer = setTimeout(function () {
        if (!settled) {
          settled = true;
          resolve(null);
        }
      }, OBJ_TIMEOUT_MS);

      try {
        if (typeof store.has === 'function' && store.has(key)) {
          var direct = store.get(key);
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve(direct || null);
          }
          return;
        }
        store.get(key, function (obj) {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve(obj || null);
          }
        });
      } catch (e) {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(null);
        }
      }
    });
  }

  async function resolveImageObject(page, imgKey) {
    if (typeof imgKey !== 'string') return null;
    if (imgKey.indexOf('g_') === 0) {
      var commonFirst = await getObjWithTimeout(page.commonObjs, imgKey);
      if (commonFirst) return commonFirst;
      return getObjWithTimeout(page.objs, imgKey);
    }
    var pageObj = await getObjWithTimeout(page.objs, imgKey);
    if (pageObj) return pageObj;
    return getObjWithTimeout(page.commonObjs, imgKey);
  }

  /* Bug 5 fix: FNV-1a fallback hash when crypto.subtle is unavailable (e.g. non-HTTPS local testing) */
  async function hashBlob(blob) {
    var buffer = await blob.arrayBuffer();
    if (window.crypto && window.crypto.subtle && typeof window.crypto.subtle.digest === 'function') {
      try {
        var hashBuffer = await window.crypto.subtle.digest('SHA-256', buffer);
        var bytes = new Uint8Array(hashBuffer);
        var hex = [];
        for (var i = 0; i < bytes.length; i++) {
          hex.push(bytes[i].toString(16).padStart(2, '0'));
        }
        return hex.join('');
      } catch (e) {}
    }

    var view = new Uint8Array(buffer);
    var h1 = 0x811c9dc5;
    var h2 = 0x9e3779b9;
    for (var j = 0; j < view.length; j++) {
      h1 ^= view[j];
      h1 = Math.imul(h1, 0x01000193);
      h2 ^= view[j] + (j & 0xff);
      h2 = Math.imul(h2, 0x85ebca6b);
    }
    return (h1 >>> 0).toString(16) + '-' + (h2 >>> 0).toString(16) + '-' + view.length;
  }

  async function startExtraction() {
    if (!selectedFile) return;
    hideAlert();

    var mySession = activeSession;
    revokeExtractedUrls();
    if (imageGallery) imageGallery.innerHTML = '';

    runBtn.disabled = true;
    runBtn.classList.add('hidden');
    statusBox.classList.remove('hidden');
    setStatus(2, 'Reading PDF structure...');

    var skipTiny = skipTinyToggle ? skipTinyToggle.checked : true;
    var dedup = dedupToggle ? dedupToggle.checked : true;
    var MIN_DIMENSION = skipTiny ? 48 : 0;

    var seenHashes = new Set();
    var duplicateCount = 0;
    var tinyCount = 0;
    var failedCount = 0;
    var pdf = null;

    try {
      var arrayBuffer = await selectedFile.arrayBuffer();
      if (mySession !== activeSession) return;

      pdf = await window.pdfjsLib.getDocument({ data: new Uint8Array(arrayBuffer) }).promise;
      if (mySession !== activeSession) return;

      var totalPages = pdf.numPages;
      var OPS = window.pdfjsLib.OPS;
      var paintOps = new Set([
        OPS.paintImageXObject,
        OPS.paintJpegXObject,
        OPS.paintImageXObjectRepeat
      ]);
      var inlineOp = OPS.paintInlineImageXObject;

      for (var pageNum = 1; pageNum <= totalPages; pageNum++) {
        if (mySession !== activeSession) return;
        var pct = Math.round(((pageNum - 1) / totalPages) * 90) + 5;
        setStatus(pct, 'Scanning page ' + pageNum + ' of ' + totalPages + '...');

        var page = await pdf.getPage(pageNum);
        if (mySession !== activeSession) {
          page.cleanup();
          return;
        }

        var opList = await page.getOperatorList();
        var fnArray = opList.fnArray;
        var argsArray = opList.argsArray;
        var seenKeysOnPage = new Set();

        for (var i = 0; i < fnArray.length; i++) {
          if (mySession !== activeSession) {
            page.cleanup();
            return;
          }

          var op = fnArray[i];
          var imgObj = null;

          if (op === inlineOp) {
            imgObj = argsArray[i] && argsArray[i][0] ? argsArray[i][0] : null;
          } else if (paintOps.has(op)) {
            var imgKey = argsArray[i] && argsArray[i][0];
            if (!imgKey || seenKeysOnPage.has(imgKey)) continue;
            seenKeysOnPage.add(imgKey);
            imgObj = await resolveImageObject(page, imgKey);
          } else {
            continue;
          }

          if (!imgObj || !imgObj.width || !imgObj.height) {
            failedCount++;
            continue;
          }

          if (imgObj.width < MIN_DIMENSION || imgObj.height < MIN_DIMENSION) {
            tinyCount++;
            continue;
          }

          try {
            var canvas = imageObjectToCanvas(imgObj);
            if (!canvas) {
              failedCount++;
              continue;
            }

            var blob = await new Promise(function (resolve) {
              canvas.toBlob(resolve, 'image/jpeg', 0.92);
            });
            if (!blob) {
              failedCount++;
              continue;
            }

            if (dedup) {
              var hash = await hashBlob(blob);
              if (seenHashes.has(hash)) {
                duplicateCount++;
                continue;
              }
              seenHashes.add(hash);
            }

            extractedImages.push({
              blob: blob,
              url: URL.createObjectURL(blob),
              width: imgObj.width,
              height: imgObj.height,
              pageNum: pageNum
            });
          } catch (imgErr) {
            failedCount++;
          }
        }
        page.cleanup();
      }

      if (mySession !== activeSession) return;

      if (extractedImages.length === 0) {
        statusBox.classList.add('hidden');
        runBtn.classList.remove('hidden');
        runBtn.disabled = false;
        showAlert('No extractable raster images were found in this PDF. Vector charts or diagrams cannot be extracted as photos, or try unchecking the tiny-icon filter.');
        return;
      }

      setStatus(100, 'Preparing gallery...');
      showResults(duplicateCount, tinyCount, failedCount);
    } catch (err) {
      if (mySession !== activeSession) return;
      statusBox.classList.add('hidden');
      runBtn.classList.remove('hidden');
      runBtn.disabled = false;
      if (err && (err.name === 'PasswordException' || /password/i.test(err.message || ''))) {
        showAlert('This PDF is password-protected. Please <a href="unlock-pdf.html" class="content-link">unlock it first</a> before extracting images.');
      } else {
        showAlert('Something went wrong while scanning this PDF. It may be corrupted or use an unsupported image encoding.');
      }
    } finally {
      if (pdf) {
        try { pdf.destroy(); } catch (e) {}
      }
    }
  }

  function showResults(duplicateCount, tinyCount, failedCount) {
    controlsPanel.classList.add('hidden');
    statusBox.classList.add('hidden');
    resultBox.classList.remove('hidden');

    var n = extractedImages.length;
    var baseName = (selectedFile && selectedFile.name ? selectedFile.name.replace(/\.[^/.]+$/, '') : 'document');

    resultSummary.textContent = 'Extracted ' + n + ' image' + (n === 1 ? '' : 's');
    statExtracted.textContent = String(n);
    statDuplicates.textContent = String(duplicateCount);
    statTiny.textContent = String(tinyCount);

    var notes = [];
    if (duplicateCount > 0) notes.push(duplicateCount + ' duplicate' + (duplicateCount > 1 ? 's' : '') + ' skipped');
    if (tinyCount > 0) notes.push(tinyCount + ' tiny icon' + (tinyCount > 1 ? 's' : '') + ' skipped');
    if (failedCount > 0) notes.push(failedCount + ' unsupported object' + (failedCount > 1 ? 's' : '') + ' skipped');
    resultNote.textContent = notes.length ? notes.join(' · ') : 'All extracted images are ready to download individually or as a ZIP.';

    if (downloadAllBtn) {
      downloadAllBtn.classList.toggle('hidden', n === 0);
    }

    imageGallery.innerHTML = '';
    for (var idx = 0; idx < extractedImages.length; idx++) {
      var img = extractedImages[idx];
      var card = document.createElement('div');
      card.className = 'img-card';
      card.setAttribute('role', 'listitem');

      var imgEl = document.createElement('img');
      imgEl.src = img.url;
      imgEl.alt = 'Extracted image ' + (idx + 1) + ' from page ' + img.pageNum + ' (' + img.width + 'x' + img.height + 'px)';
      imgEl.width = img.width;
      imgEl.height = img.height;
      imgEl.loading = 'lazy';
      imgEl.decoding = 'async';

      var bar = document.createElement('div');
      bar.className = 'img-card-bar';

      var meta = document.createElement('span');
      meta.className = 'img-card-meta';
      meta.textContent = 'P' + img.pageNum + ' · ' + img.width + '×' + img.height;

      var dlBtn = document.createElement('a');
      dlBtn.href = img.url;
      dlBtn.download = baseName + '-image-' + (idx + 1) + '.jpg';
      dlBtn.className = 'img-card-dl';
      dlBtn.setAttribute('aria-label', 'Download image ' + (idx + 1) + ' (' + img.width + ' by ' + img.height + ')');
      dlBtn.innerHTML = '<i class="fa-solid fa-download" aria-hidden="true"></i><span>JPG</span>';

      bar.appendChild(meta);
      bar.appendChild(dlBtn);
      card.appendChild(imgEl);
      card.appendChild(bar);
      imageGallery.appendChild(card);
    }
  }

  /* Bug 6 fix: revoke temporary ZIP object URL after download click */
  if (downloadAllBtn) {
    downloadAllBtn.addEventListener('click', async function () {
      if (!extractedImages.length) return;
      var original = downloadAllBtn.innerHTML;
      try {
        downloadAllBtn.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin" aria-hidden="true"></i> Building ZIP...';
        downloadAllBtn.disabled = true;

        await ensureJsZipLoaded();
        var zip = new window.JSZip();
        for (var idx = 0; idx < extractedImages.length; idx++) {
          zip.file('image-' + String(idx + 1).padStart(3, '0') + '.jpg', extractedImages[idx].blob);
        }
        var zipBlob = await zip.generateAsync({ type: 'blob' });
        var url = URL.createObjectURL(zipBlob);
        var baseName = (selectedFile && selectedFile.name ? selectedFile.name.replace(/\.[^/.]+$/, '') : 'pdf');

        var a = document.createElement('a');
        a.href = url;
        a.download = baseName + '-images.zip';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(function () {
          try { URL.revokeObjectURL(url); } catch (e) {}
        }, 1500);
      } catch (err) {
        showAlert('Could not build the ZIP archive. You can still download each image individually from the gallery below.');
      } finally {
        downloadAllBtn.innerHTML = original;
        downloadAllBtn.disabled = false;
      }
    });
  }

  if (dropZone && fileInput) {
    dropZone.addEventListener('click', function () { fileInput.click(); });
    dropZone.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        fileInput.click();
      }
    });
    dropZone.addEventListener('dragover', function (e) {
      e.preventDefault();
      dropZone.classList.add('drag-active');
    });
    dropZone.addEventListener('dragleave', function () {
      dropZone.classList.remove('drag-active');
    });
    dropZone.addEventListener('drop', function (e) {
      e.preventDefault();
      dropZone.classList.remove('drag-active');
      var file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (file) processFile(file);
    });
    fileInput.addEventListener('change', function (e) {
      var file = e.target && e.target.files && e.target.files[0];
      if (file) processFile(file);
    });
  }

  if (runBtn) runBtn.addEventListener('click', startExtraction);
  if (changeFileBtn) changeFileBtn.addEventListener('click', resetTool);
  if (anotherBtn) anotherBtn.addEventListener('click', resetTool);
})();