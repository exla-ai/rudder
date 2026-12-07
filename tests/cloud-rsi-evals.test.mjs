import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createRsiGraphManager, evaluateVerdict, readGraph } from "../cloud/worker/rsi-graph.mjs";
import { BUILTIN_EVALS, createEvalsManager, matchesToolName, parseJudgeJson, runTier1Rules } from "../cloud/worker/evals.mjs";

test("RSI graph verdict evaluation and builder<->validator loop execution with usage fallback", async () => {
  assert.equal(evaluateVerdict("All tests pass. VERDICT: PASS"), "pass");
  assert.equal(evaluateVerdict("Found regression. VERDICT: FAIL"), "fail");
  assert.equal(evaluateVerdict("Build failed with 2 errors"), "fail");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-rsi-test-"));
  fs.mkdirSync(path.join(tmp, ".rudder"), { recursive: true });
  try {
    const rpcCalls = [];
    const fallbackCalls = [];
    const project = {
      workspaceId: "ws-1",
      name: "demo",
      dir: tmp,
      status: "running",
      agents: () => [
        { id: "run-builder", status: "done", updatedAt: 100, summary: "Implemented feature X cleanly." },
        { id: "run-validator", status: "done", updatedAt: 200, summary: "VERDICT: FAIL - missing edge case test." },
      ],
    };
    const mgr = createRsiGraphManager({
      projects: () => [project],
      rpc: async (method, params) => {
        rpcCalls.push({ method, params });
        return { ok: true };
      },
      usageFallback: {
        set: async (dir, runId, models) => { fallbackCalls.push({ dir, runId, models }); },
      },
    });

    await mgr.handle(project, {
      op: "save",
      nodes: [
        {
          id: "n1", name: "Builder", role: "builder", prompt: "Build it", x: 100, y: 100,
          runId: "run-builder", backend: "claude", model: "claude-sonnet-4-6",
          fallback: [{ backend: "codex", model: "gpt-5.3-codex", effort: "auto", account: "main" }],
        },
        {
          id: "n2", name: "Validator", role: "validator", prompt: "Check it", x: 400, y: 100,
          runId: "run-validator", backend: "codex",
        },
      ],
      edges: [
        { id: "e1", from: "n1", to: "n2", kind: "validate", maxIterations: 3 },
        { id: "e2", from: "n2", to: "n1", kind: "loop", maxIterations: 3 },
      ],
    });
    assert.equal(fallbackCalls.length, 1);
    assert.equal(fallbackCalls[0].runId, "run-builder");

    await mgr.handle(project, { op: "run" });
    assert.equal(readGraph(tmp).active, true);

    mgr.observeProjects([{ workspaceId: "ws-1", name: "demo", status: "running", agents: project.agents() }]);
    await new Promise((r) => setTimeout(r, 40));

    // Builder steered Validator (validate) AND Validator's FAIL looped back to Builder (iter 1/3).
    const sends = rpcCalls.filter((c) => c.method === "send");
    assert.ok(sends.some((s) => s.params.runId === "run-validator" && /Validation request/.test(s.params.text)));
    assert.ok(sends.some((s) => s.params.runId === "run-builder" && /RSI Loop iteration 1\/3/.test(s.params.text)));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Custom Evals Tier 1 rules (web_search_worked), Tier 2 JSON parser, and spec persistence", async () => {
  const webSearch = BUILTIN_EVALS.find((e) => e.id === "web_search_worked");
  assert.ok(matchesToolName("search_web", webSearch.match.tools));
  assert.ok(matchesToolName("mcp__exa__web_search", webSearch.match.tools));
  assert.ok(!matchesToolName("read_file", webSearch.match.tools));

  const passRes = runTier1Rules(webSearch, {
    isError: false,
    output: "Found 3 relevant docs explaining Fly.io remote builders and deployment caching. Details at https://fly.io/docs/reference/builders/ with full examples.",
  });
  assert.equal(passRes.pass, true);

  const captchaRes = runTier1Rules(webSearch, {
    isError: false,
    output: "403 Forbidden - Please verify you are human via CAPTCHA before accessing https://example.com/search results page content.",
  });
  assert.equal(captchaRes.pass, false);

  const judge = parseJudgeJson('Here is my verdict:\n{"pass": true, "score": 0.9, "reason": "Grounded in cited docs."}');
  assert.deepEqual(judge, { pass: true, score: 0.9, reason: "Grounded in cited docs." });

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-evals-test-"));
  try {
    const mgr = createEvalsManager({ dataDir: tmp, home: tmp, projects: () => [] });
    const saved = await mgr.handle({
      op: "save",
      spec: {
        name: "Custom search grounding",
        match: { tools: ["search_web"] },
        rules: [{ kind: "not_error" }],
        judge: { enabled: true, sampleRate: 0.5, rubric: "Verify citations" },
      },
    });
    assert.ok(saved.specs.some((s) => s.name === "Custom search grounding" && s.judge.sampleRate === 0.5));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
