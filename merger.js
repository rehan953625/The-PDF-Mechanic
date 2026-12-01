/* Offline PDF Merger Engine - 100% Client-Side */
(function () {
  'use strict';

  var PDFJS_WORKER_SRC = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';

  function init() {
    var uploadArea = document.getElementById('uploadArea');
    var fileInput = document.getElementById('fileInput');
    var addMoreBtn = document.getElementById('addMoreBtn');
    var clearAllBtn = document.getElementById('clearAllBtn');
    var loadingOverlay = document.getElementById('loading');
    var editorArea = document.getElementById('editorArea');
    var fileList = document.getElementById('fileList');
    var queueSummary = document.getElementById('queueSummary');
    var mergeBtn = document.getElementById('mergeBtn');
    var resultArea = document.getElementById('resultArea');
    var resultMeta = document.getElementById('resultMeta');
    var downloadLink = document.getElementById('downloadLink');
    var resetBtn = document.getElementById('resetBtn');
    var fileError = document.getElementById('fileError');
    var fileErrorText = document.getElementById('fileErrorText');

    if (!uploadArea || !fileInput || !fileList) return;

    var fileQueue = [];
    var mergedBlobUrl = null;
    var isMerging = false;

    function configurePdfJsWorker() {
      if (window.pdfjsLib && window.pdfjsLib.GlobalWorkerOptions && !window.pdfjsLib.GlobalWorkerOptions.workerSrc) {
        window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_SRC;
      }
    }

    function showFileError(message, showUnlockLink) {
      if (!fileError || !fileErrorText) return;
      fileErrorText.textContent = message;
      if (showUnlockLink) {
        var link = document.createElement('a');
        link.href = 'unlock-pdf.html';
        link.className = 'underline font-bold ml-1';
        link.textContent = 'Unlock PDF offline first';
        fileErrorText.appendChild(document.createTextNode(' '));
        fileErrorText.appendChild(link);
        fileErrorText.appendChild(document.createTextNode('.'));
      }
      fileError.classList.remove('hidden');
    }

    function hideFileError() {
      if (!fileError) return;
      fileError.classList.add('hidden');
      if (fileErrorText) fileErrorText.textContent = '';
    }

    function formatBytes(bytes) {
      if (bytes < 1024) return bytes + ' B';
      if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
      return (bytes / (1024 * 1024)).toFixed(2) + ' MB';
    }

    function revokeMergedUrl() {
      if (mergedBlobUrl) {
        URL.revokeObjectURL(mergedBlobUrl);
        mergedBlobUrl = null;
      }
    }

    function restoreMergeButton() {
      if (!mergeBtn) return;
      mergeBtn.disabled = false;
      mergeBtn.classList.remove('opacity-70', 'cursor-not-allowed');
      mergeBtn.innerHTML = 'Merge PDF <i class="fa-solid fa-arrow-right" aria-hidden="true"></i>';
    }

    function resetTool() {
      revokeMergedUrl();
      fileQueue = [];
      isMerging = false;
      fileInput.value = '';
      hideFileError();
      restoreMergeButton();
      if (loadingOverlay) loadingOverlay.classList.add('hidden');
      if (resultArea) resultArea.classList.add('hidden');
      if (editorArea) editorArea.classList.add('hidden');
      if (uploadArea) uploadArea.classList.remove('hidden');
      renderList();
    }

    async function inspectAndThumbnail(file) {
      if (!window.pdfjsLib || typeof window.pdfjsLib.getDocument !== 'function') {
        return { thumbnail: null, pages: null, encrypted: false };
      }
      configurePdfJsWorker();
      var pdf = null;
      try {
        var arrayBuffer = await file.arrayBuffer();
        var loadingTask = window.pdfjsLib.getDocument({ data: new Uint8Array(arrayBuffer) });
        pdf = await loadingTask.promise;
        var numPages = pdf.numPages;
        var page = await pdf.getPage(1);
        var viewport = page.getViewport({ scale: 0.25 });
        var canvas = document.createElement('canvas');
        var ctx = canvas.getContext('2d');
        canvas.width = viewport.width;
        canvas.height = viewport.height;
        await page.render({ canvasContext: ctx, viewport: viewport }).promise;
        return { thumbnail: canvas.toDataURL('image/jpeg', 0.8), pages: numPages, encrypted: false };
      } catch (err) {
        var isPwd = (err && err.name === 'PasswordException') || /password|encrypt/i.test(String((err && err.message) || ''));
        return { thumbnail: null, pages: null, encrypted: isPwd };
      } finally {
        if (pdf) {
          try { await pdf.destroy(); } catch (e) {}
        }
      }
    }

    function renderList() {
      fileList.textContent = '';

      var totalPages = 0;
      var hasPageCounts = true;
      for (var k = 0; k < fileQueue.length; k++) {
        if (typeof fileQueue[k].pages === 'number') totalPages += fileQueue[k].pages;
        else hasPageCounts = false;
      }
      if (queueSummary) {
        var summaryTxt = fileQueue.length + (fileQueue.length === 1 ? ' file' : ' files');
        if (hasPageCounts && totalPages > 0) {
          summaryTxt += ' · ' + totalPages + (totalPages === 1 ? ' page total' : ' pages total');
        }
        queueSummary.textContent = summaryTxt;
      }

      if (fileQueue.length === 0) {
        editorArea.classList.add('hidden');
        resultArea.classList.add('hidden');
        uploadArea.classList.remove('hidden');
        return;
      }

      uploadArea.classList.add('hidden');
      resultArea.classList.add('hidden');
      editorArea.classList.remove('hidden');

      fileQueue.forEach(function (item, index) {
        var row = document.createElement('div');
        row.className = 'pdf-queue-item';

        var left = document.createElement('div');
        left.className = 'flex items-center gap-3 min-w-0 flex-1';

        var badge = document.createElement('span');
        badge.className = 'pdf-queue-index';
        badge.textContent = String(index + 1);

        var thumbWrap = document.createElement('div');
        thumbWrap.className = 'shrink-0';
        if (item.thumbnail) {
          var img = document.createElement('img');
          img.src = item.thumbnail;
          img.alt = item.file.name;
          img.className = 'w-10 h-14 object-cover rounded border border-slate-200 dark:border-slate-700 bg-white';
          thumbWrap.appendChild(img);
        } else {
          var iconBox = document.createElement('div');
          iconBox.className = 'w-10 h-14 rounded border border-slate-200 dark:border-slate-700 bg-slate-100 dark:bg-slate-800 flex items-center justify-center';
          iconBox.innerHTML = '<i class="fa-solid fa-file-pdf text-lg text-rose-500" aria-hidden="true"></i>';
          thumbWrap.appendChild(iconBox);
        }

        var meta = document.createElement('div');
        meta.className = 'min-w-0 flex-1';

        var nameEl = document.createElement('p');
        nameEl.className = 'text-sm font-bold text-slate-900 dark:text-white truncate';
        nameEl.textContent = item.file.name;

        var infoEl = document.createElement('p');
        infoEl.className = 'text-xs text-slate-500 dark:text-slate-400';
        var infoStr = formatBytes(item.file.size);
        if (typeof item.pages === 'number') {
          infoStr += ' · ' + item.pages + (item.pages === 1 ? ' page' : ' pages');
        }
        if (item.encrypted) {
          infoStr += ' · Password-protected';
        }
        infoEl.textContent = infoStr;

        meta.appendChild(nameEl);
        meta.appendChild(infoEl);
        left.appendChild(badge);
        left.appendChild(thumbWrap);
        left.appendChild(meta);

        var actions = document.createElement('div');
        actions.className = 'flex items-center gap-1.5 shrink-0';

        var upBtn = document.createElement('button');
        upBtn.type = 'button';
        upBtn.className = 'pdf-act-btn';
        upBtn.title = 'Move up';
        upBtn.setAttribute('aria-label', 'Move ' + item.file.name + ' up');
        upBtn.disabled = index === 0;
        upBtn.innerHTML = '<i class="fa-solid fa-arrow-up" aria-hidden="true"></i>';
        upBtn.addEventListener('click', function () { moveItem(index, -1); });

        var downBtn = document.createElement('button');
        downBtn.type = 'button';
        downBtn.className = 'pdf-act-btn';
        downBtn.title = 'Move down';
        downBtn.setAttribute('aria-label', 'Move ' + item.file.name + ' down');
        downBtn.disabled = index === fileQueue.length - 1;
        downBtn.innerHTML = '<i class="fa-solid fa-arrow-down" aria-hidden="true"></i>';
        downBtn.addEventListener('click', function () { moveItem(index, 1); });

        var rmBtn = document.createElement('button');
        rmBtn.type = 'button';
        rmBtn.className = 'pdf-act-btn pdf-act-remove';
        rmBtn.title = 'Remove';
        rmBtn.setAttribute('aria-label', 'Remove ' + item.file.name);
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
      if (target < 0 || target >= fileQueue.length) return;
      var tmp = fileQueue[index];
      fileQueue[index] = fileQueue[target];
      fileQueue[target] = tmp;
      renderList();
    }

    function removeItem(index) {
      fileQueue.splice(index, 1);
      hideFileError();
      renderList();
    }

    async function handleFiles(rawFiles) {
      hideFileError();
      var allFiles = Array.prototype.slice.call(rawFiles || []);
      if (!allFiles.length) return;

      var validFiles = [];
      var skippedInvalid = 0;
      var skippedEmpty = 0;

      for (var i = 0; i < allFiles.length; i++) {
        var f = allFiles[i];
        var isPdf = f.type === 'application/pdf' || /\.pdf$/i.test(f.name || '');
        if (!isPdf) {
          skippedInvalid++;
        } else if (f.size === 0) {
          skippedEmpty++;
        } else {
          validFiles.push(f);
        }
      }

      if (!validFiles.length) {
        if (skippedEmpty && !skippedInvalid) {
          showFileError('The selected PDF file is empty (0 bytes). Please select valid PDF documents.');
        } else {
          showFileError('No valid PDF files found. Please select one or more .pdf files.');
        }
        return;
      }

      uploadArea.classList.add('hidden');
      resultArea.classList.add('hidden');
      loadingOverlay.classList.remove('hidden');

      var encryptedNames = [];
      for (var j = 0; j < validFiles.length; j++) {
        var info = await inspectAndThumbnail(validFiles[j]);
        if (info.encrypted) encryptedNames.push(validFiles[j].name);
        fileQueue.push({
          file: validFiles[j],
          thumbnail: info.thumbnail,
          pages: info.pages,
          encrypted: info.encrypted
        });
      }

      loadingOverlay.classList.add('hidden');
      renderList();

      if (encryptedNames.length) {
        showFileError('Password-protected PDF detected (' + encryptedNames.join(', ') + '). Remove it or', true);
      } else if (skippedInvalid || skippedEmpty) {
        showFileError((skippedInvalid + skippedEmpty) + ' non-PDF or empty file(s) skipped. Loaded ' + validFiles.length + ' PDF file(s).');
      }
    }

    async function mergePDFs() {
      if (isMerging) return;
      if (fileQueue.length < 2) {
        showFileError('Please add at least 2 PDF files to merge.');
        return;
      }
      if (!window.PDFLib || !window.PDFLib.PDFDocument) {
        showFileError('The PDF merge engine (pdf-lib) could not load. Please check your connection and reload the page.');
        return;
      }

      isMerging = true;
      hideFileError();
      if (mergeBtn) {
        mergeBtn.disabled = true;
        mergeBtn.classList.add('opacity-70', 'cursor-not-allowed');
        mergeBtn.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin" aria-hidden="true"></i> Merging...';
      }

      var currentFileName = '';
      try {
        var PDFDocument = window.PDFLib.PDFDocument;
        var mergedPdf = await PDFDocument.create();
        var totalMergedPages = 0;

        for (var i = 0; i < fileQueue.length; i++) {
          var item = fileQueue[i];
          currentFileName = item.file.name;
          var arrayBuffer = await item.file.arrayBuffer();
          var srcPdf = await PDFDocument.load(arrayBuffer);
          var copiedPages = await mergedPdf.copyPages(srcPdf, srcPdf.getPageIndices());
          for (var p = 0; p < copiedPages.length; p++) {
            mergedPdf.addPage(copiedPages[p]);
            totalMergedPages++;
          }
        }

        var pdfBytes = await mergedPdf.save();
        var blob = new Blob([pdfBytes], { type: 'application/pdf' });
        revokeMergedUrl();
        mergedBlobUrl = URL.createObjectURL(blob);

        var baseName = fileQueue[0].file.name.replace(/\.pdf$/i, '') || 'document';
        if (downloadLink) {
          downloadLink.href = mergedBlobUrl;
          downloadLink.download = baseName + '_merged_PDF_Mechanic.pdf';
        }
        if (resultMeta) {
          resultMeta.textContent = fileQueue.length + ' files combined · ' + totalMergedPages + (totalMergedPages === 1 ? ' page' : ' pages') + ' · ' + formatBytes(blob.size);
        }

        editorArea.classList.add('hidden');
        resultArea.classList.remove('hidden');
      } catch (err) {
        if (window.console && console.error) console.error('Merge error:', err);
        var msg = String((err && err.message) || '');
        if (/encrypt|password/i.test(msg)) {
          showFileError('"' + currentFileName + '" is encrypted or password-protected and cannot be merged.', true);
        } else {
          showFileError('Could not merge "' + currentFileName + '". It may be damaged or unsupported.');
        }
      } finally {
        isMerging = false;
        restoreMergeButton();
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
        handleFiles(e.dataTransfer.files);
      }
    });

    fileInput.addEventListener('change', function (e) {
      if (e.target.files && e.target.files.length) {
        handleFiles(e.target.files);
      }
      fileInput.value = '';
    });

    if (addMoreBtn) addMoreBtn.addEventListener('click', function () { fileInput.click(); });
    if (clearAllBtn) clearAllBtn.addEventListener('click', resetTool);
    if (mergeBtn) mergeBtn.addEventListener('click', mergePDFs);
    if (resetBtn) resetBtn.addEventListener('click', resetTool);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();