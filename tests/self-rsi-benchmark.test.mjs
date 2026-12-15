import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runVoiceCases, voiceFinding } from "../scripts/self-rsi-voice.mjs";
import { benchmarkSamples, compareBenchmarks, recordBenchmarks } from "../scripts/self-rsi-benchmark.mjs";
import { runRegressionCases } from "../scripts/self-rsi-regressions.mjs";

const sample = {
  suite: "coordinator", mode: "controlled", revision: "1", cohort: "haiku", coverage: "complete",
  at: "2026-12-10T00:00:00.000Z", source: "before", cases: { send: "fail", switch: "pass" },
};
const changed = { ...sample, source: "after", cases: { send: "pass", switch: "fail" } };

test("compares the same complete cases and reports their individual changes", () => {
  assert.deepEqual(compareBenchmarks(sample, changed), {
    comparable: true, total: 2, beforePassed: 1, afterPassed: 1, improved: ["send"], regressed: ["switch"],
  });
  for (const [key, value, reason] of [
    ["cohort", "opus", "cohort"],
    ["coverage", "partial", "coverage-or-mode"],
    ["revision", "2", "revision"],
    ["cases", { send: "pass" }, "case-set"],
    ["cases", { send: "pass", switch: "unavailable" }, "case-set"],
  ]) {
    assert.deepEqual(compareBenchmarks(sample, { ...changed, [key]: value }), { comparable: false, reason });
  }
});

test("repeated and stale reports do not count as new trials", (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-benchmark-test-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const file = path.join(temp, "benchmarks.json");
  recordBenchmarks(file, [sample]);
  recordBenchmarks(file, [sample, changed]);
  const stale = { ...changed, coverage: "stale-report", cases: {} };
  assert.deepEqual(recordBenchmarks(file, [stale]).suites.coordinator, {
    latest: stale, history: [sample, changed],
  });
});

test("product fixtures run against the current trace observer", async () => {
  const result = await runRegressionCases(new URL("../cloud/worker/", import.meta.url).pathname, sample.at);
  assert.equal(result.coverage, "complete");
  assert.equal(Object.keys(result.cases).length, 11);
  assert.deepEqual(Object.entries(result.cases).filter(([, status]) => status !== "pass"), []);
});

test("Voice distinguishes a missing worker build from synthetic speech results and flags a recurrence", async () => {
  const missing = await runVoiceCases(sample.at, new URL("./missing-voice-build/", import.meta.url));
  assert.equal(missing.coverage, "unavailable");
  const unavailable = voiceFinding(missing);
  assert.match(unavailable.finding, /build unavailable/);
  assert.equal(voiceFinding(missing, unavailable.signature).finding, null);

  const data = {
    at: sample.at, since: 0, health: {}, browser: { pageErrors: [], serverErrors: [] }, evals: {},
    product: { traces: {}, actions: { counts: {}, anomalies: {} } },
    voiceSmoke: { at: sample.at, model: "test/voice", source: "abc", coverage: "complete",
      checks: [{ id: "brief_status", status: "pass", text: "private-answer" }] },
  };
  const realtime = benchmarkSamples(data).find(s => s.suite === "voice.realtime");
  assert.deepEqual(realtime.cases, { brief_status: "pass" });
  assert.doesNotMatch(JSON.stringify(realtime), /private-answer/);
  assert.equal(compareBenchmarks(missing, realtime).comparable, false);
  const recovered = voiceFinding({ coverage: "complete", cases: { brief_status: "pass" } }, unavailable.signature);
  assert.equal(recovered.finding, null);
  assert.equal(voiceFinding(missing, recovered.signature).finding, unavailable.finding);
});
