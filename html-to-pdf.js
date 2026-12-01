/* HTML to PDF Converter - 100% Client-Side Engine */
(function () {
  'use strict';

  var SAMPLE_HTML = [
    '<!DOCTYPE html>',
    '<html lang="en">',
    '<head>',
    '  <meta charset="utf-8">',
    '  <title>Sample Invoice</title>',
    '  <style>',
    '    @page { size: A4; margin: 18mm; }',
    '    body { font-family: Arial, Helvetica, sans-serif; color: #0f172a; margin: 0; padding: 24px; line-height: 1.5; }',
    '    .header { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 2px solid #2563eb; padding-bottom: 14px; margin-bottom: 20px; }',
    '    h1 { margin: 0; font-size: 24px; color: #2563eb; }',
    '    .meta { text-align: right; font-size: 13px; color: #475569; }',
    '    table { width: 100%; border-collapse: collapse; margin-top: 16px; }',
    '    th, td { border: 1px solid #cbd5e1; padding: 10px 12px; text-align: left; font-size: 14px; }',
    '    th { background: #eff6ff; color: #1e3a8a; }',
    '    .total { text-align: right; font-size: 16px; font-weight: 700; margin-top: 18px; }',
    '  </style>',
    '</head>',
    '<body>',
    '  <div class="header">',
    '    <div>',
    '      <h1>INVOICE</h1>',
    '      <div>Client-Side HTML to PDF Sample</div>',
    '    </div>',
    '    <div class="meta">',
    '      <div><strong>Invoice #:</strong> INV-2026-001</div>',
    '      <div><strong>Status:</strong> Paid</div>',
    '    </div>',
    '  </div>',
    '  <table>',
    '    <thead><tr><th>Description</th><th>Qty</th><th>Rate</th><th>Amount</th></tr></thead>',
    '    <tbody>',
    '      <tr><td>Web Layout &amp; CSS Print Styling</td><td>1</td><td>$120.00</td><td>$120.00</td></tr>',
    '      <tr><td>Offline PDF Export Verification</td><td>1</td><td>$60.00</td><td>$60.00</td></tr>',
    '    </tbody>',
    '  </table>',
    '  <div class="total">Total Due: $180.00</div>',
    '</body>',
    '</html>'
  ].join('\n');

  function init() {
    var fileInput = document.getElementById('fileInput');
    var dropZone = document.getElementById('dropZone');
    var urlInput = document.getElementById('urlInput');
    var fetchUrlBtn = document.getElementById('fetchUrlBtn');
    var editor = document.getElementById('htmlCode');
    var iframe = document.getElementById('previewFrame');
    var savePdfBtn = document.getElementById('savePdfBtn');
    var clearCodeBtn = document.getElementById('clearCodeBtn');
    var loadSampleBtn = document.getElementById('loadSampleBtn');
    var statusAlert = document.getElementById('statusAlert');
    var statusAlertText = document.getElementById('statusAlertText');
    var codeStats = document.getElementById('codeStats');
    var loadedFileBadge = document.getElementById('loadedFileBadge');

    if (!editor || !iframe) return;

    var previewTimer = null;
    var activeBaseHref = '';

    function showAlert(message, type) {
      if (!statusAlert || !statusAlertText) return;
      statusAlert.classList.remove('hidden', 'alert-error', 'alert-success', 'alert-info');
      statusAlert.classList.add(type === 'success' ? 'alert-success' : type === 'info' ? 'alert-info' : 'alert-error');
      statusAlertText.textContent = message;
    }

    function hideAlert() {
      if (!statusAlert) return;
      statusAlert.classList.add('hidden');
      if (statusAlertText) statusAlertText.textContent = '';
    }

    function updateStats() {
      if (!codeStats) return;
      var val = editor.value;
      var lines = val ? val.split(/\r\n|\r|\n/).length : 0;
      codeStats.textContent = lines + (lines === 1 ? ' line' : ' lines') + ' · ' + val.length + ' chars';
    }

    function injectBaseHref(html, baseHref) {
      if (!baseHref || /<base\s/i.test(html)) return html;
      var safeHref = baseHref.replace(/"/g, '&quot;');
      var baseTag = '<base href="' + safeHref + '">';
      if (/<head[^>]*>/i.test(html)) {
        return html.replace(/<head([^>]*)>/i, '<head$1>' + baseTag);
      }
      return '<!DOCTYPE html><html><head>' + baseTag + '</head><body>' + html + '</body></html>';
    }

    function buildEmptyPlaceholder() {
      return '<!DOCTYPE html><html><head><meta charset="utf-8"><style>' +
        'body{font-family:system-ui,-apple-system,sans-serif;color:#64748b;display:flex;align-items:center;justify-content:center;min-height:85vh;margin:0;text-align:center;padding:24px;}' +
        'p{max-width:300px;font-size:14px;line-height:1.6;}' +
        '</style></head><body><p>Your live HTML preview will appear here. Upload an .html file, paste code, or click <strong>Load Sample</strong>.</p></body></html>';
    }

    function updatePreview() {
      var code = editor.value;
      updateStats();
      if (!code.trim()) {
        iframe.srcdoc = buildEmptyPlaceholder();
        return;
      }
      var rendered = activeBaseHref ? injectBaseHref(code, activeBaseHref) : code;
      iframe.srcdoc = rendered;
    }

    function schedulePreview() {
      if (previewTimer) clearTimeout(previewTimer);
      previewTimer = setTimeout(updatePreview, 150);
    }

    function switchTab(mode) {
      var modes = ['file', 'url', 'code'];
      for (var i = 0; i < modes.length; i++) {
        var m = modes[i];
        var btn = document.getElementById('tab-' + m);
        var view = document.getElementById('view-' + m);
        var isActive = m === mode;
        if (btn) {
          btn.classList.toggle('active', isActive);
          btn.setAttribute('aria-selected', isActive ? 'true' : 'false');
        }
        if (view) {
          view.classList.toggle('hidden', !isActive);
        }
      }
    }

    function isHtmlFile(file) {
      var name = (file.name || '').toLowerCase();
      var type = (file.type || '').toLowerCase();
      return name.endsWith('.html') || name.endsWith('.htm') || type === 'text/html';
    }

    function handleFile(file) {
      if (!file) return;
      if (!isHtmlFile(file)) {
        showAlert('Please select a valid .html or .htm file.', 'error');
        return;
      }
      if (file.size === 0) {
        showAlert('The selected HTML file is empty (0 bytes). Please choose a valid HTML document.', 'error');
        return;
      }
      var reader = new FileReader();
      reader.onload = function (evt) {
        var content = typeof evt.target.result === 'string' ? evt.target.result : '';
        if (!content.trim()) {
          showAlert('The uploaded file contains no readable HTML content.', 'error');
          return;
        }
        activeBaseHref = '';
        editor.value = content;
        updatePreview();
        switchTab('code');
        if (loadedFileBadge) {
          loadedFileBadge.textContent = file.name;
          loadedFileBadge.classList.remove('hidden');
        }
        showAlert('Loaded "' + file.name + '" locally. Review the live preview and click Save as PDF.', 'success');
      };
      reader.onerror = function () {
        showAlert('Could not read the selected file. Please try again.', 'error');
      };
      reader.readAsText(file);
    }

    async function fetchUrl() {
      if (!urlInput) return;
      var raw = urlInput.value.trim();
      if (!raw) {
        showAlert('Please enter a webpage URL starting with https:// or http://.', 'error');
        urlInput.focus();
        return;
      }
      var parsed;
      try {
        parsed = new URL(raw);
      } catch (e) {
        showAlert('Invalid URL format. Include https:// (for example, https://example.com).', 'error');
        urlInput.focus();
        return;
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        showAlert('Only http:// and https:// URLs are supported.', 'error');
        return;
      }

      if (fetchUrlBtn) {
        fetchUrlBtn.disabled = true;
        fetchUrlBtn.dataset.origHtml = fetchUrlBtn.innerHTML;
        fetchUrlBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin" aria-hidden="true"></i> Fetching...';
      }
      hideAlert();

      try {
        var res = await fetch(parsed.href);
        if (!res.ok) {
          throw new Error('HTTP ' + res.status + ' ' + (res.statusText || 'Error'));
        }
        var htmlText = await res.text();
        if (!htmlText.trim()) {
          throw new Error('Empty response received from URL.');
        }
        activeBaseHref = parsed.href;
        editor.value = htmlText;
        updatePreview();
        switchTab('code');
        if (loadedFileBadge) {
          loadedFileBadge.textContent = parsed.hostname;
          loadedFileBadge.classList.remove('hidden');
        }
        showAlert('Fetched HTML from ' + parsed.hostname + '. Check the preview and click Save as PDF.', 'success');
      } catch (err) {
        var isHttpErr = err && typeof err.message === 'string' && err.message.indexOf('HTTP ') === 0;
        if (isHttpErr) {
          showAlert('Could not load page (' + err.message + '). Verify the URL or paste the HTML in Raw Code.', 'error');
        } else {
          showAlert('Blocked by browser CORS policy or offline network. Open the site, press Ctrl+U, copy the HTML source, and paste it in Raw Code.', 'error');
        }
      } finally {
        if (fetchUrlBtn) {
          fetchUrlBtn.disabled = false;
          if (fetchUrlBtn.dataset.origHtml) {
            fetchUrlBtn.innerHTML = fetchUrlBtn.dataset.origHtml;
          }
        }
      }
    }

    function printIframe() {
      if (!editor.value.trim()) {
        showAlert('Add HTML code, upload an .html file, or click Load Sample before saving as PDF.', 'error');
        return;
      }
      hideAlert();
      if (previewTimer) {
        clearTimeout(previewTimer);
        previewTimer = null;
        updatePreview();
      }
      try {
        if (iframe.contentWindow) {
          iframe.contentWindow.focus();
          iframe.contentWindow.print();
        } else {
          window.print();
        }
      } catch (err) {
        showAlert('Browser blocked iframe printing. Try opening the HTML directly or using Ctrl+P / Cmd+P.', 'error');
      }
    }

    // Bind tab buttons
    ['file', 'url', 'code'].forEach(function (mode) {
      var btn = document.getElementById('tab-' + mode);
      if (btn) {
        btn.addEventListener('click', function () {
          switchTab(mode);
        });
      }
    });

    // Bind drop zone & file input
    if (dropZone && fileInput) {
      dropZone.addEventListener('click', function () {
        fileInput.click();
      });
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
        if (files && files[0]) {
          handleFile(files[0]);
        }
      });
      fileInput.addEventListener('change', function (e) {
        if (e.target.files && e.target.files[0]) {
          handleFile(e.target.files[0]);
        }
        fileInput.value = '';
      });
    }

    if (fetchUrlBtn) {
      fetchUrlBtn.addEventListener('click', fetchUrl);
    }
    if (urlInput) {
      urlInput.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') {
          e.preventDefault();
          fetchUrl();
        }
      });
    }

    if (savePdfBtn) {
      savePdfBtn.addEventListener('click', printIframe);
    }

    if (clearCodeBtn) {
      clearCodeBtn.addEventListener('click', function () {
        editor.value = '';
        activeBaseHref = '';
        if (loadedFileBadge) {
          loadedFileBadge.textContent = '';
          loadedFileBadge.classList.add('hidden');
        }
        hideAlert();
        updatePreview();
      });
    }

    if (loadSampleBtn) {
      loadSampleBtn.addEventListener('click', function () {
        activeBaseHref = '';
        editor.value = SAMPLE_HTML;
        if (loadedFileBadge) {
          loadedFileBadge.textContent = 'sample-invoice.html';
          loadedFileBadge.classList.remove('hidden');
        }
        switchTab('code');
        updatePreview();
        showAlert('Loaded sample HTML invoice. Edit the code or click Save as PDF.', 'info');
      });
    }

    editor.addEventListener('input', function () {
      hideAlert();
      schedulePreview();
    });

    // Initial render
    updatePreview();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();