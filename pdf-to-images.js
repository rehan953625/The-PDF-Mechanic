(function () {
  'use strict';

  var PDFJS_WORKER_SRC = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';

  var pdfDoc = null;
  var currentFileName = 'document';
  var selectedPages = new Set();
  var loadSession = 0;
  var lastDownloadUrl = null;
  var lastDownloadName = '';
  var isExporting = false;

  function $(id) {
    return document.getElementById(id);
  }

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / (1024 * 1024)).toFixed(2) + ' MB';
  }

  function sanitizeBaseName(filename) {
    var base = String(filename || 'document').replace(/\.pdf$/i, '').trim();
    base = base.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
    return base || 'document';
  }

  function revokeLastDownload() {
    if (lastDownloadUrl) {
      try {
        URL.revokeObjectURL(lastDownloadUrl);
      } catch (e) {}
      lastDownloadUrl = null;
    }
    lastDownloadName = '';
  }

  function triggerBlobDownload(blob, filename) {
    revokeLastDownload();
    lastDownloadUrl = URL.createObjectURL(blob);
    lastDownloadName = filename;
    var a = document.createElement('a');
    a.href = lastDownloadUrl;
    a.download = filename;
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  }

  function showAlert(message, type, htmlLink) {
    var alertEl = $('toolAlert');
    var msgEl = $('toolAlertMsg');
    if (!alertEl || !msgEl) return;

    alertEl.classList.remove('hidden', 'alert-error', 'alert-warning', 'alert-info', 'alert-success');
    alertEl.classList.add('alert-' + (type || 'error'));

    msgEl.textContent = '';
    msgEl.appendChild(document.createTextNode(message));
    if (htmlLink && htmlLink.href && htmlLink.label) {
      msgEl.appendChild(document.createTextNode(' '));
      var link = document.createElement('a');
      link.href = htmlLink.href;
      link.textContent = htmlLink.label;
      link.className = 'underline font-semibold';
      msgEl.appendChild(link);
    }
  }

  function hideAlert() {
    var alertEl = $('toolAlert');
    if (alertEl) alertEl.classList.add('hidden');
  }

  function setView(viewName) {
    var views = ['uploadArea', 'loadingArea', 'editorArea', 'resultArea'];
    for (var i = 0; i < views.length; i++) {
      var el = $(views[i]);
      if (!el) continue;
      if (views[i] === viewName) {
        el.classList.remove('hidden');
      } else {
        el.classList.add('hidden');
      }
    }
  }

  function isPdfFile(file) {
    if (!file) return false;
    if (file.type === 'application/pdf') return true;
    return /\.pdf$/i.test(file.name || '');
  }

  function getFormatConfig() {
    var formatEl = $('formatSelect');
    var val = formatEl ? formatEl.value : 'jpeg';
    if (val === 'png') {
      return { mime: 'image/png', ext: 'png', label: 'PNG', quality: undefined };
    }
    if (val === 'webp') {
      return { mime: 'image/webp', ext: 'webp', label: 'WebP', quality: 0.92 };
    }
    return { mime: 'image/jpeg', ext: 'jpg', label: 'JPG', quality: 0.92 };
  }

  function getScaleValue() {
    var scaleEl = $('scaleSelect');
    var parsed = scaleEl ? parseFloat(scaleEl.value) : 2.0;
    if (!Number.isFinite(parsed) || parsed < 1 || parsed > 4) return 2.0;
    return parsed;
  }

  function updateSelectionUI() {
    var count = selectedPages.size;
    var countEl = $('selectedCount');
    var btn = $('downloadBtn');
    var fmt = getFormatConfig();

    if (countEl) countEl.textContent = String(count);

    if (btn && !isExporting) {
      btn.disabled = count === 0;
      btn.textContent = '';
      var icon = document.createElement('i');
      icon.className = count === 1 ? 'fa-solid fa-download' : 'fa-solid fa-file-zipper';
      icon.setAttribute('aria-hidden', 'true');
      btn.appendChild(icon);
      if (count === 0) {
        btn.appendChild(document.createTextNode(' Select Pages'));
      } else if (count === 1) {
        btn.appendChild(document.createTextNode(' Download ' + fmt.label));
      } else {
        btn.appendChild(document.createTextNode(' Download ZIP (' + count + ')'));
      }
    }
  }

  function applyCardSelectedState(card, selected) {
    if (!card) return;
    card.setAttribute('aria-pressed', selected ? 'true' : 'false');
    if (selected) {
      card.classList.add('is-selected');
    } else {
      card.classList.remove('is-selected');
    }
  }

  function togglePage(pageNum, card) {
    if (!pdfDoc || isExporting) return;
    if (selectedPages.has(pageNum)) {
      selectedPages.delete(pageNum);
      applyCardSelectedState(card, false);
    } else {
      selectedPages.add(pageNum);
      applyCardSelectedState(card, true);
    }
    updateSelectionUI();
  }

  function selectAll() {
    if (!pdfDoc || isExporting) return;
    for (var i = 1; i <= pdfDoc.numPages; i++) {
      if (!selectedPages.has(i)) {
        selectedPages.add(i);
        applyCardSelectedState($('page-' + i), true);
      }
    }
    updateSelectionUI();
  }

  function deselectAll() {
    if (!pdfDoc || isExporting) return;
    var current = Array.from(selectedPages);
    for (var i = 0; i < current.length; i++) {
      var pageNum = current[i];
      selectedPages.delete(pageNum);
      applyCardSelectedState($('page-' + pageNum), false);
    }
    updateSelectionUI();
  }

  function destroyPdfDoc() {
    if (pdfDoc) {
      try {
        pdfDoc.destroy();
      } catch (e) {}
      pdfDoc = null;
    }
  }

  function resetTool() {
    loadSession++;
    isExporting = false;
    destroyPdfDoc();
    revokeLastDownload();
    selectedPages.clear();
    currentFileName = 'document';

    var grid = $('pagesGrid');
    if (grid) grid.textContent = '';

    var fileInput = $('fileInput');
    if (fileInput) fileInput.value = '';

    hideAlert();
    setView('uploadArea');
    updateSelectionUI();
  }

  async function renderThumbnails(session) {
    var grid = $('pagesGrid');
    var loadingText = $('loadingText');
    if (!grid || !pdfDoc) return;

    grid.textContent = '';
    selectedPages.clear();

    var total = pdfDoc.numPages;
    for (var i = 1; i <= total; i++) {
      if (session !== loadSession || !pdfDoc) return;

      if (loadingText) {
        loadingText.textContent = 'Rendering page ' + i + ' of ' + total + '...';
      }

      var card = document.createElement('div');
      card.className = 'p2i-page-card';
      card.id = 'page-' + i;
      card.setAttribute('role', 'button');
      card.setAttribute('tabindex', '0');
      card.setAttribute('aria-label', 'Toggle Page ' + i);
      card.setAttribute('aria-pressed', 'true');

      (function (pageNum, cardEl) {
        cardEl.addEventListener('click', function () {
          togglePage(pageNum, cardEl);
        });
        cardEl.addEventListener('keydown', function (e) {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            togglePage(pageNum, cardEl);
          }
        });
      })(i, card);

      var canvasWrap = document.createElement('div');
      canvasWrap.className = 'p2i-canvas-wrap';

      var canvas = document.createElement('canvas');
      canvas.className = 'p2i-thumb-canvas';

      var page = await pdfDoc.getPage(i);
      if (session !== loadSession) return;

      var baseViewport = page.getViewport({ scale: 1 });
      var thumbScale = Math.min(0.6, 300 / Math.max(baseViewport.width, 1));
      var viewport = page.getViewport({ scale: thumbScale });
      canvas.width = Math.max(1, Math.floor(viewport.width));
      canvas.height = Math.max(1, Math.floor(viewport.height));

      var ctx = canvas.getContext('2d', { alpha: false });
      if (ctx) {
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        await page.render({ canvasContext: ctx, viewport: viewport }).promise;
      }

      var overlay = document.createElement('div');
      overlay.className = 'p2i-check-badge';
      overlay.setAttribute('aria-hidden', 'true');
      var checkIcon = document.createElement('i');
      checkIcon.className = 'fa-solid fa-check';
      overlay.appendChild(checkIcon);

      var label = document.createElement('span');
      label.className = 'p2i-page-label';
      label.textContent = 'Page ' + i;

      canvasWrap.appendChild(canvas);
      card.appendChild(canvasWrap);
      card.appendChild(overlay);
      card.appendChild(label);
      grid.appendChild(card);

      selectedPages.add(i);
      applyCardSelectedState(card, true);
    }

    updateSelectionUI();
  }

  async function processFile(file) {
    hideAlert();

    if (!file) return;

    if (!isPdfFile(file)) {
      showAlert('Please select a valid PDF (.pdf) file.', 'error');
      return;
    }

    if (file.size === 0) {
      showAlert('This PDF file is empty (0 bytes). Please choose a valid document.', 'error');
      return;
    }

    if (typeof window.pdfjsLib === 'undefined') {
      showAlert('PDF rendering library failed to load. Please check your connection and refresh the page.', 'error');
      return;
    }

    window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_SRC;

    var session = ++loadSession;
    destroyPdfDoc();
    revokeLastDownload();
    currentFileName = sanitizeBaseName(file.name);

    var loadingText = $('loadingText');
    if (loadingText) loadingText.textContent = 'Reading PDF document...';
    setView('loadingArea');

    try {
      var arrayBuffer = await file.arrayBuffer();
      if (session !== loadSession) return;

      var loadingTask = window.pdfjsLib.getDocument({ data: arrayBuffer });
      pdfDoc = await loadingTask.promise;
      if (session !== loadSession) {
        destroyPdfDoc();
        return;
      }

      if (!pdfDoc || pdfDoc.numPages < 1) {
        throw new Error('No pages found in this PDF.');
      }

      var fileMetaEl = $('fileMetaInfo');
      if (fileMetaEl) {
        fileMetaEl.textContent = file.name + ' (' + formatBytes(file.size) + ' · ' + pdfDoc.numPages + (pdfDoc.numPages === 1 ? ' page)' : ' pages)');
      }

      await renderThumbnails(session);
      if (session !== loadSession) return;

      setView('editorArea');
    } catch (err) {
      if (session !== loadSession) return;
      destroyPdfDoc();
      setView('uploadArea');

      var errName = err && err.name ? String(err.name) : '';
      var errMsg = err && err.message ? String(err.message) : '';
      if (errName === 'PasswordException' || /password/i.test(errMsg)) {
        showAlert(
          'This PDF is password-protected and cannot be converted while locked.',
          'warning',
          { href: 'unlock-pdf.html', label: 'Unlock PDF first →' }
        );
      } else {
        showAlert('Could not read this PDF file. It may be corrupted or unsupported.', 'error');
      }
    }
  }

  function canvasToBlobAsync(canvas, mime, quality) {
    return new Promise(function (resolve, reject) {
      canvas.toBlob(function (blob) {
        if (blob) {
          resolve(blob);
        } else {
          reject(new Error('Image encoding failed for ' + mime));
        }
      }, mime, quality);
    });
  }

  async function downloadImages() {
    if (!pdfDoc || selectedPages.size === 0 || isExporting) return;

    hideAlert();
    var pagesToExport = Array.from(selectedPages).sort(function (a, b) { return a - b; });
    var fmt = getFormatConfig();
    var scale = getScaleValue();
    var isMulti = pagesToExport.length > 1;

    if (isMulti && typeof window.JSZip === 'undefined') {
      showAlert('ZIP library failed to load. Select 1 page for direct download or refresh the page.', 'error');
      return;
    }

    isExporting = true;
    var btn = $('downloadBtn');
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Exporting 0/' + pagesToExport.length + '...';
    }

    var session = loadSession;

    try {
      var padLen = String(pdfDoc.numPages).length;

      if (!isMulti) {
        var singleNum = pagesToExport[0];
        var singlePage = await pdfDoc.getPage(singleNum);
        var singleViewport = singlePage.getViewport({ scale: scale });
        var singleCanvas = document.createElement('canvas');
        singleCanvas.width = Math.max(1, Math.floor(singleViewport.width));
        singleCanvas.height = Math.max(1, Math.floor(singleViewport.height));
        var singleCtx = singleCanvas.getContext('2d', { alpha: false });
        singleCtx.fillStyle = '#ffffff';
        singleCtx.fillRect(0, 0, singleCanvas.width, singleCanvas.height);
        await singlePage.render({ canvasContext: singleCtx, viewport: singleViewport }).promise;

        var singleBlob = await canvasToBlobAsync(singleCanvas, fmt.mime, fmt.quality);
        singleCanvas.width = 0;
        singleCanvas.height = 0;

        if (session !== loadSession) return;

        var singleFileName = currentFileName + '-page-' + String(singleNum).padStart(padLen, '0') + '.' + fmt.ext;
        triggerBlobDownload(singleBlob, singleFileName);

        var resTitle = $('resultTitle');
        var resSub = $('resultSub');
        if (resTitle) resTitle.textContent = 'Image Ready & Downloaded!';
        if (resSub) {
          resSub.textContent = 'Saved ' + singleFileName + ' (' + formatBytes(singleBlob.size) + ') in ' + fmt.label + ' format.';
        }
      } else {
        var zip = new window.JSZip();
        var folder = zip.folder(currentFileName + '-images');

        for (var idx = 0; idx < pagesToExport.length; idx++) {
          if (session !== loadSession || !pdfDoc) return;

          var pageNum = pagesToExport[idx];
          if (btn) {
            btn.textContent = 'Exporting ' + (idx + 1) + '/' + pagesToExport.length + '...';
          }

          var page = await pdfDoc.getPage(pageNum);
          var viewport = page.getViewport({ scale: scale });
          var canvas = document.createElement('canvas');
          canvas.width = Math.max(1, Math.floor(viewport.width));
          canvas.height = Math.max(1, Math.floor(viewport.height));

          var ctx = canvas.getContext('2d', { alpha: false });
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, canvas.width, canvas.height);

          await page.render({ canvasContext: ctx, viewport: viewport }).promise;
          var blob = await canvasToBlobAsync(canvas, fmt.mime, fmt.quality);

          canvas.width = 0;
          canvas.height = 0;

          var padded = String(pageNum).padStart(padLen, '0');
          folder.file('page-' + padded + '.' + fmt.ext, blob);
        }

        if (btn) btn.textContent = 'Creating ZIP...';

        var zipBlob = await zip.generateAsync({ type: 'blob' });
        if (session !== loadSession) return;

        var zipName = currentFileName + '-images.zip';
        triggerBlobDownload(zipBlob, zipName);

        var rTitle = $('resultTitle');
        var rSub = $('resultSub');
        if (rTitle) rTitle.textContent = pagesToExport.length + ' Images Downloaded as ZIP!';
        if (rSub) {
          rSub.textContent = 'Saved ' + zipName + ' (' + formatBytes(zipBlob.size) + ') with ' + pagesToExport.length + ' ' + fmt.label + ' files.';
        }
      }

      setView('resultArea');
    } catch (err) {
      showAlert('Failed to export images. For very large PDFs, try selecting fewer pages or using Standard resolution.', 'error');
    } finally {
      isExporting = false;
      updateSelectionUI();
    }
  }

  function init() {
    var dropZone = $('dropZone');
    var fileInput = $('fileInput');
    var selectAllBtn = $('selectAllBtn');
    var clearBtn = $('clearBtn');
    var changeFileBtn = $('changeFileBtn');
    var downloadBtn = $('downloadBtn');
    var formatSelect = $('formatSelect');
    var downloadAgainBtn = $('downloadAgainBtn');
    var backToEditorBtn = $('backToEditorBtn');
    var resetBtn = $('resetBtn');

    if (dropZone && fileInput) {
      dropZone.addEventListener('click', function () {
        fileInput.click();
      });

      dropZone.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          fileInput.click();
        }
      });

      dropZone.addEventListener('dragenter', function (e) {
        e.preventDefault();
        e.stopPropagation();
        dropZone.classList.add('drag-active');
      });

      dropZone.addEventListener('dragover', function (e) {
        e.preventDefault();
        e.stopPropagation();
        dropZone.classList.add('drag-active');
      });

      dropZone.addEventListener('dragleave', function (e) {
        e.preventDefault();
        e.stopPropagation();
        if (!dropZone.contains(e.relatedTarget)) {
          dropZone.classList.remove('drag-active');
        }
      });

      dropZone.addEventListener('drop', function (e) {
        e.preventDefault();
        e.stopPropagation();
        dropZone.classList.remove('drag-active');
        var files = e.dataTransfer && e.dataTransfer.files;
        if (files && files.length > 0) {
          processFile(files[0]);
        }
      });

      fileInput.addEventListener('change', function (e) {
        var files = e.target && e.target.files;
        if (files && files.length > 0) {
          var chosen = files[0];
          fileInput.value = '';
          processFile(chosen);
        }
      });
    }

    if (selectAllBtn) selectAllBtn.addEventListener('click', selectAll);
    if (clearBtn) clearBtn.addEventListener('click', deselectAll);
    if (changeFileBtn) changeFileBtn.addEventListener('click', resetTool);
    if (downloadBtn) downloadBtn.addEventListener('click', downloadImages);
    if (formatSelect) formatSelect.addEventListener('change', updateSelectionUI);

    if (downloadAgainBtn) {
      downloadAgainBtn.addEventListener('click', function () {
        if (!lastDownloadUrl || !lastDownloadName) return;
        var a = document.createElement('a');
        a.href = lastDownloadUrl;
        a.download = lastDownloadName;
        a.rel = 'noopener';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
      });
    }

    if (backToEditorBtn) {
      backToEditorBtn.addEventListener('click', function () {
        if (pdfDoc) {
          setView('editorArea');
          updateSelectionUI();
        } else {
          resetTool();
        }
      });
    }

    if (resetBtn) resetBtn.addEventListener('click', resetTool);

    window.addEventListener('beforeunload', function () {
      destroyPdfDoc();
      revokeLastDownload();
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();