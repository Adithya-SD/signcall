/* eslint-env serviceworker */
/**
 * GestureOS service worker.
 *
 * One job: make the nurse station installable, and keep it opening to a
 * working screen when the network wobbles. A phone that drops off the ward
 * wifi for a moment should not show a browser error page — it should show the
 * station, which then reconnects itself.
 *
 * There is deliberately no push handling here. Alerts arrive over the ward
 * link (USB, Wi-Fi and internet roads) held open by the page, and on Android
 * by the app's foreground service. A push service would mean a round trip
 * through Google, which is exactly what this design avoids.
 */

const VERSION = 'gestureos-v6';

const SHELL = [
  '/',
  '/index.html',
  '/nurse.html',
  '/css/tokens.css',
  '/css/ward.css',
  '/js/pages/nurse.js',
  '/js/core/link.js',
  '/js/core/ward.js',
  '/js/core/seal.js',
  '/js/core/roads/hub.js',
  '/js/core/roads/peer.js',
  '/js/core/vocabulary.js',
  '/js/core/ui.js',
  '/vendor/net.js',
  '/icons/app.svg',
  '/icons/maskable.svg',
  '/icons/icon-192.png',
  '/manifest.webmanifest',
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(VERSION);
    // Individually, so one 404 during development cannot block the install.
    await Promise.allSettled(SHELL.map((url) => cache.add(url)));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter((n) => n !== VERSION).map((n) => caches.delete(n)));
    await self.clients.claim();
  })());
});

/**
 * Network-first, so a deployed fix is picked up straight away and the cache is
 * only ever a fallback for when the network is not there. API calls and camera
 * frames are never cached: stale data here would be worse than none.
 */
self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/bridge') || url.pathname.startsWith('/link')) return;

  event.respondWith((async () => {
    try {
      const fresh = await fetch(request);
      if (fresh.ok) {
        const cache = await caches.open(VERSION);
        cache.put(request, fresh.clone());
      }
      return fresh;
    } catch {
      const cached = await caches.match(request, { ignoreSearch: true });
      if (cached) return cached;
      if (request.mode === 'navigate') {
        const shell = await caches.match('/nurse.html');
        if (shell) return shell;
      }
      throw new Error('offline and not cached');
    }
  })());
});

/** Focus the station rather than opening a second copy of it. */
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of clients) {
      if (client.url.includes('/nurse.html') && 'focus' in client) return client.focus();
    }
    return self.clients.openWindow('/nurse.html');
  })());
});
