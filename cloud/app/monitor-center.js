// Cross-device Notification Inbox, Evals, and Personal Webhook UI. Monitors
// have their own page (monitors-page.js).
//
// Exports:
// - `monitorBellButton({ store, navigate })`: compact topbar button with live unread badge.
// - `openMonitorCenter({ store, navigate, tab })`: a sheet with `inbox`, `evals` and `send`.

import { copyText, escapeHtml, h, icon, setText } from "/app/render.js";
import { api, app, confirmDialog, openExternal, rel, showError, toast } from "/app/core.js";
import { inboxWithAdvice } from "./all-agents-state.js";
import { sendTestNotification, sourceLabel } from "/app/notifications.js";

const BELL_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>';

const bellSubscribers = new Set();
let activeCenter = null;

function broadcastSummary(summary) {
  for (const fn of bellSubscribers) {
    try { fn(summary); } catch { /* ignore */ }
  }
}

/**
 * Compact topbar bell button with live unread pill.
 * Returns the `<button>` element directly with `.update(state)` and `.el` attached.
 */
export function monitorBellButton({ store, navigate } = {}) {
  const btn = h(`<button type="button" class="icon-btn mc-bell-btn" aria-label="Notifications" title="Notifications">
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
      count > 0 ? `Notifications (${count} unread)` : "Notifications",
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
export function openMonitorCenter({ store, navigate, tab = "inbox" } = {}) {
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

  const dlg = h(`<dialog class="sheet add-sheet mc-sheet" aria-label="Notifications">
    <div class="dialog mc-dialog">
      <div class="sheet-grab"></div>
      <div class="add-head mc-head">
        <div class="mc-head-titles">
          <h3>Notifications</h3>
          <span class="mc-head-sub">Synced across your phone, Mac, and browser</span>
        </div>
        <button type="button" class="icon-btn" data-act="close" aria-label="Close">${icon("x")}</button>
      </div>

      <div class="seg modes mc-tabs" role="tablist">
        <button type="button" role="tab" data-tab="inbox" aria-selected="true">
          <span>Inbox</span>
          <span class="mc-tab-pill" data-role="inbox-badge" hidden>0</span>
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
        <section class="mc-pane" data-pane="evals" hidden></section>
        <section class="mc-pane" data-pane="send" hidden></section>
      </div>
    </div>
  </dialog>`);

  const inboxPane = dlg.querySelector('[data-pane="inbox"]');
  const evalsPane = dlg.querySelector('[data-pane="evals"]');
  const sendPane = dlg.querySelector('[data-pane="send"]');
  const inboxBadge = dlg.querySelector('[data-role="inbox-badge"]');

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
        dlg.close();
        app.openMonitors("new");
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
    activeTab = next === "send" || next === "evals" ? next : "inbox";
    for (const tabBtn of dlg.querySelectorAll(".mc-tabs [data-tab]")) {
      tabBtn.setAttribute("aria-selected", String(tabBtn.dataset.tab === activeTab));
    }
    inboxPane.hidden = activeTab !== "inbox";
    evalsPane.hidden = activeTab !== "evals";
    sendPane.hidden = activeTab !== "send";

    if (activeTab === "inbox") paintInbox();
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

  activeCenter = {
    dlg,
    setTab,
    refreshAll() {
      void loadNotifications();
    },
    close: () => dlg.close(),
  };
  return activeCenter;
}
