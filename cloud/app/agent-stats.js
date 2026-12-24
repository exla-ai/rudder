// Live numbers beside the work: an agent's output speed in its page header (from the transcript's `stats`, cloud/worker/transcripts.mjs),
// and the plan usage of the cloud machine's Claude and Codex sign-ins in the
// sidebar footer (GET /api/app/usage, src/usage.ts fetchQuota on the home).
// Each shows a popover with the detail: on hover with a mouse, on tap.
import { h, setText } from "/app/render.js";
import { api, app, coarse, ls, rel, toast, toMs } from "/app/core.js";
import { UpdateNow } from "/app/home-update.js";
import { formatWorkspaceMode } from "/app/machine-panel.js";

const SVG = (body) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
const GAUGE = SVG('<path d="M4.5 17.5a8.5 8.5 0 1 1 15 0"/><path d="M12 13.5l3.5-4"/><circle cx="12" cy="14" r="1.2" fill="currentColor"/>');
const REFRESH = SVG('<path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/>');
const RESET_ICON = SVG('<path d="M4 12a8 8 0 1 0 2.3-5.7"/><path d="M4 4v5h5"/>');

/* Formatting ------------------------------------------------------------ */

export function formatTokens(n) {
  if (n >= 999_500) return `${Math.round(n / 100_000) / 10}M`;
  if (n >= 1000) return `${Math.round(n / 1000)}K`;
  return String(n);
}
const formatRate = (r) => (r >= 10 ? String(Math.round(r)) : r.toFixed(1));
const formatSeconds = (ms) => (ms < 10_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms / 1000)} s`);
const level = (pct) => (pct >= 90 ? "hot" : pct >= 70 ? "warm" : "ok");
// "just now", "5m ago", "Yesterday", "Nov 3".
function ago(t) {
  const r = rel(t);
  return r === "now" ? "just now" : /^\d+[mhd]$/.test(r) ? `${r} ago` : r;
}

function resetText(iso) {
  const at = toMs(iso);
  if (!at) return "";
  const mins = Math.round((at - Date.now()) / 60_000);
  if (mins <= 0) return "Resets now";
  if (mins < 60) return `Resets in ${mins}m`;
  if (mins < 24 * 60) return `Resets in ${Math.floor(mins / 60)}h ${mins % 60}m`;
  return `Resets ${new Date(at).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" })}`;
}

/* Popover ---------------------------------------------------------------- */

// One open at a time. Anchored to its trigger, below it or above when the
// trigger is near the bottom (the sidebar footer). Hover opens it with a
// mouse; a click or tap keeps it open until a click outside or Escape.
let openPop = null;

export function popover(anchor, { label, render, place = "below", hover = true }) {
  let el = null, pinned = false, leaveTimer = 0, enterTimer = 0;
  const close = () => {
    clearTimeout(leaveTimer); clearTimeout(enterTimer);
    if (!el) return;
    el.remove(); el = null; pinned = false;
    anchor.setAttribute("aria-expanded", "false");
    if (openPop?.close === close) openPop = null;
    document.removeEventListener("pointerdown", outside, true);
    document.removeEventListener("keydown", onKey, true);
  };
  const outside = (e) => { if (el && !el.contains(e.target) && !anchor.contains(e.target)) close(); };
  const onKey = (e) => { if (e.key === "Escape") { close(); anchor.focus(); } };
  const position = () => {
    if (!el) return;
    const a = anchor.getBoundingClientRect();
    const w = el.offsetWidth, hgt = el.offsetHeight;
    const vw = document.documentElement.clientWidth, vh = window.innerHeight;
    const left = Math.max(8, Math.min(vw - w - 8, place === "above" ? a.left : a.right - w));
    const below = a.bottom + 6, above = a.top - hgt - 6;
    // The asked side when it fits there, else the other; when it fits on
    // neither (three accounts' meters in a short window), it stays inside the
    // window over the anchor, and scrolls when taller than the window (.st-pop).
    const fitsAbove = above >= 8, fitsBelow = below + hgt <= vh - 8;
    const top = (place === "above" ? fitsAbove : !fitsBelow && fitsAbove) ? above
      : fitsBelow ? below
      : Math.max(8, vh - hgt - 8);
    el.style.left = `${Math.round(left)}px`;
    el.style.top = `${Math.round(top)}px`;
  };
  const paint = () => {
    if (!el) return;
    el.replaceChildren(render());
    position();
  };
  const open = () => {
    if (el) return;
    openPop?.close();
    el = h(`<div class="st-pop" role="dialog"></div>`);
    el.setAttribute("aria-label", label);
    el.addEventListener("pointerenter", () => clearTimeout(leaveTimer));
    el.addEventListener("pointerleave", (e) => { if (e.pointerType === "mouse" && !pinned) leaveTimer = setTimeout(close, 220); });
    document.body.appendChild(el);
    anchor.setAttribute("aria-expanded", "true");
    openPop = { close };
    paint();
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", onKey, true);
  };
  anchor.setAttribute("aria-haspopup", "dialog");
  anchor.setAttribute("aria-expanded", "false");
  anchor.addEventListener("click", (event) => {
    if (el && pinned) return close();
    open(); pinned = true;
    if (!hover && event.detail === 0) { el.tabIndex = -1; el.focus({ preventScroll: true }); }
  });
  if (hover && !coarse) {
    anchor.addEventListener("pointerenter", (e) => {
      if (e.pointerType !== "mouse") return;
      clearTimeout(leaveTimer);
      enterTimer = setTimeout(open, 140);
    });
    anchor.addEventListener("pointerleave", (e) => {
      if (e.pointerType !== "mouse") return;
      clearTimeout(enterTimer);
      if (!pinned) leaveTimer = setTimeout(close, 220);
    });
  }
  window.addEventListener("resize", position);
  return {
    paint, close,
    get open() { return !!el; },
    destroy() { close(); window.removeEventListener("resize", position); },
  };
}

/* Agent stats: header line + popover ------------------------------------- */

/**
 * The agent page's output speed, at the end of the header's subtitle
 * `line` ("Working"). Call `update(transcript.stats)` after
 * each paint of the line. Hidden while the transcript has no numbers (a new
 * agent, a backend without session logs, or a teammate's agent). When the
 * home could not work them out (`stats.error`), it says so and the popover
 * gives the reason.
 */
export function AgentStats(line) {
  // Context left has its own readout above the composer (context-meter.js).
  const el = h(`<button type="button" class="as-chip" hidden>
    <span class="as-sep" aria-hidden="true">·</span><span class="as-tps"></span>
  </button>`);
  line.appendChild(el);
  const tpsEl = el.querySelector(".as-tps");
  let stats = null;
  let problem = null;
  let workspaceMode = null;

  const pop = popover(el, { label: "Agent speed", render: () => renderAgentPop(stats, problem, workspaceMode) });

  // When the line has no room, the speed gives way whole instead of being
  // cut mid-word. The status stays, and so does "Speed unavailable". The step
  // is a class on the chip (agent-stats.css): the page sets the line's own
  // classes on each paint.
  function fit() {
    el.classList.remove("fit-tps");
    if (el.hidden || problem || !line.clientWidth) return;
    line.classList.add("as-measure");
    const over = line.scrollWidth > line.clientWidth;
    line.classList.remove("as-measure");
    el.classList.toggle("fit-tps", over);
  }
  const resize = new ResizeObserver(fit);
  resize.observe(line);

  function update(next, mode = null) {
    workspaceMode = mode || null;
    paint(next);
    fit();
  }

  function paint(next) {
    problem = next?.error || null;
    stats = next && !problem ? next : null;
    const speed = stats?.speed;
    el.hidden = !speed && !problem;
    if (el.hidden) { pop.close(); return; }
    if (problem) {
      setText(tpsEl, "Speed unavailable");
      el.setAttribute("aria-label", "Speed unavailable. Show why");
      if (pop.open) pop.paint();
      return;
    }
    setText(tpsEl, `${formatRate(speed.tokensPerSecond)} tok/s`);
    el.setAttribute("aria-label", `${formatRate(speed.tokensPerSecond)} tokens per second over the last ${speed.responses.length} responses`);
    if (pop.open) pop.paint();
  }

  return { el, update, destroy: () => { resize.disconnect(); pop.destroy(); } };
}

function renderAgentPop(stats, problem, workspaceMode) {
  const box = h(`<div class="st-body"></div>`);
  if (problem) {
    const sec = h(`<section class="st-sec"><div class="st-h"><span>Output speed</span></div><p class="st-note"></p></section>`);
    setText(sec.querySelector(".st-note"), `The cloud machine could not work it out: ${problem}`);
    box.appendChild(sec);
    return box;
  }
  if (!stats) return box;
  const speed = stats.speed;
  if (speed) {
    const max = Math.max(...speed.responses.map((r) => r.tokens / r.ms));
    const total = speed.responses.reduce((n, r) => n + r.tokens, 0);
    const ms = speed.responses.reduce((n, r) => n + r.ms, 0);
    const sec = h(`<section class="st-sec">
      <div class="st-h"><span>Output speed</span><b class="mono"></b></div>
      <div class="st-bars" role="img"></div>
      <div class="st-line"></div>
      <p class="st-note">Timed from each request to its last token, so it includes the wait for the first token. Thinking counts as output.</p>
    </section>`);
    setText(sec.querySelector("b"), `${formatRate(speed.tokensPerSecond)} tok/s`);
    const bars = sec.querySelector(".st-bars");
    bars.setAttribute("aria-label", speed.responses.map((r) => `${formatRate((r.tokens / r.ms) * 1000)} tokens per second`).join(", "));
    for (const r of speed.responses) {
      const b = h(`<span class="st-bar"><i></i><em class="mono"></em></span>`);
      b.querySelector("i").style.height = `${Math.max(8, Math.round(((r.tokens / r.ms) / max) * 100))}%`;
      setText(b.querySelector("em"), formatRate((r.tokens / r.ms) * 1000));
      b.title = `${r.tokens.toLocaleString()} tokens in ${formatSeconds(r.ms)}`;
      bars.appendChild(b);
    }
    setText(sec.querySelector(".st-line"), `Last ${speed.responses.length} ${speed.responses.length === 1 ? "response" : "responses"}: ${total.toLocaleString()} tokens in ${formatSeconds(ms)}`);
    box.appendChild(sec);
  }
  const wsLabel = formatWorkspaceMode(workspaceMode);
  if (wsLabel) {
    const w = h(`<div class="st-foot"></div>`);
    setText(w, `Workspace: ${wsLabel}`);
    box.appendChild(w);
  }
  if (stats.model) {
    const m = h(`<div class="st-foot mono"></div>`);
    setText(m, stats.model);
    box.appendChild(m);
  }
  return box;
}

/* Plan usage ------------------------------------------------------------ */

// The trigger has room for a short name: Antigravity's tile is its Gemini
// pool's. The popover names the harness and shows every pool.
const PROVIDERS = [{ id: "claude", title: "Claude", short: "Claude" }, { id: "codex", title: "Codex", short: "Codex" }, { id: "antigravity", title: "Antigravity", short: "Gemini" }];
const POLL_MS = 60_000;

// The meter can be hidden on this device: "Hide" in its popover, and
// Settings > Appearance shows it again. Every mounted meter follows the choice.
const HIDE_KEY = "rudder.hidePlanUsage";
let usageHidden = ls.get(HIDE_KEY, false) === true;
const usageMeters = new Set();
export const planUsageShown = () => !usageHidden;
export function setPlanUsageShown(shown) {
  usageHidden = !shown;
  ls.set(HIDE_KEY, usageHidden);
  for (const onToggle of usageMeters) onToggle();
}

// The trigger shows each harness at a glance (name, percent, a thin bar);
// accounts, every window and the reset controls are in its popover.
export function PlanUsage() {
  const el = h(`<button type="button" class="pu" hidden>
    <span class="pu-ic">${GAUGE}</span><span class="pu-tiles"></span>
    ${SVG('<path d="m6 15 6-6 6 6"/>')}
  </button>`);
  const tiles = el.querySelector(".pu-tiles");
  let report = null;       // the last QuotaReport from the home
  let problem = null;      // why the last fetch failed, shown in the popover
  let updater = null;      // Update now, while the machine is too old to report usage
  let signedIn = [];       // "<provider>:<account>" signed in on the machine
  let timer = 0, inflight = false, stopped = false;
  // The reset the popover is asking about or using: { key, step: "confirm" | "using" },
  // and why the last attempt failed, by key. Kept here so a poll's repaint keeps them.
  let resetAsk = null, resetProblem = null;

  const pop = popover(el, { label: "Plan usage", place: "above", hover: false, render: () => renderUsagePop({
    report, problem, updater, signedIn, refresh: () => load(true), hide: () => setPlanUsageShown(false),
    resets: { ask: resetAsk, problem: resetProblem, choose: chooseReset, use: useReset },
  }) });

  // Use (or stop asking about) one reset: `key` is "<provider>:<account>:<reset id>", null cancels.
  function chooseReset(key) {
    if (resetAsk?.step === "using") return;
    resetAsk = key ? { key, step: "confirm" } : null;
    resetProblem = null;
    pop.paint();
  }
  async function useReset(account, reset) {
    const key = resetKey(account, reset);
    if (resetAsk?.step === "using") return;
    resetAsk = { key, step: "using" };
    pop.paint();
    try {
      const result = await api("/api/app/usage-reset", { method: "POST", body: { provider: account.provider, account: account.account, reset: reset.id } });
      report = result.report;
      problem = null;
      resetAsk = null;
      if (result.ok) toast(result.message);
      else resetProblem = { key, message: result.message };
    } catch (err) {
      resetAsk = null;
      resetProblem = { key, message: err.message };
    }
    paint();
  }

  const onToggle = () => {
    paint();
    if (usageHidden) clearTimeout(timer);
    else { void load(); schedule(); }
  };
  usageMeters.add(onToggle);

  async function load(force = false) {
    if (inflight || stopped || usageHidden) return;
    inflight = true;
    try {
      report = await api(`/api/app/usage${force ? "?refresh=1" : ""}`);
      problem = null;
      updater?.destroy();
      updater = null;
    } catch (err) {
      if (err.status === 401) return;
      problem = err.status === 503 ? "The cloud machine is asleep. Usage shows once it wakes." : err.message;
      if (err.needsUpdate) updater ??= UpdateNow({ onDone: () => load(true) });
    } finally {
      inflight = false;
      paint();
    }
  }
  function schedule() {
    clearTimeout(timer);
    if (stopped || usageHidden) return;
    timer = setTimeout(() => { if (!document.hidden) void load(); schedule(); }, POLL_MS);
  }
  const onVisible = () => { if (!document.hidden) void load(); };
  document.addEventListener("visibilitychange", onVisible);

  function paint() {
    el.hidden = usageHidden || !signedIn.length || (!report && !problem);
    if (el.hidden) { pop.close(); return; }
    // Bars from the last good check stay, dimmed, when a refresh fails.
    el.classList.toggle("stale", !!(report && problem));
    if (!report) {
      tiles.replaceChildren(h(`<span class="pu-msg">Usage unavailable</span>`));
      el.setAttribute("aria-label", `Plan usage unavailable: ${problem}`);
    } else {
      const shown = harnessSummaries(report, signedIn);
      tiles.replaceChildren(...shown.map(({ short, top, blocked }) => {
        const tile = h(`<span class="pu-tile"><span class="pu-tn"></span><span class="pu-tm"><span class="pu-bar"><i></i></span><b class="pu-tp"></b></span></span>`);
        tile.classList.add(`lv-${blocked ? "hot" : top ? level(top.percent) : "none"}`);
        setText(tile.querySelector(".pu-tn"), short);
        setText(tile.querySelector(".pu-tp"), top ? `${top.percent}%` : "n/a");
        tile.querySelector(".pu-bar i").style.width = `${top ? Math.min(100, top.percent) : 0}%`;
        return tile;
      }));
      const said = shown.map(({ short, top, blocked }) => `${short} ${top ? `${top.percent}% used` : "not available"}${blocked ? ", at its limit" : ""}`);
      el.setAttribute("aria-label", `Plan usage: ${said.join(", ")}${problem ? ". The last refresh failed" : ""}. Opens the details.`);
    }
    if (pop.open) pop.paint();
  }

  function update(state) {
    updater?.update(state);
    const creds = state?.home?.credentials;
    // An asleep machine sends no credentials: keep what was last shown.
    if (creds) {
      // An account at its limit fails its sign-in check but is still signed
      // in, and its meter matters most then.
      const next = PROVIDERS.flatMap((p) => (creds[p.id] ?? []).filter((a) => a.ok || a.signedIn).map((a) => `${p.id}:${a.id}`));
      if (next.join() !== signedIn.join()) { signedIn = next; paint(); }
    }
  }

  void load();
  schedule();
  return {
    el, update,
    destroy() {
      stopped = true;
      clearTimeout(timer);
      updater?.destroy();
      usageMeters.delete(onToggle);
      document.removeEventListener("visibilitychange", onVisible);
      pop.destroy();
    },
  };
}

const sentence = (text) => text.charAt(0).toUpperCase() + text.slice(1);

// The signed-in accounts the report has, in display order. The popover
// tells a harness's accounts apart by their email.
function reportedAccounts(report, signedIn) {
  return PROVIDERS.flatMap((p) => (report.accounts ?? [])
    .filter((a) => a.provider === p.id && signedIn.includes(`${p.id}:${a.account}`))
    .map((account) => ({ title: p.title, account })));
}

// One tile per harness for the trigger: the account Rudder sends new work to
// (an unblocked one with the most room), so a spent second account does not
// paint a harness that still works as out. Blocked only when every account is.
function harnessSummaries(report, signedIn) {
  const accounts = reportedAccounts(report, signedIn);
  return PROVIDERS.flatMap((p) => {
    const mine = accounts.filter(({ account }) => account.provider === p.id).map(({ account }) => ({ account, top: bindingWindow(account) }));
    if (!mine.length) return [];
    const rank = ({ account, top }) => (account.blocked ? 1000 : 0) + (top ? top.percent : 500);
    const best = mine.reduce((a, b) => (rank(b) < rank(a) ? b : a));
    return [{ short: p.short, top: best.top, blocked: !!best.account.blocked }];
  });
}

// The window closest to its limit decides when the account is blocked.
// Extra usage is paid overage, not a limit, so it never decides. For
// Antigravity, the limit tracks the primary Gemini pool
// (Neon/Hydrogen/Flash), not specialized or 3P pools like Gemini 4 Argon
// (which reports 0 remaining on Google AI Pro) or Claude and GPT; the popover
// still shows every pool.
export function bindingWindow(account) {
  const windows = (account?.windows || []).filter((w) => w.label !== "Extra usage");
  const scoped = account?.provider === "antigravity"
    ? windows.filter((w) => w.label.startsWith("Gemini · ") || !w.label.includes(" · "))
    : windows;
  const pool = scoped.length ? scoped : windows;
  // Two spent windows: the later reset is when it works again.
  const later = (a, b) => (Date.parse(a.resetsAt) || 0) > (Date.parse(b.resetsAt) || 0);
  return pool.reduce((top, w) => (!top || w.percent > top.percent || (w.percent === top.percent && later(w, top)) ? w : top), null);
}

const resetKey = (account, reset) => `${account.provider}:${account.account}:${reset.id}`;

// "Expires in 5h", "Expires tomorrow 2:46 PM", "Expires Dec 26".
function expiryText(iso) {
  if (!iso) return "Does not expire";
  const at = Date.parse(iso);
  const hours = (at - Date.now()) / 3_600_000;
  if (hours < 1) return "Expires within the hour";
  if (hours < 12) return `Expires in ${Math.round(hours)}h`;
  if (hours < 48) return `Expires ${new Date(at).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" })}`;
  return `Expires ${new Date(at).toLocaleDateString(undefined, { month: "short", day: "numeric" })}`;
}

// An account's resets in one line: how many it holds, when the next one
// expires, and Use. Use spends the provider's next one (src/usage.ts lists
// them in that order), a usable one before one that must wait, and asks once
// ("Use reset") with what it refills before anything is spent. Each reset's
// own name ("New model launch: one Fable reset ...") is in the line's tooltip.
function resetBlock(account, { ask, problem, choose, use }) {
  const box = h(`<div class="pu-rs"></div>`);
  if (account.resetsError) {
    const e = h(`<div class="pu-err"></div>`);
    setText(e, `Resets unavailable: ${account.resetsError}`);
    box.appendChild(e);
  }
  const all = account.resets ?? [];
  if (!all.length) return box;
  const reset = all.find((r) => !r.unavailable) ?? all[0];
  const count = all.reduce((n, r) => n + r.count, 0);
  const key = resetKey(account, reset);
  const step = ask?.key === key ? ask.step : null;
  const item = h(`<div class="pu-rs-item"><div class="pu-rs-row"><span class="pu-rs-ic">${RESET_ICON}</span><span class="pu-rs-t"></span><button type="button" class="pu-rs-use">Use</button></div></div>`);
  const expiry = reset.expiresAt ? expiryText(reset.expiresAt) : "";
  const when = expiry && `${count > 1 ? "next " : ""}${expiry.charAt(0).toLowerCase()}${expiry.slice(1)}`;
  setText(item.querySelector(".pu-rs-t"), [count === 1 ? "1 reset" : `${count} resets`, when].filter(Boolean).join(" · "));
  item.title = [...new Set(all.map((r) => r.title))].join("\n");
  const useBtn = item.querySelector(".pu-rs-use");
  useBtn.hidden = !!step || !!reset.unavailable;
  useBtn.setAttribute("aria-label", `Use a reset: ${reset.title}`);
  useBtn.addEventListener("click", (e) => { e.stopPropagation(); choose(key); });
  if (reset.unavailable) {
    const why = h(`<div class="pu-rs-why"></div>`);
    setText(why, reset.unavailable);
    item.appendChild(why);
  }
  if (step) {
    const confirm = h(`<div class="pu-rs-ask"><p></p><div class="pu-rs-btns"><button type="button" class="pu-rs-no">Cancel</button><button type="button" class="pu-rs-yes"></button></div></div>`);
    setText(confirm.querySelector("p"), reset.refills);
    const yes = confirm.querySelector(".pu-rs-yes");
    const no = confirm.querySelector(".pu-rs-no");
    setText(yes, step === "using" ? "Using reset…" : "Use reset");
    yes.disabled = no.disabled = step === "using";
    yes.addEventListener("click", (e) => { e.stopPropagation(); void use(account, reset); });
    no.addEventListener("click", (e) => { e.stopPropagation(); choose(null); });
    item.appendChild(confirm);
  }
  if (problem?.key === key) {
    const e = h(`<div class="pu-rs-fail"></div>`);
    setText(e, problem.message);
    item.appendChild(e);
  }
  box.appendChild(item);
  return box;
}

// An account's popover rows. Antigravity names each window "<pool> ·
// <window>": its primary Gemini pool (the one that decides, bindingWindow)
// gets a heading and a row per window, and every other pool one row, under
// "Other models", with the window closest to its limit.
function windowRows(account) {
  const windows = account.windows || [];
  if (account.provider !== "antigravity") return windows.map((w) => ({ label: w.label, pool: null, w }));
  const pools = new Map();
  for (const w of windows) {
    const [head, ...rest] = w.label.includes(" · ") ? w.label.split(" · ") : ["", w.label];
    pools.set(head, [...(pools.get(head) ?? []), { label: rest.join(" · "), w }]);
  }
  let others = 0;
  return [...pools].flatMap(([pool, rows]) => {
    if (!pool) return rows.map(({ label, w }) => ({ label, pool: null, w }));
    if (pool === "Gemini") return rows.map(({ label, w }, i) => ({ label, pool: i ? null : pool, w }));
    const top = rows.reduce((a, b) => (b.w.percent > a.w.percent ? b : a));
    return [{ label: pool, pool: others++ ? null : "Other models", w: top.w }];
  });
}

function renderUsagePop({ report, problem, updater, signedIn, refresh, hide, resets }) {
  const box = h(`<div class="st-body pu-pop"></div>`);
  if (!report) {
    const e = h(`<div class="pu-fail"></div>`);
    setText(e, sentence(problem));
    box.appendChild(e);
    if (updater) box.appendChild(updater.el);
  }
  for (const { title, account } of report ? reportedAccounts(report, signedIn) : []) {
    const sec = h(`<section class="st-sec pu-acc">
      <div class="pu-ah"><b class="pu-acct"></b><span class="pu-plan"></span><span class="pu-email"></span></div>
      <div class="pu-wins"></div>
    </section>`);
    setText(sec.querySelector(".pu-acct"), title);
    setText(sec.querySelector(".pu-plan"), account.plan || "");
    const email = sec.querySelector(".pu-email");
    setText(email, account.email || "");
    if (account.email) email.title = account.email;
    const wins = sec.querySelector(".pu-wins");
    // Which limit: the spent window's row below says when it resets.
    if (account.blocked) {
      const b = h(`<div class="pu-blocked"></div>`);
      setText(b, sentence(account.blocked));
      wins.appendChild(b);
    }
    for (const { label, pool, w } of windowRows(account)) {
      if (pool) {
        const ph = h(`<div class="pu-pool"></div>`);
        setText(ph, pool);
        wins.appendChild(ph);
      }
      const extra = w.label === "Extra usage";
      const row = h(`<div class="pu-win"><div class="pu-wl"><span></span><small></small></div><div class="st-meter"><i></i></div><b class="pu-wp"></b></div>`);
      setText(row.querySelector(".pu-wl span"), label);
      // A window nothing has used yet has no reset to wait for.
      const reset = w.percent > 0 ? resetText(w.resetsAt) : "";
      setText(row.querySelector(".pu-wl small"), reset);
      setText(row.querySelector(".pu-wp"), `${w.percent}%`);
      row.querySelector(".st-meter").className = `st-meter lv-${extra ? "ok" : level(w.percent)}`;
      row.querySelector(".st-meter i").style.width = `${Math.min(100, w.percent)}%`;
      row.setAttribute("aria-label", `${w.label}: ${w.percent}% used${reset ? `. ${reset}` : ""}`);
      wins.appendChild(row);
    }
    // A sign-in to renew (src/usage.ts AccountQuota.signIn): say so plainly
    // and open the same sign-in as Settings, not a terminal command.
    if (account.signIn) {
      const row = h(`<div class="pu-signin"><span></span><button type="button" class="pu-rs-use"></button></div>`);
      setText(row.querySelector("span"), account.signIn === "missing" ? "Not signed in" : "Sign-in expired");
      setText(row.querySelector("button"), account.signIn === "missing" ? "Sign in" : "Sign in again");
      row.querySelector("button").addEventListener("click", (e) => { e.stopPropagation(); openPop?.close(); app.openAgentSignIn(account.provider, account.account); });
      wins.appendChild(row);
    } else if (account.error) {
      const e = h(`<div class="pu-err"></div>`);
      setText(e, `Usage unavailable: ${account.error}`);
      wins.appendChild(e);
    }
    if (account.resets?.length || account.resetsError) wins.appendChild(resetBlock(account, resets));
    box.appendChild(sec);
  }
  const foot = h(`<div class="st-foot pu-foot"><span class="pu-when"></span><button type="button" class="pu-hide pu-spend" title="Open Usage & Spend in Settings">Spend</button><button type="button" class="pu-hide" title="Show it again in Settings">Hide</button><button type="button" class="pu-refresh" aria-label="Refresh plan usage" title="Refresh">${REFRESH}</button></div>`);
  // Last data with a failed refresh: the bars are from the last good check,
  // and the foot says why the refresh failed.
  const when = report?.fetchedAt ? `Updated ${ago(report.fetchedAt)}` : "";
  setText(foot.querySelector(".pu-when"), report && problem ? sentence(problem) : when);
  foot.querySelector(".pu-spend").addEventListener("click", (e) => { e.stopPropagation(); openPop?.close(); app.navigate?.("/app/settings#spend"); });
  foot.querySelectorAll(".pu-hide")[1].addEventListener("click", (e) => { e.stopPropagation(); hide(); });
  foot.querySelector(".pu-refresh").addEventListener("click", (e) => { e.stopPropagation(); refresh(); });
  box.appendChild(foot);
  return box;
}
