// WICHTIG: Bei JEDEM Deploy (Änderung an HTML/CSS/JS/JSON) hochzählen.
// Nur eine geänderte sw.js löst auf den Geräten ein sauberes, atomares Update aus.
const CACHE_VERSION = 'v5';
const CACHE_NAME = `einkaufsplaner-${CACHE_VERSION}`;
const APP_SHELL = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './master-list.json',
  './manifest.json',
  './icons/icon.svg',
  './icons/apple-touch-icon.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      // cache: 'reload' umgeht den HTTP-Cache (GitHub Pages: max-age=600),
      // damit wirklich die frisch deployten Dateien vorgeladen werden.
      .then((cache) => cache.addAll(APP_SHELL.map((url) => new Request(url, { cache: 'reload' }))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys
          .filter((k) => k.startsWith('einkaufsplaner-') && k !== CACHE_NAME)
          .map((k) => caches.delete(k))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  // Nur eigene Dateien behandeln; Apps Script (script.google.com / googleusercontent.com)
  // und alle anderen Hosts gehen unverändert ans Netz.
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  const isNavigation = req.mode === 'navigate';

  // Stale-while-revalidate: sofort aus dem Cache (offline-tauglich im Supermarkt),
  // im Hintergrund aktualisieren. Saubere Versionssprünge kommen über CACHE_VERSION.
  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    const cached =
      (await cache.match(req, { ignoreSearch: isNavigation })) ||
      (isNavigation ? await cache.match('./index.html') : undefined);

    const network = fetch(req).then((res) => {
      if (res && res.ok && res.type === 'basic') {
        cache.put(req, res.clone());
      }
      return res;
    });

    if (cached) {
      event.waitUntil(network.catch(() => {}));
      return cached;
    }
    try {
      return await network;
    } catch (err) {
      return Response.error();
    }
  })());
});
