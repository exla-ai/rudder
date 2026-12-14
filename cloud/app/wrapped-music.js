// The soundtrack of Your Wrapped (wrapped.js), made in the browser with Web
// Audio from the viewer's own year: no audio files, nothing to license.
//
// The year sets the arrangement. A core of pad, bass and drums always plays;
// each agent the viewer used adds its own instrument (Claude Code a sung lead,
// Codex an arpeggio, Antigravity bells, OpenCode a pluck), louder the more of
// the work it did. The lead's melody comes from the viewer's hours of the day,
// the tempo from how hard their days ran, and the key's colour from whether
// they worked in daylight or at night. Story slides set the energy (0 to 3),
// which changes at the next bar so the music never stumbles.
//
// Timing is scheduled on the audio clock a little ahead of time (the
// lookahead pattern), so a busy main thread cannot make it drift.

const STEPS_PER_BAR = 16;
const LOOKAHEAD_S = 0.14;
const TICK_MS = 25;

// Four chords in one key, voiced to move smoothly. Daylight plays them from
// C (I V vi IV); night plays the same chords from A minor (vi IV I V).
const CHORDS = {
  C: { bass: 36, pad: [60, 64, 67, 71] },
  G: { bass: 43, pad: [59, 62, 67, 69] },
  Am: { bass: 45, pad: [57, 60, 64, 67] },
  F: { bass: 41, pad: [57, 60, 64, 65] },
};
const DAY = ["C", "G", "Am", "F"];
const NIGHT = ["Am", "F", "C", "G"];
// C major pentatonic across two octaves: every note sits over every chord.
const PENTA = [60, 62, 64, 67, 69, 72, 74, 76, 79, 81];

const hz = (midi) => 440 * 2 ** ((midi - 69) / 12);

/**
 * Made on the click that opens Wrapped (browsers allow sound only from a
 * gesture), before the year is known: it plays the pad alone until
 * setYear() gives it the viewer's arrangement.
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
  let order = DAY;
  let motif = Array(8).fill(null);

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
  out.connect(glue).connect(limit).connect(ctx.destination);

  // Shared space: a generated hall and a dotted-eighth echo.
  const reverb = ctx.createConvolver();
  reverb.buffer = hall(ctx, 2.8);
  const reverbIn = ctx.createGain();
  reverbIn.gain.value = 0.3;
  reverbIn.connect(reverb).connect(out);
  const echo = ctx.createDelay(2);
  echo.delayTime.value = beat * 0.75;
  const echoBack = ctx.createGain();
  echoBack.gain.value = 0.32;
  const echoTone = ctx.createBiquadFilter();
  echoTone.type = "lowpass";
  echoTone.frequency.value = 2600;
  const echoIn = ctx.createGain();
  echoIn.gain.value = 0.22;
  echoIn.connect(echo);
  echo.connect(echoTone).connect(echoBack).connect(echo);
  echoTone.connect(out);

  // The pump: everything melodic ducks on each beat once the kick is in.
  const pump = ctx.createGain();
  pump.connect(out);
  // One shared filter on the pad and lead opens as the story builds.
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
    pad: layer("pad", 0.16, bright),
    bass: layer("bass", 0.34),
    drums: layer("drums", 0.62, out),
    claude: layer("claude", 0, bright),
    codex: layer("codex", 0),
    antigravity: layer("antigravity", 0),
    opencode: layer("opencode", 0),
  };
  // Each agent's instrument: present when the agent was used, louder the more it did.
  const AGENT_LEVEL = { claude: [0.05, 0.11], codex: [0.04, 0.08], antigravity: [0.05, 0.09], opencode: [0.04, 0.08] };

  let energy = 0;
  let nextEnergy = 0;
  let soloed = null;
  let stepIndex = 0;
  let nextTime = 0;
  let timer = null;
  let stopped = false;
  const beats = []; // [audio time, beat number] waiting for the screen
  const beatListeners = new Set();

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

  function padChord(t, chord, length) {
    for (const note of CHORDS[chord].pad) {
      for (const detune of [-7, 6]) {
        const o = ctx.createOscillator();
        o.type = "sawtooth";
        o.frequency.value = hz(note);
        o.detune.value = detune;
        const g = ctx.createGain();
        o.connect(g).connect(layers.pad.g);
        g.connect(reverbIn);
        const end = env(g, t, { a: 0.5, peak: 0.12, d: 0.6, s: 0.8, hold: Math.max(0, length - 1.1), r: 1.1 });
        o.start(t);
        o.stop(end);
      }
    }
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

  function kick(t) {
    const o = ctx.createOscillator();
    o.frequency.setValueAtTime(155, t);
    o.frequency.exponentialRampToValueAtTime(44, t + 0.13);
    const g = ctx.createGain();
    o.connect(g).connect(layers.drums.g);
    g.gain.setValueAtTime(1, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.42);
    o.start(t);
    o.stop(t + 0.45);
  }

  function hit(t, { type, freq, q = 1, peak, decay, send = 0 }) {
    const src = ctx.createBufferSource();
    src.buffer = noise;
    const f = ctx.createBiquadFilter();
    f.type = type;
    f.frequency.value = freq;
    f.Q.value = q;
    const g = ctx.createGain();
    src.connect(f).connect(g).connect(layers.drums.g);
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

  function lead(t, midi, length) {
    // Claude Code sings: two soft saws an octave up, slow attack, vibrato.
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

  function arp(t, midi) {
    const o = ctx.createOscillator();
    o.type = "square";
    o.frequency.value = hz(midi);
    const tone = ctx.createBiquadFilter();
    tone.type = "lowpass";
    tone.frequency.setValueAtTime(3200, t);
    tone.frequency.exponentialRampToValueAtTime(700, t + 0.16);
    const g = ctx.createGain();
    o.connect(tone).connect(g).connect(layers.codex.g);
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
    o.connect(g).connect(layers.opencode.g);
    g.connect(echoIn);
    const end = env(g, t, { a: 0.002, peak: 0.6, d: 0.14 });
    o.start(t);
    o.stop(end);
  }

  /* The sequence ------------------------------------------------------- */

  function scheduleStep(i, t) {
    const inBar = i % STEPS_PER_BAR;
    const bar = Math.floor(i / STEPS_PER_BAR);
    const chord = order[bar % order.length];
    const tones = CHORDS[chord].pad;
    if (inBar === 0) {
      energy = nextEnergy;
      // The filter opens with the story; the pump comes in with the kick.
      bright.frequency.cancelScheduledValues(t);
      bright.frequency.setTargetAtTime([700, 1500, 3200, 6500][energy], t, 0.8);
      padChord(t, chord, beat * 4);
    }
    if (inBar % 4 === 0) {
      beats.push([t, i / 4]);
      if (energy >= 2) {
        pump.gain.cancelScheduledValues(t);
        pump.gain.setValueAtTime(0.45, t);
        pump.gain.linearRampToValueAtTime(1, t + beat * 0.55);
      } else {
        pump.gain.setValueAtTime(1, t);
      }
    }
    // Drums.
    if (energy >= 2 && inBar % 4 === 0) kick(t);
    if (energy === 1 && inBar === 0) kick(t);
    if (energy >= 2 && (inBar === 4 || inBar === 12)) hit(t, { type: "bandpass", freq: 1700, q: 0.9, peak: 0.55, decay: 0.22, send: 0.3 });
    if (energy >= 1 && inBar % 4 === 2) hit(t, { type: "highpass", freq: 7500, peak: 0.22, decay: 0.05 });
    if (energy >= 3 && inBar % 2 === 1) hit(t, { type: "highpass", freq: 9000, peak: 0.1, decay: 0.03 });
    // Bass: root on the beat, octave pop on the offbeat once things move.
    if (energy >= 1 && inBar % 4 === 0) bassNote(t, CHORDS[chord].bass, beat * 0.85);
    if (energy >= 2 && inBar % 4 === 2) bassNote(t, CHORDS[chord].bass + 12, beat * 0.35);
    // Codex: an up-and-over arpeggio of the chord.
    if (energy >= 1 && layers.codex.level > 0 && (energy >= 2 || inBar % 2 === 0)) {
      const pattern = [0, 1, 2, 3, 2, 1, 3, 2];
      arp(t, tones[pattern[inBar % 8]] + 12);
    }
    // Antigravity: bells on one and three, high on the chord's third and fifth.
    if (layers.antigravity.level > 0 && (inBar === 0 || (energy >= 2 && inBar === 8))) bell(t, tones[inBar === 0 ? 1 : 2] + 24);
    // Claude Code: the melody made from the viewer's hours, two bars long.
    if (energy >= 1 && layers.claude.level > 0 && inBar % 4 === 0) {
      const note = motif[(bar % 2) * 4 + inBar / 4];
      if (note != null) lead(t, note, beat * 0.9);
    }
    // OpenCode: a syncopated counter-line.
    if (energy >= 2 && layers.opencode.level > 0 && [3, 6, 11, 14].includes(inBar)) pluck(t, PENTA[(bar + inBar) % PENTA.length] + 12);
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
      for (const fn of beatListeners) fn({ beat: n, bar: n % 4 === 0, energy });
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
      order = year.night ? NIGHT : DAY;
      motif = melodyFrom(year.hours);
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
    /** 0 pad alone, 1 groove, 2 full band, 3 everything open. From the next bar. */
    setEnergy(n) {
      nextEnergy = Math.max(0, Math.min(3, n | 0));
    },
    /** Bring one agent's instrument forward, or null for the full mix. */
    solo(name) {
      soloed = name;
      const t = ctx.currentTime;
      for (const l of Object.values(layers)) {
        const target = !soloed || l.name === soloed || l.name === "drums" || l.name === "bass" ? l.level : l.level * 0.18;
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
        g.gain.linearRampToValueAtTime(0.16, t + 0.3);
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
