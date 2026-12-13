import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createSelfRsiActions, rsiRunId, RSI_RECEIPT } from "../cloud/worker/self-rsi-actions.mjs";
import { actionFindingSignals, evaluateActions } from "../scripts/self-rsi-evaluation.mjs";

const workspaceId = "private-workspace-id";
const runId = "private-run-title";
const requestId = "76c109b8-d3a7-49a2-b661-34620d960efb";

function fixture(t, maxBytes, enabled = () => true) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "self-rsi-actions-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const repo = path.join(home, "repo");
  const receipts = path.join(repo, ".rudder", "steer-receipts");
  fs.mkdirSync(receipts, { recursive: true });
  const file = path.join(home, ".rudder", "self-rsi", "actions.jsonl");
  const actions = createSelfRsiActions({ home, projectDir: () => repo, log: () => {}, maxBytes, enabled });
  return {
    ...actions,
    file,
    read: () => fs.readFileSync(file, "utf8"),
    receipt: (data) => fs.writeFileSync(path.join(receipts, `${requestId}.json`), JSON.stringify(data)),
  };
}

test("a queued send keeps one pending observation and records the dashboard's late refusal code", async (t) => {
  const { observeRpc, pollReceipts, receipt, read, file } = fixture(t);
  const params = { workspaceId, runId, requestId, text: "a private prompt" };
  const result = { status: "queued", requestId };
  assert.equal(await observeRpc("send", params, () => result), result);
  await observeRpc("send", params, () => result);
  receipt({ status: "processing" });
  pollReceipts();
  assert.equal(read().trim().split("\n").length, 1);
  receipt({ status: "failed", code: "not_submitted", error: "private dashboard error" });
  pollReceipts();
  await observeRpc("send", params, () => result);
  pollReceipts();
  const saved = read();
  const rows = saved.trim().split("\n").map(JSON.parse);
  assert.deepEqual(rows.map(({ outcome, reason }) => [outcome, reason]), [
    ["pending", "receipt_pending"],
    ["failed", "not_submitted"],
  ]);
  for (const row of rows) {
    assert.equal(row.action, "send");
    assert.equal(row.requestId, requestId);
    assert.equal(row.runId, rsiRunId(workspaceId, runId));
  }
  assert.notEqual(rsiRunId(workspaceId, runId), rsiRunId("other-workspace", runId));
  assert.doesNotMatch(saved, /private/);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

// 12-11 to 12-13: every send:refused row was the dashboard refusing a chat
// whose provider usage limit was spent on every signed-in account, and three
// of them started paid Self-RSI fixer runs.
test("a provider usage limit is recorded as its own rejection and is not a product finding", async (t) => {
  const { observeRpc, pollReceipts, receipt, read } = fixture(t);
  const params = { workspaceId, runId, requestId, text: "a private prompt" };
  await observeRpc("send", params, () => ({ status: "queued", requestId }));
  receipt({ status: "failed", code: "usage_limit", error: "This account has reached its usage limit." });
  pollReceipts();
  await observeRpc("send", { ...params, requestId: undefined }, () => ({ ok: false, status: "refused", code: "refused", error: "private" }));
  const rows = read().trim().split("\n").map(JSON.parse);
  assert.deepEqual(rows.map(({ outcome, reason }) => [outcome, reason]), [
    ["pending", "receipt_pending"],
    ["rejected", "usage_limit"],
    ["rejected", "refused"],
  ]);
  const { anomalies } = evaluateActions(read(), 0, Date.now() + 1000);
  assert.deepEqual(anomalies, { "send:usage_limit": 1, "send:refused": 1 });
  assert.deepEqual(actionFindingSignals(anomalies), [["send:refused", 1]]);
});

test("interrupt and model receipts keep their observed phase, and file failures keep only their code", async (t) => {
  const { observeRpc, read } = fixture(t);
  const target = { workspaceId, runId };
  const delivered = () => ({ status: "delivered" });
  await observeRpc("keys", { ...target, keys: "esc" }, delivered);
  await observeRpc("agentModel", { ...target, model: "gpt-6.2-astra", account: "private-account" }, delivered);
  await observeRpc("agentModel", { ...target, model: "gpt-6.2-sol" }, delivered, "usage_restore");
  const request = { runId, path: "/private/location" };
  await observeRpc("fileRef", { workspaceId, request }, () => ({ text: "private file" }));
  await observeRpc("fileRef", { workspaceId, request: { ...request, knownRevision: "abc" } }, delivered);
  await observeRpc("fileRef", { workspaceId, request: { ...request, download: true } }, delivered);
  await observeRpc("keys", { ...target, keys: "enter" }, delivered);
  const missing = Object.assign(new Error("could not find /private/location"), { code: "missing" });
  await assert.rejects(observeRpc("fileRef", { workspaceId, request }, () => { throw missing; }), (error) => error === missing);
  const saved = read();
  assert.deepEqual(saved.trim().split("\n").map(JSON.parse).map(({ action, outcome, reason, model, source }) => [action, outcome, reason, model, source]), [
    ["interrupt", "accepted", "escape_receipt", undefined, undefined],
    ["model_switch", "accepted", "delivery_receipt", "gpt-6.2-astra", "app"],
    ["model_switch", "accepted", "delivery_receipt", "gpt-6.2-sol", "usage_restore"],
    ["file_open", "confirmed", "file_read", undefined, undefined],
    ["file_open", "failed", "missing", undefined, undefined],
  ]);
  assert.doesNotMatch(saved, /private/);
});

test("homes without a Self-RSI run do not record product actions", async (t) => {
  const { observeRpc, file } = fixture(t, undefined, () => false);
  const result = { status: "delivered" };
  assert.equal(await observeRpc("send", { workspaceId, runId, requestId }, () => result), result);
  assert.equal(fs.existsSync(file), false);
});

test("only a request's own transcript evidence confirms a send", async (t) => {
  const { observeRpc, pollReceipts, receipt, read } = fixture(t);
  const params = { workspaceId, runId, text: "private prompt" };
  const anotherId = "475a0884-d0d3-427a-94a1-c99842188517";
  const checked = { status: "delivered", [RSI_RECEIPT]: { requestId: anotherId, evidence: "transcript_observed" } };
  assert.equal(await observeRpc("send", params, () => checked), checked);
  assert.deepEqual(JSON.parse(JSON.stringify(checked)), { status: "delivered" });
  await observeRpc("send", { ...params, requestId }, () => ({ status: "queued", requestId }));
  receipt({ status: "delivered", evidence: "transcript_observed" });
  pollReceipts();
  await observeRpc("send", params, () => ({ status: "delivered" }));
  await observeRpc("keys", { ...params, keys: "esc" }, () => checked);
  assert.deepEqual(read().trim().split("\n").map(JSON.parse).map(({ action, outcome, reason, requestId }) => [action, outcome, reason, requestId]), [
    ["send", "confirmed", "transcript_observed", anotherId],
    ["send", "pending", "receipt_pending", requestId],
    ["send", "confirmed", "transcript_observed", requestId],
    ["send", "accepted", "delivery_receipt", undefined],
    ["interrupt", "accepted", "escape_receipt", anotherId],
  ]);
});

test("retention preserves recent complete rows within the byte limit", async (t) => {
  const maxBytes = 600;
  const { observeRpc, read } = fixture(t, maxBytes);
  for (let index = 0; index < 20; index += 1) {
    await observeRpc("agentHarness", { workspaceId, runId, model: `model-${index}` }, () => ({ status: "delivered" }));
  }
  const saved = read();
  const rows = saved.trim().split("\n").map(JSON.parse);
  assert.ok(Buffer.byteLength(saved) <= maxBytes);
  assert.ok(rows.length > 1 && rows.length < 20);
  assert.equal(rows.at(-1).model, "model-19");
});
