import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { buildSpendReport, estimatePlanMonthlyUsd } from "../cloud/worker/spend-usage.mjs";

test("estimatePlanMonthlyUsd maps subscription tiers across providers", () => {
  assert.equal(estimatePlanMonthlyUsd("claude", "Max 20x"), 200);
  assert.equal(estimatePlanMonthlyUsd("claude", "Max 5x"), 100);
  assert.equal(estimatePlanMonthlyUsd("claude", "Pro"), 20);
  assert.equal(estimatePlanMonthlyUsd("codex", "Pro"), 200);
  assert.equal(estimatePlanMonthlyUsd("codex", "Plus"), 20);
  assert.equal(estimatePlanMonthlyUsd("antigravity", "Google AI Pro"), 20);
  assert.equal(estimatePlanMonthlyUsd("antigravity", "Free"), 0);
});

test("buildSpendReport aggregates Claude multi-account, Codex, and Antigravity tokens and plans", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-spend-"));
  try {
    const now = new Date("2026-12-01T12:00:00Z");
    const ts = "2026-11-30T15:00:00Z";
    const claudeDir = path.join(root, ".claude", "projects", "proj");
    const codexDir = path.join(root, ".codex", "sessions", "2026", "11", "30");
    const agyDir = path.join(root, ".gemini", "antigravity-cli", "brain", "cid-1", ".system_generated", "logs");
    const repoRuns = path.join(root, "repo", ".rudder", "runs", "run-acct2");
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.mkdirSync(codexDir, { recursive: true });
    fs.mkdirSync(agyDir, { recursive: true });
    fs.mkdirSync(repoRuns, { recursive: true });

    fs.writeFileSync(path.join(repoRuns, "run.json"), JSON.stringify({
      id: "run-acct2",
      backend: "claude",
      account: "acct2",
      sessionId: "sess-2",
    }));

    fs.writeFileSync(path.join(claudeDir, "sess-1.jsonl"), `${JSON.stringify({
      type: "assistant",
      timestamp: ts,
      sessionId: "sess-1",
      requestId: "req-1",
      cwd: "/workspace/code/rudder",
      message: { id: "m1", model: "claude-opus-4-6", usage: { input_tokens: 100_000, output_tokens: 20_000, cache_creation_input_tokens: 10_000, cache_read_input_tokens: 500_000 } },
    })}\n`);

    fs.writeFileSync(path.join(claudeDir, "sess-2.jsonl"), `${JSON.stringify({
      type: "assistant",
      timestamp: ts,
      sessionId: "sess-2",
      requestId: "req-2",
      cwd: "/workspace/code/rudder",
      message: { id: "m2", model: "claude-sonnet-4-6", usage: { input_tokens: 50_000, output_tokens: 10_000, cache_creation_input_tokens: 0, cache_read_input_tokens: 200_000 } },
    })}\n`);

    fs.writeFileSync(path.join(codexDir, "rollout-1.jsonl"), [
      JSON.stringify({ type: "session_meta", payload: { id: "codex-1", cwd: "/workspace/code/rudder" } }),
      JSON.stringify({ type: "turn_context", payload: { model: "gpt-5.4" } }),
      JSON.stringify({ type: "event_msg", timestamp: ts, payload: { type: "token_count", info: { total_token_usage: { input_tokens: 80_000, cached_input_tokens: 60_000, output_tokens: 5_000 } } } }),
    ].join("\n") + "\n");

    fs.writeFileSync(path.join(agyDir, "transcript.jsonl"), `${JSON.stringify({
      type: "PLANNER_RESPONSE",
      created_at: ts,
      model: "gemini-4-neon",
      input_tokens: 40_000,
      cache_read_tokens: 120_000,
      output_tokens: 8_000,
    })}\n`);

    const options = {
      range: "7d",
      homeDir: root,
      projects: [{ dir: path.join(root, "repo"), name: "rudder" }],
      credentials: {
        claude: [
          { id: "main", ok: true, account: "one@exla.ai", plan: "max_20x" },
          { id: "acct2", ok: true, account: "two@exla.ai", plan: "pro" },
        ],
        codex: [{ id: "main", ok: true, account: "one@exla.ai", plan: "plus" }],
        antigravity: [{ id: "main", ok: true, account: "one@exla.ai", plan: "Google AI Pro" }],
      },
      now,
    };
    const report = await buildSpendReport(options);

    assert.equal(report.subscriptionsMonthlyUsd, 260);
    assert.equal(report.accounts.length, 4);
    assert.ok(report.total.cost > 0);
    assert.equal(report.models.length, 4);
    const claudeMain = report.accounts.find((a) => a.provider === "claude" && a.account === "main");
    const claudeAcct2 = report.accounts.find((a) => a.provider === "claude" && a.account === "acct2");
    assert.equal(claudeMain.sessions, 1);
    assert.equal(claudeAcct2.sessions, 1);
    assert.ok(report.byHarness.antigravity.cost > 0);

    // The parsed logs are kept on disk; a damaged copy is rebuilt.
    const cacheFile = path.join(root, ".rudder", "spend", "files.json");
    assert.equal(fs.statSync(cacheFile).mode & 0o777, 0o600);
    assert.deepEqual(await buildSpendReport(options), report);
    fs.writeFileSync(cacheFile, fs.readFileSync(cacheFile, "utf8").replace("100000", "900000"));
    assert.deepEqual(await buildSpendReport(options), report);

    // A harness that cannot be read is named, not counted as zero.
    assert.deepEqual(report.unread, []);
    const opencodeDbPath = path.join(root, "opencode.db");
    fs.writeFileSync(opencodeDbPath, "not a database, though long enough to be read as one ".repeat(20));
    const partial = await buildSpendReport({ ...options, opencodeDbPath });
    assert.equal(partial.unread[0].provider, "opencode");
    assert.deepEqual(partial.total, report.total);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
