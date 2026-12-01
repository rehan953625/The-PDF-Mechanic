/* Watermark PDF Engine — The PDF Mechanic (100% Client-Side) */
(function () {
  'use strict';

  const PDFJS_WORKER_URL = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';

  // DOM references
  const uploadArea = document.getElementById('uploadArea');
  const dropZone = document.getElementById('dropZone');
  const fileInput = document.getElementById('fileInput');
  const settingsArea = document.getElementById('settingsArea');
  const downloadArea = document.getElementById('downloadArea');
  const fileError = document.getElementById('fileError');
  const fileErrorText = document.getElementById('fileErrorText');
  const fileNameEl = document.getElementById('fileName');
  const fileMetaEl = document.getElementById('fileMeta');
  const changeFileBtn = document.getElementById('changeFileBtn');
  const tabTextBtn = document.getElementById('tabTextBtn');
  const tabImageBtn = document.getElementById('tabImageBtn');
  const textOptions = document.getElementById('textOptions');
  const imageOptions = document.getElementById('imageOptions');
  const textInput = document.getElementById('textWatermarkInput');
  const colorInput = document.getElementById('colorInput');
  const fontSizeInput = document.getElementById('fontSizeInput');
  const imageInput = document.getElementById('imageWatermarkInput');
  const imageFileHint = document.getElementById('imageFileHint');
  const scaleRange = document.getElementById('scaleRange');
  const scaleVal = document.getElementById('scaleVal');
  const modeSingleBtn = document.getElementById('modeSingleBtn');
  const modeTileBtn = document.getElementById('modeTileBtn');
  const singlePosControls = document.getElementById('singlePosControls');
  const xRange = document.getElementById('xRange');
  const yRange = document.getElementById('yRange');
  const rotationRange = document.getElementById('rotationRange');
  const rotVal = document.getElementById('rotVal');
  const opacityRange = document.getElementById('opacityRange');
  const opaVal = document.getElementById('opaVal');
  const processBtn = document.getElementById('processBtn');
  const previewWrapper = document.getElementById('previewWrapper');
  const pdfPreviewCanvas = document.getElementById('pdfPreview');
  const watermarkOverlay = document.getElementById('watermarkOverlay');
  const watermarkElement = document.getElementById('watermarkElement');
  const tilePreviewLayer = document.getElementById('tilePreviewLayer');
  const loadingPreview = document.getElementById('loadingPreview');
  const downloadLink = document.getElementById('downloadLink');
  const resultSummary = document.getElementById('resultSummary');
  const editAgainBtn = document.getElementById('editAgainBtn');
  const startOverBtn = document.getElementById('startOverBtn');

  const PROCESS_BTN_DEFAULT = '<i class="fa-solid fa-stamp" aria-hidden="true"></i> Apply Watermark to PDF';

  // State
  let pdfDocPreview = null;
  let pdfBytes = null;
  let originalBaseName = 'document';
  let totalPages = 0;
  let pdfPageWidth = 595;
  let pdfPageHeight = 842;
  let activeTab = 'text';
  let layoutMode = 'single'; // 'single' | 'tile'
  let uploadedImageFile = null;
  let uploadedImageURL = null;
  let currentBlobUrl = null;
  let isDragging = false;
  let activePointerId = null;

  function sanitizeBaseName(filename) {
    const clean = (filename || 'document').replace(/\.pdf$/i, '').replace(/[^\w\-.\s()]/g, '').trim();
    return clean || 'document';
  }

  function hasPdfHeader(buffer) {
    const len = Math.min(buffer.byteLength, 1024);
    const bytes = new Uint8Array(buffer, 0, len);
    for (let i = 0; i <= len - 5; i++) {
      if (
        bytes[i] === 0x25 &&
        bytes[i + 1] === 0x50 &&
        bytes[i + 2] === 0x44 &&
        bytes[i + 3] === 0x46 &&
        bytes[i + 4] === 0x2d
      ) {
        return true;
      }
    }
    return false;
  }

  function isWinAnsiSafe(str) {
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      if (!((c >= 0x20 && c <= 0x7e) || (c >= 0xa0 && c <= 0xff))) return false;
    }
    return true;
  }

  function hexToRgb(hex) {
    const clean = (hex || '#64748b').replace('#', '');
    return {
      r: parseInt(clean.slice(0, 2), 16) / 255,
      g: parseInt(clean.slice(2, 4), 16) / 255,
      b: parseInt(clean.slice(4, 6), 16) / 255
    };
  }

  function showFileError(message, htmlContent) {
    if (!fileError || !fileErrorText) return;
    if (htmlContent) fileErrorText.innerHTML = htmlContent;
    else fileErrorText.textContent = message;
    fileError.classList.remove('hidden');
  }

  function hideFileError() {
    if (fileError) fileError.classList.add('hidden');
  }

  function revokeOutputUrl() {
    if (currentBlobUrl) {
      try { URL.revokeObjectURL(currentBlobUrl); } catch (e) {}
      currentBlobUrl = null;
    }
  }

  function revokeImageUrl() {
    if (uploadedImageURL) {
      try { URL.revokeObjectURL(uploadedImageURL); } catch (e) {}
      uploadedImageURL = null;
    }
  }

  function restoreProcessButton() {
    if (!processBtn) return;
    processBtn.disabled = false;
    processBtn.innerHTML = PROCESS_BTN_DEFAULT;
  }

  function getScaleRatio() {
    if (!pdfPreviewCanvas || !pdfPageWidth) return 1;
    const renderedW = pdfPreviewCanvas.clientWidth || pdfPreviewCanvas.width || pdfPageWidth;
    return renderedW / pdfPageWidth;
  }

  function buildWatermarkNode(scaleRatio) {
    const rotation = parseInt(rotationRange.value, 10) || 0;
    const opacity = parseFloat(opacityRange.value) || 0.4;
    const wrap = document.createElement('div');
    wrap.style.opacity = String(opacity);
    wrap.style.transform = 'rotate(' + (-rotation) + 'deg)';
    wrap.style.transformOrigin = 'center center';
    wrap.style.whiteSpace = 'nowrap';
    wrap.style.lineHeight = '1';

    if (activeTab === 'text') {
      const text = (textInput.value || '').trim() || 'CONFIDENTIAL';
      const fontSize = Math.max(8, Math.min(200, parseInt(fontSizeInput.value, 10) || 48));
      wrap.textContent = text;
      wrap.style.color = colorInput.value || '#64748b';
      wrap.style.fontSize = Math.max(6, fontSize * scaleRatio) + 'px';
      wrap.style.fontFamily = 'Helvetica, Arial, sans-serif';
      wrap.style.fontWeight = '700';
    } else if (uploadedImageURL) {
      const widthPct = Math.max(5, Math.min(90, parseInt(scaleRange.value, 10) || 35));
      const img = document.createElement('img');
      img.src = uploadedImageURL;
      img.alt = 'Watermark logo preview';
      img.draggable = false;
      img.style.width = Math.max(20, (pdfPageWidth * (widthPct / 100)) * scaleRatio) + 'px';
      img.style.height = 'auto';
      img.style.display = 'block';
      wrap.appendChild(img);
    } else {
      const hint = document.createElement('span');
      hint.className = 'wm-empty-logo';
      hint.textContent = 'Upload Logo';
      wrap.appendChild(hint);
    }
    return wrap;
  }

  function updatePreview() {
    const rotation = parseInt(rotationRange.value, 10) || 0;
    const opacity = parseFloat(opacityRange.value) || 0.4;
    const widthPct = parseInt(scaleRange.value, 10) || 35;

    if (rotVal) rotVal.textContent = rotation + '\u00b0';
    if (opaVal) opaVal.textContent = Math.round(opacity * 100) + '%';
    if (scaleVal) scaleVal.textContent = widthPct + '% of page width';

    const scaleRatio = getScaleRatio();

    if (layoutMode === 'single') {
      watermarkOverlay.classList.remove('hidden');
      tilePreviewLayer.classList.add('hidden');

      const xPct = parseFloat(xRange.value) || 50;
      const yPct = parseFloat(yRange.value) || 50;
      watermarkOverlay.style.left = xPct + '%';
      watermarkOverlay.style.top = (100 - yPct) + '%';

      watermarkElement.innerHTML = '';
      watermarkElement.appendChild(buildWatermarkNode(scaleRatio));
    } else {
      watermarkOverlay.classList.add('hidden');
      tilePreviewLayer.classList.remove('hidden');
      tilePreviewLayer.innerHTML = '';
      const anchors = [20, 50, 80];
      for (let r = 0; r < anchors.length; r++) {
        for (let c = 0; c < anchors.length; c++) {
          const cell = document.createElement('div');
          cell.className = 'wm-tile-item';
          cell.style.left = anchors[c] + '%';
          cell.style.top = (100 - anchors[r]) + '%';
          cell.appendChild(buildWatermarkNode(scaleRatio * 0.72));
          tilePreviewLayer.appendChild(cell);
        }
      }
    }
  }

  function switchTab(tab) {
    activeTab = tab;
    const isText = tab === 'text';
    textOptions.classList.toggle('hidden', !isText);
    imageOptions.classList.toggle('hidden', isText);
    tabTextBtn.classList.toggle('is-active', isText);
    tabImageBtn.classList.toggle('is-active', !isText);
    tabTextBtn.setAttribute('aria-selected', isText ? 'true' : 'false');
    tabImageBtn.setAttribute('aria-selected', !isText ? 'true' : 'false');
    updatePreview();
  }

  function switchLayoutMode(mode) {
    layoutMode = mode;
    const isSingle = mode === 'single';
    modeSingleBtn.classList.toggle('is-active', isSingle);
    modeTileBtn.classList.toggle('is-active', !isSingle);
    if (singlePosControls) singlePosControls.classList.toggle('hidden', !isSingle);
    updatePreview();
  }

  function resetTool() {
    if (pdfDocPreview) {
      try { pdfDocPreview.destroy(); } catch (e) {}
      pdfDocPreview = null;
    }
    pdfBytes = null;
    totalPages = 0;
    originalBaseName = 'document';
    uploadedImageFile = null;
    revokeOutputUrl();
    revokeImageUrl();
    hideFileError();
    restoreProcessButton();

    if (pdfPreviewCanvas) {
      pdfPreviewCanvas.width = 0;
      pdfPreviewCanvas.height = 0;
    }
    if (fileInput) fileInput.value = '';
    if (imageInput) imageInput.value = '';
    if (imageFileHint) imageFileHint.textContent = 'PNG, JPG, or WebP logo';

    uploadArea.classList.remove('hidden');
    settingsArea.classList.add('hidden');
    downloadArea.classList.add('hidden');
    loadingPreview.classList.add('hidden');
  }

  async function processFile(file) {
    if (!file) return;
    hideFileError();

    const nameLower = (file.name || '').toLowerCase();
    const isPdf = file.type === 'application/pdf' || file.type === 'application/x-pdf' || nameLower.endsWith('.pdf');
    if (!isPdf) {
      fileInput.value = '';
      showFileError('"' + file.name + '" is not a PDF file. Please choose a valid .pdf document.');
      return;
    }
    if (file.size === 0) {
      fileInput.value = '';
      showFileError('"' + file.name + '" is empty (0 bytes). Please choose a valid PDF file.');
      return;
    }
    if (typeof window.pdfjsLib === 'undefined' || typeof window.PDFLib === 'undefined') {
      showFileError('PDF libraries are still loading. Please wait a second and try again.');
      return;
    }

    window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_URL;

    try {
      const buffer = await file.arrayBuffer();
      if (!hasPdfHeader(buffer)) {
        fileInput.value = '';
        showFileError('"' + file.name + '" does not have a valid PDF header. It may be corrupted or renamed.');
        return;
      }

      if (pdfDocPreview) {
        try { pdfDocPreview.destroy(); } catch (e) {}
        pdfDocPreview = null;
      }

      pdfBytes = buffer;
      originalBaseName = sanitizeBaseName(file.name);
      if (fileNameEl) fileNameEl.textContent = file.name;

      uploadArea.classList.add('hidden');
      downloadArea.classList.add('hidden');
      settingsArea.classList.remove('hidden');
      loadingPreview.classList.remove('hidden');

      const loadingTask = window.pdfjsLib.getDocument({ data: new Uint8Array(buffer.slice(0)) });
      pdfDocPreview = await loadingTask.promise;
      totalPages = pdfDocPreview.numPages;

      if (fileMetaEl) {
        fileMetaEl.textContent = totalPages + (totalPages === 1 ? ' page' : ' pages') + ' \u00b7 Page 1 preview';
      }

      const page = await pdfDocPreview.getPage(1);
      const baseVp = page.getViewport({ scale: 1 });
      pdfPageWidth = baseVp.width;
      pdfPageHeight = baseVp.height;

      const renderScale = Math.min(1.5, 900 / Math.max(baseVp.width, baseVp.height));
      const vp = page.getViewport({ scale: renderScale });

      pdfPreviewCanvas.width = Math.round(vp.width);
      pdfPreviewCanvas.height = Math.round(vp.height);
      const ctx = pdfPreviewCanvas.getContext('2d', { alpha: false });
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, pdfPreviewCanvas.width, pdfPreviewCanvas.height);

      await page.render({ canvasContext: ctx, viewport: vp }).promise;
      loadingPreview.classList.add('hidden');
      updatePreview();
    } catch (err) {
      console.error('Watermark PDF load error:', err);
      resetTool();
      const isPass = err && (err.name === 'PasswordException' || /password|encrypted/i.test(err.message || ''));
      if (isPass) {
        showFileError('', 'This PDF is password-protected. Unlock it first with our <a href="unlock-pdf.html" class="underline font-semibold">Unlock PDF tool</a>, then add your watermark here.');
      } else {
        showFileError('Could not read this PDF file. It may be corrupted or unsupported.');
      }
    }
  }

  /* Render Unicode/non-WinAnsi text to crisp transparent high-DPI PNG bytes */
  async function renderTextToPngBytes(text, fontSize, hexColor) {
    const dpiScale = 3;
    const measureCanvas = document.createElement('canvas');
    const mCtx = measureCanvas.getContext('2d');
    const fontSpec = '700 ' + (fontSize * dpiScale) + 'px system-ui, "Segoe UI", "Noto Sans", "Nirmala UI", Arial, sans-serif';
    mCtx.font = fontSpec;
    const metrics = mCtx.measureText(text);
    const pad = Math.ceil(fontSize * dpiScale * 0.35);
    const w = Math.max(10, Math.ceil(metrics.width) + pad * 2);
    const h = Math.max(10, Math.ceil(fontSize * dpiScale * 1.35) + pad);

    measureCanvas.width = w;
    measureCanvas.height = h;
    mCtx.font = fontSpec;
    mCtx.fillStyle = hexColor || '#64748b';
    mCtx.textAlign = 'center';
    mCtx.textBaseline = 'middle';
    mCtx.fillText(text, w / 2, h / 2);

    const blob = await new Promise(function (resolve) { measureCanvas.toBlob(resolve, 'image/png'); });
    const bytes = new Uint8Array(await blob.arrayBuffer());
    return { bytes: bytes, widthPt: w / dpiScale, heightPt: h / dpiScale };
  }

  /* Convert any browser-readable image (WebP/PNG/JPG/SVG) to PNG bytes if needed */
  async function convertImageFileToPngBytes(file) {
    const url = URL.createObjectURL(file);
    try {
      const img = await new Promise(function (resolve, reject) {
        const el = new Image();
        el.onload = function () { resolve(el); };
        el.onerror = reject;
        el.src = url;
      });
      const c = document.createElement('canvas');
      c.width = img.naturalWidth || img.width;
      c.height = img.naturalHeight || img.height;
      const ctx = c.getContext('2d');
      ctx.drawImage(img, 0, 0);
      const blob = await new Promise(function (resolve) { c.toBlob(resolve, 'image/png'); });
      return new Uint8Array(await blob.arrayBuffer());
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  /* Exact 2D center-pivot coordinates for pdf-lib bottom-left rotation */
  function centerRotatedOrigin(cx, cy, w, h, rotDeg) {
    const rad = (rotDeg * Math.PI) / 180;
    const dx = w / 2;
    const dy = h / 2;
    return {
      x: cx - (dx * Math.cos(rad) - dy * Math.sin(rad)),
      y: cy - (dx * Math.sin(rad) + dy * Math.cos(rad))
    };
  }

  async function applyWatermark() {
    if (!pdfBytes || typeof window.PDFLib === 'undefined') return;
    hideFileError();

    if (activeTab === 'image' && !uploadedImageFile) {
      showFileError('Please upload a logo image (PNG, JPG, or WebP) before applying an image watermark.');
      return;
    }

    processBtn.disabled = true;
    processBtn.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin" aria-hidden="true"></i> Applying Watermark...';

    try {
      const { PDFDocument, StandardFonts, rgb, degrees } = window.PDFLib;
      const pdfDoc = await PDFDocument.load(pdfBytes.slice(0));
      const pages = pdfDoc.getPages();

      const rotation = parseInt(rotationRange.value, 10) || 0;
      const opacity = parseFloat(opacityRange.value) || 0.4;
      const xPercent = (parseFloat(xRange.value) || 50) / 100;
      const yPercent = (parseFloat(yRange.value) || 50) / 100;
      const widthPct = Math.max(5, Math.min(90, parseInt(scaleRange.value, 10) || 35)) / 100;

      let vectorFont = null;
      let textStr = '';
      let textRgb = rgb(0.4, 0.45, 0.54);
      let fontSize = Math.max(8, Math.min(200, parseInt(fontSizeInput.value, 10) || 48));
      let embeddedImg = null;
      let unicodeTextDims = null;

      if (activeTab === 'text') {
        textStr = (textInput.value || '').trim() || 'CONFIDENTIAL';
        const c = hexToRgb(colorInput.value);
        textRgb = rgb(c.r, c.g, c.b);
        if (isWinAnsiSafe(textStr)) {
          vectorFont = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
        } else {
          const rendered = await renderTextToPngBytes(textStr, fontSize, colorInput.value);
          embeddedImg = await pdfDoc.embedPng(rendered.bytes);
          unicodeTextDims = { width: rendered.widthPt, height: rendered.heightPt };
        }
      } else {
        const rawBytes = await uploadedImageFile.arrayBuffer();
        const type = (uploadedImageFile.type || '').toLowerCase();
        try {
          if (type === 'image/png') embeddedImg = await pdfDoc.embedPng(rawBytes);
          else if (type === 'image/jpeg' || type === 'image/jpg') embeddedImg = await pdfDoc.embedJpg(rawBytes);
          else {
            const pngBytes = await convertImageFileToPngBytes(uploadedImageFile);
            embeddedImg = await pdfDoc.embedPng(pngBytes);
          }
        } catch (imgErr) {
          const pngBytes = await convertImageFileToPngBytes(uploadedImageFile);
          embeddedImg = await pdfDoc.embedPng(pngBytes);
        }
      }

      const anchors = layoutMode === 'tile'
        ? [
            [0.2, 0.2], [0.5, 0.2], [0.8, 0.2],
            [0.2, 0.5], [0.5, 0.5], [0.8, 0.5],
            [0.2, 0.8], [0.5, 0.8], [0.8, 0.8]
          ]
        : [[xPercent, yPercent]];

      const tileFactor = layoutMode === 'tile' ? 0.72 : 1;

      pages.forEach(function (page) {
        const size = page.getSize();
        const pw = size.width;
        const ph = size.height;

        anchors.forEach(function (pt) {
          const cx = pw * pt[0];
          const cy = ph * pt[1];

          if (vectorFont) {
            const sz = fontSize * tileFactor;
            const w = vectorFont.widthOfTextAtSize(textStr, sz);
            const h = sz * 0.72;
            const pos = centerRotatedOrigin(cx, cy, w, h, rotation);
            page.drawText(textStr, {
              x: pos.x,
              y: pos.y,
              size: sz,
              font: vectorFont,
              color: textRgb,
              opacity: opacity,
              rotate: degrees(rotation)
            });
          } else if (embeddedImg) {
            let w, h;
            if (unicodeTextDims) {
              w = unicodeTextDims.width * tileFactor;
              h = unicodeTextDims.height * tileFactor;
            } else {
              w = pw * widthPct * tileFactor;
              h = w * (embeddedImg.height / embeddedImg.width);
            }
            const pos = centerRotatedOrigin(cx, cy, w, h, rotation);
            page.drawImage(embeddedImg, {
              x: pos.x,
              y: pos.y,
              width: w,
              height: h,
              opacity: opacity,
              rotate: degrees(rotation)
            });
          }
        });
      });

      const outBytes = await pdfDoc.save();
      const blob = new Blob([outBytes], { type: 'application/pdf' });
      const outName = originalBaseName + '-watermarked.pdf';

      revokeOutputUrl();
      currentBlobUrl = URL.createObjectURL(blob);

      if (downloadLink) {
        downloadLink.href = currentBlobUrl;
        downloadLink.download = outName;
      }
      if (resultSummary) {
        const modeLabel = layoutMode === 'tile' ? 'tiled grid watermark' : 'custom-positioned watermark';
        resultSummary.textContent = 'Applied ' + modeLabel + ' to all ' + pages.length + ' page' + (pages.length === 1 ? '' : 's') + ' in ' + outName + '.';
      }

      settingsArea.classList.add('hidden');
      downloadArea.classList.remove('hidden');
      if (downloadLink) downloadLink.click();
    } catch (err) {
      console.error('Watermark apply error:', err);
      const isEnc = err && /encrypted|password/i.test(err.message || '');
      if (isEnc) {
        showFileError('', 'This PDF has owner encryption that blocks watermarking. Unlock it first with our <a href="unlock-pdf.html" class="underline font-semibold">Unlock PDF tool</a>.');
      } else {
        showFileError('Could not apply the watermark. Please check your settings and try again.');
      }
    } finally {
      restoreProcessButton();
    }
  }

  // Pointer drag events on preview overlay
  if (watermarkOverlay && previewWrapper) {
    watermarkOverlay.addEventListener('pointerdown', function (e) {
      if (layoutMode !== 'single') return;
      isDragging = true;
      activePointerId = e.pointerId;
      watermarkOverlay.setPointerCapture(e.pointerId);
      watermarkOverlay.style.cursor = 'grabbing';
      e.preventDefault();
    });

    watermarkOverlay.addEventListener('pointermove', function (e) {
      if (!isDragging || e.pointerId !== activePointerId) return;
      const rect = previewWrapper.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const relX = Math.max(0, Math.min(e.clientX - rect.left, rect.width));
      const relY = Math.max(0, Math.min(e.clientY - rect.top, rect.height));
      xRange.value = Math.round((relX / rect.width) * 100);
      yRange.value = Math.round(100 - (relY / rect.height) * 100);
      updatePreview();
    });

    function endDrag(e) {
      if (!isDragging || (e && e.pointerId !== activePointerId)) return;
      isDragging = false;
      activePointerId = null;
      watermarkOverlay.style.cursor = 'grab';
    }
    watermarkOverlay.addEventListener('pointerup', endDrag);
    watermarkOverlay.addEventListener('pointercancel', endDrag);
  }

  // Upload events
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
      if (!dropZone.contains(e.relatedTarget)) dropZone.classList.remove('drag-active');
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

  if (imageInput) {
    imageInput.addEventListener('change', function (e) {
      const f = e.target && e.target.files && e.target.files[0];
      if (!f) return;
      uploadedImageFile = f;
      revokeImageUrl();
      uploadedImageURL = URL.createObjectURL(f);
      if (imageFileHint) imageFileHint.textContent = f.name;
      updatePreview();
    });
  }

  // Control listeners
  [textInput, colorInput, fontSizeInput, scaleRange, xRange, yRange, rotationRange, opacityRange].forEach(function (el) {
    if (el) el.addEventListener('input', updatePreview);
  });

  if (tabTextBtn) tabTextBtn.addEventListener('click', function () { switchTab('text'); });
  if (tabImageBtn) tabImageBtn.addEventListener('click', function () { switchTab('image'); });
  if (modeSingleBtn) modeSingleBtn.addEventListener('click', function () { switchLayoutMode('single'); });
  if (modeTileBtn) modeTileBtn.addEventListener('click', function () { switchLayoutMode('tile'); });

  document.querySelectorAll('[data-preset-pos]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      const coords = btn.getAttribute('data-preset-pos').split(',');
      xRange.value = coords[0];
      yRange.value = coords[1];
      updatePreview();
    });
  });

  if (processBtn) processBtn.addEventListener('click', applyWatermark);
  if (changeFileBtn) changeFileBtn.addEventListener('click', resetTool);
  if (startOverBtn) startOverBtn.addEventListener('click', resetTool);
  if (editAgainBtn) {
    editAgainBtn.addEventListener('click', function () {
      downloadArea.classList.add('hidden');
      settingsArea.classList.remove('hidden');
      updatePreview();
    });
  }

  window.addEventListener('resize', function () {
    if (!settingsArea.classList.contains('hidden')) updatePreview();
  });
  window.addEventListener('pagehide', function () {
    revokeOutputUrl();
    revokeImageUrl();
  });
})();