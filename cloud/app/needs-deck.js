// Rapid Triage Deck: keyboard-driven flashcard triage across every blocked
// agent in every project. Opens from the live sidebar/header pill or Alt+N
// (Cmd/Ctrl+Shift+U), lets you approve permissions, answer questions, approve
// plans, or jump to diffs/chat in place, and slides to the next blocked agent.
import {
  h, icon, toolIcon, setText, renderMarkdown, renderMarkdownExcerpt, renderQuestion,
  loadMarkdown, markdownReady,
} from "/app/render.js";
import { triggerHaptic } from "/app/feel.js";
import { app, api, coarse, rel, toast, track } from "/app/core.js";
import { openDiffPanel } from "/app/diff-panel.js";
import { agentModelLabel } from "/app/model-picker.js";
import { answeredAsks } from "./agent-status.js";
import { classifyFleet, outcomeLabel } from "./all-agents-state.js";
import { harnessLogo } from "/app/harness-logos.js";

const MAC = /Mac|iPhone|iPad|iPod/.test(navigator.platform);

export function permissionReview(workspace, run, ask) {
  const el = h(`<div><button type="button" class="btn small" title="Send this command and task title to Claude Haiku for an assessment. You still decide.">Review with Claude</button><div class="ask-desc" role="status" hidden></div></div>`);
  const button = el.querySelector("button");
  const result = el.querySelector("[role=status]");
  button.addEventListener("click", async (event) => {
    event.stopPropagation();
    button.disabled = true;
    result.hidden = false;
    setText(result, "Reviewing the command…");
    try {
      const { assessment } = await api("/api/app/review-permission", {
        method: "POST", body: { workspace, run, ask: ask.id },
      });
      button.remove();
      setText(result, "Claude’s assessment · " + assessment);
    } catch (error) {
      setText(result, error.message);
      button.disabled = false;
    }
  });
  return el;
}

function paintAdvice(card, agent) {
  const el = card.querySelector("[data-outcome-advice]");
  if (!el) return;
  const label = outcomeLabel(agent);
  el.hidden = !label;
  setText(el, label);
}

function resolveCtx(ctx) {
  return {
    getState: () => (ctx?.store || app.store)?.state || null,
    navigate: (...args) => (ctx?.navigate || app.navigate)?.(...args),
    refresh: () => app.refreshState?.(),
  };
}

function findAgentInState(state, ws, run) {
  const p = state?.projects?.find((proj) => proj.workspaceId === ws);
  return p?.agents?.find((ag) => ag.id === run) || null;
}

function agentChatPath(ws, run) {
  return `/app/p/${encodeURIComponent(ws)}/a/${encodeURIComponent(run)}`;
}

/* ---------- Live Triage Pill (Sidebar & Mobile Header) ---------- */

const livePills = new Set();
let watchTimer = 0;
let lastObservedState = null;

function ensureWatcher() {
  if (watchTimer) return;
  watchTimer = setInterval(() => {
    for (const entry of [...livePills]) {
      if (!entry.alive) livePills.delete(entry);
    }
    if (!livePills.size && !deckState.open) {
      clearInterval(watchTimer);
      watchTimer = 0;
      return;
    }
    const cur = app.store?.state || null;
    if (cur !== lastObservedState) {
      lastObservedState = cur;
      syncTriagePills();
      if (deckState.open && !deckState.busy && !deckState.celebrating) deckState.syncFromState?.();
    }
  }, 500);
}

/** Repaint all mounted triage pills immediately. */
export function syncTriagePills(explicitState) {
  for (const entry of [...livePills]) {
    if (!entry.alive) { livePills.delete(entry); continue; }
    entry.paint(explicitState);
  }
}

/**
 * Compact live pill for the desktop sidebar or mobile header.
 * Requests take priority. When only reviews remain, show a quiet shortcut.
 * Returns the `<button>` directly (with `.el`, `.update`, `.paint`, `.destroy` attached).
 */
export function triagePill({ store, navigate, variant = "" } = {}) {
  const kbdText = MAC ? "⌥N" : "Alt+N";
  const btn = h(`<button type="button" class="nd-pill${variant ? ` ${variant}` : ""}" hidden aria-haspopup="dialog">
    <span class="nd-pill-dot s-needs" aria-hidden="true"><span class="dot live"></span></span>
    <span class="nd-pill-label"><span class="nd-pill-name"></span> <b class="nd-pill-count">0</b></span>
    <span class="nd-pill-review" hidden></span>
    <kbd class="nd-pill-kbd" aria-hidden="true"></kbd>
  </button>`);
  const countEl = btn.querySelector(".nd-pill-count");
  const reviewEl = btn.querySelector(".nd-pill-review");
  const nameEl = btn.querySelector(".nd-pill-name");
  const kbdEl = btn.querySelector(".nd-pill-kbd");
  setText(kbdEl, kbdText);
  if (coarse) kbdEl.hidden = true;

  let prevCount = -1;
  const paint = (explicitState) => {
    const st = explicitState !== undefined ? explicitState : (store || app.store)?.state;
    const { needs, review } = classifyFleet(st);
    const count = needs.length || review.length;
    btn.hidden = count === 0;
    if (count > 0) {
      btn.classList.toggle("for-review", !needs.length);
      btn.querySelector(".dot").classList.toggle("live", !!needs.length);
      setText(nameEl, needs.length ? "Needs you" : "Review");
      reviewEl.hidden = !needs.length || !review.length;
      setText(reviewEl, `Review ${review.length}`);
      if (needs.length && prevCount !== -1 && prevCount < count) {
        countEl.classList.remove("bump");
        void countEl.offsetWidth;
        countEl.classList.add("bump");
      }
      setText(countEl, String(count));
      const label = `${needs.length} ${needs.length === 1 ? "agent needs" : "agents need"} you, ${review.length} for review. Open triage across all projects (${kbdText})`;
      btn.setAttribute("aria-label", label);
      btn.title = label;
    }
    prevCount = needs.length;
  };

  btn.addEventListener("click", (e) => {
    e.preventDefault();
    openNeedsDeck({ store, navigate });
  });

  const entry = { el: btn, paint, alive: true };
  livePills.add(entry);
  ensureWatcher();
  paint();

  btn.el = btn;
  btn.update = paint;
  btn.paint = paint;
  btn.destroy = () => {
    entry.alive = false;
    livePills.delete(entry);
  };
  return btn;
}

/* ---------- Global Shortcuts ---------- */

let shortcutsBound = false;
let shortcutCtx = null;

function isTriageShortcut(e) {
  if (e.repeat || e.isComposing) return false;
  // Alt+KeyN (uses e.code because Option+N on macOS produces a dead-key tilde).
  if (e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey && e.code === "KeyN") return true;
  // Cmd/Ctrl+Shift+KeyU
  if (!e.altKey && e.shiftKey && e.code === "KeyU") {
    return MAC ? (e.metaKey && !e.ctrlKey) : (e.ctrlKey && !e.metaKey);
  }
  return false;
}

/** Bind Alt+N and Cmd/Ctrl+Shift+U globally to toggle the Rapid Triage Deck. */
export function bindNeedsDeckShortcuts({ store, navigate } = {}) {
  shortcutCtx = { store, navigate };
  if (shortcutsBound) return;
  shortcutsBound = true;
  document.addEventListener("keydown", (e) => {
    if (!isTriageShortcut(e)) return;
    if (needsDeckOpen()) {
      e.preventDefault();
      closeNeedsDeck();
      return;
    }
    if (document.querySelector("dialog[open]")) return;
    e.preventDefault();
    openNeedsDeck(shortcutCtx || {});
  }, { capture: true });
}

/* ---------- Rapid Triage Deck Modal ---------- */

const deckState = {
  open: false,
  dlg: null,
  busy: false,
  celebrating: false,
  closeTimer: 0,
  syncFromState: null,
};

export function needsDeckOpen() {
  return Boolean(deckState.open && deckState.dlg?.isConnected);
}

export function closeNeedsDeck() {
  clearTimeout(deckState.closeTimer);
  deckState.closeTimer = 0;
  deckState.open = false;
  deckState.busy = false;
  deckState.celebrating = false;
  deckState.syncFromState = null;
  const dlg = deckState.dlg;
  deckState.dlg = null;
  if (dlg?.isConnected) {
    try { dlg.close(); } catch { /* already closed */ }
    dlg.remove();
  }
}

function formatPermissionPreview(ask) {
  const input = ask?.input && typeof ask.input === "object" ? ask.input : {};
  const tool = String(ask?.tool || "Tool");
  if (tool === "Bash" && typeof input.command === "string") {
    return {
      caption: typeof input.description === "string" ? input.description : "",
      code: input.command,
      diff: null,
    };
  }
  if ((tool === "Edit" || tool === "MultiEdit") && typeof input.file_path === "string") {
    const edits = Array.isArray(input.edits)
      ? input.edits
      : [{ old_string: input.old_string, new_string: input.new_string }];
    const lines = [];
    let extra = 0;
    for (const ed of edits) {
      for (const [sign, raw] of [["-", ed?.old_string], ["+", ed?.new_string]]) {
        if (raw == null) continue;
        for (const ln of String(raw).split("\n")) {
          if (lines.length >= 16) { extra += 1; continue; }
          lines.push({ sign, text: `${sign} ${ln}` });
        }
      }
    }
    return {
      caption: input.file_path,
      code: "",
      diff: { lines, extra },
    };
  }
  if (typeof input.command === "string" && input.command) {
    return { caption: typeof input.description === "string" ? input.description : "", code: input.command, diff: null };
  }
  if (typeof input.file_path === "string" && input.file_path) {
    const snippet = typeof input.content === "string"
      ? input.content.split("\n").slice(0, 12).join("\n")
      : "";
    return { caption: input.file_path, code: snippet || input.file_path, diff: null };
  }
  if (typeof input.path === "string" && input.path) {
    return { caption: "", code: input.path, diff: null };
  }
  let json = "";
  try { json = JSON.stringify(input, null, 2); } catch { json = String(input); }
  return { caption: "", code: json.length > 1800 ? `${json.slice(0, 1800)}\n...` : json, diff: null };
}

export function openNeedsDeck({ store, navigate, queue } = {}) {
  if (needsDeckOpen()) return;
  loadMarkdown();
  const ctx = resolveCtx({ store, navigate });
  ensureWatcher();

  const dlg = h(`<dialog class="nd-dlg" aria-label="Triage across all projects">
    <div class="nd-shell">
      <div class="nd-stack-bg s2" aria-hidden="true"></div>
      <div class="nd-stack-bg s1" aria-hidden="true"></div>
      <div class="nd-card">
        <header class="nd-head">
          <div class="nd-queues" role="group" aria-label="All projects">
            <button type="button" data-queue="needs">Needs you <b></b></button>
            <button type="button" data-queue="review">Review <b></b></button>
          </div>
          <span class="nd-counter" aria-live="polite"></span>
          <div class="nd-step-group">
            <button type="button" class="icon-btn nd-prev" aria-label="Previous request" title="Previous ([)">${icon("back")}</button>
            <button type="button" class="icon-btn nd-next" aria-label="Next request" title="Next (])">${icon("chevron")}</button>
          </div>
          <button type="button" class="icon-btn nd-close" aria-label="Close" title="Close (Esc)">${icon("x")}</button>
        </header>
        <div class="nd-stage"></div>
        <footer class="nd-foot" aria-hidden="true"></footer>
      </div>
    </div>
  </dialog>`);

  const shellEl = dlg.querySelector(".nd-shell");
  const counterEl = dlg.querySelector(".nd-counter");
  const stepGroup = dlg.querySelector(".nd-step-group");
  const prevBtn = dlg.querySelector(".nd-prev");
  const nextBtn = dlg.querySelector(".nd-next");
  const closeBtn = dlg.querySelector(".nd-close");
  const stageEl = dlg.querySelector(".nd-stage");
  const footEl = dlg.querySelector(".nd-foot");

  const queueButtons = dlg.querySelectorAll("[data-queue]");
  const drafts = new Map();
  let fleet = classifyFleet(ctx.getState());
  let lane = queue || (fleet.needs.length || !fleet.review.length ? "needs" : "review");
  let items = fleet[lane];
  let index = 0;
  let activeKey = items[0]?.key || "";
  let activeAskSig = "";
  let selectedOpt = -1;
  let reviseOpen = false;
  let errorMsg = "";

  deckState.open = true;
  deckState.dlg = dlg;
  deckState.busy = false;
  deckState.celebrating = false;

  const currentItem = () => items[index] || null;

  function paintQueues() {
    for (const button of queueButtons) {
      const name = button.dataset.queue;
      button.setAttribute("aria-pressed", String(name === lane));
      setText(button.querySelector("b"), String(fleet[name].length));
    }
  }

  function switchQueue(name) {
    if (deckState.busy || deckState.celebrating || lane === name) return;
    lane = name;
    items = fleet[lane];
    index = 0;
    activeKey = items[0]?.key || "";
    selectedOpt = -1;
    reviseOpen = false;
    errorMsg = "";
    renderCard();
  }
  for (const button of queueButtons) {
    button.addEventListener("click", () => switchQueue(button.dataset.queue));
  }

  const setBusy = (on) => {
    deckState.busy = on;
    dlg.classList.toggle("is-busy", on);
    for (const ctrl of stageEl.querySelectorAll("button, input, textarea")) {
      ctrl.disabled = on;
    }
  };

  const jumpToChat = (item) => {
    if (!item) return;
    closeNeedsDeck();
    ctx.navigate(agentChatPath(item.ws, item.run));
  };

  const jumpToChanges = (item) => {
    if (!item) return;
    const stateSnap = ctx.getState();
    closeNeedsDeck();
    ctx.navigate(agentChatPath(item.ws, item.run));
    setTimeout(() => {
      void openDiffPanel({
        ws: item.ws,
        run: item.run,
        findAgent: (w, r) => findAgentInState(ctx.getState() || stateSnap, w, r),
      });
    }, 0);
  };

  const step = (delta) => {
    if (deckState.busy || deckState.celebrating || items.length <= 1) return;
    index = (index + delta + items.length) % items.length;
    activeKey = items[index].key;
    selectedOpt = -1;
    reviseOpen = false;
    errorMsg = "";
    renderCard(delta >= 0 ? "next" : "prev");
  };

  const celebrateDone = () => {
    paintQueues();
    if (fleet.needs.length || fleet.review.length) {
      activeKey = "";
      activeAskSig = "";
      index = 0;
      setBusy(false);
      renderCard();
      return;
    }
    deckState.celebrating = true;
    shellEl.dataset.depth = "0";
    counterEl.hidden = true;
    stepGroup.hidden = true;
    footEl.hidden = true;
    stageEl.replaceChildren(h(`<div class="nd-zero nd-celebrate" role="status" aria-live="polite">
      <div class="nd-zero-ring">${icon("check")}</div>
      <h3>All caught up</h3>
      <p>Nothing needs your attention right now.</p>
    </div>`));
    clearTimeout(deckState.closeTimer);
    deckState.closeTimer = setTimeout(() => {
      if (deckState.open && deckState.dlg === dlg) closeNeedsDeck();
    }, 650);
  };

  const submitAnswer = async (item, ask, answerPayload, toastLabel = "") => {
    if (!item || !ask || deckState.busy) return;
    errorMsg = "";
    setBusy(true);
    try {
      await api("/api/app/answer", {
        method: "POST",
        body: { workspace: item.ws, run: item.run, ask: ask.id, answer: answerPayload },
      });
      answeredAsks.add(ask.id);
      triggerHaptic();
      syncTriagePills();
      void ctx.refresh();
      if (toastLabel) toast(toastLabel);

      if (deckState.dlg !== dlg) return;
      drafts.delete(ask.id);
      fleet = classifyFleet(ctx.getState());
      items = fleet[lane];
      if (!items.length) {
        celebrateDone();
        return;
      }
      if (index >= items.length) index = 0;
      activeKey = items[index].key;
      selectedOpt = -1;
      reviseOpen = false;
      deckState.busy = false;
      dlg.classList.remove("is-busy");
      renderCard("advance");
    } catch (err) {
      if (deckState.dlg !== dlg) return;
      setBusy(false);
      if (err?.status !== 401) {
        errorMsg = err?.message || "Could not submit answer";
        const errBox = stageEl.querySelector(".nd-err");
        if (errBox) {
          errBox.hidden = false;
          setText(errBox, errorMsg);
        } else toast(errorMsg, { error: true });
      }
    }
  };

  function singleQuestionInfo(ask) {
    if (ask?.kind !== "question") return null;
    const qs = Array.isArray(ask.input?.questions) ? ask.input.questions : [];
    if (qs.length !== 1) return null;
    const q = qs[0];
    if (!q || q.multiSelect) return null;
    const options = (Array.isArray(q.options) ? q.options : []).slice(0, 9);
    return { q, questionText: String(q.question || ""), header: String(q.header || ""), options };
  }

  function paintOptionSelection() {
    const btns = [...stageEl.querySelectorAll(".nd-opt-btn")];
    btns.forEach((b, idx) => {
      const on = idx === selectedOpt;
      b.classList.toggle("is-selected", on);
      b.setAttribute("aria-selected", String(on));
      if (on) b.scrollIntoView({ block: "nearest" });
    });
  }

  function renderFooterHints(item) {
    if (coarse || !item) {
      footEl.hidden = true;
      return;
    }
    footEl.hidden = false;
    const parts = [];
    const ask = item.ask;
    const sq = singleQuestionInfo(ask);
    if (ask && ask.kind === "permission") {
      parts.push(`<span><kbd>1</kbd> Approve</span>`);
      const canAlways = Boolean(ask.allowAlways || (Array.isArray(ask.suggestions) && ask.suggestions.length > 0));
      if (canAlways) parts.push(`<span><kbd>2</kbd> Always</span>`);
      parts.push(`<span><kbd>3</kbd> Deny</span>`);
    } else if (sq && sq.options.length) {
      parts.push(`<span><kbd>1-${sq.options.length}</kbd> or <kbd>↑↓</kbd> Pick</span>`);
    } else if (ask?.kind === "plan") {
      parts.push(`<span><kbd>1</kbd> Approve</span>`, `<span><kbd>2</kbd> Revise</span>`);
    } else if (item.reason.changes) {
      parts.push(`<span><kbd>D</kbd> Changes</span>`);
    }
    if (items.length > 1) parts.push(`<span><kbd>[</kbd><kbd>]</kbd> Step</span>`);
    parts.push(`<span><kbd>O</kbd> Chat</span>`, `<span><kbd>Esc</kbd> Close</span>`);
    footEl.innerHTML = parts.join("");
  }

  function renderCard(motion = "") {
    paintQueues();
    if (!items.length) {
      shellEl.dataset.depth = "0";
      counterEl.hidden = true;
      stepGroup.hidden = true;
      footEl.hidden = true;
      stageEl.replaceChildren(h(`<div class="nd-zero">
        <div class="nd-zero-ring">${icon("check")}</div>
        <h3>${lane === "needs" ? "No agents need you right now" : "No changes waiting for review"}</h3>
        <button type="button" class="btn nd-zero-btn"></button>
      </div>`));
      const other = lane === "needs" ? "review" : "needs";
      const next = stageEl.querySelector(".nd-zero-btn");
      const count = fleet[other].length;
      setText(next, !count ? "Done" : other === "review" ? `View review queue (${count})` : `View requests (${count})`);
      next.addEventListener("click", count ? () => switchQueue(other) : closeNeedsDeck);
      return;
    }

    const item = items[index];
    const { p, a, ask, reason } = item;
    activeAskSig = `${item.key}|${ask?.id || ""}|${reason.kind}`;
    shellEl.dataset.depth = items.length >= 3 ? "2" : items.length === 2 ? "1" : "0";
    counterEl.hidden = false;
    setText(counterEl, `${index + 1} of ${items.length}`);
    stepGroup.hidden = items.length <= 1;

    const cardBody = h(`<article class="nd-body${motion ? ` anim-${motion}` : ""}">
      <div class="nd-meta">
        <span class="nd-proj"><span class="nd-proj-dot"></span><span class="nd-proj-name"></span></span>
        <span class="nd-model"><span class="nd-model-logo"></span><span class="nd-model-txt"></span></span>
        <span class="nd-time"></span>
        <span class="pill nd-reason ${reason.cls}"><span class="dot"></span><span class="nd-reason-txt"></span></span>
      </div>
      <h3 class="nd-title"></h3>
      <div class="ask-desc" data-outcome-advice hidden></div>
      <div class="nd-content"></div>
      <div class="nd-err" role="alert" hidden></div>
      <div class="nd-actions"></div>
    </article>`);

    const projBadge = cardBody.querySelector(".nd-proj");
    if (p.color) projBadge.dataset.color = p.color;
    setText(cardBody.querySelector(".nd-proj-name"), p.name || p.repo || "Project");

    const logo = harnessLogo(a.backend);
    const logoSlot = cardBody.querySelector(".nd-model-logo");
    if (logo) logoSlot.innerHTML = logo;
    else logoSlot.hidden = true;
    const modelText = agentModelLabel(a) || a.modelName || a.backend || "";
    const modelWrap = cardBody.querySelector(".nd-model");
    if (modelText) setText(cardBody.querySelector(".nd-model-txt"), logo && a.modelName ? a.modelName : modelText);
    else modelWrap.hidden = true;

    const ago = rel(a.updatedAt);
    setText(cardBody.querySelector(".nd-time"), ago ? (ago === "now" ? "just now" : ago) : "");
    setText(cardBody.querySelector(".nd-reason-txt"), reason.label);
    if (reason.detail) cardBody.querySelector(".nd-reason").title = reason.detail;

    setText(cardBody.querySelector(".nd-title"), a.title || a.task || "Untitled agent");

    paintAdvice(cardBody, a);
    const contentEl = cardBody.querySelector(".nd-content");
    const actionsEl = cardBody.querySelector(".nd-actions");
    const errEl = cardBody.querySelector(".nd-err");
    if (errorMsg) {
      errEl.hidden = false;
      setText(errEl, errorMsg);
    }

    const makeKeyBtn = (keyHint, label, cls, onClick) => {
      const b = h(`<button type="button" class="btn small nd-act ${cls}"></button>`);
      if (!coarse && keyHint) {
        const k = h(`<kbd class="nd-kbd"></kbd>`);
        setText(k, keyHint);
        b.appendChild(k);
      }
      const sp = document.createElement("span");
      setText(sp, label);
      b.appendChild(sp);
      b.addEventListener("click", onClick);
      return b;
    };

    const sq = singleQuestionInfo(ask);

    if (ask && ask.kind === "permission") {
      const tool = ask.tool || "Tool";
      const promptBox = h(`<div class="nd-ask-box">
        <div class="nd-ask-head">${icon(toolIcon(tool))}<strong></strong></div>
      </div>`);
      setText(promptBox.querySelector("strong"), `Allow ${tool}?`);
      const prev = formatPermissionPreview(ask);
      if (prev.caption) {
        const cap = h(`<div class="nd-ask-cap"></div>`);
        setText(cap, prev.caption);
        promptBox.appendChild(cap);
      }
      if (prev.diff?.lines?.length) {
        const pre = h(`<pre class="nd-pre nd-diff"></pre>`);
        for (const ln of prev.diff.lines) {
          const span = document.createElement("span");
          span.className = ln.sign === "-" ? "del" : "add";
          span.textContent = `${ln.text}\n`;
          pre.appendChild(span);
        }
        promptBox.appendChild(pre);
        if (prev.diff.extra > 0) {
          const more = h(`<div class="nd-ask-more"></div>`);
          setText(more, `+${prev.diff.extra} more lines`);
          promptBox.appendChild(more);
        }
      } else if (prev.code) {
        const pre = h(`<pre class="nd-pre"></pre>`);
        setText(pre, prev.code);
        promptBox.appendChild(pre);
      }
      if (ask.canReview) promptBox.appendChild(permissionReview(item.ws, item.run, ask));
      contentEl.appendChild(promptBox);

      const canAlways = Boolean(ask.allowAlways || (Array.isArray(ask.suggestions) && ask.suggestions.length > 0));
      actionsEl.appendChild(makeKeyBtn("1", "Approve", "accent", () => {
        void submitAnswer(item, ask, { behavior: "allow", approve: true }, `Approved ${tool}`);
      }));
      if (canAlways) {
        actionsEl.appendChild(makeKeyBtn("2", "Always allow", "", () => {
          void submitAnswer(item, ask, { behavior: "allow", always: true, approve: true }, `Always allowed ${tool}`);
        }));
      }
      actionsEl.appendChild(makeKeyBtn("3", "Deny", "danger", () => {
        void submitAnswer(item, ask, { behavior: "deny", approve: false }, `Denied ${tool}`);
      }));
      actionsEl.appendChild(makeKeyBtn("O", "Open chat", "nd-act-ghost", () => jumpToChat(item)));
    } else if (sq) {
      const qBox = h(`<div class="nd-ask-box">
        <div class="nd-q-header" hidden></div>
        <div class="nd-q-title" id="nd-question"></div>
      </div>`);
      if (sq.header) {
        const qh = qBox.querySelector(".nd-q-header");
        qh.hidden = false;
        setText(qh, sq.header);
      }
      renderQuestion(qBox.querySelector(".nd-q-title"), sq.questionText || "The agent has a question");
      if (typeof ask.input?.message === "string" && ask.input.message) {
        const msg = h(`<div class="nd-ask-cap"></div>`);
        setText(msg, ask.input.message);
        qBox.appendChild(msg);
      }

      if (sq.options.length > 0) {
        const list = h(`<div class="nd-opt-list" role="listbox"></div>`);
        list.setAttribute("aria-labelledby", "nd-question");
        sq.options.forEach((opt, i) => {
          const optBtn = h(`<button type="button" class="nd-opt-btn" role="option" aria-selected="false">
            <kbd class="nd-kbd">${i + 1}</kbd>
            <span class="nd-opt-copy"><b></b><small hidden></small></span>
          </button>`);
          setText(optBtn.querySelector("b"), opt.label || `Option ${i + 1}`);
          if (opt.description) {
            const sm = optBtn.querySelector("small");
            sm.hidden = false;
            setText(sm, opt.description);
          }
          optBtn.addEventListener("pointerenter", () => {
            selectedOpt = i;
            paintOptionSelection();
          });
          optBtn.addEventListener("click", () => {
            void submitAnswer(item, ask, { answers: { [sq.questionText]: opt.label } }, "Answer sent");
          });
          list.appendChild(optBtn);
        });
        qBox.appendChild(list);
      } else {
        const form = h(`<form class="nd-inline-form">
          <input type="text" class="input nd-inline-input" aria-labelledby="nd-question" placeholder="Type your answer and press Enter" autocomplete="off">
          <button type="submit" class="btn small accent">Send</button>
        </form>`);
        const inp = form.querySelector("input");
        inp.value = drafts.get(ask.id) || "";
        inp.addEventListener("input", () => drafts.set(ask.id, inp.value));
        form.addEventListener("submit", (ev) => {
          ev.preventDefault();
          const val = inp.value.trim();
          if (!val) { inp.focus(); return; }
          void submitAnswer(item, ask, { answers: { [sq.questionText]: val } }, "Answer sent");
        });
        qBox.appendChild(form);
      }
      contentEl.appendChild(qBox);
      actionsEl.appendChild(makeKeyBtn("O", "Open chat", "nd-act-ghost", () => jumpToChat(item)));
    } else if (ask && ask.kind === "plan") {
      const planText = String(ask.input?.plan || "Plan ready for your review.");
      const planBox = h(`<div class="nd-ask-box">
        <div class="nd-ask-head">${icon("task")}<strong>Plan ready for review</strong></div>
        <div class="nd-plan-md md"></div>
      </div>`);
      const mdEl = planBox.querySelector(".nd-plan-md");
      renderMarkdown(mdEl, planText);
      if (!markdownReady()) {
        loadMarkdown().then(() => {
          if (mdEl.isConnected && markdownReady()) renderMarkdown(mdEl, planText);
        });
      }
      const revBox = h(`<div class="nd-revise" hidden>
        <textarea class="nd-revise-ta" rows="2" placeholder="What should change in the plan?"></textarea>
        <div class="nd-revise-btns">
          <button type="button" class="btn small" data-rev="cancel">Cancel</button>
          <button type="button" class="btn small primary" data-rev="send">Send revision</button>
        </div>
      </div>`);
      const revTa = revBox.querySelector("textarea");
      revTa.value = drafts.get(ask.id) || "";
      revTa.addEventListener("input", () => drafts.set(ask.id, revTa.value));
      const openRevise = () => {
        reviseOpen = true;
        revBox.hidden = false;
        actionsEl.hidden = true;
        revTa.focus();
      };
      const closeRevise = () => {
        reviseOpen = false;
        revBox.hidden = true;
        actionsEl.hidden = false;
      };
      revBox.querySelector('[data-rev="cancel"]').addEventListener("click", closeRevise);
      revBox.querySelector('[data-rev="send"]').addEventListener("click", () => {
        const msg = revTa.value.trim();
        if (!msg) { revTa.focus(); return; }
        void submitAnswer(item, ask, { approve: false, message: msg }, "Revision sent");
      });
      revTa.addEventListener("keydown", (ev) => {
        if (ev.isComposing) return;
        if (ev.key === "Escape") { ev.preventDefault(); ev.stopPropagation(); closeRevise(); }
        else if (ev.key === "Enter" && (ev.metaKey || ev.ctrlKey)) {
          ev.preventDefault();
          const msg = revTa.value.trim();
          if (msg) void submitAnswer(item, ask, { approve: false, message: msg }, "Revision sent");
        }
      });
      planBox.appendChild(revBox);
      contentEl.appendChild(planBox);

      actionsEl.appendChild(makeKeyBtn("1", "Approve plan", "accent", () => {
        void submitAnswer(item, ask, { approve: true }, "Plan approved");
      }));
      actionsEl.appendChild(makeKeyBtn("2", "Revise", "", openRevise));
      actionsEl.appendChild(makeKeyBtn("O", "Open chat", "nd-act-ghost", () => jumpToChat(item)));
    } else if (ask && ask.kind === "question") {
      // Multi-question prompt: preview all questions cleanly and offer Open chat.
      const qs = Array.isArray(ask.input?.questions) ? ask.input.questions : [];
      const qBox = h(`<div class="nd-ask-box"><div class="nd-ask-head">${icon("inbox")}<strong>${qs.length} questions waiting</strong></div></div>`);
      for (const q of qs.slice(0, 4)) {
        const row = h(`<div class="nd-ask-cap"></div>`);
        setText(row, q?.question || "");
        qBox.appendChild(row);
      }
      contentEl.appendChild(qBox);
      actionsEl.appendChild(makeKeyBtn("Enter", "Answer in chat", "accent", () => jumpToChat(item)));
    } else {
      // Review, conflict, quota, turn failed, interrupted, or waiting on input.
      const summaryText = reason.detail || (a.lastMessage || a.summary || a.task || "").trim();
      if (summaryText) {
        const excerpt = h(`<div class="nd-excerpt"></div>`);
        if (reason.detail) setText(excerpt, reason.detail);
        else renderMarkdownExcerpt(excerpt, summaryText);
        contentEl.appendChild(excerpt);
      }
      if (reason.changes) {
        actionsEl.appendChild(makeKeyBtn("D", "View changes", reason.review ? "accent" : "", () => jumpToChanges(item)));
        actionsEl.appendChild(makeKeyBtn("O", "Open chat", reason.review ? "" : "accent", () => jumpToChat(item)));
      } else {
        const action = reason.kind === "input" ? "Reply in chat" : reason.cls === "s-failed" ? "Inspect failure" : "Open chat";
        actionsEl.appendChild(makeKeyBtn("Enter", action, "accent", () => jumpToChat(item)));
      }
    }

    stageEl.replaceChildren(cardBody);
    paintOptionSelection();
    renderFooterHints(item);
  }

  deckState.syncFromState = () => {
    fleet = classifyFleet(ctx.getState());
    paintQueues();
    const next = fleet[lane];
    if (!next.length && items.length > 0) {
      items = [];
      celebrateDone();
      return;
    }
    items = next;
    if (!items.length) {
      renderCard();
      return;
    }
    const keptIdx = items.findIndex((x) => x.key === activeKey);
    index = keptIdx >= 0 ? keptIdx : Math.min(index, items.length - 1);
    activeKey = items[index].key;
    const item = items[index];
    const nextSig = `${item.key}|${item.ask?.id || ""}|${item.reason.kind}`;
    counterEl.hidden = false;
    setText(counterEl, `${index + 1} of ${items.length}`);
    stepGroup.hidden = items.length <= 1;
    shellEl.dataset.depth = items.length >= 3 ? "2" : items.length === 2 ? "1" : "0";
    if (nextSig === activeAskSig) {
      paintAdvice(stageEl, item.a);
    } else {
      reviseOpen = false;
      selectedOpt = -1;
      errorMsg = "";
      renderCard();
    }
  };

  prevBtn.addEventListener("click", () => step(-1));
  nextBtn.addEventListener("click", () => step(1));
  closeBtn.addEventListener("click", closeNeedsDeck);
  dlg.addEventListener("click", (e) => { if (e.target === dlg) closeNeedsDeck(); });
  dlg.addEventListener("cancel", (e) => { e.preventDefault(); closeNeedsDeck(); });

  dlg.addEventListener("keydown", (e) => {
    if (e.isComposing || deckState.busy || deckState.celebrating) return;
    const inField = Boolean(e.target?.closest?.("input, textarea, select, [contenteditable]"));

    if (e.key === "Escape") {
      e.preventDefault();
      closeNeedsDeck();
      return;
    }

    if (inField || e.target?.closest?.("a[href]")) return;

    if (e.key === "[" && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      step(-1);
      return;
    }
    if (e.key === "]" && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      step(1);
      return;
    }
    // Tab moves between controls, including the two queues. Brackets step cards.
    if (e.key === "Enter" && e.target?.closest?.("button")) return;

    const item = currentItem();
    if (!item || e.metaKey || e.ctrlKey || e.altKey) return;
    const { ask, reason } = item;
    const sq = singleQuestionInfo(ask);

    if (ask && ask.kind === "permission") {
      const canAlways = Boolean(ask.allowAlways || (Array.isArray(ask.suggestions) && ask.suggestions.length > 0));
      if (e.key === "1") {
        e.preventDefault();
        void submitAnswer(item, ask, { behavior: "allow", approve: true }, `Approved ${ask.tool || "tool"}`);
        return;
      }
      if (e.key === "2" && canAlways) {
        e.preventDefault();
        void submitAnswer(item, ask, { behavior: "allow", always: true, approve: true }, `Always allowed ${ask.tool || "tool"}`);
        return;
      }
      if (e.key === "3") {
        e.preventDefault();
        void submitAnswer(item, ask, { behavior: "deny", approve: false }, `Denied ${ask.tool || "tool"}`);
        return;
      }
    } else if (sq && sq.options.length > 0) {
      if (e.key >= "1" && e.key <= "9") {
        const idx = Number(e.key) - 1;
        if (idx < sq.options.length) {
          e.preventDefault();
          selectedOpt = idx;
          paintOptionSelection();
          void submitAnswer(item, ask, { answers: { [sq.questionText]: sq.options[idx].label } }, "Answer sent");
          return;
        }
      }
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        if (selectedOpt < 0) selectedOpt = e.key === "ArrowDown" ? 0 : sq.options.length - 1;
        else selectedOpt = (selectedOpt + (e.key === "ArrowDown" ? 1 : -1) + sq.options.length) % sq.options.length;
        paintOptionSelection();
        return;
      }
      if (e.key === "Enter" && selectedOpt >= 0 && selectedOpt < sq.options.length) {
        e.preventDefault();
        void submitAnswer(item, ask, { answers: { [sq.questionText]: sq.options[selectedOpt].label } }, "Answer sent");
        return;
      }
    } else if (ask && ask.kind === "plan" && !reviseOpen) {
      if (e.key === "1") {
        e.preventDefault();
        void submitAnswer(item, ask, { approve: true }, "Plan approved");
        return;
      }
      if (e.key === "2") {
        e.preventDefault();
        stageEl.querySelector(".nd-actions button:nth-child(2)")?.click();
        return;
      }
    }

    if ((e.key === "d" || e.key === "D") && reason.changes) {
      e.preventDefault();
      jumpToChanges(item);
      return;
    }
    if (e.key === "o" || e.key === "O") {
      e.preventDefault();
      jumpToChat(item);
      return;
    }
    if (e.key === "Enter" && !e.target?.closest?.("button")) {
      e.preventDefault();
      jumpToChat(item);
    }
  });

  renderCard();
  document.body.appendChild(dlg);
  dlg.showModal();
  // Focus the dialog surface itself rather than an inner button so Enter or 1..9
  // act predictably without accidentally clicking Close.
  dlg.tabIndex = -1;
  dlg.focus({ preventScroll: true });
  track("feature_used", { feature: "needs_deck", count: items.length });
}
