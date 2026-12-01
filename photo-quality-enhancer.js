/*
 * Photo Quality Enhancer — The PDF Mechanic
 * 100% client-side in-browser photo restoration & AI super-resolution:
 *   - AI Upscaling (2x / 4x): Swin2SR ONNX super-resolution via transformers.js
 *     in a Web Worker with WebGPU -> WASM auto-fallback, feathered overlap tile
 *     blending (zero seams), alpha preservation, and offline Lanczos-3 fallback.
 *   - Blurry Photo Fix (Deblur): Damped luminance Richardson-Lucy deconvolution.
 *   - Noise Reduction: Edge-preserving bilateral filter (smooths grain, keeps edges).
 *   - Sharpness & Clarity: Luminance multi-scale unsharp mask with noise threshold.
 *   - Auto Tone + Color: Percentile histogram stretch + contrast/brightness/saturation.
 */
(function () {
  'use strict';

  var MAX_FILE_SIZE = 25 * 1024 * 1024;
  var MAX_DIMENSION = 3000;
  var ACCEPTED_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'];
  var TILE_SIZE = 160;
  var TILE_OVERLAP = 16;
  var MODEL_2X = 'Xenova/swin2SR-lightweight-x2-64';
  var MODEL_4X = 'onnx-community/swin2SR-realworld-sr-x4-64-bsrgan-psnr-ONNX';

  var PRESETS = {
    'auto-hd': { upscale: 2, deblur: 25, sharpness: 35, denoise: 15, contrast: 10, brightness: 4, saturation: 10, autoTone: true },
    'fix-blur': { upscale: 2, deblur: 65, sharpness: 45, denoise: 20, contrast: 12, brightness: 3, saturation: 6, autoTone: true },
    'super-4x': { upscale: 4, deblur: 20, sharpness: 30, denoise: 15, contrast: 8, brightness: 2, saturation: 8, autoTone: true },
    'low-light': { upscale: 1, deblur: 15, sharpness: 25, denoise: 55, contrast: 14, brightness: 12, saturation: 8, autoTone: true }
  };

  var state = {
    file: null,
    origWidth: 0,
    origHeight: 0,
    workingWidth: 0,
    workingHeight: 0,
    workingRgba: null,
    cappedForProcessing: false,
    upscale: 2,
    autoTone: true,
    sliders: { deblur: 25, sharpness: 35, denoise: 15, contrast: 10, brightness: 4, saturation: 10 },
    busy: false,
    worker: null,
    workerUrl: null,
    enhancedBlobUrl: null,
    enhancedWidth: 0,
    enhancedHeight: 0,
    enhancedCanvas: null,
    usedFallbackUpscale: false,
    beforeUrl: null,
    format: 'jpeg',
    quality: 0.92,
    comparePct: 50,
    zoomScale: 1
  };

  var SLIDER_IDS = ['deblur', 'sharpness', 'denoise', 'contrast', 'brightness', 'saturation'];

  function $(id) {
    return document.getElementById(id);
  }

  function showFileError(message) {
    var el = $('fileError');
    var txt = $('fileErrorText');
    if (txt) txt.textContent = message;
    if (el) el.classList.remove('hidden');
  }

  function hideFileError() {
    var el = $('fileError');
    if (el) el.classList.add('hidden');
  }

  function showInfoNote(message) {
    var el = $('resultInfoNote');
    if (!el) return;
    if (message) {
      el.textContent = message;
      el.classList.remove('hidden');
    } else {
      el.textContent = '';
      el.classList.add('hidden');
    }
  }

  function humanSize(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / (1024 * 1024)).toFixed(2) + ' MB';
  }

  async function canvasToBlobCompat(srcCanvas, mime, quality) {
    var target = srcCanvas;
    if (mime === 'image/jpeg') {
      var flat = document.createElement('canvas');
      flat.width = srcCanvas.width;
      flat.height = srcCanvas.height;
      var fctx = flat.getContext('2d', { alpha: false });
      fctx.fillStyle = '#ffffff';
      fctx.fillRect(0, 0, flat.width, flat.height);
      fctx.drawImage(srcCanvas, 0, 0);
      target = flat;
    }

    if (typeof target.convertToBlob === 'function') {
      return quality === undefined
        ? target.convertToBlob({ type: mime })
        : target.convertToBlob({ type: mime, quality: quality });
    }

    var el = target instanceof HTMLCanvasElement ? target : document.createElement('canvas');
    if (el !== target) {
      el.width = target.width;
      el.height = target.height;
      el.getContext('2d').drawImage(target, 0, 0);
    }
    return new Promise(function (resolve, reject) {
      el.toBlob(function (blob) {
        if (blob) resolve(blob);
        else reject(new Error('toBlob failed'));
      }, mime, quality);
    });
  }

  function handleFileSelect(event) {
    var file = event && event.target && event.target.files && event.target.files[0];
    if (file) {
      event.target.value = '';
      loadFile(file);
    }
  }

  function handleDrop(event) {
    event.preventDefault();
    event.stopPropagation();
    var uploadArea = $('uploadArea');
    if (uploadArea) uploadArea.classList.remove('drag-active');
    var file = event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files[0];
    if (file) loadFile(file);
  }

  async function decodeImageFile(file) {
    if (typeof createImageBitmap === 'function') {
      try {
        return await createImageBitmap(file);
      } catch (e) {}
    }
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () {
        URL.revokeObjectURL(url);
        resolve(img);
      };
      img.onerror = function () {
        URL.revokeObjectURL(url);
        reject(new Error('Image decode failed'));
      };
      img.src = url;
    });
  }

  async function loadFile(file) {
    hideFileError();

    var looksSupported = ACCEPTED_TYPES.indexOf(file.type) !== -1 ||
      /\.(jpe?g|png|webp|heic|heif)$/i.test(file.name || '');
    if (!looksSupported) {
      showFileError('"' + file.name + '" is not a supported image type. Please choose a JPG, PNG, or WebP file.');
      return;
    }
    if (file.size === 0) {
      showFileError('"' + file.name + '" is empty (0 bytes). Please choose a valid photo.');
      return;
    }
    if (file.size > MAX_FILE_SIZE) {
      showFileError('"' + file.name + '" is ' + humanSize(file.size) + ', which exceeds the 25 MB browser limit.');
      return;
    }

    var decoded;
    try {
      decoded = await decodeImageFile(file);
    } catch (err) {
      if (/hei[cf]/i.test(file.type) || /\.hei[cf]$/i.test(file.name || '')) {
        showFileError('This looks like a HEIC/HEIF photo, which your browser cannot decode natively. Convert it to JPG first.');
      } else {
        showFileError('"' + file.name + '" could not be opened. It may be corrupted or unsupported.');
      }
      return;
    }

    var width = decoded.naturalWidth || decoded.width;
    var height = decoded.naturalHeight || decoded.height;
    if (!width || !height) {
      showFileError('This image has no readable dimensions. Please choose a different file.');
      if (decoded.close) decoded.close();
      return;
    }

    var cappedForProcessing = false;
    var workW = width;
    var workH = height;
    var longEdge = Math.max(width, height);
    if (longEdge > MAX_DIMENSION) {
      var scale = MAX_DIMENSION / longEdge;
      workW = Math.max(1, Math.round(width * scale));
      workH = Math.max(1, Math.round(height * scale));
      cappedForProcessing = true;
    }

    var canvas = document.createElement('canvas');
    canvas.width = workW;
    canvas.height = workH;
    var ctx = canvas.getContext('2d');
    ctx.drawImage(decoded, 0, 0, workW, workH);
    if (decoded.close) decoded.close();

    var imageData;
    try {
      imageData = ctx.getImageData(0, 0, workW, workH);
    } catch (err) {
      showFileError('This photo is too large for your browser memory. Try a smaller image.');
      return;
    }
    canvas.width = 0;
    canvas.height = 0;

    resetResultOnly();

    state.file = file;
    state.origWidth = width;
    state.origHeight = height;
    state.workingWidth = workW;
    state.workingHeight = workH;
    state.workingRgba = imageData.data;
    state.cappedForProcessing = cappedForProcessing;

    if (state.beforeUrl) URL.revokeObjectURL(state.beforeUrl);
    state.beforeUrl = URL.createObjectURL(file);

    $('sourceThumb').src = state.beforeUrl;
    $('fileName').textContent = file.name;
    var metaBits = [width + '×' + height + ' px', humanSize(file.size)];
    if (cappedForProcessing) metaBits.push('working at ' + workW + '×' + workH + ' px');
    $('fileMeta').textContent = metaBits.join(' · ');

    $('uploadArea').classList.add('hidden');
    $('uploadArea').classList.remove('drag-active');
    $('settingsArea').classList.remove('hidden');
    $('resultArea').classList.add('hidden');
  }

  function setUpscaleValue(val) {
    state.upscale = val;
    document.querySelectorAll('#upscaleGroup .upscale-pill').forEach(function (p) {
      var active = parseInt(p.dataset.value, 10) === val;
      p.classList.toggle('active', active);
      p.setAttribute('aria-checked', active ? 'true' : 'false');
    });
  }

  function setSliders(values) {
    SLIDER_IDS.forEach(function (name) {
      var v = values[name] != null ? values[name] : 0;
      state.sliders[name] = v;
      var input = $(name + 'Range');
      var label = $(name + 'Value');
      if (input) input.value = String(v);
      if (label) label.textContent = String(v);
    });
    if (typeof values.autoTone === 'boolean') {
      state.autoTone = values.autoTone;
      var chk = $('autoToneCheck');
      if (chk) chk.checked = values.autoTone;
    }
  }

  function applyPreset(presetKey) {
    var p = PRESETS[presetKey];
    if (!p) return;
    setUpscaleValue(p.upscale);
    setSliders(p);
    document.querySelectorAll('#presetGroup .preset-pill').forEach(function (btn) {
      btn.classList.toggle('active', btn.dataset.preset === presetKey);
    });
  }

  function wirePillGroup(selector, onSelect) {
    document.querySelectorAll(selector).forEach(function (pill) {
      pill.addEventListener('click', function () { onSelect(pill); });
      pill.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onSelect(pill);
        }
      });
    });
  }

  function wireSliders() {
    SLIDER_IDS.forEach(function (name) {
      var input = $(name + 'Range');
      var label = $(name + 'Value');
      if (!input || !label) return;
      input.addEventListener('input', function () {
        state.sliders[name] = parseInt(input.value, 10);
        label.textContent = input.value;
      });
    });
    var chk = $('autoToneCheck');
    if (chk) {
      chk.addEventListener('change', function () {
        state.autoTone = chk.checked;
      });
    }
  }

  function ensureWorker() {
    if (state.worker) return state.worker;
    state.worker = createEnhanceWorker();
    return state.worker;
  }

  function terminateWorker() {
    if (state.worker) {
      state.worker.terminate();
      state.worker = null;
    }
    if (state.workerUrl) {
      URL.revokeObjectURL(state.workerUrl);
      state.workerUrl = null;
    }
  }

  function createEnhanceWorker() {
    var workerSource = `
      const MODEL_2X = ${JSON.stringify(MODEL_2X)};
      const MODEL_4X = ${JSON.stringify(MODEL_4X)};
      const TILE_SIZE = ${TILE_SIZE};
      const TILE_OVERLAP = ${TILE_OVERLAP};

      let transformersMod = null;
      let upscalers = {};
      let cancelled = false;
      let chosenDevice = 'wasm';

      function clamp255(v) { return v < 0 ? 0 : (v > 255 ? 255 : v); }

      async function detectDevice() {
        try {
          if (typeof navigator !== 'undefined' && navigator.gpu) {
            const adapter = await navigator.gpu.requestAdapter();
            if (adapter) return 'webgpu';
          }
        } catch (e) {}
        return 'wasm';
      }

      async function loadTransformers() {
        if (transformersMod) return transformersMod;
        transformersMod = await import('https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.2.0');
        if (transformersMod.env && transformersMod.env.backends && transformersMod.env.backends.onnx && transformersMod.env.backends.onnx.wasm) {
          transformersMod.env.backends.onnx.wasm.numThreads = 1;
        }
        return transformersMod;
      }

      async function ensureUpscaler(modelId, device, onProgress) {
        const key = modelId + '::' + device;
        if (upscalers[key]) return upscalers[key];
        const mod = await loadTransformers();
        const pipe = await mod.pipeline('image-to-image', modelId, {
          dtype: 'fp32',
          device: device,
          progress_callback: onProgress
        });
        upscalers[key] = pipe;
        return pipe;
      }

      // ---- 1. Edge-Preserving Bilateral Denoise (5x5 spatial + color range) ----
      function applyBilateralDenoise(rgba, width, height, amount) {
        if (amount <= 0) return rgba;
        const out = new Uint8ClampedArray(rgba.length);
        const radius = amount > 55 ? 2 : 1;
        const sigmaSpace = 1.0 + (amount / 100) * 1.4;
        const sigmaColor = 14 + (amount / 100) * 38;
        const inv2Space = 1 / (2 * sigmaSpace * sigmaSpace);
        const inv2Color = 1 / (2 * sigmaColor * sigmaColor);
        const mix = Math.min(0.9, 0.25 + (amount / 100) * 0.65);

        const spatialWeights = [];
        for (let dy = -radius; dy <= radius; dy++) {
          for (let dx = -radius; dx <= radius; dx++) {
            spatialWeights.push(Math.exp(-(dx * dx + dy * dy) * inv2Space));
          }
        }

        for (let y = 0; y < height; y++) {
          for (let x = 0; x < width; x++) {
            const cIdx = (y * width + x) * 4;
            const cr = rgba[cIdx], cg = rgba[cIdx + 1], cb = rgba[cIdx + 2];
            let sumR = 0, sumG = 0, sumB = 0, wSum = 0;
            let k = 0;
            for (let dy = -radius; dy <= radius; dy++) {
              const yy = y + dy < 0 ? 0 : (y + dy >= height ? height - 1 : y + dy);
              for (let dx = -radius; dx <= radius; dx++) {
                const xx = x + dx < 0 ? 0 : (x + dx >= width ? width - 1 : x + dx);
                const idx = (yy * width + xx) * 4;
                const dr = rgba[idx] - cr;
                const dg = rgba[idx + 1] - cg;
                const db = rgba[idx + 2] - cb;
                const colorDist2 = (dr * dr + dg * dg + db * db) * 0.3333;
                const w = spatialWeights[k++] * Math.exp(-colorDist2 * inv2Color);
                sumR += rgba[idx] * w;
                sumG += rgba[idx + 1] * w;
                sumB += rgba[idx + 2] * w;
                wSum += w;
              }
            }
            const nr = sumR / wSum;
            const ng = sumG / wSum;
            const nb = sumB / wSum;
            out[cIdx] = clamp255(cr + (nr - cr) * mix);
            out[cIdx + 1] = clamp255(cg + (ng - cg) * mix);
            out[cIdx + 2] = clamp255(cb + (nb - cb) * mix);
            out[cIdx + 3] = rgba[cIdx + 3];
          }
        }
        return out;
      }

      // ---- Separable Gaussian Blur on single-channel Float32Array ----
      function makeGaussianKernel(sigma) {
        const radius = Math.max(1, Math.ceil(sigma * 2.5));
        const len = radius * 2 + 1;
        const kernel = new Float32Array(len);
        const inv2 = 1 / (2 * sigma * sigma);
        let sum = 0;
        for (let i = -radius; i <= radius; i++) {
          const val = Math.exp(-(i * i) * inv2);
          kernel[i + radius] = val;
          sum += val;
        }
        for (let i = 0; i < len; i++) kernel[i] /= sum;
        return { kernel, radius };
      }

      function gaussianBlurChannel(src, width, height, sigma, tmpBuf, outBuf) {
        const { kernel, radius } = makeGaussianKernel(sigma);
        const tmp = tmpBuf || new Float32Array(width * height);
        const out = outBuf || new Float32Array(width * height);

        for (let y = 0; y < height; y++) {
          const rowOff = y * width;
          for (let x = 0; x < width; x++) {
            let acc = 0;
            for (let k = -radius; k <= radius; k++) {
              const xx = x + k < 0 ? 0 : (x + k >= width ? width - 1 : x + k);
              acc += src[rowOff + xx] * kernel[k + radius];
            }
            tmp[rowOff + x] = acc;
          }
        }
        for (let y = 0; y < height; y++) {
          const rowOff = y * width;
          for (let x = 0; x < width; x++) {
            let acc = 0;
            for (let k = -radius; k <= radius; k++) {
              const yy = y + k < 0 ? 0 : (y + k >= height ? height - 1 : y + k);
              acc += tmp[yy * width + x] * kernel[k + radius];
            }
            out[rowOff + x] = acc;
          }
        }
        return out;
      }

      // ---- 2. Damped Richardson-Lucy Luminance Deconvolution (Deblur) ----
      function applyRichardsonLucyDeblur(rgba, width, height, amount) {
        if (amount <= 0) return rgba;
        const n = width * height;
        const origY = new Float32Array(n);
        for (let i = 0; i < n; i++) {
          const p = i * 4;
          origY[i] = Math.max(0.001, (0.2126 * rgba[p] + 0.7152 * rgba[p + 1] + 0.0722 * rgba[p + 2]) / 255);
        }

        const est = new Float32Array(origY);
        const blurred = new Float32Array(n);
        const ratio = new Float32Array(n);
        const corr = new Float32Array(n);
        const tmp = new Float32Array(n);

        const sigma = 0.85 + (amount / 100) * 0.75;
        const iters = amount >= 70 ? 5 : (amount >= 35 ? 4 : 3);
        const damping = 0.75;

        for (let it = 0; it < iters; it++) {
          if (cancelled) throw new Error('cancelled');
          gaussianBlurChannel(est, width, height, sigma, tmp, blurred);
          for (let i = 0; i < n; i++) {
            ratio[i] = origY[i] / (blurred[i] + 0.003);
          }
          gaussianBlurChannel(ratio, width, height, sigma, tmp, corr);
          for (let i = 0; i < n; i++) {
            const factor = 1 + (corr[i] - 1) * damping;
            const clampedFactor = factor < 0.7 ? 0.7 : (factor > 1.45 ? 1.45 : factor);
            const next = est[i] * clampedFactor;
            est[i] = next < 0.001 ? 0.001 : (next > 1 ? 1 : next);
          }
        }

        const blend = Math.min(0.95, 0.25 + (amount / 100) * 0.7);
        for (let i = 0; i < n; i++) {
          const p = i * 4;
          const targetY = origY[i] + (est[i] - origY[i]) * blend;
          const scale = Math.min(1.6, Math.max(0.55, targetY / origY[i]));
          rgba[p] = clamp255(rgba[p] * scale);
          rgba[p + 1] = clamp255(rgba[p + 1] * scale);
          rgba[p + 2] = clamp255(rgba[p + 2] * scale);
        }
        return rgba;
      }

      // ---- 3. Luminance Multi-Scale Unsharp Mask & Clarity ----
      function applyLuminanceSharpen(rgba, width, height, amount) {
        if (amount <= 0) return rgba;
        const n = width * height;
        const luma = new Float32Array(n);
        for (let i = 0; i < n; i++) {
          const p = i * 4;
          luma[i] = 0.2126 * rgba[p] + 0.7152 * rgba[p + 1] + 0.0722 * rgba[p + 2];
        }

        const tmp = new Float32Array(n);
        const fineBlur = gaussianBlurChannel(luma, width, height, 1.0, tmp, new Float32Array(n));
        const midBlur = gaussianBlurChannel(luma, width, height, 3.0, tmp, new Float32Array(n));

        const fineGain = (amount / 100) * 1.45;
        const clarityGain = (amount / 100) * 0.35;
        const threshold = 2.5;

        for (let i = 0; i < n; i++) {
          const fineDiff = luma[i] - fineBlur[i];
          const midDiff = luma[i] - midBlur[i];
          let delta = 0;
          if (Math.abs(fineDiff) > threshold) {
            delta += fineDiff * fineGain;
          }
          if (Math.abs(midDiff) > threshold * 1.5) {
            delta += midDiff * clarityGain;
          }
          // Soft halo clamp
          if (delta > 42) delta = 42;
          else if (delta < -42) delta = -42;

          if (delta !== 0) {
            const p = i * 4;
            rgba[p] = clamp255(rgba[p] + delta);
            rgba[p + 1] = clamp255(rgba[p + 1] + delta);
            rgba[p + 2] = clamp255(rgba[p + 2] + delta);
          }
        }
        return rgba;
      }

      // ---- 4. Smart Auto-Tone (1%-99% Luminance Stretch) + Tone/Color ----
      function applyAutoToneAndColor(rgba, autoTone, contrastSlider, brightnessSlider, saturationSlider) {
        const n = rgba.length / 4;
        if (autoTone) {
          const hist = new Uint32Array(256);
          for (let i = 0; i < n; i++) {
            const p = i * 4;
            const y = Math.round(0.2126 * rgba[p] + 0.7152 * rgba[p + 1] + 0.0722 * rgba[p + 2]);
            hist[clamp255(y)]++;
          }
          const lowCut = Math.floor(n * 0.01);
          const highCut = Math.floor(n * 0.99);
          let acc = 0, lo = 0, hi = 255;
          for (let v = 0; v < 256; v++) {
            acc += hist[v];
            if (acc >= lowCut) { lo = v; break; }
          }
          acc = 0;
          for (let v = 0; v < 256; v++) {
            acc += hist[v];
            if (acc >= highCut) { hi = v; break; }
          }
          if (hi - lo > 24 && (lo > 6 || hi < 248)) {
            const invRange = 255 / (hi - lo);
            const blend = 0.55;
            for (let i = 0; i < rgba.length; i += 4) {
              const sr = (rgba[i] - lo) * invRange;
              const sg = (rgba[i + 1] - lo) * invRange;
              const sb = (rgba[i + 2] - lo) * invRange;
              rgba[i] = clamp255(rgba[i] + (clamp255(sr) - rgba[i]) * blend);
              rgba[i + 1] = clamp255(rgba[i + 1] + (clamp255(sg) - rgba[i + 1]) * blend);
              rgba[i + 2] = clamp255(rgba[i + 2] + (clamp255(sb) - rgba[i + 2]) * blend);
            }
          }
        }

        if (!contrastSlider && !brightnessSlider && !saturationSlider) return rgba;
        const brightnessOffset = brightnessSlider * 2.2;
        const c = contrastSlider * 2.2;
        const contrastFactor = (259 * (c + 255)) / (255 * (259 - c));
        const satFactor = 1 + saturationSlider / 50;

        for (let i = 0; i < rgba.length; i += 4) {
          let r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
          if (brightnessOffset) { r += brightnessOffset; g += brightnessOffset; b += brightnessOffset; }
          if (contrastSlider) {
            r = contrastFactor * (r - 128) + 128;
            g = contrastFactor * (g - 128) + 128;
            b = contrastFactor * (b - 128) + 128;
          }
          if (saturationSlider) {
            const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
            r = luma + (r - luma) * satFactor;
            g = luma + (g - luma) * satFactor;
            b = luma + (b - luma) * satFactor;
          }
          rgba[i] = clamp255(r);
          rgba[i + 1] = clamp255(g);
          rgba[i + 2] = clamp255(b);
        }
        return rgba;
      }

      // ---- 5. High-Quality Lanczos-3 Fallback Upscaler (Works 100% Offline) ----
      function lanczosKernel(x, a) {
        if (x === 0) return 1;
        if (x <= -a || x >= a) return 0;
        const px = Math.PI * x;
        return (a * Math.sin(px) * Math.sin(px / a)) / (px * px);
      }

      function upscaleLanczos3(rgba, srcW, srcH, factor) {
        const dstW = Math.round(srcW * factor);
        const dstH = Math.round(srcH * factor);
        const a = 3;
        const tmp = new Float32Array(dstW * srcH * 4);
        const out = new Uint8ClampedArray(dstW * dstH * 4);

        // Horizontal pass
        const scaleX = srcW / dstW;
        for (let x = 0; x < dstW; x++) {
          const center = (x + 0.5) * scaleX - 0.5;
          const left = Math.floor(center - a + 1);
          const right = Math.floor(center + a);
          const weights = [];
          let wSum = 0;
          for (let sx = left; sx <= right; sx++) {
            const w = lanczosKernel(center - sx, a);
            weights.push(w);
            wSum += w;
          }
          for (let y = 0; y < srcH; y++) {
            let r = 0, g = 0, b = 0, al = 0;
            let wi = 0;
            for (let sx = left; sx <= right; sx++) {
              const csx = sx < 0 ? 0 : (sx >= srcW ? srcW - 1 : sx);
              const idx = (y * srcW + csx) * 4;
              const w = weights[wi++] / wSum;
              r += rgba[idx] * w;
              g += rgba[idx + 1] * w;
              b += rgba[idx + 2] * w;
              al += rgba[idx + 3] * w;
            }
            const oIdx = (y * dstW + x) * 4;
            tmp[oIdx] = r; tmp[oIdx + 1] = g; tmp[oIdx + 2] = b; tmp[oIdx + 3] = al;
          }
        }

        // Vertical pass
        const scaleY = srcH / dstH;
        for (let y = 0; y < dstH; y++) {
          const center = (y + 0.5) * scaleY - 0.5;
          const top = Math.floor(center - a + 1);
          const bottom = Math.floor(center + a);
          const weights = [];
          let wSum = 0;
          for (let sy = top; sy <= bottom; sy++) {
            const w = lanczosKernel(center - sy, a);
            weights.push(w);
            wSum += w;
          }
          for (let x = 0; x < dstW; x++) {
            let r = 0, g = 0, b = 0, al = 0;
            let wi = 0;
            for (let sy = top; sy <= bottom; sy++) {
              const csy = sy < 0 ? 0 : (sy >= srcH ? srcH - 1 : sy);
              const idx = (csy * dstW + x) * 4;
              const w = weights[wi++] / wSum;
              r += tmp[idx] * w;
              g += tmp[idx + 1] * w;
              b += tmp[idx + 2] * w;
              al += tmp[idx + 3] * w;
            }
            const oIdx = (y * dstW + x) * 4;
            out[oIdx] = clamp255(r);
            out[oIdx + 1] = clamp255(g);
            out[oIdx + 2] = clamp255(b);
            out[oIdx + 3] = clamp255(al);
          }
        }
        return { data: out, width: dstW, height: dstH };
      }

      // ---- 6. Seamless Feathered Tiled Swin2SR AI Super-Resolution ----
      function extractRawRgba(img) {
        const { width, height, channels, data } = img;
        const n = width * height;
        const rgba = new Uint8ClampedArray(n * 4);
        const isFloat = data instanceof Float32Array || data instanceof Float64Array;
        let maxVal = 1;
        if (isFloat) {
          for (let i = 0; i < data.length; i++) if (data[i] > maxVal) maxVal = data[i];
        }
        const scale = isFloat ? (maxVal <= 1.5 ? 255 : 1) : 1;
        if (channels === 4) {
          for (let p = 0; p < n; p++) {
            rgba[p * 4] = clamp255(data[p * 4] * scale);
            rgba[p * 4 + 1] = clamp255(data[p * 4 + 1] * scale);
            rgba[p * 4 + 2] = clamp255(data[p * 4 + 2] * scale);
            rgba[p * 4 + 3] = clamp255(data[p * 4 + 3] * scale);
          }
        } else if (channels === 3) {
          for (let p = 0; p < n; p++) {
            rgba[p * 4] = clamp255(data[p * 3] * scale);
            rgba[p * 4 + 1] = clamp255(data[p * 3 + 1] * scale);
            rgba[p * 4 + 2] = clamp255(data[p * 3 + 2] * scale);
            rgba[p * 4 + 3] = 255;
          }
        } else {
          for (let p = 0; p < n; p++) {
            const v = clamp255(data[p] * scale);
            rgba[p * 4] = v; rgba[p * 4 + 1] = v; rgba[p * 4 + 2] = v; rgba[p * 4 + 3] = 255;
          }
        }
        return { data: rgba, width, height };
      }

      function restoreAlphaLinear(rgba, dstW, dstH, srcAlpha, srcW, srcH) {
        const sxRatio = srcW / dstW;
        const syRatio = srcH / dstH;
        for (let y = 0; y < dstH; y++) {
          const sy = Math.min(srcH - 1, Math.floor(y * syRatio));
          for (let x = 0; x < dstW; x++) {
            const sx = Math.min(srcW - 1, Math.floor(x * sxRatio));
            rgba[(y * dstW + x) * 4 + 3] = srcAlpha[sy * srcW + sx];
          }
        }
        return rgba;
      }

      async function upscaleTiledAI(rgba, width, height, factor, onProgress) {
        const modelId = factor === 4 ? MODEL_4X : MODEL_2X;
        const mod = await loadTransformers();

        let upscaler;
        try {
          upscaler = await ensureUpscaler(modelId, chosenDevice, (p) => {
            self.postMessage({ type: 'model-progress', payload: p });
          });
        } catch (gpuErr) {
          if (chosenDevice === 'webgpu') {
            chosenDevice = 'wasm';
            upscaler = await ensureUpscaler(modelId, 'wasm', (p) => {
              self.postMessage({ type: 'model-progress', payload: p });
            });
          } else {
            throw gpuErr;
          }
        }
        if (cancelled) throw new Error('cancelled');

        const stepX = TILE_SIZE - TILE_OVERLAP * 2;
        const stepY = TILE_SIZE - TILE_OVERLAP * 2;
        const tilesX = Math.max(1, Math.ceil(Math.max(1, width - TILE_OVERLAP * 2) / stepX));
        const tilesY = Math.max(1, Math.ceil(Math.max(1, height - TILE_OVERLAP * 2) / stepY));
        const totalTiles = tilesX * tilesY;

        let outW = 0, outH = 0;
        let accumRgb = null;
        let accumW = null;
        let done = 0;

        for (let ty = 0; ty < tilesY; ty++) {
          for (let tx = 0; tx < tilesX; tx++) {
            if (cancelled) throw new Error('cancelled');
            const sx = tx * stepX - TILE_OVERLAP;
            const sy = ty * stepY - TILE_OVERLAP;
            const cropX = Math.max(0, sx);
            const cropY = Math.max(0, sy);
            const cropRight = Math.min(width, sx + TILE_SIZE);
            const cropBottom = Math.min(height, sy + TILE_SIZE);
            const cropW = cropRight - cropX;
            const cropH = cropBottom - cropY;
            if (cropW <= 0 || cropH <= 0) { done++; continue; }

            const tileRgb = new Uint8ClampedArray(cropW * cropH * 3);
            for (let row = 0; row < cropH; row++) {
              for (let col = 0; col < cropW; col++) {
                const sIdx = ((cropY + row) * width + (cropX + col)) * 4;
                const dIdx = (row * cropW + col) * 3;
                tileRgb[dIdx] = rgba[sIdx];
                tileRgb[dIdx + 1] = rgba[sIdx + 1];
                tileRgb[dIdx + 2] = rgba[sIdx + 2];
              }
            }

            const rawInput = new mod.RawImage(tileRgb, cropW, cropH, 3);
            let output;
            try {
              output = await upscaler(rawInput);
            } catch (runErr) {
              if (chosenDevice === 'webgpu') {
                chosenDevice = 'wasm';
                upscaler = await ensureUpscaler(modelId, 'wasm', (p) => {
                  self.postMessage({ type: 'model-progress', payload: p });
                });
                output = await upscaler(rawInput);
              } else {
                throw runErr;
              }
            }
            if (Array.isArray(output)) output = output[0];
            const tileOut = extractRawRgba(output);

            const scaleX = tileOut.width / cropW;
            const scaleY = tileOut.height / cropH;
            if (!accumRgb) {
              outW = Math.round(width * scaleX);
              outH = Math.round(height * scaleY);
              accumRgb = new Float32Array(outW * outH * 3);
              accumW = new Float32Array(outW * outH);
            }

            const destOriginX = Math.round(cropX * scaleX);
            const destOriginY = Math.round(cropY * scaleY);
            const featherX = Math.max(1, Math.round(TILE_OVERLAP * scaleX));
            const featherY = Math.max(1, Math.round(TILE_OVERLAP * scaleY));
            const hasLeft = cropX > 0;
            const hasTop = cropY > 0;
            const hasRight = cropRight < width;
            const hasBottom = cropBottom < height;

            for (let y = 0; y < tileOut.height; y++) {
              const dy = destOriginY + y;
              if (dy < 0 || dy >= outH) continue;
              let wy = 1;
              if (hasTop && y < featherY) wy = Math.min(wy, (y + 1) / (featherY + 1));
              if (hasBottom && tileOut.height - 1 - y < featherY) {
                wy = Math.min(wy, (tileOut.height - y) / (featherY + 1));
              }
              for (let x = 0; x < tileOut.width; x++) {
                const dx = destOriginX + x;
                if (dx < 0 || dx >= outW) continue;
                let wx = 1;
                if (hasLeft && x < featherX) wx = Math.min(wx, (x + 1) / (featherX + 1));
                if (hasRight && tileOut.width - 1 - x < featherX) {
                  wx = Math.min(wx, (tileOut.width - x) / (featherX + 1));
                }
                const w = wx * wy;
                const tIdx = (y * tileOut.width + x) * 4;
                const oPixel = dy * outW + dx;
                const oIdx = oPixel * 3;
                accumRgb[oIdx] += tileOut.data[tIdx] * w;
                accumRgb[oIdx + 1] += tileOut.data[tIdx + 1] * w;
                accumRgb[oIdx + 2] += tileOut.data[tIdx + 2] * w;
                accumW[oPixel] += w;
              }
            }

            done++;
            onProgress(done / totalTiles);
          }
        }

        const outRgba = new Uint8ClampedArray(outW * outH * 4);
        for (let p = 0; p < outW * outH; p++) {
          const w = accumW[p] || 1;
          outRgba[p * 4] = clamp255(accumRgb[p * 3] / w);
          outRgba[p * 4 + 1] = clamp255(accumRgb[p * 3 + 1] / w);
          outRgba[p * 4 + 2] = clamp255(accumRgb[p * 3 + 2] / w);
          outRgba[p * 4 + 3] = 255;
        }
        return { data: outRgba, width: outW, height: outH };
      }

      self.onmessage = async (e) => {
        const { type, payload } = e.data;
        if (type === 'cancel') { cancelled = true; return; }
        if (type !== 'enhance') return;

        cancelled = false;
        try {
          chosenDevice = await detectDevice();
          let { buffer, width, height, settings } = payload;
          let rgba = new Uint8ClampedArray(buffer);
          let outWidth = width;
          let outHeight = height;
          let usedFallbackUpscale = false;

          if (settings.denoise > 0) {
            self.postMessage({ type: 'progress', payload: { stage: 'Removing noise (edge-preserving)...', fraction: 0.08 } });
            rgba = applyBilateralDenoise(rgba, width, height, settings.denoise);
          }
          if (cancelled) throw new Error('cancelled');

          if (settings.upscale > 1) {
            const srcAlpha = new Uint8Array(width * height);
            for (let i = 0; i < width * height; i++) srcAlpha[i] = rgba[i * 4 + 3];

            self.postMessage({ type: 'progress', payload: { stage: 'Loading Swin2SR AI model...', fraction: 0.14 } });
            try {
              const aiRes = await upscaleTiledAI(rgba, width, height, settings.upscale, (frac) => {
                self.postMessage({
                  type: 'progress',
                  payload: { stage: 'AI super-resolution ' + Math.round(frac * 100) + '%...', fraction: 0.18 + frac * 0.56 }
                });
              });
              rgba = restoreAlphaLinear(aiRes.data, aiRes.width, aiRes.height, srcAlpha, width, height);
              outWidth = aiRes.width;
              outHeight = aiRes.height;
            } catch (aiErr) {
              if (cancelled || (aiErr && aiErr.message === 'cancelled')) throw new Error('cancelled');
              usedFallbackUpscale = true;
              self.postMessage({ type: 'progress', payload: { stage: 'Offline Lanczos-3 HD upscaling...', fraction: 0.45 } });
              const lanRes = upscaleLanczos3(rgba, width, height, settings.upscale);
              rgba = lanRes.data;
              outWidth = lanRes.width;
              outHeight = lanRes.height;
            }
          }
          if (cancelled) throw new Error('cancelled');

          const effectiveDeblur = usedFallbackUpscale ? Math.max(settings.deblur, 35) : settings.deblur;
          if (effectiveDeblur > 0) {
            self.postMessage({ type: 'progress', payload: { stage: 'Deblurring & restoring edges...', fraction: 0.80 } });
            rgba = applyRichardsonLucyDeblur(rgba, outWidth, outHeight, effectiveDeblur);
          }
          if (cancelled) throw new Error('cancelled');

          if (settings.sharpness > 0) {
            self.postMessage({ type: 'progress', payload: { stage: 'Boosting clarity & sharpness...', fraction: 0.90 } });
            rgba = applyLuminanceSharpen(rgba, outWidth, outHeight, settings.sharpness);
          }
          if (cancelled) throw new Error('cancelled');

          self.postMessage({ type: 'progress', payload: { stage: 'Balancing tone & color...', fraction: 0.96 } });
          rgba = applyAutoToneAndColor(rgba, !!settings.autoTone, settings.contrast, settings.brightness, settings.saturation);

          self.postMessage({
            type: 'done',
            payload: {
              buffer: rgba.buffer,
              width: outWidth,
              height: outHeight,
              usedFallbackUpscale: usedFallbackUpscale
            }
          }, [rgba.buffer]);
        } catch (err) {
          if (err && err.message === 'cancelled') {
            self.postMessage({ type: 'cancelled' });
          } else {
            self.postMessage({ type: 'error', payload: String(err && err.message ? err.message : err) });
          }
        }
      };
    `;

    var blob = new Blob([workerSource], { type: 'application/javascript' });
    state.workerUrl = URL.createObjectURL(blob);
    return new Worker(state.workerUrl, { type: 'module' });
  }

  function setProgress(fraction, text) {
    var pct = Math.round(Math.min(1, Math.max(0, fraction)) * 100);
    var fill = $('progressBarFill');
    var pctEl = $('progressPercent');
    var txtEl = $('progressText');
    if (fill) fill.style.width = pct + '%';
    if (pctEl) pctEl.textContent = pct + '%';
    if (txtEl && text) txtEl.textContent = text;
  }

  function startEnhance() {
    if (state.busy || !state.workingRgba) return;
    state.busy = true;
    hideFileError();

    $('enhanceBtn').classList.add('hidden');
    $('resetControlsBtn').classList.add('hidden');
    $('progressContainer').classList.remove('hidden');
    setProgress(0.02, 'Preparing photo...');

    var worker = ensureWorker();
    worker.onmessage = handleWorkerMessage;
    worker.onerror = function () {
      handleEnhanceFailure('A processing error occurred in the background worker. Please try again.');
    };

    var rgbaCopy = new Uint8ClampedArray(state.workingRgba);
    worker.postMessage({
      type: 'enhance',
      payload: {
        buffer: rgbaCopy.buffer,
        width: state.workingWidth,
        height: state.workingHeight,
        settings: {
          upscale: state.upscale,
          autoTone: state.autoTone,
          deblur: state.sliders.deblur,
          sharpness: state.sliders.sharpness,
          denoise: state.sliders.denoise,
          contrast: state.sliders.contrast,
          brightness: state.sliders.brightness,
          saturation: state.sliders.saturation
        }
      }
    }, [rgbaCopy.buffer]);
  }

  function cancelEnhance() {
    if (!state.busy || !state.worker) return;
    setProgress(0, 'Cancelling...');
    state.worker.postMessage({ type: 'cancel' });
    setTimeout(function () {
      if (state.busy) {
        terminateWorker();
        handleEnhanceFailure('Cancelled.', true);
      }
    }, 1200);
  }

  function handleWorkerMessage(e) {
    var msg = e.data || {};
    if (msg.type === 'model-progress') {
      if (msg.payload && typeof msg.payload.progress === 'number') {
        setProgress(0.14 + Math.min(msg.payload.progress, 100) / 100 * 0.04, 'Downloading AI model (cached after first use)...');
      }
    } else if (msg.type === 'progress') {
      setProgress(msg.payload.fraction, msg.payload.stage);
    } else if (msg.type === 'done') {
      finishEnhance(msg.payload);
    } else if (msg.type === 'cancelled') {
      handleEnhanceFailure('Enhancement cancelled.', true);
    } else if (msg.type === 'error') {
      handleEnhanceFailure(mapWorkerError(msg.payload));
    }
  }

  function mapWorkerError(msg) {
    var m = String(msg || '');
    if (/out of memory|allocation/i.test(m)) {
      return 'Your device ran out of memory while enhancing this photo. Try a smaller image or 2× upscale.';
    }
    return 'Could not finish enhancing this photo (' + m + '). Please try again.';
  }

  function handleEnhanceFailure(message, quiet) {
    state.busy = false;
    $('progressContainer').classList.add('hidden');
    $('enhanceBtn').classList.remove('hidden');
    $('resetControlsBtn').classList.remove('hidden');
    if (!quiet) showFileError(message);
  }

  async function finishEnhance(payload) {
    try {
      var rgba = new Uint8ClampedArray(payload.buffer);
      var canvas;
      if (typeof OffscreenCanvas !== 'undefined') {
        canvas = new OffscreenCanvas(payload.width, payload.height);
      } else {
        canvas = document.createElement('canvas');
        canvas.width = payload.width;
        canvas.height = payload.height;
      }
      var ctx = canvas.getContext('2d');
      ctx.putImageData(new ImageData(rgba, payload.width, payload.height), 0, 0);

      state.enhancedCanvas = canvas;
      state.enhancedWidth = payload.width;
      state.enhancedHeight = payload.height;
      state.usedFallbackUpscale = !!payload.usedFallbackUpscale;
      state.busy = false;

      $('progressContainer').classList.add('hidden');
      $('enhanceBtn').classList.remove('hidden');
      $('resetControlsBtn').classList.remove('hidden');

      await showResult();
    } catch (err) {
      handleEnhanceFailure('Could not prepare the enhanced photo for display. Please try again.');
    }
  }

  async function showResult() {
    $('settingsArea').classList.add('hidden');
    $('resultArea').classList.remove('hidden');

    if (state.usedFallbackUpscale) {
      showInfoNote('Offline mode: AI model could not be fetched, so high-precision Lanczos-3 upscaling + Richardson-Lucy deblurring was applied locally.');
    } else {
      showInfoNote('');
    }

    var beforeImg = $('beforeImg');
    beforeImg.src = state.beforeUrl;
    if (beforeImg.decode) {
      await beforeImg.decode().catch(function () {});
    }

    await regenerateExportPreview();

    $('statOriginal').textContent = state.origWidth + '×' + state.origHeight + ' px · ' + humanSize(state.file.size);
    resetZoom();
    setComparePosition(50);
  }

  async function regenerateExportPreview() {
    if (!state.enhancedCanvas) return;
    var format = state.format;
    var quality = state.quality;
    var mime = format === 'jpeg' ? 'image/jpeg' : (format === 'webp' ? 'image/webp' : 'image/png');
    var blob;
    try {
      blob = format === 'png'
        ? await canvasToBlobCompat(state.enhancedCanvas, mime)
        : await canvasToBlobCompat(state.enhancedCanvas, mime, quality);
    } catch (err) {
      showFileError('Could not encode the enhanced photo in that format. Try JPG or PNG.');
      return;
    }

    if (state.enhancedBlobUrl) URL.revokeObjectURL(state.enhancedBlobUrl);
    state.enhancedBlobUrl = URL.createObjectURL(blob);
    $('afterImg').src = state.enhancedBlobUrl;

    var ext = format === 'jpeg' ? 'jpg' : format;
    var baseName = (state.file && state.file.name ? state.file.name : 'photo').replace(/\.[^/.]+$/, '');
    var link = $('downloadLink');
    link.href = state.enhancedBlobUrl;
    link.download = baseName + '_enhanced.' + ext;

    $('statEnhanced').textContent = state.enhancedWidth + '×' + state.enhancedHeight + ' px · ' + humanSize(blob.size);
    $('estimatedSize').textContent = 'Estimated download size: ' + humanSize(blob.size);
  }

  // Before on LEFT (0..pct%), After on RIGHT (pct%..100%) via clip-path — works at any zoom!
  function setComparePosition(pct) {
    pct = Math.min(100, Math.max(0, pct));
    state.comparePct = pct;
    var afterClip = $('afterClip');
    var divider = $('compareDivider');
    var handle = $('compareHandle');
    if (afterClip) {
      afterClip.style.clipPath = 'inset(0 0 0 ' + pct + '%)';
      afterClip.style.webkitClipPath = 'inset(0 0 0 ' + pct + '%)';
    }
    if (divider) divider.style.left = pct + '%';
    if (handle) handle.setAttribute('aria-valuenow', String(Math.round(pct)));
  }

  function initCompareSlider() {
    var handle = $('compareHandle');
    var wrap = $('compareWrap');
    if (!handle || !wrap) return;
    var dragging = false;

    function posFromEvent(clientX) {
      var rect = $('compareStage').getBoundingClientRect();
      if (!rect.width) return 50;
      return ((clientX - rect.left) / rect.width) * 100;
    }

    handle.addEventListener('pointerdown', function (e) {
      dragging = true;
      if (handle.setPointerCapture) handle.setPointerCapture(e.pointerId);
    });
    handle.addEventListener('pointermove', function (e) {
      if (!dragging) return;
      setComparePosition(posFromEvent(e.clientX));
    });
    handle.addEventListener('pointerup', function () { dragging = false; });
    handle.addEventListener('pointercancel', function () { dragging = false; });

    wrap.addEventListener('pointerdown', function (e) {
      if (e.target === handle || handle.contains(e.target)) return;
      setComparePosition(posFromEvent(e.clientX));
    });

    handle.addEventListener('keydown', function (e) {
      var delta = 0;
      if (e.key === 'ArrowLeft') delta = -5;
      else if (e.key === 'ArrowRight') delta = 5;
      else if (e.key === 'Home') { setComparePosition(0); return; }
      else if (e.key === 'End') { setComparePosition(100); return; }
      else return;
      e.preventDefault();
      setComparePosition(state.comparePct + delta);
    });
  }

  function applyZoom() {
    var stage = $('compareStage');
    var wrap = $('compareWrap');
    if (stage) {
      stage.style.transform = 'scale(' + state.zoomScale + ')';
      stage.style.transformOrigin = 'top left';
    }
    if (wrap) {
      wrap.style.overflow = state.zoomScale > 1 ? 'auto' : 'hidden';
    }
  }

  function resetZoom() {
    state.zoomScale = 1;
    applyZoom();
  }

  function resetResultOnly() {
    if (state.enhancedBlobUrl) {
      URL.revokeObjectURL(state.enhancedBlobUrl);
      state.enhancedBlobUrl = null;
    }
    state.enhancedCanvas = null;
    state.usedFallbackUpscale = false;
    showInfoNote('');
    var res = $('resultArea');
    if (res) res.classList.add('hidden');
  }

  function backToSettings() {
    $('resultArea').classList.add('hidden');
    $('settingsArea').classList.remove('hidden');
  }

  function resetTool() {
    terminateWorker();
    state.busy = false;
    if (state.beforeUrl) {
      URL.revokeObjectURL(state.beforeUrl);
      state.beforeUrl = null;
    }
    resetResultOnly();
    state.file = null;
    state.workingRgba = null;
    applyPreset('auto-hd');

    hideFileError();
    var fi = $('fileInput');
    if (fi) fi.value = '';
    $('uploadArea').classList.remove('hidden');
    $('settingsArea').classList.add('hidden');
    $('resultArea').classList.add('hidden');
    $('enhanceBtn').classList.remove('hidden');
    $('resetControlsBtn').classList.remove('hidden');
    $('progressContainer').classList.add('hidden');
  }

  function initControls() {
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
      uploadArea.addEventListener('drop', handleDrop);
      fileInput.addEventListener('change', handleFileSelect);
    }

    wirePillGroup('#upscaleGroup .upscale-pill', function (pill) {
      setUpscaleValue(parseInt(pill.dataset.value, 10));
    });
    wirePillGroup('#presetGroup .preset-pill', function (pill) {
      applyPreset(pill.dataset.preset);
    });
    wireSliders();
    applyPreset('auto-hd');

    $('resetControlsBtn').addEventListener('click', function () {
      setUpscaleValue(1);
      setSliders({ deblur: 0, sharpness: 0, denoise: 0, contrast: 0, brightness: 0, saturation: 0, autoTone: false });
      document.querySelectorAll('#presetGroup .preset-pill').forEach(function (b) { b.classList.remove('active'); });
    });
    $('enhanceBtn').addEventListener('click', startEnhance);
    $('cancelBtn').addEventListener('click', cancelEnhance);
    $('adjustSettingsBtn').addEventListener('click', backToSettings);
    $('removePhotoBtn').addEventListener('click', resetTool);
    $('enhanceAnotherBtn').addEventListener('click', resetTool);

    wirePillGroup('#formatGroup .quality-pill', function (pill) {
      document.querySelectorAll('#formatGroup .quality-pill').forEach(function (p) {
        p.classList.remove('active');
        p.setAttribute('aria-checked', 'false');
      });
      pill.classList.add('active');
      pill.setAttribute('aria-checked', 'true');
      state.format = pill.dataset.format;
      $('qualityRow').style.display = state.format === 'png' ? 'none' : '';
      regenerateExportPreview();
    });

    wirePillGroup('#qualityGroup .quality-pill', function (pill) {
      document.querySelectorAll('#qualityGroup .quality-pill').forEach(function (p) {
        p.classList.remove('active');
        p.setAttribute('aria-checked', 'false');
      });
      pill.classList.add('active');
      pill.setAttribute('aria-checked', 'true');
      state.quality = parseFloat(pill.dataset.quality);
      regenerateExportPreview();
    });

    initCompareSlider();
    $('zoomInBtn').addEventListener('click', function () { state.zoomScale = Math.min(4, state.zoomScale + 0.5); applyZoom(); });
    $('zoomOutBtn').addEventListener('click', function () { state.zoomScale = Math.max(1, state.zoomScale - 0.5); applyZoom(); });
    $('zoomFitBtn').addEventListener('click', resetZoom);
    $('zoomFullBtn').addEventListener('click', function () {
      if (!state.enhancedBlobUrl) return;
      $('fullPreviewImg').src = state.enhancedBlobUrl;
      $('fullPreviewDialog').classList.remove('hidden');
    });
    $('closePreviewBtn').addEventListener('click', function () { $('fullPreviewDialog').classList.add('hidden'); });
    $('fullPreviewDialog').addEventListener('click', function (e) {
      if (e.target === $('fullPreviewDialog')) $('fullPreviewDialog').classList.add('hidden');
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') $('fullPreviewDialog').classList.add('hidden');
    });

    window.addEventListener('beforeunload', function () {
      terminateWorker();
      if (state.beforeUrl) URL.revokeObjectURL(state.beforeUrl);
      if (state.enhancedBlobUrl) URL.revokeObjectURL(state.enhancedBlobUrl);
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initControls);
  } else {
    initControls();
  }

  window.PhotoEnhancer = { handleFileSelect: handleFileSelect, handleDrop: handleDrop, resetTool: resetTool };
})();