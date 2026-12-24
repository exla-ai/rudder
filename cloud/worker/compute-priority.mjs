// Long compute yields the CPU to agents. Agents start solvers, sweeps and long
// builds on the home machine, and each one competed with the agents' own CLIs,
// the dashboards and the terminals at equal priority. Every 30 seconds this
// looks for processes that kept half a core or more busy for two samples in a
// row and lowers their priority. They still get every idle core; they only
// lose when something interactive wants one.
//
// `nice` alone does nothing between sessions here: the kernel groups each
// session (sched_autogroup_enabled) and compares nice values only inside one,
// so a solver started with `nice` in its own shell session still took a full
// share. A session with no agent, dashboard or supervisor in it gets its
// group's priority lowered too.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { isAgentCli, isInfrastructure } from "./cleanup.mjs";

export const COMPUTE_NICE = 10;
const SAMPLE_MS = 30_000;
const BUSY_CORES = 0.5;
const CLK_TCK = 100;

function readStat(procRoot, pid) {
  let stat;
  try {
    stat = fs.readFileSync(path.join(procRoot, String(pid), "stat"), "utf8");
  } catch {
    return null; // exited
  }
  const close = stat.lastIndexOf(")");
  const fields = stat.slice(close + 2).split(" ");
  return {
    pid,
    comm: stat.slice(stat.indexOf("(") + 1, close),
    session: Number(fields[3]),
    cpuTicks: Number(fields[11]) + Number(fields[12]),
    nice: Number(fields[16]),
    startTicks: Number(fields[19]),
  };
}

function withCommand(procRoot, proc) {
  try {
    return { ...proc, cmdline: fs.readFileSync(path.join(procRoot, String(proc.pid), "cmdline"), "utf8").split("\0").filter(Boolean).join(" ") };
  } catch {
    return { ...proc, cmdline: "" };
  }
}

/** nice is per thread, and setpriority on a pid reaches only its main thread. */
function lowerThreads(procRoot, pid, setPriority) {
  for (const tid of fs.readdirSync(path.join(procRoot, String(pid), "task"))) setPriority(Number(tid), COMPUTE_NICE);
}

const gone = (error) => ["ENOENT", "ESRCH"].includes(error.code);

export function createComputePriority({
  procRoot = "/proc",
  log = () => {},
  now = Date.now,
  setPriority = os.setPriority,
  setSessionNice = (pid) => fs.writeFileSync(path.join(procRoot, String(pid), "autogroup"), String(COMPUTE_NICE)),
} = {}) {
  let last = new Map(); // pid -> { startTicks, cpuTicks, busy }
  let lastAt = null;
  const lowered = new Map(); // pid -> startTicks

  function check() {
    const at = now();
    const procs = fs.readdirSync(procRoot).filter((name) => /^\d+$/.test(name)).map((name) => readStat(procRoot, Number(name))).filter(Boolean);
    const next = new Map();
    const sustained = [];
    for (const proc of procs) {
      const before = last.get(proc.pid);
      const same = before?.startTicks === proc.startTicks;
      const cores = same && at > lastAt ? (proc.cpuTicks - before.cpuTicks) / CLK_TCK / ((at - lastAt) / 1000) : 0;
      const busy = cores >= BUSY_CORES ? before.busy + 1 : 0;
      next.set(proc.pid, { startTicks: proc.startTicks, cpuTicks: proc.cpuTicks, busy });
      if (busy >= 2 && lowered.get(proc.pid) !== proc.startTicks) sustained.push(proc);
    }
    last = next;
    lastAt = at;
    for (const [pid, startTicks] of lowered) if (next.get(pid)?.startTicks !== startTicks) lowered.delete(pid);

    const interactive = (proc) => isAgentCli(proc) || isInfrastructure(proc);
    for (const found of sustained) {
      const proc = withCommand(procRoot, found);
      if (interactive(proc)) continue;
      try {
        if (proc.nice < COMPUTE_NICE) lowerThreads(procRoot, proc.pid, setPriority);
        const session = procs.filter((other) => other.session === proc.session).map((other) => withCommand(procRoot, other));
        if (!session.some(interactive)) setSessionNice(proc.pid);
        lowered.set(proc.pid, proc.startTicks);
        log(`compute: lowered the priority of ${proc.comm} (pid ${proc.pid})`);
      } catch (error) {
        // EAGAIN: the kernel takes one session change per 100 ms; the next sample retries.
        if (!gone(error) && error.code !== "EAGAIN") throw error;
      }
    }
  }

  return { check, start: () => setInterval(() => {
    try {
      check();
    } catch (error) {
      log(`compute: ${error.message}`);
    }
  }, SAMPLE_MS).unref() };
}
