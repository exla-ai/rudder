// "All agents" & Mission Control: one coordinator chat that talks to every
// agent in every project, paired with a live visual Mission Control board over
// Needs You, Ready for Review, and Working agents across the entire fleet.
import { h, icon, reconcile, setText } from "/app/render.js";
import { app, api, coarse, rel, track } from "/app/core.js";
import { agentModelLabel, modelChip } from "/app/model-picker.js";
import { harnessLogo } from "/app/harness-logos.js";
import { UpdateNow } from "/app/home-update.js";
import { sendAttempts, withAttachments } from "/app/pending.js";
import { openDiffPanel } from "/app/diff-panel.js";
import { feedbackButton } from "/app/feedback.js";
import { monitorBellButton } from "/app/monitor-center.js";
import { isNeedsYou, needsReasonOf, openNeedsDeck, pendingDeckAsks } from "/app/needs-deck.js";

export const ALL_PATH = "/app/all";
export const allAgentPath = (ws, run) => `${ALL_PATH}/${encodeURIComponent(ws)}/${encodeURIComponent(run)}`;

const coordinatorAgents = (state) => (state?.coordinator?.agents || []).filter((a) => a && !a.pending);

// Animated 3x3 dot-matrix shimmer icon for live Working agents.
const MATRIX_SVG = `<svg class="mc-matrix" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
  <circle class="m0" cx="5.5" cy="5.5" r="2"/><circle class="m1" cx="12" cy="5.5" r="2"/><circle class="m2" cx="18.5" cy="5.5" r="2"/>
  <circle class="m3" cx="5.5" cy="12" r="2"/><circle class="m4" cx="12" cy="12" r="2"/><circle class="m5" cx="18.5" cy="12" r="2"/>
  <circle class="m6" cx="5.5" cy="18.5" r="2"/><circle class="m7" cx="12" cy="18.5" r="2"/><circle class="m8" cx="18.5" cy="18.5" r="2"/>
</svg>`;

/** The newest "All agents" chat, or null before the first one. */
export function latestCoordinatorRun(state) {
  const newest = coordinatorAgents(state).sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))[0];
  return newest?.id || null;
}

/**
 * The sidebar / phone topbar button. `paint(state, on)` keeps its dot (working,
 * or waiting on you) and its highlight in step.
 */
export function allAgentsButton({ variant }) {
  const el = h(`<a class="all-btn ${variant}" href="${ALL_PATH}" data-link title="Mission Control and chat across every project">${icon("agents")}<span class="all-l">All agents</span><span class="all-dot" hidden><span class="dot"></span></span></a>`);
  const dotWrap = el.querySelector(".all-dot");
  return {
    el,
    paint(state, on) {
      el.classList.toggle("on", !!on);
      if (on) el.setAttribute("aria-current", "page"); else el.removeAttribute("aria-current");
      const latest = coordinatorAgents(state).find((a) => a.id === latestCoordinatorRun(state));
      const needs = !!latest?.asks?.length || latest?.status === "waiting";
      const working = latest?.status === "working" || latest?.status === "starting";
      dotWrap.hidden = !needs && !working;
      dotWrap.className = `all-dot ${needs ? "s-needs" : "s-working"}`;
      dotWrap.querySelector(".dot").classList.toggle("live", working && !needs);
      el.setAttribute("aria-label", needs ? "All agents, needs you" : working ? "All agents, working" : "All agents");
    },
  };
}

// The chat's own tools (cloud/worker/coordinator.mjs) as people read them.
// Claude and Codex both name them mcp__all_agents__<tool>.
const TOOL_LABELS = {
  list_agents: "List agents",
  read_agent: "Read agent",
  send_message: "Send message",
  interrupt_agent: "Interrupt agent",
  start_agent: "Start agent",
  answer_prompt: "Answer prompt",
  wait_for_events: "Wait for events",
};
const oneLine = (text) => String(text ?? "").replace(/\s+/g, " ").trim();

/** A tool call of the "All agents" chat as its card shows it, or null for any other tool. */
export function coordinatorTool(tool) {
  const scripted = tool?.name === "exec" ? /^mcp__all_agents__([a-z_]+)$/.exec(String(tool.input || "").trim())?.[1] : null;
  if (scripted) return Object.hasOwn(TOOL_LABELS, scripted) ? { name: TOOL_LABELS[scripted], input: "" } : null;
  const which = /^mcp__all_agents__([a-z_]+)$/.exec(String(tool?.name || ""))?.[1];
  if (!which || !Object.hasOwn(TOOL_LABELS, which)) return null;
  let args = null;
  try { args = JSON.parse(tool.input || ""); } catch { args = null; }
  if (!args || typeof args !== "object") return { name: TOOL_LABELS[which], input: oneLine(tool.input) };
  const where = (a) => [a.project, a.agent].filter(Boolean).join(" / ");
  const input = {
    list_agents: () => args.project || "every project",
    read_agent: () => where(args),
    send_message: () => `${where(args)}: ${args.text ?? ""}`,
    interrupt_agent: () => where(args),
    start_agent: () => `${args.project ?? ""}: ${args.prompt ?? ""}`,
    answer_prompt: () => where(args),
    wait_for_events: () => (Array.isArray(args.agents) && args.agents.length ? args.agents.join(", ") : args.project || "every agent"),
  }[which]();
  return { name: TOOL_LABELS[which], input: oneLine(input) };
}

/* ---------- Mission Control Fleet Classification ---------- */

function backgroundSummary(b) {
  if (!b || typeof b !== "object") return "";
  const helpers = (b.agents || 0) + (b.teammates || 0);
  const shells = b.shells || 0;
  const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
  if (helpers && shells) return `Waiting on ${plural(helpers, "helper")} and ${plural(shells, "command")}`;
  if (helpers) return `Waiting on ${plural(helpers, "helper")}`;
  if (shells) return `Waiting on ${plural(shells, "background command")}`;
  return "Waiting on background work";
}

function askOneLiner(ask) {
  if (!ask) return "";
  const input = ask.input && typeof ask.input === "object" ? ask.input : {};
  if (ask.kind === "question" && Array.isArray(input.questions)) {
    const q = input.questions.map((x) => x?.question).filter(Boolean).join(" ");
    if (q) return oneLine(q);
  }
  if (ask.kind === "plan" && typeof input.plan === "string") {
    return oneLine(input.plan).slice(0, 140);
  }
  const target = [input.command, input.file_path, input.path, input.url].find((v) => typeof v === "string" && v);
  if (target) return `${ask.tool || "Tool"}: ${oneLine(target)}`;
  return ask.tool ? `Allow ${ask.tool}` : "";
}

function workingSubtitle(a) {
  if (a.background) return backgroundSummary(a.background);
  if (typeof a.phase === "string" && a.phase.trim() && a.phase.toLowerCase() !== "working") {
    return a.phase.trim();
  }
  return agentModelLabel(a) || a.modelName || a.backend || "Working";
}

function reviewBadgeLabel(a) {
  const pr = a?.pr?.state;
  if (pr === "draft") return "Draft PR";
  if (pr === "open") return "PR open";
  return "Ready for review";
}

function findAgentInState(state, ws, run) {
  const p = state?.projects?.find((proj) => proj.workspaceId === ws);
  return p?.agents?.find((ag) => ag.id === run) || null;
}

function classifyFleet(state) {
  const needs = [];
  const review = [];
  const working = [];
  const projects = state?.projects || [];

  for (const p of projects) {
    for (const a of p.agents || []) {
      if (!a || a.pending) continue;
      const key = `${p.workspaceId}|${a.id}`;
      const asks = pendingDeckAsks(a);
      const isPureReview = !asks.length && (a.status === "review" || a.reason === "review");
      if (isPureReview) {
        review.push({ p, a, ws: p.workspaceId, run: a.id, key, lane: "review" });
      } else if (isNeedsYou(a)) {
        const reason = needsReasonOf(a);
        needs.push({ p, a, ws: p.workspaceId, run: a.id, key, lane: "needs", reason, ask: asks[0] || null });
      } else if (a.status === "working" || a.status === "starting") {
        working.push({ p, a, ws: p.workspaceId, run: a.id, key, lane: "working" });
      }
    }
  }

  const byUpdated = (x, y) => (y.a.updatedAt || 0) - (x.a.updatedAt || 0);
  needs.sort((x, y) => (x.reason.urgent - y.reason.urgent) || byUpdated(x, y));
  review.sort(byUpdated);
  working.sort(byUpdated);

  return {
    needs,
    review,
    working,
    totalActive: needs.length + review.length + working.length,
    projectCount: projects.length,
  };
}

function morphCount(el, nextValue) {
  const str = String(nextValue);
  if (el.textContent === str) return;
  const hadPrev = el.dataset.ready === "1";
  el.textContent = str;
  el.dataset.ready = "1";
  if (hadPrev) {
    el.classList.remove("morph");
    void el.offsetWidth;
    el.classList.add("morph");
  }
}

/* ---------- Mission Control Deck Component ---------- */

const liveDecks = new Set();
let deckWatchTimer = 0;
let lastDeckStateRef = null;

function ensureDeckWatcher() {
  if (deckWatchTimer) return;
  deckWatchTimer = setInterval(() => {
    for (const entry of [...liveDecks]) {
      if (!entry.alive) liveDecks.delete(entry);
    }
    if (!liveDecks.size) {
      clearInterval(deckWatchTimer);
      deckWatchTimer = 0;
      return;
    }
    const cur = app.store?.state || null;
    if (cur !== lastDeckStateRef) {
      lastDeckStateRef = cur;
      for (const entry of [...liveDecks]) {
        if (entry.alive) entry.update();
      }
    }
  }, 600);
}

/**
 * Live Mission Control Deck:
 * - Mounted standalone on `AllAgentsScreen` (`mode: "page"`, expanded by default)
 * - Mounted at the top of the coordinator's active `AgentScreen` (`MissionControlDeck({ store, navigate })`,
 *   compact & collapsible so chat still has plenty of room, auto-expanded when <= 6 active items).
 */
export function MissionControlDeck({
  store,
  navigate,
  mode = "chat",
  defaultExpanded = null,
} = {}) {
  const isPage = mode === "page";
  const getState = () => (store || app.store)?.state || null;
  const go = (path) => (navigate || app.navigate)?.(path);

  const el = h(`<section class="mc-deck ${isPage ? "mc-page" : "mc-chat"}" aria-label="Mission Control">
    <div class="mc-strip">
      <button type="button" class="mc-fold" aria-expanded="true">
        <span class="mc-kicker">${icon("agents")}<span>Mission Control</span></span>
        ${icon("chevron").replace("<svg", '<svg class="mc-caret" aria-hidden="true"')}
      </button>
      <div class="mc-metrics" role="group" aria-label="Fleet summary">
        <button type="button" class="mc-stat s-needs" data-lane="needs" title="Filter or view Needs You">
          <span class="dot"></span>
          <span class="mc-stat-n">0</span>
          <span class="mc-stat-l">Needs You</span>
        </button>
        <button type="button" class="mc-stat s-done" data-lane="review" title="Filter or view Ready to Merge">
          <span class="dot"></span>
          <span class="mc-stat-n">0</span>
          <span class="mc-stat-l">Ready to Merge</span>
        </button>
        <button type="button" class="mc-stat s-working" data-lane="working" title="Filter or view Working">
          <span class="dot"></span>
          <span class="mc-stat-n">0</span>
          <span class="mc-stat-l">Working</span>
        </button>
      </div>
      <div class="mc-strip-end">
        <button type="button" class="btn small mc-triage-btn" hidden>
          <span class="mc-triage-dot" aria-hidden="true"></span>
          <span>Triage</span>
        </button>
      </div>
    </div>
    <div class="mc-body">
      <div class="mc-lanes"></div>
      <div class="mc-idle" hidden></div>
    </div>
  </section>`);

  const foldBtn = el.querySelector(".mc-fold");
  const bodyEl = el.querySelector(".mc-body");
  const lanesEl = el.querySelector(".mc-lanes");
  const idleEl = el.querySelector(".mc-idle");
  const triageBtn = el.querySelector(".mc-triage-btn");
  const statBtns = {
    needs: el.querySelector('.mc-stat[data-lane="needs"]'),
    review: el.querySelector('.mc-stat[data-lane="review"]'),
    working: el.querySelector('.mc-stat[data-lane="working"]'),
  };

  let userToggled = defaultExpanded !== null;
  let expanded = defaultExpanded !== null ? Boolean(defaultExpanded) : isPage;
  let filterLane = ""; // "" (all) | "needs" | "review" | "working"

  foldBtn.addEventListener("click", () => {
    userToggled = true;
    expanded = !expanded;
    if (!expanded) filterLane = "";
    update();
  });

  for (const [laneId, btn] of Object.entries(statBtns)) {
    btn.addEventListener("click", () => {
      if (!expanded) {
        userToggled = true;
        expanded = true;
        filterLane = laneId;
      } else {
        filterLane = filterLane === laneId ? "" : laneId;
      }
      update();
    });
  }

  triageBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    openNeedsDeck({ store: store || app.store, navigate: navigate || app.navigate });
  });

  function createLane() {
    return h(`<div class="mc-lane">
      <div class="mc-lane-head">
        <span class="mc-lane-dot"></span>
        <h3 class="mc-lane-title"></h3>
        <span class="mc-lane-count"></span>
      </div>
      <div class="mc-lane-grid"></div>
    </div>`);
  }

  function createCard() {
    const card = h(`<article class="mc-card">
      <a class="mc-card-hit" data-link></a>
      <div class="mc-card-top">
        <span class="mc-proj"><span class="mc-proj-dot"></span><span class="mc-proj-name"></span></span>
        <span class="mc-card-logo" hidden></span>
        <span class="mc-card-time"></span>
      </div>
      <div class="mc-card-mid">
        <span class="mc-working-ic" hidden>${MATRIX_SVG}</span>
        <div class="mc-card-title"></div>
      </div>
      <div class="mc-card-foot">
        <span class="mc-badge"></span>
        <span class="mc-sub"></span>
        <button type="button" class="btn small mc-diff-btn" hidden>${icon("diff")}<span>Changes</span></button>
      </div>
    </article>`);

    const hit = card.querySelector(".mc-card-hit");
    hit.addEventListener("click", (e) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
      e.preventDefault();
      const targetHref = hit.getAttribute("href");
      if (targetHref) go(targetHref);
    });

    const diffBtn = card.querySelector(".mc-diff-btn");
    diffBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const ws = card.dataset.ws;
      const run = card.dataset.run;
      if (!ws || !run) return;
      void openDiffPanel({
        ws,
        run,
        findAgent: (w, r) => findAgentInState(getState(), w, r),
      });
    });

    return card;
  }

  function paintCard(card, item) {
    const { p, a, ws, run, lane } = item;
    card.dataset.ws = ws;
    card.dataset.run = run;
    card.dataset.lane = lane;

    const href = `/app/p/${encodeURIComponent(ws)}/a/${encodeURIComponent(run)}`;
    const hit = card.querySelector(".mc-card-hit");
    if (hit.getAttribute("href") !== href) hit.setAttribute("href", href);
    hit.setAttribute("aria-label", `${a.title || a.task || "Agent"} in ${p.name || p.repo || "project"}`);

    const projEl = card.querySelector(".mc-proj");
    if (p.color) projEl.dataset.color = p.color;
    else delete projEl.dataset.color;
    setText(card.querySelector(".mc-proj-name"), p.name || p.repo || "Project");

    const logoEl = card.querySelector(".mc-card-logo");
    const logo = harnessLogo(a.backend);
    if (logo) {
      logoEl.hidden = false;
      if (logoEl.dataset.backend !== a.backend) {
        logoEl.innerHTML = logo;
        logoEl.dataset.backend = a.backend;
      }
    } else {
      logoEl.hidden = true;
    }

    const ago = rel(a.updatedAt);
    setText(card.querySelector(".mc-card-time"), ago === "now" ? "now" : ago);
    setText(card.querySelector(".mc-card-title"), a.title || a.task || "Untitled agent");

    const workingIc = card.querySelector(".mc-working-ic");
    const badgeEl = card.querySelector(".mc-badge");
    const subEl = card.querySelector(".mc-sub");
    const diffBtn = card.querySelector(".mc-diff-btn");

    workingIc.hidden = lane !== "working";
    diffBtn.hidden = lane !== "review";

    if (lane === "needs") {
      const reason = item.reason;
      card.className = `mc-card lane-needs ${reason.cls === "s-failed" ? "is-failed" : ""}`;
      badgeEl.hidden = false;
      badgeEl.className = `mc-badge pill ${reason.cls}`;
      setText(badgeEl, reason.label);
      const preview = askOneLiner(item.ask) || reason.detail || oneLine(a.lastMessage || a.summary || "");
      subEl.hidden = !preview;
      setText(subEl, preview);
    } else if (lane === "review") {
      card.className = "mc-card lane-review";
      badgeEl.hidden = false;
      badgeEl.className = "mc-badge pill s-done";
      setText(badgeEl, reviewBadgeLabel(a));
      const summary = oneLine(a.lastMessage || a.summary || "");
      subEl.hidden = !summary;
      setText(subEl, summary);
    } else {
      card.className = "mc-card lane-working";
      badgeEl.hidden = true;
      const liveSub = workingSubtitle(a);
      subEl.hidden = !liveSub;
      setText(subEl, liveSub);
    }
  }

  function update() {
    const state = getState();
    const fleet = classifyFleet(state);

    // Auto-sizing rule when the user hasn't manually toggled the deck:
    // Expanded on /app/all(/new), or in active chat when 1..6 items are active.
    if (!userToggled) {
      expanded = isPage ? fleet.totalActive > 0 : (fleet.totalActive > 0 && fleet.totalActive <= 6);
    }

    // Reset filter if that lane emptied out
    if (filterLane && fleet[filterLane]?.length === 0) filterLane = "";

    // Morph live numbers in place
    const counts = {
      needs: fleet.needs.length,
      review: fleet.review.length,
      working: fleet.working.length,
    };
    for (const [k, btn] of Object.entries(statBtns)) {
      const n = counts[k];
      morphCount(btn.querySelector(".mc-stat-n"), n);
      btn.classList.toggle("zero", n === 0);
      btn.classList.toggle("filtered", filterLane === k);
      btn.querySelector(".dot").classList.toggle("live", n > 0 && (k === "needs" || k === "working"));
      btn.setAttribute("aria-pressed", String(filterLane === k));
    }

    // Triage trigger button lights up whenever Needs You > 0
    triageBtn.hidden = counts.needs === 0;

    el.classList.toggle("is-expanded", expanded);
    el.classList.toggle("is-empty", fleet.totalActive === 0);
    foldBtn.setAttribute("aria-expanded", String(expanded));
    bodyEl.hidden = !expanded;

    if (!expanded) return;

    const laneDefs = [
      { id: "needs", title: "Needs You", cls: "s-needs", items: fleet.needs },
      { id: "review", title: "Ready for Review", cls: "s-done", items: fleet.review },
      { id: "working", title: "Working", cls: "s-working", items: fleet.working },
    ].filter((l) => l.items.length > 0 && (!filterLane || filterLane === l.id));

    if (!laneDefs.length) {
      lanesEl.replaceChildren();
      lanesEl.hidden = true;
      idleEl.hidden = false;
      setText(
        idleEl,
        fleet.projectCount > 0
          ? `All quiet across ${fleet.projectCount} ${fleet.projectCount === 1 ? "project" : "projects"}. Start a task below or ask about recent work.`
          : "Open a project to launch and coordinate parallel agents.",
      );
      return;
    }

    idleEl.hidden = true;
    lanesEl.hidden = false;
    lanesEl.dataset.cols = String(Math.min(3, laneDefs.length));

    reconcile(
      lanesEl,
      laneDefs,
      (l) => l.id,
      createLane,
      (laneEl, l) => {
        laneEl.className = `mc-lane ${l.cls}`;
        setText(laneEl.querySelector(".mc-lane-title"), l.title);
        setText(laneEl.querySelector(".mc-lane-count"), String(l.items.length));
        reconcile(
          laneEl.querySelector(".mc-lane-grid"),
          l.items,
          (item) => item.key,
          createCard,
          paintCard,
        );
      },
    );
  }

  const entry = { el, update, alive: true };
  liveDecks.add(entry);
  ensureDeckWatcher();
  update();

  const apiObj = {
    el,
    update,
    paint: update,
    destroy() {
      entry.alive = false;
      liveDecks.delete(entry);
    },
  };
  el.update = update;
  el.paint = update;
  el.destroy = apiObj.destroy;
  return apiObj;
}

/* ---------- AllAgentsScreen (/app/all & /app/all/new) ---------- */

const EXAMPLES = [
  "What is every agent working on?",
  "Triage everything waiting on me",
  "Start parallel agents on...",
];

const OPEN_MS = 60_000;
const READY_MS = 90_000;
const CHAT_MS = 60_000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function within(promise, ms, late) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(late)), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * /app/all: the newest coordinator chat when there is one (replaces itself with
 * it), or the Mission Control start page. /app/all/new (`fresh`) always shows
 * the Mission Control start page with starter prompts and composer.
 */
export function AllAgentsScreen({ fresh, store, createComposer, navigate, goBack, refreshState }) {
  const el = h(`<section class="screen all-screen">
    <header class="topbar">
      <a class="icon-btn back" href="/app" aria-label="Back to projects">${icon("back")}</a>
      <div class="titles">
        <div class="title">All agents</div>
        <div class="subtitle"><span class="st">Mission Control across every project</span></div>
      </div>
    </header>
    <div class="scroller has-composer">
      <div class="all-board-slot"></div>
      <div class="all-intro">
        <div class="all-mark">${icon("agents")}</div>
        <h2>Coordinate every agent at once</h2>
        <p>Inspect live work across your projects, triage prompts in one place, spin up parallel runs, or ask what finished.</p>
        <div class="all-examples" role="list"></div>
        <div class="all-status" role="status" hidden></div>
      </div>
    </div>
  </section>`);

  const allBell = monitorBellButton({ store, navigate });
  el.querySelector(".topbar").append(allBell, feedbackButton());
  const statusEl = el.querySelector(".all-status");
  const boardSlot = el.querySelector(".all-board-slot");
  const introEl = el.querySelector(".all-intro");
  el.querySelector(".back").addEventListener("click", (e) => { e.preventDefault(); goBack("/app"); });

  const deck = MissionControlDeck({ store, navigate, mode: "page", defaultExpanded: true });
  boardSlot.appendChild(deck.el);

  // The hidden coordinator project, opened on first use; every send waits for it.
  let ensured = null;
  const ensure = () => {
    if (store.state?.coordinator?.workspaceId) return Promise.resolve(store.state.coordinator.workspaceId);
    ensured ??= api("/api/app/coordinator", { method: "POST", body: {} })
      .then(async (res) => { await refreshState(); return res.workspace; })
      .catch((err) => { ensured = null; throw err; });
    return ensured;
  };

  const composer = createComposer({
    placeholder: "Message all your agents",
    draftKey: "msg:all-agents",
    hint: coarse ? "" : "Enter to send · Shift+Enter for a new line",
    attachments: true,
    onSubmit: (text, files) => start(text, files),
  });
  el._composerDrop = composer;
  el.appendChild(composer.el);
  const tools = h(`<div class="c-tools"></div>`);
  composer.el.querySelector("form").before(tools);
  let chip = null;
  const paintChip = (ws) => {
    if (chip || !ws) return;
    chip = modelChip(ws);
    tools.appendChild(chip.el);
  };

  const examples = el.querySelector(".all-examples");
  for (const text of EXAMPLES) {
    const b = h(`<button type="button" class="all-ex" role="listitem"></button>`);
    setText(b, text);
    b.addEventListener("click", () => {
      const prefill = text.endsWith("...") ? `${text.slice(0, -3)} ` : text;
      composer.textarea.value = prefill;
      composer.textarea.dispatchEvent(new Event("input"));
      composer.textarea.focus();
      composer.textarea.setSelectionRange(prefill.length, prefill.length);
    });
    examples.appendChild(b);
  }

  const scroller = el.querySelector(".scroller");
  const reveal = () => {
    const below = statusEl.getBoundingClientRect().bottom - scroller.getBoundingClientRect().bottom;
    if (below > 0) scroller.scrollTop += below + 12;
  };

  const say = (text, failed = false, again = failed ? "Try again" : "") => {
    dropUpdate();
    statusEl.hidden = !text;
    statusEl.classList.toggle("err", failed);
    statusEl.replaceChildren(text || "");
    if (again) {
      const b = h(`<button type="button" class="all-retry"></button>`);
      setText(b, again);
      b.addEventListener("click", () => composer.el.querySelector("form").requestSubmit());
      statusEl.append(" ", b);
    }
    if (text) reveal();
  };

  let updateCard = null;
  function dropUpdate() {
    updateCard?.destroy();
    updateCard = null;
  }
  function offerUpdate(why) {
    updateCard ??= UpdateNow({
      state: store.state,
      onDone: () => { statusEl.querySelector(".all-why")?.remove(); void refreshState().then(updated); },
    });
    const line = h(`<p class="all-why"></p>`);
    setText(line, why);
    statusEl.hidden = false;
    statusEl.classList.remove("err");
    statusEl.replaceChildren(line, updateCard.el);
    reveal();
  }
  function updated() {
    if (!updateCard || gone) return;
    const version = store.state?.home?.version;
    const text = `Your cloud machine now runs ${version ? `Rudder ${version}` : "the newest Rudder"}.`;
    say(text, false, composer.textarea.value.trim() ? "Send your message" : "");
  }

  let waitingFor = null;
  let gone = false;
  let autoOpened = false;

  async function until(done, ms, late) {
    const deadline = Date.now() + ms;
    for (;;) {
      await Promise.race([refreshState(), sleep(5000)]);
      if (done()) return;
      if (gone) throw new Error("left the page");
      if (Date.now() >= deadline) throw new Error(late);
      await sleep(1000);
    }
  }

  const projectReady = () => {
    const project = store.state?.coordinator;
    if (project?.dashboard === "failed") {
      throw Object.assign(new Error(project.failureReason || "The All agents chat could not start on the cloud machine."), { needsUpdate: project.needsUpdate === true });
    }
    return project?.dashboard === "running";
  };

  const starts = sendAttempts();
  async function start(text, files = []) {
    if (!text && !files.length) return false;
    if (!text) { say("Say what the agents should do with the files.", true, ""); return false; }
    let sent = false;
    const requestId = starts.id([text, ...files.map((f) => `${f.name || f.file?.name}:${f.file?.size || 0}`)].join("\n"));
    try {
      say("Starting the chat…");
      const ws = await within(ensure(), OPEN_MS, "The cloud machine did not open the All agents chat.");
      paintChip(ws);
      await until(projectReady, READY_MS, "The cloud machine did not finish setting up the All agents chat.");
      const paths = [];
      for (const [i, f] of files.entries()) {
        say(files.length > 1 ? `Uploading ${i + 1} of ${files.length}…` : "Uploading file…");
        const res = await api(`/api/app/upload?workspace=${encodeURIComponent(ws)}&name=${encodeURIComponent(f.file?.name || f.name || "file")}`, { method: "POST", raw: f.file });
        if (res?.path) paths.push(res.path);
      }
      waitingFor = new Set(coordinatorAgents(store.state).map((a) => a.id));
      await within(api("/api/app/task", { method: "POST", body: { workspace: ws, text: `/main ${withAttachments(text, paths)}`, requestId } }), OPEN_MS, "The cloud machine did not take the message.");
      sent = true;
      track("all_agents_started", { examples: EXAMPLES.includes(text) });
      await until(() => gone, CHAT_MS, "The chat did not open on the cloud machine.");
      starts.settle();
      return true;
    } catch (err) {
      starts.settle(err);
      waitingFor = null;
      if (gone) return sent;
      if (err.status === 401) say("");
      else if (err.needsUpdate) offerUpdate(err.message);
      else say(err.message, true);
      return false;
    }
  }

  function update() {
    deck.update();
    const hasActiveBoard = !deck.el.classList.contains("is-empty");
    introEl.classList.toggle("compact", hasActiveBoard);

    paintChip(store.state?.coordinator?.workspaceId);
    if (store.state && !store.state.coordinator && !autoOpened) {
      autoOpened = true;
      ensure().catch(() => {});
    }
    const project = store.state?.coordinator;
    if (project?.needsUpdate) {
      if (updateCard) updateCard.update(store.state);
      else offerUpdate(project.failureReason);
    } else if (updateCard && store.state?.home?.stateLive) {
      updated();
    }
    const started = waitingFor && coordinatorAgents(store.state).find((a) => !waitingFor.has(a.id));
    const target = started?.id || (!fresh && !waitingFor ? latestCoordinatorRun(store.state) : null);
    if (target && !gone) {
      gone = true;
      setTimeout(() => navigate(allAgentPath(store.state.coordinator.workspaceId, target), { replace: true }), 0);
    }
  }

  update();

  return {
    el,
    update,
    destroy() {
      gone = true;
      deck.destroy();
      dropUpdate();
    },
  };
}
