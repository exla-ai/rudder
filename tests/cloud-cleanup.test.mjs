// The home machine's cleanup (cloud/worker/cleanup.mjs): the inventory the
// model works from, and the guards on the only two things it can do. Runs
// against a fake /proc and a fake ~/code, so it needs no Linux and no model.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  actionsSince,
  buildInventory,
  inventoryForModel,
  cleanupPrompt,
  cleanupSummary,
  createCleanupJob,
  memoryIsShort,
  parkAgent,
  readMachine,
  reapZombieRuns,
  stopRefusal,
  sweepScratch,
  sweepStaleWorkspaces,
} from "../cloud/worker/cleanup.mjs";

const MIN = 60_000;
const NOW = Date.parse("2026-11-02T22:00:00Z");
const UPTIME_SEC = 100_000;
const uid = process.getuid();

const noTailnet = async () => { throw new Error("no tailnet in this test"); };

// What the job's sweep process loads: the real tool cache prune, and a warm
// prune that notes each repo it was asked for in <dist>/warm-calls.
function sweepModules(root) {
  const dist = path.join(root, "dist");
  fs.mkdirSync(dist, { recursive: true });
  const toolCache = fileURLToPath(new URL("../dist/tool-cache.js", import.meta.url));
  fs.writeFileSync(path.join(dist, "package.json"), '{"type":"module"}');
  fs.writeFileSync(path.join(dist, "tool-cache.js"), `export * from ${JSON.stringify(toolCache)};\n`);
  fs.writeFileSync(path.join(dist, "warm-snapshot.js"), `import fs from "node:fs";
export async function pruneWarmSnapshots(repo) { fs.appendFileSync(${JSON.stringify(path.join(dist, "warm-calls"))}, repo + "\\n"); }
`);
  return { dist, toolCacheRoot: path.join(root, "tool-cache") };
}

function fakeMachine() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-cleanup-"));
  const proc = path.join(root, "proc");
  const home = path.join(root, "home");
  const volume = path.join(root, "workspace");
  fs.mkdirSync(path.join(proc, "pressure"), { recursive: true });
  fs.writeFileSync(path.join(proc, "uptime"), `${UPTIME_SEC}.00 1.00\n`);
  fs.writeFileSync(path.join(proc, "loadavg"), "238.46 167.64 84.78 3/361 9221\n");
  fs.writeFileSync(path.join(proc, "meminfo"), "MemTotal:       16379904 kB\nMemFree:          631808 kB\nMemAvailable:    1365000 kB\nSwapTotal:             0 kB\n");
  fs.writeFileSync(path.join(proc, "pressure", "memory"), "some avg10=10.76 avg60=60.60 avg300=59.92 total=1\nfull avg10=6.66 avg60=54.43 avg300=53.24 total=1\n");
  fs.writeFileSync(path.join(proc, "pressure", "io"), "some avg10=12.69 avg60=69.41 avg300=67.73 total=1\nfull avg10=1.00 avg60=14.01 avg300=24.48 total=1\n");
  const paths = { home, codeDir: path.join(volume, "code"), rudderHome: path.join(home, ".rudder"), procRoot: proc };

  const addProcess = ({ pid, ppid, comm, cmdline, ageMin, rssMb, owner = uid, cwd = "/" }) => {
    const dir = path.join(proc, String(pid));
    fs.mkdirSync(dir, { recursive: true });
    const startTicks = Math.round((UPTIME_SEC - ageMin * 60) * 100);
    const fields = ["S", ppid, pid, pid, 0, -1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 20, 0, 1, 0, startTicks];
    fs.writeFileSync(path.join(dir, "stat"), `${pid} (${comm}) ${fields.join(" ")}\n`);
    fs.writeFileSync(path.join(dir, "status"), `Name:\t${comm}\nUid:\t${owner}\t${owner}\t${owner}\t${owner}\nVmRSS:\t${rssMb * 1024} kB\n`);
    fs.writeFileSync(path.join(dir, "cmdline"), cmdline.split(" ").join("\0"));
    fs.symlinkSync(cwd, path.join(dir, "cwd"));
  };

  const addRun = ({ project, runId, pid, status = "completed", sessionId, lastInputAt, transcriptAt, parked = null }) => {
    const runDir = path.join(paths.codeDir, project, ".rudder", "runs", runId);
    fs.mkdirSync(runDir, { recursive: true });
    const cwd = path.join(paths.codeDir, project);
    const record = {
      id: runId,
      task: `work in ${project}`,
      taskSummary: `${runId} title`,
      status,
      mode: "main",
      backend: "claude",
      createdAt: String(NOW - 3 * 24 * 60 * MIN),
      lastUserInputAt: String(lastInputAt),
      workspace: { enabled: false, path: cwd },
      session: { nativeSessionId: sessionId },
      ...(pid ? { process: { pid, owner: "native-pty" } } : {}),
      ...(parked ? { parked } : {}),
    };
    fs.writeFileSync(path.join(runDir, "run.json"), JSON.stringify(record));
    const transcriptDir = path.join(home, ".claude", "projects", cwd.replace(/[^A-Za-z0-9-]/g, "-"));
    fs.mkdirSync(transcriptDir, { recursive: true });
    const transcript = path.join(transcriptDir, `${sessionId}.jsonl`);
    fs.writeFileSync(transcript, "{}\n");
    fs.utimesSync(transcript, new Date(transcriptAt), new Date(transcriptAt));
  };

  return { root, paths, addProcess, addRun };
}

// The machine from 2026-11-02: an idle agent for days, a working one, a dev
// server left by the idle one, a young test run, and the plumbing.
function scenario() {
  const machine = fakeMachine();
  const { addProcess, addRun } = machine;
  addProcess({ pid: 633, ppid: 1, comm: "node", cmdline: "node /opt/rudder-worker/home.mjs", ageMin: 4000, rssMb: 140 });
  addProcess({ pid: 2253, ppid: 633, comm: "rudder-native", cmdline: "/opt/rudder/dist/native/rudder-native", ageMin: 4000, rssMb: 180 });
  // idle 3 days, with an MCP server and a forgotten dev server under it
  addProcess({ pid: 4499, ppid: 2253, comm: "claude", cmdline: "claude --permission-mode bypassPermissions --resume edacf534", ageMin: 4000, rssMb: 280 });
  addProcess({ pid: 4500, ppid: 4499, comm: "npm exec offstage-mcp", cmdline: "npm exec offstage-mcp", ageMin: 4000, rssMb: 90 });
  addProcess({ pid: 4121, ppid: 4499, comm: "next-server", cmdline: "next-server (v16.2.2)", ageMin: 600, rssMb: 550 });
  addRun({ project: "libra", runId: "run-idle", pid: 4499, sessionId: "s-idle", lastInputAt: NOW - 3 * 24 * 60 * MIN, transcriptAt: NOW - 3 * 24 * 60 * MIN });
  // working right now, running a build
  addProcess({ pid: 32361, ppid: 2253, comm: "claude", cmdline: "claude --permission-mode bypassPermissions --model opus --session-id s-busy", ageMin: 400, rssMb: 430 });
  addProcess({ pid: 9392, ppid: 32361, comm: "rustc", cmdline: "rustc --crate-name rudder_engine", ageMin: 90, rssMb: 1000 });
  addRun({ project: "rudder", runId: "run-busy", pid: 32361, status: "running", sessionId: "s-busy", lastInputAt: NOW - 30 * MIN, transcriptAt: NOW - 1 * MIN });
  addProcess({ pid: 20680, ppid: 20666, comm: "2.1.314", cmdline: "/home/rudder/.local/share/claude/versions/2.1.314 --agent-id sources@session-s-busy --parent-session-id s-busy", ageMin: 400, rssMb: 270 });
  // a young test run nobody owns, and someone else's process
  addProcess({ pid: 27659, ppid: 1, comm: "node", cmdline: "node vitest run", ageMin: 6, rssMb: 160 });
  addProcess({ pid: 700, ppid: 1, comm: "dockerd", cmdline: "dockerd", ageMin: 4000, rssMb: 200, owner: 0 });
  // asleep already
  addRun({ project: "libra", runId: "run-asleep", sessionId: "s-asleep", lastInputAt: NOW - 9000 * MIN, transcriptAt: NOW - 9000 * MIN, parked: { at: String(NOW - 600 * MIN), reason: "idle 5 hours" } });
  const live = new Set([633, 2253, 4499, 4500, 4121, 32361, 9392, 20680, 27659, 700]);
  return { ...machine, alive: (pid) => live.has(pid) };
}

test("the inventory shows what holds memory, who owns each process, and how long each agent has been idle", () => {
  const { paths, alive, root } = scenario();
  const inventory = buildInventory({ paths, alive, now: NOW, selfPid: 999_999 });

  assert.equal(inventory.machine.memTotalMb, 15996);
  assert.equal(inventory.machine.memAvailableMb, 1333);
  assert.equal(inventory.machine.memoryPressure, 54.43);
  assert.equal(inventory.asleep, 1);
  assert.deepEqual(inventory.agents.map((agent) => agent.runId), ["run-idle"], "only agents the rules may put to sleep");
  assert.deepEqual(inventory.keptAgents, { count: 1, rssMb: 430 + 1000 }, "the working agent is counted, not listed");
  assert.equal(inventory.moreAgents, 0);

  const [idle] = inventory.agents;
  assert.equal(idle.status, "done");
  assert.equal(idle.idleMinutes, 3 * 24 * 60);
  assert.equal(idle.rssMb, 280 + 90 + 550, "an agent's memory includes the tree under it");

  const byPid = new Map(inventory.processes.map((proc) => [proc.pid, proc]));
  assert.equal(byPid.get(4121).owner, "libra/run-idle");
  assert.equal(byPid.get(4121).ownerIdleMinutes, 3 * 24 * 60);
  for (const pid of [633, 2253, 4499, 32361, 700, 9392, 20680, 27659]) {
    assert.ok(!byPid.has(pid), `pid ${pid} (supervisor, dashboard, agent CLI, not ours, young or a working agent's) is not offered as a leftover`);
  }
  fs.rmSync(root, { recursive: true, force: true });
});

test("the inventory of a machine full of idle agents fits in one Bash reply", () => {
  const { paths, addProcess, addRun, root } = fakeMachine();
  const live = new Set();
  for (let i = 0; i < 170; i++) {
    const pid = 10_000 + i * 10;
    const runId = `independent-sibling-research-task-${String(i).padStart(3, "0")}`;
    addProcess({ pid, ppid: 1, comm: "agy", cmdline: "agy --dangerously-skip-permissions", ageMin: 600, rssMb: 260 + i });
    addProcess({ pid: pid + 1, ppid: pid, comm: "node", cmdline: `node /workspace/tools/bin/${"long-server-name-".repeat(12)}`, ageMin: 600, rssMb: 95, cwd: `/workspace/code/big-project/.rudder-workspaces/big-project-0123456789/${runId}` });
    addRun({ project: "big-project", runId, pid, sessionId: `s-${i}`, lastInputAt: NOW - 200 * MIN, transcriptAt: NOW - 190 * MIN });
    live.add(pid).add(pid + 1);
  }
  const inventory = buildInventory({ paths, alive: (pid) => live.has(pid), now: NOW, selfPid: 999_999 });
  assert.equal(inventory.agents.length, 40);
  assert.equal(inventory.agents[0].rssMb, 260 + 169 + 95, "largest first");
  assert.equal(inventory.moreAgents, 130);
  assert.equal(inventory.moreProcesses, 150);
  const chars = JSON.stringify(inventory).length;
  assert.ok(chars < 25_000, `${chars} characters; Claude Code's Bash cuts output at 30,000`);
  fs.rmSync(root, { recursive: true, force: true });
});

test("only a leftover can be stopped: old, ours, not an agent, not owned by an active one", () => {
  const { paths, alive, root, addProcess } = scenario();
  // The cleanup's own command, running somewhere under the dev server's pid.
  addProcess({ pid: 5000, ppid: 4121, comm: "node", cmdline: "node cleanup.mjs stop 4121", ageMin: 0, rssMb: 10 });
  const opts = { paths, alive, now: NOW, selfPid: 999_999 };
  assert.equal(stopRefusal(4121, opts), null, "the idle agent's forgotten dev server may go");
  assert.match(stopRefusal(9392, opts), /still active/, "a working agent's build stays");
  assert.match(stopRefusal(20680, opts), /still active/, "a working agent's team member stays");
  assert.match(stopRefusal(27659, opts), /only run for 6 minutes/);
  assert.match(stopRefusal(4499, opts), /park instead/, "agents go to sleep through their dashboard, never kill");
  assert.match(stopRefusal(633, opts), /part of the machine/);
  assert.match(stopRefusal(2253, opts), /part of the machine/);
  assert.match(stopRefusal(700, opts), /not our process/);
  assert.match(stopRefusal(424242, opts), /no such process/);
  assert.match(stopRefusal(4121, { ...opts, selfPid: 5000 }), /cleanup itself/, "never the chain that runs the cleanup");
  fs.rmSync(root, { recursive: true, force: true });
});

test("pinned idle agents are not offered and keep their child processes", () => {
  const { paths, alive, root } = scenario();
  try {
    const recordPath = path.join(paths.codeDir, "libra", ".rudder", "runs", "run-idle", "run.json");
    const record = JSON.parse(fs.readFileSync(recordPath, "utf8"));
    record.pinned = true;
    fs.writeFileSync(recordPath, JSON.stringify(record));
    const opts = { paths, alive, now: NOW, selfPid: 999_999 };
    const inventory = buildInventory(opts);
    assert.deepEqual(inventory.agents, []);
    assert.match(stopRefusal(4121, opts), /is pinned/, "an idle pin's child stays alive");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("park goes through the dashboard's steer inbox and reports its answer", async () => {
  const { paths, root } = scenario();
  const repo = path.join(paths.codeDir, "libra");
  const inbox = path.join(repo, ".rudder", "steer");
  const receipts = path.join(repo, ".rudder", "steer-receipts");
  // A stand-in dashboard: answers every park request, refusing run-busy.
  const answer = setInterval(() => {
    for (const name of fs.existsSync(inbox) ? fs.readdirSync(inbox) : []) {
      if (!name.endsWith(".json")) continue;
      const request = JSON.parse(fs.readFileSync(path.join(inbox, name), "utf8"));
      assert.equal(request.kind, "park");
      fs.mkdirSync(receipts, { recursive: true });
      const receipt = request.taskId === "run-idle"
        ? { requestId: request.requestId, status: "delivered" }
        : { requestId: request.requestId, status: "failed", error: "its pane printed something 12s ago" };
      fs.writeFileSync(path.join(receipts, `${request.requestId}.json`), JSON.stringify(receipt));
      fs.rmSync(path.join(inbox, name));
    }
  }, 50);
  const logged = [];
  const log = (_paths, entry) => logged.push(entry);
  try {
    const parked = await parkAgent("libra", "run-idle", "idle 3 days", { paths, log, waitMs: 3000 });
    assert.deepEqual(parked, { ok: true, project: "libra", runId: "run-idle", asleep: true });
    assert.deepEqual(logged, [{ action: "park", project: "libra", runId: "run-idle", reason: "idle 3 days" }]);

    fs.mkdirSync(path.join(repo, ".rudder", "runs", "run-other"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".rudder", "runs", "run-other", "run.json"), "{}");
    const refused = await parkAgent("libra", "run-other", "idle", { paths, log, waitMs: 3000 });
    assert.equal(refused.ok, false);
    assert.match(refused.refused, /printed something/);
    assert.equal(logged.length, 1, "a refusal is not recorded as an action");

    assert.match((await parkAgent("libra", "../etc", "x", { paths, log })).refused, /bad project or run id/);
    assert.match((await parkAgent("libra", "run-missing", "x", { paths, log })).refused, /no agent/);
  } finally {
    clearInterval(answer);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("memory is short when little is available or everything stalls on it", () => {
  const { paths, root } = scenario();
  assert.equal(memoryIsShort(readMachine(paths.procRoot)), true, "1.3 of 16 GB free with 54% full pressure");
  assert.equal(memoryIsShort({ memTotalMb: 16000, memAvailableMb: 8000, memoryPressure: 0 }), false);
  assert.equal(memoryIsShort({ memTotalMb: 16000, memAvailableMb: 1500, memoryPressure: 0 }), true);
  assert.equal(memoryIsShort({ memTotalMb: 16000, memAvailableMb: 8000, memoryPressure: 25 }), true);
  fs.rmSync(root, { recursive: true, force: true });
});

test("the job runs a small model limited to the cleanup command, one run at a time", async () => {
  const { paths, root } = scenario();
  const calls = [];
  const children = [];
  const spawnImpl = (command, args, options) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    calls.push({ command, args, options });
    children.push(child);
    return child;
  };
  const lines = [];
  const job = createCleanupJob({ env: { HOME: paths.home }, paths, spawnImpl, log: (line) => lines.push(line), ...sweepModules(root), tailnet: noTailnet, ownedLinks: () => [] });
  assert.equal(job.runNow("memory"), true);
  assert.equal(job.runNow("hourly"), false, "a second run waits for the first");

  const { command, args, options } = calls[0];
  assert.equal(command, "claude");
  assert.equal(args[args.indexOf("--model") + 1], "claude-sonnet-5-5");
  assert.equal(args[args.indexOf("--tools") + 1], "Bash");
  assert.match(args[args.indexOf("--allowedTools") + 1], /^Bash\(node \S+cleanup\.mjs \*\)$/);
  assert.equal(args[args.indexOf("--setting-sources") + 1], "", "none of the person's hooks or plugins");
  assert.ok(args.includes("--no-session-persistence"), "cleanup does not persist transcript files");
  const prompt = args[args.indexOf("-p") + 1];
  assert.match(prompt, /started early because memory is short/);
  assert.match(prompt, /inventory/);
  assert.equal(options.cwd, path.join(paths.rudderHome, "cleanup"));

  children[0].stdout.emit("data", "Put libra/run-idle to sleep (idle 3 days). 1333 -> 2253 MB free.\n");
  children[0].emit("close", 0);
  assert.equal(job.running, false);
  await job.idle();
  const last = JSON.parse(fs.readFileSync(path.join(paths.rudderHome, "cleanup", "last.json"), "utf8"));
  assert.equal(last.trigger, "memory");
  assert.match(last.report, /run-idle/);
  assert.ok(lines.some((line) => line.includes("Put libra/run-idle to sleep")), lines.join("\n"));

  const off = createCleanupJob({ env: { RUDDER_HOME_CLEANUP: "0" }, paths, spawnImpl, log: (line) => lines.push(line), ...sweepModules(root), tailnet: noTailnet, ownedLinks: () => [] });
  off.start();
  assert.ok(lines.includes("cleanup: off (RUDDER_HOME_CLEANUP=0)"));
  assert.doesNotMatch(cleanupPrompt({ trigger: "hourly" }), /memory is short right now/);
  fs.rmSync(root, { recursive: true, force: true });
});

// Agents' scratch under /workspace/scratch/<run id> and top-level .tmp* dirs:
// fixed rules by run state and mtime, and nothing else on the volume.
test("scratch goes once its run is finished, deleted or stale; live, recent and every other top-level dir stays", async () => {
  const { root, paths, addProcess } = fakeMachine();
  const HOUR = 60 * MIN;
  const volume = path.dirname(paths.codeDir);
  const scratch = path.join(volume, "scratch");
  // Sets an mtime on a whole tree, deepest first (creating a child bumps its parent).
  const age = (file, ageMs) => {
    const stat = fs.lstatSync(file);
    if (stat.isDirectory()) for (const name of fs.readdirSync(file)) age(path.join(file, name), ageMs);
    const when = new Date(NOW - ageMs);
    fs.lutimesSync(file, when, when);
  };
  const dir = (rel, ageMs, files = { "tmp/out.log": "x".repeat(1000) }) => {
    const base = path.join(volume, rel);
    fs.mkdirSync(base, { recursive: true });
    for (const [name, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(base, name)), { recursive: true });
      fs.writeFileSync(path.join(base, name), text);
    }
    age(base, ageMs);
    return base;
  };
  const run = (runId, status, updatedAgoMs, pid) => {
    const runDir = path.join(paths.codeDir, "libra", ".rudder", "runs", runId);
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(path.join(runDir, "run.json"), JSON.stringify({
      id: runId, status, updatedAt: new Date(NOW - updatedAgoMs).toISOString(), ...(pid ? { process: { pid } } : {}),
    }));
  };

  run("run-merged", "merged", 25 * HOUR);
  dir("scratch/run-merged", 1 * HOUR);
  run("run-done-recent", "completed", 2 * HOUR);
  dir("scratch/run-done-recent", 2 * HOUR);
  run("run-cancelled-live", "cancelled", 30 * HOUR, 4242);
  dir("scratch/run-cancelled-live", 30 * HOUR);
  run("run-completed-env", "completed", 48 * HOUR);
  dir("scratch/run-completed-env", 48 * HOUR);
  addProcess({ pid: 5100, ppid: 1, comm: "bash", cmdline: "bash", ageMin: 60, rssMb: 5 });
  fs.writeFileSync(path.join(paths.procRoot, "5100", "environ"), `PATH=/bin\0RUDDER_SCRATCH=${scratch}/run-completed-env\0`);
  dir("scratch/run-gone", 30 * HOUR);
  const fresh = dir("scratch/run-gone-fresh", 30 * HOUR);
  fs.utimesSync(path.join(fresh, "tmp", "out.log"), new Date(NOW - HOUR), new Date(NOW - HOUR));
  dir("scratch/run-cwd", 30 * HOUR);
  addProcess({ pid: 5200, ppid: 1, comm: "node", cmdline: "node server.js", ageMin: 60, rssMb: 50, cwd: path.join(scratch, "run-cwd", "tmp") });
  run("run-paused-old", "paused", 9 * 24 * HOUR);
  dir("scratch/run-paused-old", 8 * 24 * HOUR);
  run("run-paused-week", "paused", 6 * 24 * HOUR);
  dir("scratch/run-paused-week", 6 * 24 * HOUR);
  // A link in scratch goes as a link; what it points at stays.
  fs.symlinkSync(paths.codeDir, path.join(scratch, "link-out"));
  fs.lutimesSync(path.join(scratch, "link-out"), new Date(NOW - 30 * HOUR), new Date(NOW - 30 * HOUR));
  // Top level: only .tmp* directories, and only old ones.
  dir(".tmpQ1w2e3", 30 * HOUR);
  dir(".tmpNew", 1 * HOUR);
  fs.writeFileSync(path.join(volume, ".tmpfile"), "a file, not a dir");
  age(path.join(volume, ".tmpfile"), 30 * 24 * HOUR);
  fs.symlinkSync(path.join(volume, "cache"), path.join(volume, ".tmp-link"));
  const untouchable = ["rudder-a10-x9", "rudder-covered-ingress-1", "home", "cache", "home-cache", ".pnpm-store", "rudder-build"];
  for (const name of untouchable) dir(name, 30 * 24 * HOUR);
  age(path.join(volume, "code"), 30 * 24 * HOUR);

  const result = sweepScratch({ paths, alive: (pid) => pid === 4242 || pid === 5100 || pid === 5200, now: NOW });
  const gone = Object.fromEntries(result.removed.map((entry) => [path.relative(volume, entry.path), entry.reason]));
  assert.deepEqual(gone, {
    "scratch/run-merged": "run merged over 24 hours ago",
    "scratch/run-gone": "run deleted, untouched for 24 hours",
    "scratch/link-out": "run deleted, untouched for 24 hours",
    "scratch/run-paused-old": "untouched for 7 days",
    ".tmpQ1w2e3": "temp dir untouched for 24 hours",
  });
  assert.deepEqual(result.failed, []);
  for (const rel of ["scratch/run-done-recent", "scratch/run-cancelled-live", "scratch/run-completed-env", "scratch/run-gone-fresh",
    "scratch/run-cwd", "scratch/run-paused-week", ".tmpNew", ".tmpfile", ".tmp-link", "code/libra/.rudder/runs/run-merged/run.json", ...untouchable]) {
    assert.ok(fs.existsSync(path.join(volume, rel)) || fs.lstatSync(path.join(volume, rel)), `${rel} stays`);
  }
  assert.ok(result.freedBytes >= 4 * 1000, `freed ${result.freedBytes}`);
  assert.equal(result.freedBytes, result.removed.reduce((sum, entry) => sum + entry.bytes, 0));
  const audit = fs.readFileSync(path.join(paths.rudderHome, "cleanup", "actions.jsonl"), "utf8");
  assert.equal(audit.trim().split("\n").filter((line) => JSON.parse(line).action === "scratch").length, 5);
  assert.deepEqual(actionsSince(paths, new Date(0).toISOString()), { park: 0, stop: 0 }, "scratch is not a park or a stop");

  // Without a readable ~/code nothing counts as deleted; only the 7-day rule applies.
  dir("scratch/run-orphan", 30 * HOUR);
  fs.renameSync(paths.codeDir, `${paths.codeDir}.away`);
  assert.deepEqual(sweepScratch({ paths, alive: () => false, now: NOW }).removed.map((entry) => path.basename(entry.path)), []);
  fs.renameSync(`${paths.codeDir}.away`, paths.codeDir);

  // The hourly run sweeps and reports what it freed; a memory-short run does not touch the disk.
  const spawnImpl = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    setImmediate(() => child.emit("close", 0));
    return child;
  };
  const lines = [];
  const runs = [];
  dir(".tmpOld2", 30 * HOUR);
  const job = createCleanupJob({ env: { HOME: paths.home }, paths, spawnImpl, log: (line) => lines.push(line), onRun: (entry) => runs.push(entry), ...sweepModules(root), tailnet: noTailnet, ownedLinks: () => [] });
  assert.equal(job.runNow("memory"), true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(fs.existsSync(path.join(volume, ".tmpOld2")));
  assert.deepEqual(runs[0].gc, { removed: {}, freed: {}, errors: {} });
  assert.equal(job.runNow("hourly"), true);
  await new Promise((resolve) => setImmediate(resolve));
  await job.idle();
  assert.ok(!fs.existsSync(path.join(volume, ".tmpOld2")));
  assert.ok(lines.some((line) => /^cleanup: scratch freed \d+ bytes \(\d+ removed\)$/.test(line)), lines.join("\n"));
  assert.ok(runs[1].gc.freed.scratch > 0);
  assert.equal(runs[1].gc.errors.link, 1, "a failed link sweep is counted, not hidden");
  const last = JSON.parse(fs.readFileSync(path.join(paths.rudderHome, "cleanup", "last.json"), "utf8"));
  assert.equal(last.scratch.freedBytes, runs[1].gc.freed.scratch);
  // The app's machine panel: the week's removals by kind, from the audit log.
  const summary = cleanupSummary(paths);
  assert.equal(summary.lastRun.trigger, "hourly");
  assert.deepEqual(summary.week.scratch, {
    removed: result.removed.length + last.scratch.removed.length,
    bytes: result.freedBytes + last.scratch.freedBytes,
  });
  fs.rmSync(root, { recursive: true, force: true });
});

// Task scratch agents make by hand under /workspace/rudder-scratch/<task>.
test("task scratch goes after 3 idle days unless a process names it or a jj workspace in it has edits jj has not snapshotted", () => {
  const { root, paths, addProcess } = fakeMachine();
  const DAY = 24 * 60 * MIN;
  const tasks = path.join(path.dirname(paths.codeDir), "rudder-scratch");
  const put = (rel, ageMs, text = "x".repeat(1000)) => {
    const file = path.join(tasks, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    // Up to the task directory: creating a child bumps its parent.
    for (let at = file; at !== tasks; at = path.dirname(at)) fs.utimesSync(at, new Date(NOW - ageMs), new Date(NOW - ageMs));
  };
  const workspace = (rel, { editedAfterSnapshot = false } = {}) => {
    put(`${rel}/target/debug/big`, 9 * DAY);
    put(`${rel}/src/main.rs`, editedAfterSnapshot ? 5 * DAY : 9 * DAY);
    put(`${rel}/.jj/repo`, 9 * DAY, "/repo/.jj/repo");
    put(`${rel}/.jj/working_copy/tree_state`, 8 * DAY);
    // A build after the last snapshot: output, not work.
    put(`${rel}/target/debug/late`, 5 * DAY);
  };

  put("old-build/target/debug/big", 4 * DAY);
  // An overlay work dir: its owner can neither list nor write it.
  put("old-build/overlay/work/x", 4 * DAY);
  fs.chmodSync(path.join(tasks, "old-build/overlay/work"), 0o000);
  put("old.log", 4 * DAY);
  put("young/target/debug/big", 2 * DAY);
  put("building/target/debug/big", 9 * DAY);
  addProcess({ pid: 6100, ppid: 1, comm: "cargo", cmdline: "cargo build", ageMin: 30, rssMb: 50 });
  fs.writeFileSync(path.join(paths.procRoot, "6100", "environ"), `PATH=/bin\0CARGO_TARGET_DIR=${tasks}/building/target\0`);
  put("scripted/run.mjs", 9 * DAY);
  addProcess({ pid: 6200, ppid: 1, comm: "node", cmdline: `node ${tasks}/scripted/run.mjs`, ageMin: 30, rssMb: 50 });
  workspace("ws-empty/ws");
  workspace("ws-committed/ws");
  workspace("ws-edited", { editedAfterSnapshot: true });
  workspace("ws-forgotten/ws");
  workspace("ws-broken/ws");

  const calls = [];
  const jj = (cwd, args) => {
    const name = path.relative(tasks, cwd);
    calls.push(`${name}: ${args.slice(0, 2).join(" ")}`);
    if (args[0] === "workspace") return "";
    if (name.startsWith("ws-forgotten")) throw Object.assign(new Error("jj failed"), { stderr: "Error: Workspace `x` doesn't have a working-copy commit\n" });
    if (name.startsWith("ws-broken")) throw Object.assign(new Error("jj failed"), { stderr: "Error: The repo is corrupt\n" });
    return name.startsWith("ws-committed") ? "work" : "empty";
  };

  const result = sweepScratch({ paths, alive: () => true, now: NOW, jj });
  assert.deepEqual(result.removed.map((entry) => [path.relative(tasks, entry.path), entry.reason]).sort(), [
    ["old-build", "task scratch untouched for 3 days"],
    ["old.log", "task scratch untouched for 3 days"],
    // Forgetting the workspace keeps its commit in the repo.
    ["ws-committed", "task scratch untouched for 3 days; its jj changes stay in the repo"],
    ["ws-empty", "task scratch untouched for 3 days"],
    ["ws-forgotten", "task scratch untouched for 3 days"],
  ]);
  assert.deepEqual(result.kept.map((entry) => [path.relative(tasks, entry.path), entry.reason]), [
    ["ws-edited", "jj workspace ws-edited has edits jj has not snapshotted"],
  ]);
  assert.deepEqual(result.failed.map((entry) => path.relative(tasks, entry.path)), ["ws-broken"]);
  assert.deepEqual(fs.readdirSync(tasks).sort(), ["building", "scripted", "ws-broken", "ws-edited", "young"]);
  // Each tracked workspace is forgotten before its directory goes.
  assert.deepEqual(calls.filter((call) => call.includes("workspace forget")).sort(), ["ws-committed/ws: workspace forget", "ws-empty/ws: workspace forget"]);
  fs.rmSync(root, { recursive: true, force: true });
});

test("a detached worker on a Linux home gets its own scratch and TMPDIR; anywhere else, nothing", async () => {
  const { homeScratchEnv } = await import("../dist/home-scratch.js");
  const volume = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-scratch-env-"));
  const env = { RUDDER_CLOUD_RUNTIME: "home", RUDDER_HOME_VOLUME: volume };
  assert.deepEqual(homeScratchEnv("run-7f3a", env, "linux"), {
    RUDDER_SCRATCH: path.join(volume, "scratch", "run-7f3a"),
    TMPDIR: path.join(volume, "scratch", "run-7f3a", "tmp"),
  });
  assert.ok(fs.statSync(path.join(volume, "scratch", "run-7f3a", "tmp")).isDirectory());
  assert.deepEqual(homeScratchEnv("run-7f3a", env, "darwin"), {}, "a Mac keeps its own temp dir");
  assert.deepEqual(homeScratchEnv("run-7f3a", { RUDDER_HOME_VOLUME: volume }, "linux"), {}, "only on the cloud home");
  for (const bad of ["", "..", "../code", "a/b", ".hidden"]) {
    assert.deepEqual(homeScratchEnv(bad, env, "linux"), {}, JSON.stringify(bad));
  }
  fs.rmSync(volume, { recursive: true, force: true });
});

test("sweepStaleWorkspaces removes stale finished/missing workspaces with their fork files and skips listed, live, edited and in-use ones", () => {
  const { root, paths, addProcess } = fakeMachine();
  const HOUR = 60 * MIN;
  const projectDir = path.join(paths.codeDir, "libra");
  const groupDir = path.join(projectDir, ".rudder-workspaces", "libra-1234abcd");
  const ageTree = (file, ageMs) => {
    const stat = fs.lstatSync(file);
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(file)) ageTree(path.join(file, name), ageMs);
    }
    const when = new Date(NOW - ageMs);
    fs.lutimesSync(file, when, when);
  };
  const makeWorkspace = (name, ageMs) => {
    const wsDir = path.join(groupDir, name);
    fs.mkdirSync(path.join(wsDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(wsDir, "src", "index.ts"), "export const ok = true;\n");
    ageTree(wsDir, ageMs);
    return wsDir;
  };
  const makeRun = (runId, status, { pid = null, wsPath = null, wsName = null } = {}) => {
    const runDir = path.join(projectDir, ".rudder", "runs", runId);
    fs.mkdirSync(runDir, { recursive: true });
    const record = {
      id: runId,
      status,
      ...(pid ? { process: { pid } } : {}),
      ...(wsPath || wsName ? { workspace: { enabled: true, ...(wsPath ? { path: wsPath } : {}), ...(wsName ? { workspaceName: wsName } : {}) } } : {}),
    };
    fs.writeFileSync(path.join(runDir, "run.json"), JSON.stringify(record));
  };

  try {
    const mergedWs = makeWorkspace("run-merged", 30 * HOUR);
    makeRun("run-merged", "merged", { pid: 81001, wsPath: mergedWs, wsName: "rudder-custom-merged" });

    const completedWs = makeWorkspace("run-completed", 30 * HOUR);
    makeRun("run-completed", "completed", { wsPath: completedWs });

    const failedWs = makeWorkspace("run-failed", 30 * HOUR);
    makeRun("run-failed", "failed", { pid: 81002, wsPath: failedWs });

    const cancelledWs = makeWorkspace("run-cancelled", 30 * HOUR);
    makeRun("run-cancelled", "cancelled", { wsPath: cancelledWs });

    const missingWs = makeWorkspace("run-missing", 30 * HOUR);

    const runningWs = makeWorkspace("run-running", 30 * HOUR);
    makeRun("run-running", "running", { pid: 81003, wsPath: runningWs });

    const pausedWs = makeWorkspace("run-paused", 30 * HOUR);
    makeRun("run-paused", "paused", { wsPath: pausedWs });

    const liveCompletedWs = makeWorkspace("run-completed-live", 30 * HOUR);
    makeRun("run-completed-live", "completed", { pid: 81004, wsPath: liveCompletedWs });

    const recentWs = makeWorkspace("run-recent", 2 * HOUR);
    makeRun("run-recent", "merged", { wsPath: recentWs });

    const inUseWs = makeWorkspace("run-in-use", 30 * HOUR);
    addProcess({ pid: 81005, ppid: 1, comm: "bash", cmdline: "bash", ageMin: 10, rssMb: 10, cwd: inUseWs });

    const mappedRunningWs = makeWorkspace("hash-dir-deadbeef", 30 * HOUR);
    makeRun("different-run-id", "running", { wsPath: mappedRunningWs });

    // Rudder rewrites RUDDER.md and jj's state in every workspace: not a use.
    const rudderOnlyWs = makeWorkspace("run-rudder-only", 30 * HOUR);
    makeRun("run-rudder-only", "merged", { wsPath: rudderOnlyWs });
    fs.writeFileSync(path.join(rudderOnlyWs, "RUDDER.md"), "# owners\n");
    fs.writeFileSync(path.join(rudderOnlyWs, "RUDDER_SHARED.md"), "# shared\n");
    fs.mkdirSync(path.join(rudderOnlyWs, ".jj", "working_copy"), { recursive: true });
    fs.writeFileSync(path.join(rudderOnlyWs, ".jj", "working_copy", "overlay_state.json"), "{}");

    // An overlay fork's edits live in .jj/working_copy/upper.
    const overlayWs = path.join(groupDir, "run-overlay");
    const overlayEdit = path.join(overlayWs, ".jj", "working_copy", "upper", "src", "app.ts");
    fs.mkdirSync(path.dirname(overlayEdit), { recursive: true });
    fs.writeFileSync(overlayEdit, "export const edited = true;\n");
    ageTree(overlayWs, 30 * HOUR);
    fs.utimesSync(overlayEdit, new Date(NOW - HOUR), new Date(NOW - HOUR));
    makeRun("run-overlay", "cancelled", { wsPath: overlayWs });

    // A closed chat can be reopened for a day; the dashboard deletes it.
    const closedWs = makeWorkspace("run-closed", 30 * HOUR);
    const closedRecord = path.join(projectDir, ".rudder", "closed", "run-closed", "run.json");
    fs.mkdirSync(path.dirname(closedRecord), { recursive: true });
    fs.writeFileSync(closedRecord, JSON.stringify({ id: "run-closed", status: "completed", workspace: { enabled: true, path: closedWs } }));

    // Files jj cannot save keep their workspace.
    const unsavedWs = makeWorkspace("run-unsaved", 30 * HOUR);
    makeRun("run-unsaved", "cancelled", { wsPath: unsavedWs });

    // Warm snapshots and fork files are not workspaces of their own.
    const warmDir = path.join(groupDir, ".warm");
    fs.mkdirSync(path.join(warmDir, "0bdce307cdb2"), { recursive: true });
    ageTree(warmDir, 30 * HOUR);
    const fork = (name) => {
      const dir = path.join(groupDir, `${name}.fork`);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "lower"), path.join(warmDir, "0bdce307cdb2"));
      ageTree(dir, 30 * HOUR);
      return dir;
    };
    const mergedFork = fork("run-merged");
    const pausedFork = fork("run-paused");
    const orphanFork = fork("gone-ws");

    const jjCalls = [];
    const jj = (cwd, args) => {
      jjCalls.push({ cwd, args, stillExists: fs.existsSync(mergedWs) || fs.existsSync(`${mergedWs}.rudder-removing`) });
      // Simulate jj failing for already-forgotten workspace; removal must still proceed.
      if (args.includes("rudder-run-missing")) {
        throw new Error("no such workspace");
      }
      return "";
    };

    const saved = [];
    const save = (dir) => {
      if (dir === unsavedWs) throw new Error("big.bin is too large");
      saved.push(path.basename(dir));
      return "commit";
    };
    const result = sweepStaleWorkspaces(paths, {
      maxAgeMs: 24 * HOUR,
      now: NOW,
      alive: (pid) => pid === 81004 || pid === 81005,
      jj,
      save,
    });

    assert.deepEqual(
      result.removed.map((dir) => path.basename(dir)).sort(),
      ["gone-ws.fork", "run-cancelled", "run-failed", "run-merged", "run-missing", "run-rudder-only"],
    );
    assert.equal(result.skipped, 9);
    assert.deepEqual(result.errors, [`${unsavedWs}: kept, its files could not be saved in jj: big.bin is too large`]);
    assert.deepEqual(saved.sort(), ["run-cancelled", "run-failed", "run-merged", "run-missing", "run-rudder-only"]);

    const forgetNames = jjCalls.map((call) => call.args.at(-1)).sort();
    assert.deepEqual(forgetNames, [
      "rudder-custom-merged",
      "rudder-run-cancelled",
      "rudder-run-failed",
      "rudder-run-missing",
      "rudder-run-rudder-only",
    ]);
    assert.ok(jjCalls.every((call) => call.cwd === projectDir));
    const mergedForget = jjCalls.find((call) => call.args.at(-1) === "rudder-custom-merged");
    assert.equal(mergedForget.stillExists, true, "jj workspace forget runs before rmSync");

    for (const kept of [runningWs, pausedWs, completedWs, liveCompletedWs, recentWs, inUseWs, mappedRunningWs, overlayWs, closedWs, unsavedWs, warmDir, pausedFork]) {
      assert.ok(fs.existsSync(kept), `${path.basename(kept)} stays`);
    }
    for (const gone of [mergedWs, mergedFork, orphanFork, failedWs, cancelledWs, missingWs, rudderOnlyWs]) {
      assert.ok(!fs.existsSync(gone), `${path.basename(gone)} removed`);
    }

    // An agent that starts while its workspace is being saved keeps it.
    fs.rmSync(unsavedWs, { recursive: true });
    const startedWs = makeWorkspace("run-started", 30 * HOUR);
    makeRun("run-started", "merged", { wsPath: startedWs });
    const second = sweepStaleWorkspaces(paths, {
      maxAgeMs: 24 * HOUR,
      now: NOW,
      alive: (pid) => pid === 81004 || pid === 81005 || pid === 81006,
      jj,
      save: () => makeRun("run-started", "running", { pid: 81006, wsPath: startedWs }) ?? "commit",
    });
    assert.deepEqual([second.removed, second.errors], [[], []]);
    assert.ok(fs.existsSync(path.join(startedWs, "src", "index.ts")));

    assert.throws(() => sweepStaleWorkspaces({}, { now: NOW }));
    assert.throws(() => sweepStaleWorkspaces(paths, { maxAgeMs: -1, now: NOW }));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("reapZombieRuns atomically marks stale dead-pid running runs orphaned and skips live, fresh, or ask-blocked runs", () => {
  const { root, paths, addRun } = fakeMachine();
  const HOUR = 60 * MIN;
  const setMtime = (file, whenMs) => fs.utimesSync(file, new Date(whenMs), new Date(whenMs));
  const runFileOf = (runId) => path.join(paths.codeDir, "libra", ".rudder", "runs", runId, "run.json");

  try {
    addRun({ project: "libra", runId: "zombie-old", pid: 90001, status: "running", sessionId: "s-z1", lastInputAt: NOW - 4 * HOUR, transcriptAt: NOW - 3 * HOUR });
    setMtime(runFileOf("zombie-old"), NOW - 3 * HOUR);

    addRun({ project: "libra", runId: "live-old", pid: 90002, status: "running", sessionId: "s-z2", lastInputAt: NOW - 4 * HOUR, transcriptAt: NOW - 3 * HOUR });
    setMtime(runFileOf("live-old"), NOW - 3 * HOUR);

    addRun({ project: "libra", runId: "fresh-runfile", pid: 90003, status: "running", sessionId: "s-z3", lastInputAt: NOW - 4 * HOUR, transcriptAt: NOW - 3 * HOUR });
    setMtime(runFileOf("fresh-runfile"), NOW - 30 * MIN);

    addRun({ project: "libra", runId: "fresh-transcript", pid: 90004, status: "running", sessionId: "s-z4", lastInputAt: NOW - 4 * HOUR, transcriptAt: NOW - 30 * MIN });
    setMtime(runFileOf("fresh-transcript"), NOW - 3 * HOUR);

    addRun({ project: "libra", runId: "pending-ask", pid: 90005, status: "running", sessionId: "s-z5", lastInputAt: NOW - 4 * HOUR, transcriptAt: NOW - 3 * HOUR });
    setMtime(runFileOf("pending-ask"), NOW - 3 * HOUR);
    const asksDir = path.join(paths.rudderHome, "signals", "pending-ask.asks");
    fs.mkdirSync(asksDir, { recursive: true });
    fs.writeFileSync(path.join(asksDir, "1700000000-abcdef01.json"), JSON.stringify({ pid: 90006, ts: NOW - 3 * HOUR, tool: "AskUserQuestion", input: {} }));

    addRun({ project: "libra", runId: "already-completed", pid: 90007, status: "completed", sessionId: "s-z6", lastInputAt: NOW - 4 * HOUR, transcriptAt: NOW - 3 * HOUR });
    setMtime(runFileOf("already-completed"), NOW - 3 * HOUR);

    const result = reapZombieRuns(paths, {
      staleMs: 2 * HOUR,
      now: NOW,
      alive: (pid) => pid === 90002 || pid === 90006,
    });

    assert.deepEqual(result, { reaped: [{ project: "libra", runId: "zombie-old" }] });

    const reapedRecord = JSON.parse(fs.readFileSync(runFileOf("zombie-old"), "utf8"));
    assert.equal(reapedRecord.status, "orphaned");
    assert.equal(reapedRecord.orphanedReason, "stale_dead_pid");
    assert.equal(reapedRecord.id, "zombie-old");
    assert.equal(reapedRecord.session.nativeSessionId, "s-z1");
    assert.deepEqual(fs.readdirSync(path.dirname(runFileOf("zombie-old"))), ["run.json"], "atomic write leaves no temp files");

    for (const untouched of ["live-old", "fresh-runfile", "fresh-transcript", "pending-ask"]) {
      const rec = JSON.parse(fs.readFileSync(runFileOf(untouched), "utf8"));
      assert.equal(rec.status, "running", `${untouched} stays running`);
      assert.equal(rec.orphanedReason, undefined);
    }
    assert.equal(JSON.parse(fs.readFileSync(runFileOf("already-completed"), "utf8")).status, "completed");

    assert.throws(() => reapZombieRuns({}, { now: NOW }));
    assert.throws(() => reapZombieRuns(paths, { staleMs: -1, now: NOW }));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// Runs both sweeps on <volume> and kills itself before change number <killAt>.
const KILLED_SWEEP = `import fs from "node:fs";
import path from "node:path";
const [volume, killAt] = process.argv.slice(1);
let change = 0;
const step = (fn) => (...args) => { if (++change === Number(killAt)) process.kill(process.pid, "SIGKILL"); return fn(...args); };
const unlink = step(fs.unlinkSync), rmdir = step(fs.rmdirSync);
fs.renameSync = step(fs.renameSync);
fs.appendFileSync = step(fs.appendFileSync);
fs.rmSync = function rm(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isDirectory()) return unlink(file);
  for (const name of fs.readdirSync(file)) rm(path.join(file, name));
  rmdir(file);
};
const { sweepScratch, sweepStaleWorkspaces } = await import(${JSON.stringify(new URL("../cloud/worker/cleanup.mjs", import.meta.url).href)});
const paths = { volume, codeDir: volume + "/code", home: volume + "/home", rudderHome: volume + "/home/.rudder", procRoot: volume + "/proc" };
const failed = [...sweepScratch({ paths }).failed, ...sweepStaleWorkspaces(paths, { jj: step(() => ""), save: () => null }).errors];
if (failed.length) throw new Error(JSON.stringify(failed));
`;

test("a sweep killed at any step leaves each folder whole or gone, and the next one finishes it", async () => {
  const HOUR = 60 * MIN;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-cleanup-kill-"));
  const group = "code/app/.rudder-workspaces/g";
  const doomed = ["scratch/run-gone", "rudder-scratch/task", ".tmpOld", `${group}/run-gone`, `${group}/run-gone.fork`];
  const kept = ["scratch/run-paused", `${group}/run-paused`, `${group}/run-paused.fork`];
  const files = ["a.ts", "src/b.ts"];
  const old = new Date(Date.now() - 30 * 24 * HOUR);
  const sweep = async (killAt) => {
    const volume = path.join(root, String(killAt));
    fs.mkdirSync(path.join(volume, "proc"), { recursive: true });
    const run = path.join(volume, "code/app/.rudder/runs/run-paused/run.json");
    fs.mkdirSync(path.dirname(run), { recursive: true });
    fs.writeFileSync(run, JSON.stringify({ id: "run-paused", status: "paused" }));
    for (const dir of [...doomed, ...kept]) {
      for (const file of files) {
        fs.mkdirSync(path.dirname(path.join(volume, dir, file)), { recursive: true });
        fs.writeFileSync(path.join(volume, dir, file), "x");
        fs.utimesSync(path.join(volume, dir, file), old, old);
      }
      for (const name of ["src", ""]) fs.utimesSync(path.join(volume, dir, name), old, old);
    }
    // Recent, so only its paused run's record is what keeps the scratch.
    fs.utimesSync(path.join(volume, "scratch/run-paused/a.ts"), new Date(), new Date());
    const start = (at) => new Promise((resolve) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", KILLED_SWEEP, volume, String(at)], { stdio: ["ignore", "ignore", "pipe"] });
      let stderr = "";
      child.stderr.on("data", (chunk) => { stderr += chunk; });
      child.on("close", (code, signal) => resolve({ code, signal, stderr }));
    });
    const left = (dir) => files.filter((file) => fs.existsSync(path.join(volume, dir, file))).length;

    const first = await start(killAt);
    for (const dir of kept) assert.equal(left(dir), files.length, `${dir} whole after a kill at ${killAt}`);
    for (const dir of doomed) assert.ok(left(dir) === files.length || !fs.existsSync(path.join(volume, dir)), `${dir} whole or gone after a kill at ${killAt}`);
    const next = await start(0);
    assert.equal(next.code, 0, next.stderr);
    for (const dir of kept) assert.equal(left(dir), files.length, `${dir} whole after the next sweep`);
    assert.deepEqual(fs.readdirSync(path.join(volume, group)).sort(), ["run-paused", "run-paused.fork"], `kill at ${killAt}`);
    assert.deepEqual([fs.readdirSync(path.join(volume, "scratch")), fs.readdirSync(path.join(volume, "rudder-scratch"))], [["run-paused"], []]);
    assert.ok(!fs.readdirSync(volume).some((name) => name.startsWith(".tmp")));
    return first.signal === "SIGKILL";
  };
  try {
    let killed = 0;
    for (let at = 1, all = true; all; at += 8) {
      const sweeps = Array.from({ length: 8 }, (_, i) => sweep(at + i));
      await Promise.allSettled(sweeps);
      const results = await Promise.all(sweeps);
      killed += results.filter(Boolean).length;
      all = results.every(Boolean);
    }
    assert.ok(killed > doomed.length * 4, `killed at ${killed} steps`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("hourly cleanup job reaps zombies, sweeps workspaces, prunes warm snapshots and turns off dead tailnet links; memory-short runs do none of it", async () => {
  const { root, paths, addRun } = fakeMachine();
  const HOUR = 60 * MIN;
  const nowMs = Date.now();
  const projectDir = path.join(paths.codeDir, "libra");
  const runFile = path.join(projectDir, ".rudder", "runs", "zombie-hourly", "run.json");
  const wsDir = path.join(projectDir, ".rudder-workspaces", "libra-abcd1234", "stale-hourly-ws");

  try {
    // Use an impossible PID (999999999) so real pidAlive returns false.
    addRun({
      project: "libra",
      runId: "zombie-hourly",
      pid: 999_999_999,
      status: "running",
      sessionId: "s-hourly",
      lastInputAt: nowMs - 4 * HOUR,
      transcriptAt: nowMs - 4 * HOUR,
    });
    fs.utimesSync(runFile, new Date(nowMs - 4 * HOUR), new Date(nowMs - 4 * HOUR));

    fs.mkdirSync(wsDir, { recursive: true });
    const oldDate = new Date(nowMs - 30 * HOUR);
    fs.utimesSync(wsDir, oldDate, oldDate);

    const spawnImpl = () => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {};
      setImmediate(() => child.emit("close", 0));
      return child;
    };
    // Listening: 3000 on IPv4. Nothing on 8765, 9240 or 36493.
    fs.mkdirSync(path.join(paths.procRoot, "net"), { recursive: true });
    const header = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n";
    fs.writeFileSync(path.join(paths.procRoot, "net", "tcp"), `${header}   0: 0100007F:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1500        0 101 1\n   1: 0100007F:2231 0100007F:9C40 01 00000000:00000000 00:00000000 00000000  1500        0 102 1\n`);
    fs.writeFileSync(path.join(paths.procRoot, "net", "tcp6"), header);
    const site = (port, proxy) => [`rudder-home.example.ts.net:${port}`, { Handlers: { "/": { Proxy: proxy } } }];
    const serve = {
      TCP: Object.fromEntries([3000, 8765, 9240, 36493, 5555].map((port) => [port, { HTTPS: true }])),
      Web: Object.fromEntries([
        site(3000, "http://127.0.0.1:3000"),
        site(8765, "http://127.0.0.1:8765"),
        site(9240, "http://localhost:9240/"),
        site(36493, "http://[::1]:36493/"),
        site(5555, "http://100.64.0.2:5555"),
      ]),
    };
    const deadLinks = path.join(paths.rudderHome, "cleanup", "dead-links.json");
    fs.mkdirSync(path.dirname(deadLinks), { recursive: true });
    fs.writeFileSync(deadLinks, JSON.stringify({ 8765: nowMs - 25 * HOUR }));
    const tailnetCalls = [];
    const tailnet = async (args) => {
      tailnetCalls.push(args.join(" "));
      return { code: 0, stdout: args[1] === "status" ? JSON.stringify(serve) : "", stderr: "" };
    };
    const modules = sweepModules(root);
    const warmCalls = () => (fs.existsSync(path.join(modules.dist, "warm-calls")) ? fs.readFileSync(path.join(modules.dist, "warm-calls"), "utf8").trim().split("\n") : []);

    const lines = [];
    const job = createCleanupJob({ env: { HOME: paths.home }, paths, spawnImpl, log: (line) => lines.push(line), ...modules, tailnet, ownedLinks: () => [36493] });

    assert.equal(job.runNow("memory"), true);
    await new Promise((resolve) => setImmediate(resolve));
    await job.idle();
    assert.equal(JSON.parse(fs.readFileSync(runFile, "utf8")).status, "running", "memory trigger does not reap");
    assert.ok(fs.existsSync(wsDir), "memory trigger does not sweep workspaces");
    assert.deepEqual([tailnetCalls, warmCalls()], [[], []], "memory trigger leaves links and warm snapshots alone");

    assert.equal(job.runNow("hourly"), true);
    await new Promise((resolve) => setImmediate(resolve));
    await job.idle();
    // Only the link dead for over a day goes; a newly dead one is noted, and
    // live, published-by-Rudder and remote ones are left alone.
    assert.deepEqual(tailnetCalls, ["serve status --json", "serve --https=8765 off"]);
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(deadLinks, "utf8"))), ["9240"]);
    assert.ok(lines.includes("cleanup: tailnet links turned off 1 (8765)"), lines.join("\n"));
    assert.deepEqual(warmCalls(), [projectDir]);
    const reaped = JSON.parse(fs.readFileSync(runFile, "utf8"));
    assert.equal(reaped.status, "orphaned");
    assert.equal(reaped.orphanedReason, "stale_dead_pid");
    assert.ok(!fs.existsSync(wsDir), "hourly trigger removes stale workspace");
    assert.ok(lines.some((line) => line.includes("cleanup: reaped 1 zombie run(s)")), lines.join("\n"));
    assert.ok(lines.some((line) => line.includes("cleanup: workspaces removed 1")), lines.join("\n"));
    const last = JSON.parse(fs.readFileSync(path.join(paths.rudderHome, "cleanup", "last.json"), "utf8"));
    assert.deepEqual(last.zombies.reaped, [{ project: "libra", runId: "zombie-hourly" }]);
    assert.deepEqual(last.workspaces.removed, [wsDir]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the model's inventory lists only what it may act on and fits in one command result", () => {
  // Claude shows a long result as a 2 KB preview. 122 finished helpers made it
  // 51 KB, every run gave up there, and the machine ran out of memory.
  const agent = (n, over = {}) => ({ project: "Project", runId: `independent-work-${n}`, title: "x".repeat(80), status: "review", mode: "execute", backend: "antigravity", rssMb: 600, idleMinutes: 90, lastInputMinutesAgo: 90, ...over });
  const proc = (n, over = {}) => ({ pid: n, command: "y".repeat(160), cwd: "/workspace/code/Project", ageMinutes: 300, rssMb: 200, owner: null, ownerStatus: null, ownerIdleMinutes: null, ...over });
  const shown = inventoryForModel({
    machine: {}, asleep: 3, totals: { processes: 700, agentClis: 150 },
    agents: [
      agent("pinned", { pinned: true }), agent("working", { status: "working" }), agent("asks", { asks: 1 }), agent("fresh", { idleMinutes: 5 }),
      agent("written-to", { lastInputMinutesAgo: 10 }), agent("never-written-to", { lastInputMinutesAgo: null }),
      ...Array.from({ length: 150 }, (_, n) => agent(n)),
    ],
    processes: [proc(1, { agentCli: true }), proc(2, { ageMinutes: 5 }), ...Array.from({ length: 28 }, (_, n) => proc(n + 10))],
  });
  assert.equal(shown.agents[0].runId, "independent-work-never-written-to");
  assert.equal(shown.agents.length, 40);
  assert.equal(shown.totals.idleAgents, 151);
  assert.equal(shown.processes[0].pid, 10);
  assert.ok(JSON.stringify(shown).length < 20_000, `${JSON.stringify(shown).length} bytes`);
});
