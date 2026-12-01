/* Unlock PDF Engine — The PDF Mechanic (100% Client-Side ES Module) */
const DECRYPT_MODULE_URL = 'https://cdn.jsdelivr.net/npm/@pdfsmaller/pdf-decrypt/+esm';

let decryptModulePromise = null;

function loadDecryptModule() {
  if (!decryptModulePromise) {
    decryptModulePromise = import(DECRYPT_MODULE_URL).catch((err) => {
      // Clear cached rejection so subsequent attempts can retry if network recovers
      decryptModulePromise = null;
      throw err;
    });
  }
  return decryptModulePromise;
}

const uploadArea = document.getElementById('uploadArea');
const dropZone = document.getElementById('dropZone');
const fileInput = document.getElementById('fileInput');
const checkingArea = document.getElementById('checkingArea');
const notEncryptedArea = document.getElementById('notEncryptedArea');
const settingsArea = document.getElementById('settingsArea');
const resultArea = document.getElementById('resultArea');
const fileError = document.getElementById('fileError');
const fileErrorText = document.getElementById('fileErrorText');
const fileNameEl = document.getElementById('fileName');
const fileSizeEl = document.getElementById('fileSize');
const algoNote = document.getElementById('algoNote');
const algoNameEl = document.getElementById('algoName');
const passwordInput = document.getElementById('passwordInput');
const togglePwBtn = document.getElementById('togglePwBtn');
const unlockBtn = document.getElementById('unlockBtn');
const progressContainer = document.getElementById('progressContainer');
const downloadLink = document.getElementById('downloadLink');
const resultTitle = document.getElementById('resultTitle');
const resultSummary = document.getElementById('resultSummary');
const removeFileBtn = document.getElementById('removeFileBtn');
const tryAnotherBtn = document.getElementById('tryAnotherBtn');
const unlockAnotherBtn = document.getElementById('unlockAnotherBtn');

let selectedFile = null;
let selectedBytes = null;
let currentBlobUrl = null;
let sessionCounter = 0;

function formatBytes(bytes) {
  if (!bytes) return '0 Bytes';
  const k = 1024;
  const sizes = ['Bytes', 'KB', 'MB', 'GB'];
  const i = Math.min(sizes.length - 1, Math.floor(Math.log(bytes) / Math.log(k)));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
}

function sanitizeBaseName(filename) {
  const clean = (filename || 'document').replace(/\.pdf$/i, '').replace(/[^\w\-.\s()]/g, '').trim();
  return clean || 'document';
}

function hasPdfHeader(uint8) {
  const len = Math.min(uint8.byteLength, 1024);
  for (let i = 0; i <= len - 5; i++) {
    if (
      uint8[i] === 0x25 && // %
      uint8[i + 1] === 0x50 && // P
      uint8[i + 2] === 0x44 && // D
      uint8[i + 3] === 0x46 && // F
      uint8[i + 4] === 0x2d    // -
    ) {
      return true;
    }
  }
  return false;
}

function showFileError(message) {
  if (!fileError || !fileErrorText) return;
  fileErrorText.textContent = message;
  fileError.classList.remove('hidden');
}

function hideFileError() {
  if (fileError) fileError.classList.add('hidden');
}

function revokeBlobUrl() {
  if (currentBlobUrl) {
    try { URL.revokeObjectURL(currentBlobUrl); } catch (e) {}
    currentBlobUrl = null;
  }
}

function hideAllStates() {
  [uploadArea, checkingArea, notEncryptedArea, settingsArea, resultArea].forEach((el) => {
    if (el) el.classList.add('hidden');
  });
}

function resetPasswordVisibility() {
  if (!passwordInput || !togglePwBtn) return;
  passwordInput.type = 'password';
  const icon = togglePwBtn.querySelector('i');
  if (icon) {
    icon.classList.add('fa-eye');
    icon.classList.remove('fa-eye-slash');
  }
  togglePwBtn.setAttribute('aria-label', 'Show password');
}

function resetTool() {
  sessionCounter++;
  selectedFile = null;
  selectedBytes = null;
  revokeBlobUrl();
  hideFileError();
  resetPasswordVisibility();

  if (fileInput) fileInput.value = '';
  if (passwordInput) passwordInput.value = '';
  if (algoNote) algoNote.classList.add('hidden');
  if (progressContainer) progressContainer.classList.add('hidden');
  if (unlockBtn) {
    unlockBtn.classList.remove('hidden');
    unlockBtn.disabled = true;
  }

  hideAllStates();
  if (uploadArea) uploadArea.classList.remove('hidden');
}

function showResult(decryptedBytes, autoUnlockedRestrictions) {
  hideAllStates();
  if (resultArea) resultArea.classList.remove('hidden');

  const blob = new Blob([decryptedBytes], { type: 'application/pdf' });
  revokeBlobUrl();
  currentBlobUrl = URL.createObjectURL(blob);

  const outName = sanitizeBaseName(selectedFile ? selectedFile.name : 'document') + '-unlocked.pdf';
  if (downloadLink) {
    downloadLink.href = currentBlobUrl;
    downloadLink.download = outName;
  }
  if (resultTitle) {
    resultTitle.textContent = autoUnlockedRestrictions
      ? 'Restrictions Removed Automatically'
      : 'Your PDF Is Unlocked';
  }
  if (resultSummary) {
    const sizeInfo = formatBytes(decryptedBytes.byteLength || blob.size);
    resultSummary.textContent = autoUnlockedRestrictions
      ? 'This PDF had printing/copying restrictions with no open password. ' + outName + ' (' + sizeInfo + ') is ready with all restrictions removed.'
      : 'Password protection and restrictions have been removed from ' + outName + ' (' + sizeInfo + ').';
  }
}

async function processFile(file) {
  if (!file) return;
  hideFileError();

  const nameLower = (file.name || '').toLowerCase();
  const isPdf = file.type === 'application/pdf' || file.type === 'application/x-pdf' || nameLower.endsWith('.pdf');
  if (!isPdf) {
    if (fileInput) fileInput.value = '';
    showFileError('"' + file.name + '" does not look like a PDF file. Please choose a .pdf file.');
    return;
  }
  if (file.size === 0) {
    if (fileInput) fileInput.value = '';
    showFileError('"' + file.name + '" is empty (0 bytes). Please select a valid PDF file.');
    return;
  }

  const mySession = ++sessionCounter;
  hideAllStates();
  if (checkingArea) checkingArea.classList.remove('hidden');

  try {
    const buffer = await file.arrayBuffer();
    if (mySession !== sessionCounter) return;

    const bytes = new Uint8Array(buffer);
    if (!hasPdfHeader(bytes)) {
      resetTool();
      showFileError('"' + file.name + '" does not have a valid PDF header. It may be corrupted or renamed.');
      return;
    }

    selectedFile = file;
    selectedBytes = bytes;

    const mod = await loadDecryptModule();
    if (mySession !== sessionCounter) return;

    const info = await mod.isEncrypted(selectedBytes);
    if (mySession !== sessionCounter) return;

    if (checkingArea) checkingArea.classList.add('hidden');

    if (!info || !info.encrypted) {
      if (notEncryptedArea) notEncryptedArea.classList.remove('hidden');
      return;
    }

    // Auto-check if this is a permission-only PDF (empty user password unlocks it immediately)
    try {
      const autoDecrypted = await mod.decryptPDF(selectedBytes.slice(0), '');
      if (mySession !== sessionCounter) return;
      if (autoDecrypted && autoDecrypted.byteLength > 0) {
        showResult(autoDecrypted, true);
        return;
      }
    } catch (emptyPwErr) {
      // Expected when a user/open password is required — proceed to password prompt
    }

    if (settingsArea) settingsArea.classList.remove('hidden');
    if (fileNameEl) fileNameEl.textContent = file.name;
    if (fileSizeEl) fileSizeEl.textContent = formatBytes(file.size);
    if (info.algorithm && algoNote && algoNameEl) {
      algoNameEl.textContent = info.algorithm;
      algoNote.classList.remove('hidden');
    } else if (algoNote) {
      algoNote.classList.add('hidden');
    }
    resetPasswordVisibility();
    if (passwordInput) {
      passwordInput.value = '';
      passwordInput.focus();
    }
    validatePassword();
  } catch (err) {
    if (mySession !== sessionCounter) return;
    console.error('Unlock PDF load error:', err);
    resetTool();
    const isNetwork = err && /fetch|network|import|load/i.test(String(err.message || err));
    showFileError(
      isNetwork
        ? 'The decryption module could not be loaded. Check your internet connection and try again.'
        : 'This PDF could not be read. It may be corrupted or use an unsupported PDF format.'
    );
  }
}

function validatePassword() {
  if (!passwordInput || !unlockBtn) return;
  unlockBtn.disabled = passwordInput.value.length === 0;
  hideFileError();
}

async function startUnlocking() {
  if (!selectedBytes || !passwordInput) return;
  const pw = passwordInput.value;
  if (pw.length === 0) return;

  hideFileError();
  if (unlockBtn) unlockBtn.classList.add('hidden');
  if (progressContainer) progressContainer.classList.remove('hidden');

  const mySession = sessionCounter;

  try {
    const mod = await loadDecryptModule();
    if (mySession !== sessionCounter) return;

    const decryptedBytes = await mod.decryptPDF(selectedBytes.slice(0), pw);
    if (mySession !== sessionCounter) return;

    showResult(decryptedBytes, false);
  } catch (err) {
    if (mySession !== sessionCounter) return;
    console.error('Unlock PDF decrypt error:', err);
    if (progressContainer) progressContainer.classList.add('hidden');
    if (unlockBtn) unlockBtn.classList.remove('hidden');
    const isNetwork = err && /fetch|network|import|load/i.test(String(err.message || err));
    showFileError(
      isNetwork
        ? 'The decryption module could not be loaded. Check your internet connection and try again.'
        : 'That password did not work for this PDF. Check for typos, Caps Lock, or trailing spaces and try again.'
    );
  }
}

// Event bindings
if (dropZone && fileInput) {
  dropZone.addEventListener('click', () => fileInput.click());
  dropZone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      fileInput.click();
    }
  });
  dropZone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropZone.classList.add('drag-active');
  });
  dropZone.addEventListener('dragleave', (e) => {
    if (!dropZone.contains(e.relatedTarget)) {
      dropZone.classList.remove('drag-active');
    }
  });
  dropZone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropZone.classList.remove('drag-active');
    const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (file) processFile(file);
  });
  fileInput.addEventListener('change', (e) => {
    const file = e.target && e.target.files && e.target.files[0];
    if (file) processFile(file);
  });
}

if (passwordInput) {
  passwordInput.addEventListener('input', validatePassword);
  passwordInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && unlockBtn && !unlockBtn.disabled) {
      e.preventDefault();
      startUnlocking();
    }
  });
}

if (togglePwBtn && passwordInput) {
  togglePwBtn.addEventListener('click', () => {
    const showing = passwordInput.type === 'text';
    passwordInput.type = showing ? 'password' : 'text';
    const icon = togglePwBtn.querySelector('i');
    if (icon) {
      icon.classList.toggle('fa-eye', showing);
      icon.classList.toggle('fa-eye-slash', !showing);
    }
    togglePwBtn.setAttribute('aria-label', showing ? 'Show password' : 'Hide password');
  });
}

if (unlockBtn) unlockBtn.addEventListener('click', startUnlocking);
if (removeFileBtn) removeFileBtn.addEventListener('click', resetTool);
if (tryAnotherBtn) tryAnotherBtn.addEventListener('click', resetTool);
if (unlockAnotherBtn) unlockAnotherBtn.addEventListener('click', resetTool);

window.addEventListener('pagehide', revokeBlobUrl);

// Warm-load module in background without failing loudly
loadDecryptModule().catch(() => {});