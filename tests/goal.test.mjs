import assert from "node:assert/strict";
import test from "node:test";

import {
  classifyPromptMode,
  DEFAULT_SHIP_SUCCESS,
  DEFAULT_SUCCESS,
  deriveGoal,
  deriveSuccess,
  extractSuccess,
  formatGoalPrompt,
} from "../dist/goal.js";
import {
  AUTONOMY_RULE,
  CHAT_APP_RULE,
  createSpec,
  DEFAULT_OWNERSHIP,
  HELPER_RULE,
  loadRepoAutonomySummary,
  PARALLEL_WORK_RULE,
  renderContract,
  suggestTests,
  TIER1_AUTOSHIP_OWNERSHIP,
  VERIFY_STOP_RULE,
  WAIT_AND_READ_RULE,
} from "../dist/brain.js";
import { nativeAgentCommand } from "../dist/native-agents.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

// ---------------------------------------------------------------------------
// The canonical objective-format convention: every spawned agent's launch prompt
// leads with `Objective: <objective>` then `Done when: <success>` then the body.
// ---------------------------------------------------------------------------

test("formatGoalPrompt caps the Objective + Done-when lines under the backend limit", () => {
  // Regression: launched prompts must keep the goal/success lines under the
  // backend's goal-condition limit; the body stays full.
  const prompt = formatGoalPrompt({
    goal: "G".repeat(4808),
    success: "S".repeat(4808),
    body: "the full task detail goes here and is never truncated",
  });
  const lines = prompt.split("\n");
  const goalLine = lines.find((l) => l.startsWith("Objective: "));
  const doneLine = lines.find((l) => l.startsWith("Done when: "));
  assert.ok([...goalLine.slice("Objective: ".length)].length <= 4000, "objective arg <= 4000 chars");
  assert.ok([...doneLine.slice("Done when: ".length)].length <= 4000, "done-when <= 4000 chars");
  assert.ok(prompt.includes("the full task detail goes here and is never truncated"), "body preserved");
  assert.ok(!prompt.startsWith("/goal"), "launch prompt must not start with slash command");
  assert.ok(!prompt.startsWith("Goal:"), "launch prompt must not start with Goal: either");
});

test("formatGoalPrompt emits the Objective + Done-when block, then the body", () => {
  const prompt = formatGoalPrompt({
    goal: "implement the parser",
    success: "cargo test passes",
    body: "Write the parser in src/parser.rs.",
  });
  assert.ok(prompt.startsWith("Objective: implement the parser\n"));
  assert.ok(prompt.includes("\nDone when: cargo test passes\n"));
  assert.ok(prompt.includes("Write the parser in src/parser.rs."));
  // Objective must be the very first line, without invoking a slash command/goal parser.
  assert.equal(prompt.split("\n")[0], "Objective: implement the parser");
  assert.equal(prompt.split("\n")[1], "Done when: cargo test passes");
});

test("formatGoalPrompt keeps a very long body out of slash-command parsing", () => {
  const prompt = formatGoalPrompt({
    goal: "Produce the seed JSON and Apify ingestion script.",
    success: "seed data and ingest script exist and run.",
    body: "Build the talent seed-data layer. ".repeat(280),
  });
  assert.ok(prompt.length > 8000, "test prompt should match the long-body failure");
  assert.ok(prompt.startsWith("Objective: Produce the seed JSON"));
  assert.ok(!prompt.startsWith("/goal"));
  assert.ok(!prompt.startsWith("Goal:"));
  assert.ok(prompt.includes("Build the talent seed-data layer."));
});

test("formatGoalPrompt collapses multiline objective/success to single lines", () => {
  const prompt = formatGoalPrompt({
    goal: "do\nthe\nthing",
    success: "tests\npass",
    body: "body",
  });
  assert.equal(prompt.split("\n")[0], "Objective: do the thing");
  assert.equal(prompt.split("\n")[1], "Done when: tests pass");
});

test("formatGoalPrompt falls back to defaults when goal/success are empty", () => {
  const prompt = formatGoalPrompt({ goal: "", success: "", body: "ship it" });
  assert.equal(prompt.split("\n")[0], "Objective: ship it");
  assert.equal(prompt.split("\n")[1], `Done when: ${DEFAULT_SUCCESS}`);
});

test("deriveGoal takes the first non-empty line", () => {
  assert.equal(deriveGoal("\n\nfix the login bug\nmore detail"), "fix the login bug");
});

test("deriveGoal recovers the objective from an already /goal-formatted task", () => {
  assert.equal(
    deriveGoal("/goal build the cache\nDone when: it works\n\nbody"),
    "build the cache",
  );
  assert.equal(
    deriveGoal("Goal: build the cache\nDone when: it works\n\nbody"),
    "build the cache",
  );
  assert.equal(
    deriveGoal("Objective: build the cache\nDone when: it works\n\nbody"),
    "build the cache",
  );
  assert.equal(
    deriveGoal("/goal\tship the cache\nDone when: it works\n\nbody"),
    "ship the cache",
  );
});

test("deriveGoal does not treat goal-prefixed words as the /goal command", () => {
  assert.equal(
    deriveGoal("/goalkeeper route should be documented"),
    "/goalkeeper route should be documented",
  );
});

test("deriveSuccess joins acceptance criteria, else the default", () => {
  assert.equal(deriveSuccess(["a", "b"]), "a; b");
  assert.equal(deriveSuccess([]), DEFAULT_SUCCESS);
  assert.equal(deriveSuccess(undefined), DEFAULT_SUCCESS);
});

test("extractSuccess reads the Done-when line, else undefined", () => {
  assert.equal(extractSuccess("/goal x\nDone when: tests pass\n\nbody"), "tests pass");
  assert.equal(extractSuccess("no goal block here"), undefined);
});

test("renderContract leads with the Objective + Done-when header", () => {
  const spec = {
    runId: "r1",
    task: "add a dark mode toggle",
    goal: "add a dark mode toggle",
    success: "the toggle works and tests pass",
    createdAt: "2026-01-01T00:00:00.000Z",
    repo: { root: "/tmp/repo", branch: "main", baseCommit: "abc", status: [] },
    instructionsFiles: [],
    acceptanceCriteria: ["Address the user's requested task directly.", "Keep the change scoped and reviewable."],
    suggestedTests: ["npm test"],
  };
  const contract = renderContract(spec);
  assert.equal(contract.split("\n")[0], "Objective: add a dark mode toggle");
  assert.equal(contract.split("\n")[1], "Done when: the toggle works and tests pass");
  // Adapters carry the actual user prompt separately from this contract.
  assert.ok(!contract.includes("Task: add a dark mode toggle"));
  assert.ok(contract.includes("Checks if needed: npm test."));
  assert.ok(!/rudder done|evidence|followups/i.test(contract));
  assert.ok(!contract.includes("When the user explicitly asks to ship"));
  assert.ok(contract.includes(DEFAULT_OWNERSHIP));
  assert.ok(contract.includes(`- ${AUTONOMY_RULE}`));
  assert.ok(contract.includes(`- ${VERIFY_STOP_RULE}`));
  assert.ok(contract.length < 1600, `contract stays short (${contract.length})`);
});

test("renderContract derives goal/success when the spec omits them", () => {
  const spec = {
    runId: "r1",
    task: "refactor the scheduler",
    goal: "",
    success: "",
    createdAt: "2026-01-01T00:00:00.000Z",
    repo: { root: "/tmp/repo", branch: "main", baseCommit: "abc", status: [] },
    instructionsFiles: [],
    acceptanceCriteria: ["Address the user's requested task directly."],
    suggestedTests: [],
  };
  const contract = renderContract(spec);
  assert.equal(contract.split("\n")[0], "Objective: refactor the scheduler");
  assert.ok(contract.split("\n")[1].startsWith("Done when: "));
});

test("native command adapters submit the full task once while preserving role and goal", {
  skip: process.platform === "win32" ? "native command adapters use POSIX shell quoting" : false,
}, async (t) => {
  const execute = promisify(execFile);
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "rudder-prompt-once-"));
  t.after(() => fs.promises.rm(directory, { recursive: true, force: true }));
  const bin = path.join(directory, "bin");
  await fs.promises.mkdir(bin);
  const capture = path.join(directory, "capture.mjs");
  await fs.promises.writeFile(capture, "import fs from 'node:fs'; fs.writeFileSync(process.env.RUDDER_ARGV_FIXTURE_FILE, JSON.stringify(process.argv.slice(2)));\n");
  for (const backend of ["claude", "codex", "opencode"]) {
    await fs.promises.writeFile(path.join(bin, backend), '#!/bin/sh\nexec "$RUDDER_ARGV_FIXTURE_NODE" "$RUDDER_ARGV_FIXTURE_SCRIPT" "$@"\n', { mode: 0o700 });
  }
  const task = "Fix the caller's quoted parser input.\n" + "Keep the complete task detail and its exact newlines.\n".repeat(160) + "End of distinct task body.";
  for (const runtimeRole of ["isolated-worker", "main-owner"]) {
    const contract = renderContract({
      runId: "fixture", runtimeRole, task, goal: "Preserve parser input", success: "The quoted-input regression passes",
      createdAt: "2026-01-01T00:00:00.000Z", repo: { root: directory, branch: "main", baseCommit: "fixture", status: [] },
      instructionsFiles: [], acceptanceCriteria: ["Retain every input byte."], suggestedTests: ["npm test"],
    });
    assert.ok(!contract.includes(task), "the task body belongs only in the user prompt");
    for (const backend of ["claude", "codex", "opencode"]) {
      const output = path.join(directory, `${runtimeRole}-${backend}.json`);
      const command = nativeAgentCommand({
        run: { id: "fixture", task, backend, model: backend === "codex" ? "gpt-6.1-sol" : "fixture-model", workspace: { path: directory } },
        prompt: task, contract, codexCommand: path.join(bin, "codex"),
      });
      await execute("/bin/sh", ["-c", command], {
        cwd: directory, timeout: 10_000,
        env: { PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`, HOME: path.join(directory, "home"), RUDDER_ARGV_FIXTURE_NODE: process.execPath, RUDDER_ARGV_FIXTURE_SCRIPT: capture, RUDDER_ARGV_FIXTURE_FILE: output },
      });
      const args = JSON.parse(await fs.promises.readFile(output, "utf8"));
      const submitted = args.join("\n");
      assert.equal(submitted.split(task).length - 1, 1, `${backend}/${runtimeRole} task body`);
      assert.ok(submitted.includes("Objective: Preserve parser input"));
      assert.ok(submitted.includes("Done when: The quoted-input regression passes"));
      assert.ok(submitted.includes(runtimeRole === "main-owner" ? "you own this request" : "your own jj workspace"));
    }
  }
});

test("renderContract asks the worker to parallelize, in parity with the native prompt", () => {
  const contract = renderContract({
    runId: "r1",
    task: "add a toggle",
    goal: "",
    success: "",
    createdAt: "2026-01-01T00:00:00.000Z",
    repo: { root: "/tmp/repo", branch: "main", baseCommit: "abc", status: [] },
    instructionsFiles: [],
    acceptanceCriteria: ["Do it."],
    suggestedTests: [],
  });
  assert.ok(contract.includes(`- ${PARALLEL_WORK_RULE}`));
  assert.ok(PARALLEL_WORK_RULE.includes("subagents"));
  assert.ok(WAIT_AND_READ_RULE.includes("Cap long output"));
  assert.ok(WAIT_AND_READ_RULE.includes("rudder-burst"));
  assert.ok(WAIT_AND_READ_RULE.includes("jj in workspaces"));
  // The Rust worker context block carries the same sentence.
  const tasksRs = fs.readFileSync(new URL("../native/src/tasks.rs", import.meta.url), "utf8");
  assert.ok(tasksRs.includes(`"- ${PARALLEL_WORK_RULE}"`), "native parallel_work_rule! drifted from TS");
  assert.ok(contract.includes(`- ${WAIT_AND_READ_RULE}`));
  assert.ok(tasksRs.includes(`"- ${WAIT_AND_READ_RULE}"`), "native wait_and_read_rule! drifted from TS");
  assert.ok(contract.includes(`- ${HELPER_RULE}`));
  assert.ok(tasksRs.includes(`"- ${HELPER_RULE}"`), "native helper_rule! drifted from TS");
  assert.ok(contract.includes(`- ${AUTONOMY_RULE}`));
  assert.ok(tasksRs.includes(`"- ${AUTONOMY_RULE}"`), "native autonomy_rule! drifted from TS");
  assert.ok(contract.includes(`- ${VERIFY_STOP_RULE}`));
  assert.ok(tasksRs.includes(`"- ${VERIFY_STOP_RULE}"`), "native verify_stop_rule! drifted from TS");
  assert.ok(tasksRs.includes(`"${TIER1_AUTOSHIP_OWNERSHIP}"`), "native TIER1_AUTOSHIP_OWNERSHIP drifted from TS");
  assert.ok(tasksRs.includes(`"${DEFAULT_OWNERSHIP}"`), "native DEFAULT_OWNERSHIP drifted from TS");
  assert.ok(
    AUTONOMY_RULE.length + VERIFY_STOP_RULE.length < 400,
    `operational discipline stays < 400 chars (${AUTONOMY_RULE.length + VERIFY_STOP_RULE.length})`,
  );
  for (const text of [AUTONOMY_RULE, VERIFY_STOP_RULE, TIER1_AUTOSHIP_OWNERSHIP, DEFAULT_OWNERSHIP]) {
    assert.ok(!text.includes("—"), `no em dashes in ${text}`);
  }
  const nativeExecutionPrompt = [
    "x\n",
    `Rudder: you work in your own jj workspace. Rudder integrates it at session end. ${DEFAULT_OWNERSHIP}`,
    `- ${PARALLEL_WORK_RULE}`,
    `- ${WAIT_AND_READ_RULE}`,
    `- ${HELPER_RULE}`,
    `- ${AUTONOMY_RULE}`,
    `- ${VERIFY_STOP_RULE}`,
    "- Never write secrets into files.",
  ].join("\n");
  assert.ok(Buffer.byteLength(nativeExecutionPrompt) < 1200, `native execution_prompt stays < 1200 bytes (${Buffer.byteLength(nativeExecutionPrompt)})`);
  // The main owner, who the user chats with in the app, is told where they read it.
  assert.ok(!contract.includes(CHAT_APP_RULE));
  const main = renderContract({ runId: "r2", runtimeRole: "main-owner", task: "add a toggle", goal: "", success: "", createdAt: "2026-01-01T00:00:00.000Z",
    repo: { root: "/tmp/repo", branch: "main", baseCommit: "abc", status: [] }, instructionsFiles: [], acceptanceCriteria: ["Do it."], suggestedTests: [] });
  assert.ok(main.includes(`- ${CHAT_APP_RULE}`));
  assert.ok(tasksRs.includes(`"- ${CHAT_APP_RULE}"`), "native chat_app_rule! drifted from TS");
});

test("classifyPromptMode distinguishes Answer, Build, and Ship prompts deterministically", () => {
  for (const prompt of [
    "",
    "hello",
    "hello is this updated?",
    "how is the deploy going?",
    "check again",
    "why is the build failing?",
    "read only: inspect the deploy script",
    "read-only review of tasks.rs",
    "do not edit anything, check status",
    "Explain the architecture",
    "can you check if it shipped?",
  ]) {
    assert.equal(classifyPromptMode(prompt), "Answer", `Answer: ${prompt}`);
    assert.equal(classifyPromptMode(prompt, { tier1AutoShip: true }), "Answer", `Answer even with tier1AutoShip: ${prompt}`);
  }

  for (const prompt of [
    "fix the flaky login test",
    "add a dark mode toggle",
    "refactor the scheduler",
    "can you fix the parser?",
    "why is CI failing? please fix it",
    "check the logs and fix the crash",
  ]) {
    assert.equal(classifyPromptMode(prompt), "Build", `Build: ${prompt}`);
    assert.equal(classifyPromptMode(prompt, { tier1AutoShip: true }), "Ship", `Auto-ship promotes Build: ${prompt}`);
  }

  for (const prompt of [
    "ship it",
    "deploy the app",
    "release v4.1.0",
    "publish to npm",
    "fix the header and deploy",
    "can you ship this?",
  ]) {
    assert.equal(classifyPromptMode(prompt), "Ship", `Ship: ${prompt}`);
  }

  assert.equal(classifyPromptMode("fix the bug, do not deploy", { tier1AutoShip: true }), "Build");
  assert.equal(classifyPromptMode("do not deploy", { tier1AutoShip: true }), "Answer");
});

test("Answer prompts skip Objective/Done-when framing and policy.json enables Tier-1 auto-ship wording", async (t) => {
  const repo = await fs.promises.mkdtemp(path.join(os.tmpdir(), "rudder-policy-contract-"));
  t.after(() => fs.promises.rm(repo, { recursive: true, force: true }));

  assert.equal(loadRepoAutonomySummary(repo), null);

  const answerContract = renderContract({
    runId: "r-answer",
    task: "hello is this updated?",
    goal: "",
    success: "",
    createdAt: "2026-01-01T00:00:00.000Z",
    repo: { root: repo, branch: "main", baseCommit: "abc", status: [] },
    instructionsFiles: [],
    acceptanceCriteria: [],
    suggestedTests: [],
  });
  assert.ok(!answerContract.startsWith("Objective:"), `no Objective wrapper on Answer: ${answerContract}`);
  assert.ok(!answerContract.includes("Done when:"), `no Done-when wrapper on Answer: ${answerContract}`);

  await fs.promises.mkdir(path.join(repo, ".rudder"), { recursive: true });
  await fs.promises.writeFile(
    path.join(repo, ".rudder", "policy.json"),
    JSON.stringify({
      tier1AutoShip: true,
      deployTarget: { url: "https://rudder.exla.ai/app", healthUrl: "https://rudder.exla.ai/health" },
      tier3HardGates: ["external_send", "force_push"],
    }),
  );

  const policy = loadRepoAutonomySummary(repo);
  assert.equal(policy?.tier1AutoShip, true);
  assert.equal(policy?.deployTarget, "https://rudder.exla.ai/app");
  assert.deepEqual(policy?.tier3HardGates, ["external_send", "force_push"]);
  assert.ok(policy?.summary.includes("https://rudder.exla.ai/app"));

  const shipContract = renderContract({
    runId: "r-ship",
    task: "fix the sidebar alignment",
    goal: "",
    success: "",
    createdAt: "2026-01-01T00:00:00.000Z",
    repo: { root: repo, branch: "main", baseCommit: "abc", status: [] },
    instructionsFiles: [],
    acceptanceCriteria: [],
    suggestedTests: [],
  });
  assert.ok(shipContract.startsWith("Objective: fix the sidebar alignment\n"));
  assert.ok(shipContract.includes(`Done when: ${DEFAULT_SHIP_SUCCESS}`));
  assert.ok(shipContract.includes(TIER1_AUTOSHIP_OWNERSHIP));
  assert.ok(shipContract.includes("Autonomy policy:"));

  const answerSpec = await createSpec({
    id: "r-spec-answer",
    repoRoot: repo,
    task: "how is the deploy going?",
    baseCommit: "abc",
    workspace: { enabled: true, path: repo },
  });
  assert.equal(answerSpec.goal, "");
  assert.equal(answerSpec.success, "");
});

test("suggestTests and createSpec detect Makefile in a workspace without .git", async (t) => {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "rudder-makefile-spec-"));
  t.after(() => fs.promises.rm(directory, { recursive: true, force: true }));
  await fs.promises.writeFile(path.join(directory, "Makefile"), "test:\n\t@true\n");
  assert.equal(fs.existsSync(path.join(directory, ".git")), false);
  assert.deepEqual(await suggestTests(directory), ["make test"]);
  const spec = await createSpec({
    id: "r-makefile",
    repoRoot: directory,
    task: "fix build",
    baseCommit: "abc",
    workspace: { enabled: true, path: directory },
  });
  assert.deepEqual(spec.suggestedTests, ["make test"]);
});
