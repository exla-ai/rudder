import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createMachineShell } from "../cloud/worker/machine-shell.mjs";

function fakePty() {
  const made = [];
  const spawn = (file, args, options) => {
    const pty = { file, options, written: [], sizes: [], _writeStream: { _writeQueue: [] }, onData(fn) { pty.data = fn; }, onExit(fn) { pty.exit = fn; },
      write(d) { pty.written.push(d); }, resize(c, r) { pty.sizes.push([c, r]); },
      pause() { pty.paused = true; }, resume() { pty.paused = false; } };
    made.push(pty);
    return pty;
  };
  return { made, spawn };
}

test("a later open repaints what the shell showed, and nothing arrives twice", async () => {
  const { made, spawn } = fakePty();
  const sent = [];
  const shell = createMachineShell({ spawn, cwd: "/home/x", env: { A: "1" }, send: (m) => sent.push(m) });
  const { key, ...first } = shell.open({ cols: 80, rows: 24 });
  assert.deepEqual(first, { replay: "", at: 0 });
  assert.equal(made[0].file, "/bin/bash");
  made[0].data("$ ");
  await sleep(20);
  assert.deepEqual(sent, [{ type: "shell-output", data: "$ " }]);
  // Enter is answered only once the terminal has it; plain text never is.
  shell.input("ls");
  made[0]._writeStream._writeQueue.push("ls");
  shell.input("\r", 0.5);
  assert.deepEqual(made[0].written, ["ls", "\r"]);
  assert.equal(shell.open({ cols: 80, rows: 24 }).at, null);
  await sleep(5);
  assert.equal(sent.length, 1);
  made[0]._writeStream._writeQueue.pop();
  await sleep(60);
  const { at } = sent.pop();
  assert.ok(at > Date.now() - 1000);
  made[0].data("ls\r\nfile\r\n");
  // Opened before that batch went out: it goes to the terminals already
  // there, and the new one gets it in the repaint only.
  assert.deepEqual(shell.open({ cols: 100, rows: 30 }), { replay: "$ ls\r\nfile\r\n", key, at });
  assert.deepEqual(sent[1], { type: "shell-output", data: "ls\r\nfile\r\n" });
  assert.deepEqual(made[0].sizes, [[80, 24], [100, 30]]);
  await sleep(20);
  assert.equal(sent.length, 2);
  made[0].exit({ exitCode: 0 });
  assert.deepEqual(sent[2], { type: "shell-exit" });
  const next = shell.open({ cols: 80, rows: 24 });
  assert.deepEqual([next.replay, next.at], ["", 0]);
  assert.notEqual(next.key, key);
  assert.equal(made.length, 2);
  assert.throws(() => shell.open({ cols: 0, rows: 24 }), /size/);
});

test("a flood stops the shell until Cloud has it, and a dropped link or a slow terminal never leaves it stopped", async () => {
  const { made, spawn } = fakePty();
  const pings = [];
  const shell = createMachineShell({ spawn, cwd: "/home/x", env: {}, send: () => true, ping: (data) => pings.push(data) });
  shell.open({ cols: 80, rows: 24 });
  const flood = async () => { made[0].data("x".repeat(300_000)); await sleep(20); };
  await flood();
  assert.equal(made[0].paused, true);
  shell.pong(pings.pop());
  assert.equal(made[0].paused, false);
  await flood();
  await flood();
  assert.equal(made[0].paused, true);
  shell.linkDown();
  assert.equal(made[0].paused, false);
  shell.hold(true);
  assert.equal(made[0].paused, true);
  shell.hold(false);
  assert.equal(made[0].paused, false);
});
