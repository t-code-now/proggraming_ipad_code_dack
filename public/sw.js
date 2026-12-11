/* PyCode service worker: offline cache + cross-origin isolation headers. */
const VERSION = "__VERSION__";
const PRECACHE = self.__PRECACHE__ || [];
const APP_CACHE = `pycode-app-${VERSION}`;
const PKG_CACHE = "pycode-packages-v1";
const SCOPE = new URL(self.registration.scope);

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(APP_CACHE);
      const urls = ["./", ...PRECACHE].map((p) => new URL(p, SCOPE).href);
      // add one by one so a single failure does not abort the whole install
      await Promise.all(urls.map((u) => cache.add(new Request(u, { cache: "reload" })).catch(() => {})));
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      for (const key of await caches.keys()) if (key.startsWith("pycode-app-") && key !== APP_CACHE) await caches.delete(key);
      await self.clients.claim();
    })(),
  );
});

function isolate(response) {
  if (!response || response.status === 0 || response.type === "opaque") return response;
  const headers = new Headers(response.headers);
  headers.set("Cross-Origin-Opener-Policy", "same-origin");
  headers.set("Cross-Origin-Embedder-Policy", "require-corp");
  headers.set("Cross-Origin-Resource-Policy", "cross-origin");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

async function cacheFirst(request, cacheName) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(request, { ignoreSearch: true });
  if (hit) return hit;
  const res = await fetch(request);
  if (res.ok) cache.put(request, res.clone());
  return res;
}

async function networkFirst(request, cacheName, timeoutMs = 2500) {
  const cache = await caches.open(cacheName);
  try {
    const res = await Promise.race([
      fetch(request),
      new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), timeoutMs)),
    ]);
    if (res.ok) cache.put(request, res.clone());
    return res;
  } catch (e) {
    const hit = (await cache.match(request, { ignoreSearch: true })) || (await caches.match(request, { ignoreSearch: true }));
    if (hit) return hit;
    throw e;
  }
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);

  if (url.origin === self.location.origin) {
    if (req.mode === "navigate") {
      event.respondWith(
        networkFirst(req, APP_CACHE)
          .catch(() => caches.match(new URL("./", SCOPE).href))
          .then(isolate),
      );
      return;
    }
    if (url.pathname.endsWith("/sw.js")) return;
    event.respondWith(
      (async () => {
        const cache = await caches.open(APP_CACHE);
        const hit = await cache.match(req, { ignoreSearch: true });
        if (hit) return isolate(hit);
        const res = await fetch(req);
        if (res.ok && url.pathname.startsWith(SCOPE.pathname)) cache.put(req, res.clone());
        return isolate(res);
      })(),
    );
    return;
  }

  // Pyodide packages (numpy, pandas, matplotlib…) — immutable, keep forever for offline use
  if (url.hostname === "cdn.jsdelivr.net" && url.pathname.startsWith("/pyodide/")) {
    event.respondWith(cacheFirst(req, PKG_CACHE));
    return;
  }
  // PyPI wheels installed with pip
  if (url.hostname === "files.pythonhosted.org") {
    event.respondWith(cacheFirst(req, PKG_CACHE));
    return;
  }
  if (url.hostname === "pypi.org") {
    event.respondWith(networkFirst(req, PKG_CACHE, 8000));
  }
});
