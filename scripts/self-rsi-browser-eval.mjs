import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { fingerprint, writeBenchmark } from "./self-rsi-benchmark.mjs";
import { inspectRudderPage } from "./self-rsi-ui.mjs";

const { values } = parseArgs({ options: { report: { type: "string" } } });
const mock = fileURLToPath(new URL("../cloud/app/dev-mock.mjs", import.meta.url));
const app = path.dirname(mock);
const chatPath = "/app/p/wsp_rudder/a/run_a3";
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-browser-eval-"));
const child = spawn(process.execPath, [mock], {
  env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("MOCK_"))), PORT: "0", MOCK_HOST: "127.0.0.1", MOCK_SIGNED_OUT: "0", TMPDIR: tmp },
  stdio: ["ignore", "pipe", "pipe"],
});
const closed = once(child, "close");
let stderr = "";
child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-4096); });

let browser;
try {
  const reader = createInterface({ input: child.stdout });
  const [line] = await once(reader, "line", { signal: AbortSignal.timeout(10_000) });
  reader.close();
  const match = /^Rudder app mock on (http:\/\/127\.0\.0\.1:\d+)\/app$/.exec(line);
  if (!match) throw new Error("Mock server did not report a loopback address.");
  const origin = match[1];
  const { chromium } = await import(process.env.PLAYWRIGHT || "playwright");
  browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM || undefined });
  const checks = {};
  for (const [name, viewport] of [["desktop", { width: 1280, height: 820 }], ["mobile", { width: 393, height: 852 }]]) {
    const context = await browser.newContext({ viewport, isMobile: name === "mobile", hasTouch: name === "mobile", serviceWorkers: "block" });
    let releaseState;
    try {
      await context.route("**/*", (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
      const page = await context.newPage();
      page.on("pageerror", (error) => console.error(name, error.message));
      page.on("response", (response) => {
        if (response.status() >= 400) console.error(name, response.status(), new URL(response.url()).pathname);
      });
      page.setDefaultTimeout(6_000);
      await page.goto(origin + "/app", { waitUntil: "domcontentloaded", timeout: 10_000 });
      await inspectRudderPage(page);
      const tourSkip = page.locator(".tr-skip");
      if (await tourSkip.isVisible()) {
        await tourSkip.click();
        await tourSkip.waitFor({ state: "hidden" });
      }
      const view = await inspectRudderPage(page, 0);
      if (view.issues.length) console.error(name, view.issues.join(", "), await page.evaluate(() => {
        const main = document.querySelector("main#view");
        return [document.documentElement.clientWidth, document.documentElement.scrollWidth, main.clientWidth, main.scrollWidth];
      }));
      checks[`${name}_authenticated_home`] = view.state === "authenticated";
      checks[`${name}_home_fits_viewport`] = view.state === "authenticated" && view.issues.length === 0;
      // The chat transcript can arrive before the home state on a cold link.
      const stateGate = new Promise((resolve) => { releaseState = resolve; });
      await page.route("**/api/app/state", async (route) => {
        await stateGate;
        await route.continue();
      });
      const composer = page.locator(".composer textarea").first();
      await page.goto(origin + chatPath, { waitUntil: "domcontentloaded", timeout: 10_000 });
      await page.locator(".msgs .msg").first().waitFor({ state: "attached" });
      await composer.focus();
      checks[`${name}_composer_focus`] = await composer.evaluate((node) => document.activeElement === node);
      const nonce = `Synthetic benchmark ${randomUUID()}`;
      await composer.fill(nonce);
      const sendButton = page.locator(".composer button[aria-label='Send']").first();
      const [response] = await Promise.all([
        page.waitForResponse((response) => new URL(response.url()).pathname === "/api/app/send" &&
          response.request().method() === "POST").catch((error) => {
          if (error.name !== "TimeoutError") throw error;
          return null;
        }),
        (async () => {
          if (name === "desktop") await composer.press("Enter");
          else await sendButton.tap();
          releaseState();
        })(),
      ]).catch(async (error) => {
        console.error(name, await page.locator("#toasts").innerText());
        throw error;
      });
      const receipt = response && await response.json();
      checks[`${name}_send_receipt`] = Boolean(response?.ok() && receipt.status === "delivered");
      const matching = page.locator(".msg.user:not(.pending):not(.problem)").getByText(nonce, { exact: true });
      await matching.first().waitFor().catch((error) => {
        if (error.name !== "TimeoutError") throw error;
      });
      checks[`${name}_send_shows_once`] = await matching.count() === 1;
      await page.reload({ waitUntil: "domcontentloaded", timeout: 10_000 });
      await matching.first().waitFor().catch((error) => {
        if (error.name !== "TimeoutError") throw error;
      });
      checks[`${name}_send_survives_reload`] = await matching.count() === 1;
      if (name === "mobile") {
        // Leave a deep-linked conversation, then exercise the thread loop.
        // Back from the channel used to reopen the thread we just closed.
        const project = "/app/p/wsp_rudder";
        await page.locator(".agent-bar .back").tap();
        await page.waitForURL(origin + project);
        await page.locator(".project-screen .back").tap();
        await page.waitForURL(origin + "/app");
        await page.locator('.mode-switch.mobile [data-mode="slack"]').tap();
        await page.locator(`.screen:not([aria-hidden]) .card.project[href="${project}"]`).tap();
        await page.locator('.sl-msg[data-key="run_a1"]').tap();
        await page.locator(".sl-th-back").tap();
        await page.waitForURL(origin + project);
        await page.locator(".slack-screen .back").tap();
        await page.waitForURL(origin + "/app");
        checks.mobile_back_to_home = await page.locator(".card.project").first().isVisible();
      }
    } finally {
      releaseState?.();
      await context.close();
    }
  }
  const productFiles = fs.readdirSync(app).filter((name) => /\.(?:js|css|html)$/.test(name)).sort();
  productFiles.push("../package-lock.json", "../scripts/build-app.mjs");
  const report = {
    at: new Date().toISOString(), coverage: "complete", model: `chromium-${browser.version()}`,
    revision: fingerprint([new URL(import.meta.url), mock, new URL("./self-rsi-ui.mjs", import.meta.url)]
      .map((file) => fs.readFileSync(file, "utf8")).join("\0")),
    source: fingerprint(productFiles.map((file) => fs.readFileSync(path.join(app, file), "utf8")).join("\0")),
    checks: Object.entries(checks).map(([id, pass]) => ({ id, status: pass ? "pass" : "fail" })),
  };
  if (values.report) writeBenchmark(values.report, report);
  console.log(JSON.stringify(report, null, 2));
  if (report.checks.some(({ status }) => status === "fail")) process.exitCode = 1;
} catch (error) {
  if (values.report) writeBenchmark(values.report, { at: new Date().toISOString(), coverage: "unavailable", checks: [] });
  console.error(error.message);
  if (stderr) console.error(stderr);
  process.exitCode = 1;
} finally {
  await browser?.close();
  child.kill();
  await closed;
  fs.rmSync(tmp, { recursive: true, force: true });
}
