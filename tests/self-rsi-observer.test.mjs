import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createEvalsManager } from "../cloud/worker/evals.mjs";
import { createSelfRsiObserver } from "../cloud/worker/self-rsi-observer.mjs";
import {
  dispatchFindings, evalFailureFinding, evaluateActions, evaluateEvalResults, fixerRequests, readEvalResults,
  readProductEvaluation, readReleaseApproval,
} from "../scripts/self-rsi-evaluation.mjs";
import { inspectRudderPage } from "../scripts/self-rsi-ui.mjs";

test("Self-RSI records typed evidence from agent and helper traces without storing trace text", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-self-rsi-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const rsi = createSelfRsiObserver({ home });
  const now = 10_000_000;
  const snapshot = { workspaceId: "workspace" };
  const agent = { id: "private-run-title" };
  const missing = { role: "tool", ts: now - 5, tool: { name: "Read", isError: true, output: "ENOENT /private/file" } };
  rsi.observeTrace({ snapshot, agent, messages: [
    { role: "tool", ts: now - 10, tool: { name: "Read", isError: false, output: "Example docs say HTTP 500 and ENOENT" } },
    { role: "assistant", ts: now - 20, text: "The model is not supported" },
    { role: "system", kind: "notice", level: "error", ts: now - 1, text: "The model private-model is not supported when using Codex" },
    { role: "tool", ts: now - 100, subagent: { messages: [missing] } },
    { role: "system", kind: "notice", stopped: true, ts: now - 20, text: "Stopped" },
  ] }, now);
  rsi.observeTrace({ snapshot, agent: { id: "missing-run" }, messages: null }, now);
  rsi.finishScan(now);

  const dir = path.join(home, ".rudder", "self-rsi");
  const text = fs.readFileSync(path.join(dir, "traces.json"), "utf8");
  assert.doesNotMatch(text, /private|ENOENT|HTTP 500/);
  const product = readProductEvaluation(dir, now - 30, now);
  assert.deepEqual(product.traces.counts, { provider_model_unavailable: 1, agent_file_missing: 1, trace_turn_stopped: 1 });
  assert.equal(product.traces.agents, 2);
  assert.equal(product.traces.traces, 1);
  assert.equal(product.traces.unavailable, 1);
  assert.equal(product.traces.helperTraces, 1);
  assert.equal(product.traces.newProviderRefusals, 1);
  assert.equal(readProductEvaluation(dir, now, now, now - 30).traces.newProviderRefusals, 1);
  assert.equal(product.actions.coverage, "no-observations");
  assert.equal(readProductEvaluation(dir, now, now + 61 * 60_000).traces.coverage, "stale");
});

test("a receipt can resolve a pending send without inventing turn confirmation", () => {
  const now = 10_000_000;
  const settled = randomUUID();
  const waiting = randomUUID();
  const lines = [
    { ts: now - 90_000, action: "send", outcome: "pending", requestId: settled },
    { ts: now - 80_000, action: "send", outcome: "pending", requestId: waiting },
    { ts: now - 70_000, action: "send", outcome: "accepted", reason: "delivery_receipt", requestId: settled },
    { ts: now - 60_000, action: "interrupt", outcome: "accepted" },
    { ts: now - 50_000, action: "file_open", outcome: "failed", reason: "missing" },
    { ts: now - 30_000, action: "model_switch", outcome: "failed", reason: "request_failed", model: "gpt-6.2-astra" },
    { ts: now - 20_000, action: "model_switch", outcome: "accepted", source: "usage_restore", model: "gpt-6.2-sol" },
  ].map(JSON.stringify).join("\n");

  const result = evaluateActions(lines, now - 85_000, now);
  assert.deepEqual(result.counts.send, { pending: 1, accepted: 1 });
  assert.deepEqual(result.counts.interrupt, { accepted: 1 });
  assert.deepEqual(result.automaticModelSwitches, { usage_restore: { accepted: 1 } });
  assert.deepEqual(result.anomalies, {
    "file_open:missing": 1,
    "model_switch:request_failed:gpt-6.2-astra": 1,
    "send:receipt_unobserved": 1,
  });
  assert.equal(evaluateActions("\n", now - 85_000, now).coverage, "no-observations");
});

test("fixer waits for the owning dashboard receipt and retries an explicit rejection", async (t) => {
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-self-rsi-dispatch-"));
  t.after(() => fs.rmSync(projectDir, { recursive: true, force: true }));
  const rudderDir = path.join(projectDir, ".rudder");
  const receipts = path.join(rudderDir, "steer-receipts");
  fs.mkdirSync(receipts, { recursive: true });
  const workerDir = fileURLToPath(new URL("../cloud/worker/", import.meta.url));
  const state = {};
  const ids = [];
  const options = {
    state, projectDir, workerDir, now: 20_000_000,
    saveState: ({ fixRequest }) => {
      ids.push(fixRequest.id);
      fs.writeFileSync(path.join(receipts, `${fixRequest.id}.json`), JSON.stringify(ids.length === 1
        ? { status: "failed", code: "not_running" }
        : { status: "delivered", run: "fixer" }));
    },
  };
  assert.equal(await dispatchFindings({ ...options, findings: ["send:not_submitted"] }), "dispatch-rejected:not_running");
  assert.equal(state.lastDispatchAt, undefined);
  assert.deepEqual(state.pendingFindings, ["send:not_submitted"]);
  assert.equal(await dispatchFindings({ ...options, findings: [] }), "dispatched");
  assert.notEqual(ids[0], ids[1]);
  assert.equal(state.lastDispatchAt, options.now);
  assert.equal(await dispatchFindings({ ...options, findings: ["new signal"] }), "cooldown");
  assert.equal(ids.length, 2);
});

test("self-RSI detects a quick usage restore after a manual model selection", () => {
  const now = 10_000_000;
  const switchTo = (runId, ts, source, model, outcome = "accepted") =>
    ({ action: "model_switch", runId, ts, source, model, outcome });
  const lines = [
    switchTo("run-a", now - 16_000, "app", "gpt-6.2-astra"),
    switchTo("run-b", now - 14_000, "app", "gpt-6.2-astra"),
    switchTo("run-c", now - 9_000, "app", "gpt-6.2-astra", "pending"),
    switchTo("run-b", now - 8_000, "usage_fallback", "gpt-6.2-sol"),
    switchTo("run-a", now - 7_000, "usage_restore", "gpt-6.2-sol"),
    switchTo("run-b", now - 6_000, "usage_restore", "gpt-6.2-astra"),
    switchTo("run-c", now - 3_000, "usage_restore", "gpt-6.2-sol"),
  ].map(JSON.stringify).join("\n");
  assert.deepEqual(evaluateActions(lines, now - 10_000, now).anomalies, {
    "model_switch:manual_selection_quickly_reverted": 1,
  });
});

test("a provider refusal stays in the trace report after later scans and a worker restart", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-self-rsi-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, ".rudder", "self-rsi");
  const snapshot = { workspaceId: "workspace" };
  const agent = { id: "run" };
  const now = 10_000_000;
  const refusal = { role: "system", kind: "notice", level: "error", ts: now - 600_000, text: "model_not_found" };
  const stopped = (ts) => ({ role: "system", kind: "notice", stopped: true, ts, text: "Stopped" });
  let rsi = createSelfRsiObserver({ home });
  rsi.finishScan(now - 595_000);
  rsi.observeTrace({ snapshot, agent, messages: [refusal] }, now - 590_000);
  rsi.finishScan(now - 590_000);
  assert.equal(readProductEvaluation(dir, now, now, now - 595_000).traces.newProviderRefusals, 1);

  // The refusal has left the agent's newest messages, and a commoner finding fills the scan.
  const later = Array.from({ length: 45 }, (_, index) => stopped(now - 1_000 + index));
  rsi.observeTrace({ snapshot, agent, messages: later }, now);
  rsi.finishScan(now);
  rsi.observeTrace({ snapshot, agent, messages: later }, now);
  rsi.finishScan(now);
  let traces = readProductEvaluation(dir, now, now, now - 700_000).traces;
  assert.deepEqual(traces.counts, { provider_model_unavailable: 1, trace_turn_stopped: 45 });
  assert.equal(traces.newProviderRefusals, 1);

  rsi = createSelfRsiObserver({ home });
  rsi.finishScan(now + 1);
  traces = readProductEvaluation(dir, now, now + 1, now - 700_000).traces;
  assert.equal(traces.newProviderRefusals, 1);
  assert.equal(readProductEvaluation(dir, now, now + 1, now - 590_000).traces.newProviderRefusals, 0);
  rsi.finishScan(now + 61 * 60_000);
  assert.deepEqual(readProductEvaluation(dir, now, now + 61 * 60_000).traces.counts, {});
});

test("every eval row since the last run is checked and a repeated failure is reported once", () => {
  const row = (ts, messageId, pass = true, toolName = "exec") =>
    JSON.stringify({ ts, evalId: "no_silent_tool_failure", workspaceId: "w", runId: "r", messageId, toolName, pass });
  const rows = Array.from({ length: 800 }, (_, index) => row(1_000 + index, `m${index}`));
  rows[10] = row(1_010, "m10", false);
  rows[20] = row(1_020, "m20", false, "private tool/name");
  const first = evaluateEvalResults(rows.join("\n"), 1_000);
  assert.equal(first.checked, 799);
  assert.equal(first.coverage, "complete");
  assert.equal(first.latestTs, 1_799);
  assert.equal(evalFailureFinding(first),
    "2 new eval failure(s): no_silent_tool_failure via exec (1), no_silent_tool_failure via private_tool_name (1). " +
    "Recorded from 1970-01-01T00:00:01.010Z through 1970-01-01T00:00:01.020Z in ~/.rudder/evals/results.jsonl.");

  // The evals engine judged the same tool call again, and older rows rotated out.
  const next = [row(2_000, "m10", false), row(2_001, "m900", false), row(1e20, "invalid-time", false), "{torn"].join("\n");
  const second = evaluateEvalResults(next, first.latestTs, first.seenFailures);
  assert.deepEqual([second.failures, second.repeats, second.malformed], [1, 1, 2]);
  assert.equal(second.firstFailureTs, 2_001);
  assert.equal(second.lastFailureTs, 2_001);
  assert.equal(second.coverage, "rows-rotated-out");
  assert.equal(evaluateEvalResults(null, 5).coverage, "no-results");
});

// 2026-12-12: a Claude fixer replayed the row it was sent (gone from the
// 1500-row results file by then) and reproduced the bug it fixed. Both calls
// opened the next Self-RSI request, which found nothing but its predecessor.
// 2026-12-13: the worker stamp meant for that never reached the home, which
// stays on its worker until the user updates it, and two more fixers each
// opened the next request by printing their predecessor's transcript. The
// monitor now reads the fixer's run record itself.
test("a fixer's own failing calls stay graded and never open another request", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-eval-fixer-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dataDir = path.join(home, ".rudder", "evals");
  const resultsFile = path.join(dataDir, "results.jsonl");
  const project = { workspaceId: "workspace", dir: home };
  const manager = createEvalsManager({ dataDir, home, projects: () => [project] });
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.UTC(2026, 11, 12, 12) });

  async function scan(id, task, calls) {
    const session = randomUUID();
    const cwd = path.join(home, "ws", id);
    const record = { id, task, backend: "claude", status: "running", workspace: { path: cwd }, session: { nativeSessionId: session } };
    fs.mkdirSync(path.join(home, ".rudder", "runs", id), { recursive: true });
    fs.writeFileSync(path.join(home, ".rudder", "runs", id, "run.json"), JSON.stringify(record));
    const timestamp = new Date().toISOString();
    const lines = calls.flatMap(([callId, command, output]) => [
      { type: "assistant", uuid: randomUUID(), timestamp, message: { role: "assistant", model: "claude-opus-5-5", content: [{ type: "tool_use", id: callId, name: "Bash", input: { command } }] } },
      { type: "user", uuid: randomUUID(), timestamp, message: { role: "user", content: [{ type: "tool_result", tool_use_id: callId, content: output, is_error: false }] } },
    ]);
    const dir = path.join(home, ".claude", "projects", cwd.replace(/[^A-Za-z0-9-]/g, "-"));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${session}.jsonl`), lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
    manager.observeProjects([{ ...project, agents: [{ id, task, backend: "claude" }] }]);
    t.mock.timers.tick(5_000);
    await new Promise(setImmediate);
    return manager.summary().results.filter((row) => row.runId === id);
  }

  const diagnostic = "mkdir: cannot create directory '/mnt/data': Permission denied";
  const [original] = await scan("ordinary", "Build the canvas", [["toolu_original01", "mkdir -p /mnt/data && npm i", diagnostic]]);
  assert.equal(original.pass, false);
  const first = evaluateEvalResults(fs.readFileSync(resultsFile, "utf8"));
  const finding = evalFailureFinding(first);
  assert.ok(finding.includes(original.id));

  // The request the fixer gets is the one the monitor queues.
  const dispatched = dispatchFindings({
    state: {}, findings: [finding], projectDir: home, now: Date.now(), receiptWaitMs: 1_000, saveState: () => {},
    workerDir: fileURLToPath(new URL("../cloud/worker/", import.meta.url)),
  });
  await new Promise(setImmediate);
  t.mock.timers.tick(1_000);
  assert.equal(await dispatched, "awaiting-dashboard-receipt");
  const [queued] = fs.readdirSync(path.join(home, ".rudder", "steer"));
  const { requestId, instruction } = JSON.parse(fs.readFileSync(path.join(home, ".rudder", "steer", queued), "utf8"));

  // The source row has rotated out of the results file before the fixer starts.
  fs.writeFileSync(resultsFile, "");
  // The dashboard frames the instruction as an objective and keeps it whole below.
  const task = `Objective: ${instruction.slice(0, 160)}...\nDone when: the task is implemented and works as asked\n\n${instruction}`;
  const fixer = await scan("fixer", task, [
    ["toolu_replay0001", "python3 -c \"print(open('replay.out').read())\"", `"exit_code": 1\n${diagnostic}`],
    ["toolu_repro00001", "npx -y prettier --version", "sh: 1: prettier: Permission denied\nexit=127"],
  ]);
  assert.equal(fixer.length, 2);
  for (const row of fixer) assert.equal(row.pass, false, row.messageId);
  const [later] = await scan("later", "Build the canvas again", [["toolu_later00001", "mkdir -p /mnt/data", diagnostic]]);
  // The fixer's chat is closed on a dashboard before the monitor's next run.
  fs.mkdirSync(path.join(home, ".rudder", "closed"));
  fs.renameSync(path.join(home, ".rudder", "runs", "fixer"), path.join(home, ".rudder", "closed", "fixer"));

  assert.equal(fixerRequests(home)("fixer"), requestId);
  assert.equal(fixerRequests(home)("later"), null);
  const next = readEvalResults(resultsFile, first.latestTs, first.seenFailures, home);
  assert.deepEqual([next.checked, next.failures, next.investigationMatches], [3, 3, 2]);
  assert.equal(evalFailureFinding(next), `1 new eval failure(s): no_silent_tool_failure via Bash (1). Recorded at ${new Date(later.ts).toISOString()} in ~/.rudder/evals/results.jsonl. Source rows: ${later.id}.`);
  assert.equal(evalFailureFinding(evaluateEvalResults(fixer.map((row) => JSON.stringify(row)).join("\n"), 0, [], fixerRequests(home))), null);
});

test("equal eval counts from separate scans keep their row times through the fixer cooldown", async (t) => {
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-self-rsi-cooldown-"));
  t.after(() => fs.rmSync(projectDir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(projectDir, ".rudder"));
  const workerDir = fileURLToPath(new URL("../cloud/worker/", import.meta.url));
  const start = Date.UTC(2026, 11, 9, 17);
  const state = { lastDispatchAt: start };
  const options = { state, projectDir, workerDir, saveState: () => {}, receiptWaitMs: 0 };

  for (const minute of [2, 32]) {
    const ts = start + minute * 60_000;
    const row = { ts, evalId: "no_silent_tool_failure", toolName: "exec", pass: false, messageId: `m${minute}` };
    const finding = evalFailureFinding(evaluateEvalResults(JSON.stringify(row)));
    assert.equal(await dispatchFindings({ ...options, findings: [finding], now: ts + 29 * 60_000 }), "cooldown");
  }

  assert.equal(await dispatchFindings({ ...options, findings: [], now: start + 2 * 60 * 60_000 }), "awaiting-dashboard-receipt");
  const inbox = path.join(projectDir, ".rudder", "steer");
  const [file] = fs.readdirSync(inbox);
  const { instruction } = JSON.parse(fs.readFileSync(path.join(inbox, file), "utf8"));
  assert.equal(instruction.match(/no_silent_tool_failure via exec/g)?.length, 2);
  assert.match(instruction, /2026-12-09T17:02:00.000Z/);
  assert.match(instruction, /2026-12-09T17:32:00.000Z/);
});

test("a late monitor run still counts actions since the run before it", () => {
  const now = 10_000_000_000;
  const lines = [
    JSON.stringify({ ts: now - 80 * 60_000, action: "send", outcome: "failed", reason: "not_submitted" }),
    "{torn",
    JSON.stringify({ ts: now - 100 * 60_000, action: "send", outcome: "failed", reason: "not_submitted" }),
  ].join("\n");
  const result = evaluateActions(lines, now - 90 * 60_000, now);
  assert.deepEqual(result.anomalies, { "send:not_submitted": 1 });
  assert.equal(result.malformed, 1);
});

test("a fixer release grant applies only to the approved checkout and repository", (t) => {
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-self-rsi-grant-"));
  t.after(() => fs.rmSync(projectDir, { recursive: true, force: true }));
  const file = path.join(projectDir, "release-approval.json");
  assert.equal(readReleaseApproval(file, projectDir, "exla-ai/rudder"), false);
  fs.writeFileSync(file, JSON.stringify({ projectDir, repository: "exla-ai/rudder" }));
  assert.equal(readReleaseApproval(file, projectDir, "exla-ai/rudder"), true);
  assert.equal(readReleaseApproval(file, projectDir, "someone/rudder"), false);
  assert.equal(readReleaseApproval(file, path.dirname(projectDir), "exla-ai/rudder"), false);
});

test("an unanswered fixer request is taken back and reissued with when its signals were seen", async (t) => {
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-self-rsi-dispatch-"));
  t.after(() => fs.rmSync(projectDir, { recursive: true, force: true }));
  const inbox = path.join(projectDir, ".rudder", "steer");
  fs.mkdirSync(inbox, { recursive: true });
  const workerDir = fileURLToPath(new URL("../cloud/worker/", import.meta.url));
  const state = {};
  const start = Date.UTC(2026, 11, 9, 10);
  const options = { state, projectDir, workerDir, saveState: () => {}, receiptWaitMs: 50 };
  assert.equal(await dispatchFindings({ ...options, findings: ["old signal"], now: start }), "awaiting-dashboard-receipt");
  const first = state.fixRequest.id;
  const queuedFirst = fs.readdirSync(inbox)[0];
  const firstInstruction = JSON.parse(fs.readFileSync(path.join(inbox, queuedFirst), "utf8")).instruction;
  assert.match(firstInstruction, /Leave the verified changes ready for integration/);
  assert.doesNotMatch(firstInstruction, /authorizes you to integrate, push, and deploy/);
  assert.equal(await dispatchFindings({ ...options, findings: ["new signal"], now: start + 30 * 60_000 }), "awaiting-dashboard-receipt");
  assert.equal(state.fixRequest.id, first);
  assert.equal(fs.readdirSync(inbox).length, 1);

  const later = start + 2 * 60 * 60_000;
  assert.equal(await dispatchFindings({ ...options, findings: [], now: later, releaseApproved: true }), "awaiting-dashboard-receipt");
  assert.notEqual(state.fixRequest.id, first);
  assert.deepEqual(state.fixRequest.findings, ["old signal", "new signal"]);
  assert.deepEqual(state.pendingFindings, []);
  const queued = fs.readdirSync(inbox);
  assert.equal(queued.length, 1);
  assert.ok(queued[0].endsWith(`-${state.fixRequest.id}.json`));
  const { instruction } = JSON.parse(fs.readFileSync(path.join(inbox, queued[0]), "utf8"));
  assert.match(instruction, /owner authorizes you to integrate, push, and deploy/);
  assert.match(instruction, new RegExp(`request ${state.fixRequest.id} .*first queued findings at 2026-12-09T10:00:00.000Z and created this request at 2026-12-09T12:00:00.000Z`));
  const receipt = JSON.parse(fs.readFileSync(path.join(projectDir, ".rudder", "steer-receipts", `${first}.json`), "utf8"));
  assert.equal(receipt.withdrawn, true);
});

test("the browser check waits for the account screen and flags a shell that never reaches one", async () => {
  const page = (views) => ({ evaluate: async () => structuredClone(views.length > 1 ? views.shift() : views[0]), waitForTimeout: async () => {} });
  const loading = { state: "unknown", issues: [] };
  assert.deepEqual(await inspectRudderPage(page([loading, loading, { state: "signed-out", issues: [] }])),
    { state: "signed-out", issues: [] });
  assert.deepEqual(await inspectRudderPage(page([loading]), 0), { state: "unknown", issues: ["account_state_unresolved"] });
  assert.deepEqual(await inspectRudderPage(page([{ state: "unknown", issues: ["main_not_visible"] }]), 0),
    { state: "unknown", issues: ["main_not_visible"] });
});
