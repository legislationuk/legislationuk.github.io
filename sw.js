const CACHE_NAME = 'grouped-pages-v8';
const OFFLINE_PAGE = './offline.html';

// Shared pages and assets (attempted on install, topped up on navigation if missed)
const GLOBAL_ASSETS = [
];

// Group-specific pages and assets
const PAGE_GROUPS = {
  conversion: [
    './explanatory.htm',
    './legislation.htm',
  ],
};

// Normalises URLs by stripping query strings, .html, index.html, and trailing slashes
function normalizeUrl(urlString) {
  const url = new URL(urlString, self.registration.scope);
  let path = url.pathname
    .replace(/\/index\.html?$/, '/')
    .replace(/\.html?$/, '');
  if (path.length > 1 && path.endsWith('/')) {
    path = path.slice(0, -1);
  }
  return url.origin + path;
}

// Strips the 'redirected' flag from responses so browsers allow them for offline navigation
async function cleanResponse(response) {
  if (!response.redirected) return response;
  const body = await response.blob();
  return new Response(body, {
    headers: response.headers,
    status: response.status,
    statusText: response.statusText
  });
}

// Caches any missing files from the given list without re-downloading existing ones
async function cacheUrls(relPaths) {
  const cache = await caches.open(CACHE_NAME);
  const uniquePaths = [...new Set(relPaths)];

  await Promise.allSettled(
    uniquePaths.map(async (relPath) => {
      const fullUrl = new URL(relPath, self.registration.scope).href;
      const alreadyCached = await cache.match(fullUrl, { ignoreSearch: true });

      if (!alreadyCached) {
        const response = await fetch(fullUrl);
        if (response.ok) {
          const safeResponse = await cleanResponse(response);
          await cache.put(fullUrl, safeResponse);
        }
      }
    })
  );
}

// Finds the matching group and ensures offline fallback, globals, and group files are cached
async function cacheGroupForUrl(targetUrl) {
  const normalizedTarget = normalizeUrl(targetUrl);

  for (const groupUrls of Object.values(PAGE_GROUPS)) {
    const isMatch = groupUrls.some((relPath) => normalizeUrl(relPath) === normalizedTarget);

    if (isMatch) {
      await cacheUrls([OFFLINE_PAGE, ...GLOBAL_ASSETS, ...groupUrls]);
      break;
    }
  }
}

// Best-effort pre-cache of fallback and global assets on install
self.addEventListener('install', (event) => {
  event.waitUntil(
    cacheUrls([OFFLINE_PAGE, ...GLOBAL_ASSETS]).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.map((key) => (key !== CACHE_NAME ? caches.delete(key) : null))))
      .then(() => self.clients.claim())
      .then(() => self.clients.matchAll({ type: 'window', includeUncontrolled: true }))
      .then((clients) => {
        return Promise.all(clients.map((client) => cacheGroupForUrl(client.url)));
      })
  );
});

// Backup trigger: ensures first-visit caching even if clients.matchAll() fires early
self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'CACHE_GROUP') {
    event.waitUntil(cacheGroupForUrl(event.data.url));
  }
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  if (!event.request.url.startsWith('http')) return;

  if (event.request.mode === 'navigate') {
    event.waitUntil(cacheGroupForUrl(event.request.url));
  }

  event.respondWith(
    fetch(event.request)
      .then((networkResponse) => {
        if (networkResponse && networkResponse.status === 200 && networkResponse.type === 'basic') {
          const responseToCache = networkResponse.clone();
          event.waitUntil(
            cleanResponse(responseToCache).then((safeResponse) =>
              caches.open(CACHE_NAME).then((cache) => cache.put(event.request, safeResponse))
            )
          );
        }
        return networkResponse;
      })
      .catch(async () => {
        const cached = await caches.match(event.request, { ignoreSearch: true });
        if (cached) return cached;

        if (event.request.mode === 'navigate') {
          const normalizedReq = normalizeUrl(event.request.url);
          const cache = await caches.open(CACHE_NAME);
          const keys = await cache.keys();

          // 1. Try matching clean URL (/page-a1) to cached /page-a1.html
          for (const key of keys) {
            if (normalizeUrl(key.url) === normalizedReq) {
              return cache.match(key);
            }
          }

          // 2. Serve custom offline page if cached
          const offlineUrl = new URL(OFFLINE_PAGE, self.registration.scope).href;
          const offlineFallback = await cache.match(offlineUrl);
          if (offlineFallback) return offlineFallback;

          // 3. Last-resort minimal HTML response if offline.html itself failed to cache
          return new Response('<h1>You are offline</h1><p>This page is not cached yet.</p>', {
            status: 503,
            headers: { 'Content-Type': 'text/html' }
          });
        }
      })
  );
});
