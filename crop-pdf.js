(function () {
  'use strict';

  var PDFJS_WORKER_SRC = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
  var MIN_SIZE = 8;

  // --- DOM References ---
  var workspace = document.getElementById('cropWorkspace');
  var cropBoxEl = document.getElementById('cropBox');
  var fileErrorBox = document.getElementById('fileError');
  var fileErrorText = document.getElementById('fileErrorText');
  var uploadArea = document.getElementById('uploadArea');
  var cropArea = document.getElementById('cropArea');
  var resultArea = document.getElementById('resultArea');
  var cropBtn = document.getElementById('cropBtn');
  var progressContainer = document.getElementById('progressContainer');
  var fileInput = document.getElementById('fileInput');
  var previewImg = document.getElementById('previewImg');
  var fileNameEl = document.getElementById('fileName');
  var pageCountEl = document.getElementById('pageCount');
  var downloadLink = document.getElementById('downloadLink');

  // --- State ---
  var selectedFile = null;
  var selectedBytes = null;
  var latestObjectUrl = null;
  var dragState = null;
  // Crop selection as percentages (0-100) of the displayed preview image
  var cropRect = { x: 5, y: 5, width: 90, height: 90 };

  function clamp(v, min, max) {
    return Math.max(min, Math.min(max, v));
  }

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

  function updateCropDisplay() {
    if (!cropBoxEl) return;
    cropBoxEl.style.left = cropRect.x + '%';
    cropBoxEl.style.top = cropRect.y + '%';
    cropBoxEl.style.width = cropRect.width + '%';
    cropBoxEl.style.height = cropRect.height + '%';

    var dimTop = document.getElementById('dimTop');
    var dimBottom = document.getElementById('dimBottom');
    var dimLeft = document.getElementById('dimLeft');
    var dimRight = document.getElementById('dimRight');
    if (dimTop) dimTop.style.height = cropRect.y + '%';
    if (dimBottom) dimBottom.style.height = (100 - cropRect.y - cropRect.height) + '%';
    if (dimLeft) {
      dimLeft.style.top = cropRect.y + '%';
      dimLeft.style.height = cropRect.height + '%';
      dimLeft.style.width = cropRect.x + '%';
    }
    if (dimRight) {
      dimRight.style.top = cropRect.y + '%';
      dimRight.style.height = cropRect.height + '%';
      dimRight.style.width = (100 - cropRect.x - cropRect.width) + '%';
    }
  }

  function setPreset(marginPercent) {
    var m = clamp(Number(marginPercent) || 0, 0, 40);
    cropRect = {
      x: m,
      y: m,
      width: 100 - m * 2,
      height: 100 - m * 2
    };
    updateCropDisplay();
  }

  // --- Drag & Resize (Pointer Events: mouse + touch, window-level move for fast drags) ---
  function startDrag(e, type, handle) {
    if (!workspace) return;
    e.preventDefault();
    var rect = workspace.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    dragState = {
      type: type,
      handle: handle,
      startXPct: ((e.clientX - rect.left) / rect.width) * 100,
      startYPct: ((e.clientY - rect.top) / rect.height) * 100,
      startRect: { x: cropRect.x, y: cropRect.y, width: cropRect.width, height: cropRect.height }
    };
    try { e.target.setPointerCapture(e.pointerId); } catch (err) {}
  }

  if (cropBoxEl) {
    cropBoxEl.addEventListener('pointerdown', function (e) {
      var handle = e.target.closest ? e.target.closest('.crop-handle') : null;
      e.stopPropagation();
      startDrag(e, handle ? 'resize' : 'move', handle ? handle.dataset.dir : null);
    });
  }

  window.addEventListener('pointermove', function (e) {
    if (!dragState || !workspace) return;
    var rect = workspace.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    var curXPct = clamp(((e.clientX - rect.left) / rect.width) * 100, 0, 100);
    var curYPct = clamp(((e.clientY - rect.top) / rect.height) * 100, 0, 100);
    var dx = curXPct - dragState.startXPct;
    var dy = curYPct - dragState.startYPct;
    var s = dragState.startRect;

    if (dragState.type === 'move') {
      cropRect.x = clamp(s.x + dx, 0, 100 - s.width);
      cropRect.y = clamp(s.y + dy, 0, 100 - s.height);
    } else if (dragState.type === 'resize') {
      var left = s.x;
      var top = s.y;
      var right = s.x + s.width;
      var bottom = s.y + s.height;
      var h = dragState.handle || '';
      if (h.indexOf('w') !== -1) left = clamp(s.x + dx, 0, right - MIN_SIZE);
      if (h.indexOf('e') !== -1) right = clamp(s.x + s.width + dx, left + MIN_SIZE, 100);
      if (h.indexOf('n') !== -1) top = clamp(s.y + dy, 0, bottom - MIN_SIZE);
      if (h.indexOf('s') !== -1) bottom = clamp(s.y + s.height + dy, top + MIN_SIZE, 100);
      cropRect = { x: left, y: top, width: right - left, height: bottom - top };
    }
    updateCropDisplay();
  });

  window.addEventListener('pointerup', function () { dragState = null; });
  window.addEventListener('pointercancel', function () { dragState = null; });

  // --- File Handling ---
  function handleFileSelect(event) {
    var file = event && event.target && event.target.files ? event.target.files[0] : null;
    if (file) processFile(file);
  }

  function handleDrop(event) {
    event.preventDefault();
    if (uploadArea) uploadArea.classList.remove('drag-active');
    var file = event && event.dataTransfer && event.dataTransfer.files ? event.dataTransfer.files[0] : null;
    if (file) processFile(file);
  }

  async function processFile(file) {
    hideFileError();
    revokeDownloadUrl();

    if (!isPdfFile(file)) {
      showFileError('"' + (file && file.name ? file.name : 'Selected file') + '" doesn\'t look like a PDF file. Please choose a .pdf file.');
      return;
    }
    if (typeof pdfjsLib === 'undefined') {
      showFileError('The PDF preview library is still loading or unavailable offline. Please wait a moment and try again.');
      return;
    }
    if (pdfjsLib.GlobalWorkerOptions && !pdfjsLib.GlobalWorkerOptions.workerSrc) {
      pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_SRC;
    }

    try {
      selectedBytes = new Uint8Array(await file.arrayBuffer());
      selectedFile = file;

      var pdf = await pdfjsLib.getDocument({ data: selectedBytes.slice() }).promise;
      var page = await pdf.getPage(1);
      var viewport = page.getViewport({ scale: 1.5 });
      var canvas = document.createElement('canvas');
      var ctx = canvas.getContext('2d');
      canvas.width = viewport.width;
      canvas.height = viewport.height;
      await page.render({ canvasContext: ctx, viewport: viewport }).promise;

      if (previewImg) previewImg.src = canvas.toDataURL('image/jpeg', 0.9);
      if (fileNameEl) fileNameEl.textContent = file.name;
      if (pageCountEl) pageCountEl.textContent = pdf.numPages + ' page' + (pdf.numPages > 1 ? 's' : '');

      cropRect = { x: 5, y: 5, width: 90, height: 90 };
      updateCropDisplay();

      if (uploadArea) {
        uploadArea.classList.remove('drag-active');
        uploadArea.classList.add('hidden');
      }
      if (resultArea) resultArea.classList.add('hidden');
      if (cropArea) cropArea.classList.remove('hidden');
    } catch (err) {
      console.error(err);
      selectedFile = null;
      selectedBytes = null;
      showFileError('This PDF could not be opened. It may be corrupted or password-protected — try Unlock PDF first.');
    }
  }

  // Map visual trim ratios to unrotated PDF box coordinates accounting for /Rotate (0, 90, 180, 270)
  function computeRotatedCropBox(baseBox, angleDeg, vLeft, vRight, vTop, vBottom) {
    var rot = ((Math.round(angleDeg || 0) % 360) + 360) % 360;
    var pLeft, pRight, pTop, pBottom;

    if (rot === 90) {
      pLeft = vTop;
      pRight = vBottom;
      pTop = vRight;
      pBottom = vLeft;
    } else if (rot === 180) {
      pLeft = vRight;
      pRight = vLeft;
      pTop = vBottom;
      pBottom = vTop;
    } else if (rot === 270) {
      pLeft = vBottom;
      pRight = vTop;
      pTop = vLeft;
      pBottom = vRight;
    } else {
      pLeft = vLeft;
      pRight = vRight;
      pTop = vTop;
      pBottom = vBottom;
    }

    var nx = baseBox.x + pLeft * baseBox.width;
    var ny = baseBox.y + pBottom * baseBox.height;
    var nw = Math.max(10, baseBox.width * (1 - pLeft - pRight));
    var nh = Math.max(10, baseBox.height * (1 - pTop - pBottom));

    return { x: nx, y: ny, width: nw, height: nh };
  }

  // --- Apply Crop to Every Page ---
  async function startCrop() {
    if (!selectedBytes) return;
    hideFileError();

    if (typeof PDFLib === 'undefined' || !PDFLib.PDFDocument) {
      showFileError('The PDF cropping library is still loading or unavailable offline. Please wait a moment and try again.');
      return;
    }

    if (cropBtn) cropBtn.classList.add('hidden');
    if (progressContainer) progressContainer.classList.remove('hidden');

    try {
      var pdfDoc = await PDFLib.PDFDocument.load(selectedBytes);
      var pages = pdfDoc.getPages();

      var vLeft = cropRect.x / 100;
      var vTop = cropRect.y / 100;
      var vRight = (100 - cropRect.x - cropRect.width) / 100;
      var vBottom = (100 - cropRect.y - cropRect.height) / 100;

      pages.forEach(function (page) {
        var baseBox = (typeof page.getCropBox === 'function' ? page.getCropBox() : null) || page.getMediaBox();
        var rotObj = typeof page.getRotation === 'function' ? page.getRotation() : { angle: 0 };
        var angle = rotObj && typeof rotObj.angle === 'number' ? rotObj.angle : 0;

        var target = computeRotatedCropBox(baseBox, angle, vLeft, vRight, vTop, vBottom);
        page.setCropBox(target.x, target.y, target.width, target.height);
        page.setMediaBox(target.x, target.y, target.width, target.height);
      });

      var croppedBytes = await pdfDoc.save();
      var blob = new Blob([croppedBytes], { type: 'application/pdf' });
      showResult(blob);
    } catch (err) {
      console.error(err);
      if (progressContainer) progressContainer.classList.add('hidden');
      if (cropBtn) cropBtn.classList.remove('hidden');
      showFileError('Something went wrong while cropping this file. Try a less extreme selection, or unlock it first if password-protected.');
    }
  }

  function showResult(blob) {
    revokeDownloadUrl();
    if (progressContainer) progressContainer.classList.add('hidden');
    if (cropArea) cropArea.classList.add('hidden');
    if (resultArea) resultArea.classList.remove('hidden');

    latestObjectUrl = URL.createObjectURL(blob);
    if (downloadLink) {
      downloadLink.href = latestObjectUrl;
      var name = selectedFile ? selectedFile.name.replace(/\.[^/.]+$/, '') : 'document';
      downloadLink.download = name + '_cropped_PDF_Mechanic.pdf';
    }
  }

  function resetTool() {
    revokeDownloadUrl();
    selectedFile = null;
    selectedBytes = null;
    dragState = null;
    hideFileError();
    if (fileInput) fileInput.value = '';
    if (uploadArea) uploadArea.classList.remove('hidden');
    if (cropArea) cropArea.classList.add('hidden');
    if (resultArea) resultArea.classList.add('hidden');
    if (cropBtn) cropBtn.classList.remove('hidden');
    if (progressContainer) progressContainer.classList.add('hidden');
  }

  // Expose handlers for HTML controls
  window.handleFileSelect = handleFileSelect;
  window.handleDrop = handleDrop;
  window.processFile = processFile;
  window.setPreset = setPreset;
  window.startCrop = startCrop;
  window.resetTool = resetTool;
  window.showFileError = showFileError;
  window.hideFileError = hideFileError;
  window.__CROP_PDF_DEBUG__ = {
    computeRotatedCropBox: computeRotatedCropBox,
    getCropRect: function () { return { x: cropRect.x, y: cropRect.y, width: cropRect.width, height: cropRect.height }; }
  };
})();