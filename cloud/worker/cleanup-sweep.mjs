// The hourly cleanup's fixed rules (cleanup.mjs), away from the home's main
// thread: createCleanupJob starts it. Prints { kind, value } or { kind, error }
// after each sweep. Workspaces go before warm snapshots: a removed fork no
// longer holds the snapshot it mounted.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { pruneWarmPools, reapZombieRuns, sweepScratch, sweepStaleWorkspaces } from "./cleanup.mjs";

const { paths, dist, toolCacheRoot } = JSON.parse(fs.readFileSync(0, "utf8"));
const fromDist = (name) => import(pathToFileURL(path.join(dist, name)).href);

// Agents and terminals come first, for CPU and for the disk.
os.setPriority(19);

// A home that was killed cannot stop this process, and the next one sweeps too.
const home = process.ppid;
const beforeChange = () => {
  if (process.ppid === home) return;
  process.stderr.write("the home is gone");
  process.exit(1);
};

const SWEEPS = {
  zombie: () => reapZombieRuns(paths, { beforeChange }),
  scratch: () => sweepScratch({ paths, beforeChange }),
  workspace: () => sweepStaleWorkspaces(paths, { beforeChange }),
  tool_cache: async () => (await fromDist("tool-cache.js")).pruneToolCache(toolCacheRoot),
  warm_snapshot: async () => pruneWarmPools({ paths, warm: await fromDist("warm-snapshot.js") }),
};
for (const [kind, sweep] of Object.entries(SWEEPS)) {
  beforeChange();
  let line;
  try {
    line = { kind, value: await sweep() };
  } catch (error) {
    line = { kind, error: error.message };
  }
  fs.writeSync(1, `${JSON.stringify(line)}\n`);
}
