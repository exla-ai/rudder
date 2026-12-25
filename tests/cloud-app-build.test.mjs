// The web app's build (cloud/scripts/build-app.mjs): the shell names only
// files the build made, an open fetches one script and one stylesheet, and
// the service worker precaches everything the shell can load.
import { test as nodeTest } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const cloud = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "cloud");
const installed = fs.existsSync(path.join(cloud, "node_modules", "esbuild"));
const test = installed ? nodeTest : (name, fn) => nodeTest(name, { skip: "cloud dependencies not installed (npm --prefix cloud ci)" }, fn);

test("the shell loads one hashed script and stylesheet, and the worker precaches the build", async () => {
  const { buildShell } = await import(path.join(cloud, "scripts", "build-app.mjs"));
  const files = await buildShell();
  const shell = files.get("index.html").toString();

  const refs = [...shell.matchAll(/(?:href|src)="(\/app\/[^"]+)"/g)].map((m) => m[1]);
  for (const ref of refs) assert.ok(files.has(ref.slice("/app/".length)), `${ref} is in the build`);
  const scripts = refs.filter((ref) => ref.endsWith(".js"));
  const styles = refs.filter((ref) => ref.endsWith(".css"));
  // Lazy app modules (home-update.js) are bundled in: no shared chunk to preload.
  assert.equal(scripts.length, 1, `one script, got ${scripts}`);
  assert.equal(styles.length, 1, `one stylesheet, got ${styles}`);
  assert.match(scripts[0], /^\/app\/assets\/app-[A-Z0-9]+\.js$/);
  assert.doesNotMatch(shell, /theme\.js|modulepreload|<!--/);
  assert.match(shell, /window\.RudderTheme/, "theme.js is inline");

  // A script that did not load reloads the page once, not in a loop.
  const retry = /<script type="module"[^>]* onerror="([^"]+)"/.exec(shell)[1];
  const kept = new Map();
  let reloads = 0;
  for (let i = 0; i < 3; i += 1) {
    vm.runInNewContext(`(function () { ${retry} }).call(script)`, {
      script: { src: scripts[0] },
      sessionStorage: { getItem: (key) => kept.get(key) ?? null, setItem: (key, value) => kept.set(key, value) },
      location: { reload: () => { reloads += 1; } },
    });
  }
  assert.equal(reloads, 1);

  // Only the vendored libraries load lazily, and nothing comes from a CDN.
  const chunks = [...files.keys()].filter((name) => /^assets\/.*\.js$/.test(name)).map((name) => name.replace(/-[A-Z0-9]+\.js$/, ""));
  assert.deepEqual(chunks.sort(), ["assets/app", "assets/highlight.min", "assets/katex", "assets/marked.esm", "assets/purify.es"]);
  const entry = files.get(scripts[0].slice("/app/".length)).toString();
  assert.doesNotMatch(entry, /cdn\.jsdelivr|import\("\/app\/home-update\.js"\)/);
  assert.match(entry, /"\/app\/home-update\.js"\]=\{/);

  const sw = files.get("sw.js").toString();
  const precache = JSON.parse(/^const PRECACHE = (.+);$/m.exec(sw)[1]);
  const assets = [...files.keys()].filter((name) => name.startsWith("assets/") && !name.endsWith(".map"));
  assert.deepEqual(precache.filter((u) => u.startsWith("/app/assets/")).sort(), assets.map((name) => `/app/${name}`).sort());
  assert.ok(precache.includes("/app"));
  assert.match(sw, /^const BUILD = "[0-9a-f]{16}";$/m);

  // An open page compares this id with the served shell's (build-check.js).
  const { shellBuild } = await import(path.join(cloud, "app", "build-check.js"));
  assert.equal(shellBuild(shell), /^const BUILD = "([0-9a-f]{16})";$/m.exec(sw)[1], "the shell names the build");
  assert.match(shell, /^<!doctype html>\n<html lang="en">\n<head>\n  <meta charset="utf-8">\n  <meta name="rudder-build"/);
});

// The saved shell must leave a release whose app.js cannot run, without a loop.
test("the saved shell reloads once onto another build, by itself", async () => {
  const { buildShell } = await import(path.join(cloud, "scripts", "build-app.mjs"));
  const files = await buildShell();
  const shell = files.get("index.html").toString();
  const next = shell.replace(/(name="rudder-build" content=")[0-9a-f]{16}/, "$1fedcba9876543210");
  let served = shell;
  const kept = new Map([["/app", shell]]);
  const cache = { match: async (key) => kept.has(key) ? new Response(kept.get(key), { headers: { "content-type": "text/html", "content-length": "9", "content-encoding": "br" } }) : undefined, delete: async (key) => kept.delete(key) };
  const on = {};
  vm.runInNewContext(files.get("sw.js").toString(), {
    self: { addEventListener: (type, fn) => { on[type] = fn; }, location: { origin: "https://rudder.test" } },
    caches: { open: async () => cache }, fetch: async () => new Response(served), Response, Headers, URL,
  });
  let headers = null;
  const ask = async (mode, pathname = "/app") => {
    let answer = null;
    on.fetch({ request: { method: "GET", mode, url: `https://rudder.test${pathname}` }, respondWith: (value) => { answer = value; } });
    if (!answer) return null;
    headers = Object.fromEntries((await answer).headers);
    return (await answer).text();
  };
  // Runs what the worker added to the page it answered, then lets the next
  // build's worker take over. app.js never runs.
  const open = async ({ reached = "navigate", tapped = false } = {}) => {
    let reloads = 0;
    let takeOver = () => {};
    const check = /<head><script>([^]*?)<\/script>/.exec(await ask("navigate"))?.[1];
    if (check) {
      let asked;
      vm.runInNewContext(check, {
        fetch: () => (asked = ask("cors")),
        performance: { getEntriesByType: () => [{ type: reached }] },
        navigator: { userActivation: { hasBeenActive: tapped }, serviceWorker: { addEventListener: (type, fn) => { takeOver = fn; } } },
        location: { reload: () => { reloads += 1; } },
      });
      await asked;
      takeOver();
    }
    return { saved: Boolean(check), reloads };
  };

  assert.deepEqual(await open({ reached: "reload" }), { saved: true, reloads: 0 }, "one reload at most");
  assert.deepEqual(await open({ tapped: true }), { saved: true, reloads: 0 }, "a page in use stays");
  await ask("navigate");
  assert.deepEqual(headers, { "content-type": "text/html" }, "the length and encoding were the served page's");
  assert.equal(await ask("navigate", "/app/login"), null, "sign-in is Cloud's");
  assert.equal(await ask("no-cors", "/app/assets/app-ANOTHER1.js"), null, "another build's file is the browser's to fetch");
  assert.ok(kept.has("/app"), "the build being served stays saved");
  served = next;
  assert.deepEqual(await open(), { saved: true, reloads: 1 });
  assert.deepEqual(await open(), { saved: false, reloads: 0 }, "the next worker never installed: the network's shell, as it comes");
  kept.set("/app", next);
  assert.deepEqual(await open(), { saved: false, reloads: 0 }, "a shell saved from another build is not used");
});
