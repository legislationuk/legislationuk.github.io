const CACHE_NAME = 'grouped-pages-v11';
const OFFLINE_PAGE = './offline.html';
const MAX_CACHED_GROUPS = 256;

// Internal cache metadata keys (blocked from direct HTTP/fetch access)
const META_ORDER_KEY = './__sw-group-order__';
const META_MANIFEST_KEY = './__sw-groups-manifest__';

// Shared pages and assets (never evicted by group limits)
const GLOBAL_ASSETS = [
];

// Group-specific pages and assets
const PAGE_GROUPS = {
  "Conversion Practices": [
    './explanatory.htm',
    './legislation.htm',
  ],
  "BBC": [
    './bbc/index.html',
    './bbc/bbc.json',
  ],
};

// Normalises URLs by stripping query strings, .html/.htm, index.html/index.htm, and trailing slashes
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

// Checks whether a URL is strictly inside this Service Worker's origin and scope
function isWithinScope(urlString) {
  try {
    const target = new URL(urlString, self.registration.scope);
    const scope = new URL(self.registration.scope);
    return (
      (target.protocol === 'https:' || target.protocol === 'http:') &&
      target.origin === scope.origin &&
      target.pathname.startsWith(scope.pathname)
    );
  } catch {
    return false;
  }
}

// Checks if a URL points to an internal Service Worker metadata record
function isInternalMetaUrl(urlString) {
  try {
    const pathname = new URL(urlString, self.registration.scope).pathname;
    return pathname.endsWith('/__sw-group-order__') || pathname.endsWith('/__sw-groups-manifest__');
  } catch {
    return true;
  }
}

// Strips the 'redirected' flag and copies safe headers so browsers allow offline navigation
async function cleanResponse(response) {
  if (!response.redirected) return response;
  const body = await response.blob();
  const safeHeaders = new Headers(response.headers);
  return new Response(body, {
    headers: safeHeaders,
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
      if (!isWithinScope(relPath) || isInternalMetaUrl(relPath)) return;

      const fullUrl = new URL(relPath, self.registration.scope).href;
      const alreadyCached = await cache.match(fullUrl, { ignoreSearch: true });

      if (!alreadyCached) {
        const response = await fetch(fullUrl, {
          mode: 'same-origin',
          credentials: 'same-origin'
        });

        if (response.status === 200 && response.type === 'basic') {
          const safeResponse = await cleanResponse(response);
          await cache.put(fullUrl, safeResponse);
        }
      }
    })
  );
}

// Writes a read-only manifest of group definitions for offline.html and 404.html
async function saveGroupsManifest() {
  const cache = await caches.open(CACHE_NAME);
  const manifestUrl = new URL(META_MANIFEST_KEY, self.registration.scope).href;

  const manifest = Object.create(null);
  for (const [groupName, urls] of Object.entries(PAGE_GROUPS)) {
    if (Object.hasOwn(PAGE_GROUPS, groupName) && Array.isArray(urls)) {
      manifest[groupName] = urls.map((relPath) => normalizeUrl(relPath));
    }
  }

  await cache.put(
    manifestUrl,
    new Response(JSON.stringify(manifest), {
      headers: { 'Content-Type': 'application/json; charset=utf-8' }
    })
  );
}

// Tracks group visit order inside the cache and deletes the oldest groups over MAX_CACHED_GROUPS
async function enforceGroupLimit(activeGroupName) {
  if (!Object.hasOwn(PAGE_GROUPS, activeGroupName)) return;

  const cache = await caches.open(CACHE_NAME);
  const metaUrl = new URL(META_ORDER_KEY, self.registration.scope).href;

  let recentGroups = [];
  const metaResponse = await cache.match(metaUrl);
  if (metaResponse) {
    try {
      const parsed = await metaResponse.json();
      if (Array.isArray(parsed)) {
        recentGroups = parsed.filter(
          (name) => typeof name === 'string' && Object.hasOwn(PAGE_GROUPS, name)
        );
      }
    } catch {
      recentGroups = [];
    }
  }

  recentGroups = recentGroups.filter((name) => name !== activeGroupName);
  recentGroups.push(activeGroupName);

  while (recentGroups.length > MAX_CACHED_GROUPS) {
    const evictedGroup = recentGroups.shift();
    if (!Object.hasOwn(PAGE_GROUPS, evictedGroup)) continue;

    const filesToKeep = new Set(
      [
        OFFLINE_PAGE,
        ...GLOBAL_ASSETS,
        ...recentGroups.flatMap((name) => (Object.hasOwn(PAGE_GROUPS, name) ? PAGE_GROUPS[name] : []))
      ].map((relPath) => normalizeUrl(relPath))
    );

    const evictedFiles = PAGE_GROUPS[evictedGroup] || [];
    for (const relPath of evictedFiles) {
      if (!filesToKeep.has(normalizeUrl(relPath))) {
        const fullUrl = new URL(relPath, self.registration.scope).href;
        await cache.delete(fullUrl, { ignoreSearch: true });
      }
    }
  }

  await cache.put(
    metaUrl,
    new Response(JSON.stringify(recentGroups), {
      headers: { 'Content-Type': 'application/json; charset=utf-8' }
    })
  );
}

// Finds the matching group, caches its files + globals, and enforces the group limit
async function cacheGroupForUrl(targetUrl) {
  if (!isWithinScope(targetUrl)) return;
  const normalizedTarget = normalizeUrl(targetUrl);

  for (const [groupName, groupUrls] of Object.entries(PAGE_GROUPS)) {
    if (!Object.hasOwn(PAGE_GROUPS, groupName)) continue;

    const isMatch = groupUrls.some((relPath) => normalizeUrl(relPath) === normalizedTarget);

    if (isMatch) {
      await cacheUrls([OFFLINE_PAGE, ...GLOBAL_ASSETS, ...groupUrls]);
      await enforceGroupLimit(groupName);
      break;
    }
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    cacheUrls([OFFLINE_PAGE, ...GLOBAL_ASSETS]).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.map((key) => (key !== CACHE_NAME ? caches.delete(key) : null))))
      .then(() => saveGroupsManifest())
      .then(() => self.clients.claim())
      .then(() => self.clients.matchAll({ type: 'window', includeUncontrolled: true }))
      .then((clients) => {
        return Promise.all(clients.map((client) => cacheGroupForUrl(client.url)));
      })
  );
});

// Validate sender origin and payload before accepting postMessage triggers
self.addEventListener('message', (event) => {
  if (!event.source || !isWithinScope(event.source.url)) return;
  if (
    event.data &&
    event.data.type === 'CACHE_GROUP' &&
    typeof event.data.url === 'string' &&
    isWithinScope(event.data.url)
  ) {
    event.waitUntil(cacheGroupForUrl(event.data.url));
  }
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;

  // Block external fetch requests to internal cache metadata endpoints
  if (isInternalMetaUrl(event.request.url)) {
    event.respondWith(new Response('Not Found', { status: 404 }));
    return;
  }

  // Only handle requests within this Service Worker's origin and scope
  if (!isWithinScope(event.request.url)) return;

  if (event.request.mode === 'navigate') {
    event.waitUntil(cacheGroupForUrl(event.request.url));
  }

  event.respondWith(
    fetch(event.request)
      .then((networkResponse) => {
        // Cache only full 200 OK same-origin responses, stripping query strings to prevent cache poisoning
        if (networkResponse && networkResponse.status === 200 && networkResponse.type === 'basic') {
          const responseToCache = networkResponse.clone();
          const cleanCacheUrl = new URL(event.request.url);
          cleanCacheUrl.search = '';

          event.waitUntil(
            cleanResponse(responseToCache).then((safeResponse) =>
              caches.open(CACHE_NAME).then((cache) => cache.put(cleanCacheUrl.href, safeResponse))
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

          // 1. Try matching clean URL (/explanatory) to cached /explanatory.htm
          for (const key of keys) {
            if (!isInternalMetaUrl(key.url) && normalizeUrl(key.url) === normalizedReq) {
              return cache.match(key);
            }
          }

          // 2. Serve custom offline page if cached
          const offlineUrl = new URL(OFFLINE_PAGE, self.registration.scope).href;
          const offlineFallback = await cache.match(offlineUrl);
          if (offlineFallback) return offlineFallback;

          // 3. Last-resort inline HTML fallback
          return new Response('<h1>You are offline</h1><p>This page is not cached yet.</p>', {
            status: 503,
            headers: { 'Content-Type': 'text/html; charset=utf-8' }
          });
        }
      })
  );
});
