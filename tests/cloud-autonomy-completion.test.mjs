import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_TIER3_GATES,
  classifyActionTier,
  classifyTaskMode,
  formatPolicyPrompt,
  loadAutonomyPolicy,
} from "../cloud/worker/autonomy-policy.mjs";
import {
  evaluateCompletionGate,
  extractTurnCommandReceipts,
  inspectLimits,
  inspectWorkspaceDefault,
  matchGlob,
  resetCompletionGate,
  shouldRequestCrossModelReview,
} from "../cloud/worker/completion-gate.mjs";
import {
  LEDGER_LIMITS,
  formatLedgerBrief,
  readWorkLedger,
  shouldRecommendReset,
  updateWorkLedger,
} from "../cloud/worker/work-ledger.mjs";
import { recentConversation } from "../cloud/worker/transcripts.mjs";
import { createMonitorManager } from "../cloud/worker/monitors.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `rudder-${prefix}-`));
}

function writePolicy(repoDir, content) {
  const dir = path.join(repoDir, ".rudder");
  fs.mkdirSync(dir, { recursive: true });
  const text = typeof content === "string" ? content : `${JSON.stringify(content, null, 2)}\n`;
  fs.writeFileSync(path.join(dir, "policy.json"), text, "utf8");
}

function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

// ---------------------------------------------------------------------------
// 1. Autonomy Policy

test("autonomy-policy: ENOENT returns safe unconfigured defaults", () => {
  const dir = makeTempDir("policy-enoent");
  try {
    assert.deepEqual([...DEFAULT_TIER3_GATES], [
      "external_send",
      "destructive_db",
      "billing_or_payment",
      "dns_delete",
      "app_store_submit",
      "force_push",
      "quota_reset",
    ]);

    const policy = loadAutonomyPolicy(dir);
    assert.deepEqual(policy, {
      configured: false,
      tier1AutoShip: false,
      deployTarget: null,
      checkCommands: [],
      highRiskPaths: [],
      tier3HardGates: [...DEFAULT_TIER3_GATES],
      maxAutoContinuations: 2,
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("autonomy-policy: valid policy loads, normalizes fields, and fails loudly on invalid JSON or types", () => {
  const dir = makeTempDir("policy-valid");
  try {
    writePolicy(dir, {
      tier1AutoShip: true,
      deployTarget: {
        healthUrl: "https://app.example.com/health",
        commitField: "commit",
        versionField: "version",
        expectStatus: 200,
      },
      checkCommands: [
        { command: "npm run check", paths: ["src/**", "cloud/**"] },
        { command: "node --test tests/smoke.test.mjs", glob: "tests/**" },
        "npm run lint",
      ],
      highRiskPaths: ["cloud/src/auth*", "migrations/**"],
      tier3HardGates: ["prod_db_drop"],
      maxAutoContinuations: 3,
    });

    const policy = loadAutonomyPolicy(dir);
    assert.equal(policy.configured, true);
    assert.equal(policy.tier1AutoShip, true);
    assert.equal(policy.deployTarget.healthUrl, "https://app.example.com/health");
    assert.equal(policy.deployTarget.commitField, "commit");
    assert.equal(policy.deployTarget.versionField, "version");
    assert.equal(policy.checkCommands.length, 3);
    assert.deepEqual(policy.checkCommands[0], { command: "npm run check", paths: ["src/**", "cloud/**"] });
    assert.deepEqual(policy.checkCommands[1], { command: "node --test tests/smoke.test.mjs", paths: ["tests/**"] });
    assert.deepEqual(policy.checkCommands[2], { command: "npm run lint", paths: ["**"] });
    assert.deepEqual(policy.highRiskPaths, ["cloud/src/auth*", "migrations/**"]);
    assert.ok(policy.tier3HardGates.includes("force_push"));
    assert.ok(policy.tier3HardGates.includes("prod_db_drop"));
    assert.equal(policy.maxAutoContinuations, 3);

    // Corrupt JSON
    writePolicy(dir, "{ not valid json");
    assert.throws(() => loadAutonomyPolicy(dir), /Invalid JSON/);

    // Non-object JSON
    writePolicy(dir, "[]");
    assert.throws(() => loadAutonomyPolicy(dir), /JSON object/);

    // Invalid tier1AutoShip type
    writePolicy(dir, { tier1AutoShip: "yes" });
    assert.throws(() => loadAutonomyPolicy(dir), /tier1AutoShip/);

    // Invalid deployTarget
    writePolicy(dir, { deployTarget: "https://example.com" });
    assert.throws(() => loadAutonomyPolicy(dir), /deployTarget/);
    writePolicy(dir, { deployTarget: { healthUrl: "ftp://example.com/health" } });
    assert.throws(() => loadAutonomyPolicy(dir), /healthUrl/);

    // Invalid checkCommands
    writePolicy(dir, { checkCommands: "npm test" });
    assert.throws(() => loadAutonomyPolicy(dir), /checkCommands/);
    writePolicy(dir, { checkCommands: [{ command: "" }] });
    assert.throws(() => loadAutonomyPolicy(dir), /command/);

    // Invalid highRiskPaths
    writePolicy(dir, { highRiskPaths: [42] });
    assert.throws(() => loadAutonomyPolicy(dir), /highRiskPaths/);

    // Invalid maxAutoContinuations type or out of range 0..3
    writePolicy(dir, { maxAutoContinuations: "2" });
    assert.throws(() => loadAutonomyPolicy(dir), /maxAutoContinuations/);
    writePolicy(dir, { maxAutoContinuations: 1.5 });
    assert.throws(() => loadAutonomyPolicy(dir), /maxAutoContinuations/);
    writePolicy(dir, { maxAutoContinuations: -1 });
    assert.throws(() => loadAutonomyPolicy(dir), /maxAutoContinuations/);
    writePolicy(dir, { maxAutoContinuations: 4 });
    assert.throws(() => loadAutonomyPolicy(dir), /maxAutoContinuations/);

    // 0 is valid
    writePolicy(dir, { maxAutoContinuations: 0 });
    assert.equal(loadAutonomyPolicy(dir).maxAutoContinuations, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("autonomy-policy: classifyTaskMode, classifyActionTier, and formatPolicyPrompt", () => {
  const buildPolicy = { configured: false, tier1AutoShip: false, tier3HardGates: [...DEFAULT_TIER3_GATES] };
  const autoShipPolicy = {
    configured: true,
    tier1AutoShip: true,
    deployTarget: { healthUrl: "https://rudder.exla.ai/health" },
    checkCommands: [{ command: "npm run check", paths: ["src/**"] }],
    highRiskPaths: ["cloud/src/auth*"],
    tier3HardGates: [...DEFAULT_TIER3_GATES, "custom_gate"],
    maxAutoContinuations: 2,
  };

  // Answer mode: greetings, status checks, read-only questions (even mentioning deploy/release)
  for (const prompt of [
    "",
    "hi",
    "thanks!",
    "status",
    "is prod up?",
    "what version is deployed right now?",
    "how do we deploy to fly?",
    "explain completion-gate.mjs",
    "explain how to release a version",
    "could you tell me how to deploy?",
    "can you summarize the diff?",
    "list open monitors",
    "check if staging is healthy",
  ]) {
    assert.equal(classifyTaskMode(prompt, buildPolicy), "answer", `expected answer for: ${prompt}`);
    assert.equal(classifyTaskMode(prompt, autoShipPolicy), "answer", `expected answer under autoShip for: ${prompt}`);
  }

  // Build vs ship for code-change tasks
  for (const prompt of [
    "fix the login crash on empty email",
    "can you refactor the parser module?",
    "investigate and fix the 500 error in /api/runs",
    "add unit tests for work-ledger.mjs",
  ]) {
    assert.equal(classifyTaskMode(prompt, buildPolicy), "build", `expected build for: ${prompt}`);
    assert.equal(classifyTaskMode(prompt, autoShipPolicy), "ship", `expected ship under autoShip for: ${prompt}`);
  }

  // Explicit ship requests always return ship
  for (const prompt of [
    "fix the navbar and deploy to prod",
    "ship this change",
    "please release v4.2.0",
    "publish the updated package",
  ]) {
    assert.equal(classifyTaskMode(prompt, buildPolicy), "ship", `expected ship for: ${prompt}`);
  }

  // Action tier classification
  for (const gate of DEFAULT_TIER3_GATES) {
    assert.equal(classifyActionTier(gate, autoShipPolicy), 3);
  }
  assert.equal(classifyActionTier("git_force_push", autoShipPolicy), 3);
  assert.equal(classifyActionTier("custom_gate", autoShipPolicy), 3);
  assert.equal(classifyActionTier("read", autoShipPolicy), 0);
  assert.equal(classifyActionTier("local_edit", autoShipPolicy), 0);
  assert.equal(classifyActionTier("check", autoShipPolicy), 0);
  assert.equal(classifyActionTier("preview", autoShipPolicy), 0);
  assert.equal(classifyActionTier("deploy", autoShipPolicy), 1);
  assert.equal(classifyActionTier("ship", autoShipPolicy), 1);
  assert.equal(classifyActionTier("deploy", buildPolicy), 2);
  assert.equal(classifyActionTier("ship", buildPolicy), 2);
  assert.equal(classifyActionTier("unknown_external_mutation", autoShipPolicy), 2);

  // formatPolicyPrompt stays strictly under 400 chars even with huge gate list
  const shortSummary = formatPolicyPrompt(autoShipPolicy);
  assert.ok(shortSummary.length > 20 && shortSummary.length < 400);
  assert.equal(shortSummary.includes("\u2014"), false);
  assert.equal(shortSummary.includes("\n"), false);

  const hugeSummary = formatPolicyPrompt({
    ...autoShipPolicy,
    tier3HardGates: Array.from({ length: 40 }, (_, i) => `very_long_custom_tier3_hard_gate_name_${i}`),
  });
  assert.ok(hugeSummary.length < 400, `expected < 400 chars, got ${hugeSummary.length}`);
});

// ---------------------------------------------------------------------------
// 2. Deterministic Completion Gate

test("completion-gate: answer mode short-circuits without inspecting workspace or health", async () => {
  const dir = makeTempDir("gate-answer");
  try {
    let inspected = false;
    let probed = false;
    const res = await evaluateCompletionGate({
      repoDir: dir,
      workspaceDir: dir,
      runId: "run-answer",
      task: "what version is deployed?",
      policy: {
        configured: true,
        tier1AutoShip: true,
        deployTarget: { healthUrl: "https://example.com/health" },
        checkCommands: [{ command: "npm test", paths: ["**"] }],
        highRiskPaths: [],
        tier3HardGates: [...DEFAULT_TIER3_GATES],
        maxAutoContinuations: 2,
      },
      inspectWorkspace: () => {
        inspected = true;
        throw new Error("should not inspect in answer mode");
      },
      probeHealth: async () => {
        probed = true;
        throw new Error("should not probe in answer mode");
      },
    });

    assert.equal(res.action, "allow_stop");
    assert.equal(res.mode, "answer");
    assert.equal(res.reason, "answer_mode");
    assert.deepEqual(res.missing, []);
    assert.equal(res.prompt, null);
    assert.deepEqual(res.verified, {});
    assert.equal(inspected, false);
    assert.equal(probed, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("completion-gate: build mode requires matching checks AFTER latest edit (treeHash and lastEditAt)", async () => {
  const dir = makeTempDir("gate-build");
  try {
    const policy = {
      configured: true,
      tier1AutoShip: false,
      deployTarget: null,
      checkCommands: [
        { command: "npm run check", paths: ["src/**"] },
        { command: "cargo test", paths: ["native/**"] },
      ],
      highRiskPaths: [],
      tier3HardGates: [...DEFAULT_TIER3_GATES],
      maxAutoContinuations: 2,
    };

    const ws = {
      dirtyFiles: ["src/app.ts"],
      headCommit: "aaa11112222",
      treeHash: "tree_v2",
      unpushedCommits: 1,
      touchedFiles: ["src/app.ts"],
      lastEditAt: 2000,
    };

    // 1. No receipt -> continue (cargo test ignored because native/** not touched)
    const r1 = await evaluateCompletionGate({
      repoDir: dir,
      workspaceDir: dir,
      runId: "run-build",
      task: "fix src/app.ts validation",
      policy,
      commandReceipts: [],
      inspectWorkspace: () => ws,
      now: 2100,
    });
    assert.equal(r1.action, "continue");
    assert.equal(r1.mode, "build");
    assert.deepEqual(r1.missing, ["check_missing:npm run check"]);
    assert.match(r1.prompt, /npm run check/);
    assert.deepEqual(r1.verified.dirtyFiles, ["src/app.ts"]);

    // 2. Stale receipt (older treeHash) -> different signature (check_stale), attempt 2/2
    const r2 = await evaluateCompletionGate({
      repoDir: dir,
      workspaceDir: dir,
      runId: "run-build",
      task: "fix src/app.ts validation",
      policy,
      commandReceipts: [{ command: "npm run check", exitCode: 0, treeHash: "tree_v1", finishedAt: 2500 }],
      inspectWorkspace: () => ws,
      now: 2200,
    });
    assert.equal(r2.action, "continue");
    assert.deepEqual(r2.missing, ["check_stale:npm run check"]);
    assert.equal(r2.verified.continuations, 2);

    // 3. Passing receipt with matching treeHash -> allow_stop & resets continuations
    const r3 = await evaluateCompletionGate({
      repoDir: dir,
      workspaceDir: dir,
      runId: "run-build",
      task: "fix src/app.ts validation",
      policy,
      commandReceipts: [{ command: "npm run check", exitCode: 0, treeHash: "tree_v2", finishedAt: 2300 }],
      inspectWorkspace: () => ws,
      now: 2300,
    });
    assert.equal(r3.action, "allow_stop");
    assert.equal(r3.reason, "verified");
    assert.deepEqual(r3.missing, []);
    assert.equal(r3.verified.continuations, 0);
    assert.deepEqual(r3.verified.passedChecks, ["npm run check"]);

    // 4. Timestamp-based freshness (no treeHash on receipt): stale finishedAt fails, fresh passes
    const r4 = await evaluateCompletionGate({
      repoDir: dir,
      workspaceDir: dir,
      runId: "run-build-ts",
      task: "fix src/app.ts validation",
      policy,
      commandReceipts: [{ command: "npm run check", exitCode: 0, finishedAt: 1500 }],
      inspectWorkspace: () => ws,
      now: 2400,
    });
    assert.equal(r4.action, "continue");
    assert.deepEqual(r4.missing, ["check_stale:npm run check"]);

    const r5 = await evaluateCompletionGate({
      repoDir: dir,
      workspaceDir: dir,
      runId: "run-build-ts",
      task: "fix src/app.ts validation",
      policy,
      commandReceipts: [{ command: "npm run check", exitCode: 0, finishedAt: 2100 }],
      inspectWorkspace: () => ws,
      now: 2500,
    });
    assert.equal(r5.action, "allow_stop");
    assert.equal(r5.reason, "verified");

    // Exercise the actual transcript reader. Shell text that only mentions
    // the check and checks with no clock must not become fresh successes.
    const runId = "run-receipts";
    const session = "11111111-2222-3333-4444-555555555555";
    const run = path.join(dir, ".rudder", "runs", runId);
    const project = path.join(dir, ".claude", "projects", dir.replace(/[^A-Za-z0-9-]/g, "-"));
    fs.mkdirSync(run, { recursive: true });
    fs.mkdirSync(project, { recursive: true });
    fs.writeFileSync(path.join(run, "run.json"), JSON.stringify({
      id: runId, task: "fix the app", backend: "claude", session: { nativeSessionId: session }, workspace: { path: dir },
    }));
    const transcript = path.join(project, session + ".jsonl");
    const attempt = async (id, command, at, failed = false) => {
      const call = { type: "tool_use", id, name: "Bash", input: { command } };
      const result = { type: "tool_result", tool_use_id: id, content: "output", is_error: failed };
      fs.appendFileSync(transcript, [
        { type: "assistant", uuid: id, timestamp: at && new Date(at).toISOString(), message: { role: "assistant", content: [call] } },
        { type: "user", uuid: id + "-result", message: { role: "user", content: [result] } },
      ].map((line) => JSON.stringify(line)).join("\n") + "\n");
      const { messages } = recentConversation(dir, runId, { home: dir });
      const gate = await evaluateCompletionGate({
        repoDir: dir, runId, task: "fix the app", policy, inspectWorkspace: () => ws,
        commandReceipts: extractTurnCommandReceipts(messages, 1000),
      });
      return gate.missing;
    };
    assert.deepEqual(await attempt("missing", "npm run check"), ["check_missing:npm run check"]);
    assert.deepEqual(await attempt("mention", "echo 'npm run check'", 2500), ["check_missing:npm run check"]);
    assert.deepEqual(await attempt("masked", "npm run check || true", 2600), ["check_missing:npm run check"]);
    assert.deepEqual(await attempt("stale", "npm run check", 1500), ["check_stale:npm run check"]);
    assert.deepEqual(await attempt("pass", "npm run check", 2900), []);
    assert.deepEqual(await attempt("failed", "npm run check", 3000, true), ["check_failed:npm run check"]);

  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("completion-gate: ship mode verifies clean tree, push, checks, and live HTTP health probe", async () => {
  const dir = makeTempDir("gate-ship");
  let server = null;
  try {
    let liveStatus = 200;
    let liveBody = { ok: true, commit: "deadbeef1234", version: "deadbeef1234" };

    server = http.createServer((_req, res) => {
      res.writeHead(liveStatus, { "content-type": "application/json" });
      res.end(JSON.stringify(liveBody));
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const healthUrl = `http://127.0.0.1:${server.address().port}/health`;

    const policy = {
      configured: true,
      tier1AutoShip: true,
      deployTarget: {
        healthUrl,
        commitField: "commit",
        versionField: "version",
        expectStatus: 200,
      },
      checkCommands: [{ command: "npm test", paths: ["cloud/**"] }],
      highRiskPaths: [],
      tier3HardGates: [...DEFAULT_TIER3_GATES],
      maxAutoContinuations: 2,
    };

    // An explicit hold still requires checks, but no push or live release.
    const held = await evaluateCompletionGate({
      repoDir: dir,
      workspaceDir: dir,
      runId: "run-held",
      task: "update cloud/worker/foo.mjs but don't deploy",
      policy,
      commandReceipts: [{ command: "npm test", exitCode: 0, treeHash: "t_dirty" }],
      inspectWorkspace: () => ({
        dirtyFiles: ["cloud/worker/foo.mjs"],
        headCommit: "abc1234567890fedcba",
        treeHash: "t_dirty",
        unpushedCommits: 1,
        touchedFiles: ["cloud/worker/foo.mjs"],
      }),
      now: 1000,
    });
    assert.equal(held.mode, "build");
    assert.equal(held.action, "allow_stop");

    // Dirty + unpushed + wrong live commit -> blocks
    const blocked = await evaluateCompletionGate({
      repoDir: dir,
      workspaceDir: dir,
      runId: "run-ship",
      task: "update cloud/worker/foo.mjs",
      policy,
      commandReceipts: [{ command: "npm test", exitCode: 0, treeHash: "t_clean" }],
      inspectWorkspace: () => ({
        dirtyFiles: ["cloud/worker/foo.mjs"],
        headCommit: "abc1234567890fedcba",
        treeHash: "t_dirty",
        unpushedCommits: 1,
        touchedFiles: ["cloud/worker/foo.mjs"],
      }),
      now: 1000,
    });
    assert.equal(blocked.action, "continue");
    assert.equal(blocked.mode, "ship");
    assert.match(blocked.prompt, /grants no permission/);
    assert.doesNotMatch(blocked.prompt, /Push committed|Commit or clean/);
    assert.ok(blocked.missing.includes("dirty_files:cloud/worker/foo.mjs"));
    assert.ok(blocked.missing.includes("unpushed_commits"));
    assert.ok(blocked.missing.includes("check_stale:npm test"));
    assert.ok(blocked.missing.some((m) => m.startsWith("health_commit_mismatch:")));

    // Now clean, pushed, fresh test receipt, live health returns matching short SHA -> allow_stop
    liveBody = { ok: true, commit: "abc1234567", version: "abc1234567" };
    const passed = await evaluateCompletionGate({
      repoDir: dir,
      workspaceDir: dir,
      runId: "run-ship",
      task: "update cloud/worker/foo.mjs",
      policy,
      commandReceipts: [{ command: "npm test", exitCode: 0, treeHash: "t_clean" }],
      inspectWorkspace: () => ({
        dirtyFiles: [],
        headCommit: "abc1234567890fedcba",
        treeHash: "t_clean",
        unpushedCommits: 0,
        touchedFiles: ["cloud/worker/foo.mjs"],
      }),
      now: 2000,
    });
    assert.equal(passed.action, "allow_stop");
    assert.equal(passed.reason, "verified");
    assert.equal(passed.verified.health.ok, true);
    assert.equal(passed.verified.health.status, 200);
    assert.equal(passed.verified.health.commit, "abc1234567");

    // Health endpoint returns 503 -> blocks
    liveStatus = 503;
    const unhealthy = await evaluateCompletionGate({
      repoDir: dir,
      workspaceDir: dir,
      runId: "run-ship",
      task: "deploy it",
      policy: { ...policy, tier1AutoShip: false },
      workspaceChanged: false,
      commandReceipts: [{ command: "npm test", exitCode: 0, treeHash: "t_clean" }],
      inspectWorkspace: () => ({
        dirtyFiles: [],
        headCommit: "abc1234567890fedcba",
        treeHash: "t_clean",
        unpushedCommits: 0,
        touchedFiles: ["cloud/worker/foo.mjs"],
      }),
      now: 3000,
    });
    assert.equal(unhealthy.action, "continue");
    assert.ok(unhealthy.missing.some((m) => m.startsWith("health_probe_failed:")));
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("completion-gate: anti-Termination-Lag circuit breaker and resetCompletionGate", async () => {
  const dir = makeTempDir("gate-breaker");
  try {
    const policy = {
      configured: true,
      tier1AutoShip: false,
      deployTarget: null,
      checkCommands: [{ command: "npm test", paths: ["src/**"] }],
      highRiskPaths: [],
      tier3HardGates: [...DEFAULT_TIER3_GATES],
      maxAutoContinuations: 2,
    };
    const ws = {
      dirtyFiles: ["src/a.ts"],
      headCommit: "111222333",
      treeHash: "t1",
      unpushedCommits: 0,
      touchedFiles: ["src/a.ts"],
    };

    // Case A: identical signature repeats -> circuit breaker trips on 2nd evaluation
    const a1 = await evaluateCompletionGate({
      repoDir: dir,
      workspaceDir: dir,
      runId: "run-same-sig",
      task: "fix src/a.ts",
      policy,
      commandReceipts: [],
      inspectWorkspace: () => ws,
      now: 1000,
    });
    assert.equal(a1.action, "continue");
    assert.equal(a1.verified.continuations, 1);

    const a2 = await evaluateCompletionGate({
      repoDir: dir,
      workspaceDir: dir,
      runId: "run-same-sig",
      task: "fix src/a.ts",
      policy,
      commandReceipts: [],
      inspectWorkspace: () => ws,
      now: 2000,
    });
    assert.equal(a2.action, "escalate_blocker");
    assert.equal(a2.reason, "circuit_breaker");
    assert.equal(a2.prompt, null);

    // resetCompletionGate clears saved state so a new task starts at 0
    const resetRes = resetCompletionGate(dir, "run-same-sig");
    assert.equal(resetRes.existed, true);
    const aAfterReset = await evaluateCompletionGate({
      repoDir: dir,
      workspaceDir: dir,
      runId: "run-same-sig",
      task: "fix src/a.ts",
      policy,
      commandReceipts: [],
      inspectWorkspace: () => ws,
      now: 3000,
    });
    assert.equal(aAfterReset.action, "continue");
    assert.equal(aAfterReset.verified.continuations, 1);

    // Case B: distinct failure signatures still cap at maxAutoContinuations (2)
    const b1 = await evaluateCompletionGate({
      repoDir: dir,
      workspaceDir: dir,
      runId: "run-max-cap",
      task: "fix src/a.ts",
      policy,
      commandReceipts: [],
      inspectWorkspace: () => ws,
      now: 1000,
    });
    assert.equal(b1.action, "continue"); // 1/2 (check_missing)

    const b2 = await evaluateCompletionGate({
      repoDir: dir,
      workspaceDir: dir,
      runId: "run-max-cap",
      task: "fix src/a.ts",
      policy,
      commandReceipts: [{ command: "npm test", exitCode: 1, treeHash: "t1" }],
      inspectWorkspace: () => ws,
      now: 2000,
    });
    assert.equal(b2.action, "continue"); // 2/2 (check_failed)

    const b3 = await evaluateCompletionGate({
      repoDir: dir,
      workspaceDir: dir,
      runId: "run-max-cap",
      task: "fix src/a.ts",
      policy,
      commandReceipts: [{ command: "npm test", exitCode: 0, treeHash: "t0" }],
      inspectWorkspace: () => ws,
      now: 3000,
    });
    assert.equal(b3.action, "escalate_blocker"); // 3rd failure trips maxAutoContinuations=2
    assert.equal(b3.reason, "circuit_breaker");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("completion-gate: versionField matches package.json version, baselineTreeHash skips untouched turns, and chained commands satisfy checks", async () => {
  const dir = makeTempDir("gate-dogfood-fixes");
  try {
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "demo", version: "5.3.0" }), "utf8");
    const policy = {
      configured: true,
      tier1AutoShip: true,
      deployTarget: { healthUrl: "https://app.example.com/health", commitField: "commit", versionField: "version" },
      checkCommands: [{ command: "npm run check", paths: ["src/**"] }],
      highRiskPaths: [],
      tier3HardGates: [...DEFAULT_TIER3_GATES],
      maxAutoContinuations: 2,
    };

    // 1. Untouched workspace turn (treeHash === baselineTreeHash) skips pre-existing dirty files
    const skipped = await evaluateCompletionGate({
      repoDir: dir,
      workspaceDir: dir,
      runId: "run-untouched",
      task: "fix the opencode config in ~/.config/opencode",
      policy,
      baselineTreeHash: "same-tree-hash",
      inspectWorkspace: () => ({
        dirtyFiles: ["src/old.ts"],
        headCommit: "abcdef1234567890",
        treeHash: "same-tree-hash",
        unpushedCommits: 0,
        touchedFiles: ["src/old.ts"],
        lastEditAt: 1000,
      }),
    });
    assert.equal(skipped.action, "allow_stop");
    assert.equal(skipped.reason, "no_workspace_changes");
    const untouched = await evaluateCompletionGate({
      repoDir: dir, runId: "fresh-routine", policy,
      task: "Monitor pipeline health", workspaceChanged: false,
      inspectWorkspace: () => assert.fail("a clean scheduled task should not inspect old commits"),
      probeHealth: () => assert.fail("a report should not trigger a release check"),
    });
    assert.equal(untouched.reason, "no_workspace_changes");

    // 2. versionField compares against package.json version (5.3.0), not commit SHA, and chained receipt passes
    const verified = await evaluateCompletionGate({
      repoDir: dir,
      workspaceDir: dir,
      runId: "run-version-match",
      task: "implement and ship src/app.ts",
      policy,
      baselineTreeHash: "old-tree",
      commandReceipts: [{ command: "cd /repo && npm run check && echo ok", exitCode: 0, finishedAt: 2000 }],
      inspectWorkspace: () => ({
        dirtyFiles: [],
        headCommit: "9a2e46e20f6b0b4de6d6333e28313a4b185611bb",
        treeHash: "new-tree",
        unpushedCommits: 0,
        touchedFiles: ["src/app.ts"],
        lastEditAt: 1500,
      }),
      probeHealth: async () => ({
        ok: true,
        status: 200,
        url: "https://app.example.com/health",
        commit: "9a2e46e20f6b0b4de6d6333e28313a4b185611bb",
        version: "5.3.0",
        body: { commit: "9a2e46e20f6b0b4de6d6333e28313a4b185611bb", version: "5.3.0" },
      }),
    });
    assert.equal(verified.action, "allow_stop");
    assert.equal(verified.reason, "verified");
    assert.deepEqual(verified.missing, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("completion-gate: a hung jj is killed and the next inspection of that repo runs", async () => {
  const dir = makeTempDir("hung-jj");
  const realLimit = inspectLimits.commandMs;
  const realJj = process.env.RUDDER_JJ_BIN;
  try {
    // Two workspaces of one repo; jj hangs in the first.
    const repo = path.join(dir, "hung", ".jj", "repo");
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(path.join(dir, "next", ".jj"), { recursive: true });
    fs.writeFileSync(path.join(dir, "next", ".jj", "repo"), repo);
    const jj = path.join(dir, "jj");
    fs.writeFileSync(jj, `#!/bin/sh
case "$PWD" in */hung) echo $$ > "${dir}/pid"; trap "" TERM; exec sleep 600;; esac
[ "$1" = diff ] || echo abc123
`, { mode: 0o755 });
    process.env.RUDDER_JJ_BIN = jj;
    inspectLimits.commandMs = 1000;

    const hung = assert.rejects(inspectWorkspaceDefault(path.join(dir, "hung")), /jj diff did not finish in 1 s/);
    const next = await inspectWorkspaceDefault(path.join(dir, "next"));
    await hung;
    assert.equal(next.headCommit, "abc123");
    assert.throws(() => process.kill(Number(fs.readFileSync(path.join(dir, "pid"), "utf8")), 0), { code: "ESRCH" });
  } finally {
    inspectLimits.commandMs = realLimit;
    if (realJj === undefined) delete process.env.RUDDER_JJ_BIN;
    else process.env.RUDDER_JJ_BIN = realJj;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("completion-gate: default git workspace inspection detects dirty edits, ignores .rudder/runs, and tracks treeHash", async () => {
  const dir = makeTempDir("gate-git-real");
  try {
    git(dir, ["init", "-b", "main"]);
    git(dir, ["config", "user.email", "test@example.com"]);
    git(dir, ["config", "user.name", "Test User"]);

    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(path.join(dir, "src", "index.js"), "export const v = 1;\n", "utf8");
    git(dir, ["add", "."]);
    git(dir, ["commit", "-m", "initial"]);

    const cleanWs = await inspectWorkspaceDefault(dir);
    assert.deepEqual(cleanWs.dirtyFiles, []);
    assert.ok(cleanWs.headCommit && cleanWs.headCommit.length >= 40);
    assert.ok(cleanWs.treeHash);
    assert.deepEqual(cleanWs.touchedFiles, ["src/index.js"]);

    // Edit file -> dirtyFiles includes src/index.js and treeHash changes
    fs.writeFileSync(path.join(dir, "src", "index.js"), "export const v = 2;\n", "utf8");
    const dirtyWs1 = await inspectWorkspaceDefault(dir);
    assert.deepEqual(dirtyWs1.dirtyFiles, ["src/index.js"]);
    assert.notEqual(dirtyWs1.treeHash, cleanWs.treeHash);

    // Gate writing .rudder/runs/<runId>/completion-gate.json does NOT pollute dirtyFiles or treeHash
    const policy = {
      configured: true,
      tier1AutoShip: false,
      deployTarget: null,
      checkCommands: [{ command: "node --check src/index.js", paths: ["src/**"] }],
      highRiskPaths: [],
      tier3HardGates: [...DEFAULT_TIER3_GATES],
      maxAutoContinuations: 2,
    };

    const gate1 = await evaluateCompletionGate({
      repoDir: dir,
      workspaceDir: dir,
      runId: "real-git-run",
      task: "update src/index.js",
      policy,
      commandReceipts: [],
    });
    assert.equal(gate1.action, "continue");
    assert.deepEqual(gate1.verified.dirtyFiles, ["src/index.js"]);

    const dirtyWsAfterGateWrite = await inspectWorkspaceDefault(dir);
    assert.deepEqual(dirtyWsAfterGateWrite.dirtyFiles, ["src/index.js"]);
    assert.equal(dirtyWsAfterGateWrite.treeHash, dirtyWs1.treeHash);

    // Providing receipt with dirtyWs1.treeHash now passes
    const gate2 = await evaluateCompletionGate({
      repoDir: dir,
      workspaceDir: dir,
      runId: "real-git-run",
      task: "update src/index.js",
      policy,
      commandReceipts: [{ command: "node --check src/index.js", exitCode: 0, treeHash: dirtyWs1.treeHash }],
    });
    assert.equal(gate2.action, "allow_stop");

    // Also verify default workspace inspection works on this real colocated jj workspace
    const jjWs = await inspectWorkspaceDefault(repoRoot);
    assert.ok(jjWs.headCommit && jjWs.headCommit.length >= 16);
    assert.ok(jjWs.treeHash);
    assert.equal(Array.isArray(jjWs.dirtyFiles), true);
    assert.equal(Array.isArray(jjWs.touchedFiles), true);
    assert.equal(Number.isInteger(jjWs.unpushedCommits), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("completion-gate: shouldRequestCrossModelReview and matchGlob", () => {
  assert.equal(matchGlob("src/nested/app.ts", "src/**"), true);
  assert.equal(matchGlob("src_other/app.ts", "src/**"), false);
  assert.equal(matchGlob("app.ts", "**/*.ts"), true);
  assert.equal(matchGlob("a/b/app.ts", "**/*.ts"), true);
  assert.equal(matchGlob("cloud/worker/monitors.mjs", "cloud/worker/*.{js,mjs}"), true);

  const policy = { highRiskPaths: ["cloud/src/auth*", "migrations/**"] };

  const safe = shouldRequestCrossModelReview(policy, ["src/a.ts", "src/b.ts"]);
  assert.deepEqual(safe, { needed: false, matchedPaths: [], reason: null });

  const highRisk = shouldRequestCrossModelReview(policy, ["src/a.ts", "migrations/001_init.sql", "cloud/src/auth.ts"]);
  assert.equal(highRisk.needed, true);
  assert.deepEqual(highRisk.matchedPaths, ["cloud/src/auth.ts", "migrations/001_init.sql"]);
  assert.match(highRisk.reason, /high-risk/);

  const elevenFiles = Array.from({ length: 11 }, (_, i) => `src/file-${i}.ts`);
  assert.equal(shouldRequestCrossModelReview({ highRiskPaths: [] }, elevenFiles).needed, false);

  const twelveFiles = Array.from({ length: 12 }, (_, i) => `src/file-${i}.ts`);
  const large = shouldRequestCrossModelReview({ highRiskPaths: [] }, twelveFiles);
  assert.equal(large.needed, true);
  assert.deepEqual(large.matchedPaths, []);
  assert.match(large.reason, /12/);
});

// ---------------------------------------------------------------------------
// 3. Work Ledger

test("work-ledger: atomic read/update, array capping, brief <= 1500 chars, and reset recommendations", () => {
  const dir = makeTempDir("work-ledger");
  try {
    // ENOENT returns empty default ledger
    const empty = readWorkLedger(dir, "run-1");
    assert.equal(empty.goal, null);
    assert.equal(empty.turns, 0);
    assert.deepEqual(empty.commits, []);

    // Partial updates preserve previous fields and cap arrays
    const manyCommits = Array.from({ length: 35 }, (_, i) => `commit_${String(i).padStart(2, "0")}`);
    const manyFiles = Array.from({ length: 60 }, (_, i) => `src/module_${i}/component_${i}.ts`);
    const manyBlockers = Array.from({ length: 25 }, (_, i) => `blocker_${i}`);
    const manyCompleted = Array.from({ length: 25 }, (_, i) => ({
      goal: `Completed long task number ${i} with full deployment verification across edge nodes`,
      commit: `abc0000000${i}`,
      liveUrl: `https://deploy-${i}.example.com/app`,
      at: 1_700_000_000_000 + i * 1000,
    }));

    const saved = updateWorkLedger(dir, "run-1", {
      goal: "Ship checkout reliability improvements",
      mode: "ship",
      commits: manyCommits,
      liveUrl: "https://app.example.com",
      liveVersion: "commit_34",
      touchedFiles: manyFiles,
      verificationGaps: manyBlockers,
      completedTasks: manyCompleted,
      turns: 12,
      compactions: 1,
    });

    assert.equal(saved.commits.length, LEDGER_LIMITS.maxCommits);
    assert.equal(saved.commits[saved.commits.length - 1], "commit_34");
    assert.equal(saved.touchedFiles.length, LEDGER_LIMITS.maxTouchedFiles);
    assert.equal(saved.verificationGaps.length, LEDGER_LIMITS.maxVerificationGaps);
    assert.equal(saved.completedTasks.length, LEDGER_LIMITS.maxCompletedTasks);

    const patched = updateWorkLedger(dir, "run-1", { turns: 15 });
    assert.equal(patched.goal, "Ship checkout reliability improvements");
    assert.equal(patched.turns, 15);
    assert.equal(readWorkLedger(dir, "run-1").turns, 15);

    // Invalid mode throws
    assert.throws(() => updateWorkLedger(dir, "run-1", { mode: "invalid" }), /Invalid ledger mode/);

    // Brief stays strictly <= 1500 chars and contains zero em dashes
    const brief = formatLedgerBrief(patched);
    assert.ok(brief.length <= 1500, `brief too long: ${brief.length}`);
    assert.match(brief, /^# Work Ledger/);
    assert.equal(brief.includes("\u2014"), false);

    assert.match(brief, /Verification gaps/);
    assert.doesNotMatch(formatLedgerBrief(updateWorkLedger(dir, "run-1", { verificationGaps: [] })), /Verification gaps/);

    // Reset recommendations
    assert.deepEqual(shouldRecommendReset({ turns: 10, compactions: 0, completedTasks: [] }), {
      reset: false,
      reason: null,
    });
    assert.equal(shouldRecommendReset({ turns: 35, compactions: 0, completedTasks: [] }).reset, true);
    assert.equal(shouldRecommendReset({ turns: 10, compactions: 3, completedTasks: [] }).reset, true);

    // Verified completed task + topic shift recommends reset
    const withCompleted = {
      goal: "Fix checkout retry loop",
      turns: 8,
      compactions: 0,
      completedTasks: [{ goal: "Fix checkout retry loop", commit: "abc1234", liveUrl: "https://app.example.com", at: 1000 }],
    };
    assert.equal(shouldRecommendReset(withCompleted, { topicShift: true }).reset, true);
    assert.equal(
      shouldRecommendReset(withCompleted, { nextTask: "Build Stripe billing analytics export" }).reset,
      true,
    );
    assert.equal(
      shouldRecommendReset(withCompleted, { nextTask: "Handle timeout edge case in checkout retry loop" }).reset,
      false,
    );
    assert.equal(
      shouldRecommendReset(withCompleted, { nextTask: "thanks!" }).reset,
      false,
    );
    assert.equal(
      shouldRecommendReset({ goal: "Fix checkout retry loop", turns: 8, compactions: 0, completedTasks: [] }, { topicShift: true }).reset,
      false,
    );

    // Corrupt ledger JSON fails loudly
    fs.writeFileSync(path.join(dir, ".rudder", "runs", "run-1", "ledger.json"), "{ broken", "utf8");
    assert.throws(() => readWorkLedger(dir, "run-1"), /Corrupt work ledger JSON/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. Stateless Monitor Support (monitors.mjs)

test("monitors.mjs: stateless defaults, external rolling stateFile, and maxThreadTicks anti-spam cap", async () => {
  const dir = makeTempDir("mon-stateless");
  try {
    const emitted = [];
    const customStateFile = path.join(dir, "external-rolling-state.json");
    let tickNum = 0;

    const manager = createMonitorManager({
      homeDir: dir,
      rudderDir: path.join(dir, ".rudder"),
      fetch: async () => {
        tickNum += 1;
        return {
          ok: true,
          status: 200,
          text: async () => `ok tick ${tickNum}`,
        };
      },
      onNotification: (ev) => {
        emitted.push(ev);
        return true;
      },
    });

    // Newly created HTTP monitor attached to a run defaults stateless=true and maxThreadTicks=5
    const created = await manager.handleMonitorRpc("create", {
      name: "Deploy health watcher",
      kind: "http",
      target: "https://api.example.com/health",
      notifyOn: "always",
      runId: "run-watch-1",
      stateFile: customStateFile,
    });

    assert.equal(created.monitor.stateless, true);
    assert.equal(created.monitor.maxThreadTicks, 5);
    assert.equal(created.monitor.stateFile, customStateFile);
    assert.equal(created.monitor.runId, "run-watch-1");
    assert.equal(created.monitor.totalTicks, 1);
    assert.equal(created.monitor.threadTicks, 1);
    assert.equal(created.monitor.suppressedTicks, 0);
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].runId, "run-watch-1");

    // Run 11 more ticks (12 total): only 5 thread notifications emit; 7 are suppressed externally
    for (let i = 0; i < 11; i += 1) {
      await manager.handleMonitorRpc("runNow", { id: created.monitor.id });
    }

    assert.equal(emitted.length, 5, "maxThreadTicks=5 must prevent spamming thread context");

    const latestMon = manager.readMonitors().find((m) => m.id === created.monitor.id);
    assert.equal(latestMon.totalTicks, 12);
    assert.equal(latestMon.threadTicks, 5);
    assert.equal(latestMon.suppressedTicks, 7);

    // Rolling external state file updated on every tick
    const rolling = JSON.parse(fs.readFileSync(customStateFile, "utf8"));
    assert.equal(rolling.monitorId, created.monitor.id);
    assert.equal(rolling.stateless, true);
    assert.equal(rolling.totalTicks, 12);
    assert.equal(rolling.threadTicks, 5);
    assert.equal(rolling.suppressedTicks, 7);
    assert.equal(rolling.maxThreadTicks, 5);
    assert.equal(rolling.recentTicks.length, 12);
    assert.equal(rolling.recentTicks[0].alerted, true);
    assert.equal(rolling.recentTicks[11].alerted, false);
    assert.equal(rolling.recentTicks[11].suppressed, true);
    assert.deepEqual(manager.readMonitorState(created.monitor.id), rolling);

    // Command monitor also defaults stateless=true and writes default external rolling state
    const cmdCreated = await manager.handleMonitorRpc("create", {
      name: "Disk check",
      kind: "command",
      target: "echo healthy",
      intervalSec: 15,
    });
    assert.equal(cmdCreated.monitor.stateless, true);
    assert.equal(cmdCreated.monitor.stateFile, null);
    assert.equal(cmdCreated.monitor.maxThreadTicks, null);
    const defaultRolling = manager.readMonitorState(cmdCreated.monitor.id);
    assert.equal(defaultRolling.monitorId, cmdCreated.monitor.id);
    assert.equal(defaultRolling.totalTicks, 1);

    // Reminder defaults stateless=false
    const remCreated = await manager.handleMonitorRpc("create", {
      name: "Check release",
      kind: "reminder",
      target: "Verify metrics",
      delaySec: 10,
    });
    assert.equal(remCreated.monitor.stateless, false);

    // Invalid stateless / maxThreadTicks rejected cleanly
    await assert.rejects(
      () => manager.handleMonitorRpc("create", {
        name: "Bad stateless",
        kind: "http",
        target: "https://example.com",
        stateless: "yes",
      }),
      /stateless must be a boolean/,
    );
    await assert.rejects(
      () => manager.handleMonitorRpc("create", {
        name: "Bad maxThreadTicks",
        kind: "http",
        target: "https://example.com",
        maxThreadTicks: -2,
      }),
      /maxThreadTicks must be a non-negative integer/,
    );

    manager.stop();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. Syntax and style invariants

