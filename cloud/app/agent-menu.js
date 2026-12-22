// Rename, pin, branch, open beside and close an agent from its row. Desktop
// rows get a menu on right click, the context-menu key or Shift+F10; a
// sidebar title renames on double click, and the agent screen's title on a
// click. The dashboard saves a name the way its own rename does (native
// rename_agent_at), so every screen shows it. A pin keeps an agent from the
// cleanup that deletes agents nobody touched for a day. Close is the app's
// one delete (closeAgent here, after deleteAgent in app.js asks). Project
// rows and cards open their menu the same ways (rowMenu, projectMenu in app.js).
import { animateReorder, h, icon } from "/app/render.js";
import { app, api, openSheet, toast } from "/app/core.js";
import { hideClosed } from "/app/closing.js";

/** The longest name the dashboard keeps (native AGENT_TITLE_MAX_CHARS). */
export const TITLE_MAX = 200;
// How long a rename or pin made here waits for the polled state to agree.
const AGREE_MS = 60_000;

// A rename or pin made here wins over the polled state until the state says
// the same (the dashboard publishes it a moment later), so a row does not
// flick back to its old name in between.
const edits = new Map(); // `${ws}|${run}` -> { at, title?, pinned? }
const editKey = (ws, run) => `${ws}|${run}`;

function remember(ws, run, patch) {
  const k = editKey(ws, run);
  edits.set(k, { ...edits.get(k), ...patch, at: Date.now() });
}

function forget(ws, run, field) {
  const e = edits.get(editKey(ws, run));
  if (e) delete e[field];
}

// Agents closed here and not yet gone from the polled state (closing.js).
const closing = new Map(); // `${ws}|${run}` -> { title, answered }

/** Lay this viewer's unconfirmed renames, pins and closes over a fresh `/api/app/state`. */
export function applyAgentEdits(state) {
  const now = Date.now();
  for (const c of hideClosed(state, closing, now)) {
    toast(`"${c.title || "The agent"}" is still open: its dashboard did not close it`, { error: true });
  }
  for (const p of state?.projects || []) {
    for (const a of p.agents || []) {
      const k = editKey(p.workspaceId, a.id);
      const e = edits.get(k);
      if (!e) continue;
      if (now - e.at > AGREE_MS) { edits.delete(k); continue; }
      if ("title" in e) { if (a.title === e.title) delete e.title; else a.title = e.title; }
      if ("pinned" in e) { if (!!a.pinned === e.pinned) delete e.pinned; else a.pinned = e.pinned; }
      if (!("title" in e) && !("pinned" in e)) edits.delete(k);
    }
  }
}

export const cleanTitle = (text) => String(text || "").replace(/\s+/g, " ").trim();

/**
 * Rename an agent. It shows at once (`find()` returns the agent's current
 * row, `repaint` redraws) and goes back with a toast if the dashboard refuses.
 */
export async function renameAgent({ ws, run, find, title, repaint }) {
  const next = cleanTitle(title);
  const before = find()?.title || "";
  if (!next) {
    toast("A name can't be empty", { error: true });
    repaint();
    return false;
  }
  if (next === before) { repaint(); return true; }
  const set = (value) => { const a = find(); if (a) a.title = value; repaint(); };
  remember(ws, run, { title: next });
  set(next);
  try {
    await api("/api/app/agent-rename", { method: "POST", body: { workspace: ws, run, title: next } });
    return true;
  } catch (err) {
    forget(ws, run, "title");
    set(before);
    if (err.status !== 401) toast(`Couldn't rename it: ${err.message}`, { error: true });
    return false;
  }
}

/** Pin or unpin an agent, shown at once and undone with a toast on failure. */
export async function pinAgent({ ws, run, find, pinned, repaint }) {
  const set = (value) => {
    const a = find();
    if (a) a.pinned = value;
    const lists = [...document.querySelectorAll(`[data-pin-agents="${CSS.escape(ws)}"]`)]
      .map((list) => [list, ":scope > [data-key], :scope > .section > .list > [data-key]"]);
    animateReorder(lists, repaint);
  };
  remember(ws, run, { pinned });
  set(pinned);
  try {
    await api("/api/app/action", { method: "POST", body: { workspace: ws, run, action: pinned ? "pin" : "unpin" } });
    toast(pinned ? "Pinned. The day-old cleanup leaves it alone" : "Unpinned");
    return true;
  } catch (err) {
    forget(ws, run, "pinned");
    set(!pinned);
    if (err.status !== 401) toast(`Couldn't ${pinned ? "pin" : "unpin"} it: ${err.message}`, { error: true });
    return false;
  }
}

/**
 * Close (delete) an agent. Its row leaves every list now, the dashboard stops
 * it and removes its workspace in the background, and a refusal puts the row
 * back with the reason. `project()` returns the agent's current project.
 */
export async function closeAgent({ ws, run, title, project, repaint }) {
  const k = editKey(ws, run);
  closing.set(k, { title, answered: null });
  const list = project()?.agents;
  const at = list ? list.findIndex((a) => a.id === run) : -1;
  const row = at >= 0 ? list.splice(at, 1)[0] : null;
  repaint();
  try {
    const res = await api("/api/app/action", { method: "POST", body: { workspace: ws, run, action: "delete" } });
    closing.set(k, { title, answered: Date.now() });
    // A dashboard busy for longer than the home waits still has it queued.
    toast(res?.status === "queued" ? "Closing. Its dashboard is busy, so it goes in a moment" : "Agent closed");
    app.refreshState();
    return true;
  } catch (err) {
    closing.delete(k);
    const current = project()?.agents;
    if (row && current && !current.some((a) => a.id === run)) current.splice(Math.min(at, current.length), 0, row);
    repaint();
    if (err.status !== 401) toast(`Couldn't close "${title || "the agent"}": ${err.message}`, { error: true });
    app.refreshState();
    return false;
  }
}

// Wait for the branch request's own receipt when workspace setup outlasts
// the first response. Unrelated agents may start in the same project.
export async function requestAgentBranch({ ws, run, text, compact, launch, onQueued }) {
  const branch = await api("/api/app/agent-branch", {
    method: "POST",
    body: { workspace: ws, run, text, compact, ...launch },
  });
  if (branch.run) return branch.run;
  if (branch.status !== "queued" || !branch.requestId) throw new Error("Rudder did not return the new branch's run ID.");
  onQueued?.();

  const query = new URLSearchParams({ workspace: ws, run, pending: branch.requestId, limit: "1" });
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    const { receipts } = await api(`/api/app/transcript?${query}`);
    const receipt = receipts?.find(({ requestId }) => requestId === branch.requestId);
    if (receipt?.status === "failed") throw new Error(receipt.error);
    if (receipt?.status === "delivered") {
      if (!receipt.run) throw new Error("Rudder did not return the new branch's run ID.");
      return receipt.run;
    }
    await new Promise((next) => setTimeout(next, 700));
  }
  throw new Error("The branch did not report its run ID in time.");
}

/**
 * Branch an agent: a sheet for an optional first message, then the
 * dashboard starts a new agent with a copy of its conversation and files
 * (native branch.rs). The agent itself keeps running as it is. A
 * branch can compact the copied conversation first, so a source near its
 * context limit still takes a first message.
 */
export function branchAgent({
  ws,
  run,
  title,
  backend,
  initialText = "",
  onBranched = null,
  sheetTitle = "Branch agent",
  note = null,
  placeholder = "What should the branch try? Leave it empty to start it waiting for you.",
  submitLabel = "Branch",
  queuedToast = "Branching. The new agent shows up in a moment",
  doneToast = "Branched into a new agent",
  makeBot = null,
}) {
  const { dlg, body, close } = openSheet({ title: sheetTitle, className: "branch-sheet" });
  const form = h(`<form style="display:flex;flex-direction:column;gap:10px;min-height:0">
    <p class="create-note" style="text-align:left;margin:0 2px"></p>
    <div class="bs-bot" hidden><span class="bs-bot-l">Starts on</span></div>
    <textarea class="ask-other-text" rows="4" aria-label="First message" style="max-height:50vh"></textarea>
    <button type="button" class="card set-switch" role="switch" aria-checked="false" data-act="compact">
      <span class="ss-text"><span class="ss-name">Compact conversation</span><span class="ss-sub">Summarize the copy before your first message. The original stays unchanged.</span></span>
      <span class="ss-track" aria-hidden="true"><span class="ss-knob"></span></span>
    </button>
    <p class="repo-note err" role="alert" hidden style="padding:0 2px;margin:0"></p>
    <div class="d-actions"><button type="button" class="btn" data-act="cancel">Cancel</button><button type="submit" class="btn accent"></button></div>
  </form>`);
  const compactSwitch = form.querySelector('[data-act="compact"]');
  // A cross-harness handoff already starts from a summary. Do not race
  // its model switch with a second compaction on the copied session.
  const hint = compactSwitch.querySelector(".ss-sub");
  const defaultHint = hint.textContent;
  let compact = false;
  function paintCompact() {
    const chosen = bot?.choice();
    const handoff = !!chosen && chosen.backend !== backend;
    compactSwitch.disabled = sending || handoff;
    compactSwitch.setAttribute("aria-checked", String(handoff || compact));
    hint.textContent = handoff ? "Switching providers automatically starts this copy from a summary." : defaultHint;
  }
  let sending = false;
  const bot = makeBot?.(paintCompact) ?? null;
  paintCompact();
  if (bot) {
    const row = form.querySelector(".bs-bot");
    row.appendChild(bot.el);
    row.hidden = false;
  }
  compactSwitch.addEventListener("click", () => {
    compact = !compact;
    paintCompact();
  });
  form.querySelector(".create-note").textContent = note
    ?? `The new agent gets a copy of the conversation and files from “${title || "this agent"}”.`;
  const textarea = form.querySelector("textarea");
  textarea.placeholder = placeholder;
  form.querySelector('[type="submit"]').textContent = submitLabel;
  body.appendChild(form);
  if (initialText) {
    textarea.value = initialText;
    textarea.setSelectionRange(initialText.length, initialText.length);
  }
  const error = form.querySelector(".err");
  const send = form.querySelector('[type="submit"]');
  textarea.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      form.requestSubmit();
    }
  });
  form.querySelector('[data-act="cancel"]').addEventListener("click", close);
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (sending) return;
    sending = true;
    send.disabled = true;
    error.hidden = true;
    const text = textarea.value.trim();
    paintCompact();
    const chosen = bot?.choice();
    const handoff = chosen && chosen.backend !== backend ? chosen : null;
    const launch = chosen && !handoff
      ? { model: chosen.model, effort: chosen.effort ?? "auto", account: chosen.account }
      : undefined;
    const origin = location.pathname;
    // Let people keep working while the dashboard copies the conversation.
    // Keep the form itself so even a provider refusal preserves every choice.
    const pending = app.isDesktop() ? h('<div class="toast" role="status"></div>') : null;
    if (pending) {
      pending.textContent = onBranched ? "Starting side thread…" : "Branching agent…";
      document.getElementById("toasts").append(pending);
      close();
    }
    try {
      const branchedRun = await requestAgentBranch({
        ws, run, text: handoff ? "" : text, compact: !handoff && compact, launch,
        onQueued: () => {
          if (pending) pending.textContent = queuedToast;
          else { close(); toast(queuedToast); }
        },
      });
      close();
      toast(doneToast);
      onBranched?.(branchedRun, { text, handoff, origin });
      void app.refreshAfterLaunch();
    } catch (err) {
      if (!dlg.open && !pending) {
        if (err.status !== 401) toast(`Couldn't branch it: ${err.message}`, { error: true });
        return;
      }
      error.textContent = err.message || "Couldn't branch it";
      error.hidden = false;
      sending = false;
      paintCompact();
      send.disabled = false;
      if (pending && err.status !== 401) {
        const review = () => {
          document.body.append(dlg);
          dlg.showModal();
          textarea.focus();
        };
        if (origin === location.pathname && !document.querySelector("dialog[open]")) review();
        else toast(error.textContent, { error: true, action: { label: "Review", run: review } });
      }
    } finally {
      pending?.remove();
    }
  });
  textarea.focus();
}

/** Whether `node`'s text is being edited in place (paints must leave it alone). */
export const isRenaming = (node) => !!node?.querySelector(":scope > input.rename");

/**
 * Edit `node`'s text in place, the way Finder renames a file: the field holds
 * the text in its own place and type, as wide as what is typed, with all of
 * it selected. Enter or leaving the field saves, Esc puts the old text back.
 * `onSave(text)` gets what was typed; `onEnd(byKey)` runs either way, `byKey`
 * when Enter or Esc ended it (not a click elsewhere).
 */
export function editInPlace(node, { value, label, onSave, onEnd }) {
  if (isRenaming(node)) return;
  const input = h(`<input class="rename" type="text" spellcheck="false" autocomplete="off" enterkeyhint="done">`);
  input.maxLength = TITLE_MAX;
  input.value = value;
  input.setAttribute("aria-label", label);
  // The text again, unseen, in the title's type: its width is the field's.
  const measure = h(`<span class="rename-fit" aria-hidden="true"></span>`);
  const fit = () => {
    measure.textContent = input.value;
    input.style.width = `${measure.scrollWidth + 2}px`;
  };
  const before = node.textContent;
  node.replaceChildren(input, measure);
  fit();
  input.addEventListener("input", fit);
  let done = false;
  const finish = (save, byKey) => {
    if (done) return;
    done = true;
    const text = input.value;
    node.textContent = before;
    onEnd?.(byKey);
    if (save && cleanTitle(text) !== cleanTitle(value)) onSave(text);
  };
  input.addEventListener("keydown", (e) => {
    if (e.isComposing) return;
    if (e.key === "Enter") { e.preventDefault(); finish(true, true); }
    else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); finish(false, true); }
  });
  input.addEventListener("blur", () => finish(true, false));
  // The field sits in a link: a click in it must not open the agent.
  input.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); });
  input.addEventListener("dblclick", (e) => e.stopPropagation());
  input.focus({ preventScroll: true });
  input.select();
  // Selecting scrolls a long name to its end: show its start.
  input.scrollLeft = 0;
}

let openMenu = null;

/** Close the open agent menu, if any. */
export function closeAgentMenu() { openMenu?.(); }

/**
 * A menu at a point (`x`, `y`: a right click) or under a row (`anchor`: the
 * keyboard). `items` are `{ label, icon, run, danger, disabled }`, "divider",
 * or a row of colors `{ label, swatches: [{ value, label, checked }], pick }`:
 * picking one marks it and keeps the menu open, to see it and try another.
 * Up and Down move (a row of colors is one stop, at its checked one), Left
 * and Right move along a row, Esc or a click elsewhere closes, focus goes
 * back to `returnFocus`.
 */
export function showAgentMenu({ x, y, anchor, label, items, returnFocus }) {
  closeAgentMenu();
  const wrap = h(`<div class="agent-menu-wrap"><div class="scrim"></div><div class="menu agent-menu" role="menu"></div></div>`);
  const menu = wrap.querySelector(".menu");
  menu.setAttribute("aria-label", label);
  const close = (refocus = true) => {
    if (openMenu !== close) return;
    openMenu = null;
    wrap.remove();
    document.removeEventListener("keydown", onKey, true);
    removeEventListener("resize", onAway);
    removeEventListener("blur", onAway);
    if (refocus && returnFocus?.isConnected) returnFocus.focus();
  };
  const onAway = () => close(false);
  const stops = () => [...menu.querySelectorAll("button:not([disabled])")]
    .filter((b) => !b.closest(".m-swatches") || b.getAttribute("aria-checked") === "true");
  const onKey = (e) => {
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); return; }
    if (e.key === "Tab") { e.preventDefault(); close(); return; }
    const row = document.activeElement?.closest(".m-swatches");
    if (row && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
      e.preventDefault();
      const all = [...row.children];
      const next = all.indexOf(document.activeElement) + (e.key === "ArrowRight" ? 1 : -1);
      all[(next + all.length) % all.length].focus();
      return;
    }
    const list = stops();
    if (!list.length) return;
    const at = list.indexOf(row ? row.querySelector('[aria-checked="true"]') : document.activeElement);
    const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: list.length - 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    list[(to + list.length) % list.length].focus();
  };
  for (const item of items) {
    if (item === "divider") { menu.appendChild(h("<hr>")); continue; }
    if (item.swatches) {
      const row = h(`<div class="m-swatches" role="group"></div>`);
      row.setAttribute("aria-label", item.label);
      for (const sw of item.swatches) {
        const b = h(`<button type="button" role="menuitemradio"><span class="m-sw"></span></button>`);
        b.dataset.color = sw.value;
        b.setAttribute("aria-label", sw.label);
        b.title = sw.label;
        b.setAttribute("aria-checked", String(sw.checked));
        b.addEventListener("click", () => {
          for (const other of row.children) other.setAttribute("aria-checked", String(other === b));
          item.pick(sw.value);
        });
        row.appendChild(b);
      }
      menu.appendChild(row);
      continue;
    }
    const b = h(`<button type="button" role="menuitem">${icon(item.icon)}<span></span></button>`);
    b.querySelector("span").textContent = item.label;
    if (item.danger) b.classList.add("danger");
    b.disabled = !!item.disabled;
    b.addEventListener("click", () => { close(false); item.run(); });
    menu.appendChild(b);
  }
  const scrim = wrap.querySelector(".scrim");
  scrim.addEventListener("click", () => close());
  // A right click elsewhere closes this menu and goes to what it was on, so
  // another row opens its own.
  scrim.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    close(false);
    document.elementFromPoint(e.clientX, e.clientY)?.dispatchEvent(new MouseEvent("contextmenu", {
      bubbles: true, cancelable: true, clientX: e.clientX, clientY: e.clientY, button: 2,
    }));
  });
  document.body.appendChild(wrap);
  // At the pointer, or under the row; kept inside the window.
  const r = anchor?.getBoundingClientRect();
  const left = x ?? (r ? r.left + 12 : 0);
  const top = y ?? (r ? r.bottom + 2 : 0);
  const w = menu.offsetWidth, ht = menu.offsetHeight;
  Object.assign(menu.style, {
    position: "fixed", right: "auto", bottom: "auto",
    left: `${Math.max(8, Math.min(left, innerWidth - w - 8))}px`,
    top: `${top + ht + 8 > innerHeight ? Math.max(8, top - ht) : top}px`,
    transformOrigin: "top left",
  });
  openMenu = close;
  document.addEventListener("keydown", onKey, true);
  addEventListener("resize", onAway);
  addEventListener("blur", onAway);
  stops()[0]?.focus();
  return close;
}

/** The context-menu key or Shift+F10: open a row's menu from the keyboard. */
export const isMenuKey = (e) => e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey);

// How long a finger rests on a row before letting go opens its menu: the
// sidebar's agent rows lift after the same hold (app.js HOLD_MS).
const HOLD_MS = 350;

// The click a touch screen may send as a held press lets go must not open the
// row, or land on the menu's scrim and close it.
function swallowClick() {
  const stop = (e) => { e.preventDefault(); e.stopPropagation(); };
  addEventListener("click", stop, { capture: true, once: true });
  setTimeout(() => removeEventListener("click", stop, true), 400);
}

/**
 * Open the menu of a row matching `selector` in `root` the ways an agent row
 * does: a right click, the context-menu key or Shift+F10, and on a touch
 * screen a press held for a moment and let go without moving (a swipe still
 * scrolls). `open(row, at)` gets `{ x, y }` for a pointer or `{ anchor: row }`
 * for the keyboard. A press on a button in the row stays that button's.
 */
export function rowMenu(root, selector, open) {
  const rowAt = (node) => (node instanceof Element ? node.closest(selector) : null);
  let press = null; // a held touch: { row, x, y, at, opened }
  // The context-menu key fires a contextmenu event too; the key opened the menu.
  let keyMenu = false;
  root.addEventListener("pointerdown", (e) => {
    keyMenu = false;
    press = null;
    if (!e.isPrimary || e.pointerType === "mouse" || e.button !== 0) return;
    const row = rowAt(e.target);
    const button = e.target.closest("button");
    if (row && (!button || button === row)) press = { row, x: e.clientX, y: e.clientY, at: e.timeStamp, opened: false };
  });
  root.addEventListener("pointermove", (e) => {
    if (press && Math.hypot(e.clientX - press.x, e.clientY - press.y) > 10) press = null;
  });
  root.addEventListener("pointercancel", () => { press = null; });
  root.addEventListener("pointerup", (e) => {
    const p = press;
    press = null;
    if (!p || p.opened || e.timeStamp - p.at < HOLD_MS) return;
    swallowClick();
    open(p.row, { x: p.x, y: p.y });
  });
  root.addEventListener("contextmenu", (e) => {
    const row = rowAt(e.target);
    if (!row) return;
    e.preventDefault();
    if (keyMenu) { keyMenu = false; return; }
    // Android's own long press: the menu opens now, not again on letting go.
    if (press) {
      if (press.opened) return;
      press.opened = true;
      swallowClick();
      open(press.row, { x: press.x, y: press.y });
      return;
    }
    open(row, { x: e.clientX, y: e.clientY });
  });
  root.addEventListener("keydown", (e) => {
    const row = isMenuKey(e) ? rowAt(e.target) : null;
    if (!row) return;
    e.preventDefault();
    keyMenu = true;
    open(row, { anchor: row });
  });
}
