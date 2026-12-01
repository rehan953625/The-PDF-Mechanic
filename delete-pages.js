(function () {
  'use strict';

  var PDFJS_WORKER_SRC = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';

  // --- DOM References ---
  var fileInput = document.getElementById('fileInput');
  var uploadArea = document.getElementById('uploadArea');
  var loadingDiv = document.getElementById('loading');
  var editorArea = document.getElementById('editorArea');
  var downloadArea = document.getElementById('downloadArea');
  var pagesContainer = document.getElementById('pagesContainer');
  var processBtn = document.getElementById('processBtn');
  var selectionCount = document.getElementById('selectionCount');
  var fileNameEl = document.getElementById('fileName');
  var downloadBtn = document.getElementById('downloadBtn');
  var resultSummary = document.getElementById('resultSummary');
  var fileErrorBox = document.getElementById('fileError');
  var fileErrorText = document.getElementById('fileErrorText');

  // --- State ---
  var currentFile = null;
  var pdfDoc = null;
  var totalPages = 0;
  var pagesToDelete = new Set();
  var latestObjectUrl = null;
  var loadSession = 0;

  // --- Helpers ---
  function showFileError(message) {
    if (!fileErrorBox || !fileErrorText) return;
    fileErrorText.textContent = message;
    fileErrorBox.classList.remove('hidden');
  }

  function hideFileError() {
    if (fileErrorBox) fileErrorBox.classList.add('hidden');
  }

  function revokeDownloadUrl() {
    if (latestObjectUrl) {
      try { URL.revokeObjectURL(latestObjectUrl); } catch (e) {}
      latestObjectUrl = null;
    }
  }

  function isPdfFile(file) {
    if (!file) return false;
    var mime = (file.type || '').toLowerCase();
    var name = (file.name || '').toLowerCase();
    return mime === 'application/pdf' || name.endsWith('.pdf');
  }

  function updateCount() {
    var count = pagesToDelete.size;
    if (selectionCount) {
      selectionCount.textContent = count + ' of ' + totalPages + ' page' + (totalPages !== 1 ? 's' : '') + ' marked';
    }
    if (!processBtn) return;
    processBtn.disabled = count === 0;
    if (count === 0) {
      processBtn.innerHTML = '<i class="fa-solid fa-trash-can" aria-hidden="true"></i> Select Pages to Remove';
    } else {
      processBtn.innerHTML = '<i class="fa-solid fa-trash-can" aria-hidden="true"></i> Remove ' + count + ' Page' + (count !== 1 ? 's' : '');
    }
  }

  function applyCardState(element, isSelected) {
    var overlay = element.querySelector('.overlay-state');
    var border = element.querySelector('.selection-border');
    element.setAttribute('aria-pressed', isSelected ? 'true' : 'false');
    if (isSelected) {
      element.classList.add('is-deleted');
      if (border) border.classList.remove('hidden');
      if (overlay) {
        overlay.classList.remove('hidden');
        overlay.classList.add('flex');
      }
    } else {
      element.classList.remove('is-deleted');
      if (border) border.classList.add('hidden');
      if (overlay) {
        overlay.classList.add('hidden');
        overlay.classList.remove('flex');
      }
    }
  }

  function togglePage(index, element) {
    hideFileError();
    if (pagesToDelete.has(index)) {
      pagesToDelete.delete(index);
      applyCardState(element, false);
    } else {
      pagesToDelete.add(index);
      applyCardState(element, true);
    }
    updateCount();
  }

  function selectPattern(mode) {
    hideFileError();
    if (!pagesContainer) return;
    var cards = pagesContainer.querySelectorAll('.page-thumb-card');
    pagesToDelete.clear();
    cards.forEach(function (card) {
      var idx = parseInt(card.getAttribute('data-page'), 10);
      var pageNum = idx + 1;
      var mark = false;
      if (mode === 'even' && pageNum % 2 === 0) mark = true;
      else if (mode === 'odd' && pageNum % 2 === 1) mark = true;
      if (mark) pagesToDelete.add(idx);
      applyCardState(card, mark);
    });
    updateCount();
  }

  function handleFileSelect(event) {
    var file = event && event.target && event.target.files ? event.target.files[0] : null;
    if (file) loadPdfFile(file);
  }

  function handleDrop(event) {
    event.preventDefault();
    if (uploadArea) uploadArea.classList.remove('drag-active');
    var file = event && event.dataTransfer && event.dataTransfer.files ? event.dataTransfer.files[0] : null;
    if (file) loadPdfFile(file);
  }

  async function loadPdfFile(file) {
    hideFileError();
    revokeDownloadUrl();

    if (!isPdfFile(file)) {
      showFileError('"' + (file && file.name ? file.name : 'Selected file') + '" doesn\'t look like a PDF file. Please choose a .pdf file.');
      return;
    }
    if (typeof PDFLib === 'undefined' || typeof pdfjsLib === 'undefined') {
      showFileError('PDF libraries are still loading or unavailable offline. Please wait a moment and try again.');
      return;
    }
    if (pdfjsLib.GlobalWorkerOptions && !pdfjsLib.GlobalWorkerOptions.workerSrc) {
      pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_SRC;
    }

    var mySession = ++loadSession;
    currentFile = file;
    pdfDoc = null;
    totalPages = 0;
    pagesToDelete.clear();

    if (fileNameEl) fileNameEl.textContent = file.name;
    if (uploadArea) uploadArea.classList.add('hidden');
    if (editorArea) editorArea.classList.add('hidden');
    if (downloadArea) downloadArea.classList.add('hidden');
    if (loadingDiv) loadingDiv.classList.remove('hidden');

    try {
      var rawBytes = new Uint8Array(await file.arrayBuffer());
      if (mySession !== loadSession) return;

      // Load separate copies so PDF.js worker transfer never detaches pdf-lib's buffer
      pdfDoc = await PDFLib.PDFDocument.load(rawBytes.slice());
      var pdf = await pdfjsLib.getDocument({ data: rawBytes.slice() }).promise;
      if (mySession !== loadSession) return;

      totalPages = pdf.numPages;
      if (pagesContainer) pagesContainer.innerHTML = '';
      updateCount();

      for (var i = 1; i <= pdf.numPages; i++) {
        if (mySession !== loadSession) return;
        var page = await pdf.getPage(i);
        var viewport = page.getViewport({ scale: 0.45 });

        var canvas = document.createElement('canvas');
        var context = canvas.getContext('2d');
        canvas.height = viewport.height;
        canvas.width = viewport.width;

        await page.render({ canvasContext: context, viewport: viewport }).promise;
        if (typeof page.cleanup === 'function') page.cleanup();

        var card = document.createElement('div');
        card.className = 'page-thumb-card relative group cursor-pointer rounded-xl overflow-hidden transition';
        card.setAttribute('data-page', String(i - 1));
        card.setAttribute('role', 'button');
        card.setAttribute('tabindex', '0');
        card.setAttribute('aria-pressed', 'false');
        card.setAttribute('aria-label', 'Toggle deletion for page ' + i);

        var img = document.createElement('img');
        img.src = canvas.toDataURL('image/jpeg', 0.82);
        img.alt = 'Page ' + i + ' thumbnail';
        img.className = 'w-full h-auto block';

        var overlay = document.createElement('div');
        overlay.className = 'overlay-state hidden absolute inset-0 items-center justify-center';
        overlay.innerHTML = '<i class="fa-solid fa-trash-can text-red-600 text-2xl" aria-hidden="true"></i>';

        var badge = document.createElement('div');
        badge.className = 'page-num-badge';
        badge.textContent = 'Page ' + i;

        var selBorder = document.createElement('div');
        selBorder.className = 'selection-border hidden absolute inset-0 pointer-events-none';

        card.appendChild(img);
        card.appendChild(overlay);
        card.appendChild(badge);
        card.appendChild(selBorder);

        (function (pageIdx, cardEl) {
          cardEl.addEventListener('click', function () {
            togglePage(pageIdx, cardEl);
          });
          cardEl.addEventListener('keydown', function (ev) {
            if (ev.key === 'Enter' || ev.key === ' ') {
              ev.preventDefault();
              togglePage(pageIdx, cardEl);
            }
          });
        })(i - 1, card);

        if (pagesContainer) pagesContainer.appendChild(card);
      }

      if (loadingDiv) loadingDiv.classList.add('hidden');
      if (editorArea) editorArea.classList.remove('hidden');
    } catch (err) {
      if (mySession !== loadSession) return;
      console.error(err);
      currentFile = null;
      pdfDoc = null;
      totalPages = 0;
      if (loadingDiv) loadingDiv.classList.add('hidden');
      if (uploadArea) uploadArea.classList.remove('hidden');
      showFileError('Could not open this PDF. It may be corrupted or password-protected — try Unlock PDF first.');
    }
  }

  async function processDelete() {
    if (!pdfDoc || pagesToDelete.size === 0) return;
    hideFileError();

    var pageCount = pdfDoc.getPageCount();
    var keepIndices = [];
    for (var i = 0; i < pageCount; i++) {
      if (!pagesToDelete.has(i)) keepIndices.push(i);
    }

    if (keepIndices.length === 0) {
      showFileError('You cannot delete every page in the PDF — leave at least 1 page unselected.');
      return;
    }

    if (processBtn) {
      processBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin" aria-hidden="true"></i> Removing Pages...';
      processBtn.disabled = true;
    }

    try {
      var newDoc = await PDFLib.PDFDocument.create();
      var copiedPages = await newDoc.copyPages(pdfDoc, keepIndices);
      copiedPages.forEach(function (pg) { newDoc.addPage(pg); });

      var pdfBytes = await newDoc.save();
      var blob = new Blob([pdfBytes], { type: 'application/pdf' });

      revokeDownloadUrl();
      latestObjectUrl = URL.createObjectURL(blob);

      if (downloadBtn) {
        downloadBtn.href = latestObjectUrl;
        var originalName = currentFile ? currentFile.name.replace(/\.[^/.]+$/, '') : 'document';
        downloadBtn.download = originalName + '-cleaned-thepdfmechanic.pdf';
      }
      if (resultSummary) {
        resultSummary.textContent = 'Removed ' + pagesToDelete.size + ' page' + (pagesToDelete.size !== 1 ? 's' : '') + ' — ' + keepIndices.length + ' page' + (keepIndices.length !== 1 ? 's' : '') + ' kept.';
      }

      if (editorArea) editorArea.classList.add('hidden');
      if (downloadArea) downloadArea.classList.remove('hidden');
    } catch (err) {
      console.error(err);
      showFileError('An error occurred while removing pages. Please try again with an unlocked PDF.');
    } finally {
      updateCount();
    }
  }

  function resetTool() {
    loadSession++;
    revokeDownloadUrl();
    currentFile = null;
    pdfDoc = null;
    totalPages = 0;
    pagesToDelete.clear();
    hideFileError();
    if (fileInput) fileInput.value = '';
    if (pagesContainer) pagesContainer.innerHTML = '';
    if (loadingDiv) loadingDiv.classList.add('hidden');
    if (editorArea) editorArea.classList.add('hidden');
    if (downloadArea) downloadArea.classList.add('hidden');
    if (uploadArea) uploadArea.classList.remove('hidden');
    updateCount();
  }

  if (fileInput) fileInput.addEventListener('change', handleFileSelect);
  if (processBtn) processBtn.addEventListener('click', processDelete);

  // Expose handlers for HTML controls
  window.handleFileSelect = handleFileSelect;
  window.handleDrop = handleDrop;
  window.loadPdfFile = loadPdfFile;
  window.selectPattern = selectPattern;
  window.processDelete = processDelete;
  window.resetTool = resetTool;
  window.showFileError = showFileError;
  window.hideFileError = hideFileError;
})();