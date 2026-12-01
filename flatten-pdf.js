/* Flatten PDF — Client-side pdf-lib form flattening engine */
(function () {
  'use strict';

  var toolAlert = document.getElementById('toolAlert');
  var toolAlertText = document.getElementById('toolAlertText');
  var uploadBox = document.getElementById('uploadBox');
  var dropZone = document.getElementById('dropZone');
  var fileInput = document.getElementById('fileInput');
  var controlsPanel = document.getElementById('controlsPanel');
  var fileNameEl = document.getElementById('fileName');
  var fieldCountEl = document.getElementById('fieldCount');
  var noFieldsNotice = document.getElementById('noFieldsNotice');
  var changeFileBtn = document.getElementById('changeFileBtn');
  var runBtn = document.getElementById('runBtn');
  var statusBox = document.getElementById('statusBox');
  var resultBox = document.getElementById('resultBox');
  var resultSummary = document.getElementById('resultSummary');
  var resultNote = document.getElementById('resultNote');
  var downloadLink = document.getElementById('downloadLink');
  var anotherBtn = document.getElementById('anotherBtn');

  var selectedFile = null;
  var selectedBytes = null;
  var detectedFields = 0;
  var latestBlobUrl = null;
  var activeSession = 0;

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

  /* Bug 4 fix: revoke previous object URL to avoid memory leaks */
  function revokeBlobUrl() {
    if (latestBlobUrl) {
      try { URL.revokeObjectURL(latestBlobUrl); } catch (e) {}
      latestBlobUrl = null;
    }
  }

  /* Bug 3 fix: accept PDFs by MIME type or .pdf extension fallback */
  function isLikelyPdf(file) {
    if (!file) return false;
    if (file.type === 'application/pdf') return true;
    return /\.pdf$/i.test(file.name || '');
  }

  function formatBytes(bytes) {
    if (!bytes) return '0 KB';
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / (1024 * 1024)).toFixed(2) + ' MB';
  }

  function isEncryptedError(err) {
    var msg = String((err && err.message) || err || '');
    return /encrypt|password/i.test(msg);
  }

  function resetTool() {
    activeSession++;
    selectedFile = null;
    selectedBytes = null;
    detectedFields = 0;
    revokeBlobUrl();
    hideAlert();

    if (fileInput) fileInput.value = '';
    if (uploadBox) uploadBox.classList.remove('hidden');
    if (dropZone) dropZone.classList.remove('drag-active');
    if (controlsPanel) controlsPanel.classList.add('hidden');
    if (noFieldsNotice) noFieldsNotice.classList.add('hidden');
    if (statusBox) statusBox.classList.add('hidden');
    if (resultBox) resultBox.classList.add('hidden');
    if (runBtn) {
      runBtn.classList.remove('hidden');
      runBtn.disabled = false;
    }
  }

  async function processFile(file) {
    hideAlert();
    if (!isLikelyPdf(file)) {
      showAlert('That file does not look like a PDF. Please select a valid <strong>.pdf</strong> file.');
      return;
    }
    if (file.size === 0) {
      showAlert('This file appears to be empty (0 bytes). Please select a valid PDF.');
      return;
    }
    /* Bug 4 fix: guard against missing PDFLib script */
    if (!window.PDFLib || !window.PDFLib.PDFDocument) {
      showAlert('The PDF engine failed to load. Please check your internet connection, reload the page, and try again.');
      return;
    }

    var mySession = ++activeSession;
    revokeBlobUrl();

    try {
      var bytes = new Uint8Array(await file.arrayBuffer());
      if (mySession !== activeSession) return;

      /* Bug 2 fix: load WITHOUT ignoreEncryption first so encrypted PDFs are caught cleanly */
      var pdfDoc = await window.PDFLib.PDFDocument.load(bytes);
      if (mySession !== activeSession) return;

      var fieldCount = 0;
      try {
        var form = pdfDoc.getForm();
        fieldCount = form.getFields().length;
      } catch (e) {
        fieldCount = 0;
      }

      selectedFile = file;
      selectedBytes = bytes;
      detectedFields = fieldCount;

      var pageCount = pdfDoc.getPageCount();
      fileNameEl.textContent = file.name;
      fieldCountEl.textContent =
        (fieldCount > 0
          ? fieldCount + ' form field' + (fieldCount > 1 ? 's' : '') + ' found'
          : 'No fillable form fields found') +
        ' · ' + pageCount + ' page' + (pageCount > 1 ? 's' : '') +
        ' · ' + formatBytes(file.size);

      noFieldsNotice.classList.toggle('hidden', fieldCount > 0);
      uploadBox.classList.add('hidden');
      dropZone.classList.remove('drag-active');
      resultBox.classList.add('hidden');
      statusBox.classList.add('hidden');
      controlsPanel.classList.remove('hidden');
      runBtn.classList.remove('hidden');
      runBtn.disabled = false;
    } catch (err) {
      if (mySession !== activeSession) return;
      selectedFile = null;
      selectedBytes = null;
      detectedFields = 0;

      if (isEncryptedError(err)) {
        showAlert('This PDF is password-protected or encrypted. Please <a href="unlock-pdf.html" class="content-link">unlock your PDF first</a>, then flatten it.');
      } else {
        showAlert('This PDF could not be opened. It may be corrupted or not a standard PDF file.');
      }
    }
  }

  async function startFlatten() {
    if (!selectedBytes || !selectedFile) return;
    if (!window.PDFLib || !window.PDFLib.PDFDocument) {
      showAlert('The PDF engine failed to load. Please reload the page and try again.');
      return;
    }

    hideAlert();
    var mySession = activeSession;
    runBtn.disabled = true;
    runBtn.classList.add('hidden');
    statusBox.classList.remove('hidden');

    try {
      var pdfDoc = await window.PDFLib.PDFDocument.load(selectedBytes);
      if (mySession !== activeSession) return;

      var flattenedAny = false;
      var appearanceFallback = false;

      /* Bug 1 fix: isolate updateFieldAppearances() so a custom font error never skips form.flatten() */
      try {
        var form = pdfDoc.getForm();
        var fields = form.getFields();
        if (fields.length > 0) {
          try {
            form.updateFieldAppearances();
          } catch (appErr) {
            appearanceFallback = true;
          }
          form.flatten();
          flattenedAny = true;
        }
      } catch (formErr) {
        // Document has no AcroForm; proceed to save safely
      }

      var flattenedBytes = await pdfDoc.save();
      if (mySession !== activeSession) return;

      revokeBlobUrl();
      var blob = new Blob([flattenedBytes], { type: 'application/pdf' });
      latestBlobUrl = URL.createObjectURL(blob);

      var baseName = selectedFile.name.replace(/\.[^/.]+$/, '') || 'document';
      downloadLink.href = latestBlobUrl;
      downloadLink.download = baseName + '_flattened_PDF_Mechanic.pdf';

      if (flattenedAny) {
        resultSummary.textContent = 'Your PDF Is Flattened!';
        resultNote.textContent = appearanceFallback
          ? 'Locked ' + detectedFields + ' form field' + (detectedFields > 1 ? 's' : '') + ' into permanent page content using existing field appearances.'
          : 'All ' + detectedFields + ' fillable form field' + (detectedFields > 1 ? 's are' : ' is') + ' now permanent, uneditable page content.';
      } else {
        resultSummary.textContent = 'PDF Ready to Download';
        resultNote.textContent = 'No interactive AcroForm fields were present in this file; a clean copy is ready below.';
      }

      controlsPanel.classList.add('hidden');
      statusBox.classList.add('hidden');
      resultBox.classList.remove('hidden');
    } catch (err) {
      if (mySession !== activeSession) return;
      statusBox.classList.add('hidden');
      runBtn.classList.remove('hidden');
      runBtn.disabled = false;

      if (isEncryptedError(err)) {
        showAlert('This PDF is password-protected. Please <a href="unlock-pdf.html" class="content-link">unlock it first</a> before flattening.');
      } else {
        showAlert('Something went wrong while flattening this PDF. Please verify the file is not corrupted and try again.');
      }
    }
  }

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
    dropZone.addEventListener('dragleave', function () {
      dropZone.classList.remove('drag-active');
    });
    dropZone.addEventListener('drop', function (e) {
      e.preventDefault();
      dropZone.classList.remove('drag-active');
      var file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (file) processFile(file);
    });
    fileInput.addEventListener('change', function (e) {
      var file = e.target && e.target.files && e.target.files[0];
      if (file) processFile(file);
    });
  }

  if (runBtn) runBtn.addEventListener('click', startFlatten);
  if (changeFileBtn) changeFileBtn.addEventListener('click', resetTool);
  if (anotherBtn) anotherBtn.addEventListener('click', resetTool);
})();