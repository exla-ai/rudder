// The tour: Rudder's one first-run flow. app.js opens it once per device, the
// first time the home screen shows after signing in, and Settings > Show the
// tour opens it again. Each step pairs a few words with a scene: a small copy
// of the app's own screens, drawn with the app's tokens (tutorial.css), that
// plays what the step says once and then rests on its last frame. With
// reduced motion a scene shows that last frame straight away.
// Arrow keys, Enter and a swipe move through it; Escape or Skip closes it.
// Product events carry the step number and step id, nothing typed.
import { h, icon, setText, copyText } from "/app/render.js";
import { triggerHaptic } from "/app/feel.js";
import { ls, PLATFORM, coarse, track } from "/app/core.js";
import { harnessLogo } from "/app/harness-logos.js";
import { INSTALL_LINE, MAC_ICON } from "/app/mac-local.js";

// ?from=app: the site counts downloads that came from the app.
export const DOWNLOAD_MAC_URL = "https://rudder.exla.ai/download/mac?from=app";
export const PHONE_APP_URL = "https://apps.apple.com/app/rudder-steer-coding-agents/id6839510068";

// Finished or skipped on this device. Signing out clears it with the rest of
// rudder.* (app.js forgetAccount), so the next account here sees the tour too.
const SEEN_KEY = "rudder.tourSeen";
const ALT = /Mac/.test(navigator.platform) ? "Option" : "Alt";
// The Mac app handles these tab shortcuts. Browsers keep them for their own tabs.
const TAB_KEYS = PLATFORM === "mac";
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
// Every scene is drawn on a board this size and scaled to the stage. A
// narrow stage (a phone) gets a narrower board: the window scenes drop the
// sidebar, as the phone app has none, and the rest close up.
const BOARD_W = 560;
const BOARD_W_NARROW = 410;
const BOARD_H = 420;
const NARROW_STAGE = 520;

const PHONE_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="7" y="2.5" width="10" height="19" rx="2.5"/><path d="M11 18.5h2"/></svg>';
const TS_DOTS = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="5" r="2.3" opacity=".35"/><circle cx="12" cy="5" r="2.3" opacity=".35"/><circle cx="19" cy="5" r="2.3" opacity=".35"/><circle cx="5" cy="12" r="2.3"/><circle cx="12" cy="12" r="2.3"/><circle cx="19" cy="12" r="2.3"/><circle cx="5" cy="19" r="2.3" opacity=".35"/><circle cx="12" cy="19" r="2.3"/><circle cx="19" cy="19" r="2.3" opacity=".35"/></svg>';

/** The tour has not been finished or skipped on this device. */
export const tourDue = () => !ls.get(SEEN_KEY);

/* Scenes ------------------------------------------------------------- */

// The desktop app's window: the sidebar of projects and agents, then `main`.
// `agents` are the rudder project's rows: [title, status class, extra class].
function windowScene(main, agents, { cls = "" } = {}) {
  const rows = agents.map(([t, st, extra = ""]) =>
    `<div class="tw-ag ${st} ${extra}"><span class="dot"></span><span class="tw-agt">${t}</span></div>`).join("");
  return `<div class="tw ${cls}">
    <div class="tw-side">
      <div class="tw-lights"><i></i><i></i><i></i></div>
      <div class="tw-brand"><img src="/app/icon.svg" alt=""><b>Rudder</b></div>
      <div class="tw-label">Projects</div>
      <div class="tw-proj on">${icon("chevron")}<span>rudder</span></div>
      <div class="tw-ags">${rows}</div>
      <div class="tw-proj">${icon("chevron")}<span>wagerpals</span></div>
      <div class="tw-proj">${icon("chevron")}<span>rudder-site</span></div>
    </div>
    <div class="tw-main">${main}</div>
  </div>`;
}

function welcomeScene({ narrow }) {
  const here = PLATFORM === "mac" ? "mac" : PLATFORM === "ios" ? "phone" : "web";
  // The devices in a column left of the machine, or in a row above it.
  const at = narrow ? [[0, 22], [144, 22], [288, 22]] : [[20, 88], [20, 186], [20, 284]];
  const dev = (id, svg, label, i) =>
    `<div class="trw-dev${id === here ? " here" : ""}" style="left:${at[i][0]}px;top:${at[i][1]}px">${svg}<span>${label}</span></div>`;
  const lines = narrow
    ? ["M61 66 C 61 100, 205 96, 205 128", "M205 66 L 205 128", "M349 66 C 349 100, 205 96, 205 128"]
    : ["M150 112 C 196 112, 196 210, 236 210", "M150 210 L 236 210", "M150 308 C 196 308, 196 210, 236 210"];
  const agent = (logo, title, st, label, i) =>
    `<div class="trw-row ${st}" style="--i:${i}"><span class="dot live"></span><span class="trw-t">${title}</span><span class="trw-st">${label}</span>${harnessLogo(logo)}</div>`;
  return `<div class="tr-art tr-welcome">
    <div class="trw-glow"></div>
    <svg class="trw-lines" viewBox="0 0 ${narrow ? BOARD_W_NARROW : BOARD_W} ${BOARD_H}" aria-hidden="true">${lines.map((d) => `<path d="${d}"/>`).join("")}</svg>
    ${lines.map((d, i) => `<span class="trw-packet" style="offset-path:path('${d}');--i:${i}"></span>`).join("")}
    ${dev("mac", MAC_ICON, "Mac app", 0)}
    ${dev("phone", PHONE_ICON, "iPhone", 1)}
    ${dev("web", icon("globe"), "Browser", 2)}
    <div class="trw-machine">
      <div class="trw-head"><span class="trw-ic">${icon("server")}</span><b>Cloud machine</b><span class="pill s-working"><span class="dot live"></span>Running</span></div>
      <div class="trw-rows">
        ${agent("claude", "Phone app for agent control", "s-working", "Working", 0)}
        ${agent("codex", "Port scanner for the home", "s-working", "Working", 1)}
        ${agent("opencode", "Resume old sessions", "s-needs", "Needs input", 2)}
        ${agent("antigravity", "Landing page hero", "s-working", "Working", 3)}
      </div>
    </div>
  </div>`;
}

const START_TASK = "Add a dark mode toggle to Settings";

function startScene() {
  const card = (title, st, label, model, line, extra = "") => `<div class="trs-card ${st} ${extra}">
    <div class="trs-ct"><span class="dot${st === "s-working" ? " live" : ""}"></span><b>${title}</b></div>
    <div class="trs-cm"><span class="trs-st">${label}</span><span class="trs-tag">${model}</span></div>
    <div class="trs-cl">${line}</div></div>`;
  const main = `<div class="trs-head"><div class="trs-ht"><b>rudder</b><span>exla-ai/rudder @ main</span></div>
      <span class="tr-chip">${harnessLogo("claude")}<span>Opus 5.5</span></span></div>
    <div class="trs-sec">Working</div>
    <div class="trs-list">
      ${card(START_TASK, "s-working", "Working", "Claude · Opus 5.5", "Reading cloud/app/org.js", "trs-new")}
      ${card("Port scanner for the home", "s-working", "Working", "Codex · Sol 6.1", "Reading /proc/net/tcp6 for owner pids.")}
      ${card("Fix flaky Ctrl+W chord test", "s-needs", "Needs input", "Codex · Sol 6.1", "Can I run cargo test with network access?")}
    </div>
    <div class="trs-comp">
      <div class="trs-box"><span class="trs-clip">${icon("clip")}</span>
        <span class="trs-text"><span class="trs-typed"></span><span class="trs-caret"></span><span class="trs-ph">Start a new task</span></span>
        <span class="trs-send">${icon("up")}</span></div>
      <div class="trs-hint">Enter to start</div>
    </div>`;
  return `<div class="tr-art tr-start">${windowScene(main, [
    [START_TASK, "s-working", "trs-side-new"],
    ["Port scanner for the home", "s-working"],
    ["Fix flaky Ctrl+W chord test", "s-needs"],
  ])}</div>`;
}

// Types the task into the composer, sends it, and empties the box; the new
// agent's card (CSS, .trs-new) arrives as it empties.
function playStart(art, later) {
  const box = art.querySelector(".trs-box");
  const typed = art.querySelector(".trs-typed");
  const begin = 520;
  const per = 36;
  later(() => box.classList.add("typing"), begin - 120);
  for (let i = 1; i <= START_TASK.length; i += 1) later(() => setText(typed, START_TASK.slice(0, i)), begin + i * per);
  const sent = begin + START_TASK.length * per + 260;
  later(() => box.classList.add("sent"), sent);
  later(() => { setText(typed, ""); box.classList.remove("typing", "sent"); }, sent + 170);
}

function modelScene() {
  const tabs = [["claude", "Claude"], ["codex", "Codex"], ["opencode", "OpenCode"], ["antigravity", "Antigravity"]]
    .map(([id, label], i) => `<span class="trm-tab t${i}">${harnessLogo(id)}<span>${label}</span></span>`).join("");
  const list = (cls, names) => `<div class="trm-list ${cls}">${names.map((n, i) =>
    `<div class="trm-model${i === 0 ? " on" : ""}"><span>${n}</span><span class="trm-radio">${i === 0 ? icon("check") : ""}</span></div>`).join("")}</div>`;
  const main = `<div class="trs-head"><div class="trs-ht"><b>rudder</b><span>exla-ai/rudder @ main</span></div>
      <span class="tr-chip on">${harnessLogo("claude")}<span>Opus 5.5</span></span></div>
    <div class="trs-sec">Working</div>
    <div class="trs-list"><div class="trs-card s-working"><div class="trs-ct"><span class="dot"></span><b>${START_TASK}</b></div></div>
      <div class="trs-card s-working"><div class="trs-ct"><span class="dot"></span><b>Port scanner for the home</b></div></div></div>`;
  return `<div class="tr-art tr-model">${windowScene(main, [
    [START_TASK, "s-working"], ["Port scanner for the home", "s-working"], ["Fix flaky Ctrl+W chord test", "s-needs"],
  ], { cls: "dim" })}
    <div class="trm-sheet">
      <div class="trm-head"><b>Model for new agents</b>${icon("x")}</div>
      <div class="trm-tabs"><span class="trm-ind"></span>${tabs}</div>
      <div class="trm-accts"><span class="trm-acct">you@example.com <i class="p0">Max</i><i class="p1">Pro</i></span>
        <span class="trm-add">${icon("plus")}<span>Add account</span></span></div>
      <div class="trm-models">${list("l0", ["Opus 5.5", "Sonnet 5.5", "Haiku 5.5"])}${list("l1", ["Astra 6.3", "Sol 6.2", "Luna 6"])}</div>
      <div class="trm-effort"><span>Effort</span><i class="on">Auto</i><i>Low</i><i>Medium</i><i>High</i></div>
    </div>
  </div>`;
}

function subagentsScene() {
  const card = (title, kind, st, label, facts, i) => `<div class="tra-card ${st}" style="--i:${i}">
    <div class="tra-ct"><span class="dot${st === "s-working" ? " live" : ""}"></span><b>${title}</b></div>
    <div class="tra-cm"><span class="tra-st">${label}</span> · ${kind}</div>
    <div class="tra-cm">${facts}</div></div>`;
  const main = `<div class="tra-head"><b>Split up the settings screen</b><span class="s-working"><span class="dot live"></span>Working</span></div>
    <div class="tra-chat">
      <div class="tra-user">Break the settings screen into smaller pieces and check dark mode while you're at it.</div>
      <div class="tra-msg">On it. I'm handing three parts to subagents so they run side by side.</div>
    </div>
    <div class="tra-tray">
      ${card("Map the settings screens", "Explore", "s-working", "Working", "14 tool calls · 1m", 0)}
      ${card("Move colors to tokens", "General", "s-working", "Working", "9 tool calls · 52s", 1)}
      ${card("Check dark mode contrast", "Explore", "s-done", "Done", "6 tool calls · 40s", 2)}
    </div>
    <div class="tra-comp"><span class="tra-btn">${icon("agents")}<span class="tra-badge">3</span></span>
      <span class="tra-box">Message the agent</span></div>`;
  return `<div class="tr-art tr-subagents">${windowScene(main, [
    ["Split up the settings screen", "s-working", "on"], ["Port scanner for the home", "s-working"], ["Fix flaky Ctrl+W chord test", "s-needs"],
  ])}</div>`;
}

function phoneScene() {
  return `<div class="tr-art tr-phone">
    <div class="trp-preview">
      <div class="trp-bar">${icon("lock")}<span>rudder-home.tailnet.ts.net:3000</span></div>
      <div class="trp-page"><i class="w40"></i><i class="w90"></i><i class="w70"></i><div class="trp-blocks"><i></i><i></i></div></div>
      <div class="trp-ts">${TS_DOTS}<span>Private to your tailnet</span></div>
    </div>
    <div class="trp-phone"><div class="trp-screen">
      <div class="trp-status"><b>9:41</b><span class="trp-island"></span><span class="trp-sig"><i></i><i></i><i></i></span></div>
      <div class="trp-banner"><img src="/app/icon.svg" alt=""><div><b>Fix flaky Ctrl+W test needs you</b><span>Can I run cargo test with network access?</span></div></div>
      <div class="trp-head">${icon("back")}<div><b>Fix flaky Ctrl+W test</b>
        <span class="trp-state"><span class="s-needs trp-s0"><span class="dot"></span>Needs input</span><span class="s-working trp-s1"><span class="dot live"></span>Working</span></span></div></div>
      <div class="trp-chat">
        <div class="trp-msg">The chord test fetches a crate before it runs.</div>
        <div class="trp-ask">
          <div class="trp-q">Can I run <code>cargo test</code> with network access?</div>
          <div class="trp-btns"><span class="trp-allow">Allow<i class="trp-tap"></i></span><span class="trp-deny">Deny</span></div>
          <div class="trp-done">${icon("check")}<span>Allowed</span></div>
        </div>
        <div class="trp-tool">${icon("terminal")}<b>Bash</b><span>cargo test</span></div>
        <div class="trp-prev"><span>Previews</span><span class="trp-chip">${icon("globe")}<b>board</b><i>:3000</i></span></div>
      </div>
      <div class="trp-comp">Message the agent</div>
    </div></div>
  </div>`;
}

const MOD_LABEL = /Mac|iPhone|iPad|iPod/.test(navigator.platform) ? "Cmd" : "Ctrl";
const MOD_SYM = MOD_LABEL === "Cmd" ? "⌘" : "Ctrl";
const ALT_SYM = ALT === "Option" ? "⌥" : "Alt";

let tourAudioCtx = null;
function playShortcutChime(slot = 0, complete = false) {
  triggerHaptic(complete ? "success" : "tap");
  try { navigator.vibrate?.(complete ? [14, 36, 22] : 12); } catch {}
  const Ctor = window.AudioContext || window.webkitAudioContext;
  if (!Ctor) return;
  try {
    if (!tourAudioCtx) tourAudioCtx = new Ctor();
    if (tourAudioCtx.state === "suspended") void tourAudioCtx.resume();
    const ctx = tourAudioCtx;
    const t0 = ctx.currentTime;
    const notes = complete
      ? [[523.25, 0, 0.22], [659.25, 0.055, 0.22], [783.99, 0.11, 0.24], [1174.66, 0.17, 0.34]]
      : [
          [[587.33, 0, 0.19], [880, 0.045, 0.24]],
          [[659.25, 0, 0.19], [987.77, 0.045, 0.24]],
          [[783.99, 0, 0.19], [1174.66, 0.045, 0.24]],
        ][slot % 3];
    for (const [freq, delay, dur] of notes) {
      const osc = ctx.createOscillator();
      const sub = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(freq, t0 + delay);
      sub.type = "triangle";
      sub.frequency.setValueAtTime(freq * 2, t0 + delay);
      const subGain = ctx.createGain();
      subGain.gain.setValueAtTime(0.18, t0 + delay);
      gain.gain.setValueAtTime(0.0001, t0 + delay);
      gain.gain.linearRampToValueAtTime(complete ? 0.095 : 0.08, t0 + delay + 0.008);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + delay + dur);
      osc.connect(gain);
      sub.connect(subGain);
      subGain.connect(gain);
      gain.connect(ctx.destination);
      osc.start(t0 + delay);
      sub.start(t0 + delay);
      osc.stop(t0 + delay + dur + 0.02);
      sub.stop(t0 + delay + dur + 0.02);
    }
  } catch {}
}

const KEY_DRILLS = [
  { id: "switch", label: "Switch agents", keys: [ALT_SYM, "]"], aria: `${ALT} plus right bracket` },
  { id: "palette", label: "Command palette", keys: [MOD_SYM, "K"], aria: `${MOD_LABEL} plus K` },
  { id: "triage", label: "Needs you triage", keys: [ALT_SYM, "N"], aria: `${ALT} plus N` },
];

// Interactive shortcut playground: press real keys or click keycaps to trigger
// live UI highlights on the stage, haptic feedback, and a soft chime.
function keysScene() {
  const AGENTS = [
    ["Phone app for agent control", "s-working", "Claude · Opus 5.5"],
    ["Port scanner for the home", "s-working", "Codex · Sol 6.2"],
    ["Fix flaky Ctrl+W chord test", "s-needs", "Needs your approval"],
  ];
  const titles = AGENTS.map(([t, , sub], i) => `<div class="trk-t${i === 0 ? " on" : ""}" data-idx="${i}"><b>${t}</b><span>${sub}</span></div>`).join("");
  const main = `<div class="trk-live-pill" hidden><span class="trk-spark">✦</span><span class="trk-live-txt"></span></div>
    <div class="trk-head">${titles}</div>
    <div class="trk-chat"><i class="w80"></i><i class="w60"></i><i class="w90"></i><i class="w40"></i></div>
    <div class="trk-palette" hidden>
      <div class="trk-pal-search">${icon("search")}<span>Jump to agent, project, or action...</span><kbd>Esc</kbd></div>
      <div class="trk-pal-row on">${icon("inbox")}<span>Triage Needs you (1)</span><kbd>${ALT_SYM} N</kbd></div>
      <div class="trk-pal-row">${icon("diff")}<span>Changes walkthrough</span><kbd>${ALT_SYM} D</kbd></div>
      <div class="trk-pal-row">${icon("branch")}<span>Branch agent</span><kbd>/fork</kbd></div>
    </div>
    <div class="trk-triage" hidden>
      <div class="trk-tri-top"><span class="pill s-needs"><span class="dot"></span>Needs you · 1 of 1</span><kbd>1..9</kbd></div>
      <b>Allow <code>cargo test</code> with network access?</b>
      <div class="trk-tri-btns"><span class="on">1 Allow</span><span>2 Deny</span></div>
    </div>
    <div class="trk-comp">Message the agent</div>`;
  const mod = (sym, word) => sym.length === 1
    ? `<span class="trk-sym">${sym}</span><span class="trk-word">${word}</span>`
    : `<span class="trk-word">${word}</span>`;
  const keyDeck = `<div class="trk-deck">
    <button type="button" class="trk-combo" data-drill="switch" aria-label="Try ${KEY_DRILLS[0].label}: ${KEY_DRILLS[0].aria}">
      <span class="trk-key trk-mod">${mod(ALT_SYM, ALT.toLowerCase())}</span><span class="trk-key">]</span>
    </button>
    <button type="button" class="trk-combo" data-drill="palette" aria-label="Try ${KEY_DRILLS[1].label}: ${KEY_DRILLS[1].aria}">
      <span class="trk-key trk-mod">${mod(MOD_SYM, MOD_LABEL.toLowerCase())}</span><span class="trk-key">K</span>
    </button>
    <button type="button" class="trk-combo" data-drill="triage" aria-label="Try ${KEY_DRILLS[2].label}: ${KEY_DRILLS[2].aria}">
      <span class="trk-key trk-mod">${mod(ALT_SYM, ALT.toLowerCase())}</span><span class="trk-key">N</span>
    </button>
  </div>`;
  return `<div class="tr-art tr-keys interactive" style="--ag-idx:0">${windowScene(main, AGENTS.map(([t, st], i) => [t, st, i === 0 ? "on" : ""]), { cls: "keys interactive" })}${keyDeck}</div>`;
}

/* Steps -------------------------------------------------------------- */

function linkButton(svg, label, href, onClick) {
  const a = h(`<a class="btn tr-dl" target="_blank" rel="noopener noreferrer">${svg}<span></span></a>`);
  setText(a.querySelector("span"), label);
  a.href = href;
  // app.js sends a new-tab link to the default browser in the Mac and iPhone apps.
  a.addEventListener("click", onClick);
  return a;
}

// The terminal's install line, copied with a click. A toast would sit under
// the tour, so the button says Copied itself.
function installLine() {
  const b = h(`<button type="button" class="tr-cmd" aria-label="Copy the command that installs Rudder in a terminal">
    <span class="tr-cmd-ic">${icon("terminal")}</span><code></code><span class="tr-cmd-st">${icon("copy")}</span></button>`);
  setText(b.querySelector("code"), INSTALL_LINE);
  const st = b.querySelector(".tr-cmd-st");
  let reset = 0;
  b.addEventListener("click", async () => {
    if (!(await copyText(INSTALL_LINE))) return;
    track("install_cli_copied", { from: "tour" });
    st.replaceChildren(h(`<span role="status">Copied</span>`));
    b.classList.add("done");
    clearTimeout(reset);
    reset = setTimeout(() => { st.innerHTML = icon("copy"); b.classList.remove("done"); }, 1800);
  });
  return b;
}

const STEPS = [
  {
    id: "welcome",
    title: "Your agents keep working",
    body: "Run Claude Code, Codex, OpenCode, or Antigravity on your own cloud machine. Close your laptop and they finish the job.",
    scene: welcomeScene,
  },
  {
    id: "start",
    title: "Run tasks in parallel",
    body: "Open a project, describe what you want built, and press Enter. Spin up as many isolated agents at once as you need.",
    scene: startScene,
    play: playStart,
  },
  {
    id: "model",
    title: "Start with one agent subscription",
    body: "Connect whichever coding agent you already use. You can switch models anytime or add extra accounts later.",
    scene: modelScene,
  },
  {
    id: "subagents",
    title: "See subagents work live",
    body: "When an agent delegates subtasks in parallel, open the tray beside the message bar to watch each worker live.",
    scene: subagentsScene,
  },
  {
    id: "keys",
    title: "Try the shortcuts live",
    body: "Press a shortcut on your keyboard (or click it below) to feel how fast you can jump around.",
    scene: keysScene,
    interactiveKeys: true,
    when: () => !coarse,
  },
  {
    id: "anywhere",
    title: "Steer from your Mac or iPhone",
    body: "Your phone, the Mac app, and any browser stay in sync. Answer a question from anywhere and keep shipping.",
    scene: phoneScene,
    // The ways in besides this one.
    actions: () => {
      const links = [];
      if (!PLATFORM) {
        links.push(linkButton(MAC_ICON, "Download for Mac", DOWNLOAD_MAC_URL, () => track("download_mac_clicked", { from: "tour" })));
      }
      if (PLATFORM !== "ios") {
        links.push(linkButton(PHONE_ICON, "Get the iPhone app", PHONE_APP_URL, () => track("phone_link_opened", { kind: "app", from: "tour" })));
      }
      const out = links.length ? [h(`<div class="tr-links"></div>`)] : [];
      out[0]?.append(...links);
      out.push(installLine());
      return out;
    },
  },
];

/* The tour ----------------------------------------------------------- */

let current = null;

/**
 * Opens the tour over the app. `again`: from Settings, so its close button
 * says Close and it ends on Done.
 */
export function openTour({ again = false } = {}) {
  if (current) return;
  const steps = STEPS.filter((s) => !s.when || s.when());
  const total = steps.length;
  const opener = document.activeElement;
  const dlg = h(`<dialog class="tour" aria-labelledby="tr-title" aria-describedby="tr-body">
    <div class="tr-shell">
      <div class="tr-top"><button type="button" class="tr-skip"></button></div>
      <div class="tr-stage" aria-hidden="true"><div class="tr-fit"></div></div>
      <div class="tr-side">
        <div class="tr-copy">
          <p class="tr-count"></p>
          <h2 class="tr-title" id="tr-title"></h2>
          <p class="tr-body" id="tr-body"></p>
          <div class="tr-acts"></div>
        </div>
        <div class="tr-nav">
          <div class="tr-prog"></div>
          <div class="tr-btns">
            <button type="button" class="btn tr-back">${icon("back")}<span>Back</span></button>
            <button type="button" class="btn accent tr-next"><span class="tr-next-l"></span>${coarse ? "" : `<kbd aria-hidden="true">↵</kbd>`}</button>
          </div>
        </div>
      </div>
    </div>
  </dialog>`);
  if (PLATFORM === "mac") dlg.classList.add("mac");
  const shell = dlg.querySelector(".tr-shell");
  const stage = dlg.querySelector(".tr-stage");
  const fit = dlg.querySelector(".tr-fit");
  const copy = dlg.querySelector(".tr-copy");
  const count = dlg.querySelector(".tr-count");
  const titleEl = dlg.querySelector(".tr-title");
  const bodyEl = dlg.querySelector(".tr-body");
  const acts = dlg.querySelector(".tr-acts");
  const prog = dlg.querySelector(".tr-prog");
  const back = dlg.querySelector(".tr-back");
  const next = dlg.querySelector(".tr-next");
  const skip = dlg.querySelector(".tr-skip");
  setText(skip, again ? "Close" : "Skip");
  // The step dots: a pointer can jump with them; keys use the arrows.
  const dots = steps.map((s, i) => {
    const d = h(`<button type="button" class="tr-dot" tabindex="-1"></button>`);
    d.setAttribute("aria-label", `Step ${i + 1}: ${s.title}`);
    d.addEventListener("click", () => go(i));
    prog.appendChild(d);
    return d;
  });

  let at = -1;
  let timers = [];
  let stepAbort = null;
  const later = (fn, ms) => { timers.push(setTimeout(fn, ms)); };

  function mountKeysPlayground(art) {
    stepAbort?.abort();
    stepAbort = new AbortController();
    const { signal } = stepAbort;
    const done = new Set();
    let agentIdx = 0;

    const wrap = h(`<div class="tr-drills" role="group" aria-label="Interactive shortcuts">
      <div class="tr-drills-list"></div>
      <div class="tr-drills-status" role="status" aria-live="polite">0 of 3 tried · press keys or click</div>
    </div>`);
    const listEl = wrap.querySelector(".tr-drills-list");
    const statusEl = wrap.querySelector(".tr-drills-status");
    const rows = new Map();

    for (const d of KEY_DRILLS) {
      const row = h(`<button type="button" class="tr-drill" data-drill="${d.id}">
        <span class="tr-drill-check" aria-hidden="true">${icon("check")}</span>
        <span class="tr-drill-label"></span>
        <span class="tr-drill-keys">${d.keys.map((k) => `<kbd>${k}</kbd>`).join("")}</span>
      </button>`);
      setText(row.querySelector(".tr-drill-label"), d.label);
      row.addEventListener("click", () => fire(d.id, 1), { signal });
      listEl.appendChild(row);
      rows.set(d.id, row);
    }
    acts.replaceChildren(wrap);
    acts.hidden = false;

    for (const btn of art.querySelectorAll(".trk-combo")) {
      btn.addEventListener("click", () => fire(btn.dataset.drill, 1), { signal });
    }

    function flashPill(text) {
      const pill = art.querySelector(".trk-live-pill");
      if (!pill) return;
      setText(pill.querySelector(".trk-live-txt"), text);
      pill.hidden = false;
      pill.classList.remove("pop");
      void pill.offsetWidth;
      pill.classList.add("pop");
    }

    function fire(id, dir = 1) {
      const idx = KEY_DRILLS.findIndex((d) => d.id === id);
      if (idx < 0) return;
      const wasComplete = done.size === KEY_DRILLS.length;
      done.add(id);
      const justCompleted = !wasComplete && done.size === KEY_DRILLS.length;
      playShortcutChime(idx, justCompleted);

      const palette = art.querySelector(".trk-palette");
      const triage = art.querySelector(".trk-triage");
      if (id === "switch") {
        if (palette) palette.hidden = true;
        if (triage) triage.hidden = true;
        agentIdx = (agentIdx + dir + 3) % 3;
        art.style.setProperty("--ag-idx", String(agentIdx));
        art.querySelectorAll(".tw-ag").forEach((el, i) => el.classList.toggle("on", i === agentIdx));
        art.querySelectorAll(".trk-t").forEach((el, i) => el.classList.toggle("on", i === agentIdx));
        const names = ["Phone app", "Port scanner", "Fix flaky test"];
        flashPill(`Jumped to ${names[agentIdx]}`);
      } else if (id === "palette") {
        if (triage) triage.hidden = true;
        if (palette) {
          palette.hidden = false;
          palette.classList.remove("pop");
          void palette.offsetWidth;
          palette.classList.add("pop");
        }
        flashPill("Command palette ready");
      } else if (id === "triage") {
        if (palette) palette.hidden = true;
        if (triage) {
          triage.hidden = false;
          triage.classList.remove("pop");
          void triage.offsetWidth;
          triage.classList.add("pop");
        }
        flashPill("Needs you triage open");
      }

      const combo = art.querySelector(`.trk-combo[data-drill="${id}"]`);
      if (combo) {
        combo.classList.add("done");
        combo.classList.remove("hit");
        void combo.offsetWidth;
        combo.classList.add("hit");
      }
      const row = rows.get(id);
      if (row) {
        row.classList.add("done");
        row.classList.remove("hit");
        void row.offsetWidth;
        row.classList.add("hit");
      }

      if (done.size === KEY_DRILLS.length) {
        statusEl.classList.add("all-done");
        setText(statusEl, "✦ All 3 nailed! Press Enter to continue");
      } else {
        setText(statusEl, `${done.size} of ${KEY_DRILLS.length} tried · keep going!`);
      }
      track("tutorial_shortcut_tried", { id, completed: done.size });
    }

    window.addEventListener("keydown", (e) => {
      if (e.repeat) return;
      if (e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey && (e.code === "BracketRight" || e.code === "BracketLeft")) {
        e.preventDefault();
        e.stopPropagation();
        fire("switch", e.code === "BracketRight" ? 1 : -1);
        return;
      }
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.code === "KeyK") {
        e.preventDefault();
        e.stopPropagation();
        fire("palette", 1);
        return;
      }
      const altN = e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey && e.code === "KeyN";
      const modShiftU = (e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey && e.code === "KeyU";
      if (altN || modShiftU) {
        e.preventDefault();
        e.stopPropagation();
        fire("triage", 1);
      }
    }, { capture: true, signal });
  }

  // Scale the board to the stage, never past 1.3x. Crossing into or out of
  // a narrow stage draws the scene again on the other board.
  let narrow = false;
  const fitBoard = () => {
    const wide = stage.clientWidth >= NARROW_STAGE;
    if (at >= 0 && wide === narrow) { narrow = !wide; showScene(steps[at], 0); }
    narrow = !wide;
    const w = narrow ? BOARD_W_NARROW : BOARD_W;
    const s = Math.min(stage.clientWidth / w, stage.clientHeight / BOARD_H, 1.3);
    if (!(s > 0)) return;
    fit.style.setProperty("--bw", `${w}px`);
    fit.style.setProperty("--s", s.toFixed(4));
  };
  const ro = new ResizeObserver(fitBoard);
  ro.observe(stage);

  // The step's scene in place of the last one, sliding in from `dir` (0: no motion).
  function showScene(step, dir) {
    timers.forEach(clearTimeout);
    timers = [];
    stepAbort?.abort();
    stepAbort = null;
    const motion = dir !== 0 && !reducedMotion.matches;
    for (const old of fit.querySelectorAll(".tr-art")) {
      if (!motion) { old.remove(); continue; }
      old.classList.add("leaving");
      old.style.setProperty("--dir", String(dir));
      setTimeout(() => old.remove(), 320);
    }
    const art = h(step.scene({ narrow }));
    art.classList.toggle("narrow", narrow);
    if (motion) {
      art.classList.add("entering");
      art.style.setProperty("--dir", String(dir));
    }
    fit.appendChild(art);
    if (step.interactiveKeys) mountKeysPlayground(art);
    if (!reducedMotion.matches) step.play?.(art, later);
  }

  function go(i) {
    if (i < 0 || i >= total || i === at) return;
    const dir = i > at ? 1 : -1;
    const first = at < 0;
    at = i;
    const step = steps[i];

    setText(count, `${i + 1} of ${total}`);
    setText(titleEl, step.title);
    setText(bodyEl, step.body);
    if (!step.interactiveKeys) {
      acts.replaceChildren(...(step.actions?.() || []));
      acts.hidden = !acts.children.length;
    }
    dots.forEach((d, n) => { d.classList.toggle("done", n < i); d.classList.toggle("on", n === i); });
    const last = i === total - 1;
    setText(next.querySelector(".tr-next-l"), last ? (again ? "Done" : "Start using Rudder") : "Next");
    if (back.contains(document.activeElement) && i === 0) next.focus();
    back.classList.toggle("off", i === 0);
    back.tabIndex = i === 0 ? -1 : 0;
    shell.style.setProperty("--pan", String(i));

    showScene(step, first ? 0 : dir);
    if (!first && !reducedMotion.matches) {
      copy.classList.remove("swap");
      void copy.offsetWidth;
      copy.classList.add("swap");
    }
    track("tutorial_step", { step: i + 1, steps: total, id: step.id, again });
  }

  let closing = false;
  function finish(done) {
    if (closing) return;
    closing = true;
    ls.set(SEEN_KEY, true);
    if (done) track("tutorial_completed", { steps: total, again });
    else track("tutorial_skipped", { step: at + 1, steps: total, id: steps[at].id, again });
    if (reducedMotion.matches) { dlg.close(); return; }
    dlg.classList.add("closing");
    setTimeout(() => dlg.close(), 260);
  }

  next.addEventListener("click", () => (at === total - 1 ? finish(true) : go(at + 1)));
  back.addEventListener("click", () => go(at - 1));
  skip.addEventListener("click", () => finish(false));
  dlg.addEventListener("keydown", (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
    if (e.key === "ArrowRight") { e.preventDefault(); if (at < total - 1) go(at + 1); }
    else if (e.key === "ArrowLeft") { e.preventDefault(); go(at - 1); }
    // Enter on a button or link is that button's; anywhere else it is Next.
    else if (e.key === "Enter" && !e.target.closest("button, a")) { e.preventDefault(); next.click(); }
  });
  // Escape: the same as Skip.
  dlg.addEventListener("cancel", (e) => { e.preventDefault(); finish(false); });
  // A swipe across the stage on a touch screen.
  let touch = null;
  stage.addEventListener("pointerdown", (e) => { if (e.pointerType === "touch") touch = { x: e.clientX, y: e.clientY }; });
  stage.addEventListener("pointerup", (e) => {
    if (!touch) return;
    const dx = e.clientX - touch.x;
    const dy = e.clientY - touch.y;
    touch = null;
    if (Math.abs(dx) < 48 || Math.abs(dx) < Math.abs(dy) * 1.3) return;
    if (dx < 0 && at < total - 1) go(at + 1);
    else if (dx > 0) go(at - 1);
  });
  stage.addEventListener("pointercancel", () => { touch = null; });

  dlg.addEventListener("close", () => {
    timers.forEach(clearTimeout);
    stepAbort?.abort();
    ro.disconnect();
    dlg.remove();
    current = null;
    if (opener?.isConnected) opener.focus?.();
  });

  current = dlg;
  document.body.appendChild(dlg);
  dlg.showModal();
  fitBoard();
  go(0);
  // Enter is Next from the start. A touch screen has no keys to press: the
  // title takes focus instead of Skip, so nothing shows a focus ring.
  if (coarse) { titleEl.tabIndex = -1; titleEl.focus(); } else next.focus();
  track("tutorial_viewed", { steps: total, again });
}
