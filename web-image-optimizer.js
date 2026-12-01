/* Core Web Vitals Web Image Optimizer Engine — The PDF Mechanic (100% Client-Side) */
(function () {
  'use strict';

  const uploadStep = document.getElementById('uploadStep');
  const uploadArea = document.getElementById('uploadArea');
  const uploadInput = document.getElementById('uploadInput');
  const controlsStep = document.getElementById('controlsStep');
  const fileError = document.getElementById('fileError');
  const fileErrorText = document.getElementById('fileErrorText');
  const previewImg = document.getElementById('previewImg');
  const previewDimensions = document.getElementById('previewDimensions');
  const imageFileName = document.getElementById('imageFileName');
  const reductionPercentage = document.getElementById('reductionPercentage');
  const outputCodecSelect = document.getElementById('outputCodecSelect');
  const maxDimensionSelect = document.getElementById('maxDimensionSelect');
  const qualitySlider = document.getElementById('qualitySlider');
  const qualityValue = document.getElementById('qualityValue');
  const processingSpinner = document.getElementById('processingSpinner');
  const codeOutput = document.getElementById('codeOutput');
  const downloadSingleBtn = document.getElementById('downloadSingleBtn');
  const downloadSingleLabel = document.getElementById('downloadSingleLabel');
  const downloadBundleBtn = document.getElementById('downloadResponsiveBundleBtn');
  const resetBtn = document.getElementById('resetToolBtn');
  const copyCodeBtn = document.getElementById('copyCodeBtn');
  const copyIcon = document.getElementById('copyIcon');
  const copyText = document.getElementById('copyText');

  const diagReduction = document.getElementById('diagReduction');
  const diagByteCompare = document.getElementById('diagByteCompare');
  const diagLoadTime = document.getElementById('diagLoadTime');
  const diagAspectRatio = document.getElementById('diagAspectRatio');
  const diagLcpStatus = document.getElementById('diagLcpStatus');

  let originalFile = null;
  let originalImage = null;
  let optimizedBlob = null;
  let previewBlobUrl = null;
  let activeCodeTab = 'picture';
  let currentPreset = 'lcp-hero';
  let currentTargetW = 0;
  let currentTargetH = 0;
  let renderSeq = 0;

  function formatBytes(bytes) {
    if (!bytes) return '0 Bytes';
    const k = 1024;
    const sizes = ['Bytes', 'KB', 'MB', 'GB'];
    const i = Math.min(sizes.length - 1, Math.floor(Math.log(bytes) / Math.log(k)));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
  }

  function gcd(a, b) {
    let x = Math.abs(a) || 1;
    let y = Math.abs(b) || 1;
    while (y) {
      const t = y;
      y = x % y;
      x = t;
    }
    return x;
  }

  function getCleanBaseName() {
    if (!originalFile) return 'asset';
    const name = originalFile.name || 'asset';
    const dot = name.lastIndexOf('.');
    const raw = dot > 0 ? name.slice(0, dot) : name;
    const clean = raw.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
    return clean || 'asset';
  }

  function getCodecInfo(mime) {
    if (mime === 'image/jpeg') return { ext: 'jpg', label: 'JPEG' };
    if (mime === 'image/png') return { ext: 'png', label: 'PNG' };
    return { ext: 'webp', label: 'WebP' };
  }

  function showError(msg) {
    if (!fileError || !fileErrorText) return;
    fileErrorText.textContent = msg;
    fileError.classList.remove('hidden');
  }

  function hideError() {
    if (fileError) fileError.classList.add('hidden');
  }

  function revokePreviewUrl() {
    if (previewBlobUrl) {
      try { URL.revokeObjectURL(previewBlobUrl); } catch (e) {}
      previewBlobUrl = null;
    }
  }

  function triggerBlobDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 1500);
  }

  function computeTargetDims(img, maxDimVal) {
    let w = img.naturalWidth || img.width;
    let h = img.naturalHeight || img.height;
    if (maxDimVal !== 'original') {
      const maxW = parseInt(maxDimVal, 10);
      if (maxW > 0 && w > maxW) {
        h = Math.max(1, Math.round(h * (maxW / w)));
        w = maxW;
      }
    }
    return { w: w, h: h };
  }

  function getBreakpointsForWidth(natW) {
    const standard = [480, 768, 1200, 1920];
    const list = standard.filter(function (bp) { return bp < natW; });
    list.push(Math.min(natW, 1920));
    return Array.from(new Set(list)).sort(function (a, b) { return a - b; });
  }

  function updateDownloadButtonLabel() {
    if (!downloadSingleLabel) return;
    const info = getCodecInfo(outputCodecSelect.value);
    downloadSingleLabel.textContent = 'Download ' + info.label + ' Asset';
  }

  function buildCodeSnippet(tabKey, w, h) {
    const cleanName = getCleanBaseName();
    const codec = getCodecInfo(outputCodecSelect.value);
    const altText = cleanName.replace(/[-_]+/g, ' ');
    const natW = originalImage ? (originalImage.naturalWidth || originalImage.width) : w;
    const bps = getBreakpointsForWidth(natW);
    const srcsetLines = bps.map(function (bp) { return cleanName + '-' + bp + 'w.' + codec.ext + ' ' + bp + 'w'; }).join(',\n          ');
    const largest = bps[bps.length - 1] || w;
    const isHero = currentPreset === 'lcp-hero';

    if (tabKey === 'picture') {
      return '<picture>\n' +
        '  <!-- Next-Gen WebP (97.5% browser support) -->\n' +
        '  <source type="image/webp" srcset="' + cleanName + '-' + w + 'w.webp">\n' +
        '  <!-- Fallback image with explicit dimensions for Zero CLS -->\n' +
        '  <img src="' + cleanName + '-' + w + 'w.jpg"\n' +
        '       width="' + w + '"\n' +
        '       height="' + h + '"\n' +
        '       alt="' + altText + '"\n' +
        '       loading="' + (isHero ? 'eager' : 'lazy') + '"\n' +
        (isHero ? '       fetchpriority="high"\n' : '') +
        '       decoding="async"\n' +
        '       style="aspect-ratio: ' + w + ' / ' + h + '; width: 100%; height: auto;" />\n' +
        '</picture>';
    }

    if (tabKey === 'responsive') {
      return '<!-- Responsive Image matching Exported ZIP filenames -->\n' +
        '<img src="' + cleanName + '-' + largest + 'w.' + codec.ext + '"\n' +
        '     srcset="' + srcsetLines + '"\n' +
        '     sizes="(max-width: 640px) 100vw, (max-width: 1024px) 768px, ' + largest + 'px"\n' +
        '     width="' + w + '"\n' +
        '     height="' + h + '"\n' +
        '     alt="' + altText + '"\n' +
        '     loading="' + (isHero ? 'eager' : 'lazy') + '"\n' +
        (isHero ? '     fetchpriority="high"\n' : '') +
        '     decoding="async" />';
    }

    return '<!-- Paste inside <head> for Above-the-Fold LCP Hero Image -->\n' +
      '<link rel="preload"\n' +
      '      as="image"\n' +
      '      href="' + cleanName + '-' + w + 'w.' + codec.ext + '"\n' +
      '      type="' + outputCodecSelect.value + '"\n' +
      '      fetchpriority="high" />\n\n' +
      '<!-- Hero Image in <body> -->\n' +
      '<img src="' + cleanName + '-' + w + 'w.' + codec.ext + '"\n' +
      '     width="' + w + '"\n' +
      '     height="' + h + '"\n' +
      '     alt="' + altText + '"\n' +
      '     fetchpriority="high"\n' +
      '     loading="eager"\n' +
      '     decoding="async" />';
  }

  function updateGeneratedCode() {
    if (!codeOutput || !currentTargetW || !currentTargetH) return;
    codeOutput.textContent = buildCodeSnippet(activeCodeTab, currentTargetW, currentTargetH);
  }

  function renderOptimized() {
    if (!originalImage || !originalFile) return;
    hideError();
    updateDownloadButtonLabel();

    const seq = ++renderSeq;
    const mimeType = outputCodecSelect.value;
    const quality = Math.max(0.1, Math.min(1, parseFloat(qualitySlider.value) / 100));
    const dims = computeTargetDims(originalImage, maxDimensionSelect.value);
    currentTargetW = dims.w;
    currentTargetH = dims.h;

    if (processingSpinner) processingSpinner.classList.remove('hidden');

    const canvas = document.createElement('canvas');
    canvas.width = dims.w;
    canvas.height = dims.h;
    const ctx = canvas.getContext('2d');

    if (mimeType === 'image/jpeg') {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, dims.w, dims.h);
    }
    ctx.drawImage(originalImage, 0, 0, dims.w, dims.h);

    canvas.toBlob(function (blob) {
      if (seq !== renderSeq) return; // Superseded by a newer slider/dropdown change
      if (processingSpinner) processingSpinner.classList.add('hidden');
      canvas.width = 0;
      canvas.height = 0;

      if (!blob) {
        showError('Your browser could not encode this image in the selected format. Try WebP or JPEG.');
        return;
      }

      optimizedBlob = blob;
      revokePreviewUrl();
      previewBlobUrl = URL.createObjectURL(blob);
      previewImg.src = previewBlobUrl;
      previewDimensions.textContent = dims.w + ' \u00d7 ' + dims.h + ' px';

      const origBytes = originalFile.size;
      const optBytes = blob.size;
      const savedPct = origBytes > 0 ? Math.round(((origBytes - optBytes) / origBytes) * 100) : 0;

      diagReduction.textContent = savedPct >= 0 ? savedPct + '% Saved' : '+' + Math.abs(savedPct) + '% Larger';
      diagReduction.className = 'wio-diag-val ' + (savedPct >= 0 ? 'is-good' : 'is-warn');
      diagByteCompare.textContent = formatBytes(origBytes) + ' \u2192 ' + formatBytes(optBytes);
      reductionPercentage.textContent = savedPct >= 0 ? savedPct + '% smaller' : '+' + Math.abs(savedPct) + '%';

      const transferMs = Math.max(10, Math.round((optBytes / (1.125 * 1024 * 1024)) * 1000));
      diagLoadTime.textContent = transferMs + ' ms';

      const g = gcd(dims.w, dims.h);
      const rW = Math.round(dims.w / g);
      const rH = Math.round(dims.h / g);
      diagAspectRatio.textContent = (rW > 50 || rH > 50) ? (dims.w / dims.h).toFixed(2) + ' : 1' : rW + ' / ' + rH;

      if (optBytes < 100 * 1024) {
        diagLcpStatus.textContent = 'PASS (Good)';
        diagLcpStatus.className = 'wio-diag-val is-good';
      } else if (optBytes < 250 * 1024) {
        diagLcpStatus.textContent = 'NEEDS WORK';
        diagLcpStatus.className = 'wio-diag-val is-warn';
      } else {
        diagLcpStatus.textContent = 'HEAVY (>250KB)';
        diagLcpStatus.className = 'wio-diag-val is-bad';
      }

      updateGeneratedCode();
    }, mimeType, quality);
  }

  function applyPreset(presetKey) {
    currentPreset = presetKey;
    document.querySelectorAll('.wio-preset-btn').forEach(function (b) {
      b.classList.toggle('is-active', b.getAttribute('data-preset') === presetKey);
    });

    if (presetKey === 'lcp-hero') {
      outputCodecSelect.value = 'image/webp';
      maxDimensionSelect.value = '1920';
      qualitySlider.value = '75';
    } else if (presetKey === 'ecommerce-zoom') {
      outputCodecSelect.value = 'image/webp';
      maxDimensionSelect.value = '1200';
      qualitySlider.value = '82';
    } else if (presetKey === 'blog-header') {
      outputCodecSelect.value = 'image/webp';
      maxDimensionSelect.value = '1200';
      qualitySlider.value = '72';
    } else if (presetKey === 'catalog-thumb') {
      outputCodecSelect.value = 'image/webp';
      maxDimensionSelect.value = '400';
      qualitySlider.value = '70';
    } else if (presetKey === 'ui-icon') {
      outputCodecSelect.value = 'image/png';
      maxDimensionSelect.value = 'original';
      qualitySlider.value = '95';
    }

    if (qualityValue) qualityValue.textContent = qualitySlider.value + '%';
    renderOptimized();
  }

  function handleIncomingFile(file) {
    if (!file) return;
    hideError();

    const isImg = (file.type && file.type.startsWith('image/')) || /\.(jpg|jpeg|png|webp|gif|svg|bmp|avif)$/i.test(file.name || '');
    if (!isImg) {
      uploadInput.value = '';
      showError('"' + file.name + '" is not a supported image file. Please select a JPG, PNG, WebP, GIF, SVG, or AVIF image.');
      return;
    }
    if (file.size === 0) {
      uploadInput.value = '';
      showError('"' + file.name + '" is empty (0 bytes). Please choose a valid image.');
      return;
    }

    const tempUrl = URL.createObjectURL(file);
    const img = new Image();
    img.onload = function () {
      URL.revokeObjectURL(tempUrl);
      if (!img.naturalWidth || !img.naturalHeight) {
        uploadInput.value = '';
        showError('Could not read dimensions of "' + file.name + '". Try another image.');
        return;
      }
      originalFile = file;
      originalImage = img;
      if (imageFileName) imageFileName.textContent = file.name;
      uploadStep.classList.add('hidden');
      controlsStep.classList.remove('hidden');
      applyPreset(currentPreset);
    };
    img.onerror = function () {
      URL.revokeObjectURL(tempUrl);
      uploadInput.value = '';
      showError('Your browser could not decode "' + file.name + '". It may be corrupted or an unsupported format like raw TIFF/HEIC.');
    };
    img.src = tempUrl;
  }

  function resetTool() {
    renderSeq++;
    originalFile = null;
    originalImage = null;
    optimizedBlob = null;
    currentTargetW = 0;
    currentTargetH = 0;
    revokePreviewUrl();
    hideError();
    if (uploadInput) uploadInput.value = '';
    if (previewImg) previewImg.removeAttribute('src');
    if (controlsStep) controlsStep.classList.add('hidden');
    if (uploadStep) uploadStep.classList.remove('hidden');
  }

  async function exportResponsiveBundle() {
    if (!originalImage || !originalFile) return;
    hideError();

    const mimeType = outputCodecSelect.value;
    const codec = getCodecInfo(mimeType);
    const quality = Math.max(0.1, Math.min(1, parseFloat(qualitySlider.value) / 100));
    const cleanName = getCleanBaseName();
    const natW = originalImage.naturalWidth || originalImage.width;
    const natH = originalImage.naturalHeight || originalImage.height;
    const bps = getBreakpointsForWidth(natW);

    if (typeof window.JSZip === 'undefined') {
      showError('ZIP packager is still loading. Please try again in a second or download the single asset.');
      return;
    }

    const origBtnHtml = downloadBundleBtn.innerHTML;
    downloadBundleBtn.disabled = true;
    downloadBundleBtn.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin" aria-hidden="true"></i> Building ZIP...';

    try {
      const zip = new window.JSZip();
      for (let i = 0; i < bps.length; i++) {
        const curW = bps[i];
        const curH = Math.max(1, Math.round(natH * (curW / natW)));
        const c = document.createElement('canvas');
        c.width = curW;
        c.height = curH;
        const ctx = c.getContext('2d');
        if (mimeType === 'image/jpeg') {
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, curW, curH);
        }
        ctx.drawImage(originalImage, 0, 0, curW, curH);
        const blob = await new Promise(function (resolve) { c.toBlob(resolve, mimeType, quality); });
        c.width = 0;
        c.height = 0;
        if (blob) {
          zip.file(cleanName + '-' + curW + 'w.' + codec.ext, blob);
        }
      }

      const snippet = buildCodeSnippet('responsive', currentTargetW || natW, currentTargetH || natH);
      zip.file('responsive-snippet.html', snippet + '\n');

      const zipBlob = await zip.generateAsync({ type: 'blob' });
      triggerBlobDownload(zipBlob, cleanName + '-responsive-cwv.zip');
    } catch (err) {
      console.error('Responsive bundle error:', err);
      showError('Could not generate the responsive ZIP bundle. Please try again.');
    } finally {
      downloadBundleBtn.disabled = false;
      downloadBundleBtn.innerHTML = origBtnHtml;
    }
  }

  function copyCode() {
    if (!codeOutput) return;
    const text = codeOutput.textContent || '';
    function showCopied() {
      if (copyText) copyText.textContent = 'Copied!';
      if (copyIcon) copyIcon.className = 'fa-solid fa-check text-green-400';
      setTimeout(function () {
        if (copyText) copyText.textContent = 'Copy HTML Snippet';
        if (copyIcon) copyIcon.className = 'fa-solid fa-copy';
      }, 2000);
    }

    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(showCopied).catch(fallbackCopy);
    } else {
      fallbackCopy();
    }

    function fallbackCopy() {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand('copy');
        showCopied();
      } catch (e) {}
      document.body.removeChild(ta);
    }
  }

  // Event bindings
  if (uploadArea && uploadInput) {
    uploadArea.addEventListener('click', function () { uploadInput.click(); });
    uploadArea.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        uploadInput.click();
      }
    });
    uploadArea.addEventListener('dragover', function (e) {
      e.preventDefault();
      uploadArea.classList.add('drag-active');
    });
    uploadArea.addEventListener('dragleave', function (e) {
      if (!uploadArea.contains(e.relatedTarget)) uploadArea.classList.remove('drag-active');
    });
    uploadArea.addEventListener('drop', function (e) {
      e.preventDefault();
      uploadArea.classList.remove('drag-active');
      const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (f) handleIncomingFile(f);
    });
    uploadInput.addEventListener('change', function (e) {
      const f = e.target && e.target.files && e.target.files[0];
      if (f) handleIncomingFile(f);
    });
  }

  document.querySelectorAll('.wio-preset-btn').forEach(function (btn) {
    btn.addEventListener('click', function () {
      applyPreset(btn.getAttribute('data-preset'));
    });
  });

  if (outputCodecSelect) outputCodecSelect.addEventListener('change', renderOptimized);
  if (maxDimensionSelect) maxDimensionSelect.addEventListener('change', renderOptimized);
  if (qualitySlider) {
    qualitySlider.addEventListener('input', function () {
      if (qualityValue) qualityValue.textContent = qualitySlider.value + '%';
      renderOptimized();
    });
  }

  document.querySelectorAll('.wio-code-tab').forEach(function (btn) {
    btn.addEventListener('click', function () {
      activeCodeTab = btn.getAttribute('data-code-tab');
      document.querySelectorAll('.wio-code-tab').forEach(function (b) {
        b.classList.toggle('is-active', b === btn);
      });
      updateGeneratedCode();
    });
  });

  if (copyCodeBtn) copyCodeBtn.addEventListener('click', copyCode);
  if (resetBtn) resetBtn.addEventListener('click', resetTool);

  if (downloadSingleBtn) {
    downloadSingleBtn.addEventListener('click', function () {
      if (!optimizedBlob || !originalFile) return;
      const codec = getCodecInfo(outputCodecSelect.value);
      triggerBlobDownload(optimizedBlob, getCleanBaseName() + '-' + currentTargetW + 'w.' + codec.ext);
    });
  }

  if (downloadBundleBtn) {
    downloadBundleBtn.addEventListener('click', exportResponsiveBundle);
  }

  window.addEventListener('pagehide', revokePreviewUrl);
})();