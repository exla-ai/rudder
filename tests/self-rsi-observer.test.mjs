import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createSelfRsiObserver } from "../cloud/worker/self-rsi-observer.mjs";
import { dispatchFindings, evaluateActions, readProductEvaluation } from "../scripts/self-rsi-evaluation.mjs";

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
