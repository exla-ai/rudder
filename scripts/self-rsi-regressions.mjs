import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { evaluateActions, evaluateEvalResults } from "./self-rsi-evaluation.mjs";
import { fingerprint } from "./self-rsi-benchmark.mjs";

const send = "00000000-0000-0000-0000-000000000001";
const lines = (rows) => rows.map((row) => JSON.stringify(row)).join("\n");

// Preserve fixture meaning when adding cases from confirmed incidents. A
// change to these inputs or assertions starts a new comparison series.
export async function runRegressionCases(workerDir, at) {
  const now = Date.parse(at);
  const since = now - 1800_000;
  const event = (action, outcome, data = {}) => ({ action, outcome, ts: now - 60_000, ...data });
  const checks = {};
  const cases = (samples) => evaluateActions(lines(samples), since, now);
  const queued = event("send", "pending", { requestId: send, runId: "fixture" });
  const unconfirmed = cases([queued]);
  checks.send_queue_ages_without_delivery = unconfirmed.counts.send?.confirmed === undefined &&
    unconfirmed.anomalies["send:receipt_unobserved"] === 1;
  const delivered = cases([queued, event("send", "confirmed", { requestId: send, runId: "fixture", ts: now - 20_000 })]);
  checks.send_transcript_confirms_delivery = delivered.counts.send?.confirmed === 1 &&
    !delivered.anomalies["send:receipt_unobserved"];

  const interrupt = cases([event("interrupt", "accepted", { reason: "escape_receipt" })]);
  checks.interrupt_receipt_does_not_confirm_stop = interrupt.counts.interrupt?.accepted === 1 &&
    interrupt.counts.interrupt?.confirmed === undefined;

  const selection = event("model_switch", "accepted", { model: "fixture-picked", runId: "fixture", source: "app" });
  const restore = event("model_switch", "accepted", {
    ts: selection.ts + 2000, model: "fixture-restored", runId: "fixture", source: "usage_restore",
  });
  checks.model_switch_detects_rapid_automatic_restore = cases([selection, restore])
    .anomalies["model_switch:manual_selection_quickly_reverted"] === 1;
  checks.model_switch_allows_deliberate_change = !cases([selection, { ...restore, source: "app" }])
    .anomalies["model_switch:manual_selection_quickly_reverted"];

  const file = cases([event("file_open", "failed", { reason: "missing" }), event("file_open", "confirmed", { reason: "file_read" })]);
  checks.file_open_distinguishes_missing_from_read = file.anomalies["file_open:missing"] === 1 &&
    file.counts.file_open?.confirmed === 1;

  const result = { ts: now - 2, pass: false, evalId: "fixture_tool", messageId: "one", runId: "fixture" };
  const grades = evaluateEvalResults(lines([result, { ...result, ts: now - 1 }]), since);
  checks.tool_failure_is_counted_once = grades.failures === 1 && grades.repeats === 1;
  checks.tool_log_corruption_is_visible = evaluateEvalResults("{", since).malformed === 1;

  let coverage = "complete";
  let source = "unknown";
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-rsi-cases-"));
  try {
    const file = path.join(workerDir, "self-rsi-observer.mjs");
    const { createSelfRsiObserver } = await import(pathToFileURL(file));
    source = fingerprint(fs.readFileSync(file, "utf8") + fs.readFileSync(new URL("./self-rsi-evaluation.mjs", import.meta.url), "utf8"));
    const observer = createSelfRsiObserver({ home: tmp });
    observer.observeTrace({
      snapshot: { workspaceId: "fixture" }, agent: { id: "agent" }, messages: [
        { role: "system", kind: "notice", stopped: true, ts: now - 1 },
        { role: "assistant", ts: now - 2, text: "model not supported" },
        { role: "system", kind: "notice", level: "error", ts: now - 3, text: "model not supported" },
        { role: "tool", ts: now - 4, tool: { name: "Read", isError: true, output: "ENOENT" } },
      ],
    }, now);
    observer.finishScan(now);
    const { counts } = JSON.parse(fs.readFileSync(path.join(tmp, ".rudder", "self-rsi", "traces.json"), "utf8"));
    checks.interrupt_stop_requires_trace_evidence = counts.trace_turn_stopped === 1;
    checks.model_refusal_requires_provider_error_notice = counts.provider_model_unavailable === 1;
    checks.trace_identifies_missing_file = counts.agent_file_missing === 1;
  } catch (error) {
    if (error.code !== "ENOENT" && error.code !== "ERR_MODULE_NOT_FOUND") throw error;
    coverage = "partial";
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  return {
    suite: "regressions", mode: "controlled", revision: fingerprint(fs.readFileSync(new URL(import.meta.url))), source, cohort: "synthetic", coverage, at,
    cases: Object.fromEntries(Object.entries(checks).map(([id, passed]) => [id, passed ? "pass" : "fail"])),
  };
}
