// The soundtrack of Your Wrapped (wrapped.js), made in the browser with Web
// Audio from the viewer's own year: no audio files, nothing to license.
//
// It is a song, not a loop. Each slide names a section (wrapped-story.js
// SECTION_OF) and the music moves to it at the next bar line: a quiet intro,
// a verse that grows a groove, a build with a snare roll and a riser before
// each big reveal, a chorus with a hook, a disco groove, a breakdown that
// turns toward a new key, and a last chorus a whole step up.
//
// The year sets the arrangement inside that form. Pad, keys, bass, drums and
// the chorus hook always play; each agent the viewer used adds its own
// instrument (Claude Code a sung lead, Codex an arpeggio, Antigravity bells,
// OpenCode a pluck), louder the more of the work it did. The melody comes
// from the viewer's hours of the day, the tempo from how hard their days ran,
// and the verse chords from whether they worked in daylight or at night.
//
// Timing is scheduled on the audio clock a little ahead of time (the
// lookahead pattern), so a busy main thread cannot make it drift.

const STEPS_PER_BAR = 16;
const LOOKAHEAD_S = 0.14;
const TICK_MS = 25;

// Voicings that move smoothly between neighbours: bass note and four pad notes.
const CHORDS = {
  C: { bass: 36, pad: [60, 64, 67, 71] }, // Cmaj7
  G: { bass: 43, pad: [59, 62, 67, 69] }, // Gadd9
  Am: { bass: 45, pad: [57, 60, 64, 67] }, // Am7
  F: { bass: 41, pad: [57, 60, 64, 65] }, // Fmaj7
  Em: { bass: 40, pad: [59, 62, 64, 67] }, // Em7
  Dm: { bass: 38, pad: [57, 60, 62, 65] }, // Dm7
  A: { bass: 45, pad: [57, 61, 64, 69] }, // A, the turn toward D for the last chorus
};
// The verse in daylight (I vi IV V) and at night (vi IV I V).
const VERSE_DAY = ["C", "Am", "F", "G"];
const VERSE_NIGHT = ["Am", "F", "C", "G"];

/**
 * The song's parts. `level` 0 to 3 is how much plays; `chords` one per bar;
 * `shift` transposes in semitones; `bright` is where the shared filter sits.
 * Verse chords come from the year (day or night), so they are filled in by setYear.
 */
export const SECTIONS = {
  intro: { level: 0, chords: null, bright: 700 },
  verse: { level: 1, chords: null, bright: 1500 },
  verse2: { level: 2, chords: null, bright: 2600 },
  lift: { level: 2, chords: ["Dm", "Em", "F", "G"], bright: 1200 },
  drop: { level: 3, chords: ["C", "G", "Am", "F"], bright: 7000 },
  groove: { level: 2, chords: ["Dm", "G", "C", "Am"], bright: 3000 },
  break: { level: 1, chords: ["F", "Em", "Dm", "A"], bright: 900 },
  finale: { level: 3, chords: ["C", "G", "Am", "F"], bright: 8500, shift: 2 },
};

// C major pentatonic across two octaves: every note sits over every chord
// above except the breakdown's A, where the melody rests.
const PENTA = [60, 62, 64, 67, 69, 72, 74, 76, 79, 81];
// The hook's rhythm over two bars: [step, length in steps, which melody note].
const HOOK = [[0, 3, 0], [3, 3, 1], [6, 2, 2], [8, 4, 3], [12, 2, 2], [14, 2, 1], [16, 3, 4], [19, 3, 5], [22, 2, 6], [24, 8, 7]];

const hz = (midi) => 440 * 2 ** ((midi - 69) / 12);

/**
 * Made on the click that opens Wrapped (browsers allow sound only from a
 * gesture), before the year is known: it plays the intro until setYear()
 * gives it the viewer's arrangement and the slides name their sections.
 */
export function createMusic() {
  const AC = window.AudioContext || window.webkitAudioContext;
  const ctx = new AC({ latencyHint: "playback" });
  // iOS keeps Web Audio silent under the ring/silent switch unless the page
  // says it plays media.
  if (navigator.audioSession) navigator.audioSession.type = "playback";

  let bpm = 112;
  let beat = 60 / bpm;
  let step = beat / 4;
  let verseChords = VERSE_DAY;
  let motif = Array(8).fill(null);
  let hook = hookFrom(motif);

  // Master: a gentle glue compressor, then a brick-ish limiter.
  const out = ctx.createGain();
  out.gain.value = 0;
  const glue = ctx.createDynamicsCompressor();
  glue.threshold.value = -16;
  glue.ratio.value = 3;
  glue.attack.value = 0.01;
  glue.release.value = 0.2;
  const limit = ctx.createDynamicsCompressor();
  limit.threshold.value = -3;
  limit.ratio.value = 20;
  limit.attack.value = 0.002;
  limit.release.value = 0.1;
  // The limiter is not a brick wall: a chorus still peaked at 1.14 in an
  // offline render, so a fixed trim after it keeps every peak under full scale.
  const trim = ctx.createGain();
  trim.gain.value = 0.86;
  out.connect(glue).connect(limit).connect(trim).connect(ctx.destination);

  // Shared space: a generated hall and a dotted-eighth echo.
  const reverb = ctx.createConvolver();
  reverb.buffer = hall(ctx, 3.2);
  const reverbIn = ctx.createGain();
  reverbIn.gain.value = 0.3;
  reverbIn.connect(reverb).connect(out);
  const echo = ctx.createDelay(2);
  echo.delayTime.value = beat * 0.75;
  const echoBack = ctx.createGain();
  echoBack.gain.value = 0.34;
  const echoTone = ctx.createBiquadFilter();
  echoTone.type = "lowpass";
  echoTone.frequency.value = 2600;
  const echoIn = ctx.createGain();
  echoIn.gain.value = 0.22;
  echoIn.connect(echo);
  echo.connect(echoTone).connect(echoBack).connect(echo);
  echoTone.connect(out);

  // The pump: everything melodic ducks on each beat while the kick drives.
  const pump = ctx.createGain();
  pump.connect(out);
  // One shared filter on pad, keys and lead opens and closes with the song.
  const bright = ctx.createBiquadFilter();
  bright.type = "lowpass";
  bright.frequency.value = 700;
  bright.Q.value = 0.7;
  bright.connect(pump);

  const noise = noiseBuffer(ctx);

  // One gain per layer, so a slide can solo an agent's instrument.
  const layer = (name, level, dest = pump) => {
    const g = ctx.createGain();
    g.gain.value = level;
    g.connect(dest);
    return { name, level, g };
  };
  const layers = {
    pad: layer("pad", 0.15, bright),
    keys: layer("keys", 0.2, bright),
    bass: layer("bass", 0.34),
    drums: layer("drums", 0.62, out),
    hook: layer("hook", 0.15),
    claude: layer("claude", 0, bright),
    codex: layer("codex", 0),
    antigravity: layer("antigravity", 0),
    opencode: layer("opencode", 0),
  };
  const CORE = new Set(["drums", "bass"]);
  // Each agent's instrument: present when the agent was used, louder the more it did.
  const AGENT_LEVEL = { claude: [0.05, 0.11], codex: [0.04, 0.08], antigravity: [0.05, 0.09], opencode: [0.04, 0.08] };

  let section = "intro";
  let nextSection = "intro";
  let nextBars = 4;
  let sectionBar = 0; // bars since the current section began
  let sectionBars = 4; // how long its slide lasts
  let shift = 0;
  let soloed = null;
  let stepIndex = 0;
  let nextTime = 0;
  let timer = null;
  let stopped = false;
  let riser = null;
  const beats = []; // [audio time, beat number] waiting for the screen
  const beatListeners = new Set();

  const panned = (dest, pan) => {
    const p = ctx.createStereoPanner();
    p.pan.value = pan;
    p.connect(dest);
    return p;
  };

  /* Instruments ---------------------------------------------------------- */

  function env(g, t, { a = 0.01, peak = 1, d = 0.2, s = 0, hold = 0, r = 0.1 }) {
    g.gain.cancelScheduledValues(t);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(peak, t + a);
    if (s > 0) {
      g.gain.setTargetAtTime(peak * s, t + a, d / 3);
      g.gain.setValueAtTime(peak * s, t + a + d + hold);
      g.gain.setTargetAtTime(0.0001, t + a + d + hold, r / 3);
      return t + a + d + hold + r * 2;
    }
    g.gain.setTargetAtTime(0.0001, t + a, d / 3);
    return t + a + d * 2.5;
  }

  function padChord(t, notes, length, peak) {
    for (const note of notes) {
      for (const detune of [-8, 7]) {
        const o = ctx.createOscillator();
        o.type = "sawtooth";
        o.frequency.value = hz(note);
        o.detune.value = detune;
        const g = ctx.createGain();
        o.connect(g).connect(layers.pad.g);
        g.connect(reverbIn);
        const end = env(g, t, { a: 0.5, peak, d: 0.6, s: 0.8, hold: Math.max(0, length - 1.1), r: 1.1 });
        o.start(t);
        o.stop(end);
      }
    }
  }

  // A chorus stab: a wide supersaw of the chord, short and bright.
  function stab(t, notes) {
    for (const note of notes) {
      for (const detune of [-14, 0, 13]) {
        const o = ctx.createOscillator();
        o.type = "sawtooth";
        o.frequency.value = hz(note + 12);
        o.detune.value = detune;
        const g = ctx.createGain();
        o.connect(g).connect(layers.pad.g);
        g.connect(echoIn);
        const end = env(g, t, { a: 0.004, peak: 0.07, d: 0.16 });
        o.start(t);
        o.stop(end);
      }
    }
  }

  // Electric piano: a sine with a fast-fading FM bite, a little left or right.
  function keys(t, midi, pan) {
    const carrier = ctx.createOscillator();
    carrier.frequency.value = hz(midi);
    const mod = ctx.createOscillator();
    mod.frequency.value = hz(midi);
    const depth = ctx.createGain();
    depth.gain.setValueAtTime(hz(midi) * 1.6, t);
    depth.gain.exponentialRampToValueAtTime(hz(midi) * 0.05, t + 0.5);
    mod.connect(depth).connect(carrier.frequency);
    const g = ctx.createGain();
    carrier.connect(g).connect(panned(layers.keys.g, pan));
    g.connect(reverbIn);
    const end = env(g, t, { a: 0.004, peak: 0.5, d: 0.9 });
    carrier.start(t);
    mod.start(t);
    carrier.stop(end);
    mod.stop(end);
  }

  function bassNote(t, midi, length) {
    const o = ctx.createOscillator();
    o.type = "triangle";
    o.frequency.value = hz(midi);
    const sub = ctx.createOscillator();
    sub.type = "sine";
    sub.frequency.value = hz(midi - 12);
    const g = ctx.createGain();
    o.connect(g);
    sub.connect(g);
    g.connect(layers.bass.g);
    const end = env(g, t, { a: 0.008, peak: 0.9, d: 0.12, s: 0.6, hold: Math.max(0, length - 0.2), r: 0.08 });
    o.start(t);
    sub.start(t);
    o.stop(end);
    sub.stop(end);
  }

  function kick(t, peak = 1) {
    const o = ctx.createOscillator();
    o.frequency.setValueAtTime(160, t);
    o.frequency.exponentialRampToValueAtTime(44, t + 0.12);
    const g = ctx.createGain();
    o.connect(g).connect(layers.drums.g);
    g.gain.setValueAtTime(peak, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.42);
    o.start(t);
    o.stop(t + 0.45);
  }

  function hit(t, { type, freq, q = 1, peak, decay, send = 0, pan = 0 }) {
    const src = ctx.createBufferSource();
    src.buffer = noise;
    const f = ctx.createBiquadFilter();
    f.type = type;
    f.frequency.value = freq;
    f.Q.value = q;
    const g = ctx.createGain();
    src.connect(f).connect(g).connect(pan ? panned(layers.drums.g, pan) : layers.drums.g);
    if (send) {
      const s = ctx.createGain();
      s.gain.value = send;
      g.connect(s).connect(reverbIn);
    }
    g.gain.setValueAtTime(peak, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + decay);
    src.start(t, Math.random() * 1.5);
    src.stop(t + decay + 0.02);
  }

  // A clap: three quick bursts and a tail, the way hands never land at once.
  function clap(t, peak = 0.5) {
    for (const [at, p] of [[0, 0.8], [0.011, 0.7], [0.022, 1]]) {
      hit(t + at, { type: "bandpass", freq: 1500, q: 1.1, peak: peak * p, decay: at < 0.02 ? 0.03 : 0.2, send: at < 0.02 ? 0 : 0.35 });
    }
  }

  const closedHat = (t, peak, pan = 0.25) => hit(t, { type: "highpass", freq: 8000, peak, decay: 0.045, pan });
  const openHat = (t, peak) => hit(t, { type: "highpass", freq: 6500, peak, decay: 0.28, pan: -0.2 });
  const crash = (t) => hit(t, { type: "highpass", freq: 4200, peak: 0.32, decay: 2.4, send: 0.7 });

  function lead(t, midi, length) {
    // Claude Code sings: a soft saw an octave up, slow attack, vibrato.
    const o = ctx.createOscillator();
    o.type = "sawtooth";
    o.frequency.value = hz(midi + 12);
    const vib = ctx.createOscillator();
    vib.frequency.value = 5.2;
    const depth = ctx.createGain();
    depth.gain.value = 6;
    vib.connect(depth).connect(o.detune);
    const tone = ctx.createBiquadFilter();
    tone.type = "lowpass";
    tone.frequency.value = 2200;
    const g = ctx.createGain();
    o.connect(tone).connect(g).connect(layers.claude.g);
    g.connect(echoIn);
    g.connect(reverbIn);
    const end = env(g, t, { a: 0.06, peak: 0.5, d: 0.2, s: 0.7, hold: Math.max(0, length - 0.3), r: 0.25 });
    o.start(t);
    vib.start(t);
    o.stop(end);
    vib.stop(end);
  }

  // The chorus hook: three detuned saws through a filter that blooms and
  // settles on every note, into the echo.
  function hookNote(t, midi, length) {
    const tone = ctx.createBiquadFilter();
    tone.type = "lowpass";
    tone.Q.value = 2;
    tone.frequency.setValueAtTime(5200, t);
    tone.frequency.setTargetAtTime(1600, t + 0.02, 0.12);
    const g = ctx.createGain();
    tone.connect(g).connect(layers.hook.g);
    g.connect(echoIn);
    g.connect(reverbIn);
    const end = env(g, t, { a: 0.01, peak: 0.5, d: 0.15, s: 0.65, hold: Math.max(0, length - 0.2), r: 0.18 });
    for (const detune of [-11, 0, 10]) {
      const o = ctx.createOscillator();
      o.type = "sawtooth";
      o.frequency.value = hz(midi);
      o.detune.value = detune;
      o.connect(tone);
      o.start(t);
      o.stop(end);
    }
  }

  function arp(t, midi, pan) {
    const o = ctx.createOscillator();
    o.type = "square";
    o.frequency.value = hz(midi);
    const tone = ctx.createBiquadFilter();
    tone.type = "lowpass";
    tone.frequency.setValueAtTime(3200, t);
    tone.frequency.exponentialRampToValueAtTime(700, t + 0.16);
    const g = ctx.createGain();
    o.connect(tone).connect(g).connect(panned(layers.codex.g, pan));
    g.connect(echoIn);
    const end = env(g, t, { a: 0.003, peak: 0.35, d: 0.09 });
    o.start(t);
    o.stop(end);
  }

  function bell(t, midi) {
    // Two-operator FM: bright attack that mellows.
    const carrier = ctx.createOscillator();
    carrier.frequency.value = hz(midi);
    const mod = ctx.createOscillator();
    mod.frequency.value = hz(midi) * 3.5;
    const modDepth = ctx.createGain();
    modDepth.gain.setValueAtTime(hz(midi) * 2.2, t);
    modDepth.gain.exponentialRampToValueAtTime(1, t + 1.4);
    mod.connect(modDepth).connect(carrier.frequency);
    const g = ctx.createGain();
    carrier.connect(g).connect(layers.antigravity.g);
    g.connect(reverbIn);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(0.4, t + 0.004);
    g.gain.exponentialRampToValueAtTime(0.0008, t + 1.8);
    carrier.start(t);
    mod.start(t);
    carrier.stop(t + 1.9);
    mod.stop(t + 1.9);
  }

  function pluck(t, midi) {
    const o = ctx.createOscillator();
    o.type = "triangle";
    o.frequency.value = hz(midi);
    const g = ctx.createGain();
    o.connect(g).connect(panned(layers.opencode.g, -0.35));
    g.connect(echoIn);
    const end = env(g, t, { a: 0.002, peak: 0.6, d: 0.14 });
    o.start(t);
    o.stop(end);
  }

  // Noise that climbs over the build into a chorus; cut if the song turns elsewhere.
  function startRiser(t) {
    const length = beat * 4 * sectionBars;
    const src = ctx.createBufferSource();
    src.buffer = noise;
    src.loop = true;
    const f = ctx.createBiquadFilter();
    f.type = "bandpass";
    f.Q.value = 2.5;
    f.frequency.setValueAtTime(300, t);
    f.frequency.exponentialRampToValueAtTime(9000, t + length);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.2, t + length);
    src.connect(f).connect(g).connect(out);
    g.connect(reverbIn);
    src.start(t);
    src.stop(t + length + 0.05);
    riser = { src, g };
  }

  function stopRiser(t) {
    if (!riser) return;
    riser.g.gain.cancelScheduledValues(t);
    riser.g.gain.setTargetAtTime(0.0001, t, 0.03);
    riser.src.stop(t + 0.2);
    riser = null;
  }

  /* The sequence ------------------------------------------------------- */

  const chordsOf = (name) => SECTIONS[name].chords ?? verseChords;

  function enterSection(t) {
    const from = section;
    section = nextSection;
    sectionBar = 0;
    sectionBars = nextBars;
    shift = SECTIONS[section].shift ?? 0;
    stopRiser(t);
    if (section === "lift") startRiser(t);
    // A chorus arrives with a crash and a drop of sub under it.
    if ((section === "drop" || section === "finale") && from !== section) {
      crash(t);
      const o = ctx.createOscillator();
      o.frequency.setValueAtTime(65, t);
      o.frequency.exponentialRampToValueAtTime(32, t + 1.4);
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.45, t);
      g.gain.exponentialRampToValueAtTime(0.001, t + 1.8);
      o.connect(g).connect(out);
      o.start(t);
      o.stop(t + 1.9);
    }
    const target = SECTIONS[section].bright;
    bright.frequency.cancelScheduledValues(t);
    if (section === "lift") {
      bright.frequency.setValueAtTime(bright.frequency.value, t);
      bright.frequency.exponentialRampToValueAtTime(7000, t + beat * 4 * sectionBars);
    } else {
      bright.frequency.setTargetAtTime(target, t, 0.6);
    }
  }

  function scheduleStep(i, t) {
    const inBar = i % STEPS_PER_BAR;
    if (inBar === 0) {
      if (nextSection !== section || i === 0) enterSection(t);
      else sectionBar += 1;
    }
    const sec = SECTIONS[section];
    const lvl = sec.level;
    const chords = chordsOf(section);
    // The build and the breakdown lead somewhere, so they end on their last
    // chord (G into the chorus, A into the new key) however long the slide.
    const leads = section === "lift" || section === "break";
    const chordName = chords[(sectionBar + (leads ? (4 - (sectionBars % 4)) % 4 : 0)) % chords.length];
    const chord = CHORDS[chordName];
    const tones = chord.pad.map((n) => n + shift);
    const root = chord.bass + shift;
    const fromEnd = sectionBars - 1 - sectionBar; // below 0 once a slide is held past its time
    const lastBar = fromEnd <= 0;
    const chorus = section === "drop" || section === "finale";

    if (inBar === 0) padChord(t, tones, beat * 4, chorus ? 0.08 : 0.12);
    if (inBar % 4 === 0) {
      beats.push([t, i / 4]);
      const drives = chorus || section === "groove" || section === "verse2" || (section === "lift" && !lastBar);
      pump.gain.cancelScheduledValues(t);
      if (drives) {
        pump.gain.setValueAtTime(0.42, t);
        pump.gain.linearRampToValueAtTime(1, t + beat * 0.55);
      } else {
        pump.gain.setValueAtTime(1, t);
      }
    }

    /* Drums */
    switch (section) {
      case "intro":
        break;
      case "verse":
        if (inBar === 0 || inBar === 10) kick(t, 0.85);
        if (inBar === 8) hit(t, { type: "bandpass", freq: 2600, q: 3, peak: 0.3, decay: 0.06 });
        if (inBar % 4 === 2) closedHat(t, 0.16);
        break;
      case "verse2":
        if (inBar === 0 || inBar === 6 || inBar === 10) kick(t, 0.9);
        if (inBar === 4 || inBar === 12) clap(t, 0.42);
        if (inBar % 2 === 0) closedHat(t, inBar % 4 === 2 ? 0.2 : 0.1);
        break;
      case "lift": {
        // Kick on the beat until the last bar, which holds its breath.
        if (inBar % 4 === 0 && (!lastBar || inBar === 0)) kick(t, 0.9);
        // The roll doubles toward the end and climbs in pitch and level.
        const n = 3 - Math.min(3, Math.max(0, fromEnd));
        const every = [4, 2, 1, 1][n];
        if (inBar % every === 0) {
          const p = (n * 16 + inBar) / 64;
          hit(t, { type: "bandpass", freq: 1400 + 2200 * p, q: 1, peak: 0.1 + 0.4 * p, decay: 0.09, send: 0.25 });
        }
        break;
      }
      case "drop":
      case "finale":
        if (inBar % 4 === 0) kick(t);
        if (inBar === 4 || inBar === 12) clap(t, 0.55);
        if (inBar % 4 === 2) openHat(t, 0.16);
        else closedHat(t, inBar % 2 ? 0.07 : 0.11);
        if (section === "finale" && inBar === 14) clap(t, 0.3);
        break;
      case "groove":
        if (inBar % 4 === 0) kick(t);
        if (inBar % 4 === 2) openHat(t, 0.18);
        if (inBar === 4 || inBar === 12) hit(t, { type: "bandpass", freq: 2600, q: 3, peak: 0.32, decay: 0.06 });
        if (inBar % 2 === 1) closedHat(t, 0.06, -0.3);
        break;
      case "break":
        if (inBar === 0 && sectionBar % 2 === 0) kick(t, 0.5);
        break;
    }

    /* Bass */
    if (section === "intro" || section === "break") {
      if (inBar === 0) bassNote(t, root, beat * 3.6);
    } else if (section === "verse") {
      if (inBar === 0 || inBar === 10) bassNote(t, root, beat * 1.2);
    } else if (section === "lift") {
      if (inBar % 2 === 0 && !(lastBar && inBar >= 12)) bassNote(t, root, beat * 0.4);
    } else if (section === "groove") {
      // Disco octaves on every eighth.
      if (inBar % 2 === 0) bassNote(t, root + (inBar % 4 === 2 ? 12 : 0), beat * 0.3);
    } else {
      if (inBar % 4 === 0) bassNote(t, root, beat * 0.8);
      if (inBar % 4 === 2 || (chorus && inBar % 4 === 3)) bassNote(t, root + 12, beat * 0.2);
    }

    /* Keys: the intro and the breakdown, chord tones walking up and down */
    if ((section === "intro" && inBar % 4 === 0) || (section === "break" && inBar % 2 === 0) || (section === "verse" && inBar % 8 === 4)) {
      const walk = [0, 1, 2, 3, 2, 1, 3, 2];
      const k = section === "intro" ? inBar / 4 : inBar / 2;
      keys(t, tones[walk[k % 8]] + 12, k % 2 ? 0.25 : -0.25);
    }

    /* Chorus: stabs on the off-beats and the hook */
    if (chorus) {
      if ([0, 3, 6, 10].includes(inBar)) stab(t, tones);
      const at = (sectionBar % 2) * 16 + inBar;
      const n = HOOK.find(([s]) => s === at);
      if (n) hookNote(t, hook[n[2]] + shift + (section === "finale" ? 12 : 0), step * n[1] * 0.92);
    }

    /* Codex: an up-and-over arpeggio of the chord */
    if (lvl >= 1 && layers.codex.level > 0 && section !== "break") {
      const pattern = [0, 1, 2, 3, 2, 1, 3, 2];
      if (lvl >= 2 || inBar % 2 === 0) arp(t, tones[pattern[inBar % 8]] + 12, inBar % 2 ? 0.4 : -0.4);
    }
    // Antigravity: bells on one (and three when things move), high on the chord.
    if (layers.antigravity.level > 0 && (inBar === 0 || (lvl >= 2 && inBar === 8) || (section === "finale" && inBar % 4 === 0))) {
      bell(t, tones[(inBar / 4) % 2 ? 2 : 1] + 24);
    }
    // Claude Code: the melody made from the viewer's hours, two bars long. The
    // hook carries the chorus; the breakdown's A chord leaves it resting.
    if (lvl >= 1 && layers.claude.level > 0 && !chorus && inBar % 4 === 0 && chordName !== "A") {
      const note = motif[(sectionBar % 2) * 4 + inBar / 4];
      if (note != null && (section !== "break" || inBar % 8 === 0)) lead(t, note + shift, beat * (section === "break" ? 1.8 : 0.9));
    }
    // OpenCode: a syncopated counter-line.
    if (lvl >= 2 && layers.opencode.level > 0 && [3, 6, 11, 14].includes(inBar)) pluck(t, PENTA[(sectionBar + inBar) % PENTA.length] + 12 + shift);
  }

  function tick() {
    while (nextTime < ctx.currentTime + LOOKAHEAD_S) {
      scheduleStep(stepIndex, nextTime);
      stepIndex += 1;
      // A light swing on the off-sixteenths keeps it from feeling mechanical.
      nextTime += step * (stepIndex % 2 === 1 ? 1.06 : 0.94);
    }
  }

  function frame() {
    if (stopped) return;
    const now = ctx.currentTime;
    while (beats.length && beats[0][0] <= now) {
      const [, n] = beats.shift();
      for (const fn of beatListeners) fn({ beat: n, bar: n % 4 === 0, level: SECTIONS[section].level });
    }
    requestAnimationFrame(frame);
  }

  const onVisibility = () => {
    if (stopped) return;
    if (document.hidden) void ctx.suspend();
    else void ctx.resume();
  };

  return {
    get bpm() { return bpm; },
    /**
     * The viewer's arrangement, from wrapped-story.js buildStory().music:
     * { hours, harnessShare, intensity 0..1, night }.
     */
    setYear(year) {
      bpm = Math.round(104 + 16 * Math.max(0, Math.min(1, Number(year.intensity) || 0)));
      beat = 60 / bpm;
      step = beat / 4;
      echo.delayTime.setTargetAtTime(beat * 0.75, ctx.currentTime, 0.1);
      verseChords = year.night ? VERSE_NIGHT : VERSE_DAY;
      motif = melodyFrom(year.hours);
      hook = hookFrom(motif);
      for (const [name, [base, extra]] of Object.entries(AGENT_LEVEL)) {
        const share = Math.max(0, Math.min(1, year.harnessShare?.[name] || 0));
        layers[name].level = share > 0 ? base + extra * share : 0;
        layers[name].g.gain.setTargetAtTime(layers[name].level, ctx.currentTime, 0.4);
      }
    },
    /** Begin from a user gesture (a click or tap): browsers refuse audio otherwise. */
    async start() {
      await ctx.resume();
      nextTime = ctx.currentTime + 0.08;
      out.gain.setValueAtTime(0, ctx.currentTime);
      out.gain.linearRampToValueAtTime(0.85, ctx.currentTime + 2.5);
      timer = setInterval(tick, TICK_MS);
      tick();
      requestAnimationFrame(frame);
      document.addEventListener("visibilitychange", onVisibility);
    },
    /** Move to a part of the song (a SECTIONS key) at the next bar line, for `bars` bars. */
    setSection(name, bars) {
      if (!SECTIONS[name]) throw new Error(`Unknown Wrapped music section: ${name}`);
      nextSection = name;
      nextBars = bars;
    },
    /** Bring one agent's instrument forward, or null for the full mix. */
    solo(name) {
      soloed = name;
      const t = ctx.currentTime;
      for (const l of Object.values(layers)) {
        const target = !soloed || l.name === soloed || CORE.has(l.name) ? l.level : l.level * 0.18;
        const boost = soloed && l.name === soloed ? 1.8 : 1;
        l.g.gain.setTargetAtTime(target * boost, t, 0.25);
      }
    },
    /** A one-off sound on top: "whoosh" for a new slide, "impact" for a reveal. */
    accent(kind) {
      const t = ctx.currentTime + 0.01;
      if (kind === "whoosh") {
        const src = ctx.createBufferSource();
        src.buffer = noise;
        const f = ctx.createBiquadFilter();
        f.type = "bandpass";
        f.Q.value = 1.4;
        f.frequency.setValueAtTime(500, t);
        f.frequency.exponentialRampToValueAtTime(5500, t + 0.45);
        const g = ctx.createGain();
        g.gain.setValueAtTime(0.0001, t);
        g.gain.linearRampToValueAtTime(0.12, t + 0.3);
        g.gain.exponentialRampToValueAtTime(0.001, t + 0.6);
        src.connect(f).connect(g).connect(out);
        g.connect(reverbIn);
        src.start(t);
        src.stop(t + 0.65);
      } else if (kind === "impact") {
        kick(t);
        const o = ctx.createOscillator();
        o.frequency.setValueAtTime(70, t);
        o.frequency.exponentialRampToValueAtTime(38, t + 1.2);
        const g = ctx.createGain();
        g.gain.setValueAtTime(0.5, t);
        g.gain.exponentialRampToValueAtTime(0.001, t + 1.6);
        o.connect(g).connect(out);
        o.start(t);
        o.stop(t + 1.7);
        hit(t, { type: "highpass", freq: 3000, peak: 0.25, decay: 1.6, send: 0.8 });
      }
    },
    /** Silence without stopping: the story keeps time with the beat either way. */
    setMuted(m) {
      const t = ctx.currentTime;
      out.gain.cancelScheduledValues(t);
      out.gain.setValueAtTime(out.gain.value, t);
      out.gain.linearRampToValueAtTime(m ? 0 : 0.85, t + 0.3);
    },
    onBeat(fn) {
      beatListeners.add(fn);
      return () => beatListeners.delete(fn);
    },
    /** Fade out and release the audio device. */
    async stop(fade = 1.2) {
      if (stopped) return;
      stopped = true;
      document.removeEventListener("visibilitychange", onVisibility);
      const t = ctx.currentTime;
      out.gain.cancelScheduledValues(t);
      out.gain.setValueAtTime(out.gain.value, t);
      out.gain.linearRampToValueAtTime(0, t + fade);
      await new Promise((r) => setTimeout(r, fade * 1000 + 50));
      clearInterval(timer);
      await ctx.close();
    },
  };
}

/** Eight notes of melody from 24 hours of activity: busier hours sit higher. */
export function melodyFrom(hours) {
  const h = hours;
  const max = Math.max(1, ...h);
  const notes = [];
  for (let i = 0; i < 8; i += 1) {
    const slot = h.slice(i * 3, i * 3 + 3).reduce((a, b) => a + b, 0) / 3;
    const level = slot / max;
    // A quiet stretch of the day is a rest, so the tune breathes like the day did.
    notes.push(level < 0.08 ? null : PENTA[Math.min(PENTA.length - 1, Math.round(level * (PENTA.length - 1)))]);
  }
  return notes;
}

// The shape the hook falls back on where the day was quiet: up to the octave
// and home again, all in C major pentatonic.
const CONTOUR = [67, 69, 72, 69, 67, 64, 67, 72];

/**
 * The chorus hook from the same melody. A hook never rests, so a quiet hour
 * takes the contour's note instead, and a note above E5 drops an octave so it
 * sings rather than squeaks.
 */
export function hookFrom(motif) {
  return motif.map((n, i) => (n == null ? CONTOUR[i] : n > 76 ? n - 12 : n));
}

function noiseBuffer(ctx) {
  const buf = ctx.createBuffer(1, ctx.sampleRate * 2, ctx.sampleRate);
  const data = buf.getChannelData(0);
  for (let i = 0; i < data.length; i += 1) data[i] = Math.random() * 2 - 1;
  return buf;
}

function hall(ctx, seconds) {
  const len = Math.floor(ctx.sampleRate * seconds);
  const buf = ctx.createBuffer(2, len, ctx.sampleRate);
  for (let c = 0; c < 2; c += 1) {
    const data = buf.getChannelData(c);
    for (let i = 0; i < len; i += 1) data[i] = (Math.random() * 2 - 1) * (1 - i / len) ** 2.6;
  }
  return buf;
}
