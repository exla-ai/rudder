// Walks that list every file of a big folder, in a process of their own: on the
// home's main thread one takes seconds to minutes, and no chat or terminal is
// served meanwhile. Takes a JSON list of jobs on stdin and prints one JSON line
// {index, value, ms} per job, in order. cache-stats.mjs starts it.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const MAX_WALK_DEPTH = 32;
const MAX_WALK_ENTRIES = 250_000;
const MAX_UPPER_FILES = 10_000;
const DAY_MS = 24 * 3600_000;

function walkDirBytes(rootDir, { skipTopNames = null, maxDepth = MAX_WALK_DEPTH, maxEntries = MAX_WALK_ENTRIES } = {}) {
  let bytes = 0;
  let seen = 0;
  const walk = (dir, depth) => {
    if (depth > maxDepth || seen >= maxEntries) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (seen >= maxEntries) return;
      if (depth === 0 && skipTopNames?.has(entry.name)) continue;
      if (entry.isSymbolicLink()) continue;
      seen += 1;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.isFile()) {
        try {
          bytes += fs.lstatSync(full).size;
        } catch {
          // Raced or inaccessible.
        }
      }
    }
  };
  walk(rootDir, 0);
  return bytes;
}

function walkToolCacheDir(dir, nowMs) {
  let bytes = 0;
  let fileCount = 0;
  let recentFiles24h = 0;
  let lastWriteAt = null;
  let seen = 0;
  const cutoff = nowMs - DAY_MS;

  const walk = (current, depth) => {
    if (depth > MAX_WALK_DEPTH || seen >= MAX_WALK_ENTRIES) return;
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (seen >= MAX_WALK_ENTRIES) return;
      if (entry.isSymbolicLink()) continue;
      seen += 1;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.isFile()) {
        try {
          const st = fs.lstatSync(full);
          bytes += st.size;
          fileCount += 1;
          if (st.mtimeMs >= cutoff) recentFiles24h += 1;
          const mtime = Math.floor(st.mtimeMs);
          if (lastWriteAt === null || mtime > lastWriteAt) lastWriteAt = mtime;
        } catch {
          // Raced or inaccessible.
        }
      }
    }
  };
  walk(dir, 0);
  return { bytes, fileCount, recentFiles24h, lastWriteAt };
}

function countUpperFiles(upperDir, cap = MAX_UPPER_FILES) {
  let count = 0;
  const walk = (dir, depth) => {
    if (depth > MAX_WALK_DEPTH || count >= cap) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (count >= cap) return;
      if (entry.isDirectory()) {
        walk(path.join(dir, entry.name), depth + 1);
      } else {
        count += 1;
      }
    }
  };
  walk(upperDir, 0);
  return count;
}

const JOBS = {
  upper: ({ dir }) => countUpperFiles(dir),
  warm: ({ dir }) => walkDirBytes(dir, { skipTopNames: new Set(["build"]) }),
  tool: ({ dir, nowMs }) => walkToolCacheDir(dir, nowMs),
  prune: async ({ dir, limits, module }) => (await import(pathToFileURL(module).href)).pruneToolCache(dir, limits),
};

// Agents and terminals come first, for CPU and for the disk.
os.setPriority(19);
for (const [index, job] of JSON.parse(fs.readFileSync(0, "utf8")).entries()) {
  const started = performance.now();
  const value = await JOBS[job.kind](job);
  fs.writeSync(1, `${JSON.stringify({ index, value, ms: Math.round(performance.now() - started) })}\n`);
}
