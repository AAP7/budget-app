/* Budget service worker: cache-first app shell, same-origin only.
   Never touches other origins (api.github.com sync traffic goes straight to the network). */
const VERSION = 'budget-shell-v2';
const SHELL = ['./', './index.html', './manifest.webmanifest', './icon.svg', './icon-192.png', './icon-512.png', './icon-maskable-512.png', './apple-touch-icon.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // other origins: not ours, never cached

  if (req.mode === 'navigate') {
    // Serve the cached shell at once; refresh it in the background for next time.
    event.respondWith(
      caches.open(VERSION).then(async (cache) => {
        const cached = (await cache.match('./index.html')) || (await cache.match('./'));
        const fresh = fetch(req)
          .then((res) => {
            if (res.ok) cache.put('./index.html', res.clone());
            return res;
          })
          .catch(() => undefined);
        if (cached) {
          event.waitUntil(fresh);
          return cached;
        }
        return (await fresh) || new Response('Offline', { status: 503 });
      }),
    );
    return;
  }

  // Hashed build assets and static files: cache first, then network (and remember it).
  event.respondWith(
    caches.open(VERSION).then(async (cache) => {
      const cached = await cache.match(req);
      if (cached) return cached;
      const res = await fetch(req);
      if (res.ok && res.type === 'basic') cache.put(req, res.clone());
      return res;
    }),
  );
});
