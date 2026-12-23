// The right-hand slot beside the conversation, shared by Files, Canvas, the
// terminal and Notes. On desktop it is the shell's right column (`.dsk-files`,
// app.js DesktopShell), sized by dragging its left edge, with the width kept
// on this device. Narrower, the panel is a full-screen sheet over the page,
// which stays mounted underneath.
//
// One panel at a time. A panel is `{ el, close }`: `close()` resolves false to
// keep the slot (Files holding unsaved edits), true once it has stopped.
// Opening one asks the panel there to close first, and opens only if it did.
import { triggerHaptic } from "/app/feel.js";
import { ls } from "/app/core.js";

const WIDTH_KEY = "rudder.filesWidth";
let occupant = null;
let sideFocused = false;

const column = () => document.querySelector(".dsk-files");

function trackZone(e) {
  if (!occupant) { sideFocused = false; return; }
  const t = e.target;
  if (!(t instanceof Node)) return;
  if (occupant.el.contains(t)) sideFocused = true;
  else if (document.getElementById("main")?.contains(t)) sideFocused = false;
}
document.addEventListener("pointerdown", trackZone, { capture: true, passive: true });
document.addEventListener("focusin", trackZone, { capture: true });

/** The panel in the slot, or null. */
export function sideOccupant() {
  return occupant;
}

/** Whether the user opened or last interacted with the side panel rather than #main. */
export function sideHasFocus() {
  return Boolean(occupant && sideFocused);
}

/** Put `panel` in the slot. Resolves false when the panel there kept it. */
export async function openSide(panel) {
  const wasSame = occupant === panel;
  const wasOccupied = Boolean(occupant && occupant !== panel);
  if (wasOccupied) {
    const leaving = occupant;
    if (!(await leaving.close())) return false;
    if (occupant === leaving) detach(leaving);
  }
  occupant = panel;
  sideFocused = true;
  placeSide();
  if (!wasSame && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
    const cls = wasOccupied ? "side-swapping" : "side-entering";
    panel.el.classList.remove("side-entering", "side-swapping");
    void panel.el.offsetWidth;
    panel.el.classList.add(cls);
    panel.el.addEventListener("animationend", () => panel.el.classList.remove("side-entering", "side-swapping"), { once: true });
  }
  return true;
}

/** Take `panel` out of the slot (only if it is there). */
export function closeSide(panel) {
  if (occupant !== panel) return;
  occupant = null;
  sideFocused = false;
  detach(panel);
}

/** Put the panel in the slot where it belongs now: the desktop shell is
 * rebuilt when the window crosses its breakpoint, so the column it was in may
 * be gone, or there may be one now. */
export function placeSide() {
  if (!occupant) return;
  const { el } = occupant;
  const col = column();
  if (!col) {
    el.classList.add("side-sheet");
    if (el.parentElement !== document.body) document.body.appendChild(el);
    return;
  }
  el.classList.remove("side-sheet");
  if (el.parentElement !== col) col.replaceChildren(el);
  col.hidden = false;
  const dsk = col.closest(".dsk");
  dsk?.classList.add("with-files");
  const width = Number(ls.get(occupant.widthKey || WIDTH_KEY));
  if (width) dsk?.style.setProperty("--files-w", `${width}px`);
  else dsk?.style.removeProperty("--files-w");
}

function detach(panel) {
  panel.el.remove();
  const col = column();
  if (col && !col.firstElementChild) {
    col.hidden = true;
    col.closest(".dsk")?.classList.remove("with-files");
  }
}

/** Desktop split and side panel share one interaction. The side handle is in
 * the grid itself so the panel's overflow can't clip its touch target. */
export function wirePaneDividers(main, getSplit, saveSplit, signal) {
  const dsk = main.closest(".dsk");
  const side = dsk.querySelector(".dsk-files");
  const left = main.querySelector(".p0");
  const edge = document.createElement("div");
  edge.className = "side-grip";
  side.before(edge);

  // Only commit on release. A cancelled drag restores the original preference,
  // including a responsive width that was never explicitly set.
  function connect(grip, label, panel) {
    grip.removeAttribute("aria-hidden");
    grip.tabIndex = 0;
    grip.setAttribute("role", "separator");
    grip.setAttribute("aria-orientation", "vertical");
    grip.setAttribute("aria-label", label);
    grip.title = "Drag or use arrow keys to resize. Double-click to balance.";
    const size = () => {
      const width = main.clientWidth + (panel ? side.offsetWidth : -1);
      const position = panel ? main.clientWidth : left.offsetWidth;
      return { width, position };
    };
    const observer = new ResizeObserver(() => {
      const { width, position } = size();
      if (!width) return;
      const share = Math.round(position / width * 100);
      grip.setAttribute("aria-valuenow", String(share));
      grip.dataset.sizes = `${share}% / ${100 - share}%`;
    });
    observer.observe(panel ? side : left);
    observer.observe(main);
    signal.addEventListener("abort", () => observer.disconnect());

    const host = panel ? dsk : main;
    const property = panel ? "--files-w" : "--split";
    let balance;
    function start() {
      balance?.cancel();
      const { width, position } = size();
      const initial = host.style.getPropertyValue(property);
      const target = panel ? occupant : getSplit();
      const current = () => target && target === (panel ? occupant : getSplit());
      let centered = Math.abs(position - width / 2) < 1;
      const move = (x) => {
        if (!current()) return;
        host.style.setProperty(property, panel ? `${Math.round(width - x)}px` : String(x / width));
        const atCenter = x === width / 2;
        // Only tick on entry, and only if CSS allowed the pane to reach center.
        if (atCenter && !centered && Math.abs(size().position - width / 2) < 1) triggerHaptic("snap");
        centered = atCenter;
      };
      function finish(cancel) {
        if (!current()) return;
        if (cancel) { host.style.setProperty(property, initial); return; }
        // Save the visible sizes after CSS clamps the handles at either end.
        if (panel) {
          const pixels = side.offsetWidth;
          host.style.setProperty(property, `${pixels}px`);
          ls.set(target.widthKey || WIDTH_KEY, pixels);
        } else {
          target.ratio = left.getBoundingClientRect().width / width;
          host.style.setProperty(property, String(target.ratio));
          saveSplit();
        }
      }
      return { width, position, move, finish };
    }
    grip.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || !e.isPrimary || dsk.classList.contains("resizing")) return;
      e.preventDefault();
      grip.setPointerCapture(e.pointerId);
      const drag = new AbortController();
      const opts = { signal: drag.signal };
      const { width, position, move, finish } = start();
      let moved = false;
      dsk.classList.add("resizing");
      grip.classList.add("dragging");
      grip.addEventListener("pointermove", (ev) => {
        if (ev.pointerId !== e.pointerId) return;
        const x = position + ev.clientX - e.clientX;
        if (!moved && Math.abs(x - position) < 2) return;
        moved = true;
        move(Math.abs(x - width / 2) < 9 ? width / 2 : x);
      }, opts);
      function stop(cancel) {
        drag.abort();
        grip.classList.remove("dragging");
        dsk.classList.remove("resizing");
        if (grip.hasPointerCapture(e.pointerId)) grip.releasePointerCapture(e.pointerId);
        if (moved) finish(cancel);
      }
      grip.addEventListener("pointerup", (ev) => { if (ev.pointerId === e.pointerId) stop(false); }, opts);
      grip.addEventListener("lostpointercapture", (ev) => { if (ev.pointerId === e.pointerId) stop(true); }, opts);
      window.addEventListener("blur", () => stop(true), opts);
      window.addEventListener("keydown", (ev) => {
        if (ev.key !== "Escape") return;
        ev.preventDefault();
        ev.stopPropagation();
        stop(true);
      }, { ...opts, capture: true });
      signal.addEventListener("abort", () => stop(true), opts);
    });
    function resize(key, step) {
      const { width, position, move, finish } = start();
      const animate = key === "Enter" && !matchMedia("(prefers-reduced-motion: reduce)").matches;
      const element = panel ? dsk : left;
      const dimension = panel ? "gridTemplateColumns" : "flexBasis";
      const before = animate && getComputedStyle(element)[dimension];
      move({ ArrowLeft: position - step, ArrowRight: position + step, Home: 0, End: width, Enter: width / 2 }[key]);
      finish(false);
      if (animate) {
        balance = element.animate({ [dimension]: [before, getComputedStyle(element)[dimension]] }, {
          duration: 175, easing: "cubic-bezier(.2,.75,.2,1)",
        });
      }
    }
    grip.addEventListener("dblclick", () => resize("Enter"));
    grip.addEventListener("keydown", (e) => {
      if (e.altKey || e.metaKey || e.ctrlKey || !["ArrowLeft", "ArrowRight", "Home", "End", "Enter"].includes(e.key)) return;
      e.preventDefault();
      e.stopPropagation();
      resize(e.key, e.shiftKey ? 8 : 32);
    });
  }
  connect(main.querySelector(".pane-div"), "Resize conversations", false);
  connect(edge, "Resize side panel", true);
}
