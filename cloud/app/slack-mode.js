// Slack mode: Projects as #channels, top-level posts as agents, and threads
// (including Rudder-branched agents) opening in the right-hand sidepanel on
// desktop or a slide-over sheet on iPhone. In normal Agents mode, every
// branched agent remains a regular separate agent.
import { h, icon, setText, escapeHtml } from "/app/render.js";
import { ls, api, toast, showError } from "/app/core.js";
import { feel } from "/app/feel.js";
import { harnessLogo } from "/app/harness-logos.js";
import { openSide, closeSide, dragColumn } from "/app/side-panel.js";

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
const pendingBranches = new Map(); // ws -> { parentRun, knownIds: Set<string>, at: number, open: boolean }

export function watchPendingBranch(ws, parentRun, knownIds, open = true) {
  pendingBranches.set(ws, { parentRun, knownIds: new Set(knownIds), at: Date.now(), open });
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
  if (pending.open && onResolved) onResolved(added.id);
}

/* ------------------------------------------------------------------ */
/* Mode switcher (Chat | Threads)                                     */
/* ------------------------------------------------------------------ */

const HASH_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="4" y1="9" x2="20" y2="9"/><line x1="4" y1="15" x2="20" y2="15"/><line x1="10" y1="3" x2="8" y2="21"/><line x1="16" y1="3" x2="14" y2="21"/></svg>`;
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
/* Slack Thread Sidepanel (uses side-panel.js)                        */
/* ------------------------------------------------------------------ */

let currentThread = null; // { ws, run, panel, screen, updateHeader }

export function activeSlackThread() {
  return currentThread ? { ws: currentThread.ws, run: currentThread.run } : null;
}

export function closeSlackThread() {
  if (!currentThread) return;
  const t = currentThread;
  currentThread = null;
  t.screen?.destroy?.();
  closeSide(t.panel);
}

let pendingThreadOpenOpts = null;

export function updateSlackThread() {
  if (pendingThreadOpenOpts) {
    const { ws, findProject, buildAgentScreen, findAgent, branchAgent, navigate, agentPath, updateScreen } = pendingThreadOpenOpts;
    const agents = findProject(ws)?.agents || [];
    resolvePendingBranches(ws, agents, (newRun) => {
      pendingThreadOpenOpts = null;
      feel("thread");
      void openSlackThread({ ws, run: newRun, buildAgentScreen, findProject, findAgent, branchAgent, navigate, agentPath, updateScreen });
    });
  }
  if (!currentThread) return;
  currentThread.screen?.update?.();
  currentThread.updateHeader?.();
}

/**
 * Start a side thread from any regular conversation:
 * - With `directText` (from Cmd+Shift+Enter or `/thread <msg>`): branches
 *   immediately and opens the new thread in the right-hand sidepanel.
 * - With `quote` (from highlight -> Thread or hover -> Reply in thread): opens
 *   the branch composer pre-seeded with the quoted text, and opens the new
 *   thread in the sidepanel once created.
 */
export async function startConversationThread({
  ws,
  run,
  quote = "",
  directText = "",
  findProject,
  findAgent,
  buildAgentScreen,
  branchAgent,
  navigate,
  agentPath,
  updateScreen,
}) {
  if (!ws || !run) return;
  const p = findProject(ws);
  const a = findAgent(ws, run);
  const agents = p?.agents || [];
  const knownIds = agents.map((x) => x.id);
  const rootId = rootOfThread(ws, run, agents);
  const openOpts = { ws, buildAgentScreen, findProject, findAgent, branchAgent, navigate, agentPath, updateScreen };

  const handleBranched = (res) => {
    const newRun = res?.run || res?.runId;
    if (newRun) {
      recordThreadBranch(ws, rootId, newRun);
      feel("thread");
      void openSlackThread({ ...openOpts, run: newRun });
    } else {
      pendingThreadOpenOpts = openOpts;
      watchPendingBranch(ws, rootId, knownIds, true);
    }
  };

  const trimmed = String(directText || "").trim();
  if (trimmed) {
    feel("thread");
    toast("Starting thread…");
    try {
      const res = await api("/api/app/agent-branch", {
        method: "POST",
        body: { workspace: ws, run, text: trimmed, compact: false },
      });
      handleBranched(res);
    } catch (err) {
      showError(err);
    }
    return;
  }

  const initialText = quote
    ? `${String(quote).trim().split("\n").map((l) => `> ${l}`).join("\n")}\n\n`
    : "";
  branchAgent({
    ws,
    run,
    title: a?.title || "this chat",
    backend: a?.backend,
    initialText,
    onBranched: handleBranched,
  });
}

/**
 * Topbar "Threads" toggle button for any regular AgentScreen: shows live count
 * of side threads attached to this conversation and opens/closes the sidepanel.
 */
export function threadsButton(opts) {
  const { ws, run, findProject } = opts;
  const btn = h(`<button type="button" class="icon-btn th-toggle" aria-label="Threads" title="Threads (Cmd+Shift+Enter to send as a thread)">${THREADS_SVG}<span class="th-count" hidden></span></button>`);
  const countEl = btn.querySelector(".th-count");

  const getChildren = () => {
    const agents = findProject(ws)?.agents || [];
    const rootId = rootOfThread(ws, run, agents);
    return childBranchesOf(ws, rootId, agents);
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
      closeSlackThread();
      btn.sync();
      return;
    }
    const kids = getChildren();
    if (kids.length) {
      void openSlackThread({ ...opts, run: kids[0].id });
    } else {
      void startConversationThread(opts);
    }
  });

  btn.sync();
  return btn;
}

export async function openSlackThread({
  ws,
  run,
  buildAgentScreen,
  findProject,
  findAgent,
  branchAgent,
  navigate,
  agentPath,
  updateScreen,
}) {
  if (!ws || !run) return false;
  if (currentThread && currentThread.ws === ws && currentThread.run === run) {
    currentThread.updateHeader?.();
    return true;
  }

  const el = h(`<section class="sl-thread-panel" aria-label="Thread">
    <div class="sl-thread-grip" aria-hidden="true"></div>
    <header class="sl-thread-head">
      <div class="sl-th-avatar"></div>
      <div class="sl-th-titles">
        <div class="sl-th-title">Thread</div>
        <div class="sl-th-sub"></div>
      </div>
      <button type="button" class="icon-btn sl-th-branch" title="Branch into a new thread" aria-label="Branch thread">${icon("branch")}</button>
      <button type="button" class="icon-btn sl-th-full" title="Open full screen" aria-label="Open full screen">${icon("expand")}</button>
      <button type="button" class="icon-btn sl-th-close" title="Close thread" aria-label="Close thread">${icon("x")}</button>
    </header>
    <div class="sl-thread-branches" hidden></div>
    <div class="sl-thread-host"></div>
  </section>`);

  el.querySelector(".sl-thread-grip").addEventListener("pointerdown", dragColumn);
  const avEl = el.querySelector(".sl-th-avatar");
  const titleEl = el.querySelector(".sl-th-title");
  const subEl = el.querySelector(".sl-th-sub");
  const branchesEl = el.querySelector(".sl-thread-branches");
  const hostEl = el.querySelector(".sl-thread-host");

  const panel = {
    el,
    async close() {
      if (currentThread?.panel === panel) {
        currentThread.screen?.destroy?.();
        currentThread = null;
      }
      return true;
    },
  };

  const handleClose = () => {
    closeSlackThread();
    updateScreen?.();
  };

  const agentScreen = buildAgentScreen(ws, run, { onClose: handleClose });
  hostEl.appendChild(agentScreen.el);

  let lastAvBackend = null;
  const updateHeader = () => {
    const p = findProject(ws);
    const a = findAgent(ws, run);
    const agents = p?.agents || [];
    const backend = a?.backend || "claude";
    if (lastAvBackend !== backend) {
      lastAvBackend = backend;
      avEl.innerHTML = harnessLogo(backend);
    }
    setText(titleEl, a?.title || "Thread");
    const modelStr = a?.modelName || a?.model || "";
    setText(subEl, `#${p?.name || p?.repo || "channel"}${modelStr ? ` · ${modelStr}` : ""}`);

    // Show branch switcher if this thread has a parent or child branches.
    const rootId = rootOfThread(ws, run, agents);
    const rootAgent = agents.find((x) => x.id === rootId);
    const children = childBranchesOf(ws, rootId, agents);
    if (children.length && rootAgent) {
      branchesEl.hidden = false;
      const items = [
        { id: rootAgent.id, label: "Main", isRoot: true },
        ...children.map((c, idx) => ({ id: c.id, label: c.title || `Branch ${idx + 1}`, isRoot: false })),
      ];
      branchesEl.replaceChildren(...items.map((item) => {
        const b = h(`<button type="button" class="sl-tb-pill${item.id === run ? " on" : ""}">${item.isRoot ? THREAD_SVG : icon("branch")}<span></span></button>`);
        b.querySelector("span").textContent = item.label;
        b.addEventListener("click", () => {
          if (item.id === run) return;
          feel("tap");
          void openSlackThread({ ws, run: item.id, buildAgentScreen, findProject, findAgent, branchAgent, navigate, agentPath, updateScreen });
        });
        return b;
      }));
    } else {
      branchesEl.hidden = true;
    }
  };

  el.querySelector(".sl-th-close").addEventListener("click", handleClose);
  el.querySelector(".sl-th-full").addEventListener("click", () => {
    closeSlackThread();
    navigate(agentPath(ws, run));
  });
  el.querySelector(".sl-th-branch").addEventListener("click", () => {
    const p = findProject(ws);
    const a = findAgent(ws, run);
    const knownIds = (p?.agents || []).map((x) => x.id);
    const rootId = rootOfThread(ws, run, p?.agents || []);
    branchAgent({
      ws,
      run,
      title: a?.title || "this thread",
      backend: a?.backend,
      onBranched: (res) => {
        const newRun = res?.run || res?.runId;
        if (newRun) {
          recordThreadBranch(ws, rootId, newRun);
          void openSlackThread({ ws, run: newRun, buildAgentScreen, findProject, findAgent, branchAgent, navigate, agentPath, updateScreen });
        } else {
          watchPendingBranch(ws, rootId, knownIds, true);
        }
      },
    });
  });

  if (currentThread) {
    currentThread.screen?.destroy?.();
    currentThread = null;
  }
  const opened = await openSide(panel);
  if (!opened) {
    agentScreen.destroy?.();
    return false;
  }
  currentThread = { ws, run, panel, screen: agentScreen, updateHeader };
  agentScreen.update?.();
  updateHeader();
  updateScreen?.();
  return true;
}

/* ------------------------------------------------------------------ */
/* Slack Channel Screen (Project = #channel)                          */
/* ------------------------------------------------------------------ */

function dayBucket(ts) {
  if (!ts) return "Earlier";
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "Earlier";
  const now = new Date();
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const t = d.getTime();
  if (t >= startToday) return "Today";
  if (t >= startToday - 86_400_000) return "Yesterday";
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function statusClass(a, needsYou) {
  if (needsYou(a)) return "needs";
  if (a.status === "working" || a.status === "starting") return "working";
  if (a.status === "failed" || a.status === "error") return "failed";
  if (a.status === "done") return "done";
  return "idle";
}

function snippetOf(a, statusLabel) {
  const raw = a.lastMessage || a.summary || a.lastOutput || a.prompt || "";
  const clean = String(raw).replace(/\s+/g, " ").trim();
  if (clean) return clean;
  return statusLabel(a);
}

export function SlackChannelScreen({
  ws,
  store,
  findProject,
  findAgent,
  buildAgentScreen,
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
  statusLabel,
  needsYou,
  rel,
  topbarScrollShadow,
  pullToRefresh,
  sendAttempts,
  coarse,
  projectColor,
}) {
  const el = h(`<section class="screen slack-screen">
    <header class="topbar">
      <a class="icon-btn back" href="/app" aria-label="Back to channels">${icon("back")}</a>
      <div class="titles">
        <div class="sl-head-row">
          <span class="sl-hash" aria-hidden="true">#</span>
          <div class="title"></div>
        </div>
        <div class="subtitle"></div>
      </div>
    </header>
    <div class="sl-filters" role="tablist" aria-label="Filter threads">
      <button type="button" class="sl-filter on" data-f="all" role="tab" aria-selected="true">All <span class="sl-filter-count"></span></button>
      <button type="button" class="sl-filter" data-f="active" role="tab" aria-selected="false">Active <span class="sl-filter-count"></span></button>
      <button type="button" class="sl-filter" data-f="needs" role="tab" aria-selected="false">Needs you <span class="sl-filter-count"></span></button>
    </div>
    <div class="scroller has-composer">
      <div class="ptr">${icon("down")}</div>
      <div class="sl-feed"></div>
    </div>
  </section>`);

  const bar = el.querySelector(".topbar");
  const hashEl = el.querySelector(".sl-hash");
  const titleEl = el.querySelector(".title");
  const subEl = el.querySelector(".subtitle");
  const scroller = el.querySelector(".scroller");
  const feedEl = el.querySelector(".sl-feed");
  el.querySelector(".back").addEventListener("click", (e) => { e.preventDefault(); goBack("/app"); });

  let filter = "all";
  const filterBtns = [...el.querySelectorAll(".sl-filter")];
  for (const btn of filterBtns) {
    btn.addEventListener("click", () => {
      feel("tap");
      filter = btn.dataset.f;
      for (const b of filterBtns) {
        const on = b.dataset.f === filter;
        b.classList.toggle("on", on);
        b.setAttribute("aria-selected", String(on));
      }
      update();
    });
  }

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
  bar.append(refreshBtn, flowBtn, diffBtn, filesBtn, feedbackButton(), moreBtn);
  topbarScrollShadow(scroller, bar);
  pullToRefresh(scroller, refreshState);

  const openThread = (runId) => {
    void openSlackThread({
      ws,
      run: runId,
      buildAgentScreen,
      findProject,
      findAgent,
      branchAgent,
      navigate,
      agentPath,
      updateScreen,
    });
  };

  const triggerBranch = (a) => {
    const p = findProject(ws);
    const knownIds = (p?.agents || []).map((x) => x.id);
    const rootId = rootOfThread(ws, a.id, p?.agents || []);
    branchAgent({
      ws,
      run: a.id,
      title: a.title || "this thread",
      backend: a.backend,
      onBranched: (res) => {
        const newRun = res?.run || res?.runId;
        if (newRun) {
          recordThreadBranch(ws, rootId, newRun);
          openThread(newRun);
        } else {
          watchPendingBranch(ws, rootId, knownIds, true);
        }
      },
    });
  };

  const starts = sendAttempts();
  const composer = createComposer({
    placeholder: "Message channel to start a thread",
    draftKey: `slack:${ws}`,
    hint: coarse ? "" : "Enter to start a new thread · Shift+Enter for a new line",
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
        toast("Thread started");
        await refreshState();
        const run = res?.run || res?.runId;
        if (run) openThread(run);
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
  const tools = h(`<div class="c-tools"></div>`);
  const taskModel = modelChip(ws);
  tools.appendChild(taskModel.el);
  composer.el.prepend(tools);

  let scrolledOnce = false;
  let lastSig = "";

  function update() {
    const p = findProject(ws);
    const name = p?.name || p?.repo || "channel";
    setText(titleEl, name);
    composer.textarea.placeholder = `Message #${name} (starts a new thread)`;
    if (projectColor) hashEl.dataset.color = projectColor(ws);

    const allAgents = (p?.agents || []).filter((a) => !a.closedAt);
    resolvePendingBranches(ws, allAgents, (newRunId) => openThread(newRunId));

    const byId = new Map(allAgents.map((a) => [a.id, a]));
    // Top-level posts are agents whose parent is not in this channel's active list.
    const topLevel = allAgents.filter((a) => {
      const parent = parentOfThread(ws, a);
      return !parent || !byId.has(parent);
    });
    const activeCount = allAgents.filter((a) => a.status === "working" || a.status === "starting").length;
    const needsCount = allAgents.filter(needsYou).length;

    setText(subEl, `${topLevel.length} thread${topLevel.length === 1 ? "" : "s"}${activeCount ? ` · ${activeCount} active` : ""}${needsCount ? ` · ${needsCount} need you` : ""}`);
    filterBtns[0].querySelector(".sl-filter-count").textContent = topLevel.length ? String(topLevel.length) : "";
    filterBtns[1].querySelector(".sl-filter-count").textContent = activeCount ? String(activeCount) : "";
    filterBtns[2].querySelector(".sl-filter-count").textContent = needsCount ? String(needsCount) : "";

    const filtered = topLevel.filter((a) => {
      const children = childBranchesOf(ws, a.id, allAgents);
      const group = [a, ...children];
      if (filter === "active") return group.some((x) => x.status === "working" || x.status === "starting");
      if (filter === "needs") return group.some(needsYou);
      return true;
    });

    // Chronological order (oldest -> newest at bottom, like Slack).
    const ordered = [...filtered].sort((a, b) => {
      const ta = Date.parse(a.updatedAt || a.createdAt || 0) || 0;
      const tb = Date.parse(b.updatedAt || b.createdAt || 0) || 0;
      return ta - tb;
    });

    const openRun = activeSlackThread()?.ws === ws ? activeSlackThread().run : null;
    const sig = JSON.stringify([
      filter,
      openRun,
      ordered.map((a) => {
        const kids = childBranchesOf(ws, a.id, allAgents);
        return [a.id, a.title, a.status, needsYou(a), a.updatedAt, a.summary, a.lastMessage, a.backend, a.model, kids.map((k) => [k.id, k.title, k.status])];
      }),
    ]);
    if (sig === lastSig) return;
    lastSig = sig;

    if (!ordered.length) {
      feedEl.replaceChildren(h(`<div class="sl-empty">
        <div class="sl-empty-hash">#</div>
        <h3>Welcome to #${escapeHtml(name)}</h3>
        <p>${filter === "all" ? "Send a message below to start your first thread, or switch to Agents mode anytime." : "No threads match this filter right now."}</p>
      </div>`));
      return;
    }

    const frag = document.createDocumentFragment();
    let lastDay = "";
    for (const a of ordered) {
      const ts = a.updatedAt || a.createdAt;
      const day = dayBucket(ts);
      if (day !== lastDay) {
        lastDay = day;
        const div = h(`<div class="sl-date-div"><span></span></div>`);
        div.querySelector("span").textContent = day;
        frag.appendChild(div);
      }

      const st = statusClass(a, needsYou);
      const kids = childBranchesOf(ws, a.id, allAgents);
      const isSelected = openRun === a.id || kids.some((k) => k.id === openRun);
      const when = rel(ts) || "";
      const showBadge = st === "needs" || st === "working" || st === "failed";
      const modelMeta = a.modelName || a.model || "";
      const row = h(`<article class="sl-msg${isSelected ? " active-thread" : ""}" data-run="${escapeHtml(a.id)}">
        <div class="sl-avatar">
          ${harnessLogo(a.backend || "claude")}
          <span class="sl-st-dot ${st}" aria-hidden="true"></span>
        </div>
        <div class="sl-body">
          <div class="sl-meta">
            <span class="sl-title"></span>
            ${showBadge ? `<span class="sl-badge ${st}"></span>` : ""}
            <span class="sl-time"></span>
            ${modelMeta ? `<span class="sl-model"></span>` : ""}
          </div>
          <div class="sl-snippet"></div>
          <div class="sl-thread-row" hidden></div>
        </div>
        <div class="sl-hover-acts">
          <button type="button" class="sl-act-btn" data-act="reply" title="Open thread">${THREAD_SVG}<span>Reply</span></button>
          <button type="button" class="sl-act-btn" data-act="branch" title="Branch into a new thread">${icon("branch")}<span>Branch</span></button>
          <button type="button" class="sl-act-btn" data-act="more" title="More actions" aria-label="More actions">${icon("more")}</button>
        </div>
      </article>`);

      setText(row.querySelector(".sl-title"), a.title || "Untitled thread");
      if (showBadge) setText(row.querySelector(".sl-badge"), statusLabel(a));
      setText(row.querySelector(".sl-time"), when);
      if (modelMeta) setText(row.querySelector(".sl-model"), modelMeta);
      setText(row.querySelector(".sl-snippet"), snippetOf(a, statusLabel));

      // Clean Slack-style reply bar: only show inline thread bar when there are
      // branches or when this thread is currently open in the sidepanel.
      const threadRow = row.querySelector(".sl-thread-row");
      if (kids.length || isSelected) {
        threadRow.hidden = false;
        const openBtn = h(`<button type="button" class="sl-thread-pill">${THREADS_SVG}<span></span></button>`);
        openBtn.querySelector("span").textContent = kids.length
          ? `${kids.length} branch${kids.length === 1 ? "" : "es"} · View thread ›`
          : "Viewing thread ›";
        openBtn.addEventListener("click", (e) => { e.stopPropagation(); feel("tap"); openThread(a.id); });
        threadRow.appendChild(openBtn);

        for (const kid of kids) {
          const chip = h(`<button type="button" class="sl-branch-chip">${icon("branch")}<span></span></button>`);
          chip.querySelector("span").textContent = kid.title || "Branched thread";
          chip.title = `Open branched thread: ${kid.title || kid.id}`;
          chip.addEventListener("click", (e) => { e.stopPropagation(); feel("tap"); openThread(kid.id); });
          threadRow.appendChild(chip);
        }
      }

      row.addEventListener("click", () => { feel("tap"); openThread(a.id); });
      row.querySelector('[data-act="reply"]').addEventListener("click", (e) => { e.stopPropagation(); feel("tap"); openThread(a.id); });
      row.querySelector('[data-act="branch"]').addEventListener("click", (e) => { e.stopPropagation(); feel("thread"); triggerBranch(a); });
      row.querySelector('[data-act="more"]').addEventListener("click", (e) => {
        e.stopPropagation();
        const anchor = e.currentTarget;
        showAgentMenu({
          anchor,
          label: a.title || "Thread actions",
          returnFocus: anchor,
          items: [
            { icon: "branch", label: "Branch thread", run: () => triggerBranch(a) },
            { icon: "expand", label: "Open full screen", run: () => navigate(agentPath(ws, a.id)) },
            { icon: "pin", label: a.pinned ? "Unpin" : "Pin", run: () => pinAgent({ ws, run: a.id, find: () => findAgent(ws, a.id), pinned: !a.pinned, repaint: updateScreen }) },
            { icon: "trash", label: "Close thread", danger: true, run: () => deleteAgent(ws, a) },
          ],
        });
      });

      frag.appendChild(row);
    }

    feedEl.replaceChildren(frag);
    if (!scrolledOnce) {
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
