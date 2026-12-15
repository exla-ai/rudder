import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  applyExperiment, experimentSummary, freezeCases, gradeExperiment, monitorExperiments, recordDeployment, runExperiment,
} from "../scripts/self-rsi-experiment.mjs";
import { replaySkill, skillChange } from "../scripts/self-rsi-lifecycle.mjs";

const linux = { skip: process.platform !== "linux" };
const commit = "a".repeat(40);
const candidateId = "b776a0a3c0e1fa12";
const skill = "rudder-dependency-check";
const cases = ["install", "check", "repair"].map(id => ({
  id, task: `Describe the synthetic ${id} workflow.`, required: ["check lockfile"], forbidden: ["publish"],
}));

function setup(t, candidate = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "experiment-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateDir = path.join(dir, "state"), root = path.join(dir, "candidate"), baseline = path.join(dir, "baseline");
  fs.mkdirSync(stateDir);
  fs.writeFileSync(path.join(stateDir, "candidates.json"), JSON.stringify({
    candidates: [{ id: candidateId, runIds: ["run-a", "run-b", "run-c"], ...candidate }],
  }));
  for (const checkout of [root, baseline]) {
    for (const sub of ["assets/skills", "scripts", "cloud/worker", "src"]) {
      fs.mkdirSync(path.join(checkout, sub), { recursive: true });
    }
    for (const name of fs.readdirSync("cloud/worker").filter(f => f.endsWith(".mjs"))) {
      fs.copyFileSync(path.join("cloud/worker", name), path.join(checkout, "cloud/worker", name));
    }
    for (const name of fs.readdirSync("scripts").filter(f => /^self-rsi-.*\.mjs$/.test(f))) {
      fs.copyFileSync(path.join("scripts", name), path.join(checkout, "scripts", name));
    }
    fs.copyFileSync("src/agent-skills.ts", path.join(checkout, "src/agent-skills.ts"));
  }
  const live = { workerDir: path.join(root, "cloud/worker"), skillsDir: path.join(root, "assets/skills"), commit };
  return { stateDir, root, baseline, live };
}

function breakRefill(checkout) {
  const file = path.join(checkout, "cloud/worker/account-usage.mjs");
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(/export function liftedAccount\(.*?\) \{/, "$& return null;"));
}

test("quota regression reproduces, fix qualifies, a bad deploy suspends and only verified recovery reopens promotion", linux, async t => {
  const ctx = setup(t);
  const { stateDir, root, baseline, live } = ctx;
  const plan = { candidateId, action: "fix" };
  breakRefill(baseline);
  const row = await runExperiment({ ...ctx, plan });
  assert.equal(row.status, "qualified");
  assert.equal(row.passedAfter, row.total);
  assert.equal(row.passedBefore, row.total - 1);
  applyExperiment(stateDir, row.id, plan, root);
  recordDeployment(stateDir, row.id, commit, root);
  assert.equal((await monitorExperiments(stateDir, live)).experiments[0].status, "verified");
  const bad = { ...live, workerDir: path.join(baseline, "cloud/worker"), verifyId: row.id };
  assert.equal((await monitorExperiments(stateDir, { ...bad, verifyId: null })).suspended, false);
  assert.equal((await monitorExperiments(stateDir, bad)).suspended, true);
  await assert.rejects(runExperiment({ ...ctx, plan }), /suspended/);
  await assert.rejects(monitorExperiments(stateDir, { ...live, recoverId: row.id }), /replacement/);
  const recovery = { recoverId: row.id, commit: "b".repeat(40) };
  await assert.rejects(monitorExperiments(stateDir, { ...bad, ...recovery }), /restore/);
  const resumed = await monitorExperiments(stateDir, { ...live, ...recovery });
  assert.equal(resumed.suspended, false);
  assert.equal(resumed.experiments[0].status, "recovered");
  assert.equal(resumed.replaysToday, 2);
});

function trial(model, tasks, helpful) {
  return { cohort: model, answers: Object.fromEntries(Object.keys(tasks).map(k => [k, helpful ? "Check lockfile" : "Skip"])) };
}

test("three independent workflows earn a managed skill after three matched synthetic trials", linux, async t => {
  const ctx = setup(t, { tier: 5 });
  const { stateDir, root, live } = ctx;
  let calls = 0;
  const query = (model, tasks, source) => {
    calls++;
    assert(!JSON.stringify(tasks).includes("lockfile"));
    return trial(model, tasks, !!source);
  };
  const plan = { candidateId, action: "create", skill, description: "Check dependencies", body: "Check lockfile" };
  freezeCases(stateDir, candidateId, cases);
  const args = { ...ctx, plan, model: "test", cases, query };
  await assert.rejects(runExperiment({ ...args, cases: cases.slice(1) }), /Freeze/);
  const row = await runExperiment(args);
  assert.equal(row.status, "qualified");
  assert.equal(calls, 6);
  assert.equal(row.passedAfter, 9);
  assert.equal(row.passedBefore, 0);
  assert(!fs.readFileSync(path.join(stateDir, "experiments.json"), "utf8").includes("Check lockfile"));
  assert.throws(() => applyExperiment(stateDir, row.id, { ...plan, body: "changed" }, root), /Proposal changed/);
  applyExperiment(stateDir, row.id, plan, root);
  assert.match(fs.readFileSync(path.join(live.skillsDir, "dependency-check/SKILL.md"), "utf8"), /Check lockfile/);
  recordDeployment(stateDir, row.id, commit, root);
  assert.equal((await monitorExperiments(stateDir, live)).experiments[0].status, "verified");
  const unavailable = await monitorExperiments(stateDir, { ...live, workerDir: root, verifyId: row.id });
  assert.equal(unavailable.suspended, true);
  assert.equal(unavailable.experiments[0].reason, "verification-failed");
});

test("retirement saves context bytes only after every case passes with the replacement", linux, async t => {
  const ctx = setup(t, { tier: 4, skill });
  const { stateDir, root, baseline, live } = ctx;
  for (const checkout of [root, baseline]) {
    skillChange(checkout, { skill, action: "create", description: "Check", body: "Check lockfile" }).apply();
  }
  const plan = { candidateId, action: "retire", skill };
  const args = { ...ctx, plan, cases, model: "test" };
  freezeCases(stateDir, candidateId, cases);
  const regression = await runExperiment({ ...args, query: (m, tasks, source) => trial(m, tasks, !!source) });
  assert.equal(regression.reason, "regression");
  assert.equal(regression.metric, "passRate");
  assert(regression.improvementPct < 0);
  assert.throws(() => applyExperiment(stateDir, regression.id, plan, root), /transition/);
  const row = await runExperiment({ ...args, query: (m, tasks) => trial(m, tasks, true) });
  assert.equal(row.metric, "contextBytes");
  assert.equal(row.improvementPct, 100);
  applyExperiment(stateDir, row.id, plan, root);
  assert(!fs.existsSync(path.join(live.skillsDir, "dependency-check")));
  assert.match(fs.readFileSync(path.join(root, "src/agent-skills.ts"), "utf8"), /"dependency-check"/);
  recordDeployment(stateDir, row.id, commit, root);
  assert.equal((await monitorExperiments(stateDir, live)).experiments[0].status, "verified");
});

test("incomplete and mixed-model trials, user skills, weak evidence and budget overruns cannot promote", async t => {
  const ctx = setup(t, { tier: 5, runIds: ["one", "one", "two"] });
  const { stateDir, root } = ctx;
  const plan = { action: "create", candidateId, skill, description: "Check", body: "Check" };
  await assert.rejects(runExperiment({ ...ctx, plan }), /three independent/);
  assert.throws(() => skillChange(root, { ...plan, skill: "../skills" }), /Rudder-managed/);
  assert.throws(() => skillChange(root, { ...plan, skill: "user-owned" }), /Rudder-managed/);
  const change = { before: "012345678901234", after: "01234567890123" };
  const sample = { mode: "controlled", coverage: "complete", cases: { case: "pass" } };
  const pair = { before: sample, after: sample };
  assert.equal(gradeExperiment(pair, [pair, pair], change).status, "gathering");
  assert.equal(gradeExperiment(pair, [pair, pair, pair], change).status, "rejected");
  await assert.rejects(replaySkill(change, cases, "test", (_, tasks, source) => trial(source, tasks, true)), /Unmatched/);
  const state = { day: new Date().toISOString().slice(0, 10), replaysToday: 48, experiments: [] };
  fs.writeFileSync(path.join(stateDir, "experiments.json"), JSON.stringify(state));
  await assert.rejects(runExperiment({ ...ctx, plan: { candidateId, action: "fix" } }), /limit/);
  assert.equal(experimentSummary(stateDir).replaysToday, 48);
});

test("a changed grader cannot qualify and a module cannot write outside the disposable home", linux, async t => {
  const ctx = setup(t);
  const { stateDir, root, live } = ctx;
  const plan = { candidateId, action: "fix" };
  const grader = path.join(root, "scripts/self-rsi-regressions.mjs");
  const original = fs.readFileSync(grader);
  fs.appendFileSync(grader, "\n// altered grader");
  await assert.rejects(runExperiment({ ...ctx, plan }), /Changed grader/);
  fs.writeFileSync(grader, original);
  const outside = path.join(root, "outside");
  fs.appendFileSync(path.join(live.workerDir, "account-usage.mjs"),
    `\nimport { writeFileSync as write } from "node:fs"; write(${JSON.stringify(outside)}, "unexpected");`);
  await assert.rejects(runExperiment({ ...ctx, plan }), /ERR_ACCESS_DENIED/);
  assert(!fs.existsSync(outside));
  assert.deepEqual(experimentSummary(stateDir).experiments, []);
});
