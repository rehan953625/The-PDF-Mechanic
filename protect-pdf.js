(function () {
  'use strict';

  var ENCRYPT_MODULE_URL = 'https://cdn.jsdelivr.net/npm/@pdfsmaller/pdf-encrypt/+esm';

  var selectedFile = null;
  var selectedBytes = null;
  var lastBlobUrl = null;
  var isLocking = false;
  var encryptFnPromise = null;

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

  function showFileError(message, linkObj) {
    var box = $('fileError');
    var txt = $('fileErrorText');
    if (!box || !txt) return;
    txt.textContent = '';
    txt.appendChild(document.createTextNode(message));
    if (linkObj && linkObj.href && linkObj.label) {
      txt.appendChild(document.createTextNode(' '));
      var a = document.createElement('a');
      a.href = linkObj.href;
      a.textContent = linkObj.label;
      a.className = 'underline font-semibold';
      txt.appendChild(a);
    }
    box.classList.remove('hidden');
  }

  function hideFileError() {
    var box = $('fileError');
    if (box) box.classList.add('hidden');
  }

  function isPdfFile(file) {
    if (!file) return false;
    return file.type === 'application/pdf' || /\.pdf$/i.test(file.name || '');
  }

  function hasPdfHeader(bytes) {
    if (!bytes || bytes.length < 5) return false;
    var limit = Math.min(bytes.length - 4, 1024);
    for (var i = 0; i <= limit; i++) {
      if (
        bytes[i] === 0x25 &&     // %
        bytes[i + 1] === 0x50 && // P
        bytes[i + 2] === 0x44 && // D
        bytes[i + 3] === 0x46 && // F
        bytes[i + 4] === 0x2D    // -
      ) {
        return true;
      }
    }
    return false;
  }

  function generateRandomOwnerPassword(length) {
    var chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%^&*_-';
    var arr = new Uint8Array(length || 24);
    if (window.crypto && window.crypto.getRandomValues) {
      window.crypto.getRandomValues(arr);
    } else {
      for (var i = 0; i < arr.length; i++) arr[i] = Math.floor(Math.random() * 256);
    }
    var out = '';
    for (var j = 0; j < arr.length; j++) {
      out += chars[arr[j] % chars.length];
    }
    return out;
  }

  function getEncryptFn() {
    if (typeof window.encryptPDF === 'function') {
      return Promise.resolve(window.encryptPDF);
    }
    if (!encryptFnPromise) {
      encryptFnPromise = import(ENCRYPT_MODULE_URL)
        .then(function (mod) {
          if (mod && typeof mod.encryptPDF === 'function') {
            window.encryptPDF = mod.encryptPDF;
            return mod.encryptPDF;
          }
          throw new Error('encryption-module-unavailable');
        })
        .catch(function () {
          encryptFnPromise = null;
          throw new Error('encryption-module-unavailable');
        });
    }
    return encryptFnPromise;
  }

  function computePasswordStrength(pw) {
    if (!pw) return { score: 0, label: '', color: '#94a3b8', pct: 0 };
    var score = 0;
    if (pw.length >= 6) score += 1;
    if (pw.length >= 10) score += 1;
    if (pw.length >= 14) score += 1;
    if (/[a-z]/.test(pw) && /[A-Z]/.test(pw)) score += 1;
    if (/\d/.test(pw)) score += 1;
    if (/[^A-Za-z0-9]/.test(pw)) score += 1;

    if (pw.length < 6 || score <= 2) return { score: 1, label: 'Weak', color: '#ef4444', pct: 25 };
    if (score === 3) return { score: 2, label: 'Fair', color: '#f59e0b', pct: 55 };
    if (score === 4) return { score: 3, label: 'Good', color: '#3b82f6', pct: 80 };
    return { score: 4, label: 'Strong', color: '#16a34a', pct: 100 };
  }

  function updateStrengthUI(pw) {
    var bar = $('strengthBar');
    var label = $('strengthLabel');
    if (!bar || !label) return;
    var st = computePasswordStrength(pw);
    bar.style.width = st.pct + '%';
    bar.style.backgroundColor = st.color;
    label.textContent = st.label ? 'Strength: ' + st.label : '';
    label.style.color = st.color;
  }

  function validatePasswords() {
    var pwEl = $('passwordInput');
    var cfEl = $('confirmInput');
    var hint = $('passwordHint');
    var lockBtn = $('lockBtn');
    if (!pwEl || !cfEl || !hint || !lockBtn) return false;

    var pw = pwEl.value;
    var confirm = cfEl.value;
    updateStrengthUI(pw);
    hideFileError();

    if (pw.length === 0) {
      hint.textContent = 'Use at least 6 characters (10+ recommended). Passwords are never stored and cannot be recovered.';
      lockBtn.disabled = true;
      return false;
    }
    if (pw.length < 6) {
      hint.textContent = 'Password must be at least 6 characters.';
      lockBtn.disabled = true;
      return false;
    }
    if (confirm.length === 0) {
      hint.textContent = 'Re-enter the same password below to confirm.';
      lockBtn.disabled = true;
      return false;
    }
    if (pw !== confirm) {
      hint.textContent = 'Passwords do not match yet.';
      lockBtn.disabled = true;
      return false;
    }

    hint.textContent = 'Passwords match. Save this password safely — it cannot be recovered once locked.';
    lockBtn.disabled = !selectedBytes;
    return !!selectedBytes;
  }

  function toggleVisibility(inputId, btn) {
    var input = $(inputId);
    if (!input || !btn) return;
    var icon = btn.querySelector('i');
    var showing = input.type === 'text';
    input.type = showing ? 'password' : 'text';
    if (icon) {
      icon.classList.toggle('fa-eye', showing);
      icon.classList.toggle('fa-eye-slash', !showing);
    }
    btn.setAttribute('aria-label', showing ? 'Show password' : 'Hide password');
  }

  async function processFile(file) {
    hideFileError();
    if (!file) return;

    if (!isPdfFile(file)) {
      showFileError('"' + file.name + '" does not look like a PDF file. Please choose a .pdf file.');
      return;
    }
    if (file.size === 0) {
      showFileError('"' + file.name + '" is empty (0 bytes). Please choose a valid PDF.');
      return;
    }

    try {
      var bytes = new Uint8Array(await file.arrayBuffer());
      if (!hasPdfHeader(bytes)) {
        showFileError('"' + file.name + '" is not a valid PDF document. Please choose a genuine .pdf file.');
        return;
      }

      selectedFile = file;
      selectedBytes = bytes;

      $('fileName').textContent = file.name;
      $('fileSize').textContent = formatBytes(file.size);
      $('passwordInput').value = '';
      $('confirmInput').value = '';
      $('uploadArea').classList.remove('drag-active');
      $('uploadArea').classList.add('hidden');
      $('resultArea').classList.add('hidden');
      $('settingsArea').classList.remove('hidden');

      validatePasswords();
      $('passwordInput').focus();
    } catch (err) {
      showFileError('Could not read this file from your device. Please try again.');
    }
  }

  async function startLocking() {
    if (isLocking || !validatePasswords()) return;

    var pw = $('passwordInput').value;
    var restrictPrint = $('restrictPrint') && $('restrictPrint').checked;
    var restrictCopy = $('restrictCopy') && $('restrictCopy').checked;
    var restrictModify = $('restrictModify') && $('restrictModify').checked;
    var hasRestrictions = !!(restrictPrint || restrictCopy || restrictModify);

    isLocking = true;
    hideFileError();
    $('lockBtn').classList.add('hidden');
    $('progressContainer').classList.remove('hidden');

    try {
      var encryptPDF = await getEncryptFn();
      var options = {
        algorithm: 'AES-256',
        allowPrinting: !restrictPrint,
        allowCopying: !restrictCopy,
        allowModifying: !restrictModify,
        allowAnnotating: !restrictModify
      };
      if (hasRestrictions) {
        options.ownerPassword = generateRandomOwnerPassword(24);
      }

      var encryptedBytes = await encryptPDF(new Uint8Array(selectedBytes), pw, options);
      var blob = new Blob([encryptedBytes], { type: 'application/pdf' });

      revokeLastBlob();
      lastBlobUrl = URL.createObjectURL(blob);

      var baseName = (selectedFile.name || 'document').replace(/\.pdf$/i, '').trim() || 'document';
      var link = $('downloadLink');
      link.href = lastBlobUrl;
      link.download = baseName + '_protected.pdf';

      if ($('statEncMethod')) $('statEncMethod').textContent = 'AES-256';
      if ($('statSize')) $('statSize').textContent = formatBytes(blob.size);
      if ($('statPerms')) {
        var tags = [];
        if (restrictPrint) tags.push('No Print');
        if (restrictCopy) tags.push('No Copy');
        if (restrictModify) tags.push('No Edit');
        $('statPerms').textContent = tags.length ? tags.join(', ') : 'Open Password';
      }

      $('settingsArea').classList.add('hidden');
      $('resultArea').classList.remove('hidden');
    } catch (err) {
      var msg = err && err.message ? String(err.message) : '';
      if (msg === 'encryption-module-unavailable') {
        showFileError('The AES-256 encryption module could not load. Please check your internet connection once and try again.');
      } else if (/encrypt/i.test(msg)) {
        showFileError(
          'This PDF appears to already be encrypted. Unlock it first before setting a new password.',
          { href: 'unlock-pdf.html', label: 'Unlock PDF →' }
        );
      } else {
        showFileError(
          'Could not encrypt this PDF. It may already be password-protected or damaged.',
          { href: 'unlock-pdf.html', label: 'Try Unlock PDF →' }
        );
      }
    } finally {
      isLocking = false;
      $('progressContainer').classList.add('hidden');
      $('lockBtn').classList.remove('hidden');
    }
  }

  function resetTool() {
    revokeLastBlob();
    selectedFile = null;
    selectedBytes = null;
    isLocking = false;
    hideFileError();

    var fi = $('fileInput');
    if (fi) fi.value = '';
    if ($('passwordInput')) $('passwordInput').value = '';
    if ($('confirmInput')) $('confirmInput').value = '';
    if ($('restrictPrint')) $('restrictPrint').checked = false;
    if ($('restrictCopy')) $('restrictCopy').checked = false;
    if ($('restrictModify')) $('restrictModify').checked = false;

    updateStrengthUI('');
    $('uploadArea').classList.remove('hidden');
    $('settingsArea').classList.add('hidden');
    $('resultArea').classList.add('hidden');
    $('lockBtn').classList.remove('hidden');
    $('lockBtn').disabled = true;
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

    if ($('passwordInput')) $('passwordInput').addEventListener('input', validatePasswords);
    if ($('confirmInput')) {
      $('confirmInput').addEventListener('input', validatePasswords);
      $('confirmInput').addEventListener('keydown', function (e) {
        if (e.key === 'Enter' && !$('lockBtn').disabled) {
          e.preventDefault();
          startLocking();
        }
      });
    }
    if ($('togglePwBtn')) {
      $('togglePwBtn').addEventListener('click', function () { toggleVisibility('passwordInput', $('togglePwBtn')); });
    }
    if ($('toggleConfirmBtn')) {
      $('toggleConfirmBtn').addEventListener('click', function () { toggleVisibility('confirmInput', $('toggleConfirmBtn')); });
    }
    if ($('lockBtn')) $('lockBtn').addEventListener('click', startLocking);
    if ($('removeFileBtn')) $('removeFileBtn').addEventListener('click', resetTool);
    if ($('lockAnotherBtn')) $('lockAnotherBtn').addEventListener('click', resetTool);

    window.addEventListener('beforeunload', revokeLastBlob);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();