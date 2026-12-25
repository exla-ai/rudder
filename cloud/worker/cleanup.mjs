#!/usr/bin/env node
// The home machine's cleanup. Once an hour, and sooner when memory runs short,
// a small model looks at what is running and gives memory back: it puts agents
// nobody has touched for hours to sleep and stops processes agents started and
// forgot (dev servers, watchers, test runners). Without it the machine filled
// 16 GB with resumed sessions idle for days, thrashed, and every terminal
// attached to it dropped while the supervisor starved. Each hourly run also
// collects disk by fixed rules, no model: finished agents' scratch and stale
// task scratch (sweepScratch), workspaces no listed chat owns
// (sweepStaleWorkspaces), warm snapshots no fork mounts (pruneWarmPools) and
// tailnet links with nothing behind them (sweepDeadLinks).
//
// The model decides; this file is all it can act through (it runs with Bash
// limited to `node cleanup.mjs ...`), and the rules that make a wrong call
// cheap live here and in the dashboard, not in the prompt:
//   - an agent is put to sleep by its own dashboard (steer kind "park"), which
//     refuses one that printed anything in the last 20 minutes, waits on a
//     prompt, or has a terminal attached. Asleep keeps the conversation and the
//     workspace; one message wakes it.
//   - a process is stopped only if it is ours, has run for an hour, is not an
//     agent, the supervisor, a dashboard or tailscale, and no agent active in
//     the last 20 minutes owns it.
//
//   node cleanup.mjs inventory                         what is running (JSON)
//   node cleanup.mjs park <project> <runId> "<reason>"  put an idle agent to sleep
//   node cleanup.mjs stop <pid> "<reason>"              stop a leftover process

import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { statusFields, pidAlive } from "./agent-status.mjs";
import { runInBackground } from "./background-process.mjs";
import { readAsks, codexAsks, isAskId } from "./asks.mjs";
import { transcriptFile, userTask } from "./transcripts.mjs";
import { opencodeUpdatedAt } from "./opencode.mjs";
import { queueSteer, waitSteerReceipt } from "./steer-inbox.mjs";
import { jjProgram } from "./jj-bin.mjs";
import { readText, toMillis, writeFileAtomic } from "./utils.mjs";

export const CLI_PATH = fileURLToPath(import.meta.url);
const MINUTE = 60_000;
// An agent whose transcript moved this recently is working, whatever else says.
const ACTIVE_WINDOW_MS = 20 * MINUTE;
// Younger processes are never stopped: a build or test run may just be slow.
const STOP_MIN_AGE_MS = 60 * MINUTE;
const CLK_TCK = 100;

/** Where things live; overridable so tests run against a fake machine. */
export function cleanupPaths(env = process.env) {
  const home = env.HOME || os.homedir();
  const volume = env.RUDDER_HOME_VOLUME || "/workspace";
  return {
    home,
    volume,
    codeDir: path.join(volume, "code"),
    rudderHome: env.RUDDER_HOME || path.join(home, ".rudder"),
    procRoot: env.RUDDER_CLEANUP_PROC || "/proc",
  };
}

// ---------------------------------------------------------------------------
// The machine: memory, pressure, processes.
// ---------------------------------------------------------------------------

export function readMachine(procRoot) {
  const meminfo = readText(path.join(procRoot, "meminfo"));
  const kb = (key) => Number(new RegExp(`^${key}:\\s+(\\d+)`, "m").exec(meminfo)?.[1] ?? 0);
  const pressure = (kind, line) => {
    const match = new RegExp(`^${line} avg10=[\\d.]+ avg60=([\\d.]+)`, "m").exec(readText(path.join(procRoot, "pressure", kind)));
    return match ? Number(match[1]) : null;
  };
  const load = readText(path.join(procRoot, "loadavg")).split(/\s+/);
  return {
    cpus: os.cpus().length,
    memTotalMb: Math.round(kb("MemTotal") / 1024),
    memAvailableMb: Math.round(kb("MemAvailable") / 1024),
    swapTotalMb: Math.round(kb("SwapTotal") / 1024),
    load1: Number(load[0]) || 0,
    // Share of the last minute every non-idle task was stalled on memory / IO.
    memoryPressure: pressure("memory", "full"),
    ioPressure: pressure("io", "some"),
  };
}

/** Memory is short enough to clean up now instead of waiting for the hour. */
export function memoryIsShort(machine) {
  if (!machine.memTotalMb) return false;
  return machine.memAvailableMb < machine.memTotalMb * 0.12 || (machine.memoryPressure ?? 0) >= 20;
}

export function readProcesses(procRoot) {
  const uptimeSec = Number(readText(path.join(procRoot, "uptime")).split(/\s+/)[0]) || 0;
  const processes = new Map();
  let names = [];
  try {
    names = fs.readdirSync(procRoot);
  } catch {
    return processes;
  }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    const dir = path.join(procRoot, name);
    const stat = readText(path.join(dir, "stat"));
    // comm sits in parentheses and may itself contain spaces or parentheses.
    const close = stat.lastIndexOf(")");
    if (close < 0) continue;
    const fields = stat.slice(close + 2).split(" ");
    const status = readText(path.join(dir, "status"));
    const cmdline = readText(path.join(dir, "cmdline")).split("\0").filter(Boolean).join(" ");
    let cwd = null;
    try {
      cwd = fs.readlinkSync(path.join(dir, "cwd"));
    } catch {
      // gone, or not ours
    }
    processes.set(Number(name), {
      pid: Number(name),
      comm: stat.slice(stat.indexOf("(") + 1, close),
      ppid: Number(fields[1]) || 0,
      pgid: Number(fields[2]) || 0,
      ageMs: Math.max(0, (uptimeSec - (Number(fields[19]) || 0) / CLK_TCK) * 1000),
      rssMb: Math.round(Number(/^VmRSS:\s+(\d+)/m.exec(status)?.[1] ?? 0) / 1024),
      uid: Number(/^Uid:\s+(\d+)/m.exec(status)?.[1] ?? -1),
      cmdline,
      cwd,
    });
  }
  return processes;
}

function descendants(processes, root) {
  const children = new Map();
  for (const proc of processes.values()) {
    if (!children.has(proc.ppid)) children.set(proc.ppid, []);
    children.get(proc.ppid).push(proc.pid);
  }
  const out = new Set();
  const stack = [root];
  while (stack.length) {
    const pid = stack.pop();
    for (const child of children.get(pid) ?? []) {
      if (!out.has(child)) {
        out.add(child);
        stack.push(child);
      }
    }
  }
  return out;
}

function ancestors(processes, pid) {
  const out = new Set();
  let current = processes.get(pid)?.ppid;
  while (current && current > 1 && !out.has(current)) {
    out.add(current);
    current = processes.get(current)?.ppid;
  }
  return out;
}

// The machine's own plumbing: never anything for the cleanup to stop.
export function isInfrastructure(proc) {
  return proc.pid <= 1
    || /(^|\/)rudder( |$)/.test(proc.cmdline.split(" ").slice(0, 2).join(" "))
    || /^(rudder-native|rudder|tailscaled|tailscale|hallpass|sshd|init|tini)$/.test(proc.comm)
    || /\/opt\/rudder(-worker)?\//.test(proc.cmdline);
}

// An agent CLI itself: put to sleep through its dashboard, never killed.
export function isAgentCli(proc) {
  return /^(claude|codex|opencode|agy)$/.test(proc.comm)
    || /(^|\/)(claude|codex|opencode|agy)( |$)/.test(proc.cmdline.split(" ")[0] ?? "")
    || /\/claude\/versions\//.test(proc.cmdline);
}

// ---------------------------------------------------------------------------
// The agents: every run.json under ~/code that claims a live process.
// ---------------------------------------------------------------------------

export function readAgentRows({ codeDir, home, rudderHome, alive = pidAlive, now = Date.now() }) {
  const rows = [];
  let projects = [];
  try {
    projects = fs.readdirSync(codeDir);
  } catch {
    return rows;
  }
  for (const project of projects) {
    const runsDir = path.join(codeDir, project, ".rudder", "runs");
    let ids = [];
    try {
      ids = fs.readdirSync(runsDir);
    } catch {
      continue;
    }
    for (const runId of ids) {
      let record;
      try {
        record = JSON.parse(fs.readFileSync(path.join(runsDir, runId, "run.json"), "utf8"));
      } catch {
        continue;
      }
      if (!record || record.id !== runId) continue;
      const pid = record.process?.pid;
      const live = Number.isInteger(pid) && pid > 1 && alive(pid);
      let transcriptAt = null;
      try {
        if (record.backend === "opencode") {
          // One database for every session, whose file time WAL mode leaves stale.
          transcriptAt = opencodeUpdatedAt(home, record.session?.nativeSessionId);
        } else {
          const file = transcriptFile(record, home);
          if (file) transcriptAt = fs.statSync(file).mtimeMs;
        }
      } catch {
        // no transcript yet
      }
      const lastInputAt = toMillis(record.lastUserInputAt);
      const lastActivity = Math.max(transcriptAt ?? 0, lastInputAt ?? 0, toMillis(record.createdAt) ?? 0);
      rows.push({
        project,
        runId,
        pid: live ? pid : null,
        live,
        parked: Boolean(record.parked?.at),
        pinned: record.pinned === true,
        title: String(record.taskSummary || userTask(record.task) || runId).slice(0, 80),
        status: statusFields(record, { alive }).status,
        mode: record.mode ?? null,
        backend: record.backend ?? "claude",
        orchestrator: record.mode === "rudder-plan",
        sessionId: record.session?.nativeSessionId ?? null,
        asks: !/^[A-Za-z0-9._-]+$/.test(runId) ? 0
          : record.backend === "codex" ? codexAsks(record, transcriptFile(record, home), { isAlive: alive }).length
          : readAsks(path.join(rudderHome, "signals", `${runId}.asks`)).length,
        idleMinutes: lastActivity ? Math.max(0, Math.round((now - lastActivity) / MINUTE)) : null,
        lastInputMinutesAgo: lastInputAt ? Math.max(0, Math.round((now - lastInputAt) / MINUTE)) : null,
        active: transcriptAt !== null && now - transcriptAt < ACTIVE_WINDOW_MS,
      });
    }
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Inventory: the one picture the model works from. The model reads it through
// Bash, which cuts output over 30,000 characters down to a short preview. A
// busy machine has 100+ live agents, so listing them all left the model blind
// exactly when memory ran out. It gets only what its rules let it act on, a
// bounded number of rows at a time.
// ---------------------------------------------------------------------------

// The loosest limits in cleanupPrompt's rules (memory short).
const PARK_IDLE_MINUTES = 30;
const PARK_QUIET_MINUTES = 60;
const STOP_IDLE_MINUTES = 120;
const MAX_AGENT_ROWS = 40;
const MAX_PROCESS_ROWS = 20;

/** Whether the cleanup's rules could ever put this live agent to sleep. */
function mayPark(row) {
  return !row.pinned && !row.asks && row.status !== "working" && row.status !== "waiting"
    && (row.idleMinutes ?? 0) >= PARK_IDLE_MINUTES
    && (row.lastInputMinutesAgo === null || row.lastInputMinutesAgo >= PARK_QUIET_MINUTES);
}

export function buildInventory({ paths = cleanupPaths(), alive = pidAlive, now = Date.now(), selfPid = process.pid } = {}) {
  const machine = readMachine(paths.procRoot);
  const processes = readProcesses(paths.procRoot);
  const rows = readAgentRows({ ...paths, alive, now });
  const agentByPid = new Map();
  const agentBySession = new Map();
  for (const row of rows) {
    if (row.live) agentByPid.set(row.pid, row);
    if (row.sessionId) agentBySession.set(row.sessionId, row);
  }
  const owners = new Map(); // pid -> agent row whose process tree it is in
  for (const row of rows) {
    if (!row.live) continue;
    for (const pid of descendants(processes, row.pid)) owners.set(pid, row);
  }
  const ownerOf = (proc) => {
    // A Claude agent team's members run beside their lead, not under it.
    const parent = /--parent-session-id\s+(\S+)/.exec(proc.cmdline)?.[1];
    return owners.get(proc.pid) ?? (parent ? agentBySession.get(parent) : undefined) ?? null;
  };
  const treeRss = (pid) => [pid, ...descendants(processes, pid)].reduce((sum, p) => sum + (processes.get(p)?.rssMb ?? 0), 0);

  const live = rows.filter((row) => row.live).map((row) => ({ row, rssMb: treeRss(row.pid) }));
  const parkable = live.filter(({ row }) => mayPark(row)).sort((a, b) => b.rssMb - a.rssMb);
  const kept = live.filter(({ row }) => !mayPark(row));
  const agents = parkable.slice(0, MAX_AGENT_ROWS).map(({ row, rssMb }) => ({
    project: row.project,
    runId: row.runId,
    title: row.title,
    status: row.status,
    rssMb,
    idleMinutes: row.idleMinutes,
    lastInputMinutesAgo: row.lastInputMinutesAgo,
  }));

  const protectedPids = ancestors(processes, selfPid).add(selfPid);
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  const stoppable = [...processes.values()]
    .filter((proc) => !protectedPids.has(proc.pid) && !isInfrastructure(proc) && !agentByPid.has(proc.pid))
    .filter((proc) => uid === null || proc.uid === uid)
    .filter((proc) => proc.rssMb >= 40 && proc.ageMs >= STOP_IDLE_MINUTES * MINUTE)
    .filter((proc) => !isAgentCli(proc) || proc.cmdline.includes("--agent-id"))
    .map((proc) => ({ proc, owner: ownerOf(proc) }))
    .filter(({ owner }) => !owner || (owner.idleMinutes ?? 0) >= STOP_IDLE_MINUTES)
    .sort((a, b) => b.proc.rssMb - a.proc.rssMb);
  const leftovers = stoppable
    .slice(0, MAX_PROCESS_ROWS)
    .map(({ proc, owner }) => {
      return {
        pid: proc.pid,
        command: proc.cmdline.slice(0, 160) || proc.comm,
        cwd: proc.cwd,
        ageMinutes: Math.round(proc.ageMs / MINUTE),
        rssMb: proc.rssMb,
        agentCli: isAgentCli(proc) || undefined,
        owner: owner ? `${owner.project}/${owner.runId}` : null,
        ownerStatus: owner ? owner.status : null,
        ownerIdleMinutes: owner ? owner.idleMinutes : null,
      };
    });

  return {
    machine,
    agents,
    moreAgents: parkable.length - agents.length,
    keptAgents: { count: kept.length, rssMb: kept.reduce((sum, { rssMb }) => sum + rssMb, 0) },
    asleep: rows.filter((row) => !row.live && row.parked).length,
    processes: leftovers,
    moreProcesses: stoppable.length - leftovers.length,
    totals: {
      processes: processes.size,
      agentClis: [...processes.values()].filter(isAgentCli).length,
    },
  };
}

/**
 * What the model reads: only what it may act on, on one line. Claude shows a
 * long command result as a 2 KB preview, and the whole inventory of a machine
 * with 150 agents was 51 KB, so every run stopped there and freed nothing
 * until the machine ran out of memory (2026-12-24).
 */
export function inventoryForModel(inventory) {
  const agents = inventory.agents.filter((agent) => !agent.pinned && !agent.orchestrator && !agent.asks
    && agent.status !== "working" && agent.status !== "waiting" && agent.idleMinutes >= 30
    && !(agent.lastInputMinutesAgo < 60 && agent.lastInputMinutesAgo !== null));
  const processes = inventory.processes.filter((proc) => !proc.agentCli && proc.ageMinutes >= 60);
  return {
    machine: inventory.machine,
    agents: agents.slice(0, 40).map((agent) => ({ ...agent, title: agent.title.slice(0, 40) })),
    processes: processes.slice(0, 15).map((proc) => ({ ...proc, command: proc.command.slice(0, 120) })),
    totals: { ...inventory.totals, awake: inventory.agents.length, asleep: inventory.asleep, idleAgents: agents.length },
  };
}

// ---------------------------------------------------------------------------
// Acting: the guarded commands.
// ---------------------------------------------------------------------------

/** Why `pid` must not be stopped, or null when it may. */
export function stopRefusal(pid, { paths = cleanupPaths(), alive = pidAlive, now = Date.now(), selfPid = process.pid } = {}) {
  const processes = readProcesses(paths.procRoot);
  const proc = processes.get(pid);
  if (!proc) return "no such process";
  if (ancestors(processes, selfPid).has(pid) || pid === selfPid) return "that is the cleanup itself";
  if (isInfrastructure(proc)) return "that is part of the machine (supervisor, dashboard, tailscale)";
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  if (uid !== null && proc.uid !== uid) return "not our process";
  if (proc.ageMs < STOP_MIN_AGE_MS) return `it has only run for ${Math.round(proc.ageMs / MINUTE)} minutes`;
  const rows = readAgentRows({ ...paths, alive, now });
  if (rows.some((row) => row.live && row.pid === pid)) return "that is an agent: put it to sleep with park instead";
  for (const row of rows) {
    if (!row.live || !(row.pinned || row.active || row.status === "working" || row.status === "waiting")) continue;
    const parent = /--parent-session-id\s+(\S+)/.exec(proc.cmdline)?.[1];
    if (descendants(processes, row.pid).has(pid) || (parent && parent === row.sessionId)) {
      return `agent ${row.project}/${row.runId} ${row.pinned ? "is pinned" : "is still active"} and owns it`;
    }
  }
  return null;
}

export async function stopProcess(pid, reason, { paths = cleanupPaths(), log = appendAction, kill = process.kill.bind(process) } = {}) {
  const refusal = stopRefusal(pid, { paths });
  if (refusal) {
    return { ok: false, pid, refused: refusal };
  }
  const processes = readProcesses(paths.procRoot);
  const proc = processes.get(pid);
  const targets = [pid, ...descendants(processes, pid)];
  for (const target of targets) {
    try { kill(target, "SIGTERM"); } catch { /* already gone */ }
  }
  await new Promise((resolve) => setTimeout(resolve, 5000));
  for (const target of targets) {
    try { kill(target, 0); kill(target, "SIGKILL"); } catch { /* exited */ }
  }
  log(paths, { action: "stop", pid, command: proc.cmdline.slice(0, 200), rssMb: proc.rssMb, reason });
  return { ok: true, pid, stopped: targets.length, freedMb: targets.reduce((sum, p) => sum + (processes.get(p)?.rssMb ?? 0), 0) };
}

export async function parkAgent(project, runId, reason, { paths = cleanupPaths(), log = appendAction, waitMs = 15_000 } = {}) {
  if (!/^[A-Za-z0-9._-]+$/.test(project) || !/^[A-Za-z0-9._-]+$/.test(runId)) {
    return { ok: false, refused: "bad project or run id" };
  }
  const repoDir = path.join(paths.codeDir, project);
  if (!fs.existsSync(path.join(repoDir, ".rudder", "runs", runId, "run.json"))) {
    return { ok: false, refused: `no agent ${runId} in ${project}` };
  }
  const instruction = String(reason || "").trim().slice(0, 240) || "idle";
  const requestId = queueSteer(repoDir, { kind: "park", taskId: runId, instruction });
  const receipt = await waitSteerReceipt(repoDir, requestId, waitMs);
  if (receipt?.status === "delivered") {
    log(paths, { action: "park", project, runId, reason: instruction });
    return { ok: true, project, runId, asleep: true };
  }
  if (receipt?.status === "failed") {
    return { ok: false, project, runId, refused: receipt.error || "the dashboard refused" };
  }
  return { ok: false, project, runId, refused: "the dashboard did not answer (is it running?)" };
}

/** What the audit log says was done since `since` (ISO): {park, stop}. */
export function actionsSince(paths, since) {
  const counts = { park: 0, stop: 0 };
  for (const line of readText(path.join(paths.rudderHome, "cleanup", "actions.jsonl")).split("\n").slice(-500)) {
    try {
      const entry = JSON.parse(line);
      if (entry.ts >= since && entry.action in counts) counts[entry.action]++;
    } catch {
      // a torn line
    }
  }
  return counts;
}

/**
 * What the cleanup collected, for the app's machine panel: the last run, and
 * the last 7 days by kind from the audit log (removed items and freed bytes;
 * a warm entry counts its snapshots, a tool cache entry only frees bytes).
 */
export function cleanupSummary(paths, now = Date.now()) {
  const since = now - 7 * 24 * HOUR_MS;
  const week = {};
  for (const line of readText(path.join(paths.rudderHome, "cleanup", "actions.jsonl")).split("\n")) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof entry?.kind !== "string" || !(Date.parse(entry.ts) >= since)) continue;
    const row = (week[entry.kind] ??= { removed: 0, bytes: 0 });
    row.removed += Number.isInteger(entry.count) ? entry.count : 1;
    row.bytes += Number(entry.bytes) || 0;
  }
  const last = safe(() => JSON.parse(fs.readFileSync(path.join(paths.rudderHome, "cleanup", "last.json"), "utf8")));
  return {
    week,
    lastRun: last ? {
      trigger: last.trigger,
      startedAt: last.startedAt,
      finishedAt: last.finishedAt,
      exitCode: last.exitCode,
      gc: last.gc ?? null,
      kept: (last.scratch?.kept ?? []).map((entry) => ({ path: entry.path, reason: entry.reason })),
    } : null,
  };
}

function appendAction(paths, entry) {
  try {
    const dir = path.join(paths.rudderHome, "cleanup");
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, "actions.jsonl"), `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`);
  } catch {
    // the audit line is a nicety; the act already happened
  }
}

// ---------------------------------------------------------------------------
// Scratch. Each Cloud agent writes temporary files under its own
// <volume>/scratch/<run id> (RUDDER_SCRATCH, with TMPDIR inside it; set by
// native/src/signals.rs and src/home-scratch.ts). Agents also make task scratch
// by hand under <volume>/rudder-scratch/<task> (build target dirs, clones, jj
// workspaces) and rarely delete it: 100 of those held 48 GB on 2026-11-24.
// Fixed rules, no model, and nothing else on the volume is ever touched:
//   - a run's scratch, 24 hours after the run merged, completed or was
//     cancelled, or after its run.json is gone (deleted) and nothing in it
//     changed for 24 hours
//   - any scratch entry with nothing in it newer than 7 days
//   - a rudder-scratch entry with nothing in it newer than 3 days. A jj
//     workspace inside it is forgotten first, which keeps a commit holding
//     changes in the repo (`jj log` still shows it); one with edits jj has not
//     snapshotted keeps the whole entry.
//   - top-level <volume>/.tmp* directories with nothing newer than 24 hours
// Never one a live process still uses: the run's agent is alive, or some
// process has it as its working directory or names a path inside it in its
// environment or command line.
// ---------------------------------------------------------------------------

const HOUR_MS = 60 * MINUTE;
const TASK_SCRATCH_IDLE_MS = 3 * 24 * HOUR_MS;
const DEFAULT_WORKSPACE_MAX_AGE_MS = 24 * HOUR_MS;
const DEFAULT_ZOMBIE_STALE_MS = 2 * HOUR_MS;
// Never source: skipped when looking for a workspace or for unsaved edits.
const NOT_SOURCE = new Set([".jj", ".git", "target", "node_modules", "dist"]);
const FINISHED_RUN = new Set(["merged", "completed", "cancelled"]);
// A completed chat is waiting for its next message, and a closed one can be
// reopened for a day: the dashboard owns both and deletes them, workspace
// included, once nobody touched them (native/src/agent_life.rs). Removing
// their workspace here left listed chats that answered "its workspace is gone".
const REMOVABLE_WORKSPACE_STATUSES = new Set(["merged", "failed", "cancelled"]);
// Files Rudder itself rewrites in every workspace, finished or not.
const RUDDER_FILES = new Set(["RUDDER.md", "RUDDER_SHARED.md"]);
const RUN_ID_RE = /^[A-Za-z0-9._-]+$/;

/** run id -> { status, finishedAt, live } from every run.json under ~/code; null when ~/code is unreadable. */
export function readRunStates(codeDir, alive = pidAlive) {
  let projects;
  try {
    projects = fs.readdirSync(codeDir);
  } catch {
    return null;
  }
  const runs = new Map();
  for (const project of projects) {
    const runsDir = path.join(codeDir, project, ".rudder", "runs");
    let ids = [];
    try {
      ids = fs.readdirSync(runsDir);
    } catch {
      continue;
    }
    for (const runId of ids) {
      let record;
      try {
        record = JSON.parse(fs.readFileSync(path.join(runsDir, runId, "run.json"), "utf8"));
      } catch {
        continue;
      }
      if (!record || record.id !== runId) continue;
      const pids = [record.process?.pid, record.process?.backendPid, record.process?.controllerPid];
      const state = {
        status: String(record.status ?? ""),
        finishedAt: Math.max(toMillis(record.updatedAt) ?? 0, toMillis(record.process?.endedAt) ?? 0),
        live: pids.some((pid) => Number.isInteger(pid) && pid > 1 && alive(pid)),
      };
      // The same id in two projects: whichever may still need its scratch wins.
      const seen = runs.get(runId);
      const rank = (run) => (run.live ? 2 : FINISHED_RUN.has(run.status) ? 0 : 1);
      if (!seen || rank(state) > rank(seen) || (rank(state) === rank(seen) && state.finishedAt > seen.finishedAt)) {
        runs.set(runId, state);
      }
    }
  }
  return runs;
}

/** Top-level entries of `root` some live process uses: its cwd, or a path in its environment or command line. */
export function scratchInUse(procRoot, root) {
  const used = new Set();
  let names = [];
  try {
    names = fs.readdirSync(procRoot);
  } catch {
    return used;
  }
  const inside = `${root}${path.sep}`;
  const note = (file) => {
    if (file && file.startsWith(inside)) used.add(file.slice(inside.length).split(path.sep)[0]);
  };
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    // RUDDER_SCRATCH, TMPDIR, CARGO_TARGET_DIR, a script path, a --manifest-path.
    for (const file of ["environ", "cmdline"]) {
      const text = readText(path.join(procRoot, name, file));
      for (let at = text.indexOf(inside); at >= 0; at = text.indexOf(inside, at + 1)) {
        used.add(/^[^/\0:]*/.exec(text.slice(at + inside.length))[0]);
      }
    }
    try {
      note(fs.readlinkSync(path.join(procRoot, name, "cwd")));
    } catch {
      // gone, or not ours
    }
  }
  return used;
}

// Whether anything in the tree, the root included, changed after `cutoff`.
// Stops at the first such entry; symlinks are not followed.
function touchedSince(root, cutoff) {
  const stack = [root];
  while (stack.length) {
    const file = stack.pop();
    let stat;
    try {
      stat = fs.lstatSync(file);
    } catch {
      continue;
    }
    if (stat.mtimeMs > cutoff) return true;
    if (!stat.isDirectory()) continue;
    try {
      for (const name of fs.readdirSync(file)) stack.push(path.join(file, name));
    } catch {
      // unreadable: judged by what was readable
    }
  }
  return false;
}

// The size of a tree about to be deleted. Opens directories its owner cannot
// list or write on the way (overlay work dirs, read-only stores): rmSync fails
// on those with EACCES, and 20 such .tmp* dirs failed every hour for weeks.
function unlockAndMeasure(root) {
  let bytes = 0;
  const stack = [root];
  while (stack.length) {
    const file = stack.pop();
    let stat;
    try {
      stat = fs.lstatSync(file);
    } catch {
      continue;
    }
    bytes += stat.size;
    if (!stat.isDirectory()) continue;
    try {
      if ((stat.mode & 0o700) !== 0o700) fs.chmodSync(file, 0o700);
      for (const name of fs.readdirSync(file)) stack.push(path.join(file, name));
    } catch {
      // not ours to open: rmSync reports it
    }
  }
  return bytes;
}

function removeTree(dir) {
  const bytes = unlockAndMeasure(dir);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 2 });
  return bytes;
}

// Sweeps judge many folders and then delete for minutes while agents keep
// starting, so each folder is judged again right before it goes. Then one
// rename takes it from its name, and only the renamed folder is deleted: a
// sweep killed at any point leaves a folder whole or gone, never half deleted
// for a chat to open, and the next sweep deletes what is left of it.
const ASIDE = ".rudder-removing";

function setAside(dir) {
  removeTree(`${dir}${ASIDE}`); // From a killed sweep, when the folder was made again since.
  fs.renameSync(dir, `${dir}${ASIDE}`);
}

function runJj(cwd, args) {
  return execFileSync(jjProgram(), args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000, killSignal: "SIGKILL" });
}

/**
 * Save the files of the workspace at `dir` in jj and return the commit that
 * holds them, or null for a folder with no files. Never changes a file there.
 * Throws when anything jj should keep is not saved: forgetting and deleting the
 * workspace would lose it.
 */
function saveWorkspace(dir) {
  // `-R .`: without a .jj here jj would snapshot the project's own checkout.
  const jj = (...args) => {
    const done = spawnSync(jjProgram(), ["-R", ".", ...args], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000, killSignal: "SIGKILL" });
    if (done.error) throw done.error;
    return done;
  };
  const refusal = ({ stderr }) => new Error(stderr.split("\nHint:")[0].replace(/\s+/g, " ").trim());
  const repo = ownRepo(dir);
  if (repo) throw new Error(`${repo} is a repo of its own`);
  if (!fs.existsSync(path.join(dir, ".jj")) && !sourceFileNewerThan(dir, -Infinity)) return null;
  const missing = missingLayer(dir);
  if (missing) throw new Error(`its warm snapshot ${missing} is gone`);
  // Refused for a stale workspace. Not `jj workspace update-stale`: it takes
  // unsaved edits off the disk. jj also leaves out new files over its size
  // limit, and still exits 0.
  const snapshot = jj("util", "snapshot");
  if (snapshot.status !== 0 || snapshot.stderr.includes("Refused to snapshot")) throw refusal(snapshot);
  // In a workspace the repo has forgotten, a snapshot saves nothing and exits 0.
  const commit = jj("log", "--ignore-working-copy", "--no-graph", "-r", "@", "-T", "commit_id");
  if (commit.status !== 0) throw refusal(commit);
  return commit.stdout.trim();
}

/**
 * A Git or jj repo that lives inside the workspace at `dir` (outside build
 * output), or null. Its commits are nowhere else, and jj leaves out the files
 * around a nested one and still exits 0. That covers a filled-in submodule and
 * a nested `git worktree`.
 */
function ownRepo(dir) {
  if (isRealDir(path.join(dir, ".jj", "repo"))) return path.join(dir, ".jj");
  const upper = path.join(dir, ".jj", "working_copy", "upper");
  const roots = isRealDir(upper) ? [dir, upper] : [dir];
  const stack = [...roots];
  while (stack.length) {
    const at = stack.pop();
    const root = roots.includes(at);
    for (const entry of fs.readdirSync(at, { withFileTypes: true })) {
      const file = path.join(at, entry.name);
      if (root ? entry.name === ".git" && entry.isDirectory() : entry.name === ".git" || entry.name === ".jj") return file;
      if (entry.isDirectory() && !NOT_SOURCE.has(entry.name)) stack.push(file);
    }
  }
  return null;
}

/**
 * A layer under an overlay fork that no longer exists, or null (see lower_layers
 * in engine/src/jj_working_copy). Its .gitignore files go with it, so a
 * snapshot would record ignored files, secrets included.
 */
function missingLayer(dir) {
  const state = path.join(dir, ".jj", "working_copy");
  if (!fs.existsSync(path.join(state, "upper"))) return null;
  const lower = fs.readFileSync(path.join(state, "lower"), "utf8");
  if (!fs.existsSync(lower)) return lower;
  const stack = `${fs.realpathSync(lower)}.lowerdir`;
  const layers = fs.existsSync(stack) ? fs.readFileSync(stack, "utf8").split(/[:\n]/).filter(Boolean) : [];
  return layers.find((layer) => !fs.existsSync(layer)) ?? null;
}

/** jj workspaces (`.jj/repo` is a file naming the repo) at `dir` or up to two levels under it. */
function jjWorkspacesIn(dir, depth = 2) {
  try {
    if (fs.lstatSync(path.join(dir, ".jj", "repo")).isFile()) return [dir];
  } catch {
    // not a workspace
  }
  if (depth === 0) return [];
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((name) => !NOT_SOURCE.has(name) && isRealDir(path.join(dir, name)))
    .flatMap((name) => jjWorkspacesIn(path.join(dir, name), depth - 1));
}

// Whether a source file in the tree changed after `cutoff`. Files only: a build
// creating target/ bumps the directory above it.
function sourceFileNewerThan(root, cutoff) {
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (NOT_SOURCE.has(entry.name)) continue;
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(file);
      else if (fs.lstatSync(file).mtimeMs > cutoff) return true;
    }
  }
  return false;
}

/**
 * "unsaved" when files changed after jj's last snapshot of the workspace
 * (nothing is snapshotted here, the repo may be busy); otherwise "work" when
 * its working-copy commit holds changes and "empty" when it holds none;
 * "forgotten" when the repo no longer tracks it. Forgetting a workspace keeps
 * a commit holding changes in the repo, so only "unsaved" has anything to lose:
 * seven task dirs whose work had landed on main as rewritten commits were kept
 * for a month as "holds changes".
 */
function workspaceState(workspace, jj) {
  let out;
  try {
    out = jj(workspace, ["log", "--ignore-working-copy", "--no-graph", "-r", "@", "-T", 'if(empty, "empty", "work")']);
  } catch (error) {
    if (/doesn't have a working-copy commit/.test(`${error.stderr ?? ""}`)) return "forgotten";
    throw error;
  }
  const snapshotAt = fs.statSync(path.join(workspace, ".jj", "working_copy", "tree_state")).mtimeMs;
  if (sourceFileNewerThan(workspace, snapshotAt)) return "unsaved";
  return out.trim() === "empty" ? "empty" : "work";
}

/**
 * Whether anyone changed a file in a chat's workspace after `cutoff`: a file
 * outside build output, or an overlay fork's edit in .jj/working_copy/upper
 * (outside its own namespace a fork's directory holds only .jj). Directories,
 * jj's state (rewritten at every boot) and Rudder's generated files do not
 * count: they made every workspace look used, so none was ever removed.
 */
function editedSince(wsDir, cutoff) {
  const upper = path.join(wsDir, ".jj", "working_copy", "upper");
  const stack = [wsDir, upper];
  while (stack.length) {
    const dir = stack.pop();
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (NOT_SOURCE.has(entry.name)) continue;
      if ((dir === wsDir || dir === upper) && RUDDER_FILES.has(entry.name)) continue;
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(file);
      else if ((safe(() => fs.lstatSync(file).mtimeMs) ?? 0) > cutoff) return true;
    }
  }
  return false;
}

function isRealDir(file) {
  try {
    return fs.lstatSync(file).isDirectory();
  } catch {
    return false;
  }
}

/** Telemetry kind of a removed scratch entry: task scratch, or an agent's scratch and top-level temp dirs. */
function scratchKind(volume, file) {
  return file.startsWith(`${path.join(volume, "rudder-scratch")}${path.sep}`) ? "task_scratch" : "scratch";
}

/** Delete scratch by the rules above. Returns { removed: [{ path, reason, bytes }], kept: [{ path, reason }], failed, freedBytes }. */
export function sweepScratch({ paths = cleanupPaths(), alive = pidAlive, now = Date.now(), log = appendAction, jj = runJj, beforeChange = () => {} } = {}) {
  const volume = paths.volume ?? path.dirname(paths.codeDir);
  const scratchRoot = path.join(volume, "scratch");
  const taskRoot = path.join(volume, "rudder-scratch");
  const result = { removed: [], kept: [], failed: [], freedBytes: 0 };
  const candidates = []; // { file, reason, stillUnused, forget }, or { file, reason, leftover } once set aside

  const isLeftover = (file) => {
    if (!file.endsWith(ASIDE)) return false;
    candidates.push({ file: file.slice(0, -ASIDE.length), reason: "left by a cleanup that was stopped", leftover: true });
    return true;
  };

  // Why an agent's scratch may go, or null.
  const agentScratchReason = (name, file, runs, inUse) => {
    const run = runs?.get(name);
    if (inUse.has(name) || run?.live) return null;
    if (run && FINISHED_RUN.has(run.status) && run.finishedAt && now - run.finishedAt > 24 * HOUR_MS) return `run ${run.status} over 24 hours ago`;
    if (runs && !run && RUN_ID_RE.test(name) && !touchedSince(file, now - 24 * HOUR_MS)) return "run deleted, untouched for 24 hours";
    return touchedSince(file, now - 7 * 24 * HOUR_MS) ? null : "untouched for 7 days";
  };
  if (isRealDir(scratchRoot)) {
    const runs = readRunStates(paths.codeDir, alive);
    const inUse = scratchInUse(paths.procRoot, scratchRoot);
    for (const name of fs.readdirSync(scratchRoot)) {
      const file = path.join(scratchRoot, name);
      if (isLeftover(file)) continue;
      const reason = agentScratchReason(name, file, runs, inUse);
      if (!reason) continue;
      candidates.push({
        file,
        reason,
        // Processes last: listing a big folder takes a while.
        stillUnused: () => agentScratchReason(name, file, readRunStates(paths.codeDir, alive), new Set()) !== null
          && !scratchInUse(paths.procRoot, scratchRoot).has(name),
      });
    }
  }

  const jjStates = (file) => (isRealDir(file) ? jjWorkspacesIn(file).map((dir) => ({ dir, state: workspaceState(dir, jj) })) : []);
  if (isRealDir(taskRoot)) {
    const taskInUse = scratchInUse(paths.procRoot, taskRoot);
    for (const name of fs.readdirSync(taskRoot)) {
      const file = path.join(taskRoot, name);
      if (isLeftover(file)) continue;
      if (taskInUse.has(name) || touchedSince(file, now - TASK_SCRATCH_IDLE_MS)) continue;
      try {
        let workspaces = jjStates(file);
        const unsaved = workspaces.find((workspace) => workspace.state === "unsaved");
        if (unsaved) {
          result.kept.push({ path: file, reason: `jj workspace ${path.relative(taskRoot, unsaved.dir)} has edits jj has not snapshotted` });
        } else {
          const work = workspaces.some((workspace) => workspace.state === "work");
          candidates.push({
            file,
            reason: work ? "task scratch untouched for 3 days; its jj changes stay in the repo" : "task scratch untouched for 3 days",
            stillUnused: () => {
              if (touchedSince(file, now - TASK_SCRATCH_IDLE_MS)) return false;
              workspaces = jjStates(file);
              return !workspaces.some((workspace) => workspace.state === "unsaved")
                && !scratchInUse(paths.procRoot, taskRoot).has(name);
            },
            forget: () => {
              for (const { dir, state } of workspaces) if (state !== "forgotten") jj(dir, ["workspace", "forget", "--ignore-working-copy"]);
            },
          });
        }
      } catch (error) {
        result.failed.push({ path: file, error: error.message });
      }
    }
  }
  let topLevel = [];
  try {
    topLevel = fs.readdirSync(volume);
  } catch {
    // no volume, nothing to do
  }
  for (const name of topLevel) {
    const file = path.join(volume, name);
    if (!name.startsWith(".tmp") || !isRealDir(file) || isLeftover(file)) continue;
    const stillUnused = () => !touchedSince(file, now - 24 * HOUR_MS);
    if (stillUnused()) {
      candidates.push({ file, reason: "temp dir untouched for 24 hours", stillUnused });
    }
  }
  for (const { file, reason, leftover = false, stillUnused, forget = () => {} } of candidates) {
    let bytes;
    try {
      beforeChange();
      if (!leftover) {
        if (!stillUnused()) continue;
        forget();
        setAside(file);
      }
      bytes = removeTree(`${file}${ASIDE}`);
    } catch (error) {
      result.failed.push({ path: file, error: error.message });
      continue;
    }
    result.removed.push({ path: file, reason, bytes });
    result.freedBytes += bytes;
    log(paths, { action: "scratch", kind: scratchKind(volume, file), path: file, reason, bytes });
  }
  return result;
}

// ---------------------------------------------------------------------------
// Stale workspace GC and zombie run reaping: fixed deterministic hourly rules.
// ---------------------------------------------------------------------------

function readProjectRuns(projectDir, alive) {
  const byId = new Map();
  const byWsPath = new Map();
  const byWsName = new Map();
  const unreadableIds = new Set();
  // Records of listed chats, then of closed ones: a closed chat's record waits
  // in .rudder/closed/<id>/ for a day in case it is reopened (status "closed").
  const read = (recordsDir, closed) => {
    let ids;
    try {
      ids = fs.readdirSync(recordsDir);
    } catch (error) {
      return error?.code === "ENOENT" || error?.code === "ENOTDIR";
    }
    for (const runId of ids) {
      const runFile = path.join(recordsDir, runId, "run.json");
      if (!fs.existsSync(runFile)) continue;
      let record;
      try {
        record = JSON.parse(fs.readFileSync(runFile, "utf8"));
      } catch {
        unreadableIds.add(runId);
        continue;
      }
      if (!record || typeof record !== "object") {
        unreadableIds.add(runId);
        continue;
      }
      const id = typeof record.id === "string" && record.id ? record.id : runId;
      const pids = [record.process?.pid, record.process?.backendPid, record.process?.controllerPid]
        .filter((pid) => Number.isInteger(pid) && pid > 1);
      const wsPath = typeof record.workspace?.path === "string" && record.workspace.path.trim()
        ? record.workspace.path.trim()
        : null;
      const wsName = typeof record.workspace?.workspaceName === "string" && record.workspace.workspaceName.trim()
        ? record.workspace.workspaceName.trim()
        : null;
      const entry = {
        id,
        status: closed ? "closed" : String(record.status ?? ""),
        live: pids.some((pid) => alive(pid)),
        workspacePath: wsPath,
        workspaceName: wsName,
      };
      byId.set(id, entry);
      if (runId !== id) byId.set(runId, entry);
      if (wsPath) {
        byWsPath.set(path.resolve(wsPath), entry);
        const real = safe(() => fs.realpathSync(wsPath));
        if (real) byWsPath.set(real, entry);
      }
      if (wsName) {
        byWsName.set(wsName, entry);
      }
    }
    return true;
  };
  const runsReadable = read(path.join(projectDir, ".rudder", "runs"), false)
    && read(path.join(projectDir, ".rudder", "closed"), true);
  return { byId, byWsPath, byWsName, unreadableIds, runsReadable };
}

/**
 * Remove stale workspaces under `<codeDir>/<project>/.rudder-workspaces/*\/*`
 * whose run in `.rudder/runs/<id>/run.json` is missing, merged, failed, or
 * cancelled, with the fork files next to each. Never removes a workspace of a
 * chat the dashboard lists or can reopen (running, paused, completed, closed),
 * of a live run, used by a process, or with a file edited within `maxAgeMs`
 * (editedSince). Saves its files in jj first (saveWorkspace) and logs the commit
 * (`jj show <commit>`), and keeps the workspace when that fails. Then runs `jj workspace
 * forget <name>` best-effort and removes the directory.
 */
export function sweepStaleWorkspaces(paths = cleanupPaths(), opts = {}) {
  if (!paths || typeof paths.codeDir !== "string" || !paths.codeDir.trim()) {
    throw new Error("sweepStaleWorkspaces requires paths.codeDir");
  }
  const {
    maxAgeMs = DEFAULT_WORKSPACE_MAX_AGE_MS,
    now = Date.now(),
    alive = pidAlive,
    jj = runJj,
    save = saveWorkspace,
    log = appendAction,
    beforeChange = () => {},
  } = opts;
  if (!Number.isFinite(maxAgeMs) || maxAgeMs < 0) {
    throw new Error(`sweepStaleWorkspaces maxAgeMs must be a non-negative finite number, got ${maxAgeMs}`);
  }
  if (!Number.isFinite(now)) {
    throw new Error(`sweepStaleWorkspaces now must be a finite number, got ${now}`);
  }

  // freed: bytes by kind, "workspace" (with its fork files) and "fork" (fork files alone).
  const result = { removed: [], skipped: 0, errors: [], freed: { workspace: 0, fork: 0 } };
  let projects;
  try {
    projects = fs.readdirSync(paths.codeDir);
  } catch {
    return result;
  }

  const cutoff = now - maxAgeMs;
  for (const project of projects) {
    const projectDir = path.join(paths.codeDir, project);
    const wsRoot = path.join(projectDir, ".rudder-workspaces");
    if (!isRealDir(wsRoot)) continue;

    const projectRuns = readProjectRuns(projectDir, alive);
    if (!projectRuns.runsReadable) continue;
    const runOf = (runs, entry, resolvedWs, realWs) => runs.byWsPath.get(resolvedWs)
      ?? (realWs ? runs.byWsPath.get(realWs) : undefined)
      ?? runs.byId.get(entry)
      ?? runs.byWsName.get(entry)
      ?? runs.byWsName.get(`rudder-${entry}`)
      ?? null;
    const mayRemove = (runs, inUse, entry, run) => runs.runsReadable
      && !inUse.has(entry) && !inUse.has(`${entry}.fork`) && !runs.unreadableIds.has(entry)
      && (!run || (!run.live && REMOVABLE_WORKSPACE_STATUSES.has(run.status)));

    let groups;
    try {
      groups = fs.readdirSync(wsRoot);
    } catch {
      continue;
    }

    for (const group of groups) {
      const groupDir = path.join(wsRoot, group);
      if (!isRealDir(groupDir)) continue;
      // A checkout sitting directly under .rudder-workspaces is not a group dir.
      if (fs.existsSync(path.join(groupDir, ".jj")) || fs.existsSync(path.join(groupDir, ".git"))) {
        continue;
      }

      let entries;
      try {
        entries = fs.readdirSync(groupDir);
      } catch {
        continue;
      }

      const readInUse = () => (paths.procRoot ? scratchInUse(paths.procRoot, groupDir) : new Set());
      const inUse = readInUse();
      for (const name of entries) {
        const leftover = name.endsWith(ASIDE);
        const entry = leftover ? name.slice(0, -ASIDE.length) : name;
        const wsDir = path.join(groupDir, entry);
        // .warm is the project's warm snapshots: pruneWarmPools. Deleting it
        // here (34 times) made the next chat in a quiet project start cold.
        if (name.startsWith(".") || !isRealDir(path.join(groupDir, name))) continue;

        // An overlay fork's <workspace>.fork holds its enter script and names
        // the warm snapshot it mounts. It goes with its workspace, or once that
        // is gone: removed alone (100 times) it broke a chat that still had
        // its workspace, and let pruning delete the snapshot under it.
        if (entry.endsWith(".fork")) {
          const forkUnused = (readUsed) => !isRealDir(wsDir.slice(0, -".fork".length)) && !touchedSince(wsDir, cutoff) && !readUsed().has(entry);
          if (!leftover && !forkUnused(() => inUse)) continue;
          try {
            beforeChange();
            if (!leftover) {
              if (!forkUnused(readInUse)) continue;
              setAside(wsDir);
            }
            const bytes = removeTree(`${wsDir}${ASIDE}`);
            result.removed.push(wsDir);
            result.freed.fork += bytes;
            log(paths, { action: "workspace", kind: "fork", project, path: wsDir, reason: "fork files of a removed workspace", bytes });
          } catch (error) {
            result.errors.push(`${wsDir}: ${error.message}`);
          }
          continue;
        }

        const resolvedWs = path.resolve(wsDir);
        const realWs = safe(() => fs.realpathSync(wsDir));
        const run = runOf(projectRuns, entry, resolvedWs, realWs);
        if (!leftover && (!mayRemove(projectRuns, inUse, entry, run) || editedSince(wsDir, cutoff))) {
          result.skipped += 1;
          continue;
        }

        const workspaceName = run?.workspaceName
          || (entry.startsWith("rudder-") ? entry : `rudder-${entry}`);
        try {
          const forkDir = `${wsDir}.fork`;
          const stillUnused = () => {
            if (editedSince(wsDir, cutoff)) return false;
            const runs = readProjectRuns(projectDir, alive);
            return mayRemove(runs, readInUse(), entry, runOf(runs, entry, resolvedWs, realWs));
          };
          let commit;
          let withFork = false; // A leftover's fork files are judged on their own, above.
          beforeChange();
          if (!leftover) {
            // Judged again after the save: an agent may have started meanwhile.
            if (stillUnused()) {
              try {
                commit = save(wsDir);
              } catch (error) {
                throw new Error(`kept, its files could not be saved in jj: ${error.message}`);
              }
            }
            if (commit === undefined || !stillUnused()) {
              result.skipped += 1;
              continue;
            }
            withFork = isRealDir(forkDir);
            setAside(wsDir);
            if (withFork) setAside(forkDir);
          }
          if (workspaceName && workspaceName !== "default" && !fs.existsSync(wsDir)) {
            try {
              jj(projectDir, ["--ignore-working-copy", "workspace", "forget", workspaceName]);
            } catch {
              // Best-effort: workspace may already be forgotten or not a jj workspace.
            }
          }
          const bytes = removeTree(`${wsDir}${ASIDE}`) + (withFork ? removeTree(`${forkDir}${ASIDE}`) : 0);
          result.removed.push(wsDir);
          result.freed.workspace += bytes;
          log(paths, {
            action: "workspace",
            kind: "workspace",
            project,
            path: wsDir,
            workspaceName,
            commit,
            runId: run?.id ?? entry,
            reason: run ? `run ${run.status}, stale workspace` : "run missing, stale workspace",
            bytes,
          });
        } catch (error) {
          result.errors.push(`${wsDir}: ${error.message}`);
        }
      }
    }
  }
  return result;
}

function hasPendingAsk(record, runId, paths, alive) {
  if (!RUN_ID_RE.test(runId)) return false;
  if (paths.rudderHome) {
    const asksDir = path.join(paths.rudderHome, "signals", `${runId}.asks`);
    if (alive === pidAlive) {
      if (readAsks(asksDir).length > 0) return true;
    } else {
      let names = [];
      try {
        names = fs.readdirSync(asksDir);
      } catch {
        names = [];
      }
      for (const name of names) {
        const id = name.endsWith(".json") && !name.endsWith(".answer.json") ? name.slice(0, -5) : null;
        if (!id || !isAskId(id) || fs.existsSync(path.join(asksDir, `${id}.answer.json`))) {
          continue;
        }
        try {
          const request = JSON.parse(fs.readFileSync(path.join(asksDir, name), "utf8"));
          if (Number.isInteger(request?.pid) && alive(request.pid)) return true;
        } catch {
          // unreadable ask file
        }
      }
    }
  }
  if (record.backend === "codex" && paths.home) {
    if (codexAsks(record, transcriptFile(record, paths.home), { isAlive: alive }).length > 0) {
      return true;
    }
  }
  return false;
}

/**
 * Find `.rudder/runs/<id>/run.json` entries marked `status: "running"` whose
 * PID is dead, whose run file and transcript have not updated for `staleMs`,
 * and that have no active pending ask. Atomically marks them `status: "orphaned"`
 * with `orphanedReason: "stale_dead_pid"`.
 */
export function reapZombieRuns(paths = cleanupPaths(), opts = {}) {
  if (!paths || typeof paths.codeDir !== "string" || !paths.codeDir.trim()) {
    throw new Error("reapZombieRuns requires paths.codeDir");
  }
  const {
    staleMs = DEFAULT_ZOMBIE_STALE_MS,
    now = Date.now(),
    alive = pidAlive,
    log = appendAction,
    beforeChange = () => {},
  } = opts;
  if (!Number.isFinite(staleMs) || staleMs < 0) {
    throw new Error(`reapZombieRuns staleMs must be a non-negative finite number, got ${staleMs}`);
  }
  if (!Number.isFinite(now)) {
    throw new Error(`reapZombieRuns now must be a finite number, got ${now}`);
  }

  const reaped = [];
  let projects;
  try {
    projects = fs.readdirSync(paths.codeDir);
  } catch {
    return { reaped };
  }

  for (const project of projects) {
    const runsDir = path.join(paths.codeDir, project, ".rudder", "runs");
    let ids;
    try {
      ids = fs.readdirSync(runsDir);
    } catch {
      continue;
    }
    for (const runId of ids) {
      const runFile = path.join(runsDir, runId, "run.json");
      let stat;
      let record;
      try {
        stat = fs.statSync(runFile);
        record = JSON.parse(fs.readFileSync(runFile, "utf8"));
      } catch {
        continue;
      }
      if (!record || typeof record !== "object" || record.id !== runId) continue;
      if (record.status !== "running") continue;

      const pids = [record.process?.pid, record.process?.backendPid, record.process?.controllerPid]
        .filter((pid) => Number.isInteger(pid) && pid > 1);
      if (pids.some((pid) => alive(pid))) continue;

      let transcriptAt = null;
      if (paths.home) {
        try {
          if (record.backend === "opencode") {
            transcriptAt = opencodeUpdatedAt(paths.home, record.session?.nativeSessionId);
          } else {
            const file = transcriptFile(record, paths.home);
            if (file) transcriptAt = fs.statSync(file).mtimeMs;
          }
        } catch {
          // no transcript yet
        }
      }

      const lastUpdatedAt = Math.max(stat.mtimeMs, transcriptAt ?? 0, toMillis(record.updatedAt) ?? 0);
      if (now - lastUpdatedAt < staleMs) continue;

      if (hasPendingAsk(record, runId, paths, alive)) continue;

      // Its dashboard may have written the record, or started the agent, since.
      beforeChange();
      const current = safe(() => fs.statSync(runFile));
      if (current?.ino !== stat.ino || current.mtimeMs !== stat.mtimeMs || current.size !== stat.size) continue;

      const updated = {
        ...record,
        status: "orphaned",
        orphanedReason: "stale_dead_pid",
        updatedAt: new Date(now).toISOString(),
      };
      const mode = (stat.mode & 0o777) || 0o600;
      writeFileAtomic(runFile, `${JSON.stringify(updated, null, 2)}\n`, mode);
      reaped.push({ project, runId });
      log(paths, { action: "reap", project, runId, reason: "stale_dead_pid" });
    }
  }
  return { reaped };
}

// ---------------------------------------------------------------------------
// The job: a small model, once an hour or when memory is short.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Warm snapshots and tailnet links.
// ---------------------------------------------------------------------------

function readyMarkers(repoRoot) {
  let count = 0;
  for (const group of safe(() => fs.readdirSync(path.join(repoRoot, ".rudder-workspaces"))) ?? []) {
    const names = safe(() => fs.readdirSync(path.join(repoRoot, ".rudder-workspaces", group, ".warm"))) ?? [];
    count += names.filter((name) => name.endsWith(".ready")).length;
  }
  return count;
}

/**
 * Prune every project's warm snapshots with `warm`, Rudder's
 * dist/warm-snapshot.js, after the workspace sweep: a removed fork no longer
 * holds the snapshot it mounted. A warm build prunes too, but a project whose
 * builder stopped kept every old snapshot (15 GB in one project on 2026-12-19).
 * Returns { removed: <snapshots>, failed: [{ project, error }] }.
 */
export async function pruneWarmPools({ paths, warm, log = appendAction }) {
  const result = { removed: 0, failed: [] };
  for (const project of safe(() => fs.readdirSync(paths.codeDir)) ?? []) {
    const repoRoot = path.join(paths.codeDir, project);
    if (!isRealDir(path.join(repoRoot, ".rudder-workspaces"))) continue;
    const before = readyMarkers(repoRoot);
    try {
      await warm.pruneWarmSnapshots(repoRoot);
    } catch (error) {
      result.failed.push({ project, error: error.message });
      continue;
    }
    const removed = Math.max(0, before - readyMarkers(repoRoot));
    if (removed > 0) log(paths, { action: "warm", kind: "warm_snapshot", project, count: removed, reason: "no fork mounts it" });
    result.removed += removed;
  }
  return result;
}

// Agents publish a server on the tailnet with `tailnet-link PORT` (tailscale
// serve) and seldom turn it off: 44 of 62 links on the home led nowhere on
// 2026-12-19. A link whose local server has not listened for a day is turned
// off, and `tailnet-link PORT` brings it back. Links Rudder's preview publisher
// owns are its own to remove (tailscale-previews.mjs), and a link with any
// handler that is not a proxy to this machine is never judged.
const DEAD_LINK_MS = 24 * HOUR_MS;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** TCP ports something on this machine listens on, from <procRoot>/net/tcp and tcp6. */
export function listeningPorts(procRoot) {
  const ports = new Set();
  for (const name of ["tcp", "tcp6"]) {
    for (const line of fs.readFileSync(path.join(procRoot, "net", name), "utf8").split("\n").slice(1)) {
      const [, local, , state] = line.trim().split(/\s+/);
      if (state === "0A" && local) ports.add(Number.parseInt(local.slice(local.lastIndexOf(":") + 1), 16));
    }
  }
  return ports;
}

function loopbackPort(proxy) {
  const url = safe(() => new URL(proxy));
  return url && LOOPBACK_HOSTS.has(url.hostname) && url.port ? Number(url.port) : null;
}

/**
 * Turn off tailnet links with nothing listening behind them for a day.
 * `tailnet(args)` runs the tailscale CLI ({ code, stdout, stderr });
 * `ownedPorts` are the preview publisher's. When each dead link was first seen
 * is kept in <rudderHome>/cleanup/dead-links.json.
 * Returns { removed: [port], failed: [{ port, error }] }.
 */
export async function sweepDeadLinks({ paths, tailnet, ownedPorts, now = Date.now(), log = appendAction }) {
  const status = await tailnet(["serve", "status", "--json"]);
  if (status.code !== 0) throw new Error(`tailscale serve status: ${status.stderr.trim() || `exit ${status.code}`}`);
  const config = status.stdout.trim() ? JSON.parse(status.stdout) : {};
  const listening = listeningPorts(paths.procRoot);
  const owned = new Set(ownedPorts);
  const stateFile = path.join(paths.rudderHome, "cleanup", "dead-links.json");
  const deadSince = JSON.parse(readText(stateFile, "{}"));
  const stillDead = {};
  const result = { removed: [], failed: [] };
  for (const [site, web] of Object.entries(config.Web ?? {})) {
    const port = Number(site.slice(site.lastIndexOf(":") + 1));
    const kind = config.TCP?.[port]?.HTTPS ? "https" : config.TCP?.[port]?.HTTP ? "http" : null;
    const targets = Object.values(web?.Handlers ?? {}).map((handler) => loopbackPort(handler?.Proxy));
    if (!kind || owned.has(port) || !targets.length || targets.some((target) => target === null || listening.has(target))) continue;
    const since = deadSince[port] ?? now;
    if (now - since < DEAD_LINK_MS) {
      stillDead[port] = since;
      continue;
    }
    const off = await tailnet(["serve", `--${kind}=${port}`, "off"]);
    if (off.code === 0) {
      result.removed.push(port);
      log(paths, { action: "link", kind: "link", port, reason: "nothing listened behind it for a day" });
    } else {
      result.failed.push({ port, error: off.stderr.trim() || `exit ${off.code}` });
      stillDead[port] = since;
    }
  }
  writeFileAtomic(stateFile, JSON.stringify(stillDead));
  return result;
}

export function cleanupPrompt({ cli = CLI_PATH, trigger = "hourly" } = {}) {
  const run = `node ${cli}`;
  return `You are the cleanup job on a Rudder cloud machine: one Linux VM, no swap, that runs every project's coding agents for one person. When its memory runs out it thrashes and every terminal attached to it drops. Your job is to give memory back from things nobody is using, and nothing else.${trigger === "memory" ? " You were started early because memory is short right now." : ""}

Your only tool is this command. Call it exactly like this, one command per call, no pipes or other commands:
  ${run} inventory                          idle agents, largest first, and old processes (JSON)
  ${run} park <project> <runId> "<reason>"   put an idle agent to sleep
  ${run} stop <pid> "<reason>"               stop a leftover process

The inventory lists only what the rules below may let you act on, largest memory first: agents idle at least 30 minutes that are not pinned, working, waiting or recently messaged, and processes at least 120 minutes old with no owner or an idle one. keptAgents counts the live agents that must stay. When moreAgents or moreProcesses is above 0, run inventory again after acting to see the next ones.

Putting an agent to sleep ends its process but keeps its conversation and workspace; one message from the person wakes it. It is cheap to undo but it does close a chat someone may come back to, so:
- Put to sleep an agent idle (idleMinutes) for at least 180 minutes.
- When memory is short (memAvailableMb under a quarter of memTotalMb, or memoryPressure above 10), also put to sleep agents idle for at least 30 minutes, largest rssMb first, until about a third of memory is free.
- Never a pinned agent, an agent whose status is working or waiting, that has asks, or that got a message (lastInputMinutesAgo) in the last 60 minutes.
- The dashboard refuses anything that may still be working. If it refuses, accept that and move on.

Stop a process only when it is a leftover: not an agent (agentCli), its owner is null or idle (ownerIdleMinutes) for at least 120 minutes, it has run for at least 120 minutes, and it is the kind of thing an agent starts and forgets: a dev server, a file watcher, a test runner, a build that is not finishing, a headless browser, a member of an agent team (a claude process with --agent-id) whose lead agent is asleep or gone. When unsure, leave it.

Reasons are shown to the person on the agent's card, so write them for a person: "idle 5 hours", "idle 40 minutes while memory was short".

Do not read files, run any other command, or work around a refusal. Start with inventory. It lists at most 40 idle agents (totals.idleAgents counts them all): when more are left and memory is still short, run it again for the next ones. End by running inventory again, then reply with a short plain report: what you put to sleep or stopped and why, available memory before and after, and anything that looked wrong that you left alone. If there was nothing to do, say so in one line.`;
}

/**
 * Schedule the job: the first run some minutes after boot (after the boot
 * reopen has settled), then every `intervalMs`, plus an early run when memory
 * is short (at most every `pressureCooldownMs`). `RUDDER_HOME_CLEANUP=0` turns
 * it off. One run at a time. The hourly sweeps run in cleanup-sweep.mjs, which
 * prunes the shared tool cache at `toolCacheRoot` and the warm snapshots with
 * the modules in `dist`, Rudder's dist/. `tailnet(args)` runs the tailscale CLI
 * and `ownedLinks()` lists the preview publisher's ports (sweepDeadLinks).
 * Both run alongside the model; `idle()` resolves when they are done and,
 * once the model has finished, when the run's telemetry and last.json are.
 */
export function createCleanupJob({
  env = process.env,
  log = () => {},
  spawnImpl = spawn,
  model = (env.RUDDER_HOME_CLEANUP_MODEL || "claude-sonnet-5-5").trim(),
  intervalMs = Number(env.RUDDER_HOME_CLEANUP_MS) || 60 * MINUTE,
  firstRunMs = 10 * MINUTE,
  pressureCheckMs = MINUTE,
  pressureCooldownMs = 15 * MINUTE,
  timeoutMs = 10 * MINUTE,
  paths = cleanupPaths(env),
  onRun = () => {},
  toolCacheRoot,
  dist,
  tailnet,
  ownedLinks,
} = {}) {
  if (!toolCacheRoot || !dist) {
    throw new Error("createCleanupJob needs toolCacheRoot (the shared tool cache) and dist (Rudder's dist/)");
  }
  if (typeof tailnet !== "function" || typeof ownedLinks !== "function") {
    throw new Error("createCleanupJob needs tailnet (runs the tailscale CLI) and ownedLinks (the preview publisher's ports)");
  }
  let running = false;
  let lastRunAt = 0;
  let background = Promise.resolve();
  const timers = [];
  const volume = paths.volume ?? path.dirname(paths.codeDir);

  function runNow(trigger) {
    if (running) return false;
    running = true;
    lastRunAt = Date.now();
    const startedAt = new Date().toISOString();
    const before = safe(() => readMachine(paths.procRoot));
    log(`cleanup: starting (${trigger}; ${before?.memAvailableMb ?? "?"} of ${before?.memTotalMb ?? "?"} MB free)`);
    // Disk, not memory: hourly only, so a memory-short run adds no IO. `gc`
    // counts what each sweep removed and freed by kind, and what failed, for
    // telemetry and last.json.
    const hourly = trigger === "hourly";
    const gc = { removed: {}, freed: {}, errors: {} };
    const add = (bucket, kind, amount) => {
      if (amount > 0) gc[bucket][kind] = (gc[bucket][kind] ?? 0) + amount;
    };
    let zombies = null;
    let scratch = null;
    let workspaces = null;
    let toolCacheFreedBytes = 0;
    let warmPools = null;
    let links = null;
    const swept = {
      zombie(value) {
        zombies = value;
        if (zombies.reaped.length) log(`cleanup: reaped ${zombies.reaped.length} zombie run(s)`);
      },
      scratch(value) {
        scratch = value;
        for (const entry of scratch.removed) {
          add("removed", scratchKind(volume, entry.path), 1);
          add("freed", scratchKind(volume, entry.path), entry.bytes);
        }
        for (const entry of scratch.failed) add("errors", scratchKind(volume, entry.path), 1);
        if (scratch.removed.length || scratch.failed.length) {
          log(`cleanup: scratch freed ${scratch.freedBytes} bytes (${scratch.removed.length} removed${scratch.failed.length ? `, ${scratch.failed.length} failed` : ""})`);
        }
      },
      workspace(value) {
        workspaces = value;
        for (const dir of workspaces.removed) add("removed", dir.endsWith(".fork") ? "fork" : "workspace", 1);
        for (const [kind, bytes] of Object.entries(workspaces.freed)) add("freed", kind, bytes);
        add("errors", "workspace", workspaces.errors.length);
        if (workspaces.removed.length || workspaces.errors.length) {
          log(`cleanup: workspaces removed ${workspaces.removed.length}${workspaces.errors.length ? ` (${workspaces.errors.length} errors)` : ""}`);
        }
        for (const error of workspaces.errors) log(`cleanup: workspace ${error}`);
      },
      tool_cache(value) {
        toolCacheFreedBytes = value;
        add("freed", "tool_cache", toolCacheFreedBytes);
        if (toolCacheFreedBytes > 0) {
          appendAction(paths, { action: "tool_cache", kind: "tool_cache", count: 0, bytes: toolCacheFreedBytes, reason: "over its size limit" });
          log(`cleanup: tool cache freed ${toolCacheFreedBytes} bytes`);
        }
      },
      warm_snapshot(value) {
        warmPools = value;
        add("removed", "warm_snapshot", warmPools.removed);
        add("errors", "warm_snapshot", warmPools.failed.length);
        if (warmPools.removed || warmPools.failed.length) {
          const failed = warmPools.failed.map((entry) => `${entry.project}: ${entry.error}`).join("; ");
          log(`cleanup: warm snapshots removed ${warmPools.removed}${failed ? ` (failed: ${failed})` : ""}`);
        }
      },
    };
    const waiting = new Set(Object.keys(swept));
    const failed = (kind, message) => {
      waiting.delete(kind);
      add("errors", kind, 1);
      log(`cleanup: ${kind} sweep failed: ${message}`);
    };
    let pending = Promise.resolve();
    if (hourly) {
      pending = Promise.all([
        runInBackground("cleanup-sweep.mjs", { paths, dist, toolCacheRoot }, ({ kind, value, error }) => {
          if (error !== undefined) return failed(kind, error);
          waiting.delete(kind);
          swept[kind](value);
        }).catch((error) => {
          for (const kind of waiting) failed(kind, error.message);
        }),
        Promise.resolve().then(() => sweepDeadLinks({ paths, tailnet, ownedPorts: ownedLinks() })).then((off) => {
          links = off;
          add("removed", "link", off.removed.length);
          add("errors", "link", off.failed.length);
          if (off.removed.length || off.failed.length) {
            const broken = off.failed.map((entry) => `${entry.port}: ${entry.error}`).join("; ");
            log(`cleanup: tailnet links turned off ${off.removed.length}${off.removed.length ? ` (${off.removed.join(", ")})` : ""}${broken ? `, failed: ${broken}` : ""}`);
          }
        }, (error) => {
          add("errors", "link", 1);
          log(`cleanup: tailnet links: ${error.message}`);
        }),
      ]);
      background = pending;
    }
    const args = [
      "-p", cleanupPrompt({ trigger }),
      "--model", model,
      // None of the person's hooks, plugins or MCP servers: this is the machine
      // tidying itself, not an agent of theirs.
      "--setting-sources", "",
      "--strict-mcp-config",
      "--disable-slash-commands",
      "--no-session-persistence",
      "--tools", "Bash",
      "--allowedTools", `Bash(node ${CLI_PATH} *)`,
      "--max-turns", "80",
    ];
    const workDir = path.join(paths.rudderHome, "cleanup");
    try { fs.mkdirSync(workDir, { recursive: true }); } catch { /* spawn reports it */ }
    let child;
    try {
      child = spawnImpl("claude", args, { cwd: workDir, env: { ...env, CLAUDE_CODE_NO_FLICKER: "0" }, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      running = false;
      log(`cleanup: could not start claude: ${error.message}`);
      return false;
    }
    let out = "";
    let err = "";
    child.stdout?.on("data", (chunk) => { out = (out + chunk).slice(-20_000); });
    child.stderr?.on("data", (chunk) => { err = (err + chunk).slice(-4_000); });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill("SIGKILL"); } catch { /* gone */ }
    }, timeoutMs);
    timer.unref?.();
    const finish = (code) => {
      clearTimeout(timer);
      running = false;
      const outcome = timedOut ? "timeout" : code === 0 ? "ok" : "failed";
      const after = safe(() => readMachine(paths.procRoot));
      const report = out.trim() || err.trim() || `claude exited ${code}`;
      for (const line of report.split("\n").slice(0, 40)) {
        if (line.trim()) log(`cleanup: ${line}`);
      }
      log(`cleanup: done (exit ${code}; ${after?.memAvailableMb ?? "?"} MB free)`);
      const finishedAt = new Date().toISOString();
      // Telemetry and last.json wait for the warm prune and the link sweep.
      background = pending.then(() => {
        safe(() => onRun({ trigger, outcome, actions: actionsSince(paths, startedAt), gc }));
        safe(() => fs.writeFileSync(path.join(workDir, "last.json"), JSON.stringify({
          trigger, model, startedAt, finishedAt, exitCode: code,
          memAvailableMbBefore: before?.memAvailableMb ?? null, memAvailableMbAfter: after?.memAvailableMb ?? null,
          gc,
          scratch: scratch ? { freedBytes: scratch.freedBytes, removed: scratch.removed, kept: scratch.kept, failed: scratch.failed } : null,
          zombies: zombies ? { reaped: zombies.reaped } : null,
          workspaces: workspaces ? { removed: workspaces.removed, skipped: workspaces.skipped, errors: workspaces.errors, freed: workspaces.freed } : null,
          toolCacheFreedBytes,
          warmSnapshots: warmPools,
          links,
          report,
        }, null, 2)));
      });
    };
    child.on("error", (error) => { err += error.message; });
    child.on("close", finish);
    return true;
  }

  function start() {
    if (env.RUDDER_HOME_CLEANUP === "0") {
      log("cleanup: off (RUDDER_HOME_CLEANUP=0)");
      return;
    }
    const first = setTimeout(() => runNow("hourly"), firstRunMs);
    const hourly = setInterval(() => runNow("hourly"), intervalMs);
    const pressure = setInterval(() => {
      const machine = safe(() => readMachine(paths.procRoot));
      if (machine && memoryIsShort(machine) && Date.now() - lastRunAt >= pressureCooldownMs) {
        runNow("memory");
      }
    }, pressureCheckMs);
    for (const timer of [first, hourly, pressure]) {
      timer.unref?.();
      timers.push(timer);
    }
  }

  function stop() {
    for (const timer of timers.splice(0)) clearTimeout(timer);
  }

  return { start, stop, runNow, idle: () => background, get running() { return running; } };
}

// ---------------------------------------------------------------------------

function safe(fn) {
  try {
    return fn();
  } catch {
    return null;
  }
}

async function main(argv) {
  const [command, ...rest] = argv;
  let result;
  if (command === "inventory") {
    result = inventoryForModel(buildInventory());
  } else if (command === "park" && rest.length >= 2) {
    result = await parkAgent(rest[0], rest[1], rest.slice(2).join(" "));
  } else if (command === "stop" && /^\d+$/.test(rest[0] ?? "")) {
    result = await stopProcess(Number(rest[0]), rest.slice(1).join(" "));
  } else {
    process.stderr.write("usage: cleanup.mjs inventory | park <project> <runId> \"<reason>\" | stop <pid> \"<reason>\"\n");
    process.exit(2);
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(CLI_PATH)) {
  await main(process.argv.slice(2));
}
