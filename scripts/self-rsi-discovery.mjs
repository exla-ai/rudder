// Run-local evidence never crosses the admin RPC. Rank recurrence with explicit
// relative weights, not invented seconds, prices or counterfactual savings.
import path from "node:path";
import { compareBenchmarks, fingerprint, readBenchmark, writeBenchmark } from "./self-rsi-benchmark.mjs";

const DAY = 86_400_000;
const WINDOW_DAYS = 30;
const MAX_CANDIDATES = 100;
const WORKFLOWS = new Set(["build", "test", "release", "deploy", "dependency", "documentation", "review"]);
// Tier, impact per affected run, effort, investigation to try first.
const RULES = new Map(Object.entries({
  verification_retry: [0, 6, 3, "Check completion evidence and the verification gate"],
  provider_unavailable: [0, 8, 3, "Check model routing and availability"],
  build_failure: [1, 5, 4, "Reproduce the build in a clean environment"],
  auth_failure: [1, 7, 4, "Check credential freshness before work begins"],
  missing_dependency: [1, 6, 3, "Check the worker image and project setup"],
  command_retry: [2, 3, 5, "Reproduce retries and check the command interface"],
  excessive_polling: [2, 4, 3, "Check whether the agent can wait for completion"],
  missed_skill: [2, 4, 4, "Check automatic routing before changing skill selection"],
  user_correction: [3, 4, 4, "Check whether a follow-up corrected a missed instruction"],
  repeated_read: [3, 2, 4, "Check context selection and repeated file reads"],
  context_compaction: [3, 3, 5, "Measure avoidable context before compaction"],
  repeated_skill: [4, 2, 3, "Check why instructions were loaded repeatedly"],
  skill_error: [4, 5, 3, "Reproduce the skill failure on the installed version"],
  repeated_workflow: [5, 4, 6, "Check existing tools and skills before proposing a new skill"],
  tool_failure: [6, 2, 6, "Review tool choices and instructions"],
}));

function median(values) {
  if (!values.length) return null;
  const sorted = values.sort((a, b) => a - b);
  const i = Math.floor(sorted.length / 2);
  return (sorted[i] + sorted[sorted.length - 1 - i]) / 2;
}

function outcomes(runs) {
  const passed = runs.filter(r => r.outcome === "success");
  const resolved = runs.filter(r => r.outcome === "success" || r.outcome === "failure");
  const measured = resolved.filter(r => Number.isFinite(r.costUsd) && r.costUsd >= 0);
  const medianSuccess = key => median(passed.map(r => r[key]).filter(n => Number.isFinite(n) && n >= 0));
  return {
    runs: runs.length, success: passed.length, failure: resolved.length - passed.length,
    unknown: runs.length - resolved.length, measuredCosts: measured.length,
    costPerSuccessUsd: passed.length && measured.length === resolved.length
      ? measured.reduce((sum, r) => sum + r.costUsd, 0) / passed.length : null,
    medianDurationMs: medianSuccess("durationMs"), medianTokens: medianSuccess("tokens"),
  };
}

function peerKey(r) {
  if (r.truncated || !r.model || !r.project || !WORKFLOWS.has(r.workflow)) return null;
  return JSON.stringify([r.harness, r.model, r.project, r.workflow]);
}

function skillProfiles(telemetry, runs) {
  const unused = new Set(telemetry.unusedSkills.map(s => s.name));
  const oversized = new Set(telemetry.oversizedSkills.map(s => s.name));
  const drift = new Set(telemetry.driftedDuplicates.map(s => s.name));
  return telemetry.inventory.map(({ name, hash, origin, invocations, errors, descriptionBytes, bodyBytes }) => {
    const used = runs.filter(r => hash && r.skills.some(s => s.name === name && s.hash === hash));
    const eligible = new Set(used.map(peerKey).filter(Boolean));
    const peers = runs.filter(r => eligible.has(peerKey(r)) && !r.skills.some(s => s.name === name));
    const missed = runs.filter(r => r.signals.some(s => s.kind === "missed_skill" && s.skill === name)).length;
    const recommendation = drift.has(name) ? "Review divergent versions"
      : errors ? "Inspect failed calls"
      : missed ? "Review selection"
      : unused.has(name) ? "Review inactivity"
      : oversized.has(name) ? "Review size when loaded"
      : !used.length ? "Collect usage" : "Monitor outcomes";
    return { name, hash, origin, invocations, errors, descriptionBytes, bodyBytes, missed,
      withSkill: outcomes(used), withoutSkill: outcomes(peers), recommendation };
  }).sort((a, b) => b.invocations - a.invocations || a.name.localeCompare(b.name));
}

function rank(runs, now, history, experiments, inventory) {
  const groups = new Map();
  const owned = new Set(inventory.filter(s => s.origin === "rudder").map(s => s.name));
  const installed = new Set(inventory.map(s => s.name));
  for (const run of runs) {
    for (const { kind, count, skill, subtype } of run.signals) {
      if (!RULES.has(kind) || !Number.isSafeInteger(count) || count <= 0) continue;
      if (skill && !installed.has(skill)) continue;
      const workflow = kind === "repeated_workflow" ? subtype : null;
      if (kind === "repeated_workflow" && (typeof workflow !== "string" ||
          workflow.split("/").length !== 3 || workflow.split("/").some(step => !WORKFLOWS.has(step)))) continue;
      const id = fingerprint(JSON.stringify([kind, skill, workflow]));
      if (!groups.has(id)) groups.set(id, { id, kind, skill: skill ?? null, workflow, count: 0, runs: new Map() });
      const group = groups.get(id);
      group.count += count;
      group.runs.set(run.runId, run);
    }
  }
  const items = [];
  for (const { id, kind, skill, workflow, count, runs: affected } of groups.values()) {
    const [tier, impact, effort, suggestion] = RULES.get(kind);
    const all = [...affected.values()];
    const complete = all.filter(r => !r.truncated);
    const n = complete.length;
    const lastSeenAt = Math.max(...all.map(r => r.at));
    const confidence = n >= 10 ? "high" : n >= 3 ? "medium" : "low";
    const recent = complete.filter(r => r.at >= now - 7 * DAY).length;
    // A run contributes once even if a command is repeated thousands of times.
    const score = Math.max(0, Math.round(impact * (recent + (n - recent) / 4) * Math.min(1, n / 5) - effort));
    const seen = history[id];
    const trial = experiments.find(e => e.candidateId === id);
    const eligible = n >= 3 && recent > 0 && score > 0 && (!skill || owned.has(skill)) && kind !== "tool_failure";
    const status = trial ? "evaluated" : seen ? "dispatched" : n < 3 ? "observing" : eligible ? "queued" : "review";
    items.push({
      id, kind, skill, tier, workflow, intervention: workflow ? suggestion + " for " + workflow : suggestion,
      runs: all.length, count, projects: new Set(all.map(r => r.project).filter(Boolean)).size,
      models: new Set(all.map(r => r.model).filter(Boolean)).size,
      score, confidence, lastSeenAt, status, runIds: complete.map(r => r.runId),
    });
  }
  return items.sort((a, b) => b.score - a.score || a.tier - b.tier || a.id.localeCompare(b.id)).slice(0, MAX_CANDIDATES);
}

function benchmarkSummary({ suite, at, coverage, cases, mode, ...rest }, series) {
  const summary = {
    suite, at, coverage, mode, total: cases ? Object.keys(cases).length : null,
    passed: cases ? Object.values(cases).filter(value => value === "pass").length : null,
    previousPassed: null, improved: null, regressed: null,
  };
  if (mode !== "controlled" || coverage !== "complete") return summary;
  const after = { suite, coverage, cases, mode, ...rest };
  for (const before of (series?.history ?? []).toReversed()) {
    if (before.source === after.source || Date.parse(before.at) >= Date.parse(at)) continue;
    const comparison = compareBenchmarks(before, after);
    if (comparison.comparable) {
      summary.previousPassed = comparison.beforePassed;
      summary.improved = comparison.improved.length;
      summary.regressed = comparison.regressed.length;
      break;
    }
  }
  return summary;
}

// An outcome after deployment is observational, even with matching peers.
// A run that straddled revisions cannot establish exposure to a change.
function exposure(experiment, runs, candidates) {
  if (!experiment.deployedAt || !experiment.commit) return null;
  const evidence = candidates.find(c => c.id === experiment.candidateId)?.runIds;
  if (!evidence) return null;
  const eligible = new Set(runs.filter(r => evidence.includes(r.runId) && r.at < experiment.deployedAt).map(peerKey).filter(Boolean));
  const after = runs.filter(r => r.commit === experiment.commit && r.startedAt >= experiment.deployedAt && eligible.has(peerKey(r)));
  const matched = new Set(after.map(peerKey));
  if (!matched.size) return null;
  const before = runs.filter(r => r.commit && r.commit !== experiment.commit && r.at < experiment.deployedAt && matched.has(peerKey(r)));
  return before.length ? { before: outcomes(before), after: outcomes(after) } : null;
}

export function discover({ stateDir, now, telemetry, samples, suites, state, experiments }) {
  const source = readBenchmark(path.join(stateDir, "trajectories.json"));
  if (!source) return null;
  if (!Number.isFinite(source.at) || !Array.isArray(source.runs)) throw new Error("Invalid trajectory report");
  const unique = new Map();
  for (const run of source.runs) {
    if (run.at <= now && run.at > now - WINDOW_DAYS * DAY && run.at > (unique.get(run.runId)?.at ?? 0)) unique.set(run.runId, run);
  }
  const runs = [...unique.values()];
  const days = new Map();
  for (const run of runs) {
    const day = new Date(run.at).toISOString().slice(0, 10);
    if (!days.has(day)) days.set(day, []);
    days.get(day).push(run);
  }
  const history = state.investigated ??= {};
  for (const [id, at] of Object.entries(history)) if (at <= now - WINDOW_DAYS * DAY) delete history[id];
  const candidates = rank(runs, now, history, experiments, telemetry.inventory);
  writeBenchmark(path.join(stateDir, "candidates.json"), { at: now, runs: runs.length, candidates });
  const { agents, traces, unavailable, excluded, truncated } = source.coverage;
  return {
    at: now, windowDays: WINDOW_DAYS,
    coverage: { agents, traces, unavailable, excluded, truncated, at: source.at },
    outcomes: outcomes(runs),
    trend: [...days.keys()].sort().map(day => ({ day, ...outcomes(days.get(day)) })),
    candidates: candidates.map(({ runIds, ...summary }) => summary),
    skills: skillProfiles(telemetry, runs),
    benchmarks: samples.map(sample => benchmarkSummary(sample, suites?.[sample.suite])),
    experiments: experiments.map(e => ({ ...e, observed: exposure(e, runs, candidates) })),
  };
}

// Only fresh, complete scans can start new improvement work. Existing outages
// and explicit bug reports are handled independently by the monitor.
export function nextInvestigation(report, now) {
  if (!report || report.coverage.at < now - 60 * 60_000 || report.coverage.at > now ||
      !report.coverage.traces || report.coverage.unavailable) return null;
  return report.candidates.filter(c => c.status === "queued").sort((a, b) => a.tier - b.tier || b.score - a.score)[0] ?? null;
}
