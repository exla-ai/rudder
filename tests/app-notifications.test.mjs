import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

test("urgent monitor notifications stay actionable without filing UI error reports", async (t) => {
  const routes = registerHooks({
    resolve(specifier, context, next) {
      return next(specifier.startsWith("/app/") ? new URL(`../cloud${specifier}`, import.meta.url).href : specifier, context);
    },
  });
  t.after(() => routes.deregister());

  const toasts = [];
  const shell = { notifications: false };
  globalThis.window = { RUDDER_NATIVE: shell };
  globalThis.matchMedia = () => ({ matches: false });
  globalThis.ResizeObserver = class {};
  const body = {};
  globalThis.document = {
    body,
    querySelectorAll: () => [],
    getElementById: () => ({ parentElement: body, appendChild: (el) => toasts.push(el) }),
    createElement() {
      const el = { append(button) { this.button = button; }, addEventListener() {} };
      return { set innerHTML(html) { el.html = html; }, content: { firstElementChild: el } };
    },
  };
  t.after(() => {
    delete globalThis.window;
    delete globalThis.matchMedia;
    delete globalThis.ResizeObserver;
    delete globalThis.document;
  });
  t.mock.method(globalThis, "setTimeout", () => {});
  const { app, toast } = await import("../cloud/app/core.js");
  const { syncSystemNotifications } = await import("../cloud/app/notifications.js");
  const reports = [];
  app.autoReportError = (report) => reports.push(report);

  syncSystemNotifications({ items: [] });
  for (const platform of ["browser", "native"]) {
    shell.notifications = platform === "native";
    const item = { id: platform, level: "urgent", source: "monitor", title: "Monitor is failing", body: `exit 1 on ${platform}` };
    syncSystemNotifications({ items: [item] });
    assert.equal(toasts.length, 1, platform);
    const displayed = toasts.pop();
    assert.match(displayed.textContent, /Monitor is failing.*exit 1/, platform);
    assert.match(displayed.html, /class="toast error"/, platform);
    assert.equal(displayed.button.textContent, "View", platform);
    assert.deepEqual(reports, [], platform);
  }

  toast("Could not save settings", { error: true });
  assert.deepEqual(reports, [{ errorKind: "toast_error", errorText: "Could not save settings" }]);
});
