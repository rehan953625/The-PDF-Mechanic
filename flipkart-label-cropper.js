/* Flipkart Shipping Label Crop & Sort Tool — Client-side PDF.js + pdf-lib engine */
(function () {
  'use strict';

  var PDFJS_WORKER_URL = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';

  var toolAlert = document.getElementById('toolAlert');
  var toolAlertText = document.getElementById('toolAlertText');
  var uploadArea = document.getElementById('uploadArea');
  var dropZone = document.getElementById('dropZone');
  var fileInput = document.getElementById('fileInput');
  var loadingEl = document.getElementById('loading');
  var loadingText = document.getElementById('loadingText');
  var editorArea = document.getElementById('editorArea');
  var fileStatsSummary = document.getElementById('fileStatsSummary');
  var addMoreBtn = document.getElementById('addMoreBtn');
  var resetEditorBtn = document.getElementById('resetEditorBtn');
  var splitSlider = document.getElementById('splitSlider');
  var splitPercentLabel = document.getElementById('splitPercentLabel');
  var cropOverlay = document.getElementById('cropOverlay');
  var previewCanvas = document.getElementById('previewCanvas');
  var processBtn = document.getElementById('processBtn');
  var resultArea = document.getElementById('resultArea');
  var resultSummary = document.getElementById('resultSummary');
  var dlLabelsBtn = document.getElementById('dlLabelsBtn');
  var dlInvoicesBtn = document.getElementById('dlInvoicesBtn');
  var dlPicklistBtn = document.getElementById('dlPicklistBtn');
  var anotherBtn = document.getElementById('anotherBtn');
  var layoutCards = Array.prototype.slice.call(document.querySelectorAll('.layout-opt'));
  var layoutRadios = Array.prototype.slice.call(document.querySelectorAll('input[name="layoutMode"]'));

  var fileQueue = [];
  var parsedPages = [];
  var splitRatio = 0.50;
  var generatedUrls = { labels: null, invoices: null, picklist: null };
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

  /* Fix 6: revoke all previously generated object URLs to prevent memory leaks */
  function revokeGeneratedUrls() {
    ['labels', 'invoices', 'picklist'].forEach(function (k) {
      if (generatedUrls[k]) {
        try { URL.revokeObjectURL(generatedUrls[k]); } catch (e) {}
        generatedUrls[k] = null;
      }
    });
  }

  function sanitizeForStandardFont(str) {
    return String(str || '').replace(/[^\x20-\x7E]/g, '').trim();
  }

  function isLikelyPdf(file) {
    if (!file) return false;
    if (file.type === 'application/pdf') return true;
    return /\.pdf$/i.test(file.name || '');
  }

  function isEncryptedError(err) {
    var msg = String((err && err.message) || err || '');
    return (err && err.name === 'PasswordException') || /encrypt|password/i.test(msg);
  }

  function updateLayoutStyles() {
    var checkedRadio = document.querySelector('input[name="layoutMode"]:checked');
    var activeVal = checkedRadio ? checkedRadio.value : 'thermal';
    for (var i = 0; i < layoutCards.length; i++) {
      var card = layoutCards[i];
      var isActive = card.dataset.layout === activeVal;
      card.classList.toggle('is-active', isActive);
    }
  }

  function setSplitPercent(pct) {
    var clamped = Math.max(30, Math.min(70, Math.round(pct)));
    splitRatio = clamped / 100;
    if (splitSlider) splitSlider.value = String(clamped);
    if (splitPercentLabel) splitPercentLabel.textContent = clamped + '%';
    if (cropOverlay) cropOverlay.style.height = clamped + '%';
  }

  function resetTool() {
    activeSession++;
    fileQueue = [];
    parsedPages = [];
    revokeGeneratedUrls();
    hideAlert();
    setSplitPercent(50);

    if (fileInput) fileInput.value = '';
    if (resultArea) resultArea.classList.add('hidden');
    if (editorArea) editorArea.classList.add('hidden');
    if (loadingEl) loadingEl.classList.add('hidden');
    if (uploadArea) uploadArea.classList.remove('hidden');
    if (dropZone) dropZone.classList.remove('drag-active');
    if (processBtn) {
      processBtn.disabled = false;
      processBtn.innerHTML = '<i class="fa-solid fa-scissors" aria-hidden="true"></i> Crop &amp; Prepare Flipkart Labels';
    }
  }

  /* Fix 1: ensure pdf.js worker and pdf-lib are loaded before processing */
  function checkLibrariesReady() {
    if (!window.pdfjsLib || !window.PDFLib || !window.PDFLib.PDFDocument) {
      showAlert('The PDF processing libraries could not load. Please check your internet connection, reload the page, and try again.');
      return false;
    }
    if (!window.pdfjsLib.GlobalWorkerOptions.workerSrc) {
      window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_URL;
    }
    return true;
  }

  async function handleFiles(rawList) {
    hideAlert();
    var allFiles = Array.prototype.slice.call(rawList || []);
    if (!allFiles.length) return;

    var validPdfs = [];
    var emptyCount = 0;
    var nonPdfCount = 0;

    for (var i = 0; i < allFiles.length; i++) {
      var f = allFiles[i];
      if (!isLikelyPdf(f)) {
        nonPdfCount++;
      } else if (f.size === 0) {
        emptyCount++;
      } else {
        validPdfs.push(f);
      }
    }

    if (!validPdfs.length) {
      if (emptyCount > 0 && nonPdfCount === 0) {
        showAlert('This file appears to be empty (0 bytes). Please select a valid Flipkart Seller Hub PDF.');
      } else {
        showAlert('That file does not look like a PDF. Please select one or more valid <strong>.pdf</strong> files from Flipkart Seller Hub.');
      }
      return;
    }

    if (nonPdfCount > 0 || emptyCount > 0) {
      showAlert('Skipped ' + (nonPdfCount + emptyCount) + ' invalid or empty file(s). Loaded ' + validPdfs.length + ' PDF file(s).');
    }

    if (!checkLibrariesReady()) return;

    var mySession = ++activeSession;
    uploadArea.classList.add('hidden');
    resultArea.classList.add('hidden');
    editorArea.classList.add('hidden');
    loadingEl.classList.remove('hidden');
    if (loadingText) loadingText.textContent = 'Scanning Flipkart PDF markers...';

    fileQueue = fileQueue.concat(validPdfs);

    try {
      await parseAndPreviewFiles(mySession);
    } catch (err) {
      if (mySession !== activeSession) return;
      loadingEl.classList.add('hidden');
      fileQueue = [];
      parsedPages = [];
      uploadArea.classList.remove('hidden');

      if (isEncryptedError(err)) {
        showAlert('This PDF is password-protected. Please <a href="unlock-pdf.html" class="content-link">unlock your PDF first</a>, then upload it here.');
      } else {
        showAlert('Could not read this PDF. Please confirm it is a valid Flipkart Seller Hub order PDF and try again.');
      }
    }
  }

  /* Fix 4 & 6: multi-chunk SKU/FSN/QTY/Courier parsing + proper pdfDoc.destroy() cleanup */
  async function parseAndPreviewFiles(mySession) {
    parsedPages = [];
    var totalOrders = 0;

    for (var fIdx = 0; fIdx < fileQueue.length; fIdx++) {
      if (mySession !== activeSession) return;
      var file = fileQueue[fIdx];
      var bytes = new Uint8Array(await file.arrayBuffer());
      if (mySession !== activeSession) return;

      var pdfDoc = null;
      try {
        pdfDoc = await window.pdfjsLib.getDocument({ data: bytes }).promise;
        if (mySession !== activeSession) return;

        totalOrders += pdfDoc.numPages;

        if (fIdx === 0 && previewCanvas) {
          var page1 = await pdfDoc.getPage(1);
          var viewport = page1.getViewport({ scale: 1.5 });
          previewCanvas.width = viewport.width;
          previewCanvas.height = viewport.height;
          var ctx = previewCanvas.getContext('2d');
          if (ctx) {
            await page1.render({ canvasContext: ctx, viewport: viewport }).promise;
          }

          var tc1 = await page1.getTextContent();
          var baseHeight = viewport.height / 1.5;
          for (var t = 0; t < tc1.items.length; t++) {
            var it = tc1.items[t];
            if (/tax invoice|retail invoice|invoice number|invoice no|ordered through flipkart|sold by:/i.test(it.str)) {
              var yBottom = it.transform[5];
              var detected = (baseHeight - yBottom + 15) / baseHeight;
              if (detected > 0.30 && detected < 0.70) {
                setSplitPercent(Math.round(detected * 100));
                break;
              }
            }
          }
          page1.cleanup();
        }

        for (var p = 1; p <= pdfDoc.numPages; p++) {
          if (mySession !== activeSession) return;
          var pg = await pdfDoc.getPage(p);
          var tc = await pg.getTextContent();
          var chunks = [];
          for (var c = 0; c < tc.items.length; c++) {
            var s = (tc.items[c].str || '').trim();
            if (s) chunks.push(s);
          }
          var fullText = chunks.join(' ');

          var courier = 'Ekart Logistics';
          if (/delhivery/i.test(fullText)) courier = 'Delhivery';
          else if (/blue\s*dart/i.test(fullText)) courier = 'Blue Dart';
          else if (/xpressbees/i.test(fullText)) courier = 'Xpressbees';
          else if (/shadowfax/i.test(fullText)) courier = 'Shadowfax';
          else if (/ecom\s*express/i.test(fullText)) courier = 'Ecom Express';
          else if (/ekart|e-kart/i.test(fullText)) courier = 'Ekart Logistics';

          var sku = 'SKU-Flipkart';
          var skuMatch = fullText.match(/sku(?:\s*id)?\s*[:#-]?\s*([A-Za-z0-9._/-]{2,40})/i)
            || fullText.match(/fsn\s*[:#-]?\s*([A-Z0-9]{6,25})/i);
          if (skuMatch && skuMatch[1]) {
            sku = skuMatch[1].trim();
          }

          var qty = 1;
          var qtyMatch = fullText.match(/(?:qty|quantity)\s*[:#-]?\s*(\d{1,3})\b/i);
          if (qtyMatch && qtyMatch[1]) {
            var parsedQty = parseInt(qtyMatch[1], 10);
            if (parsedQty > 0 && parsedQty < 1000) qty = parsedQty;
          }

          parsedPages.push({
            fileIndex: fIdx,
            pageIndex: p - 1,
            courier: courier,
            sku: sku,
            qty: qty
          });
          pg.cleanup();
        }
      } finally {
        if (pdfDoc) {
          try { pdfDoc.destroy(); } catch (e) {}
        }
      }
    }

    if (mySession !== activeSession) return;

    if (!parsedPages.length) {
      throw new Error('No pages could be read from the uploaded file(s).');
    }

    fileStatsSummary.textContent = 'Loaded ' + totalOrders + ' order' + (totalOrders === 1 ? '' : 's') + ' across ' + fileQueue.length + ' file' + (fileQueue.length === 1 ? '' : 's');
    loadingEl.classList.add('hidden');
    editorArea.classList.remove('hidden');
  }

  /* Fix 3: draw Multi-Qty badge + custom text/timestamp on ALL layouts (Thermal, A4 4-in-1, A4 2-in-1) */
  function drawCellStamps(page, cellX, cellY, cellW, cellH, it, opts) {
    if (opts.highlightMulti && it.qty > 1) {
      var badgeW = 76;
      var badgeH = 16;
      var bx = cellX + cellW - badgeW - 6;
      var by = cellY + cellH - badgeH - 6;
      page.drawRectangle({
        x: bx,
        y: by,
        width: badgeW,
        height: badgeH,
        color: window.PDFLib.rgb(0.88, 0.11, 0.11)
      });
      page.drawText('QTY: ' + it.qty + ' (MULTI)', {
        x: bx + 6,
        y: by + 5,
        size: 7,
        color: window.PDFLib.rgb(1, 1, 1)
      });
    }

    var foot = opts.customText || '';
    if (opts.stampTime) {
      var stamp = sanitizeForStandardFont(new Date().toLocaleString('en-IN', { dateStyle: 'short', timeStyle: 'short' }));
      foot += (foot ? ' | ' : '') + stamp;
    }
    if (foot) {
      page.drawText(foot.substring(0, 65), {
        x: cellX + 8,
        y: cellY + 6,
        size: 6.5,
        color: window.PDFLib.rgb(0.3, 0.3, 0.3)
      });
    }
  }

  /* Fix 2: use embedPage(srcPage, boundingBox) so invoice half NEVER bleeds into adjacent A4 cells */
  async function generateLabelsPDF(pages, layout, opts) {
    var outDoc = await window.PDFLib.PDFDocument.create();
    var loadedDocs = {};
    for (var i = 0; i < fileQueue.length; i++) {
      loadedDocs[i] = await window.PDFLib.PDFDocument.load(await fileQueue[i].arrayBuffer());
    }

    if (layout === 'thermal') {
      var TW = 288;
      var TH = 432;
      for (var t = 0; t < pages.length; t++) {
        var it = pages[t];
        var srcDoc = loadedDocs[it.fileIndex];
        var srcPage = srcDoc.getPage(it.pageIndex);
        var sz = srcPage.getSize();
        var labelH = sz.height * opts.splitRatio;
        var labelY = sz.height - labelH;

        var embedded = await outDoc.embedPage(srcPage, {
          left: 0,
          bottom: labelY,
          right: sz.width,
          top: sz.height
        });

        var newPage = outDoc.addPage([TW, TH]);
        var scale = Math.min((TW - 16) / sz.width, (TH - 28) / labelH);
        var scaledW = sz.width * scale;
        var scaledH = labelH * scale;

        newPage.drawPage(embedded, {
          x: (TW - scaledW) / 2,
          y: (TH - scaledH) / 2 + 4,
          xScale: scale,
          yScale: scale
        });

        drawCellStamps(newPage, 0, 0, TW, TH, it, opts);
      }
    } else if (layout === 'a4-4in1') {
      var A4W = 595.28;
      var A4H = 841.89;
      var cW = A4W / 2;
      var cH = A4H / 2;
      var curPg = null;

      for (var k = 0; k < pages.length; k++) {
        var slot = k % 4;
        if (slot === 0) {
          curPg = outDoc.addPage([A4W, A4H]);
          curPg.drawLine({ start: { x: cW, y: 0 }, end: { x: cW, y: A4H }, thickness: 0.5, color: window.PDFLib.rgb(0.78, 0.78, 0.78), dashArray: [4, 4] });
          curPg.drawLine({ start: { x: 0, y: cH }, end: { x: A4W, y: cH }, thickness: 0.5, color: window.PDFLib.rgb(0.78, 0.78, 0.78), dashArray: [4, 4] });
        }
        var it4 = pages[k];
        var srcDoc4 = loadedDocs[it4.fileIndex];
        var srcPage4 = srcDoc4.getPage(it4.pageIndex);
        var sz4 = srcPage4.getSize();
        var labelH4 = sz4.height * opts.splitRatio;
        var labelY4 = sz4.height - labelH4;

        var embedded4 = await outDoc.embedPage(srcPage4, {
          left: 0,
          bottom: labelY4,
          right: sz4.width,
          top: sz4.height
        });

        var col = slot % 2;
        var row = Math.floor(slot / 2);
        var cellX = col * cW;
        var cellY = (1 - row) * cH;
        var scale4 = Math.min((cW - 16) / sz4.width, (cH - 26) / labelH4);

        curPg.drawPage(embedded4, {
          x: cellX + (cW - sz4.width * scale4) / 2,
          y: cellY + (cH - labelH4 * scale4) / 2 + 4,
          xScale: scale4,
          yScale: scale4
        });

        drawCellStamps(curPg, cellX, cellY, cW, cH, it4, opts);
      }
    } else if (layout === 'a4-2in1') {
      var A4W2 = 595.28;
      var A4H2 = 841.89;
      var cH2 = A4H2 / 2;
      var curPg2 = null;

      for (var m = 0; m < pages.length; m++) {
        var slot2 = m % 2;
        if (slot2 === 0) {
          curPg2 = outDoc.addPage([A4W2, A4H2]);
          curPg2.drawLine({ start: { x: 0, y: cH2 }, end: { x: A4W2, y: cH2 }, thickness: 0.5, color: window.PDFLib.rgb(0.78, 0.78, 0.78), dashArray: [4, 4] });
        }
        var it2 = pages[m];
        var srcDoc2 = loadedDocs[it2.fileIndex];
        var srcPage2 = srcDoc2.getPage(it2.pageIndex);
        var sz2 = srcPage2.getSize();
        var labelH2 = sz2.height * opts.splitRatio;
        var labelY2 = sz2.height - labelH2;

        var embedded2 = await outDoc.embedPage(srcPage2, {
          left: 0,
          bottom: labelY2,
          right: sz2.width,
          top: sz2.height
        });

        var cellY2 = (1 - slot2) * cH2;
        var scale2 = Math.min((A4W2 - 32) / sz2.width, (cH2 - 28) / labelH2);

        curPg2.drawPage(embedded2, {
          x: (A4W2 - sz2.width * scale2) / 2,
          y: cellY2 + (cH2 - labelH2 * scale2) / 2 + 4,
          xScale: scale2,
          yScale: scale2
        });

        drawCellStamps(curPg2, 0, cellY2, A4W2, cH2, it2, opts);
      }
    }

    return outDoc.save();
  }

  /* Fix 2: cleanly clip bottom invoice region using boundingBox */
  async function generateInvoicesPDF(pages, ratio) {
    var outDoc = await window.PDFLib.PDFDocument.create();
    var loadedDocs = {};
    for (var i = 0; i < fileQueue.length; i++) {
      loadedDocs[i] = await window.PDFLib.PDFDocument.load(await fileQueue[i].arrayBuffer());
    }

    for (var j = 0; j < pages.length; j++) {
      var it = pages[j];
      var srcDoc = loadedDocs[it.fileIndex];
      var srcPage = srcDoc.getPage(it.pageIndex);
      var sz = srcPage.getSize();
      var invH = Math.max(40, sz.height * (1 - ratio));

      var embedded = await outDoc.embedPage(srcPage, {
        left: 0,
        bottom: 0,
        right: sz.width,
        top: invH
      });

      var newPage = outDoc.addPage([sz.width, invH]);
      newPage.drawPage(embedded, { x: 0, y: 0, xScale: 1, yScale: 1 });
    }
    return outDoc.save();
  }

  /* Fix 5: multi-page paginated picklist so 38+ SKU batches are never silently dropped */
  async function generatePicklistPDF(pages) {
    var doc = await window.PDFLib.PDFDocument.create();
    var summary = {};
    var totalItems = 0;

    for (var i = 0; i < pages.length; i++) {
      var p = pages[i];
      var key = p.sku + '||' + p.courier;
      if (!summary[key]) {
        summary[key] = { sku: p.sku, courier: p.courier, count: 0, qty: 0 };
      }
      summary[key].count += 1;
      summary[key].qty += p.qty;
      totalItems += p.qty;
    }

    var rows = Object.keys(summary).map(function (k) { return summary[k]; });
    var dateStr = sanitizeForStandardFont(new Date().toLocaleDateString('en-IN'));

    function addPicklistPage(pageNum) {
      var pg = doc.addPage([595.28, 841.89]);
      pg.drawText('Flipkart Dispatch Summary & Picklist' + (pageNum > 1 ? ' (Page ' + pageNum + ')' : ''), { x: 40, y: 800, size: 15 });
      pg.drawText('Date: ' + dateStr + ' | Total Orders: ' + pages.length + ' | Total Units: ' + totalItems, { x: 40, y: 780, size: 9, color: window.PDFLib.rgb(0.4, 0.4, 0.4) });

      var headerY = 746;
      pg.drawText('SKU / FSN Code', { x: 40, y: headerY, size: 9 });
      pg.drawText('Courier Partner', { x: 300, y: headerY, size: 9 });
      pg.drawText('Orders', { x: 430, y: headerY, size: 9 });
      pg.drawText('Total Qty', { x: 495, y: headerY, size: 9 });
      pg.drawLine({ start: { x: 40, y: headerY - 6 }, end: { x: 555, y: headerY - 6 }, thickness: 1, color: window.PDFLib.rgb(0.8, 0.8, 0.8) });
      return { page: pg, y: headerY - 24 };
    }

    var pageNum = 1;
    var state = addPicklistPage(pageNum);

    for (var r = 0; r < rows.length; r++) {
      if (state.y < 55) {
        pageNum++;
        state = addPicklistPage(pageNum);
      }
      var info = rows[r];
      state.page.drawText(sanitizeForStandardFont(info.sku).substring(0, 42) || 'SKU-Flipkart', { x: 40, y: state.y, size: 8.5 });
      state.page.drawText(sanitizeForStandardFont(info.courier).substring(0, 20), { x: 300, y: state.y, size: 8.5 });
      state.page.drawText(String(info.count), { x: 430, y: state.y, size: 8.5 });
      state.page.drawText(String(info.qty), { x: 495, y: state.y, size: 8.5 });
      state.y -= 18;
    }

    return doc.save();
  }

  async function processFlipkartPDFs() {
    if (!parsedPages.length || !checkLibrariesReady()) return;
    hideAlert();

    var mySession = activeSession;
    processBtn.disabled = true;
    processBtn.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin" aria-hidden="true"></i> Processing...';

    try {
      var sortRadio = document.querySelector('input[name="sortMode"]:checked');
      var sortMode = sortRadio ? sortRadio.value : 'sku';
      var orderedPages = parsedPages.slice();
      if (sortMode === 'sku') {
        orderedPages.sort(function (a, b) { return a.sku.localeCompare(b.sku); });
      } else if (sortMode === 'courier') {
        orderedPages.sort(function (a, b) { return a.courier.localeCompare(b.courier) || a.sku.localeCompare(b.sku); });
      }

      var layoutRadio = document.querySelector('input[name="layoutMode"]:checked');
      var layoutMode = layoutRadio ? layoutRadio.value : 'thermal';
      var customTextVal = sanitizeForStandardFont((document.getElementById('customText') || {}).value || '');
      var stampTime = !!(document.getElementById('addTimestamp') || {}).checked;
      var highlightMulti = !!(document.getElementById('multiQtyHighlight') || {}).checked;
      var keepInvoices = !!(document.getElementById('keepInvoiceCheck') || {}).checked;

      revokeGeneratedUrls();

      var labelsBytes = await generateLabelsPDF(orderedPages, layoutMode, {
        splitRatio: splitRatio,
        customText: customTextVal,
        stampTime: stampTime,
        highlightMulti: highlightMulti
      });
      if (mySession !== activeSession) return;

      generatedUrls.labels = URL.createObjectURL(new Blob([labelsBytes], { type: 'application/pdf' }));
      dlLabelsBtn.href = generatedUrls.labels;
      dlLabelsBtn.download = 'flipkart-cropped-labels.pdf';

      if (keepInvoices) {
        var invBytes = await generateInvoicesPDF(orderedPages, splitRatio);
        if (mySession !== activeSession) return;
        generatedUrls.invoices = URL.createObjectURL(new Blob([invBytes], { type: 'application/pdf' }));
        dlInvoicesBtn.href = generatedUrls.invoices;
        dlInvoicesBtn.download = 'flipkart-invoices.pdf';
        dlInvoicesBtn.classList.remove('hidden');
      } else {
        dlInvoicesBtn.classList.add('hidden');
      }

      var picklistBytes = await generatePicklistPDF(orderedPages);
      if (mySession !== activeSession) return;
      generatedUrls.picklist = URL.createObjectURL(new Blob([picklistBytes], { type: 'application/pdf' }));
      dlPicklistBtn.href = generatedUrls.picklist;
      dlPicklistBtn.download = 'flipkart-dispatch-picklist.pdf';

      if (resultSummary) {
        resultSummary.textContent = 'Flipkart Batch Ready (' + orderedPages.length + ' Order' + (orderedPages.length === 1 ? '' : 's') + ')';
      }

      editorArea.classList.add('hidden');
      resultArea.classList.remove('hidden');
    } catch (err) {
      if (mySession !== activeSession) return;
      if (isEncryptedError(err)) {
        showAlert('This PDF is encrypted. Please <a href="unlock-pdf.html" class="content-link">unlock it first</a> before cropping.');
      } else {
        showAlert('Processing failed. Please confirm your file is a genuine Flipkart Seller Hub order PDF and try again.');
      }
      processBtn.disabled = false;
      processBtn.innerHTML = '<i class="fa-solid fa-scissors" aria-hidden="true"></i> Crop &amp; Prepare Flipkart Labels';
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
      if (e.dataTransfer && e.dataTransfer.files) handleFiles(e.dataTransfer.files);
    });
    fileInput.addEventListener('change', function (e) {
      if (e.target && e.target.files) handleFiles(e.target.files);
      fileInput.value = '';
    });
  }

  for (var r = 0; r < layoutRadios.length; r++) {
    layoutRadios[r].addEventListener('change', updateLayoutStyles);
  }
  if (splitSlider) {
    splitSlider.addEventListener('input', function () {
      setSplitPercent(parseInt(splitSlider.value, 10) || 50);
    });
  }
  if (addMoreBtn && fileInput) {
    addMoreBtn.addEventListener('click', function () { fileInput.click(); });
  }
  if (resetEditorBtn) resetEditorBtn.addEventListener('click', resetTool);
  if (processBtn) processBtn.addEventListener('click', processFlipkartPDFs);
  if (anotherBtn) anotherBtn.addEventListener('click', resetTool);

  updateLayoutStyles();
})();