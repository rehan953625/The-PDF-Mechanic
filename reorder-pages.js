(function () {
  'use strict';

  var PDFJS_WORKER_SRC = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';

  var currentFile = null;
  var pdfBytes = null;
  var pdfDoc = null;
  var sortable = null;
  var lastBlobUrl = null;
  var loadSession = 0;
  var isSaving = false;

  function $(id) {
    return document.getElementById(id);
  }

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / (1024 * 1024)).toFixed(2) + ' MB';
  }

  function revokeLastBlob() {
    if (lastBlobUrl) {
      try {
        URL.revokeObjectURL(lastBlobUrl);
      } catch (e) {}
      lastBlobUrl = null;
    }
  }

  function destroyPdfDoc() {
    if (pdfDoc) {
      try {
        pdfDoc.destroy();
      } catch (e) {}
      pdfDoc = null;
    }
  }

  function destroySortable() {
    if (sortable) {
      try {
        sortable.destroy();
      } catch (e) {}
      sortable = null;
    }
  }

  function showAlert(message, linkObj) {
    var box = $('toolAlert');
    var txt = $('toolAlertText');
    if (!box || !txt) return;
    txt.textContent = '';
    txt.appendChild(document.createTextNode(message));
    if (linkObj && linkObj.href && linkObj.label) {
      txt.appendChild(document.createTextNode(' '));
      var a = document.createElement('a');
      a.href = linkObj.href;
      a.textContent = linkObj.label;
      a.className = 'underline font-semibold';
      txt.appendChild(a);
    }
    box.classList.remove('hidden');
  }

  function hideAlert() {
    var box = $('toolAlert');
    if (box) box.classList.add('hidden');
  }

  function setView(viewId) {
    var views = ['uploadArea', 'loadingArea', 'editorArea', 'resultArea'];
    for (var i = 0; i < views.length; i++) {
      var el = $(views[i]);
      if (!el) continue;
      if (views[i] === viewId) el.classList.remove('hidden');
      else el.classList.add('hidden');
    }
  }

  function isPdfFile(file) {
    if (!file) return false;
    return file.type === 'application/pdf' || /\.pdf$/i.test(file.name || '');
  }

  function syncPositionBadges() {
    var grid = $('pagesGrid');
    if (!grid) return;
    var cards = Array.from(grid.children);
    var total = cards.length;
    for (var i = 0; i < total; i++) {
      var card = cards[i];
      var posBadge = card.querySelector('.rp-pos-badge');
      if (posBadge) posBadge.textContent = '#' + (i + 1);
      var leftBtn = card.querySelector('.rp-move-left');
      var rightBtn = card.querySelector('.rp-move-right');
      if (leftBtn) leftBtn.disabled = i === 0;
      if (rightBtn) rightBtn.disabled = i === total - 1;
    }
  }

  function moveCard(card, delta) {
    var grid = $('pagesGrid');
    if (!grid || !card) return;
    if (delta < 0 && card.previousElementSibling) {
      grid.insertBefore(card, card.previousElementSibling);
      syncPositionBadges();
    } else if (delta > 0 && card.nextElementSibling) {
      grid.insertBefore(card.nextElementSibling, card);
      syncPositionBadges();
    }
  }

  function reverseOrder() {
    var grid = $('pagesGrid');
    if (!grid) return;
    var cards = Array.from(grid.children).reverse();
    cards.forEach(function (card) { grid.appendChild(card); });
    syncPositionBadges();
  }

  function resetOriginalOrder() {
    var grid = $('pagesGrid');
    if (!grid) return;
    var cards = Array.from(grid.children).sort(function (a, b) {
      return parseInt(a.dataset.originalIndex, 10) - parseInt(b.dataset.originalIndex, 10);
    });
    cards.forEach(function (card) { grid.appendChild(card); });
    syncPositionBadges();
  }

  function initSortable() {
    destroySortable();
    var grid = $('pagesGrid');
    if (!grid || typeof window.Sortable === 'undefined') return;
    sortable = new window.Sortable(grid, {
      animation: 150,
      ghostClass: 'rp-ghost',
      chosenClass: 'rp-chosen',
      filter: 'button',
      preventOnFilter: false,
      delay: 80,
      delayOnTouchOnly: true,
      onEnd: syncPositionBadges
    });
  }

  async function renderPages(session) {
    var grid = $('pagesGrid');
    var loadingText = $('loadingText');
    if (!grid || !pdfDoc) return;
    grid.textContent = '';

    var total = pdfDoc.numPages;
    for (var i = 1; i <= total; i++) {
      if (session !== loadSession || !pdfDoc) return;
      if (loadingText) loadingText.textContent = 'Rendering page ' + i + ' of ' + total + '...';

      var page = await pdfDoc.getPage(i);
      if (session !== loadSession) return;

      var baseVp = page.getViewport({ scale: 1 });
      var thumbScale = Math.min(0.55, 260 / Math.max(baseVp.width, 1));
      var viewport = page.getViewport({ scale: thumbScale });

      var card = document.createElement('div');
      card.className = 'rp-page-card';
      card.dataset.originalIndex = String(i - 1);

      var posBadge = document.createElement('span');
      posBadge.className = 'rp-pos-badge';
      posBadge.textContent = '#' + i;

      var canvasWrap = document.createElement('div');
      canvasWrap.className = 'rp-canvas-wrap';

      var canvas = document.createElement('canvas');
      canvas.className = 'rp-thumb-canvas';
      canvas.width = Math.max(1, Math.floor(viewport.width));
      canvas.height = Math.max(1, Math.floor(viewport.height));

      var ctx = canvas.getContext('2d', { alpha: false });
      if (ctx) {
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        await page.render({ canvasContext: ctx, viewport: viewport }).promise;
      }
      if (page.cleanup) page.cleanup();

      canvasWrap.appendChild(canvas);

      var bar = document.createElement('div');
      bar.className = 'rp-card-bar';

      var leftBtn = document.createElement('button');
      leftBtn.type = 'button';
      leftBtn.className = 'rp-move-btn rp-move-left';
      leftBtn.setAttribute('aria-label', 'Move page left');
      leftBtn.textContent = '‹';

      var origLabel = document.createElement('span');
      origLabel.className = 'rp-orig-label';
      origLabel.textContent = 'Orig ' + i;

      var rightBtn = document.createElement('button');
      rightBtn.type = 'button';
      rightBtn.className = 'rp-move-btn rp-move-right';
      rightBtn.setAttribute('aria-label', 'Move page right');
      rightBtn.textContent = '›';

      (function (cardEl) {
        leftBtn.addEventListener('click', function (e) {
          e.stopPropagation();
          moveCard(cardEl, -1);
        });
        rightBtn.addEventListener('click', function (e) {
          e.stopPropagation();
          moveCard(cardEl, 1);
        });
      })(card);

      bar.appendChild(leftBtn);
      bar.appendChild(origLabel);
      bar.appendChild(rightBtn);

      card.appendChild(posBadge);
      card.appendChild(canvasWrap);
      card.appendChild(bar);
      grid.appendChild(card);
    }

    syncPositionBadges();
    initSortable();
  }

  async function processFile(file) {
    hideAlert();
    if (!file) return;

    if (!isPdfFile(file)) {
      showAlert('"' + file.name + '" does not look like a PDF file. Please choose a .pdf file.');
      return;
    }
    if (file.size === 0) {
      showAlert('"' + file.name + '" is empty (0 bytes). Please choose a valid PDF.');
      return;
    }
    if (typeof window.pdfjsLib === 'undefined') {
      showAlert('PDF viewer library failed to load. Please check your connection and refresh the page.');
      return;
    }

    window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_SRC;

    var session = ++loadSession;
    destroyPdfDoc();
    destroySortable();
    revokeLastBlob();

    if ($('loadingText')) $('loadingText').textContent = 'Reading PDF document...';
    setView('loadingArea');

    try {
      var buffer = await file.arrayBuffer();
      if (session !== loadSession) return;

      pdfBytes = new Uint8Array(buffer.slice(0));
      var loadingTask = window.pdfjsLib.getDocument({ data: buffer.slice(0) });
      pdfDoc = await loadingTask.promise;
      if (session !== loadSession) {
        destroyPdfDoc();
        return;
      }

      currentFile = file;
      $('fileName').textContent = file.name;
      $('pageCountDisplay').textContent = pdfDoc.numPages + (pdfDoc.numPages === 1 ? ' page' : ' pages') + ' · ' + formatBytes(file.size);

      await renderPages(session);
      if (session !== loadSession) return;

      setView('editorArea');
    } catch (err) {
      if (session !== loadSession) return;
      destroyPdfDoc();
      pdfBytes = null;
      currentFile = null;
      setView('uploadArea');

      var errName = err && err.name ? String(err.name) : '';
      var errMsg = err && err.message ? String(err.message) : '';
      if (errName === 'PasswordException' || /password/i.test(errMsg)) {
        showAlert(
          'This PDF is password-protected and cannot be reordered while locked.',
          { href: 'unlock-pdf.html', label: 'Unlock PDF first →' }
        );
      } else {
        showAlert('Could not open this PDF file. It may be corrupted or unsupported.');
      }
    }
  }

  async function saveReorderedPdf() {
    if (!currentFile || !pdfBytes || isSaving) return;
    hideAlert();

    if (typeof window.PDFLib === 'undefined' || !window.PDFLib.PDFDocument) {
      showAlert('PDF builder library failed to load. Please check your connection and refresh the page.');
      return;
    }

    var grid = $('pagesGrid');
    var items = grid ? Array.from(grid.children) : [];
    if (items.length === 0) return;

    isSaving = true;
    var btn = $('saveBtn');
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Saving PDF...';
    }

    try {
      var newOrderIndices = items.map(function (item) {
        return parseInt(item.dataset.originalIndex, 10);
      });

      var PDFDocument = window.PDFLib.PDFDocument;
      var srcDoc = await PDFDocument.load(pdfBytes.slice(0));
      var newDoc = await PDFDocument.create();

      var copiedPages = await newDoc.copyPages(srcDoc, newOrderIndices);
      copiedPages.forEach(function (page) { newDoc.addPage(page); });

      var outputBytes = await newDoc.save();
      var blob = new Blob([outputBytes], { type: 'application/pdf' });

      revokeLastBlob();
      lastBlobUrl = URL.createObjectURL(blob);

      var baseName = (currentFile.name || 'document').replace(/\.pdf$/i, '').trim() || 'document';
      var link = $('downloadBtn');
      link.href = lastBlobUrl;
      link.download = baseName + '-reordered.pdf';

      if ($('statPages')) $('statPages').textContent = String(newOrderIndices.length);
      if ($('statSize')) $('statSize').textContent = formatBytes(blob.size);

      setView('resultArea');
    } catch (err) {
      showAlert('Could not save the reordered PDF. Please try again or unlock the file first if it is encrypted.');
    } finally {
      isSaving = false;
      if (btn) {
        btn.disabled = false;
        btn.textContent = '';
        var icon = document.createElement('i');
        icon.className = 'fa-solid fa-download';
        icon.setAttribute('aria-hidden', 'true');
        btn.appendChild(icon);
        btn.appendChild(document.createTextNode(' Save Reordered PDF'));
      }
    }
  }

  function backToEditor() {
    if (pdfDoc) setView('editorArea');
    else resetTool();
  }

  function resetTool() {
    loadSession++;
    isSaving = false;
    destroySortable();
    destroyPdfDoc();
    revokeLastBlob();
    currentFile = null;
    pdfBytes = null;

    var grid = $('pagesGrid');
    if (grid) grid.textContent = '';
    var fi = $('fileInput');
    if (fi) fi.value = '';

    hideAlert();
    setView('uploadArea');
  }

  function init() {
    var dropZone = $('dropZone');
    var fileInput = $('fileInput');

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
      dropZone.addEventListener('dragleave', function (e) {
        if (!dropZone.contains(e.relatedTarget)) {
          dropZone.classList.remove('drag-active');
        }
      });
      dropZone.addEventListener('drop', function (e) {
        e.preventDefault();
        dropZone.classList.remove('drag-active');
        var file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
        if (file) processFile(file);
      });
      fileInput.addEventListener('change', function (e) {
        var file = e.target && e.target.files && e.target.files[0];
        if (file) {
          fileInput.value = '';
          processFile(file);
        }
      });
    }

    if ($('reverseBtn')) $('reverseBtn').addEventListener('click', reverseOrder);
    if ($('resetOrderBtn')) $('resetOrderBtn').addEventListener('click', resetOriginalOrder);
    if ($('changeFileBtn')) $('changeFileBtn').addEventListener('click', resetTool);
    if ($('saveBtn')) $('saveBtn').addEventListener('click', saveReorderedPdf);
    if ($('editOrderBtn')) $('editOrderBtn').addEventListener('click', backToEditor);
    if ($('reorderAnotherBtn')) $('reorderAnotherBtn').addEventListener('click', resetTool);

    window.addEventListener('beforeunload', function () {
      destroySortable();
      destroyPdfDoc();
      revokeLastBlob();
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();