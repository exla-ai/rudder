// Rudder app service worker. The build (cloud/scripts/build-app.mjs) writes
// `BUILD` (this build's id) and `PRECACHE` (the shell, every hashed asset, the
// icons and the manifest) in front of this file, so each build is a new
// worker: it installs with its own cache and drops every earlier one.
//   - The shell (navigations): from the cache, so an open never waits for the
//     network to draw. The page then reads the served shell (app.js bootCheck)
//     through this worker, which keeps it, and reloads onto a newer build
//     before it uses any fresh state: a deploy still shows on the next open.
//   - /app/assets/: content-hashed and immutable, so from the cache.
//   - Other /app files (vendor bundles, icons): network first, cached copy
//     when offline.
// Never touches /api/ or sign-in.
const CACHE = `rudder-app-${BUILD}`;

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((c) => c.addAll(PRECACHE.map((u) => new Request(u, { cache: "reload" }))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

// Pages under /app that Cloud answers itself, and files opened by address: not the shell.
const NOT_SHELL = /^\/app\/(login|native-done|signin-error|vendor\/|[^/]*\.[^/]+$)/;
const cachedShell = async () => (await caches.open(CACHE)).match("/app");

// Keeps the served shell before the page hears of it, so a page that reloads
// onto it gets it. When it cannot be stored the old one goes: the next open
// then asks the network, instead of finding the same newer build forever.
async function fetchShell(req) {
  const res = await fetch(req);
  if (res.ok && res.type === "basic" && /<meta name="rudder-build"/.test(await res.clone().text())) {
    const cache = await caches.open(CACHE);
    await cache.put("/app", res.clone()).catch(() => cache.delete("/app"));
  }
  return res;
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (!(url.pathname === "/app" || url.pathname.startsWith("/app/"))) return;
  if (url.pathname.startsWith("/app/assets/")) {
    event.respondWith(caches.match(req).then((hit) => hit || fetch(req)));
    return;
  }

  if (req.mode === "navigate") {
    if (NOT_SHELL.test(url.pathname)) return;
    event.respondWith(cachedShell().then((hit) => hit || fetchShell(req)));
    return;
  }
  if (url.pathname === "/app") {
    event.respondWith(fetchShell(req).catch(async (err) => {
      const hit = await cachedShell();
      if (hit) return hit;
      throw err;
    }));
    return;
  }

  event.respondWith((async () => {
    try {
      const res = await fetch(req);
      if (res.ok && res.type === "basic") {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(req, copy));
      }
      return res;
    } catch (err) {
      const hit = await caches.match(req);
      if (hit) return hit;
      throw err;
    }
  })());
});
