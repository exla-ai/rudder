import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { discover, nextInvestigation } from "../scripts/self-rsi-discovery.mjs";
import { dispatchFindings, investigationBudget } from "../scripts/self-rsi-evaluation.mjs";
import { collectFleetMetrics } from "../cloud/worker/fleet-metrics.mjs";
import { writeBenchmark } from "../scripts/self-rsi-benchmark.mjs";

const now = Date.UTC(2026, 11, 15, 1);
const skill = { name: "rudder-burst", hash: "a".repeat(64), origin: "rudder", descriptionBytes: 80, bodyBytes: 500, invocations: 1, errors: 0 };
const telemetry = { inventory: [skill], unusedSkills: [], driftedDuplicates: [], oversizedSkills: [] };
const workerDir = fileURLToPath(new URL("../cloud/worker/", import.meta.url));
function setup(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "rsi-discovery-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const stateDir = path.join(home, ".rudder", "self-rsi");
  const state = {};
  function report(runs, input = {}) {
    writeBenchmark(path.join(stateDir, "trajectories.json"), {
      runs, at: now, coverage: { agents: runs.length, traces: runs.length, unavailable: 0, truncated: 0, excluded: 0 },
    });
    return discover({ stateDir, telemetry, state, now, samples: [], experiments: [], ...input });
  }
  return { home, stateDir, state, report };
}
function run(id, extra) {
  return {
    runId: "private-" + id, harness: "codex", model: "model", workflow: "build", project: "private-project",
    skills: [], events: [{ content: "private command" }], outcome: "success", costUsd: 1, durationMs: 100, tokens: 40,
    at: now - 100, signals: [{ kind: "build_failure", count: 1 }], commit: "a".repeat(40), ...extra,
  };
}

test("only independent complete observations queue work, regardless of retries or overlapping scans", t => {
  const { report, state, home, stateDir } = setup(t);
  const a = run(1, { signals: [{ kind: "build_failure", count: 5000 }] });
  const b = run(2, { outcome: "failure", tokens: 500, costUsd: 3 });
  const c = run(3, { truncated: true, outcome: "unknown" });
  const partial = report([a, a, b, c]);
  assert.equal(partial.candidates[0].count, 5002);
  assert.equal(partial.outcomes.runs, 3);
  assert.equal(partial.outcomes.costPerSuccessUsd, 4);
  assert.equal(partial.outcomes.medianTokens, 40);
  assert.equal(nextInvestigation(partial, now), null);
  const runs = [a, b, c, run(4, { costUsd: null })];
  const data = report(runs);
  assert.equal(data.outcomes.costPerSuccessUsd, null);
  const candidate = nextInvestigation(data, now);
  assert.equal(candidate.status, "queued");
  assert.equal(nextInvestigation(data, now + 3600001), null);
  assert.equal(nextInvestigation({ ...data, coverage: { ...data.coverage, unavailable: 1 } }, now), null);
  state.investigated[candidate.id] = now;
  assert.equal(nextInvestigation(report(runs), now), null);
  assert.equal(JSON.parse(fs.readFileSync(path.join(stateDir, "candidates.json"))).candidates[0].runIds.length, 3);
  writeBenchmark(path.join(stateDir, "dashboard.json"), data);
  const metrics = collectFleetMetrics({ homeDir: home, codeDir: home, now });
  assert.equal(metrics.selfRsi.candidates[0].id, candidate.id);
  assert.doesNotMatch(JSON.stringify(metrics.selfRsi), /private|runIds|events|command/);
});

test("isolate revisions and matching peers, keep observational and benchmark evidence distinct", t => {
  const { report } = setup(t);
  const commit = "b".repeat(40);
  const runs = [run(1, { skills: [skill] }), run(2, { skills: [{ ...skill, hash: "old" }] }),
    run(3, { workflow: "release" }), run(4, { model: "different" }), run(5, { truncated: true }),
    run(6, { at: now, startedAt: now - 25, commit, signals: [] })];
  const sample = { suite: "fixture", mode: "controlled", coverage: "complete", cohort: "same", revision: "1",
    source: "new", cases: { one: "pass" }, at: new Date(now).toISOString() };
  const previous = { ...sample, source: "old", cases: { one: "fail" }, at: new Date(now - 1).toISOString() };
  const data = report(runs, {
    experiments: [{ candidateId: report(runs).candidates[0].id, commit, deployedAt: now - 50 }],
    samples: [sample], suites: { fixture: { history: [previous, { ...previous, revision: "2", cases: { one: "pass" } }, sample] } },
  });
  assert.equal(data.skills[0].withSkill.runs, 1);
  assert.equal(data.skills[0].withoutSkill.runs, 1);
  assert.equal(data.benchmarks[0].improved, 1);
  assert.equal(data.experiments[0].observed.before.runs, 2);
  assert.equal(data.experiments[0].observed.after.runs, 1);
});

test("workflow cohorts require matching sequences, and user skills stay review-only", t => {
  const { report } = setup(t);
  const runs = [1, 2, 3, 4].map(i => run(i, { signals: [
    { kind: "skill_error", skill: skill.name, count: 1 },
    { kind: "repeated_workflow", subtype: i < 3 ? "build/test/build" : "build/deploy/build", count: 1 },
  ] }));
  const data = report(runs, { telemetry: { ...telemetry, inventory: [{ ...skill, origin: "user" }] } });
  assert.equal(data.candidates.length, 3);
  assert.equal(nextInvestigation(data, now), null);
  assert.equal(data.candidates.find(c => c.skill).status, "review");
});

test("charge investigations once on a delivery receipt, preserve outage priority and UTC reset", async t => {
  const { home, stateDir, state, report } = setup(t);
  const candidate = nextInvestigation(report([run(1), run(2), run(3)]), now);
  const options = { workerDir, stateDir, now, projectDir: home, candidate, state, findings: [],
    saveState: ({ fixRequest }) => writeBenchmark(path.join(home, ".rudder/steer-receipts", fixRequest.id + ".json"), { status: "delivered" }) };
  assert.equal(await dispatchFindings(options), "dispatched");
  assert.equal(investigationBudget(state, now).dispatchesToday, 1);
  const later = now + 3 * 3600000;
  assert.equal(await dispatchFindings({ ...options, now: later }), null);
  state.investigated["other"] = now;
  const fresh = { ...options, now: later, candidate: { ...candidate, id: "third" } };
  assert.equal(await dispatchFindings(fresh), "daily-budget");
  assert.equal(await dispatchFindings({ ...fresh, findings: ["health failed (503)"] }), "dispatched");
  assert.equal(investigationBudget(state, now + 86400000).dispatchesToday, 0);
  const recovery = { ...options, candidate: null, now: later + 3 * 3600000,
    findings: ["Self-RSI recovery required for 12345678-9012-3456-7890-123456789abc"] };
  assert.equal(await dispatchFindings(recovery), "dispatched");
  assert.equal(await dispatchFindings({ ...recovery, now: now + 86400000 }), null);
});
