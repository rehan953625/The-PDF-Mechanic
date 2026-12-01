(function () {
  'use strict';

  var PDFJS_WORKER_SRC = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
  var DEFAULT_BTN_HTML = 'Crop &amp; Prepare Amazon Labels <i class="fa-solid fa-arrow-right" aria-hidden="true"></i>';

  // --- State ---
  var fileQueue = [];
  var parsedOrders = [];       // Label pages (combined label+invoice OR standalone label pages)
  var standaloneInvoices = []; // Separate tax invoice pages detected in 2-page-per-order Amazon PDFs
  var splitRatio = 0.50;
  var generatedUrls = { labels: null, invoices: null, picklist: null };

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

  // Strip characters outside printable WinAnsi ASCII so pdf-lib's built-in
  // Helvetica font never throws on Devanagari or narrow no-break spaces (\u202f).
  function sanitizeForStandardFont(str) {
    return String(str || '')
      .replace(/[\u00A0\u202F\u2009]/g, ' ')
      .replace(/[^\x20-\x7E]/g, '');
  }

  function revokeGeneratedUrls() {
    ['labels', 'invoices', 'picklist'].forEach(function (k) {
      if (generatedUrls[k]) {
        try { URL.revokeObjectURL(generatedUrls[k]); } catch (e) {}
        generatedUrls[k] = null;
      }
    });
  }

  function restoreProcessBtn() {
    var btn = byId('processBtn');
    if (!btn) return;
    btn.disabled = false;
    btn.innerHTML = DEFAULT_BTN_HTML;
  }

  function updateLayoutStyles() {
    ['opt-thermal', 'opt-a4-4in1', 'opt-a4-2in1'].forEach(function (id) {
      var el = byId(id);
      if (!el) return;
      el.classList.remove('border-brand-500', 'bg-brand-50/50', 'dark:bg-brand-900/20');
      el.classList.add('border-slate-200', 'dark:border-slate-700');
    });
    var checkedEl = document.querySelector('input[name="layoutMode"]:checked');
    var checked = checkedEl ? checkedEl.value : 'thermal';
    var targetId = checked === 'thermal' ? 'opt-thermal' : checked === 'a4-4in1' ? 'opt-a4-4in1' : 'opt-a4-2in1';
    var active = byId(targetId);
    if (active) {
      active.classList.remove('border-slate-200', 'dark:border-slate-700');
      active.classList.add('border-brand-500', 'bg-brand-50/50', 'dark:bg-brand-900/20');
    }
  }

  function handleSliderChange(val) {
    var num = Math.max(25, Math.min(85, parseInt(val, 10) || 50));
    splitRatio = num / 100;
    var lbl = byId('splitPercentLabel');
    var overlay = byId('cropOverlay');
    if (lbl) lbl.textContent = num + '%';
    if (overlay) overlay.style.height = num + '%';
  }

  function resetTool() {
    revokeGeneratedUrls();
    fileQueue = [];
    parsedOrders = [];
    standaloneInvoices = [];
    splitRatio = 0.50;
    var input = byId('fileInput');
    if (input) input.value = '';
    var slider = byId('splitSlider');
    if (slider) slider.value = '50';
    handleSliderChange(50);
    if (byId('resultArea')) byId('resultArea').classList.add('hidden');
    if (byId('editorArea')) byId('editorArea').classList.add('hidden');
    if (byId('loading')) byId('loading').classList.add('hidden');
    if (byId('uploadArea')) byId('uploadArea').classList.remove('hidden');
    hideFileError();
    restoreProcessBtn();
  }

  function handleDrop(event) {
    event.preventDefault();
    var upload = byId('uploadArea');
    if (upload) upload.classList.remove('drag-active');
    var dropped = event && event.dataTransfer && event.dataTransfer.files
      ? Array.from(event.dataTransfer.files)
      : [];
    if (dropped.length) handleFileSelect({ target: { files: dropped } });
  }

  async function handleFileSelect(e) {
    hideFileError();
    var rawFiles = e && e.target && e.target.files ? Array.from(e.target.files) : [];
    var files = rawFiles.filter(function (f) {
      return (f.type || '').toLowerCase() === 'application/pdf' || /\.pdf$/i.test(f.name || '');
    });

    if (!files.length) {
      showFileError('No PDF files found in your selection. Please choose one or more .pdf files exported from Amazon Seller Central.');
      return;
    }
    if (files.length < rawFiles.length) {
      showFileError((rawFiles.length - files.length) + ' non-PDF file(s) skipped. Loaded ' + files.length + ' PDF file(s).');
    }

    if (typeof pdfjsLib === 'undefined') {
      showFileError('PDF preview engine (PDF.js) is still loading or unavailable offline. Please wait a moment and try again.');
      return;
    }
    if (pdfjsLib.GlobalWorkerOptions && !pdfjsLib.GlobalWorkerOptions.workerSrc) {
      pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_SRC;
    }

    if (byId('uploadArea')) byId('uploadArea').classList.add('hidden');
    if (byId('resultArea')) byId('resultArea').classList.add('hidden');
    if (byId('loading')) byId('loading').classList.remove('hidden');

    fileQueue = fileQueue.concat(files);
    try {
      await parseAndPreviewFiles();
    } catch (err) {
      console.error('Parsing error:', err);
      if (byId('loading')) byId('loading').classList.add('hidden');
      if (byId('uploadArea')) byId('uploadArea').classList.remove('hidden');
      showFileError('Could not read this PDF: ' + (err && err.message ? err.message : 'Invalid or encrypted file.') + ' Please confirm it is an unlocked Amazon Easy Ship PDF.');
      fileQueue = [];
      parsedOrders = [];
      standaloneInvoices = [];
    }
  }

  // Extract metadata from joined page text (handles PDF.js split text spans cleanly)
  function extractPageMetadata(items, pageHeight) {
    var fullText = items.map(function (it) { return it.str || ''; }).join(' ').replace(/\s+/g, ' ').trim();

    var courier = 'Amazon ATS';
    if (/delhivery/i.test(fullText)) courier = 'Delhivery';
    else if (/blue\s*dart/i.test(fullText)) courier = 'Blue Dart';
    else if (/xpressbees/i.test(fullText)) courier = 'Xpressbees';
    else if (/ecom\s*express/i.test(fullText)) courier = 'Ecom Express';
    else if (/shadowfax/i.test(fullText)) courier = 'Shadowfax';
    else if (/ats|amazon\s*transport/i.test(fullText)) courier = 'Amazon ATS';

    var sku = 'SKU-Amazon';
    var skuMatch = fullText.match(/(?:SKU|Merchant\s*SKU)\s*[:#-]?\s*([A-Za-z0-9._/-]{2,40})/i)
      || fullText.match(/ASIN\s*[:#-]?\s*(B0[A-Z0-9]{8}|[A-Z0-9]{10})/i)
      || fullText.match(/\b(B0[A-Z0-9]{8})\b/);
    if (skuMatch && skuMatch[1]) sku = skuMatch[1].trim();

    var qty = 1;
    var qtyMatch = fullText.match(/(?:Qty|Quantity|Units?)\s*[:#-]?\s*(\d{1,3})\b/i);
    if (qtyMatch && qtyMatch[1]) {
      var parsedQty = parseInt(qtyMatch[1], 10);
      if (Number.isFinite(parsedQty) && parsedQty >= 1) qty = parsedQty;
    }

    // Detect invoice marker Y position (PDF coordinate: 0 = bottom, pageHeight = top)
    var invoiceMarkerTopRatio = null;
    for (var i = 0; i < items.length; i++) {
      var str = (items[i].str || '').trim();
      if (/tax\s*invoice|bill\s*of\s*supply|retail\s*invoice|invoice\s*number/i.test(str)) {
        var yPdf = items[i].transform ? items[i].transform[5] : 0;
        var ratioFromTop = (pageHeight - yPdf) / pageHeight;
        if (invoiceMarkerTopRatio === null || ratioFromTop < invoiceMarkerTopRatio) {
          invoiceMarkerTopRatio = ratioFromTop;
        }
      }
    }

    var hasLabelSignals = /ship\s*to|awb|tracking\s*id|ordered\s*through\s*amazon|easy\s*ship|cod|prepaid|surface|standard/i.test(fullText);
    // Standalone invoice page (common in 2-page-per-order Amazon Seller Central PDFs):
    // Invoice heading appears near the top (< 25% down) AND no shipping-label header signals above it.
    var isStandaloneInvoice = invoiceMarkerTopRatio !== null && invoiceMarkerTopRatio < 0.25 && !hasLabelSignals;

    return {
      courier: courier,
      sku: sku,
      qty: qty,
      invoiceMarkerTopRatio: invoiceMarkerTopRatio,
      isStandaloneInvoice: isStandaloneInvoice
    };
  }

  async function parseAndPreviewFiles() {
    parsedOrders = [];
    standaloneInvoices = [];
    var previewRendered = false;

    for (var fIdx = 0; fIdx < fileQueue.length; fIdx++) {
      var file = fileQueue[fIdx];
      var arrayBuffer = await file.arrayBuffer();
      var pdfDoc = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;

      for (var p = 1; p <= pdfDoc.numPages; p++) {
        var pg = await pdfDoc.getPage(p);
        var vp1 = pg.getViewport({ scale: 1.0 });
        var tc = await pg.getTextContent();
        var meta = extractPageMetadata(tc.items || [], vp1.height);

        if (meta.isStandaloneInvoice) {
          standaloneInvoices.push({ fileIndex: fIdx, pageIndex: p - 1 });
          continue;
        }

        // Render first shipping-label page onto interactive preview canvas
        if (!previewRendered) {
          previewRendered = true;
          var viewport = pg.getViewport({ scale: 1.5 });
          var canvas = byId('previewCanvas');
          if (canvas) {
            canvas.width = viewport.width;
            canvas.height = viewport.height;
            var ctx = canvas.getContext('2d');
            await pg.render({ canvasContext: ctx, viewport: viewport }).promise;
          }
          if (meta.invoiceMarkerTopRatio !== null && meta.invoiceMarkerTopRatio > 0.28 && meta.invoiceMarkerTopRatio < 0.78) {
            var pct = Math.max(30, Math.min(75, Math.round((meta.invoiceMarkerTopRatio - 0.015) * 100)));
            var slider = byId('splitSlider');
            if (slider) slider.value = String(pct);
            handleSliderChange(pct);
          }
        }

        parsedOrders.push({
          fileIndex: fIdx,
          pageIndex: p - 1,
          courier: meta.courier,
          sku: meta.sku,
          qty: meta.qty,
          hasInlineInvoice: meta.invoiceMarkerTopRatio !== null && meta.invoiceMarkerTopRatio >= 0.25
        });
      }
    }

    if (!parsedOrders.length) {
      throw new Error('No Amazon shipping label pages were found in the uploaded file(s).');
    }

    var invNote = standaloneInvoices.length
      ? ' (' + standaloneInvoices.length + ' separate invoice page(s) auto-detected)'
      : '';
    var summaryEl = byId('fileStatsSummary');
    if (summaryEl) {
      summaryEl.textContent = 'Loaded ' + parsedOrders.length + ' order label(s) across ' + fileQueue.length + ' file(s)' + invNote;
    }

    if (byId('loading')) byId('loading').classList.add('hidden');
    if (byId('editorArea')) byId('editorArea').classList.remove('hidden');
  }

  async function processAmazonPDFs() {
    hideFileError();
    if (!parsedOrders.length) {
      showFileError('Please select at least one Amazon PDF file first.');
      return;
    }
    if (typeof PDFLib === 'undefined' || !PDFLib.PDFDocument) {
      showFileError('PDF generator library (pdf-lib) is still loading or unavailable offline. Please wait a moment and try again.');
      return;
    }

    var btn = byId('processBtn');
    if (btn) {
      btn.disabled = true;
      btn.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin mr-1" aria-hidden="true"></i> Processing...';
    }

    try {
      revokeGeneratedUrls();

      var sortEl = document.querySelector('input[name="sortMode"]:checked');
      var sortMode = sortEl ? sortEl.value : 'sku';
      var ordered = parsedOrders.slice();
      if (sortMode === 'sku') {
        ordered.sort(function (a, b) { return a.sku.localeCompare(b.sku) || a.courier.localeCompare(b.courier); });
      } else if (sortMode === 'courier') {
        ordered.sort(function (a, b) { return a.courier.localeCompare(b.courier) || a.sku.localeCompare(b.sku); });
      }

      var layoutEl = document.querySelector('input[name="layoutMode"]:checked');
      var layoutMode = layoutEl ? layoutEl.value : 'thermal';
      var customTextVal = sanitizeForStandardFont(byId('customText') ? byId('customText').value.trim() : '');
      var stampTime = byId('addTimestamp') ? byId('addTimestamp').checked : false;
      var highlightMulti = byId('multiQtyHighlight') ? byId('multiQtyHighlight').checked : true;
      var keepInvoices = byId('keepInvoiceCheck') ? byId('keepInvoiceCheck').checked : true;

      // Load each source PDF once for all exports
      var loadedDocs = {};
      for (var i = 0; i < fileQueue.length; i++) {
        loadedDocs[i] = await PDFLib.PDFDocument.load(await fileQueue[i].arrayBuffer());
      }

      // 1. Cropped Labels PDF (true /BBox clipped Form XObjects — zero invoice bleed!)
      var labelsBytes = await generateLabelsPDF(ordered, loadedDocs, layoutMode, {
        splitRatio: splitRatio,
        customText: customTextVal,
        stampTime: stampTime,
        highlightMulti: highlightMulti
      });
      generatedUrls.labels = URL.createObjectURL(new Blob([labelsBytes], { type: 'application/pdf' }));
      var dlLabels = byId('dlLabelsBtn');
      if (dlLabels) {
        dlLabels.href = generatedUrls.labels;
        dlLabels.download = 'amazon-cropped-labels.pdf';
      }

      // 2. Separate Invoices PDF
      var dlInvoices = byId('dlInvoicesBtn');
      if (keepInvoices) {
        var invBytes = await generateInvoicesPDF(ordered, standaloneInvoices, loadedDocs, splitRatio);
        generatedUrls.invoices = URL.createObjectURL(new Blob([invBytes], { type: 'application/pdf' }));
        if (dlInvoices) {
          dlInvoices.href = generatedUrls.invoices;
          dlInvoices.download = 'amazon-invoices.pdf';
          dlInvoices.classList.remove('hidden');
        }
      } else if (dlInvoices) {
        dlInvoices.classList.add('hidden');
      }

      // 3. Multi-page SKU Dispatch Picklist PDF
      var picklistBytes = await generatePicklistPDF(ordered);
      generatedUrls.picklist = URL.createObjectURL(new Blob([picklistBytes], { type: 'application/pdf' }));
      var dlPicklist = byId('dlPicklistBtn');
      if (dlPicklist) {
        dlPicklist.href = generatedUrls.picklist;
        dlPicklist.download = 'amazon-dispatch-picklist.pdf';
      }

      if (byId('editorArea')) byId('editorArea').classList.add('hidden');
      if (byId('resultArea')) byId('resultArea').classList.remove('hidden');
    } catch (err) {
      console.error(err);
      showFileError('Processing failed: ' + (err && err.message ? err.message : 'Unexpected error.') + ' Please confirm your file is an unlocked Amazon Easy Ship PDF.');
    } finally {
      restoreProcessBtn();
    }
  }

  function buildFooterStamp(opts) {
    var parts = [];
    if (opts.customText) parts.push(opts.customText);
    if (opts.stampTime) {
      var ts = new Date().toLocaleString('en-IN', { dateStyle: 'short', timeStyle: 'short' });
      parts.push(sanitizeForStandardFont(ts));
    }
    return parts.join(' | ');
  }

  function drawBadgesAndFooter(page, boxX, boxY, boxW, boxH, item, opts, font) {
    if (opts.highlightMulti && item.qty > 1) {
      var badgeW = 78;
      var badgeH = 16;
      var bx = boxX + boxW - badgeW - 6;
      var by = boxY + boxH - badgeH - 6;
      page.drawRectangle({ x: bx, y: by, width: badgeW, height: badgeH, color: PDFLib.rgb(0.86, 0.12, 0.12) });
      page.drawText('QTY: ' + item.qty + ' (MULTI)', {
        x: bx + 6,
        y: by + 5,
        size: 7.5,
        font: font,
        color: PDFLib.rgb(1, 1, 1)
      });
    }
    var foot = buildFooterStamp(opts);
    if (foot) {
      page.drawText(foot.substring(0, 70), {
        x: boxX + 8,
        y: boxY + 6,
        size: 6.5,
        font: font,
        color: PDFLib.rgb(0.3, 0.3, 0.3)
      });
    }
  }

  async function generateLabelsPDF(pages, loadedDocs, layout, opts) {
    var outDoc = await PDFLib.PDFDocument.create();
    var font = await outDoc.embedFont(PDFLib.StandardFonts.HelveticaBold);

    async function embedCroppedLabel(item) {
      var srcDoc = loadedDocs[item.fileIndex];
      var srcPage = srcDoc.getPage(item.pageIndex);
      var sz = srcPage.getSize();
      var sw = sz.width;
      var sh = sz.height;
      // If standalone label (no inline invoice detected AND user kept default or 2-page PDF), still respect user's splitRatio
      var labelH = sh * opts.splitRatio;
      var labelBottom = Math.max(0, sh - labelH);
      // True PDF /BBox clip via embedPage — completely eliminates bottom invoice bleed!
      var embedded = await outDoc.embedPage(srcPage, {
        left: 0,
        bottom: labelBottom,
        right: sw,
        top: sh
      });
      return { embedded: embedded, width: sw, height: labelH };
    }

    if (layout === 'thermal') {
      var TW = 288; // 4 inches (72 pt/in)
      var TH = 432; // 6 inches
      for (var i = 0; i < pages.length; i++) {
        var it = pages[i];
        var crop = await embedCroppedLabel(it);
        var newPage = outDoc.addPage([TW, TH]);
        var scale = Math.min((TW - 12) / crop.width, (TH - 26) / crop.height);
        var drawW = crop.width * scale;
        var drawH = crop.height * scale;

        newPage.drawPage(crop.embedded, {
          x: (TW - drawW) / 2,
          y: 16 + ((TH - 26) - drawH) / 2,
          xScale: scale,
          yScale: scale
        });
        drawBadgesAndFooter(newPage, 0, 0, TW, TH, it, opts, font);
      }
    } else if (layout === 'a4-4in1') {
      var A4W = 595.28;
      var A4H = 841.89;
      var cW = A4W / 2;
      var cH = A4H / 2;
      var curPg = null;

      for (var j = 0; j < pages.length; j++) {
        var slot = j % 4;
        if (slot === 0) {
          curPg = outDoc.addPage([A4W, A4H]);
          curPg.drawLine({ start: { x: cW, y: 0 }, end: { x: cW, y: A4H }, thickness: 0.5, color: PDFLib.rgb(0.78, 0.78, 0.78), dashArray: [4, 4] });
          curPg.drawLine({ start: { x: 0, y: cH }, end: { x: A4W, y: cH }, thickness: 0.5, color: PDFLib.rgb(0.78, 0.78, 0.78), dashArray: [4, 4] });
        }
        var it4 = pages[j];
        var crop4 = await embedCroppedLabel(it4);
        var col = slot % 2;
        var row = Math.floor(slot / 2);
        var cellX = col * cW;
        var cellY = (1 - row) * cH;

        var scale4 = Math.min((cW - 16) / crop4.width, (cH - 28) / crop4.height);
        var drawW4 = crop4.width * scale4;
        var drawH4 = crop4.height * scale4;

        curPg.drawPage(crop4.embedded, {
          x: cellX + (cW - drawW4) / 2,
          y: cellY + 14 + ((cH - 28) - drawH4) / 2,
          xScale: scale4,
          yScale: scale4
        });
        drawBadgesAndFooter(curPg, cellX, cellY, cW, cH, it4, opts, font);
      }
    } else if (layout === 'a4-2in1') {
      var W2 = 595.28;
      var H2 = 841.89;
      var halfH = H2 / 2;
      var pg2 = null;

      for (var k = 0; k < pages.length; k++) {
        var slot2 = k % 2;
        if (slot2 === 0) {
          pg2 = outDoc.addPage([W2, H2]);
          pg2.drawLine({ start: { x: 0, y: halfH }, end: { x: W2, y: halfH }, thickness: 0.5, color: PDFLib.rgb(0.78, 0.78, 0.78), dashArray: [4, 4] });
        }
        var it2 = pages[k];
        var crop2 = await embedCroppedLabel(it2);
        var cellY2 = (1 - slot2) * halfH;

        var scale2 = Math.min((W2 - 28) / crop2.width, (halfH - 28) / crop2.height);
        var drawW2 = crop2.width * scale2;
        var drawH2 = crop2.height * scale2;

        pg2.drawPage(crop2.embedded, {
          x: (W2 - drawW2) / 2,
          y: cellY2 + 14 + ((halfH - 28) - drawH2) / 2,
          xScale: scale2,
          yScale: scale2
        });
        drawBadgesAndFooter(pg2, 0, cellY2, W2, halfH, it2, opts, font);
      }
    }

    return await outDoc.save();
  }

  async function generateInvoicesPDF(orders, separateInvoices, loadedDocs, ratio) {
    var outDoc = await PDFLib.PDFDocument.create();

    if (separateInvoices && separateInvoices.length) {
      // 2-page-per-order Amazon PDF: copy standalone tax invoice pages cleanly at full size
      for (var s = 0; s < separateInvoices.length; s++) {
        var invRef = separateInvoices[s];
        var srcDocS = loadedDocs[invRef.fileIndex];
        var copied = await outDoc.copyPages(srcDocS, [invRef.pageIndex]);
        outDoc.addPage(copied[0]);
      }
    } else {
      // Combined 1-page Amazon PDF: clip bottom (1 - ratio) invoice half via true /BBox
      for (var i = 0; i < orders.length; i++) {
        var it = orders[i];
        var srcDoc = loadedDocs[it.fileIndex];
        var srcPage = srcDoc.getPage(it.pageIndex);
        var sz = srcPage.getSize();
        var invH = Math.max(50, sz.height * (1 - ratio));
        var embeddedInv = await outDoc.embedPage(srcPage, {
          left: 0,
          bottom: 0,
          right: sz.width,
          top: invH
        });
        var newPage = outDoc.addPage([sz.width, invH]);
        newPage.drawPage(embeddedInv, { x: 0, y: 0, xScale: 1, yScale: 1 });
      }
    }

    return await outDoc.save();
  }

  async function generatePicklistPDF(pages) {
    var doc = await PDFLib.PDFDocument.create();
    var fontRegular = await doc.embedFont(PDFLib.StandardFonts.Helvetica);
    var fontBold = await doc.embedFont(PDFLib.StandardFonts.HelveticaBold);

    var summary = {};
    var totalItems = 0;

    pages.forEach(function (p) {
      var key = p.sku + '||' + p.courier;
      if (!summary[key]) summary[key] = { sku: p.sku, courier: p.courier, count: 0, qty: 0 };
      summary[key].count += 1;
      summary[key].qty += p.qty;
      totalItems += p.qty;
    });

    var rows = Object.values(summary).sort(function (a, b) {
      return a.sku.localeCompare(b.sku) || a.courier.localeCompare(b.courier);
    });

    var dateStr = sanitizeForStandardFont(new Date().toLocaleDateString('en-IN'));

    function addPicklistPage(pageNum) {
      var pg = doc.addPage([595.28, 841.89]);
      pg.drawText('Amazon India Dispatch Summary & Picklist' + (pageNum > 1 ? ' (Page ' + pageNum + ')' : ''), {
        x: 40, y: 800, size: 15, font: fontBold, color: PDFLib.rgb(0.08, 0.12, 0.2)
      });
      pg.drawText('Date: ' + dateStr + ' | Total Orders: ' + pages.length + ' | Total Units: ' + totalItems, {
        x: 40, y: 780, size: 9, font: fontRegular, color: PDFLib.rgb(0.35, 0.38, 0.45)
      });
      var headerY = 748;
      pg.drawText('ASIN / SKU Code', { x: 40, y: headerY, size: 9, font: fontBold });
      pg.drawText('Courier', { x: 300, y: headerY, size: 9, font: fontBold });
      pg.drawText('Orders', { x: 425, y: headerY, size: 9, font: fontBold });
      pg.drawText('Total Qty', { x: 495, y: headerY, size: 9, font: fontBold });
      pg.drawLine({ start: { x: 40, y: headerY - 6 }, end: { x: 555, y: headerY - 6 }, thickness: 1, color: PDFLib.rgb(0.8, 0.8, 0.8) });
      return { page: pg, y: headerY - 24 };
    }

    var pageNum = 1;
    var cur = addPicklistPage(pageNum);

    rows.forEach(function (info) {
      if (cur.y < 54) {
        pageNum += 1;
        cur = addPicklistPage(pageNum);
      }
      cur.page.drawText(sanitizeForStandardFont(info.sku).substring(0, 42), { x: 40, y: cur.y, size: 8.5, font: fontRegular });
      cur.page.drawText(sanitizeForStandardFont(info.courier).substring(0, 20), { x: 300, y: cur.y, size: 8.5, font: fontRegular });
      cur.page.drawText(String(info.count), { x: 425, y: cur.y, size: 8.5, font: fontRegular });
      cur.page.drawText(String(info.qty), { x: 495, y: cur.y, size: 8.5, font: fontBold });
      cur.y -= 18;
    });

    return await doc.save();
  }

  // Expose handlers for HTML controls
  window.updateLayoutStyles = updateLayoutStyles;
  window.handleSliderChange = handleSliderChange;
  window.handleFileSelect = handleFileSelect;
  window.handleDrop = handleDrop;
  window.processAmazonPDFs = processAmazonPDFs;
  window.resetTool = resetTool;
  window.showFileError = showFileError;
  window.hideFileError = hideFileError;
  window.__AMAZON_CROPPER_DEBUG__ = {
    sanitizeForStandardFont: sanitizeForStandardFont,
    extractPageMetadata: extractPageMetadata
  };
})();