// What every part of the app knows about the machine's monitors
// (cloud/worker/monitors.mjs): one list, read once a minute while the app is
// on screen, and which group of the Monitors page each one belongs to.

import { api } from "/app/core.js";

const POLL_MS = 60_000;
const WAITING_MS = 5 * 60_000;

/** The list as it was last read. `loaded` is false until the first answer. */
export const monitorsBox = { loaded: false, monitors: [], history: [], offline: false, keepSupported: false, routinesSupported: false, error: "" };
const subscribers = new Set();
let timer = null;
let reads = 0;

function take(res) {
  Object.assign(monitorsBox, {
    loaded: true, error: "",
    monitors: res.monitors ?? monitorsBox.monitors,
    history: res.history ?? monitorsBox.history,
    offline: res.homeOffline === true,
    keepSupported: res.keepSupported ?? monitorsBox.keepSupported,
    routinesSupported: res.routinesSupported ?? monitorsBox.routinesSupported,
  });
  publish();
}
export function publish() {
  for (const fn of subscribers) fn();
}
export function onMonitors(fn) {
  subscribers.add(fn);
  return () => subscribers.delete(fn);
}

export async function loadMonitors() {
  const read = ++reads;
  try {
    const res = await api("/api/app/monitors");
    // A button pressed meanwhile has the newer answer.
    if (read === reads) take(res);
  } catch (error) {
    if (read !== reads) return;
    monitorsBox.error = error.message;
    monitorsBox.loaded = true;
    publish();
  }
}

/** One button's action; the machine's answer is the new list. */
export async function actOnMonitor(action, params) {
  reads += 1;
  const res = await api("/api/app/monitors", { method: "POST", body: { ...params, action } });
  reads += 1;
  take(res);
  return res;
}

/** Reads now, then once a minute while the app is on screen. */
export function watchMonitors() {
  if (timer) return;
  timer = setInterval(() => { if (!document.hidden) void loadMonitors(); }, POLL_MS);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) void loadMonitors(); });
  void loadMonitors();
}

const TROUBLE = /\b(?:stopped|could ?n[o']t|could not|can't|cannot|failed|failure|unable|unavailable|broken|page-error|review before)\b/i;
const FILE_GONE = /no such file or directory|ENOENT|cannot find module|its folder is gone/i;
const ENDED = /\b(?:ended|finished|nothing left(?: to \w+)?)\.?$/i;

const firstLine = (text) => String(text ?? "").split("\n").map((l) => l.trim()).find(Boolean) ?? "";
/** What it last said, without the exit code in front. */
export const lastWords = (m) => firstLine(m.lastOutput).replace(/^exit \d+:?\s*/i, "").replace(/^Exited \([^)]*\):?\s*/i, "");

const seconds = (n) => (n % 86400 === 0 ? [n / 86400, "day"] : n % 3600 === 0 ? [n / 3600, "hour"] : n % 60 === 0 ? [n / 60, "minute"] : [n, "second"]);
export function cadence(sec) {
  if (sec === 604800) return "week";
  const [n, unit] = seconds(Number(sec) || 60);
  return n === 1 ? unit : `${n} ${unit}s`;
}

/**
 * The page's group for a monitor and the one plain line under its name:
 * `{ group, say }`. Groups: "needs" (you), "finished" (looks it), "fine",
 * "off" (paused or done) and "task" (a scheduled task).
 */
export function placeMonitor(m, now = Date.now()) {
  if (m.kind === "routine") {
    if (!m.enabled) return { group: "off", say: "Paused" };
    return m.status === "failing" ? { group: "needs", say: lastWords(m) } : { group: "task", say: `Every ${cadence(m.intervalSec)}` };
  }
  if (m.status === "completed") return { group: "off", say: "Done" };
  if (!m.enabled) return { group: "off", say: "Stopped" };
  if (m.kind === "reminder") return { group: "fine", say: "Reminder" };

  const words = lastWords(m);
  const seen = (at) => m.seenAt && m.seenAt >= at;
  if (m.keep) {
    if (m.failingSince && now - m.failingSince >= WAITING_MS && !seen(m.failingSince)) return { group: "needs", say: FILE_GONE.test(words) ? "The folder it runs in is gone" : `Can't start again. ${words}`.trim() };
    const since = m.keep.work?.since;
    if (since && now - since >= WAITING_MS && m.keep.alertedAt && !seen(since)) {
      return { group: "needs", say: m.keep.deliveryError ? `Work is waiting. ${m.keep.deliveryError}` : `Work has waited ${Math.round((now - since) / 60_000)} minutes` };
    }
    return { group: "fine", say: m.keep.phase === "watch" ? "Watching" : "Its chat is on it" };
  }

  // A machine that has not updated yet does not say since when.
  const crashed = m.status === "restarting" && !/^Exited \(0\)/.test(m.lastOutput ?? "");
  const failing = m.status === "failing" || crashed || Boolean(m.failingSince);
  const oneMiss = m.failCount === 1 && (m.kind === "http" || m.kind === "stream");
  if (!m.stillNeeded) {
    if (failing && FILE_GONE.test(m.lastOutput ?? "")) return { group: "finished", say: "The file it reads is gone" };
    if (m.status === "restarting" && !crashed && (m.endedCount ?? 3) >= 3) return { group: "finished", say: "It keeps finishing and starting again" };
    if (m.kind === "command" && !failing && ENDED.test(words)) return { group: "finished", say: words };
  }
  if (failing && !oneMiss && !seen(m.failingSince ?? m.lastCheckedAt)) return { group: "needs", say: words || "The check is failing" };
  if (m.kind === "stream" && !crashed && TROUBLE.test(words) && !seen(m.lastCheckedAt)) return { group: "needs", say: words };
  return { group: "fine", say: m.kind === "stream" ? "Watching" : `Checked every ${cadence(m.intervalSec)}` };
}

export const needsYouCount = () => monitorsBox.monitors.filter((m) => placeMonitor(m).group === "needs").length;
