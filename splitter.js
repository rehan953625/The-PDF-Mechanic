/* Split PDF & Extract Pages Engine — The PDF Mechanic (100% Client-Side) */
(function () {
  'use strict';

  const PDFJS_WORKER_URL = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';

  // DOM references
  const uploadArea = document.getElementById('uploadArea');
  const dropZone = document.getElementById('dropZone');
  const fileInput = document.getElementById('fileInput');
  const loadingArea = document.getElementById('loadingArea');
  const loadingText = document.getElementById('loadingText');
  const editorArea = document.getElementById('editorArea');
  const resultArea = document.getElementById('resultArea');
  const fileError = document.getElementById('fileError');
  const fileErrorText = document.getElementById('fileErrorText');
  const fileSummary = document.getElementById('fileSummary');
  const pagesGrid = document.getElementById('pagesGrid');
  const selectAllBtn = document.getElementById('selectAllBtn');
  const clearSelectionBtn = document.getElementById('clearSelectionBtn');
  const invertSelectionBtn = document.getElementById('invertSelectionBtn');
  const changeFileBtn = document.getElementById('changeFileBtn');
  const rangeInput = document.getElementById('rangeInput');
  const applyRangeBtn = document.getElementById('applyRangeBtn');
  const splitModeSelect = document.getElementById('splitModeSelect');
  const selectedCountEl = document.getElementById('selectedCount');
  const totalCountEl = document.getElementById('totalCount');
  const extractBtn = document.getElementById('extractBtn');
  const downloadLink = document.getElementById('downloadLink');
  const downloadBtnLabel = document.getElementById('downloadBtnLabel');
  const resultSummary = document.getElementById('resultSummary');
  const backToEditorBtn = document.getElementById('backToEditorBtn');
  const startOverBtn = document.getElementById('startOverBtn');

  const EXTRACT_BTN_DEFAULT_HTML = '<i class="fa-solid fa-scissors" aria-hidden="true"></i> Extract Selected Pages';

  // State
  let pdfDoc = null;
  let pdfBytes = null;
  let originalBaseName = 'document';
  let totalPages = 0;
  let selectedPages = new Set();
  let currentBlobUrl = null;
  let renderSessionId = 0;

  function sanitizeBaseName(filename) {
    const clean = (filename || 'document').replace(/\.pdf$/i, '').replace(/[^\w\-.\s()]/g, '').trim();
    return clean || 'document';
  }

  function hasPdfHeader(buffer) {
    const len = Math.min(buffer.byteLength, 1024);
    const bytes = new Uint8Array(buffer, 0, len);
    for (let i = 0; i <= len - 5; i++) {
      if (
        bytes[i] === 0x25 && // %
        bytes[i + 1] === 0x50 && // P
        bytes[i + 2] === 0x44 && // D
        bytes[i + 3] === 0x46 && // F
        bytes[i + 4] === 0x2d    // -
      ) {
        return true;
      }
    }
    return false;
  }

  function showFileError(message, htmlContent) {
    if (!fileError || !fileErrorText) return;
    if (htmlContent) {
      fileErrorText.innerHTML = htmlContent;
    } else {
      fileErrorText.textContent = message;
    }
    fileError.classList.remove('hidden');
  }

  function hideFileError() {
    if (fileError) fileError.classList.add('hidden');
  }

  function revokeBlobUrl() {
    if (currentBlobUrl) {
      try { URL.revokeObjectURL(currentBlobUrl); } catch (e) {}
      currentBlobUrl = null;
    }
  }

  function clearCanvases() {
    if (!pagesGrid) return;
    pagesGrid.querySelectorAll('canvas').forEach(function (c) {
      c.width = 0;
      c.height = 0;
    });
    pagesGrid.innerHTML = '';
  }

  function restoreExtractButton() {
    if (!extractBtn) return;
    extractBtn.innerHTML = EXTRACT_BTN_DEFAULT_HTML;
    extractBtn.disabled = selectedPages.size === 0;
  }

  function updateCount() {
    const count = selectedPages.size;
    if (selectedCountEl) selectedCountEl.textContent = String(count);
    if (totalCountEl) totalCountEl.textContent = String(totalPages);
    if (extractBtn) extractBtn.disabled = count === 0;
    if (clearSelectionBtn) clearSelectionBtn.disabled = count === 0;
    if (fileSummary) {
      const pLabel = totalPages === 1 ? '1 page' : totalPages + ' pages';
      fileSummary.textContent = originalBaseName + '.pdf \u00b7 ' + pLabel;
    }
  }

  function setPageSelected(pageNum, isSelected) {
    const idx = pageNum - 1;
    const card = document.getElementById('sp-page-' + pageNum);
    if (isSelected) {
      selectedPages.add(idx);
    } else {
      selectedPages.delete(idx);
    }
    if (card) {
      card.classList.toggle('is-selected', isSelected);
      card.setAttribute('aria-pressed', isSelected ? 'true' : 'false');
      card.setAttribute('aria-label', 'Page ' + pageNum + (isSelected ? ', selected' : ', not selected'));
    }
  }

  function togglePage(pageNum) {
    const idx = pageNum - 1;
    setPageSelected(pageNum, !selectedPages.has(idx));
    updateCount();
  }

  function selectAll() {
    for (let i = 1; i <= totalPages; i++) {
      setPageSelected(i, true);
    }
    updateCount();
  }

  function clearSelection() {
    const snapshot = Array.from(selectedPages);
    snapshot.forEach(function (idx) {
      setPageSelected(idx + 1, false);
    });
    updateCount();
  }

  function invertSelection() {
    for (let i = 1; i <= totalPages; i++) {
      setPageSelected(i, !selectedPages.has(i - 1));
    }
    updateCount();
  }

  function parsePageRanges(raw, maxPage) {
    const trimmed = (raw || '').trim();
    if (!trimmed) return { error: 'Enter page numbers or ranges, e.g. 1-3, 5, 8-10.' };

    const parts = trimmed.split(',');
    const result = new Set();

    for (let i = 0; i < parts.length; i++) {
      const token = parts[i].trim();
      if (!token) continue;

      if (/^\d+$/.test(token)) {
        const num = parseInt(token, 10);
        if (num < 1 || num > maxPage) {
          return { error: 'Page ' + num + ' is out of range (this PDF has ' + maxPage + ' pages).' };
        }
        result.add(num - 1);
      } else if (/^\d+\s*-\s*\d+$/.test(token)) {
        const bounds = token.split('-').map(function (n) { return parseInt(n.trim(), 10); });
        const start = bounds[0];
        const end = bounds[1];
        if (start < 1 || end < 1 || start > maxPage || end > maxPage || start > end) {
          return { error: 'Invalid range "' + token + '". Use ascending pages between 1 and ' + maxPage + '.' };
        }
        for (let p = start; p <= end; p++) {
          result.add(p - 1);
        }
      } else {
        return { error: 'Could not understand "' + token + '". Use numbers and hyphens like 1-3, 5, 8-10.' };
      }
    }

    if (result.size === 0) {
      return { error: 'No valid pages found in that range.' };
    }
    return { indices: result };
  }

  function applyRangeSelection() {
    if (!rangeInput || totalPages === 0) return;
    hideFileError();
    const parsed = parsePageRanges(rangeInput.value, totalPages);
    if (parsed.error) {
      showFileError(parsed.error);
      return;
    }
    for (let i = 1; i <= totalPages; i++) {
      setPageSelected(i, parsed.indices.has(i - 1));
    }
    updateCount();
  }

  function resetTool() {
    renderSessionId++;
    if (pdfDoc) {
      try { pdfDoc.destroy(); } catch (e) {}
      pdfDoc = null;
    }
    pdfBytes = null;
    totalPages = 0;
    originalBaseName = 'document';
    selectedPages.clear();
    revokeBlobUrl();
    clearCanvases();
    hideFileError();

    if (fileInput) fileInput.value = '';
    if (rangeInput) rangeInput.value = '';
    if (splitModeSelect) splitModeSelect.value = 'merge';
    updateCount();
    restoreExtractButton();

    if (uploadArea) uploadArea.classList.remove('hidden');
    if (loadingArea) loadingArea.classList.add('hidden');
    if (editorArea) editorArea.classList.add('hidden');
    if (resultArea) resultArea.classList.add('hidden');
  }

  async function renderGrid(sessionId) {
    clearCanvases();
    selectedPages.clear();
    updateCount();

    for (let i = 1; i <= totalPages; i++) {
      if (sessionId !== renderSessionId) return;

      if (loadingText) {
        loadingText.textContent = 'Rendering page ' + i + ' of ' + totalPages + '...';
      }

      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'sp-card';
      card.id = 'sp-page-' + i;
      card.setAttribute('aria-pressed', 'false');
      card.setAttribute('aria-label', 'Page ' + i + ', not selected');
      card.addEventListener('click', (function (pNum) {
        return function () { togglePage(pNum); };
      })(i));

      const stage = document.createElement('div');
      stage.className = 'sp-stage';

      const canvas = document.createElement('canvas');
      canvas.className = 'sp-canvas';
      const ctx = canvas.getContext('2d', { alpha: false });

      const page = await pdfDoc.getPage(i);
      if (sessionId !== renderSessionId) return;

      const baseVp = page.getViewport({ scale: 1 });
      const maxDim = Math.max(baseVp.width, baseVp.height) || 600;
      const targetScale = Math.min(0.42, 280 / maxDim);
      const viewport = page.getViewport({ scale: Math.max(targetScale, 0.15) });

      canvas.width = Math.max(1, Math.round(viewport.width));
      canvas.height = Math.max(1, Math.round(viewport.height));

      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      await page.render({ canvasContext: ctx, viewport: viewport }).promise;
      if (sessionId !== renderSessionId) {
        canvas.width = 0;
        canvas.height = 0;
        return;
      }

      const checkOverlay = document.createElement('div');
      checkOverlay.className = 'sp-check-overlay';
      checkOverlay.innerHTML = '<span class="sp-check-circle"><i class="fa-solid fa-check" aria-hidden="true"></i></span>';

      stage.appendChild(canvas);
      stage.appendChild(checkOverlay);

      const label = document.createElement('div');
      label.className = 'sp-page-label';
      label.textContent = 'Page ' + i;

      card.appendChild(stage);
      card.appendChild(label);
      pagesGrid.appendChild(card);

      if (i % 8 === 0) {
        await new Promise(function (resolve) { setTimeout(resolve, 0); });
      }
    }
  }

  async function processFile(file) {
    if (!file) return;
    hideFileError();

    const nameLower = (file.name || '').toLowerCase();
    const isPdfType = file.type === 'application/pdf' || file.type === 'application/x-pdf' || nameLower.endsWith('.pdf');
    if (!isPdfType) {
      showFileError('"' + file.name + '" is not a PDF file. Please select a valid .pdf document.');
      return;
    }
    if (file.size === 0) {
      showFileError('"' + file.name + '" is empty (0 bytes). Please choose a valid PDF file.');
      return;
    }

    if (typeof window.pdfjsLib === 'undefined' || typeof window.PDFLib === 'undefined') {
      showFileError('PDF engine libraries are still loading. Please wait a second and try again.');
      return;
    }

    window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_URL;

    const sessionId = ++renderSessionId;
    if (pdfDoc) {
      try { pdfDoc.destroy(); } catch (e) {}
      pdfDoc = null;
    }
    revokeBlobUrl();
    restoreExtractButton();

    uploadArea.classList.add('hidden');
    editorArea.classList.add('hidden');
    resultArea.classList.add('hidden');
    loadingArea.classList.remove('hidden');
    if (loadingText) loadingText.textContent = 'Reading PDF document...';

    try {
      const buffer = await file.arrayBuffer();
      if (sessionId !== renderSessionId) return;

      if (!hasPdfHeader(buffer)) {
        resetTool();
        showFileError('"' + file.name + '" does not have a valid PDF header. It may be corrupted or renamed.');
        return;
      }

      pdfBytes = buffer;
      originalBaseName = sanitizeBaseName(file.name);

      // Pass a cloned Uint8Array so pdf.js worker never detaches pdfBytes
      const loadingTask = window.pdfjsLib.getDocument({ data: new Uint8Array(buffer.slice(0)) });
      pdfDoc = await loadingTask.promise;
      if (sessionId !== renderSessionId) return;

      totalPages = pdfDoc.numPages;
      await renderGrid(sessionId);
      if (sessionId !== renderSessionId) return;

      updateCount();
      loadingArea.classList.add('hidden');
      editorArea.classList.remove('hidden');
    } catch (err) {
      if (sessionId !== renderSessionId) return;
      console.error('Split PDF load error:', err);
      resetTool();
      const isPass = err && (err.name === 'PasswordException' || /password|encrypted/i.test(err.message || ''));
      if (isPass) {
        showFileError('', 'This PDF is password-protected. Please unlock it first with our <a href="unlock-pdf.html" class="underline font-semibold">Unlock PDF tool</a>, then split it here.');
      } else {
        showFileError('Could not open this PDF file. It may be corrupted or use an unsupported structure.');
      }
    }
  }

  async function extractPages() {
    if (!pdfBytes || selectedPages.size === 0 || typeof window.PDFLib === 'undefined') return;
    hideFileError();

    const mode = splitModeSelect ? splitModeSelect.value : 'merge';
    const indices = Array.from(selectedPages).sort(function (a, b) { return a - b; });

    extractBtn.disabled = true;
    extractBtn.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin" aria-hidden="true"></i> Extracting...';

    try {
      const { PDFDocument } = window.PDFLib;
      const srcDoc = await PDFDocument.load(pdfBytes.slice(0));

      let blob;
      let outName;
      let summaryText;
      let btnLabel;

      if (mode === 'zip' && indices.length > 1) {
        if (typeof window.JSZip === 'undefined') {
          showFileError('ZIP library is still loading. Please try again in a second or choose single PDF output.');
          return;
        }
        const zip = new window.JSZip();
        const padLen = String(totalPages).length;

        for (let i = 0; i < indices.length; i++) {
          const pageIdx = indices[i];
          const singleDoc = await PDFDocument.create();
          const copied = await singleDoc.copyPages(srcDoc, [pageIdx]);
          singleDoc.addPage(copied[0]);
          const singleBytes = await singleDoc.save();
          const pageStr = String(pageIdx + 1).padStart(Math.max(2, padLen), '0');
          zip.file(originalBaseName + '-page-' + pageStr + '.pdf', singleBytes);
        }

        blob = await zip.generateAsync({ type: 'blob' });
        outName = originalBaseName + '-split-pages.zip';
        summaryText = 'Split ' + indices.length + ' pages into individual PDF files inside ' + outName + '.';
        btnLabel = 'Download ZIP (' + indices.length + ' PDFs)';
      } else {
        const newDoc = await PDFDocument.create();
        const copiedPages = await newDoc.copyPages(srcDoc, indices);
        copiedPages.forEach(function (page) { newDoc.addPage(page); });
        const outBytes = await newDoc.save();

        blob = new Blob([outBytes], { type: 'application/pdf' });
        outName = indices.length === 1
          ? originalBaseName + '-page-' + (indices[0] + 1) + '.pdf'
          : originalBaseName + '-split.pdf';
        summaryText = 'Extracted ' + indices.length + ' of ' + totalPages + ' page' + (totalPages === 1 ? '' : 's') + ' into ' + outName + ' at original quality.';
        btnLabel = 'Download Extracted PDF';
      }

      revokeBlobUrl();
      currentBlobUrl = URL.createObjectURL(blob);

      if (downloadLink) {
        downloadLink.href = currentBlobUrl;
        downloadLink.download = outName;
      }
      if (downloadBtnLabel) {
        downloadBtnLabel.textContent = btnLabel;
      }
      if (resultSummary) {
        resultSummary.textContent = summaryText;
      }

      editorArea.classList.add('hidden');
      resultArea.classList.remove('hidden');

      if (downloadLink) {
        downloadLink.click();
      }
    } catch (err) {
      console.error('Split PDF extract error:', err);
      const isEnc = err && /encrypted|password/i.test(err.message || '');
      if (isEnc) {
        showFileError('', 'This PDF has owner encryption that blocks extraction. Unlock it first with our <a href="unlock-pdf.html" class="underline font-semibold">Unlock PDF tool</a>.');
      } else {
        showFileError('Something went wrong while extracting these pages. Please try again.');
      }
    } finally {
      restoreExtractButton();
    }
  }

  // Event bindings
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
      const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (file) processFile(file);
    });
    fileInput.addEventListener('change', function (e) {
      const file = e.target && e.target.files && e.target.files[0];
      if (file) processFile(file);
    });
  }

  if (selectAllBtn) selectAllBtn.addEventListener('click', selectAll);
  if (clearSelectionBtn) clearSelectionBtn.addEventListener('click', clearSelection);
  if (invertSelectionBtn) invertSelectionBtn.addEventListener('click', invertSelection);
  if (changeFileBtn) changeFileBtn.addEventListener('click', resetTool);
  if (applyRangeBtn) applyRangeBtn.addEventListener('click', applyRangeSelection);
  if (rangeInput) {
    rangeInput.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') {
        e.preventDefault();
        applyRangeSelection();
      }
    });
  }
  if (extractBtn) extractBtn.addEventListener('click', extractPages);
  if (backToEditorBtn) {
    backToEditorBtn.addEventListener('click', function () {
      resultArea.classList.add('hidden');
      editorArea.classList.remove('hidden');
    });
  }
  if (startOverBtn) startOverBtn.addEventListener('click', resetTool);

  window.addEventListener('pagehide', revokeBlobUrl);
})();