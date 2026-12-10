// Scheduled, signed-in screenshots against a loopback server with synthetic data.
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { fingerprint, writeBenchmark } from "./self-rsi-benchmark.mjs";

const { values } = parseArgs({ options: { shots: { type: "string" }, report: { type: "string" }, watch: { type: "boolean" } } });
if (!values.shots || !values.report) throw new Error("Usage: self-rsi-panels.mjs --shots DIRECTORY --report FILE [--watch]");

const app = fileURLToPath(new URL("../cloud/app/", import.meta.url));
const mock = path.join(app, "dev-mock.mjs");
const project = "/app/p/wsp_rudder";
const chat = project + "/a/run_a3";
const settings = "/app/settings";
const inbox = (page) => page.getByRole("button", { name: "Notifications & Monitors", exact: true }).click();
const panels = [
  { id: "home", url: "/app", ready: ".projects-sec .ghost-add" },
  { id: "project", url: project, ready: ".project-screen .groups > *" },
  { id: "chat", url: chat, ready: ".msgs .msg" },
  { id: "side-thread", url: chat, open: (page) => page.getByRole("button", { name: "Side threads", exact: true }).click(), ready: 'dialog[open] button:has-text("Start side thread")' },
  { id: "model-picker", url: chat, open: (page) => page.locator(".composer .model-chip[aria-haspopup=dialog]").first().click(), ready: "dialog.model-sheet[open] .mp-models [role=radio]" },
  { id: "files", url: "/app/files", ready: ".fh-project" },
  { id: "agent-flow", url: project + "/flow", open: (page) => page.locator(".fl-tpl").selectOption("build_check"), ready: ".fl-nodes .fl-node" },
  { id: "settings", url: settings, ready: ".notif-settings" },
  { id: "inbox", url: settings, open: inbox, ready: "dialog.mc-sheet[open] .mc-item.unread" },
  { id: "monitors", url: settings, open: async (page) => {
    await inbox(page);
    await page.getByRole("tab", { name: /Monitors/ }).click();
  }, ready: "dialog.mc-sheet[open] .mc-mon-card" },
];
const viewports = {
  desktop: { width: 1280, height: 820 },
  mobile: { width: 393, height: 852 },
};
const notificationSummary = (now) => ({
  unreadCount: 1,
  items: [{ id: "ntf_fixture", title: "Preview is ready", body: "The demo build passed its health check.", source: "monitor", level: "info", createdAt: now, readAt: null }],
});
const monitorList = (now) => ({ monitors: [{
  id: "mon_fixture", name: "Preview health", enabled: true, status: "healthy", kind: "http",
  intervalSec: 1800, lastOutput: "HTTP 200", lastCheckedAt: now,
}], history: [] });

function contentHash(root, files) {
  return fingerprint(files.map((file) => fs.readFileSync(path.join(root, file), "utf8")).join("\0"));
}

function pruneShots(root) {
  const batches = fs.readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && /^\d{4}-\d{2}-\d{2}T[0-9-]+Z$/.test(entry.name))
    .map(({ name }) => name).sort().slice(0, -24);
  for (const name of batches) fs.rmSync(path.join(root, name), { recursive: true });
}

async function capturePanel(context, origin, panel, viewport, dir) {
  const id = viewport + "." + panel.id;
  const observation = { id, status: "fail", issues: [], jsErrors: 0, serverErrors: 0 };
  const page = await context.newPage();
  page.on("pageerror", () => observation.jsErrors++);
  page.on("response", (response) => {
    if (response.status() >= 500) {
      observation.serverErrors++;
      console.error(id, response.status(), new URL(response.url()).pathname);
    }
  });
  page.setDefaultTimeout(5_000);
  try {
    await page.goto(origin + panel.url, { waitUntil: "domcontentloaded", timeout: 10_000 });
    if (viewport === "desktop") await page.locator(".ds-projects .ds-proj").first().waitFor();
    const skip = page.locator(".tr-skip");
    if (panel.id === "home") {
      await page.locator(panel.ready).first().waitFor();
      if (await skip.isVisible()) await skip.click();
    }
    await panel.open?.(page);
    await page.locator(panel.ready).first().waitFor();
    const overflow = await page.evaluate(() => {
      const surfaces = [document.documentElement, ...document.querySelectorAll("main#view, dialog[open]")];
      return surfaces.some((node) => node.clientWidth > 0 && node.scrollWidth > node.clientWidth + 1);
    });
    if (overflow) observation.issues.push("horizontal-overflow");
  } catch (error) {
    observation.issues.push(error.name === "TimeoutError" ? "panel-timeout" : "panel-error");
  }

  try {
    const file = id + ".png";
    await page.screenshot({ path: path.join(dir, file), animations: "disabled", timeout: 6_000 });
    observation.shot = path.join(path.basename(dir), file);
  } catch {
    observation.issues.push("screenshot-failed");
  } finally {
    await page.close();
  }
  if (observation.jsErrors) observation.issues.push("page-error");
  if (observation.serverErrors) observation.issues.push("server-error");
  if (!observation.issues.length) observation.status = "pass";
  return observation;
}

async function run() {
  const at = new Date().toISOString();
  const dir = path.join(values.shots, at.replace(/[:.]/g, "-"));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const report = { at, coverage: "unavailable", checks: [], shots: [] };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-panels-"));
  const child = spawn(process.execPath, [mock], {
    env: { PATH: process.env.PATH, TMPDIR: tmp, PORT: "0", MOCK_HOST: "127.0.0.1", MOCK_SIGNED_OUT: "0" },
    stdio: ["ignore", "pipe", "ignore"],
  });
  const closed = once(child, "close");
  let browser;
  try {
    const reader = createInterface({ input: child.stdout });
    let line;
    try {
      [line] = await Promise.race([
        once(reader, "line", { signal: AbortSignal.timeout(10_000) }),
        closed.then(() => { throw new Error("mock-exited"); }),
      ]);
    } finally {
      reader.close();
    }
    const match = /^Rudder app mock on (http:\/\/127\.0\.0\.1:\d+)\/app$/.exec(line);
    if (!match) throw new Error("mock-address");
    const origin = match[1];
    const { chromium } = await import(process.env.PLAYWRIGHT || "playwright");
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM || undefined });
    report.model = `chromium-${browser.version()}`;
    report.revision = contentHash(app, [path.relative(app, fileURLToPath(import.meta.url)), "dev-mock.mjs"]);
    report.source = contentHash(app, [
      ...fs.readdirSync(app).filter((name) => /\.(?:js|css|html)$/.test(name)).sort(),
      "../package-lock.json", "../scripts/build-app.mjs",
    ]);
    for (const [name, viewport] of Object.entries(viewports)) {
      const context = await browser.newContext({ viewport, isMobile: name === "mobile", hasTouch: name === "mobile", serviceWorkers: "block" });
      try {
        await context.route("**/*", (route) => {
          const url = new URL(route.request().url());
          if (url.origin !== origin) return route.abort();
          if (route.request().method() === "GET" && url.pathname === "/api/app/notifications") return route.fulfill({ json: notificationSummary(Date.parse(at)) });
          if (route.request().method() === "GET" && url.pathname === "/api/app/monitors") return route.fulfill({ json: monitorList(Date.parse(at)) });
          return route.continue();
        });
        for (const panel of panels) report.checks.push(await capturePanel(context, origin, panel, name, dir));
      } finally {
        await context.close();
      }
    }
    report.coverage = "complete";
  } catch (error) {
    report.coverage = report.checks.length ? "partial" : "unavailable";
    console.error("Self-RSI panel probe unavailable:", error.message);
  } finally {
    await browser?.close();
    child.kill();
    await closed;
    fs.rmSync(tmp, { recursive: true });
  }
  report.shots = report.checks.flatMap(({ shot }) => shot ? [shot] : []);
  pruneShots(values.shots);
  writeBenchmark(values.report, report);
  return report;
}

let previous;
do {
  const started = Date.now();
  const report = await run();
  const failed = report.checks.filter(({ status }) => status !== "pass");
  const issues = failed.map(({ id, issues }) => id + " (" + issues.join(", ") + ")");
  const signature = report.coverage !== "complete" ? report.coverage : issues.join("; ");
  if (signature && signature !== previous) console.log("Self-RSI panel alert: " + signature);
  previous = signature;
  if (!values.watch) {
    console.log(`Self-RSI panels: ${report.checks.length - failed.length}/${report.checks.length} passed, ${report.shots.length} screenshots`);
    process.exitCode = signature ? 1 : 0;
  } else {
    await sleep(Math.max(0, 30 * 60_000 - (Date.now() - started)));
  }
} while (values.watch);
