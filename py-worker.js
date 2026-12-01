/* py-worker.js - generic Pyodide Web Worker used by The PDF Mechanic tool pages.
 * Runs Python off the main thread so buttons, sliders and scrolling stay responsive (good for INP).
 * Protocol (all messages are plain objects):
 *   page -> worker  {type:'init', base, packages:[], pip:[], source}      load runtime, packages, then the tool's .py file
 *   page -> worker  {type:'call', id, fn, json, bytes}                    call a top-level Python function fn(json, bytes)
 *   worker -> page  {type:'status', pct, label} | {type:'ready'} | {type:'progress', id, pct, label}
 *   worker -> page  {type:'result', id, value} | {type:'error', id, message}
 * Python code can report progress with:  import js; js.reportProgress(50, "Working...")
 */
var py = null;
var chain = Promise.resolve();

function post(msg, transfer) {
  self.postMessage(msg, transfer || []);
}

var currentCallId = 0;
self.reportProgress = function (pct, label) {
  post({ type: 'progress', id: currentCallId, pct: pct, label: String(label || '') });
};

async function initRuntime(cfg) {
  post({ type: 'status', pct: 8, label: 'Downloading Python runtime...' });
  // Pyodide 314 ships as an ES module, so this file must run as a module worker.
  var mod = await import(cfg.base + 'pyodide.mjs');
  post({ type: 'status', pct: 30, label: 'Starting Python...' });
  py = await mod.loadPyodide({ indexURL: cfg.base });

  var pkgs = (cfg.packages || []).slice();
  if ((cfg.pip || []).length && pkgs.indexOf('micropip') === -1) pkgs.push('micropip');
  if (pkgs.length) {
    post({ type: 'status', pct: 48, label: 'Loading Python libraries...' });
    await py.loadPackage(pkgs);
  }
  if ((cfg.pip || []).length) {
    post({ type: 'status', pct: 66, label: 'Installing ' + cfg.pip.join(', ') + '...' });
    var micropip = py.pyimport('micropip');
    await micropip.install(cfg.pip);
    micropip.destroy();
  }
  post({ type: 'status', pct: 86, label: 'Loading tool engine...' });
  var resp = await fetch(cfg.source, { cache: 'no-cache' });
  if (!resp.ok) throw new Error('FETCH_PY_FAILED');
  await py.runPythonAsync(await resp.text());
  post({ type: 'ready' });
}

function toTransferables(value) {
  var list = [];
  if (value && typeof value === 'object') {
    Object.keys(value).forEach(function (k) {
      var v = value[k];
      if (v instanceof Uint8Array) list.push(v.buffer);
      else if (Array.isArray(v)) v.forEach(function (x) { if (x instanceof Uint8Array) list.push(x.buffer); });
    });
  }
  return list;
}

async function runCall(m) {
  currentCallId = m.id;
  var fn = null;
  try {
    fn = py.globals.get(m.fn);
    if (!fn) throw new Error('NO_SUCH_FUNCTION ' + m.fn);
    var res = fn(m.json == null ? null : m.json, m.bytes == null ? null : m.bytes);
    if (res && typeof res.then === 'function') res = await res;
    var out = res;
    if (res && typeof res.toJs === 'function') {
      out = res.toJs({ dict_converter: Object.fromEntries, create_pyproxies: false });
      res.destroy();
    }
    post({ type: 'result', id: m.id, value: out }, toTransferables(out));
  } catch (e) {
    post({ type: 'error', id: m.id, message: String((e && e.message) || e) });
  } finally {
    if (fn && fn.destroy) fn.destroy();
  }
}

self.onmessage = function (ev) {
  var m = ev.data || {};
  if (m.type === 'init') {
    initRuntime(m).catch(function (e) {
      post({ type: 'error', id: -1, message: String((e && e.message) || e) });
    });
  } else if (m.type === 'call') {
    chain = chain.then(function () { return runCall(m); });
  }
};
