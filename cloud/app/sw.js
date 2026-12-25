// Rudder app service worker. The build (cloud/scripts/build-app.mjs) writes
// `BUILD` (this build's id) and `PRECACHE` (the shell, every hashed asset, the
// icons and the manifest) in front of this file, so each build is a new
// worker: it installs with its own cache and drops every earlier one.
//   - The shell (navigations): this build's own, saved with all its files, so
//     an open never waits for the network to draw. Another build's worker
//     replaces it. The network's shell otherwise, as it comes: it is never
//     saved apart from its files.
//   - /app/assets/: content-hashed and immutable, so from the cache.
//   - Other /app files (vendor bundles, icons): network first, cached copy
//     when offline.
// Never touches /api/ or sign-in.
const CACHE = `rudder-app-${BUILD}`;

// The files every open needs, saved before the rest: a page that is loading
// them from the network on a slow link then shares it with these alone.
const FIRST = /^\/app(\/assets\/app-[^/]+)?$/;

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    const save = (urls) => cache.addAll(urls.map((u) => new Request(u, { cache: "reload" })));
    await save(PRECACHE.filter((u) => FIRST.test(u)));
    await save(PRECACHE.filter((u) => !FIRST.test(u)));
    await self.skipWaiting();
  })());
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
const SHELL_BUILD = /<meta name="rudder-build" content="([0-9a-f]{16})">/;

// Put into the saved shell only, so it runs even when that build's app.js
// cannot. A new build's worker takes over once it has saved all its files: the
// page moves onto them, unless it is in use (app.js looks again when it comes
// back into view) or was itself reloaded, so an open reloads once at most.
// Asking for the served shell lets servedShell drop this one should that
// worker fail to install.
const FOLLOW_NEW_BUILD = `<script>if (performance.getEntriesByType("navigation")[0]?.type !== "reload") navigator.serviceWorker?.addEventListener("controllerchange", () => {
  if (navigator.userActivation?.hasBeenActive === false) location.reload();
}, { once: true });
fetch("/app", { cache: "no-cache", credentials: "same-origin" }).catch(() => {});</script>`;

async function savedShell() {
  const hit = await (await caches.open(CACHE)).match("/app");
  const html = await hit?.text();
  // A deploy during install can leave the next build's shell here, without its files.
  if (SHELL_BUILD.exec(html)?.[1] !== BUILD) return null;
  // These describe the body as it was served, before the script went in.
  const headers = new Headers(hit.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  return new Response(html.replace("<head>", () => `<head>${FOLLOW_NEW_BUILD}`), { headers });
}

// A page asking which build is served. Once it is another one, this worker's
// shell goes before the page hears of it, so a reload reaches the network.
async function servedShell(req) {
  const res = await fetch(req);
  const served = res.ok && SHELL_BUILD.exec(await res.clone().text());
  if (served && served[1] !== BUILD) await (await caches.open(CACHE)).delete("/app");
  return res;
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (!(url.pathname === "/app" || url.pathname.startsWith("/app/"))) return;
  if (url.pathname.startsWith("/app/assets/")) {
    // Another build's file is the browser's to fetch: WebKit cancels what a
    // worker is fetching when the next one replaces it.
    if (!PRECACHE.includes(url.pathname)) return;
    event.respondWith(caches.match(req).then((hit) => hit || fetch(req)));
    return;
  }

  if (req.mode === "navigate") {
    if (!NOT_SHELL.test(url.pathname)) event.respondWith(savedShell().then((saved) => saved || fetch(req)));
    return;
  }
  if (url.pathname === "/app") {
    event.respondWith(servedShell(req));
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
