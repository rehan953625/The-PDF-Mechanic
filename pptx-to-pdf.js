(function () {
  'use strict';

  var DRAWINGML_NS = 'http://schemas.openxmlformats.org/drawingml/2006/main';
  var PRES_NS = 'http://schemas.openxmlformats.org/presentationml/2006/main';
  var REL_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

  var selectedFile = null;
  var loadedZip = null;
  var orderedSlides = [];
  var lastBlobUrl = null;
  var isConverting = false;

  function $(id) {
    return document.getElementById(id);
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

  function isPptxFile(file) {
    if (!file) return false;
    var validType = file.type === 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
    var validExt = /\.pptx$/i.test(file.name || '');
    return validType || validExt;
  }

  function normalizeZipPath(baseDir, target) {
    var parts = (baseDir + '/' + target).split('/');
    var stack = [];
    for (var i = 0; i < parts.length; i++) {
      var seg = parts[i];
      if (!seg || seg === '.') continue;
      if (seg === '..') {
        if (stack.length) stack.pop();
      } else {
        stack.push(seg);
      }
    }
    return stack.join('/');
  }

  function cleanPdfText(str) {
    return String(str || '')
      .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
      .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
      .replace(/[\u2013\u2014\u2212]/g, '-')
      .replace(/\u2026/g, '...')
      .replace(/\u2022/g, '*')
      .replace(/\u00A0/g, ' ')
      .replace(/[\u200B-\u200D\uFEFF]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  async function getOrderedSlideFiles(zip) {
    // Prefer true PowerPoint slide order from ppt/presentation.xml + ppt/_rels/presentation.xml.rels
    try {
      var presFile = zip.file('ppt/presentation.xml');
      var relsFile = zip.file('ppt/_rels/presentation.xml.rels');
      if (presFile && relsFile) {
        var presXml = await presFile.async('string');
        var relsXml = await relsFile.async('string');
        var parser = new DOMParser();
        var presDoc = parser.parseFromString(presXml, 'application/xml');
        var relsDoc = parser.parseFromString(relsXml, 'application/xml');

        var relMap = {};
        var relNodes = relsDoc.getElementsByTagName('Relationship');
        for (var r = 0; r < relNodes.length; r++) {
          var id = relNodes[r].getAttribute('Id');
          var target = relNodes[r].getAttribute('Target');
          if (id && target) {
            relMap[id] = normalizeZipPath('ppt', target);
          }
        }

        var sldIds = presDoc.getElementsByTagNameNS(PRES_NS, 'sldId');
        if (!sldIds || sldIds.length === 0) {
          sldIds = presDoc.getElementsByTagName('p:sldId');
        }

        var ordered = [];
        for (var i = 0; i < sldIds.length; i++) {
          var rId = sldIds[i].getAttributeNS(REL_NS, 'id') || sldIds[i].getAttribute('r:id');
          var slidePath = rId && relMap[rId];
          if (slidePath && zip.file(slidePath)) {
            ordered.push({ path: slidePath, num: i + 1 });
          }
        }
        if (ordered.length > 0) return ordered;
      }
    } catch (e) {}

    // Fallback: numeric sort on ppt/slides/slideN.xml
    var files = [];
    zip.forEach(function (relativePath) {
      var match = relativePath.match(/^ppt\/slides\/slide(\d+)\.xml$/);
      if (match) {
        files.push({ path: relativePath, num: parseInt(match[1], 10) });
      }
    });
    files.sort(function (a, b) { return a.num - b.num; });
    return files;
  }

  function extractParagraphsFromXml(xmlText) {
    var doc = new DOMParser().parseFromString(xmlText, 'application/xml');
    var pEls = doc.getElementsByTagNameNS(DRAWINGML_NS, 'p');
    var paragraphs = [];
    for (var i = 0; i < pEls.length; i++) {
      var tEls = pEls[i].getElementsByTagNameNS(DRAWINGML_NS, 't');
      var line = '';
      for (var j = 0; j < tEls.length; j++) {
        line += tEls[j].textContent || '';
      }
      line = cleanPdfText(line);
      if (line.length > 0) paragraphs.push(line);
    }
    return paragraphs;
  }

  function loadImageDataUrl(blob) {
    return new Promise(function (resolve) {
      var url = URL.createObjectURL(blob);
      var img = new Image();
      img.onload = function () {
        try {
          var maxSide = 1200;
          var w = img.naturalWidth || img.width;
          var h = img.naturalHeight || img.height;
          if (!w || !h) {
            URL.revokeObjectURL(url);
            resolve(null);
            return;
          }
          var scale = Math.min(1, maxSide / Math.max(w, h));
          var cw = Math.max(1, Math.round(w * scale));
          var ch = Math.max(1, Math.round(h * scale));
          var canvas = document.createElement('canvas');
          canvas.width = cw;
          canvas.height = ch;
          var ctx = canvas.getContext('2d', { alpha: false });
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, cw, ch);
          ctx.drawImage(img, 0, 0, cw, ch);
          var dataUrl = canvas.toDataURL('image/jpeg', 0.86);
          canvas.width = 0;
          canvas.height = 0;
          URL.revokeObjectURL(url);
          resolve({ dataUrl: dataUrl, width: cw, height: ch });
        } catch (e) {
          URL.revokeObjectURL(url);
          resolve(null);
        }
      };
      img.onerror = function () {
        URL.revokeObjectURL(url);
        resolve(null);
      };
      img.src = url;
    });
  }

  async function extractSlideExtras(zip, slidePath, wantImages, wantNotes) {
    var images = [];
    var notes = [];
    var slideFileName = slidePath.split('/').pop();
    var slideDir = slidePath.slice(0, slidePath.lastIndexOf('/'));
    var relsPath = slideDir + '/_rels/' + slideFileName + '.rels';
    var relsFile = zip.file(relsPath);
    if (!relsFile) return { images: images, notes: notes };

    try {
      var relsXml = await relsFile.async('string');
      var relsDoc = new DOMParser().parseFromString(relsXml, 'application/xml');
      var relNodes = relsDoc.getElementsByTagName('Relationship');
      var seenMedia = {};

      for (var i = 0; i < relNodes.length; i++) {
        var type = relNodes[i].getAttribute('Type') || '';
        var target = relNodes[i].getAttribute('Target') || '';
        if (!target || /^https?:\/\//i.test(target)) continue;
        var resolved = normalizeZipPath(slideDir, target);

        if (wantImages && /\/image$/i.test(type) && /\.(jpe?g|png|webp|gif|bmp)$/i.test(resolved)) {
          if (seenMedia[resolved] || images.length >= 4) continue;
          var mediaFile = zip.file(resolved);
          if (mediaFile) {
            seenMedia[resolved] = true;
            var blob = await mediaFile.async('blob');
            var decoded = await loadImageDataUrl(blob);
            if (decoded) images.push(decoded);
          }
        } else if (wantNotes && /\/notesSlide$/i.test(type)) {
          var notesFile = zip.file(resolved);
          if (notesFile) {
            var notesXml = await notesFile.async('string');
            var rawNotes = extractParagraphsFromXml(notesXml);
            for (var n = 0; n < rawNotes.length; n++) {
              // Skip lone slide-number tokens at the end of notes XML
              if (!/^\d+$/.test(rawNotes[n])) notes.push(rawNotes[n]);
            }
          }
        }
      }
    } catch (e) {}

    return { images: images, notes: notes };
  }

  async function processFile(file) {
    hideFileError();
    if (!file) return;

    if (!isPptxFile(file)) {
      if (/\.ppt$/i.test(file.name || '')) {
        showFileError('"' + file.name + '" is an older binary .ppt file. Please save it as .pptx in PowerPoint first.');
      } else {
        showFileError('"' + file.name + '" does not look like a PowerPoint (.pptx) file. Please choose a .pptx file.');
      }
      return;
    }

    if (file.size === 0) {
      showFileError('"' + file.name + '" is empty (0 bytes). Please choose a valid PowerPoint file.');
      return;
    }

    if (typeof window.JSZip === 'undefined') {
      showFileError('ZIP parser library failed to load. Please check your connection and refresh the page.');
      return;
    }

    try {
      var arrayBuffer = await file.arrayBuffer();
      var zip = await window.JSZip.loadAsync(arrayBuffer);
      var slides = await getOrderedSlideFiles(zip);
      if (slides.length === 0) {
        throw new Error('no-slides-found');
      }

      selectedFile = file;
      loadedZip = zip;
      orderedSlides = slides;

      $('fileName').textContent = file.name;
      $('slideCount').textContent = slides.length + (slides.length === 1 ? ' slide' : ' slides') + ' · ' + formatBytes(file.size);

      $('uploadArea').classList.remove('drag-active');
      $('uploadArea').classList.add('hidden');
      $('resultArea').classList.add('hidden');
      $('settingsArea').classList.remove('hidden');
    } catch (err) {
      selectedFile = null;
      loadedZip = null;
      orderedSlides = [];
      showFileError('This file could not be read as a PowerPoint presentation. It may be corrupted, password-protected, or not a standard .pptx file.');
    }
  }

  function buildPdf(slides, layoutMode) {
    var jsPDF = window.jspdf && window.jspdf.jsPDF;
    if (!jsPDF) throw new Error('jspdf-missing');

    var isLandscape = layoutMode === 'landscape';
    var doc = isLandscape
      ? new jsPDF({ orientation: 'landscape', unit: 'pt', format: [960, 540] })
      : new jsPDF({ orientation: 'portrait', unit: 'pt', format: 'a4' });

    var pageW = doc.internal.pageSize.getWidth();
    var pageH = doc.internal.pageSize.getHeight();
    var margin = isLandscape ? 44 : 46;
    var usableW = pageW - margin * 2;
    var footerReserve = 28;

    function drawSlideHeader(slideIndex, totalSlides, isContinuation) {
      doc.setFillColor(37, 99, 235);
      doc.rect(0, 0, pageW, 6, 'F');
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(9.5);
      doc.setTextColor(100, 116, 139);
      var tag = 'SLIDE ' + (slideIndex + 1) + ' OF ' + totalSlides + (isContinuation ? ' (CONT.)' : '');
      doc.text(tag, margin, margin - 12);
    }

    function drawSlideFooter(slideIndex, totalSlides) {
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(8.5);
      doc.setTextColor(148, 163, 184);
      doc.text((slideIndex + 1) + ' / ' + totalSlides, pageW - margin, pageH - 16, { align: 'right' });
    }

    slides.forEach(function (slide, index) {
      if (index > 0) doc.addPage();
      drawSlideHeader(index, slides.length, false);
      drawSlideFooter(index, slides.length);

      var y = margin + 10;
      var hasText = slide.paragraphs.length > 0;
      var hasImages = slide.images.length > 0;
      var hasNotes = slide.notes.length > 0;

      if (!hasText && !hasImages) {
        doc.setFont('helvetica', 'italic');
        doc.setFontSize(12);
        doc.setTextColor(120, 130, 145);
        doc.text(
          'This slide has no extractable text or embedded raster images (it may contain vector charts or shapes only).',
          margin,
          y + 12,
          { maxWidth: usableW }
        );
      }

      if (hasText) {
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(isLandscape ? 22 : 19);
        doc.setTextColor(15, 23, 42);
        var titleLines = doc.splitTextToSize(slide.paragraphs[0], usableW);
        doc.text(titleLines, margin, y);
        y += titleLines.length * (isLandscape ? 27 : 24) + 12;

        doc.setDrawColor(226, 232, 240);
        doc.setLineWidth(1);
        doc.line(margin, y - 6, pageW - margin, y - 6);
        y += 8;

        doc.setFont('helvetica', 'normal');
        doc.setFontSize(isLandscape ? 12.5 : 11.5);
        doc.setTextColor(51, 65, 85);

        for (var p = 1; p < slide.paragraphs.length; p++) {
          var bulletLines = doc.splitTextToSize('-  ' + slide.paragraphs[p], usableW);
          for (var l = 0; l < bulletLines.length; l++) {
            if (y > pageH - margin - footerReserve) {
              doc.addPage();
              drawSlideHeader(index, slides.length, true);
              drawSlideFooter(index, slides.length);
              y = margin + 10;
              doc.setFont('helvetica', 'normal');
              doc.setFontSize(isLandscape ? 12.5 : 11.5);
              doc.setTextColor(51, 65, 85);
            }
            doc.text(bulletLines[l], margin, y);
            y += isLandscape ? 18 : 17;
          }
          y += 5;
        }
      }

      if (hasImages) {
        y += 8;
        var cols = slide.images.length === 1 ? 1 : 2;
        var gap = 14;
        var cellW = (usableW - gap * (cols - 1)) / cols;
        var maxImgH = isLandscape ? 220 : 240;

        for (var m = 0; m < slide.images.length; m++) {
          var imgObj = slide.images[m];
          var ratio = Math.min(cellW / imgObj.width, maxImgH / imgObj.height);
          var drawW = imgObj.width * ratio;
          var drawH = imgObj.height * ratio;
          var colIndex = m % cols;

          if (colIndex === 0 && y + drawH > pageH - margin - footerReserve) {
            doc.addPage();
            drawSlideHeader(index, slides.length, true);
            drawSlideFooter(index, slides.length);
            y = margin + 10;
          }

          var drawX = margin + colIndex * (cellW + gap);
          try {
            doc.addImage(imgObj.dataUrl, 'JPEG', drawX, y, drawW, drawH);
          } catch (e) {}

          if (colIndex === cols - 1 || m === slide.images.length - 1) {
            y += drawH + 14;
          }
        }
      }

      if (hasNotes) {
        var noteText = 'Speaker Notes: ' + slide.notes.join(' ');
        doc.setFont('helvetica', 'italic');
        doc.setFontSize(9.5);
        var noteLines = doc.splitTextToSize(noteText, usableW - 16);
        var boxH = noteLines.length * 13 + 14;

        if (y + boxH > pageH - margin - footerReserve) {
          doc.addPage();
          drawSlideHeader(index, slides.length, true);
          drawSlideFooter(index, slides.length);
          y = margin + 10;
          doc.setFont('helvetica', 'italic');
          doc.setFontSize(9.5);
        }

        doc.setFillColor(248, 250, 252);
        doc.setDrawColor(203, 213, 225);
        doc.roundedRect(margin, y, usableW, boxH, 5, 5, 'FD');
        doc.setTextColor(71, 85, 105);
        doc.text(noteLines, margin + 8, y + 14);
      }
    });

    return doc.output('blob');
  }

  async function startConvert() {
    if (!selectedFile || !loadedZip || orderedSlides.length === 0 || isConverting) return;
    hideFileError();

    if (typeof window.jspdf === 'undefined' || !window.jspdf.jsPDF) {
      showFileError('PDF generator library failed to load. Please check your connection and refresh the page.');
      return;
    }

    isConverting = true;
    $('convertBtn').classList.add('hidden');
    $('progressContainer').classList.remove('hidden');
    var progressText = $('progressText');

    var layoutMode = $('layoutSelect') ? $('layoutSelect').value : 'landscape';
    var wantImages = $('includeImagesCheck') ? $('includeImagesCheck').checked : true;
    var wantNotes = $('includeNotesCheck') ? $('includeNotesCheck').checked : true;

    try {
      var parsedSlides = [];
      var totalImages = 0;

      for (var i = 0; i < orderedSlides.length; i++) {
        if (progressText) {
          progressText.textContent = 'Reading slide ' + (i + 1) + ' of ' + orderedSlides.length + '...';
        }
        var slideEntry = loadedZip.file(orderedSlides[i].path);
        var xmlText = slideEntry ? await slideEntry.async('string') : '';
        var paragraphs = extractParagraphsFromXml(xmlText);
        var extras = await extractSlideExtras(loadedZip, orderedSlides[i].path, wantImages, wantNotes);
        totalImages += extras.images.length;
        parsedSlides.push({
          paragraphs: paragraphs,
          images: extras.images,
          notes: extras.notes
        });
      }

      if (progressText) progressText.textContent = 'Building searchable PDF...';
      var pdfBlob = buildPdf(parsedSlides, layoutMode);

      revokeLastBlob();
      lastBlobUrl = URL.createObjectURL(pdfBlob);

      var baseName = selectedFile.name.replace(/\.pptx$/i, '').trim() || 'presentation';
      var link = $('downloadLink');
      if (link) {
        link.href = lastBlobUrl;
        link.download = baseName + '.pdf';
      }

      if ($('statSlides')) $('statSlides').textContent = String(parsedSlides.length);
      if ($('statImages')) $('statImages').textContent = String(totalImages);
      if ($('statSize')) $('statSize').textContent = formatBytes(pdfBlob.size);

      $('settingsArea').classList.add('hidden');
      $('resultArea').classList.remove('hidden');
    } catch (err) {
      showFileError('Could not convert this presentation. Try re-saving it as .pptx in PowerPoint and uploading again.');
    } finally {
      isConverting = false;
      $('progressContainer').classList.add('hidden');
      $('convertBtn').classList.remove('hidden');
    }
  }

  function backToSettings() {
    $('resultArea').classList.add('hidden');
    $('settingsArea').classList.remove('hidden');
  }

  function resetTool() {
    revokeLastBlob();
    selectedFile = null;
    loadedZip = null;
    orderedSlides = [];
    isConverting = false;
    hideFileError();

    var fi = $('fileInput');
    if (fi) fi.value = '';
    $('uploadArea').classList.remove('hidden');
    $('settingsArea').classList.add('hidden');
    $('resultArea').classList.add('hidden');
    $('convertBtn').classList.remove('hidden');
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

    if ($('convertBtn')) $('convertBtn').addEventListener('click', startConvert);
    if ($('removeFileBtn')) $('removeFileBtn').addEventListener('click', resetTool);
    if ($('adjustOptionsBtn')) $('adjustOptionsBtn').addEventListener('click', backToSettings);
    if ($('convertAnotherBtn')) $('convertAnotherBtn').addEventListener('click', resetTool);

    window.addEventListener('beforeunload', revokeLastBlob);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();