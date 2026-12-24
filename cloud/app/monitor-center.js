// Cross-device Notification Inbox, Monitor Center, and Personal Webhook UI.
//
// Exports:
// - `monitorBellButton({ store, navigate })`: compact topbar button with live unread badge.
// - `openMonitorCenter({ store, navigate, tab })`: spacious 3-tab sheet (`inbox`, `monitors`, `send`).

import { copyText, escapeHtml, h, icon, setText } from "/app/render.js";
import { api, app, confirmDialog, openExternal, rel, showError, toMs, toast } from "/app/core.js";
import { inboxWithAdvice } from "./all-agents-state.js";
import { sendTestNotification, sourceLabel } from "/app/notifications.js";

const BELL_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>';
const PULSE_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 12h-4l-3 9L9 3l-3 9H2"/></svg>';

const bellSubscribers = new Set();
let activeCenter = null;

function broadcastSummary(summary) {
  for (const fn of bellSubscribers) {
    try { fn(summary); } catch { /* ignore */ }
  }
}

function formatDurationSec(sec) {
  const n = Number(sec) || 0;
  if (n <= 0) return "";
  if (n < 60) return `${n}s`;
  if (n % 3600 === 0) return `${n / 3600}h`;
  if (n % 60 === 0) return `${n / 60}m`;
  return `${Math.floor(n / 60)}m ${n % 60}s`;
}

function formatCountdown(targetMs) {
  const ms = toMs(targetMs);
  if (!ms) return "";
  const diffSec = Math.round((ms - Date.now()) / 1000);
  if (diffSec <= 0) return "due now";
  if (diffSec < 60) return `in ${diffSec}s`;
  if (diffSec < 3600) return `in ${Math.round(diffSec / 60)}m`;
  const hrs = Math.floor(diffSec / 3600);
  const mins = Math.round((diffSec % 3600) / 60);
  return mins > 0 ? `in ${hrs}h ${mins}m` : `in ${hrs}h`;
}

const routineIntervals = new Map([[3600, "Hourly"], [86400, "Daily"], [604800, "Weekly"]]);

// datetime-local uses wall time. Send the selected instant in epoch milliseconds.
function localMinute(ms) {
  return new Date(ms - new Date(ms).getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

function monitorStatusInfo(mon) {
  if (!mon.enabled && mon.status !== "completed") {
    return { cls: "paused", label: "Paused" };
  }
  switch (mon.status) {
    case "queued":
      return { cls: "scheduled", label: "Queued" };
    case "delivered":
      return { cls: "healthy", label: "Delivered" };
    case "skipped":
      return { cls: "warning", label: "Skipped" };
    case "healthy":
      return { cls: "healthy", label: "Healthy" };
    case "running":
      return { cls: "healthy", label: "Running" };
    case "failing":
      return { cls: "failing", label: "Failing" };
    case "restarting":
      return { cls: "warning", label: "Restarting" };
    case "completed":
      return { cls: "completed", label: "Completed" };
    case "scheduled":
      return { cls: "scheduled", label: "Scheduled" };
    case "paused":
      return { cls: "paused", label: "Paused" };
    default:
      return { cls: "scheduled", label: mon.kind === "stream" ? "Starting" : "Pending" };
  }
}

function monitorCadenceLabel(mon) {
  if (mon.kind === "routine") {
    const frequency = routineIntervals.get(mon.intervalSec);
    const when = new Date(mon.nextRunAt).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
    return mon.enabled ? `${frequency} · next ${when}` : frequency;
  }
  if (mon.kind === "stream") {
    return mon.enabled ? "Live stdout stream" : "Stream paused";
  }
  if (mon.kind === "reminder") {
    if (mon.status === "completed") {
      return mon.lastCheckedAt ? `Fired ${rel(mon.lastCheckedAt)}` : "Completed";
    }
    if (!mon.enabled) return "Reminder paused";
    return mon.fireAt ? `Fires ${formatCountdown(mon.fireAt)}` : "Scheduled";
  }
  const every = `Every ${formatDurationSec(mon.intervalSec || 60)}`;
  if (!mon.enabled) return `${every} · paused`;
  if (mon.lastCheckedAt) {
    const nextMs = toMs(mon.lastCheckedAt) + (Number(mon.intervalSec) || 60) * 1000;
    return `${every} · next ${formatCountdown(nextMs)}`;
  }
  return every;
}

function kindBadgeLabel(kind) {
  switch (kind) {
    case "http": return "HTTP";
    case "command": return "CMD";
    case "stream": return "STREAM";
    case "reminder": return "REMINDER";
    default: return String(kind || "CHECK").toUpperCase();
  }
}

/**
 * Compact topbar bell button with live unread pill.
 * Returns the `<button>` element directly with `.update(state)` and `.el` attached.
 */
export function monitorBellButton({ store, navigate } = {}) {
  const btn = h(`<button type="button" class="icon-btn mc-bell-btn" aria-label="Notifications and monitors" title="Notifications & Monitors">
    ${BELL_SVG}
    <span class="mc-bell-badge" hidden>0</span>
  </button>`);
  const badge = btn.querySelector(".mc-bell-badge");

  function applySummary(summary) {
    const count = Number(summary?.unreadCount) || 0;
    const items = Array.isArray(summary?.items) ? summary.items : [];
    const hasUrgent = items.some((it) => !it.readAt && (it.level === "urgent" || it.level === "warning"));
    badge.hidden = count <= 0;
    if (count > 0) {
      setText(badge, count > 99 ? "99+" : String(count));
    }
    btn.classList.toggle("has-unread", count > 0);
    btn.classList.toggle("has-urgent", hasUrgent);
    btn.setAttribute(
      "aria-label",
      count > 0 ? `Notifications and monitors (${count} unread)` : "Notifications and monitors",
    );
  }

  function update(state) {
    const next = state?.notifications ?? store?.state?.notifications ?? null;
    applySummary(next);
  }

  btn.addEventListener("click", () => {
    openMonitorCenter({ store, navigate, tab: "inbox" });
  });

  bellSubscribers.add(applySummary);
  update(store?.state);

  btn.el = btn;
  btn.update = update;
  btn.destroy = () => bellSubscribers.delete(applySummary);
  return btn;
}

/**
 * Opens the cross-device Notification & Monitor Center sheet.
 */
export function openMonitorCenter({ store, navigate, tab = "inbox", workspaceId } = {}) {
  const nav = navigate || app.navigate;
  const st = store || app.store;

  if (activeCenter && activeCenter.dlg?.isConnected) {
    activeCenter.setTab(tab);
    activeCenter.refreshAll();
    return activeCenter;
  }

  const stateSummary = st?.state?.notifications || { unreadCount: 0, items: [] };
  let activeTab = "inbox";
  let inboxFilter = "all"; // "all" | "urgent" | "monitors"
  let items = Array.isArray(stateSummary.items) ? [...stateSummary.items] : [];
  let unreadCount = Number(stateSummary.unreadCount) || 0;
  let webhookUrl = "";

  let monitors = [];
  let monitorHistory = [];
  let homeOffline = false;
  let monitorsLoaded = false;
  let routinesSupported = false;
  let monitorError = "";
  let createOpen = false;
  let createKind = "http";
  const expandedMonitorIds = new Set();

  const dlg = h(`<dialog class="sheet add-sheet mc-sheet" aria-label="Notifications and Monitors">
    <div class="dialog mc-dialog">
      <div class="sheet-grab"></div>
      <div class="add-head mc-head">
        <div class="mc-head-titles">
          <h3>Notifications & Monitors</h3>
          <span class="mc-head-sub">Synced across your phone, Mac, and browser</span>
        </div>
        <button type="button" class="icon-btn" data-act="close" aria-label="Close">${icon("x")}</button>
      </div>

      <div class="seg modes mc-tabs" role="tablist">
        <button type="button" role="tab" data-tab="inbox" aria-selected="true">
          <span>Inbox</span>
          <span class="mc-tab-pill" data-role="inbox-badge" hidden>0</span>
        </button>
        <button type="button" role="tab" data-tab="monitors" aria-selected="false">
          <span>Monitors</span>
          <span class="mc-tab-pill subtle" data-role="monitors-badge" hidden>0</span>
        </button>
        <button type="button" role="tab" data-tab="evals" aria-selected="false">
          <span>Evals</span>
        </button>
        <button type="button" role="tab" data-tab="send" aria-selected="false">
          <span>Send & Webhook</span>
        </button>
      </div>

      <div class="mc-body">
        <section class="mc-pane" data-pane="inbox"></section>
        <section class="mc-pane" data-pane="monitors" hidden></section>
        <section class="mc-pane" data-pane="evals" hidden></section>
        <section class="mc-pane" data-pane="send" hidden></section>
      </div>
    </div>
  </dialog>`);

  const inboxPane = dlg.querySelector('[data-pane="inbox"]');
  const monitorsPane = dlg.querySelector('[data-pane="monitors"]');
  const evalsPane = dlg.querySelector('[data-pane="evals"]');
  const sendPane = dlg.querySelector('[data-pane="send"]');
  const inboxBadge = dlg.querySelector('[data-role="inbox-badge"]');
  const monitorsBadge = dlg.querySelector('[data-role="monitors-badge"]');

  function syncStoreSummary(nextSummary) {
    if (!nextSummary) return;
    unreadCount = Number(nextSummary.unreadCount) || 0;
    if (Array.isArray(nextSummary.items)) {
      items = nextSummary.items;
    }
    if (st?.state) {
      st.state.notifications = {
        unreadCount,
        items: items.slice(0, 25),
      };
    }
    broadcastSummary({ unreadCount, items });
    paintBadges();
  }

  function paintBadges() {
    inboxBadge.hidden = unreadCount <= 0;
    if (unreadCount > 0) {
      setText(inboxBadge, unreadCount > 99 ? "99+" : String(unreadCount));
    }
    const activeMonCount = monitors.filter((m) => m.enabled && m.status !== "completed").length;
    monitorsBadge.hidden = activeMonCount <= 0;
    if (activeMonCount > 0) {
      setText(monitorsBadge, String(activeMonCount));
    }
    const failingAny = monitors.some((m) => m.enabled && m.status === "failing");
    monitorsBadge.classList.toggle("danger", failingAny);
  }

  /* ---------------------------------------------------------------------- */
  /* Tab 1: Inbox                                                           */
  /* ---------------------------------------------------------------------- */

  const inboxToolbar = h(`<div class="mc-toolbar">
    <div class="mc-filters" role="group" aria-label="Filter notifications">
      <button type="button" class="mc-chip on" data-filter="all">All</button>
      <button type="button" class="mc-chip" data-filter="urgent">Urgent</button>
      <button type="button" class="mc-chip" data-filter="monitors">Monitors</button>
    </div>
    <div class="mc-actions">
      <button type="button" class="mc-link-btn" data-act="test-ping">Send test ping</button>
      <button type="button" class="mc-link-btn" data-act="read-all">Mark all read</button>
      <button type="button" class="mc-link-btn danger" data-act="clear-all">Clear</button>
    </div>
  </div>`);

  const inboxList = h(`<div class="mc-list"></div>`);
  inboxPane.append(inboxToolbar, inboxList);

  inboxToolbar.addEventListener("click", async (e) => {
    const fBtn = e.target.closest("[data-filter]");
    if (fBtn) {
      inboxFilter = fBtn.dataset.filter;
      for (const b of inboxToolbar.querySelectorAll("[data-filter]")) {
        b.classList.toggle("on", b.dataset.filter === inboxFilter);
      }
      paintInbox();
      return;
    }
    const act = e.target.closest("[data-act]")?.dataset.act;
    if (act === "test-ping") {
      await sendTestNotification();
      await loadNotifications();
    } else if (act === "read-all") {
      try {
        const res = await api("/api/app/notifications/read", { method: "POST", body: { all: true } });
        syncStoreSummary(res);
        await loadNotifications();
      } catch (err) {
        showError(err);
      }
    } else if (act === "clear-all") {
      if (!items.length) return;
      try {
        const res = await api("/api/app/notifications/clear", { method: "POST", body: {} });
        items = [];
        syncStoreSummary({ unreadCount: 0, items: [] });
        if (res) paintInbox();
      } catch (err) {
        showError(err);
      }
    }
  });

  function filteredInboxItems() {
    const rows = inboxWithAdvice(items, st?.state);
    if (inboxFilter === "urgent") {
      return rows.filter(({ item, first }) => first || item.level === "urgent" || item.level === "warning");
    }
    if (inboxFilter === "monitors") {
      return rows.filter(({ item }) => item.source === "monitor" || item.source === "reminder");
    }
    return rows;
  }

  function paintInbox() {
    paintBadges();
    inboxToolbar.querySelector('[data-act="read-all"]').disabled = unreadCount === 0;
    inboxToolbar.querySelector('[data-act="clear-all"]').disabled = items.length === 0;

    const visible = filteredInboxItems();
    inboxList.replaceChildren();

    if (!visible.length) {
      const empty = h(`<div class="card mc-empty">
        <div class="mc-empty-icon">${BELL_SVG}</div>
        <div class="mc-empty-title">${inboxFilter === "all" ? "Your cross-device inbox is clear" : "No matching notifications"}</div>
        <div class="mc-empty-sub">Agents calling <code>notify_send</code>, background monitors, timed reminders, and your personal webhook all deliver here and across your devices.</div>
        <div class="mc-empty-btns">
          <button type="button" class="btn small" data-empty="test">Send test ping</button>
          <button type="button" class="btn small accent" data-empty="monitor">New monitor</button>
        </div>
      </div>`);
      empty.querySelector('[data-empty="test"]').addEventListener("click", async () => {
        await sendTestNotification();
        await loadNotifications();
      });
      empty.querySelector('[data-empty="monitor"]').addEventListener("click", () => {
        createKind = "http";
        createOpen = true;
        setTab("monitors");
      });
      inboxList.appendChild(empty);
      return;
    }

    for (const { item, label } of visible) {
      const unread = !item.readAt;
      const level = item.level || "info";
      const row = h(`<div class="card mc-item${unread ? " unread" : ""}" data-level="${escapeHtml(level)}">
        <span class="mc-dot" data-level="${escapeHtml(level)}" aria-hidden="true"></span>
        <div class="mc-item-main">
          <div class="mc-item-top">
            <span class="mc-item-title">${escapeHtml(item.title)}</span>
            <span class="mc-src-badge" data-source="${escapeHtml(item.source || "agent")}">${escapeHtml(sourceLabel(item.source))}</span>
            <span class="mc-time">${escapeHtml(rel(item.createdAt) || "now")}</span>
          </div>
          ${label ? `<div class="mc-item-sub">${escapeHtml(label)}</div>` : ""}
          ${item.subtitle ? `<div class="mc-item-sub">${escapeHtml(item.subtitle)}</div>` : ""}
          ${item.body ? `<div class="mc-item-body">${escapeHtml(item.body)}</div>` : ""}
        </div>
        ${unread ? `<button type="button" class="icon-btn mc-mark-read" title="Mark read" aria-label="Mark read">${icon("check")}</button>` : ""}
      </div>`);

      const markBtn = row.querySelector(".mc-mark-read");
      if (markBtn) {
        markBtn.addEventListener("click", async (e) => {
          e.stopPropagation();
          try {
            const res = await api("/api/app/notifications/read", { method: "POST", body: { id: item.id } });
            item.readAt = Date.now();
            syncStoreSummary(res);
            paintInbox();
          } catch (err) {
            showError(err);
          }
        });
      }

      row.addEventListener("click", async () => {
        if (!item.readAt) {
          item.readAt = Date.now();
          api("/api/app/notifications/read", { method: "POST", body: { id: item.id } })
            .then((res) => syncStoreSummary(res))
            .catch(() => {});
          paintInbox();
        }
        if (item.url) {
          if (/^https?:\/\//i.test(item.url)) {
            openExternal(item.url);
          } else {
            dlg.close();
            nav?.(item.url);
          }
        }
      });

      inboxList.appendChild(row);
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Tab 2: Monitors (Quick Create + Active + Recent History)               */
  /* ---------------------------------------------------------------------- */

  function paintMonitors() {
    paintBadges();
    // Keep the open form (including focus and any typed goal) through refreshes.
    if (createOpen && monitorsPane.querySelector("form")?.dataset.kind === createKind) return;
    const viewport = dlg.querySelector(".mc-body");
    const scrollTop = monitorsPane.querySelector(".mc-presets") ? viewport.scrollTop : 0;
    const focused = monitorsPane.contains(document.activeElement) ? document.activeElement : null;
    const rowId = focused?.closest("[data-monitor-id]")?.dataset.monitorId;
    monitorsPane.replaceChildren();
    if (createOpen) {
      viewport.scrollTop = 0;
      const projects = st?.state?.projects || [];
      const reason = createKind !== "routine" ? ""
        : !monitorsLoaded ? "Loading schedules..."
        : monitorError || (homeOffline ? "Wake your cloud machine to schedule a routine."
        : !routinesSupported ? "To use routines, go to Settings and choose Update now."
        : !projects.length ? "Add a project to schedule a routine." : "");
      if (reason) {
        const banner = h(`<div class="card mc-banner"><span>${escapeHtml(reason)}</span><button type="button" class="mc-link-btn">Back</button></div>`);
        banner.querySelector("button").addEventListener("click", () => { createOpen = false; paintMonitors(); });
        monitorsPane.appendChild(banner);
      } else {
        monitorsPane.appendChild(buildMonitorCreateCard(projects));
      }
      return;
    }

    const presetRow = h(`<div class="mc-presets">
      <button type="button" class="mc-preset mc-routine" data-preset="routine">${icon("refresh")}<span>Schedule routine</span><small>Run an agent hourly, daily or weekly</small>${icon("chevron")}</button>
      <button type="button" class="mc-preset" data-preset="http">${icon("globe")}<span>Health check URL</span></button>
      <button type="button" class="mc-preset" data-preset="command">${icon("terminal")}<span>Command check</span></button>
      <button type="button" class="mc-preset" data-preset="stream">${PULSE_SVG}<span>Event stream</span></button>
      <button type="button" class="mc-preset" data-preset="reminder">${BELL_SVG}<span>Remind me in 30m</span></button>
    </div>`);

    presetRow.addEventListener("click", (e) => {
      const p = e.target.closest("[data-preset]")?.dataset.preset;
      if (!p) return;
      createKind = p;
      createOpen = true;
      paintMonitors();
      monitorsPane.querySelector('[name="name"]')?.focus();
    });
    monitorsPane.appendChild(presetRow);

    if (homeOffline) {
      monitorsPane.appendChild(h(`<div class="card mc-banner">
        <span>Your Rudder Cloud machine is sleeping. Creating or running a monitor wakes it automatically.</span>
      </div>`));
    }

    // Active / Configured Monitors section
    const activeHead = h(`<div class="mc-sec-head">
      <span>Routines &amp; monitors</span>
      <div class="mc-sec-right">
        <span class="mc-sec-count">${monitors.length}</span>
        <button type="button" class="mc-link-btn" data-act="refresh-monitors">Refresh</button>
      </div>
    </div>`);
    activeHead.querySelector('[data-act="refresh-monitors"]').addEventListener("click", () => loadMonitors());
    monitorsPane.appendChild(activeHead);

    const activeBox = h(`<div class="mc-list"></div>`);
    if (!monitorsLoaded) {
      activeBox.appendChild(h(`<div class="mc-loading">Loading monitors...</div>`));
    } else if (monitorError || homeOffline) {
      activeBox.appendChild(h(`<div class="mc-subtle-note">${escapeHtml(monitorError || "Schedules unavailable while offline.")}</div>`));
    } else if (!monitors.length) {
      activeBox.appendChild(h(`<div class="card mc-empty compact">
        <div class="mc-empty-title">No routines or monitors yet</div>
        <div class="mc-empty-sub">Schedule a goal for an agent or choose a check above.</div>
      </div>`));
    } else {
      for (const mon of monitors) {
        activeBox.appendChild(buildMonitorRow(mon));
      }
    }
    monitorsPane.appendChild(activeBox);

    // Recent Fired History section below Active Monitors
    const combinedHistory = buildCombinedHistory();
    const histHead = h(`<div class="mc-sec-head" style="margin-top:18px">
      <span>Recent History</span>
      <span class="mc-sec-count">${combinedHistory.length}</span>
    </div>`);
    monitorsPane.appendChild(histHead);

    const histBox = h(`<div class="mc-list"></div>`);
    if (!combinedHistory.length) {
      histBox.appendChild(h(`<div class="mc-subtle-note">Triggered monitor alerts and completed reminders will appear here.</div>`));
    } else {
      for (const entry of combinedHistory.slice(0, 15)) {
        histBox.appendChild(h(`<div class="card mc-hist-row">
          <span class="mc-dot" data-level="${escapeHtml(entry.level || "info")}" aria-hidden="true"></span>
          <div class="mc-hist-main">
            <div class="mc-hist-top">
              <span class="mc-hist-title">${escapeHtml(entry.title)}</span>
              <span class="mc-time">${escapeHtml(rel(entry.ts) || "now")}</span>
            </div>
            ${entry.body ? `<div class="mc-hist-body">${escapeHtml(entry.body)}</div>` : ""}
          </div>
        </div>`));
      }
    }
    monitorsPane.appendChild(histBox);
    viewport.scrollTop = scrollTop;
    if (rowId) {
      const row = monitorsPane.querySelector(`[data-monitor-id="${CSS.escape(rowId)}"]`);
      const action = focused.dataset.monAct;
      row?.querySelector(action ? `[data-mon-act="${action}"]` : ".mc-mon-summary")?.focus({ preventScroll: true });
    } else if (focused?.dataset.preset) {
      presetRow.querySelector(`[data-preset="${focused.dataset.preset}"]`)?.focus({ preventScroll: true });
    } else if (focused?.dataset.act === "refresh-monitors") {
      activeHead.querySelector("button").focus({ preventScroll: true });
    }
  }

  function buildCombinedHistory() {
    if (monitorHistory.length) return monitorHistory;
    return items
      .filter((it) => it.source === "monitor" || it.source === "reminder")
      .map((it) => ({
        id: it.id,
        level: it.level,
        title: it.title,
        body: it.body,
        ts: it.createdAt,
      }));
  }

  function buildMonitorCreateCard(projects) {
    const routine = createKind === "routine";
    const now = Date.now();
    const first = new Date(now + 10 * 60000);
    first.setHours(first.getHours() + 1, 0, 0, 0);
    const isHttp = createKind === "http";
    const isCmd = createKind === "command";
    const isStream = createKind === "stream";
    const isRem = createKind === "reminder";

    const submitLabel = routine ? "Schedule routine" : isRem ? "Create reminder" : "Create monitor";
    const card = h(`<form class="card mc-create-card" data-kind="${createKind}">
      <div class="mc-create-head">
        ${routine ? "<strong>Schedule routine</strong>" : `<div class="mc-kind-tabs" role="tablist">
          <button type="button" class="${isHttp ? "on" : ""}" data-kind="http">HTTP URL</button>
          <button type="button" class="${isCmd ? "on" : ""}" data-kind="command">Command</button>
          <button type="button" class="${isStream ? "on" : ""}" data-kind="stream">Stream</button>
          <button type="button" class="${isRem ? "on" : ""}" data-kind="reminder">Reminder</button>
        </div>`}
        <button type="button" class="mc-link-btn" data-act="cancel-create">Cancel</button>
      </div>

      <label class="mc-field">
        <span>Name</span>
        <input class="input" name="name" required maxlength="140" placeholder="${
          routine ? "Review recent changes" : isHttp ? "Prod API health" : isCmd ? "Check build queue" : isStream ? "Watch error stream" : "Check ad review"
        }">
      </label>

      ${routine ? `
        <label class="mc-field">
          <span>Project</span>
          <select class="input" name="workspaceId" required>
            <option value="">Choose a project</option>
            ${projects.map((p) => `<option value="${escapeHtml(p.workspaceId)}" ${p.workspaceId === workspaceId || projects.length === 1 ? "selected" : ""}>${escapeHtml(p.name || p.repo)}</option>`).join("")}
          </select>
        </label>
        <label class="mc-field">
          <span>Goal</span>
          <textarea class="input mc-textarea" name="target" rows="3" required maxlength="4000" placeholder="Review yesterday’s changes for regressions and summarize any risks."></textarea>
        </label>
        <div class="mc-grid-2">
          <label class="mc-field">
            <span>Repeat</span>
            <select class="input" name="intervalSec">
              ${[...routineIntervals].map(([secs, label]) => `<option value="${secs}" ${secs === 86400 ? "selected" : ""}>${label}</option>`).join("")}
            </select>
          </label>
          <label class="mc-field">
            <span>First run (local time)</span>
            <input class="input" type="datetime-local" name="nextRunAt" min="${localMinute(now + 60000)}" max="${localMinute(now + 604800000)}" value="${localMinute(first.getTime())}" required>
          </label>
        </div>
        <div class="mc-subtle-note">Start within seven days. Runs repeat at fixed intervals, so local time can shift with daylight saving.</div>
        <div class="mc-subtle-note">Each run opens a new chat with the project’s default agent and uses your plan. Normal permissions apply.</div>
      ` : `<label class="mc-field">
        <span>${isHttp ? "Target URL" : isCmd ? "Shell command" : isStream ? "Long-running shell command" : "Note (optional)"}</span>
        <input class="input${isCmd || isStream ? " mono" : ""}" name="target" ${isRem ? "" : "required"} placeholder="${
          isHttp
            ? "https://api.example.com/health"
            : isCmd
              ? "curl -fsS http://127.0.0.1:3000/health"
              : isStream
                ? "tail -n 0 -F /var/log/app.log | grep --line-buffered ERROR"
                : "Optional context shown in the alert"
        }">
      </label>`}

      ${isHttp || isCmd ? `
        <div class="mc-grid-2">
          <label class="mc-field">
            <span>Interval (seconds)</span>
            <input class="input" type="number" name="intervalSec" min="15" max="86400" value="60">
          </label>
          <label class="mc-field">
            <span>Notify when</span>
            <select class="input" name="notifyOn">
              <option value="failure">Fails (+ recovery)</option>
              <option value="change">Output or status changes</option>
              <option value="always">Every check</option>
            </select>
          </label>
        </div>
      ` : ""}

      ${isHttp ? `
        <div class="mc-grid-2">
          <label class="mc-field">
            <span>Expected status</span>
            <input class="input" type="number" name="expectStatus" min="100" max="599" value="200">
          </label>
          <label class="mc-field">
            <span>Body contains (optional)</span>
            <input class="input" name="contains" placeholder="ok">
          </label>
        </div>
      ` : ""}

      ${isCmd || isStream ? `
        <label class="mc-field">
          <span>${isStream ? "Only alert when line contains (optional)" : "Stdout contains (optional)"}</span>
          <input class="input" name="contains" placeholder="${isStream ? "ERROR" : "healthy"}">
        </label>
      ` : ""}

      ${isRem ? `
        <div class="mc-field">
          <span>Fire after</span>
          <div class="mc-delay-row">
            <div class="mc-delay-chips">
              <button type="button" class="mc-chip" data-delay="300">5m</button>
              <button type="button" class="mc-chip" data-delay="900">15m</button>
              <button type="button" class="mc-chip on" data-delay="1800">30m</button>
              <button type="button" class="mc-chip" data-delay="3600">1h</button>
              <button type="button" class="mc-chip" data-delay="14400">4h</button>
            </div>
            <input class="input mc-delay-input" type="number" name="delaySec" min="5" max="604800" value="1800" aria-label="Delay in seconds">
          </div>
        </div>
      ` : ""}

      <div role="alert" class="mc-error" hidden></div>
      <div class="mc-create-foot">
        <label class="mc-urgent-toggle">
          <input type="checkbox" name="urgent" checked>
          <span>${routine ? "Urgent alert if launch fails" : "Urgent alert on phone &amp; desktop"}</span>
        </label>
        <button type="submit" class="btn primary small mc-submit-btn">${submitLabel}</button>
      </div>
    </form>`);

    for (const kBtn of card.querySelectorAll("[data-kind]")) {
      kBtn.addEventListener("click", () => {
        createKind = kBtn.dataset.kind;
        paintMonitors();
      });
    }
    card.querySelector('[data-act="cancel-create"]').addEventListener("click", () => {
      createOpen = false;
      paintMonitors();
    });

    const delayInput = card.querySelector('[name="delaySec"]');
    for (const dChip of card.querySelectorAll("[data-delay]")) {
      dChip.addEventListener("click", () => {
        if (delayInput) delayInput.value = dChip.dataset.delay;
        for (const c of card.querySelectorAll("[data-delay]")) {
          c.classList.toggle("on", c === dChip);
        }
      });
    }

    card.addEventListener("submit", async (e) => {
      e.preventDefault();
      const fd = new FormData(card);
      const submitBtn = card.querySelector(".mc-submit-btn");
      submitBtn.disabled = true;
      setText(submitBtn, "Creating...");

      const payload = {
        action: "create",
        kind: createKind,
        name: String(fd.get("name") || "").trim(),
        target: String(fd.get("target") || "").trim() || undefined,
        contains: String(fd.get("contains") || "").trim() || undefined,
        urgent: fd.get("urgent") === "on",
      };
      if (routine) {
        payload.workspaceId = fd.get("workspaceId");
        payload.intervalSec = Number(fd.get("intervalSec"));
        payload.nextRunAt = new Date(fd.get("nextRunAt")).getTime();
      }
      if (isHttp || isCmd) {
        payload.intervalSec = Number(fd.get("intervalSec")) || 60;
        payload.notifyOn = String(fd.get("notifyOn") || "failure");
      }
      if (isHttp) {
        payload.expectStatus = Number(fd.get("expectStatus")) || 200;
      }
      if (isRem) {
        payload.delaySec = Number(fd.get("delaySec")) || 1800;
      }

      const error = card.querySelector('[role="alert"]');
      error.hidden = true;
      try {
        if (routine && localMinute(payload.nextRunAt) !== fd.get("nextRunAt")) {
          throw new Error("Daylight saving skips this local time. Choose another time.");
        }
        const res = await api("/api/app/monitors", { method: "POST", body: payload });
        monitors = Array.isArray(res?.monitors) ? res.monitors : monitors;
        if (Array.isArray(res?.history)) monitorHistory = res.history;
        homeOffline = false;
        createOpen = false;
        toast(routine ? "Routine scheduled" : isRem ? "Reminder scheduled" : "Monitor active");
        paintMonitors();
        await app.refreshState?.();
      } catch (err) {
        error.hidden = false;
        setText(error, err.message);
        submitBtn.disabled = false;
        setText(submitBtn, submitLabel);
      }
    });

    return card;
  }

  function buildMonitorRow(mon) {
    const routine = mon.kind === "routine";
    const project = routine && st?.state?.projects?.find((p) => p.workspaceId === mon.workspaceId);
    const stInfo = monitorStatusInfo(mon);
    const expanded = expandedMonitorIds.has(mon.id);
    const cadence = monitorCadenceLabel(mon);
    const runLabel = mon.kind === "reminder"
      ? "Fire now"
      : mon.kind === "stream"
        ? "Restart"
        : "Run now";

    const row = h(`<div class="card mc-mon-card${expanded ? " open" : ""}">
      <button type="button" class="mc-mon-summary" aria-expanded="${expanded ? "true" : "false"}">
        <span class="mc-status-pill ${stInfo.cls}">${escapeHtml(stInfo.label)}</span>
        <div class="mc-mon-main">
          <div class="mc-mon-top">
            <span class="mc-mon-name">${escapeHtml(mon.name)}</span>
            <span class="mc-kind-badge">${escapeHtml(kindBadgeLabel(mon.kind))}</span>
          </div>
          ${routine ? `<div class="mc-mon-meta">${escapeHtml(project?.name || project?.repo || mon.workspaceId)}</div>` : ""}
          <div class="mc-mon-meta">${escapeHtml(cadence)}${!routine && mon.lastOutput ? ` · ${escapeHtml(mon.lastOutput)}` : ""}</div>
        </div>
        <span class="mc-caret">${icon("chevron")}</span>
      </button>
      <div class="mc-mon-details" ${expanded ? "" : "hidden"}>
        ${routine ? `<div class="mc-detail-line"><span class="mc-dl-k">Goal</span><span class="mc-dl-v mc-goal">${escapeHtml(mon.target)}</span></div>` : mon.target ? `<div class="mc-detail-line"><span class="mc-dl-k">${mon.kind === "http" ? "URL" : mon.kind === "reminder" ? "Note" : "Command"}</span><code class="mc-dl-v">${escapeHtml(mon.target)}</code></div>` : ""}
        ${mon.contains ? `<div class="mc-detail-line"><span class="mc-dl-k">Expects</span><code class="mc-dl-v">${escapeHtml(mon.contains)}</code></div>` : ""}
        ${mon.lastCheckedAt ? `<div class="mc-detail-line"><span class="mc-dl-k">${routine ? "Last attempt" : "Last checked"}</span><span class="mc-dl-v">${escapeHtml(rel(mon.lastCheckedAt))}${mon.lastLatencyMs != null ? ` (${mon.lastLatencyMs}ms)` : ""}</span></div>` : ""}
        ${mon.lastOutput ? `<pre class="mc-mon-output">${escapeHtml(mon.lastOutput)}</pre>` : ""}
        ${routine ? `<div class="mc-subtle-note">Run now uses your plan and keeps the schedule. Pausing or deleting only affects future runs.</div>` : ""}
        <div class="mc-mon-btns">
          ${routine && mon.lastRunId ? `<button type="button" class="btn small" data-mon-act="chat">Open last chat</button>` : ""}
          ${mon.status !== "completed" ? `<button type="button" class="btn small" data-mon-act="run" ${routine && mon.requestId ? "disabled" : ""}>${escapeHtml(runLabel)}</button>` : ""}
          <button type="button" class="btn small" data-mon-act="toggle" ${routine && !mon.enabled && mon.requestId ? "disabled" : ""}>${mon.enabled ? "Pause" : "Resume"}</button>
          <button type="button" class="btn small mc-danger-btn" data-mon-act="delete">Delete</button>
        </div>
      </div>
    </div>`);

    row.dataset.monitorId = mon.id;
    row.querySelector(".mc-mon-summary").addEventListener("click", () => {
      if (expandedMonitorIds.has(mon.id)) expandedMonitorIds.delete(mon.id);
      else expandedMonitorIds.add(mon.id);
      paintMonitors();
    });

    row.querySelector('[data-mon-act="chat"]')?.addEventListener("click", () => {
      dlg.close();
      nav(`/app/p/${encodeURIComponent(mon.workspaceId)}/a/${encodeURIComponent(mon.lastRunId)}`);
    });

    row.querySelector('[data-mon-act="run"]')?.addEventListener("click", async (e) => {
      const b = e.currentTarget;
      b.disabled = true;
      setText(b, "Running...");
      try {
        const res = await api("/api/app/monitors", { method: "POST", body: { action: "runNow", id: mon.id } });
        if (Array.isArray(res?.monitors)) monitors = res.monitors;
        if (Array.isArray(res?.history)) monitorHistory = res.history;
        if (!routine) toast(`Checked "${mon.name}"`);
        else void app.refreshState?.();
        paintMonitors();
        await loadNotifications();
      } catch (err) {
        showError(err);
        b.disabled = false;
        setText(b, runLabel);
      }
    });

    row.querySelector('[data-mon-act="toggle"]').addEventListener("click", async (e) => {
      const b = e.currentTarget;
      b.disabled = true;
      try {
        const res = await api("/api/app/monitors", {
          method: "POST",
          body: { action: "toggle", id: mon.id, enabled: !mon.enabled },
        });
        if (Array.isArray(res?.monitors)) monitors = res.monitors;
        if (Array.isArray(res?.history)) monitorHistory = res.history;
        paintMonitors();
      } catch (err) {
        showError(err);
        b.disabled = false;
      }
    });

    row.querySelector('[data-mon-act="delete"]').addEventListener("click", async (e) => {
      const b = e.currentTarget;
      b.disabled = true;
      try {
        const res = await api("/api/app/monitors", { method: "POST", body: { action: "delete", id: mon.id } });
        expandedMonitorIds.delete(mon.id);
        if (Array.isArray(res?.monitors)) monitors = res.monitors;
        toast(routine ? "Routine deleted" : "Monitor deleted");
        paintMonitors();
      } catch (err) {
        showError(err);
        b.disabled = false;
      }
    });

    return row;
  }

  /* ---------------------------------------------------------------------- */
  /* Tab 3: Send & Webhook                                                  */
  /* ---------------------------------------------------------------------- */

  function buildCurlSnippet(url) {
    const endpoint = url || `${location.origin}/api/public/notify/<token>`;
    return `curl -X POST '${endpoint}' \\\n  -H 'content-type: application/json' \\\n  -d '{"title":"Deploy ready","body":"All smoke checks passed","level":"success"}'`;
  }

  function paintSendPane() {
    sendPane.replaceChildren();

    const broadcastCard = h(`<form class="card mc-send-card">
      <div class="mc-card-title">Broadcast a ping now</div>
      <div class="mc-card-sub">Send a message immediately to your iPhone, Mac app, and open browser tabs.</div>
      <label class="mc-field">
        <span>Title</span>
        <input class="input" name="title" required maxlength="200" placeholder="Staging build ready to review">
      </label>
      <label class="mc-field">
        <span>Message (optional)</span>
        <textarea class="input mc-textarea" name="body" rows="2" maxlength="2000" placeholder="Tap to open Rudder or inspect the latest deploy."></textarea>
      </label>
      <div class="mc-create-foot">
        <label class="mc-urgent-toggle">
          <input type="checkbox" name="urgent">
          <span>Urgent banner & chime</span>
        </label>
        <button type="submit" class="btn primary small">Send to all my devices</button>
      </div>
    </form>`);

    broadcastCard.addEventListener("submit", async (e) => {
      e.preventDefault();
      const fd = new FormData(broadcastCard);
      const submitBtn = broadcastCard.querySelector('button[type="submit"]');
      submitBtn.disabled = true;
      try {
        const res = await api("/api/app/notifications/send", {
          method: "POST",
          body: {
            title: String(fd.get("title") || "").trim(),
            body: String(fd.get("body") || "").trim() || undefined,
            level: fd.get("urgent") === "on" ? "urgent" : "info",
            source: "user",
          },
        });
        broadcastCard.reset();
        syncStoreSummary(res);
        toast("Sent across all your devices");
        await loadNotifications();
      } catch (err) {
        showError(err);
      } finally {
        submitBtn.disabled = false;
      }
    });

    const curlText = buildCurlSnippet(webhookUrl);
    const webhookCard = h(`<div class="card mc-send-card">
      <div class="mc-card-title">Zero-setup personal webhook</div>
      <div class="mc-card-sub">Trigger cross-device Rudder notifications from any GitHub Action, cron job, or server script with one <code>curl</code> call.</div>
      <pre class="mc-webhook-pre">${escapeHtml(curlText)}</pre>
      <div class="mc-webhook-actions">
        <button type="button" class="btn small accent" data-wh="copy-curl">${icon("copy")}<span>Copy curl</span></button>
        <button type="button" class="btn small" data-wh="copy-url">Copy URL</button>
        <button type="button" class="btn small" data-wh="rotate">Rotate URL</button>
      </div>
    </div>`);

    webhookCard.querySelector('[data-wh="copy-curl"]').addEventListener("click", async () => {
      if (await copyText(buildCurlSnippet(webhookUrl))) {
        toast("Copied curl command");
      }
    });
    webhookCard.querySelector('[data-wh="copy-url"]').addEventListener("click", async () => {
      if (!webhookUrl) return;
      if (await copyText(webhookUrl)) {
        toast("Copied webhook URL");
      }
    });
    webhookCard.querySelector('[data-wh="rotate"]').addEventListener("click", async () => {
      const ok = await confirmDialog({
        title: "Rotate personal webhook URL?",
        body: "Scripts using your previous webhook URL will stop working until updated with the new URL.",
        confirm: "Rotate URL",
        danger: true,
      });
      if (!ok) return;
      try {
        const res = await api("/api/app/notifications/webhook/rotate", { method: "POST", body: {} });
        if (res?.webhookUrl) {
          webhookUrl = res.webhookUrl;
          paintSendPane();
          toast("Rotated personal webhook URL");
        }
      } catch (err) {
        showError(err);
      }
    });

    sendPane.append(broadcastCard, webhookCard);
  }

  /* ---------------------------------------------------------------------- */
  /* Data loading & tab switching                                           */
  /* ---------------------------------------------------------------------- */

  async function loadNotifications() {
    try {
      const res = await api("/api/app/notifications");
      if (res) {
        items = Array.isArray(res.items) ? res.items : [];
        unreadCount = Number(res.unreadCount) || 0;
        if (typeof res.webhookUrl === "string") {
          webhookUrl = res.webhookUrl;
        }
        syncStoreSummary({ unreadCount, items });
        paintInbox();
        if (activeTab === "send") paintSendPane();
      }
    } catch {
      // Keep cached summary rendered cleanly on transient network error.
    }
  }

  async function loadMonitors() {
    try {
      const res = await api("/api/app/monitors");
      monitorsLoaded = true;
      monitors = Array.isArray(res?.monitors) ? res.monitors : [];
      monitorHistory = Array.isArray(res?.history) ? res.history : [];
      homeOffline = Boolean(res?.homeOffline);
      routinesSupported = res?.routinesSupported === true;
      monitorError = "";
      paintBadges();
      if (activeTab === "monitors") paintMonitors();
    } catch (err) {
      monitorError = err.message;
      monitorsLoaded = true;
      if (activeTab === "monitors") paintMonitors();
    }
  }

  let evalsData = null;
  let evalCreateOpen = false;

  async function loadEvals() {
    try {
      evalsData = await api("/api/app/evals");
      if (activeTab === "evals") paintEvals();
    } catch {
      if (activeTab === "evals") {
        evalsPane.replaceChildren(h(`<div class="mc-empty">Evals are unavailable on this home.</div>`));
      }
    }
  }

  function paintEvals() {
    if (!evalsData) {
      evalsPane.replaceChildren(h(`<div class="mc-empty">Loading evals…</div>`));
      return;
    }
    const wrap = h(`<div style="display:flex;flex-direction:column;gap:12px"></div>`);
    const bar = h(`<div class="mc-toolbar">
      <span style="font-size:12px;color:var(--muted)">Passive evals grade tool calls &amp; turns in the background (Tier 1 rules + optional sampled Tier 2 LLM judge).</span>
      <button type="button" class="btn small accent mc-ev-new">${evalCreateOpen ? "Cancel" : "+ Custom eval"}</button>
    </div>`);
    bar.querySelector(".mc-ev-new").addEventListener("click", () => { evalCreateOpen = !evalCreateOpen; paintEvals(); });
    wrap.appendChild(bar);

    if (evalCreateOpen) {
      const form = h(`<div class="card" style="padding:12px;display:flex;flex-direction:column;gap:8px">
        <input class="input ev-name" placeholder="Eval name (e.g. Web search grounded)" maxlength="100">
        <input class="input ev-tools" placeholder="Tool match glob (e.g. search_web, WebSearch, or *)" value="search_web, WebSearch">
        <textarea class="input ev-rubric" rows="2" placeholder="Tier 2 LLM judge rubric (plain English)…"></textarea>
        <div style="display:flex;align-items:center;gap:10px;font-size:12px">
          <label style="display:flex;align-items:center;gap:6px"><input type="checkbox" class="ev-judge-on" checked> Enable Tier 2 LLM judge</label>
          <label style="display:flex;align-items:center;gap:6px">Sample: <input type="number" class="input ev-sample" min="0" max="100" value="35" style="width:64px;padding:3px 6px">%</label>
          <button type="button" class="btn small accent ev-save" style="margin-left:auto">Save eval</button>
        </div>
      </div>`);
      form.querySelector(".ev-save").addEventListener("click", async () => {
        const name = form.querySelector(".ev-name").value.trim();
        if (!name) return toast("Give this eval a name");
        const tools = form.querySelector(".ev-tools").value.split(",").map((s) => s.trim()).filter(Boolean);
        const rubric = form.querySelector(".ev-rubric").value.trim();
        const judgeOn = form.querySelector(".ev-judge-on").checked && Boolean(rubric);
        const sampleRate = Math.max(0, Math.min(1, (Number(form.querySelector(".ev-sample").value) || 35) / 100));
        try {
          evalsData = await api("/api/app/evals", {
            method: "POST",
            body: {
              op: "save",
              spec: {
                name,
                enabled: true,
                trigger: "tool_call",
                match: { tools: tools.length ? tools : ["*"] },
                rules: [{ kind: "not_error", label: "Tool did not error" }],
                judge: { enabled: judgeOn, sampleRate, includeNextAssistantTurn: true, rubric },
              },
            },
          });
          evalCreateOpen = false;
          toast("Custom eval saved");
          paintEvals();
        } catch (err) {
          showError(err);
        }
      });
      wrap.appendChild(form);
    }

    for (const s of evalsData.specs || []) {
      const rate = s.stats?.passRate;
      const pill = rate === null || rate === undefined ? "No runs yet" : `${rate}% (${s.stats.passed}/${s.stats.total})`;
      const card = h(`<div class="card" style="padding:10px 12px;display:flex;flex-direction:column;gap:6px">
        <div style="display:flex;align-items:center;gap:8px">
          <strong style="font-size:13px;flex:1">${escapeHtml(s.name)}</strong>
          <span class="mc-tab-pill ${rate !== null && rate < 80 ? "" : "subtle"}">${escapeHtml(pill)}</span>
          <label style="font-size:11.5px;display:flex;align-items:center;gap:4px;cursor:pointer">
            <input type="checkbox" class="ev-en" ${s.enabled ? "checked" : ""}> On
          </label>
        </div>
        ${s.description ? `<div style="font-size:12px;color:var(--muted)">${escapeHtml(s.description)}</div>` : ""}
        <div style="display:flex;align-items:center;gap:10px;font-size:11.5px;color:var(--muted);flex-wrap:wrap">
          <label style="display:flex;align-items:center;gap:4px;cursor:pointer">
            <input type="checkbox" class="ev-j" ${s.judge?.enabled ? "checked" : ""}> Tier 2 LLM judge
          </label>
          <span>Sample: <input type="number" class="input ev-sr" min="0" max="100" value="${Math.round((s.judge?.sampleRate ?? 0) * 100)}" style="width:54px;height:26px;min-height:0;padding:2px 6px;font-size:11.5px">%</span>
        </div>
      </div>`);
      const sync = async () => {
        try {
          evalsData = await api("/api/app/evals", {
            method: "POST",
            body: {
              op: "toggle",
              id: s.id,
              enabled: card.querySelector(".ev-en").checked,
              judgeEnabled: card.querySelector(".ev-j").checked,
              sampleRate: Math.max(0, Math.min(1, (Number(card.querySelector(".ev-sr").value) || 0) / 100)),
            },
          });
          paintEvals();
        } catch (err) {
          showError(err);
        }
      };
      card.querySelector(".ev-en").addEventListener("change", sync);
      card.querySelector(".ev-j").addEventListener("change", sync);
      card.querySelector(".ev-sr").addEventListener("change", sync);
      wrap.appendChild(card);
    }

    const recent = (evalsData.results || []).slice(0, 20);
    if (recent.length) {
      const head = h(`<h4 style="margin:6px 0 0;font-size:12px;color:var(--muted);text-transform:uppercase">Recent evaluations</h4>`);
      wrap.appendChild(head);
      for (const r of recent) {
        const row = h(`<div class="card" style="padding:8px 10px;display:flex;align-items:center;gap:8px;font-size:12px">
          <span style="font-weight:700;color:${r.pass ? "#16a34a" : "#ef4444"}">${r.pass ? "PASS" : "FAIL"}</span>
          <div style="flex:1;min-width:0">
            <div><strong>${escapeHtml(r.evalName || r.evalId)}</strong> · <span style="color:var(--muted)">${escapeHtml(r.toolName || "")} (${escapeHtml(r.stage || "rule")})</span></div>
            <div style="color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escapeHtml(r.reason || "")}</div>
          </div>
          ${r.workspaceId && r.runId ? `<button type="button" class="btn small ev-open">Open chat</button>` : ""}
        </div>`);
        row.querySelector(".ev-open")?.addEventListener("click", () => {
          dlg.close();
          nav?.(`/app/p/${encodeURIComponent(r.workspaceId)}/a/${encodeURIComponent(r.runId)}`);
        });
        wrap.appendChild(row);
      }
    }
    evalsPane.replaceChildren(wrap);
  }

  function setTab(next) {
    if (next === "routine") {
      createOpen = true;
      createKind = "routine";
      next = "monitors";
    }
    activeTab = next === "monitors" || next === "send" || next === "evals" ? next : "inbox";
    for (const tabBtn of dlg.querySelectorAll(".mc-tabs [data-tab]")) {
      tabBtn.setAttribute("aria-selected", String(tabBtn.dataset.tab === activeTab));
    }
    inboxPane.hidden = activeTab !== "inbox";
    monitorsPane.hidden = activeTab !== "monitors";
    evalsPane.hidden = activeTab !== "evals";
    sendPane.hidden = activeTab !== "send";

    if (activeTab === "inbox") paintInbox();
    else if (activeTab === "monitors") paintMonitors();
    else if (activeTab === "evals") { paintEvals(); void loadEvals(); }
    else paintSendPane();
  }

  for (const tabBtn of dlg.querySelectorAll(".mc-tabs [data-tab]")) {
    tabBtn.addEventListener("click", () => setTab(tabBtn.dataset.tab));
  }

  dlg.addEventListener("click", (e) => {
    if (e.target === dlg || e.target.closest('[data-act="close"]')) {
      dlg.close();
    }
  });

  const pollTimer = setInterval(() => {
    if (!dlg.isConnected) return;
    void loadNotifications();
    if (activeTab === "monitors" && !monitorsPane.querySelector("form")) void loadMonitors();
  }, 6000);

  dlg.addEventListener("close", () => {
    clearInterval(pollTimer);
    if (activeCenter?.dlg === dlg) activeCenter = null;
    dlg.remove();
  });

  document.body.appendChild(dlg);
  dlg.showModal();

  setTab(tab);
  void loadNotifications();
  void loadMonitors();

  activeCenter = {
    dlg,
    setTab,
    refreshAll() {
      void loadNotifications();
      void loadMonitors();
    },
    close: () => dlg.close(),
  };
  return activeCenter;
}
