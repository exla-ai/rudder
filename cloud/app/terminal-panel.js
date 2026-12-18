// The terminal panel: an agent's live terminal beside its conversation, drawn
// by xterm.js (/app/vendor/xterm.js, built from cloud/editor/xterm.js). It
// takes the right-hand slot it shares with Files, Canvas and Notes
// (side-panel.js): a desktop column that slides open, or narrower a
// full-screen sheet. It opens and closes from Cmd+K, the agent's More menu,
// its close button and Ctrl+`. Esc belongs to the terminal and never closes it.
// The machine's own shell, which takes typing, is shell-panel.js.
//
// The screen is the agent's canonical terminal (terminal-client.js). Every
// frame is a complete ANSI repaint of the agent's PTY, so the panel shows its
// geometry, colors and cursor exactly, read only. Saved and legacy agents
// keep the HTTP text screen and the key strip.
import { api, coarse, postNative, toast, track } from "/app/core.js";
import { h, icon, setText } from "/app/render.js";
import { FONT_FAMILY, FONT_SIZE, newTerm, termTheme } from "/app/xterm-kit.js";
import { watchInput } from "/app/input-block.js";
import { CanonicalTerminalView } from "/app/terminal-client.js";
import { openSide, closeSide, placeSide, dragColumn } from "/app/side-panel.js";

const SLIDE_MS = 200; // .dsk's grid-template-columns transition (desktop.css)
const SHEET_OUT_MS = 160;
const POLL_MS = 1000;

const MIN_FONT_SIZE = 9; // an agent's wide screen shrinks to the panel down to this

const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");

const state = {
  open: false,
  target: null,     // { ws, run, findAgent }
  view: null,       // the target's CanonicalTerminalView
  painted: false,   // first live terminal frame rendered for this target
  canonical: false, // its live screen arrived; until then, and for saved runs, the HTTP screen
  epoch: 0,         // bumps on every target and mode change, so a late poll is dropped
  timer: 0,         // the HTTP screen's next poll
  history: [],      // the agent's scrollback lines already in xterm
  closing: 0,       // the slide-out's timer
};

const el = h(`<section class="tp" aria-label="Terminal">
  <div class="side-grip" aria-hidden="true"></div>
  <header class="tp-head">
    <span class="tp-title">${icon("terminal")}<span>Terminal</span></span>
    <span class="tp-agent"></span>
    <span class="tp-ro" hidden title="This is the agent's own terminal. Message the agent to steer it.">Read only</span>
    <button type="button" class="icon-btn tp-close" aria-label="Close terminal" title="Close terminal (Ctrl+\`)">${icon("x")}</button>
  </header>
  <div class="tp-body"><div class="tp-term" role="region" aria-label="Agent terminal"></div><div class="tp-msg" hidden></div></div>
  <div class="tp-review" hidden>
    <span role="status"></span>
    <button type="button" class="btn small"></button>
  </div>
  <div class="key-strip" role="toolbar" aria-label="Keys" hidden>
    <button type="button" data-key="esc">Esc</button><button type="button" data-key="up" aria-label="Up">↑</button>
    <button type="button" data-key="down" aria-label="Down">↓</button><button type="button" data-key="left" aria-label="Left">←</button>
    <button type="button" data-key="right" aria-label="Right">→</button><button type="button" data-key="enter">Enter</button>
    <button type="button" data-key="tab">Tab</button><button type="button" data-key="shift-tab" aria-label="Shift Tab">⇧Tab</button>
    <button type="button" data-key="y">y</button><button type="button" data-key="n">n</button>
    <button type="button" data-key="ctrl-c" class="danger">^C</button>
  </div>
</section>`);
const $ = (s) => el.querySelector(s);
const bodyEl = $(".tp-body"), hostEl = $(".tp-term"), msgEl = $(".tp-msg"), agentEl = $(".tp-agent"), roEl = $(".tp-ro"), keysEl = $(".key-strip");

// Recovery is separate from the raw key strip. Only an explicit click
// can dismiss a verified picker, and that never submits the saved message.
const review = $(".tp-review"), action = review.querySelector("button");
let stopReview;
function reviewInput(target) {
  stopReview?.();
  review.hidden = !target.reviewInput;
  if (review.hidden) return;
  const { ws, run } = target;
  const status = (text, label, click) => {
    setText(review.querySelector("span"), text);
    action.hidden = !label;
    action.disabled = false;
    setText(action, label || "");
    action.onclick = click || null;
  };
  if (!state.painted) {
    status("Opening live terminal…");
    const timer = setTimeout(() => {
      status("Couldn’t load the live terminal.", "Reconnect", () => retarget(target));
    }, 4500);
    stopReview = () => clearTimeout(timer);
    return;
  }
  status("Checking input…");
  let firstPicker;
  stopReview = watchInput(ws, run, (input, pickerId) => {
    if (firstPicker && firstPicker !== pickerId && input === "menu_open") {
      status("Menu changed.", "Check again", () => reviewInput(target));
    } else if (pickerId) {
      firstPicker = pickerId;
      status("Your message will stay unsent.", "Close menu", async () => {
        action.disabled = true;
        stopReview();
        try {
          const result = await api("/api/app/dismiss-picker", { method: "POST", body: { workspace: ws, run, pickerId } });
          if (!state.open || state.target !== target) return;
          if (!result?.ok || !["delivered", "queued"].includes(result.status)) throw new Error("Couldn’t confirm the menu closed.");
          status("Checking input…");
          const timer = setTimeout(() => reviewInput(target), 300);
          stopReview = () => clearTimeout(timer);
        } catch (err) {
          if (!state.open || state.target !== target) return;
          status(err.status === 400 ? "Menu changed. Check again." : "Couldn’t confirm the menu closed.", "Check input", () => reviewInput(target));
        }
      });
    } else if (input === "clear") {
      status("Input clear. Message still unsent.", "Done", closePanel);
    } else if (input === "composer_not_empty") {
      status("A draft is in the terminal. Your message is still saved.", "Check again", () => reviewInput(target));
    } else {
      status(input === "unavailable" || input === "expired" || input === "update"
        ? "Input unconfirmed. Your message is saved." : "Finish the selection in the agent’s session.", "Check again", () => reviewInput(target));
    }
  });
}

$(".tp-close").addEventListener("click", () => closePanel());
$(".side-grip").addEventListener("pointerdown", dragColumn);
keysEl.addEventListener("click", async (e) => {
  const b = e.target.closest("[data-key]");
  const target = state.target;
  if (!b || !target) return;
  postNative({ type: "haptic" });
  try {
    await api("/api/app/keys", { method: "POST", body: { workspace: target.ws, run: target.run, keys: b.dataset.key } });
    if (state.target === target && !state.canonical) { clearTimeout(state.timer); state.timer = setTimeout(pollScreen, 250); }
  } catch (err) { if (err.status !== 401) toast(err.message, { error: true }); }
});
document.addEventListener("visibilitychange", () => {
  if (!state.open || !state.view) return;
  if (document.hidden) { state.view.stop(); clearTimeout(state.timer); }
  else startStream();
});

// ---------- xterm.js ----------

let term = null, fit = null, failed = null, making = null;
// Settings > Appearance (theme.js) flips html[data-theme]; the terminal follows.
new MutationObserver(() => { if (term && el.isConnected) term.options.theme = termTheme(el); })
  .observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });

/** One terminal for the page, made on first open (xterm-kit.js newTerm). */
async function ensureTerm() {
  if (term) return term;
  if (failed) throw failed;
  making ??= newTerm(hostEl, el, { stdin: false, onLost }).finally(() => { making = null; });
  try { ({ term, fit } = await making); }
  catch (error) { if (error.webgl) failed = error; throw error; }
  return term;
}

function onLost(error) {
  failed = error;
  state.view?.stop();
  state.view = null;
  term = null; fit = null;
  showMessage(error.message);
}

/** An agent's screen keeps its own columns, so a wide one shrinks its type to
 * fit the panel (down to MIN_FONT_SIZE, then it scrolls sideways). */
const measure = document.createElement("canvas").getContext("2d");
function fitFont() {
  if (!term || !state.canonical) return;
  const pad = parseFloat(getComputedStyle(bodyEl).paddingLeft) * 2;
  measure.font = `${FONT_SIZE}px ${FONT_FAMILY}`;
  const cell = measure.measureText("W").width;
  const room = (bodyEl.clientWidth - pad) / (term.cols * cell);
  const size = Math.max(MIN_FONT_SIZE, Math.min(FONT_SIZE, Math.floor(FONT_SIZE * room * 0.98 * 2) / 2));
  if (term.options.fontSize !== size) term.options.fontSize = size;
}
new ResizeObserver(() => {
  if (!term || !el.isConnected) return;
  if (state.canonical) fitFont();
  else fit.fit();
}).observe(bodyEl);

// ---------- Screens ----------

/** Lines of `next` that are not yet in xterm's scrollback: `next` is the old
 * history with lines dropped off its head and new ones on its tail. Null when
 * it is some other history (the agent cleared its screen): start over. */
function historyDelta(old, next) {
  if (!next.length) return []; // The alternate screen sends no history; keep what is shown.
  if (!old.length) return next;
  const last = old[old.length - 1];
  for (let i = next.length - 1, tries = 0; i >= 0 && tries < 4; i--) {
    if (next[i] !== last) continue;
    tries++;
    const keep = i + 1;
    if (keep > old.length) continue;
    let same = true;
    for (let j = 0; j < keep && same; j++) same = next[j] === old[old.length - keep + j];
    if (same) return next.slice(keep);
  }
  return null;
}

// Lines written at the top and scrolled off it, so they land in xterm's own
// scrollback above the screen the frame then repaints.
const intoScrollback = (lines, rows) => (lines.length
  ? `\x1b[m\x1b[H\x1b[J${lines.join("\r\n")}\x1b[${rows};1H${"\n".repeat(Math.min(lines.length, rows))}`
  : "");

function drawScreen(screen, done) {
  if (!term) return;
  if (term.cols !== screen.columns || term.rows !== screen.rows) term.resize(screen.columns, screen.rows);
  fitFont();
  let added = historyDelta(state.history, screen.scrollback);
  if (added === null) { term.reset(); added = screen.scrollback; }
  if (screen.scrollback.length) state.history = screen.scrollback;
  const target = state.target;
  term.write(intoScrollback(added, screen.rows) + screen.screen, () => {
    done();
    if (state.open && state.target === target && target.reviewInput && !state.painted) {
      state.painted = true;
      reviewInput(target);
    }
  });
}

/** Saved runs and legacy owners: the agent's screen as text, fitted to the panel. */
async function pollScreen() {
  state.timer = 0;
  const target = state.target, epoch = state.epoch;
  if (!state.open || state.canonical || !target || target.reviewInput || !term) return;
  if (!document.hidden) {
    try {
      const res = await api(`/api/app/screen?workspace=${encodeURIComponent(target.ws)}&run=${encodeURIComponent(target.run)}`);
      if (epoch !== state.epoch) return;
      if (res?.text != null) {
        const lines = res.text.split("\n");
        while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
        showMessage("");
        term.write(`\x1b[m\x1b[H\x1b[2J\x1b[3J${lines.join("\r\n")}`);
      } else showMessage("Waiting for the agent's screen");
    } catch (err) {
      if (epoch !== state.epoch) return;
      showMessage(err.status === 401 ? "Signed out." : err.waking ? "Waking the cloud machine" : err.message);
    }
  }
  if (epoch === state.epoch && state.open && !state.canonical) state.timer = setTimeout(pollScreen, POLL_MS);
}

function setMode(canonical) {
  state.canonical = canonical;
  state.epoch++;
  clearTimeout(state.timer);
  state.history = [];
  term.reset();
  hostEl.classList.toggle("tp-fill", !canonical);
  roEl.hidden = !canonical;
  keysEl.hidden = canonical || !!state.target?.reviewInput;
  if (canonical) showMessage("");
  else if (state.target?.reviewInput) {
    showMessage("Live screen unavailable. Your message is saved.");
  } else { fit.fit(); void pollScreen(); }
}

function startStream() {
  if (!state.view || document.hidden) return;
  state.view.stop();
  state.view.start();
}

function showMessage(text) {
  setText(msgEl, text);
  msgEl.hidden = !text;
}

// ---------- The right-hand slot (side-panel.js) ----------

// Another panel taking the slot closes the terminal at once, without a slide.
const panel = { el, close: async () => { endSlide(); stopPanel(); return true; } };

const dskOf = () => (el.parentElement?.classList.contains("dsk-files") ? el.parentElement.closest(".dsk") : null);

/** Into the slot. A desktop column that was shut slides open, the chat giving way. */
async function place() {
  const shut = !document.querySelector(".dsk-files:not([hidden])");
  endSlide();
  if (!(await openSide(panel))) return false;
  const dsk = dskOf();
  if (dsk && shut && !reducedMotion.matches) {
    dsk.classList.add("tp-shut");
    void getComputedStyle(dsk).gridTemplateColumns;
    dsk.classList.remove("tp-shut");
  }
  return true;
}

function endSlide() {
  clearTimeout(state.closing);
  el.classList.remove("tp-out");
  document.querySelector(".dsk.tp-shut")?.classList.remove("tp-shut");
}

// ---------- Public surface ----------

const sameTarget = (a, b) => !!a && !!b && a.ws === b.ws && a.run === b.run;

/** Whether the panel shows this agent's terminal. */
export function terminalOpen(ws, run) {
  return state.open && sameTarget(state.target, { ws, run });
}

/** Open (on) or close the terminal of agent `target` ({ ws, run, findAgent }). */
export async function setTerminal(target, on) {
  if (!on) { if (terminalOpen(target.ws, target.run)) closePanel(); return; }
  const wasOpen = state.open;
  if (!(await place())) return;
  state.open = true;
  if (!wasOpen) track("feature_used", { feature: "terminal" });
  if (term) term.options.theme = termTheme(el);
  if (!sameTarget(state.target, target) || !state.view || target.reviewInput || state.target.reviewInput) await retarget(target);
  else if (!wasOpen) startStream();
  if (term && state.open && !coarse) term.focus();
}

/** The route changed, or the other pane took focus: an open terminal follows
 * that agent, and closes on any other page. */
export function followTerminal(route, findAgent) {
  if (!state.open) return;
  placeSide(); // The desktop shell is rebuilt when the window crosses its breakpoint.
  if (!["agent", "all-agent"].includes(route?.name)) { closePanel(); return; }
  const target = { ws: route.ws, run: route.run, findAgent };
  if (!sameTarget(state.target, target)) void retarget(target);
}

async function retarget(target) {
  state.view?.stop();
  state.view = null;
  state.target = target;
  state.painted = false;
  reviewInput(target);
  state.epoch++;
  clearTimeout(state.timer);
  setText(agentEl, target.findAgent(target.ws, target.run)?.title || "");
  roEl.hidden = true;
  keysEl.hidden = true;
  hostEl.classList.remove("tp-fill");
  showMessage("Loading the terminal");
  try { await ensureTerm(); }
  catch (error) { if (state.target === target) showMessage(error.message); return; }
  if (state.target !== target || !state.open) return;
  showMessage("");
  state.history = [];
  term.reset();
  state.canonical = true;
  state.view = new CanonicalTerminalView(drawScreen, { workspaceId: target.ws, runId: target.run,
    onCapability: () => { if (state.target === target) setMode(true); },
    onUnavailable: () => { if (state.target === target && state.open) setMode(false); },
  });
  startStream();
}

function stopPanel() {
  const onClose = state.open && state.target?.onClose;
  state.open = false;
  stopReview?.();
  if (onClose) requestAnimationFrame(onClose);
  state.epoch++;
  clearTimeout(state.timer);
  state.view?.stop();
}

/** Close with a short slide: the column shuts, or the sheet slides away. */
function closePanel() {
  if (!state.open) return;
  stopPanel();
  const finish = () => { endSlide(); closeSide(panel); };
  if (reducedMotion.matches || !el.isConnected) { finish(); return; }
  const dsk = dskOf();
  if (dsk) dsk.classList.add("tp-shut");
  else el.classList.add("tp-out");
  state.closing = setTimeout(finish, dsk ? SLIDE_MS : SHEET_OUT_MS);
}
