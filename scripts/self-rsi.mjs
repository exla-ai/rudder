#!/usr/bin/env node
// Self-RSI: autonomous dogfood, screenshot, bug-issue, and eval-failure monitor for Rudder.
//
// Designed to run periodically via Rudder's built-in `monitor_create` command
// supervisor on a Cloud home. On every run it:
//   1. Checks https://rudder.exla.ai/health.
//   2. Loads https://rudder.exla.ai/app in headless Chromium (desktop + iPhone),
//      saves timestamped screenshots under ~/.rudder/self-rsi/shots/, and checks
//      for uncaught JS page errors or 5xx responses.
//   3. Polls open GitHub bug/feedback issues on exla-ai/rudder and detects new ones.
//   4. Scans ~/.rudder/evals/results.jsonl for new passive eval failures.
//   5. Writes ~/.rudder/self-rsi/latest.json (pruning old shots > 24).
//   6. Evaluates local product receipts and recent normalized traces.
//   7. Optionally requests a fixer via the owning dashboard when SELF_RSI_AUTO_FIX=1.
//
// Exits 0 when healthy with no new issues; exits 1 with a concise alert line
// when a regression, UI error, or new bug issue is detected.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { dispatchFindings, readProductEvaluation } from "./self-rsi-evaluation.mjs";
import { inspectRudderPage } from "./self-rsi-ui.mjs";

const HOME = os.homedir();
const STATE_DIR = path.join(HOME, ".rudder", "self-rsi");
const SHOTS_DIR = path.join(STATE_DIR, "shots");
const STATE_FILE = path.join(STATE_DIR, "state.json");
const LATEST_FILE = path.join(STATE_DIR, "latest.json");
const EVALS_FILE = path.join(HOME, ".rudder", "evals", "results.jsonl");
const REPO = process.env.SELF_RSI_REPO || "exla-ai/rudder";
const APP_URL = process.env.SELF_RSI_APP_URL || "https://rudder.exla.ai/app";
const HEALTH_URL = process.env.SELF_RSI_HEALTH_URL || "https://rudder.exla.ai/health";
const AUTO_FIX = process.env.SELF_RSI_AUTO_FIX === "1" || process.argv.includes("--auto-fix");
const MAX_SHOT_DIRS = 24;
const WORKER_DIR = process.env.SELF_RSI_WORKER_DIR || "/opt/rudder-worker";
const FIX_PROJECT = process.env.SELF_RSI_PROJECT_DIR || "/workspace/code/exla-ai-rudder";

fs.mkdirSync(SHOTS_DIR, { recursive: true });

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; }
}

function writeJson(file, obj) {
  const tmp = `${file}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function pruneOldShots() {
  try {
    const dirs = fs.readdirSync(SHOTS_DIR).sort();
    while (dirs.length > MAX_SHOT_DIRS) {
      const old = dirs.shift();
      fs.rmSync(path.join(SHOTS_DIR, old), { recursive: true, force: true });
    }
  } catch {}
}

async function checkHealth() {
  const started = Date.now();
  const res = await fetch(HEALTH_URL, { signal: AbortSignal.timeout(15_000) });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch {}
  return {
    ok: res.ok && Boolean(body?.ok),
    status: res.status,
    ms: Date.now() - started,
    workerImage: body?.workerImage || null,
  };
}

function loadPlaywright() {
  const require = createRequire(import.meta.url);
  for (const candidate of [
    "playwright",
    "playwright-core",
    "/workspace/code/vibeprint/node_modules/playwright",
    "/workspace/code/offstage/node_modules/playwright",
  ]) {
    try { return require(candidate); } catch {}
  }
  return null;
}

async function captureScreenshots(stamp) {
  const pw = loadPlaywright();
  if (!pw) return { ok: false, skipped: "playwright not installed", pageErrors: [], serverErrors: [], shots: [] };

  const outDir = path.join(SHOTS_DIR, stamp);
  fs.mkdirSync(outDir, { recursive: true });
  const browser = await pw.chromium.launch();
  const pageErrors = [];
  const serverErrors = [];
  const shots = [];
  const views = [];

  try {
    for (const [name, viewport] of [
      ["desktop", { width: 1280, height: 820 }],
      ["mobile", { width: 393, height: 852 }],
    ]) {
      const page = await browser.newPage({ viewport });
      page.on("pageerror", (e) => pageErrors.push(`${name}: ${e.message}`));
      page.on("response", (r) => {
        if (r.status() >= 500) serverErrors.push(`${name}: ${r.status()} ${r.url()}`);
      });
      await page.goto(APP_URL, { waitUntil: "domcontentloaded", timeout: 25_000 });
      await page.waitForTimeout(1500);
      views.push({ viewport: name, ...await inspectRudderPage(page) });
      const shotPath = path.join(outDir, `${name}.png`);
      await page.screenshot({ path: shotPath });
      shots.push(shotPath);
      await page.close();
    }
  } finally {
    await browser.close();
  }
  pruneOldShots();
  return {
    ok: pageErrors.length === 0 && serverErrors.length === 0 && views.every((view) => view.issues.length === 0),
    views,
    pageErrors,
    serverErrors,
    shots,
  };
}

function checkOpenIssues(prevSeenIds) {
  try {
    const raw = execFileSync(
      "gh",
      ["issue", "list", "--repo", REPO, "--state", "open", "--limit", "20", "--json", "number,title,labels,updatedAt"],
      { encoding: "utf8", timeout: 15_000 },
    );
    const issues = JSON.parse(raw);
    const seen = new Set(prevSeenIds || []);
    const fresh = issues.filter((i) => !seen.has(i.number));
    return { ok: true, total: issues.length, fresh, allNumbers: issues.map((i) => i.number) };
  } catch (err) {
    return { ok: false, error: err.message, total: 0, fresh: [], allNumbers: prevSeenIds || [] };
  }
}

function checkRecentEvals(lastTs) {
  if (!fs.existsSync(EVALS_FILE)) return { checked: 0, failures: [], latestTs: lastTs || 0 };
  try {
    const lines = fs.readFileSync(EVALS_FILE, "utf8").trim().split("\n").slice(-300);
    let latestTs = lastTs || 0;
    const failures = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      const ts = Number(row.ts || row.at || 0);
      if (ts > latestTs) latestTs = ts;
      if (ts > (lastTs || 0) && row.pass === false) {
        failures.push({ evalId: row.evalId || row.specId || "eval", tool: row.toolName || "", reason: String(row.reason || "").slice(0, 120) });
      }
    }
    return { checked: lines.length, failures, latestTs };
  } catch {
    return { checked: 0, failures: [], latestTs: lastTs || 0 };
  }
}


async function main() {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const state = readJson(STATE_FILE, { seenIssues: [], lastEvalTs: 0, lastDispatchAt: 0 });
  const isFirstRun = !fs.existsSync(STATE_FILE);

  const [health, browser] = await Promise.all([
    checkHealth().catch((e) => ({ ok: false, error: e.message })),
    captureScreenshots(stamp).catch((e) => ({ ok: false, pageErrors: [e.message], serverErrors: [], shots: [] })),
  ]);
  const issues = checkOpenIssues(state.seenIssues);
  const checkedAt = Date.now();
  const evals = checkRecentEvals(state.lastEvalTs);
  const since = state.lastRunAt || checkedAt;
  const product = readProductEvaluation(STATE_DIR, since, checkedAt, state.lastTraceAt || since);

  const findings = [];
  if (!health.ok) findings.push(`health failed (${health.status || health.error})`);
  if (browser.skipped) {
    findings.push(`UI observation unavailable (${browser.skipped})`);
  } else if (!browser.ok) {
    const visual = (browser.views || []).flatMap((view) => view.issues.map((issue) => `${view.viewport}:${issue}`));
    findings.push(`UI errors (${browser.pageErrors.length} JS, ${browser.serverErrors.length} 5xx${visual.length ? `, ${visual.join(", ")}` : ""})`);
  }
  if (!isFirstRun && issues.fresh.length) {
    findings.push(`${issues.fresh.length} new GitHub issue(s): ${issues.fresh.map((i) => `#${Number(i.number)}`).join(", ")}`);
  }
  if (!isFirstRun && evals.failures.length) {
    findings.push(`${evals.failures.length} new eval failure(s) (${evals.failures.slice(0, 3).map((f) => f.tool ? `${f.evalId} via ${f.tool}` : f.evalId).join(", ")})`);
  }

  const actionSignals = Object.entries(product.actions.anomalies)
    // A missing file or unobserved receipt merits review, without assuming the product is broken.
    .filter(([key]) => !key.startsWith("file_open:") && key !== "send:receipt_unobserved" && key !== "send:withdrawn");
  if (actionSignals.length) findings.push(`Product actions: ${actionSignals.slice(0, 5).map(([key, count]) => `${key} (${count})`).join(", ")}`);
  if (product.traces.newProviderRefusals) {
    findings.push(`${product.traces.newProviderRefusals} provider model refusal(s) in recent traces`);
  }

  const report = {
    at: new Date().toISOString(),
    ok: findings.length === 0,
    health,
    browser,
    issues: { total: issues.total, fresh: issues.fresh },
    evals: { checked: evals.checked, newFailures: evals.failures.length },
    product,
    findings,
    dispatch: null,
  };
  writeJson(LATEST_FILE, report);

  const dispatch = !AUTO_FIX ? null : await dispatchFindings({
    state, findings, projectDir: FIX_PROJECT, workerDir: WORKER_DIR,
    saveState: () => writeJson(STATE_FILE, state),
  }).catch((error) => {
    const code = /^[A-Z0-9_]+$/.test(error.code || "") ? error.code : "request";
    return `dispatch-error:${code}`;
  });
  state.seenIssues = issues.allNumbers;
  state.lastEvalTs = evals.latestTs;
  state.lastRunAt = checkedAt;
  if (product.traces.at) state.lastTraceAt = product.traces.at;
  writeJson(STATE_FILE, state);

  report.dispatch = dispatch;
  report.ok &&= !dispatch?.startsWith("dispatch-error:") && !dispatch?.startsWith("dispatch-rejected:");
  writeJson(LATEST_FILE, report);

  if (!report.ok) {
    console.log(`self-RSI ALERT: ${[...findings, ...(dispatch ? [dispatch] : [])].join(" | ")} (shots: ${browser.shots.join(", ") || "none"})`);
    process.exit(1);
  }
  console.log(`self-RSI OK: health=${health.ms}ms (${health.workerImage || "ok"}), shots=${browser.shots.length}, openIssues=${issues.total}, evalFailures=${evals.failures.length}`);
}

main().catch((err) => {
  console.error(`self-RSI ERROR: ${err.message}`);
  process.exit(1);
});
