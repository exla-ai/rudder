import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const HISTORY_LIMIT = 256;
const MAX_MODEL_AGE = 26 * 60 * 60_000;
const tags = /^[a-zA-Z0-9_./:@-]{1,180}$/;
const tag = (value, missing = "unknown") => tags.test(value || "") ? value : missing;
const count = (value) => Number.isSafeInteger(value) && value >= 0 ? value : 0;
export const fingerprint = (value) => createHash("sha256").update(value).digest("hex").slice(0, 16);

export function readBenchmark(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

export function writeBenchmark(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const next = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(next, JSON.stringify(data) + "\n", { mode: 0o600 });
  fs.renameSync(next, file);
}

function modelSample(suite, report, at) {
  const current = Date.parse(report?.at);
  let coverage = tag(report?.coverage, "no-run");
  if (coverage === "complete" || coverage === "partial") {
    if (!Number.isFinite(current) || !Array.isArray(report.checks)) {
      coverage = "invalid-report";
    } else if (suite !== "browser.mock" && Date.parse(at) - current > (suite === "browser.panels" ? 70 * 60_000 : MAX_MODEL_AGE)) {
      coverage = "stale-report";
    }
  }
  const cases = {};
  if (coverage === "complete" || coverage === "partial") {
    for (const item of report.checks) {
      if (tags.test(item?.id) && ["pass", "fail", "unavailable"].includes(item.status)) cases[item.id] = item.status;
    }
    if (!Object.keys(cases).length) coverage = "invalid-report";
  }
  return {
    suite, mode: "controlled", revision: tag(report?.revision, `${suite}-1`),
    source: tag(report?.source), cohort: tag(report?.resolvedModel ?? report?.model), coverage,
    at: Number.isFinite(current) ? report.at : at, cases,
  };
}

export function benchmarkSamples({ at, since, health, browser, evals, product, memoryEval, promptEval, browserEval, fixtures, panels, iphone, notifications, voiceSmoke }) {
  const image = tag(health.workerImage);
  const from = new Date(since).toISOString();
  const observed = (suite, coverage, metrics, options = {}) => ({
    suite, mode: "observed", revision: 1, source: "unknown", cohort: "home",
    at, from, coverage, metrics, ...options,
  });
  const samples = [
    observed("cloud.health", "observed", { responses: Number(Boolean(health.status)), healthy: Number(health.ok), latencyMs: count(health.ms) }, { source: image }),
    observed("agent.tools", evals.coverage === "complete" && !evals.checked ? "no-events" : evals.coverage, {
      gradedRows: count(evals.checked), newFailedCalls: count(evals.failures),
      repeatFailures: count(evals.repeats), malformedRows: count(evals.malformed),
    }),
    observed("agent.traces", product.traces.coverage, {
      agents: count(product.traces.agents), readableActiveTraces: count(product.traces.traces), unavailableTraces: count(product.traces.unavailable),
      helperTraces: count(product.traces.helperTraces), messagesScanned: count(product.traces.messages),
      providerModelRefusals: count(product.traces.counts?.provider_model_unavailable),
      missingFiles: count(product.traces.counts?.agent_file_missing),
      stoppedTurns: count(product.traces.counts?.trace_turn_stopped),
    }, { from: null, at: product.traces.at ? new Date(product.traces.at).toISOString() : at }),
    modelSample("memory", memoryEval, at),
    modelSample("coordinator", promptEval, at),
    modelSample("browser.mock", browserEval, at),
    modelSample("browser.panels", panels, at),
    modelSample("browser.iphone-app", iphone, at),
  ];

  for (const viewport of ["desktop", "mobile"]) {
    const view = browser.views?.find((view) => view.viewport === viewport);
    const state = tag(view?.state);
    const loaded = view && !view.issues.some((id) => id === "load_timeout" || id === "load_failed");
    samples.push(observed(`browser.${viewport}`, view ? "observed" : "unavailable", {
      navigationCompleted: Number(Boolean(loaded)),
      accountStateResolved: Number(state === "signed-out" || state === "authenticated"),
      visibleMain: Number(Boolean(loaded && !view.issues.includes("main_not_visible"))),
      horizontalOverflow: Number(Boolean(view?.issues.includes("horizontal_overflow"))),
      jsErrors: browser.pageErrors.filter((error) => error.startsWith(`${viewport}: `)).length,
      serverErrors: browser.serverErrors.filter((error) => error.startsWith(`${viewport}: `)).length,
    }, { cohort: state }));
  }
  for (const action of ["send", "interrupt", "model_switch", "file_open"]) {
    const counts = product.actions.counts[action];
    const metrics = Object.fromEntries(["accepted", "pending", "confirmed", "failed", "rejected"]
      .map((outcome) => [`${outcome}Receipts`, count(counts?.[outcome])]));
    if (action === "send") metrics.receiptsUnobserved = count(product.actions.anomalies["send:receipt_unobserved"]);
    if (action === "model_switch") metrics.quickManualReversions = count(product.actions.anomalies["model_switch:manual_selection_quickly_reverted"]);
    samples.push(observed(`action.${action}`, counts ? product.actions.coverage : "no-events", metrics));
  }
  if (notifications) samples.push(observed("notifications.home", notifications.coverage, notifications.metrics ?? {}, { source: image }));
  if (fixtures) samples.push(fixtures);
  if (voiceSmoke) samples.push(modelSample("voice.realtime", voiceSmoke, at));
  return samples;
}

export function recordBenchmarks(file, samples) {
  const data = readBenchmark(file) ?? { schema: 1, suites: {} };
  if (data.schema !== 1) throw new Error("Unsupported Self-RSI benchmark history schema.");
  for (const sample of samples) {
    const series = data.suites[sample.suite] ??= { latest: null, history: [] };
    // A daily model run and a trace snapshot are read by multiple monitor ticks.
    // Missing and stale coverage still stays visible, without creating trials.
    series.latest = sample;
    if (["no-run", "stale-report", "no-observations", "no-events"].includes(sample.coverage)) continue;
    if (series.history.some((row) => row.at === sample.at && row.source === sample.source &&
        row.revision === sample.revision && row.cohort === sample.cohort)) continue;
    series.history.push(sample);
    if (series.history.length > HISTORY_LIMIT) series.history.shift();
  }
  writeBenchmark(file, data);
  return data;
}

export function compareBenchmarks(before, after) {
  for (const key of ["suite", "mode", "revision", "cohort"]) {
    if (before[key] !== after[key]) return { comparable: false, reason: key };
  }
  if (before.mode !== "controlled" || before.coverage !== "complete" || after.coverage !== "complete") {
    return { comparable: false, reason: "coverage-or-mode" };
  }
  const ids = Object.keys(before.cases).sort();
  if (!ids.length || ids.join("\0") !== Object.keys(after.cases).sort().join("\0") ||
      [before, after].some(({ cases }) => Object.values(cases).some((status) => status !== "pass" && status !== "fail"))) {
    return { comparable: false, reason: "case-set" };
  }
  return {
    comparable: true, total: ids.length,
    beforePassed: ids.filter((id) => before.cases[id] === "pass").length,
    afterPassed: ids.filter((id) => after.cases[id] === "pass").length,
    improved: ids.filter((id) => before.cases[id] === "fail" && after.cases[id] === "pass"),
    regressed: ids.filter((id) => before.cases[id] === "pass" && after.cases[id] === "fail"),
  };
}

function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true, options: { before: { type: "string" }, after: { type: "string" } },
  });
  if (positionals.length !== 1 || Boolean(values.before) !== Boolean(values.after)) {
    throw new Error("Usage: node scripts/self-rsi-benchmark.mjs HISTORY [--before SOURCE --after SOURCE]");
  }
  const data = readBenchmark(positionals[0]);
  if (!data) throw new Error("No benchmark history yet.");
  if (values.before && values.after) {
    for (const [suite, { history }] of Object.entries(data.suites)) {
      const before = history.findLast((row) => row.source === values.before);
      const after = history.findLast((row) => row.source === values.after);
      if (!before && !after) continue;
      console.log(JSON.stringify({ suite, ...(before && after ? compareBenchmarks(before, after) : {
        comparable: false, reason: "missing-source",
      }) }));
    }
    return;
  }
  for (const { latest } of Object.values(data.suites)) {
    const { suite, coverage, cohort, source, cases, metrics } = latest;
    const result = cases && Object.keys(cases).length
      ? `${Object.values(cases).filter((status) => status === "pass").length}/${Object.keys(cases).length} passed`
      : metrics ? JSON.stringify(metrics) : "no scored cases";
    console.log(`${suite} [${coverage}; ${cohort}; ${source}] ${result}`);
  }
}

const entry = process.argv[1];
if (entry && fs.existsSync(entry) && fs.realpathSync(entry) === fileURLToPath(import.meta.url)) {
  main();
}
