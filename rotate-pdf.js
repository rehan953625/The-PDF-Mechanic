/* Rotate PDF Engine — The PDF Mechanic (100% Client-Side) */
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
  const rotateAllLeftBtn = document.getElementById('rotateAllLeftBtn');
  const rotateAllRightBtn = document.getElementById('rotateAllRightBtn');
  const resetRotationsBtn = document.getElementById('resetRotationsBtn');
  const changeFileBtn = document.getElementById('changeFileBtn');
  const saveBtn = document.getElementById('saveBtn');
  const downloadLink = document.getElementById('downloadLink');
  const resultSummary = document.getElementById('resultSummary');
  const backToEditorBtn = document.getElementById('backToEditorBtn');
  const startOverBtn = document.getElementById('startOverBtn');

  const SAVE_BTN_DEFAULT_HTML = '<i class="fa-solid fa-download" aria-hidden="true"></i> Apply &amp; Download';

  // State
  let pdfDoc = null;
  let pdfBytes = null;
  let originalBaseName = 'document';
  let deltaDegrees = [];
  let currentBlobUrl = null;
  let renderSessionId = 0;

  function normalizeAngle(deg) {
    return ((deg % 360) + 360) % 360;
  }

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
      try {
        URL.revokeObjectURL(currentBlobUrl);
      } catch (e) {}
      currentBlobUrl = null;
    }
  }

  function clearCanvases() {
    if (!pagesGrid) return;
    const canvases = pagesGrid.querySelectorAll('canvas');
    canvases.forEach(function (c) {
      c.width = 0;
      c.height = 0;
    });
    pagesGrid.innerHTML = '';
  }

  function restoreSaveButton() {
    if (!saveBtn) return;
    saveBtn.disabled = false;
    saveBtn.innerHTML = SAVE_BTN_DEFAULT_HTML;
  }

  function updateSummary() {
    if (!fileSummary) return;
    const total = deltaDegrees.length;
    const modified = deltaDegrees.filter(function (d) {
      return normalizeAngle(d) !== 0;
    }).length;
    const pageLabel = total === 1 ? '1 page' : total + ' pages';
    const modLabel = modified === 0
      ? 'No changes yet'
      : modified === 1
        ? '1 page rotated'
        : modified + ' pages rotated';
    fileSummary.textContent = originalBaseName + '.pdf \u00b7 ' + pageLabel + ' \u00b7 ' + modLabel;
    if (resetRotationsBtn) {
      resetRotationsBtn.disabled = modified === 0;
    }
  }

  function updatePageVisual(index) {
    const pageNum = index + 1;
    const stage = document.getElementById('rot-canvas-wrap-' + pageNum);
    const badge = document.getElementById('rot-badge-' + pageNum);
    const card = document.getElementById('rot-card-' + pageNum);
    const deg = deltaDegrees[index];
    const norm = normalizeAngle(deg);

    if (stage) {
      stage.style.transform = 'rotate(' + deg + 'deg)';
    }
    if (badge) {
      if (norm === 0) {
        badge.textContent = '';
        badge.classList.add('hidden');
      } else {
        badge.textContent = '+' + norm + '\u00b0';
        badge.classList.remove('hidden');
      }
    }
    if (card) {
      card.classList.toggle('is-rotated', norm !== 0);
    }
  }

  function rotatePage(index, step) {
    if (index < 0 || index >= deltaDegrees.length) return;
    deltaDegrees[index] += step;
    updatePageVisual(index);
    updateSummary();
  }

  function rotateAll(step) {
    for (let i = 0; i < deltaDegrees.length; i++) {
      deltaDegrees[i] += step;
      updatePageVisual(i);
    }
    updateSummary();
  }

  function resetAllRotations() {
    for (let i = 0; i < deltaDegrees.length; i++) {
      deltaDegrees[i] = 0;
      updatePageVisual(i);
    }
    updateSummary();
  }

  function resetTool() {
    renderSessionId++;
    if (pdfDoc) {
      try {
        pdfDoc.destroy();
      } catch (e) {}
      pdfDoc = null;
    }
    pdfBytes = null;
    deltaDegrees = [];
    originalBaseName = 'document';
    revokeBlobUrl();
    clearCanvases();
    restoreSaveButton();
    hideFileError();

    if (fileInput) fileInput.value = '';
    if (uploadArea) uploadArea.classList.remove('hidden');
    if (loadingArea) loadingArea.classList.add('hidden');
    if (editorArea) editorArea.classList.add('hidden');
    if (resultArea) resultArea.classList.add('hidden');
  }

  async function renderGrid(sessionId) {
    clearCanvases();
    const total = pdfDoc.numPages;

    for (let i = 1; i <= total; i++) {
      if (sessionId !== renderSessionId) return;

      if (loadingText) {
        loadingText.textContent = 'Rendering page ' + i + ' of ' + total + '...';
      }

      const card = document.createElement('div');
      card.className = 'rot-card';
      card.id = 'rot-card-' + i;

      const header = document.createElement('div');
      header.className = 'rot-card-head';

      const numLabel = document.createElement('span');
      numLabel.className = 'rot-page-num';
      numLabel.textContent = 'Page ' + i;

      const badge = document.createElement('span');
      badge.className = 'rot-badge hidden';
      badge.id = 'rot-badge-' + i;
      badge.setAttribute('aria-live', 'polite');

      header.appendChild(numLabel);
      header.appendChild(badge);

      const stage = document.createElement('div');
      stage.className = 'rot-stage';

      const canvasWrap = document.createElement('div');
      canvasWrap.className = 'rot-canvas-wrap';
      canvasWrap.id = 'rot-canvas-wrap-' + i;

      const canvas = document.createElement('canvas');
      canvas.className = 'rot-canvas';
      const context = canvas.getContext('2d', { alpha: false });

      const page = await pdfDoc.getPage(i);
      if (sessionId !== renderSessionId) return;

      const baseVp = page.getViewport({ scale: 1 });
      const maxDim = Math.max(baseVp.width, baseVp.height) || 600;
      const targetScale = Math.min(0.45, 280 / maxDim);
      const viewport = page.getViewport({ scale: Math.max(targetScale, 0.15) });

      canvas.width = Math.max(1, Math.round(viewport.width));
      canvas.height = Math.max(1, Math.round(viewport.height));

      context.fillStyle = '#ffffff';
      context.fillRect(0, 0, canvas.width, canvas.height);

      await page.render({ canvasContext: context, viewport: viewport }).promise;
      if (sessionId !== renderSessionId) {
        canvas.width = 0;
        canvas.height = 0;
        return;
      }

      canvasWrap.appendChild(canvas);
      stage.appendChild(canvasWrap);

      const controls = document.createElement('div');
      controls.className = 'rot-card-actions';

      const btnLeft = document.createElement('button');
      btnLeft.type = 'button';
      btnLeft.className = 'rot-icon-btn';
      btnLeft.title = 'Rotate page ' + i + ' left 90\u00b0';
      btnLeft.setAttribute('aria-label', 'Rotate page ' + i + ' left 90 degrees');
      btnLeft.innerHTML = '<i class="fa-solid fa-rotate-left" aria-hidden="true"></i>';
      btnLeft.addEventListener('click', (function (idx) {
        return function () { rotatePage(idx, -90); };
      })(i - 1));

      const btnFlip = document.createElement('button');
      btnFlip.type = 'button';
      btnFlip.className = 'rot-icon-btn rot-icon-btn-text';
      btnFlip.title = 'Flip page ' + i + ' 180\u00b0';
      btnFlip.setAttribute('aria-label', 'Flip page ' + i + ' 180 degrees');
      btnFlip.textContent = '180\u00b0';
      btnFlip.addEventListener('click', (function (idx) {
        return function () { rotatePage(idx, 180); };
      })(i - 1));

      const btnRight = document.createElement('button');
      btnRight.type = 'button';
      btnRight.className = 'rot-icon-btn';
      btnRight.title = 'Rotate page ' + i + ' right 90\u00b0';
      btnRight.setAttribute('aria-label', 'Rotate page ' + i + ' right 90 degrees');
      btnRight.innerHTML = '<i class="fa-solid fa-rotate-right" aria-hidden="true"></i>';
      btnRight.addEventListener('click', (function (idx) {
        return function () { rotatePage(idx, 90); };
      })(i - 1));

      controls.appendChild(btnLeft);
      controls.appendChild(btnFlip);
      controls.appendChild(btnRight);

      card.appendChild(header);
      card.appendChild(stage);
      card.appendChild(controls);
      pagesGrid.appendChild(card);

      // Yield briefly every 8 pages so UI stays responsive on large PDFs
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
    restoreSaveButton();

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

      const loadingTask = window.pdfjsLib.getDocument({ data: new Uint8Array(buffer.slice(0)) });
      pdfDoc = await loadingTask.promise;
      if (sessionId !== renderSessionId) return;

      deltaDegrees = new Array(pdfDoc.numPages).fill(0);
      updateSummary();

      await renderGrid(sessionId);
      if (sessionId !== renderSessionId) return;

      loadingArea.classList.add('hidden');
      editorArea.classList.remove('hidden');
    } catch (err) {
      if (sessionId !== renderSessionId) return;
      console.error('Rotate PDF load error:', err);
      resetTool();
      const msg = (err && (err.name === 'PasswordException' || /password|encrypted/i.test(err.message || '')))
        ? 'This PDF is password-protected. Please unlock it first using our <a href="unlock-pdf.html" class="underline font-semibold">Unlock PDF tool</a>, then upload it here.'
        : null;
      if (msg) {
        showFileError('', msg);
      } else {
        showFileError('Could not read this PDF file. It may be corrupted or use an unsupported structure.');
      }
    }
  }

  async function savePDF() {
    if (!pdfBytes || typeof window.PDFLib === 'undefined') return;
    hideFileError();

    saveBtn.disabled = true;
    saveBtn.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin" aria-hidden="true"></i> Saving PDF...';

    try {
      const { PDFDocument, degrees } = window.PDFLib;
      const pdfDocNew = await PDFDocument.load(pdfBytes.slice(0));
      const pages = pdfDocNew.getPages();
      let rotatedCount = 0;

      for (let i = 0; i < pages.length; i++) {
        const delta = normalizeAngle(deltaDegrees[i] || 0);
        if (delta !== 0) {
          const currentAngle = normalizeAngle((pages[i].getRotation() && pages[i].getRotation().angle) || 0);
          const finalAngle = normalizeAngle(currentAngle + delta);
          pages[i].setRotation(degrees(finalAngle));
          rotatedCount++;
        }
      }

      const outBytes = await pdfDocNew.save();
      const blob = new Blob([outBytes], { type: 'application/pdf' });
      const outName = originalBaseName + '-rotated.pdf';

      revokeBlobUrl();
      currentBlobUrl = URL.createObjectURL(blob);

      if (downloadLink) {
        downloadLink.href = currentBlobUrl;
        downloadLink.download = outName;
      }

      if (resultSummary) {
        const total = pages.length;
        resultSummary.textContent = rotatedCount === 0
          ? 'Saved ' + outName + ' (' + total + ' page' + (total === 1 ? '' : 's') + ', original orientation preserved).'
          : 'Permanently rotated ' + rotatedCount + ' of ' + total + ' page' + (total === 1 ? '' : 's') + ' in ' + outName + '.';
      }

      editorArea.classList.add('hidden');
      resultArea.classList.remove('hidden');

      // Auto-trigger download once
      if (downloadLink) {
        downloadLink.click();
      }
    } catch (err) {
      console.error('Rotate PDF save error:', err);
      const isEnc = err && /encrypted|password/i.test(err.message || '');
      if (isEnc) {
        showFileError('', 'This PDF has owner encryption that blocks saving. Unlock it first with our <a href="unlock-pdf.html" class="underline font-semibold">Unlock PDF tool</a>.');
      } else {
        showFileError('Could not save the rotated PDF. Please try again.');
      }
    } finally {
      restoreSaveButton();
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

  if (rotateAllLeftBtn) {
    rotateAllLeftBtn.addEventListener('click', function () { rotateAll(-90); });
  }
  if (rotateAllRightBtn) {
    rotateAllRightBtn.addEventListener('click', function () { rotateAll(90); });
  }
  if (resetRotationsBtn) {
    resetRotationsBtn.addEventListener('click', resetAllRotations);
  }
  if (changeFileBtn) {
    changeFileBtn.addEventListener('click', resetTool);
  }
  if (saveBtn) {
    saveBtn.addEventListener('click', savePDF);
  }
  if (backToEditorBtn) {
    backToEditorBtn.addEventListener('click', function () {
      resultArea.classList.add('hidden');
      editorArea.classList.remove('hidden');
    });
  }
  if (startOverBtn) {
    startOverBtn.addEventListener('click', resetTool);
  }

  window.addEventListener('pagehide', revokeBlobUrl);
})();