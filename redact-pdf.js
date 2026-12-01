(function () {
  'use strict';

  var PDFJS_WORKER_SRC = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
  var MIN_MARK_SIZE = 1.5; // percent

  var selectedFile = null;
  var selectedBytes = null;
  var pdfJsDoc = null;
  var totalPages = 0;
  var currentPageNum = 1;
  var marksByPage = {};
  var lastBlobUrl = null;
  var isRedacting = false;

  var isDrawing = false;
  var drawStart = null;
  var draggingMark = null; // { idx, offsetX, offsetY }

  function $(id) {
    return document.getElementById(id);
  }

  function clamp(v, min, max) {
    return Math.max(min, Math.min(max, v));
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

  function destroyPdfJs() {
    if (pdfJsDoc) {
      try {
        pdfJsDoc.destroy();
      } catch (e) {}
      pdfJsDoc = null;
    }
  }

  function showFileError(message, linkObj) {
    var box = $('fileError');
    var txt = $('fileErrorText');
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

  function hideFileError() {
    var box = $('fileError');
    if (box) box.classList.add('hidden');
  }

  function isPdfFile(file) {
    if (!file) return false;
    return file.type === 'application/pdf' || /\.pdf$/i.test(file.name || '');
  }

  function getRedactFillColor() {
    var el = $('redactColorSelect');
    return el && el.value === 'white' ? '#ffffff' : '#000000';
  }

  function updateMarkSummary() {
    var totalMarks = 0;
    var pagesWithMarks = 0;
    var keys = Object.keys(marksByPage);
    for (var i = 0; i < keys.length; i++) {
      var list = marksByPage[keys[i]];
      if (list && list.length > 0) {
        totalMarks += list.length;
        pagesWithMarks++;
      }
    }

    var pageMarks = marksByPage[currentPageNum] || [];
    var undoBtn = $('undoMarkBtn');
    var clearBtn = $('clearPageBtn');
    if (undoBtn) undoBtn.disabled = pageMarks.length === 0;
    if (clearBtn) clearBtn.disabled = pageMarks.length === 0;

    var summary = $('markSummary');
    var btn = $('redactBtn');
    if (totalMarks === 0) {
      if (summary) summary.textContent = 'No redaction marks yet — drag over any text or image above.';
      if (btn) btn.disabled = true;
    } else {
      if (summary) {
        summary.textContent = totalMarks + (totalMarks === 1 ? ' mark' : ' marks') +
          ' across ' + pagesWithMarks + (pagesWithMarks === 1 ? ' page' : ' pages');
      }
      if (btn) btn.disabled = false;
    }
  }

  function renderMarksForCurrentPage() {
    var marksLayer = $('marksLayer');
    if (!marksLayer) return;
    marksLayer.textContent = '';

    var fill = getRedactFillColor();
    var marks = marksByPage[currentPageNum] || [];

    marks.forEach(function (mark, idx) {
      var el = document.createElement('div');
      el.className = 'redact-mark' + (fill === '#ffffff' ? ' is-white' : '');
      el.style.left = mark.x + '%';
      el.style.top = mark.y + '%';
      el.style.width = mark.width + '%';
      el.style.height = mark.height + '%';
      el.dataset.idx = String(idx);

      var delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'redact-mark-delete';
      delBtn.textContent = '×';
      delBtn.setAttribute('aria-label', 'Remove redaction mark ' + (idx + 1));
      delBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        marksByPage[currentPageNum].splice(idx, 1);
        renderMarksForCurrentPage();
        updateMarkSummary();
      });

      el.appendChild(delBtn);
      marksLayer.appendChild(el);
    });
  }

  async function renderCurrentPage() {
    if (!pdfJsDoc) return;
    var page = await pdfJsDoc.getPage(currentPageNum);
    var viewport = page.getViewport({ scale: 1.5 });
    var canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.floor(viewport.width));
    canvas.height = Math.max(1, Math.floor(viewport.height));
    var ctx = canvas.getContext('2d', { alpha: false });
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport: viewport }).promise;

    var pageImg = $('pageImg');
    if (pageImg) pageImg.src = canvas.toDataURL('image/jpeg', 0.9);

    canvas.width = 0;
    canvas.height = 0;
    if (page.cleanup) page.cleanup();

    if ($('pageIndicator')) $('pageIndicator').textContent = 'Page ' + currentPageNum + ' of ' + totalPages;
    if ($('prevPageBtn')) $('prevPageBtn').disabled = currentPageNum <= 1;
    if ($('nextPageBtn')) $('nextPageBtn').disabled = currentPageNum >= totalPages;

    renderMarksForCurrentPage();
    updateMarkSummary();
  }

  async function processFile(file) {
    hideFileError();
    if (!file) return;

    if (!isPdfFile(file)) {
      showFileError('"' + file.name + '" does not look like a PDF file. Please choose a .pdf file.');
      return;
    }
    if (file.size === 0) {
      showFileError('"' + file.name + '" is empty (0 bytes). Please choose a valid PDF.');
      return;
    }
    if (typeof window.pdfjsLib === 'undefined') {
      showFileError('PDF viewer library failed to load. Please check your connection and refresh the page.');
      return;
    }

    window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_SRC;

    try {
      destroyPdfJs();
      revokeLastBlob();

      var bytes = new Uint8Array(await file.arrayBuffer());
      var loadingTask = window.pdfjsLib.getDocument({ data: bytes.slice(0) });
      pdfJsDoc = await loadingTask.promise;

      selectedFile = file;
      selectedBytes = bytes;
      totalPages = pdfJsDoc.numPages;
      currentPageNum = 1;
      marksByPage = {};

      $('fileName').textContent = file.name + ' (' + formatBytes(file.size) + ')';
      $('uploadArea').classList.remove('drag-active');
      $('uploadArea').classList.add('hidden');
      $('resultArea').classList.add('hidden');
      $('redactArea').classList.remove('hidden');

      await renderCurrentPage();
    } catch (err) {
      destroyPdfJs();
      selectedFile = null;
      selectedBytes = null;
      var errName = err && err.name ? String(err.name) : '';
      var errMsg = err && err.message ? String(err.message) : '';
      if (errName === 'PasswordException' || /password/i.test(errMsg)) {
        showFileError(
          'This PDF is password-protected. Please unlock it first before redacting.',
          { href: 'unlock-pdf.html', label: 'Unlock PDF →' }
        );
      } else {
        showFileError('This PDF could not be opened. It may be corrupted or unsupported.');
      }
    }
  }

  function cancelActivePointer() {
    isDrawing = false;
    drawStart = null;
    draggingMark = null;
    var preview = $('drawPreview');
    if (preview) preview.classList.add('hidden');
  }

  function wireWorkspacePointerEvents() {
    var workspace = $('redactWorkspace');
    if (!workspace) return;

    workspace.addEventListener('pointerdown', function (e) {
      if (e.target.closest('.redact-mark-delete')) return;
      var rect = workspace.getBoundingClientRect();
      if (!rect.width || !rect.height) return;

      var xPct = clamp(((e.clientX - rect.left) / rect.width) * 100, 0, 100);
      var yPct = clamp(((e.clientY - rect.top) / rect.height) * 100, 0, 100);

      var existing = e.target.closest('.redact-mark');
      if (existing && existing.dataset.idx != null) {
        var idx = parseInt(existing.dataset.idx, 10);
        var mark = (marksByPage[currentPageNum] || [])[idx];
        if (mark) {
          draggingMark = {
            idx: idx,
            offsetX: xPct - mark.x,
            offsetY: yPct - mark.y
          };
          try { workspace.setPointerCapture(e.pointerId); } catch (err) {}
          return;
        }
      }

      isDrawing = true;
      drawStart = { xPct: xPct, yPct: yPct };
      try { workspace.setPointerCapture(e.pointerId); } catch (err) {}
    });

    workspace.addEventListener('pointermove', function (e) {
      if (!isDrawing && !draggingMark) return;
      var rect = workspace.getBoundingClientRect();
      if (!rect.width || !rect.height) return;

      var curX = clamp(((e.clientX - rect.left) / rect.width) * 100, 0, 100);
      var curY = clamp(((e.clientY - rect.top) / rect.height) * 100, 0, 100);

      if (draggingMark) {
        var list = marksByPage[currentPageNum] || [];
        var m = list[draggingMark.idx];
        if (!m) return;
        m.x = clamp(curX - draggingMark.offsetX, 0, 100 - m.width);
        m.y = clamp(curY - draggingMark.offsetY, 0, 100 - m.height);
        var el = $('marksLayer').querySelector('.redact-mark[data-idx="' + draggingMark.idx + '"]');
        if (el) {
          el.style.left = m.x + '%';
          el.style.top = m.y + '%';
        }
        return;
      }

      var left = Math.min(drawStart.xPct, curX);
      var top = Math.min(drawStart.yPct, curY);
      var width = Math.abs(curX - drawStart.xPct);
      var height = Math.abs(curY - drawStart.yPct);

      var preview = $('drawPreview');
      if (preview) {
        preview.classList.remove('hidden');
        preview.style.left = left + '%';
        preview.style.top = top + '%';
        preview.style.width = width + '%';
        preview.style.height = height + '%';
      }
    });

    workspace.addEventListener('pointerup', function (e) {
      if (draggingMark) {
        draggingMark = null;
        return;
      }
      if (!isDrawing || !drawStart) return;

      var rect = workspace.getBoundingClientRect();
      var curX = clamp(((e.clientX - rect.left) / rect.width) * 100, 0, 100);
      var curY = clamp(((e.clientY - rect.top) / rect.height) * 100, 0, 100);

      var left = Math.min(drawStart.xPct, curX);
      var top = Math.min(drawStart.yPct, curY);
      var width = Math.abs(curX - drawStart.xPct);
      var height = Math.abs(curY - drawStart.yPct);

      cancelActivePointer();

      if (width < MIN_MARK_SIZE || height < MIN_MARK_SIZE) return;
      if (!marksByPage[currentPageNum]) marksByPage[currentPageNum] = [];
      marksByPage[currentPageNum].push({ x: left, y: top, width: width, height: height });
      renderMarksForCurrentPage();
      updateMarkSummary();
    });

    workspace.addEventListener('pointercancel', cancelActivePointer);
    workspace.addEventListener('lostpointercapture', cancelActivePointer);
  }

  async function startRedaction() {
    if (!selectedFile || !selectedBytes || !pdfJsDoc || isRedacting) return;
    hideFileError();

    if (typeof window.PDFLib === 'undefined' || !window.PDFLib.PDFDocument) {
      showFileError('PDF builder library failed to load. Please check your connection and refresh the page.');
      return;
    }

    isRedacting = true;
    $('redactBtn').classList.add('hidden');
    $('progressContainer').classList.remove('hidden');
    var progressText = $('progressText');

    try {
      var PDFDocument = window.PDFLib.PDFDocument;
      var srcDoc = await PDFDocument.load(selectedBytes.slice(0));
      var outputDoc = await PDFDocument.create();

      var RENDER_SCALE = 2.0;
      var fillColor = getRedactFillColor();
      var redactedPageCount = 0;
      var totalMarkCount = 0;

      for (var i = 1; i <= totalPages; i++) {
        var marks = marksByPage[i] || [];
        if (progressText) {
          progressText.textContent = 'Processing page ' + i + ' of ' + totalPages + '...';
        }

        if (marks.length > 0) {
          redactedPageCount++;
          totalMarkCount += marks.length;

          var page = await pdfJsDoc.getPage(i);
          var viewport = page.getViewport({ scale: RENDER_SCALE });
          var canvas = document.createElement('canvas');
          canvas.width = Math.max(1, Math.floor(viewport.width));
          canvas.height = Math.max(1, Math.floor(viewport.height));
          var ctx = canvas.getContext('2d', { alpha: false });

          // Always fill white first so transparent PDFs never render black in JPEG
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          await page.render({ canvasContext: ctx, viewport: viewport }).promise;

          // Burn solid redaction boxes directly into the flattened pixels
          ctx.fillStyle = fillColor;
          for (var m = 0; m < marks.length; m++) {
            var mk = marks[m];
            ctx.fillRect(
              (mk.x / 100) * canvas.width,
              (mk.y / 100) * canvas.height,
              (mk.width / 100) * canvas.width,
              (mk.height / 100) * canvas.height
            );
          }

          var jpgBlob = await new Promise(function (resolve, reject) {
            canvas.toBlob(function (b) {
              if (b) resolve(b);
              else reject(new Error('Canvas encoding failed'));
            }, 'image/jpeg', 0.92);
          });

          var imgBytes = new Uint8Array(await jpgBlob.arrayBuffer());
          var embeddedImg = await outputDoc.embedJpg(imgBytes);

          var pageW = canvas.width / RENDER_SCALE;
          var pageH = canvas.height / RENDER_SCALE;
          var newPage = outputDoc.addPage([pageW, pageH]);
          newPage.drawImage(embeddedImg, { x: 0, y: 0, width: pageW, height: pageH });

          canvas.width = 0;
          canvas.height = 0;
          if (page.cleanup) page.cleanup();
        } else {
          var copied = await outputDoc.copyPages(srcDoc, [i - 1]);
          outputDoc.addPage(copied[0]);
        }
      }

      var scrubMeta = $('scrubMetaCheck') ? $('scrubMetaCheck').checked : true;
      if (scrubMeta) {
        outputDoc.setTitle('');
        outputDoc.setAuthor('');
        outputDoc.setSubject('');
        outputDoc.setKeywords([]);
        outputDoc.setCreator('');
        outputDoc.setProducer('');
      }

      if (progressText) progressText.textContent = 'Finalizing permanently redacted PDF...';
      var outputBytes = await outputDoc.save();
      var pdfBlob = new Blob([outputBytes], { type: 'application/pdf' });

      revokeLastBlob();
      lastBlobUrl = URL.createObjectURL(pdfBlob);

      var baseName = (selectedFile.name || 'document').replace(/\.pdf$/i, '').trim() || 'document';
      var link = $('downloadLink');
      link.href = lastBlobUrl;
      link.download = baseName + '_redacted.pdf';

      if ($('statPages')) $('statPages').textContent = redactedPageCount + ' / ' + totalPages;
      if ($('statMarks')) $('statMarks').textContent = String(totalMarkCount);
      if ($('statSize')) $('statSize').textContent = formatBytes(pdfBlob.size);

      $('redactArea').classList.add('hidden');
      $('resultArea').classList.remove('hidden');
    } catch (err) {
      showFileError(
        'Could not complete redaction on this PDF. If it is password-protected, unlock it first.',
        { href: 'unlock-pdf.html', label: 'Unlock PDF →' }
      );
    } finally {
      isRedacting = false;
      $('progressContainer').classList.add('hidden');
      $('redactBtn').classList.remove('hidden');
    }
  }

  function backToMarks() {
    $('resultArea').classList.add('hidden');
    $('redactArea').classList.remove('hidden');
  }

  function resetTool() {
    cancelActivePointer();
    destroyPdfJs();
    revokeLastBlob();
    selectedFile = null;
    selectedBytes = null;
    totalPages = 0;
    currentPageNum = 1;
    marksByPage = {};
    isRedacting = false;
    hideFileError();

    var fi = $('fileInput');
    if (fi) fi.value = '';
    if ($('marksLayer')) $('marksLayer').textContent = '';
    if ($('pageImg')) $('pageImg').removeAttribute('src');

    $('uploadArea').classList.remove('hidden');
    $('redactArea').classList.add('hidden');
    $('resultArea').classList.add('hidden');
    $('redactBtn').classList.remove('hidden');
    $('redactBtn').disabled = true;
    $('progressContainer').classList.add('hidden');
  }

  function init() {
    var uploadArea = $('uploadArea');
    var fileInput = $('fileInput');

    if (uploadArea && fileInput) {
      uploadArea.addEventListener('click', function () { fileInput.click(); });
      uploadArea.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          fileInput.click();
        }
      });
      uploadArea.addEventListener('dragover', function (e) {
        e.preventDefault();
        uploadArea.classList.add('drag-active');
      });
      uploadArea.addEventListener('dragleave', function (e) {
        if (!uploadArea.contains(e.relatedTarget)) {
          uploadArea.classList.remove('drag-active');
        }
      });
      uploadArea.addEventListener('drop', function (e) {
        e.preventDefault();
        uploadArea.classList.remove('drag-active');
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

    wireWorkspacePointerEvents();

    if ($('prevPageBtn')) {
      $('prevPageBtn').addEventListener('click', function () {
        if (currentPageNum > 1) {
          currentPageNum--;
          renderCurrentPage();
        }
      });
    }
    if ($('nextPageBtn')) {
      $('nextPageBtn').addEventListener('click', function () {
        if (currentPageNum < totalPages) {
          currentPageNum++;
          renderCurrentPage();
        }
      });
    }
    if ($('undoMarkBtn')) {
      $('undoMarkBtn').addEventListener('click', function () {
        var list = marksByPage[currentPageNum];
        if (list && list.length > 0) {
          list.pop();
          renderMarksForCurrentPage();
          updateMarkSummary();
        }
      });
    }
    if ($('clearPageBtn')) {
      $('clearPageBtn').addEventListener('click', function () {
        marksByPage[currentPageNum] = [];
        renderMarksForCurrentPage();
        updateMarkSummary();
      });
    }
    if ($('redactColorSelect')) {
      $('redactColorSelect').addEventListener('change', renderMarksForCurrentPage);
    }
    if ($('redactBtn')) $('redactBtn').addEventListener('click', startRedaction);
    if ($('removeFileBtn')) $('removeFileBtn').addEventListener('click', resetTool);
    if ($('backToMarksBtn')) $('backToMarksBtn').addEventListener('click', backToMarks);
    if ($('redactAnotherBtn')) $('redactAnotherBtn').addEventListener('click', resetTool);

    window.addEventListener('beforeunload', function () {
      destroyPdfJs();
      revokeLastBlob();
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();