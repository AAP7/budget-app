/* Budget service worker: offline app shell, same-origin only.
   Never touches other origins (api.github.com sync traffic goes straight to the network).
   The page (index.html) is network-first, so a fixed or rolled-back release reaches every device
   on its next launch instead of the one after; the cached copy is only used when offline. */
const VERSION = 'budget-shell-v3';
const SHELL = ['./', './manifest.webmanifest', './icon.svg', './icon-192.png', './icon-512.png', './icon-maskable-512.png', './apple-touch-icon.png'];
const SCOPE = new URL('./', self.location.href);
const NAV_TIMEOUT_MS = 4000;

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      // Only our own caches: other apps on the same github.io origin keep theirs.
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('budget-shell-') && k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

/** Only a real HTML page from our own origin may become the cached app shell. */
function isShell(res) {
  return res && res.ok && res.type === 'basic' && !res.redirected && (res.headers.get('content-type') || '').startsWith('text/html');
}

function withTimeout(p, ms) {
  return Promise.race([p, new Promise((resolve) => setTimeout(() => resolve(undefined), ms))]);
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // other origins: not ours, never cached
  if (!url.pathname.startsWith(SCOPE.pathname)) return; // other apps on this origin: not ours

  if (req.mode === 'navigate') {
    // The app has one page. Any navigation inside the scope gets it (never some other file).
    event.respondWith(
      caches.open(VERSION).then(async (cache) => {
        const fresh = fetch(SCOPE.href, { cache: 'no-cache', credentials: 'omit' })
          .then((res) => {
            if (isShell(res)) {
              cache.put('./', res.clone());
              return res;
            }
            return undefined;
          })
          .catch(() => undefined);
        const res = await withTimeout(fresh, NAV_TIMEOUT_MS);
        if (res) return res;
        const cached = await cache.match('./');
        if (cached) {
          event.waitUntil(fresh);
          return cached;
        }
        return (await fresh) || new Response('Offline', { status: 503, headers: { 'content-type': 'text/plain' } });
      }),
    );
    return;
  }

  // Hashed build assets and static files: cache first, then network (and remember it).
  event.respondWith(
    caches.open(VERSION).then(async (cache) => {
      const cached = await cache.match(req, { ignoreSearch: false });
      if (cached) return cached;
      const res = await fetch(req);
      if (res.ok && res.type === 'basic' && !url.search) cache.put(req, res.clone());
      return res;
    }),
  );
});
