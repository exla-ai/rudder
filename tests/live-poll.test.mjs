import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

// A phone back from a network change: the chat's held poll died with its old
// connection while the state is answered on a new one, so the link never looks silent.
test("a held chat poll lost with its connection is asked again while the state still answers", async (t) => {
  const routes = registerHooks({
    resolve(specifier, context, next) {
      return next(specifier.startsWith("/app/") ? new URL(`../cloud${specifier}`, import.meta.url).href : specifier, context);
    },
  });
  t.after(() => routes.deregister());
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const globals = {
    window: { addEventListener() {} }, location: { search: "", href: "https://rudder.test/app", pathname: "/app" },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    ResizeObserver: class { observe() {} }, PerformanceObserver: class { observe() {} },
    document: { hidden: false, addEventListener() {}, querySelector: () => null, body: {}, documentElement: { classList: { add() {} } } },
  };
  const before = {};
  for (const [name, value] of Object.entries(globals)) {
    before[name] = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  }
  t.after(() => {
    for (const name of Object.keys(globals)) {
      if (before[name]) Object.defineProperty(globalThis, name, before[name]);
      else delete globalThis[name];
    }
  });
  t.mock.method(globalThis, "fetch", (url, { signal }) => url === "/state"
    ? Promise.resolve(new Response("{}", { headers: { "content-type": "application/json" } }))
    : new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))));
  const { livePoll } = await import("../cloud/app/core.js");

  await livePoll("/state");
  let end = null;
  livePoll("/chat?wait=1", { held: true }).catch((error) => { end = { at: Date.now(), quiet: error.quiet, untold: error.untold }; });
  for (let second = 0; second < 60 && !end; second += 1) {
    t.mock.timers.tick(1000);
    await livePoll("/state");
    await new Promise(setImmediate);
  }
  assert.deepEqual(end, { at: 30_000, quiet: true, untold: true });
});
