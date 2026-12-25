// The app's chat poll (cloud/worker/transcripts.mjs transcriptPoll): a kept
// read answers while nothing it depended on changed, and any change to one of
// those (the session, a subagent's log, the suggestion file, the agent's
// process) is a new read with a new ETag. Long tool output, a subagent's work
// and a compaction's summary stay out of the poll and come whole from
// transcriptDetail.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { holdPoll, transcriptDetail, transcriptImage, transcriptPoll } from "../cloud/worker/transcripts.mjs";

const line = (entry) => `${JSON.stringify(entry)}\n`;
const at = (seconds) => new Date(Date.UTC(2026, 10, 23, 9, 0, seconds)).toISOString();

test("the chat poll is kept until a file it read or the agent's process changes", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-transcript-poll-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const agent = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  t.after(() => agent.kill("SIGKILL"));
  const home = path.join(root, "home");
  const repo = path.join(root, "repo");
  const session = "5e551011-0000-4000-8000-0000000000aa";
  const runDir = path.join(repo, ".rudder", "runs", "run_p");
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, "run.json"), JSON.stringify({ id: "run_p", backend: "claude", status: "running", repoRoot: repo, process: { pid: agent.pid }, session: { nativeSessionId: session } }));
  const project = path.join(home, ".claude", "projects", "-x");
  const subagents = path.join(project, session, "subagents");
  fs.mkdirSync(subagents, { recursive: true });
  const file = path.join(project, `${session}.jsonl`);
  const longOutput = "line of build output\n".repeat(200);
  fs.writeFileSync(file, [
    line({ type: "user", uuid: "u1", parentUuid: null, timestamp: at(0), message: { role: "user", content: "build it" } }),
    line({ type: "assistant", uuid: "a1", parentUuid: "u1", timestamp: at(1), message: { model: "claude-opus-5-5", content: [{ type: "tool_use", id: "toolu_build", name: "Bash", input: { command: "npm run build" } }] } }),
    line({ type: "user", uuid: "r1", parentUuid: "a1", timestamp: at(2), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_build", content: longOutput }] } }),
    line({ type: "assistant", uuid: "a2", parentUuid: "r1", timestamp: at(3), message: { model: "claude-opus-5-5", content: [{ type: "tool_use", id: "toolu_sub", name: "Agent", input: { description: "Check the tests", subagent_type: "Explore", prompt: "Run the tests.", run_in_background: true } }] } }),
    line({ type: "user", uuid: "r2", parentUuid: "a2", timestamp: at(4), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_sub", content: [{ type: "text", text: "Async agent launched successfully.\nagentId: asub" }] }] }, toolUseResult: { status: "async_launched", agentId: "asub" } }),
  ].join(""));
  fs.writeFileSync(path.join(subagents, "agent-asub.meta.json"), JSON.stringify({ agentType: "Explore", description: "Check the tests", toolUseId: "toolu_sub" }));
  const subLog = path.join(subagents, "agent-asub.jsonl");
  const side = (uuid, parentUuid, type, content, ts) => line({ type, uuid, parentUuid, isSidechain: true, agentId: "asub", timestamp: at(ts), message: { role: type, content } });
  fs.writeFileSync(subLog, side("s1", null, "user", "Run the tests.", 4));

  const poll = () => transcriptPoll(repo, "run_p", { home });
  const first = poll();
  const build = first.body.messages.find((m) => m.id === "toolu_build");
  assert.equal(build.tool.output, null, "a long output stays on the home");
  assert.equal(build.tool.outputChars, longOutput.length);
  const card = first.body.messages.find((m) => m.subagent).subagent;
  assert.equal(card.status, "running");
  assert.equal(card.messages, undefined, "a card's work stays on the home");
  assert.equal(card.prompt, undefined);
  assert.equal(poll().etag, first.etag, "nothing changed");

  // Opened: the whole message, output and work included.
  assert.equal(transcriptDetail(repo, "run_p", { home, id: "toolu_build" }).message.tool.output, longOutput);
  const opened = transcriptDetail(repo, "run_p", { home, id: "toolu_sub" }).message.subagent;
  assert.equal(opened.prompt, "Run the tests.");
  assert.deepEqual(opened.messages, []);
  assert.throws(() => transcriptDetail(repo, "run_p", { home, id: "nope" }), /no longer in this part of the chat/);

  // The subagent works while the agent's own session is still.
  fs.appendFileSync(subLog, side("s2", "s1", "assistant", [{ type: "text", text: "All 12 pass." }], 9));
  const worked = poll();
  assert.notEqual(worked.etag, first.etag, "a subagent's log is watched");
  assert.equal(poll().etag, worked.etag);
  assert.deepEqual(transcriptDetail(repo, "run_p", { home, id: "toolu_sub" }).message.subagent.messages.map((m) => m.text), ["All 12 pass."]);

  // Claude Code's suggested next prompt lands beside the run.
  fs.mkdirSync(path.join(home, ".rudder", "signals"), { recursive: true });
  fs.writeFileSync(path.join(home, ".rudder", "signals", "run_p-suggestion.json"), JSON.stringify({ text: "ship it", at: 1 }));
  const suggested = poll();
  assert.notEqual(suggested.etag, worked.etag);
  assert.equal(suggested.body.suggestion.text, "ship it");

  // The agent's process ends: its running subagent stopped with it.
  agent.kill("SIGKILL");
  await new Promise((resolve) => agent.once("exit", resolve));
  const stopped = poll();
  assert.notEqual(stopped.etag, suggested.etag);
  assert.equal(stopped.body.messages.find((m) => m.subagent).subagent.status, "stopped");

  // The session grows.
  fs.appendFileSync(file, line({ type: "assistant", uuid: "a3", parentUuid: "r2", timestamp: at(20), message: { model: "claude-opus-5-5", content: [{ type: "text", text: "Built." }] } }));
  const grown = poll();
  assert.notEqual(grown.etag, stopped.etag);
  assert.equal(grown.body.messages.at(-1).text, "Built.");
  assert.equal(poll().etag, grown.etag);

  // Held by an app that has this one: a line that shows nothing is no answer,
  // tool steps wait for each other, and words go at once.
  const record = JSON.parse(fs.readFileSync(path.join(runDir, "run.json"), "utf8"));
  fs.writeFileSync(path.join(runDir, "run.json"), JSON.stringify({ ...record, process: { pid: process.pid } }));
  const working = poll();
  assert.equal(working.body.status, "working");
  let checks = 0;
  const hold = (etag, signal) => holdPoll((kept) => { checks += 1; return { ...transcriptPoll(repo, "run_p", { home, kept }), receipts: [] }; }, etag, signal);
  const held = hold(working.etag);
  let answered = false;
  void held.then(() => { answered = true; });
  fs.appendFileSync(file, line({ type: "file-history-snapshot", messageId: "a3", snapshot: {} }));
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(answered, false);
  const step = (uuid, parentUuid) => fs.appendFileSync(file, line({ type: "assistant", uuid, parentUuid, timestamp: at(30), message: { model: "claude-opus-5-5", content: [{ type: "tool_use", id: `toolu_${uuid}`, name: "Bash", input: { command: "ls" } }] } }));
  step("t1", "a3");
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(answered, false);
  step("t2", "t1");
  const stepped = await held;
  assert.deepEqual(stepped.body.messages.slice(-2).map((m) => m.id), ["toolu_t1", "toolu_t2"]);
  const replied = hold(stepped.etag);
  fs.appendFileSync(file, line({ type: "assistant", uuid: "a4", parentUuid: "t2", timestamp: at(31), message: { model: "claude-opus-5-5", content: [{ type: "text", text: "Shipped." }] } }));
  step("t3", "a4");
  const from = Date.now();
  assert.equal((await replied).body.messages.at(-2).text, "Shipped.");
  assert.ok(Date.now() - from < 400, "words did not wait for tool steps");

  // Taken back by an app that left: it ends at once and looks at no more files.
  const left = new AbortController();
  const dropped = hold(poll().etag, left.signal);
  left.abort();
  await assert.rejects(dropped, { name: "AbortError" });
  const seen = checks;
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(checks, seen);
});

test("a reopened chat fetches only the selected tool image, without polling image bytes", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-tool-images-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home"), repo = path.join(root, "repo");
  const png = fs.readFileSync(new URL("../cloud/app/icon-512.png", import.meta.url), "base64");
  const other = fs.readFileSync(new URL("../cloud/app/apple-touch-icon.png", import.meta.url), "base64");
  const session = "5e551011-0000-4000-8000-0000000000bb";
  for (const backend of ["claude", "codex"]) {
    const runDir = path.join(repo, ".rudder", "runs", backend);
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(path.join(runDir, "run.json"), JSON.stringify({
      id: backend, backend, status: "done", repoRoot: repo, session: { nativeSessionId: session },
    }));
    const claude = backend === "claude";
    const file = claude ? path.join(home, ".claude", "projects", "-x", session + ".jsonl")
      : path.join(home, ".codex", "sessions", "2026", "12", "23", "rollout-2026-12-23T08-00-00-" + session + ".jsonl");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const images = [other, png].map((data) => claude
      ? { type: "image", source: { type: "base64", media_type: "image/png", data } }
      : { type: "input_image", image_url: "data:image/png;base64," + data });
    const entries = claude ? [
      { type: "assistant", uuid: "a", parentUuid: null, message: { content: [{ type: "tool_use", id: "read", name: "Read", input: { file_path: "图.png" } }] } },
      { type: "user", uuid: "b", parentUuid: "a", message: { content: [{ type: "tool_result", tool_use_id: "read", content: [{ type: "text", text: "result" }, ...images] }] } },
    ] : [
      { type: "session_meta", payload: { id: session } },
      { type: "response_item", payload: { type: "custom_tool_call", name: "exec", input: 'image("图")', call_id: "read" } },
      { type: "response_item", payload: { type: "custom_tool_call_output", call_id: "read", output: [{ type: "input_text", text: "result" }, ...images] } },
    ];
    fs.writeFileSync(file, entries.map(line).join(""));
    const poll = transcriptPoll(repo, backend, { home });
    assert.ok(!JSON.stringify(poll).includes(png));
    const tool = poll.body.messages.find((m) => m.tool).tool;
    assert.equal(tool.output, "result");
    assert.equal(tool.images.length, 2);
    const { id, width, height } = tool.images[1];
    assert.deepEqual([width, height], [512, 512]);
    const get = (image) => transcriptImage(repo, backend, { home, image });
    assert.deepEqual(get(id), { mime: "image/png", data: png });
    assert.equal(get("../outside"), null);
    assert.equal(get(id.split(".")[0] + "." + "x".repeat(43)), null);
    fs.truncateSync(file, 0);
    assert.equal(get(id), null);
  }
});
