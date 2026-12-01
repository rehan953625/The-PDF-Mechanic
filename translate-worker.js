/* translate-worker.js - Lightweight Per-Language ONNX translation worker (Transformers.js).
 * Downloads ONLY the specific language-pair model needed (~55-75 MB q8 OPUS-MT) instead of
 * forcing a 900 MB 200-language model. Pivots via English for non-English pairs, disposing
 * each model before loading the next so browser RAM stays low. Falls back to NLLB-200 ONLY
 * when explicitly requested by the user for rare pairs unsupported by OPUS-MT or browser AI.
 *
 * Messages in:
 *   { type: 'translate-batch', payload: { chunks: string[], srcLang: string, tgtLang: string, mode: 'opus' | 'nllb' } }
 * Messages out:
 *   { type: 'load-progress', payload } | { type: 'status', payload: string } |
 *   { type: 'chunk-done', payload: { current, total } } | { type: 'batch-done', payload: { results } } |
 *   { type: 'error', payload: string }
 */
import { pipeline, env } from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.0';

var canUseThreads = typeof crossOriginIsolated !== 'undefined' && crossOriginIsolated &&
  typeof navigator !== 'undefined' && navigator.hardwareConcurrency > 1;
env.backends.onnx.wasm.numThreads = canUseThreads ? Math.min(navigator.hardwareConcurrency, 4) : 1;

// Verified Xenova/opus-mt-* quantized ONNX models (~50-75 MB each)
var OPUS_EN_TO = {
  hin_Deva: 'Xenova/opus-mt-en-hi',
  spa_Latn: 'Xenova/opus-mt-en-es',
  fra_Latn: 'Xenova/opus-mt-en-fr',
  deu_Latn: 'Xenova/opus-mt-en-de',
  arb_Arab: 'Xenova/opus-mt-en-ar',
  zho_Hans: 'Xenova/opus-mt-en-zh',
  zho_Hant: 'Xenova/opus-mt-en-zh',
  rus_Cyrl: 'Xenova/opus-mt-en-ru',
  ita_Latn: 'Xenova/opus-mt-en-it',
  ind_Latn: 'Xenova/opus-mt-en-id',
  vie_Latn: 'Xenova/opus-mt-en-vi',
  nld_Latn: 'Xenova/opus-mt-en-nl',
  urd_Arab: 'Xenova/opus-mt-en-ur',
  mar_Deva: 'Xenova/opus-mt-en-mr'
};

var OPUS_TO_EN = {
  hin_Deva: 'Xenova/opus-mt-hi-en',
  spa_Latn: 'Xenova/opus-mt-es-en',
  fra_Latn: 'Xenova/opus-mt-fr-en',
  deu_Latn: 'Xenova/opus-mt-de-en',
  arb_Arab: 'Xenova/opus-mt-ar-en',
  zho_Hans: 'Xenova/opus-mt-zh-en',
  zho_Hant: 'Xenova/opus-mt-zh-en',
  rus_Cyrl: 'Xenova/opus-mt-ru-en',
  ita_Latn: 'Xenova/opus-mt-it-en',
  ind_Latn: 'Xenova/opus-mt-id-en',
  vie_Latn: 'Xenova/opus-mt-vi-en',
  nld_Latn: 'Xenova/opus-mt-nl-en',
  urd_Arab: 'Xenova/opus-mt-ur-en',
  mar_Deva: 'Xenova/opus-mt-mr-en'
};

var MUL_TO_EN = 'Xenova/opus-mt-mul-en';
var NLLB_FALLBACK = 'Xenova/nllb-200-distilled-600M';

var currentModelId = null;
var translator = null;

async function loadPipeline(modelId, onProgress) {
  if (translator && currentModelId === modelId) return translator;
  if (translator) {
    try {
      if (typeof translator.dispose === 'function') await translator.dispose();
    } catch (e) {}
    translator = null;
    currentModelId = null;
  }
  translator = await pipeline('translation', modelId, {
    dtype: 'q8',
    progress_callback: onProgress
  });
  currentModelId = modelId;
  return translator;
}

function resolveOpusSteps(srcLang, tgtLang) {
  if (srcLang === 'eng_Latn') {
    var m = OPUS_EN_TO[tgtLang];
    return m ? [m] : null;
  }
  if (tgtLang === 'eng_Latn') {
    return [OPUS_TO_EN[srcLang] || MUL_TO_EN];
  }
  // Pivot via English for non-English -> non-English pairs if target has an EN->X pack
  var second = OPUS_EN_TO[tgtLang];
  if (!second) return null;
  var first = OPUS_TO_EN[srcLang] || MUL_TO_EN;
  return [first, second];
}

async function runSinglePass(modelId, chunks, passOpts, stepIndex, totalSteps) {
  var files = {};
  var pipe = await loadPipeline(modelId, function (p) {
    if (!p || p.status !== 'progress' || !p.file) return;
    files[p.file] = { loaded: p.loaded || 0, total: p.total || 0 };
    var loaded = 0, total = 0;
    for (var k in files) {
      loaded += files[k].loaded;
      total += files[k].total;
    }
    self.postMessage({
      type: 'load-progress',
      payload: {
        loaded: loaded,
        total: total,
        modelId: modelId,
        stepIndex: stepIndex,
        totalSteps: totalSteps
      }
    });
  });

  var outList = [];
  for (var i = 0; i < chunks.length; i++) {
    var out = await pipe(chunks[i], passOpts);
    outList.push((out && out[0] && out[0].translation_text) ? out[0].translation_text : '');
    self.postMessage({
      type: 'chunk-done',
      payload: {
        current: stepIndex * chunks.length + (i + 1),
        total: totalSteps * chunks.length
      }
    });
  }
  return outList;
}

self.onmessage = async function (e) {
  var type = e.data.type;
  var payload = e.data.payload || {};
  try {
    if (type === 'translate-batch') {
      var chunks = payload.chunks || [];
      var srcLang = payload.srcLang;
      var tgtLang = payload.tgtLang;
      var mode = payload.mode || 'opus';

      if (mode === 'opus') {
        var steps = resolveOpusSteps(srcLang, tgtLang);
        if (!steps) {
          self.postMessage({ type: 'error', payload: 'OPUS_PAIR_UNAVAILABLE' });
          return;
        }
        var currentChunks = chunks;
        for (var s = 0; s < steps.length; s++) {
          currentChunks = await runSinglePass(steps[s], currentChunks, { max_new_tokens: 200 }, s, steps.length);
        }
        self.postMessage({ type: 'batch-done', payload: { results: currentChunks } });
      } else {
        var results = await runSinglePass(
          NLLB_FALLBACK,
          chunks,
          { src_lang: srcLang, tgt_lang: tgtLang, max_new_tokens: 200 },
          0,
          1
        );
        self.postMessage({ type: 'batch-done', payload: { results: results } });
      }
    }
  } catch (err) {
    self.postMessage({ type: 'error', payload: String(err && err.message ? err.message : err) });
  }
};