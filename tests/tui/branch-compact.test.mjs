// A real dashboard, steer inbox, isolated branch workspace and PTY. The local
// Codex stand-in speaks stdio app-server for the fork and a terminal for resume.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { queueSteer, waitSteerReceipt } from "../../cloud/worker/steer-inbox.mjs";
import { assertPrerequisites, launchRudder, removeScratch, scratchRepo, waitUntil } from "./helpers.mjs";

assertPrerequisites();

function codex() {
  const fs = require("node:fs");
  const path = require("node:path");
  const source = "019fabfa-0000-0000-0000-000000000001";
  const branch = "019fabfa-0000-0000-0000-000000000002";
  const home = process.env.HOME;
  const log = event => fs.appendFileSync(path.join(home, "terminal.jsonl"), JSON.stringify(event) + "\n");
  function rollout(id, cwd) {
    const timestamp = new Date().toISOString();
    const dir = path.join(home, ".codex", "sessions", ...timestamp.slice(0, 10).split("-"));
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "rollout-" + timestamp.slice(0, 19).replaceAll(":", "-") + "-" + id + ".jsonl");
    fs.writeFileSync(file, JSON.stringify({ timestamp, type: "session_meta", payload: { id, cwd, timestamp } }) + "\n");
    return file;
  }
  if (process.argv.includes("app-server")) {
    require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
      const { method, params, id } = JSON.parse(line);
      if (id == null) return;
      let result = {};
      if (method === "thread/fork") {
        log({ fork: params.threadId });
        result = { thread: { id: branch, path: rollout(branch, params.cwd) } };
        fs.writeFileSync(path.join(home, "fork-path"), result.thread.path);
      }
      console.log(JSON.stringify({ id, result }));
    });
    return;
  }
  const resume = process.argv.indexOf("resume");
  const resumed = resume >= 0;
  const file = resumed ? fs.readFileSync(path.join(home, "fork-path"), "utf8") : rollout(source, process.cwd());
  if (resumed) log({ resume: process.argv.slice(resume + 1) });
  let state = "starting";
  function display(next) {
    state = next;
    if (resumed && next !== "busy") log({ display: next });
    const line = next === "busy" ? "Working (1s · esc to interrupt)" : "Ready";
    process.stdout.write("\x1b[2J\x1b[H" + line + "\r\n› \r\n? for shortcuts");
  }
  process.stdin.setRawMode(true);
  let buffer = "";
  process.stdin.on("data", chunk => {
    buffer += chunk.toString();
    while (buffer.includes("\r")) {
      const at = buffer.indexOf("\r");
      const input = buffer.slice(0, at).replace(/\x1b\[20[01]~/g, "");
      buffer = buffer.slice(at + 1);
      log({ on: resumed ? "branch" : "source", input, state });
      if (input === "/compact") {
        display("busy");
        setTimeout(() => display("compacted"), 1500);
      } else {
        fs.appendFileSync(file, JSON.stringify({
          timestamp: new Date().toISOString(), type: "event_msg", payload: { type: "user_message", message: input },
        }) + "\n");
      }
    }
  });
  setTimeout(() => display("ready"), resumed ? 700 : 0);
}

async function fork(t, instruction) {
  const repo = await scratchRepo("rudder-tui-branch-");
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "rudder-tui-branch-home-"));
  t.after(() => Promise.all([removeScratch(repo), removeScratch(home)]));
  const backend = path.join(home, "codex.cjs");
  await fs.writeFile(backend, "#!/usr/bin/env node\n(" + codex.toString() + ")();\n", { mode: 0o755 });
  const rudderHome = path.join(repo, ".tui-home");
  await fs.mkdir(rudderHome);
  await fs.writeFile(path.join(rudderHome, "config.json"), JSON.stringify({ version: 1, defaultBackend: "codex" }));
  const session = await launchRudder(t, {
    repo, home, claudeBin: backend,
    env: { CODEX_HOME: path.join(home, ".codex"), RUDDER_CODEX_EXECUTION_PROFILE: "native" },
  });
  await session.waitForText("describe a task", { timeout: 20_000 });
  const runs = path.join(repo, ".rudder", "runs");
  const read = async id => JSON.parse(await fs.readFile(path.join(runs, id, "run.json"), "utf8"));
  let source;
  if (instruction.startsWith("branch\n")) {
    // The Mac app starts a task via the inbox. Its receipt must target a
    // readable run immediately, without waiting for the next state poll.
    const task = queueSteer(repo, { taskId: "conductor", kind: "task", instruction: "Implement a small feature" });
    const started = await waitSteerReceipt(repo, task, 20_000);
    assert.equal(started?.status, "delivered", JSON.stringify(started));
    source = await read(started.run);
    assert.equal(source.id, started.run);
    assert.notEqual(source.workspace.path, repo);
  } else {
    await session.type("/main inspect the project");
    await session.press("Enter");
  }
  await waitUntil(async () => {
    try {
      const [id] = await fs.readdir(runs);
      if (!id) return false;
      source = await read(id);
      return source.session?.nativeSessionId;
    } catch (error) {
      if (error.code === "ENOENT") return false;
      throw error;
    }
  }, { timeout: 25_000, label: "Codex session pinned from the source rollout" });
  assert.equal(source.backend, "codex");
  const request = queueSteer(repo, { taskId: source.id, kind: "branch", instruction });
  const receipt = await waitSteerReceipt(repo, request, 20_000);
  assert.equal(receipt?.status, "delivered", JSON.stringify(receipt));
  assert.notEqual(receipt.run, source.id);

  const branch = () => read(receipt.run);
  const forkId = (await branch()).session.nativeSessionId;
  assert.notEqual(forkId, source.session.nativeSessionId);
  const events = async () => {
    const observed = await fs.readFile(path.join(home, "terminal.jsonl"), "utf8");
    return observed.trim().split("\n").map(line => JSON.parse(line));
  };
  return { branch, events, sourceId: source.session.nativeSessionId, forkId };
}

test("a Codex branch compacts the resumed fork and waits for idle before sending the first message", { timeout: 90_000 }, async t => {
  const prompt = "check the fork only";
  const { branch, events, sourceId, forkId } = await fork(t, "branch compact\n" + prompt);
  await waitUntil(async () => (await branch()).turns.some(turn => turn.prompt === prompt),
    { timeout: 25_000, label: "first message delivered to the fork transcript" });
  assert.deepEqual((await branch()).turns.map(turn => turn.prompt), [prompt]);
  assert.deepEqual(await events(), [
    { fork: sourceId },
    { resume: [forkId] },
    { display: "ready" },
    { on: "branch", input: "/compact", state: "ready" },
    { display: "compacted" },
    { on: "branch", input: prompt, state: "compacted" },
  ]);
});

test("a compact branch with no first message still compacts without recording a user turn", { timeout: 90_000 }, async t => {
  const { branch, events, sourceId, forkId } = await fork(t, "branch compact");
  await waitUntil(async () => (await events()).some(event => event.display === "compacted"),
    { timeout: 25_000, label: "compaction without a first message" });
  assert.deepEqual((await branch()).turns, []);
  assert.deepEqual(await events(), [
    { fork: sourceId },
    { resume: [forkId] },
    { display: "ready" },
    { on: "branch", input: "/compact", state: "ready" },
    { display: "compacted" },
  ]);
});

test("a regular Codex branch launches with its prompt directly", { timeout: 90_000 }, async t => {
  const prompt = "check the fork only";
  const { branch, events, sourceId, forkId } = await fork(t, "branch\n" + prompt);
  await waitUntil(async () => (await events()).some(event => event.display === "ready"),
    { timeout: 25_000, label: "regular branch composer" });
  assert.deepEqual((await branch()).turns.map(turn => turn.prompt), [prompt]);
  assert.deepEqual(await events(), [{ fork: sourceId }, { resume: [forkId, "--", prompt] }, { display: "ready" }]);
});
