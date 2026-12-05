// Unified notifications across Mac app, iPhone app, desktop browsers, and in-app toasts.
//
// - Deterministic per-agent IDs (`rudder.agent.<ws>.<run>`) coalesce updates in
//   Notification Center and clear automatically once an agent's prompt is answered
//   or its chat is opened on screen.
// - Cross-device system notifications (`rudder.sys.<id>`) deliver alerts from
//   monitors, reminders, agents (`notify_send`), CLI pings, and webhooks across
//   every signed-in device without replaying historical alerts on reload.
import { h, setText } from "/app/render.js";
import { api, app, ls, NATIVE, openExternal, PLATFORM, postNative, showError, toMs, toast } from "/app/core.js";

const NEEDS_KEY = "rudder.notify.needs";
const DONE_KEY = "rudder.notify.done";
const PLANE_KEY = "rudder.notify.plane";
const SOUND_KEY = "rudder.notify.sound";
const BROWSER_KEY = "rudder.notify.browser";
const REMINDER_KEY = "rudder.digestReminder";

const BELL_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>';

const listeners = new Set();
let nativeStatus = { authorized: false, denied: false, notDetermined: true, digestScheduled: ls.get(REMINDER_KEY) === "on" };
const deliveredNeedIds = new Set();
const clearedAgentIds = new Set();

// System notification state: seeded quietly on first state sync so reloading
// never re-announces historical items.
const bootAt = Date.now();
let systemSeeded = false;
const seenSystemIds = new Set();
const deliveredSystemNativeIds = new Set();
let audioCtx = null;

export const notifyNeedsEnabled = () => ls.get(NEEDS_KEY, true) !== false;
export const notifyDoneEnabled = () => ls.get(DONE_KEY, true) !== false;
export const notifyPlaneEnabled = () => ls.get(PLANE_KEY, true) !== false;
export const notifySoundEnabled = () => ls.get(SOUND_KEY, true) !== false;
export const notifyBrowserEnabled = () => ls.get(BROWSER_KEY, false) === true;

export function agentNotificationId(workspaceId, runId) {
  return `rudder.agent.${workspaceId}.${runId}`;
}

export function systemNotificationId(id) {
  return `rudder.sys.${id}`;
}

export function sourceLabel(source) {
  switch (String(source || "").toLowerCase()) {
    case "monitor": return "Monitor";
    case "reminder": return "Reminder";
    case "agent": return "Agent";
    case "webhook": return "Webhook";
    case "cli": return "CLI";
    case "test": return "Test ping";
    case "user": return "Broadcast";
    default: return "Rudder";
  }
}

function syncNativePrefs() {
  if (NATIVE?.notifications) {
    postNative({
      type: "notificationPrefs",
      needs: notifyNeedsEnabled(),
      done: notifyDoneEnabled(),
      plane: notifyPlaneEnabled(),
    });
  }
}

export function setNotifyNeeds(on) {
  ls.set(NEEDS_KEY, Boolean(on));
  syncNativePrefs();
  emit();
}

export function setNotifyDone(on) {
  ls.set(DONE_KEY, Boolean(on));
  syncNativePrefs();
  emit();
}

export function setNotifyPlane(on) {
  ls.set(PLANE_KEY, Boolean(on));
  syncNativePrefs();
  emit();
}

export function setNotifySound(on) {
  ls.set(SOUND_KEY, Boolean(on));
  emit();
}

export function setNotifyBrowser(on) {
  ls.set(BROWSER_KEY, Boolean(on));
  emit();
}

function emit() {
  for (const fn of listeners) fn();
}

if (typeof window !== "undefined") {
  window.rudderNotificationStatus = (st = {}) => {
    nativeStatus = {
      authorized: Boolean(st.authorized),
      denied: Boolean(st.denied),
      notDetermined: Boolean(st.notDetermined),
      digestScheduled: st.digestScheduled != null ? Boolean(st.digestScheduled) : nativeStatus.digestScheduled,
    };
    if (st.digestScheduled != null) {
      ls.set(REMINDER_KEY, st.digestScheduled ? "on" : st.denied ? "denied" : null);
    }
    emit();
  };
}

export function refreshNotificationStatus(request = false) {
  syncNativePrefs();
  if (NATIVE?.notifications) {
    postNative({ type: "notificationStatus", request: Boolean(request) });
  }
}

export function clearAgentNotification(workspaceId, runId) {
  const id = agentNotificationId(workspaceId, runId);
  const hadDelivered = deliveredNeedIds.delete(id);
  if (!hadDelivered && clearedAgentIds.has(id)) return;
  clearedAgentIds.add(id);
  if (NATIVE?.notifications) {
    postNative({ type: "clearNotifications", ids: [id, `${id}.done`] });
  }
}

export function syncActiveNeedNotifications(currentNeedIds) {
  const stale = [];
  for (const id of deliveredNeedIds) {
    if (!currentNeedIds.has(id)) {
      deliveredNeedIds.delete(id);
      stale.push(id);
    }
  }
  if (stale.length && NATIVE?.notifications) {
    postNative({ type: "clearNotifications", ids: stale });
  }
}

function canUseWebNotifications() {
  return !NATIVE && typeof window !== "undefined" && typeof window.Notification === "function";
}

/** Subtle WebAudio harmonic chime for foreground/background web notifications. */
export function playNotificationChime(urgent = false) {
  if (NATIVE || !notifySoundEnabled() || typeof window === "undefined") return;
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return;
  try {
    audioCtx ??= new Ctx();
    if (audioCtx.state === "suspended") {
      audioCtx.resume().catch(() => {});
    }
    const now = audioCtx.currentTime;
    const notes = urgent ? [587.33, 880] : [523.25, 659.25];
    notes.forEach((freq, idx) => {
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(freq, now + idx * 0.075);
      gain.gain.setValueAtTime(0.0001, now + idx * 0.075);
      gain.gain.exponentialRampToValueAtTime(urgent ? 0.055 : 0.035, now + idx * 0.075 + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + idx * 0.075 + 0.16);
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start(now + idx * 0.075);
      osc.stop(now + idx * 0.075 + 0.17);
    });
  } catch {
    // Audio playback may be blocked prior to user gesture; ignore quietly.
  }
}

function postWebNotification({ id, title, subtitle, body, path }) {
  if (!canUseWebNotifications() || !notifyBrowserEnabled() || Notification.permission !== "granted") return false;
  try {
    const fullBody = [subtitle, body].filter(Boolean).join(" · ");
    const n = new Notification(title, {
      body: fullBody,
      tag: id || undefined,
      icon: "/app/apple-touch-icon.png",
    });
    n.onclick = () => {
      window.focus();
      if (path) {
        if (/^https?:\/\//i.test(path)) openExternal(path);
        else app.navigate?.(path);
      }
      n.close();
    };
    return true;
  } catch {
    return false;
  }
}

export function dispatchAgentEvents(events, { markdownPreview, rowPreview, agentStatus, agentPath, chatInView, agentKey, navigate }) {
  const filtered = events.filter((e) => (e.kind === "needs" ? notifyNeedsEnabled() : notifyDoneEnabled()));
  if (!filtered.length) return;

  if (NATIVE?.notifications) {
    for (const { kind, p, a } of filtered) {
      const path = agentPath(p.workspaceId, a.id);
      const baseId = agentNotificationId(p.workspaceId, a.id);
      clearedAgentIds.delete(baseId);
      const id = kind === "needs" ? baseId : `${baseId}.done`;
      if (kind === "needs") deliveredNeedIds.add(id);
      const projLabel = p.name || p.repo || "Project";
      const reasonLabel = kind === "needs" ? agentStatus(a).label : "Finished";
      const subtitle = [projLabel, reasonLabel].filter(Boolean).join(" · ");
      const title = kind === "needs" ? `${a.title || "Agent"} needs you` : `${a.title || "Agent"} finished`;
      const preview = rowPreview(a);
      markdownPreview(preview.text || (kind === "needs" ? "Waiting for you" : "Task completed"), 180).then((body) => {
        if (chatInView(agentKey(p.workspaceId, a.id))) return;
        postNative({
          type: "notify",
          id,
          title,
          subtitle,
          body: body || (kind === "needs" ? "Waiting for you" : "Task completed"),
          path,
          threadId: `rudder.project.${p.workspaceId}`,
          urgent: kind === "needs",
        });
      });
    }
    if (PLATFORM === "ios" && typeof document !== "undefined" && !document.hidden) {
      showEventToast(filtered, { agentStatus, agentPath, navigate });
    }
    return;
  }

  if (typeof document !== "undefined" && document.hidden && canUseWebNotifications() && notifyBrowserEnabled() && Notification.permission === "granted") {
    for (const { kind, p, a } of filtered.slice(0, 3)) {
      const path = agentPath(p.workspaceId, a.id);
      const id = agentNotificationId(p.workspaceId, a.id);
      const projLabel = p.name || p.repo || "";
      const title = kind === "needs" ? `${a.title || "Agent"} needs you` : `${a.title || "Agent"} finished`;
      const preview = rowPreview(a);
      markdownPreview(preview.text || "", 160).then((body) => {
        postWebNotification({ id, title, subtitle: projLabel, body, path });
      });
    }
  }
  playNotificationChime(filtered.some((e) => e.kind === "needs"));
  showEventToast(filtered, { agentStatus, agentPath, navigate });
}

function showEventToast(events, { agentStatus, agentPath, navigate }) {
  const first = events.find((e) => e.kind === "needs") || events[0];
  const name = (a) => `"${(a.title || a.task || "An agent").replace(/\s+/g, " ").slice(0, 60)}"`;
  const needCount = events.filter((e) => e.kind === "needs").length;
  const text = events.length === 1
    ? (first.kind === "needs" ? `${name(first.a)} needs you: ${agentStatus(first.a).label}` : `${name(first.a)} finished`)
    : needCount ? `${needCount} ${needCount === 1 ? "agent needs" : "agents need"} you${events.length > needCount ? `, ${events.length - needCount} finished` : ""}`
      : `${events.length} agents finished`;
  toast(text, { action: { label: "Open", run: () => navigate(agentPath(first.p.workspaceId, first.a.id)) } });
}

/**
 * Sync cross-device notification items from `/api/app/state` (`state.notifications`).
 * Seeds seen IDs silently on initial load so page reloads never replay history,
 * fires native/web/toast alerts for newly arrived unread items, and clears native
 * banners when items are marked read on any device.
 */
export function syncSystemNotifications(notificationsSummary, { navigate } = {}) {
  const items = Array.isArray(notificationsSummary?.items) ? notificationsSummary.items : null;
  if (!items) return [];

  const currentUnreadNativeIds = new Set();
  for (const item of items) {
    if (item?.id && !item.readAt) {
      currentUnreadNativeIds.add(systemNotificationId(item.id));
    }
  }

  // Clear native Notification Center banners for items read or cleared on any device.
  if (deliveredSystemNativeIds.size) {
    const cleared = [];
    for (const nativeId of deliveredSystemNativeIds) {
      if (!currentUnreadNativeIds.has(nativeId)) {
        deliveredSystemNativeIds.delete(nativeId);
        cleared.push(nativeId);
      }
    }
    if (cleared.length && NATIVE?.notifications) {
      postNative({ type: "clearNotifications", ids: cleared });
    }
  }

  if (!systemSeeded) {
    systemSeeded = true;
    for (const item of items) {
      if (item?.id) seenSystemIds.add(item.id);
    }
    return [];
  }

  const freshUnread = [];
  for (const item of items) {
    if (!item?.id || seenSystemIds.has(item.id)) continue;
    seenSystemIds.add(item.id);
    const createdMs = toMs(item.createdAt) ?? bootAt;
    if (!item.readAt && createdMs >= bootAt - 15_000) {
      freshUnread.push(item);
    }
  }

  // Keep seen ID set bounded over long sessions.
  if (seenSystemIds.size > 600) {
    const keep = [...seenSystemIds].slice(-400);
    seenSystemIds.clear();
    for (const id of keep) seenSystemIds.add(id);
  }

  if (!freshUnread.length || !notifyPlaneEnabled()) {
    return [];
  }

  const nav = navigate || app.navigate;
  const openItem = (item) => {
    api("/api/app/notifications/read", { method: "POST", body: { id: item.id } })
      .then(() => app.refreshState?.())
      .catch(() => {});
    if (item.url) {
      if (/^https?:\/\//i.test(item.url)) openExternal(item.url);
      else nav?.(item.url);
      return;
    }
    import("/app/monitor-center.js")
      .then((m) => m.openMonitorCenter({ store: app.store, navigate: nav, tab: "inbox" }))
      .catch(() => {});
  };

  // Deliver oldest-first among newly arrived items, capped to 3 banners per tick.
  const toDeliver = freshUnread.slice(0, 3).reverse();

  if (NATIVE?.notifications) {
    for (const item of toDeliver) {
      const nativeId = systemNotificationId(item.id);
      const urgent = item.level === "urgent" || item.level === "warning";
      const subtitle = item.subtitle || sourceLabel(item.source);
      const appPath = item.url?.startsWith("/app") ? item.url : "/app";
      deliveredSystemNativeIds.add(nativeId);
      postNative({
        type: "notify",
        id: nativeId,
        title: item.title,
        subtitle,
        body: item.body || "",
        path: appPath,
        threadId: "rudder.monitors",
        urgent,
      });
    }
    if (typeof document !== "undefined" && !document.hidden) {
      const latest = freshUnread[0];
      const snippet = latest.body ? `${latest.title}: ${latest.body.replace(/\s+/g, " ").slice(0, 72)}` : latest.title;
      toast(snippet, {
        error: latest.level === "urgent",
        action: { label: latest.url ? "Open" : "View", run: () => openItem(latest) },
      });
    }
    return toDeliver;
  }

  const anyUrgent = toDeliver.some((item) => item.level === "urgent" || item.level === "warning");
  playNotificationChime(anyUrgent);

  if (typeof document !== "undefined" && document.hidden) {
    for (const item of toDeliver) {
      postWebNotification({
        id: systemNotificationId(item.id),
        title: item.title,
        subtitle: item.subtitle || sourceLabel(item.source),
        body: item.body || "",
        path: item.url || "/app",
      });
    }
  }

  const latest = freshUnread[0];
  const toastLine = latest.body
    ? `${latest.title} · ${latest.body.replace(/\s+/g, " ").slice(0, 72)}`
    : latest.title;
  toast(toastLine, {
    error: latest.level === "urgent",
    action: { label: latest.url ? "Open" : "View", run: () => openItem(latest) },
  });

  return toDeliver;
}

/** Reset internal seed state (for unit tests). */
export function resetSystemNotificationStateForTests() {
  systemSeeded = false;
  seenSystemIds.clear();
  deliveredSystemNativeIds.clear();
}

/**
 * Send a real cross-device test ping via `POST /api/app/notifications/send`
 * so Mac, iPhone, and open browsers all buzz simultaneously.
 */
export async function sendTestNotification() {
  if (canUseWebNotifications() && Notification.permission === "default") {
    try {
      const perm = await Notification.requestPermission();
      if (perm === "granted") setNotifyBrowser(true);
      emit();
    } catch { /* ignore */ }
  }

  const originLabel = PLATFORM === "ios"
    ? "Sent from iPhone"
    : PLATFORM === "mac"
      ? "Sent from Mac"
      : "Sent from Web";

  try {
    await api("/api/app/notifications/send", {
      method: "POST",
      body: {
        title: "Rudder cross-device ping",
        subtitle: originLabel,
        body: "Alerts from agents, monitors, reminders, and webhooks reach all of your devices.",
        level: "info",
        url: "/app/settings",
        source: "test",
      },
    });
    await app.refreshState?.();
    toast("Sent test ping across your devices");
  } catch (err) {
    // Fallback to local test banner if offline.
    if (NATIVE?.notifications) {
      postNative({
        type: "notify",
        id: "rudder.test",
        title: "Rudder notifications are working",
        subtitle: PLATFORM === "ios" ? "iPhone app" : "Mac app",
        body: "You will be notified when agents, monitors, or reminders trigger.",
        path: "/app/settings",
        threadId: "rudder.test",
        urgent: true,
      });
      toast("Sent local test notification");
      return;
    }
    showError(err);
  }
}

/** Settings > Notifications card for Mac, iPhone, and Web. */
export function NotificationsCard() {
  const wrap = h(`<div class="notif-settings"></div>`);

  const permBar = h(`<div class="card notif-perm" hidden>
    <div class="np-text"><span class="np-title"></span><span class="np-sub"></span></div>
    <button type="button" class="btn small accent np-act"></button>
  </div>`);

  const needsRow = h(`<button type="button" class="card set-switch" role="switch">
    <span class="ss-text"><span class="ss-name">Agent needs you</span><span class="ss-sub">Permission prompts, questions, plans, and 5-hour quota alerts</span></span>
    <span class="ss-track" aria-hidden="true"><span class="ss-knob"></span></span>
  </button>`);

  const doneRow = h(`<button type="button" class="card set-switch" role="switch">
    <span class="ss-text"><span class="ss-name">Agent finished</span><span class="ss-sub">Alert when a background agent completes or merges its task</span></span>
    <span class="ss-track" aria-hidden="true"><span class="ss-knob"></span></span>
  </button>`);

  const planeRow = h(`<button type="button" class="card set-switch" role="switch">
    <span class="ss-text"><span class="ss-name">Monitor & cross-device alerts</span><span class="ss-sub">HTTP checks, commands, streams, reminders, agent pings, and webhooks</span></span>
    <span class="ss-track" aria-hidden="true"><span class="ss-knob"></span></span>
  </button>`);

  const soundRow = h(`<button type="button" class="card set-switch" role="switch" hidden>
    <span class="ss-text"><span class="ss-name">Notification sound chime</span><span class="ss-sub">Play a subtle chime when alerts arrive in this browser</span></span>
    <span class="ss-track" aria-hidden="true"><span class="ss-knob"></span></span>
  </button>`);

  const digestRow = h(`<button type="button" class="card set-switch" role="switch" hidden>
    <span class="ss-text"><span class="ss-name">Morning digest at 9:01 AM</span><span class="ss-sub">Daily summary of what your agents shipped overnight</span></span>
    <span class="ss-track" aria-hidden="true"><span class="ss-knob"></span></span>
  </button>`);

  const browserRow = h(`<button type="button" class="card set-switch" role="switch" hidden>
    <span class="ss-text"><span class="ss-name">Desktop browser banners</span><span class="ss-sub">Show OS notifications when this browser tab is in the background</span></span>
    <span class="ss-track" aria-hidden="true"><span class="ss-knob"></span></span>
  </button>`);

  const testBtn = h(`<button type="button" class="btn block notif-test">${BELL_SVG}<span>Send test ping across devices</span></button>`);

  needsRow.addEventListener("click", () => setNotifyNeeds(!notifyNeedsEnabled()));
  doneRow.addEventListener("click", () => setNotifyDone(!notifyDoneEnabled()));
  planeRow.addEventListener("click", () => setNotifyPlane(!notifyPlaneEnabled()));
  soundRow.addEventListener("click", () => {
    const next = !notifySoundEnabled();
    setNotifySound(next);
    if (next) playNotificationChime(false);
  });
  digestRow.addEventListener("click", () => {
    const next = ls.get(REMINDER_KEY) !== "on";
    postNative({ type: "digestReminder", enabled: next });
  });
  browserRow.addEventListener("click", async () => {
    if (!canUseWebNotifications()) return;
    if (Notification.permission !== "granted") {
      const res = await Notification.requestPermission();
      if (res !== "granted") {
        toast("Allow notifications in your browser bar first", { error: true });
        paint();
        return;
      }
    }
    setNotifyBrowser(!notifyBrowserEnabled());
  });
  testBtn.addEventListener("click", async () => {
    testBtn.disabled = true;
    try {
      await sendTestNotification();
    } finally {
      testBtn.disabled = false;
    }
  });

  permBar.querySelector(".np-act").addEventListener("click", () => {
    if (NATIVE?.notifications) {
      if (nativeStatus.denied) postNative({ type: "openNotificationSettings" });
      else refreshNotificationStatus(true);
    } else if (canUseWebNotifications()) {
      Notification.requestPermission().then((res) => {
        if (res === "granted") setNotifyBrowser(true);
        paint();
      });
    }
  });

  function paint() {
    needsRow.setAttribute("aria-checked", String(notifyNeedsEnabled()));
    doneRow.setAttribute("aria-checked", String(notifyDoneEnabled()));
    planeRow.setAttribute("aria-checked", String(notifyPlaneEnabled()));

    soundRow.hidden = Boolean(NATIVE);
    if (!soundRow.hidden) {
      soundRow.setAttribute("aria-checked", String(notifySoundEnabled()));
    }

    digestRow.hidden = !NATIVE?.digest;
    if (!digestRow.hidden) {
      digestRow.setAttribute("aria-checked", String(ls.get(REMINDER_KEY) === "on"));
    }

    browserRow.hidden = !canUseWebNotifications();
    if (!browserRow.hidden) {
      browserRow.setAttribute("aria-checked", String(notifyBrowserEnabled() && Notification.permission === "granted"));
    }

    if (NATIVE?.notifications) {
      if (nativeStatus.denied) {
        permBar.hidden = false;
        setText(permBar.querySelector(".np-title"), "System notifications are turned off");
        setText(permBar.querySelector(".np-sub"), PLATFORM === "ios"
          ? "Turn on Allow Notifications for Rudder in iOS Settings."
          : "Turn on Rudder banners in macOS System Settings > Notifications.");
        permBar.querySelector(".np-act").hidden = false;
        setText(permBar.querySelector(".np-act"), "Open Settings");
      } else if (nativeStatus.notDetermined && !nativeStatus.authorized) {
        permBar.hidden = false;
        setText(permBar.querySelector(".np-title"), PLATFORM === "ios" ? "Enable iPhone notifications" : "Enable Mac notifications");
        setText(permBar.querySelector(".np-sub"), "Get instant banners with deep links straight to your agents and monitors.");
        permBar.querySelector(".np-act").hidden = false;
        setText(permBar.querySelector(".np-act"), "Allow");
      } else {
        permBar.hidden = true;
      }
    } else if (canUseWebNotifications() && Notification.permission === "denied") {
      permBar.hidden = false;
      setText(permBar.querySelector(".np-title"), "Browser notifications are blocked");
      setText(permBar.querySelector(".np-sub"), "Unblock notifications in your browser's site permissions to get background alerts.");
      permBar.querySelector(".np-act").hidden = true;
    } else {
      permBar.hidden = true;
    }
  }

  listeners.add(paint);
  refreshNotificationStatus(false);
  paint();
  wrap.append(permBar, needsRow, doneRow, planeRow, soundRow, digestRow, browserRow, testBtn);
  return {
    el: wrap,
    destroy() { listeners.delete(paint); },
  };
}

export const NotificationsSection = NotificationsCard;
