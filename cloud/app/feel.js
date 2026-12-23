// Soft, warm Web Audio chimes and tactile haptic feedback (feel.js).
//
// Synthesizes calm, marimba/kalimba-inspired sounds (no audio file bloat) and
// triggers native haptics on Android (navigator.vibrate), iOS Safari 17.4+ /
// PWA (offscreen <input type="checkbox" switch> Taptic trigger), and native
// WKWebView bridges when present.

import { ls, NATIVE, postNative } from "/app/core.js";

const SOUND_KEY = "rudder.notify.sound";
const HAPTIC_KEY = "rudder.haptics";

let audioCtx = null;
let iosHapticLabel = null;

export function soundsEnabled() {
  return ls.get(SOUND_KEY, true) !== false;
}

export function hapticsEnabled() {
  return ls.get(HAPTIC_KEY, true) !== false;
}

export function setHapticsEnabled(enabled) {
  ls.set(HAPTIC_KEY, enabled);
}

const iosSwitch = /iPhone|iPad|iPod/i.test(globalThis.navigator?.userAgent || "");
export const supportsHaptics = !!NATIVE || typeof globalThis.navigator?.vibrate === "function" || iosSwitch;

function getAudioCtx() {
  if (typeof window === "undefined") return null;
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return null;
  if (!audioCtx) audioCtx = new Ctx();
  if (audioCtx.state === "suspended") {
    audioCtx.resume().catch(() => {});
  }
  return audioCtx;
}

/**
 * Play one soft marimba-like note: fundamental sine + gentle 2nd harmonic
 * passed through a warm low-pass filter with smooth attack & exponential decay.
 */
function playSoftPluck(ctx, { freq, start, duration = 0.22, peak = 0.035, slideTo = null }) {
  const filter = ctx.createBiquadFilter();
  filter.type = "lowpass";
  filter.frequency.setValueAtTime(Math.min(3400, freq * 3.2), start);
  filter.Q.setValueAtTime(0.7, start);
  filter.connect(ctx.destination);

  const master = ctx.createGain();
  master.gain.setValueAtTime(0.0001, start);
  master.gain.linearRampToValueAtTime(peak, start + 0.011);
  master.gain.exponentialRampToValueAtTime(0.0001, start + duration);
  master.connect(filter);

  // Fundamental
  const osc1 = ctx.createOscillator();
  osc1.type = "sine";
  osc1.frequency.setValueAtTime(freq, start);
  if (slideTo) osc1.frequency.exponentialRampToValueAtTime(slideTo, start + duration * 0.6);
  osc1.connect(master);
  osc1.start(start);
  osc1.stop(start + duration + 0.02);

  // Subtle warm overtone (triangle an octave above at 20% gain)
  const osc2 = ctx.createOscillator();
  const g2 = ctx.createGain();
  osc2.type = "triangle";
  osc2.frequency.setValueAtTime(freq * 2, start);
  g2.gain.setValueAtTime(0.18, start);
  g2.gain.exponentialRampToValueAtTime(0.001, start + duration * 0.55);
  osc2.connect(g2);
  g2.connect(master);
  osc2.start(start);
  osc2.stop(start + duration + 0.02);
}

export function playSoftSound(kind = "tap") {
  if (!soundsEnabled()) return;
  try {
    const ctx = getAudioCtx();
    if (!ctx) return;
    const t = ctx.currentTime + 0.004;

    if (kind === "send") {
      // Soft, crisp woody bubble pop
      playSoftPluck(ctx, { freq: 330, slideTo: 440, start: t, duration: 0.085, peak: 0.022 });
    } else if (kind === "thread") {
      // Gentle rising fifth (D5 -> A5) — feels like opening a side thread
      playSoftPluck(ctx, { freq: 587.33, start: t, duration: 0.16, peak: 0.028 });
      playSoftPluck(ctx, { freq: 880.0, start: t + 0.06, duration: 0.22, peak: 0.026 });
    } else if (kind === "done") {
      // Warm major-9th arpeggio (C5 -> E5 -> G5 -> D6)
      playSoftPluck(ctx, { freq: 523.25, start: t, duration: 0.22, peak: 0.026 });
      playSoftPluck(ctx, { freq: 659.25, start: t + 0.055, duration: 0.24, peak: 0.028 });
      playSoftPluck(ctx, { freq: 783.99, start: t + 0.11, duration: 0.28, peak: 0.024 });
      playSoftPluck(ctx, { freq: 1174.66, start: t + 0.165, duration: 0.34, peak: 0.016 });
    } else if (kind === "needs") {
      // Calm, warm Slack-inspired double-tap bell (E5 -> B5)
      playSoftPluck(ctx, { freq: 659.25, start: t, duration: 0.17, peak: 0.038 });
      playSoftPluck(ctx, { freq: 987.77, start: t + 0.085, duration: 0.26, peak: 0.036 });
    } else if (kind === "error") {
      // Muted low double thud
      playSoftPluck(ctx, { freq: 240, slideTo: 196, start: t, duration: 0.14, peak: 0.03 });
      playSoftPluck(ctx, { freq: 196, slideTo: 165, start: t + 0.09, duration: 0.18, peak: 0.026 });
    } else {
      // Whisper-quiet soft UI tick
      playSoftPluck(ctx, { freq: 520, slideTo: 600, start: t, duration: 0.055, peak: 0.014 });
    }
  } catch {
    // Ignore autoplay restrictions before first user gesture.
  }
}

const VIBRATE_PATTERNS = {
  tap: 8,
  selection: 6,
  snap: 10,
  send: 10,
  thread: [10, 32, 14],
  done: [12, 38, 16],
  needs: [16, 48, 16, 48, 20],
  error: [26, 40, 26],
};

function triggerIosSwitchHaptic() {
  if (typeof document === "undefined" || !document.body) return;
  try {
    if (!iosHapticLabel) {
      const label = document.createElement("label");
      label.setAttribute("aria-hidden", "true");
      label.style.cssText = "position:fixed;left:-9999px;top:-9999px;width:1px;height:1px;opacity:0;pointer-events:none;";
      const input = document.createElement("input");
      input.type = "checkbox";
      input.setAttribute("switch", "");
      label.appendChild(input);
      document.body.appendChild(label);
      iosHapticLabel = label;
    }
    iosHapticLabel.click();
  } catch {
    // Not supported; ignore.
  }
}

// One gesture can both focus a pane and select its tab. Coalesce those
// ticks and limit fast drags without queuing feedback after release.
let lastTick = -Infinity;
export function triggerHaptic(kind = "tap") {
  if (!supportsHaptics || !hapticsEnabled()) return;
  if (kind === "selection" || kind === "snap" || kind === "tap") {
    const now = performance.now();
    if (now - lastTick < 50) return;
    lastTick = now;
  }
  if (NATIVE) {
    postNative({ type: "haptic", kind });
    return;
  }
  try {
    if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
      navigator.vibrate(VIBRATE_PATTERNS[kind] ?? 10);
      return;
    }
    // iOS Safari 17.4+ / iPhone PWA Taptic Engine micro-haptic on user gesture.
    if (iosSwitch) {
      triggerIosSwitchHaptic();
    }
  } catch {
    // Ignore quietly.
  }
}

/** Play both the matching soft sound and tactile haptic for an event. */
export function feel(kind = "tap", { sound = true, haptic = true } = {}) {
  if (haptic) triggerHaptic(kind);
  if (sound) playSoftSound(kind);
}
