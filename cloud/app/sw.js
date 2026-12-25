// Rudder app service worker. The build (cloud/scripts/build-app.mjs) writes
// `BUILD` (this build's id) and `PRECACHE` (the shell, every hashed asset, the
// icons and the manifest) in front of this file, so each build is a new
// worker: it installs with its own cache and drops every earlier one.
//   - The shell (navigations): this build's own, saved with all its files, so
//     an open never waits for the network to draw. That copy asks for the
//     served shell and reloads onto a different build. The network's shell
//     otherwise, as it comes: it is never saved apart from its files.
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
const SHELL_BUILD = /<meta name="rudder-build" content="([0-9a-f]{16})">/;

// Put into the saved shell only, so it runs even when that build's app.js
// cannot. The shell it reloads onto comes from the network without it: one
// reload at most. app.js may hold it for unsaved work.
const CHECK_SERVED_BUILD = `<script>fetch("/app", { cache: "no-cache", credentials: "same-origin" }).then((r) => r.ok ? r.text() : "").then((html) => {
  const served = ${SHELL_BUILD}.exec(html);
  if (served && served[1] !== "${BUILD}" && dispatchEvent(new Event("rudder-new-build", { cancelable: true }))) location.reload();
}).catch(() => {});</script>`;

async function savedShell() {
  const hit = await (await caches.open(CACHE)).match("/app");
  const html = await hit?.text();
  // A deploy during install can leave the next build's shell here, without its files.
  if (SHELL_BUILD.exec(html)?.[1] !== BUILD) return null;
  // These describe the body as it was served, before the script went in.
  const headers = new Headers(hit.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  return new Response(html.replace("<head>", () => `<head>${CHECK_SERVED_BUILD}`), { headers });
}

// A page asking which build is served. Once it is another one, the saved shell
// goes before the page hears of it, so its reload reaches the network.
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
