import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { collectFleetMetrics, formatFleetMetricsSummary } from "../cloud/worker/fleet-metrics.mjs";
import {
  appendBatchedCandidates,
  classifyFinding,
  dispatchFindings,
  findActiveFixerRun,
  fixInstruction,
  isImmediateAutoFixFinding,
  triageFindings,
} from "../scripts/self-rsi-evaluation.mjs";

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
const WORKER_DIR = fileURLToPath(new URL("../cloud/worker/", import.meta.url));

function writeJson(file, data, mtimeMs = null) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data));
  if (mtimeMs !== null) {
    const sec = mtimeMs / 1000;
    fs.utimesSync(file, sec, sec);
  }
}

function makeDir(dir, mtimeMs = null) {
  fs.mkdirSync(dir, { recursive: true });
  if (mtimeMs !== null) {
    const sec = mtimeMs / 1000;
    fs.utimesSync(dir, sec, sec);
  }
}

test("collectFleetMetrics aggregates delivery KPIs, bounds reads, and strips private error text", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-fleet-delivery-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homeDir = path.join(root, "home");
  const codeDir = path.join(root, "code");
  const now = Date.UTC(2026, 11, 13, 12, 0, 0);

  const receiptsDir = path.join(codeDir, "alpha", ".rudder", "steer-receipts");
  writeJson(path.join(receiptsDir, "r1.json"), { status: "delivered" }, now - 10_000);
  writeJson(path.join(receiptsDir, "r2.json"), { status: "delivered" }, now - 20_000);
  writeJson(path.join(receiptsDir, "r3.json"), { status: "delivered" }, now - 30_000);
  writeJson(
    path.join(receiptsDir, "r4.json"),
    { status: "failed", code: "not_submitted", error: "secret token sk-live-123 user@example.com raw prompt" },
    now - 40_000,
  );
  writeJson(
    path.join(receiptsDir, "r5.json"),
    { status: "failed", error: "Private failure for alice@example.com with token xyz" },
    now - 50_000,
  );
  // In-flight tombstone should not be counted as delivered or failed.
  writeJson(path.join(receiptsDir, "r6.json"), { status: "processing" }, now - 5_000);
  // Receipt outside the 7-day window should be excluded.
  writeJson(path.join(receiptsDir, "r-old.json"), { status: "failed", code: "old_err" }, now - 10 * DAY_MS);

  const actionsFile = path.join(homeDir, ".rudder", "self-rsi", "actions.jsonl");
  fs.mkdirSync(path.dirname(actionsFile), { recursive: true });
  const actionRows = [
    { ts: now - 1000, action: "model_switch", outcome: "accepted", model: "claude-opus-5-5" },
    { ts: now - 2000, action: "model_switch", outcome: "confirmed", model: "claude-opus-5-5" },
    { ts: now - 3000, action: "model_switch", outcome: "failed", reason: "request_failed" },
    { ts: now - 4000, action: "model_switch", outcome: "pending", reason: "receipt_pending" },
    { ts: now - 5000, action: "file_open", outcome: "confirmed", reason: "file_read" },
    { ts: now - 6000, action: "file_open", outcome: "failed", reason: "missing" },
    { ts: now - 10 * DAY_MS, action: "file_open", outcome: "failed", reason: "missing" },
  ];
  fs.writeFileSync(actionsFile, `${actionRows.map((r) => JSON.stringify(r)).join("\n")}\n`);

  const metrics = collectFleetMetrics({ homeDir, codeDir, now, windowMs: 7 * DAY_MS });
  assert.equal(metrics.collectedAt, new Date(now).toISOString());
  assert.equal(metrics.windowHours, 168);
  assert.equal(metrics.delivery.steerTotal, 5);
  assert.equal(metrics.delivery.steerDelivered, 3);
  assert.equal(metrics.delivery.steerFailed, 2);
  assert.equal(metrics.delivery.steerSuccessRate, 0.6);
  assert.deepEqual(metrics.delivery.topSteerErrors, [
    { error: "not_submitted", count: 1 },
    { error: "unknown_error", count: 1 },
  ]);
  assert.equal(metrics.delivery.modelSwitchTotal, 3);
  assert.equal(metrics.delivery.modelSwitchFailed, 1);
  assert.equal(metrics.delivery.modelSwitchSuccessRate, 2 / 3);
  assert.equal(metrics.delivery.fileOpenTotal, 2);
  assert.equal(metrics.delivery.fileOpenFailed, 1);

  const serialized = JSON.stringify(metrics);
  assert.doesNotMatch(serialized, /sk-live|example\.com|raw prompt|Private failure/);

  const summary = formatFleetMetricsSummary(metrics);
  const lines = summary.split("\n");
  assert.ok(lines.length >= 2 && lines.length <= 4);
  assert.doesNotMatch(summary, /\u2014/);
  assert.doesNotMatch(summary, /sk-live|example\.com/);

  // Bounding via maxFilesPerProject caps how many receipts are parsed.
  const bounded = collectFleetMetrics({ homeDir, codeDir, now, windowMs: 7 * DAY_MS, maxFilesPerProject: 2 });
  assert.ok(bounded.delivery.steerTotal <= 2);
});

test("collectFleetMetrics detects oversized context files, stale workspaces, zombies, auto-ship, and stuck fixers", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-fleet-health-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homeDir = path.join(root, "home");
  const codeDir = path.join(root, "code");
  const now = Date.UTC(2026, 11, 13, 12, 0, 0);

  // Project A: oversized RUDDER.md & AGENTS.md, exact-limit CLAUDE.md, auto-ship enabled, runs + workspaces.
  const projA = path.join(codeDir, "proj-a");
  fs.mkdirSync(projA, { recursive: true });
  fs.writeFileSync(path.join(projA, "RUDDER.md"), "x".repeat(4097));
  fs.writeFileSync(path.join(projA, "AGENTS.md"), "a".repeat(16385));
  fs.writeFileSync(path.join(projA, "CLAUDE.md"), "c".repeat(16384));
  writeJson(path.join(projA, ".rudder", "policy.json"), { tier1AutoShip: true });

  // Healthy long-running agent: started 5h ago, updated 10m ago, alive PID.
  const wsActive = path.join(projA, ".rudder-workspaces", "proj-a-1234567890", "run-live");
  makeDir(wsActive, now - 5 * DAY_MS);
  makeDir(path.join(projA, ".rudder-workspaces", "proj-a-1234567890", ".warm"), now - 5 * DAY_MS);
  makeDir(path.join(projA, ".rudder-workspaces", "proj-a-1234567890", "run-live.fork"), now - 5 * DAY_MS);
  writeJson(
    path.join(projA, ".rudder", "runs", "run-live", "run.json"),
    {
      id: "run-live",
      status: "running",
      createdAt: now - 5 * HOUR_MS,
      updatedAt: now - 10 * 60_000,
      process: { pid: 1001 },
      workspace: { path: wsActive },
    },
    now - 10 * 60_000,
  );

  // Stuck Self-RSI fixer (> 2h stale mtime and updatedAt).
  writeJson(
    path.join(projA, ".rudder", "runs", "self-rsi-request-abc123", "run.json"),
    {
      id: "self-rsi-request-abc123",
      status: "running",
      createdAt: now - 4 * HOUR_MS,
      updatedAt: now - 3 * HOUR_MS,
      process: { pid: 1002 },
    },
    now - 3 * HOUR_MS,
  );

  // Completed Self-RSI fixer inside the 7-day window.
  writeJson(
    path.join(projA, ".rudder", "runs", "self-rsi-request-done1", "run.json"),
    {
      id: "self-rsi-request-done1",
      status: "completed",
      createdAt: now - 2 * DAY_MS,
      updatedAt: now - 2 * DAY_MS,
    },
    now - 2 * DAY_MS,
  );

  // Zombie run: claims running, dead PID.
  writeJson(
    path.join(projA, ".rudder", "runs", "run-zombie", "run.json"),
    {
      id: "run-zombie",
      status: "running",
      createdAt: now - 30 * 60_000,
      updatedAt: now - 30 * 60_000,
      process: { pid: 9999 },
    },
    now - 30 * 60_000,
  );

  // Stale workspace (> 24h old, not owned by an active run) and fresh workspace (< 24h old).
  makeDir(path.join(projA, ".rudder-workspaces", "proj-a-1234567890", "ws-stale-1"), now - 3 * DAY_MS);
  makeDir(path.join(projA, ".rudder-workspaces", "proj-a-1234567890", "ws-fresh-1"), now - 2 * HOUR_MS);

  // Project B: flat workspace layout, inactive (old run outside window), no auto-ship.
  const projB = path.join(codeDir, "proj-b");
  writeJson(path.join(projB, ".rudder", "policy.json"), { tier1AutoShip: false });
  writeJson(
    path.join(projB, ".rudder", "runs", "old-run", "run.json"),
    { id: "old-run", status: "completed", createdAt: now - 20 * DAY_MS, updatedAt: now - 20 * DAY_MS },
    now - 20 * DAY_MS,
  );
  makeDir(path.join(projB, ".rudder-workspaces", "ws-flat-stale"), now - 4 * DAY_MS);

  // Batched eval candidates stored under homeDir.
  writeJson(path.join(homeDir, ".rudder", "self-rsi", "batched-candidates.json"), {
    updatedAt: new Date(now).toISOString(),
    candidates: [{ key: "k1" }, { key: "k2" }, { key: "k3" }],
  });

  const alivePids = new Set([1001, 1002]);
  const metrics = collectFleetMetrics({
    homeDir,
    codeDir,
    now,
    windowMs: 7 * DAY_MS,
    alive: (pid) => alivePids.has(pid),
  });

  assert.deepEqual(metrics.contextHealth.oversizedFiles, [
    { project: "proj-a", file: "AGENTS.md", bytes: 16385, limitBytes: 16384 },
    { project: "proj-a", file: "RUDDER.md", bytes: 4097, limitBytes: 4096 },
  ]);
  // 4 real workspaces: run-live (active -> not stale), ws-stale-1 (stale), ws-fresh-1 (fresh), ws-flat-stale (stale).
  // .warm and run-live.fork must be ignored.
  assert.equal(metrics.contextHealth.totalWorkspaces, 4);
  assert.equal(metrics.contextHealth.staleWorkspaces, 2);
  assert.equal(metrics.contextHealth.zombieRuns, 1);

  assert.equal(metrics.autonomy.activeProjects, 1);
  assert.equal(metrics.autonomy.autoShipProjects, 1);
  assert.equal(metrics.autonomy.runsInWindow, 4);
  assert.equal(metrics.autonomy.stuckRuns, 1);

  assert.equal(metrics.selfRsi.fixerRunsInWindow, 2);
  assert.equal(metrics.selfRsi.stuckFixers, 1);
  assert.equal(metrics.selfRsi.batchedEvalCandidates, 3);
});

test("Self-RSI v2 classifies eval_noise vs product_bug vs p0_outage and batches eval noise up to cap 200", (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-rsi-batch-"));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

  const evalNoiseBash = "1 new eval failure(s): no_silent_tool_failure via Bash (1). Recorded at 2026-12-13T10:00:00.000Z in ~/.rudder/evals/results.jsonl. Source rows: evr_1111aaaa.";
  const evalNoiseSearch = "2 new eval failure(s): web_search_worked via search_web (2). Recorded at 2026-12-13T10:05:00.000Z in ~/.rudder/evals/results.jsonl. Source rows: evr_2222bbbb.";
  const p0Health = "health failed (503)";
  const p0UiJs = "UI errors (1 JS, 0 5xx)";
  const p0Ui5xx = "UI errors (0 JS, 2 5xx)";
  const p0Burst = "Product actions: send:not_submitted (4), model_switch:request_failed:x (1)";
  const ghIssue = "1 new GitHub issue(s): #412";
  const visualBug = "UI errors (0 JS, 0 5xx, mobile:horizontal_overflow)";
  const singleAction = "Product actions: send:not_submitted (1)";
  const customEval = "1 new eval failure(s): verified_before_claiming_done via turn_end (1). Recorded at 2026-12-13T10:00:00.000Z in ~/.rudder/evals/results.jsonl.";

  assert.equal(classifyFinding(evalNoiseBash), "eval_noise");
  assert.equal(classifyFinding(evalNoiseSearch), "eval_noise");
  assert.equal(classifyFinding(p0Health), "p0_outage");
  assert.equal(classifyFinding(p0UiJs), "p0_outage");
  assert.equal(classifyFinding(p0Ui5xx), "p0_outage");
  assert.equal(classifyFinding(p0Burst), "p0_outage");
  assert.equal(classifyFinding(ghIssue), "product_bug");
  assert.equal(classifyFinding(visualBug), "product_bug");
  assert.equal(classifyFinding(singleAction), "product_bug");
  assert.equal(classifyFinding(customEval), "product_bug");

  assert.equal(isImmediateAutoFixFinding(evalNoiseBash), false);
  assert.equal(isImmediateAutoFixFinding(visualBug), false);
  assert.equal(isImmediateAutoFixFinding(singleAction), false);
  assert.equal(isImmediateAutoFixFinding(p0Health), true);
  assert.equal(isImmediateAutoFixFinding(p0Burst), true);
  assert.equal(isImmediateAutoFixFinding(ghIssue), true);

  const triaged = triageFindings([evalNoiseBash, evalNoiseSearch, p0Health, ghIssue, visualBug]);
  assert.deepEqual(triaged.immediate, [p0Health, ghIssue]);
  assert.deepEqual(triaged.batched, [evalNoiseBash, evalNoiseSearch]);
  assert.deepEqual(triaged.deferred, [visualBug]);

  // Deduplication across timestamps and capping at 200 entries.
  const firstBatch = appendBatchedCandidates(stateDir, [evalNoiseBash, evalNoiseSearch], { now: 1_000_000 });
  assert.equal(firstBatch.total, 2);
  const repeatBash = "3 new eval failure(s): no_silent_tool_failure via Bash (3). Recorded at 2026-12-13T12:00:00.000Z in ~/.rudder/evals/results.jsonl. Source rows: evr_3333cccc.";
  const deduped = appendBatchedCandidates(stateDir, [repeatBash], { now: 2_000_000 });
  assert.equal(deduped.total, 2);
  const bashEntry = deduped.candidates.find((c) => c.finding.includes("no_silent_tool_failure via Bash"));
  assert.equal(bashEntry.occurrences, 2);
  assert.deepEqual(bashEntry.sourceRows, ["evr_1111aaaa", "evr_3333cccc"]);

  const many = Array.from({ length: 225 }, (_, i) => `1 new eval failure(s): no_silent_tool_failure via tool_${i} (1). Recorded at 2026-12-13T13:00:00.000Z in ~/.rudder/evals/results.jsonl.`);
  const capped = appendBatchedCandidates(stateDir, many, { now: 3_000_000 });
  assert.equal(capped.total, 200);
  const persisted = JSON.parse(fs.readFileSync(path.join(stateDir, "batched-candidates.json"), "utf8"));
  assert.equal(persisted.candidates.length, 200);
});

test("Self-RSI v2 skips dispatch for eval_noise, enforces concurrency guard, and adds anti-eval-churn rule", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-rsi-dispatch-v2-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const projectDir = path.join(root, "project");
  const stateDir = path.join(root, "state");
  fs.mkdirSync(path.join(projectDir, ".rudder", "steer-receipts"), { recursive: true });
  const now = Date.UTC(2026, 11, 13, 15, 0, 0);

  // 1. eval_noise does NOT dispatch a fixer and instead appends to batched-candidates.json.
  const state = {
    pendingFindings: [
      "1 new eval failure(s): web_search_worked via search_web (1). Recorded at 2026-12-13T11:00:00.000Z in ~/.rudder/evals/results.jsonl.",
    ],
  };
  const noiseResult = await dispatchFindings({
    state,
    findings: [
      "1 new eval failure(s): no_silent_tool_failure via Bash (1). Recorded at 2026-12-13T14:55:00.000Z in ~/.rudder/evals/results.jsonl.",
    ],
    projectDir,
    workerDir: WORKER_DIR,
    stateDir,
    now,
    receiptWaitMs: 0,
    saveState: () => {},
  });
  assert.equal(noiseResult, null);
  assert.deepEqual(state.pendingFindings, []);
  const batched = JSON.parse(fs.readFileSync(path.join(stateDir, "batched-candidates.json"), "utf8"));
  assert.equal(batched.candidates.length, 2);

  // 2. Active self-rsi-request-* fixer updated within 2h blocks another fixer pileup.
  const activeRunFile = path.join(projectDir, ".rudder", "runs", "self-rsi-request-live1", "run.json");
  writeJson(activeRunFile, {
    id: "self-rsi-request-live1",
    status: "running",
    updatedAt: now - 30 * 60_000,
    process: { pid: 4242 },
  }, now - 30 * 60_000);
  assert.equal(findActiveFixerRun(projectDir, { now, alive: (pid) => pid === 4242 })?.runId, "self-rsi-request-live1");

  const guarded = await dispatchFindings({
    state,
    findings: ["health failed (503)"],
    projectDir,
    workerDir: WORKER_DIR,
    stateDir,
    now,
    receiptWaitMs: 0,
    alive: (pid) => pid === 4242,
    saveState: () => {},
  });
  assert.equal(guarded, "active-fixer");
  assert.deepEqual(state.pendingFindings, ["health failed (503)"]);

  // 3. Once the existing fixer is stale (> 2h) or dead, a p0_outage dispatches with the anti-eval-churn prompt rule.
  writeJson(activeRunFile, {
    id: "self-rsi-request-live1",
    status: "running",
    updatedAt: now - 3 * HOUR_MS,
    process: { pid: 4242 },
  }, now - 3 * HOUR_MS);
  assert.equal(findActiveFixerRun(projectDir, { now, alive: (pid) => pid === 4242 }), null);

  let savedRequest = null;
  const dispatched = await dispatchFindings({
    state,
    findings: [],
    projectDir,
    workerDir: WORKER_DIR,
    stateDir,
    now,
    receiptWaitMs: 100,
    alive: (pid) => pid === 4242,
    saveState: ({ fixRequest }) => {
      savedRequest = fixRequest;
      writeJson(path.join(projectDir, ".rudder", "steer-receipts", `${fixRequest.id}.json`), {
        status: "delivered",
      });
    },
  });
  assert.equal(dispatched, "dispatched");
  assert.ok(savedRequest?.id);

  const prompt = fixInstruction(savedRequest, true);
  assert.ok(
    prompt.includes("Never cut a standalone release solely to tweak regex filters in evals.mjs or self-rsi scripts; batch eval-filter refinements for review."),
  );
  assert.doesNotMatch(prompt, /\u2014/);
});
