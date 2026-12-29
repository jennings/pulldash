// Replaced at build time with the real hashed asset URLs, so the app can boot
// with no network. Falls back to just the shell if the placeholder survives,
// e.g. when the source file is served directly.
const PRECACHE = self.__PULLDASH_PRECACHE__ ?? ["/"];
const CACHE = "pulldash-v2";

const precached = new Set(PRECACHE);

// Code-split chunks that are only reached through dynamic import() (Highlights
// themes and Shiki grammars/themes for the diff highlighter) are deliberately
// not precached - there are hundreds. They are hashed too, so they are cached
// on first use.
const LAZY_CHUNK = /^\/chunk-[^/]+\.js$/;

self.addEventListener("install", (e) => {
  e.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      // Individually, so one 404 cannot fail the whole install: the previous
      // list used addAll, and a single miss rejects the promise, leaving the
      // worker stuck in "installing" forever. "reload" bypasses the HTTP cache:
      // Pages serves index.html with max-age=600, so a plain add stored the
      // previous build's shell under the new worker.
      await Promise.all(
        PRECACHE.map((url) =>
          cache.add(new Request(url, { cache: "reload" })).catch(() => {})
        )
      );
      await self.skipWaiting();
    })()
  );
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    (async () => {
      // Drop the previous cache, which held no usable assets.
      for (const key of await caches.keys()) {
        if (key !== CACHE) await caches.delete(key);
      }
      await self.clients.claim();
    })()
  );
});

async function shell() {
  const cache = await caches.open(CACHE);
  return (
    (await cache.match("/")) ??
    new Response("<h1>Offline</h1>", {
      status: 503,
      headers: { "Content-Type": "text/html" },
    })
  );
}

// GitHub Pages has no SPA fallback: every client route (/:owner/:repo/pull/:n)
// is a 404. Answer those with the deployed shell from the network, so a deep
// link runs the current build; the cached shell is only for a dead network.
async function navigate(req) {
  try {
    const res = await fetch(req);
    if (res.ok) return res;
    const index = await fetch("/", { cache: "no-cache" });
    if (index.ok) {
      const cache = await caches.open(CACHE);
      await cache.put("/", index.clone());
      return index;
    }
    return res;
  } catch {
    return shell();
  }
}

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  if (!req.url.startsWith(self.location.origin)) return;

  if (req.mode === "navigate") {
    e.respondWith(navigate(req));
    return;
  }

  // Hashed assets never change under a given name, so serve them from the
  // cache and never touch the network. The old handler was network-first with
  // a cache fallback for every request, which meant a request that failed
  // because it was *absent* got an empty 503 body rather than a real asset.
  const path = new URL(req.url).pathname;
  if (precached.has(path) || LAZY_CHUNK.test(path)) {
    e.respondWith(
      caches.open(CACHE).then(async (cache) => {
        const hit = await cache.match(req);
        if (hit) return hit;
        const res = await fetch(req);
        // Never store HTML under a .js URL. A server that answers a missing
        // file with the SPA fallback returns 200 HTML there; caching it would
        // break that module until the cache name changes.
        const cacheable =
          res.ok &&
          (!path.endsWith(".js") ||
            res.headers.get("content-type")?.includes("javascript"));
        if (cacheable) cache.put(req, res.clone());
        return res;
      })
    );
  }
});
