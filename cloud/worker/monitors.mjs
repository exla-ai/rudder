// Home machine monitor engine and cross-device notification relay.
//
// Supervises:
// 1. <rudderDir>/notifications/events.jsonl (with byte cursor in cursor.json so
//    restarts never replay old alerts, while offline writes flush on reconnect).
// 2. <rudderDir>/monitors/monitors.json:
//    - "http": periodic URL checks (status + optional body substring)
//    - "command": periodic shell checks (/bin/sh -lc, exit 0 + optional substring)
//    - "stream": supervised long-running command emitting alerts on stdout lines
//      with 5s debounce and 1s..60s exponential restart backoff
//      A stream with `keep` is a chat's own watcher the user kept going
//      (kept-monitors.mjs): its output goes to the chat, not to an alert.
//    - "reminder": one-shot timed alerts that mark completed once fired

import { createKeptMonitors } from "./kept-monitors.mjs";
import { createRoutines } from "./routines.mjs";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const MAX_MONITORS = 200;
const MAX_HISTORY = 50;
const MAX_OUTPUT_CHARS = 240;
const MAX_EVENT_LOG_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_THREAD_TICKS = 5;
// A page that did not answer once is asked again this soon, and only a second
// miss is told to the user.
const RECHECK_MS = 30_000;
const MAX_ROLLING_STATE_TICKS = 20;
const VALID_LEVELS = new Set(["info", "success", "warning", "urgent"]);
const VALID_KINDS = new Set(["http", "command", "stream", "reminder"]);
const VALID_NOTIFY_ON = new Set(["failure", "change", "always"]);

function shortId(prefix) {
  return `${prefix}_${randomBytes(6).toString("hex")}`;
}

function truncate(text, max = MAX_OUTPUT_CHARS) {
  const str = String(text ?? "").replace(/\r\n/g, "\n").trim();
  if (str.length <= max) return str;
  return `${str.slice(0, Math.max(0, max - 3))}...`;
}

function singleLine(label, value, max = 200) {
  const str = String(value ?? "").replace(/\s+/g, " ").trim();
  if (!str) throw new Error(`${label} is required`);
  if (str.length > max) throw new Error(`${label} exceeds ${max} characters`);
  return str;
}

function optionalText(value, max = 2000, collapse = false) {
  if (value === undefined || value === null) return null;
  const raw = String(value);
  const cleaned = collapse ? raw.replace(/\s+/g, " ").trim() : raw.trim();
  if (!cleaned) return null;
  return cleaned.slice(0, max);
}

function sha256(text) {
  return createHash("sha256").update(String(text)).digest("hex").slice(0, 16);
}

function readJsonSafe(filePath, fallback) {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    if (!raw.trim()) return fallback;
    return JSON.parse(raw);
  } catch (error) {
    if (error && error.code === "ENOENT") return fallback;
    return fallback;
  }
}

function writeJsonAtomic(filePath, value) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(filePath)}.${randomBytes(4).toString("hex")}.tmp`);
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

export function createMonitorManager(options = {}) {
  const homeDir = options.homeDir || os.homedir() || "/tmp";
  const rudderDir = options.rudderDir || path.join(homeDir, ".rudder");
  const childEnv = options.env || process.env;
  const fetchImpl = options.fetch || globalThis.fetch;
  const isConnected = options.isConnected || (() => true);
  const onNotification = options.onNotification || (() => {});
  const log = options.log || (() => {});

  const tickMs = Number(options.tickMs) > 0 ? Number(options.tickMs) : 5000;
  const eventPollMs = Number(options.eventPollMs) > 0 ? Number(options.eventPollMs) : 500;
  const maxConcurrent = Number(options.maxConcurrent) > 0 ? Number(options.maxConcurrent) : 3;
  const httpTimeoutMs = Number(options.httpTimeoutMs) > 0 ? Number(options.httpTimeoutMs) : 10_000;
  const commandTimeoutMs = Number(options.commandTimeoutMs) > 0 ? Number(options.commandTimeoutMs) : 15_000;
  const streamRateLimitMs = Number(options.streamRateLimitMs) >= 0 ? Number(options.streamRateLimitMs) : 5000;
  const streamInitialBackoffMs = Number(options.streamInitialBackoffMs) > 0 ? Number(options.streamInitialBackoffMs) : 1000;
  const streamMaxBackoffMs = Number(options.streamMaxBackoffMs) > 0 ? Number(options.streamMaxBackoffMs) : 60_000;
  const streamResetAfterMs = Number(options.streamResetAfterMs) > 0 ? Number(options.streamResetAfterMs) : 10_000;

  const monitorsFile = path.join(rudderDir, "monitors", "monitors.json");
  const historyFile = path.join(rudderDir, "monitors", "history.json");
  const stateDir = path.join(rudderDir, "monitors", "state");
  const eventsFile = path.join(rudderDir, "notifications", "events.jsonl");
  const cursorFile = path.join(rudderDir, "notifications", "cursor.json");

  const routines = createRoutines({
    file: path.join(rudderDir, "monitors", "routines.json"),
    projectFor: options.routineProject,
    log,
    now: options.now,
    write: writeJsonAtomic,
    notify: recordMonitorNotification,
  });
  // `keptChats` is how the home reaches the chats kept monitors belong to:
  // { command(params), wake, chat, told } (home.mjs). Without it none can be kept.
  const kept = options.keptChats ? createKeptMonitors({
    read: readMonitors,
    update: updateMonitorFields,
    wake: options.keptChats.wake,
    chat: options.keptChats.chat,
    notify: (monitor, { title, body }) => recordMonitorNotification(monitor, { title, body, subtitle: "Monitor", level: "urgent", dedupeKey: `kept:${monitor.id}` }),
    env: childEnv,
    log,
    now: options.now,
  }) : null;
  const inFlight = new Set();
  const streams = new Map(); // monitorId -> streamState
  let tickTimer = null;
  let pollTimer = null;
  let stopped = false;
  let flushing = false;

  function readMonitors() {
    const data = readJsonSafe(monitorsFile, { monitors: [] });
    return Array.isArray(data?.monitors) ? data.monitors : [];
  }

  function writeMonitors(monitors) {
    writeJsonAtomic(monitorsFile, { monitors });
  }

  function readHistory() {
    const data = readJsonSafe(historyFile, { history: [] });
    return Array.isArray(data?.history) ? data.history : [];
  }

  function appendHistory(entry) {
    const list = readHistory();
    list.unshift(entry);
    if (list.length > MAX_HISTORY) list.length = MAX_HISTORY;
    writeJsonAtomic(historyFile, { history: list });
  }

  function effectiveMaxThreadTicks(monitor) {
    if (Number.isInteger(monitor?.maxThreadTicks) && monitor.maxThreadTicks >= 0) {
      return monitor.maxThreadTicks;
    }
    if (monitor?.maxThreadTicks === null) {
      return null;
    }
    if (typeof monitor?.runId === "string" && monitor.runId.trim()) {
      return DEFAULT_MAX_THREAD_TICKS;
    }
    return null;
  }

  function resolveStateFilePath(monitor) {
    if (typeof monitor?.stateFile === "string" && monitor.stateFile.trim()) {
      return monitor.stateFile.trim();
    }
    if (monitor?.stateless === true && monitor?.id) {
      return path.join(stateDir, `${monitor.id}.json`);
    }
    return null;
  }

  function writeRollingMonitorState(monitor, tickInfo) {
    const filePath = resolveStateFilePath(monitor);
    if (!filePath) return null;
    const prev = readJsonSafe(filePath, null);
    const recentTicks = Array.isArray(prev?.recentTicks) ? [...prev.recentTicks] : [];
    recentTicks.push({
      ts: tickInfo.checkedAt,
      status: monitor.status,
      latencyMs: tickInfo.latencyMs ?? null,
      hash: tickInfo.hash ?? null,
      output: tickInfo.output ?? null,
      alerted: Boolean(tickInfo.alerted),
      suppressed: Boolean(tickInfo.suppressed),
    });
    if (recentTicks.length > MAX_ROLLING_STATE_TICKS) {
      recentTicks.splice(0, recentTicks.length - MAX_ROLLING_STATE_TICKS);
    }
    const payload = {
      monitorId: monitor.id,
      name: monitor.name,
      kind: monitor.kind,
      runId: monitor.runId || null,
      stateless: Boolean(monitor.stateless),
      status: monitor.status,
      lastCheckedAt: monitor.lastCheckedAt ?? tickInfo.checkedAt,
      lastLatencyMs: monitor.lastLatencyMs ?? null,
      lastOutput: monitor.lastOutput ?? null,
      lastHash: monitor.lastHash ?? null,
      totalTicks: monitor.totalTicks || 0,
      threadTicks: monitor.threadTicks || 0,
      suppressedTicks: monitor.suppressedTicks || 0,
      maxThreadTicks: effectiveMaxThreadTicks(monitor),
      recentTicks,
      updatedAt: tickInfo.checkedAt,
    };
    writeJsonAtomic(filePath, payload);
    return payload;
  }

  function readMonitorState(id) {
    const monitor = readMonitors().find((m) => m.id === id);
    if (!monitor) return null;
    const filePath = resolveStateFilePath(monitor);
    if (!filePath) return null;
    return readJsonSafe(filePath, null);
  }

  function updateMonitorFields(id, mutator) {
    const monitors = readMonitors();
    const idx = monitors.findIndex((m) => m.id === id);
    if (idx === -1) return null;
    const updated = mutator({ ...monitors[idx] });
    if (!updated) return null;
    monitors[idx] = updated;
    writeMonitors(monitors);
    return updated;
  }

  function appendEvent(raw) {
    const title = singleLine("title", raw.title, 200);
    const level = VALID_LEVELS.has(raw.level) ? raw.level : "info";
    const event = {
      id: typeof raw.id === "string" && raw.id ? raw.id : shortId("ntf"),
      ts: Number.isFinite(raw.ts) ? Number(raw.ts) : Date.now(),
      title,
      body: optionalText(raw.body, 2000, false),
      subtitle: optionalText(raw.subtitle, 200, true),
      level,
      url: optionalText(raw.url, 1024, true),
      dedupeKey: optionalText(raw.dedupeKey, 160, true),
      source: typeof raw.source === "string" && raw.source ? raw.source : "monitor",
      monitorId: typeof raw.monitorId === "string" ? raw.monitorId : undefined,
      ...(typeof raw.runId === "string" && raw.runId ? { runId: raw.runId } : {}),
    };
    fs.mkdirSync(path.dirname(eventsFile), { recursive: true });
    fs.appendFileSync(eventsFile, `${JSON.stringify(event)}\n`, "utf8");
    flushEvents();
    return event;
  }

  function flushEvents() {
    if (flushing || stopped || !isConnected()) return 0;
    flushing = true;
    let emitted = 0;
    try {
      let stat;
      try {
        stat = fs.statSync(eventsFile);
      } catch (error) {
        if (error && error.code === "ENOENT") return 0;
        throw error;
      }
      const cursor = readJsonSafe(cursorFile, { offset: 0 });
      let offset = Number.isInteger(cursor?.offset) && cursor.offset >= 0 ? cursor.offset : 0;
      if (stat.size < offset) {
        offset = 0;
      }
      if (stat.size === offset) {
        return 0;
      }

      const fd = fs.openSync(eventsFile, "r");
      let buf;
      try {
        const toRead = stat.size - offset;
        buf = Buffer.alloc(toRead);
        const bytesRead = fs.readSync(fd, buf, 0, toRead, offset);
        buf = buf.subarray(0, bytesRead);
      } finally {
        fs.closeSync(fd);
      }

      // Process only complete newline-terminated lines so partial writes wait.
      const lastNewline = buf.lastIndexOf(0x0a);
      if (lastNewline === -1) return 0;

      const slice = buf.subarray(0, lastNewline + 1);
      const lines = slice.toString("utf8").split("\n");
      let consumedBytes = 0;

      for (let i = 0; i < lines.length - 1; i++) {
        const rawLine = lines[i];
        const lineByteLen = Buffer.byteLength(rawLine, "utf8") + 1;
        if (!isConnected()) break;
        const trimmed = rawLine.trim();
        if (trimmed) {
          try {
            const parsed = JSON.parse(trimmed);
            if (parsed && typeof parsed.title === "string") {
              const sent = onNotification(parsed);
              if (sent === false) break;
              emitted += 1;
            }
          } catch {
            // Skip malformed JSONL line without blocking the queue.
          }
        }
        consumedBytes += lineByteLen;
      }

      if (consumedBytes > 0) {
        const nextOffset = offset + consumedBytes;
        if (nextOffset >= MAX_EVENT_LOG_BYTES && nextOffset === stat.size) {
          fs.truncateSync(eventsFile, 0);
          writeJsonAtomic(cursorFile, { offset: 0, updatedAt: Date.now() });
        } else {
          writeJsonAtomic(cursorFile, { offset: nextOffset, updatedAt: Date.now() });
        }
      }
    } catch (error) {
      log(`monitors event relay: ${error.message}`);
    } finally {
      flushing = false;
    }
    return emitted;
  }

  function recordMonitorNotification(monitor, { title, body, subtitle, level, source = "monitor", dedupeKey }) {
    const event = appendEvent({
      title,
      body,
      subtitle,
      level,
      url: `/app/monitors/${encodeURIComponent(monitor.id)}`,
      dedupeKey: dedupeKey || undefined,
      source,
      monitorId: monitor.id,
      runId: monitor.runId,
    });
    appendHistory({
      id: event.id,
      monitorId: monitor.id,
      monitorName: monitor.name,
      kind: monitor.kind,
      level: event.level,
      title: event.title,
      body: event.body,
      ts: event.ts,
    });
    return event;
  }

  // How long a check has been failing, and how many times in a row.
  function failingFields(curr, status, at) {
    return status === "failing"
      ? { failingSince: curr.failingSince ?? at, failCount: (curr.failCount ?? 0) + 1 }
      : { failingSince: null, failCount: 0 };
  }

  function planCheckNotification(prev, nextStatus, nextHash, output, subtitle) {
    const notifyOn = prev.notifyOn || "failure";
    const prevStatus = prev.status || "pending";
    const urgentLevel = prev.urgent !== false ? "urgent" : "warning";

    if (notifyOn === "failure") {
      const misses = prev.failCount ?? 0;
      const newlyFailing = prev.kind === "http" ? misses === 1 : prevStatus !== "failing";
      if (nextStatus === "failing" && newlyFailing) {
        return {
          title: `${prev.name} is failing`,
          body: output,
          subtitle,
          level: urgentLevel,
          dedupeKey: `mon:${prev.id}:failing`,
        };
      }
      if (nextStatus === "healthy" && prevStatus === "failing" && !(prev.kind === "http" && misses === 1)) {
        return {
          title: `${prev.name} recovered`,
          body: output,
          subtitle,
          level: "success",
          dedupeKey: `mon:${prev.id}:recovered`,
        };
      }
      return null;
    }

    if (notifyOn === "change") {
      const firstFailure = prev.lastCheckedAt == null && nextStatus === "failing";
      const changed = prev.lastCheckedAt != null && (prevStatus !== nextStatus || prev.lastHash !== nextHash);
      if (firstFailure || changed) {
        const level = nextStatus === "failing"
          ? urgentLevel
          : prevStatus === "failing"
            ? "success"
            : "info";
        const title = nextStatus === "failing"
          ? `${prev.name} is failing`
          : prevStatus === "failing"
            ? `${prev.name} recovered`
            : `${prev.name} changed`;
        return {
          title,
          body: output,
          subtitle,
          level,
        };
      }
      return null;
    }

    if (notifyOn === "always") {
      return {
        title: `${prev.name}: ${nextStatus}`,
        body: output,
        subtitle,
        level: nextStatus === "failing" ? urgentLevel : "info",
      };
    }

    return null;
  }

  async function executeHttpCheck(monitor) {
    const started = Date.now();
    try {
      const res = await fetchImpl(monitor.target, {
        method: "GET",
        signal: AbortSignal.timeout(httpTimeoutMs),
        headers: { "user-agent": "Rudder-Monitor/1.0" },
      });
      const latencyMs = Math.max(0, Date.now() - started);
      const rawText = (await res.text()).slice(0, 65_536);
      const expectStatus = Number.isInteger(monitor.expectStatus) ? monitor.expectStatus : null;
      const statusOk = expectStatus !== null ? res.status === expectStatus : res.ok;
      const containsOk = !monitor.contains || rawText.includes(monitor.contains);
      const ok = statusOk && containsOk;
      const firstLine = rawText.replace(/\s+/g, " ").trim().slice(0, 140);
      let summary = `HTTP ${res.status} (${latencyMs}ms)`;
      if (!statusOk && expectStatus !== null) {
        summary = `HTTP ${res.status}, expected ${expectStatus} (${latencyMs}ms)`;
      } else if (!containsOk) {
        summary = `HTTP ${res.status}, missing "${truncate(monitor.contains, 40)}" (${latencyMs}ms)`;
      } else if (firstLine) {
        summary = `${summary} · ${firstLine}`;
      }
      return {
        status: ok ? "healthy" : "failing",
        latencyMs,
        output: truncate(summary),
        hash: sha256(`${ok ? "ok" : "fail"}:${res.status}:${rawText.trim()}`),
      };
    } catch (error) {
      const latencyMs = Math.max(0, Date.now() - started);
      const msg = error?.name === "TimeoutError" || error?.name === "AbortError"
        ? `Timed out after ${Math.round(httpTimeoutMs / 1000)}s`
        : (error?.message || String(error));
      return {
        status: "failing",
        latencyMs,
        output: truncate(msg),
        hash: sha256(`err:${msg}`),
      };
    }
  }

  function resolveWorkingDir(cwd) {
    if (typeof cwd === "string" && cwd.trim()) {
      try {
        if (fs.statSync(cwd).isDirectory()) return cwd;
      } catch { /* fall back to homeDir */ }
    }
    try {
      if (fs.statSync(homeDir).isDirectory()) return homeDir;
    } catch { /* fall back to tmp */ }
    return os.tmpdir();
  }

  function executeCommandCheck(monitor) {
    return new Promise((resolve) => {
      const started = Date.now();
      const cwd = resolveWorkingDir(monitor.cwd);
      const child = spawn("/bin/sh", ["-lc", String(monitor.target || "")], {
        cwd,
        env: childEnv,
        stdio: ["ignore", "pipe", "pipe"],
      });

      let combined = "";
      let timedOut = false;
      let killTimer = null;
      const onData = (chunk) => {
        if (combined.length < 65_536) {
          combined += chunk.toString("utf8");
        }
      };
      child.stdout?.on("data", onData);
      child.stderr?.on("data", onData);

      const timeout = setTimeout(() => {
        timedOut = true;
        try { child.kill("SIGTERM"); } catch { /* ignore */ }
        killTimer = setTimeout(() => {
          try { child.kill("SIGKILL"); } catch { /* ignore */ }
        }, 1000);
        killTimer.unref?.();
      }, commandTimeoutMs);
      timeout.unref?.();

      child.on("error", (error) => {
        clearTimeout(timeout);
        if (killTimer) clearTimeout(killTimer);
        const latencyMs = Math.max(0, Date.now() - started);
        const msg = error?.message || String(error);
        resolve({
          status: "failing",
          latencyMs,
          output: truncate(msg),
          hash: sha256(`err:${msg}`),
        });
      });

      child.on("close", (code) => {
        clearTimeout(timeout);
        if (killTimer) clearTimeout(killTimer);
        const latencyMs = Math.max(0, Date.now() - started);
        if (timedOut) {
          const msg = `Timed out after ${Math.round(commandTimeoutMs / 1000)}s`;
          resolve({
            status: "failing",
            latencyMs,
            output: msg,
            hash: sha256(`timeout:${combined.trim()}`),
          });
          return;
        }
        const exitOk = code === 0;
        const containsOk = !monitor.contains || combined.includes(monitor.contains);
        const ok = exitOk && containsOk;
        const trimmed = combined.trim();
        let summary = trimmed || (exitOk ? "exit 0" : `exit ${code ?? 1}`);
        if (exitOk && !containsOk) {
          summary = `Missing "${truncate(monitor.contains, 40)}": ${summary}`;
        } else if (!exitOk && trimmed) {
          summary = `exit ${code ?? 1}: ${trimmed}`;
        }
        resolve({
          status: ok ? "healthy" : "failing",
          latencyMs,
          output: truncate(summary),
          hash: sha256(`${ok ? "ok" : "fail"}:${code}:${trimmed}`),
        });
      });
    });
  }

  async function runMonitorOnce(id, { force = false } = {}) {
    if (inFlight.has(id)) {
      return readMonitors().find((m) => m.id === id) || null;
    }
    const snapshot = readMonitors().find((m) => m.id === id);
    if (!snapshot) return null;
    if (!force && !snapshot.enabled) return snapshot;

    if (snapshot.keep) {
      kept.runNow(id);
      return readMonitors().find((m) => m.id === id) || null;
    }
    if (snapshot.kind === "stream") {
      if (force) {
        stopStream(id);
      }
      reconcileStreams();
      return readMonitors().find((m) => m.id === id) || null;
    }

    inFlight.add(id);
    try {
      const now = Date.now();
      if (snapshot.kind === "reminder") {
        if (!force && now < (snapshot.fireAt || 0)) return snapshot;
        const updated = updateMonitorFields(id, (curr) => {
          if (!force && !curr.enabled) return curr;
          return {
            ...curr,
            status: "completed",
            enabled: false,
            lastCheckedAt: now,
            lastOutput: curr.target ? truncate(curr.target) : "Reminder fired",
          };
        });
        if (updated) {
          recordMonitorNotification(snapshot, {
            title: snapshot.name,
            body: snapshot.target || "Timed reminder reached",
            subtitle: "Reminder",
            level: snapshot.urgent !== false ? "urgent" : "info",
            source: "reminder",
            dedupeKey: `rem:${snapshot.id}`,
          });
        }
        return updated;
      }

      const result = snapshot.kind === "http"
        ? await executeHttpCheck(snapshot)
        : await executeCommandCheck(snapshot);
      const checkedAt = Date.now();
      const subtitle = snapshot.kind === "http" ? "HTTP monitor" : "Command monitor";

      // Read fresh monitor state before writing so concurrent creates/deletes stay intact.
      let alertSpec = null;
      let suppressed = false;
      const updated = updateMonitorFields(id, (curr) => {
        const shouldEvaluate = force || curr.enabled;
        const planned = shouldEvaluate
          ? planCheckNotification(curr, result.status, result.hash, result.output, subtitle)
          : null;
        const cap = effectiveMaxThreadTicks(curr);
        const currentThreadTicks = Number.isInteger(curr.threadTicks) && curr.threadTicks >= 0 ? curr.threadTicks : 0;
        const currentSuppressed = Number.isInteger(curr.suppressedTicks) && curr.suppressedTicks >= 0 ? curr.suppressedTicks : 0;
        const currentTotal = Number.isInteger(curr.totalTicks) && curr.totalTicks >= 0 ? curr.totalTicks : 0;

        let nextThreadTicks = currentThreadTicks;
        let nextSuppressed = currentSuppressed;
        if (planned) {
          if (cap !== null && currentThreadTicks >= cap) {
            suppressed = true;
            alertSpec = null;
            nextSuppressed += 1;
          } else {
            alertSpec = planned;
            nextThreadTicks += 1;
          }
        }
        return {
          ...curr,
          ...failingFields(curr, result.status, checkedAt),
          status: curr.enabled ? result.status : "paused",
          lastCheckedAt: checkedAt,
          lastLatencyMs: result.latencyMs,
          lastOutput: result.output,
          lastHash: result.hash,
          totalTicks: currentTotal + 1,
          threadTicks: nextThreadTicks,
          suppressedTicks: nextSuppressed,
        };
      });
      if (updated) {
        if (alertSpec) {
          recordMonitorNotification(updated, alertSpec);
        }
        writeRollingMonitorState(updated, {
          checkedAt,
          latencyMs: result.latencyMs,
          hash: result.hash,
          output: result.output,
          alerted: Boolean(alertSpec),
          suppressed,
        });
      }
      return updated;
    } finally {
      inFlight.delete(id);
    }
  }

  function stopStream(id) {
    const st = streams.get(id);
    if (!st) return;
    st.stopping = true;
    if (st.debounceTimer) {
      clearTimeout(st.debounceTimer);
      st.debounceTimer = null;
    }
    if (st.restartTimer) {
      clearTimeout(st.restartTimer);
      st.restartTimer = null;
    }
    if (st.child && !st.child.killed) {
      try {
        if (process.platform !== "win32" && st.child.pid) {
          process.kill(-st.child.pid, "SIGTERM");
        } else {
          st.child.kill("SIGTERM");
        }
      } catch {
        try { st.child.kill("SIGTERM"); } catch { /* ignore */ }
      }
    }
    streams.delete(id);
  }

  function emitStreamAlert(monitorId, state) {
    const line = state.pendingLine;
    const count = state.pendingCount || 1;
    state.pendingLine = null;
    state.pendingCount = 0;
    state.debounceTimer = null;
    if (!line || stopped || state.stopping) return;
    const monitor = readMonitors().find((m) => m.id === monitorId);
    if (!monitor || !monitor.enabled) return;
    const now = Date.now();
    state.lastEmitAt = now;
    const body = count > 1 ? `${truncate(line, 420)} (+${count - 1} more lines)` : truncate(line, 500);

    let suppressed = false;
    const updated = updateMonitorFields(monitorId, (curr) => {
      const cap = effectiveMaxThreadTicks(curr);
      const currentThreadTicks = Number.isInteger(curr.threadTicks) && curr.threadTicks >= 0 ? curr.threadTicks : 0;
      const currentSuppressed = Number.isInteger(curr.suppressedTicks) && curr.suppressedTicks >= 0 ? curr.suppressedTicks : 0;
      const currentTotal = Number.isInteger(curr.totalTicks) && curr.totalTicks >= 0 ? curr.totalTicks : 0;
      if (cap !== null && currentThreadTicks >= cap) {
        suppressed = true;
        return {
          ...curr,
          totalTicks: currentTotal + 1,
          suppressedTicks: currentSuppressed + 1,
        };
      }
      return {
        ...curr,
        totalTicks: currentTotal + 1,
        threadTicks: currentThreadTicks + 1,
      };
    });

    if (updated && !suppressed) {
      recordMonitorNotification(updated, {
        title: updated.name,
        body,
        subtitle: "Stream monitor",
        level: updated.urgent !== false ? "urgent" : "info",
        source: "monitor",
      });
    }
    if (updated) {
      writeRollingMonitorState(updated, {
        checkedAt: now,
        latencyMs: null,
        hash: sha256(body),
        output: truncate(body),
        alerted: !suppressed,
        suppressed,
      });
    }
  }

  function handleStreamLine(monitorId, state, rawLine) {
    const line = rawLine.trim();
    if (!line || stopped || state.stopping) return;
    const monitor = readMonitors().find((m) => m.id === monitorId);
    if (!monitor || !monitor.enabled) return;
    if (monitor.contains && !line.includes(monitor.contains)) return;

    const now = Date.now();
    updateMonitorFields(monitorId, (curr) => ({
      ...curr,
      status: "running",
      failingSince: null,
      failCount: 0,
      lastCheckedAt: now,
      lastOutput: truncate(line),
    }));

    const elapsed = now - state.lastEmitAt;
    state.pendingLine = line;
    state.pendingCount = (state.pendingCount || 0) + 1;

    if (elapsed >= streamRateLimitMs && !state.debounceTimer) {
      emitStreamAlert(monitorId, state);
      return;
    }
    if (!state.debounceTimer) {
      const wait = Math.max(10, streamRateLimitMs - elapsed);
      state.debounceTimer = setTimeout(() => emitStreamAlert(monitorId, state), wait);
      state.debounceTimer.unref?.();
    }
  }

  function startStreamProcess(monitor, existingState) {
    const state = existingState || {
      target: monitor.target,
      cwd: monitor.cwd || null,
      child: null,
      startedAt: 0,
      backoffMs: streamInitialBackoffMs,
      lastEmitAt: 0,
      pendingLine: null,
      pendingCount: 0,
      debounceTimer: null,
      restartTimer: null,
      stopping: false,
    };
    state.restartTimer = null;
    state.target = monitor.target;
    state.cwd = monitor.cwd || null;
    state.startedAt = Date.now();

    const cwd = resolveWorkingDir(monitor.cwd);
    const child = spawn(String(monitor.target || ""), {
      shell: true,
      cwd,
      env: childEnv,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    state.child = child;
    streams.set(monitor.id, state);

    updateMonitorFields(monitor.id, (curr) => ({
      ...curr,
      status: "running",
    }));

    let stdoutBuffer = "";
    let lastStderr = "";

    child.stdout?.on("data", (chunk) => {
      stdoutBuffer += chunk.toString("utf8");
      let nl = stdoutBuffer.indexOf("\n");
      while (nl !== -1) {
        const line = stdoutBuffer.slice(0, nl).replace(/\r$/, "");
        stdoutBuffer = stdoutBuffer.slice(nl + 1);
        handleStreamLine(monitor.id, state, line);
        nl = stdoutBuffer.indexOf("\n");
      }
      if (stdoutBuffer.length > 16_384) {
        handleStreamLine(monitor.id, state, stdoutBuffer);
        stdoutBuffer = "";
      }
    });

    child.stderr?.on("data", (chunk) => {
      const text = chunk.toString("utf8").trim();
      if (text) lastStderr = text.split(/\r?\n/).pop() || text;
    });

    child.on("error", (error) => {
      lastStderr = error?.message || String(error);
    });

    child.on("close", (code, signal) => {
      if (stdoutBuffer.trim()) {
        handleStreamLine(monitor.id, state, stdoutBuffer);
        stdoutBuffer = "";
      }
      state.child = null;
      if (stopped || state.stopping) return;

      const current = readMonitors().find((m) => m.id === monitor.id);
      if (!current || !current.enabled) {
        streams.delete(monitor.id);
        return;
      }

      const aliveMs = Date.now() - state.startedAt;
      if (aliveMs > streamResetAfterMs) {
        state.backoffMs = streamInitialBackoffMs;
      }
      const delay = state.backoffMs;
      state.backoffMs = Math.min(streamMaxBackoffMs, state.backoffMs * 2);

      const exitDesc = lastStderr
        ? `Exited (${code ?? signal}): ${lastStderr}`
        : `Exited (${code ?? signal}), restarting in ${Math.max(1, Math.round(delay / 1000))}s`;

      updateMonitorFields(monitor.id, (curr) => ({
        ...curr,
        ...failingFields(curr, code === 0 ? "ended" : "failing", Date.now()),
        // Ending well again and again, a command has nothing left to watch.
        endedCount: code === 0 && aliveMs <= streamResetAfterMs ? (curr.endedCount ?? 0) + 1 : 0,
        status: "restarting",
        lastCheckedAt: Date.now(),
        lastOutput: truncate(exitDesc),
      }));

      state.restartTimer = setTimeout(() => {
        if (stopped || state.stopping) return;
        const latest = readMonitors().find((m) => m.id === monitor.id);
        if (!latest || !latest.enabled) {
          streams.delete(monitor.id);
          return;
        }
        startStreamProcess(latest, state);
      }, delay);
      state.restartTimer.unref?.();
    });
  }

  function reconcileStreams() {
    if (stopped) return;
    const monitors = readMonitors();
    const activeStreamIds = new Set();

    for (const mon of monitors) {
      if (mon.kind !== "stream" || !mon.enabled || mon.keep) continue;
      activeStreamIds.add(mon.id);
      const existing = streams.get(mon.id);
      // Up long enough to call it working again.
      if (existing?.child && (mon.failingSince || mon.endedCount) && Date.now() - existing.startedAt > streamResetAfterMs) {
        updateMonitorFields(mon.id, (curr) => ({ ...curr, failingSince: null, failCount: 0, endedCount: 0 }));
      }
      if (existing) {
        if (existing.target !== mon.target || (existing.cwd || null) !== (mon.cwd || null)) {
          stopStream(mon.id);
          startStreamProcess(mon, null);
        } else if (!existing.child && !existing.restartTimer) {
          startStreamProcess(mon, existing);
        }
      } else {
        startStreamProcess(mon, null);
      }
    }

    for (const id of [...streams.keys()]) {
      if (!activeStreamIds.has(id)) {
        stopStream(id);
      }
    }
  }

  async function tick() {
    if (stopped) return;
    flushEvents();
    reconcileStreams();
    if (!options.routinesReady || options.routinesReady()) {
      routines.tick(maxConcurrent);
      kept?.tick();
    }

    const now = Date.now();
    const monitors = readMonitors();
    const due = [];

    for (const mon of monitors) {
      if (!mon.enabled || inFlight.has(mon.id) || mon.kind === "stream") continue;
      if (mon.kind === "reminder") {
        if (now >= (mon.fireAt || 0)) due.push(mon);
        continue;
      }
      const everyMs = Math.max(15, Number(mon.intervalSec) || 60) * 1000;
      const intervalMs = mon.kind === "http" && mon.failCount === 1 ? Math.min(everyMs, RECHECK_MS) : everyMs;
      if (mon.lastCheckedAt == null || now - mon.lastCheckedAt >= intervalMs) {
        due.push(mon);
      }
    }

    const availableSlots = Math.max(0, maxConcurrent - inFlight.size);
    const batch = due.slice(0, availableSlots);
    await Promise.allSettled(batch.map((mon) => runMonitorOnce(mon.id)));
  }

  function buildValidatedMonitor(params) {
    const name = singleLine("name", params.name, 140);
    const kind = String(params.kind || "").trim();
    if (!VALID_KINDS.has(kind)) {
      throw new Error("kind must be http, command, stream or reminder");
    }
    const target = optionalText(params.target, 4000, false);
    const contains = optionalText(params.contains, 500, false);
    const now = Date.now();

    let intervalSec = null;
    let delaySec = null;
    let fireAt = null;
    let expectStatus = null;
    let cwd = null;
    let defaultNotifyOn = "failure";
    let status = "pending";

    if (kind === "http") {
      if (!target || !/^https?:\/\//i.test(target)) {
        throw new Error("http monitor requires an http:// or https:// target URL");
      }
      intervalSec = params.intervalSec !== undefined && params.intervalSec !== null
        ? Number(params.intervalSec)
        : (params.interval_sec !== undefined ? Number(params.interval_sec) : 60);
      if (!Number.isFinite(intervalSec) || intervalSec < 15) {
        throw new Error("intervalSec must be at least 15 seconds");
      }
      intervalSec = Math.floor(intervalSec);
      const rawStatus = params.expectStatus ?? params.expect_status;
      expectStatus = rawStatus !== undefined && rawStatus !== null && rawStatus !== "" ? Number(rawStatus) : 200;
      if (!Number.isInteger(expectStatus) || expectStatus < 100 || expectStatus > 599) {
        throw new Error("expectStatus must be between 100 and 599");
      }
    } else if (kind === "command") {
      if (!target) {
        throw new Error("command monitor requires a shell command target");
      }
      intervalSec = params.intervalSec !== undefined && params.intervalSec !== null
        ? Number(params.intervalSec)
        : (params.interval_sec !== undefined ? Number(params.interval_sec) : 60);
      if (!Number.isFinite(intervalSec) || intervalSec < 15) {
        throw new Error("intervalSec must be at least 15 seconds");
      }
      intervalSec = Math.floor(intervalSec);
      cwd = optionalText(params.cwd, 1024, false) || homeDir;
    } else if (kind === "stream") {
      if (!target) {
        throw new Error("stream monitor requires a shell command target");
      }
      cwd = optionalText(params.cwd, 1024, false) || homeDir;
      defaultNotifyOn = "always";
      status = "starting";
    } else if (kind === "reminder") {
      const rawDelay = params.delaySec ?? params.delay_sec;
      delaySec = Number(rawDelay);
      if (!Number.isFinite(delaySec) || delaySec < 5) {
        throw new Error("delaySec must be at least 5 seconds for reminder monitors");
      }
      delaySec = Math.floor(delaySec);
      fireAt = now + delaySec * 1000;
      defaultNotifyOn = "always";
      status = "scheduled";
    }

    const rawNotify = params.notifyOn ?? params.notify_on;
    const notifyOn = rawNotify ? String(rawNotify) : defaultNotifyOn;
    if (!VALID_NOTIFY_ON.has(notifyOn)) {
      throw new Error("notifyOn must be failure, change or always");
    }
    const urgent = typeof params.urgent === "boolean"
      ? params.urgent
      : (kind === "reminder" || kind === "stream" || notifyOn === "failure");

    const runId = optionalText(params.runId ?? params.run_id, 160, true);
    const workspacePath = optionalText(params.workspacePath ?? params.workspace_path, 1024, false);

    let stateless;
    if (params.stateless === undefined || params.stateless === null) {
      stateless = kind === "command" || kind === "http";
    } else if (typeof params.stateless !== "boolean") {
      throw new Error("stateless must be a boolean");
    } else {
      stateless = params.stateless;
    }

    const rawStateFile = params.stateFile !== undefined ? params.stateFile : params.state_file;
    let stateFile = null;
    if (rawStateFile !== undefined && rawStateFile !== null && rawStateFile !== "") {
      if (typeof rawStateFile !== "string") {
        throw new Error("stateFile must be a string path");
      }
      const cleanedStateFile = optionalText(rawStateFile, 1024, false);
      if (cleanedStateFile) {
        stateFile = path.isAbsolute(cleanedStateFile)
          ? cleanedStateFile
          : path.resolve(cwd || homeDir, cleanedStateFile);
      }
    }

    const rawMaxTicks = params.maxThreadTicks !== undefined
      ? params.maxThreadTicks
      : params.max_thread_ticks;
    let maxThreadTicks;
    if (rawMaxTicks === undefined) {
      maxThreadTicks = runId ? DEFAULT_MAX_THREAD_TICKS : null;
    } else if (rawMaxTicks === null) {
      maxThreadTicks = null;
    } else {
      const parsedTicks = Number(rawMaxTicks);
      if (!Number.isInteger(parsedTicks) || parsedTicks < 0) {
        throw new Error("maxThreadTicks must be a non-negative integer");
      }
      maxThreadTicks = parsedTicks;
    }

    return {
      id: shortId("mon"),
      name,
      kind,
      target,
      intervalSec,
      delaySec,
      fireAt,
      notifyOn,
      expectStatus,
      contains,
      cwd,
      urgent,
      stateless,
      stateFile,
      maxThreadTicks,
      totalTicks: 0,
      threadTicks: 0,
      suppressedTicks: 0,
      ...(runId ? { runId } : {}),
      ...(workspacePath ? { workspacePath } : {}),
      enabled: true,
      status,
      createdAt: now,
      lastCheckedAt: null,
      lastLatencyMs: null,
      lastOutput: null,
      lastHash: null,
    };
  }

  async function handleMonitorRpc(action, params = {}) {
    const isRoutine = action === "create" ? params.kind === "routine" : String(params.id).startsWith("routine_");
    if (action === "create" && readMonitors().length + routines.list().length >= MAX_MONITORS) {
      throw new Error(`Maximum of ${MAX_MONITORS} monitors reached`);
    }
    const result = isRoutine ? routines.handle(action, params) : await handleCheckRpc(action, params);
    if (action === "emit") return result;
    return { ...result, monitors: [...readMonitors(), ...routines.list()], history: readHistory(), routinesSupported: !!options.routineProject, keepSupported: !!kept };
  }

  async function handleCheckRpc(action, params) {
    const act = String(action || params.action || "list");

    if (act === "list") {
      reconcileStreams();
      return {};
    }

    if (act === "create") {
      const current = readMonitors();
      const created = buildValidatedMonitor(params);
      current.push(created);
      writeMonitors(current);

      let latest = created;
      if (created.kind === "http" || created.kind === "command") {
        latest = (await runMonitorOnce(created.id, { force: true })) || created;
      } else if (created.kind === "stream") {
        reconcileStreams();
        latest = readMonitors().find((m) => m.id === created.id) || created;
      }
      return { monitor: latest };
    }

    if (act === "keep") {
      // "Keep it going" on a chat's own watcher. The command is read from the
      // chat on this machine, never taken from the request.
      if (!kept) throw new Error("This machine cannot keep a chat's monitor");
      const workspaceId = singleLine("workspaceId", params.workspaceId, 160);
      const runId = singleLine("runId", params.runId, 160);
      const callId = singleLine("callId", params.callId, 200);
      const already = readMonitors().find((m) => m.keep && m.runId === runId && m.keep.callId === callId);
      if (already) return { monitor: already };
      const { command, cwd, until, name, dir } = options.keptChats.command({ workspaceId, runId, callId });
      const created = {
        ...buildValidatedMonitor({ name: name.slice(0, 140), kind: "stream", target: command, cwd, runId, workspacePath: dir, urgent: true, maxThreadTicks: null }),
        keep: { workspaceId, callId, until, phase: "watch", work: null, alertedAt: null },
      };
      // The chat hears first: with two copies running it would get the work twice.
      await options.keptChats.told(created);
      writeMonitors([...readMonitors(), created]);
      kept.tick();
      return { monitor: readMonitors().find((m) => m.id === created.id) };
    }

    if (act === "seen" || act === "stillNeeded") {
      // "seen": the user dealt with what it says now. "stillNeeded": it looks
      // finished but is not.
      const id = singleLine("id", params.id, 80);
      const updated = updateMonitorFields(id, (curr) => ({ ...curr, ...(act === "seen" ? { seenAt: Date.now() } : { stillNeeded: true }) }));
      if (!updated) throw new Error(`Monitor ${id} not found`);
      return { monitor: updated };
    }

    if (act === "toggle") {
      const id = singleLine("id", params.id, 80);
      const nextEnabled = Boolean(params.enabled);
      if (!nextEnabled) {
        stopStream(id);
      }
      const updated = updateMonitorFields(id, (curr) => {
        const now = Date.now();
        let nextStatus = curr.status;
        let nextFireAt = curr.fireAt;
        if (!nextEnabled) {
          if (curr.status !== "completed") nextStatus = "paused";
        } else if (curr.kind === "reminder") {
          nextStatus = "scheduled";
          if (!nextFireAt || nextFireAt <= now) {
            nextFireAt = now + Math.max(5, Number(curr.delaySec) || 60) * 1000;
          }
        } else if (curr.kind === "stream") {
          nextStatus = "starting";
        } else if (curr.status === "paused") {
          nextStatus = "pending";
        }
        return {
          ...curr,
          enabled: nextEnabled,
          status: nextStatus,
          fireAt: nextFireAt,
          failingSince: null,
          failCount: 0,
          endedCount: 0,
          ...(curr.keep ? { keep: { ...curr.keep, phase: "watch", work: null, alertedAt: null, deliveryError: null } } : {}),
        };
      });
      if (!updated) throw new Error(`Monitor ${id} not found`);
      reconcileStreams();
      kept?.tick();
      return { monitor: readMonitors().find((m) => m.id === id) || updated };
    }

    if (act === "runNow") {
      const id = singleLine("id", params.id, 80);
      const existing = readMonitors().find((m) => m.id === id);
      if (!existing) throw new Error(`Monitor ${id} not found`);
      const updated = await runMonitorOnce(id, { force: true });
      return { monitor: updated || existing };
    }

    if (act === "delete") {
      const id = singleLine("id", params.id, 80);
      stopStream(id);
      const monitors = readMonitors();
      const filtered = monitors.filter((m) => m.id !== id);
      if (filtered.length === monitors.length) {
        throw new Error(`Monitor ${id} not found`);
      }
      writeMonitors(filtered);
      kept?.tick();
      try {
        fs.unlinkSync(path.join(stateDir, `${id}.json`));
      } catch (error) {
        if (!error || error.code !== "ENOENT") {
          log(`monitors state cleanup: ${error.message}`);
        }
      }
      return { deleted: true };
    }

    if (act === "emit") {
      const event = appendEvent({
        title: params.title,
        body: params.body,
        subtitle: params.subtitle,
        level: params.level,
        url: params.url,
        dedupeKey: params.dedupeKey,
        source: params.source || "cli",
      });
      return { ok: true, event };
    }

    throw new Error(`Unknown monitor action: ${act}`);
  }

  function start() {
    if (stopped) stopped = false;
    kept?.start();
    if (!pollTimer) {
      pollTimer = setInterval(() => flushEvents(), eventPollMs);
      pollTimer.unref?.();
    }
    if (!tickTimer) {
      tickTimer = setInterval(() => {
        void tick().catch((err) => log(`monitors tick: ${err.message}`));
      }, tickMs);
      tickTimer.unref?.();
    }
    reconcileStreams();
    flushEvents();
  }

  function stop() {
    stopped = true;
    kept?.stop();
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (tickTimer) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
    for (const id of [...streams.keys()]) {
      stopStream(id);
    }
  }

  return {
    start,
    stop,
    tick,
    flushEvents,
    handleMonitorRpc,
    readMonitors,
    readHistory,
    readMonitorState,
  };
}
