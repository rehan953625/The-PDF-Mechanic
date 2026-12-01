/* Images to PDF Converter - 100% Client-Side Engine */
(function () {
  'use strict';

  var IMAGE_EXT_RE = /\.(jpe?g|png|webp|gif|bmp)$/i;
  var PX_TO_MM = 25.4 / 96;

  function init() {
    var uploadArea = document.getElementById('uploadArea');
    var fileInput = document.getElementById('fileInput');
    var addMoreBtn = document.getElementById('addMoreBtn');
    var clearAllBtn = document.getElementById('clearAllBtn');
    var loadingOverlay = document.getElementById('loading');
    var editorArea = document.getElementById('editorArea');
    var fileList = document.getElementById('fileList');
    var countBadge = document.getElementById('imageCountBadge');
    var convertBtn = document.getElementById('convertBtn');
    var resultArea = document.getElementById('resultArea');
    var resultMeta = document.getElementById('resultMeta');
    var downloadLink = document.getElementById('downloadLink');
    var convertMoreBtn = document.getElementById('convertMoreBtn');
    var statusAlert = document.getElementById('statusAlert');
    var statusAlertText = document.getElementById('statusAlertText');
    var pageSizeSelect = document.getElementById('pageSizeSelect');
    var orientationSelect = document.getElementById('orientationSelect');
    var marginSelect = document.getElementById('marginSelect');

    if (!uploadArea || !fileInput || !fileList) return;

    var imageQueue = [];
    var pdfBlobUrl = null;
    var isConverting = false;

    function showAlert(message, type) {
      if (!statusAlert || !statusAlertText) return;
      statusAlert.classList.remove('hidden', 'alert-error', 'alert-success', 'alert-info');
      statusAlert.classList.add(type === 'success' ? 'alert-success' : type === 'info' ? 'alert-info' : 'alert-error');
      statusAlertText.textContent = message;
    }

    function hideAlert() {
      if (!statusAlert) return;
      statusAlert.classList.add('hidden');
      if (statusAlertText) statusAlertText.textContent = '';
    }

    function formatBytes(bytes) {
      if (bytes < 1024) return bytes + ' B';
      if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
      return (bytes / (1024 * 1024)).toFixed(2) + ' MB';
    }

    function isValidImageFile(file) {
      var type = (file.type || '').toLowerCase();
      var name = file.name || '';
      if (type && type.indexOf('image/') === 0 && type !== 'image/svg+xml' && type.indexOf('heic') === -1 && type.indexOf('heif') === -1) {
        return true;
      }
      return IMAGE_EXT_RE.test(name);
    }

    function loadAndNormalizeImage(file) {
      return new Promise(function (resolve, reject) {
        var thumbUrl = URL.createObjectURL(file);
        var img = new Image();
        img.onload = function () {
          try {
            var w = img.naturalWidth || img.width;
            var h = img.naturalHeight || img.height;
            if (!w || !h) {
              URL.revokeObjectURL(thumbUrl);
              reject(new Error('Invalid image dimensions'));
              return;
            }
            var canvas = document.createElement('canvas');
            canvas.width = w;
            canvas.height = h;
            var ctx = canvas.getContext('2d');
            if (!ctx) {
              URL.revokeObjectURL(thumbUrl);
              reject(new Error('Canvas context unavailable'));
              return;
            }
            // Flatten transparent PNG/WebP onto white background so PDF pages never show black areas
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, w, h);
            ctx.drawImage(img, 0, 0, w, h);
            var jpegDataUrl = canvas.toDataURL('image/jpeg', 0.92);
            resolve({
              file: file,
              name: file.name || 'image.jpg',
              size: file.size,
              width: w,
              height: h,
              thumbUrl: thumbUrl,
              jpegDataUrl: jpegDataUrl
            });
          } catch (err) {
            URL.revokeObjectURL(thumbUrl);
            reject(err);
          }
        };
        img.onerror = function () {
          URL.revokeObjectURL(thumbUrl);
          reject(new Error('Could not decode image'));
        };
        img.src = thumbUrl;
      });
    }

    function revokePdfUrl() {
      if (pdfBlobUrl) {
        URL.revokeObjectURL(pdfBlobUrl);
        pdfBlobUrl = null;
      }
    }

    function revokeAllThumbs() {
      for (var i = 0; i < imageQueue.length; i++) {
        if (imageQueue[i].thumbUrl) {
          URL.revokeObjectURL(imageQueue[i].thumbUrl);
        }
      }
    }

    function updateOrientationControlState() {
      if (!pageSizeSelect || !orientationSelect) return;
      var isFit = pageSizeSelect.value === 'fit';
      orientationSelect.disabled = isFit;
      orientationSelect.classList.toggle('opacity-50', isFit);
    }

    function renderList() {
      fileList.textContent = '';

      if (countBadge) {
        countBadge.textContent = imageQueue.length + (imageQueue.length === 1 ? ' image' : ' images');
      }

      if (imageQueue.length === 0) {
        editorArea.classList.add('hidden');
        resultArea.classList.add('hidden');
        uploadArea.classList.remove('hidden');
        return;
      }

      uploadArea.classList.add('hidden');
      resultArea.classList.add('hidden');
      editorArea.classList.remove('hidden');

      imageQueue.forEach(function (item, index) {
        var row = document.createElement('div');
        row.className = 'img-queue-item';

        var left = document.createElement('div');
        left.className = 'flex items-center gap-3 min-w-0 flex-1';

        var num = document.createElement('span');
        num.className = 'img-queue-index';
        num.textContent = String(index + 1);

        var thumb = document.createElement('img');
        thumb.src = item.thumbUrl;
        thumb.alt = item.name;
        thumb.className = 'w-12 h-12 object-cover rounded-lg border border-slate-200 dark:border-slate-700 shrink-0 bg-white';

        var meta = document.createElement('div');
        meta.className = 'min-w-0 flex-1';

        var title = document.createElement('p');
        title.className = 'text-sm font-bold text-slate-900 dark:text-white truncate';
        title.textContent = item.name;

        var sub = document.createElement('p');
        sub.className = 'text-xs text-slate-500 dark:text-slate-400';
        sub.textContent = formatBytes(item.size) + ' · ' + item.width + ' × ' + item.height + ' px';

        meta.appendChild(title);
        meta.appendChild(sub);
        left.appendChild(num);
        left.appendChild(thumb);
        left.appendChild(meta);

        var actions = document.createElement('div');
        actions.className = 'flex items-center gap-1.5 shrink-0';

        var upBtn = document.createElement('button');
        upBtn.type = 'button';
        upBtn.className = 'img-act-btn';
        upBtn.title = 'Move up';
        upBtn.setAttribute('aria-label', 'Move ' + item.name + ' up');
        upBtn.disabled = index === 0;
        upBtn.innerHTML = '<i class="fa-solid fa-arrow-up" aria-hidden="true"></i>';
        upBtn.addEventListener('click', function () { moveItem(index, -1); });

        var downBtn = document.createElement('button');
        downBtn.type = 'button';
        downBtn.className = 'img-act-btn';
        downBtn.title = 'Move down';
        downBtn.setAttribute('aria-label', 'Move ' + item.name + ' down');
        downBtn.disabled = index === imageQueue.length - 1;
        downBtn.innerHTML = '<i class="fa-solid fa-arrow-down" aria-hidden="true"></i>';
        downBtn.addEventListener('click', function () { moveItem(index, 1); });

        var rmBtn = document.createElement('button');
        rmBtn.type = 'button';
        rmBtn.className = 'img-act-btn img-act-remove';
        rmBtn.title = 'Remove';
        rmBtn.setAttribute('aria-label', 'Remove ' + item.name);
        rmBtn.innerHTML = '<i class="fa-solid fa-xmark" aria-hidden="true"></i>';
        rmBtn.addEventListener('click', function () { removeItem(index); });

        actions.appendChild(upBtn);
        actions.appendChild(downBtn);
        actions.appendChild(rmBtn);

        row.appendChild(left);
        row.appendChild(actions);
        fileList.appendChild(row);
      });
    }

    function moveItem(index, dir) {
      var target = index + dir;
      if (target < 0 || target >= imageQueue.length) return;
      var tmp = imageQueue[index];
      imageQueue[index] = imageQueue[target];
      imageQueue[target] = tmp;
      renderList();
    }

    function removeItem(index) {
      var removed = imageQueue.splice(index, 1)[0];
      if (removed && removed.thumbUrl) {
        URL.revokeObjectURL(removed.thumbUrl);
      }
      renderList();
    }

    function resetAll() {
      revokeAllThumbs();
      revokePdfUrl();
      imageQueue = [];
      isConverting = false;
      fileInput.value = '';
      hideAlert();
      if (convertBtn) {
        convertBtn.disabled = false;
        convertBtn.innerHTML = '<i class="fa-solid fa-file-pdf" aria-hidden="true"></i> Convert to PDF';
      }
      renderList();
    }

    async function addFiles(fileListInput) {
      var files = Array.prototype.slice.call(fileListInput || []);
      if (!files.length) return;

      hideAlert();
      var skipped = [];
      var candidates = [];

      for (var i = 0; i < files.length; i++) {
        var f = files[i];
        if (!isValidImageFile(f)) {
          skipped.push((f.name || 'file') + ' (unsupported format)');
        } else if (f.size === 0) {
          skipped.push((f.name || 'file') + ' (empty 0-byte file)');
        } else {
          candidates.push(f);
        }
      }

      if (!candidates.length) {
        showAlert('No valid images found. Please select JPG, PNG, WebP, GIF, or BMP files (' + skipped.join(', ') + ').', 'error');
        return;
      }

      if (loadingOverlay) loadingOverlay.classList.remove('hidden');

      var failedDecode = [];
      for (var j = 0; j < candidates.length; j++) {
        try {
          var normalized = await loadAndNormalizeImage(candidates[j]);
          imageQueue.push(normalized);
        } catch (err) {
          failedDecode.push(candidates[j].name || 'image');
        }
      }

      if (loadingOverlay) loadingOverlay.classList.add('hidden');
      renderList();

      if (skipped.length || failedDecode.length) {
        var parts = [];
        if (skipped.length) parts.push('Skipped: ' + skipped.join(', '));
        if (failedDecode.length) parts.push('Could not decode: ' + failedDecode.join(', '));
        showAlert(parts.join('. ') + '.', imageQueue.length ? 'info' : 'error');
      }
    }

    function getPageSpec(item, pageSize, orientation, margin) {
      if (pageSize === 'fit') {
        var fitW = Math.max(20, item.width * PX_TO_MM);
        var fitH = Math.max(20, item.height * PX_TO_MM);
        return {
          orientation: fitW > fitH ? 'l' : 'p',
          format: [fitW, fitH],
          margin: 0
        };
      }
      var orient = orientation;
      if (orient === 'auto') {
        orient = item.width > item.height ? 'l' : 'p';
      }
      return {
        orientation: orient,
        format: pageSize,
        margin: margin
      };
    }

    async function convertToPDF() {
      if (isConverting) return;
      if (imageQueue.length === 0) {
        showAlert('Please add at least one image before converting to PDF.', 'error');
        return;
      }
      if (!window.jspdf || typeof window.jspdf.jsPDF !== 'function') {
        showAlert('The PDF engine (jsPDF) could not load. Please check your connection and reload the page.', 'error');
        return;
      }

      isConverting = true;
      hideAlert();
      if (convertBtn) {
        convertBtn.disabled = true;
        convertBtn.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin" aria-hidden="true"></i> Creating PDF...';
      }

      try {
        var jsPDFCtor = window.jspdf.jsPDF;
        var pageSize = pageSizeSelect ? pageSizeSelect.value : 'a4';
        var orientation = orientationSelect ? orientationSelect.value : 'auto';
        var margin = marginSelect ? parseFloat(marginSelect.value) || 0 : 10;

        var firstSpec = getPageSpec(imageQueue[0], pageSize, orientation, margin);
        var doc = new jsPDFCtor({
          orientation: firstSpec.orientation,
          unit: 'mm',
          format: firstSpec.format,
          compress: true
        });

        for (var i = 0; i < imageQueue.length; i++) {
          var item = imageQueue[i];
          var spec = getPageSpec(item, pageSize, orientation, margin);

          if (i > 0) {
            doc.addPage(spec.format, spec.orientation);
          }

          var pageW = doc.internal.pageSize.getWidth();
          var pageH = doc.internal.pageSize.getHeight();
          var m = Math.min(spec.margin, Math.min(pageW, pageH) * 0.25);
          var innerW = Math.max(1, pageW - m * 2);
          var innerH = Math.max(1, pageH - m * 2);

          var scale = Math.min(innerW / item.width, innerH / item.height);
          var drawW = item.width * scale;
          var drawH = item.height * scale;
          var x = (pageW - drawW) / 2;
          var y = (pageH - drawH) / 2;

          doc.addImage(item.jpegDataUrl, 'JPEG', x, y, drawW, drawH, undefined, 'FAST');
        }

        var pdfBlob = doc.output('blob');
        revokePdfUrl();
        pdfBlobUrl = URL.createObjectURL(pdfBlob);

        var baseName = imageQueue[0].name.replace(/\.[^.]+$/, '') || 'images';
        if (downloadLink) {
          downloadLink.href = pdfBlobUrl;
          downloadLink.download = baseName + '_PDF_Mechanic.pdf';
        }
        if (resultMeta) {
          resultMeta.textContent = imageQueue.length + (imageQueue.length === 1 ? ' page' : ' pages') + ' · ' + formatBytes(pdfBlob.size);
        }

        editorArea.classList.add('hidden');
        resultArea.classList.remove('hidden');
      } catch (err) {
        if (window.console && console.error) console.error(err);
        showAlert('Could not generate the PDF. Please verify your images and try again.', 'error');
      } finally {
        isConverting = false;
        if (convertBtn) {
          convertBtn.disabled = false;
          convertBtn.innerHTML = '<i class="fa-solid fa-file-pdf" aria-hidden="true"></i> Convert to PDF';
        }
      }
    }

    // Bind events
    uploadArea.addEventListener('click', function () { fileInput.click(); });
    uploadArea.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        fileInput.click();
      }
    });

    ['dragenter', 'dragover'].forEach(function (evtName) {
      uploadArea.addEventListener(evtName, function (e) {
        e.preventDefault();
        e.stopPropagation();
        uploadArea.classList.add('drag-active');
      });
    });
    ['dragleave', 'drop'].forEach(function (evtName) {
      uploadArea.addEventListener(evtName, function (e) {
        e.preventDefault();
        e.stopPropagation();
        uploadArea.classList.remove('drag-active');
      });
    });
    uploadArea.addEventListener('drop', function (e) {
      if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) {
        addFiles(e.dataTransfer.files);
      }
    });

    fileInput.addEventListener('change', function (e) {
      if (e.target.files && e.target.files.length) {
        addFiles(e.target.files);
      }
      fileInput.value = '';
    });

    if (addMoreBtn) {
      addMoreBtn.addEventListener('click', function () { fileInput.click(); });
    }
    if (clearAllBtn) {
      clearAllBtn.addEventListener('click', resetAll);
    }
    if (convertBtn) {
      convertBtn.addEventListener('click', convertToPDF);
    }
    if (convertMoreBtn) {
      convertMoreBtn.addEventListener('click', resetAll);
    }
    if (pageSizeSelect) {
      pageSizeSelect.addEventListener('change', updateOrientationControlState);
      updateOrientationControlState();
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();