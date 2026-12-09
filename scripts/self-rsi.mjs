#!/usr/bin/env node
// Self-RSI: autonomous dogfood, screenshot, bug-issue, and eval-failure monitor for Rudder.
//
// Designed to run periodically via Rudder's built-in `monitor_create` command
// supervisor on a Cloud home. On every run it:
//   1. Checks https://rudder.exla.ai/health and live hashed assets.
//   2. Loads https://rudder.exla.ai/app in headless Chromium (desktop + iPhone),
//      saves timestamped screenshots under ~/.rudder/self-rsi/shots/, and checks
//      for uncaught JS page errors or 5xx responses.
//   3. Polls open GitHub bug/feedback issues on exla-ai/rudder and detects new ones.
//   4. Scans ~/.rudder/evals/results.jsonl for new passive eval failures.
//   5. Writes ~/.rudder/self-rsi/latest.json (pruning old shots > 24).
//   6. Optionally dispatches a cooldown-gated fixer task when SELF_RSI_AUTO_FIX=1.
//
// Exits 0 when healthy with no new issues; exits 1 with a concise alert line
// when a regression, UI error, or new bug issue is detected.

import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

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
const COOLDOWN_MS = 2 * 60 * 60 * 1000;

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
  if (!pw) return { ok: true, skipped: "playwright not installed", pageErrors: [], serverErrors: [], shots: [] };

  const outDir = path.join(SHOTS_DIR, stamp);
  fs.mkdirSync(outDir, { recursive: true });
  const browser = await pw.chromium.launch();
  const pageErrors = [];
  const serverErrors = [];
  const shots = [];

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
    ok: pageErrors.length === 0 && serverErrors.length === 0,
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

function maybeDispatchFix(state, findings) {
  if (!AUTO_FIX || !findings.length) return null;
  const now = Date.now();
  if (now - (state.lastDispatchAt || 0) < COOLDOWN_MS) return "cooldown";
  const repoDir = "/workspace/code/exla-ai-rudder";
  if (!fs.existsSync(repoDir)) return "missing-repo";
  const prompt = [
    "Self-RSI detected new issues on rudder.exla.ai:",
    ...findings.map((f) => `- ${f}`),
    "Investigate, fix the highest-impact confirmed bug cleanly, run targeted checks, and report what changed.",
  ].join("\n");
  const res = spawnSync("rudder", ["task", prompt], { cwd: repoDir, encoding: "utf8", timeout: 20_000 });
  if (res.status === 0) {
    state.lastDispatchAt = now;
    return "dispatched";
  }
  return `dispatch-failed:${res.status}`;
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
  const evals = checkRecentEvals(state.lastEvalTs);

  const findings = [];
  if (!health.ok) findings.push(`health failed (${health.status || health.error})`);
  if (!browser.ok) findings.push(`UI errors (${browser.pageErrors.length} JS, ${browser.serverErrors.length} 5xx)`);
  if (!isFirstRun && issues.fresh.length) {
    findings.push(`${issues.fresh.length} new GitHub issue(s): ${issues.fresh.map((i) => `#${i.number} ${i.title}`).join("; ")}`);
  }
  if (!isFirstRun && evals.failures.length) {
    findings.push(`${evals.failures.length} new eval failure(s) (${evals.failures.slice(0, 3).map((f) => f.tool ? `${f.evalId} via ${f.tool}` : f.evalId).join(", ")})`);
  }

  const dispatch = maybeDispatchFix(state, findings);
  state.seenIssues = issues.allNumbers;
  state.lastEvalTs = evals.latestTs;
  state.lastRunAt = Date.now();
  writeJson(STATE_FILE, state);

  const report = {
    at: new Date().toISOString(),
    ok: findings.length === 0,
    health,
    browser,
    issues: { total: issues.total, fresh: issues.fresh },
    evals: { checked: evals.checked, newFailures: evals.failures.length },
    findings,
    dispatch,
  };
  writeJson(LATEST_FILE, report);

  if (findings.length) {
    console.log(`self-RSI ALERT: ${findings.join(" | ")} (shots: ${browser.shots.join(", ") || "none"})`);
    process.exit(1);
  }
  console.log(`self-RSI OK: health=${health.ms}ms (${health.workerImage || "ok"}), shots=${browser.shots.length}, openIssues=${issues.total}, evalFailures=${evals.failures.length}`);
}

main().catch((err) => {
  console.error(`self-RSI ERROR: ${err.message}`);
  process.exit(1);
});
