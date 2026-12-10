import fs from "node:fs";
import path from "node:path";

const MAX_LOG_BYTES = 4 * 1024 * 1024;
const SOURCES = new Set(["monitor", "reminder", "agent", "agent-reply", "agent-attention", "user", "webhook", "cli", "test"]);

export function summarizeNotificationQueue(bytes, offset, since, now) {
  const metrics = { recentQueued: 0, recentRelayed: 0, pending: 0, oldestPendingMs: 0, malformed: 0 };
  const sources = {};
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > bytes.length ||
      (offset > 0 && bytes[offset - 1] !== 10)) return { coverage: "invalid-cursor", metrics, sources };

  let start = 0;
  for (let end; (end = bytes.indexOf(10, start)) >= 0; start = end + 1) {
    let event;
    try {
      event = JSON.parse(bytes.toString("utf8", start, end));
    } catch {
      metrics.malformed++;
      continue;
    }
    if (!event || !Number.isFinite(event.ts) || typeof event.title !== "string") {
      metrics.malformed++;
      continue;
    }
    const relayed = end < offset;
    const source = SOURCES.has(event.source) ? event.source : "other";
    const counts = sources[source] ??= { queued: 0, relayed: 0, pending: 0 };
    if (!relayed) {
      counts.pending++;
      metrics.pending++;
      metrics.oldestPendingMs = Math.max(metrics.oldestPendingMs, now - event.ts);
    }
    if (event.ts < since || event.ts > now) continue;
    counts.queued++;
    metrics.recentQueued++;
    if (relayed) {
      counts.relayed++;
      metrics.recentRelayed++;
    }
  }
  const coverage = start < bytes.length || metrics.malformed ? "partial-log" : "retained-log";
  return { coverage, metrics, sources };
}

function readOffset(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"))?.offset;
  } catch (error) {
    if (error.code === "ENOENT") return 0; // Queue has not been flushed yet.
    throw error;
  }
}

export function readNotificationQueue(dir, since, now) {
  const file = path.join(dir, "events.jsonl");
  const cursor = path.join(dir, "cursor.json");
  let fd;
  try {
    const before = readOffset(cursor);
    fd = fs.openSync(file, "r");
    const stat = fs.fstatSync(fd);
    if (stat.size > MAX_LOG_BYTES) return { coverage: "log-over-limit" };
    const bytes = Buffer.alloc(stat.size);
    const size = fs.readSync(fd, bytes, 0, bytes.length, 0);
    const after = fs.statSync(file);
    if (size !== bytes.length || after.ino !== stat.ino || after.size !== stat.size ||
        after.mtimeMs !== stat.mtimeMs || readOffset(cursor) !== before) {
      return { coverage: "log-changed" };
    }
    return summarizeNotificationQueue(bytes, before, since, now);
  } catch (error) {
    return { coverage: error.code === "ENOENT" && fd === undefined ? "no-events" : "unavailable" };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
