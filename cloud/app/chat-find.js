// Cmd+F on a chat, file preview, folder or artifact (Ctrl+F off a Mac): find
// in the active pane rather than the sidebar or chrome around it. A bar at
// the top right of the pane, above its content rather than over it: type to
// find, "3 of 12", Enter for the next match, Shift+Enter for the previous
// match (Cmd+G and Shift+Cmd+G too), Alt+C or Aa for Match Case, Esc to close
// and give the keyboard back. Elsewhere Cmd+F stays the browser's (or Mac
// app's) own find.
//
// In chats, matches count from the newest at the bottom, where a chat is read
// from, so the count holds while earlier pages load in above. Past the oldest
// match loaded, the next one loads the page before until a page has one or the
// conversation starts. In files, folders and artifacts, matches count from the
// top down.
//
// Tool cards in chats are searched too: their title, file chips and input, and
// their output once typing pauses (`openTools`). Words found are painted with
// the CSS Custom Highlight API, never by mutating the pane's DOM.
import { h, icon, setText } from "/app/render.js";
import { coarse, postNative, toast, track } from "/app/core.js";

const MAC = /Mac|iPhone|iPad|iPod/.test(navigator.platform);
const SUPPORTED = typeof CSS !== "undefined" && !!CSS.highlights && typeof Highlight === "function";
const ALL = "chat-find";
const CURRENT = "chat-find-current";
// The text searched in a chat: messages, quotes, questions/answers, notices,
// compaction summaries, tool cards (names, inputs, file chips, outputs) and
// subagent cards (titles, live steps and expanded transcripts).
const BOXES = [
  ":scope > .msg .md", ":scope > .msg .qr-text", ":scope > .msg .asked-q", ":scope > .msg .asked-a",
  ":scope > .notice .n-text", ":scope > .compact .compact-sum",
  ":scope > .tool:not(.subagent) .t-name", ":scope > .tool:not(.subagent) .t-input",
  ":scope > .tool:not(.subagent) .t-files", ":scope > .tool:not(.subagent) .tool-out pre",
  ":scope > .steps .tool:not(.subagent) .t-name", ":scope > .steps .tool:not(.subagent) .t-input",
  ":scope > .steps .tool:not(.subagent) .t-files", ":scope > .steps .tool:not(.subagent) .tool-out pre",
  ":scope > .subagent > .sa-row .sa-title", ":scope > .subagent > .sa-row .sa-line",
  ":scope > .subagent .sa-body .md", ":scope > .subagent .sa-tool .t-name",
  ":scope > .subagent .sa-tool .t-input", ":scope > .subagent .sa-tool .t-files", ":scope > .subagent .sa-tool pre",
].join(", ");
// Inside them, a code block's language and Copy button are not part of the text.
const CHAT_SKIP = ".cb-head, button:not(.sa-row)";
const PANE_SKIP = ".cb-head, button:not(.fp-row)";
// Room above a match (clearing the floating find pill), and below for the composer's shadow.
const ROOM_TOP = 64;
const ROOM_BOTTOM = 24;
// A query typed with no match loaded looks further back once typing pauses,
// and the tool cards with the words open then.
const LOOK_BACK_MS = 400;

const mod = (e) => (MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey);
const isKey = (e, key) => !e.altKey && mod(e) && e.key?.toLowerCase() === key;
const isCaseKey = (e) => e.altKey && !e.shiftKey && e.code === "KeyC";
const escapeRe = (s) => s.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const frame = () => new Promise((r) => requestAnimationFrame(() => r()));

// Single-line text selected inside `container` (up to 200 chars), to prefill Cmd+F.
export function selectionIn(container) {
  const sel = typeof window.getSelection === "function" ? window.getSelection() : null;
  if (!sel || sel.isCollapsed || !sel.anchorNode || !container?.contains(sel.anchorNode)) return "";
  const text = String(sel).trim();
  if (!text || text.length > 200 || /[\r\n]/.test(text)) return "";
  return text;
}

function locate(nodes, offset, end) {
  let i = nodes.length - 1;
  while (i > 0 && (end ? nodes[i].at >= offset : nodes[i].at > offset)) i -= 1;
  return nodes[i];
}

function collectBoxRanges(box, re, skip) {
  const found = [];
  const nodes = [];
  let text = "";
  const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => (n.parentElement?.closest(skip) || n.parentElement?.closest("[hidden]") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    nodes.push({ n, at: text.length });
    text += n.data;
  }
  if (!nodes.length) return found;
  let nth = 0;
  for (const m of text.matchAll(re)) {
    const range = document.createRange();
    const start = locate(nodes, m.index, false);
    const end = locate(nodes, m.index + m[0].length, true);
    range.setStart(start.n, m.index - start.at);
    range.setEnd(end.n, m.index + m[0].length - end.at);
    found.push({ range, box, nth: nth++ });
  }
  return found;
}

// The open find on screen (chat, file preview, folder or artifact).
let active = null;

/**
 * Cmd+F and Cmd+G for the active pane (`current()`, the focused pane's find or
 * null), and `window.rudderFindInChat(open)` for the Mac app's Edit > Find
 * (mac/App/AppModel.swift showFind). After the page's own keys: one that
 * already took Cmd+F (an already-focused CodeMirror editor) keeps it.
 */
export function mountChatFindKey(current) {
  window.rudderFindInChat = (open = true) => {
    const find = current();
    if (!find) return false;
    if (open) find.open();
    return true;
  };
  document.addEventListener("keydown", (e) => {
    if (e.defaultPrevented) return;
    if (isKey(e, "f") && !e.shiftKey) {
      const find = current();
      if (!find || document.querySelector("dialog[open]") || document.activeElement?.closest(".tp")) return;
      e.preventDefault();
      find.open();
    } else if (isKey(e, "g") && active) {
      e.preventDefault();
      if (e.shiftKey) active.stepBackward();
      else void active.stepForward();
    }
  });
}

/**
 * The find of one chat (AgentScreen). `wrap` holds the bar, `scroller` and
 * `msgsEl` are the chat's; `earlier()` is { cursor, loading } of the page
 * before the oldest shown, `loadEarlier()` loads it, `loaded()` says the
 * first page came, and `settle()` tells the chat its view moved.
 */
export function chatFind({ wrap, scroller, msgsEl, earlier, loadEarlier, loaded, settle, openTools }) {
  if (!SUPPORTED) return null;
  const bar = h(`<div class="cf" role="search" hidden>
    <label class="cf-in">${icon("search")}<input type="text" autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="search" placeholder="Find in chat" aria-label="Find in chat"><span class="cf-n" role="status"></span><button type="button" class="cf-case" data-act="case" aria-pressed="false" aria-label="Match case" title="Match case (Alt+C)">Aa</button></label>
    <button type="button" class="cf-b" data-step="older" aria-label="Older match" title="Older match (Enter)">${icon("up")}</button>
    <button type="button" class="cf-b" data-step="newer" aria-label="Newer match" title="Newer match (Shift+Enter)">${icon("down")}</button>
    <button type="button" class="cf-b" data-act="close" aria-label="Close find" title="Close (Esc)">${icon("x")}</button>
  </div>`);
  wrap.prepend(bar);
  const input = bar.querySelector("input");
  const countEl = bar.querySelector(".cf-n");
  const caseBtn = bar.querySelector(".cf-case");
  const olderBtn = bar.querySelector('[data-step="older"]');
  const newerBtn = bar.querySelector('[data-step="newer"]');

  let query = "";
  let caseSensitive = false;
  let matches = []; // { range, box, nth }, oldest first
  let current = -1;
  let searching = false;
  let run = 0;
  let lookBack = 0;
  let returnTo = null;
  let destroyed = false;
  let queued = false;
  let deep = "";
  let deepTimer = 0;
  let transient = false;

  const isOpen = () => !bar.hidden;

  const observer = new MutationObserver(() => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      if (!isOpen()) return;
      if (deep && deep === query) openTools(deep, null);
      recompute();
      paint();
    });
  });

  function dig() {
    clearTimeout(deepTimer);
    deepTimer = setTimeout(() => {
      if (!isOpen() || !query) return;
      deep = query;
      openTools(query, null);
      recompute();
      show();
    }, LOOK_BACK_MS);
  }

  function collect() {
    const found = [];
    if (!query) return found;
    const re = new RegExp(escapeRe(query), caseSensitive ? "gu" : "giu");
    for (const box of msgsEl.querySelectorAll(BOXES)) {
      if (box.closest("[hidden]")) continue;
      found.push(...collectBoxRanges(box, re, CHAT_SKIP));
    }
    return found;
  }

  function recompute(anchor = null) {
    const was = matches[current];
    const line = anchor ?? (was ? was.range.getBoundingClientRect().top : null);
    matches = collect();
    current = was ? matches.findIndex((m) => m.box === was.box && m.nth === was.nth) : -1;
    if (current < 0) current = nearest(line ?? scroller.getBoundingClientRect().bottom);
  }

  function nearest(line) {
    for (let i = matches.length - 1; i >= 0; i -= 1) {
      if (matches[i].range.getBoundingClientRect().top <= line + 1) return i;
    }
    return matches.length ? 0 : -1;
  }

  function paint() {
    CSS.highlights.set(ALL, new Highlight(...matches.map((m) => m.range)));
    const cur = matches[current];
    if (cur) {
      const hl = new Highlight(cur.range);
      hl.priority = 1;
      CSS.highlights.set(CURRENT, hl);
    } else CSS.highlights.delete(CURRENT);
    const more = !!earlier().cursor;
    let text = "";
    if (query && cur) text = `${(matches.length - current).toLocaleString()} of ${matches.length.toLocaleString()}${more ? "+" : ""}`;
    else if (query && searching) text = "Searching";
    else if (query && !more) text = "No matches";
    setText(countEl, text);
    caseBtn.setAttribute("aria-pressed", String(caseSensitive));
    olderBtn.disabled = !query || (!matches.length && !more) || searching;
    newerBtn.disabled = !matches.length;
  }

  function show() {
    paint();
    const cur = matches[current];
    if (!cur) return;
    const r = cur.range.getBoundingClientRect();
    const box = scroller.getBoundingClientRect();
    if (r.top >= box.top + ROOM_TOP && r.bottom <= box.bottom - ROOM_BOTTOM) return;
    scroller.scrollTop += r.top - (box.top + Math.max(ROOM_TOP, box.height / 3));
    settle();
  }

  async function loadUntil(found, mine) {
    searching = true;
    paint();
    try {
      for (;;) {
        recompute();
        if (found()) return true;
        if (destroyed || mine !== run || !isOpen()) return false;
        const { cursor, loading } = earlier();
        if (!cursor) return false;
        if (loading) { await sleep(100); continue; }
        await loadEarlier();
        if (earlier().cursor === cursor) return false;
      }
    } finally {
      if (mine === run) {
        searching = false;
        if (isOpen()) paint();
      }
    }
  }

  async function older() {
    if (!isOpen() || !query) return;
    transient = false;
    const mine = ++run;
    clearTimeout(lookBack);
    if (current > 0) { current -= 1; show(); return; }
    const oldest = matches[0] || null;
    const more = await loadUntil(() => (oldest ? matches[0] !== undefined && current > 0 : matches.length > 0), mine);
    if (mine !== run) return;
    if (more) current = oldest ? current - 1 : matches.length - 1;
    else if (matches.length) current = matches.length - 1;
    show();
  }

  function newer() {
    if (!isOpen() || !matches.length) return;
    transient = false;
    ++run;
    clearTimeout(lookBack);
    current = current < matches.length - 1 ? current + 1 : 0;
    show();
  }

  function toggleCase() {
    caseSensitive = !caseSensitive;
    transient = false;
    typed();
  }

  function typed() {
    const was = matches[current];
    const line = was ? was.range.getBoundingClientRect().top : null;
    query = input.value;
    const mine = ++run;
    clearTimeout(deepTimer);
    if (!query && deep) { deep = ""; openTools("", null); }
    matches = [];
    current = -1;
    recompute(line);
    show();
    clearTimeout(lookBack);
    if (query) dig();
    if (!query || matches.length || !earlier().cursor) return;
    lookBack = setTimeout(async () => {
      if (await loadUntil(() => matches.length > 0, mine) && mine === run) {
        current = matches.length - 1;
        show();
      }
    }, LOOK_BACK_MS);
  }

  function open() {
    if (destroyed) return;
    if (active && active !== api) active.close({ restore: false });
    active = api;
    const seed = selectionIn(msgsEl);
    if (seed && seed !== input.value) input.value = seed;
    if (!isOpen()) {
      const at = document.activeElement;
      returnTo = at && at !== document.body && !bar.contains(at) ? at : null;
      const top = scroller.getBoundingClientRect().top;
      bar.hidden = false;
      scroller.scrollTop += scroller.getBoundingClientRect().top - top;
      settle();
      observer.observe(msgsEl, { childList: true, subtree: true, characterData: true });
      if (input.value) typed();
      else paint();
      postNative({ type: "findInChat" });
      track("feature_used", { feature: "chat_find" });
    } else if (seed && seed !== query) {
      typed();
    }
    input.focus({ preventScroll: true });
    input.select();
  }

  function close({ restore = true } = {}) {
    if (!isOpen()) return;
    const top = scroller.getBoundingClientRect().top;
    bar.hidden = true;
    scroller.scrollTop += scroller.getBoundingClientRect().top - top;
    settle();
    ++run;
    clearTimeout(lookBack);
    clearTimeout(deepTimer);
    transient = false;
    observer.disconnect();
    const keep = matches[current]?.box ?? null;
    if (deep) { deep = ""; openTools("", keep); }
    matches = [];
    current = -1;
    searching = false;
    CSS.highlights.delete(ALL);
    CSS.highlights.delete(CURRENT);
    if (active === api) active = null;
    const back = returnTo;
    returnTo = null;
    if (restore && back?.isConnected) back.focus({ preventScroll: true });
    else if (bar.contains(document.activeElement)) input.blur();
  }

  async function reveal({ messageId, query: words }) {
    input.value = words;
    open();
    transient = true;
    returnTo = null;
    query = words;
    const mine = ++run;
    clearTimeout(lookBack);
    while (!loaded()) {
      await sleep(50);
      if (destroyed || mine !== run) return;
    }
    await frame();
    await frame();
    if (destroyed || mine !== run) return;
    const node = () => msgsEl.querySelector(`:scope > [data-msg-id="${CSS.escape(String(messageId))}"]`);
    if (!await loadUntil(() => !!node(), mine)) {
      if (mine === run && isOpen()) {
        show();
        toast("That message is not in this chat anymore", { error: true });
      }
      return;
    }
    const msg = node();
    const at = matches.findIndex((m) => msg.contains(m.box));
    if (at >= 0) current = at;
    show();
    if (at < 0) {
      msg.scrollIntoView({ block: "center" });
      settle();
    }
    msg.classList.remove("cf-flash");
    void msg.offsetWidth;
    msg.classList.add("cf-flash");
    msg.addEventListener("animationend", () => msg.classList.remove("cf-flash"), { once: true });
  }

  input.addEventListener("input", () => { transient = false; typed(); });
  const scrolled = () => { if (transient) close({ restore: false }); };
  scroller.addEventListener("wheel", scrolled, { passive: true });
  scroller.addEventListener("touchmove", scrolled, { passive: true });
  input.addEventListener("keydown", (e) => {
    if (e.isComposing) return;
    if (isCaseKey(e)) {
      e.preventDefault();
      toggleCase();
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (e.shiftKey) newer();
      else void older();
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  });
  bar.addEventListener("mousedown", (e) => { if (e.target.closest("button")) e.preventDefault(); });
  bar.addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    if (b.dataset.act === "close") close();
    else if (b.dataset.act === "case") toggleCase();
    else if (b.dataset.step === "older") void older();
    else newer();
  });
  if (coarse) input.setAttribute("inputmode", "search");

  const api = {
    open,
    close,
    older,
    newer,
    stepForward: older,
    stepBackward: newer,
    reveal,
    destroy() {
      close({ restore: false });
      destroyed = true;
      bar.remove();
    },
  };
  return api;
}

/**
 * Top-to-bottom find for a Markdown preview, folder listing or artifact pane.
 * Uses the same `.cf` bar and CSS Custom Highlight slots as `chatFind` so one
 * find bar is open across the window at a time.
 */
export function paneFind({ wrap, scroller, root, placeholder = "Find in file", insertBefore = null, skip = PANE_SKIP }) {
  if (!SUPPORTED) return null;
  const bar = h(`<div class="cf cf-pane" role="search" hidden>
    <label class="cf-in">${icon("search")}<input type="text" autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="search"><span class="cf-n" role="status"></span><button type="button" class="cf-case" data-act="case" aria-pressed="false" aria-label="Match case" title="Match case (Alt+C)">Aa</button></label>
    <button type="button" class="cf-b" data-step="prev" aria-label="Previous match" title="Previous match (Shift+Enter)">${icon("up")}</button>
    <button type="button" class="cf-b" data-step="next" aria-label="Next match" title="Next match (Enter)">${icon("down")}</button>
    <button type="button" class="cf-b" data-act="close" aria-label="Close find" title="Close (Esc)">${icon("x")}</button>
  </div>`);
  const input = bar.querySelector("input");
  input.placeholder = placeholder;
  input.setAttribute("aria-label", placeholder);
  if (insertBefore) wrap.insertBefore(bar, insertBefore);
  else wrap.prepend(bar);

  const countEl = bar.querySelector(".cf-n");
  const caseBtn = bar.querySelector(".cf-case");
  const prevBtn = bar.querySelector('[data-step="prev"]');
  const nextBtn = bar.querySelector('[data-step="next"]');

  let query = "";
  let caseSensitive = false;
  let matches = [];
  let current = -1;
  let returnTo = null;
  let destroyed = false;
  let queued = false;

  const isOpen = () => !bar.hidden;

  const observer = new MutationObserver(() => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      if (!isOpen()) return;
      recompute();
      paint();
    });
  });

  function recompute(anchor = null) {
    const was = matches[current];
    const line = anchor ?? (was ? was.range.getBoundingClientRect().top : null);
    matches = query ? collectBoxRanges(root, new RegExp(escapeRe(query), caseSensitive ? "gu" : "giu"), skip) : [];
    current = was ? matches.findIndex((m) => m.nth === was.nth) : -1;
    if (current < 0 && matches.length) {
      const top = line ?? scroller.getBoundingClientRect().top;
      const idx = matches.findIndex((m) => m.range.getBoundingClientRect().bottom >= top - 1);
      current = idx >= 0 ? idx : 0;
    }
  }

  function paint() {
    CSS.highlights.set(ALL, new Highlight(...matches.map((m) => m.range)));
    const cur = matches[current];
    if (cur) {
      const hl = new Highlight(cur.range);
      hl.priority = 1;
      CSS.highlights.set(CURRENT, hl);
    } else CSS.highlights.delete(CURRENT);
    let text = "";
    if (query && cur) text = `${(current + 1).toLocaleString()} of ${matches.length.toLocaleString()}`;
    else if (query) text = "No matches";
    setText(countEl, text);
    caseBtn.setAttribute("aria-pressed", String(caseSensitive));
    prevBtn.disabled = !matches.length;
    nextBtn.disabled = !matches.length;
  }

  function show() {
    paint();
    const cur = matches[current];
    if (!cur) return;
    const r = cur.range.getBoundingClientRect();
    const box = scroller.getBoundingClientRect();
    if (r.top >= box.top + ROOM_TOP && r.bottom <= box.bottom - ROOM_BOTTOM) return;
    scroller.scrollTop += r.top - (box.top + Math.max(ROOM_TOP, box.height / 3));
  }

  function next() {
    if (!isOpen() || !matches.length) return;
    current = current < matches.length - 1 ? current + 1 : 0;
    show();
  }

  function prev() {
    if (!isOpen() || !matches.length) return;
    current = current > 0 ? current - 1 : matches.length - 1;
    show();
  }

  function toggleCase() {
    caseSensitive = !caseSensitive;
    typed();
  }

  function typed() {
    const was = matches[current];
    const line = was ? was.range.getBoundingClientRect().top : null;
    query = input.value;
    matches = [];
    current = -1;
    recompute(line);
    show();
  }

  function open() {
    if (destroyed) return;
    if (active && active !== api) active.close({ restore: false });
    active = api;
    const seed = selectionIn(root);
    if (seed && seed !== input.value) input.value = seed;
    if (!isOpen()) {
      const at = document.activeElement;
      returnTo = at && at !== document.body && !bar.contains(at) ? at : null;
      bar.hidden = false;
      observer.observe(root, { childList: true, subtree: true, characterData: true });
      if (input.value) typed();
      else paint();
      postNative({ type: "findInChat" });
      track("feature_used", { feature: "pane_find" });
    } else if (seed && seed !== query) {
      typed();
    }
    input.focus({ preventScroll: true });
    input.select();
  }

  function close({ restore = true } = {}) {
    if (!isOpen()) return;
    bar.hidden = true;
    observer.disconnect();
    matches = [];
    current = -1;
    CSS.highlights.delete(ALL);
    CSS.highlights.delete(CURRENT);
    if (active === api) active = null;
    const back = returnTo;
    returnTo = null;
    if (restore && back?.isConnected) back.focus({ preventScroll: true });
    else if (bar.contains(document.activeElement)) input.blur();
  }

  input.addEventListener("input", typed);
  input.addEventListener("keydown", (e) => {
    if (e.isComposing) return;
    if (isCaseKey(e)) {
      e.preventDefault();
      toggleCase();
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (e.shiftKey) prev();
      else next();
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  });
  bar.addEventListener("mousedown", (e) => { if (e.target.closest("button")) e.preventDefault(); });
  bar.addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    if (b.dataset.act === "close") close();
    else if (b.dataset.act === "case") toggleCase();
    else if (b.dataset.step === "prev") prev();
    else next();
  });
  if (coarse) input.setAttribute("inputmode", "search");

  const api = {
    open,
    close,
    next,
    prev,
    stepForward: next,
    stepBackward: prev,
    destroy() {
      close({ restore: false });
      destroyed = true;
      bar.remove();
    },
  };
  return api;
}
