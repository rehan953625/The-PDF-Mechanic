(function () {
  'use strict';

  var DEFAULT_BTN_HTML = '<i class="fa-solid fa-plus-circle" aria-hidden="true"></i> Add Page Numbers, Free';

  // --- DOM References ---
  var fileInput = document.getElementById('fileInput');
  var uploadArea = document.getElementById('uploadArea');
  var settingsArea = document.getElementById('settingsArea');
  var downloadArea = document.getElementById('downloadArea');
  var fileNameDisp = document.getElementById('fileName');
  var processBtn = document.getElementById('processBtn');
  var downloadBtn = document.getElementById('downloadBtn');
  var formatSelect = document.getElementById('formatSelect');
  var startNumberInput = document.getElementById('startNumber');
  var fileErrorBox = document.getElementById('fileError');
  var fileErrorText = document.getElementById('fileErrorText');

  // --- Tool State ---
  var currentFile = null;
  var selectedPos = 'bc'; // Default: Bottom Center
  var resultPdfBytes = null;

  // --- Helpers ---
  function showFileError(message) {
    if (!fileErrorBox || !fileErrorText) return;
    fileErrorText.textContent = message;
    fileErrorBox.classList.remove('hidden');
  }

  function hideFileError() {
    if (!fileErrorBox) return;
    fileErrorBox.classList.add('hidden');
  }

  function restoreProcessButton() {
    if (!processBtn) return;
    processBtn.innerHTML = DEFAULT_BTN_HTML;
    processBtn.disabled = false;
  }

  function isPdfFile(file) {
    if (!file) return false;
    var mime = (file.type || '').toLowerCase();
    var name = (file.name || '').toLowerCase();
    return mime === 'application/pdf' || name.endsWith('.pdf');
  }

  function processSelectedFile(file) {
    hideFileError();
    if (!isPdfFile(file)) {
      showFileError('"' + (file && file.name ? file.name : 'Selected file') + '" doesn\'t look like a PDF file. Please choose a .pdf file.');
      return;
    }
    currentFile = file;
    resultPdfBytes = null;
    restoreProcessButton();
    if (fileNameDisp) fileNameDisp.textContent = file.name;
    if (uploadArea) uploadArea.classList.add('hidden');
    if (downloadArea) downloadArea.classList.add('hidden');
    if (settingsArea) settingsArea.classList.remove('hidden');
  }

  function resetTool() {
    currentFile = null;
    resultPdfBytes = null;
    hideFileError();
    restoreProcessButton();
    if (fileInput) fileInput.value = '';
    if (uploadArea) uploadArea.classList.remove('hidden');
    if (settingsArea) settingsArea.classList.add('hidden');
    if (downloadArea) downloadArea.classList.add('hidden');
  }

  function selectPos(pos) {
    selectedPos = pos;
    document.querySelectorAll('.pos-btn').forEach(function (btn) {
      btn.className = 'pos-btn h-12 border border-slate-300 dark:border-slate-600 rounded hover:border-brand-500 bg-white dark:bg-dark-card transition';
      btn.innerHTML = '';
      btn.setAttribute('aria-pressed', 'false');
    });
    var activeBtn = document.getElementById('btn-' + pos);
    if (activeBtn) {
      activeBtn.className = 'pos-btn h-12 border-2 border-brand-600 rounded bg-brand-50 dark:bg-brand-900/20 relative';
      activeBtn.innerHTML = '<i class="fa-solid fa-check text-brand-600 absolute inset-0 m-auto w-fit h-fit" aria-hidden="true"></i>';
      activeBtn.setAttribute('aria-pressed', 'true');
    }
  }

  function handleFileSelect(event) {
    var file = event && event.target && event.target.files ? event.target.files[0] : null;
    if (file) processSelectedFile(file);
  }

  function handleDrop(event) {
    event.preventDefault();
    if (uploadArea) uploadArea.classList.remove('drag-active');
    var file = event && event.dataTransfer && event.dataTransfer.files ? event.dataTransfer.files[0] : null;
    if (file) processSelectedFile(file);
  }

  // --- Core PDF Page Numbering Engine ---
  if (processBtn) {
    processBtn.addEventListener('click', async function () {
      if (!currentFile) return;
      hideFileError();

      if (typeof PDFLib === 'undefined' || !PDFLib.PDFDocument) {
        showFileError('The PDF library is still loading or unavailable offline. Please wait a moment and try again.');
        return;
      }

      processBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin" aria-hidden="true"></i> Processing...';
      processBtn.disabled = true;

      try {
        var arrayBuffer = await currentFile.arrayBuffer();
        var pdfDoc = await PDFLib.PDFDocument.load(arrayBuffer);
        var pages = pdfDoc.getPages();
        var totalPages = pages.length;

        var format = formatSelect ? formatSelect.value : 'n';
        var rawStart = startNumberInput ? parseInt(startNumberInput.value, 10) : 1;
        var startNum = Number.isFinite(rawStart) && rawStart >= 1 ? rawStart : 1;
        var displayTotal = startNum + totalPages - 1;

        var font = await pdfDoc.embedFont(PDFLib.StandardFonts.Helvetica);
        var fontSize = 12;

        pages.forEach(function (page, idx) {
          var pageNum = startNum + idx;
          var text = '';

          if (format === 'n') text = String(pageNum);
          else if (format === 'p_n') text = 'Page ' + pageNum;
          else if (format === 'n_of_t') text = pageNum + ' of ' + displayTotal;
          else if (format === 'p_n_of_t') text = 'Page ' + pageNum + ' of ' + displayTotal;
          else text = String(pageNum);

          var textWidth = font.widthOfTextAtSize(text, fontSize);
          var size = page.getSize();
          var width = size.width;
          var height = size.height;
          var margin = 20;

          var x, y;
          switch (selectedPos) {
            case 'tl': x = margin; y = height - margin - fontSize; break;
            case 'tc': x = (width - textWidth) / 2; y = height - margin - fontSize; break;
            case 'tr': x = width - margin - textWidth; y = height - margin - fontSize; break;
            case 'bl': x = margin; y = margin; break;
            case 'bc': x = (width - textWidth) / 2; y = margin; break;
            case 'br': x = width - margin - textWidth; y = margin; break;
            default:   x = (width - textWidth) / 2; y = margin;
          }

          page.drawText(text, {
            x: x,
            y: y,
            size: fontSize,
            font: font,
            color: PDFLib.rgb(0, 0, 0)
          });
        });

        resultPdfBytes = await pdfDoc.save();

        if (settingsArea) settingsArea.classList.add('hidden');
        if (downloadArea) downloadArea.classList.remove('hidden');
      } catch (err) {
        console.error(err);
        showFileError('Something went wrong while adding page numbers. The file may be corrupted or password-protected — try unlocking it first with Unlock PDF.');
      } finally {
        restoreProcessButton();
      }
    });
  }

  // --- Download Handler (Clean DOM & Delayed Revoke for Mobile Safety) ---
  if (downloadBtn) {
    downloadBtn.addEventListener('click', function () {
      if (!resultPdfBytes || !currentFile) return;
      var blob = new Blob([resultPdfBytes], { type: 'application/pdf' });
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url;
      var originalName = currentFile.name.replace(/\.[^/.]+$/, '');
      a.download = originalName + '-numbered-thepdfmechanic.pdf';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(function () {
        URL.revokeObjectURL(url);
      }, 1500);
    });
  }

  // --- Expose Inline HTML Handlers ---
  window.handleFileSelect = handleFileSelect;
  window.handleDrop = handleDrop;
  window.selectPos = selectPos;
  window.resetTool = resetTool;
  window.showFileError = showFileError;
  window.hideFileError = hideFileError;
  window.processSelectedFile = processSelectedFile;
})();