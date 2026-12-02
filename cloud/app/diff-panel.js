// Changes / Diff Viewer panel: review agent and workspace diffs beside the chat
// in Unified or Split layout, step through individual revisions or the whole
// branch, jump across modified files, mark files Viewed, and attach inline
// line-level review comments directly back to the coding agent.
import { api, coarse, confirmDialog, ls, pollApi, toast, track } from "/app/core.js";
import { copyText, escapeHtml, h, icon, setText } from "/app/render.js";
import { dropdown } from "/app/select.js";
import { closeSide, dragColumn, openSide, placeSide, sideOccupant } from "/app/side-panel.js";
import { openFileRef } from "/app/file-link.js";
import { fileRef } from "/app/file-refs.js";
import { paneFind } from "/app/chat-find.js";
import { UpdateNow } from "/app/home-update.js";
import { annotateHunkIntraline, computeIntralineRanges, formatCommentLoc, formatReviewPrompt, pairSplitLines } from "/app/diff-model.js";
export { computeIntralineRanges, formatReviewPrompt, pairSplitLines };

const CHECKOUT = "checkout";
const POLL_MS = 3000;
const LAYOUT_KEY = "rudder.diffLayout";
const NAV_KEY = "rudder.diffNav";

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

const state = {
  target: null,       // { ws, run, findAgent, onSendReview, onInsertReview }
  workspace: CHECKOUT, // CHECKOUT or runId currently inspected
  scope: "",
  layout: ls.get(LAYOUT_KEY, "unified") === "split" ? "split" : "unified",
  showNav: ls.get(NAV_KEY, true) !== false,
  filter: "",
  data: null,
  etag: null,
  loading: false,
  error: null,
  needsUpdate: false,
  collapsed: new Set(), // paths collapsed manually
  activeFile: "",
  // Active inline comment draft: { id?, path, side: "new"|"old", startLine, endLine, anchorKey, snippet, body }
  draft: null,
  timer: 0,
  controller: null,
  updater: null,
};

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
const filesBtn = $(".df-files-btn");
const filesCountEl = $(".df-files-count");
const statsEl = $(".df-stats");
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
findBtn.addEventListener("click", () => diffFind?.open());

const narrowContainer = () => el.clientWidth > 0 && el.clientWidth < 660;
const effectiveLayout = () => (narrowContainer() ? "unified" : state.layout);

const panel = {
  el,
  close: async () => { stopPolling(); diffFind?.close({ restore: false }); return true; },
  find: () => (state.data?.files?.length ? diffFind : null),
};
export const diffOpen = () => sideOccupant() === panel;

$(".side-grip").addEventListener("pointerdown", dragColumn);
$(".df-close").addEventListener("click", () => { void closeDiffPanel(); });
$(".df-refresh").addEventListener("click", () => { state.etag = null; void fetchDiff({ force: true }); });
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
    const mode = b.dataset.mode === "split" ? "split" : "unified";
    if (state.layout === mode) return;
    state.layout = mode;
    ls.set(LAYOUT_KEY, mode);
    paintModes();
    paintDiffBody();
  });
}

function paintModes() {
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
  void fetchDiff({ force: true });
});

scopeSelect.addEventListener("change", () => {
  const next = scopeSelect.value || "";
  if (next === state.scope) return;
  state.scope = next;
  state.etag = null;
  state.draft = null;
  void fetchDiff({ force: true });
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
  const name = agent?.title || "this agent";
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
    if (state.data) paintDiffBody();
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
  reviewBar.hidden = !comments.length;
  if (!comments.length) return;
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

export async function openDiffPanel(target) {
  if (!diffOpen() && !(await openSide(panel))) return;
  const wantWorkspace = target.run || CHECKOUT;
  const changedTarget = state.target?.ws !== target.ws || state.workspace !== wantWorkspace;
  state.target = target;
  track("feature_used", { feature: "diff" });
  if (changedTarget) {
    state.workspace = wantWorkspace;
    state.scope = "";
    state.etag = null;
    state.data = null;
    state.draft = null;
    state.collapsed.clear();
    if (narrowContainer()) setNavShown(false);
    await fetchDiff({ force: true });
  } else {
    paintHeader();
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
    void fetchDiff({ force: true });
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

async function fetchDiff({ force = false, silent = false } = {}) {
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
      state.data = data;
      state.scope = data.scope || askScope;
      state.etag = etag || data.etag || null;
      state.error = null;
      state.needsUpdate = false;
      state.loading = false;
      // Sync Viewed collapse: collapse files still matching their Viewed signature
      for (const f of data.files || []) {
        if (isFileViewed(f)) state.collapsed.add(f.path);
      }
      if (!state.activeFile || !data.files?.some((f) => f.path === state.activeFile)) {
        state.activeFile = data.files?.[0]?.path || "";
      }
      ensureHighlighter(() => {
        if (diffOpen() && state.data === data) highlightVisibleCode();
      });
      paintAll();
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

function paintAll() {
  paintHeader();
  paintNav();
  paintDiffBody();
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
  const st = agentRow?.status || data?.status;
  mergeBtn.hidden = !(state.workspace !== CHECKOUT && (st === "done" || st === "review"));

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
  const rows = filtered.map((file) => {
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
  });
  navListEl.replaceChildren(...rows);
}

function jumpToFile(filePath) {
  state.activeFile = filePath;
  if (state.collapsed.has(filePath)) {
    state.collapsed.delete(filePath);
    paintDiffBody();
  }
  paintNav();
  const card = [...scrollEl.querySelectorAll(".df-file")].find((node) => node.dataset.path === filePath);
  card?.scrollIntoView({ block: "start", behavior: "smooth" });
}

function stepFile(delta) {
  const files = state.data?.files || [];
  if (!files.length) return;
  const idx = Math.max(0, files.findIndex((f) => f.path === state.activeFile));
  const next = files[(idx + delta + files.length) % files.length];
  if (next) jumpToFile(next.path);
}

function paintDiffBody() {
  state.updater?.destroy?.();
  state.updater = null;
  const prevTop = scrollEl.scrollTop;

  if (state.loading && !state.data) {
    scrollEl.replaceChildren(h(`<div class="df-empty"><div class="df-empty-ic"><span class="spin"></span></div><div class="df-empty-title">Loading changes…</div></div>`));
    return;
  }
  if (state.error && !state.data) {
    const box = h(`<div class="df-empty err"><div class="df-empty-ic">${icon("alert")}</div><div class="df-empty-title">Unable to load changes</div><div class="df-empty-sub"></div></div>`);
    setText(box.querySelector(".df-empty-sub"), state.error);
    if (state.needsUpdate) {
      state.updater = UpdateNow({ onDone: () => { state.etag = null; void fetchDiff({ force: true }); } });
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
  const cards = files.map((file) => buildFileCard(file, layout, comments, badgeLetter));
  scrollEl.replaceChildren(...cards);
  scrollEl.scrollTop = prevTop;
  highlightVisibleCode();
}

function buildFileCard(file, layout, comments, badgeLetter) {
  const collapsed = state.collapsed.has(file.path);
  const viewed = isFileViewed(file);
  const card = h(`<article class="df-file${collapsed ? " collapsed" : ""}${viewed ? " viewed" : ""}">
    <div class="df-fhead">
      <button type="button" class="df-fold" aria-label="${collapsed ? "Expand file" : "Collapse file"}">${icon("chevron")}</button>
      <span class="df-badge k-${escapeHtml(file.kind)}" title="${escapeHtml(file.kind)}">${badgeLetter[file.kind] || "M"}</span>
      <span class="df-fpath" title="Open ${escapeHtml(file.path)}"></span>
      <span class="df-fstats">
        ${file.additions ? `<span class="df-add">+${file.additions}</span>` : ""}
        ${file.deletions ? `<span class="df-del">-${file.deletions}</span>` : ""}
      </span>
      <button type="button" class="icon-btn df-open-file" aria-label="Open full file" title="Open full file">${icon("file")}</button>
      <button type="button" class="icon-btn df-copy-path" aria-label="Copy file path" title="Copy path">${icon("copy")}</button>
      <button type="button" class="df-viewed-btn${viewed ? " on" : ""}" aria-pressed="${viewed}">${icon("check")}<span>Viewed</span></button>
    </div>
    <div class="df-hunks"></div>
  </article>`);
  card.dataset.path = file.path;

  const pathSpan = card.querySelector(".df-fpath");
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

  const toggleFold = () => {
    if (state.collapsed.has(file.path)) state.collapsed.delete(file.path);
    else state.collapsed.add(file.path);
    paintDiffBody();
  };
  card.querySelector(".df-fold").addEventListener("click", toggleFold);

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

  card.querySelector(".df-viewed-btn").addEventListener("click", () => {
    setFileViewed(file, !isFileViewed(file));
    paintNav();
    paintDiffBody();
  });

  const hunksEl = card.querySelector(".df-hunks");
  if (collapsed) return card;

  if (file.binary) {
    hunksEl.appendChild(h(`<div class="df-binary">Binary file changed</div>`));
    return card;
  }

  const fileComments = comments.filter((c) => c.path === file.path);
  const table = h(`<div class="df-table${layout === "split" ? " split" : ""}"></div>`);
  table.dataset.path = file.path;

  for (const hunk of file.hunks || []) {
    const hunkEl = h(`<div class="df-hunk"><div class="df-hunk-head"><span class="df-hunk-range"></span><span class="df-hunk-ctx"></span></div></div>`);
    setText(hunkEl.querySelector(".df-hunk-range"), `@@ -${hunk.oldStart},${hunk.oldCount} +${hunk.newStart},${hunk.newCount} @@`);
    setText(hunkEl.querySelector(".df-hunk-ctx"), hunk.context || "");

    const annotated = annotateHunkIntraline(hunk.lines || []);
    if (layout === "split") {
      for (const pair of pairSplitLines(annotated)) {
        if (pair.meta) {
          const row = h(`<div class="df-line k-meta"><span class="df-gutter-act"></span><span class="df-num"></span><span class="df-num"></span><span class="df-sign">\\</span><span class="df-code"></span></div>`);
          setText(row.querySelector(".df-code"), pair.meta.text);
          hunkEl.appendChild(row);
          continue;
        }
        const splitRow = h(`<div class="df-split-row"></div>`);
        splitRow.append(
          buildSplitSide(file, pair.left, "old", annotated),
          buildSplitSide(file, pair.right, "new", annotated),
        );
        hunkEl.appendChild(splitRow);
        if (pair.left && pair.left === pair.right) {
          if (pair.left.oldNo) appendLineCommentsAndDraft(hunkEl, file, "old", pair.left.oldNo, fileComments);
          if (pair.right.newNo) appendLineCommentsAndDraft(hunkEl, file, "new", pair.right.newNo, fileComments);
        } else {
          if (pair.left?.oldNo) appendLineCommentsAndDraft(hunkEl, file, "old", pair.left.oldNo, fileComments);
          if (pair.right?.newNo) appendLineCommentsAndDraft(hunkEl, file, "new", pair.right.newNo, fileComments);
        }
      }
    } else {
      for (const ln of annotated) {
        const row = buildUnifiedLine(file, ln, annotated);
        hunkEl.appendChild(row);
        if (ln.kind === "del" && ln.oldNo) {
          appendLineCommentsAndDraft(hunkEl, file, "old", ln.oldNo, fileComments);
        } else if (ln.newNo) {
          appendLineCommentsAndDraft(hunkEl, file, "new", ln.newNo, fileComments);
        }
      }
    }
    table.appendChild(hunkEl);
  }

  hunksEl.appendChild(table);
  if (file.truncated) {
    hunksEl.appendChild(h(`<div class="df-ftrunc">Large file diff trimmed here. Open the full file to inspect remaining lines.</div>`));
  }
  return card;
}

function buildUnifiedLine(file, ln, hunkLines) {
  const sign = ln.kind === "add" ? "+" : ln.kind === "del" ? "-" : ln.kind === "meta" ? "\\" : " ";
  const side = ln.kind === "del" ? "old" : "new";
  const lineNo = side === "old" ? ln.oldNo : ln.newNo;
  const selected = isLineInDraft(file.path, side, lineNo);
  const row = h(`<div class="df-line k-${ln.kind}${selected ? " selected" : ""}">
    <span class="df-gutter-act"></span>
    <span class="df-num df-num-old">${ln.oldNo ?? ""}</span>
    <span class="df-num df-num-new">${ln.newNo ?? ""}</span>
    <span class="df-sign">${sign}</span>
    <span class="df-code"></span>
  </div>`);
  const codeEl = row.querySelector(".df-code");
  codeEl.textContent = ln.text;
  codeEl._rawText = ln.text;
  codeEl._ranges = ln.ranges;
  if (ln.ranges?.length) applyIntralineMarks(codeEl, ln.ranges);

  if (ln.kind !== "meta" && lineNo) {
    const addBtn = h(`<button type="button" class="df-add-cmt" aria-label="Comment on line ${lineNo}" title="Add review comment (Shift+click for range)">${icon("plus")}</button>`);
    const trigger = (ev) => openCommentDraft(file, side, lineNo, hunkLines, ev.shiftKey);
    addBtn.addEventListener("click", trigger);
    row.querySelector(".df-gutter-act").appendChild(addBtn);
    row.querySelector(".df-num-old").addEventListener("click", trigger);
    row.querySelector(".df-num-new").addEventListener("click", trigger);
  }
  return row;
}

function buildSplitSide(file, ln, side, hunkLines) {
  if (!ln) {
    return h(`<div class="df-split-side k-empty"><span class="df-gutter-act"></span><span class="df-num"></span><span class="df-sign"></span><span class="df-code"></span></div>`);
  }
  const kind = ln.kind === "ctx" ? "ctx" : side === "old" ? "del" : "add";
  const sign = kind === "add" ? "+" : kind === "del" ? "-" : " ";
  const lineNo = side === "old" ? ln.oldNo : ln.newNo;
  const commentSide = kind === "del" ? "old" : "new";
  const commentLine = commentSide === "old" ? ln.oldNo : ln.newNo;
  const selected = isLineInDraft(file.path, commentSide, commentLine);

  const cell = h(`<div class="df-split-side k-${kind}${selected ? " selected" : ""}">
    <span class="df-gutter-act"></span>
    <span class="df-num">${lineNo ?? ""}</span>
    <span class="df-sign">${sign}</span>
    <span class="df-code"></span>
  </div>`);
  const codeEl = cell.querySelector(".df-code");
  codeEl.textContent = ln.text;
  codeEl._rawText = ln.text;
  codeEl._ranges = kind === "ctx" ? null : ln.ranges;
  if (codeEl._ranges?.length) applyIntralineMarks(codeEl, codeEl._ranges);

  if (commentLine) {
    const addBtn = h(`<button type="button" class="df-add-cmt" aria-label="Comment on line ${commentLine}" title="Add review comment">${icon("plus")}</button>`);
    const trigger = (ev) => openCommentDraft(file, commentSide, commentLine, hunkLines, ev.shiftKey);
    addBtn.addEventListener("click", trigger);
    cell.querySelector(".df-gutter-act").appendChild(addBtn);
    cell.querySelector(".df-num").addEventListener("click", trigger);
  }
  return cell;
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
    const card = h(`<div class="df-cmt-card">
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
      paintDiffBody();
      requestAnimationFrame(() => scrollEl.querySelector(".df-cmt-ta")?.focus());
    });
    card.querySelector('[data-act="del"]').addEventListener("click", () => {
      setCurrentComments(currentComments().filter((x) => x.id !== c.id));
      paintNav();
      paintDiffBody();
      paintReviewBar();
    });
    slot.appendChild(card);
  }

  if (hasDraft) {
    const d = state.draft;
    const queuedCount = currentComments().filter((x) => x.id !== d.id).length;
    const canDirectSend = Boolean(state.workspace !== CHECKOUT || state.target?.run);
    const mac = /Mac|iPhone|iPad|iPod/.test(navigator.platform);
    const editor = h(`<div class="df-cmt-editor">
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

    const saveComment = () => {
      const text = ta.value.trim();
      if (!text) { ta.focus(); return; }
      const list = [...currentComments()];
      if (d.id) {
        const idx = list.findIndex((x) => x.id === d.id);
        if (idx >= 0) list[idx] = { ...d, body: text };
      } else {
        list.push({
          id: `dc-${++commentSeq}`,
          path: d.path,
          side: d.side,
          startLine: d.startLine,
          endLine: d.endLine,
          snippet: d.snippet || "",
          body: text,
        });
      }
      setCurrentComments(list);
      state.draft = null;
      paintNav();
      paintDiffBody();
      paintReviewBar();
    };

    editor.querySelector('[data-act="cancel"]').addEventListener("click", () => {
      state.draft = null;
      paintDiffBody();
    });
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
        state.draft = null;
        paintDiffBody();
      } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        saveComment();
      }
    });
    slot.appendChild(editor);
  }

  container.appendChild(slot);
}

function highlightVisibleCode() {
  if (!hljs) return;
  for (const table of scrollEl.querySelectorAll(".df-table")) {
    const lang = langForPath(table.dataset.path || "");
    if (!lang) continue;
    for (const codeEl of table.querySelectorAll(".df-code")) {
      if (codeEl.dataset.hl === "1") continue;
      const raw = codeEl._rawText;
      if (!raw || raw.length > 800) { codeEl.dataset.hl = "1"; continue; }
      try {
        codeEl.innerHTML = hljs.highlight(raw, { language: lang, ignoreIllegals: true }).value;
        if (codeEl._ranges?.length) applyIntralineMarks(codeEl, codeEl._ranges);
        codeEl.dataset.hl = "1";
      } catch {
        codeEl.dataset.hl = "1";
      }
    }
  }
}
