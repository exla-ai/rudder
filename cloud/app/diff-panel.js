// Changes / Diff Viewer panel: review agent and workspace diffs beside the chat
// in Guide, Unified, or Split layout, step through individual revisions or the
// whole branch, jump across modified files, mark files Viewed, and attach inline
// line-level review comments directly back to the coding agent.
import { canMergeChanges } from "./agent-status.js";
import { api, app, coarse, confirmDialog, ls, pollApi, toast, track } from "/app/core.js";
import { copyText, escapeHtml, h, icon, loadMarkdown, renderMarkdown, setText } from "/app/render.js";
import { dropdown } from "/app/select.js";
import { closeSide, dragColumn, openSide, placeSide, sideOccupant } from "/app/side-panel.js";
import { openFileRef } from "/app/file-link.js";
import { fileRef } from "/app/file-refs.js";
import { paneFind } from "/app/chat-find.js";
import { UpdateNow } from "/app/home-update.js";
import { annotateHunkIntraline, computeIntralineRanges, formatCommentLoc, formatReviewPrompt, pairSplitLines } from "/app/diff-model.js";
import { buildDiffGuide, classifyFileLayer, detectFileNotes, extractChangedSymbols } from "/app/diff-guide.js";
export { buildDiffGuide, classifyFileLayer, computeIntralineRanges, detectFileNotes, extractChangedSymbols, formatReviewPrompt, pairSplitLines };

const CHECKOUT = "checkout";
const POLL_MS = 5000;
const EAGER_FILES = 4;
const HL_BUDGET_MS = 8;
const PLUS_ICON = icon("plus");
const LAYOUT_KEY = "rudder.diffLayout";
const NAV_KEY = "rudder.diffNav";
const VALID_LAYOUTS = new Set(["guide", "unified", "split"]);
const normalizeLayout = (v) => (VALID_LAYOUTS.has(v) ? v : "unified");

// Lazy syntax highlighter shared with Markdown code blocks.
let hljs = null;
let hljsPromise = null;
function ensureHighlighter(onLoaded) {
  if (hljs) return;
  if (!hljsPromise) {
    hljsPromise = import("@highlightjs/cdn-assets/es/highlight.min.js")
      .then(({ default: lib }) => { hljs = lib; })
      .catch(() => { hljsPromise = null; });
  }
  hljsPromise.then(() => { if (hljs) onLoaded(); });
}

const EXT_LANG = {
  js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "javascript",
  ts: "typescript", mts: "typescript", cts: "typescript", tsx: "typescript",
  rs: "rust", py: "python", pyi: "python", go: "go", swift: "swift",
  rb: "ruby", java: "java", kt: "kotlin", c: "c", h: "c", cpp: "cpp", cc: "cpp", hpp: "cpp",
  cs: "csharp", php: "php", sh: "bash", bash: "bash", zsh: "bash",
  css: "css", scss: "scss", html: "xml", htm: "xml", svg: "xml", xml: "xml",
  json: "json", jsonc: "json", webmanifest: "json",
  yml: "yaml", yaml: "yaml", toml: "ini", md: "markdown", markdown: "markdown",
  sql: "sql", dockerfile: "dockerfile",
};

function langForPath(filePath) {
  const base = (filePath.split("/").pop() || "").toLowerCase();
  if (base === "dockerfile" || base.startsWith("dockerfile.")) return "dockerfile";
  const dot = base.lastIndexOf(".");
  if (dot < 0) return null;
  const lang = EXT_LANG[base.slice(dot + 1)];
  return lang && hljs?.getLanguage(lang) ? lang : null;
}

// ---------- Intraline DOM Overlay ----------

function escapeWithRanges(text, ranges) {
  if (!ranges?.length) return escapeHtml(text);
  let out = "";
  let cur = 0;
  for (const [rawS, rawE] of ranges) {
    const s = Math.max(cur, Math.min(text.length, rawS));
    const e = Math.max(s, Math.min(text.length, rawE));
    if (s > cur) out += escapeHtml(text.slice(cur, s));
    if (e > s) out += `<mark class="df-chg">${escapeHtml(text.slice(s, e))}</mark>`;
    cur = e;
  }
  if (cur < text.length) out += escapeHtml(text.slice(cur));
  return out;
}

/**
 * Overlay `[start, end)` character marks onto `el`'s existing DOM text nodes so
 * full-line syntax highlighting stays intact without ever splitting HTML tags.
 */
function applyIntralineMarks(el, ranges) {
  if (!ranges?.length) return;
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  const nodes = [];
  let offset = 0;
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const len = n.nodeValue.length;
    if (len > 0) nodes.push({ node: n, start: offset, end: offset + len });
    offset += len;
  }
  let rIdx = 0;
  for (const item of nodes) {
    while (rIdx < ranges.length && ranges[rIdx][1] <= item.start) rIdx += 1;
    if (rIdx >= ranges.length) break;
    if (ranges[rIdx][0] >= item.end) continue;

    const text = item.node.nodeValue;
    const frag = document.createDocumentFragment();
    let cur = 0;
    let k = rIdx;
    while (k < ranges.length && ranges[k][0] < item.end) {
      const s = Math.max(0, ranges[k][0] - item.start);
      const e = Math.min(text.length, ranges[k][1] - item.start);
      if (s > cur) frag.append(text.slice(cur, s));
      if (e > s) {
        const mark = document.createElement("mark");
        mark.className = "df-chg";
        mark.textContent = text.slice(s, e);
        frag.append(mark);
      }
      cur = e;
      if (ranges[k][1] <= item.end) k += 1;
      else break;
    }
    if (cur < text.length) frag.append(text.slice(cur));
    item.node.replaceWith(frag);
    rIdx = k;
  }
}

function fileSignature(file) {
  const hunkSig = (file.hunks || []).map((h) => `${h.header}:${h.lines.length}`).join("|");
  return `${file.kind}:${file.additions}:${file.deletions}:${hunkSig}`;
}

function firstChangedLine(file) {
  for (const hunk of file.hunks || []) {
    for (const line of hunk.lines || []) {
      if (line.kind === "add" && line.newNo) return line.newNo;
    }
    if (hunk.newStart) return hunk.newStart;
  }
  return 1;
}

// ---------- Singleton Side Panel State ----------

let commentSeq = 0;

// `${ws}|${workspace}` -> Comment[]
const reviewsByTarget = new Map();
// `${ws}|${workspace}|${path}` -> fileSignature when marked Viewed
const viewedSignatures = new Map();
// `${ws}|${workspace}|${scope}` -> { sig, loading, answer, model, durationMs, error, open }
const aiSummaries = new Map();

const state = {
  target: null,       // { ws, run, findAgent, onSendReview, onInsertReview }
  workspace: CHECKOUT, // CHECKOUT or runId currently inspected
  scope: "",
  layout: normalizeLayout(ls.get(LAYOUT_KEY, "unified")),
  showNav: ls.get(NAV_KEY, true) !== false,
  filter: "",
  data: null,
  etag: null,
  loading: false,
  error: null,
  needsUpdate: false,
  freshRender: false,
  collapsed: new Set(), // paths collapsed manually
  activeFile: "",
  // Active inline comment draft: { id?, path, side: "new"|"old", startLine, endLine, anchorKey, snippet, body }
  draft: null,
  enteringDraftSig: "",
  enteringCommentId: "",
  lastReviewCount: 0,
  timer: 0,
  swapTimer: 0,
  reviewHideTimer: 0,
  controller: null,
  updater: null,
};

const reducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

const el = h(`<section class="df" aria-label="Changes">
  <div class="side-grip" aria-hidden="true"></div>
  <header class="df-head">
    <span class="df-title">${icon("diff")}<span>Changes</span></span>
    <select class="df-ws" aria-label="Workspace or agent"></select>
    <span class="df-head-spacer"></span>
    <button type="button" class="btn accent df-merge" hidden>${icon("merge")}<span>Merge</span></button>
    <button type="button" class="icon-btn df-find" aria-label="Find in diff" title="Find in diff">${icon("search")}</button>
    <button type="button" class="icon-btn df-refresh" aria-label="Refresh changes" title="Refresh">${icon("refresh")}</button>
    <button type="button" class="icon-btn df-close" aria-label="Close changes" title="Close">${icon("x")}</button>
  </header>
  <div class="df-bar">
    <button type="button" class="df-files-btn" aria-label="Toggle file list" title="Toggle file list">${icon("sidebar")}<span class="df-files-count">0 files</span></button>
    <select class="df-scope" aria-label="Revision scope"></select>
    <span class="df-stats"></span>
    <div class="df-modes" role="group" aria-label="Diff layout">
      <button type="button" class="df-mode" data-mode="guide">Guide</button>
      <button type="button" class="df-mode" data-mode="unified">Unified</button>
      <button type="button" class="df-mode" data-mode="split">Split</button>
    </div>
    <div class="df-step-btns">
      <button type="button" class="icon-btn df-prev" aria-label="Previous file" title="Previous file ([)">${icon("up")}</button>
      <button type="button" class="icon-btn df-next" aria-label="Next file" title="Next file (])">${icon("down")}</button>
    </div>
  </div>
  <div class="df-notice" hidden></div>
  <div class="df-body">
    <div class="df-nav-scrim"></div>
    <nav class="df-nav" aria-label="Changed files">
      <div class="df-filter-wrap" hidden><input type="search" class="df-filter" placeholder="Filter files…" aria-label="Filter changed files" autocomplete="off" spellcheck="false"></div>
      <div class="df-nav-list"></div>
    </nav>
    <div class="df-main">
      <div class="df-scroll"></div>
    </div>
  </div>
  <footer class="df-review-bar" hidden>
    <span class="df-review-sum"></span>
    <button type="button" class="btn df-review-clear">Clear</button>
    <button type="button" class="btn df-review-insert" hidden>Insert in chat</button>
    <button type="button" class="btn accent df-review-send">${icon("send")}<span>Send review</span></button>
  </footer>
</section>`);

const $ = (s) => el.querySelector(s);
const wsSelect = $(".df-ws");
const scopeSelect = $(".df-scope");
const mergeBtn = $(".df-merge");
const findBtn = $(".df-find");
const refreshBtn = $(".df-refresh");
const filesBtn = $(".df-files-btn");
const filesCountEl = $(".df-files-count");
const statsEl = $(".df-stats");
const modesEl = $(".df-modes");
const noticeEl = $(".df-notice");
const filterWrap = $(".df-filter-wrap");
const filterInput = $(".df-filter");
const navListEl = $(".df-nav-list");
const mainEl = $(".df-main");
const scrollEl = $(".df-scroll");
const reviewBar = $(".df-review-bar");
const reviewSumEl = $(".df-review-sum");
const insertReviewBtn = $(".df-review-insert");
const sendReviewBtn = $(".df-review-send");

dropdown(wsSelect);
dropdown(scopeSelect);

const diffFind = paneFind({ wrap: mainEl, scroller: scrollEl, root: scrollEl, placeholder: "Find in changes", insertBefore: scrollEl });
findBtn.hidden = !diffFind;
findBtn.addEventListener("click", () => { hydrateAllCards(); diffFind?.open(); });

// Single delegated click listener for all diff line-comment triggers (instead of 3 listeners per line).
scrollEl.addEventListener("click", (ev) => {
  const trigger = ev.target?.closest?.(".df-add-cmt, .df-num[data-line]");
  if (!trigger) return;
  const lineNo = Number(trigger.dataset.line);
  const side = trigger.dataset.side;
  if (!lineNo || !side) return;
  const hunkEl = trigger.closest(".df-hunk");
  const card = trigger.closest(".df-file");
  if (!card?._file || !hunkEl?._annotated) return;
  openCommentDraft(card._file, side, lineNo, hunkEl._annotated, ev.shiftKey);
});

let lazyObserver = null;
function resetLazyObserver() {
  lazyObserver?.disconnect();
  if (typeof IntersectionObserver !== "function") {
    lazyObserver = null;
    return;
  }
  lazyObserver = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const card = entry.target;
      lazyObserver?.unobserve(card);
      card._populate?.();
    }
  }, { root: scrollEl, rootMargin: "700px 0px" });
}

function hydrateAllCards() {
  for (const card of scrollEl.querySelectorAll(".df-file")) {
    if (!card.classList.contains("collapsed") && !card._populated) {
      lazyObserver?.unobserve(card);
      card._populate?.();
    }
  }
}

const narrowContainer = () => el.clientWidth > 0 && el.clientWidth < 660;
const effectiveLayout = () => (state.layout === "guide" ? "guide" : narrowContainer() ? "unified" : state.layout);

const panel = {
  el,
  close: async () => { stopPolling(); cancelHighlight(); lazyObserver?.disconnect(); diffFind?.close({ restore: false }); return true; },
  find: () => {
    if (!state.data?.files?.length) return null;
    hydrateAllCards();
    return diffFind;
  },
};
export const diffOpen = () => sideOccupant() === panel;

$(".side-grip").addEventListener("pointerdown", dragColumn);
$(".df-close").addEventListener("click", () => { void closeDiffPanel(); });
refreshBtn.addEventListener("click", async () => {
  state.etag = null;
  refreshBtn.classList.add("spinning");
  const started = Date.now();
  try {
    await fetchDiff({ force: true });
  } finally {
    const wait = reducedMotion() ? 0 : Math.max(0, 360 - (Date.now() - started));
    setTimeout(() => refreshBtn.classList.remove("spinning"), wait);
  }
});
$(".df-nav-scrim").addEventListener("click", () => setNavShown(false));

filesBtn.addEventListener("click", () => setNavShown(!state.showNav));

function setNavShown(shown) {
  state.showNav = shown;
  if (!narrowContainer()) ls.set(NAV_KEY, shown);
  el.classList.toggle("show-nav", shown);
  filesBtn.classList.toggle("on", shown);
  filesBtn.setAttribute("aria-expanded", String(shown));
}
el.classList.toggle("show-nav", state.showNav && !coarse);

for (const b of el.querySelectorAll(".df-mode")) {
  b.addEventListener("click", () => {
    const mode = normalizeLayout(b.dataset.mode);
    if (state.layout === mode) return;
    state.layout = mode;
    ls.set(LAYOUT_KEY, mode);
    paintModes();
    paintNav();
    paintDiffBody({ animateSwap: true });
  });
}

function paintModes() {
  modesEl.dataset.active = state.layout;
  for (const b of el.querySelectorAll(".df-mode")) {
    const on = b.dataset.mode === state.layout;
    b.classList.toggle("on", on);
    b.setAttribute("aria-pressed", String(on));
  }
}
paintModes();

wsSelect.addEventListener("change", () => {
  const next = wsSelect.value || CHECKOUT;
  if (next === state.workspace) return;
  state.workspace = next;
  state.scope = "";
  state.etag = null;
  state.data = null;
  state.draft = null;
  state.collapsed.clear();
  void fetchDiff({ force: true, fresh: true });
});

scopeSelect.addEventListener("change", () => {
  const next = scopeSelect.value || "";
  if (next === state.scope) return;
  state.scope = next;
  state.etag = null;
  state.draft = null;
  void fetchDiff({ force: true, fresh: true });
});

filterInput.addEventListener("input", () => {
  state.filter = filterInput.value.trim().toLowerCase();
  paintNav();
});

$(".df-prev").addEventListener("click", () => stepFile(-1));
$(".df-next").addEventListener("click", () => stepFile(1));

mergeBtn.addEventListener("click", async () => {
  const ws = state.target?.ws;
  const run = state.workspace;
  if (!ws || !run || run === CHECKOUT) return;
  const agent = state.target?.findAgent?.(ws, run);
  if (!canMergeChanges(agent)) return;
  const name = agent.title || "this agent";
  const ok = await confirmDialog({
    title: "Merge this agent's work?",
    body: `Rudder merges "${name}" into the project's main checkout.`,
    confirm: "Merge",
  });
  if (!ok) return;
  mergeBtn.disabled = true;
  try {
    await api("/api/app/action", { method: "POST", body: { workspace: ws, run, action: "merge" } });
    toast("Merge started");
    state.etag = null;
    setTimeout(() => { if (diffOpen()) void fetchDiff({ force: true }); }, 900);
  } catch (err) {
    if (err.status !== 401) toast(err.message, { error: true });
  } finally {
    mergeBtn.disabled = false;
  }
});

// Keyboard navigation `[` and `]` inside diff panel when not typing
el.addEventListener("keydown", (e) => {
  if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.target.closest?.("input, textarea, select, [contenteditable]")) return;
  if (e.key === "[") { e.preventDefault(); stepFile(-1); }
  else if (e.key === "]") { e.preventDefault(); stepFile(1); }
});

// Track container resize across Split <-> Unified threshold
let wasNarrow = false;
new ResizeObserver(() => {
  if (!diffOpen()) return;
  const nowNarrow = narrowContainer();
  if (nowNarrow !== wasNarrow) {
    wasNarrow = nowNarrow;
    if (state.data && state.layout === "split") paintDiffBody();
  }
}).observe(el);

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && diffOpen()) schedulePoll();
});

// ---------- Review Comments Management ----------

function reviewKey() {
  return state.target ? `${state.target.ws}|${state.workspace}` : "";
}
function currentComments() {
  const k = reviewKey();
  return k ? reviewsByTarget.get(k) || [] : [];
}
function setCurrentComments(next) {
  const k = reviewKey();
  if (!k) return;
  if (next.length) reviewsByTarget.set(k, next);
  else reviewsByTarget.delete(k);
}

function isFileViewed(file) {
  if (!state.target) return false;
  const k = `${state.target.ws}|${state.workspace}|${file.path}`;
  return viewedSignatures.get(k) === fileSignature(file);
}
function setFileViewed(file, viewed) {
  if (!state.target) return;
  const k = `${state.target.ws}|${state.workspace}|${file.path}`;
  if (viewed) {
    viewedSignatures.set(k, fileSignature(file));
    state.collapsed.add(file.path);
  } else {
    viewedSignatures.delete(k);
    state.collapsed.delete(file.path);
  }
}

$(".df-review-clear").addEventListener("click", () => {
  setCurrentComments([]);
  state.draft = null;
  paintNav();
  paintDiffBody();
  paintReviewBar();
});

insertReviewBtn.addEventListener("click", () => {
  const comments = currentComments();
  if (!comments.length || !state.target?.onInsertReview) return;
  const scopeLabel = state.data?.scopes?.find((s) => s.id === state.data.scope)?.label || "";
  state.target.onInsertReview(formatReviewPrompt(comments, scopeLabel));
  setCurrentComments([]);
  paintNav();
  paintDiffBody();
  paintReviewBar();
  toast("Inserted review into chat box");
});

sendReviewBtn.addEventListener("click", () => {
  void submitComments(currentComments(), { clearQueue: true });
});

async function submitComments(comments, { clearQueue = false } = {}) {
  if (!comments.length || !state.target) return false;
  const scopeLabel = state.data?.scopes?.find((s) => s.id === state.data.scope)?.label || "";
  const prompt = formatReviewPrompt(comments, scopeLabel);
  const targetWs = state.target.ws;
  const targetRun = state.workspace !== CHECKOUT ? state.workspace : state.target.run;

  // Viewing Main checkout on ProjectScreen: insert into new-task composer if available
  if (!targetRun || targetRun === CHECKOUT) {
    if (state.target.onInsertReview) {
      state.target.onInsertReview(prompt);
      if (clearQueue) setCurrentComments([]);
      paintNav();
      paintDiffBody();
      paintReviewBar();
      toast("Inserted review into the task box");
      return true;
    }
    return false;
  }

  sendReviewBtn.disabled = true;
  try {
    // When viewing the active chat's own diff, use its send hook so pending bubble & fast-poll show immediately
    if (state.target.run === targetRun && state.target.onSendReview) {
      state.target.onSendReview(prompt);
    } else {
      await api("/api/app/send", {
        method: "POST",
        body: { workspace: targetWs, run: targetRun, text: prompt, requestId: crypto.randomUUID() },
      });
    }
    if (clearQueue) setCurrentComments([]);
    paintNav();
    paintDiffBody();
    paintReviewBar();
    track("feature_used", { feature: "diff_review_sent", count: comments.length });
    toast(`Sent ${comments.length} ${comments.length === 1 ? "comment" : "comments"} to the agent`);
    return true;
  } catch (err) {
    if (err.status !== 401) toast(err.message, { error: true });
    return false;
  } finally {
    sendReviewBtn.disabled = false;
  }
}

function paintReviewBar() {
  const comments = currentComments();
  clearTimeout(state.reviewHideTimer);
  if (!comments.length) {
    const prev = state.lastReviewCount;
    state.lastReviewCount = 0;
    reviewBar.classList.remove("entering");
    if (!reviewBar.hidden && prev > 0 && !reducedMotion()) {
      reviewBar.classList.add("leaving");
      state.reviewHideTimer = setTimeout(() => {
        reviewBar.classList.remove("leaving");
        if (!currentComments().length) reviewBar.hidden = true;
      }, 150);
    } else {
      reviewBar.classList.remove("leaving");
      reviewBar.hidden = true;
    }
    return;
  }
  const wasHidden = reviewBar.hidden || reviewBar.classList.contains("leaving");
  reviewBar.classList.remove("leaving");
  reviewBar.hidden = false;
  if (wasHidden && !reducedMotion()) {
    reviewBar.classList.remove("entering");
    void reviewBar.offsetWidth;
    reviewBar.classList.add("entering");
  } else if (comments.length !== state.lastReviewCount && !reducedMotion()) {
    reviewSumEl.classList.remove("bumped");
    void reviewSumEl.offsetWidth;
    reviewSumEl.classList.add("bumped");
  }
  state.lastReviewCount = comments.length;
  const fileSet = new Set(comments.map((c) => c.path));
  setText(
    reviewSumEl,
    `${comments.length} ${comments.length === 1 ? "comment" : "comments"} on ${fileSet.size} ${fileSet.size === 1 ? "file" : "files"}`,
  );
  const canSendToAgent = Boolean(state.workspace !== CHECKOUT || state.target?.run);
  const canInsert = Boolean(state.target?.onInsertReview) && (!state.target?.run || state.target.run === state.workspace || state.workspace === CHECKOUT);
  insertReviewBtn.hidden = !canInsert || !canSendToAgent;
  setText(sendReviewBtn.querySelector("span"), canSendToAgent ? "Send review" : "Add to task box");
}

// ---------- Public Surface ----------

/** Topbar Changes button for ProjectScreen (`run` null) or AgentScreen. */
export function diffButton(target) {
  const mac = /Mac|iPhone|iPad|iPod/.test(navigator.platform);
  const hint = coarse ? "" : ` (${mac ? "⌘⇧D" : "Ctrl+Shift+D"})`;
  const b = h(`<button type="button" class="icon-btn df-toggle" aria-label="Changes">${icon("diff")}</button>`);
  b.title = `Changes${hint}`;
  b.addEventListener("click", () => { void toggleDiffPanel(target); });
  return b;
}

/** Open or toggle the Changes panel for `target`. */
export async function toggleDiffPanel(target) {
  const wantWorkspace = target.run || CHECKOUT;
  if (diffOpen() && state.target?.ws === target.ws && state.workspace === wantWorkspace) {
    await closeDiffPanel();
    return;
  }
  await openDiffPanel(target);
}

/** Open the Changes panel directly in chapter Walkthrough Guide mode. */
export async function openDiffGuide(target) {
  return openDiffPanel({ ...target, layout: "guide" });
}

export async function openDiffPanel(target) {
  if (!diffOpen() && !(await openSide(panel))) return;
  let layoutSwitched = false;
  if (target?.layout && VALID_LAYOUTS.has(target.layout) && state.layout !== target.layout) {
    state.layout = target.layout;
    ls.set(LAYOUT_KEY, state.layout);
    paintModes();
    layoutSwitched = true;
  }
  const wantWorkspace = target.run || CHECKOUT;
  const changedTarget = state.target?.ws !== target.ws || state.workspace !== wantWorkspace;
  state.target = target;
  track("feature_used", { feature: state.layout === "guide" ? "diff_guide" : "diff" });
  if (changedTarget) {
    state.workspace = wantWorkspace;
    state.scope = "";
    state.etag = null;
    state.data = null;
    state.draft = null;
    state.collapsed.clear();
    if (narrowContainer()) setNavShown(false);
    await fetchDiff({ force: true, fresh: true });
  } else {
    paintHeader();
    if (layoutSwitched) {
      paintNav();
      paintDiffBody({ animateSwap: true });
    }
    paintReviewBar();
    schedulePoll();
  }
}

export async function closeDiffPanel() {
  stopPolling();
  diffFind?.close({ restore: false });
  closeSide(panel);
}

/** Follow route/pane switches when the Changes panel is open. */
export function followDiff(route, findAgent, hooks = {}) {
  if (!diffOpen()) return;
  placeSide();
  if (!route?.ws || !["project", "agent"].includes(route.name)) {
    void closeDiffPanel();
    return;
  }
  const run = route.name === "agent" ? route.run : null;
  const nextTarget = { ws: route.ws, run, findAgent, ...hooks };
  const prevWs = state.target?.ws;
  const prevRun = state.target?.run;
  state.target = nextTarget;
  if (prevWs !== route.ws || (run && run !== prevRun && state.workspace !== run)) {
    state.workspace = run || CHECKOUT;
    state.scope = "";
    state.etag = null;
    state.data = null;
    state.draft = null;
    state.collapsed.clear();
    void fetchDiff({ force: true, fresh: true });
  } else {
    paintHeader();
    paintReviewBar();
  }
}

// ---------- Fetching & Polling ----------

function stopPolling() {
  clearTimeout(state.timer);
  state.timer = 0;
  state.controller?.abort();
  state.controller = null;
  state.updater?.destroy?.();
  state.updater = null;
}

function schedulePoll() {
  clearTimeout(state.timer);
  if (!diffOpen()) return;
  state.timer = setTimeout(async () => {
    if (diffOpen() && document.visibilityState === "visible" && !state.draft) {
      await fetchDiff({ silent: true });
    }
    if (diffOpen()) schedulePoll();
  }, POLL_MS);
}

async function fetchDiff({ force = false, silent = false, fresh = false } = {}) {
  const ws = state.target?.ws;
  if (!ws) return;
  state.controller?.abort();
  const controller = new AbortController();
  state.controller = controller;
  const askWorkspace = state.workspace;
  const askScope = state.scope;

  if (!silent && !state.data) {
    state.loading = true;
    state.error = null;
    state.needsUpdate = false;
    paintAll();
  }

  try {
    const params = new URLSearchParams({ workspace: ws });
    if (askWorkspace && askWorkspace !== CHECKOUT) params.set("run", askWorkspace);
    if (askScope) params.set("scope", askScope);
    const { data, etag } = await pollApi(`/api/app/diff?${params}`, {
      etag: force ? null : state.etag,
      signal: controller.signal,
    });
    if (controller.signal.aborted) return;
    if (data) {
      const firstData = !state.data;
      state.data = data;
      state.scope = data.scope || askScope;
      state.etag = etag || data.etag || null;
      state.error = null;
      state.needsUpdate = false;
      state.loading = false;
      state.freshRender = Boolean((fresh || firstData) && !silent);
      // Sync Viewed collapse: collapse files still matching their Viewed signature
      for (const f of data.files || []) {
        if (isFileViewed(f)) state.collapsed.add(f.path);
      }
      if (!state.activeFile || !data.files?.some((f) => f.path === state.activeFile)) {
        state.activeFile = orderedFiles()[0]?.path || "";
      }
      ensureHighlighter(() => {
        if (diffOpen() && state.data === data) highlightVisibleCode();
      });
      paintAll({ animateSwap: fresh && !firstData });
      state.freshRender = false;
    }
  } catch (err) {
    if (controller.signal.aborted) return;
    state.loading = false;
    if (!silent || !state.data) {
      state.error = err?.message || "Unable to load changes";
      state.needsUpdate = Boolean(err?.needsUpdate);
      paintAll();
    }
  } finally {
    if (state.controller === controller) state.controller = null;
    if (diffOpen()) schedulePoll();
  }
}

// ---------- Rendering ----------

function paintAll({ animateSwap = false } = {}) {
  paintHeader();
  paintNav();
  paintDiffBody({ animateSwap });
  paintReviewBar();
}

function paintHeader() {
  const data = state.data;
  const target = state.target;
  const targets = data?.targets?.length
    ? data.targets
    : [
        { id: CHECKOUT, title: "Main checkout", status: "checkout" },
        ...(target?.run ? [{ id: target.run, title: target.findAgent?.(target.ws, target.run)?.title || target.run, status: "" }] : []),
      ];

  wsSelect.replaceChildren(...targets.map((t) => {
    const opt = document.createElement("option");
    opt.value = t.id;
    const liveTitle = t.id !== CHECKOUT ? target?.findAgent?.(target.ws, t.id)?.title : null;
    opt.textContent = t.id === CHECKOUT ? "Main checkout" : (liveTitle || t.title || t.id);
    return opt;
  }));
  wsSelect.value = targets.some((t) => t.id === state.workspace) ? state.workspace : targets[0]?.id || CHECKOUT;
  wsSelect.disabled = targets.length < 2;

  const scopes = data?.scopes?.length ? data.scopes : [{ id: state.scope || "all", label: "All changes", detail: "" }];
  scopeSelect.replaceChildren(...scopes.map((s) => {
    const opt = document.createElement("option");
    opt.value = s.id;
    opt.textContent = s.detail ? `${s.label} · ${s.detail}` : s.label;
    return opt;
  }));
  scopeSelect.value = scopes.some((s) => s.id === (data?.scope || state.scope)) ? (data?.scope || state.scope) : scopes[0].id;
  scopeSelect.disabled = scopes.length < 2;

  const agentRow = state.workspace !== CHECKOUT ? target?.findAgent?.(target.ws, state.workspace) : null;
  mergeBtn.hidden = !canMergeChanges(agentRow) || data?.merged === true;

  const count = data?.fileCount ?? data?.files?.length ?? 0;
  setText(filesCountEl, `${count} ${count === 1 ? "file" : "files"}`);

  const statParts = [];
  if (data?.merged) statParts.push(`<span class="df-merged-pill">${icon("merge")}<span>Merged</span></span>`);
  if (data && (data.totalAdditions || data.totalDeletions || count)) {
    statParts.push(`<span class="df-add">+${(data.totalAdditions || 0).toLocaleString()}</span>`);
    statParts.push(`<span class="df-del">-${(data.totalDeletions || 0).toLocaleString()}</span>`);
  }
  statsEl.innerHTML = statParts.join("");

  const note = data?.truncated
    ? "Some large diffs were trimmed so changes stay responsive."
    : data?.note || "";
  setText(noticeEl, note);
  noticeEl.hidden = !note;

  const hasFiles = (data?.files?.length || 0) > 0;
  $(".df-prev").disabled = !hasFiles;
  $(".df-next").disabled = !hasFiles;
}

function buildNavRow(file, badgeLetter, commentCounts) {
  const parts = file.path.split("/");
  const base = parts.pop() || file.path;
  const dir = parts.join("/");
  const viewed = isFileViewed(file);
  const cmts = commentCounts.get(file.path) || 0;
  const row = h(`<button type="button" class="df-nav-row">
    <span class="df-badge k-${escapeHtml(file.kind)}">${badgeLetter[file.kind] || "M"}</span>
    <span class="df-nav-path"><span class="df-nav-name"></span>${dir ? `<span class="df-nav-dir"></span>` : ""}</span>
    <span class="df-nav-meta"></span>
  </button>`);
  row.classList.toggle("active", state.activeFile === file.path);
  row.classList.toggle("viewed", viewed);
  setText(row.querySelector(".df-nav-name"), base);
  if (dir) setText(row.querySelector(".df-nav-dir"), dir);
  const meta = row.querySelector(".df-nav-meta");
  if (cmts) {
    const cBadge = h(`<span class="df-nav-cmt"></span>`);
    setText(cBadge, String(cmts));
    meta.appendChild(cBadge);
  }
  if (viewed) {
    meta.appendChild(h(`<span class="df-nav-check" title="Viewed">${icon("check")}</span>`));
  } else {
    if (file.additions) meta.appendChild(h(`<span class="df-add">+${file.additions}</span>`));
    if (file.deletions) meta.appendChild(h(`<span class="df-del">-${file.deletions}</span>`));
  }
  row.title = file.path;
  row.addEventListener("click", () => {
    jumpToFile(file.path);
    if (narrowContainer()) setNavShown(false);
  });
  return row;
}

function paintNav() {
  const files = state.data?.files || [];
  filterWrap.hidden = files.length <= 6;
  const q = files.length > 6 ? state.filter : "";
  const comments = currentComments();
  const commentCounts = new Map();
  for (const c of comments) commentCounts.set(c.path, (commentCounts.get(c.path) || 0) + 1);

  const filtered = q ? files.filter((f) => f.path.toLowerCase().includes(q)) : files;
  if (!filtered.length) {
    navListEl.replaceChildren(h(`<div class="fp-note" style="--depth:0">${files.length ? "No matching files" : "No changed files"}</div>`));
    return;
  }

  const badgeLetter = { modified: "M", added: "A", deleted: "D", renamed: "R" };
  if (effectiveLayout() === "guide" && !q) {
    const guide = buildDiffGuide(files);
    const items = [];
    for (const ch of guide.chapters) {
      const groupHead = h(`<button type="button" class="df-nav-group">
        <span class="df-nav-group-num">${String(ch.index).padStart(2, "0")}</span>
        <span class="df-nav-group-title"></span>
      </button>`);
      setText(groupHead.querySelector(".df-nav-group-title"), ch.title);
      groupHead.addEventListener("click", () => {
        jumpToChapter(ch.id);
        if (narrowContainer()) setNavShown(false);
      });
      items.push(groupHead);
      for (const file of ch.files) {
        items.push(buildNavRow(file, badgeLetter, commentCounts));
      }
    }
    navListEl.replaceChildren(...items);
    return;
  }

  const rows = filtered.map((file) => buildNavRow(file, badgeLetter, commentCounts));
  navListEl.replaceChildren(...rows);
}

function jumpToChapter(chapterId) {
  const sec = [...scrollEl.querySelectorAll(".df-chapter")].find((node) => node.dataset.chapterId === chapterId);
  if (!sec) return;
  sec.scrollIntoView({ block: "start", behavior: reducedMotion() ? "auto" : "smooth" });
  const head = sec.querySelector(".df-chapter-head");
  if (head && !reducedMotion()) {
    head.classList.remove("df-chapter-flash");
    void head.offsetWidth;
    head.classList.add("df-chapter-flash");
  }
}

function jumpToFile(filePath) {
  state.activeFile = filePath;
  const card = [...scrollEl.querySelectorAll(".df-file")].find((node) => node.dataset.path === filePath);
  if (state.collapsed.has(filePath)) {
    state.collapsed.delete(filePath);
    if (card?._setCollapsed) card._setCollapsed(false);
    else paintDiffBody();
  }
  paintNav();
  const targetCard = card?.isConnected
    ? card
    : [...scrollEl.querySelectorAll(".df-file")].find((node) => node.dataset.path === filePath);
  if (targetCard) {
    if (!targetCard._populated && !targetCard.classList.contains("collapsed")) {
      lazyObserver?.unobserve(targetCard);
      targetCard._populate?.();
    }
    targetCard.scrollIntoView({ block: "start", behavior: reducedMotion() ? "auto" : "smooth" });
    if (!reducedMotion()) {
      targetCard.classList.remove("df-target-flash");
      void targetCard.offsetWidth;
      targetCard.classList.add("df-target-flash");
    }
  }
}

function orderedFiles() {
  const files = state.data?.files || [];
  if (!files.length) return files;
  return effectiveLayout() === "guide"
    ? buildDiffGuide(files).chapters.flatMap((ch) => ch.files)
    : files;
}

function stepFile(delta) {
  const files = orderedFiles();
  if (!files.length) return;
  const idx = Math.max(0, files.findIndex((f) => f.path === state.activeFile));
  const next = files[(idx + delta + files.length) % files.length];
  if (next) jumpToFile(next.path);
}

function paintDiffBody({ animateSwap = false } = {}) {
  cancelHighlight();
  resetLazyObserver();
  state.updater?.destroy?.();
  state.updater = null;
  const prevTop = scrollEl.scrollTop;

  if (animateSwap && !reducedMotion()) {
    clearTimeout(state.swapTimer);
    scrollEl.classList.remove("df-swapping");
    void scrollEl.offsetWidth;
    scrollEl.classList.add("df-swapping");
    state.swapTimer = setTimeout(() => scrollEl.classList.remove("df-swapping"), 180);
  }

  if (state.loading && !state.data) {
    scrollEl.replaceChildren(h(`<div class="df-empty"><div class="df-empty-ic"><span class="spin"></span></div><div class="df-empty-title">Loading changes…</div></div>`));
    return;
  }
  if (state.error && !state.data) {
    const box = h(`<div class="df-empty err"><div class="df-empty-ic">${icon("alert")}</div><div class="df-empty-title">Unable to load changes</div><div class="df-empty-sub"></div></div>`);
    setText(box.querySelector(".df-empty-sub"), state.error);
    if (state.needsUpdate) {
      state.updater = UpdateNow({ onDone: () => { state.etag = null; void fetchDiff({ force: true, fresh: true }); } });
      box.appendChild(state.updater.el);
    }
    scrollEl.replaceChildren(box);
    return;
  }

  const files = state.data?.files || [];
  if (!files.length) {
    const box = h(`<div class="df-empty"><div class="df-empty-ic">${icon("check")}</div><div class="df-empty-title">No changes in this scope</div><div class="df-empty-sub"></div></div>`);
    setText(
      box.querySelector(".df-empty-sub"),
      state.data?.note || (state.workspace === CHECKOUT ? "The working tree matches its base revision." : "This workspace has no changes outside main yet."),
    );
    scrollEl.replaceChildren(box);
    return;
  }

  const layout = effectiveLayout();
  const comments = currentComments();
  const badgeLetter = { modified: "M", added: "A", deleted: "D", renamed: "R" };
  const fresh = state.freshRender && !reducedMotion();

  if (layout === "guide") {
    const nodes = buildGuideWalkthrough(files, comments, badgeLetter, fresh);
    scrollEl.replaceChildren(...nodes);
  } else {
    const cards = files.map((file, i) => buildFileCard(file, layout, comments, badgeLetter, i, fresh));
    scrollEl.replaceChildren(...cards);
  }
  scrollEl.scrollTop = prevTop;
  highlightVisibleCode();
}

function resolveBtwRun() {
  const ws = state.target?.ws;
  if (!ws) return null;
  if (state.workspace && state.workspace !== CHECKOUT) return state.workspace;
  if (state.target?.run) return state.target.run;
  const proj = app.store?.state?.projects?.find((p) => p.workspaceId === ws);
  return proj?.agents?.find((a) => a && !a.pending)?.id || null;
}

function buildAiGuidePrompt(guide) {
  const lines = [
    `Give a concise code-review walkthrough for this ${guide.totalFiles}-file diff (+${guide.totalAdditions} / -${guide.totalDeletions}) across ${guide.chapters.length} chapters.`,
    "Format in short Markdown with three brief sections: **What changed & why**, **Key invariants & edge cases to check**, and **Suggested review focus**. Plain copy, no em dashes.",
    "",
    "Chapters:",
  ];
  for (const ch of guide.chapters.slice(0, 8)) {
    const fileList = ch.files.slice(0, 8).map((f) => `\`${f.path}\` (+${f.additions}/-${f.deletions})`).join(", ");
    const syms = ch.symbols?.length ? ` [symbols: ${ch.symbols.slice(0, 5).join(", ")}]` : "";
    lines.push(`${ch.index}. ${ch.title}: ${fileList}${syms}`);
  }
  return lines.join("\n");
}

function buildGuideWalkthrough(files, comments, badgeLetter, fresh) {
  const guide = buildDiffGuide(files);
  const totalImpact = Math.max(1, guide.totalAdditions + guide.totalDeletions);
  const addPct = Math.round((guide.totalAdditions / totalImpact) * 100);
  const delPct = Math.max(0, 100 - addPct);
  const btwRun = resolveBtwRun();
  const aiKey = `${state.target?.ws || ""}|${state.workspace}|${state.scope || "default"}`;
  const guideSig = files.map((f) => `${f.path}:${f.additions}:${f.deletions}`).join("|");

  const hero = h(`<section class="df-guide-hero${fresh ? " df-entering" : ""}" aria-label="Walkthrough overview">
    <div class="df-guide-hero-top">
      <div class="df-guide-lead">
        <span class="df-guide-kicker">${icon("spark")}<span>Walkthrough Guide</span></span>
        <span class="df-guide-counts">${guide.chapters.length} ${guide.chapters.length === 1 ? "chapter" : "chapters"} · ${guide.totalFiles} ${guide.totalFiles === 1 ? "file" : "files"}</span>
      </div>
      <div class="df-guide-hero-actions">
        <button type="button" class="btn small df-ai-btn" hidden>${icon("spark")}<span>AI walkthrough</span></button>
        <div class="df-guide-impact" title="+${guide.totalAdditions} additions, -${guide.totalDeletions} deletions">
          <span class="df-guide-impact-nums">
            <span class="df-add">+${guide.totalAdditions.toLocaleString()}</span>
            <span class="df-del">-${guide.totalDeletions.toLocaleString()}</span>
          </span>
          <span class="df-guide-impact-bar" aria-hidden="true">
            ${guide.totalAdditions ? `<span class="df-impact-add" style="width:${addPct}%"></span>` : ""}
            ${guide.totalDeletions ? `<span class="df-impact-del" style="width:${delPct}%"></span>` : ""}
          </span>
        </div>
      </div>
    </div>
    <div class="df-guide-ai" hidden></div>
    <div class="df-guide-progress">
      <div class="df-guide-prog-head">
        <span class="df-guide-prog-label"></span>
        <span class="df-guide-prog-pct"></span>
      </div>
      <div class="df-guide-prog-track" role="progressbar" aria-valuemin="0" aria-valuemax="${guide.totalFiles}" aria-valuenow="0">
        <div class="df-guide-prog-fill"></div>
      </div>
    </div>
    <div class="df-guide-flow" role="navigation" aria-label="Architecture flow"></div>
  </section>`);

  const aiBtn = hero.querySelector(".df-ai-btn");
  const aiSlot = hero.querySelector(".df-guide-ai");
  if (btwRun) {
    aiBtn.hidden = false;
    const paintAiSlot = () => {
      const entry = aiSummaries.get(aiKey);
      if (!entry || (!entry.loading && !entry.answer && !entry.error)) {
        aiSlot.hidden = true;
        setText(aiBtn.querySelector("span"), "AI walkthrough");
        aiBtn.disabled = false;
        return;
      }
      aiBtn.disabled = !!entry.loading;
      setText(aiBtn.querySelector("span"), entry.loading ? "Summarizing…" : entry.open === false ? "Show walkthrough" : "Hide walkthrough");
      if (entry.open === false && !entry.loading) {
        aiSlot.hidden = true;
        return;
      }
      aiSlot.hidden = false;
      if (entry.loading) {
        aiSlot.replaceChildren(h(`<div class="df-ai-loading"><span class="spin"></span><span>Synthesizing diff walkthrough via fast side model…</span></div>`));
        return;
      }
      if (entry.error) {
        const errBox = h(`<div class="df-ai-err"><span></span><button type="button" class="btn small">Retry</button></div>`);
        setText(errBox.querySelector("span"), entry.error);
        errBox.querySelector("button").addEventListener("click", () => { void runAiSummary(true); });
        aiSlot.replaceChildren(errBox);
        return;
      }
      const box = h(`<div class="df-ai-card">
        <div class="df-ai-meta"><span class="df-ai-model"></span><button type="button" class="df-ai-refresh" title="Regenerate walkthrough">${icon("refresh")}</button></div>
        <div class="df-ai-md md"></div>
      </div>`);
      const metaBits = [entry.model || "Fast model"];
      if (entry.durationMs) metaBits.push(`${(entry.durationMs / 1000).toFixed(1)}s`);
      if (entry.sig !== guideSig) metaBits.push("outdated");
      setText(box.querySelector(".df-ai-model"), metaBits.join(" · "));
      box.querySelector(".df-ai-refresh").addEventListener("click", () => { void runAiSummary(true); });
      renderMarkdown(box.querySelector(".df-ai-md"), entry.answer);
      aiSlot.replaceChildren(box);
    };
    const runAiSummary = async (force = false) => {
      const existing = aiSummaries.get(aiKey);
      if (!force && existing && existing.answer && existing.sig === guideSig) {
        existing.open = existing.open === false;
        paintAiSlot();
        return;
      }
      const entry = { sig: guideSig, loading: true, answer: "", model: "", durationMs: 0, error: "", open: true };
      aiSummaries.set(aiKey, entry);
      paintAiSlot();
      track("feature_used", { feature: "diff_guide_ai" });
      try {
        await loadMarkdown();
        const res = await api("/api/app/btw", {
          method: "POST",
          body: { workspace: state.target.ws, run: btwRun, question: buildAiGuidePrompt(guide), history: [] },
        });
        entry.answer = String(res?.answer || "").trim() || "No walkthrough generated.";
        entry.model = res?.model || res?.backend || "";
        entry.durationMs = Number(res?.durationMs) || 0;
      } catch (err) {
        entry.error = err?.message || "Could not generate AI walkthrough";
      } finally {
        entry.loading = false;
        if (hero.isConnected) paintAiSlot();
      }
    };
    aiBtn.addEventListener("click", () => { void runAiSummary(false); });
    paintAiSlot();
  }

  const flowEl = hero.querySelector(".df-guide-flow");
  guide.layers.forEach((layer, idx) => {
    if (idx > 0) {
      flowEl.appendChild(h(`<span class="df-flow-arrow" aria-hidden="true">${icon("chevron")}</span>`));
    }
    const pill = h(`<button type="button" class="df-flow-node" data-layer-key="${escapeHtml(layer.key)}" data-chapter-target="${escapeHtml(layer.chapterId)}">
      <span class="df-flow-top">
        <span class="df-flow-step">${idx + 1}</span>
        <span class="df-flow-title"></span>
        <span class="df-flow-check" hidden title="Layer viewed">${icon("check")}</span>
      </span>
      <span class="df-flow-meta">
        <span class="df-flow-fcount">${layer.fileCount} ${layer.fileCount === 1 ? "file" : "files"}</span>
        ${layer.additions ? `<span class="df-add">+${layer.additions}</span>` : ""}
        ${layer.deletions ? `<span class="df-del">-${layer.deletions}</span>` : ""}
      </span>
    </button>`);
    setText(pill.querySelector(".df-flow-title"), layer.title);
    pill.addEventListener("click", () => jumpToChapter(layer.chapterId));
    flowEl.appendChild(pill);
  });

  const sections = [];
  let cardSeq = 0;

  const syncGuideProgress = () => {
    let viewedTotal = 0;
    for (const f of files) {
      if (isFileViewed(f)) viewedTotal += 1;
    }
    const pct = guide.totalFiles ? Math.round((viewedTotal / guide.totalFiles) * 100) : 0;
    const progLabel = hero.querySelector(".df-guide-prog-label");
    const progPct = hero.querySelector(".df-guide-prog-pct");
    const progTrack = hero.querySelector(".df-guide-prog-track");
    const progFill = hero.querySelector(".df-guide-prog-fill");
    setText(progLabel, `${viewedTotal} of ${guide.totalFiles} ${guide.totalFiles === 1 ? "file" : "files"} viewed`);
    setText(progPct, viewedTotal === guide.totalFiles ? "Complete" : `${pct}%`);
    progPct.classList.toggle("done", viewedTotal === guide.totalFiles);
    progTrack.setAttribute("aria-valuenow", String(viewedTotal));
    progFill.style.width = `${pct}%`;
    progFill.classList.toggle("done", viewedTotal === guide.totalFiles);

    for (const pill of flowEl.querySelectorAll(".df-flow-node")) {
      const layerKey = pill.dataset.layerKey;
      const layerChapters = guide.chapters.filter((c) => c.layerKey === layerKey);
      const layerFiles = layerChapters.flatMap((c) => c.files);
      const layerDone = layerFiles.length > 0 && layerFiles.every((f) => isFileViewed(f));
      pill.classList.toggle("viewed", layerDone);
      const checkEl = pill.querySelector(".df-flow-check");
      if (checkEl) checkEl.hidden = !layerDone;
    }

    for (const entry of sections) {
      const allDone = entry.chapter.files.every((f) => isFileViewed(f));
      entry.sec.classList.toggle("viewed", allDone);
      entry.chapterViewedBtn.classList.toggle("on", allDone);
      entry.chapterViewedBtn.setAttribute("aria-pressed", String(allDone));
      setText(entry.chapterViewedBtn.querySelector("span"), allDone ? "Chapter viewed" : "Mark chapter viewed");
    }
  };

  for (const chapter of guide.chapters) {
    const numStr = String(chapter.index).padStart(2, "0");
    const sec = h(`<section class="df-chapter" data-chapter-id="${escapeHtml(chapter.id)}" data-layer="${escapeHtml(chapter.layerKey)}">
      <header class="df-chapter-head">
        <span class="df-chapter-num">${numStr}</span>
        <div class="df-chapter-info">
          <div class="df-chapter-title-row">
            <h3 class="df-chapter-title"></h3>
            <span class="df-chapter-stats">
              <span class="df-chapter-fcount">${chapter.files.length} ${chapter.files.length === 1 ? "file" : "files"}</span>
              ${chapter.additions ? `<span class="df-add">+${chapter.additions}</span>` : ""}
              ${chapter.deletions ? `<span class="df-del">-${chapter.deletions}</span>` : ""}
            </span>
          </div>
          <p class="df-chapter-sum"></p>
          <div class="df-chapter-syms" hidden></div>
        </div>
        <button type="button" class="df-chapter-viewed-btn" aria-pressed="false">${icon("check")}<span>Mark chapter viewed</span></button>
      </header>
      <div class="df-chapter-files"></div>
    </section>`);

    if (fresh && chapter.index <= 4) {
      sec.style.setProperty("--df-i", String(chapter.index));
      sec.classList.add("df-entering");
      sec.addEventListener("animationend", () => sec.classList.remove("df-entering"), { once: true });
    }

    setText(sec.querySelector(".df-chapter-title"), chapter.title);
    setText(sec.querySelector(".df-chapter-sum"), chapter.summary);

    const symsEl = sec.querySelector(".df-chapter-syms");
    if (chapter.symbols.length) {
      symsEl.hidden = false;
      for (const sym of chapter.symbols) {
        const ownerFile = chapter.files.find((f) => extractChangedSymbols(f, 8).includes(sym)) || chapter.files[0];
        const chip = h(`<button type="button" class="df-sym-pill" title="Jump to ${escapeHtml(ownerFile.path)}">${icon("code")}<span></span></button>`);
        setText(chip.querySelector("span"), sym);
        chip.addEventListener("click", () => jumpToFile(ownerFile.path));
        symsEl.appendChild(chip);
      }
    }

    const chapterViewedBtn = sec.querySelector(".df-chapter-viewed-btn");
    const filesWrap = sec.querySelector(".df-chapter-files");

    for (const file of chapter.files) {
      const notes = detectFileNotes(file);
      const card = buildFileCard(file, "unified", comments, badgeLetter, cardSeq++, false, {
        guideNotes: notes,
        onViewedChange: syncGuideProgress,
      });
      filesWrap.appendChild(card);
    }

    chapterViewedBtn.addEventListener("click", () => {
      const nextViewed = !chapter.files.every((f) => isFileViewed(f));
      const fileCards = [...filesWrap.querySelectorAll(".df-file")];
      for (const f of chapter.files) {
        setFileViewed(f, nextViewed);
        const card = fileCards.find((node) => node.dataset.path === f.path);
        if (card) {
          card.classList.toggle("viewed", nextViewed);
          const vBtn = card.querySelector(".df-viewed-btn");
          if (vBtn) {
            vBtn.classList.toggle("on", nextViewed);
            vBtn.setAttribute("aria-pressed", String(nextViewed));
          }
          card._setCollapsed?.(nextViewed);
        }
      }
      syncGuideProgress();
      paintNav();
    });

    sections.push({ chapter, sec, chapterViewedBtn });
  }

  syncGuideProgress();
  return [hero, ...sections.map((s) => s.sec)];
}

function buildGuideNoteEl(note) {
  const isCaution = note.kind === "caution";
  const row = h(`<div class="df-guide-note k-${isCaution ? "caution" : "note"}">
    <span class="df-guide-note-ic">${icon(isCaution ? "alert" : "spark")}</span>
    <span class="df-guide-note-text"></span>
    ${note.line ? `<span class="df-guide-note-ln">Line ${note.line}</span>` : ""}
  </div>`);
  setText(row.querySelector(".df-guide-note-text"), note.text);
  return row;
}

function buildFileCard(file, layout, comments, badgeLetter, index = 0, fresh = false, options = {}) {
  const collapsed = state.collapsed.has(file.path);
  const viewed = isFileViewed(file);
  const guideNotes = options.guideNotes || [];
  const hasCaution = guideNotes.some((n) => n.kind === "caution");
  const card = h(`<article class="df-file${collapsed ? " collapsed" : ""}${viewed ? " viewed" : ""}">
    <div class="df-fhead">
      <button type="button" class="df-fold" aria-expanded="${!collapsed}" aria-label="${collapsed ? "Expand file" : "Collapse file"}">${icon("chevron")}</button>
      <span class="df-badge k-${escapeHtml(file.kind)}" title="${escapeHtml(file.kind)}">${badgeLetter[file.kind] || "M"}</span>
      <span class="df-fpath" title="Open ${escapeHtml(file.path)}"></span>
      ${guideNotes.length ? `<span class="df-fhead-note k-${hasCaution ? "caution" : "note"}" title="${escapeHtml(guideNotes.map((n) => n.text).join(" · "))}">${icon(hasCaution ? "alert" : "spark")}<span>${escapeHtml(guideNotes[0].text)}</span></span>` : ""}
      <span class="df-fstats">
        ${file.additions ? `<span class="df-add">+${file.additions}</span>` : ""}
        ${file.deletions ? `<span class="df-del">-${file.deletions}</span>` : ""}
      </span>
      <button type="button" class="icon-btn df-open-file" aria-label="Open full file" title="Open full file">${icon("file")}</button>
      <button type="button" class="icon-btn df-copy-path" aria-label="Copy file path" title="Copy path">${icon("copy")}</button>
      <button type="button" class="df-viewed-btn${viewed ? " on" : ""}" aria-pressed="${viewed}">${icon("check")}<span>Viewed</span></button>
    </div>
    <div class="df-collapse"><div class="df-collapse-in"><div class="df-hunks"></div></div></div>
  </article>`);
  card.dataset.path = file.path;
  card._file = file;
  if (fresh && index < 6) {
    card.style.setProperty("--df-i", String(index));
    card.classList.add("df-entering");
    card.addEventListener("animationend", () => card.classList.remove("df-entering"), { once: true });
  }

  const pathSpan = card.querySelector(".df-fpath");
  const foldBtn = card.querySelector(".df-fold");
  const viewedBtn = card.querySelector(".df-viewed-btn");
  const hunksEl = card.querySelector(".df-hunks");

  const bdi = document.createElement("bdi");
  if (file.oldPath && file.oldPath !== file.path) {
    const oldSpan = document.createElement("span");
    oldSpan.className = "df-fold-old";
    oldSpan.textContent = `${file.oldPath} → `;
    bdi.append(oldSpan, file.path);
  } else {
    bdi.textContent = file.path;
  }
  pathSpan.appendChild(bdi);

  const populateHunks = () => {
    if (card._populated) return;
    card._populated = true;
    hunksEl.style.minHeight = "";
    if (file.binary) {
      hunksEl.appendChild(h(`<div class="df-binary">Binary file changed</div>`));
      return;
    }
    const curLayout = layout === "split" && effectiveLayout() === "split" ? "split" : "unified";
    const fileComments = currentComments().filter((c) => c.path === file.path);
    const activeDraft = state.draft?.path === file.path ? state.draft : null;
    const anchorKeys = new Set();
    for (const c of fileComments) {
      if (activeDraft?.id !== c.id) anchorKeys.add(`${c.side}|${c.endLine}`);
    }
    if (activeDraft) anchorKeys.add(`${activeDraft.side}|${activeDraft.endLine}`);
    const hasAnchor = (side, lineNo) => Boolean(lineNo && anchorKeys.size && anchorKeys.has(`${side}|${lineNo}`));

    const table = document.createElement("div");
    table.className = curLayout === "split" ? "df-table split" : "df-table";
    table.dataset.path = file.path;

    const notesByHunk = new Map();
    for (const note of guideNotes) {
      const idx = Number.isInteger(note.hunkIndex) && note.hunkIndex >= 0 && note.hunkIndex < (file.hunks?.length || 0)
        ? note.hunkIndex
        : 0;
      if (!notesByHunk.has(idx)) notesByHunk.set(idx, []);
      notesByHunk.get(idx).push(note);
    }

    (file.hunks || []).forEach((hunk, hIdx) => {
      const hunkEl = document.createElement("div");
      hunkEl.className = "df-hunk";
      const headHtml = `<div class="df-hunk-head"><span class="df-hunk-range">${escapeHtml(`@@ -${hunk.oldStart},${hunk.oldCount} +${hunk.newStart},${hunk.newCount} @@`)}</span><span class="df-hunk-ctx">${escapeHtml(hunk.context || "")}</span></div>`;
      hunkEl.insertAdjacentHTML("beforeend", headHtml);

      for (const note of notesByHunk.get(hIdx) || []) {
        hunkEl.appendChild(buildGuideNoteEl(note));
      }

      const annotated = annotateHunkIntraline(hunk.lines || []);
      hunkEl._annotated = annotated;
      const lineIndex = new Map();
      for (let i = 0; i < annotated.length; i += 1) lineIndex.set(annotated[i], i);

      const parts = [];
      const flushHtml = () => {
        if (!parts.length) return;
        hunkEl.insertAdjacentHTML("beforeend", parts.join(""));
        parts.length = 0;
      };

      if (curLayout === "split") {
        for (const pair of pairSplitLines(annotated)) {
          if (pair.meta) {
            parts.push(`<div class="df-line k-meta"><span class="df-gutter-act"></span><span class="df-num"></span><span class="df-num"></span><span class="df-sign">\\</span><span class="df-code">${escapeHtml(pair.meta.text)}</span></div>`);
            continue;
          }
          const lIdx = pair.left ? lineIndex.get(pair.left) : -1;
          const rIdx = pair.right ? lineIndex.get(pair.right) : -1;
          parts.push(`<div class="df-split-row">${renderSplitSideHtml(file, pair.left, "old", lIdx)}${renderSplitSideHtml(file, pair.right, "new", rIdx)}</div>`);
          const needOld = hasAnchor("old", pair.left?.oldNo);
          const needNew = hasAnchor("new", pair.right?.newNo);
          if (needOld || needNew) {
            flushHtml();
            if (needOld) appendLineCommentsAndDraft(hunkEl, file, "old", pair.left.oldNo, fileComments);
            if (needNew) appendLineCommentsAndDraft(hunkEl, file, "new", pair.right.newNo, fileComments);
          }
        }
      } else {
        for (let i = 0; i < annotated.length; i += 1) {
          const ln = annotated[i];
          parts.push(renderUnifiedLineHtml(file, ln, i));
          const anchorSide = ln.kind === "del" ? "old" : "new";
          const anchorLine = anchorSide === "old" ? ln.oldNo : ln.newNo;
          if (hasAnchor(anchorSide, anchorLine)) {
            flushHtml();
            appendLineCommentsAndDraft(hunkEl, file, anchorSide, anchorLine, fileComments);
          }
        }
      }
      flushHtml();
      table.appendChild(hunkEl);
    });

    hunksEl.appendChild(table);
    if (file.truncated) {
      hunksEl.appendChild(h(`<div class="df-ftrunc">Large file diff trimmed here. Open the full file to inspect remaining lines.</div>`));
    }
    highlightVisibleCode(card);
  };
  card._populate = populateHunks;

  const setCollapsed = (nextCollapsed) => {
    if (!nextCollapsed && !card._populated) {
      populateHunks();
      void card.offsetWidth;
    }
    card.classList.toggle("collapsed", nextCollapsed);
    foldBtn.setAttribute("aria-expanded", String(!nextCollapsed));
    foldBtn.setAttribute("aria-label", nextCollapsed ? "Expand file" : "Collapse file");
  };
  card._setCollapsed = setCollapsed;

  foldBtn.addEventListener("click", () => {
    const nextCollapsed = !state.collapsed.has(file.path);
    if (nextCollapsed) state.collapsed.add(file.path);
    else state.collapsed.delete(file.path);
    setCollapsed(nextCollapsed);
  });

  const openFull = () => {
    if (!state.target?.ws) return;
    const refRun = state.workspace !== CHECKOUT ? state.workspace : state.target.run || "";
    void openFileRef({ ws: state.target.ws, run: refRun }, fileRef(file.path, firstChangedLine(file)));
  };
  pathSpan.addEventListener("click", openFull);
  card.querySelector(".df-open-file").hidden = file.kind === "deleted";
  card.querySelector(".df-open-file").addEventListener("click", openFull);

  card.querySelector(".df-copy-path").addEventListener("click", async () => {
    if (await copyText(file.path)) toast("Path copied");
  });

  viewedBtn.addEventListener("click", () => {
    const nextViewed = !isFileViewed(file);
    setFileViewed(file, nextViewed);
    card.classList.toggle("viewed", nextViewed);
    viewedBtn.classList.toggle("on", nextViewed);
    viewedBtn.setAttribute("aria-pressed", String(nextViewed));
    setCollapsed(nextViewed);
    options.onViewedChange?.();
    paintNav();
  });

  if (!collapsed) {
    const mustEager = index < EAGER_FILES || !lazyObserver || state.draft?.path === file.path || comments.some((c) => c.path === file.path);
    if (mustEager) {
      populateHunks();
    } else {
      const estLines = (file.hunks || []).reduce((n, hk) => n + (hk.lines?.length || 0) + 1, 0);
      hunksEl.style.minHeight = `${Math.min(360, Math.max(48, estLines * 20))}px`;
      lazyObserver.observe(card);
    }
  }
  return card;
}

function renderUnifiedLineHtml(file, ln, idx) {
  const sign = ln.kind === "add" ? "+" : ln.kind === "del" ? "-" : ln.kind === "meta" ? "\\" : " ";
  const side = ln.kind === "del" ? "old" : "new";
  const lineNo = side === "old" ? ln.oldNo : ln.newNo;
  const selected = isLineInDraft(file.path, side, lineNo);
  const canComment = ln.kind !== "meta" && Boolean(lineNo);
  const dataAttrs = canComment ? ` data-side="${side}" data-line="${lineNo}"` : "";
  const actBtn = canComment
    ? `<button type="button" class="df-add-cmt"${dataAttrs} aria-label="Comment on line ${lineNo}" title="Add review comment (Shift+click for range)">${PLUS_ICON}</button>`
    : "";
  const codeHtml = escapeWithRanges(ln.text, ln.ranges);
  return `<div class="df-line k-${ln.kind}${selected ? " selected" : ""}"><span class="df-gutter-act">${actBtn}</span><span class="df-num df-num-old"${dataAttrs}>${ln.oldNo ?? ""}</span><span class="df-num df-num-new"${dataAttrs}>${ln.newNo ?? ""}</span><span class="df-sign">${sign}</span><span class="df-code" data-idx="${idx}">${codeHtml}</span></div>`;
}

function renderSplitSideHtml(file, ln, side, idx) {
  if (!ln) {
    return `<div class="df-split-side k-empty"><span class="df-gutter-act"></span><span class="df-num"></span><span class="df-sign"></span><span class="df-code"></span></div>`;
  }
  const kind = ln.kind === "ctx" ? "ctx" : side === "old" ? "del" : "add";
  const sign = kind === "add" ? "+" : kind === "del" ? "-" : " ";
  const lineNo = side === "old" ? ln.oldNo : ln.newNo;
  const commentSide = kind === "del" ? "old" : "new";
  const commentLine = commentSide === "old" ? ln.oldNo : ln.newNo;
  const selected = isLineInDraft(file.path, commentSide, commentLine);
  const dataAttrs = commentLine ? ` data-side="${commentSide}" data-line="${commentLine}"` : "";
  const actBtn = commentLine
    ? `<button type="button" class="df-add-cmt"${dataAttrs} aria-label="Comment on line ${commentLine}" title="Add review comment">${PLUS_ICON}</button>`
    : "";
  const ranges = kind === "ctx" ? null : ln.ranges;
  const codeHtml = escapeWithRanges(ln.text, ranges);
  return `<div class="df-split-side k-${kind}${selected ? " selected" : ""}"><span class="df-gutter-act">${actBtn}</span><span class="df-num"${dataAttrs}>${lineNo ?? ""}</span><span class="df-sign">${sign}</span><span class="df-code" data-idx="${idx}" data-split-ctx="${kind === "ctx" ? "1" : ""}">${codeHtml}</span></div>`;
}

function isLineInDraft(filePath, side, lineNo) {
  const d = state.draft;
  if (!d || !lineNo || d.path !== filePath || d.side !== side) return false;
  return lineNo >= d.startLine && lineNo <= d.endLine;
}

function buildDiffSnippet(hunkLines, side, startLine, endLine) {
  const picked = [];
  for (const l of hunkLines) {
    const no = side === "old" ? l.oldNo : l.newNo;
    if (no && no >= startLine && no <= endLine) {
      const sign = l.kind === "add" ? "+" : l.kind === "del" ? "-" : " ";
      picked.push(`${sign}${l.text}`);
    }
  }
  return picked.slice(0, 10).join("\n");
}

function openCommentDraft(file, side, lineNo, hunkLines, extendRange = false) {
  const cur = state.draft;
  if (extendRange && cur && cur.path === file.path && cur.side === side && !cur.id) {
    const startLine = Math.min(cur.anchorLine ?? cur.startLine, lineNo);
    const endLine = Math.max(cur.anchorLine ?? cur.startLine, lineNo);
    state.draft = {
      ...cur,
      startLine,
      endLine,
      snippet: buildDiffSnippet(hunkLines, side, startLine, endLine),
    };
    state.enteringDraftSig = "";
  } else {
    state.draft = {
      id: null,
      path: file.path,
      side,
      anchorLine: lineNo,
      startLine: lineNo,
      endLine: lineNo,
      snippet: buildDiffSnippet(hunkLines, side, lineNo, lineNo),
      body: cur && cur.path === file.path && cur.endLine === lineNo ? cur.body : "",
    };
    state.enteringDraftSig = `${file.path}|${side}|${lineNo}`;
  }
  paintDiffBody();
  requestAnimationFrame(() => scrollEl.querySelector(".df-cmt-ta")?.focus());
}

function appendLineCommentsAndDraft(container, file, side, lineNo, fileComments) {
  const anchored = fileComments.filter((c) => c.side === side && c.endLine === lineNo && state.draft?.id !== c.id);
  const hasDraft = state.draft && state.draft.path === file.path && state.draft.side === side && state.draft.endLine === lineNo;
  if (!anchored.length && !hasDraft) return;

  const slot = h(`<div class="df-cmt-slot"></div>`);
  for (const c of anchored) {
    const isEntering = state.enteringCommentId === c.id && !reducedMotion();
    if (isEntering) state.enteringCommentId = "";
    const card = h(`<div class="df-cmt-card${isEntering ? " entering" : ""}">
      <div class="df-cmt-card-top">
        <span class="df-cmt-badge"></span>
        <span>Queued for review</span>
        <span class="df-cmt-card-btns">
          <button type="button" class="df-cmt-link" data-act="edit">Edit</button>
          <button type="button" class="df-cmt-link danger" data-act="del">Remove</button>
        </span>
      </div>
      <div class="df-cmt-body"></div>
    </div>`);
    setText(card.querySelector(".df-cmt-badge"), formatCommentLoc(c));
    setText(card.querySelector(".df-cmt-body"), c.body);
    card.querySelector('[data-act="edit"]').addEventListener("click", () => {
      state.draft = { ...c };
      state.enteringDraftSig = `${c.path}|${c.side}|${c.endLine}`;
      paintDiffBody();
      requestAnimationFrame(() => scrollEl.querySelector(".df-cmt-ta")?.focus());
    });
    card.querySelector('[data-act="del"]').addEventListener("click", () => {
      const finishRemove = () => {
        setCurrentComments(currentComments().filter((x) => x.id !== c.id));
        paintNav();
        paintDiffBody();
        paintReviewBar();
      };
      if (reducedMotion()) {
        finishRemove();
        return;
      }
      const target = slot.children.length === 1 ? slot : card;
      target.classList.add("leaving");
      setTimeout(finishRemove, 140);
    });
    slot.appendChild(card);
  }

  if (hasDraft) {
    const d = state.draft;
    const draftSig = `${d.path}|${d.side}|${d.endLine}`;
    const isEntering = state.enteringDraftSig === draftSig && !reducedMotion();
    if (isEntering) state.enteringDraftSig = "";
    const queuedCount = currentComments().filter((x) => x.id !== d.id).length;
    const canDirectSend = Boolean(state.workspace !== CHECKOUT || state.target?.run);
    const mac = /Mac|iPhone|iPad|iPod/.test(navigator.platform);
    const editor = h(`<div class="df-cmt-editor${isEntering ? " entering" : ""}">
      <div class="df-cmt-head">
        <span>Comment on <span class="df-cmt-loc"></span></span>
      </div>
      <textarea class="df-cmt-ta" rows="2" placeholder="Leave feedback on this change for the agent…"></textarea>
      <div class="df-cmt-actions">
        <span class="df-cmt-hint">${mac ? "⌘Enter" : "Ctrl+Enter"} to add · Shift+click line for range</span>
        <button type="button" class="btn" data-act="cancel">Cancel</button>
        ${!d.id && !queuedCount && canDirectSend ? `<button type="button" class="btn" data-act="send-now">Send now</button>` : ""}
        <button type="button" class="btn accent" data-act="save">${d.id ? "Save" : "Add to review"}</button>
      </div>
    </div>`);
    setText(editor.querySelector(".df-cmt-loc"), `${d.path.split("/").pop()} · ${formatCommentLoc(d)}`);
    const ta = editor.querySelector(".df-cmt-ta");
    ta.value = d.body || "";
    ta.addEventListener("input", () => { if (state.draft) state.draft.body = ta.value; });

    const closeEditorAnimated = () => {
      state.draft = null;
      if (reducedMotion()) {
        paintDiffBody();
        return;
      }
      const target = slot.children.length === 1 ? slot : editor;
      target.classList.add("leaving");
      setTimeout(() => paintDiffBody(), 140);
    };

    const saveComment = () => {
      const text = ta.value.trim();
      if (!text) { ta.focus(); return; }
      const list = [...currentComments()];
      if (d.id) {
        const idx = list.findIndex((x) => x.id === d.id);
        if (idx >= 0) list[idx] = { ...d, body: text };
        state.enteringCommentId = d.id;
      } else {
        const newId = `dc-${++commentSeq}`;
        list.push({
          id: newId,
          path: d.path,
          side: d.side,
          startLine: d.startLine,
          endLine: d.endLine,
          snippet: d.snippet || "",
          body: text,
        });
        state.enteringCommentId = newId;
      }
      setCurrentComments(list);
      state.draft = null;
      paintNav();
      paintDiffBody();
      paintReviewBar();
    };

    editor.querySelector('[data-act="cancel"]').addEventListener("click", closeEditorAnimated);
    editor.querySelector('[data-act="save"]').addEventListener("click", saveComment);
    editor.querySelector('[data-act="send-now"]')?.addEventListener("click", async () => {
      const text = ta.value.trim();
      if (!text) { ta.focus(); return; }
      const single = [{
        id: `dc-${++commentSeq}`,
        path: d.path,
        side: d.side,
        startLine: d.startLine,
        endLine: d.endLine,
        snippet: d.snippet || "",
        body: text,
      }];
      const sent = await submitComments(single, { clearQueue: false });
      if (sent) {
        state.draft = null;
        paintDiffBody();
      }
    });
    ta.addEventListener("keydown", (e) => {
      if (e.isComposing) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeEditorAnimated();
      } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        saveComment();
      }
    });
    slot.appendChild(editor);
  }

  container.appendChild(slot);
}

let hlGen = 0;
let hlRaf = 0;
let hlQueue = [];

function cancelHighlight() {
  hlGen += 1;
  hlQueue = [];
  if (hlRaf) {
    cancelAnimationFrame(hlRaf);
    hlRaf = 0;
  }
}

function drainHighlight(gen) {
  hlRaf = 0;
  if (gen !== hlGen || !hljs) return;
  const deadline = performance.now() + HL_BUDGET_MS;
  while (hlQueue.length && performance.now() < deadline) {
    const task = hlQueue[0];
    if (!task.table.isConnected) {
      hlQueue.shift();
      continue;
    }
    while (task.cursor < task.nodes.length && performance.now() < deadline) {
      const codeEl = task.nodes[task.cursor++];
      if (codeEl.dataset.hl === "1") continue;
      const idxAttr = codeEl.dataset.idx;
      const hunkEl = codeEl.closest(".df-hunk");
      const ln = idxAttr !== undefined && hunkEl?._annotated ? hunkEl._annotated[Number(idxAttr)] : null;
      const raw = ln ? ln.text : codeEl._rawText;
      if (!raw || raw.length > 800) { codeEl.dataset.hl = "1"; continue; }
      try {
        codeEl.innerHTML = hljs.highlight(raw, { language: task.lang, ignoreIllegals: true }).value;
        const ranges = codeEl.dataset.splitCtx === "1" ? null : (ln ? ln.ranges : codeEl._ranges);
        if (ranges?.length) applyIntralineMarks(codeEl, ranges);
        codeEl.dataset.hl = "1";
      } catch {
        codeEl.dataset.hl = "1";
      }
    }
    if (task.cursor >= task.nodes.length) hlQueue.shift();
  }
  if (hlQueue.length && gen === hlGen) {
    hlRaf = requestAnimationFrame(() => drainHighlight(gen));
  }
}

function highlightVisibleCode(root = scrollEl) {
  if (!hljs) return;
  const tables = root.querySelectorAll(".df-table");
  if (!tables.length) return;
  const gen = hlGen;
  for (const table of tables) {
    if (table.dataset.hlQueued === String(gen)) continue;
    const lang = langForPath(table.dataset.path || "");
    if (!lang) continue;
    const nodes = table.querySelectorAll(".df-code:not([data-hl='1'])");
    if (!nodes.length) continue;
    table.dataset.hlQueued = String(gen);
    hlQueue.push({ table, lang, nodes, cursor: 0 });
  }
  if (hlQueue.length && !hlRaf) {
    hlRaf = requestAnimationFrame(() => drainHighlight(gen));
  }
}
