(function () {
  'use strict';

  function init() {
    var toolAlert = document.getElementById('toolAlert');
    var toolAlertText = document.getElementById('toolAlertText');
    var uploadArea = document.getElementById('uploadArea');
    var dropZone = document.getElementById('dropZone');
    var fileInput = document.getElementById('fileInput');
    var loading = document.getElementById('loading');
    var previewArea = document.getElementById('previewArea');

    var fileNameDisp = document.getElementById('fileName');
    var fileMetaDisp = document.getElementById('fileMeta');
    var changeFileBtn = document.getElementById('changeFileBtn');
    var sheetTabs = document.getElementById('sheetTabs');
    var sheetPreview = document.getElementById('sheet-preview');

    var sheetScopeSelect = document.getElementById('sheetScope');
    var orientationSelect = document.getElementById('pageOrientation');
    var pageSizeSelect = document.getElementById('pageSize');
    var downloadPdfBtn = document.getElementById('downloadPdfBtn');
    var printFallbackBtn = document.getElementById('printFallbackBtn');

    var successBanner = document.getElementById('successBanner');
    var successText = document.getElementById('successText');
    var redownloadLink = document.getElementById('redownloadLink');

    var workbook = null;
    var activeSheetIndex = 0;
    var currentFileName = 'spreadsheet.xlsx';
    var lastDownloadUrl = null;

    function formatBytes(bytes) {
      if (!bytes || bytes < 1024) return (bytes || 0) + ' B';
      var kb = bytes / 1024;
      if (kb < 1024) return kb.toFixed(1) + ' KB';
      return (kb / 1024).toFixed(2) + ' MB';
    }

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

    function setLoading(show) {
      if (!loading) return;
      if (show) loading.classList.remove('hidden');
      else loading.classList.add('hidden');
    }

    function showSuccess(text, blobUrl, filename) {
      if (lastDownloadUrl && lastDownloadUrl !== blobUrl) {
        try { URL.revokeObjectURL(lastDownloadUrl); } catch (e) {}
      }
      lastDownloadUrl = blobUrl;
      if (successBanner && successText && redownloadLink) {
        successText.textContent = text;
        redownloadLink.href = blobUrl;
        redownloadLink.download = filename;
        successBanner.classList.remove('hidden');
      }
    }

    function hideSuccess() {
      if (successBanner) successBanner.classList.add('hidden');
    }

    function trimTrailingEmptyCols(rows) {
      if (!rows || !rows.length) return [];
      var maxCols = 0;
      for (var r = 0; r < rows.length; r++) {
        var row = rows[r] || [];
        for (var c = row.length - 1; c >= 0; c--) {
          if (row[c] !== null && row[c] !== undefined && String(row[c]).trim() !== '') {
            if (c + 1 > maxCols) maxCols = c + 1;
            break;
          }
        }
      }
      if (maxCols === 0) return [];
      var cleaned = [];
      for (var r2 = 0; r2 < rows.length; r2++) {
        var src = rows[r2] || [];
        var out = [];
        var hasData = false;
        for (var c2 = 0; c2 < maxCols; c2++) {
          var val = (c2 < src.length && src[c2] !== null && src[c2] !== undefined) ? String(src[c2]) : '';
          if (val.trim() !== '') hasData = true;
          out.push(val);
        }
        if (hasData) cleaned.push(out);
      }
      return cleaned;
    }

    function getSheetRows(sheetName) {
      var ws = workbook.Sheets[sheetName];
      if (!ws) return [];
      var raw = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '', raw: false });
      return trimTrailingEmptyCols(raw);
    }

    function renderSheetPreview(idx) {
      if (!workbook || !workbook.SheetNames || !workbook.SheetNames.length) return;
      activeSheetIndex = idx;
      var sheetName = workbook.SheetNames[idx];
      var rows = getSheetRows(sheetName);

      if (sheetTabs) {
        var btns = sheetTabs.querySelectorAll('.excel-sheet-tab');
        btns.forEach(function (b, i) {
          b.classList.toggle('is-active', i === idx);
          b.setAttribute('aria-selected', i === idx ? 'true' : 'false');
        });
      }

      if (!rows.length) {
        sheetPreview.innerHTML = '<p class="text-sm text-slate-500 dark:text-slate-400 py-8 text-center">This worksheet is empty.</p>';
        return;
      }

      var table = document.createElement('table');
      table.className = 'excel-table';

      var thead = document.createElement('thead');
      var headRow = document.createElement('tr');
      rows[0].forEach(function (cell) {
        var th = document.createElement('th');
        th.textContent = cell;
        headRow.appendChild(th);
      });
      thead.appendChild(headRow);
      table.appendChild(thead);

      var tbody = document.createElement('tbody');
      var previewLimit = Math.min(rows.length, 500);
      for (var r = 1; r < previewLimit; r++) {
        var tr = document.createElement('tr');
        rows[r].forEach(function (cell) {
          var td = document.createElement('td');
          td.textContent = cell;
          tr.appendChild(td);
        });
        tbody.appendChild(tr);
      }
      table.appendChild(tbody);

      sheetPreview.innerHTML = '';
      sheetPreview.appendChild(table);

      if (rows.length > previewLimit) {
        var note = document.createElement('p');
        note.className = 'text-xs text-slate-500 dark:text-slate-400 mt-3';
        note.textContent = 'Showing first ' + previewLimit + ' rows in preview. All ' + rows.length + ' rows will be included in the downloaded PDF.';
        sheetPreview.appendChild(note);
      }
    }

    function renderSheetTabs() {
      if (!sheetTabs || !workbook) return;
      sheetTabs.innerHTML = '';
      workbook.SheetNames.forEach(function (name, idx) {
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'excel-sheet-tab' + (idx === activeSheetIndex ? ' is-active' : '');
        btn.setAttribute('role', 'tab');
        btn.setAttribute('aria-selected', idx === activeSheetIndex ? 'true' : 'false');
        btn.textContent = name;
        btn.addEventListener('click', function () {
          renderSheetPreview(idx);
        });
        sheetTabs.appendChild(btn);
      });
    }

    async function handleFile(file) {
      hideAlert();
      hideSuccess();
      if (!file) return;

      var name = file.name || 'spreadsheet.xlsx';
      if (!/\.(xlsx|xls|csv|ods)$/i.test(name)) {
        showAlert('Please select a valid spreadsheet file (<strong>.xlsx</strong>, <strong>.xls</strong>, or <strong>.csv</strong>).');
        return;
      }

      if (typeof XLSX === 'undefined') {
        showAlert('Spreadsheet engine failed to load. Please refresh the page and try again.');
        return;
      }

      uploadArea.classList.add('hidden');
      setLoading(true);

      try {
        var buffer = await file.arrayBuffer();
        var data = new Uint8Array(buffer);
        var wb = XLSX.read(data, { type: 'array' });

        if (!wb || !wb.SheetNames || wb.SheetNames.length === 0) {
          throw new Error('EMPTY_WORKBOOK');
        }

        workbook = wb;
        currentFileName = name;
        activeSheetIndex = 0;

        var firstRows = getSheetRows(wb.SheetNames[0]);
        if (orientationSelect && firstRows.length && firstRows[0].length > 6) {
          orientationSelect.value = 'landscape';
        } else if (orientationSelect) {
          orientationSelect.value = 'portrait';
        }

        if (fileNameDisp) fileNameDisp.textContent = currentFileName;
        if (fileMetaDisp) {
          var count = wb.SheetNames.length;
          fileMetaDisp.textContent = count + (count === 1 ? ' worksheet' : ' worksheets') + ' · ' + formatBytes(file.size);
        }

        if (sheetScopeSelect) {
          sheetScopeSelect.disabled = wb.SheetNames.length <= 1;
          if (wb.SheetNames.length <= 1) sheetScopeSelect.value = 'current';
        }

        renderSheetTabs();
        renderSheetPreview(0);

        setLoading(false);
        previewArea.classList.remove('hidden');
      } catch (err) {
        setLoading(false);
        uploadArea.classList.remove('hidden');
        previewArea.classList.add('hidden');
        workbook = null;
        if (fileInput) fileInput.value = '';

        var msg = (err && err.message) ? err.message : '';
        if (/password|encrypt|CFB/i.test(msg)) {
          showAlert('This Excel file appears to be password-protected or encrypted. Please remove the password in your spreadsheet app and try again.');
        } else {
          showAlert('Could not read this spreadsheet. Please verify it is a valid, uncorrupted <strong>.xlsx</strong>, <strong>.xls</strong>, or <strong>.csv</strong> file.');
        }
      }
    }

    function resetTool() {
      hideAlert();
      hideSuccess();
      workbook = null;
      activeSheetIndex = 0;
      if (fileInput) fileInput.value = '';
      if (sheetTabs) sheetTabs.innerHTML = '';
      if (sheetPreview) sheetPreview.innerHTML = '';
      previewArea.classList.add('hidden');
      uploadArea.classList.remove('hidden');
      if (lastDownloadUrl) {
        try { URL.revokeObjectURL(lastDownloadUrl); } catch (e) {}
        lastDownloadUrl = null;
      }
    }

    async function exportDirectPdf() {
      hideAlert();
      if (!workbook) {
        showAlert('Please select an Excel or CSV file first.');
        return;
      }
      if (!window.jspdf || !window.jspdf.jsPDF) {
        showAlert('PDF export library did not finish loading. Use the <strong>Print / Save PDF</strong> button or refresh the page.');
        return;
      }

      var originalHtml = downloadPdfBtn.innerHTML;
      downloadPdfBtn.disabled = true;
      downloadPdfBtn.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin" aria-hidden="true"></i> Building PDF...';

      try {
        var orientation = orientationSelect ? orientationSelect.value : 'portrait';
        var format = pageSizeSelect ? pageSizeSelect.value : 'a4';
        var scope = sheetScopeSelect ? sheetScopeSelect.value : 'current';

        var targetSheets = scope === 'all'
          ? workbook.SheetNames.slice()
          : [workbook.SheetNames[activeSheetIndex]];

        var jsPDFCtor = window.jspdf.jsPDF;
        var doc = new jsPDFCtor({
          orientation: orientation,
          unit: 'pt',
          format: format
        });

        var exportedCount = 0;
        var totalRowsExported = 0;

        targetSheets.forEach(function (sheetName) {
          var rows = getSheetRows(sheetName);
          if (!rows.length) return;

          if (exportedCount > 0) {
            doc.addPage(format, orientation);
          }

          doc.setFont('helvetica', 'bold');
          doc.setFontSize(12);
          doc.setTextColor(15, 23, 42);
          doc.text(String(sheetName), 28, 32);

          var head = [rows[0]];
          var body = rows.slice(1);
          var colCount = rows[0].length;
          var fontSize = colCount > 10 ? 6.5 : (colCount > 7 ? 7.5 : 8.5);

          if (typeof doc.autoTable === 'function') {
            doc.autoTable({
              head: head,
              body: body,
              startY: 42,
              margin: { top: 36, right: 24, bottom: 32, left: 24 },
              styles: {
                font: 'helvetica',
                fontSize: fontSize,
                cellPadding: 4,
                overflow: 'linebreak',
                lineColor: [203, 213, 225],
                lineWidth: 0.5,
                textColor: [30, 41, 59]
              },
              headStyles: {
                fillColor: [37, 99, 235],
                textColor: [255, 255, 255],
                fontStyle: 'bold'
              },
              alternateRowStyles: {
                fillColor: [248, 250, 252]
              }
            });
          } else {
            throw new Error('AUTOTABLE_MISSING');
          }

          exportedCount++;
          totalRowsExported += rows.length;
        });

        if (exportedCount === 0) {
          showAlert('The selected worksheet(s) contain no data to export.');
          return;
        }

        var totalPages = doc.getNumberOfPages();
        var pageW = doc.internal.pageSize.getWidth();
        var pageH = doc.internal.pageSize.getHeight();
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(8);
        doc.setTextColor(100, 116, 139);
        for (var p = 1; p <= totalPages; p++) {
          doc.setPage(p);
          doc.text('Page ' + p + ' of ' + totalPages, pageW - 24, pageH - 14, { align: 'right' });
        }

        var pdfArrayBuffer = doc.output('arraybuffer');
        var blob = new Blob([pdfArrayBuffer], { type: 'application/pdf' });
        var blobUrl = URL.createObjectURL(blob);
        var outName = currentFileName.replace(/\.(xlsx|xls|csv|ods)$/i, '') + '_PDF_Mechanic.pdf';

        var a = document.createElement('a');
        a.href = blobUrl;
        a.download = outName;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);

        showSuccess(
          'Converted ' + exportedCount + (exportedCount === 1 ? ' worksheet' : ' worksheets') +
          ' (' + totalRowsExported + ' rows · ' + totalPages + (totalPages === 1 ? ' page' : ' pages') +
          ' · ' + formatBytes(pdfArrayBuffer.byteLength) + ')',
          blobUrl,
          outName
        );
      } catch (err) {
        showAlert('Could not generate PDF: ' + ((err && err.message) ? err.message : 'Unexpected error.'));
      } finally {
        downloadPdfBtn.disabled = false;
        downloadPdfBtn.innerHTML = originalHtml;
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
      ['dragenter', 'dragover'].forEach(function (evtName) {
        dropZone.addEventListener(evtName, function (e) {
          e.preventDefault();
          e.stopPropagation();
          dropZone.classList.add('drag-active');
        });
      });
      ['dragleave', 'drop'].forEach(function (evtName) {
        dropZone.addEventListener(evtName, function (e) {
          e.preventDefault();
          e.stopPropagation();
          dropZone.classList.remove('drag-active');
        });
      });
      dropZone.addEventListener('drop', function (e) {
        var files = e.dataTransfer && e.dataTransfer.files;
        if (files && files.length > 0) handleFile(files[0]);
      });
      fileInput.addEventListener('change', function (e) {
        if (e.target.files && e.target.files[0]) handleFile(e.target.files[0]);
      });
    }

    if (changeFileBtn) changeFileBtn.addEventListener('click', resetTool);
    if (downloadPdfBtn) downloadPdfBtn.addEventListener('click', exportDirectPdf);
    if (printFallbackBtn) {
      printFallbackBtn.addEventListener('click', function () {
        window.print();
      });
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();