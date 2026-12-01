(function () {
  'use strict';

  var PDFJS_WORKER_SRC = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';

  // --- State ---
  var fileA = null;
  var fileB = null;

  // --- Helpers ---
  function byId(id) {
    return document.getElementById(id);
  }

  function showFileError(message) {
    var box = byId('fileError');
    var txt = byId('fileErrorText');
    if (!box || !txt) return;
    txt.textContent = message;
    box.classList.remove('hidden');
  }

  function hideFileError() {
    var box = byId('fileError');
    if (box) box.classList.add('hidden');
  }

  function isPdfFile(file) {
    if (!file) return false;
    var mime = (file.type || '').toLowerCase();
    var name = (file.name || '').toLowerCase();
    return mime === 'application/pdf' || name.endsWith('.pdf');
  }

  function handleFileSelect(event, slot) {
    var file = event && event.target && event.target.files ? event.target.files[0] : null;
    if (file) processFile(file, slot);
  }

  function handleDrop(event, slot) {
    event.preventDefault();
    var area = byId('uploadArea' + slot);
    if (area) area.classList.remove('drag-active');
    var file = event && event.dataTransfer && event.dataTransfer.files ? event.dataTransfer.files[0] : null;
    if (file) processFile(file, slot);
  }

  function processFile(file, slot) {
    hideFileError();
    if (!isPdfFile(file)) {
      showFileError('"' + (file && file.name ? file.name : 'Selected file') + '" doesn\'t look like a PDF file. Please choose a .pdf file.');
      return;
    }
    if (slot === 'A') fileA = file;
    else fileB = file;

    var nameEl = byId('fileName' + slot);
    if (nameEl) nameEl.textContent = file.name;
    var area = byId('uploadArea' + slot);
    if (area) area.classList.remove('drag-active');

    var btn = byId('compareBtn');
    if (btn) btn.disabled = !(fileA && fileB);
  }

  async function extractFullText(file) {
    var arrayBuffer = await file.arrayBuffer();
    var pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
    var fullText = '';
    for (var i = 1; i <= pdf.numPages; i++) {
      var page = await pdf.getPage(i);
      var content = await page.getTextContent();
      var pageText = (content.items || []).map(function (it) { return it.str || ''; }).join(' ');
      fullText += pageText + '\n\n';
      if (typeof page.cleanup === 'function') page.cleanup();
    }
    return fullText.replace(/\s+/g, ' ').trim();
  }

  async function startComparison() {
    if (!fileA || !fileB) return;
    hideFileError();

    if (typeof pdfjsLib === 'undefined' || typeof Diff === 'undefined') {
      showFileError('Comparison libraries are still loading or unavailable offline. Please wait a moment and try again.');
      return;
    }
    if (pdfjsLib.GlobalWorkerOptions && !pdfjsLib.GlobalWorkerOptions.workerSrc) {
      pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_SRC;
    }

    var compareBtn = byId('compareBtn');
    var progress = byId('progressContainer');
    if (compareBtn) compareBtn.classList.add('hidden');
    if (progress) progress.classList.remove('hidden');

    try {
      var results = await Promise.all([
        extractFullText(fileA),
        extractFullText(fileB)
      ]);
      var textA = results[0];
      var textB = results[1];

      if (!textA && !textB) {
        throw new Error('no-text-both');
      }
      if (!textA) {
        throw new Error('no-text-a');
      }
      if (!textB) {
        throw new Error('no-text-b');
      }

      var parts = Diff.diffWords(textA, textB);
      renderDiff(parts);
    } catch (err) {
      console.error(err);
      if (progress) progress.classList.add('hidden');
      if (compareBtn) compareBtn.classList.remove('hidden');

      var code = err && err.message ? err.message : '';
      if (code === 'no-text-both') {
        showFileError('No selectable text was found in either PDF — both look like scanned image PDFs. Run them through our OCR PDF tool first, then compare.');
      } else if (code === 'no-text-a') {
        showFileError('No selectable text was found in the Original PDF ("' + fileA.name + '"). It appears to be a scanned image PDF — run it through OCR PDF first.');
      } else if (code === 'no-text-b') {
        showFileError('No selectable text was found in the Revised PDF ("' + fileB.name + '"). It appears to be a scanned image PDF — run it through OCR PDF first.');
      } else {
        showFileError('Something went wrong while comparing these files. One of them may be corrupted or password-protected — try Unlock PDF first.');
      }
    }
  }

  function renderDiff(parts) {
    var output = byId('diffOutput');
    if (!output) return;
    output.innerHTML = '';

    var addedWords = 0;
    var removedWords = 0;
    var frag = document.createDocumentFragment();

    parts.forEach(function (part) {
      var span = document.createElement('span');
      if (part.added) {
        span.className = 'diff-added';
        addedWords += part.value.trim().split(/\s+/).filter(Boolean).length;
      } else if (part.removed) {
        span.className = 'diff-removed';
        removedWords += part.value.trim().split(/\s+/).filter(Boolean).length;
      }
      span.textContent = part.value;
      frag.appendChild(span);
    });

    if (addedWords === 0 && removedWords === 0) {
      var banner = document.createElement('div');
      banner.id = 'identicalNotice';
      banner.style.cssText = 'margin-bottom:1rem;padding:0.75rem 1rem;border-radius:0.75rem;background:#dcfce7;color:#166534;font-weight:600;font-size:0.875rem;';
      banner.textContent = 'No text differences found — both PDFs have identical wording.';
      output.appendChild(banner);
    }

    output.appendChild(frag);

    var addedEl = byId('addedCount');
    var removedEl = byId('removedCount');
    if (addedEl) addedEl.textContent = String(addedWords);
    if (removedEl) removedEl.textContent = String(removedWords);

    if (byId('progressContainer')) byId('progressContainer').classList.add('hidden');
    if (byId('uploadStep')) byId('uploadStep').classList.add('hidden');
    if (byId('resultArea')) byId('resultArea').classList.remove('hidden');
  }

  function resetTool() {
    fileA = null;
    fileB = null;
    hideFileError();
    if (byId('fileInputA')) byId('fileInputA').value = '';
    if (byId('fileInputB')) byId('fileInputB').value = '';
    if (byId('fileNameA')) byId('fileNameA').textContent = 'Click or Drag PDF';
    if (byId('fileNameB')) byId('fileNameB').textContent = 'Click or Drag PDF';
    if (byId('diffOutput')) byId('diffOutput').innerHTML = '';
    if (byId('uploadStep')) byId('uploadStep').classList.remove('hidden');
    if (byId('resultArea')) byId('resultArea').classList.add('hidden');
    var btn = byId('compareBtn');
    if (btn) {
      btn.classList.remove('hidden');
      btn.disabled = true;
    }
    if (byId('progressContainer')) byId('progressContainer').classList.add('hidden');
  }

  // Expose inline HTML handlers
  window.handleFileSelect = handleFileSelect;
  window.handleDrop = handleDrop;
  window.processFile = processFile;
  window.startComparison = startComparison;
  window.resetTool = resetTool;
  window.showFileError = showFileError;
  window.hideFileError = hideFileError;
})();