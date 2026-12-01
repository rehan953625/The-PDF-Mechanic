/* py-tool.js - small client for py-worker.js. Include with <script src="py-tool.js" defer></script>.
 * Usage:
 *   var tool = new PyTool({ packages:['pillow'], pip:[], source:'image-compressor.py?v=1' });
 *   tool.start(function (pct, label) { ... }).then(function () { return tool.call('fn', {a:1}, bytesOrNull); });
 */
(function () {
  'use strict';

  var DEFAULT_BASE = 'https://cdn.jsdelivr.net/pyodide/v314.0.8/full/';

  function PyTool(cfg) {
    this.cfg = cfg || {};
    this.worker = null;
    this.readyPromise = null;
    this.seq = 0;
    this.pending = {};
    this.onStatus = null;
  }

  PyTool.prototype.start = function (onStatus) {
    var self = this;
    if (onStatus) self.onStatus = onStatus;
    if (self.readyPromise) return self.readyPromise;

    self.readyPromise = new Promise(function (resolve, reject) {
      var worker;
      try {
        worker = new Worker(new URL('py-worker.js?v=1', window.location.href).href, { type: 'module' });
      } catch (e) {
        self.readyPromise = null;
        reject(new Error('WORKER_UNAVAILABLE'));
        return;
      }
      self.worker = worker;

      worker.onmessage = function (ev) {
        var m = ev.data || {};
        if (m.type === 'status') {
          if (self.onStatus) self.onStatus(m.pct, m.label);
        } else if (m.type === 'ready') {
          resolve(self);
        } else if (m.type === 'progress') {
          var p = self.pending[m.id];
          if (p && p.onProgress) p.onProgress(m.pct, m.label);
        } else if (m.type === 'result') {
          var r = self.pending[m.id];
          if (r) { delete self.pending[m.id]; r.resolve(m.value); }
        } else if (m.type === 'error') {
          var err = new Error(m.message);
          if (m.id === -1) {
            self.readyPromise = null;
            self.stop();
            reject(err);
          } else {
            var q = self.pending[m.id];
            if (q) { delete self.pending[m.id]; q.reject(err); }
          }
        }
      };
      worker.onerror = function (ev) {
        var err = new Error('WORKER_FAILED ' + (ev && ev.message ? ev.message : ''));
        self.readyPromise = null;
        reject(err);
      };

      worker.postMessage({
        type: 'init',
        base: window.PDFM_PYODIDE_BASE || DEFAULT_BASE,
        packages: self.cfg.packages || [],
        pip: self.cfg.pip || [],
        source: new URL(self.cfg.source, window.location.href).href
      });
    });
    return self.readyPromise;
  };

  PyTool.prototype.call = function (fn, json, bytes, onProgress) {
    var self = this;
    return self.start().then(function () {
      return new Promise(function (resolve, reject) {
        var id = ++self.seq;
        self.pending[id] = { resolve: resolve, reject: reject, onProgress: onProgress || null };
        var payload = { type: 'call', id: id, fn: fn, json: json == null ? null : JSON.stringify(json), bytes: null };
        if (bytes) {
          // Send a copy so the page keeps its own bytes for a later re-run.
          payload.bytes = bytes.slice ? bytes.slice(0) : bytes;
          self.worker.postMessage(payload, [payload.bytes.buffer]);
        } else {
          self.worker.postMessage(payload);
        }
      });
    });
  };

  PyTool.prototype.stop = function () {
    if (this.worker) { this.worker.terminate(); this.worker = null; }
    this.readyPromise = null;
    var pend = this.pending; this.pending = {};
    Object.keys(pend).forEach(function (k) { pend[k].reject(new Error('CANCELLED')); });
  };

  /* Small shared helpers used by every tool page */
  var PDFM = window.PDFM = window.PDFM || {};

  PDFM.formatBytes = function (bytes) {
    if (!bytes || bytes <= 0) return '0 B';
    var units = ['B', 'KB', 'MB', 'GB'];
    var idx = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
    var val = bytes / Math.pow(1024, idx);
    return val.toFixed(idx === 0 ? 0 : (val < 10 ? 2 : 1)) + ' ' + units[idx];
  };

  PDFM.setDownload = function (anchor, bytes, mime, filename, prevUrl) {
    if (prevUrl) URL.revokeObjectURL(prevUrl);
    var url = URL.createObjectURL(new Blob([bytes], { type: mime }));
    anchor.href = url;
    anchor.download = filename;
    return url;
  };

  PDFM.engineError = function (err, fallback) {
    var msg = String((err && err.message) || '');
    if (msg.indexOf('WORKER_UNAVAILABLE') !== -1 || window.location.protocol === 'file:') {
      return 'This page must be opened from a website address (https://) or a local server, not from a file on disk, so the Python engine can start.';
    }
    if (msg.indexOf('FETCH_PY_FAILED') !== -1) {
      return 'The tool engine file could not be loaded. Reload the page and try again.';
    }
    if (msg.indexOf('WORKER_FAILED') !== -1 || msg.indexOf('Failed to fetch') !== -1 || msg.indexOf('NetworkError') !== -1 || msg.indexOf('import') !== -1 || msg.indexOf('micropip') !== -1 || msg.indexOf('Fetch') !== -1) {
      return 'The Python engine could not be downloaded. Check your internet connection and try again. It is only needed the first time in each browser.';
    }
    if (msg.indexOf('MemoryError') !== -1 || msg.indexOf('memory') !== -1) {
      return 'The file was too large for this browser tab to process. Try a smaller file or use a computer.';
    }
    return fallback || 'Something went wrong. Reload the page and try again.';
  };

  window.PyTool = PyTool;
})();
