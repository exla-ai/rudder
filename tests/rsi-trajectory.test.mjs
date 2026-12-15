import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createSelfRsiObserver } from "../cloud/worker/self-rsi-observer.mjs";

const now = Date.UTC(2026, 11, 15, 12);
const snapshot = { workspaceId: "private-workspace" };
const agent = {
  id: "private-run", backend: "codex", model: "gpt-6", task: "private issue", status: "review",
  createdAt: now - 2000, updatedAt: now - 100,
};
const call = (id, input, isError = false, output = "private log") => ({
  id: "private-" + id, role: "tool", ts: now - 1000 + id,
  tool: { name: "exec", input, isError, output },
});

function setup(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-trajectory-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, ".rudder", "self-rsi");
  fs.mkdirSync(dir, { recursive: true });
  const record = { tokens: { input: 40, output: 2 } };
  return {
    record, dir,
    scan(traces, at = now) {
      const obs = createSelfRsiObserver({ home, readRecord: () => record });
      for (const trace of traces) obs.observeTrace({ projectDir: home, agent, snapshot, ...trace }, at);
      obs.finishScan(at);
      const text = fs.readFileSync(path.join(dir, "trajectories.json"), "utf8");
      assert.doesNotMatch(text, /private|unauthorized|\.md|cargo build|\.codex|--token/i);
      return JSON.parse(text);
    },
  };
}

test("trajectory windows survive restarts, isolate helpers, and preserve measured facts only", (t) => {
  const { record, dir, scan } = setup(t);
  const doc = "cat ~/.codex/skills/rudder-burst/SKILL.md";
  const firstHash = "a".repeat(64);
  const inventory = (hash) => fs.writeFileSync(path.join(dir, "skills.json"), JSON.stringify({
    collectedAt: new Date(now).toISOString(), inventory: [{ name: "rudder-burst", hash, modifiedAt: now - 3000 }],
  }));
  inventory(firstHash);
  const messages = [
    call(1, doc), call(2, "cargo build --release", true, "unauthorized --token private"),
    call(3, "cargo build --release"), call(4, "cargo build -p dashboard"), call(5, "cargo build -p cli"),
    call(6, "cat private.md"), call(7, "cat private.md"), call(8, "cat private.md"),
    { id: "compact", role: "system", ts: now - 500, kind: "compact" },
  ];
  const [initial] = scan([{ messages }]).runs;
  assert.equal(initial.outcome, "unknown");
  assert.equal(initial.durationMs, null);
  assert.equal(initial.tokens, 42);
  assert.equal(initial.costUsd, null);
  assert.deepEqual(initial.skills, [{ name: "rudder-burst", hash: firstHash, invocations: 1, errors: 0 }]);
  assert.equal(initial.workflow, "build");
  assert.deepEqual(initial.signals, [
    { kind: "auth_failure", count: 1 },
    { kind: "command_retry", count: 1 },
    { kind: "repeated_read", count: 1 },
    { kind: "context_compaction", count: 1 },
  ]);
  inventory("b".repeat(64));
  record.delivery = { status: "deployed", verifiedAt: new Date(now - 200).toISOString() };
  const second = scan([{ messages }, { messages: messages.slice(1), earlier: true }], now + 50);
  assert.equal(second.runs.length, 1);
  assert.deepEqual(second.runs[0], { ...initial, outcome: "success", durationMs: 1900 });
  const [third] = scan([{ messages: [call(99, doc)] }], now + 100).runs;
  assert.deepEqual(third.skills, [{ name: "rudder-burst", hash: null, invocations: 2, errors: 0 }]);
  assert.equal(scan([], now + 31 * 86400000).runs.length, 0);
});

test("never count a fixer or repeated helper as an independent run or infer a missed skill from a partial trace", (t) => {
  const { scan, dir } = setup(t);
  const fixer = [{ role: "tool", ts: now, tool: { name: "Skill", input: "rudder-burst" } }];
  const task = "Self-RSI request 12345678-9012-3456-7890-123456789abc for Rudder.";
  const messages = [call(1, "cargo build --release", true), call(2, "cargo build --release")];
  const { coverage, runs } = scan([
    { messages, earlier: true },
    { messages, agent: { ...agent, id: "another", status: "failed" } },
    { messages: fixer, agent: { ...agent, id: "helper", parentRunId: agent.id } },
    { messages: fixer, agent: { ...agent, id: "investigate", task } },
    { messages: fixer, agent: { ...agent, id: "self-rsi-request-redacted-1" } },
    { messages: null },
  ]);
  assert.deepEqual(coverage, { agents: 6, traces: 2, unavailable: 1, excluded: 3, truncated: 1 });
  assert.equal(runs.length, 2);
  assert.equal(runs.find((r) => r.truncated).signals.some((s) => s.kind === "missed_skill"), false);
  assert.deepEqual(runs.find((r) => r.outcome === "failure").signals.at(-1),
    { kind: "missed_skill", count: 1, skill: "rudder-burst" });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "skills-usage.json"))).skills, {});
});

test("bounded events do not treat repeated overlapping scans as fresh evidence", (t) => {
  const { scan } = setup(t);
  const messages = Array.from({ length: 190 }, (_, i) => call(i, "gh run view 42"));
  const [run] = scan([{ messages }]).runs;
  assert.equal(run.events.length, 128);
  assert.equal(run.truncated, true);
  assert.deepEqual(run.signals, [{ kind: "excessive_polling", count: 125 }]);
  assert.deepEqual(scan([{ messages }], now + 2000).runs[0], run);
});

test("only a specific recovered workflow matches, and an active run spanning worker versions loses attribution", (t) => {
  const { scan } = setup(t);
  const env = process.env.RUDDER_WORKER_COMMIT;
  t.after(() => {
    if (env === undefined) delete process.env.RUDDER_WORKER_COMMIT;
    else process.env.RUDDER_WORKER_COMMIT = env;
  });
  const messages = [call(1, "cargo build", true), call(2, "cargo fetch"), call(3, "cargo build")];
  process.env.RUDDER_WORKER_COMMIT = "a".repeat(40);
  const [run] = scan([{ messages }]).runs;
  assert.equal(run.commit, "a".repeat(40));
  assert.equal(run.startedAt, agent.createdAt);
  assert.deepEqual(run.signals.at(-1), { kind: "repeated_workflow", count: 1, subtype: "build/dependency/build" });
  process.env.RUDDER_WORKER_COMMIT = "b".repeat(40);
  assert.equal(scan([{ messages }]).runs[0].commit, run.commit);
  messages.push(call(999, "cargo test"));
  assert.equal(scan([{ messages }]).runs[0].commit, null);
  assert.equal(scan([{ messages }]).runs[0].commit, null);
});

test("a later inventory resolves versions for closed runs only if the file predates the read", (t) => {
  const { scan, dir } = setup(t);
  const hash = "a".repeat(64);
  const messages = [call(1, "cat ~/.codex/skills/build/SKILL.md"), call(2, "cat ~/.codex/skills/test/SKILL.md")];
  const inventory = (at) => fs.writeFileSync(path.join(dir, "skills.json"), JSON.stringify({
    collectedAt: new Date(at).toISOString(),
    inventory: [{ name: "build", hash, modifiedAt: now - 3000 }, { name: "test", hash, modifiedAt: now - 500 }],
  }));
  inventory(now - 2000);
  assert.deepEqual(scan([{ messages }]).runs[0].skills.map(s => s.hash), [null, null]);
  inventory(now);
  assert.deepEqual(scan([]).runs[0].skills.map(s => s.hash), [hash, null]);
});

test("empty chats do not veto a scan and corrections keep no message text", t => {
  const { scan } = setup(t);
  const { coverage, runs } = scan([{ messages: [] }, { messages: [
    { role: "user", text: "No, I meant the private project", ts: now - 100 },
    { role: "user", text: "Add a private feature", ts: now },
  ] }]);
  assert.equal(coverage.unavailable, 0);
  assert.equal(coverage.excluded, 1);
  assert.deepEqual(runs[0].signals, [{ kind: "user_correction", count: 1 }]);
});
