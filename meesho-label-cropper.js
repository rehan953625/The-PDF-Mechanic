/* Meesho Shipping Label Crop & Sort Engine - 100% Client-Side */
(function () {
  'use strict';

  var PDFJS_WORKER_SRC = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';

  function init() {
    var uploadArea = document.getElementById('uploadArea');
    var fileInput = document.getElementById('fileInput');
    var addMoreBtn = document.getElementById('addMoreBtn');
    var loadingOverlay = document.getElementById('loading');
    var loadingText = document.getElementById('loadingText');
    var editorArea = document.getElementById('editorArea');
    var resultArea = document.getElementById('resultArea');
    var fileStatsSummary = document.getElementById('fileStatsSummary');
    var previewCanvas = document.getElementById('previewCanvas');
    var cropOverlay = document.getElementById('cropOverlay');
    var splitSlider = document.getElementById('splitSlider');
    var splitPercentLabel = document.getElementById('splitPercentLabel');
    var processBtn = document.getElementById('processBtn');
    var resetBtn = document.getElementById('resetBtn');
    var dlLabelsBtn = document.getElementById('dlLabelsBtn');
    var dlInvoicesBtn = document.getElementById('dlInvoicesBtn');
    var dlPicklistBtn = document.getElementById('dlPicklistBtn');
    var fileError = document.getElementById('fileError');
    var fileErrorText = document.getElementById('fileErrorText');
    var resultSummary = document.getElementById('resultSummary');

    if (!uploadArea || !fileInput) return;

    var fileQueue = [];
    var parsedPages = [];
    var splitRatio = 0.52;
    var generatedUrls = { labels: null, invoices: null, picklist: null };
    var isProcessing = false;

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

    function revokeGeneratedUrls() {
      ['labels', 'invoices', 'picklist'].forEach(function (k) {
        if (generatedUrls[k]) {
          URL.revokeObjectURL(generatedUrls[k]);
          generatedUrls[k] = null;
        }
      });
    }

    function sanitizeForStandardFont(str) {
      return String(str || '').replace(/[^\x20-\x7E]/g, '').trim();
    }

    function updateLayoutStyles() {
      var ids = ['opt-thermal', 'opt-a4-4in1', 'opt-a4-2in1'];
      var checkedEl = document.querySelector('input[name="layoutMode"]:checked');
      var checked = checkedEl ? checkedEl.value : 'thermal';
      var activeId = checked === 'thermal' ? 'opt-thermal' : checked === 'a4-4in1' ? 'opt-a4-4in1' : 'opt-a4-2in1';
      ids.forEach(function (id) {
        var el = document.getElementById(id);
        if (!el) return;
        el.classList.toggle('is-selected', id === activeId);
      });
    }

    function applySplitPercent(pct) {
      var clamped = Math.max(35, Math.min(75, Math.round(Number(pct) || 52)));
      splitRatio = clamped / 100;
      if (splitSlider) splitSlider.value = String(clamped);
      if (splitPercentLabel) splitPercentLabel.textContent = clamped + '%';
      if (cropOverlay) cropOverlay.style.height = clamped + '%';
    }

    function resetTool() {
      revokeGeneratedUrls();
      fileQueue = [];
      parsedPages = [];
      isProcessing = false;
      fileInput.value = '';
      hideFileError();
      if (loadingOverlay) loadingOverlay.classList.add('hidden');
      if (resultArea) resultArea.classList.add('hidden');
      if (editorArea) editorArea.classList.add('hidden');
      if (uploadArea) uploadArea.classList.remove('hidden');
      if (processBtn) {
        processBtn.disabled = false;
        processBtn.innerHTML = 'Crop &amp; Prepare Labels <i class="fa-solid fa-arrow-right" aria-hidden="true"></i>';
      }
    }

    function parsePageMetadata(fullText) {
      var text = String(fullText || '').replace(/\s+/g, ' ').trim();
      var courier = 'General';
      if (/\bvalmo\b/i.test(text)) courier = 'Valmo';
      else if (/\bdelhivery\b/i.test(text)) courier = 'Delhivery';
      else if (/\bshadowfax\b/i.test(text)) courier = 'Shadowfax';
      else if (/\bxpressbees\b/i.test(text)) courier = 'Xpressbees';
      else if (/\becom\s*express\b/i.test(text)) courier = 'Ecom Express';
      else if (/\bblue\s*dart\b/i.test(text)) courier = 'BlueDart';
      else if (/\bdtdc\b/i.test(text)) courier = 'DTDC';

      var sku = 'SKU-General';
      var skuMatch = text.match(/\bSKU\s*(?:ID|Code)?\s*[:\-]\s*([A-Za-z0-9._\-\/]+(?:\s+[A-Za-z0-9._\-\/]+)?)/i);
      if (!skuMatch) {
        // Common Meesho table header pattern: "SKU Size Qty Color Order No."
        skuMatch = text.match(/SKU\s+Size\s+Qty[^\n]*?\s([A-Za-z0-9][A-Za-z0-9._\-\/]{2,35})\s+(?:Free\s*Size|XS|S|M|L|XL|XXL|XXXL|\d{1,2})\s+\d+/i);
      }
      if (skuMatch && skuMatch[1]) {
        sku = sanitizeForStandardFont(skuMatch[1]).slice(0, 40) || 'SKU-General';
      }

      var qty = 1;
      var qtyMatch = text.match(/\b(?:Qty|Quantity)\s*[:\-]?\s*(\d{1,3})\b/i);
      if (qtyMatch && qtyMatch[1]) {
        var parsedQty = parseInt(qtyMatch[1], 10);
        if (parsedQty >= 1 && parsedQty <= 999) qty = parsedQty;
      }

      return { courier: courier, sku: sku, qty: qty };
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
          showFileError('The selected PDF file is empty (0 bytes). Please download a valid Meesho order PDF and try again.');
        } else {
          showFileError('No valid PDF files found. Please select one or more .pdf files exported from the Meesho Supplier Panel.');
        }
        return;
      }

      if (!window.pdfjsLib || typeof window.pdfjsLib.getDocument !== 'function') {
        showFileError('The PDF preview engine (PDF.js) could not load. Please check your internet connection and reload the page.');
        return;
      }

      configurePdfJsWorker();
      if (skippedInvalid || skippedEmpty) {
        showFileError((skippedInvalid + skippedEmpty) + ' non-PDF or empty file(s) skipped. Loaded ' + validFiles.length + ' valid PDF file(s).');
      }

      uploadArea.classList.add('hidden');
      resultArea.classList.add('hidden');
      loadingOverlay.classList.remove('hidden');
      if (loadingText) loadingText.textContent = 'Scanning Meesho PDF markers...';

      var previousQueue = fileQueue.slice();
      fileQueue = fileQueue.concat(validFiles);

      try {
        await parseAndPreviewFiles();
      } catch (err) {
        if (window.console && console.error) console.error('Meesho PDF parse error:', err);
        fileQueue = previousQueue;
        loadingOverlay.classList.add('hidden');
        if (fileQueue.length === 0) {
          uploadArea.classList.remove('hidden');
        } else {
          editorArea.classList.remove('hidden');
        }
        var msg = String((err && err.message) || '');
        if ((err && err.name === 'PasswordException') || /password|encrypt/i.test(msg)) {
          showFileError('This PDF is password-protected and cannot be cropped directly.', true);
        } else {
          showFileError('Could not read this PDF (' + (msg || 'invalid PDF structure') + '). Please confirm it is a genuine Meesho label PDF.');
        }
      }
    }

    async function parseAndPreviewFiles() {
      parsedPages = [];
      var totalOrders = 0;

      for (var fIdx = 0; fIdx < fileQueue.length; fIdx++) {
        var file = fileQueue[fIdx];
        var arrayBuffer = await file.arrayBuffer();
        var loadingTask = window.pdfjsLib.getDocument({ data: arrayBuffer });
        var pdfDoc = await loadingTask.promise;

        try {
          totalOrders += pdfDoc.numPages;

          if (fIdx === 0 && pdfDoc.numPages >= 1) {
            var page1 = await pdfDoc.getPage(1);
            var scale = 1.5;
            var viewport = page1.getViewport({ scale: scale });
            if (previewCanvas) {
              previewCanvas.width = viewport.width;
              previewCanvas.height = viewport.height;
              var ctx = previewCanvas.getContext('2d');
              await page1.render({ canvasContext: ctx, viewport: viewport }).promise;
            }

            // Auto-detect Tax Invoice boundary on page 1
            var tc1 = await page1.getTextContent();
            var pagePtHeight = viewport.height / scale;
            for (var k = 0; k < tc1.items.length; k++) {
              var it = tc1.items[k];
              if (/tax\s*invoice|customer\s*invoice|invoice\s*no/i.test(it.str || '')) {
                var yBottom = it.transform && typeof it.transform[5] === 'number' ? it.transform[5] : 0;
                var detected = (pagePtHeight - yBottom + 14) / pagePtHeight;
                if (detected > 0.35 && detected < 0.75) {
                  applySplitPercent(Math.round(detected * 100));
                  break;
                }
              }
            }
          }

          for (var p = 1; p <= pdfDoc.numPages; p++) {
            var pg = await pdfDoc.getPage(p);
            var tc = await pg.getTextContent();
            var joined = tc.items.map(function (item) { return item.str || ''; }).join(' ');
            var meta = parsePageMetadata(joined);
            parsedPages.push({
              fileIndex: fIdx,
              pageIndex: p - 1,
              courier: meta.courier,
              sku: meta.sku,
              qty: meta.qty
            });
          }
        } finally {
          try { await pdfDoc.destroy(); } catch (e) {}
        }
      }

      if (!parsedPages.length) {
        throw new Error('No pages found in the uploaded PDF(s).');
      }

      if (fileStatsSummary) {
        fileStatsSummary.textContent = 'Loaded ' + totalOrders + (totalOrders === 1 ? ' order' : ' orders') + ' across ' + fileQueue.length + (fileQueue.length === 1 ? ' file' : ' files');
      }
      loadingOverlay.classList.add('hidden');
      editorArea.classList.remove('hidden');
    }

    function drawSlotOverlays(page, box, item, opts, font) {
      if (opts.highlightMulti && item.qty > 1) {
        var badgeW = Math.min(82, box.w * 0.34);
        var badgeH = 14;
        var bx = box.x + box.w - badgeW - 6;
        var by = box.y + box.h - badgeH - 6;
        page.drawRectangle({
          x: bx,
          y: by,
          width: badgeW,
          height: badgeH,
          color: window.PDFLib.rgb(0.86, 0.12, 0.12)
        });
        page.drawText('QTY: ' + item.qty + ' (MULTI)', {
          x: bx + 5,
          y: by + 4,
          size: 6.5,
          font: font,
          color: window.PDFLib.rgb(1, 1, 1)
        });
      }

      var footParts = [];
      if (opts.customText) footParts.push(opts.customText);
      if (opts.stampTime) footParts.push(opts.timestampText);
      if (footParts.length) {
        var foot = footParts.join(' | ').slice(0, 68);
        page.drawText(foot, {
          x: box.x + 8,
          y: box.y + 5,
          size: 6,
          font: font,
          color: window.PDFLib.rgb(0.32, 0.32, 0.32)
        });
      }
    }

    async function loadSourcePdfDocs() {
      var docs = {};
      for (var i = 0; i < fileQueue.length; i++) {
        var buf = await fileQueue[i].arrayBuffer();
        docs[i] = await window.PDFLib.PDFDocument.load(buf);
      }
      return docs;
    }

    async function generateLabelsPDF(pages, layout, opts, loadedDocs) {
      var outDoc = await window.PDFLib.PDFDocument.create();
      var stdFont = await outDoc.embedFont(window.PDFLib.StandardFonts.HelveticaBold);
      var footReserve = (opts.customText || opts.stampTime) ? 16 : 6;

      if (layout === 'thermal') {
        var TW = 288, TH = 432;
        for (var i = 0; i < pages.length; i++) {
          var it = pages[i];
          var srcPage = loadedDocs[it.fileIndex].getPage(it.pageIndex);
          var sz = srcPage.getSize();
          var labelH = Math.max(20, sz.height * opts.splitRatio);
          var labelY = Math.max(0, sz.height - labelH);

          var embedded = await outDoc.embedPage(srcPage, {
            left: 0,
            bottom: labelY,
            right: sz.width,
            top: sz.height
          });

          var newPage = outDoc.addPage([TW, TH]);
          var availW = TW - 14;
          var availH = TH - 14 - footReserve;
          var scale = Math.min(availW / sz.width, availH / labelH);
          var drawW = sz.width * scale;
          var drawH = labelH * scale;

          newPage.drawPage(embedded, {
            x: (TW - drawW) / 2,
            y: footReserve + (availH - drawH) / 2,
            xScale: scale,
            yScale: scale
          });

          drawSlotOverlays(newPage, { x: 0, y: 0, w: TW, h: TH }, it, opts, stdFont);
        }
      } else if (layout === 'a4-4in1') {
        var A4W = 595.28, A4H = 841.89, cW = A4W / 2, cH = A4H / 2;
        var curPg = null;
        for (var j = 0; j < pages.length; j++) {
          var slot = j % 4;
          if (slot === 0) {
            curPg = outDoc.addPage([A4W, A4H]);
            curPg.drawLine({ start: { x: cW, y: 0 }, end: { x: cW, y: A4H }, thickness: 0.6, color: window.PDFLib.rgb(0.75, 0.75, 0.75), dashArray: [4, 4] });
            curPg.drawLine({ start: { x: 0, y: cH }, end: { x: A4W, y: cH }, thickness: 0.6, color: window.PDFLib.rgb(0.75, 0.75, 0.75), dashArray: [4, 4] });
          }
          var it4 = pages[j];
          var srcPage4 = loadedDocs[it4.fileIndex].getPage(it4.pageIndex);
          var sz4 = srcPage4.getSize();
          var labelH4 = Math.max(20, sz4.height * opts.splitRatio);
          var labelY4 = Math.max(0, sz4.height - labelH4);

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
          var availW4 = cW - 16;
          var availH4 = cH - 14 - footReserve;
          var scale4 = Math.min(availW4 / sz4.width, availH4 / labelH4);
          var drawW4 = sz4.width * scale4;
          var drawH4 = labelH4 * scale4;

          curPg.drawPage(embedded4, {
            x: cellX + (cW - drawW4) / 2,
            y: cellY + footReserve + (availH4 - drawH4) / 2,
            xScale: scale4,
            yScale: scale4
          });

          drawSlotOverlays(curPg, { x: cellX, y: cellY, w: cW, h: cH }, it4, opts, stdFont);
        }
      } else {
        var A4W2 = 595.28, A4H2 = 841.89, cH2 = A4H2 / 2;
        var curPg2 = null;
        for (var m = 0; m < pages.length; m++) {
          var slot2 = m % 2;
          if (slot2 === 0) {
            curPg2 = outDoc.addPage([A4W2, A4H2]);
            curPg2.drawLine({ start: { x: 0, y: cH2 }, end: { x: A4W2, y: cH2 }, thickness: 0.6, color: window.PDFLib.rgb(0.75, 0.75, 0.75), dashArray: [4, 4] });
          }
          var it2 = pages[m];
          var srcPage2 = loadedDocs[it2.fileIndex].getPage(it2.pageIndex);
          var sz2 = srcPage2.getSize();
          var labelH2 = Math.max(20, sz2.height * opts.splitRatio);
          var labelY2 = Math.max(0, sz2.height - labelH2);

          var embedded2 = await outDoc.embedPage(srcPage2, {
            left: 0,
            bottom: labelY2,
            right: sz2.width,
            top: sz2.height
          });

          var cellY2 = (1 - slot2) * cH2;
          var availW2 = A4W2 - 32;
          var availH2 = cH2 - 16 - footReserve;
          var scale2 = Math.min(availW2 / sz2.width, availH2 / labelH2);
          var drawW2 = sz2.width * scale2;
          var drawH2 = labelH2 * scale2;

          curPg2.drawPage(embedded2, {
            x: (A4W2 - drawW2) / 2,
            y: cellY2 + footReserve + (availH2 - drawH2) / 2,
            xScale: scale2,
            yScale: scale2
          });

          drawSlotOverlays(curPg2, { x: 0, y: cellY2, w: A4W2, h: cH2 }, it2, opts, stdFont);
        }
      }

      return await outDoc.save();
    }

    async function generateInvoicesPDF(pages, ratio, loadedDocs) {
      var outDoc = await window.PDFLib.PDFDocument.create();
      for (var i = 0; i < pages.length; i++) {
        var it = pages[i];
        var srcPage = loadedDocs[it.fileIndex].getPage(it.pageIndex);
        var sz = srcPage.getSize();
        var invH = Math.max(20, sz.height * (1 - ratio));

        var embedded = await outDoc.embedPage(srcPage, {
          left: 0,
          bottom: 0,
          right: sz.width,
          top: invH
        });

        var newPage = outDoc.addPage([sz.width, invH]);
        newPage.drawPage(embedded, { x: 0, y: 0, xScale: 1, yScale: 1 });
      }
      return await outDoc.save();
    }

    async function generatePicklistPDF(pages) {
      var doc = await window.PDFLib.PDFDocument.create();
      var boldFont = await doc.embedFont(window.PDFLib.StandardFonts.HelveticaBold);
      var regFont = await doc.embedFont(window.PDFLib.StandardFonts.Helvetica);

      var summary = {};
      var courierCounts = {};
      var totalItems = 0;

      pages.forEach(function (p) {
        var key = p.sku + '||' + p.courier;
        if (!summary[key]) summary[key] = { sku: p.sku, courier: p.courier, orders: 0, qty: 0 };
        summary[key].orders += 1;
        summary[key].qty += p.qty;
        totalItems += p.qty;
        courierCounts[p.courier] = (courierCounts[p.courier] || 0) + 1;
      });

      var rows = Object.keys(summary).map(function (k) { return summary[k]; });
      rows.sort(function (a, b) { return b.qty - a.qty || a.sku.localeCompare(b.sku); });

      var dateStr = sanitizeForStandardFont(new Date().toLocaleDateString('en-IN'));
      var courierLine = Object.keys(courierCounts).map(function (c) { return c + ': ' + courierCounts[c]; }).join(' | ');
      var A4W = 595.28, A4H = 841.89;
      var pageList = [];

      function createPicklistPage(isFirst) {
        var pg = doc.addPage([A4W, A4H]);
        pageList.push(pg);
        var y = 800;
        if (isFirst) {
          pg.drawText('Meesho Dispatch Summary & Picklist', { x: 40, y: y, size: 16, font: boldFont });
          y -= 18;
          pg.drawText('Date: ' + dateStr + ' | Total Orders: ' + pages.length + ' | Total Units: ' + totalItems, { x: 40, y: y, size: 9, font: regFont, color: window.PDFLib.rgb(0.35, 0.35, 0.35) });
          y -= 14;
          if (courierLine) {
            pg.drawText('Couriers: ' + sanitizeForStandardFont(courierLine).slice(0, 95), { x: 40, y: y, size: 8.5, font: regFont, color: window.PDFLib.rgb(0.2, 0.35, 0.65) });
            y -= 18;
          }
        } else {
          pg.drawText('Meesho Dispatch Picklist (Continued)', { x: 40, y: y, size: 12, font: boldFont });
          y -= 24;
        }
        pg.drawText('SKU / Product Code', { x: 40, y: y, size: 9, font: boldFont });
        pg.drawText('Courier', { x: 310, y: y, size: 9, font: boldFont });
        pg.drawText('Orders', { x: 430, y: y, size: 9, font: boldFont });
        pg.drawText('Total Qty', { x: 495, y: y, size: 9, font: boldFont });
        pg.drawLine({ start: { x: 40, y: y - 5 }, end: { x: 555, y: y - 5 }, thickness: 1, color: window.PDFLib.rgb(0.75, 0.75, 0.75) });
        return { page: pg, y: y - 22 };
      }

      var cur = createPicklistPage(true);
      for (var i = 0; i < rows.length; i++) {
        if (cur.y < 55) {
          cur = createPicklistPage(false);
        }
        var r = rows[i];
        cur.page.drawText(sanitizeForStandardFont(r.sku).slice(0, 42), { x: 40, y: cur.y, size: 8.5, font: regFont });
        cur.page.drawText(sanitizeForStandardFont(r.courier).slice(0, 18), { x: 310, y: cur.y, size: 8.5, font: regFont });
        cur.page.drawText(String(r.orders), { x: 430, y: cur.y, size: 8.5, font: regFont });
        cur.page.drawText(String(r.qty), { x: 495, y: cur.y, size: 8.5, font: boldFont });
        cur.y -= 17;
      }

      for (var pIdx = 0; pIdx < pageList.length; pIdx++) {
        pageList[pIdx].drawText('Page ' + (pIdx + 1) + ' of ' + pageList.length + ' · The PDF Mechanic (Offline)', {
          x: 40,
          y: 24,
          size: 7.5,
          font: regFont,
          color: window.PDFLib.rgb(0.45, 0.45, 0.45)
        });
      }

      return await doc.save();
    }

    async function processMeeshoPDFs() {
      if (isProcessing) return;
      if (!parsedPages.length) {
        showFileError('Please upload at least one Meesho order PDF first.');
        return;
      }
      if (!window.PDFLib || !window.PDFLib.PDFDocument) {
        showFileError('The PDF processing library (pdf-lib) could not load. Please check your connection and reload the page.');
        return;
      }

      isProcessing = true;
      hideFileError();
      if (processBtn) {
        processBtn.disabled = true;
        processBtn.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin mr-1" aria-hidden="true"></i> Processing...';
      }

      try {
        var workPages = parsedPages.slice();
        var sortEl = document.querySelector('input[name="sortMode"]:checked');
        var sortMode = sortEl ? sortEl.value : 'sku';
        if (sortMode === 'sku') {
          workPages.sort(function (a, b) { return a.sku.localeCompare(b.sku) || a.courier.localeCompare(b.courier); });
        } else if (sortMode === 'courier') {
          workPages.sort(function (a, b) { return a.courier.localeCompare(b.courier) || a.sku.localeCompare(b.sku); });
        }

        var layoutEl = document.querySelector('input[name="layoutMode"]:checked');
        var layoutMode = layoutEl ? layoutEl.value : 'thermal';
        var customTextEl = document.getElementById('customText');
        var customTextVal = sanitizeForStandardFont(customTextEl ? customTextEl.value : '');
        var stampTime = !!(document.getElementById('addTimestamp') && document.getElementById('addTimestamp').checked);
        var highlightMulti = !!(document.getElementById('multiQtyHighlight') && document.getElementById('multiQtyHighlight').checked);
        var keepInvoices = !!(document.getElementById('keepInvoiceCheck') && document.getElementById('keepInvoiceCheck').checked);

        var timestampText = sanitizeForStandardFont(new Date().toLocaleString('en-IN', { dateStyle: 'short', timeStyle: 'short' }));
        var loadedDocs = await loadSourcePdfDocs();

        revokeGeneratedUrls();

        var labelsBytes = await generateLabelsPDF(workPages, layoutMode, {
          splitRatio: splitRatio,
          customText: customTextVal,
          stampTime: stampTime,
          timestampText: timestampText,
          highlightMulti: highlightMulti
        }, loadedDocs);
        generatedUrls.labels = URL.createObjectURL(new Blob([labelsBytes], { type: 'application/pdf' }));
        if (dlLabelsBtn) {
          dlLabelsBtn.href = generatedUrls.labels;
          dlLabelsBtn.download = 'meesho-cropped-labels.pdf';
        }

        if (keepInvoices) {
          var invBytes = await generateInvoicesPDF(workPages, splitRatio, loadedDocs);
          generatedUrls.invoices = URL.createObjectURL(new Blob([invBytes], { type: 'application/pdf' }));
          if (dlInvoicesBtn) {
            dlInvoicesBtn.href = generatedUrls.invoices;
            dlInvoicesBtn.download = 'meesho-invoices.pdf';
            dlInvoicesBtn.classList.remove('hidden');
          }
        } else if (dlInvoicesBtn) {
          dlInvoicesBtn.classList.add('hidden');
        }

        var picklistBytes = await generatePicklistPDF(workPages);
        generatedUrls.picklist = URL.createObjectURL(new Blob([picklistBytes], { type: 'application/pdf' }));
        if (dlPicklistBtn) {
          dlPicklistBtn.href = generatedUrls.picklist;
          dlPicklistBtn.download = 'meesho-dispatch-picklist.pdf';
        }

        if (resultSummary) {
          resultSummary.textContent = workPages.length + (workPages.length === 1 ? ' order' : ' orders') + ' cropped (' + layoutMode.toUpperCase() + ') and ready for printing.';
        }

        editorArea.classList.add('hidden');
        resultArea.classList.remove('hidden');
      } catch (err) {
        if (window.console && console.error) console.error(err);
        var msg = String((err && err.message) || '');
        if (/encrypt|password/i.test(msg)) {
          showFileError('One of the PDFs is encrypted and cannot be processed.', true);
        } else {
          showFileError('Processing failed: ' + (msg || 'unexpected error') + '. Please confirm your file is a genuine Meesho order PDF.');
        }
      } finally {
        isProcessing = false;
        if (processBtn) {
          processBtn.disabled = false;
          processBtn.innerHTML = 'Crop &amp; Prepare Labels <i class="fa-solid fa-arrow-right" aria-hidden="true"></i>';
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
    if (processBtn) processBtn.addEventListener('click', processMeeshoPDFs);
    if (resetBtn) resetBtn.addEventListener('click', resetTool);
    if (splitSlider) {
      splitSlider.addEventListener('input', function () { applySplitPercent(splitSlider.value); });
    }

    var layoutRadios = document.querySelectorAll('input[name="layoutMode"]');
    for (var r = 0; r < layoutRadios.length; r++) {
      layoutRadios[r].addEventListener('change', updateLayoutStyles);
    }
    updateLayoutStyles();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();