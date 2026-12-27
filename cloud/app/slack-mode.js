// Threads mode: a project is a #channel, each top-level agent in it is a
// thread, and an agent branched from one is a side thread of it. A thread
// opens in the right-hand panel on desktop or a sheet on a phone. In Chat
// mode every agent, branched or not, is a regular separate agent.
import { h, icon, setText, escapeHtml, reconcile, markdownReady, onMarkdownReady, renderMarkdownExcerpt, renderThreadReply } from "/app/render.js";
import { ls, api, openSheet, toast, toMs, app } from "/app/core.js";
import { inputBlocked, inputNotice, watchInput } from "./input-block.js";
import { setTerminal } from "/app/terminal-panel.js";
import { pendingAsks, agentGroup, agentStatus, canMergeChanges, isFinished } from "./agent-status.js";
import { feel, triggerHaptic } from "/app/feel.js";
import { harnessLogo } from "/app/harness-logos.js";
import { openSide, closeSide, placeSide } from "/app/side-panel.js";
import { cleanTitle, renameAgent, requestAgentBranch, rowMenu, TITLE_MAX } from "/app/agent-menu.js";
import { sendAttempts as branchAttempts } from "/app/pending.js";
import { taskRecommendation } from "/app/task-recommendation.js";
import { beginLaunch, launchReceipt, launchedRun } from "/app/launch.js";
import { chatMessageSizeError } from "/app/chat-message.js";
import { threadBotChip, agentModelLabel } from "/app/model-picker.js";

const MODE_KEY = "rudder.uiMode";
const BRANCHES_KEY = "rudder.slackBranches"; // { [ws]: { [childRun]: parentRun } }
const CHANNEL_FILTERS = "rudder.channelFilters"; // { [ws]: filter }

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

function threadParents(ws, agents) {
  const branches = readBranchMap()[ws];
  return new Map(agents.map((a) => [a.id, a.parentRunId || branches?.[a.id]]));
}

function findThreadRoot(run, parents) {
  let current = run;
  const seen = new Set();
  while (!seen.has(current)) {
    seen.add(current);
    const parent = parents.get(current);
    if (!parent || !parents.has(parent)) return current;
    current = parent;
  }
  return run;
}

function rootOfThread(ws, run, agents) {
  return findThreadRoot(run, threadParents(ws, agents));
}

function threadFamily(ws, run, agents) {
  const parents = threadParents(ws, agents);
  const root = findThreadRoot(run, parents);
  return {
    root,
    children: agents.filter((a) => a.id !== root && findThreadRoot(a.id, parents) === root),
  };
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
let expandThread;
let dismissThread;
let prepareThreadSend;
let canBeside;
let besideThread;
export function configureThreads({ statusLabel, needsYou, isUnread, select, expand, dismiss, prepareSend, canOpenBeside, openBeside }) {
  statusLabelOf = statusLabel;
  needsYouOf = needsYou;
  isUnreadOf = isUnread;
  selectThread = select;
  expandThread = expand;
  dismissThread = dismiss;
  prepareThreadSend = prepareSend;
  canBeside = canOpenBeside;
  besideThread = openBeside;
}

function paintUnread(el, label, unread, pinned = false) {
  el.classList.toggle("unread", unread);
  if (unread || pinned) el.setAttribute("aria-label", label + (unread ? ", unread" : "") + (pinned ? ", pinned" : ""));
  else el.removeAttribute("aria-label");
}

function statusClass(a) {
  if (!a) return "idle";
  if (needsYouOf(a)) return "needs";
  if (canMergeChanges(a)) return "review";
  if (agentStatus(a).live) return "working";
  if (a.status === "failed" || a.status === "error") return "failed";
  if (isFinished(a)) return "done";
  return "idle";
}
// Only a state that asks for a look is said in words; the rest is the dot.
const LOUD = new Set(["needs", "review", "working", "failed"]);

/** Paint a status dot: its color class, and the pulse while working. */
function paintDot(dot, st) {
  dot.className = `dot sl-dot ${st}${st === "working" ? " live" : ""}`;
}

/* ------------------------------------------------------------------ */
/* Thread panel (side-panel.js)                                       */
/* ------------------------------------------------------------------ */

const motionAllowed = () => !matchMedia("(prefers-reduced-motion: reduce)").matches;
const threadEase = "cubic-bezier(.2,.8,.2,1)";
let currentThread = null; // { ws, run, panel, screen, updateHeader }

export function activeSlackThread() {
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

export function updateSlackThread() {
  if (!currentThread) return;
  currentThread.screen?.update?.();
  currentThread.updateHeader?.();
}

async function sideThreadStarted(ws, rootId, run, { handoff, text }) {
  recordThreadBranch(ws, rootId, run);
  if (handoff) {
    try {
      const response = await api("/api/app/agent-harness", { method: "POST", body: {
        workspace: ws, run, backend: handoff.backend, model: handoff.model,
        effort: handoff.effort ?? "auto", account: handoff.account, instructions: text,
      } });
      await launchReceipt(ws, response);
    } catch (err) {
      if (err.status === 401) return;
      toast(`Couldn’t confirm the switch to ${handoff.name}. ${err.message}`, { error: true });
      return text;
    }
  }
}

/**
 * The "New side thread" sheet for the agent `run`: what it should try and
 * the model it starts on. It starts from a copy of that agent's conversation
 * and files, and opens in the thread panel.
 */
function newSideThread(opts, { run, initialText = "", launchDraft }) {
  const { ws, findProject, findAgent, branchAgent } = opts;
  const agents = findProject(ws)?.agents || [];
  const a = findAgent(ws, run);
  const rootId = rootOfThread(ws, run, agents);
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
    launchDraft,
    makeBot: a ? (onChange) => threadBotChip({ agent: () => findAgent(ws, run), onChange }) : null,
    onBranched: (branchedRun, sent) => sideThreadStarted(ws, rootId, branchedRun, sent),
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
  const draft = { attempts: branchAttempts() };
  const pending = beginLaunch({
    ws, text: trimmed, label: "New side thread", thread: true, draft, status: "Copying conversation and files…",
  });
  try {
    const requestId = draft.attempts.id(JSON.stringify([trimmed, false, null, null]));
    const branchedRun = await requestAgentBranch({
      ws, run, requestId, text: trimmed, compact: false,
      onQueued: () => pending.progress("Waiting for the dashboard…"),
    });
    if (!pending.sameHome()) return;
    recordThreadBranch(ws, rootOfThread(ws, run, agents), branchedRun);
    void pending.done(branchedRun);
  } catch (err) {
    draft.attempts.settle(err.refused ? undefined : err);
    pending.fail(err.message, () => {
      toast(err.message, { error: true });
      newSideThread(opts, { run, initialText: trimmed, launchDraft: draft });
    });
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
    return threadFamily(ws, run, agents).children;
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

// A thread and its chat share one name. Keep the editor outside the feed so
// a new reply can reorder the rows without moving the field under the user.
function renameThread({ ws, findAgent, updateScreen }, run) {
  const find = () => findAgent(ws, run);
  const a = find();
  if (!a || a.pending) return;
  const { body, close } = openSheet({ title: "Rename thread", className: "sl-rename" });
  const form = h(`<form>
    <input class="input" type="text" maxlength="${TITLE_MAX}" aria-label="Thread name" autocomplete="off" enterkeyhint="done">
    <div class="d-actions">
      <button class="btn" type="button" data-act="close">Cancel</button>
      <button class="btn accent" type="submit" disabled>Save</button>
    </div>
  </form>`);
  const input = form.querySelector("input");
  const save = form.querySelector('[type="submit"]');
  input.value = a.title || "";
  input.addEventListener("input", () => {
    const name = cleanTitle(input.value);
    save.disabled = !name || name === cleanTitle(a.title);
  });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (save.disabled) return;
    close();
    void renameAgent({ ws, run, find, title: input.value, repaint: updateScreen });
  });
  body.append(form);
  input.focus();
  input.select();
}

export async function openSlackThread(opts) {
  const { ws, run, buildAgentScreen, findProject, findAgent, updateScreen, isSelected } = opts;
  if (!ws || !run) return false;
  if (currentThread && currentThread.ws === ws && currentThread.run === run) {
    placeSide();
    currentThread.updateHeader?.();
    return true;
  }

  const el = h(`<section class="sl-thread-panel" aria-label="Thread">
    <header class="sl-thread-head">
      <button type="button" class="icon-btn sl-th-back" aria-label="Back to channel">${icon("back")}</button>
      <span class="sl-th-logo" aria-hidden="true"></span>
      <div class="sl-th-titles">
        <button type="button" class="sl-th-title" title="Rename thread"></button>
        <div class="sl-th-sub"><span class="sl-th-ch"></span><span class="sl-th-state"><span class="dot sl-dot"></span><span class="sl-th-st"></span></span><button type="button" class="sl-th-model" aria-haspopup="dialog" hidden><span></span>${icon("chevron")}</button></div>
      </div>
      <button type="button" class="icon-btn sl-th-new" title="New side thread" aria-label="New side thread">${icon("branch")}</button>
      <button type="button" class="icon-btn sl-th-more" title="Thread actions" aria-label="Thread actions" aria-haspopup="menu">${icon("more")}</button>
      <button type="button" class="icon-btn sl-th-full" title="Open full screen" aria-label="Open full screen">${icon("expand")}</button>
      <button type="button" class="icon-btn sl-th-beside" title="Open another thread side by side" aria-label="Open another thread side by side">${icon("split")}</button>
      <button type="button" class="icon-btn sl-th-close" title="Close thread" aria-label="Close thread">${icon("x")}</button>
    </header>
    <div class="sl-thread-host"></div>
  </section>`);

  const logoEl = el.querySelector(".sl-th-logo");
  const titleEl = el.querySelector(".sl-th-title");
  const chEl = el.querySelector(".sl-th-ch");
  const stateEl = el.querySelector(".sl-th-state");
  const stEl = el.querySelector(".sl-th-st");
  const modelButton = el.querySelector(".sl-th-model");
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

  let closing = false;
  const handleClose = () => {
    if (closing) return;
    triggerHaptic("selection");
    closing = true;
    const finish = () => {
      if (currentThread?.panel !== panel || !isSelected()) return;
      const origin = document.querySelector(".slack-screen .sl-msg.active-thread");
      dismissThread({ ws, run });
      origin?.focus({ preventScroll: true });
    };
    if (!motionAllowed()) return finish();
    const exit = el.animate([{}, { opacity: 0, transform: "translateX(32px)" }],
      { duration: 135, easing: "ease-in", fill: "forwards" });
    exit.onfinish = finish;
  };

  const onRenameThread = () => renameThread(opts, run);
  titleEl.addEventListener("click", onRenameThread);
  const onOpenEditor = () => expandThread(ws, run, el, agentScreen, true);
  const agentScreen = buildAgentScreen(ws, run, { onClose: handleClose, onRenameThread, onOpenEditor, placeholder: "Reply in thread" });
  hostEl.appendChild(agentScreen.el);
  const editor = agentScreen.el.querySelector(".ed-toggle");
  if (editor) {
    const button = editor.cloneNode(true);
    button.className = "icon-btn sl-th-editor";
    button.addEventListener("click", onOpenEditor);
    el.querySelector(".sl-th-more").before(button);
  }
  modelButton.addEventListener("click", () => agentScreen.openModelPicker());

  let lastBackend = null;
  const updateHeader = () => {
    const p = findProject(ws);
    const a = findAgent(ws, run);
    const backend = a?.backend || "claude";
    if (lastBackend !== backend) {
      lastBackend = backend;
      logoEl.innerHTML = harnessLogo(backend);
    }
    setText(titleEl, a?.title || "Thread");
    titleEl.disabled = !a || !!a.pending;
    titleEl.setAttribute("aria-label", `${titleEl.textContent}. Rename thread`);
    setText(chEl, `#${p?.name || p?.repo || "channel"}`);
    const st = statusClass(a);
    stateEl.hidden = !LOUD.has(st);
    stateEl.className = `sl-th-state ${st}`;
    paintDot(stateEl.querySelector(".dot"), st);
    setText(stEl, a ? statusLabelOf(a) : "");
    const model = a?.pendingModel ?? a;
    modelButton.hidden = !model || !agentScreen.openModelPicker;
    if (model) {
      const label = model.modelName || model.model || agentModelLabel(a) || "Model";
      setText(modelButton.querySelector("span"), a.pendingModel ? `${label} · next turn` : label);
      modelButton.setAttribute("aria-label", `Change thread model, ${label}${a.pendingModel ? " next turn" : ""}`);
    }
  };

  el.querySelector(".sl-th-close").addEventListener("click", handleClose);
  el.querySelector(".sl-th-back").addEventListener("click", handleClose);
  el.querySelector(".sl-th-full").addEventListener("click", () => expandThread(ws, run, el, agentScreen));
  el.querySelector(".sl-th-beside").addEventListener("click", () => besideThread(ws, run));
  el.querySelector(".sl-th-new").addEventListener("click", () => { feel("thread"); newSideThread(opts, { run }); });
  // The agent screen's own actions (stop, rename, terminal, changes, notes):
  // its topbar is hidden in here, and its menu opens over the thread.
  el.querySelector(".sl-th-more").addEventListener("click", () => agentScreen.el.querySelector(".topbar .more")?.click());

  if (currentThread) {
    currentThread.screen?.destroy?.();
    currentThread = null;
  }
  const rows = document.querySelector(".slack-screen .sl-feed");
  const selected = rows?.querySelector(".active-thread");
  const next = rows?.querySelector(`.sl-msg[data-key="${CSS.escape(run)}"]`);
  if (selected && next && (selected.compareDocumentPosition(next) & Node.DOCUMENT_POSITION_PRECEDING)) {
    el.style.setProperty("--thread-offset", "-14px");
  }
  const opened = await openSide(panel);
  if (!opened || !isSelected()) {
    agentScreen.destroy?.();
    if (opened) closeSide(panel);
    return false;
  }
  currentThread = { ws, run, panel, screen: agentScreen, updateHeader, handleClose };
  agentScreen.update?.();
  updateHeader();
  updateScreen?.();
  if (el.classList.contains("side-sheet")) el.querySelector(".sl-th-back").focus({ preventScroll: true });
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

function latestReply(a) {
  const at = toMs(a.lastMessageAt) ?? 0;
  // A side thread copies its parent's transcript, including earlier replies.
  return a.lastMessage && at >= (toMs(a.createdAt) ?? 0) ? at : 0;
}

function snippetOf(a) {
  const raw = a.lastMessage || a.summary || a.lastOutput || a.task || a.prompt || "";
  return String(raw).trim() || statusLabelOf(a);
}

const KIDS_SHOWN = 3;
const RECENT_SHOWN = 5;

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
      </div>
    </header>
    <div class="sl-filters" role="group" aria-label="Filter threads">
      <button type="button" class="sl-filter on" data-f="recent" aria-pressed="true">Recent</button>
      <button type="button" class="sl-filter" data-f="unread" aria-pressed="false">Unread <span class="sl-filter-count"></span></button>
      <button type="button" class="sl-filter" data-f="all" aria-pressed="false">All <span class="sl-filter-count"></span></button>
      <button type="button" class="sl-filter" data-f="active" aria-pressed="false">Active <span class="sl-filter-count"></span></button>
      <button type="button" class="sl-filter" data-f="needs" aria-pressed="false">Needs you <span class="sl-filter-count"></span></button>
      <button type="button" class="sl-filter" data-f="inactive" aria-pressed="false">Inactive <span class="sl-filter-count"></span></button>
    </div>
    <div class="scroller has-composer">
      <div class="ptr">${icon("down")}</div>
      <div class="sl-feed"></div>
    </div>
    <div class="sl-route-result" role="status" hidden>
      <span class="sl-route-label"></span><button class="sl-open sl-separate" type="button" hidden>Send in new thread</button>
      <button class="sl-open sl-existing" type="button">Open thread</button>
      <button type="button" class="icon-btn" aria-label="Dismiss destination">${icon("x")}</button>
    </div>
  </section>`);

  const bar = el.querySelector(".topbar");
  const titleEl = el.querySelector(".title");
  const scroller = el.querySelector(".scroller");
  const feedEl = el.querySelector(".sl-feed");
  feedEl.dataset.pinAgents = ws;
  el.querySelector(".back").addEventListener("click", (e) => { e.preventDefault(); goBack("/app"); });

  // Each channel keeps the filter it was left on, on this device.
  const savedFilters = ls.get(CHANNEL_FILTERS) || {};
  let filter = el.querySelector(`.sl-filter[data-f="${savedFilters[ws]}"]`) ? savedFilters[ws] : "recent";
  let scrolledOnce = false;
  let following = true;
  let lastScroll = 0;
  scroller.addEventListener("scroll", () => {
    const top = scroller.scrollTop;
    if (scroller.scrollHeight - scroller.clientHeight - top <= 56) following = true;
    else if (top < lastScroll) following = false;
    lastScroll = top;
  });
  // Measure after rendering. A long Markdown URL can occupy a single word.
  function measureReplies() {
    if (!activityView() || !feedEl.isConnected) return;
    const measurements = [];
    for (const row of feedEl.querySelectorAll(".sl-msg")) {
      const copy = row.querySelector(".sl-snippet-text");
      const expanded = row.classList.contains("expanded");
      const clipped = !expanded && copy.scrollHeight > copy.clientHeight + 1;
      measurements.push([row.querySelector('[data-act="expand"]'), !expanded && !clipped]);
      const bottom = clipped && copy.getBoundingClientRect().bottom;
      for (const link of copy.querySelectorAll("a")) {
        const hidden = clipped && link.getBoundingClientRect().top >= bottom;
        if (link.inert !== hidden) link.inert = hidden;
      }
    }
    for (const [button, hidden] of measurements) {
      if (button.hidden !== hidden) button.hidden = hidden;
    }
  }
  const resize = new ResizeObserver(() => {
    measureReplies();
    if (following) scroller.scrollTop = scroller.scrollHeight;
  });
  resize.observe(scroller);
  resize.observe(feedEl);
  const activityView = () => filter === "recent" || filter === "unread" || filter === "inactive";
  const filterBtns = [...el.querySelectorAll(".sl-filter")];
  const setFilter = (next) => {
    const previous = filterBtns.find((b) => b.dataset.f === filter);
    const selected = filterBtns.find((b) => b.dataset.f === next);
    const before = previous.getBoundingClientRect();
    filter = next;
    ls.set(CHANNEL_FILTERS, { ...(ls.get(CHANNEL_FILTERS) || {}), [ws]: next });
    scrolledOnce = false;
    for (const b of filterBtns) {
      const on = b.dataset.f === filter;
      b.classList.toggle("on", on);
      b.setAttribute("aria-pressed", String(on));
    }
    update();
    const animate = motionAllowed();
    if (animate && previous !== selected) {
      const after = selected.getBoundingClientRect();
      selected.querySelector(".sl-underline").animate([
        { transform: `translateX(${before.left - after.left}px) scaleX(${before.width / after.width})` },
        { transform: "none" },
      ], { duration: 220, easing: threadEase });
    }
    selected.scrollIntoView({ inline: "nearest", block: "nearest", behavior: animate ? "smooth" : "instant" });
  };
  for (const btn of filterBtns) {
    btn.append(h('<span class="sl-underline" aria-hidden="true"></span>'));
    btn.classList.toggle("on", btn.dataset.f === filter);
    btn.setAttribute("aria-pressed", String(btn.dataset.f === filter));
  }
  for (const btn of filterBtns) btn.addEventListener("click", () => { if (btn.dataset.f !== filter) feel("tap"); setFilter(btn.dataset.f); });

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

  const threadOpts = { ws, findProject, findAgent, branchAgent, updateScreen };
  const openThread = (runId, sound = false) => {
    if (currentThread?.ws === ws && currentThread.run === runId) return;
    if (sound) feel("tap");
    else triggerHaptic("selection");
    selectThread(ws, runId);
  };
  const receipt = el.querySelector(".sl-route-result");
  const separate = receipt.querySelector(".sl-separate");
  let stopReceiptCheck;
  function clearReceipt() {
    stopReceiptCheck?.();
    stopReceiptCheck = null;
    receipt.hidden = true;
  }
  const showDestination = (label, run, offerNew = false) => {
    separate.hidden = !offerNew;
    receipt.hidden = false;
    setText(receipt.querySelector("span"), label);
    const open = receipt.querySelector(".sl-existing");
    setText(open, "Open thread");
    open.hidden = !run;
    open.onclick = () => openThread(run);
  };
  receipt.querySelector(".icon-btn").onclick = clearReceipt;
  function showBlockedThread(run, title, offerNew) {
    const update = state => {
      const ask = pendingAsks(findAgent(ws, run))[0];
      const [status, action, label] = inputNotice(state, ask);
      showDestination(title + " · " + status, run, offerNew);
      const open = receipt.querySelector(".sl-existing");
      if (action === "ask") setText(open, label);
      if (action === "terminal") {
        setText(open, label);
        open.onclick = () => {
          const current = stopReceiptCheck;
          void setTerminal({ ws, run, findAgent, reviewInput: true, onClose: () => {
            if (el.isConnected && current === stopReceiptCheck) showBlockedThread(run, title, offerNew);
          } }, true);
        };
      }
    };
    stopReceiptCheck?.();
    update("checking");
    stopReceiptCheck = watchInput(ws, run, update);
  }
  const sideThread = (a) => { feel("thread"); newSideThread(threadOpts, { run: a.id }); };
  const expandRow = (a) => {
    if (currentThread?.ws === ws && currentThread.run === a.id) {
      expandThread(ws, a.id, currentThread.panel.el, currentThread.screen);
    } else {
      const row = feedEl.querySelector(`.sl-msg[data-key="${CSS.escape(a.id)}"], [data-kid="${CSS.escape(a.id)}"]`);
      if (row) expandThread(ws, a.id, row);
    }
  };
  const threadMenu = (a) => [
    { icon: "edit", label: "Rename thread", disabled: !!a.pending, run: () => renameThread(threadOpts, a.id) },
    { icon: "branch", label: "New side thread", run: () => sideThread(a) },
    { icon: "expand", label: "Open full screen", run: () => expandRow(a) },
    { icon: "split", label: "Open side by side", disabled: !canBeside(), run: () => besideThread(ws, a.id) },
    { icon: "pin", label: a.pinned ? "Unpin" : "Pin", run: () => pinAgent({ ws, run: a.id, find: () => findAgent(ws, a.id), pinned: !a.pinned, repaint: updateScreen }) },
    { icon: "trash", label: "Close thread", danger: true, run: () => deleteAgent(ws, a) },
  ];

  // One listener for every row: the row opens its thread, a side thread row
  // opens that one, and the hover buttons act on the row's thread.
  const rowAgent = (row) => findAgent(ws, row.dataset.kid || row.dataset.key);
  feedEl.addEventListener("click", (e) => {
    if (e.target.closest(".sl-snippet a")) return;
    const showAll = e.target.closest(".sl-show-all");
    if (showAll) { setFilter("all"); return; }
    const row = e.target.closest(".sl-msg");
    if (!row) return;
    const kid = e.target.closest("[data-kid]");
    if (kid) { openThread(kid.dataset.kid, true); return; }
    if (e.target.closest(".sl-kid-more")) { openThread(row.dataset.key, true); return; }
    const a = rowAgent(row);
    if (!a) return;
    const act = e.target.closest("[data-act]");
    if (!act && e.target.closest(".sl-snippet") && !window.getSelection()?.isCollapsed) return;
    if (!act) { openThread(a.id, true); return; }
    if (act.dataset.act === "expand") {
      const preview = row.querySelector(".sl-snippet");
      const from = preview.offsetHeight;
      for (const animation of preview.getAnimations()) animation.cancel();
      const expanded = row.classList.toggle("expanded");
      act.setAttribute("aria-expanded", String(expanded));
      setText(act, expanded ? "Show less" : "Show more");
      if (expanded) following = false;
      measureReplies();
      const to = preview.offsetHeight;
      if (motionAllowed() && from !== to) {
        preview.animate([{ height: from + "px" }, { height: to + "px" }], { duration: 200, easing: threadEase });
      }
    } else if (act.dataset.act === "open") {
      if (currentThread?.ws === ws && currentThread.run === a.id) currentThread.handleClose();
      else openThread(a.id);
    } else if (act.dataset.act === "side") sideThread(a);
    else if (act.dataset.act === "full") expandRow(a);
    else showAgentMenu({ anchor: act, label: a.title || "Thread actions", returnFocus: act, items: threadMenu(a) });
  });
  // Right click, the menu key, or a held press on a phone.
  rowMenu(feedEl, ".sl-msg, [data-kid]", (row, at) => {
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
    else triggerHaptic("selection");
  });

  const starts = sendAttempts();
  let launchDraft = {};
  const tools = h(`<div class="c-tools"></div>`);
  const destination = h(`<label class="sl-route tool-chip">
    <select aria-label="Thread destination">
      <option value="auto">Auto-route</option>
      <option value="general">General</option>
      <option value="new">New thread</option>
    </select>${icon("chevron")}
  </label>`);
  const routeMode = destination.querySelector("select");
  let explicitDestination = false;
  const taskModel = modelChip(ws, { onPicked: syncModel });
  function syncModel() {
    recommendation.reset();
    taskModel.refresh();
  }
  const routeHint = h('<span class="sl-route-hint"></span>');
  const progress = h('<span class="sl-progress" role="status" aria-atomic="true"></span>');
  tools.append(destination, taskModel.el, routeHint, progress);
  const showSendStatus = (label, run) => {
    progress.replaceChildren();
    if (run) {
      const link = h(`<button type="button" class="sl-sent"></button>`);
      setText(link, label);
      link.title = "Open thread";
      link.setAttribute("aria-label", `${label}. Open thread`);
      link.onclick = () => openThread(run);
      progress.append(link);
    } else {
      setText(progress, label);
    }
  };
  const paintComposerDestination = () => {
    if (routeMode.disabled) return;
    const p = findProject(ws);
    const name = p?.name || p?.repo || "channel";
    destination.hidden = !p;
    if (!p) {
      taskModel.el.hidden = true;
      recommendation.update(false);
      routeHint.hidden = false;
      setText(routeHint, "Waiting for the channel to load…");
      return;
    }
    const routing = app.store.state.home?.threadRouting;
    const local = routing === "local";
    const updateNeeded = !local && routing !== "auto";
    routeMode.querySelector('[value="auto"]').disabled = updateNeeded;
    routeMode.querySelector('[value="general"]').disabled = !routing;
    if (!explicitDestination || routeMode.selectedOptions[0]?.disabled) {
      routeMode.value = !updateNeeded ? "auto" : routing ? "general" : "new";
    }
    const label = routeMode.value === "new" ? `New thread in #${name}`
      : routeMode.value === "general" ? `Message General in #${name}`
      : `Message #${name}`;
    routeMode.title = routeMode.value === "auto"
      ? "Continue matching active threads. Other messages go to " + (local ? "General." : "Gemini Decision 2 for routing by thread title.")
      : routeMode.value === "general" ? "Use this project's General chat" : "Start a separate conversation";
    routeHint.hidden = !updateNeeded && routeMode.value !== "auto";
    setText(routeHint, updateNeeded ? "Update your machine to use Auto-route."
      : local ? "Continues active threads or sends to General"
      : "Active threads first. Gemini uses messages and titles for other matches.");
    taskModel.el.hidden = routeMode.value !== "new";
    recommendation.update(!taskModel.el.hidden);

    composer.textarea.placeholder = label;
    composer.textarea.setAttribute("aria-label", label);
  };

  const composer = createComposer({
    placeholder: "Message channel",
    draftKey: `slack:${ws}`,
    hint: coarse ? "" : "Enter to send · Shift+Enter for a new line",
    attachments: true,
    workspace: ws,
    onSubmit: async (text, files = []) => {
      if (/^\/model\s*$/i.test(text) && !files.length) {
        openModelPicker(ws, { onPicked: syncModel });
        return true;
      }
      if (!text) { toast("Write a message to send", { error: true }); return false; }
      feel("send");
      if (!findProject(ws)) {
        toast("Wait for the channel to load before sending.", { error: true });
        return false;
      }
      const mode = routeMode.value;
      const launch = mode === "new" ? recommendation.launch : undefined;
      const requestId = starts.id(JSON.stringify([mode, launch, text, ...files.map((f) => [f.name, f.file?.size])]));
      const pending = mode === "new" && !/^[$/]/.test(text) ? beginLaunch({
        ws, text, files, label: "New thread", thread: true, draft: launchDraft,
        status: files.length ? "Uploading attachments…" : "Preparing workspace…",
      }) : null;
      let result;
      let trackSend;
      let submitted = false;
      clearReceipt();
      routeMode.disabled = true;
      composer.el.setAttribute("aria-busy", "true");
      try {
        const paths = [];
        for (const [i, f] of files.entries()) {
          if (!f.path) {
            showSendStatus(files.length > 1 ? `Uploading ${i + 1} of ${files.length}…` : "Uploading…");
            f.path = await uploadAttachment(ws, f.file);
          }
          paths.push(f.path);
        }
        const message = withAttachments(text, paths);
        const sizeError = chatMessageSizeError(message);
        if (sizeError) {
          if (pending) pending.fail(sizeError);
          else toast(sizeError, { error: true });
          return false;
        }
        if (mode !== "new") trackSend = prepareThreadSend(ws);
        showSendStatus(mode === "general" ? "Sending to General…" : mode === "new" ? "Starting thread…" : "Sending…");
        pending?.progress("Preparing workspace…");
        submitted = true;
        result = await api("/api/app/thread-decisions", {
          method: "POST", body: { workspace: ws, text: message, requestId, files: files.length, mode, launch },
        });
        if (result?.status === "refused") {
          starts.settle();
          pending?.fail(result.error || "The thread declined this message. Your draft is still here.");
          const target = result.decision?.title || "the matching thread";
          const run = result.decision?.run;
          if (inputBlocked(result.code) && run) {
            showBlockedThread(run, target, composer.textarea.value.trim() === text && mode !== "new");
          } else {
            showDestination(result.code === "not_submitted" ? "Delivery unconfirmed. Check the thread before sending again."
              : result.error || "The thread declined this message. Your draft is still here.", run);
          }
          return false;
        }
        if (!result?.ok || !["delivered", "queued"].includes(result.status)
            || !["continue", "new"].includes(result.decision?.kind)
            || (result.decision.kind === "continue" && !result.decision.run)) {
          throw new Error("Rudder could not confirm the send. Your draft is still here.");
        }
        if (pending) {
          const run = await launchedRun(ws, result, () => pending.progress("Waiting for the dashboard…"));
          result = { ...result, status: "delivered", run };
          launchDraft = {};
          void pending.done(run);
        }
        starts.settle();
      } catch (err) {
        starts.settle(err.refused ? undefined : err);
        pending?.fail(err.message);
        if (err.status !== 401) {
          const uncertain = [0, 502, 504].includes(err.status) || err.message.includes("effect unknown");
          showDestination(uncertain && !submitted
            ? "Upload interrupted. Your message hasn’t been sent."
            : uncertain ? "Delivery unconfirmed. Check the channel before retrying." : err.message);
        }
        return false;
      } finally {
        routeMode.disabled = false;
        composer.el.removeAttribute("aria-busy");
        progress.replaceChildren();
      }

      explicitDestination = false;
      paintComposerDestination();
      const queued = result.status === "queued";
      const continued = result.decision.kind === "continue";
      if (continued) {
        trackSend?.({ run: result.decision.run, requestId: result.requestId ?? requestId, text, files, queued });
      }
      const run = continued ? result.decision.run : result.run;
      const target = result.decision.title || (result.decision.reason === "command" ? "the dashboard" : "a new thread");
      showSendStatus(`${queued ? "Queued for" : "Sent to"} ${target}`, run);
      // The receipt settles the composer. A refresh can lag and must never
      // move someone out of the filter they are reading.
      if (continued) void refreshState();
      else if (!pending) void app.refreshAfterLaunch();
      return true;
    },
  });
  const recommendation = taskRecommendation(ws, composer, taskModel);
  // Only an explicit choice changes the destination. Keep the draft and
  // uploaded files in the same composer and use the normal send path.
  separate.onclick = () => {
    if (separate.hidden || routeMode.disabled) return;
    separate.hidden = true;
    routeMode.value = "new";
    explicitDestination = true;
    paintComposerDestination();
    composer.el.querySelector("form").requestSubmit();
  };
  composer.textarea.addEventListener("input", () => {
    clearReceipt();
    if (!routeMode.disabled && composer.textarea.value) progress.replaceChildren();
  });
  routeMode.addEventListener("change", () => {
    progress.replaceChildren();
    clearReceipt();
    explicitDestination = true;
    paintComposerDestination();
  });
  el._composerDrop = composer;
  el.appendChild(composer.el);
  composer.el.prepend(tools);

  const createRow = (item) => {
    if (item.day) return h(`<div class="sl-date-div"><span></span></div>`);
    if (item.empty) return h(`<div class="sl-empty"></div>`);
    return h(`<article class="sl-msg" tabindex="0">
      <div class="sl-avatar" aria-hidden="true"></div>
      <div class="sl-body">
        <div class="sl-meta">
          <span class="sl-title"></span>
          <span class="sl-when"><span class="pin-indicator" hidden aria-hidden="true">${icon("pin")}</span><span class="dot sl-dot"></span><span class="sl-st"></span><span class="sl-time"></span></span>
        </div>
        <div class="sl-snippet"><span class="sl-snippet-source" hidden>${icon("branch")}<span></span></span><div class="sl-snippet-text"></div></div>
        <div class="sl-reply-tools" hidden>
          <span class="sl-new">New reply</span>
          <button type="button" data-act="expand" hidden aria-expanded="false">Show more</button>
          <button type="button" data-act="open">Open thread ${icon("chevron")}</button>
        </div>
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
      if (item.filter === "unread") {
        row.innerHTML = `<h3>All caught up</h3><p>New replies will appear here. <button type="button" class="sl-show-all">Browse threads</button></p>`;
      } else if (item.filter === "inactive") {
        row.innerHTML = `<p>No inactive threads. <button type="button" class="sl-show-all">Show all</button></p>`;
      } else if (item.filter === "all" || item.filter === "recent") {
        row.innerHTML = `<h3><span aria-hidden="true">#</span> ${escapeHtml(item.name)}</h3>
          <p>Send a message to continue a thread or chat in General.</p>`;
      } else {
        row.innerHTML = `<p>${item.filter === "needs" ? "Nothing needs you" : "No agents are working"} in #${escapeHtml(item.name)}. <button type="button" class="sl-show-all">Show all</button></p>`;
      }
      return;
    }
    const { a, kids, open, at, reply, replyAt } = item;
    row.dataset.replyAt = String(replyAt);
    const st = statusClass(a);
    const selected = open === a.id || kids.some((k) => k.id === open);
    row.classList.toggle("active-thread", selected);
    if (selected) row.setAttribute("aria-current", "true");
    else row.removeAttribute("aria-current");
    row.classList.toggle("quiet", !LOUD.has(st));
    const avatar = row.querySelector(".sl-avatar");
    const backend = a.backend || "claude";
    if (avatar.dataset.backend !== backend) {
      avatar.dataset.backend = backend;
      avatar.innerHTML = harnessLogo(backend);
    }
    const title = a.title || "Untitled thread";
    const unread = isUnreadOf(ws, a.id);
    paintUnread(row, title, unread, a.pinned);
    const actions = row.querySelector(".sl-reply-tools");
    actions.hidden = !activityView();
    const openButton = actions.querySelector('[data-act="open"]');
    if (openButton.getAttribute("aria-expanded") !== String(open === a.id)) {
      openButton.setAttribute("aria-expanded", String(open === a.id));
      openButton.innerHTML = open === a.id ? `Close thread ${icon("x")}` : `Open thread ${icon("chevron")}`;
    }
    const badge = actions.querySelector(".sl-new");
    badge.hidden = !unread;
    setText(badge, needsYouOf(a) ? "Needs you" : "New reply");
    const expand = actions.querySelector('[data-act="expand"]');
    const waiting = activityView() && agentStatus(a).live && toMs(a.inputAt) > replyAt;
    const snippet = waiting ? "Waiting for a reply…" : activityView() && replyAt ? reply.lastMessage.trim() : snippetOf(reply);
    if (!activityView() || row.dataset.replyVersion !== String(replyAt)) {
      row.classList.remove("expanded");
      expand.setAttribute("aria-expanded", "false");
      setText(expand, "Show more");
    }
    row.dataset.replyVersion = String(replyAt);
    const heading = row.querySelector(".sl-title");
    setText(heading, title);
    heading.title = [title, agentModelLabel(a)].filter(Boolean).join(" · ");
    const when = row.querySelector(".sl-when");
    when.className = `sl-when ${st}`;
    when.querySelector(".pin-indicator").hidden = !a.pinned;
    const dot = when.querySelector(".dot");
    dot.hidden = !LOUD.has(st);
    paintDot(dot, st);
    setText(when.querySelector(".sl-st"), LOUD.has(st) ? statusLabelOf(a) : "");
    setText(when.querySelector(".sl-time"), rel(at));
    const source = row.querySelector(".sl-snippet-source");
    const origin = activityView() ? item.parentTitle : reply !== a ? reply.title || "Side thread" : null;
    source.hidden = !origin;
    if (origin) setText(source.querySelector("span"), origin);
    const copy = row.querySelector(".sl-snippet-text");
    const key = `${activityView()}:${markdownReady()}:${snippet}`;
    if (copy._renderKey !== key) {
      if (activityView()) renderThreadReply(copy, snippet);
      else renderMarkdownExcerpt(copy, snippet);
      copy._renderKey = key;
    }

    // Its side threads, each a row of its own under the snippet.
    const kidsEl = row.querySelector(".sl-kids");
    kidsEl.dataset.pinAgents = ws;
    kidsEl.hidden = !kids.length;
    const shown = kids.slice(0, KIDS_SHOWN);
    const rest = kids.length - shown.length;
    reconcile(kidsEl, [...shown, ...(rest > 0 ? [{ id: "more", rest }] : [])], (k) => k.id,
      (k) => (k.rest
        ? h(`<button type="button" class="sl-kid sl-kid-more"><span class="sl-kid-t"></span></button>`)
        : h(`<button type="button" class="sl-kid"><span class="dot sl-dot"></span><span class="sl-kid-t"></span><span class="pin-indicator" hidden aria-hidden="true">${icon("pin")}</span><span class="sl-kid-st"></span></button>`)),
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
        paintUnread(b, label, isUnreadOf(ws, k.id), k.pinned);
        b.querySelector(".pin-indicator").hidden = !k.pinned;
        paintDot(b.querySelector(".dot"), kst);
        setText(b.querySelector(".sl-kid-t"), label);
        setText(b.querySelector(".sl-kid-st"), LOUD.has(kst) ? statusLabelOf(k) : "");
        b.title = [k.title, agentModelLabel(k)].filter(Boolean).join(" · ");
      });
  };

  function update() {
    const p = findProject(ws);
    const name = p?.name || p?.repo || "channel";
    setText(titleEl, name);
    paintComposerDestination();

    const allAgents = (p?.agents || []).filter((a) => !a.closedAt);

    const parents = threadParents(ws, allAgents);
    const groupsById = new Map();
    for (const a of allAgents) {
      const root = findThreadRoot(a.id, parents);
      if (!groupsById.has(root)) groupsById.set(root, { a: null, kids: [], reply: null, replyAt: 0 });
      const group = groupsById.get(root);
      if (a.id === root) group.a = a;
      else group.kids.push(a);
      const at = latestReply(a);
      if (at > group.replyAt) {
        group.reply = a;
        group.replyAt = at;
      }
    }
    const working = (a) => agentStatus(a).live;
    const byPin = (a, b) => Number(!!b.pinned) - Number(!!a.pinned);
    const groups = [...groupsById.values()];
    for (const g of groups) {
      g.kids.sort(byPin);
      g.at = Math.max(g.replyAt, toMs(g.a.createdAt) ?? 0);
      g.reply ??= g.a;
    }
    const count = (test) => groups.filter(({ a, kids }) => [a, ...kids].some(test)).length;
    const unread = (a) => isUnreadOf(ws, a.id);
    const inactive = (a) => agentGroup(a, unread(a)) === "inactive";
    const counts = { all: groups.length, inactive: allAgents.filter(inactive).length, unread: allAgents.filter(unread).length, active: count(working), needs: count(needsYouOf) };
    for (const b of filterBtns) setText(b.querySelector(".sl-filter-count"), counts[b.dataset.f] ? String(counts[b.dataset.f]) : "");

    const open = activeSlackThread()?.ws === ws ? activeSlackThread().run : null;
    el.classList.toggle("thread-open", Boolean(open));

    // Activity is per conversation. A branch's reply opens that branch, even
    // when it is buried under a quiet parent in the full directory.
    feedEl.classList.toggle("activity", activityView());
    let ordered;
    if (activityView()) {
      const replies = allAgents.map((a) => {
        const replyAt = latestReply(a);
        const parent = groupsById.get(findThreadRoot(a.id, parents))?.a;
        const at = Math.max(replyAt, toMs(a.inputAt) || 0, toMs(a.createdAt) || 0);
        return { a, kids: [], reply: a, at, replyAt, parentTitle: parent !== a ? parent?.title : null };
      }).sort((x, y) => x.at - y.at);
      if (filter === "inactive") ordered = replies.filter(({ a }) => inactive(a));
      else if (filter === "unread") ordered = replies.filter(({ a }) => unread(a));
      else ordered = replies.filter(({ a }, index) => index >= replies.length - RECENT_SHOWN || a.id === open);
    } else {
      ordered = groups
        .filter(({ a, kids }) => filter === "all" || [a, ...kids].some(filter === "active" ? working : needsYouOf))
        .sort((x, y) => byPin(x.a, y.a) || x.at - y.at);
    }

    const items = [];
    let lastDay = "";
    for (const g of ordered) {
      const day = !activityView() && g.a.pinned ? "Pinned" : dayBucket(g.at);
      if (day !== lastDay) {
        lastDay = day;
        items.push({ key: `day:${day}`, day });
      }
      items.push({ key: g.a.id, ...g, open });
    }
    if (!ordered.length) items.push({ key: `empty:${filter}:${name}`, empty: true, filter, name });
    const follow = !scrolledOnce || following;
    const focused = feedEl.contains(document.activeElement) ? document.activeElement : null;
    let anchor;
    let anchorTop;
    if (!follow) {
      // Keep a visible conversation in place while other conversations move.
      const viewport = scroller.getBoundingClientRect();
      const steady = new Map(ordered.map(({ a, replyAt }) => [a.id, String(replyAt)]));
      anchor = [...feedEl.children].find((row) => {
        if (!row.classList.contains("sl-msg") || steady.get(row.dataset.key) !== row.dataset.replyAt) return false;
        const bounds = row.getBoundingClientRect();
        return bounds.bottom > viewport.top && bounds.top < viewport.bottom;
      });
      anchorTop = anchor?.getBoundingClientRect().top;
    }
    feedEl.classList.toggle("is-empty", !ordered.length);
    reconcile(feedEl, items, (item) => item.key, createRow, paintRow);
    measureReplies();

    if (focused?.isConnected && focused !== document.activeElement) focused.focus({ preventScroll: true });
    if (follow && ordered.length) {
      scrolledOnce = true;
      following = true;
      scroller.scrollTop = scroller.scrollHeight;
      lastScroll = scroller.scrollTop;
    } else if (anchor) {
      scroller.scrollTop += anchor.getBoundingClientRect().top - anchorTop;
    }
  }

  const stopMarkdown = onMarkdownReady(update);
  return {
    el,
    update,
    destroy() {
      clearReceipt();
      stopMarkdown();
      resize.disconnect();
      previewBtn.destroy?.();
    },
  };
}
