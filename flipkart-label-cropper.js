/* Flipkart Shipping Label Crop & Sort Tool — Client-side PDF.js + pdf-lib engine (v2) */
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
  var autoDetectBadge = document.getElementById('autoDetectBadge');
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
  var splitRatio = 0.46;
  var previewBoxPct = { left: 0, right: 0 };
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
    var activeVal = checkedRadio ? checkedRadio.value : 'thermal-3x5';
    for (var i = 0; i < layoutCards.length; i++) {
      var card = layoutCards[i];
      card.classList.toggle('is-active', card.dataset.layout === activeVal);
    }
  }

  function updateOverlayBox() {
    if (!cropOverlay) return;
    cropOverlay.style.height = Math.round(splitRatio * 100) + '%';
    cropOverlay.style.left = previewBoxPct.left.toFixed(1) + '%';
    cropOverlay.style.right = previewBoxPct.right.toFixed(1) + '%';
    cropOverlay.style.borderLeft = previewBoxPct.left > 1 ? '2px dashed #2563eb' : 'none';
    cropOverlay.style.borderRight = previewBoxPct.right > 1 ? '2px dashed #2563eb' : 'none';
  }

  function setSplitPercent(pct, isManual) {
    var clamped = Math.max(30, Math.min(70, Math.round(pct)));
    splitRatio = clamped / 100;
    if (splitSlider) splitSlider.value = String(clamped);
    if (splitPercentLabel) splitPercentLabel.textContent = clamped + '%';
    if (isManual && autoDetectBadge) {
      autoDetectBadge.textContent = 'Manual (' + clamped + '%)';
    }
    updateOverlayBox();
  }

  function resetTool() {
    activeSession++;
    fileQueue = [];
    parsedPages = [];
    previewBoxPct = { left: 0, right: 0 };
    revokeGeneratedUrls();
    hideAlert();
    setSplitPercent(46, false);
    if (autoDetectBadge) autoDetectBadge.textContent = 'Auto-Detecting...';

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

  function checkLibrariesReady() {
    if (!window.pdfjsLib || !window.PDFLib || !window.PDFLib.PDFDocument) {
      showAlert('PDF libraries load nahi hui. Internet check karke page reload karein.');
      return false;
    }
    if (!window.pdfjsLib.GlobalWorkerOptions.workerSrc) {
      window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_URL;
    }
    return true;
  }

  /* Scan rendered canvas pixels to find exact outer border of Flipkart label */
  function scanLabelBoundsFromCanvas(canvas, cutRatio) {
    var w = canvas.width;
    var h = canvas.height;
    var maxScanY = Math.max(10, Math.min(h, Math.floor(h * (cutRatio - 0.04))));
    var ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;

    var imgData = ctx.getImageData(0, 0, w, maxScanY).data;
    var minX = w, maxX = 0, minY = maxScanY, maxY = 0;
    var found = false;

    for (var y = 0; y < maxScanY; y += 2) {
      var rowOffset = y * w * 4;
      for (var x = 0; x < w; x += 2) {
        var idx = rowOffset + x * 4;
        var a = imgData[idx + 3];
        if (a > 20) {
          var r = imgData[idx], g = imgData[idx + 1], b = imgData[idx + 2];
          if (r < 240 || g < 240 || b < 240) {
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
            found = true;
          }
        }
      }
    }

    if (!found || (maxX - minX) < 30 || (maxY - minY) < 30) return null;

    var pad = 4;
    return {
      leftRatio: Math.max(0, (minX - pad) / w),
      rightRatio: Math.min(1, (maxX + pad) / w),
      topRatio: Math.max(0, (minY - pad) / h),
      bottomRatio: Math.min(cutRatio, (maxY + pad) / h)
    };
  }

  function detectSplitFromText(tc, baseHeight) {
    var bestRatio = null;
    for (var t = 0; t < tc.items.length; t++) {
      var it = tc.items[t];
      var str = (it.str || '').trim();
      if (/^tax\s*invoice$|^tax$|invoice\s*no|invoice\s*number|retail\s*invoice/i.test(str)) {
        var yBottom = it.transform[5];
        var ratio = (baseHeight - yBottom - 10) / baseHeight;
        if (ratio >= 0.34 && ratio <= 0.68) {
          if (bestRatio === null || ratio < bestRatio) bestRatio = ratio;
        }
      }
    }
    return bestRatio;
  }

  function parseFlipkartOrderMeta(fullText) {
    var courier = 'Ekart Logistics';
    if (/delhivery/i.test(fullText)) courier = 'Delhivery';
    else if (/blue\s*dart/i.test(fullText)) courier = 'Blue Dart';
    else if (/xpressbees/i.test(fullText)) courier = 'Xpressbees';
    else if (/shadowfax/i.test(fullText)) courier = 'Shadowfax';
    else if (/ecom\s*express/i.test(fullText)) courier = 'Ecom Express';
    else if (/ekart|e-kart/i.test(fullText)) courier = 'Ekart Logistics';

    var sku = 'SKU-Flipkart';
    var skuRowMatch = fullText.match(/SKU\s*ID\s*\|?\s*Description\s*QTY\s*1\s+([A-Za-z0-9._/-]{2,40})/i)
      || fullText.match(/\b1\s+([A-Za-z0-9._-]{3,35})\s*\|/i)
      || fullText.match(/sku(?:\s*id)?\s*[:#-]?\s*([A-Za-z0-9._/-]{2,40})/i)
      || fullText.match(/fsn\s*[:#-]?\s*([A-Z0-9]{6,25})/i);
    if (skuRowMatch && skuRowMatch[1] && !/^(description|qty|id)$/i.test(skuRowMatch[1])) {
      sku = skuRowMatch[1].trim();
    }

    var qty = 1;
    var totalQtyMatch = fullText.match(/TOTAL\s*QTY\s*[:#-]?\s*(\d{1,3})\b/i);
    if (totalQtyMatch && totalQtyMatch[1]) {
      var parsedQty = parseInt(totalQtyMatch[1], 10);
      if (parsedQty > 0 && parsedQty < 1000) qty = parsedQty;
    }

    return { courier: courier, sku: sku, qty: qty };
  }

  async function handleFiles(rawList) {
    hideAlert();
    var allFiles = Array.prototype.slice.call(rawList || []);
    if (!allFiles.length) return;

    var validPdfs = [];
    for (var i = 0; i < allFiles.length; i++) {
      if (isLikelyPdf(allFiles[i]) && allFiles[i].size > 0) validPdfs.push(allFiles[i]);
    }

    if (!validPdfs.length) {
      showAlert('Valid Flipkart <strong>.pdf</strong> file select karein.');
      return;
    }
    if (!checkLibrariesReady()) return;

    var mySession = ++activeSession;
    uploadArea.classList.add('hidden');
    resultArea.classList.add('hidden');
    editorArea.classList.add('hidden');
    loadingEl.classList.remove('hidden');
    if (loadingText) loadingText.textContent = 'Scanning Flipkart label borders & SKU/QTY...';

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
        showAlert('PDF password-protected hai. Pehle <a href="unlock-pdf.html" class="content-link">unlock karein</a>.');
      } else {
        showAlert('PDF read nahi ho payi. Confirm karein ki yeh genuine Flipkart Seller Hub PDF hai.');
      }
    }
  }

  async function parseAndPreviewFiles(mySession) {
    parsedPages = [];
    var totalOrders = 0;
    var offCanvas = document.createElement('canvas');

    for (var fIdx = 0; fIdx < fileQueue.length; fIdx++) {
      if (mySession !== activeSession) return;
      var bytes = new Uint8Array(await fileQueue[fIdx].arrayBuffer());
      if (mySession !== activeSession) return;

      var pdfDoc = null;
      try {
        pdfDoc = await window.pdfjsLib.getDocument({ data: bytes }).promise;
        if (mySession !== activeSession) return;
        totalOrders += pdfDoc.numPages;

        for (var p = 1; p <= pdfDoc.numPages; p++) {
          if (mySession !== activeSession) return;
          var pg = await pdfDoc.getPage(p);
          var baseVp = pg.getViewport({ scale: 1.0 });
          var tc = await pg.getTextContent();

          var chunks = [];
          for (var c = 0; c < tc.items.length; c++) {
            var s = (tc.items[c].str || '').trim();
            if (s) chunks.push(s);
          }
          var fullText = chunks.join(' ');
          var meta = parseFlipkartOrderMeta(fullText);

          var pageSplit = detectSplitFromText(tc, baseVp.height);
          var hasInvoice = pageSplit !== null;
          var effectiveSplit = hasInvoice ? pageSplit : 0.46;

          // Render at scale 1.0 to scan exact black border bounds (left, right, top, bottom)
          offCanvas.width = Math.round(baseVp.width);
          offCanvas.height = Math.round(baseVp.height);
          var offCtx = offCanvas.getContext('2d');
          await pg.render({ canvasContext: offCtx, viewport: baseVp }).promise;
          var bounds = scanLabelBoundsFromCanvas(offCanvas, effectiveSplit);

          if (fIdx === 0 && p === 1) {
            if (hasInvoice) {
              setSplitPercent(Math.round(effectiveSplit * 100), false);
              if (autoDetectBadge) autoDetectBadge.textContent = 'Auto-Detected (' + Math.round(effectiveSplit * 100) + '%)';
            } else {
              setSplitPercent(46, false);
              if (autoDetectBadge) autoDetectBadge.textContent = 'Fallback (46%)';
            }

            if (bounds) {
              previewBoxPct = {
                left: bounds.leftRatio * 100,
                right: (1 - bounds.rightRatio) * 100
              };
            } else {
              previewBoxPct = { left: 0, right: 0 };
            }

            if (previewCanvas) {
              var prevVp = pg.getViewport({ scale: 1.5 });
              previewCanvas.width = prevVp.width;
              previewCanvas.height = prevVp.height;
              var pCtx = previewCanvas.getContext('2d');
              if (pCtx) await pg.render({ canvasContext: pCtx, viewport: prevVp }).promise;
            }
            updateOverlayBox();
          }

          parsedPages.push({
            fileIndex: fIdx,
            pageIndex: p - 1,
            courier: meta.courier,
            sku: meta.sku,
            qty: meta.qty,
            bounds: bounds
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
    if (!parsedPages.length) throw new Error('No pages found.');

    fileStatsSummary.textContent = 'Loaded ' + totalOrders + ' order' + (totalOrders === 1 ? '' : 's') + ' across ' + fileQueue.length + ' file' + (fileQueue.length === 1 ? '' : 's');
    loadingEl.classList.add('hidden');
    editorArea.classList.remove('hidden');
  }

  function getCropBoxForPage(srcPage, pageMeta, currentSplitRatio) {
    var sz = srcPage.getSize();
    var cutBottom = sz.height * (1 - currentSplitRatio);

    if (pageMeta && pageMeta.bounds) {
      var b = pageMeta.bounds;
      var left = Math.max(0, b.leftRatio * sz.width - 4);
      var right = Math.min(sz.width, b.rightRatio * sz.width + 4);
      var top = Math.min(sz.height, sz.height * (1 - b.topRatio) + 8);
      var bottom = Math.max(0, cutBottom + 5);
      if ((right - left) > 40 && (top - bottom) > 40) {
        return { left: left, bottom: bottom, right: right, top: top };
      }
    }

    return { left: 0, bottom: cutBottom, right: sz.width, top: sz.height };
  }

  function drawCellStamps(page, cellX, cellY, cellW, cellH, it, opts) {
    if (opts.highlightMulti && it.qty > 1) {
      var badgeW = 72;
      var badgeH = 15;
      var bx = cellX + cellW - badgeW - 4;
      var by = cellY + cellH - badgeH - 4;
      page.drawRectangle({
        x: bx, y: by, width: badgeW, height: badgeH,
        color: window.PDFLib.rgb(0.88, 0.11, 0.11)
      });
      page.drawText('QTY: ' + it.qty + ' (MULTI)', {
        x: bx + 5, y: by + 4.5, size: 6.5,
        color: window.PDFLib.rgb(1, 1, 1)
      });
    }

    var foot = opts.customText || '';
    if (opts.stampTime) {
      var stamp = sanitizeForStandardFont(new Date().toLocaleString('en-IN', { dateStyle: 'short', timeStyle: 'short' }));
      foot += (foot ? ' | ' : '') + stamp;
    }
    if (foot) {
      page.drawText(foot.substring(0, 55), {
        x: cellX + 6, y: cellY + 3, size: 6,
        color: window.PDFLib.rgb(0.35, 0.35, 0.35)
      });
    }
  }

  async function generateLabelsPDF(pages, layout, opts) {
    var outDoc = await window.PDFLib.PDFDocument.create();
    var loadedDocs = {};
    for (var i = 0; i < fileQueue.length; i++) {
      loadedDocs[i] = await window.PDFLib.PDFDocument.load(await fileQueue[i].arrayBuffer());
    }

    var footerSpace = (opts.customText || opts.stampTime) ? 12 : 4;

    if (layout === 'thermal-3x5' || layout === 'thermal') {
      var TW = layout === 'thermal-3x5' ? 216 : 288; // 3x5 in or 4x6 in
      var TH = layout === 'thermal-3x5' ? 360 : 432;

      for (var t = 0; t < pages.length; t++) {
        var it = pages[t];
        var srcPage = loadedDocs[it.fileIndex].getPage(it.pageIndex);
        var box = getCropBoxForPage(srcPage, it, opts.splitRatio);
        var boxW = box.right - box.left;
        var boxH = box.top - box.bottom;

        var embedded = await outDoc.embedPage(srcPage, box);
        var newPage = outDoc.addPage([TW, TH]);
        var scale = Math.min((TW - 8) / boxW, (TH - 8 - footerSpace) / boxH);
        var scaledW = boxW * scale;
        var scaledH = boxH * scale;

        newPage.drawPage(embedded, {
          x: (TW - scaledW) / 2,
          y: footerSpace + (TH - footerSpace - scaledH) / 2,
          xScale: scale,
          yScale: scale
        });
        drawCellStamps(newPage, 0, 0, TW, TH, it, opts);
      }
    } else if (layout === 'a4-4in1') {
      var A4W = 595.28, A4H = 841.89, cW = A4W / 2, cH = A4H / 2;
      var curPg = null;

      for (var k = 0; k < pages.length; k++) {
        var slot = k % 4;
        if (slot === 0) {
          curPg = outDoc.addPage([A4W, A4H]);
          curPg.drawLine({ start: { x: cW, y: 0 }, end: { x: cW, y: A4H }, thickness: 0.5, color: window.PDFLib.rgb(0.78, 0.78, 0.78), dashArray: [4, 4] });
          curPg.drawLine({ start: { x: 0, y: cH }, end: { x: A4W, y: cH }, thickness: 0.5, color: window.PDFLib.rgb(0.78, 0.78, 0.78), dashArray: [4, 4] });
        }
        var it4 = pages[k];
        var srcPage4 = loadedDocs[it4.fileIndex].getPage(it4.pageIndex);
        var box4 = getCropBoxForPage(srcPage4, it4, opts.splitRatio);
        var boxW4 = box4.right - box4.left;
        var boxH4 = box4.top - box4.bottom;
        var embedded4 = await outDoc.embedPage(srcPage4, box4);

        var col = slot % 2;
        var row = Math.floor(slot / 2);
        var cellX = col * cW;
        var cellY = (1 - row) * cH;
        var scale4 = Math.min((cW - 16) / boxW4, (cH - 16 - footerSpace) / boxH4);

        curPg.drawPage(embedded4, {
          x: cellX + (cW - boxW4 * scale4) / 2,
          y: cellY + footerSpace + (cH - footerSpace - boxH4 * scale4) / 2,
          xScale: scale4,
          yScale: scale4
        });
        drawCellStamps(curPg, cellX, cellY, cW, cH, it4, opts);
      }
    } else if (layout === 'a4-2in1') {
      var A4W2 = 595.28, A4H2 = 841.89, cH2 = A4H2 / 2;
      var curPg2 = null;

      for (var m = 0; m < pages.length; m++) {
        var slot2 = m % 2;
        if (slot2 === 0) {
          curPg2 = outDoc.addPage([A4W2, A4H2]);
          curPg2.drawLine({ start: { x: 0, y: cH2 }, end: { x: A4W2, y: cH2 }, thickness: 0.5, color: window.PDFLib.rgb(0.78, 0.78, 0.78), dashArray: [4, 4] });
        }
        var it2 = pages[m];
        var srcPage2 = loadedDocs[it2.fileIndex].getPage(it2.pageIndex);
        var box2 = getCropBoxForPage(srcPage2, it2, opts.splitRatio);
        var boxW2 = box2.right - box2.left;
        var boxH2 = box2.top - box2.bottom;
        var embedded2 = await outDoc.embedPage(srcPage2, box2);

        var cellY2 = (1 - slot2) * cH2;
        var scale2 = Math.min((A4W2 - 28) / boxW2, (cH2 - 20 - footerSpace) / boxH2);

        curPg2.drawPage(embedded2, {
          x: (A4W2 - boxW2 * scale2) / 2,
          y: cellY2 + footerSpace + (cH2 - footerSpace - boxH2 * scale2) / 2,
          xScale: scale2,
          yScale: scale2
        });
        drawCellStamps(curPg2, 0, cellY2, A4W2, cH2, it2, opts);
      }
    }

    return outDoc.save();
  }

  async function generateInvoicesPDF(pages, ratio) {
    var outDoc = await window.PDFLib.PDFDocument.create();
    var loadedDocs = {};
    for (var i = 0; i < fileQueue.length; i++) {
      loadedDocs[i] = await window.PDFLib.PDFDocument.load(await fileQueue[i].arrayBuffer());
    }

    for (var j = 0; j < pages.length; j++) {
      var it = pages[j];
      var srcPage = loadedDocs[it.fileIndex].getPage(it.pageIndex);
      var sz = srcPage.getSize();
      var invH = Math.max(40, sz.height * (1 - ratio));

      var embedded = await outDoc.embedPage(srcPage, {
        left: 0, bottom: 0, right: sz.width, top: invH
      });
      var newPage = outDoc.addPage([sz.width, invH]);
      newPage.drawPage(embedded, { x: 0, y: 0, xScale: 1, yScale: 1 });
    }
    return outDoc.save();
  }

  async function generatePicklistPDF(pages) {
    var doc = await window.PDFLib.PDFDocument.create();
    var summary = {};
    var totalItems = 0;

    for (var i = 0; i < pages.length; i++) {
      var p = pages[i];
      var key = p.sku + '||' + p.courier;
      if (!summary[key]) summary[key] = { sku: p.sku, courier: p.courier, count: 0, qty: 0 };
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
      var layoutMode = layoutRadio ? layoutRadio.value : 'thermal-3x5';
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
      dlLabelsBtn.download = 'flipkart-cropped-labels-' + layoutMode + '.pdf';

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
      showAlert('Processing failed. Please confirm your file is a genuine Flipkart Seller Hub order PDF.');
      processBtn.disabled = false;
      processBtn.innerHTML = '<i class="fa-solid fa-scissors" aria-hidden="true"></i> Crop &amp; Prepare Flipkart Labels';
    }
  }

  if (dropZone && fileInput) {
    dropZone.addEventListener('click', function () { fileInput.click(); });
    dropZone.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); }
    });
    dropZone.addEventListener('dragover', function (e) { e.preventDefault(); dropZone.classList.add('drag-active'); });
    dropZone.addEventListener('dragleave', function () { dropZone.classList.remove('drag-active'); });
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
      setSplitPercent(parseInt(splitSlider.value, 10) || 46, true);
    });
  }
  if (addMoreBtn && fileInput) addMoreBtn.addEventListener('click', function () { fileInput.click(); });
  if (resetEditorBtn) resetEditorBtn.addEventListener('click', resetTool);
  if (processBtn) processBtn.addEventListener('click', processFlipkartPDFs);
  if (anotherBtn) anotherBtn.addEventListener('click', resetTool);

  updateLayoutStyles();
})();
