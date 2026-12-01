// Unified notifications across Mac app, iPhone app, desktop browsers, and in-app toasts.
//
// - Deterministic per-agent IDs (`rudder.agent.<ws>.<run>`) coalesce updates in
//   Notification Center and clear automatically once an agent's prompt is answered
//   or its chat is opened on screen.
// - Supports both "Agent needs you" (permissions, questions, plans, rate limits)
//   and "Agent finished" (completed or merged background runs).
import { h, icon, setText } from "/app/render.js";
import { app, ls, NATIVE, PLATFORM, postNative, toast } from "/app/core.js";

const NEEDS_KEY = "rudder.notify.needs";
const DONE_KEY = "rudder.notify.done";
const BROWSER_KEY = "rudder.notify.browser";
const REMINDER_KEY = "rudder.digestReminder";

const listeners = new Set();
let nativeStatus = { authorized: false, denied: false, notDetermined: true, digestScheduled: ls.get(REMINDER_KEY) === "on" };
const deliveredNeedIds = new Set();

export const notifyNeedsEnabled = () => ls.get(NEEDS_KEY, true) !== false;
export const notifyDoneEnabled = () => ls.get(DONE_KEY, true) !== false;
export const notifyBrowserEnabled = () => ls.get(BROWSER_KEY, false) === true;

export function agentNotificationId(workspaceId, runId) {
  return `rudder.agent.${workspaceId}.${runId}`;
}

function syncNativePrefs() {
  if (NATIVE?.notifications) {
    postNative({ type: "notificationPrefs", needs: notifyNeedsEnabled(), done: notifyDoneEnabled() });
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

export function setNotifyBrowser(on) {
  ls.set(BROWSER_KEY, Boolean(on));
  emit();
}

function emit() {
  for (const fn of listeners) fn();
}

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

export function refreshNotificationStatus(request = false) {
  syncNativePrefs();
  if (NATIVE?.notifications) {
    postNative({ type: "notificationStatus", request: Boolean(request) });
  }
}

export function clearAgentNotification(workspaceId, runId) {
  const id = agentNotificationId(workspaceId, runId);
  deliveredNeedIds.delete(id);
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
  return !NATIVE && typeof window.Notification === "function";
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
      if (path) app.navigate?.(path);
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
      const id = kind === "needs" ? agentNotificationId(p.workspaceId, a.id) : `${agentNotificationId(p.workspaceId, a.id)}.done`;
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
    // On iOS while foregrounded on a different screen, also show a compact toast with Open action.
    if (PLATFORM === "ios" && !document.hidden) {
      showEventToast(filtered, { agentStatus, agentPath, navigate });
    }
    return;
  }

  // Desktop / mobile web browser: fire Web Notification when tab is in background, plus in-app toast.
  if (document.hidden && canUseWebNotifications() && notifyBrowserEnabled() && Notification.permission === "granted") {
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

export function sendTestNotification() {
  const path = "/app/settings";
  if (NATIVE?.notifications) {
    postNative({
      type: "notify",
      id: "rudder.test",
      title: "Rudder notifications are working",
      subtitle: PLATFORM === "ios" ? "iPhone app" : "Mac app",
      body: "You will be notified when parallel agents need approval, ask a question, hit a limit, or finish.",
      path,
      threadId: "rudder.test",
      urgent: true,
    });
    toast("Sent test notification");
    return;
  }
  if (canUseWebNotifications()) {
    if (Notification.permission === "granted") {
      setNotifyBrowser(true);
      postWebNotification({
        id: "rudder.test",
        title: "Rudder notifications are working",
        subtitle: "Browser",
        body: "Background alerts are active when Rudder is in another tab.",
        path,
      });
      toast("Sent browser test notification");
      return;
    }
    Notification.requestPermission().then((perm) => {
      if (perm === "granted") {
        setNotifyBrowser(true);
        postWebNotification({
          id: "rudder.test",
          title: "Rudder notifications enabled",
          subtitle: "Browser",
          body: "You will be alerted when background agents need you or finish.",
          path,
        });
        toast("Browser notifications enabled");
      } else {
        toast("Browser notifications are blocked in site settings", { error: true });
      }
      emit();
    });
    return;
  }
  toast("In-app notifications are active");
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

  const digestRow = h(`<button type="button" class="card set-switch" role="switch" hidden>
    <span class="ss-text"><span class="ss-name">Morning digest at 9:01 AM</span><span class="ss-sub">Daily summary of what your agents shipped overnight</span></span>
    <span class="ss-track" aria-hidden="true"><span class="ss-knob"></span></span>
  </button>`);

  const browserRow = h(`<button type="button" class="card set-switch" role="switch" hidden>
    <span class="ss-text"><span class="ss-name">Desktop browser banners</span><span class="ss-sub">Show OS notifications when this browser tab is in the background</span></span>
    <span class="ss-track" aria-hidden="true"><span class="ss-knob"></span></span>
  </button>`);

  const testBtn = h(`<button type="button" class="btn block notif-test">${icon("bell") || icon("spark")}<span>Send test notification</span></button>`);

  needsRow.addEventListener("click", () => setNotifyNeeds(!notifyNeedsEnabled()));
  doneRow.addEventListener("click", () => setNotifyDone(!notifyDoneEnabled()));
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
  testBtn.addEventListener("click", () => sendTestNotification());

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
        setText(permBar.querySelector(".np-act"), "Open Settings");
      } else if (nativeStatus.notDetermined && !nativeStatus.authorized) {
        permBar.hidden = false;
        setText(permBar.querySelector(".np-title"), PLATFORM === "ios" ? "Enable iPhone notifications" : "Enable Mac notifications");
        setText(permBar.querySelector(".np-sub"), "Get instant banners with deep links straight to the agent chat.");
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
  wrap.append(permBar, needsRow, doneRow, digestRow, browserRow, testBtn);
  return {
    el: wrap,
    destroy() { listeners.delete(paint); },
  };
}
