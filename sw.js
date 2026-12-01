/**
 * The PDF Mechanic — Service Worker (v6)
 * ======================================
 * - Bumps cache to `pdf-mechanic-v6` and automatically purges `v5` & older caches.
 * - Uses resilient pre-caching (Promise.allSettled) so one hiccup never bricks SW install.
 * - Network-First for HTML pages (users always get fresh updates immediately when online,
 *   with seamless offline fallback).
 * - Stale-While-Revalidate for same-origin CSS/JS/Python engines & icons.
 * - Strictly bypasses Google Drive / Dropbox / OAuth / analytics requests so cloud imports
 *   and auth flows are never interfered with.
 */

const CACHE_NAME = 'pdf-mechanic-v6';

const CORE_ASSETS = [
  './',
  './index.html',
  './common.css',
  './tool.css',
  './common.js',
  './cloud-import.js',
  './site.webmanifest',
  './favicon.svg',
  './favicon-48x48.png',
  './favicon-32x32.png',
  './favicon-16x16.png',
  './android-icon-192.png',
  './android-icon-512.png',
  './apple-touch-icon.png'
];

// Never intercept OAuth, Cloud Pickers, Drive/Dropbox file downloads, or analytics
const BYPASS_HOSTS = [
  'googleapis.com',
  'accounts.google.com',
  'apis.google.com',
  'googleusercontent.com',
  'dropbox.com',
  'dropboxusercontent.com',
  'googletagmanager.com',
  'google-analytics.com'
];

// Static library CDNs safe to cache dynamically on use
const CACHEABLE_CDN_HOSTS = [
  'cdnjs.cloudflare.com',
  'cdn.jsdelivr.net',
  'unpkg.com',
  'fonts.googleapis.com',
  'fonts.gstatic.com',
  'cdn.tailwindcss.com'
];

function matchesHost(hostname, list) {
  return list.some((h) => hostname === h || hostname.endsWith('.' + h));
}

// Install: resiliently pre-cache core shell & immediately activate
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      Promise.allSettled(
        CORE_ASSETS.map((url) =>
          cache.add(new Request(url, { cache: 'reload' })).catch(() => null)
        )
      )
    )
  );
  self.skipWaiting();
});

// Activate: remove old caches (v5 and earlier) and take control of open tabs
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((cacheNames) =>
        Promise.all(
          cacheNames.map((name) => (name !== CACHE_NAME ? caches.delete(name) : null))
        )
      )
      .then(() => self.clients.claim())
  );
});

// Fetch: smart routing per resource type
self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  let url;
  try {
    url = new URL(req.url);
  } catch {
    return;
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;

  // Never intercept Cloud Import / OAuth / Analytics traffic
  if (matchesHost(url.hostname, BYPASS_HOSTS)) return;

  const isSameOrigin = url.origin === self.location.origin;

  // 1. HTML / Navigation requests: Network-First with cache fallback
  if (req.mode === 'navigate' || (isSameOrigin && req.destination === 'document')) {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res && res.ok && res.type === 'basic') {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
          }
          return res;
        })
        .catch(() =>
          caches.match(req).then((cached) => cached || caches.match('./index.html'))
        )
    );
    return;
  }

  // 2. Same-origin static assets (CSS, JS, PY, icons, manifest): Stale-While-Revalidate
  if (isSameOrigin) {
    event.respondWith(
      caches.match(req).then((cached) => {
        const networkFetch = fetch(req)
          .then((res) => {
            if (res && res.ok && res.type === 'basic') {
              const copy = res.clone();
              caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
            }
            return res;
          })
          .catch(() => cached);

        return cached || networkFetch;
      })
    );
    return;
  }

  // 3. Trusted static CDNs: Cache-First with network fallback
  if (matchesHost(url.hostname, CACHEABLE_CDN_HOSTS)) {
    event.respondWith(
      caches.match(req).then((cached) => {
        if (cached) return cached;
        return fetch(req).then((res) => {
          if (res && (res.ok || res.type === 'opaque')) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
          }
          return res;
        });
      })
    );
  }
});