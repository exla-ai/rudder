// The right-hand slot beside the conversation, shared by Files, Canvas, the
// terminal and Notes. On desktop it is the shell's right column (`.dsk-files`,
// app.js DesktopShell), sized by dragging its left edge, with the width kept
// on this device. Narrower, the panel is a full-screen sheet over the page,
// which stays mounted underneath.
//
// One panel at a time. A panel is `{ el, close }`: `close()` resolves false to
// keep the slot (Files holding unsaved edits), true once it has stopped.
// Opening one asks the panel there to close first, and opens only if it did.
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

/** A panel's left-edge grip (pointerdown): drag to size the desktop column. */
export function dragColumn(e) {
  const dsk = e.currentTarget.closest(".dsk");
  if (!dsk) return;
  e.preventDefault();
  const grip = e.currentTarget;
  grip.setPointerCapture(e.pointerId);
  dsk.classList.add("resizing");
  // Every listener of this drag goes when the pointer is released or lost.
  const drag = new AbortController();
  grip.addEventListener("pointermove", (ev) => {
    const width = Math.round(Math.min(Math.max(window.innerWidth - ev.clientX, 360), window.innerWidth - 420));
    dsk.style.setProperty("--files-w", `${width}px`);
  }, { signal: drag.signal });
  grip.addEventListener("lostpointercapture", () => {
    drag.abort();
    dsk.classList.remove("resizing");
    const width = parseInt(getComputedStyle(dsk).getPropertyValue("--files-w"), 10);
    if (width) ls.set(occupant?.widthKey || WIDTH_KEY, width);
  }, { signal: drag.signal });
}
