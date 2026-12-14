// Your Wrapped: the year with your agents, full screen, with a soundtrack
// made from that year (wrapped-music.js). Settings opens it (WrappedCard).
//
// The cloud machine reads its agents' logs (cloud/worker/wrapped.mjs); the
// first read of a busy machine takes a minute, so the overlay opens at once
// with the music already playing and shows the read's progress. Slides come
// from wrapped-story.js and move on the bar line of the music: tap or arrow
// keys to move, hold to pause, Esc to leave.
import { h, icon, setText } from "/app/render.js";
import { api, NATIVE, toast, track } from "/app/core.js";
import { buildStory, compact, hourWords, int, topWords, usd } from "/app/wrapped-story.js";
import { createMusic } from "/app/wrapped-music.js";
import { UpdateNow } from "/app/home-update.js";

// Each slide's colour field: a base and four glowing shapes.
const THEMES = {
  dusk: ["#0b0820", "#ff5e7e", "#7a3cff", "#ff9a3c", "#3a1f8f"],
  ink: ["#04060c", "#1d4b8f", "#0e8c96", "#4a35b0", "#0b2442"],
  forest: ["#03130e", "#13c47d", "#0b7a66", "#b8f05a", "#07402f"],
  ember: ["#170704", "#ff4d1c", "#ffb02e", "#c2154a", "#4a120a"],
  studio: ["#09090c", "#e07a55", "#14b886", "#5b8def", "#9b7bff"],
  electric: ["#050418", "#35e8ff", "#5b5bff", "#ff3df2", "#16168a"],
  violet: ["#0e051e", "#a259ff", "#ff7ad9", "#4a25b5", "#2a1160"],
  midnight: ["#02030a", "#2342ff", "#00c8ff", "#7a1fff", "#0b1250"],
  sunrise: ["#190a05", "#e0a030", "#ff7a59", "#e0306f", "#5a1f10"],
  gold: ["#120b02", "#d99a10", "#ff8a1c", "#a8641a", "#5a3a00"],
  steel: ["#05080c", "#4f86b8", "#2f5578", "#6f8fa8", "#162434"],
  aurora: ["#020b10", "#19e6c1", "#3a7bff", "#b4ff6a", "#0a3a4a"],
};

const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
const POLL_MS = 1200;

/** The Settings card that opens it. */
export function WrappedCard() {
  const year = new Date().getFullYear();
  const el = h(`<button type="button" class="wr-card">
    <span class="wr-card-glow" aria-hidden="true"></span>
    <span class="wr-card-text">
      <span class="wr-card-kicker">Rudder Wrapped</span>
      <span class="wr-card-title"></span>
      <span class="wr-card-sub">Your year with your agents, with a soundtrack made from it. Sound on.</span>
    </span>
    <span class="wr-card-play" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M8 5.5v13l11-6.5z" fill="currentColor"/></svg></span>
  </button>`);
  setText(el.querySelector(".wr-card-title"), `Your ${year} Wrapped`);
  el.addEventListener("click", () => openWrapped({ year, opener: el }));
  return { el };
}

// Full screen for the story. The Mac app puts its whole window in macOS full
// screen (mac/App/AppWebView.swift `windowFullScreen`) and answers each change
// with rudderWindowFullScreen; a browser takes the overlay itself full screen.
// An iPhone's web view has neither, and the overlay already covers it.
function fullScreen(root, changed) {
  if (window.RUDDER_NATIVE?.windowFullScreen === true) {
    let on = false;
    const post = (body) => window.webkit.messageHandlers.rudder.postMessage({ type: "windowFullScreen", ...body });
    window.rudderWindowFullScreen = (state) => { on = state.on === true; changed(); };
    return {
      available: true,
      get on() { return on; },
      enter: () => post({ on: true }),
      toggle: () => post({ on: !on }),
      // Out of a full screen Wrapped made; one the window was already in stays.
      leave: () => { delete window.rudderWindowFullScreen; post({ on: false, restore: true }); },
    };
  }
  const request = () => root.requestFullscreen({ navigationUI: "hide" });
  document.addEventListener("fullscreenchange", changed);
  return {
    available: document.fullscreenEnabled,
    get on() { return document.fullscreenElement === root; },
    enter: () => request().catch(() => changed()),
    toggle: () => {
      if (document.fullscreenElement) void document.exitFullscreen();
      else request().catch((err) => toast(err?.message || "Full screen is not available here", { error: true }));
    },
    leave: () => {
      document.removeEventListener("fullscreenchange", changed);
      if (document.fullscreenElement === root) void document.exitFullscreen();
    },
  };
}

export function openWrapped({ year = new Date().getFullYear(), opener = null } = {}) {
  // Sound needs the gesture that got us here, so the music starts now.
  const music = createMusic();
  void music.start();
  track("wrapped_opened", { year });
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;

  const root = h(`<div class="wr" role="dialog" aria-modal="true">
    <canvas class="wr-bg" aria-hidden="true"></canvas>
    <div class="wr-grain" aria-hidden="true"></div>
    <div class="wr-top">
      <div class="wr-progress" aria-hidden="true"></div>
      <div class="wr-tools">
        <button type="button" class="wr-tool wr-mute" aria-label="Mute"></button>
        <button type="button" class="wr-tool wr-full" aria-label="Full screen"></button>
        <button type="button" class="wr-tool wr-close" aria-label="Close">${icon("x")}</button>
      </div>
    </div>
    <div class="wr-stage" aria-live="polite"></div>
    <div class="wr-hint" aria-hidden="true">Tap to go on · hold to pause</div>
  </div>`);
  root.setAttribute("aria-label", `Your ${year} Wrapped`);
  root.tabIndex = -1;
  const stage = root.querySelector(".wr-stage");
  const progress = root.querySelector(".wr-progress");
  const muteBtn = root.querySelector(".wr-mute");
  const fullBtn = root.querySelector(".wr-full");
  document.body.appendChild(root);
  document.documentElement.classList.add("wr-open");
  requestAnimationFrame(() => root.classList.add("on"));
  root.focus();

  const bg = background(root.querySelector(".wr-bg"));
  bg.setTheme("dusk");
  const offBeat = music.onBeat((b) => {
    bg.pulse(b.bar ? 1 : 0.55);
    root.style.setProperty("--wr-beat", String(b.beat % 2));
    onBeat(b);
  });

  let muted = false;
  const paintMute = () => {
    muteBtn.innerHTML = muted ? SPEAKER_OFF : SPEAKER_ON;
    muteBtn.setAttribute("aria-label", muted ? "Unmute" : "Mute");
  };
  paintMute();
  muteBtn.addEventListener("click", () => { muted = !muted; music.setMuted(muted); paintMute(); });
  const full = fullScreen(root, () => paintFull());
  const paintFull = () => {
    fullBtn.innerHTML = full.on ? SHRINK : EXPAND;
    fullBtn.setAttribute("aria-label", full.on ? "Leave full screen" : "Full screen");
  };
  paintFull();
  fullBtn.hidden = !full.available;
  fullBtn.addEventListener("click", () => full.toggle());
  // Straight to full screen, inside the click that opened it.
  if (full.available) full.enter();
  root.querySelector(".wr-close").addEventListener("click", () => close());

  let story = null;
  let index = -1;
  let slideEl = null;
  let elapsed = 0; // seconds into the current slide, paused time excluded
  let held = false;
  let waiting = false; // a guess waits for its answer
  let closed = false;
  let soloStep = -1;
  let lastFrame = performance.now();
  let polling = null;
  let lastProfile = null;
  let lastJoined = null;

  /* Loading ------------------------------------------------------------ */

  const loading = h(`<section class="wr-slide wr-loading">
    <div class="wr-kicker wr-in">Rudder Wrapped</div>
    <div class="wr-eq wr-in" aria-hidden="true">${"<span></span>".repeat(9)}</div>
    <h2 class="wr-loading-title wr-in">Mixing your year</h2>
    <p class="wr-line wr-loading-line wr-in">Asking your cloud machine for its agents' logs.</p>
    <p class="wr-sub wr-in">The first mix reads every log your agents wrote, which takes a minute on a busy machine. After that it opens in seconds.</p>
  </section>`);
  stage.appendChild(loading);
  slideEl = loading;
  enter(loading);

  async function poll(refresh = false) {
    try {
      const res = await api(`/api/app/wrapped?year=${year}&tz=${encodeURIComponent(tz)}${refresh ? "&refresh=1" : ""}`);
      if (closed) return;
      if (res.state === "building") {
        const line = loading.querySelector(".wr-loading-line");
        setText(line, res.total > 0 ? `Reading ${int(res.done)} of ${int(res.total)} agent logs.` : "Finding your agents' logs.");
        polling = setTimeout(() => poll(), POLL_MS);
        return;
      }
      begin(res.profile, res.joinedAt);
    } catch (err) {
      if (closed) return;
      showError(err);
    }
  }
  void poll();

  function showError(err) {
    const box = h(`<section class="wr-slide wr-error">
      <div class="wr-kicker wr-in">Rudder Wrapped</div>
      <h2 class="wr-title wr-in">Your year isn't ready</h2>
      <p class="wr-line wr-in"></p>
      <div class="wr-actions wr-in"><button type="button" class="wr-btn wr-retry">Try again</button><button type="button" class="wr-btn ghost wr-leave">Close</button></div>
    </section>`);
    setText(box.querySelector(".wr-line"), err?.message || "Something went wrong.");
    const retry = () => { swap(loading); void poll(true); };
    if (err?.needsUpdate) {
      // A machine on an older Rudder can't make one yet: update it here.
      box.querySelector(".wr-retry").hidden = true;
      const updater = UpdateNow({ onDone: retry });
      updater.el.classList.add("wr-in", "wr-update");
      box.querySelector(".wr-actions").before(updater.el);
    }
    box.querySelector(".wr-retry").addEventListener("click", retry);
    box.querySelector(".wr-leave").addEventListener("click", () => close());
    swap(box);
  }

  function begin(profile, joinedAt) {
    if (!profile?.totals?.activeDays) {
      const box = h(`<section class="wr-slide wr-error">
        <div class="wr-kicker wr-in">Rudder Wrapped</div>
        <h2 class="wr-title wr-in">Not much to mix yet</h2>
        <p class="wr-line wr-in">Your cloud machine has no agent work from this year. Run a few chats, then come back for your Wrapped.</p>
        <div class="wr-actions wr-in"><button type="button" class="wr-btn wr-leave">Close</button></div>
      </section>`);
      box.querySelector(".wr-leave").addEventListener("click", () => close());
      swap(box);
      return;
    }
    lastProfile = profile;
    lastJoined = joinedAt;
    story = buildStory(profile, { joinedAt });
    music.setYear(story.music);
    progress.replaceChildren(...story.slides.map(() => h(`<span><i></i></span>`)));
    go(0);
  }

  /* Slides --------------------------------------------------------------- */

  function swap(next) {
    const prev = slideEl;
    slideEl = next;
    if (prev) {
      prev.classList.add("out");
      setTimeout(() => prev.remove(), reducedMotion ? 0 : 520);
    }
    stage.appendChild(next);
    enter(next);
  }

  function enter(el) {
    [...el.querySelectorAll(".wr-in")].forEach((n, i) => n.style.setProperty("--i", String(i)));
    requestAnimationFrame(() => requestAnimationFrame(() => el.classList.add("shown")));
  }

  function go(n) {
    if (!story || n < 0 || n >= story.slides.length || closed) return;
    const first = index === -1;
    if (story.slides[index]?.id === "lineup") music.solo(null);
    index = n;
    elapsed = 0;
    soloStep = -1;
    const spec = story.slides[n];
    waiting = Boolean(spec.guess) && !spec.answered;
    music.setSection(spec.section, spec.bars);
    if (!first) music.accent("whoosh");
    bg.setTheme(spec.theme);
    root.dataset.slide = spec.id;
    [...progress.children].forEach((seg, i) => seg.classList.toggle("done", i < n));
    const el = renderSlide(spec);
    swap(el);
    if (spec.id === "summary") track("wrapped_finished", { year });
  }

  const next = () => go(index + 1);
  const prev = () => go(Math.max(0, index - 1));

  function slideSeconds(spec) {
    return (spec.bars * 4 * 60) / music.bpm;
  }

  function onBeat(b) {
    if (!story || index < 0 || closed) return;
    const spec = story.slides[index];
    if (spec.id === "lineup" && b.bar && !held) {
      // One bar per agent: its row lights up and its instrument comes forward.
      const tracks = slideEl.querySelectorAll(".wr-track");
      soloStep += 1;
      tracks.forEach((t, i) => t.classList.toggle("solo", i === soloStep));
      const pick = spec.viz.tracks[soloStep];
      music.solo(pick ? pick.id : null);
    }
    if (spec.viz?.type === "lanes") {
      const lanes = slideEl.querySelectorAll(".wr-lane");
      lanes.forEach((l) => l.classList.toggle("lit", Math.random() < 0.55));
    }
    // Move on with the music: at the first bar line after the slide's time.
    if (b.bar && !held && !waiting && spec.id !== "summary" && elapsed >= slideSeconds(spec) - 0.3) next();
  }

  function frame(now) {
    if (closed) return;
    const dt = Math.min(0.1, (now - lastFrame) / 1000);
    lastFrame = now;
    if (story && index >= 0 && !held && !waiting) elapsed += dt;
    if (story && index >= 0) {
      const spec = story.slides[index];
      const seg = progress.children[index]?.firstChild;
      if (seg) seg.style.transform = `scaleX(${spec.id === "summary" ? 1 : Math.min(1, elapsed / slideSeconds(spec))})`;
    }
    bg.draw(now);
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);

  /* Input ---------------------------------------------------------------- */

  let pressTimer = null;
  let pressAt = 0;
  stage.addEventListener("pointerdown", (e) => {
    if (e.target.closest("button, a, input")) return;
    pressAt = performance.now();
    pressTimer = setTimeout(() => { held = true; root.classList.add("held"); }, 220);
  });
  const release = (e) => {
    if (!pressAt) return;
    clearTimeout(pressTimer);
    const wasHeld = held;
    held = false;
    root.classList.remove("held");
    pressAt = 0;
    if (wasHeld || e.type === "pointercancel" || !story) return;
    const rect = stage.getBoundingClientRect();
    if (e.clientX - rect.left < rect.width * 0.3) prev();
    else if (!waiting) next();
  };
  stage.addEventListener("pointerup", release);
  stage.addEventListener("pointercancel", release);
  const onKey = (e) => {
    if (e.key === "Escape") { e.preventDefault(); close(); return; }
    if (!story) return;
    if (e.key === "ArrowRight" || e.key === " ") {
      if (e.target.closest?.("button") && e.key === " ") return;
      e.preventDefault();
      if (!waiting) next();
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      prev();
    } else if (e.key === "m" || e.key === "M") {
      muteBtn.click();
    }
  };
  document.addEventListener("keydown", onKey, true);

  async function close() {
    if (closed) return;
    closed = true;
    clearTimeout(polling);
    document.removeEventListener("keydown", onKey, true);
    offBeat();
    root.classList.remove("on");
    root.classList.add("closing");
    full.leave();
    await music.stop(0.8);
    bg.dispose();
    root.remove();
    document.documentElement.classList.remove("wr-open");
    opener?.focus();
  }

  /* One slide ------------------------------------------------------------ */

  // Words go in .wr-text and pictures in .wr-art. A wide screen sets them
  // side by side; a narrow one runs them as one column (wrapped.css).
  function renderSlide(spec) {
    const el = h(`<section class="wr-slide"><div class="wr-text"></div><div class="wr-art"></div></section>`);
    el.classList.add(`wr-s-${spec.id}`);
    const text = el.querySelector(".wr-text");
    const art = el.querySelector(".wr-art");
    const add = (html, words, into = text) => {
      const n = typeof html === "string" ? h(html) : html;
      if (words != null) setText(n, words);
      n.classList.add("wr-in");
      into.appendChild(n);
      return n;
    };
    const addArt = (n) => add(n, null, art);
    if (spec.kicker) add(`<div class="wr-kicker"></div>`, spec.kicker);
    if (spec.quote) add(`<blockquote class="wr-quote"></blockquote>`, `“${spec.quote}”`);
    if (spec.title) add(`<h2 class="wr-title"></h2>`, spec.title);
    if (spec.guess && !spec.answered) {
      renderGuess(el, spec, add);
      return el;
    }
    if (spec.caption) add(`<p class="wr-unit wr-caption"></p>`, spec.caption);
    if (spec.value != null) renderValue(spec, add);
    if (spec.chips?.length) {
      const chips = add(`<div class="wr-chips"></div>`);
      for (const c of spec.chips) chips.appendChild(Object.assign(document.createElement("span"), { className: "wr-chip", textContent: c }));
    }
    if (spec.viz) renderViz(spec, addArt);
    for (const line of spec.lines) add(`<p class="wr-line"></p>`, line);
    if (spec.why?.length) {
      const why = add(`<div class="wr-why"><div class="wr-why-head">Why</div></div>`);
      for (const w of spec.why) why.appendChild(Object.assign(document.createElement("p"), { textContent: w }));
    }
    if (spec.source) {
      const src = add(`<div class="wr-source"><p class="wr-source-text"></p><p class="wr-source-from"></p></div>`);
      setText(src.querySelector(".wr-source-text"), spec.source.text);
      setText(src.querySelector(".wr-source-from"), spec.source.from);
    }
    if (spec.sub) add(`<p class="wr-sub"></p>`, spec.sub);
    if (spec.card) renderSummary(spec, add, addArt);
    // The year's calendar and the records want the whole width.
    if (art.childElementCount && !["calendar", "records"].includes(spec.viz?.type)) el.classList.add("split");
    return el;
  }

  function renderValue(spec, add) {
    const box = add(`<div class="wr-value"><span class="wr-num"></span><span class="wr-unit"></span></div>`);
    const num = box.querySelector(".wr-num");
    setText(box.querySelector(".wr-unit"), spec.unit || "");
    const fmt = spec.money ? usd : int;
    if (reducedMotion) { setText(num, fmt(spec.value)); return; }
    setText(num, fmt(0));
    const start = performance.now() + 380;
    const dur = spec.value > 99 ? 1700 : 1100;
    const tickNum = (now) => {
      if (closed || !num.isConnected) return;
      const t = Math.max(0, Math.min(1, (now - start) / dur));
      const eased = t === 1 ? 1 : 1 - 2 ** (-10 * t);
      setText(num, fmt(spec.money ? spec.value * eased : Math.round(spec.value * eased)));
      if (t < 1) requestAnimationFrame(tickNum);
      else {
        num.classList.add("landed");
        if (spec.energy >= 3) music.accent("impact");
      }
    };
    requestAnimationFrame(tickNum);
  }

  function renderGuess(el, spec, add) {
    add(`<p class="wr-guess-q"></p>`, spec.guess.question);
    const opts = add(`<div class="wr-guess" role="group" aria-label="Your guess"></div>`);
    for (const o of spec.guess.options) {
      const b = h(`<button type="button" class="wr-guess-opt"></button>`);
      setText(b, int(o));
      b.addEventListener("click", () => {
        spec.answered = true;
        spec.guessed = o;
        const right = o === spec.guess.answer;
        spec.lines = [right ? "You called it." : `You guessed ${int(o)}.`, ...spec.lines];
        waiting = false;
        elapsed = 0;
        music.accent("impact");
        swap(renderSlide(spec));
      });
      opts.appendChild(b);
    }
    add(`<p class="wr-sub"></p>`, "Pick one to see.");
  }

  function renderViz(spec, add) {
    const v = spec.viz;
    if (v.type === "calendar") add(calendar(v));
    else if (v.type === "words") add(wordsViz(v));
    else if (v.type === "tracks") add(tracksViz(v));
    else if (v.type === "lanes") add(lanesViz(v));
    else if (v.type === "clock") add(clockViz(v));
    else if (v.type === "records") add(recordsViz(v));
    else if (v.type === "tally") add(tallyViz(v));
    else if (v.type === "bars") add(barsViz(v));
    else if (v.type === "twin") add(twinViz(v));
    else if (v.type === "standing") add(standingViz(v));
  }

  function renderSummary(spec, add, addArt) {
    const c = spec.card;
    const card = addArt(`<div class="wr-card-sum">
      <div class="wr-sum-head"><span>Rudder Wrapped</span><span class="wr-sum-year"></span></div>
      <div class="wr-sum-arch"></div>
      <div class="wr-sum-mix" aria-hidden="true"></div>
      <div class="wr-sum-grid"></div>
      <div class="wr-sum-ranks"></div>
      <div class="wr-sum-twin"></div>
    </div>`);
    setText(card.querySelector(".wr-sum-year"), String(c.year));
    setText(card.querySelector(".wr-sum-arch"), c.archetype);
    card.querySelector(".wr-sum-mix").append(...c.lineup.map((l) => {
      const s = document.createElement("span");
      s.style.flex = String(Math.max(0.02, l.share));
      s.style.background = l.color;
      s.title = `${l.label} ${Math.round(l.share * 100)}%`;
      return s;
    }));
    card.querySelector(".wr-sum-grid").append(...c.stats.map(([k, val]) => {
      const cell = h(`<div><b></b><span></span></div>`);
      setText(cell.querySelector("b"), val);
      setText(cell.querySelector("span"), k);
      return cell;
    }));
    const ranks = card.querySelector(".wr-sum-ranks");
    if (c.ranks.length) {
      ranks.append(...c.ranks.map((r) => {
        const cell = h(`<span class="wr-chip"><b></b> <span></span></span>`);
        setText(cell.querySelector("b"), r.top);
        setText(cell.querySelector("span"), r.what);
        return cell;
      }));
    } else {
      ranks.remove();
    }
    setText(card.querySelector(".wr-sum-twin"), `Your twin: ${c.twin}`);
    const acts = add(`<div class="wr-actions"></div>`);
    const share = h(`<button type="button" class="wr-btn">${icon("down")}<span>Save image</span></button>`);
    const again = h(`<button type="button" class="wr-btn ghost">${icon("refresh")}<span>Watch again</span></button>`);
    const done = h(`<button type="button" class="wr-btn ghost"><span>Close</span></button>`);
    if (navigator.canShare) setText(share.querySelector("span"), "Share");
    share.addEventListener("click", () => void shareCard(c));
    again.addEventListener("click", () => {
      story = buildStory(lastProfile, { joinedAt: lastJoined });
      go(0);
    });
    done.addEventListener("click", () => close());
    acts.append(share, again, done);
  }

  return { close };
}

/* Visualizations ------------------------------------------------------- */

function calendar(v) {
  const box = h(`<div class="wr-cal" role="img"></div>`);
  const counts = new Map(v.days);
  const max = Math.max(1, ...v.days.map(([, n]) => n));
  const jan1 = Date.UTC(v.year, 0, 1);
  const lead = new Date(jan1).getUTCDay();
  const daysInYear = (Date.UTC(v.year + 1, 0, 1) - jan1) / 86_400_000;
  const grid = h(`<div class="wr-cal-grid"></div>`);
  for (let i = 0; i < lead; i += 1) grid.appendChild(h(`<i class="pad"></i>`));
  for (let d = 0; d < daysInYear; d += 1) {
    const day = new Date(jan1 + d * 86_400_000).toISOString().slice(0, 10);
    const n = counts.get(day) || 0;
    const cell = document.createElement("i");
    if (n > 0) {
      cell.style.setProperty("--v", String(0.25 + 0.75 * Math.sqrt(n / max)));
      cell.className = "on";
    }
    cell.style.setProperty("--d", String(Math.floor((d + lead) / 7)));
    grid.appendChild(cell);
  }
  const months = h(`<div class="wr-cal-months" aria-hidden="true">${["J", "F", "M", "A", "M", "J", "J", "A", "S", "O", "N", "D"].map((m) => `<span>${m}</span>`).join("")}</div>`);
  box.setAttribute("aria-label", `${v.days.length} active days in ${v.year}`);
  box.append(grid, months);
  return box;
}

function wordsViz(v) {
  const box = h(`<div class="wr-words"><div class="wr-words-label"></div><div class="wr-word-top"></div><ol class="wr-word-list"></ol></div>`);
  setText(box.querySelector(".wr-words-label"), v.label);
  const [first, ...rest] = v.words;
  setText(box.querySelector(".wr-word-top"), `“${first.word}”`);
  box.querySelector(".wr-word-top").title = `${int(first.count)} times`;
  const list = box.querySelector(".wr-word-list");
  const max = first.count;
  for (const w of [first, ...rest]) {
    const li = h(`<li><span class="w"></span><span class="bar"><i></i></span><span class="n"></span></li>`);
    setText(li.querySelector(".w"), w.word);
    setText(li.querySelector(".n"), int(w.count));
    li.querySelector("i").style.setProperty("--w", String(w.count / max));
    list.appendChild(li);
  }
  return box;
}

function tracksViz(v) {
  const box = h(`<div class="wr-tracks" role="table" aria-label="Your agents"></div>`);
  v.tracks.forEach((t, i) => {
    const row = h(`<div class="wr-track" role="row"><span class="no"></span><span class="name"></span><span class="inst"></span><span class="meter"><i></i></span><span class="pct"></span></div>`);
    row.style.setProperty("--c", t.color);
    row.querySelector(".meter i").style.setProperty("--w", String(Math.max(0.02, t.share)));
    setText(row.querySelector(".no"), String(i + 1).padStart(2, "0"));
    setText(row.querySelector(".name"), t.label);
    setText(row.querySelector(".inst"), `plays ${t.instrument}`);
    setText(row.querySelector(".pct"), `${Math.round(t.share * 100)}%`);
    box.appendChild(row);
  });
  const bus = h(`<div class="wr-bus"><span>Mix</span><span class="meter"><i></i></span><span>100%</span></div>`);
  box.appendChild(bus);
  return box;
}

function lanesViz(v) {
  const box = h(`<div class="wr-lanes" aria-hidden="true"></div>`);
  box.style.setProperty("--n", String(v.count));
  for (let i = 0; i < v.count; i += 1) box.appendChild(h(`<i class="wr-lane"></i>`));
  return box;
}

function clockViz(v) {
  const max = Math.max(1, ...v.hours);
  const r0 = 46;
  const bars = v.hours.map((n, i) => {
    const a = ((i + 0.5) / 24) * Math.PI * 2 - Math.PI / 2;
    const len = 6 + 44 * (n / max);
    const x1 = 100 + Math.cos(a) * r0;
    const y1 = 100 + Math.sin(a) * r0;
    const x2 = 100 + Math.cos(a) * (r0 + len);
    const y2 = 100 + Math.sin(a) * (r0 + len);
    return `<line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" class="${i === v.peak ? "peak" : ""}" style="--i:${i}"/>`;
  }).join("");
  const labels = [[0, "12a"], [6, "6a"], [12, "12p"], [18, "6p"]].map(([hr, t]) => {
    const a = (hr / 24) * Math.PI * 2 - Math.PI / 2;
    return `<text x="${(100 + Math.cos(a) * 30).toFixed(1)}" y="${(100 + Math.sin(a) * 30 + 3).toFixed(1)}">${t}</text>`;
  }).join("");
  const box = h(`<div class="wr-clock"><svg viewBox="0 0 200 200" role="img">${bars}${labels}</svg></div>`);
  box.querySelector("svg").setAttribute("aria-label", `Busiest at ${hourWords(v.peak)}`);
  return box;
}

function recordsViz(v) {
  const box = h(`<div class="wr-records"></div>`);
  for (const r of v.records) {
    const card = h(`<div class="wr-record"><div class="k"></div><div class="v"></div><div class="d"></div></div>`);
    setText(card.querySelector(".k"), r.label);
    setText(card.querySelector(".v"), r.value);
    setText(card.querySelector(".d"), r.detail);
    box.appendChild(card);
  }
  return box;
}

function tallyViz(v) {
  const box = h(`<div class="wr-tally"></div>`);
  for (const [label, n] of v.rows) {
    const row = h(`<div><span class="n"></span><span class="l"></span></div>`);
    setText(row.querySelector(".n"), compact(n));
    setText(row.querySelector(".l"), label);
    box.appendChild(row);
  }
  return box;
}

function barsViz(v) {
  const box = h(`<div class="wr-bars"></div>`);
  const max = Math.max(1, ...v.rows.map((r) => r.value));
  for (const r of v.rows) {
    const row = h(`<div class="wr-bar"><span class="l"></span><span class="b"><i></i></span><span class="t"></span></div>`);
    setText(row.querySelector(".l"), r.label);
    setText(row.querySelector(".t"), r.text);
    row.querySelector("i").style.setProperty("--w", String(r.value / max));
    box.appendChild(row);
  }
  return box;
}

// Every published group you are in, the smallest (your twin) first.
function twinViz(v) {
  const box = h(`<div class="wr-twin"><div class="head">The groups you're in</div></div>`);
  v.groups.forEach((t, i) => {
    const row = h(`<div class="row"><b class="pct"></b><div><span class="of"></span><span class="src"></span></div></div>`);
    if (i === 0) row.classList.add("lead");
    setText(row.querySelector(".pct"), `${t.share}%`);
    setText(row.querySelector(".of"), t.of);
    setText(row.querySelector(".src"), t.source);
    box.appendChild(row);
  });
  return box;
}

// One row per measure: the published split of people as a bar, your part of
// it lit, your spot marked where the source allows it, and its source.
function standingViz(v) {
  const box = h(`<div class="wr-stand"></div>`);
  v.rows.forEach((r, i) => {
    const row = h(`<div class="wr-st-row">
      <div class="wr-st-head"><span class="l"></span><span class="y"></span></div>
      <div class="wr-st-track"></div>
      <div class="wr-st-key"></div>
      <p class="wr-st-note"></p>
      <p class="wr-st-src"></p>
    </div>`);
    row.style.setProperty("--r", String(i));
    if (r.estimate) row.classList.add("est");
    setText(row.querySelector(".l"), r.label);
    setText(row.querySelector(".y"), r.you);
    if (r.top != null) {
      const top = Object.assign(document.createElement("b"), { className: "wr-chip", textContent: topWords(r) });
      row.querySelector(".wr-st-head").appendChild(top);
    }
    const track = row.querySelector(".wr-st-track");
    const key = row.querySelector(".wr-st-key");
    if (r.segments) {
      for (const sgm of r.segments) {
        const seg = h(`<span class="seg"></span>`);
        seg.style.flex = String(sgm.share);
        if (sgm.you) seg.classList.add("you");
        track.appendChild(seg);
        const k = h(`<span><i></i></span>`);
        k.append(`${sgm.label}: ${Math.round(sgm.share * 1000) / 10}%`);
        if (sgm.you) k.classList.add("you");
        key.appendChild(k);
      }
    } else {
      row.classList.add("versus");
      track.classList.add("scale");
      const fill = h(`<span class="fill"></span>`);
      fill.style.setProperty("--w", String(r.fill));
      track.appendChild(fill);
      for (const t of r.ticks) {
        const tick = h(`<span class="tick"></span>`);
        tick.style.left = `${(t.at * 100).toFixed(1)}%`;
        track.appendChild(tick);
        const k = h(`<span><i class="line"></i></span>`);
        k.append(t.label);
        key.appendChild(k);
      }
    }
    if (r.marker != null) {
      const pin = h(`<span class="pin"></span>`);
      pin.style.left = `${(r.marker * 100).toFixed(1)}%`;
      track.appendChild(pin);
    }
    setText(row.querySelector(".wr-st-note"), r.note);
    setText(row.querySelector(".wr-st-src"), r.source);
    box.appendChild(row);
  });
  return box;
}

/* The background ------------------------------------------------------- */

// Four soft shapes drifting on a canvas a quarter of the screen's size, which
// the browser scales up smoothly, so the glow costs almost nothing. Colours ease between slides; each beat
// swells them a little.
function background(canvas) {
  const g = canvas.getContext("2d");
  let cur = null;
  let target = null;
  let swell = 0;
  const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  const resize = () => {
    canvas.width = Math.max(64, Math.round(innerWidth / 4));
    canvas.height = Math.max(64, Math.round(innerHeight / 4));
  };
  resize();
  addEventListener("resize", resize);
  return {
    dispose() { removeEventListener("resize", resize); },
    setTheme(name) {
      target = THEMES[name].map(rgb);
      if (!cur) cur = target.map((c) => [...c]);
    },
    pulse(amount) { swell = Math.max(swell, amount); },
    draw(now) {
      if (!cur) return;
      const k = reducedMotion ? 1 : 0.035;
      for (let i = 0; i < cur.length; i += 1) for (let j = 0; j < 3; j += 1) cur[i][j] += (target[i][j] - cur[i][j]) * k;
      swell *= 0.92;
      const w = canvas.width;
      const hgt = canvas.height;
      const t = reducedMotion ? 0 : now / 1000;
      g.globalCompositeOperation = "source-over";
      g.fillStyle = `rgb(${cur[0].map(Math.round).join(",")})`;
      g.fillRect(0, 0, w, hgt);
      g.globalCompositeOperation = "lighter";
      const paths = [[0.28, 0.3, 0.13, 0.17], [0.72, 0.35, 0.11, 0.07], [0.4, 0.75, 0.09, 0.15], [0.75, 0.78, 0.15, 0.1]];
      paths.forEach(([x, y, fx, fy], i) => {
        const c = cur[i + 1];
        const cx = (x + Math.sin(t * fx * 2 + i * 1.7) * 0.18) * w;
        const cy = (y + Math.cos(t * fy * 2 + i * 2.3) * 0.16) * hgt;
        const r = Math.max(w, hgt) * (0.42 + 0.06 * Math.sin(t * 0.4 + i)) * (1 + 0.1 * swell);
        const grad = g.createRadialGradient(cx, cy, 0, cx, cy, r);
        const rgbText = c.map(Math.round).join(",");
        grad.addColorStop(0, `rgba(${rgbText},0.5)`);
        grad.addColorStop(0.45, `rgba(${rgbText},0.24)`);
        grad.addColorStop(1, `rgba(${rgbText},0)`);
        g.fillStyle = grad;
        g.fillRect(0, 0, w, hgt);
      });
    },
  };
}

/* Sharing --------------------------------------------------------------- */

async function shareCard(c) {
  const blob = await cardImage(c);
  const file = new File([blob], `rudder-wrapped-${c.year}.png`, { type: "image/png" });
  if (navigator.canShare?.({ files: [file] })) {
    track("wrapped_shared", { how: "share" });
    await navigator.share({ files: [file], title: `My ${c.year} Rudder Wrapped` }).catch((err) => {
      if (err?.name !== "AbortError") toast(err?.message || "Could not share", { error: true });
    });
    return;
  }
  if (NATIVE) {
    // The app's web views save no downloads: put the image on the clipboard.
    await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
    track("wrapped_shared", { how: "clipboard" });
    toast("Image copied");
    return;
  }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = file.name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
  track("wrapped_shared", { how: "download" });
}

/** The summary as a 1080 x 1350 image. */
function cardImage(c) {
  const W = 1080;
  const H = 1350;
  const cv = document.createElement("canvas");
  cv.width = W;
  cv.height = H;
  const g = cv.getContext("2d");
  const bgGrad = g.createLinearGradient(0, 0, W, H);
  bgGrad.addColorStop(0, "#120a2a");
  bgGrad.addColorStop(0.55, "#0a0a12");
  bgGrad.addColorStop(1, "#04140f");
  g.fillStyle = bgGrad;
  g.fillRect(0, 0, W, H);
  const glow = (x, y, r, color) => {
    const gr = g.createRadialGradient(x, y, 0, x, y, r);
    gr.addColorStop(0, color);
    gr.addColorStop(1, "rgba(0,0,0,0)");
    g.fillStyle = gr;
    g.fillRect(0, 0, W, H);
  };
  c.lineup.forEach((l, i) => glow(200 + i * 230, 260 + (i % 2) * 180, 520, `${l.color}55`));
  const font = (size, weight = 700) => `${weight} ${size}px ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif`;
  const mono = (size) => `500 ${size}px "JetBrains Mono", ui-monospace, monospace`;
  g.fillStyle = "rgba(255,255,255,0.72)";
  g.font = mono(30);
  g.fillText("RUDDER WRAPPED", 80, 120);
  g.textAlign = "right";
  g.fillText(String(c.year), W - 80, 120);
  g.textAlign = "left";
  g.fillStyle = "#fff";
  g.font = font(92, 800);
  wrap(g, c.archetype, 80, 270, W - 160, 100);
  // The mix: one strip per agent.
  let x = 80;
  const total = c.lineup.reduce((n, l) => n + l.share, 0) || 1;
  c.lineup.forEach((l) => {
    const w = ((W - 160) * l.share) / total;
    g.fillStyle = l.color;
    g.fillRect(x, 470, Math.max(4, w - 6), 22);
    x += w;
  });
  g.font = mono(24);
  g.fillStyle = "rgba(255,255,255,0.7)";
  g.fillText(c.lineup.map((l) => `${l.label} ${Math.round(l.share * 100)}%`).join("   "), 80, 540);
  c.stats.forEach(([k, v], i) => {
    const cx = 80 + (i % 2) * 470;
    const cy = 680 + Math.floor(i / 2) * 170;
    g.fillStyle = "#fff";
    g.font = font(74, 800);
    g.fillText(v, cx, cy);
    g.fillStyle = "rgba(255,255,255,0.65)";
    g.font = mono(26);
    g.fillText(k.toUpperCase(), cx, cy + 44);
  });
  if (c.ranks.length) {
    g.font = font(30, 700);
    g.fillStyle = "#fff";
    g.fillText(c.ranks.map((r) => `${r.top} ${r.what}`).join("   ·   "), 80, 1140);
  }
  g.fillStyle = "rgba(255,255,255,0.85)";
  g.font = font(32, 600);
  wrap(g, `Your twin: ${c.twin}`, 80, 1215, W - 160, 42);
  g.fillStyle = "rgba(255,255,255,0.5)";
  g.font = mono(24);
  g.fillText("rudder.exla.ai", 80, H - 60);
  return new Promise((resolve) => cv.toBlob(resolve, "image/png"));
}

function wrap(g, text, x, y, width, lineHeight) {
  const words = String(text).split(/\s+/);
  let line = "";
  for (const w of words) {
    const test = line ? `${line} ${w}` : w;
    if (g.measureText(test).width > width && line) {
      g.fillText(line, x, y);
      line = w;
      y += lineHeight;
    } else {
      line = test;
    }
  }
  if (line) g.fillText(line, x, y);
}

const SPEAKER_ON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 9.5h3.5L12 6v12l-4.5-3.5H4z"/><path d="M15.5 9a4 4 0 0 1 0 6"/><path d="M18 6.5a7.5 7.5 0 0 1 0 11"/></svg>`;
const SPEAKER_OFF = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 9.5h3.5L12 6v12l-4.5-3.5H4z"/><path d="M16 10l4 4M20 10l-4 4"/></svg>`;
const SHRINK = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5"/></svg>`;
const EXPAND = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/></svg>`;
