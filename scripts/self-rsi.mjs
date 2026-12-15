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
//   4. Reads every row of ~/.rudder/evals/results.jsonl written since the last
//      run and reports each failed tool call once.
//   5. Writes ~/.rudder/self-rsi/latest.json (pruning old shots > 24).
//   6. Evaluates local product receipts and recent normalized traces.
//   7. Incorporates the separately supervised memory evaluation.
//   8. Optionally requests a fixer via the owning dashboard when SELF_RSI_AUTO_FIX=1.
//
// Exits 0 when healthy with no new issues; exits 1 with a concise alert line
// when a regression, UI error, or new bug issue is detected.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  actionFindingSignals, appendBatchedCandidates, dispatchFindings, investigationBudget, evalFailureFinding, readEvalResults,
  readProductEvaluation, readReleaseApproval, triageFindings,
} from "./self-rsi-evaluation.mjs";
import { benchmarkSamples, readBenchmark, recordBenchmarks } from "./self-rsi-benchmark.mjs";
import { runVoiceCases, voiceFinding } from "./self-rsi-voice.mjs";
import { runRegressionCases } from "./self-rsi-regressions.mjs";
import { memoryEvalSummary } from "./self-rsi-memory-eval.mjs";
import { readNotificationQueue } from "./self-rsi-notifications.mjs";
import { discover, nextInvestigation } from "./self-rsi-discovery.mjs";
import { monitorExperiments } from "./self-rsi-experiment.mjs";
import { inspectRudderPage } from "./self-rsi-ui.mjs";

const HOME = os.homedir();
const STATE_DIR = path.join(HOME, ".rudder", "self-rsi");
const SHOTS_DIR = path.join(STATE_DIR, "shots");
const STATE_FILE = path.join(STATE_DIR, "state.json");
const LATEST_FILE = path.join(STATE_DIR, "latest.json");
const BENCHMARK_FILE = path.join(STATE_DIR, "benchmarks.json");
const BROWSER_EVAL_FILE = path.join(STATE_DIR, "browser-eval.json");
const IPHONE_EVAL_FILE = path.join(STATE_DIR, "iphone.json");
const PANEL_EVAL_FILE = path.join(STATE_DIR, "panels.json");
const PROMPT_EVAL_FILE = path.join(STATE_DIR, "prompt-eval.json");
const MEMORY_EVAL_FILE = path.join(STATE_DIR, "memory-eval.json");
const SKILLS_REPORT_FILE = path.join(STATE_DIR, "skills.json");
const EVALS_FILE = path.join(HOME, ".rudder", "evals", "results.jsonl");
const REPO = process.env.SELF_RSI_REPO || "exla-ai/rudder";
const APP_URL = process.env.SELF_RSI_APP_URL || "https://rudder.exla.ai/app";
const HEALTH_URL = process.env.SELF_RSI_HEALTH_URL || "https://rudder.exla.ai/health";
const AUTO_FIX = process.env.SELF_RSI_AUTO_FIX === "1" || process.argv.includes("--auto-fix");
const MAX_SHOT_DIRS = 24;
const MAX_SEEN_ISSUES = 500;
const WORKER_DIR = process.env.SELF_RSI_WORKER_DIR || "/opt/rudder-worker";
const FIX_PROJECT = process.env.SELF_RSI_PROJECT_DIR || "/workspace/code/exla-ai-rudder";
const CODE_DIR = process.env.SELF_RSI_CODE_DIR || "/workspace/code";

function resolveWorkerModule(filename) {
  const candidates = [
    fileURLToPath(new URL(`../cloud/worker/${filename}`, import.meta.url)),
    path.join(WORKER_DIR, filename),
    path.join(FIX_PROJECT, "cloud", "worker", filename),
  ];
  return candidates.find((candidate) => fs.existsSync(candidate)) || null;
}

async function loadFleetMetrics(now) {
  const modulePath = resolveWorkerModule("fleet-metrics.mjs");
  if (!modulePath) return null;
  const { collectFleetMetrics } = await import(pathToFileURL(modulePath).href);
  return collectFleetMetrics({ homeDir: HOME, codeDir: CODE_DIR, now });
}

async function loadSkillTelemetry(now) {
  const modulePath = resolveWorkerModule("skill-telemetry.mjs");
  if (!modulePath) return null;
  const { collectSkillTelemetry, skillSprawlFindings } = await import(pathToFileURL(modulePath).href);
  const telemetry = collectSkillTelemetry({ homeDir: HOME, codeDir: CODE_DIR, now });
  return { telemetry, findings: skillSprawlFindings(telemetry) };
}

fs.mkdirSync(SHOTS_DIR, { recursive: true });

// A state file that exists and cannot be read stops the run. Starting over
// from empty state would report every open issue and stored eval failure as new.
function readState() {
  if (!fs.existsSync(STATE_FILE)) return null;
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
  } catch (error) {
    throw new Error(`state.json is unreadable (${error.code || "parse-error"})`);
  }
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
  let browser;
  try {
    browser = await pw.chromium.launch();
  } catch {
    // The monitor could not look. That says nothing about the app.
    return { ok: false, skipped: "browser did not start", pageErrors: [], serverErrors: [], shots: [] };
  }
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
        if (r.status() >= 500) serverErrors.push(`${name}: ${r.status()} ${r.url().split(/[?#]/)[0]}`);
      });
      try {
        await page.goto(APP_URL, { waitUntil: "domcontentloaded", timeout: 25_000 });
        views.push({ viewport: name, ...await inspectRudderPage(page) });
        const shotPath = path.join(outDir, `${name}.png`);
        await page.screenshot({ path: shotPath });
        shots.push(shotPath);
      } catch (error) {
        // A page that did not load is its own result, and the other viewport still runs.
        views.push({ viewport: name, state: "unknown", issues: [error.name === "TimeoutError" ? "load_timeout" : "load_failed"] });
      }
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
    // Closing an issue brings an older one into the listed page. Numbers stay
    // seen so that one does not count as new.
    for (const issue of issues) seen.add(issue.number);
    return { ok: true, total: issues.length, fresh, allNumbers: [...seen].sort((a, b) => a - b).slice(-MAX_SEEN_ISSUES) };
  } catch (err) {
    return { ok: false, error: err.message, total: 0, fresh: [], allNumbers: prevSeenIds || [] };
  }
}

function readBenchmarkInput(file) {
  try {
    return readBenchmark(file);
  } catch {
    return { at: new Date().toISOString(), coverage: "unreadable-report", checks: [] };
  }
}

async function main() {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const stored = readState();
  const isFirstRun = !stored;
  const state = stored ?? { seenIssues: [], lastEvalTs: 0, lastDispatchAt: 0 };

  const [health, browser] = await Promise.all([
    checkHealth().catch((e) => ({ ok: false, error: e.message })),
    captureScreenshots(stamp).catch(() => ({ ok: false, skipped: "browser check failed", pageErrors: [], serverErrors: [], shots: [] })),
  ]);
  const issues = checkOpenIssues(state.seenIssues);
  const checkedAt = Date.now();
  const evals = readEvalResults(EVALS_FILE, state.lastEvalTs, state.seenEvalFailures, FIX_PROJECT);
  const since = state.lastRunAt || checkedAt;
  const product = readProductEvaluation(STATE_DIR, since, checkedAt, state.lastTraceAt || since);

  const notifications = readNotificationQueue(path.join(HOME, ".rudder", "notifications"), since, checkedAt);
  const panels = readBenchmarkInput(PANEL_EVAL_FILE);
  const iphone = readBenchmarkInput(IPHONE_EVAL_FILE);
  const memoryEval = memoryEvalSummary(MEMORY_EVAL_FILE, checkedAt, state.memoryEvalFinding);

  const at = new Date(checkedAt).toISOString();
  const fixtures = await runRegressionCases(WORKER_DIR, at);
  const samples = benchmarkSamples({
    at, since, health, browser, evals, product, memoryEval: memoryEval.report,
    voiceSmoke: readBenchmarkInput(path.join(STATE_DIR, "voice-smoke.json")),
    promptEval: readBenchmarkInput(PROMPT_EVAL_FILE), browserEval: readBenchmarkInput(BROWSER_EVAL_FILE), fixtures, panels, iphone, notifications,
  });
  const voice = await runVoiceCases(at);
  samples.push(voice);
  const voiceStatus = voiceFinding(voice, state.voiceSignature);
  const panelCoverage = samples.find(({ suite }) => suite === "browser.panels").coverage;
  let benchmarkError = null;
  let suites;
  try {
    suites = recordBenchmarks(BENCHMARK_FILE, samples).suites;
  } catch (error) {
    benchmarkError = error.code || "invalid-history";
  }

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
  const evalFinding = evalFailureFinding(evals);
  if (!isFirstRun && evalFinding) findings.push(evalFinding);
  if (memoryEval.finding) findings.push(memoryEval.finding);
  if (voiceStatus.finding) findings.push(voiceStatus.finding);
  const brokenCases = Object.entries(fixtures.cases).filter(([, status]) => status === "fail").map(([id]) => id);
  const regressionSignature = brokenCases.join(", ");
  if (regressionSignature && regressionSignature !== state.regressionSignature) {
    findings.push(`Self-RSI benchmark regression: ${regressionSignature}`);
  }

  const actionSignals = actionFindingSignals(product.actions.anomalies);
  if (actionSignals.length) findings.push(`Product actions: ${actionSignals.slice(0, 5).map(([key, count]) => `${key} (${count})`).join(", ")}`);
  if (product.traces.newProviderRefusals) {
    findings.push(`${product.traces.newProviderRefusals} provider model refusal(s) in recent traces`);
  }

  const skillAudit = await loadSkillTelemetry(checkedAt);
  if (!skillAudit?.telemetry) throw new Error("Self-RSI requires worker skill telemetry");
  writeJson(SKILLS_REPORT_FILE, skillAudit.telemetry);
  findings.push(...skillAudit.findings);

  // The home may still run an earlier release than Cloud. Verify the actual
  // worker commit before attributing changes in behavior to a deployment.
  const monitoring = await monitorExperiments(STATE_DIR, {
    workerDir: WORKER_DIR, commit: process.env.RUDDER_WORKER_COMMIT ?? null,
    skillsDir: fileURLToPath(new URL("../assets/skills", import.meta.url)),
  });
  const discovery = discover({
    stateDir: STATE_DIR, now: checkedAt, state, samples, suites,
    telemetry: skillAudit.telemetry, experiments: monitoring.experiments,
  });
  if (monitoring.suspended) {
    const blocked = monitoring.experiments.filter(e => e.status === "suspended").map(e => e.id);
    for (const id of blocked) findings.push("Self-RSI recovery required for " + id);
  }

  const triaged = triageFindings(findings);
  if (triaged.batched.length) {
    appendBatchedCandidates(STATE_DIR, triaged.batched, { now: checkedAt });
  }

  const actionableFindings = [...triaged.immediate, ...triaged.deferred];

  const releaseApproved = AUTO_FIX && !monitoring.suspended && readReleaseApproval(
    path.join(STATE_DIR, "release-approval.json"), FIX_PROJECT, REPO,
  );
  const report = {
    at: new Date().toISOString(),
    ok: actionableFindings.length === 0,
    health,
    browser,
    issues: { ok: issues.ok, total: issues.total, fresh: issues.fresh },
    evals: { coverage: evals.coverage, checked: evals.checked, newFailures: evals.failures, investigationMatches: evals.investigationMatches, repeats: evals.repeats, malformed: evals.malformed },
    product,
    skills: skillAudit?.telemetry ? { observationDays: skillAudit.telemetry.observationDays, observationReady: skillAudit.telemetry.observationReady, totals: skillAudit.telemetry.totals } : null,
    notifications,
    iphone: { at: iphone?.at ?? null, coverage: samples.find(({ suite }) => suite === "browser.iphone-app").coverage, shots: iphone?.shots?.length ?? 0 },
    panels: { at: panels?.at ?? null, coverage: panelCoverage, shots: panels?.shots?.length ?? 0 },
    memoryEval: memoryEval.report,
    benchmarks: samples.map(({ suite, coverage, at }) => ({ suite, coverage, at })),
    benchmarkError,
    findings,
    triage: triaged,
    dispatch: null,
    releaseApproved,
  };
  writeJson(LATEST_FILE, report);

  const dispatch = !AUTO_FIX ? null : await dispatchFindings({
    state, findings: triaged.immediate, projectDir: FIX_PROJECT, workerDir: WORKER_DIR, stateDir: STATE_DIR, releaseApproved,
    candidate: monitoring.suspended || benchmarkError || monitoring.replaysToday >= monitoring.dailyReplayLimit
      ? null : nextInvestigation(discovery, checkedAt),
    saveState: () => writeJson(STATE_FILE, state),
  }).catch((error) => {
    const code = /^[A-Z0-9_]+$/.test(error.code || "") ? error.code : "request";
    return `dispatch-error:${code}`;
  });
  state.seenIssues = issues.allNumbers;
  state.lastEvalTs = evals.latestTs;
  state.seenEvalFailures = evals.seenFailures;
  state.lastRunAt = checkedAt;
  if (fixtures.coverage === "complete" || regressionSignature) state.regressionSignature = regressionSignature;
  state.voiceSignature = voiceStatus.signature;
  if (memoryEval.signature !== undefined) state.memoryEvalFinding = memoryEval.signature;
  if (product.traces.at) state.lastTraceAt = product.traces.at;
  writeJson(STATE_FILE, state);

  if (discovery) {
    for (const item of discovery.candidates) {
      if (state.investigated[item.id] && item.status === "queued") item.status = "dispatched";
    }
    discovery.autonomy = {
      autoFix: AUTO_FIX, releaseApproved, ...investigationBudget(state, checkedAt),
      suspended: monitoring.suspended, replaysToday: monitoring.replaysToday, dailyReplayLimit: monitoring.dailyReplayLimit,
    };
    writeJson(path.join(STATE_DIR, "dashboard.json"), discovery);
  }
  report.fleetMetrics = await loadFleetMetrics(checkedAt);
  report.dispatch = dispatch;
  report.ok &&= !dispatch?.startsWith("dispatch-error:") && !dispatch?.startsWith("dispatch-rejected:");
  writeJson(LATEST_FILE, report);

  if (!report.ok) {
    console.log(`self-RSI ALERT: ${[...actionableFindings, ...(dispatch ? [dispatch] : [])].join(" | ")} (shots: ${browser.shots.join(", ") || "none"})`);
    process.exit(1);
  }
  const account = [...new Set((browser.views || []).map((view) => view.state))].join("/") || "unobserved";
  const sk = skillAudit?.telemetry?.totals;
  const skillsSummary = sk ? `${sk.uniqueSkills} (${sk.usedInWindow} used, ${sk.brokenSymlinks} broken, ${sk.unused} unused)` : "unavailable";
  console.log(`self-RSI OK: health=${health.ms}ms (${health.workerImage || "ok"}), shots=${browser.shots.length}, account=${account}, openIssues=${issues.ok ? issues.total : "unavailable"}, evalFailures=${evals.failures} (${evals.checked} rows, ${evals.coverage}, batchedNoise=${triaged.batched.length}), actions=${product.actions.coverage}, traces=${product.traces.coverage}, skills=${skillsSummary}, memory=${memoryEval.report.coverage}, notifications=${notifications.coverage}, panelShots=${panels?.shots?.length ?? 0} (${panelCoverage}), benchmarkHistory=${benchmarkError || "recorded"}`);
}

main().catch((err) => {
  console.error(`self-RSI ERROR: ${err.message}`);
  process.exit(1);
});
