// Threads mode: a project is a #channel, each top-level agent in it is a
// thread, and an agent branched from one is a side thread of it. A thread
// opens in the right-hand panel on desktop or a sheet on a phone. In Chat
// mode every agent, branched or not, is a regular separate agent.
import { h, icon, setText, escapeHtml, reconcile } from "/app/render.js";
import { ls, api, toast, showError, toMs, app } from "/app/core.js";
import { feel } from "/app/feel.js";
import { harnessLogo } from "/app/harness-logos.js";
import { openSide, closeSide, dragColumn, placeSide } from "/app/side-panel.js";
import { rowMenu } from "/app/agent-menu.js";
import { threadBotChip, agentModelLabel } from "/app/model-picker.js";

const MODE_KEY = "rudder.uiMode";
const BRANCHES_KEY = "rudder.slackBranches"; // { [ws]: { [childRun]: parentRun } }

let slackMode = ls.get(MODE_KEY) === "slack";
const listeners = new Set();

export function isSlackMode() {
  return slackMode;
}

export function setSlackMode(on) {
  const next = Boolean(on);
  if (next === slackMode) return false;
  slackMode = next;
  ls.set(MODE_KEY, next ? "slack" : "agents");
  document.body.classList.toggle("slack-mode", next);
  for (const fn of listeners) fn(next);
  return true;
}

export function onSlackModeChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

// Keep body class synced on initial load.
document.body.classList.toggle("slack-mode", slackMode);

/* ------------------------------------------------------------------ */
/* Branch-thread lineage tracking (client-side + parentRunId)         */
/* ------------------------------------------------------------------ */

function readBranchMap() {
  const raw = ls.get(BRANCHES_KEY);
  return raw && typeof raw === "object" ? raw : {};
}

export function recordThreadBranch(ws, parentRun, childRun) {
  if (!ws || !parentRun || !childRun || parentRun === childRun) return;
  const map = readBranchMap();
  const wsMap = map[ws] && typeof map[ws] === "object" ? { ...map[ws] } : {};
  wsMap[childRun] = parentRun;
  map[ws] = wsMap;
  ls.set(BRANCHES_KEY, map);
}

export function parentOfThread(ws, agent) {
  if (!agent) return null;
  if (agent.parentRunId) return agent.parentRunId;
  const map = readBranchMap();
  return map[ws]?.[agent.id] || null;
}

export function rootOfThread(ws, runId, agents) {
  const byId = new Map((agents || []).map((a) => [a.id, a]));
  let cur = runId;
  const seen = new Set();
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    const parent = parentOfThread(ws, byId.get(cur) || { id: cur });
    if (!parent || !byId.has(parent)) break;
    cur = parent;
  }
  return cur;
}

export function childBranchesOf(ws, parentRun, agents) {
  return (agents || []).filter((a) => a.id !== parentRun && parentOfThread(ws, a) === parentRun);
}

// Pending branch watches: when /api/app/agent-branch queues a branch without
// immediately returning its new run ID, match the next new agent in that project.
const pendingBranches = new Map(); // ws -> { parentRun, knownIds: Set<string>, at: number, open: boolean, then }

// `then(run)` runs once the branch shows up, whether or not it opens.
export function watchPendingBranch(ws, parentRun, knownIds, open = true, then = null) {
  pendingBranches.set(ws, { parentRun, knownIds: new Set(knownIds), at: Date.now(), open, then });
}

function resolvePendingBranches(ws, agents, onResolved) {
  const pending = pendingBranches.get(ws);
  if (!pending) return;
  if (Date.now() - pending.at > 90_000) {
    pendingBranches.delete(ws);
    return;
  }
  const added = (agents || []).find((a) => !pending.knownIds.has(a.id) && a.id !== pending.parentRun);
  if (!added) return;
  pendingBranches.delete(ws);
  recordThreadBranch(ws, pending.parentRun, added.id);
  pending.then?.(added.id);
  if (pending.open && onResolved) onResolved(added.id);
}

/* ------------------------------------------------------------------ */
/* Mode switcher (Chat | Threads)                                     */
/* ------------------------------------------------------------------ */

const THREAD_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>`;
const THREADS_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 9a2 2 0 0 1-2 2H6l-4 4V4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2z"/><path d="M18 9h2a2 2 0 0 1 2 2v11l-4-4h-6a2 2 0 0 1-2-2v-1"/></svg>`;

export function ModeSwitcher({ variant = "ds", onChange } = {}) {
  const el = h(`<div class="mode-switch ${variant}" role="group" aria-label="View mode">
    <button type="button" data-mode="agents" aria-pressed="${!slackMode}">${THREAD_SVG}<span>Chat</span></button>
    <button type="button" data-mode="slack" aria-pressed="${slackMode}">${THREADS_SVG}<span>Threads</span></button>
  </div>`);
  const btns = [...el.querySelectorAll("button")];
  const paint = () => {
    for (const b of btns) {
      b.setAttribute("aria-pressed", String((b.dataset.mode === "slack") === slackMode));
    }
  };
  el.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-mode]");
    if (!btn) return;
    const wantSlack = btn.dataset.mode === "slack";
    if (wantSlack === slackMode) return;
    feel("tap");
    setSlackMode(wantSlack);
    onChange?.(wantSlack);
  });
  const stop = onSlackModeChange(paint);
  return { el, paint, destroy: stop };
}

/* ------------------------------------------------------------------ */
/* Shared by every Threads surface                                    */
/* ------------------------------------------------------------------ */

// The app owns navigation, agent status and unread state.
let statusLabelOf;
let needsYouOf;
let isUnreadOf;
let selectThread;
let dismissThread;
export function configureThreads({ statusLabel, needsYou, isUnread, select, dismiss }) {
  statusLabelOf = statusLabel;
  needsYouOf = needsYou;
  isUnreadOf = isUnread;
  selectThread = select;
  dismissThread = dismiss;
}

function paintUnread(el, label, unread) {
  el.classList.toggle("unread", unread);
  if (unread) el.setAttribute("aria-label", label + ", unread");
  else el.removeAttribute("aria-label");
}

function statusClass(a) {
  if (!a) return "idle";
  if (needsYouOf(a)) return "needs";
  if (a.status === "working" || a.status === "starting") return "working";
  if (a.status === "failed" || a.status === "error") return "failed";
  if (a.status === "done") return "done";
  return "idle";
}
// Only a state that asks for a look is said in words; the rest is the dot.
const LOUD = new Set(["needs", "working", "failed"]);

/** Paint a status dot: its color class, and the pulse while working. */
function paintDot(dot, st) {
  dot.className = `dot sl-dot ${st}${st === "working" ? " live" : ""}`;
}

/* ------------------------------------------------------------------ */
/* Thread panel (side-panel.js)                                       */
/* ------------------------------------------------------------------ */

let currentThread = null; // { ws, run, panel, screen, updateHeader }

function activeSlackThread() {
  return currentThread ? { ws: currentThread.ws, run: currentThread.run } : null;
}

export function closeSlackThread() {
  if (!currentThread) return false;
  const t = currentThread;
  currentThread = null;
  t.screen?.destroy?.();
  closeSide(t.panel);
  return true;
}

let pendingThreadOpenOpts = null;

export function updateSlackThread() {
  if (pendingThreadOpenOpts) {
    const opts = pendingThreadOpenOpts;
    const agents = opts.findProject(opts.ws)?.agents || [];
    resolvePendingBranches(opts.ws, agents, (newRun) => {
      pendingThreadOpenOpts = null;
      feel("thread");
      selectThread(opts.ws, newRun);
    });
  }
  if (!currentThread) return;
  currentThread.screen?.update?.();
  currentThread.updateHeader?.();
}

/**
 * Put a new side thread on the model picked for it (the sheet's chip,
 * model-picker.js threadBotChip), once its agent is up. A model of its own
 * harness reopens the copied conversation on it, with `text` as its first
 * message. Another harness takes it over from a summary of the conversation,
 * with `text` as the user's instructions for it.
 */
async function startOnBot({ ws, run, to, text, findAgent }) {
  const deadline = Date.now() + 90_000;
  let a = findAgent(ws, run);
  while (!a || a.pending || a.status === "starting") {
    if (Date.now() > deadline) throw new Error("it did not start in time. Pick its model in the thread.");
    await new Promise((done) => setTimeout(done, 600));
    a = findAgent(ws, run);
  }
  const body = { workspace: ws, run, model: to.model, effort: to.effort || "auto", account: to.account };
  if (to.backend === a.backend) {
    await api("/api/app/agent-model", { method: "POST", body: { ...body, prompt: text } });
  } else {
    await api("/api/app/agent-harness", { method: "POST", body: { ...body, backend: to.backend, instructions: text.slice(0, 4000) } });
  }
  app.refreshState();
}

// A side thread was asked for: open it now, or when its agent shows up.
// `to` is the model picked for it, when it is not the source's own.
function sideThreadStarted(opts, { rootId, knownIds, res, to = null, text = "" }) {
  const { ws, findAgent } = opts;
  const settle = (newRun) => {
    if (!to) return;
    startOnBot({ ws, run: newRun, to, text, findAgent }).catch((err) => {
      if (err.status !== 401) toast(`Couldn't start it on ${to.name}: ${err.message}`, { error: true });
    });
  };
  const newRun = res?.run || res?.runId;
  if (newRun) {
    recordThreadBranch(ws, rootId, newRun);
    feel("thread");
    settle(newRun);
    selectThread(ws, newRun);
  } else {
    pendingThreadOpenOpts = opts;
    watchPendingBranch(ws, rootId, knownIds, true, settle);
  }
}

/**
 * The "New side thread" sheet for the agent `run`: what it should try and
 * the model it starts on. It starts from a copy of that agent's conversation
 * and files, and opens in the thread panel.
 */
function newSideThread(opts, { run, initialText = "" }) {
  const { ws, findProject, findAgent, branchAgent } = opts;
  const agents = findProject(ws)?.agents || [];
  const a = findAgent(ws, run);
  const rootId = rootOfThread(ws, run, agents);
  const knownIds = agents.map((x) => x.id);
  branchAgent({
    ws,
    run,
    title: a?.title,
    backend: a?.backend,
    initialText,
    sheetTitle: "New side thread",
    note: "Starts from a copy of this conversation and its files. The original keeps going.",
    placeholder: "What should this side thread try?",
    submitLabel: "Start side thread",
    queuedToast: "Starting the side thread. It opens in a moment",
    doneToast: "Side thread started",
    makeBot: a ? (onChange) => threadBotChip({ agent: () => findAgent(ws, run), onChange }) : null,
    onBranched: (res, sent) => sideThreadStarted(opts, { rootId, knownIds, res, to: sent.to, text: sent.text }),
  });
}

/**
 * Start a side thread from a regular conversation:
 * - `directText` (Cmd+Shift+Enter or `/thread <msg>`): starts at once on the
 *   chat's own model and opens in the thread panel.
 * - otherwise the "New side thread" sheet, seeded with `quote` when given
 *   (highlight, then Thread; or a message's Thread button).
 */
export async function startConversationThread({ quote = "", directText = "", ...opts }) {
  const { ws, run, findProject } = opts;
  if (!ws || !run) return;
  const trimmed = String(directText || "").trim();
  if (!trimmed) {
    const initialText = quote ? `${String(quote).trim().split("\n").map((l) => `> ${l}`).join("\n")}\n\n` : "";
    newSideThread(opts, { run, initialText });
    return;
  }
  const agents = findProject(ws)?.agents || [];
  feel("thread");
  toast("Starting side thread…");
  try {
    const res = await api("/api/app/agent-branch", { method: "POST", body: { workspace: ws, run, text: trimmed, compact: false } });
    sideThreadStarted(opts, { rootId: rootOfThread(ws, run, agents), knownIds: agents.map((x) => x.id), res });
  } catch (err) {
    showError(err);
  }
}

/**
 * The topbar button of a regular conversation: how many side threads it has,
 * and the way to them. With none yet it opens the "New side thread" sheet.
 */
export function threadsButton(opts) {
  const { ws, run, findProject } = opts;
  const btn = h(`<button type="button" class="icon-btn th-toggle" aria-label="Side threads" title="Side threads (Cmd+Shift+Enter sends as one)">${THREADS_SVG}<span class="th-count" hidden></span></button>`);
  const countEl = btn.querySelector(".th-count");

  const getChildren = () => {
    const agents = findProject(ws)?.agents || [];
    return childBranchesOf(ws, rootOfThread(ws, run, agents), agents);
  };

  btn.sync = () => {
    const kids = getChildren();
    countEl.hidden = kids.length === 0;
    if (kids.length) setText(countEl, String(kids.length));
    const active = activeSlackThread();
    btn.classList.toggle("on", Boolean(active && active.ws === ws));
  };

  btn.addEventListener("click", () => {
    feel("tap");
    const active = activeSlackThread();
    if (active && active.ws === ws) {
      dismissThread();
      return;
    }
    const kids = getChildren();
    if (kids.length) selectThread(ws, kids[0].id);
    else newSideThread(opts, { run });
  });

  btn.sync();
  return btn;
}

export async function openSlackThread(opts) {
  const { ws, run, buildAgentScreen, findProject, findAgent, navigate, agentPath, updateScreen, isSelected } = opts;
  if (!ws || !run) return false;
  if (currentThread && currentThread.ws === ws && currentThread.run === run) {
    placeSide();
    currentThread.updateHeader?.();
    return true;
  }

  const el = h(`<section class="sl-thread-panel" aria-label="Thread">
    <div class="side-grip" aria-hidden="true"></div>
    <header class="sl-thread-head">
      <button type="button" class="icon-btn sl-th-back" aria-label="Back to channel">${icon("back")}</button>
      <span class="sl-th-logo" aria-hidden="true"></span>
      <div class="sl-th-titles">
        <div class="sl-th-title"></div>
        <div class="sl-th-sub"><span class="sl-th-ch"></span><span class="sl-th-state"><span class="dot sl-dot"></span><span class="sl-th-st"></span></span><span class="sl-th-model"></span></div>
      </div>
      <button type="button" class="icon-btn sl-th-new" title="New side thread" aria-label="New side thread">${icon("branch")}</button>
      <button type="button" class="icon-btn sl-th-more" title="Thread actions" aria-label="Thread actions" aria-haspopup="menu">${icon("more")}</button>
      <button type="button" class="icon-btn sl-th-full" title="Open full screen" aria-label="Open full screen">${icon("expand")}</button>
      <button type="button" class="icon-btn sl-th-close" title="Close thread" aria-label="Close thread">${icon("x")}</button>
    </header>
    <div class="sl-tabs" role="tablist" aria-label="Side threads" hidden></div>
    <div class="sl-thread-host"></div>
  </section>`);

  el.querySelector(".side-grip").addEventListener("pointerdown", dragColumn);
  const logoEl = el.querySelector(".sl-th-logo");
  const titleEl = el.querySelector(".sl-th-title");
  const chEl = el.querySelector(".sl-th-ch");
  const stateEl = el.querySelector(".sl-th-state");
  const stEl = el.querySelector(".sl-th-st");
  const modelEl = el.querySelector(".sl-th-model");
  const tabsEl = el.querySelector(".sl-tabs");
  const hostEl = el.querySelector(".sl-thread-host");

  const panel = {
    el,
    // The thread column keeps a width of its own, apart from Files and Changes.
    widthKey: "rudder.threadWidth",
    async close() {
      if (currentThread?.panel === panel) {
        currentThread.screen?.destroy?.();
        currentThread = null;
        dismissThread({ replace: true, ws, run });
      }
      return true;
    },
  };

  const handleClose = () => dismissThread({ ws, run });

  const agentScreen = buildAgentScreen(ws, run, { onClose: handleClose, placeholder: "Reply in thread" });
  hostEl.appendChild(agentScreen.el);

  let lastBackend = null;
  const updateHeader = () => {
    const p = findProject(ws);
    const a = findAgent(ws, run);
    const agents = p?.agents || [];
    const backend = a?.backend || "claude";
    if (lastBackend !== backend) {
      lastBackend = backend;
      logoEl.innerHTML = harnessLogo(backend);
    }
    setText(titleEl, a?.title || "Thread");
    setText(chEl, `#${p?.name || p?.repo || "channel"}`);
    const st = statusClass(a);
    stateEl.hidden = !LOUD.has(st);
    stateEl.className = `sl-th-state ${st}`;
    paintDot(stateEl.querySelector(".dot"), st);
    setText(stEl, a ? statusLabelOf(a) : "");
    setText(modelEl, a?.modelName || "");

    // Main and its side threads, as tabs. None without a side thread.
    const rootId = rootOfThread(ws, run, agents);
    const rootAgent = agents.find((x) => x.id === rootId);
    const children = childBranchesOf(ws, rootId, agents);
    tabsEl.hidden = !(children.length && rootAgent);
    if (tabsEl.hidden) return;
    const tabs = [{ id: rootAgent.id, label: "Main", agent: rootAgent }, ...children.map((c) => ({ id: c.id, label: c.title || "Side thread", agent: c }))];
    reconcile(tabsEl, tabs, (t) => t.id,
      (t) => {
        const b = h(`<button type="button" class="sl-tab" role="tab"><span class="dot sl-dot"></span><span class="sl-tab-l"></span></button>`);
        b.addEventListener("click", () => {
          if (b.getAttribute("aria-selected") === "true") return;
          feel("tap");
          selectThread(ws, t.id);
        });
        return b;
      },
      (b, t) => {
        b.setAttribute("aria-selected", String(t.id === run));
        paintUnread(b, t.label, isUnreadOf(ws, t.id));
        paintDot(b.querySelector(".dot"), statusClass(t.agent));
        setText(b.querySelector(".sl-tab-l"), t.label);
        b.title = t.agent.title || t.label;
      });
  };

  el.querySelector(".sl-th-close").addEventListener("click", handleClose);
  el.querySelector(".sl-th-back").addEventListener("click", handleClose);
  el.querySelector(".sl-th-full").addEventListener("click", () => navigate(agentPath(ws, run)));
  el.querySelector(".sl-th-new").addEventListener("click", () => { feel("thread"); newSideThread(opts, { run }); });
  // The agent screen's own actions (stop, rename, terminal, changes, notes):
  // its topbar is hidden in here, and its menu opens over the thread.
  el.querySelector(".sl-th-more").addEventListener("click", () => agentScreen.el.querySelector(".topbar .more")?.click());

  if (currentThread) {
    currentThread.screen?.destroy?.();
    currentThread = null;
  }
  const opened = await openSide(panel);
  if (!opened || !isSelected()) {
    agentScreen.destroy?.();
    if (opened) closeSide(panel);
    return false;
  }
  currentThread = { ws, run, panel, screen: agentScreen, updateHeader };
  agentScreen.update?.();
  updateHeader();
  updateScreen?.();
  return true;
}

/* ------------------------------------------------------------------ */
/* Channel screen (project = #channel)                                */
/* ------------------------------------------------------------------ */

function dayBucket(ms) {
  if (!ms) return "Earlier";
  const now = new Date();
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (ms >= startToday) return "Today";
  if (ms >= startToday - 86_400_000) return "Yesterday";
  return new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function snippetOf(a) {
  const raw = a.lastMessage || a.summary || a.lastOutput || a.task || a.prompt || "";
  return String(raw).replace(/\s+/g, " ").trim() || statusLabelOf(a);
}

const KIDS_SHOWN = 3;

export function SlackChannelScreen({
  ws,
  findProject,
  findAgent,
  createComposer,
  uploadAttachment,
  withAttachments,
  modelChip,
  openModelPicker,
  refreshState,
  refreshButton,
  canvasButton,
  filesButton,
  diffButton,
  previewButton,
  feedbackButton,
  flowPath,
  agentPath,
  navigate,
  goBack,
  showAgentMenu,
  branchAgent,
  deleteAgent,
  pinAgent,
  updateScreen,
  rel,
  topbarScrollShadow,
  pullToRefresh,
  sendAttempts,
  coarse,
}) {
  const el = h(`<section class="screen slack-screen">
    <header class="topbar sl-bar">
      <a class="icon-btn back" href="/app" aria-label="Back to channels">${icon("back")}</a>
      <div class="titles">
        <div class="sl-head-row"><span class="sl-hash" aria-hidden="true">#</span><div class="title"></div></div>
        <div class="sl-filters" role="group" aria-label="Filter threads">
          <button type="button" class="sl-filter on" data-f="all" aria-pressed="true">All <span class="sl-filter-count"></span></button>
          <button type="button" class="sl-filter" data-f="active" aria-pressed="false">Active <span class="sl-filter-count"></span></button>
          <button type="button" class="sl-filter" data-f="needs" aria-pressed="false">Needs you <span class="sl-filter-count"></span></button>
        </div>
      </div>
    </header>
    <div class="scroller has-composer">
      <div class="ptr">${icon("down")}</div>
      <div class="sl-feed"></div>
    </div>
  </section>`);

  const bar = el.querySelector(".topbar");
  const titleEl = el.querySelector(".title");
  const scroller = el.querySelector(".scroller");
  const feedEl = el.querySelector(".sl-feed");
  el.querySelector(".back").addEventListener("click", (e) => { e.preventDefault(); goBack("/app"); });

  let filter = "all";
  const filterBtns = [...el.querySelectorAll(".sl-filter")];
  const setFilter = (next) => {
    filter = next;
    for (const b of filterBtns) {
      const on = b.dataset.f === filter;
      b.classList.toggle("on", on);
      b.setAttribute("aria-pressed", String(on));
    }
    update();
  };
  for (const btn of filterBtns) btn.addEventListener("click", () => { feel("tap"); setFilter(btn.dataset.f); });

  const refreshBtn = refreshButton(refreshState);
  const canvasBtn = canvasButton({ ws, findAgent });
  const previewBtn = previewButton({ ws, run: null, findAgent });
  const diffBtn = diffButton({ ws, run: null, findAgent });
  const filesBtn = filesButton({ ws, findAgent });
  const flowSvg = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="6" cy="7" r="3"/><circle cx="18" cy="7" r="3"/><circle cx="12" cy="18" r="3"/><path d="M9 7h6M16.5 9.6l-3 5.8M7.5 9.6l3 5.8"/></svg>`;
  const flowBtn = h(`<button type="button" class="icon-btn" aria-label="Agent Flow" title="Agent Flow">${flowSvg}</button>`);
  flowBtn.addEventListener("click", () => navigate(flowPath(ws)));
  const moreBtn = h(`<button type="button" class="icon-btn pb-more" aria-label="Channel actions" aria-haspopup="menu">${icon("more")}</button>`);
  moreBtn.addEventListener("click", () => showAgentMenu({
    anchor: moreBtn, label: "Channel actions", returnFocus: moreBtn,
    items: [
      { icon: "agents", label: "Agent Flow", run: () => navigate(flowPath(ws)) },
      { icon: "diff", label: "Changes", run: () => diffBtn.click() },
      { icon: "globe", label: "Live preview", run: () => previewBtn.click() },
      { icon: "folder", label: "Files", run: () => filesBtn.click() },
      { icon: "canvas", label: "Canvas", run: () => canvasBtn.click() },
      { icon: "refresh", label: "Refresh", run: () => refreshBtn.click() },
    ],
  }));
  // Refresh lives in More. A phone shows More alone (slack-mode.css).
  bar.append(flowBtn, diffBtn, filesBtn, feedbackButton(), moreBtn);
  topbarScrollShadow(scroller, bar);
  pullToRefresh(scroller, refreshState);

  const threadOpts = { ws, findProject, findAgent, branchAgent };
  const openThread = (runId) => selectThread(ws, runId);
  const sideThread = (a) => { feel("thread"); newSideThread(threadOpts, { run: a.id }); };
  const threadMenu = (a) => [
    { icon: "branch", label: "New side thread", run: () => sideThread(a) },
    { icon: "expand", label: "Open full screen", run: () => navigate(agentPath(ws, a.id)) },
    { icon: "pin", label: a.pinned ? "Unpin" : "Pin", run: () => pinAgent({ ws, run: a.id, find: () => findAgent(ws, a.id), pinned: !a.pinned, repaint: updateScreen }) },
    { icon: "trash", label: "Close thread", danger: true, run: () => deleteAgent(ws, a) },
  ];

  // One listener for every row: the row opens its thread, a side thread row
  // opens that one, and the hover buttons act on the row's thread.
  const rowAgent = (node) => findAgent(ws, node.closest(".sl-msg")?.dataset.key);
  feedEl.addEventListener("click", (e) => {
    const showAll = e.target.closest(".sl-show-all");
    if (showAll) { setFilter("all"); return; }
    const row = e.target.closest(".sl-msg");
    if (!row) return;
    const kid = e.target.closest("[data-kid]");
    if (kid) { feel("tap"); openThread(kid.dataset.kid); return; }
    if (e.target.closest(".sl-kid-more")) { feel("tap"); openThread(row.dataset.key); return; }
    const a = rowAgent(row);
    if (!a) return;
    const act = e.target.closest("[data-act]");
    if (!act) { feel("tap"); openThread(a.id); return; }
    if (act.dataset.act === "side") sideThread(a);
    else if (act.dataset.act === "full") navigate(agentPath(ws, a.id));
    else showAgentMenu({ anchor: act, label: a.title || "Thread actions", returnFocus: act, items: threadMenu(a) });
  });
  // Right click, the menu key, or a held press on a phone.
  rowMenu(feedEl, ".sl-msg", (row, at) => {
    const a = rowAgent(row);
    if (a) showAgentMenu({ ...at, label: a.title || "Thread actions", returnFocus: row, items: threadMenu(a) });
  });
  // Enter opens the focused row. Up and Down move between rows, and with a
  // thread open they swap it, like a reading pane.
  feedEl.addEventListener("keydown", (e) => {
    const row = e.target instanceof Element && e.target.matches(".sl-msg") ? e.target : null;
    if (!row) return;
    if (e.key === "Enter") { e.preventDefault(); openThread(row.dataset.key); return; }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const rows = [...feedEl.querySelectorAll(".sl-msg")];
    const next = rows[rows.indexOf(row) + (e.key === "ArrowDown" ? 1 : -1)];
    if (!next) return;
    e.preventDefault();
    next.focus();
    if (activeSlackThread()?.ws === ws) openThread(next.dataset.key);
  });

  const starts = sendAttempts();
  const composer = createComposer({
    placeholder: "New thread",
    draftKey: `slack:${ws}`,
    hint: coarse ? "" : "Enter starts a thread · Shift+Enter for a new line",
    attachments: true,
    onSubmit: async (text, files = []) => {
      if (/^\/model\s*$/i.test(text) && !files.length) {
        openModelPicker(ws, { onPicked: () => { taskModel.refresh(); } });
        return true;
      }
      if (!text) { toast("Write a message to start a thread"); return false; }
      feel("send");
      const requestId = starts.id([text, ...files.map((f) => `${f.name || f.file?.name}:${f.file?.size || 0}`)].join("\n"));
      try {
        const paths = [];
        for (const [i, f] of files.entries()) {
          if (f.path) { paths.push(f.path); continue; }
          if (files.length) toast(files.length > 1 ? `Uploading ${i + 1} of ${files.length}` : "Uploading");
          paths.push(await uploadAttachment(ws, f.file));
        }
        const res = await api("/api/app/task", { method: "POST", body: { workspace: ws, text: withAttachments(text, paths), requestId, files: files.length } });
        starts.settle();
        await refreshState();
        const run = res?.run || res?.runId;
        if (run) openThread(run);
        scroller.scrollTop = scroller.scrollHeight;
        return true;
      } catch (err) {
        starts.settle(err);
        if (err.status !== 401) toast(err.message, { error: true });
        return false;
      }
    },
  });
  el._composerDrop = composer;
  el.appendChild(composer.el);
  // The model the next thread starts on, beside the box it is typed in.
  const tools = h(`<div class="c-tools"></div>`);
  const taskModel = modelChip(ws);
  tools.appendChild(taskModel.el);
  composer.el.prepend(tools);

  const createRow = (item) => {
    if (item.day) return h(`<div class="sl-date-div"><span></span></div>`);
    if (item.empty) return h(`<div class="sl-empty"></div>`);
    return h(`<article class="sl-msg" tabindex="0">
      <div class="sl-avatar" aria-hidden="true"></div>
      <div class="sl-body">
        <div class="sl-meta">
          <span class="sl-title"></span>
          <span class="sl-when"><span class="dot sl-dot"></span><span class="sl-st"></span><span class="sl-time"></span></span>
        </div>
        <div class="sl-snippet"></div>
        <div class="sl-kids" hidden></div>
      </div>
      <div class="sl-hover-acts">
        <button type="button" class="sl-act-btn" data-act="side" title="New side thread" aria-label="New side thread">${icon("branch")}</button>
        <button type="button" class="sl-act-btn" data-act="full" title="Open full screen" aria-label="Open full screen">${icon("expand")}</button>
        <button type="button" class="sl-act-btn" data-act="more" title="More" aria-label="More actions" aria-haspopup="menu">${icon("more")}</button>
      </div>
    </article>`);
  };

  const paintRow = (row, item) => {
    if (item.day) { setText(row.querySelector("span"), item.day); return; }
    if (item.empty) {
      if (row.dataset.sig === item.key) return;
      row.dataset.sig = item.key;
      row.classList.toggle("filtered", item.filter !== "all");
      if (item.filter === "all") {
        row.innerHTML = `<h3><span aria-hidden="true">#</span> ${escapeHtml(item.name)}</h3>
          <p>This is the start of #${escapeHtml(item.name)}. Each message starts a thread: an agent with its own workspace.</p>`;
      } else {
        row.innerHTML = `<p>${item.filter === "needs" ? "Nothing needs you" : "No agents are working"} in #${escapeHtml(item.name)}. <button type="button" class="sl-show-all">Show all</button></p>`;
      }
      return;
    }
    const { a, kids, open } = item;
    const st = statusClass(a);
    row.classList.toggle("active-thread", open === a.id || kids.some((k) => k.id === open));
    row.classList.toggle("quiet", !LOUD.has(st));
    const avatar = row.querySelector(".sl-avatar");
    const backend = a.backend || "claude";
    if (avatar.dataset.backend !== backend) {
      avatar.dataset.backend = backend;
      avatar.innerHTML = harnessLogo(backend);
    }
    const title = a.title || "Untitled thread";
    paintUnread(row, title, isUnreadOf(ws, a.id));
    setText(row.querySelector(".sl-title"), title);
    row.title = [title, agentModelLabel(a)].filter(Boolean).join(" · ");
    const when = row.querySelector(".sl-when");
    when.className = `sl-when ${st}`;
    const dot = when.querySelector(".dot");
    dot.hidden = !LOUD.has(st);
    paintDot(dot, st);
    setText(when.querySelector(".sl-st"), LOUD.has(st) ? statusLabelOf(a) : "");
    setText(when.querySelector(".sl-time"), rel(a.updatedAt || a.createdAt) || "");
    setText(row.querySelector(".sl-snippet"), snippetOf(a));

    // Its side threads, each a row of its own under the snippet.
    const kidsEl = row.querySelector(".sl-kids");
    kidsEl.hidden = !kids.length;
    const shown = kids.slice(0, KIDS_SHOWN);
    const rest = kids.length - shown.length;
    reconcile(kidsEl, [...shown, ...(rest > 0 ? [{ id: "more", rest }] : [])], (k) => k.id,
      (k) => (k.rest
        ? h(`<button type="button" class="sl-kid sl-kid-more"><span class="sl-kid-t"></span></button>`)
        : h(`<button type="button" class="sl-kid"><span class="dot sl-dot"></span><span class="sl-kid-t"></span><span class="sl-kid-st"></span></button>`)),
      (b, k) => {
        if (k.rest) {
          const label = `${k.rest} more`;
          setText(b.querySelector(".sl-kid-t"), label);
          paintUnread(b, label, kids.slice(KIDS_SHOWN).some(({ id }) => isUnreadOf(ws, id)));
          return;
        }
        b.dataset.kid = k.id;
        const kst = statusClass(k);
        b.className = `sl-kid ${kst}${open === k.id ? " on" : ""}`;
        const label = k.title || "Side thread";
        paintUnread(b, label, isUnreadOf(ws, k.id));
        paintDot(b.querySelector(".dot"), kst);
        setText(b.querySelector(".sl-kid-t"), label);
        setText(b.querySelector(".sl-kid-st"), LOUD.has(kst) ? statusLabelOf(k) : "");
        b.title = [k.title, agentModelLabel(k)].filter(Boolean).join(" · ");
      });
  };

  let scrolledOnce = false;

  function update() {
    const p = findProject(ws);
    const name = p?.name || p?.repo || "channel";
    setText(titleEl, name);
    composer.textarea.placeholder = `New thread in #${name}`;

    const allAgents = (p?.agents || []).filter((a) => !a.closedAt);
    resolvePendingBranches(ws, allAgents, (newRunId) => openThread(newRunId));

    const byId = new Map(allAgents.map((a) => [a.id, a]));
    // A thread is an agent whose parent is not in this channel.
    const topLevel = allAgents.filter((a) => {
      const parent = parentOfThread(ws, a);
      return !parent || !byId.has(parent);
    });
    const working = (a) => a.status === "working" || a.status === "starting";
    const groups = topLevel.map((a) => ({ a, kids: childBranchesOf(ws, a.id, allAgents) }));
    const count = (test) => groups.filter(({ a, kids }) => [a, ...kids].some(test)).length;
    const counts = { all: groups.length, active: count(working), needs: count(needsYouOf) };
    for (const b of filterBtns) setText(b.querySelector(".sl-filter-count"), counts[b.dataset.f] ? String(counts[b.dataset.f]) : "");

    const open = activeSlackThread()?.ws === ws ? activeSlackThread().run : null;
    el.classList.toggle("thread-open", Boolean(open));

    // Oldest first, by when each started: a thread never moves, its
    // activity shows in its row.
    const started = (a) => toMs(a.createdAt) ?? toMs(a.updatedAt) ?? 0;
    const ordered = groups
      .filter(({ a, kids }) => filter === "all" || [a, ...kids].some(filter === "active" ? working : needsYouOf))
      .sort((x, y) => started(x.a) - started(y.a));

    const items = [];
    let lastDay = "";
    for (const g of ordered) {
      const day = dayBucket(started(g.a));
      if (day !== lastDay) {
        lastDay = day;
        items.push({ key: `day:${day}`, day });
      }
      items.push({ key: g.a.id, ...g, open });
    }
    if (!ordered.length) items.push({ key: `empty:${filter}:${name}`, empty: true, filter, name });
    feedEl.classList.toggle("is-empty", !ordered.length);
    reconcile(feedEl, items, (item) => item.key, createRow, paintRow);

    if (!scrolledOnce && ordered.length) {
      scrolledOnce = true;
      scroller.scrollTop = scroller.scrollHeight;
    }
  }

  return {
    el,
    update,
    destroy() {
      previewBtn.destroy?.();
    },
  };
}
