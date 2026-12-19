const APP_CACHE_PREFIX = 'belyegtar-';
const VERSION = '__APP_VERSION__';
const CACHE_NAME = `${APP_CACHE_PREFIX}${VERSION}`;
const APP_SHELL = [
  './',
  './index.html',
  './style.css',
  './app.js',
  './pwa-install.js',
  './catalog-sync-client.js',
  './catalog-db-constants.js',
  './catalog-sqlite-schema.js',
  './catalog-sqlite-export.js',
  './catalog-sqlite-export.worker.js',
  './stamp-validation.js',
  './image-similarity.js',
  './db.js',
  './dnd.js',
  './export.js',
  './zip-worker.js',
  './version.js',
  './manifest.json',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon.png'
];

function isValidAssetResponse(pathname, response) {
  if (!response) return false;
  if (response.type === 'opaque') return true;
  if (!response.ok) return false;

  const ct = String(response.headers.get('content-type') || '').toLowerCase();
  const lowerPath = String(pathname || '').toLowerCase();

  if (/\.(png|jpe?g|gif|webp|svg|ico)$/.test(lowerPath)) {
    return ct.startsWith('image/') && !ct.includes('text/html');
  }
  if (/\.(json|webmanifest)$/.test(lowerPath)) {
    return (ct.includes('json') || ct.includes('manifest')) && !ct.includes('text/html');
  }
  if (/\.(js|mjs)$/.test(lowerPath)) {
    return !ct.includes('text/html');
  }
  if (/\.css$/.test(lowerPath)) {
    return ct.includes('text/css') || !ct.includes('text/html');
  }
  return true;
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      Promise.allSettled(
        APP_SHELL.map(async (entry) => {
          const req = new Request(entry, { cache: 'reload' });
          const res = await fetch(req);
          const pathname = new URL(req.url).pathname;
          if (isValidAssetResponse(pathname, res)) {
            await cache.put(req, res);
          }
        })
      )
    )
  );
});

self.addEventListener('message', (event) => {
  if (!event.data) return;
  if (event.data === 'SKIP_WAITING' || event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  } else if (event.data.type === 'GET_VERSION' && event.ports && event.ports[0]) {
    event.ports[0].postMessage({ version: VERSION });
  }
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith(APP_CACHE_PREFIX) && key !== CACHE_NAME)
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);

  // Navigation requests: network-first with index.html fallback for offline reliability
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response && response.ok) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
          }
          return response;
        })
        .catch(() =>
          caches
            .match('./index.html', { cacheName: CACHE_NAME })
            .then((matched) => matched || caches.match('./', { cacheName: CACHE_NAME }))
        )
    );
    return;
  }

  // Same-origin assets & Google Fonts (no external JS/fflate CDN)
  const isSameOrigin = url.origin === self.location.origin;
  const isFontCdnAsset =
    url.hostname === 'fonts.googleapis.com' ||
    url.hostname === 'fonts.gstatic.com';

  if (!isSameOrigin && !isFontCdnAsset) return;

  // Never intercept or cache backend API proxy requests
  if (isSameOrigin && url.pathname.startsWith('/api/')) return;

  // Manifest and version metadata: network-first so updates reflect promptly while staying offline-capable
  if (isSameOrigin && (url.pathname.endsWith('/manifest.json') || url.pathname.endsWith('/version.js'))) {
    event.respondWith(
      fetch(request)
        .then((networkResponse) => {
          if (isValidAssetResponse(url.pathname, networkResponse)) {
            const copy = networkResponse.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
          }
          return networkResponse;
        })
        .catch(() => caches.match(request, { cacheName: CACHE_NAME }))
    );
    return;
  }

  // Other same-origin assets & Google Fonts: cache-first with validated background revalidation
  event.respondWith(
    caches.match(request, { cacheName: CACHE_NAME }).then((cached) => {
      const fetchPromise = fetch(request)
        .then((networkResponse) => {
          if (!isSameOrigin || isValidAssetResponse(url.pathname, networkResponse)) {
            if (networkResponse && (networkResponse.ok || networkResponse.type === 'opaque')) {
              const copy = networkResponse.clone();
              caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
            }
          }
          return networkResponse;
        })
        .catch(() => cached);

      return cached || fetchPromise;
    })
  );
});
