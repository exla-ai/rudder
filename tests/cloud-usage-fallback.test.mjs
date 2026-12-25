import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { checkModels, codexUsageStop, createUsageFallback, nextStep, usageFailure } from "../cloud/worker/usage-fallback.mjs";

const opus = { backend: "claude", model: "claude-opus-5-5", effort: "high", account: "main" };
const sol = { backend: "codex", model: "gpt-6.1-sol", effort: "high", account: "main" };
const neon = { backend: "antigravity", model: "gemini-4-neon-medium", effort: "auto", account: "main" };
const none = () => "";

test("a failed turn reads as used up only when its reason says so", () => {
  const base = { backend: "antigravity", model: "gemini-4-neon-medium", attention: "error", lastUserInputAt: 5 };
  assert.ok(usageFailure({ ...base, attentionDetail: "generating and executing: transport error (ResourceExhausted, HTTP 429): Individual quota reached." }));
  assert.ok(usageFailure({ ...base, backend: "claude", attentionDetail: "rate_limit" }), "Claude's StopFailure type");
  assert.equal(usageFailure({ ...base, attentionDetail: "overloaded" }), null);
  assert.equal(usageFailure({ ...base, attention: "permission", attentionDetail: "quota" }), null);
  // Codex reports no failed turn: its rollout's last turn says it.
  const stop = { key: "codex:t1", detail: "You've hit your usage limit." };
  assert.equal(usageFailure({ backend: "codex", attention: null }, stop), stop);
  assert.equal(usageFailure({ backend: "claude", attention: null }, stop), null);
});

test("Codex's last turn ran out only while no turn started after it", () => {
  const done = (error) => JSON.stringify({ timestamp: "t", type: "event_msg", payload: { type: "task_complete", turn_id: "turn-9", last_agent_message: null, ...(error && { error }) } });
  const out = done({ message: "You’ve hit your usage limit. Try again at 6:38 AM.", codex_error_info: "usage_limit_exceeded" });
  assert.deepEqual(codexUsageStop(`x\n${out}\n`), { key: "codex:turn-9", detail: "You’ve hit your usage limit. Try again at 6:38 AM." });
  assert.equal(codexUsageStop(`${out}\n{"type":"event_msg","payload":{"type":"task_started"}}\n`), null, "the next turn is under way");
  assert.equal(codexUsageStop(`${out}\n${done(null)}\n`), null, "a later turn ended well");
  assert.equal(codexUsageStop(done({ message: "stream error", codex_error_info: "other" })), null);
});

test("each failure moves on once, in order, never back to a model that ran out", () => {
  const entry = { models: [sol, neon], handled: null, tried: [] };
  const record = { backend: "claude", model: "claude-opus-5-5" };
  const failure = { key: "claude/claude-opus-5-5@1", detail: "rate_limit" };

  const first = nextStep(entry, record, failure, true, none);
  assert.equal(first.kind, "switch");
  assert.deepEqual(first.to, sol);
  assert.deepEqual(first.entry.tried, ["claude/claude-opus-5-5", "codex/gpt-6.1-sol"]);
  assert.equal(nextStep(first.entry, record, failure, true, none).kind, "none", "the same failure is acted on once");

  // Sol runs out as well: on to Neon, and then none is left.
  const second = nextStep(first.entry, { backend: "codex", model: "gpt-6.1-sol" }, { key: "codex:t2" }, true, none);
  assert.deepEqual(second.to, neon);
  const third = nextStep(second.entry, { backend: "antigravity", model: "gemini-4-neon-medium" }, { key: "x@3" }, true, none);
  assert.equal(third.kind, "exhausted");
  assert.equal(third.entry.handled, "x@3");
});

test("a model the machine can't run now is skipped with why", () => {
  const entry = { models: [sol, neon], handled: null, tried: [] };
  const step = nextStep(entry, { backend: "claude", model: "claude-opus-5-5" }, { key: "k" }, true, (m) => (m.backend === "codex" ? "Weekly limit reached" : ""));
  assert.deepEqual(step.to, neon);
  assert.deepEqual(step.skipped, [{ model: sol, why: "Weekly limit reached" }]);
});

test("the chat's own model is skipped, and a good turn starts a new chain", () => {
  const entry = { models: [opus, sol], handled: null, tried: [] };
  const step = nextStep(entry, { backend: "claude", model: "claude-opus-5-5" }, { key: "k" }, true, none);
  assert.deepEqual(step.to, sol);
  assert.equal(nextStep(step.entry, { backend: "codex", model: "gpt-6.1-sol" }, null, false, none).kind, "none", "still working");
  const reset = nextStep(step.entry, { backend: "codex", model: "gpt-6.1-sol" }, null, true, none);
  assert.equal(reset.kind, "save");
  assert.deepEqual(reset.entry.tried, []);
  assert.equal(reset.entry.handled, "k", "the old failure still shows for a moment and must not fire again");
});

test("an idle chat keeps the manually selected model when its usage is healthy", () => {
  const record = { backend: "codex", model: "gpt-6.2-astra" };
  const entry = { models: [opus, { ...sol, model: "gpt-6.2-sol" }], handled: null, tried: [] };

  assert.deepEqual(nextStep(entry, record, null, true, none), { kind: "none" });
  assert.deepEqual(nextStep(entry, record, { key: "codex:turn-1" }, true, none).to, opus);
});

test("lists are checked: at most three, known harnesses, no repeats", () => {
  assert.deepEqual(checkModels([sol]), [sol]);
  assert.throws(() => checkModels([sol, sol]), /already in the list/);
  assert.throws(() => checkModels([opus, sol, neon, { ...sol, model: "gpt-5.5" }]), /at most 3/);
  assert.throws(() => checkModels([{ ...sol, backend: "cursor" }]), /unknown harness/);
  assert.throws(() => checkModels([{ ...sol, effort: "turbo" }]), /effort/);
  // Multiple accounts on the same harness/model are distinct entries.
  const opusAcct2 = { ...opus, account: "acct2" };
  assert.deepEqual(checkModels([opus, opusAcct2]), [opus, opusAcct2]);
});

test("multi-account Claude fallback switches accounts and restores prioritized model after 5h reset", () => {
  const opusAcct2 = { ...opus, account: "acct2" };
  const entry = { models: [opusAcct2, sol], handled: null, tried: [] };
  let mainBlocked = "5-hour limit reached · Resets in 4h";
  const refusal = (m) => (m.backend === "claude" && (m.account || "main") === "main" ? mainBlocked : "");

  // 1. Main Claude account hits 5-hour limit -> switches to Claude acct2 on the same model.
  const first = nextStep(entry, { backend: "claude", model: "claude-opus-5-5", effort: "high", account: "main" }, { key: "claude/claude-opus-5-5@1", detail: "rate_limit" }, true, refusal);
  assert.equal(first.kind, "switch");
  assert.deepEqual(first.to, opusAcct2);
  assert.deepEqual(first.entry.preferred, opus);

  // 2. While main's 5-hour window is still blocked, settling on acct2 clears tried without restoring yet.
  const settledBlocked = nextStep(first.entry, { backend: "claude", model: "claude-opus-5-5", effort: "high", account: "acct2" }, null, true, refusal);
  assert.equal(settledBlocked.kind, "save");
  assert.deepEqual(settledBlocked.entry.tried, []);

  // 3. Once main's 5-hour window resets, Rudder automatically restores the prioritized model/account.
  mainBlocked = "";
  // A switch back the dashboard already holds for the next turn is not sent again.
  assert.equal(nextStep(settledBlocked.entry, { backend: "claude", model: "claude-opus-5-5", effort: "high", account: "acct2", pendingModelSwitch: "claude-opus-5-5 high main" }, null, true, refusal).kind, "none");
  const restored = nextStep(settledBlocked.entry, { backend: "claude", model: "claude-opus-5-5", effort: "high", account: "acct2" }, null, true, refusal);
  assert.equal(restored.kind, "restore");
  assert.deepEqual(restored.to, opus);
  assert.equal(restored.entry.preferred, undefined);
});

test("the machine switches a used-up chat and records it for the notice", async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "usage-fallback-"));
  try {
    const record = { id: "chat-1", backend: "claude", model: "claude-opus-5-5", status: "running", attention: "error", attentionDetail: "rate_limit", lastUserInputAt: 7 };
    const calls = [];
    const fallback = createUsageFallback({
      readRun: (_dir, runId) => (runId === "chat-1" ? record : null),
      settled: () => true,
      rollout: () => null,
      refusal: () => "",
      name: (_backend, model) => ({ "claude-opus-5-5": "Opus 5.5", "gpt-6.1-sol": "Sol 6.1" })[model],
      switchModel: async (...args) => calls.push(["model", ...args]),
      moveHarness: async (_project, runId, to, message) => calls.push(["harness", runId, to, message]),
      log: () => {},
    });
    assert.throws(() => fallback.save(repo, "gone", [sol]), /no agent gone/);
    assert.deepEqual(fallback.save(repo, "chat-1", [sol]).models, [{ ...sol, name: "Sol 6.1" }]);
    const project = { dir: repo, name: "repo" };
    await fallback.check([project]);
    assert.deepEqual(calls, [["harness", "chat-1", sol, "Usage ran out on Opus 5.5. Continue the last request from where it stopped."]]);
    const { last } = fallback.summary(repo, "chat-1");
    assert.equal(last.from, "Opus 5.5");
    assert.equal(last.to, "Sol 6.1");
    await fallback.check([project]);
    assert.equal(calls.length, 1, "once per failure");
    // Turned off: the list goes, the last switch stays for its notice.
    assert.deepEqual(fallback.save(repo, "chat-1", []).models, []);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("a switch back that fails leaves the chat's preferred model and its notice as they were", async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "usage-fallback-"));
  try {
    const sonnet = { ...opus, model: "claude-sonnet-5" };
    const record = { id: "chat-1", backend: "claude", model: "claude-sonnet-5", effort: "high", status: "done", attention: null };
    let refuse = true;
    const calls = [];
    const fallback = createUsageFallback({
      readRun: () => record,
      settled: () => true,
      rollout: () => null,
      refusal: () => "",
      name: (_backend, model) => model,
      switchModel: async (_project, _runId, to) => {
        calls.push(to.model);
        if (refuse) throw new Error("this agent keeps the model it was started with");
      },
      moveHarness: async () => assert.fail("same harness"),
      log: () => {},
    });
    fallback.save(repo, "chat-1", [sonnet]);
    const file = path.join(repo, ".rudder", "usage-fallback.json");
    const stored = () => JSON.parse(fs.readFileSync(file, "utf8"))["chat-1"];
    const last = { from: "claude-opus-5-5", to: "claude-sonnet-5", at: 1 };
    fs.writeFileSync(file, JSON.stringify({ "chat-1": { ...stored(), preferred: opus, last } }));
    const project = { dir: repo, name: "repo" };
    await fallback.check([project]);
    await fallback.check([project]);
    assert.deepEqual(calls, ["claude-opus-5-5"], "not tried again every few seconds");
    assert.deepEqual(stored().preferred, opus);
    assert.deepEqual(stored().last, last, "no notice of a switch back that did not happen");
    // The user's next message lets it try again.
    refuse = false;
    fallback.userSent(repo, "chat-1");
    await fallback.check([project]);
    assert.equal(calls.length, 2);
    assert.equal(stored().preferred, undefined);
    assert.equal(stored().last.restored, true);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
