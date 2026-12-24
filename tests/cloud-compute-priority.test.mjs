import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createComputePriority } from "../cloud/worker/compute-priority.mjs";

test("sustained compute gets a lower priority, and its session too when no agent is in it", (t) => {
  const procRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-proc-"));
  t.after(() => fs.rmSync(procRoot, { recursive: true, force: true }));
  const write = (pid, comm, session, seconds, threads = [pid]) => {
    const dir = path.join(procRoot, String(pid));
    for (const tid of threads) fs.mkdirSync(path.join(dir, "task", String(tid)), { recursive: true });
    const fields = ["S", 1, pid, session, 0, 0, 0, 0, 0, 0, 0, seconds * 100, 0, 0, 0, 20, 0, 1, 0, 500];
    fs.writeFileSync(path.join(dir, "stat"), `${pid} (${comm}) ${fields.join(" ")} 0 0\n`);
    fs.writeFileSync(path.join(dir, "cmdline"), `${comm}\0run\0`);
  };
  let now = 0;
  const threads = [];
  const sessions = [];
  const priority = createComputePriority({ procRoot, now: () => now, setPriority: (tid, nice) => threads.push([tid, nice]), setSessionNice: (pid) => sessions.push(pid) });
  const sample = (at) => {
    now = at * 1000;
    write(10, "solver", 10, at * 2, [10, 11]); // two cores, own session
    write(20, "claude", 20, at); // an agent, busy
    write(21, "sweep", 20, at); // compute inside the agent's session
    write(30, "server", 30, at === 30 ? 30 : 31); // one busy spell, then quiet
    priority.check();
  };
  for (const at of [0, 30, 60, 90]) sample(at);
  assert.deepEqual(threads, [[10, 10], [11, 10], [21, 10]], "every thread, once");
  assert.deepEqual(sessions, [10]);
});
