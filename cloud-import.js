/**
 * The PDF Mechanic — Centralized Cloud File Import (Google Drive & Dropbox)
 * =========================================================================
 * Single source of truth for API keys, OAuth/Picker flow, and Dropbox Chooser.
 * Update keys ONLY in CLOUD_CONFIG below — every tool page inherits them.
 *
 * Key architecture guarantees:
 * - Lazy-loads Google APIs (Picker + GIS) and Dropbox Drop-ins ONLY on click
 *   (zero impact on initial page load / Core Web Vitals).
 * - Auto-reads `accept` and `multiple` from the target <input type="file">.
 * - Injects downloaded File(s) via DataTransfer and fires a standard `change`
 *   event so existing tool engines need zero modifications.
 */
(function () {
  'use strict';

  // =========================================================================
  // 1. CENTRAL CONFIGURATION — Edit keys ONLY here
  // =========================================================================
  const CLOUD_CONFIG = {
    googleClientId: '104689911142-i79jteh5j2l631s3cr7bdq08sne0fr21.apps.googleusercontent.com',
    googleApiKey: 'AIzaSyDDP0nmtsb8id71F1Fn9X7aMcQlFfvrvuI',
    // Numeric Google Cloud Project Number (auto-derived from googleClientId if left blank)
    googleAppId: '104689911142',
    googleScopes: 'https://www.googleapis.com/auth/drive.readonly',
    dropboxAppKey: 'tmwsv5o70l5lndh',
    scriptTimeoutMs: 15000
  };

  // Expose config for optional inspection/override
  window.PDF_MECHANIC_CLOUD_CONFIG = CLOUD_CONFIG;

  // =========================================================================
  // 2. MIME TYPE <-> EXTENSION MAPPING
  // =========================================================================
  const EXT_TO_MIME = {
    '.pdf': 'application/pdf',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.webp': 'image/webp',
    '.bmp': 'image/bmp',
    '.gif': 'image/gif',
    '.svg': 'image/svg+xml',
    '.tiff': 'image/tiff',
    '.tif': 'image/tiff',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.xls': 'application/vnd.ms-excel',
    '.csv': 'text/csv',
    '.ods': 'application/vnd.oasis.opendocument.spreadsheet',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.doc': 'application/msword',
    '.rtf': 'application/rtf',
    '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    '.ppt': 'application/vnd.ms-powerpoint',
    '.html': 'text/html',
    '.htm': 'text/html',
    '.txt': 'text/plain'
  };

  const MIME_TO_EXTS = {
    'application/pdf': ['.pdf'],
    'image/jpeg': ['.jpg', '.jpeg'],
    'image/png': ['.png'],
    'image/webp': ['.webp'],
    'image/bmp': ['.bmp'],
    'image/gif': ['.gif'],
    'image/svg+xml': ['.svg'],
    'image/tiff': ['.tif', '.tiff'],
    'image/*': ['.jpg', '.jpeg', '.png', '.webp', '.bmp', '.gif'],
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': ['.xlsx'],
    'application/vnd.ms-excel': ['.xls'],
    'text/csv': ['.csv'],
    'application/vnd.oasis.opendocument.spreadsheet': ['.ods'],
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': ['.docx'],
    'application/msword': ['.doc'],
    'application/vnd.openxmlformats-officedocument.presentationml.presentation': ['.pptx'],
    'application/vnd.ms-powerpoint': ['.ppt'],
    'text/html': ['.html', '.htm'],
    'text/plain': ['.txt']
  };

  // Fallback export map if user selects a native Google Workspace file in Drive
  const GOOGLE_WORKSPACE_EXPORT = {
    'application/vnd.google-apps.document': {
      mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      ext: '.docx'
    },
    'application/vnd.google-apps.spreadsheet': {
      mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      ext: '.xlsx'
    },
    'application/vnd.google-apps.presentation': {
      mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      ext: '.pptx'
    }
  };

  function parseAcceptSpec(acceptStr) {
    const mimes = new Set();
    const exts = new Set();
    if (!acceptStr || !acceptStr.trim()) {
      return { mimes: [], exts: [] };
    }

    const parts = acceptStr.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    for (const part of parts) {
      if (part.startsWith('.')) {
        exts.add(part);
        if (EXT_TO_MIME[part]) mimes.add(EXT_TO_MIME[part]);
      } else if (part === 'image/*') {
        ['image/jpeg', 'image/png', 'image/webp', 'image/bmp', 'image/gif'].forEach((m) => mimes.add(m));
        MIME_TO_EXTS['image/*'].forEach((e) => exts.add(e));
      } else if (part.includes('/')) {
        mimes.add(part);
        if (MIME_TO_EXTS[part]) {
          MIME_TO_EXTS[part].forEach((e) => exts.add(e));
        }
      }
    }

    return {
      mimes: Array.from(mimes),
      exts: Array.from(exts)
    };
  }

  function guessMimeFromName(filename, fallback) {
    const lower = (filename || '').toLowerCase();
    const dot = lower.lastIndexOf('.');
    if (dot !== -1) {
      const ext = lower.slice(dot);
      if (EXT_TO_MIME[ext]) return EXT_TO_MIME[ext];
    }
    return fallback || 'application/octet-stream';
  }

  // =========================================================================
  // 3. LIGHTWEIGHT TOAST NOTIFICATIONS (Light & Dark Mode Compatible)
  // =========================================================================
  let toastTimer = null;

  function showToast(message, type) {
    let el = document.getElementById('tpmCloudToast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'tpmCloudToast';
      el.setAttribute('role', 'status');
      el.setAttribute('aria-live', 'polite');
      Object.assign(el.style, {
        position: 'fixed',
        bottom: '1.25rem',
        right: '1.25rem',
        maxWidth: '24rem',
        zIndex: '9999',
        padding: '0.85rem 1.1rem',
        borderRadius: '0.85rem',
        fontSize: '0.875rem',
        fontWeight: '600',
        lineHeight: '1.4',
        boxShadow: '0 10px 25px rgba(15, 23, 42, 0.22)',
        transition: 'opacity 180ms ease, transform 180ms ease',
        opacity: '0',
        transform: 'translateY(8px)'
      });
      document.body.appendChild(el);
    }

    const isDark = document.documentElement.classList.contains('dark');
    if (type === 'error') {
      el.style.background = isDark ? '#7f1d1d' : '#fef2f2';
      el.style.color = isDark ? '#fecaca' : '#991b1b';
      el.style.border = isDark ? '1px solid #991b1b' : '1px solid #fecaca';
    } else if (type === 'success') {
      el.style.background = isDark ? '#064e3b' : '#ecfdf5';
      el.style.color = isDark ? '#a7f3d0' : '#065f46';
      el.style.border = isDark ? '1px solid #047857' : '1px solid #a7f3d0';
    } else {
      el.style.background = isDark ? '#1e293b' : '#0f172a';
      el.style.color = '#f8fafc';
      el.style.border = '1px solid #334155';
    }

    el.textContent = message;
    el.style.display = 'block';
    requestAnimationFrame(() => {
      el.style.opacity = '1';
      el.style.transform = 'translateY(0)';
    });

    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.style.opacity = '0';
      el.style.transform = 'translateY(8px)';
      setTimeout(() => {
        if (el.style.opacity === '0') el.style.display = 'none';
      }, 200);
    }, 4500);
  }

  // =========================================================================
  // 3B. GOOGLE PICKER VIEWPORT CENTERING FIX (prevents off-screen top: 5000px)
  // =========================================================================
  function ensurePickerStyles() {
    if (document.getElementById('tpm-picker-fix-css')) return;
    const style = document.createElement('style');
    style.id = 'tpm-picker-fix-css';
    style.textContent =
      '.picker-dialog-bg{position:fixed!important;inset:0!important;width:100vw!important;height:100vh!important;z-index:9998!important}' +
      '.picker-dialog{position:fixed!important;top:50%!important;left:50%!important;transform:translate(-50%,-50%)!important;z-index:9999!important;max-width:95vw!important;max-height:90vh!important}';
    document.head.appendChild(style);
  }

  // =========================================================================
  // 4. LAZY SCRIPT LOADER
  // =========================================================================
  const scriptPromises = {};

  function loadScriptOnce(id, src, attrs) {
    if (scriptPromises[id]) return scriptPromises[id];

    const existing = document.getElementById(id);
    if (existing && existing.dataset.loaded === '1') {
      scriptPromises[id] = Promise.resolve();
      return scriptPromises[id];
    }

    scriptPromises[id] = new Promise((resolve, reject) => {
      const script = existing || document.createElement('script');
      script.id = id;
      script.src = src;
      script.async = true;
      script.defer = true;
      if (attrs) {
        Object.keys(attrs).forEach((k) => script.setAttribute(k, attrs[k]));
      }

      const timer = setTimeout(() => {
        delete scriptPromises[id];
        reject(new Error('Timed out loading cloud picker script. Please check your internet connection.'));
      }, CLOUD_CONFIG.scriptTimeoutMs);

      script.addEventListener('load', () => {
        clearTimeout(timer);
        script.dataset.loaded = '1';
        resolve();
      }, { once: true });

      script.addEventListener('error', () => {
        clearTimeout(timer);
        delete scriptPromises[id];
        reject(new Error('Could not load cloud picker script. Disable ad-blockers or check your connection.'));
      }, { once: true });

      if (!existing) {
        document.head.appendChild(script);
      }
    });

    return scriptPromises[id];
  }

  // =========================================================================
  // 5. BUTTON LOADING STATE & FILE INJECTION
  // =========================================================================
  function setButtonLoading(btn, isLoading, label) {
    if (!btn) return;
    if (isLoading) {
      if (!btn.dataset.origHtml) btn.dataset.origHtml = btn.innerHTML;
      btn.disabled = true;
      btn.style.opacity = '0.7';
      btn.style.cursor = 'wait';
      btn.innerHTML =
        '<i class="fa-solid fa-spinner fa-spin" aria-hidden="true"></i> ' +
        '<span>' + (label || 'Loading...') + '</span>';
    } else {
      if (btn.dataset.origHtml) {
        btn.innerHTML = btn.dataset.origHtml;
      }
      btn.disabled = false;
      btn.style.opacity = '';
      btn.style.cursor = '';
    }
  }

  function resolveTargetInput(btn) {
    const targetId = btn && btn.getAttribute('data-cloud-target');
    if (targetId) {
      const byId = document.getElementById(targetId);
      if (byId && byId.type === 'file') return byId;
    }
    // Fallback: look for closest upload container's file input
    const actionsEl = btn && btn.closest('[data-cloud-actions-for], .cloud-actions');
    if (actionsEl) {
      const forId = actionsEl.getAttribute('data-cloud-actions-for');
      if (forId) {
        const el = document.getElementById(forId);
        if (el && el.type === 'file') return el;
      }
      const parent = actionsEl.parentElement;
      if (parent) {
        const inp = parent.querySelector('input[type="file"]');
        if (inp) return inp;
      }
    }
    return document.querySelector('input[type="file"]');
  }

  function injectFilesIntoInput(input, files) {
    if (!input || !files || !files.length) return;
    const dt = new DataTransfer();
    const list = input.multiple ? files : [files[0]];
    list.forEach((f) => dt.items.add(f));
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function checkProtocolSupported(providerName) {
    if (window.location.protocol === 'file:') {
      showToast(
        providerName + ' requires https:// (or http://localhost). It will work once hosted online.',
        'error'
      );
      return false;
    }
    return true;
  }

  // =========================================================================
  // 6. GOOGLE DRIVE PICKER (GIS OAuth + Picker API v3)
  // =========================================================================
  let pickerApiLoaded = false;
  let tokenClient = null;
  let cachedAccessToken = null;
  let tokenExpiresAt = 0;

  async function ensureGoogleApisReady() {
    await Promise.all([
      loadScriptOnce('tpm-gapi-script', 'https://apis.google.com/js/api.js'),
      loadScriptOnce('tpm-gis-script', 'https://accounts.google.com/gsi/client')
    ]);

    if (!window.gapi || !window.google || !window.google.accounts || !window.google.accounts.oauth2) {
      throw new Error('Google Drive services failed to initialize.');
    }

    if (!pickerApiLoaded) {
      await new Promise((resolve, reject) => {
        window.gapi.load('picker', {
          callback: () => {
            pickerApiLoaded = true;
            resolve();
          },
          onerror: () => reject(new Error('Failed to load Google Picker library.')),
          timeout: CLOUD_CONFIG.scriptTimeoutMs,
          ontimeout: () => reject(new Error('Timed out loading Google Picker.'))
        });
      });
    }

    if (!tokenClient) {
      tokenClient = window.google.accounts.oauth2.initTokenClient({
        client_id: CLOUD_CONFIG.googleClientId,
        scope: CLOUD_CONFIG.googleScopes,
        callback: () => {}
      });
    }
  }

  function requestGoogleAccessToken(forcePrompt) {
    const now = Date.now();
    if (!forcePrompt && cachedAccessToken && now < tokenExpiresAt - 60000) {
      return Promise.resolve(cachedAccessToken);
    }

    return new Promise((resolve, reject) => {
      tokenClient.callback = (resp) => {
        if (resp && resp.error) {
          if (resp.error === 'popup_closed_by_user' || resp.error === 'access_denied') {
            reject(new Error('CANCELLED'));
          } else {
            reject(new Error('Google sign-in failed (' + resp.error + '). Please allow pop-ups and try again.'));
          }
          return;
        }
        if (!resp || !resp.access_token) {
          reject(new Error('No access token returned by Google.'));
          return;
        }
        cachedAccessToken = resp.access_token;
        const expiresInSec = Number(resp.expires_in) || 3500;
        tokenExpiresAt = Date.now() + expiresInSec * 1000;
        resolve(cachedAccessToken);
      };

      tokenClient.error_callback = (err) => {
        if (err && err.type === 'popup_closed') {
          reject(new Error('CANCELLED'));
        } else if (err && err.type === 'popup_failed_to_open') {
          reject(new Error('Pop-up blocked by browser. Please allow pop-ups for this site and try again.'));
        } else {
          reject(new Error('Google sign-in could not be completed.'));
        }
      };

      tokenClient.requestAccessToken({ prompt: forcePrompt ? 'consent' : '' });
    });
  }

  async function downloadGoogleDriveFile(doc, accessToken) {
    const nativeExport = GOOGLE_WORKSPACE_EXPORT[doc.mimeType];
    let url;
    let outName = doc.name || 'drive-file';
    let outMime = doc.mimeType || guessMimeFromName(outName);

    if (nativeExport) {
      url =
        'https://www.googleapis.com/drive/v3/files/' +
        encodeURIComponent(doc.id) +
        '/export?mimeType=' +
        encodeURIComponent(nativeExport.mime);
      outMime = nativeExport.mime;
      if (!outName.toLowerCase().endsWith(nativeExport.ext)) {
        outName += nativeExport.ext;
      }
    } else {
      url =
        'https://www.googleapis.com/drive/v3/files/' +
        encodeURIComponent(doc.id) +
        '?alt=media&supportsAllDrives=true';
    }

    const res = await fetch(url, {
      headers: { Authorization: 'Bearer ' + accessToken }
    });

    if (res.status === 401) {
      cachedAccessToken = null;
      tokenExpiresAt = 0;
      throw new Error('Google Drive session expired. Please click Google Drive again.');
    }

    if (!res.ok) {
      throw new Error('Could not download "' + outName + '" from Google Drive (HTTP ' + res.status + ').');
    }

    const blob = await res.blob();
    return new File([blob], outName, {
      type: blob.type || outMime,
      lastModified: Date.now()
    });
  }

  async function openGoogleDrive(btn) {
    ensurePickerStyles();
    if (!checkProtocolSupported('Google Drive')) return;
    const input = resolveTargetInput(btn);
    if (!input) {
      showToast('Upload input not found on this page.', 'error');
      return;
    }

    setButtonLoading(btn, true, 'Connecting...');
    try {
      await ensureGoogleApisReady();
      const accessToken = await requestGoogleAccessToken(false);

      const { mimes } = parseAcceptSpec(input.getAttribute('accept'));
      const appId = CLOUD_CONFIG.googleAppId || String(CLOUD_CONFIG.googleClientId).split('-')[0];

      const view = new window.google.picker.DocsView(window.google.picker.ViewId.DOCS);
      view.setIncludeFolders(true);
      if (mimes.length > 0) {
        view.setMimeTypes(mimes.join(','));
      }

      const builder = new window.google.picker.PickerBuilder()
        .setDeveloperKey(CLOUD_CONFIG.googleApiKey)
        .setAppId(appId)
        .setOAuthToken(accessToken)
        .setOrigin(window.location.protocol + '//' + window.location.host)
        .addView(view)
        .setCallback(async (data) => {
          if (!data) return;
          if (data.action === window.google.picker.Action.CANCEL) {
            setButtonLoading(btn, false);
            return;
          }
          if (data.action === window.google.picker.Action.PICKED) {
            const docs = Array.isArray(data.docs) ? data.docs : [];
            if (!docs.length) {
              setButtonLoading(btn, false);
              return;
            }
            setButtonLoading(btn, true, docs.length > 1 ? 'Importing files...' : 'Importing...');
            try {
              const targetDocs = input.multiple ? docs : [docs[0]];
              const downloaded = [];
              for (const doc of targetDocs) {
                downloaded.push(await downloadGoogleDriveFile(doc, accessToken));
              }
              injectFilesIntoInput(input, downloaded);
              showToast(
                downloaded.length === 1
                  ? 'Imported "' + downloaded[0].name + '" from Google Drive.'
                  : 'Imported ' + downloaded.length + ' files from Google Drive.',
                'success'
              );
            } catch (err) {
              showToast(err && err.message ? err.message : 'Google Drive import failed.', 'error');
            } finally {
              setButtonLoading(btn, false);
            }
          }
        });

      if (input.multiple) {
        builder.enableFeature(window.google.picker.Feature.MULTISELECT_ENABLED);
      }

      const picker = builder.build();
      // Restore button label while picker modal is open (callback handles download state)
      setButtonLoading(btn, false);
      picker.setVisible(true);
    } catch (err) {
      setButtonLoading(btn, false);
      if (err && err.message === 'CANCELLED') return;
      showToast(err && err.message ? err.message : 'Could not open Google Drive.', 'error');
    }
  }

  // =========================================================================
  // 7. DROPBOX CHOOSER (Drop-ins API v2)
  // =========================================================================
  async function ensureDropboxReady() {
    if (window.Dropbox && typeof window.Dropbox.choose === 'function') {
      return;
    }
    await loadScriptOnce('dropboxjs', 'https://www.dropbox.com/static/api/2/dropins.js', {
      'data-app-key': CLOUD_CONFIG.dropboxAppKey
    });
    if (!window.Dropbox || typeof window.Dropbox.choose !== 'function') {
      throw new Error('Dropbox Chooser failed to initialize.');
    }
  }

  async function openDropbox(btn) {
    if (!checkProtocolSupported('Dropbox')) return;
    const input = resolveTargetInput(btn);
    if (!input) {
      showToast('Upload input not found on this page.', 'error');
      return;
    }

    setButtonLoading(btn, true, 'Connecting...');
    try {
      await ensureDropboxReady();
      const { exts } = parseAcceptSpec(input.getAttribute('accept'));

      const options = {
        linkType: 'direct',
        multiselect: Boolean(input.multiple),
        success: async (files) => {
          if (!files || !files.length) {
            setButtonLoading(btn, false);
            return;
          }
          setButtonLoading(btn, true, files.length > 1 ? 'Importing files...' : 'Importing...');
          try {
            const targetFiles = input.multiple ? files : [files[0]];
            const downloaded = [];
            for (const f of targetFiles) {
              const res = await fetch(f.link);
              if (!res.ok) {
                throw new Error('Could not download "' + f.name + '" from Dropbox (HTTP ' + res.status + ').');
              }
              const blob = await res.blob();
              downloaded.push(
                new File([blob], f.name, {
                  type: blob.type || guessMimeFromName(f.name),
                  lastModified: Date.now()
                })
              );
            }
            injectFilesIntoInput(input, downloaded);
            showToast(
              downloaded.length === 1
                ? 'Imported "' + downloaded[0].name + '" from Dropbox.'
                : 'Imported ' + downloaded.length + ' files from Dropbox.',
              'success'
            );
          } catch (err) {
            showToast(err && err.message ? err.message : 'Dropbox import failed.', 'error');
          } finally {
            setButtonLoading(btn, false);
          }
        },
        cancel: () => {
          setButtonLoading(btn, false);
        }
      };

      if (exts.length > 0) {
        options.extensions = exts;
      }

      setButtonLoading(btn, false);
      window.Dropbox.choose(options);
    } catch (err) {
      setButtonLoading(btn, false);
      showToast(err && err.message ? err.message : 'Could not open Dropbox.', 'error');
    }
  }

  // =========================================================================
  // 8. GLOBAL EVENT DELEGATION & INITIALIZATION
  // =========================================================================
  function handleCloudClick(event) {
    const btn = event.target && event.target.closest('[data-cloud-provider]');
    if (!btn) return;
    event.preventDefault();
    event.stopPropagation();

    const provider = btn.getAttribute('data-cloud-provider');
    if (provider === 'gdrive') {
      openGoogleDrive(btn);
    } else if (provider === 'dropbox') {
      openDropbox(btn);
    }
  }

  function initCloudImport() {
    ensurePickerStyles();
    // Ensure any .cloud-actions container managed by us is visible
    document.querySelectorAll('.cloud-actions[data-cloud-actions-for]').forEach((el) => {
      el.classList.remove('hidden');
    });
  }

  document.addEventListener('click', handleCloudClick);
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initCloudImport);
  } else {
    initCloudImport();
  }

  window.CloudImport = {
    config: CLOUD_CONFIG,
    openGoogleDrive,
    openDropbox,
    parseAcceptSpec
  };
})();
