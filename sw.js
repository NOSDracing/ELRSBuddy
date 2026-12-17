// sw.js — offline support. Lives at the root so its scope covers the whole app.
// Bump VERSION when you deploy changes so installed copies update.
const VERSION = 'elrsbuddy-v0.1.0';
const SHELL = [
  './',
  'index.html',
  'src/css/style.css',
  'src/js/app.js',
  'src/js/serial.js',
  'src/js/mavlink.js',
  'src/js/ardupilot.js',
  'src/js/betaflight.js',
  'src/js/journal.js',
  'src/js/rx.js',
  'src/js/elrs.js',
  'src/js/espflash.js',
  'src/js/xmodem.js',
  'src/js/firmware.js',
  'src/js/md5.js',
  'src/vendor/esptool-js/esptool.mjs',
  'src/manifest.webmanifest',
  'src/icons/icon-192.png',
  'src/icons/icon-512.png',
  'src/icons/icon-maskable-512.png',
  'src/fonts/michroma-latin-400-normal.woff2',
  'src/fonts/jost-latin-400-normal.woff2',
  'src/fonts/jost-latin-500-normal.woff2',
  'src/fonts/jost-latin-600-normal.woff2',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('elrsbuddy-') && k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// App shell: cache first, refresh in the background.
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;
  e.respondWith(
    caches.match(req, { ignoreSearch: true }).then((cached) => {
      const net = fetch(req).then((res) => {
        if (res.ok) { const copy = res.clone(); caches.open(VERSION).then((c) => c.put(req, copy)); }
        return res;
      }).catch(() => cached);
      return cached || net;
    })
  );
});
