// Unit tests for quick `/btw` side questions (cloud/worker/btw.mjs).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { askBtw, buildBtwPrompt, wrapForkEnter } from "../cloud/worker/btw.mjs";

function makeTemp(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rudder-btw-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test("askBtw validates question and history and supports RUDDER_FAKE_BTW_OUTPUT", async (t) => {
  const root = makeTemp(t);
  await assert.rejects(() => askBtw({ question: "   " }), /question is required/);
  await assert.rejects(() => askBtw({ question: "x".repeat(8_001) }), /at most 8000 characters/);
  await assert.rejects(() => askBtw({ question: "ok", history: "bad" }), /history must be an array/);
  await assert.rejects(() => askBtw({ question: "ok", history: [{ role: "system", text: "nope" }] }), /role 'user' or 'assistant'/);

  const repoDir = path.join(root, "repo");
  const home = path.join(root, "home");
  const runId = "run-1";
  const sessionId = "11111111-2222-3333-4444-555555555555";
  const cwd = path.join(repoDir, ".rudder-workspaces", "p", "w1");
  fs.mkdirSync(path.join(repoDir, ".rudder", "runs", runId), { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  const record = {
    id: runId,
    backend: "claude",
    model: "claude-sonnet-4-6",
    task: "Objective: Refactor auth\nDone when: tests pass\n\nRefactor auth middleware",
    workspace: { path: cwd },
    session: { nativeSessionId: sessionId },
  };
  fs.writeFileSync(path.join(repoDir, ".rudder", "runs", runId, "run.json"), JSON.stringify(record));
  const claudeDir = path.join(home, ".claude", "projects", cwd.replace(/[^A-Za-z0-9-]/g, "-"));
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.writeFileSync(
    path.join(claudeDir, `${sessionId}.jsonl`),
    [
      JSON.stringify({ type: "user", uuid: "u1", parentUuid: null, timestamp: "2026-11-20T00:00:00Z", message: { role: "user", content: "Refactor auth middleware" } }),
      JSON.stringify({ type: "assistant", uuid: "a1", parentUuid: "u1", timestamp: "2026-11-20T00:00:05Z", message: { model: "claude-sonnet-4-6", content: [{ type: "text", text: "Updated src/auth.ts." }] } }),
    ].join("\n") + "\n",
  );

  const history = Array.from({ length: 10 }, (_, index) => ({
    role: index % 2 === 0 ? "user" : "assistant",
    text: `Turn ${index + 1}`,
  }));
  const prompt = buildBtwPrompt({ record, repoDir, home, question: "Where is token verification?", history });
  assert.match(prompt, /Do NOT modify any files or git\/jj state\./);
  assert.match(prompt, /Refactor auth middleware/);
  assert.match(prompt, /Updated src\/auth\.ts\./);
  assert.doesNotMatch(prompt, /Turn 1\b/, "keeps only the last 8 history turns");
  assert.match(prompt, /Turn 3\b/);
  assert.match(prompt, /Turn 10\b/);
  assert.match(prompt, /Where is token verification\?/);

  const result = await askBtw({
    record,
    repoDir,
    home,
    question: "  Where is token verification?  ",
    history,
    env: { ...process.env, RUDDER_FAKE_BTW_OUTPUT: "\u001b[32mIn `src/auth.ts`.\u001b[0m\n" },
  });
  assert.equal(result.answer, "In `src/auth.ts`.");
  assert.equal(result.backend, "claude");
  assert.equal(result.model, "claude-sonnet-4-6");
  assert.equal(typeof result.durationMs, "number");
});

test("askBtw invokes each backend CLI read-only, wraps .fork/enter on Linux, falls back cleanly, and cleans up on abort", async (t) => {
  const root = makeTemp(t);
  const binDir = path.join(root, "bin");
  const cwd = path.join(root, "ws");
  const forkDir = `${cwd}.fork`;
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(forkDir, { recursive: true });

  const enterBin = path.join(forkDir, "enter");
  fs.writeFileSync(
    enterBin,
    `#!${process.execPath}
const { spawn } = require("node:child_process");
const child = spawn(process.argv[2], process.argv.slice(3), {
  stdio: "inherit",
  env: { ...process.env, RUDDER_IN_FORK: "1" },
});
child.on("exit", (code) => process.exit(code ?? 0));
`,
    { mode: 0o755 },
  );
  assert.deepEqual(wrapForkEnter("/usr/bin/claude", ["-p", "hi"], cwd, "linux"), {
    program: enterBin,
    args: ["/usr/bin/claude", "-p", "hi"],
  });
  assert.deepEqual(wrapForkEnter("/usr/bin/claude", ["-p", "hi"], cwd, "darwin"), {
    program: "/usr/bin/claude",
    args: ["-p", "hi"],
  });

  // Fake CLIs: claude, codex, agy, opencode.
  fs.writeFileSync(
    path.join(binDir, "claude"),
    `#!${process.execPath}
const args = process.argv.slice(2);
if (process.env.CLAUDECODE) {
  console.error("CLAUDECODE leaked");
  process.exit(2);
}
if (args[args.indexOf("--tools") + 1] !== "Read,Grep,Glob" || args.at(-2) !== "--") {
  console.error("bad claude args: " + JSON.stringify(args));
  process.exit(2);
}
process.stdout.write("claude:" + (process.env.RUDDER_IN_FORK || "0") + ":" + args.includes("--no-session-persistence"));
`,
    { mode: 0o755 },
  );

  fs.writeFileSync(
    path.join(binDir, "codex"),
    `#!${process.execPath}
const args = process.argv.slice(2);
if (process.env.FAIL_CODEX === "1") {
  console.error("not logged in");
  process.exit(1);
}
process.stdout.write("codex:" + args.slice(0, 6).join(","));
`,
    { mode: 0o755 },
  );

  fs.writeFileSync(
    path.join(binDir, "agy"),
    `#!${process.execPath}
const args = process.argv.slice(2);
process.stdout.write("\\x1b[36magy:" + args.slice(0, 4).join(",") + "\\x1b[0m\\n");
`,
    { mode: 0o755 },
  );

  const env = { PATH: binDir, HOME: path.join(root, "home"), CLAUDECODE: "1" };

  const claudeAns = await askBtw({
    record: { backend: "claude", model: "claude-opus-4-6", workspace: { path: cwd } },
    question: "check file",
    env,
  });
  assert.equal(claudeAns.backend, "claude");
  assert.equal(claudeAns.model, "claude-opus-4-6");
  assert.equal(claudeAns.answer, `claude:${process.platform === "linux" ? "1" : "0"}:true`);

  const agyAns = await askBtw({
    record: { backend: "antigravity", model: "gemini-4-neon", workspace: { path: cwd } },
    question: "check agy",
    env,
  });
  assert.equal(agyAns.backend, "antigravity");
  assert.equal(agyAns.answer, "agy:--dangerously-skip-permissions,--disable-slash-commands,--model,gemini-4-neon");

  // Fallback when preferred backend fails: falls back to claude without passing codex's model id.
  const fallbackAns = await askBtw({
    record: { backend: "codex", model: "gpt-5-codex", workspace: { path: cwd } },
    question: "fallback test",
    env: { ...env, FAIL_CODEX: "1" },
  });
  assert.equal(fallbackAns.backend, "claude");
  assert.equal(fallbackAns.model, null);

  // AbortSignal terminates a slow child immediately without leaving orphans.
  const pidFile = path.join(root, "slow.pid");
  const slowBin = path.join(binDir, "opencode");
  fs.writeFileSync(
    slowBin,
    `#!${process.execPath}
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
setInterval(() => {}, 1000);
`,
    { mode: 0o755 },
  );
  // Remove fork enter for direct PID inspection.
  fs.rmSync(enterBin);
  const controller = new AbortController();
  const pending = askBtw({
    record: { backend: "opencode", workspace: { path: cwd } },
    question: "hang",
    env,
    signal: controller.signal,
  });
  while (!fs.existsSync(pidFile)) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const childPid = Number(fs.readFileSync(pidFile, "utf8"));
  controller.abort(new Error("user closed btw panel"));
  await assert.rejects(pending, /user closed btw panel/);
  await new Promise((resolve) => setTimeout(resolve, 50));
  let alive = true;
  try {
    process.kill(childPid, 0);
  } catch {
    alive = false;
  }
  assert.equal(alive, false, "aborted CLI process was reaped");
});
