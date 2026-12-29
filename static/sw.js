/**
 * PermTrack Enterprise — Lightweight App-Shell Service Worker
 *
 * Eliminates blank white cold-start waits on mobile when Fly.io wakes from standby:
 *  - Navigation ('/'): NetworkFirst with a fast 1.8s timeout -> falls back to cached
 *    app shell immediately while updating cache in the background.
 *  - Versioned static assets ('/static/*'): CacheFirst for instant 0ms loads.
 *  - API / WebSocket ('/api/*', '/ws/*'): Never cached here (handled by AppAPI).
 */
const CACHE_NAME = 'permtrack-shell-v20261229_01';
const APP_SHELL_URLS = [
  '/',
  '/static/manifest.json',
  '/static/css/style.css?v=20261229_01',
  '/static/js/state.js?v=20261229_01',
  '/static/js/utils.js?v=20261229_01',
  '/static/js/api.js?v=20261229_01',
  '/static/js/components.js?v=20261229_01',
  '/static/js/workspace-pulse.js?v=20261229_01',
  '/static/js/workspace-products.js?v=20261229_01',
  '/static/js/workspace-indents.js?v=20261229_01',
  '/static/js/workspace-parties.js?v=20261229_01',
  '/static/js/workspace-godown.js?v=20261229_01',
  '/static/js/workspace-trucks.js?v=20261229_01',
  '/static/js/exports.js?v=20261229_01',
  '/static/js/app.js?v=20261229_01'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL_URLS).catch(() => {}))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys
          .filter((k) => k.startsWith('permtrack-shell-') && k !== CACHE_NAME)
          .map((k) => caches.delete(k))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Never intercept API, healthz, WebSocket, or SW script requests
  if (
    url.pathname.startsWith('/api/') ||
    url.pathname.startsWith('/ws/') ||
    url.pathname === '/healthz' ||
    url.pathname === '/sw.js'
  ) {
    return;
  }

  // 1. HTML Navigation: NetworkFirst with fast 1.8s fallback to cached shell during Fly cold-wake
  if (req.mode === 'navigate' || url.pathname === '/') {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME);
      const cachedShell = await cache.match('/');
      const networkPromise = fetch(req).then((resp) => {
        if (resp && resp.ok) {
          cache.put('/', resp.clone()).catch(() => {});
        }
        return resp;
      });

      if (!cachedShell) {
        return networkPromise;
      }

      let timeoutId = null;
      const timeoutPromise = new Promise((resolve) => {
        timeoutId = setTimeout(() => resolve(null), 1800);
      });

      try {
        const fastNet = await Promise.race([
          networkPromise.catch(() => null),
          timeoutPromise
        ]);
        if (timeoutId) clearTimeout(timeoutId);
        if (fastNet && fastNet.ok) return fastNet;
        // Let background fetch keep updating cache even after returning cached shell
        event.waitUntil(networkPromise.catch(() => {}));
        return cachedShell;
      } catch (_) {
        if (timeoutId) clearTimeout(timeoutId);
        return cachedShell;
      }
    })());
    return;
  }

  // 2. Static Assets (/static/*): CacheFirst (versioned via ?v=...)
  if (url.pathname.startsWith('/static/')) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME);
      const cached = await cache.match(req);
      if (cached) return cached;
      try {
        const resp = await fetch(req);
        if (resp && resp.ok) {
          cache.put(req, resp.clone()).catch(() => {});
        }
        return resp;
      } catch (err) {
        throw err;
      }
    })());
  }
});
