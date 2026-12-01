(function () {
  'use strict';

  function init() {
    if (typeof pdfjsLib !== 'undefined' && pdfjsLib.GlobalWorkerOptions) {
      pdfjsLib.GlobalWorkerOptions.workerSrc =
        'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
    }

    // DOM elements
    var toolAlert = document.getElementById('toolAlert');
    var toolAlertText = document.getElementById('toolAlertText');
    var uploadArea = document.getElementById('uploadArea');
    var dropZone = document.getElementById('dropZone');
    var pdfUpload = document.getElementById('pdf-upload');
    var loading = document.getElementById('loading');
    var loadingText = document.getElementById('loadingText');
    var editorArea = document.getElementById('editorArea');
    var fileNameLabel = document.getElementById('fileNameLabel');
    var fileMetaLabel = document.getElementById('fileMetaLabel');
    var changePdfBtn = document.getElementById('changePdfBtn');

    var openModalBtn = document.getElementById('openModalBtn');
    var imageUpload = document.getElementById('image-upload');
    var removeWhiteBgToggle = document.getElementById('removeWhiteBg');
    var sizeSlider = document.getElementById('size-slider');
    var sizeValueLabel = document.getElementById('sizeValueLabel');
    var removeSigBtn = document.getElementById('removeSigBtn');
    var sigCountBadge = document.getElementById('sigCountBadge');
    var downloadBtn = document.getElementById('download-btn');

    var prevPageBtn = document.getElementById('prevPageBtn');
    var nextPageBtn = document.getElementById('nextPageBtn');
    var pageIndicator = document.getElementById('pageIndicator');
    var pdfStage = document.getElementById('pdf-stage');
    var pdfWrapper = document.getElementById('pdf-wrapper');
    var pdfCanvas = document.getElementById('pdf-render');
    var sigLayer = document.getElementById('sig-layer');

    var successBanner = document.getElementById('successBanner');
    var successText = document.getElementById('successText');
    var redownloadLink = document.getElementById('redownloadLink');

    // Signature Modal elements
    var modal = document.getElementById('signature-modal');
    var signaturePadCanvas = document.getElementById('signature-pad');
    var clearSigBtn = document.getElementById('clearSigBtn');
    var cancelModalBtn = document.getElementById('cancelModalBtn');
    var saveSigBtn = document.getElementById('saveSigBtn');
    var colorBtns = document.querySelectorAll('[data-pen-color]');

    // State
    var pdfBytes = null;
    var pdfFilename = 'document.pdf';
    var pdfDoc = null;
    var totalPages = 0;
    var currentPage = 1;
    var placements = []; // { id, pageNum, dataUrl, xPct, yPct, widthPct, aspectRatio }
    var activeId = null;
    var nextSigId = 1;
    var currentPenColor = '#0f172a';
    var signaturePad = null;
    var lastDownloadUrl = null;
    var renderSession = 0;

    // Helpers
    function formatBytes(bytes) {
      if (!bytes || bytes < 1024) return (bytes || 0) + ' B';
      var kb = bytes / 1024;
      if (kb < 1024) return kb.toFixed(1) + ' KB';
      return (kb / 1024).toFixed(2) + ' MB';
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

    function showSuccess(text, blobUrl, downloadName) {
      if (lastDownloadUrl && lastDownloadUrl !== blobUrl) {
        try { URL.revokeObjectURL(lastDownloadUrl); } catch (e) {}
      }
      lastDownloadUrl = blobUrl;
      if (successBanner && successText && redownloadLink) {
        successText.textContent = text;
        redownloadLink.href = blobUrl;
        redownloadLink.download = downloadName;
        successBanner.classList.remove('hidden');
      }
    }

    function hideSuccess() {
      if (successBanner) successBanner.classList.add('hidden');
    }

    function setLoading(show, text) {
      if (!loading) return;
      if (loadingText && text) loadingText.textContent = text;
      if (show) loading.classList.remove('hidden');
      else loading.classList.add('hidden');
    }

    function dataUrlToUint8Array(dataUrl) {
      var parts = dataUrl.split(',');
      var base64 = parts.length > 1 ? parts[1] : parts[0];
      var binary = atob(base64);
      var len = binary.length;
      var bytes = new Uint8Array(len);
      for (var i = 0; i < len; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
      return bytes;
    }

    function updateSignatureControls() {
      var total = placements.length;
      var onPage = placements.filter(function (p) { return p.pageNum === currentPage; }).length;
      if (sigCountBadge) {
        if (total === 0) {
          sigCountBadge.textContent = 'No signature placed yet';
        } else {
          sigCountBadge.textContent =
            total + (total === 1 ? ' signature' : ' signatures') +
            ' (' + onPage + ' on page ' + currentPage + ')';
        }
      }

      var active = placements.find(function (p) { return p.id === activeId && p.pageNum === currentPage; });
      if (active) {
        var sliderVal = Math.round(active.widthPct * 100);
        sizeSlider.value = String(Math.max(8, Math.min(60, sliderVal)));
        sizeSlider.disabled = false;
        if (sizeValueLabel) sizeValueLabel.textContent = sizeSlider.value + '%';
        if (removeSigBtn) removeSigBtn.disabled = false;
      } else {
        sizeSlider.disabled = true;
        if (sizeValueLabel) sizeValueLabel.textContent = '—';
        if (removeSigBtn) removeSigBtn.disabled = true;
      }

      if (downloadBtn) {
        downloadBtn.disabled = total === 0;
      }
    }

    function updatePageNav() {
      if (pageIndicator) {
        pageIndicator.textContent = 'Page ' + currentPage + ' of ' + totalPages;
      }
      if (prevPageBtn) prevPageBtn.disabled = currentPage <= 1;
      if (nextPageBtn) nextPageBtn.disabled = currentPage >= totalPages;
    }

    // Clamp placement inside [0, 1] canvas bounds
    function clampPlacement(item) {
      var canvasW = pdfCanvas.clientWidth || pdfCanvas.width || 1;
      var canvasH = pdfCanvas.clientHeight || pdfCanvas.height || 1;
      item.widthPct = Math.max(0.08, Math.min(0.6, item.widthPct));
      var wPx = item.widthPct * canvasW;
      var hPx = wPx / (item.aspectRatio || 2.5);
      var heightPct = hPx / canvasH;
      if (heightPct > 0.9) {
        heightPct = 0.9;
        item.widthPct = (heightPct * canvasH * (item.aspectRatio || 2.5)) / canvasW;
      }
      item.xPct = Math.max(0, Math.min(Math.max(0, 1 - item.widthPct), item.xPct));
      item.yPct = Math.max(0, Math.min(Math.max(0, 1 - heightPct), item.yPct));
    }

    function renderSignaturesForCurrentPage() {
      if (!sigLayer) return;
      sigLayer.innerHTML = '';

      var pageItems = placements.filter(function (p) { return p.pageNum === currentPage; });
      pageItems.forEach(function (item) {
        clampPlacement(item);

        var box = document.createElement('div');
        box.className = 'sig-item' + (item.id === activeId ? ' is-selected' : '');
        box.dataset.sigId = String(item.id);
        box.style.left = (item.xPct * 100) + '%';
        box.style.top = (item.yPct * 100) + '%';
        box.style.width = (item.widthPct * 100) + '%';

        var img = document.createElement('img');
        img.src = item.dataUrl;
        img.alt = 'Placed signature';
        img.draggable = false;
        box.appendChild(img);

        var delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'sig-delete-btn';
        delBtn.setAttribute('aria-label', 'Remove signature');
        delBtn.innerHTML = '&times;';
        delBtn.addEventListener('mousedown', function (e) { e.stopPropagation(); });
        delBtn.addEventListener('touchstart', function (e) { e.stopPropagation(); }, { passive: false });
        delBtn.addEventListener('click', function (e) {
          e.stopPropagation();
          removePlacement(item.id);
        });
        box.appendChild(delBtn);

        attachDragHandlers(box, item);
        sigLayer.appendChild(box);
      });

      updateSignatureControls();
    }

    function removePlacement(id) {
      placements = placements.filter(function (p) { return p.id !== id; });
      if (activeId === id) {
        var remainingOnPage = placements.filter(function (p) { return p.pageNum === currentPage; });
        activeId = remainingOnPage.length ? remainingOnPage[remainingOnPage.length - 1].id : null;
      }
      renderSignaturesForCurrentPage();
    }

    function attachDragHandlers(box, item) {
      var dragging = false;
      var startX = 0;
      var startY = 0;
      var startXPct = 0;
      var startYPct = 0;

      function getCoords(e) {
        if (e.touches && e.touches.length) {
          return { x: e.touches[0].clientX, y: e.touches[0].clientY };
        }
        return { x: e.clientX, y: e.clientY };
      }

      function onStart(e) {
        if (e.target && e.target.classList && e.target.classList.contains('sig-delete-btn')) {
          return;
        }
        e.preventDefault();
        activeId = item.id;
        // Highlight selected without rebuilding DOM mid-drag
        var allBoxes = sigLayer.querySelectorAll('.sig-item');
        allBoxes.forEach(function (el) {
          el.classList.toggle('is-selected', el === box);
        });
        updateSignatureControls();

        dragging = true;
        var pt = getCoords(e);
        startX = pt.x;
        startY = pt.y;
        startXPct = item.xPct;
        startYPct = item.yPct;

        document.addEventListener('mousemove', onMove);
        document.addEventListener('touchmove', onMove, { passive: false });
        document.addEventListener('mouseup', onEnd);
        document.addEventListener('touchend', onEnd);
      }

      function onMove(e) {
        if (!dragging) return;
        e.preventDefault();
        var pt = getCoords(e);
        var canvasW = pdfCanvas.clientWidth || 1;
        var canvasH = pdfCanvas.clientHeight || 1;
        var dxPct = (pt.x - startX) / canvasW;
        var dyPct = (pt.y - startY) / canvasH;

        item.xPct = startXPct + dxPct;
        item.yPct = startYPct + dyPct;
        clampPlacement(item);

        box.style.left = (item.xPct * 100) + '%';
        box.style.top = (item.yPct * 100) + '%';
      }

      function onEnd() {
        dragging = false;
        document.removeEventListener('mousemove', onMove);
        document.removeEventListener('touchmove', onMove);
        document.removeEventListener('mouseup', onEnd);
        document.removeEventListener('touchend', onEnd);
      }

      box.addEventListener('mousedown', onStart);
      box.addEventListener('touchstart', onStart, { passive: false });
    }

    async function renderPage(num) {
      if (!pdfDoc) return;
      var mySession = ++renderSession;
      currentPage = num;
      updatePageNav();

      try {
        var page = await pdfDoc.getPage(num);
        if (mySession !== renderSession) return;

        var unscaled = page.getViewport({ scale: 1 });
        var stageWidth = (pdfStage ? pdfStage.clientWidth - 24 : 760);
        if (stageWidth < 220) stageWidth = 220;
        var maxDisplayWidth = Math.min(760, stageWidth);
        var cssScale = Math.min(1.5, maxDisplayWidth / unscaled.width);
        var dpr = Math.min(window.devicePixelRatio || 1, 2);

        var viewport = page.getViewport({ scale: cssScale * dpr });
        var displayW = Math.round(unscaled.width * cssScale);
        var displayH = Math.round(unscaled.height * cssScale);

        pdfCanvas.width = Math.round(viewport.width);
        pdfCanvas.height = Math.round(viewport.height);
        pdfCanvas.style.width = displayW + 'px';
        pdfCanvas.style.height = displayH + 'px';

        pdfWrapper.style.width = displayW + 'px';
        pdfWrapper.style.height = displayH + 'px';

        var ctx = pdfCanvas.getContext('2d');
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        await page.render({ canvasContext: ctx, viewport: viewport }).promise;
        if (mySession !== renderSession) return;

        // Select last signature on this page if any
        var pageItems = placements.filter(function (p) { return p.pageNum === currentPage; });
        activeId = pageItems.length ? pageItems[pageItems.length - 1].id : null;
        renderSignaturesForCurrentPage();
      } catch (err) {
        showAlert('Could not render page ' + num + '. Please try reloading the PDF.');
      }
    }

    async function loadPdfFile(file) {
      hideAlert();
      hideSuccess();

      if (!file) return;
      var isPdf =
        file.type === 'application/pdf' ||
        /\.pdf$/i.test(file.name || '');
      if (!isPdf) {
        showAlert('Please select a valid <strong>.pdf</strong> file.');
        return;
      }

      if (typeof pdfjsLib === 'undefined' || typeof PDFLib === 'undefined') {
        showAlert('PDF engine libraries did not finish loading. Please refresh the page and try again.');
        return;
      }

      uploadArea.classList.add('hidden');
      setLoading(true, 'Loading PDF locally...');

      try {
        var buffer = await file.arrayBuffer();
        var bytes = new Uint8Array(buffer);
        // Keep an independent copy for pdf-lib (pdf.js may transfer/detach its buffer)
        pdfBytes = new Uint8Array(bytes);
        pdfFilename = file.name || 'document.pdf';

        var loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(bytes) });
        pdfDoc = await loadingTask.promise;
        totalPages = pdfDoc.numPages;
        currentPage = 1;
        placements = [];
        activeId = null;

        if (fileNameLabel) fileNameLabel.textContent = pdfFilename;
        if (fileMetaLabel) {
          fileMetaLabel.textContent =
            totalPages + (totalPages === 1 ? ' page' : ' pages') + ' · ' + formatBytes(file.size);
        }

        setLoading(false);
        editorArea.classList.remove('hidden');
        await renderPage(1);
      } catch (err) {
        setLoading(false);
        uploadArea.classList.remove('hidden');
        editorArea.classList.add('hidden');
        pdfBytes = null;
        pdfDoc = null;
        if (pdfUpload) pdfUpload.value = '';

        var msg = (err && err.message) ? err.message : '';
        if ((err && err.name === 'PasswordException') || /password|encrypted/i.test(msg)) {
          showAlert(
            'This PDF is password-protected. Please unlock it first using our <a href="unlock-pdf.html" class="underline font-semibold">Unlock PDF tool</a>, then return here to sign.'
          );
        } else {
          showAlert('Unable to open this PDF file. Please check that the file is not corrupted and try again.');
        }
      }
    }

    function resetTool() {
      hideAlert();
      hideSuccess();
      pdfBytes = null;
      pdfDoc = null;
      totalPages = 0;
      currentPage = 1;
      placements = [];
      activeId = null;
      if (pdfUpload) pdfUpload.value = '';
      if (imageUpload) imageUpload.value = '';
      if (sigLayer) sigLayer.innerHTML = '';
      editorArea.classList.add('hidden');
      uploadArea.classList.remove('hidden');
      if (lastDownloadUrl) {
        try { URL.revokeObjectURL(lastDownloadUrl); } catch (e) {}
        lastDownloadUrl = null;
      }
    }

    // Add a new signature onto the current page
    function addSignatureToCurrentPage(dataUrl, widthPx, heightPx) {
      var ratio = (widthPx && heightPx) ? (widthPx / heightPx) : 2.5;
      var id = nextSigId++;
      var item = {
        id: id,
        pageNum: currentPage,
        dataUrl: dataUrl,
        xPct: 0.55,
        yPct: 0.72,
        widthPct: 0.24,
        aspectRatio: ratio
      };
      clampPlacement(item);
      placements.push(item);
      activeId = id;
      hideSuccess();
      renderSignaturesForCurrentPage();
    }

    // Trim transparent padding around drawn signature so bounding box is tight
    function trimSignatureCanvas(sourceCanvas) {
      var w = sourceCanvas.width;
      var h = sourceCanvas.height;
      var ctx = sourceCanvas.getContext('2d');
      var imgData = ctx.getImageData(0, 0, w, h).data;

      var minX = w, minY = h, maxX = 0, maxY = 0;
      var found = false;
      for (var y = 0; y < h; y++) {
        for (var x = 0; x < w; x++) {
          var alpha = imgData[(y * w + x) * 4 + 3];
          if (alpha > 10) {
            if (x < minX) minX = x;
            if (y < minY) minY = y;
            if (x > maxX) maxX = x;
            if (y > maxY) maxY = y;
            found = true;
          }
        }
      }
      if (!found) {
        return { dataUrl: sourceCanvas.toDataURL('image/png'), width: w, height: h };
      }

      var pad = 12;
      var cropX = Math.max(0, minX - pad);
      var cropY = Math.max(0, minY - pad);
      var cropW = Math.min(w - cropX, (maxX - minX + 1) + pad * 2);
      var cropH = Math.min(h - cropY, (maxY - minY + 1) + pad * 2);

      var out = document.createElement('canvas');
      out.width = cropW;
      out.height = cropH;
      out.getContext('2d').drawImage(sourceCanvas, cropX, cropY, cropW, cropH, 0, 0, cropW, cropH);
      return { dataUrl: out.toDataURL('image/png'), width: cropW, height: cropH };
    }

    // Convert uploaded signature image to clean PNG (optionally removing white paper background)
    function processUploadedImage(file, removeWhite) {
      return new Promise(function (resolve, reject) {
        var reader = new FileReader();
        reader.onerror = function () { reject(new Error('Could not read image file.')); };
        reader.onload = function (ev) {
          var img = new Image();
          img.onerror = function () { reject(new Error('Unsupported or corrupted image file.')); };
          img.onload = function () {
            var maxDim = 1000;
            var scale = Math.min(1, maxDim / Math.max(img.width, img.height, 1));
            var w = Math.max(1, Math.round(img.width * scale));
            var h = Math.max(1, Math.round(img.height * scale));
            var c = document.createElement('canvas');
            c.width = w;
            c.height = h;
            var ctx = c.getContext('2d');
            ctx.drawImage(img, 0, 0, w, h);

            if (removeWhite) {
              var frame = ctx.getImageData(0, 0, w, h);
              var d = frame.data;
              for (var i = 0; i < d.length; i += 4) {
                var r = d[i], g = d[i + 1], b = d[i + 2];
                if (r > 220 && g > 220 && b > 220) {
                  d[i + 3] = 0;
                }
              }
              ctx.putImageData(frame, 0, 0);
            }
            resolve({ dataUrl: c.toDataURL('image/png'), width: w, height: h });
          };
          img.src = ev.target.result;
        };
        reader.readAsDataURL(file);
      });
    }

    // Signature Modal setup
    function setupSignaturePad() {
      if (!signaturePadCanvas || typeof SignaturePad === 'undefined') return;
      var ratio = Math.max(window.devicePixelRatio || 1, 1);
      var rect = signaturePadCanvas.getBoundingClientRect();
      var cssW = rect.width || 380;
      var cssH = rect.height || 180;
      signaturePadCanvas.width = Math.round(cssW * ratio);
      signaturePadCanvas.height = Math.round(cssH * ratio);
      var ctx = signaturePadCanvas.getContext('2d');
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);

      if (!signaturePad) {
        signaturePad = new SignaturePad(signaturePadCanvas, {
          penColor: currentPenColor,
          minWidth: 1.2,
          maxWidth: 3.0
        });
      } else {
        signaturePad.clear();
        signaturePad.penColor = currentPenColor;
      }
    }

    function openModal() {
      hideAlert();
      modal.classList.remove('hidden');
      modal.classList.add('flex');
      // Wait a frame so getBoundingClientRect returns visible dimensions
      requestAnimationFrame(setupSignaturePad);
    }

    function closeModal() {
      modal.classList.add('hidden');
      modal.classList.remove('flex');
    }

    // Wire up upload dropzone (click, keyboard, drag-and-drop)
    if (dropZone && pdfUpload) {
      dropZone.addEventListener('click', function () {
        pdfUpload.click();
      });
      dropZone.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          pdfUpload.click();
        }
      });
      ['dragenter', 'dragover'].forEach(function (evtName) {
        dropZone.addEventListener(evtName, function (e) {
          e.preventDefault();
          e.stopPropagation();
          dropZone.classList.add('drag-active');
        });
      });
      ['dragleave', 'drop'].forEach(function (evtName) {
        dropZone.addEventListener(evtName, function (e) {
          e.preventDefault();
          e.stopPropagation();
          dropZone.classList.remove('drag-active');
        });
      });
      dropZone.addEventListener('drop', function (e) {
        var files = e.dataTransfer && e.dataTransfer.files;
        if (files && files.length > 0) {
          loadPdfFile(files[0]);
        }
      });
      pdfUpload.addEventListener('change', function (e) {
        if (e.target.files && e.target.files[0]) {
          loadPdfFile(e.target.files[0]);
        }
      });
    }

    // Page navigation
    if (prevPageBtn) {
      prevPageBtn.addEventListener('click', function () {
        if (currentPage > 1) renderPage(currentPage - 1);
      });
    }
    if (nextPageBtn) {
      nextPageBtn.addEventListener('click', function () {
        if (currentPage < totalPages) renderPage(currentPage + 1);
      });
    }
    if (changePdfBtn) {
      changePdfBtn.addEventListener('click', resetTool);
    }

    // Modal controls
    if (openModalBtn) openModalBtn.addEventListener('click', openModal);
    if (cancelModalBtn) cancelModalBtn.addEventListener('click', closeModal);
    if (modal) {
      modal.addEventListener('click', function (e) {
        if (e.target === modal) closeModal();
      });
    }
    if (clearSigBtn) {
      clearSigBtn.addEventListener('click', function () {
        if (signaturePad) signaturePad.clear();
      });
    }
    colorBtns.forEach(function (btn) {
      btn.addEventListener('click', function () {
        currentPenColor = btn.getAttribute('data-pen-color') || '#0f172a';
        if (signaturePad) signaturePad.penColor = currentPenColor;
        colorBtns.forEach(function (b) {
          b.classList.toggle('is-active', b === btn);
          b.setAttribute('aria-pressed', b === btn ? 'true' : 'false');
        });
      });
    });

    if (saveSigBtn) {
      saveSigBtn.addEventListener('click', function () {
        if (!signaturePad || signaturePad.isEmpty()) {
          showAlert('Please draw your signature on the pad before clicking Use Signature.');
          return;
        }
        var trimmed = trimSignatureCanvas(signaturePadCanvas);
        addSignatureToCurrentPage(trimmed.dataUrl, trimmed.width, trimmed.height);
        closeModal();
      });
    }

    // Image upload
    if (imageUpload) {
      imageUpload.addEventListener('change', async function (e) {
        var file = e.target.files && e.target.files[0];
        e.target.value = '';
        if (!file) return;
        hideAlert();
        try {
          var removeWhite = !!(removeWhiteBgToggle && removeWhiteBgToggle.checked);
          var processed = await processUploadedImage(file, removeWhite);
          addSignatureToCurrentPage(processed.dataUrl, processed.width, processed.height);
        } catch (err) {
          showAlert('Could not load that signature image. Please upload a PNG, JPG, or WebP file.');
        }
      });
    }

    // Size slider
    if (sizeSlider) {
      sizeSlider.addEventListener('input', function (e) {
        var active = placements.find(function (p) { return p.id === activeId && p.pageNum === currentPage; });
        if (!active) return;
        active.widthPct = Number(e.target.value) / 100;
        clampPlacement(active);
        if (sizeValueLabel) sizeValueLabel.textContent = Math.round(active.widthPct * 100) + '%';
        var box = sigLayer.querySelector('[data-sig-id="' + active.id + '"]');
        if (box) {
          box.style.left = (active.xPct * 100) + '%';
          box.style.top = (active.yPct * 100) + '%';
          box.style.width = (active.widthPct * 100) + '%';
        }
      });
    }

    if (removeSigBtn) {
      removeSigBtn.addEventListener('click', function () {
        if (activeId !== null) removePlacement(activeId);
      });
    }

    // Re-fit page cleanly on window resize
    var resizeTimer = null;
    window.addEventListener('resize', function () {
      if (!pdfDoc || editorArea.classList.contains('hidden')) return;
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(function () {
        renderPage(currentPage);
      }, 180);
    });

    // Helper: map visual top-left normalized box to pdf-lib page coordinates (handling CropBox + Rotation)
    function computePdfDrawOptions(page, item) {
      var crop = page.getCropBox();
      var rot = ((page.getRotation().angle || 0) % 360 + 360) % 360;

      // Visual dimensions as rendered by PDF.js (which applies rotation)
      var visW = (rot === 90 || rot === 270) ? crop.height : crop.width;
      var visH = (rot === 90 || rot === 270) ? crop.width : crop.height;

      var drawW = item.widthPct * visW;
      var drawH = drawW / (item.aspectRatio || 2.5);
      var vx = item.xPct * visW;
      var vyTop = item.yPct * visH;
      // Convert visual top-left to visual bottom-left
      var vyBottom = visH - (vyTop + drawH);

      if (rot === 0) {
        return {
          x: crop.x + vx,
          y: crop.y + vyBottom,
          width: drawW,
          height: drawH
        };
      } else if (rot === 90) {
        return {
          x: crop.x + (crop.width - vyBottom),
          y: crop.y + vx,
          width: drawW,
          height: drawH,
          rotate: PDFLib.degrees(90)
        };
      } else if (rot === 180) {
        return {
          x: crop.x + (crop.width - vx),
          y: crop.y + (crop.height - vyBottom),
          width: drawW,
          height: drawH,
          rotate: PDFLib.degrees(180)
        };
      } else {
        // 270 degrees
        return {
          x: crop.x + vyBottom,
          y: crop.y + (crop.height - vx),
          width: drawW,
          height: drawH,
          rotate: PDFLib.degrees(270)
        };
      }
    }

    // Download Signed PDF
    if (downloadBtn) {
      downloadBtn.addEventListener('click', async function () {
        hideAlert();
        if (!pdfBytes || !pdfDoc) {
          showAlert('Please upload a PDF document first.');
          return;
        }
        if (placements.length === 0) {
          showAlert('Please draw or upload at least one signature before downloading.');
          return;
        }

        var originalHtml = downloadBtn.innerHTML;
        downloadBtn.disabled = true;
        downloadBtn.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin" aria-hidden="true"></i> Signing PDF...';

        try {
          var pdfDocNew = await PDFLib.PDFDocument.load(pdfBytes, { ignoreEncryption: true });
          var pages = pdfDocNew.getPages();
          var embedCache = {};
          var signedPagesSet = {};

          for (var i = 0; i < placements.length; i++) {
            var item = placements[i];
            var pageIdx = item.pageNum - 1;
            if (pageIdx < 0 || pageIdx >= pages.length) continue;

            var embedded = embedCache[item.dataUrl];
            if (!embedded) {
              var imgBytes = dataUrlToUint8Array(item.dataUrl);
              embedded = await pdfDocNew.embedPng(imgBytes);
              embedCache[item.dataUrl] = embedded;
            }

            var targetPage = pages[pageIdx];
            var opts = computePdfDrawOptions(targetPage, item);
            targetPage.drawImage(embedded, opts);
            signedPagesSet[item.pageNum] = true;
          }

          var savedBytes = await pdfDocNew.save();
          var blob = new Blob([savedBytes], { type: 'application/pdf' });
          var blobUrl = URL.createObjectURL(blob);
          var cleanName = pdfFilename.replace(/\.pdf$/i, '') + '_signed_PDF_Mechanic.pdf';

          var a = document.createElement('a');
          a.href = blobUrl;
          a.download = cleanName;
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);

          var signedPageCount = Object.keys(signedPagesSet).length;
          showSuccess(
            'Signed ' + signedPageCount + (signedPageCount === 1 ? ' page' : ' pages') +
            ' (' + placements.length + (placements.length === 1 ? ' signature' : ' signatures') +
            ') · ' + formatBytes(savedBytes.byteLength),
            blobUrl,
            cleanName
          );
        } catch (err) {
          showAlert('Could not save signed PDF: ' + ((err && err.message) ? err.message : 'Unexpected error.'));
        } finally {
          downloadBtn.innerHTML = originalHtml;
          updateSignatureControls();
        }
      });
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();