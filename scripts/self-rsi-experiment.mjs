#!/usr/bin/env node
// Run from the candidate checkout. PLAN and synthetic cases stay in scratch.
//   freeze CANDIDATE_ID --cases REVIEWED.json   (before drafting a skill)
//   run PLAN.json --baseline CLEAN_CHECKOUT [--cases REVIEWED.json --model MODEL]
//   apply ID PLAN.json     (review and release the diff)
//   deployed ID COMMIT     (after release verification)
//   verify ID COMMIT --worker-dir DIR --skills-dir DIR
//   recover ID COMMIT --worker-dir DIR --skills-dir DIR
// PLAN: {candidateId,action:"fix"|"create"|"optimize"|"retire",skill?,description?,body?}.
// Model cases: [{id,task,required:[literal],forbidden:[literal]}]. No real prompts.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { compareBenchmarks, fingerprint, readBenchmark, writeBenchmark } from "./self-rsi-benchmark.mjs";
import { managedSource, replaySkill, skillChange, validateCases } from "./self-rsi-lifecycle.mjs";

const run = promisify(execFile);
const dailyReplayLimit = 48;
const dailyVerificationLimit = 12;
const installed = path.dirname(fileURLToPath(import.meta.url));
const ID = /^[0-9a-f]{16}$/;
const history = dir => path.join(dir, "experiments.json");
const currentDay = () => new Date().toISOString().slice(0, 10);
const commitPattern = /^[0-9a-f]{40}$/;
const actions = ["fix", "create", "optimize", "retire"];
const graders = ["self-rsi-evaluation.mjs", "self-rsi-regressions.mjs", "self-rsi-benchmark.mjs", "self-rsi-experiment-replay.mjs"];
const modules = ["rsi-trajectory.mjs", "account-usage.mjs", "self-rsi-observer.mjs", "self-rsi-actions.mjs", "steer-inbox.mjs", "skill-telemetry.mjs", "utils.mjs"];
const digest = value => fingerprint(JSON.stringify(value));
const bundle = dir => modules.map(name => {
  const file = path.resolve(dir, name);
  if (!fs.lstatSync(file).isFile()) throw new Error("Worker module must be a regular file.");
  return [name, fs.readFileSync(file, "utf8")];
});
const worker = root => path.join(root, "cloud/worker");

// Keep the grader outside both checkouts' worker modules. No plan-provided
// executable, source path, credentials or production task can enter replay.
export async function replayProduct(workerDir) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rsi-replay-"));
  try {
    const files = bundle(workerDir);
    fs.mkdirSync(path.join(tmp, "worker"));
    fs.mkdirSync(path.join(tmp, "work"));
    for (const [name, content] of files) fs.writeFileSync(path.join(tmp, "worker", name), content);
    const rubrics = graders.map(name => fs.readFileSync(path.join(installed, name), "utf8"));
    graders.forEach((name, i) => fs.writeFileSync(path.join(tmp, name), rubrics[i]));
    const { stdout } = await run("unshare", ["--user", "--map-root-user", "--net", process.execPath,
      "--permission", "--allow-fs-read=" + tmp, "--allow-fs-write=" + path.join(tmp, "work"),
      "--max-old-space-size=128", "self-rsi-experiment-replay.mjs"],
    { cwd: tmp, env: { HOME: path.join(tmp, "work"), TMPDIR: path.join(tmp, "work") }, timeout: 15_000, maxBuffer: 64 * 1024 });
    const result = JSON.parse(stdout);
    return { ...result, source: digest(files), revision: digest(rubrics) };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function readState(dir) {
  const state = readBenchmark(history(dir)) ?? { experiments: [] };
  if (state.day !== currentDay()) Object.assign(state, { day: currentDay(), replaysToday: 0, verificationsToday: 0 });
  return state;
}

// Serialize reservations and state transitions, never hold a lock over inference.
function edit(dir, fn) {
  fs.mkdirSync(dir, { recursive: true });
  const lock = path.join(dir, "experiments.lock");
  const fd = fs.openSync(lock, "wx", 0o600);
  try {
    const state = readState(dir);
    const result = fn(state);
    writeBenchmark(history(dir), state);
    return result;
  } finally {
    fs.closeSync(fd);
    fs.unlinkSync(lock);
  }
}

function reserve(dir, n, verification = false) {
  edit(dir, state => {
    if (verification) {
      if (state.verificationsToday >= dailyVerificationLimit) throw new Error("Daily verification limit reached.");
      state.verificationsToday++;
      return;
    }
    if (state.replaysToday + n > dailyReplayLimit) throw new Error("Daily replay limit reached.");
    state.replaysToday += n;
  });
}

const suspended = state => state.experiments.some(e => e.status === "suspended");
export function experimentSummary(stateDir) {
  const state = readState(stateDir);
  const experiments = state.experiments.map(({ id, candidateId, status, at, suite, action, skill, reason,
    passedBefore, passedAfter, total, trials, metric, before, after, improvementPct, deployedAt, commit }) =>
    ({ id, candidateId, status, at, suite, action, skill, reason, passedBefore, passedAfter, total, trials,
      metric, before, after, improvementPct, deployedAt, commit }));
  return { suspended: suspended(state), experiments, dailyReplayLimit, replaysToday: state.replaysToday };
}

function requireExperiment(state, id, statuses) {
  const e = state.experiments.find(row => row.id === id);
  if (!e || !statuses.includes(e.status)) throw new Error("Experiment missing or invalid transition.");
  return e;
}

function requireOpen(state) {
  if (suspended(state)) throw new Error("Promotion suspended pending verified recovery.");
}

export function gradeExperiment(product, trials, change) {
  const comparisons = [product, ...trials].map(({ before, after }) => compareBenchmarks(before, after));
  if (comparisons.some(c => !c.comparable) || change && trials.length !== 3) {
    return { status: "gathering", reason: "incomplete-coverage" };
  }
  const scored = change ? comparisons.slice(1) : comparisons;
  const sum = key => scored.reduce((n, c) => n + c[key], 0);
  const total = sum("total"), passedBefore = sum("beforePassed"), passedAfter = sum("afterPassed");
  const complete = comparisons.every(c => c.afterPassed === c.total);
  const smaller = complete && change && change.before && Buffer.byteLength(change.after ?? "") < Buffer.byteLength(change.before);
  const metric = smaller ? "contextBytes" : "passRate";
  const before = smaller ? Buffer.byteLength(change.before) : 100 * passedBefore / total;
  const after = smaller ? Buffer.byteLength(change.after ?? "") : 100 * passedAfter / total;
  const improvementPct = smaller ? 100 * (before - after) / before : after - before;
  const reason = comparisons.some(c => c.regressed.length) ? "regression"
    : !complete ? "failed-cases"
    : scored.every(c => c.improved.length) ? "reproduced-fix"
    : smaller && improvementPct >= 10 ? "lower-context-bytes"
    : "insufficient-improvement";
  const status = ["reproduced-fix", "lower-context-bytes"].includes(reason) ? "qualified" : "rejected";
  return { status, reason, total, trials: scored.length, passedBefore, passedAfter, metric, before, after, improvementPct };
}

// No case prompts or model replies are retained. Once frozen, changes to the
// cases or their literal rubric require a distinct, independently reviewed candidate.
export function freezeCases(stateDir, candidateId, cases) {
  if (!ID.test(candidateId)) throw new Error("Invalid candidate.");
  validateCases(cases);
  edit(stateDir, state => {
    state.frozen ??= {};
    if (Object.hasOwn(state.frozen, candidateId)) throw new Error("Cases already frozen.");
    if (!readBenchmark(path.join(stateDir, "candidates.json"))?.candidates.some(c => c.id === candidateId)) throw new Error("Unknown candidate.");
    state.frozen[candidateId] = digest(cases);
  });
}

function checkCandidate(dir, plan) {
  if (!actions.includes(plan.action) || !ID.test(plan.candidateId)) throw new Error("Invalid plan.");
  const report = readBenchmark(path.join(dir, "candidates.json"));
  const candidate = report?.candidates.find(c => c.id === plan.candidateId);
  if (!candidate) throw new Error("Unknown candidate.");
  if (plan.action === "create" && (candidate.tier !== 5 || new Set(candidate.runIds).size < 3)) {
    throw new Error("New skills need a tier 5 candidate across three independent runs.");
  }
  if (plan.action !== "fix" && plan.action !== "create" && candidate.skill !== plan.skill) {
    throw new Error("Skill does not match discovery.");
  }
}

export async function runExperiment({ stateDir, root, baseline, plan, cases, model, query }) {
  checkCandidate(stateDir, plan);
  requireOpen(readState(stateDir));
  const change = plan.action === "fix" ? null : skillChange(root, plan);
  if (change && change.before !== managedSource(path.join(baseline, "assets/skills"), plan.skill)) {
    throw new Error("Skill baseline changed.");
  }
  if (change && readState(stateDir).frozen?.[plan.candidateId] !== digest(cases ?? null)) {
    throw new Error("Freeze reviewed synthetic cases before proposing a skill.");
  }
  // Pin the comparison to the clean baseline. Changing a rubric requires a
  // separate reviewed release and starts a new comparison series.
  for (const name of [...graders, "self-rsi-lifecycle.mjs", "self-rsi-experiment.mjs"]) {
    if (![root, baseline].every(dir =>
      fs.readFileSync(path.join(installed, name)).equals(fs.readFileSync(path.join(dir, "scripts", name))))) {
      throw new Error("Changed grader. Start a separate baseline.");
    }
  }
  reserve(stateDir, change ? 8 : 2);
  const product = { before: await replayProduct(worker(baseline)), after: await replayProduct(worker(root)) };
  const trials = change ? await replaySkill(change, cases, model, query) : [];
  const row = {
    id: randomUUID(), candidateId: plan.candidateId, at: Date.now(), action: plan.action,
    skill: change ? plan.skill : null, suite: change ? "skill" : "regressions",
    planHash: digest(plan), previousSkill: change && digest(change.before), nextSkill: change && digest(change.after),
    workerHash: product.after.source, revision: product.after.revision,
    product, trials, deployedAt: null, commit: null, ...gradeExperiment(product, trials, change),
  };
  return edit(stateDir, state => {
    requireOpen(state);
    if (state.experiments.length >= 64) {
      const index = state.experiments.findLastIndex(e => ["rejected", "gathering", "verified", "recovered"].includes(e.status));
      if (index < 0) throw new Error("Resolve outstanding experiments before adding more.");
      state.experiments.splice(index, 1);
    }
    state.experiments.unshift(row);
    return row;
  });
}

export function applyExperiment(stateDir, id, plan, root) {
  return edit(stateDir, state => {
    requireOpen(state);
    const e = requireExperiment(state, id, ["qualified"]);
    if (digest(plan) !== e.planHash || digest(bundle(worker(root))) !== e.workerHash) throw new Error("Proposal changed.");
    checkCandidate(stateDir, plan);
    if (e.skill) {
      const change = skillChange(root, plan);
      if (digest(change.before) !== e.previousSkill || digest(change.after) !== e.nextSkill) throw new Error("Skill changed.");
      change.apply();
    }
    e.status = "applied";
  });
}

export function recordDeployment(stateDir, id, commit, root) {
  if (!commitPattern.test(commit)) throw new Error("Expected full commit.");
  return edit(stateDir, state => {
    requireOpen(state);
    const e = requireExperiment(state, id, ["applied"]);
    if (e.skill && digest(managedSource(path.join(root, "assets/skills"), e.skill)) !== e.nextSkill ||
        digest(bundle(worker(root))) !== e.workerHash) throw new Error("Release contents differ from experiment.");
    Object.assign(e, { status: "monitoring", commit, deployedAt: Date.now() });
  });
}

export async function monitorExperiments(stateDir, { workerDir, skillsDir, commit, recoverId, verifyId }) {
  const state = readState(stateDir);
  const rows = recoverId ? [requireExperiment(state, recoverId, ["suspended"])]
    : state.experiments.filter(e => e.commit && e.commit === commit && (e.status === "monitoring" ||
      e.status === "verified" && (verifyId === e.id || Date.now() - e.checkedAt >= 6 * 3600_000)));
  if (verifyId && !rows.some(e => e.id === verifyId)) throw new Error("No matching deployment.");
  if (!rows.length) return experimentSummary(stateDir);
  if (!commitPattern.test(commit) || recoverId && rows[0].commit === commit) throw new Error("Expected verified replacement revision.");
  reserve(stateDir, 1, true);
  let outcomes;
  try {
    const report = await replayProduct(workerDir);
    const healthy = report.coverage === "complete" && Object.keys(report.cases).length > 0 &&
      Object.values(report.cases).every(v => v === "pass");
    outcomes = rows.map(e => {
      const grade = compareBenchmarks(e.product.after, report);
      const valid = healthy && grade.comparable && !grade.regressed.length && report.source === e.workerHash &&
        (!e.skill || digest(managedSource(skillsDir, e.skill)) === e.nextSkill);
      return { e, valid, reason: "live-regression" };
    });
  } catch (error) {
    // A missing module or a crashed child is never evidence of a healthy deploy.
    if (recoverId) throw error;
    outcomes = rows.map(e => ({ e, valid: false, reason: "verification-failed" }));
  }
  edit(stateDir, current => {
    for (const { e, valid, reason } of outcomes) {
      const row = requireExperiment(current, e.id, [e.status]);
      if (recoverId && !valid) throw new Error("Recovery must restore the qualified build and pass replay.");
      row.status = recoverId ? "recovered" : valid ? "verified" : "suspended";
      row.checkedAt = Date.now();
      if (recoverId) Object.assign(row, { recoveryCommit: commit, reason: "verified-recovery" });
      if (!valid) row.reason = reason;
    }
  });
  return experimentSummary(stateDir);
}

async function main() {
  const { positionals: [command, first, second], values } = parseArgs({ allowPositionals: true,
    options: Object.fromEntries(["baseline", "cases", "model", "worker-dir", "skills-dir"].map(k => [k, { type: "string" }])) });
  const stateDir = path.join(os.homedir(), ".rudder/self-rsi");
  const root = process.cwd();
  if (["recover", "verify"].includes(command) && (!second || second !== process.env.RUDDER_WORKER_COMMIT)) {
    throw new Error("Verify on the home running the specified worker commit.");
  }
  if (command === "freeze") freezeCases(stateDir, first, readBenchmark(values.cases));
  else if (command === "run") {
    const row = await runExperiment({ stateDir, root, baseline: values.baseline, plan: readBenchmark(first),
      cases: values.cases && readBenchmark(values.cases), model: values.model });
    if (row.status !== "qualified") process.exitCode = 1;
  } else if (command === "apply") applyExperiment(stateDir, first, readBenchmark(second), root);
  else if (command === "deployed") recordDeployment(stateDir, first, second, root);
  else if (["verify", "recover"].includes(command)) {
    const result = await monitorExperiments(stateDir, { workerDir: values["worker-dir"], skillsDir: values["skills-dir"],
      commit: second, verifyId: command === "verify" ? first : null, recoverId: command === "recover" ? first : null });
    if (result.suspended) process.exitCode = 1;
  } else throw new Error("Expected freeze, run, apply, deployed, verify or recover.");
  console.log(JSON.stringify(experimentSummary(stateDir)));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error.cmd ? "Controlled replay failed. Check the isolated runner and model availability." : error.message);
    process.exitCode = 1;
  });
}
