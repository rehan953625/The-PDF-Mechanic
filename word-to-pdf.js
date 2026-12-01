(function () {
  'use strict';

  var currentFile = null;
  var currentBaseName = 'document';
  var renderToken = 0;
  var directLibPromise = null;

  var HTML2CANVAS_CDN = 'https://cdnjs.cloudflare.com/ajax/libs/html2canvas/1.4.1/html2canvas.min.js';
  var JSPDF_CDN = 'https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js';

  function $(id) {
    return document.getElementById(id);
  }

  function formatBytes(bytes) {
    if (!bytes || bytes < 1024) return (bytes || 0) + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / (1024 * 1024)).toFixed(2) + ' MB';
  }

  function sanitizeBaseName(filename) {
    var base = String(filename || 'document').replace(/\.docx$/i, '');
    base = base.replace(/[\\/:*?"<>|]+/g, '-').trim();
    return base || 'document';
  }

  function showFileError(message) {
    var box = $('fileError');
    var txt = $('fileErrorText');
    if (txt) txt.textContent = message;
    if (box) box.classList.remove('hidden');
  }

  function hideFileError() {
    var box = $('fileError');
    if (box) box.classList.add('hidden');
  }

  function setStatus(message) {
    var el = $('exportStatus');
    if (!el) return;
    if (!message) {
      el.textContent = '';
      el.classList.add('hidden');
    } else {
      el.textContent = message;
      el.classList.remove('hidden');
    }
  }

  function setView(view) {
    var uploadArea = $('uploadArea');
    var loadingArea = $('loadingArea');
    var previewArea = $('previewArea');
    if (uploadArea) uploadArea.classList.toggle('hidden', view !== 'upload');
    if (loadingArea) loadingArea.classList.toggle('hidden', view !== 'loading');
    if (previewArea) {
      previewArea.classList.toggle('hidden', view !== 'preview');
      previewArea.classList.toggle('flex', view === 'preview');
    }
  }

  function resetTool(keepError) {
    renderToken += 1;
    currentFile = null;
    currentBaseName = 'document';
    if (!keepError) hideFileError();
    setStatus('');
    var fileInput = $('fileInput');
    if (fileInput) fileInput.value = '';
    var container = $('doc-container');
    if (container) container.innerHTML = '';
    var meta = $('fileMeta');
    if (meta) meta.textContent = '';
    setView('upload');
  }

  function isZipHeader(arrayBuffer) {
    if (!arrayBuffer || arrayBuffer.byteLength < 4) return false;
    var view = new Uint8Array(arrayBuffer, 0, 4);
    return view[0] === 0x50 && view[1] === 0x4b; // 'PK'
  }

  function processSelectedFile(file) {
    hideFileError();
    setStatus('');
    if (!file) return;

    var nameLower = (file.name || '').toLowerCase();
    var validMime = file.type === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    var isDocxExt = nameLower.endsWith('.docx');

    if (nameLower.endsWith('.doc') && !isDocxExt) {
      var inputEl = $('fileInput');
      if (inputEl) inputEl.value = '';
      showFileError('"' + file.name + '" uses the legacy .doc format. Re-save it as a modern .docx file in Word or LibreOffice first, then try again.');
      return;
    }

    if (!validMime && !isDocxExt) {
      var fi = $('fileInput');
      if (fi) fi.value = '';
      showFileError('"' + file.name + '" does not look like a Word (.docx) file. Please select a valid .docx document.');
      return;
    }

    if (file.size === 0) {
      var fiZero = $('fileInput');
      if (fiZero) fiZero.value = '';
      showFileError('"' + file.name + '" is empty (0 bytes). Please choose a non-empty .docx file.');
      return;
    }

    if (typeof window.docx === 'undefined' || typeof window.docx.renderAsync !== 'function') {
      var fiLib = $('fileInput');
      if (fiLib) fiLib.value = '';
      showFileError('The offline Word renderer is still loading or blocked by your network. Please wait a moment or check your connection, then try again.');
      return;
    }

    currentFile = file;
    currentBaseName = sanitizeBaseName(file.name);
    var token = ++renderToken;

    var fileNameEl = $('fileName');
    if (fileNameEl) fileNameEl.textContent = file.name;
    var fileMetaEl = $('fileMeta');
    if (fileMetaEl) fileMetaEl.textContent = formatBytes(file.size);

    setView('loading');

    var container = $('doc-container');
    if (container) container.innerHTML = '';

    var readPromise = typeof file.arrayBuffer === 'function'
      ? file.arrayBuffer()
      : new Promise(function (resolve, reject) {
          var reader = new FileReader();
          reader.onload = function (evt) { resolve(evt.target.result); };
          reader.onerror = function () { reject(new Error('Could not read file from disk.')); };
          reader.readAsArrayBuffer(file);
        });

    readPromise
      .then(function (arrayBuffer) {
        if (token !== renderToken) return null;

        if (!isZipHeader(arrayBuffer)) {
          throw new Error('INVALID_DOCX_SIGNATURE');
        }

        var options = {
          className: 'docx_content',
          inWrapper: true,
          ignoreWidth: false,
          ignoreHeight: false,
          breakPages: true,
          useBase64URL: true
        };

        return window.docx.renderAsync(arrayBuffer, container, null, options);
      })
      .then(function (result) {
        if (token !== renderToken || result === null) return;

        var sections = container ? container.querySelectorAll('.docx_content-wrapper > section, section.docx_content') : [];
        var pageCount = sections && sections.length ? sections.length : 1;
        if (fileMetaEl) {
          fileMetaEl.textContent = formatBytes(file.size) + ' \u00B7 ' + pageCount + (pageCount === 1 ? ' page' : ' pages');
        }
        setView('preview');
      })
      .catch(function (err) {
        if (token !== renderToken) return;
        resetTool(true);
        if (err && err.message === 'INVALID_DOCX_SIGNATURE') {
          showFileError('"' + file.name + '" is not a valid .docx archive (missing ZIP/OOXML header). It may be a renamed .doc file or corrupted.');
        } else {
          showFileError('This file could not be rendered — it may be corrupted, password-protected, or not a valid .docx file. Please try another document.');
        }
      });
  }

  function printDoc() {
    if (!currentFile) return;
    hideFileError();
    var originalTitle = document.title;
    var restored = false;

    function restoreTitle() {
      if (restored) return;
      restored = true;
      document.title = originalTitle;
    }

    document.title = currentBaseName;
    window.addEventListener('afterprint', restoreTitle, { once: true });
    setTimeout(restoreTitle, 4000);
    window.print();
  }

  function loadScriptOnce(src) {
    return new Promise(function (resolve, reject) {
      var existing = document.querySelector('script[src="' + src + '"]');
      if (existing && existing.getAttribute('data-loaded') === '1') {
        resolve();
        return;
      }
      var s = document.createElement('script');
      s.src = src;
      s.async = true;
      s.onload = function () {
        s.setAttribute('data-loaded', '1');
        resolve();
      };
      s.onerror = function () {
        reject(new Error('Failed to load ' + src));
      };
      document.head.appendChild(s);
    });
  }

  function ensureDirectPdfLibs() {
    if (window.html2canvas && window.jspdf && window.jspdf.jsPDF) {
      return Promise.resolve();
    }
    if (!directLibPromise) {
      directLibPromise = Promise.all([
        loadScriptOnce(HTML2CANVAS_CDN),
        loadScriptOnce(JSPDF_CDN)
      ]).catch(function (err) {
        directLibPromise = null;
        throw err;
      });
    }
    return directLibPromise;
  }

  function directDownloadPdf() {
    if (!currentFile) return;
    hideFileError();

    var directBtn = $('directDownloadBtn');
    var printBtn = $('printPdfBtn');
    var cancelBtn = $('cancelBtn');

    if (directBtn) directBtn.disabled = true;
    if (printBtn) printBtn.disabled = true;
    if (cancelBtn) cancelBtn.disabled = true;

    setStatus('Loading local PDF generator...');

    ensureDirectPdfLibs()
      .then(function () {
        var container = $('doc-container');
        if (!container) throw new Error('Preview container missing.');

        var pages = Array.prototype.slice.call(
          container.querySelectorAll('.docx_content-wrapper > section, section.docx_content')
        );
        if (!pages.length) pages = [container];

        var jsPDFCtor = window.jspdf.jsPDF;
        var pdf = null;
        var chain = Promise.resolve();

        pages.forEach(function (pageEl, idx) {
          chain = chain.then(function () {
            setStatus('Rendering page ' + (idx + 1) + ' of ' + pages.length + '...');
            return window.html2canvas(pageEl, {
              scale: 2,
              useCORS: true,
              backgroundColor: '#ffffff',
              logging: false
            }).then(function (canvas) {
              var pxToMm = 25.4 / 96;
              var widthMm = Math.max(50, (canvas.width / 2) * pxToMm);
              var heightMm = Math.max(50, (canvas.height / 2) * pxToMm);
              var orientation = widthMm > heightMm ? 'landscape' : 'portrait';
              var imgData = canvas.toDataURL('image/jpeg', 0.94);

              if (!pdf) {
                pdf = new jsPDFCtor({
                  orientation: orientation,
                  unit: 'mm',
                  format: [widthMm, heightMm],
                  compress: true
                });
              } else {
                pdf.addPage([widthMm, heightMm], orientation);
              }
              pdf.addImage(imgData, 'JPEG', 0, 0, widthMm, heightMm, undefined, 'FAST');
            });
          });
        });

        return chain.then(function () {
          if (!pdf) throw new Error('No pages rendered.');
          setStatus('Saving ' + currentBaseName + '.pdf...');
          pdf.save(currentBaseName + '.pdf');
          setStatus('Saved ' + currentBaseName + '.pdf locally.');
          setTimeout(function () { setStatus(''); }, 3500);
        });
      })
      .catch(function () {
        setStatus('');
        showFileError('Direct PDF download could not start (offline or CDN blocked). Use "Save as Vector PDF" instead — it works 100% offline via your browser.');
      })
      .finally(function () {
        if (directBtn) directBtn.disabled = false;
        if (printBtn) printBtn.disabled = false;
        if (cancelBtn) cancelBtn.disabled = false;
      });
  }

  function init() {
    var dropZone = $('dropZone');
    var fileInput = $('fileInput');
    var cancelBtn = $('cancelBtn');
    var printPdfBtn = $('printPdfBtn');
    var directDownloadBtn = $('directDownloadBtn');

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
      dropZone.addEventListener('dragleave', function () {
        dropZone.classList.remove('drag-active');
      });
      dropZone.addEventListener('drop', function (e) {
        e.preventDefault();
        dropZone.classList.remove('drag-active');
        var file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
        if (file) processSelectedFile(file);
      });
    }

    if (fileInput) {
      fileInput.addEventListener('change', function (e) {
        var file = e.target.files && e.target.files[0];
        if (file) processSelectedFile(file);
      });
    }

    if (cancelBtn) {
      cancelBtn.addEventListener('click', function () {
        resetTool(false);
      });
    }

    if (printPdfBtn) {
      printPdfBtn.addEventListener('click', printDoc);
    }

    if (directDownloadBtn) {
      directDownloadBtn.addEventListener('click', directDownloadPdf);
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  // Expose helpers for testing or external hooks
  window.wordToPdfTool = {
    processSelectedFile: processSelectedFile,
    printDoc: printDoc,
    directDownloadPdf: directDownloadPdf,
    resetTool: resetTool
  };
})();