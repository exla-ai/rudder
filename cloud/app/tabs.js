// Tabs in the desktop shell: several pages open at once, each in its own tab,
// like a browser. A tab is a page (an agent's chat, a project, the home
// screen), plus two agents side by side when it has a split. The tab on screen
// is the URL: opening a chat that already has a tab selects that tab.
// Other navigation changes the current tab.
//
// Tabs group by project (tab-groups.js): a project's tabs sit together after a
// chip with its name, and pages of no project come first. A tab that goes to
// another project's page moves to that project's group. A click on a chip
// collapses its group to the chip, which then says how many tabs it hides and
// whether one of their agents is working or needs you; the tab on screen
// stays out beside it. The chip's menu (right click, the context-menu key or
// Shift+F10) opens a tab in the project, collapses the other projects, moves
// the group left or right, sets the project's color, or closes the group's
// tabs. Which groups are collapsed and their order belong to this device; a
// project's color belongs to the account.
//
// A tab you leave keeps its screens mounted, out of sight at the size they
// had, so its chat, scroll, draft and focus are where you left them, and its
// chat keeps following the agent. Tabs belong to this device and come back
// after a reload. Phones have no shell, and no tabs.
//
// Threads mode (slack-mode.js) hides the strip and has a place of its own,
// kept the way a tab is: its page, its two threads side by side and its
// screens. Moving around in Threads changes that place and never a tab, so
// Chat comes back on the tab and chat you left, and Threads on its channel
// and thread.
//
// The + button opens a tab. In the Mac app the bar appears with the second
// tab, and Cmd+T opens a tab even with the bar hidden. Cmd+, focuses an open
// Settings tab or opens Settings in a new tab to the left of the current one.
// Cmd+W closes a tab (the last one leaves Cmd+W to the window). Control+Tab
// and Control+Shift+Tab step through the tabs in sight, as do Cmd+Shift+[ and
// Cmd+Shift+]. Cmd+1 to Cmd+8 jump to one and Cmd+9 to the last. Cmd+Option+[
// and Cmd+Option+] go to the previous and next project, to the tab last used
// there. Cmd+click on a link opens it in a tab at the end of its project's
// group. A browser keeps those keys for its own tabs.
// Drag a tab to reorder it within its group, or a chip to move its project's
// group, its tabs with it, among the other projects'.
import { triggerHaptic } from "/app/feel.js";
import { h, icon, setText, reconcile } from "/app/render.js";
import { ls, PLATFORM } from "/app/core.js";
import { tabDragPosition } from "/app/tab-drag.js";
import { COLORS, arrange, groupColors, groupsOf, moveGroup, ownColor, placeFor, placeLeftOf, regroup } from "/app/tab-groups.js";
import { rowMenu, showAgentMenu } from "/app/agent-menu.js";
import { teamAgent } from "/app/team.js";
import { artifactTitle } from "/app/artifacts.js";

const KEY = "rudder.tabs"; // { tabs: [{ id, path, split }], active, collapsed: [ws] }
const PLACE_KEY = "rudder.threadsPlace"; // { path, split }
const MAC = PLATFORM === "mac";
export const isChatRoute = (r) => r.name === "agent" || r.name === "all-agent" || r.name === "team-agent";
const newId = () => Math.random().toString(36).slice(2, 10);
const TAB_MOVE = { id: "tab-reorder", duration: 190, easing: "cubic-bezier(.2,.75,.2,1)" };

/**
 * `main`: the shell's main area, whose panes hold the screens. The shell's
 * hooks: `park()` takes the screens off its panes and returns them, per pane
 * ([{ route, screen } | null]); `loadSplit(split)` gives it the split of the
 * tab coming in. `canSplit()` says whether the window has room for both panes.
 * `navigate`, `parseRoute`, `projectPath`, `findAgent`,
 * `findProject` and `agentStatus` are the app's own, as are
 * `chosenColor(ws)` (the color the account chose for a project, or null)
 * and `setColor(ws, color)`.
 */
export function Tabs({ main, cycleChannel, park, loadSplit, canSplit, navigate, parseRoute, projectPath, findAgent, findProject, agentStatus, chosenColor, setColor, threads }) {
  // A tab's group: the project of its page (of a split's left agent), or null
  // for a page of no project of yours.
  const groupOf = (t) => {
    const r = parseRoute(t.path);
    if (r.name === "agent" && t.split?.panes.some((p) => p.ws === r.ws && p.run === r.run)) return t.split.panes[0].ws;
    return r.name === "agent" || r.name === "project" || r.name === "artifact" ? r.ws : null;
  };
  const projectName = (ws) => {
    const p = findProject(ws);
    return p?.name || p?.repo || "Project";
  };
  const saved = ls.get(KEY);
  // `kept`: the screens of a tab that is not on screen, per pane, in memory only.
  let tabs = arrange(saved ? saved.tabs.map((t) => ({ ...t, kept: null, focus: null })) : [{ id: newId(), path: location.pathname, split: null, kept: null, focus: null }], groupOf);
  let active = tabs.some((t) => t.id === saved?.active) ? saved.active : tabs[0].id;
  // Threads mode's place, and whether it is the one on screen (`threads()` at start).
  const savedPlace = ls.get(PLACE_KEY);
  const place = { id: "threads", path: savedPlace?.path || null, split: savedPlace?.split || null, kept: null, focus: null };
  let away = threads();
  // Projects whose group is collapsed to its chip.
  const collapsed = new Set(saved?.collapsed);
  // Per project, the tab last on screen in its group (Cmd+Option+[ and ]).
  const lastUsed = new Map();
  // The color of each project with a group in the strip (groupColors), as last painted.
  let colors = new Map();
  const cur = () => (away ? place : tabs.find((t) => t.id === active));
  // In sight: the tab on screen, and every tab of an expanded group.
  const shown = (t) => t.id === active || !collapsed.has(groupOf(t));
  const save = () => {
    // A project with no tabs left starts expanded when one opens again.
    for (const key of collapsed) if (!tabs.some((t) => groupOf(t) === key)) collapsed.delete(key);
    ls.set(KEY, { tabs: tabs.map(({ id, path, split }) => ({ id, path, split })), active, collapsed: [...collapsed] });
    ls.set(PLACE_KEY, { path: place.path, split: place.split });
  };

  const shortcut = (keys) => (MAC ? ` (${keys})` : "");
  const el = h(`<div class="tab-strip">
    <div class="tab-list" role="tablist" aria-label="Tabs"></div>
    <button type="button" class="tab-new" aria-label="New tab">${icon("plus")}</button>
    <span class="sr-only" role="status"></span>
  </div>`);
  const list = el.querySelector(".tab-list");
  const newBtn = el.querySelector(".tab-new");
  newBtn.title = `New tab${shortcut("Cmd+T")}`;
  const announcement = el.querySelector("[role=status]");
  const life = new AbortController();
  const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
  let drag = null;
  let draggedClick = false;
  // The tab last scrolled into sight: a strip too long for the window brings
  // the tab on screen into view when it changes or moves, and only then.
  let inSight = null;

  // A parked screen keeps the size it had, out of sight and out of reach, so
  // nothing in it lays out again or scrolls while it waits.
  const hide = (k) => {
    const r = k.screen.el.getBoundingClientRect();
    k.screen.el.style.width = `${r.width}px`;
    k.screen.el.style.height = `${r.height}px`;
    k.screen.el.classList.add("tab-off");
    k.screen.el.inert = true;
  };
  const unhide = (k) => {
    k.screen.el.style.removeProperty("width");
    k.screen.el.style.removeProperty("height");
    k.screen.el.classList.remove("tab-off");
    k.screen.el.inert = false;
  };
  const drop = (t) => {
    for (const k of t.kept || []) {
      if (!k) continue;
      k.screen.destroy?.();
      k.screen.el.remove();
    }
    t.kept = null;
    t.focus = null;
  };

  // The screens on the panes park with the page on screen (a tab, or
  // Threads' place), out of sight, focus and all.
  function leave() {
    endDrag(false, false);
    const from = cur();
    from.kept = park();
    const focused = document.activeElement;
    from.focus = from.kept.some((k) => k?.screen.el.contains(focused)) ? focused : null;
    // Blur before hiding so WebKit detaches its text input client cleanly.
    from.focus?.blur?.();
    for (const k of from.kept) if (k) hide(k);
  }
  // The shell opens the page now current (`path`, or its own), taking back
  // its parked screens (revive) and the focus they had.
  function arrive(path, show, dir) {
    save();
    const to = cur();
    const previousPage = to.path ? parseRoute(to.path).path : null;
    loadSplit(to.split);
    if (show) show();
    else navigate(path || to.path, { replace: true, dir });
    // Screens the page no longer has room for (a split on a narrower window).
    const focus = to.focus;
    drop(to);
    return focus?.isConnected && parseRoute(to.path).path === previousPage ? focus : null;
  }

  // Leaves the tab on screen for tab `id`: its screens park, and the shell
  // opens the other tab's page, taking back any of its screens (revive).
  function select(id, show) {
    if (id === active || away) return;
    triggerHaptic("selection");
    const positions = collapsed.has(groupOf(cur())) ? tabPositions() : null;
    const stripFocused = list.contains(document.activeElement);
    leave();
    active = id;
    const focus = arrive(null, show);
    paint();
    if (positions) settle(positions);
    if (stripFocused) list.querySelector(".tab.on > .tab-b")?.focus({ preventScroll: true });
    else focus?.focus({ preventScroll: true });
  }
  // The shell building pane `i` for `path` in mode `threads`: the parked
  // screen of the page on screen, if it has one built in that mode.
  function revive(i, path, threads) {
    const t = cur();
    const k = t.kept?.[i];
    if (!k || k.route.path !== path || k.threads !== threads) return null;
    t.kept[i] = null;
    unhide(k);
    return k.screen;
  }

  // To Threads, on `path`: the tab on screen parks as it is.
  function toThreads(path) {
    if (away) { if (path !== location.pathname) navigate(path, { replace: true, dir: "fade" }); return; }
    leave();
    away = true;
    arrive(path, null, "fade")?.focus({ preventScroll: true });
    paint();
  }
  // Back to Chat. With `path` (the chat the thread on screen is), the tab
  // that has it, or a new tab for it, side by side with the other thread if
  // Threads showed two; with none, the tab left for Threads.
  function toChat(path) {
    if (!away) return;
    const r = path && parseRoute(path);
    const pair = r && canSplit() && place.split?.panes.some((p) => p.ws === r.ws && p.run === r.run)
      ? { panes: place.split.panes.map((p) => ({ ...p })), ratio: place.split.ratio } : null;
    leave();
    away = false;
    if (r) {
      const tab = chatTab(r);
      if (tab) active = tab.id;
      else {
        const t = { id: newId(), path, split: pair, kept: null, focus: null };
        const key = groupOf(t);
        tabs.splice(placeFor(tabs, key, groupOf), 0, t);
        collapsed.delete(key);
        active = t.id;
      }
    }
    arrive(null, null, "fade")?.focus({ preventScroll: true });
    paint();
  }

  function chatTab(route) {
    if (!isChatRoute(route)) return null;
    const matches = (t) => {
      const r = parseRoute(t.path);
      if (r.path === route.path) return true;
      if (r.name !== "agent" || route.name !== "agent" || !canSplit() || !t.split) return false;
      const hasPane = ({ ws, run }) => t.split.panes.some((p) => p.ws === ws && p.run === run);
      return hasPane(r) && hasPane(route);
    };
    const here = tabs.find((t) => t.id === active);
    return matches(here) ? here : tabs.find(matches);
  }
  function focusChat(route, show) {
    if (away) return false;
    const tab = chatTab(route);
    if (!tab || tab.id === active) return false;
    select(tab.id, show);
    return true;
  }

  // A new tab opens where you start an agent: the project on screen (its task
  // box takes the typing), or the home screen. Every new tab, a link's
  // (`path`) too, goes to the end of its project's group, which opens.
  function open(path = null, { behind = false } = {}) {
    // Threads has no tabs: the page opens in its place.
    if (away) { if (path) navigate(path); return; }
    const existing = path && chatTab(parseRoute(path));
    if (existing) {
      if (!behind) select(existing.id);
      return;
    }
    endDrag(false, false);
    const r = parseRoute(location.pathname);
    const t = { id: newId(), path: path || (r.name === "agent" || r.name === "project" ? projectPath(r.ws) : "/app"), split: null, kept: null, focus: null };
    const key = groupOf(t);
    tabs.splice(placeFor(tabs, key, groupOf), 0, t);
    collapsed.delete(key);
    save();
    if (behind) { paint(); return; }
    select(t.id);
    main.querySelector(".dsk-pane > .screen:not(.tab-off) .composer textarea")?.focus();
  }
  // Focus Settings if a tab already holds it, else open Settings in a new tab
  // to the left of where it was invoked.
  function openSettingsTab() {
    if (away) { navigate("/app/settings"); return; }
    const here = cur();
    const isSettings = (t) => parseRoute(t.path).name === "settings";
    const existing = isSettings(here) ? here : tabs.find(isSettings);
    if (existing) {
      if (existing.id !== active) select(existing.id);
      return;
    }
    endDrag(false, false);
    const positions = collapsed.has(groupOf(here)) ? null : tabPositions();
    const t = { id: newId(), path: "/app/settings", split: null, kept: null, focus: null };
    tabs.splice(placeLeftOf(tabs, null, here, groupOf), 0, t);
    save();
    select(t.id);
    if (positions) settle(positions);
  }
  // The tab that takes the place of the tabs `gone` (side by side) when they
  // close: the next one in sight to the right, as in a browser, or else to
  // the left.
  function successor(gone) {
    const after = tabs.slice(tabs.indexOf(gone.at(-1)) + 1);
    const before = tabs.slice(0, tabs.indexOf(gone[0])).reverse();
    return after.find(shown) || before.find(shown) || after[0] || before[0];
  }
  function closeAll(gone) {
    if (gone.length >= tabs.length) return;
    endDrag(false, false);
    if (gone.includes(cur())) select(successor(gone).id);
    for (const t of gone) drop(t);
    tabs = tabs.filter((t) => !gone.includes(t));
    save();
    paint();
  }
  const close = (id) => closeAll(tabs.filter((t) => t.id === id));
  // Cycle targets in strip order: every tab of an expanded group, and one
  // representative (lastUsed or first) for each collapsed group so Control+Tab
  // and Control+Shift+Tab reverse cleanly instead of dropping collapsed groups.
  const cycleTabs = () => groupsOf(tabs, groupOf).flatMap((g) => {
    if (g.key === null || !collapsed.has(g.key)) return g.tabs;
    const here = g.tabs.find((t) => t.id === active) || g.tabs.find((t) => t.id === lastUsed.get(g.key)) || g.tabs[0];
    return here ? [here] : [];
  });
  const step = (dir) => {
    const seen = cycleTabs();
    if (seen.length < 2) return;
    const i = seen.indexOf(cur());
    select(seen[(i + dir + seen.length) % seen.length].id);
  };
  // To the previous or next project's group, to the tab last on screen there.
  const stepGroup = (dir) => {
    const groups = groupsOf(tabs, groupOf).filter((g) => g.key !== null);
    const here = groups.findIndex((g) => g.key === groupOf(cur()));
    const to = here < 0 ? groups.at(dir > 0 ? 0 : -1) : groups[(here + dir + groups.length) % groups.length];
    if (!to || to.key === groupOf(cur())) return;
    select((to.tabs.find((t) => t.id === lastUsed.get(to.key)) || to.tabs[0]).id);
  };
  function toggle(key) {
    endDrag(false, false);
    if (collapsed.has(key)) collapsed.delete(key);
    else collapsed.add(key);
    save();
    paint();
  }
  // A chip's menu: right click, or the context-menu key or Shift+F10 on it.
  function groupMenu(key, at, chip) {
    const name = projectName(key);
    const own = tabs.filter((t) => groupOf(t) === key);
    const projects = groupsOf(tabs, groupOf).filter((g) => g.key !== null);
    const others = projects.filter((g) => g.key !== key);
    const place = projects.findIndex((g) => g.key === key);
    const shift = (to) => {
      const positions = tabPositions();
      reorderGroup(key, to);
      settle(positions);
    };
    showAgentMenu({
      ...at,
      label: name,
      returnFocus: chip,
      items: [
        { label: `New tab in ${name}`, icon: "plus", run: () => open(projectPath(key)) },
        {
          label: "Collapse other projects", icon: "chevron", disabled: !others.length,
          run: () => {
            for (const g of others) collapsed.add(g.key);
            collapsed.delete(key);
            save();
            paint();
          },
        },
        { label: "Move left", icon: "back", disabled: place === 0, run: () => shift(place - 1) },
        { label: "Move right", icon: "chevron", disabled: place === projects.length - 1, run: () => shift(place + 1) },
        "divider",
        {
          label: "Color",
          swatches: COLORS.map((c) => ({ value: c, label: `Color: ${c[0].toUpperCase()}${c.slice(1)}`, checked: c === colors.get(key) })),
          pick: (c) => setColor(key, c),
        },
        "divider",
        // The last tabs stay, as the last tab does.
        { label: own.length === 1 ? "Close tab" : `Close ${own.length} tabs`, icon: "x", disabled: own.length === tabs.length, run: () => closeAll(own) },
      ],
    });
  }

  function reorder(from, to) {
    if (from === to) return;
    const focused = document.activeElement;
    const [tab] = tabs.splice(from, 1);
    tabs.splice(to, 0, tab);
    save();
    paint();
    if (list.contains(focused) && focused !== document.activeElement) focused.focus({ preventScroll: true });
    const group = tabs.filter((t) => groupOf(t) === groupOf(tab));
    announcement.textContent = `${describe(tab).title}, tab ${group.indexOf(tab) + 1} of ${group.length}`;
  }

  // Project `key`'s group, its tabs with it, to place `to` among the projects'.
  function reorderGroup(key, to) {
    const focused = document.activeElement;
    tabs = moveGroup(tabs, key, to, groupOf);
    save();
    paint();
    if (list.contains(focused) && focused !== document.activeElement) focused.focus({ preventScroll: true });
    const projects = groupsOf(tabs, groupOf).filter((g) => g.key !== null);
    announcement.textContent = `${projectName(key)}, project ${to + 1} of ${projects.length}`;
  }

  // What a drag moves among, each an item of one or more elements side by
  // side: a tab among the tabs of its group in sight, or a chip, with its
  // group's tabs in sight, among the other projects' chips and tabs.
  function dragItems(grabbed) {
    const seen = [...list.children].filter((x) => !x.hidden);
    const blocks = grabbed.classList.contains("tab-chip")
      ? seen.reduce((out, x) => {
        if (x.classList.contains("tab-chip")) out.push([x]);
        else if (out.length && x.dataset.group === out.at(-1)[0].dataset.group) out.at(-1).push(x);
        return out;
      }, [])
      : seen.filter((x) => x.classList.contains("tab") && x.dataset.group === grabbed.dataset.group).map((x) => [x]);
    const origin = list.getBoundingClientRect().left - list.scrollLeft;
    return blocks.map((els) => {
      const left = els[0].getBoundingClientRect().left - origin;
      const right = els.at(-1).getBoundingClientRect().right - origin;
      return { els, left, right, center: (left + right) / 2 };
    });
  }

  function tabPositions() {
    return [...list.children].map((tab) => [tab, tab.getBoundingClientRect().left, !tab.hidden]);
  }

  // Tabs and chips glide from where they were; one coming into sight just appears.
  function settle(positions) {
    if (reducedMotion.matches) return;
    const offsets = positions.filter(([tab, , seen]) => seen && !tab.hidden).map(([tab, left]) => [tab, left - tab.getBoundingClientRect().left]);
    for (const [tab, offset] of offsets) {
      if (Math.abs(offset) > 0.5) {
        tab.animate([{ transform: `translateX(${offset}px)` }, { transform: "translateX(0)" }], TAB_MOVE);
      }
    }
  }

  function cancelSettle() {
    for (const tab of list.children) {
      for (const animation of tab.getAnimations()) {
        if (animation.id === TAB_MOVE.id) animation.cancel();
      }
    }
  }

  function renderDrag() {
    const d = drag;
    d.frame = 0;
    const bounds = list.getBoundingClientRect();
    const edge = Math.min(40, bounds.width / 4);
    const scroll = list.scrollLeft;
    // Holding near an edge reveals tabs outside the visible part of the strip.
    const proximity = Math.max(0, d.x - bounds.right + edge) - Math.max(0, bounds.left + edge - d.x);
    if (edge && proximity) list.scrollLeft += Math.sign(proximity) * Math.min(16, Math.ceil(16 * Math.abs(proximity) / edge));
    const { to, offset } = tabDragPosition(d, bounds, list);
    if (to !== d.to) {
      triggerHaptic("snap");
      d.items.forEach(({ els }, i) => {
        if (i === d.from) return;
        const shift = i > d.from && i <= to ? -d.stride : i < d.from && i >= to ? d.stride : 0;
        for (const x of els) x.style.transform = shift ? `translateX(${shift}px)` : "";
      });
      d.to = to;
    }
    for (const x of d.items[d.from].els) x.style.transform = `translateX(${offset}px)`;
    if (list.scrollLeft !== scroll) d.frame = requestAnimationFrame(renderDrag);
  }

  function endDrag(commit, animated = true) {
    const d = drag;
    drag = null;
    if (!d?.items) return;
    cancelAnimationFrame(d.frame);
    const positions = animated ? tabPositions() : [];
    list.removeAttribute("data-reordering");
    for (const { els } of d.items) {
      for (const x of els) {
        x.removeAttribute("data-dragging");
        x.style.removeProperty("transform");
      }
    }
    if (list.hasPointerCapture(d.pointer)) list.releasePointerCapture(d.pointer);
    const first = d.items[d.from].els[0];
    if (commit && first.classList.contains("tab-chip")) {
      if (d.to !== d.from) reorderGroup(first.dataset.group, d.to);
    } else if (commit) {
      const at = (i) => tabs.findIndex((t) => t.id === d.items[i].els[0].dataset.key);
      reorder(at(d.from), at(d.to));
    }
    if (animated) settle(positions);
  }

  list.addEventListener("pointerdown", (e) => {
    if (drag || !e.isPrimary || e.button !== 0) return;
    draggedClick = false;
    const grabbed = e.target.closest(".tab-b")?.closest(".tab") || e.target.closest(".tab-chip");
    // Keep focus in the active screen's composer when clicking another tab.
    if (e.target.closest(".tab-b")) e.preventDefault();
    if (!grabbed || tabs.length < 2) return;
    drag = { grabbed, pointer: e.pointerId, start: e.clientX, grab: e.clientX - grabbed.getBoundingClientRect().left };
  });
  window.addEventListener("pointermove", (e) => {
    const d = drag;
    if (!d || e.pointerId !== d.pointer) return;
    if (!d.items) {
      if (Math.abs(e.clientX - d.start) < 6) return;
      const items = dragItems(d.grabbed);
      if (items.length < 2) { drag = null; return; }
      cancelSettle();
      d.items = items;
      d.from = d.to = items.findIndex(({ els }) => els[0] === d.grabbed);
      const moving = items[d.from];
      d.width = moving.right - moving.left;
      d.right = items.at(-1).right;
      // Items sit evenly apart: the space between two is the space between any two.
      d.stride = d.width + items[1].left - items[0].right;
      list.setPointerCapture(d.pointer);
      list.setAttribute("data-reordering", "");
      for (const x of moving.els) x.setAttribute("data-dragging", "");
      draggedClick = true;
    }
    d.x = e.clientX;
    if (!d.frame) d.frame = requestAnimationFrame(renderDrag);
  }, { signal: life.signal });
  window.addEventListener("pointerup", (e) => {
    if (e.pointerId !== drag?.pointer) return;
    if (drag.items) {
      cancelAnimationFrame(drag.frame);
      drag.x = e.clientX;
      renderDrag();
    }
    endDrag(true);
  }, { signal: life.signal });
  const cancelPointer = (e) => { if (e.pointerId === drag?.pointer) endDrag(false); };
  window.addEventListener("pointercancel", cancelPointer, { signal: life.signal });
  list.addEventListener("lostpointercapture", (e) => { if (e.target === list) cancelPointer(e); });
  window.addEventListener("blur", () => endDrag(false, false), { signal: life.signal });
  window.addEventListener("resize", () => endDrag(false, false), { signal: life.signal });
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || !drag?.items) return;
    e.preventDefault();
    e.stopPropagation();
    endDrag(false);
  }, { capture: true, signal: life.signal });

  newBtn.addEventListener("click", () => open());
  // A double click on the strip's empty part opens a tab, as in a browser.
  el.addEventListener("dblclick", (e) => { if (e.target === el || e.target === list) open(); });
  list.addEventListener("click", (e) => {
    if (draggedClick && e.detail) {
      draggedClick = false;
      return;
    }
    const chip = e.target.closest(".tab-chip");
    if (chip) { toggle(chip.dataset.group); return; }
    const tab = e.target.closest(".tab");
    if (!tab) return;
    if (e.target.closest(".tab-x")) close(tab.dataset.key);
    else select(tab.dataset.key);
  });
  rowMenu(list, ".tab-chip", (chip, at) => groupMenu(chip.dataset.group, at, chip));
  // The middle button closes a tab.
  list.addEventListener("auxclick", (e) => {
    const tab = e.button === 1 ? e.target.closest(".tab") : null;
    if (!tab) return;
    e.preventDefault();
    close(tab.dataset.key);
  });
  // Left and Right move between chips and tabs in sight, Enter or Space opens
  // a tab or collapses a group.
  list.addEventListener("keydown", (e) => {
    if (e.shiftKey || (e.key !== "ArrowLeft" && e.key !== "ArrowRight")) return;
    const btns = [...list.querySelectorAll(".tab-chip, .tab:not([hidden]) > .tab-b")];
    const at = btns.indexOf(document.activeElement);
    if (at < 0) return;
    e.preventDefault();
    const next = at + (e.key === "ArrowRight" ? 1 : -1);
    btns[(next + btns.length) % btns.length].focus();
  });

  // Both the Mac key monitor and browser events use sidebar order in Threads.
  const controlTab = (dir) => { if (!cycleChannel(dir)) step(dir); };
  document.addEventListener("keydown", (e) => {
    if (!e.ctrlKey || e.metaKey || e.altKey || e.key !== "Tab" || document.querySelector("dialog[open]")) return;
    e.preventDefault();
    e.stopPropagation();
    controlTab(e.shiftKey ? -1 : 1);
  }, { capture: true, signal: life.signal });

  // Cmd+, focuses an open Settings tab or opens Settings in a new tab to the
  // left of the current one. (The Mac app menu routes Cmd+, through
  // window.rudderOpenPath -> openSettingsTab as well.)
  document.addEventListener("keydown", (e) => {
    if (e.repeat || !e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || (e.code !== "Comma" && e.key !== ",") || document.querySelector("dialog[open]")) return;
    e.preventDefault();
    e.stopPropagation();
    openSettingsTab();
  }, { capture: true, signal: life.signal });

  if (MAC) {
    // The Mac window catches Control+Tab even if focus is in an iframe.
    document.addEventListener("rudder:cycle-tab", (e) => {
      if (document.querySelector("dialog[open]")) return;
      if (e.detail === 1 || e.detail === -1) controlTab(e.detail);
    }, { signal: life.signal });
    document.addEventListener("keydown", (e) => {
      // Threads shows no tabs, so the tab keys leave it alone.
      if (away || !e.metaKey || e.ctrlKey || document.querySelector("dialog[open]")) return;
      const key = e.key.toLowerCase();
      const bracket = e.code === "BracketLeft" || e.code === "BracketRight";
      const dir = e.code === "BracketRight" ? 1 : -1;
      let act = null;
      if (e.altKey) { if (!e.shiftKey && bracket) act = () => stepGroup(dir); }
      else if (!e.shiftKey && key === "t") act = () => open();
      else if (!e.shiftKey && key === "w" && tabs.length > 1) act = () => close(active);
      else if (e.shiftKey && bracket) act = () => step(dir);
      else if (!e.shiftKey && /^Digit[1-9]$/.test(e.code)) {
        const n = Number(e.code.slice(5));
        const seen = tabs.filter(shown);
        act = () => select((n === 9 ? seen.at(-1) : seen[Math.min(n, seen.length) - 1]).id);
      }
      if (!act) return;
      e.preventDefault();
      e.stopPropagation();
      act();
    }, { capture: true, signal: life.signal });
    // Cmd+click on a link within the app opens it in a tab behind this one
    // (the app's own click handler leaves modified clicks alone).
    document.addEventListener("click", (e) => {
      const a = e.target instanceof Element ? e.target.closest("a[data-link]") : null;
      if (!a || !e.metaKey || e.shiftKey || e.altKey || e.ctrlKey || e.button !== 0 || e.defaultPrevented) return;
      e.preventDefault();
      open(a.getAttribute("href"), { behind: true });
    }, { signal: life.signal });
  }

  // What a tab says: an agent's name and status dot, or the page's name.
  const PAGES = { home: ["Projects", "code"], all: ["All agents", "agents"], "all-agent": ["All agents", "agents"], settings: ["Settings", "settings"], machine: ["Machine & Cache", "server"], digest: ["Digest", "sun"], files: ["Files", "folder"], monitors: ["Monitors", "eye"], team: ["Team", "users"] };
  const agentTitle = (a) => a?.title || a?.task || "Untitled agent";
  function describe({ path, split }) {
    const r = parseRoute(path);
    // Two agents side by side: the split icon, the focused one's name, both in the tooltip.
    if (r.name === "agent" && split?.panes.some((p) => p.ws === r.ws && p.run === r.run)) {
      return { title: agentTitle(findAgent(r.ws, r.run)), ic: "split", tip: split.panes.map((p) => agentTitle(findAgent(p.ws, p.run))).join(" and ") };
    }
    if (r.name === "agent" || r.name === "team-agent") {
      const a = r.name === "agent" ? findAgent(r.ws, r.run) : teamAgent(r.member, r.tws, r.run)?.agent;
      return { title: agentTitle(a), status: a ? agentStatus(a) : null };
    }
    if (r.name === "project") return { title: findProject(r.ws)?.name || "Project", ic: "code" };
    if (r.name === "artifact") return { title: artifactTitle(r.ws, r.id) || "Artifact", ic: "globe" };
    const [title, ic] = PAGES[r.name] || PAGES.home;
    return { title, ic };
  }
  // A chip: its project's name, and once collapsed, what it hides. The count
  // is the group's tabs, or "+N" beside the tab on screen; the dot is the
  // most urgent state among the hidden agents, needs you before working.
  function paintChip(chip, { key, tabs: own }) {
    const name = projectName(key);
    const folded = collapsed.has(key);
    const hidden = own.filter((t) => !shown(t));
    const states = hidden.map((t) => describe(t).status).filter(Boolean);
    const needs = states.filter((st) => st.cls === "s-needs").length;
    const working = states.filter((st) => st.cls === "s-working").length;
    const cls = needs ? "s-needs" : working ? "s-working" : "";
    chip.className = `tab-chip${cls ? ` ${cls}` : ""}`;
    chip.dataset.group = key;
    chip.dataset.color = colors.get(key);
    chip.tabIndex = -1;
    chip.setAttribute("aria-expanded", String(!folded));
    setText(chip.querySelector(".tab-chip-n"), name);
    setText(chip.querySelector(".tab-chip-c"), !hidden.length ? "" : hidden.length === own.length ? String(own.length) : `+${hidden.length}`);
    const dot = chip.querySelector(".dot");
    dot.hidden = !cls;
    dot.classList.toggle("live", !needs && states.some((st) => st.live));
    const count = folded ? hidden.length : own.length;
    const said = [name, `${count} ${folded ? "hidden " : ""}${count === 1 ? "tab" : "tabs"}`];
    if (needs) said.push(`${needs} ${needs === 1 ? "needs" : "need"} you`);
    else if (working) said.push(`${working} working`);
    chip.setAttribute("aria-label", said.join(", "));
    chip.title = `${said.join(" · ")}\n${folded ? "Click to show its tabs" : "Click to collapse"}`;
  }

  function paint() {
    const many = tabs.length > 1;
    el.hidden = MAC && !many;
    list.toggleAttribute("data-reorderable", many);
    if (!away) lastUsed.set(groupOf(cur()), active);
    // Each project's chip, then its tabs; pages of no project have no chip.
    const groups = groupsOf(tabs, groupOf);
    const projects = groups.filter((g) => g.key !== null).map((g) => g.key);
    list.toggleAttribute("data-groups-reorderable", projects.length > 1);
    colors = groupColors(projects, chosenColor);
    const items = groups.flatMap((g) => (g.key === null ? g.tabs : [g, ...g.tabs]));
    reconcile(list, items, (x) => (x.tabs ? `g:${x.key}` : x.id),
      (x) => (x.tabs
        ? h(`<button type="button" class="tab-chip"><span class="dot" hidden></span><span class="tab-chip-n"></span><span class="tab-chip-c"></span></button>`)
        : h(`<div class="tab" role="presentation"><button type="button" class="tab-b" role="tab"><span class="tab-ic"></span><span class="tab-t"></span></button><button type="button" class="tab-x" tabindex="-1">${icon("x")}</button></div>`)),
      (tabEl, t) => {
        if (t.tabs) { paintChip(tabEl, t); return; }
        const d = describe(t);
        const on = t.id === active;
        const key = groupOf(t);
        tabEl.className = `tab${on ? " on" : ""}${key === null ? "" : " grouped"}${d.status ? ` ${d.status.cls}` : ""}`;
        tabEl.dataset.group = key ?? "";
        if (key === null) delete tabEl.dataset.color;
        else tabEl.dataset.color = colors.get(key);
        tabEl.hidden = !shown(t);
        // The chip shows the project; a tab says it too, to a screen reader and in its tooltip.
        const project = key !== null && parseRoute(t.path).name !== "project" ? projectName(key) : "";
        const b = tabEl.querySelector(".tab-b");
        b.setAttribute("aria-selected", String(on));
        b.tabIndex = on ? 0 : -1;
        b.setAttribute("aria-label", [d.title, project, d.status?.label].filter(Boolean).join(", "));
        b.title = [d.tip || d.title, project, d.status?.label].filter(Boolean).join(" · ");
        setText(tabEl.querySelector(".tab-t"), d.title);
        const ic = tabEl.querySelector(".tab-ic");
        const sig = d.status ? `dot ${d.status.live ? "live" : ""}` : d.ic;
        if (ic.dataset.sig !== sig) {
          ic.dataset.sig = sig;
          ic.innerHTML = d.status ? `<span class="dot${d.status.live ? " live" : ""}"></span>` : icon(d.ic);
        }
        const x = tabEl.querySelector(".tab-x");
        x.hidden = !many;
        x.setAttribute("aria-label", `Close ${d.title}`);
        x.title = `Close tab${on ? shortcut("Cmd+W") : ""}`;
      });
    if (inSight !== active) {
      inSight = active;
      list.querySelector(".tab.on")?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }

  return {
    el,
    focusChat,
    openSettingsTab,
    revive,
    toThreads,
    toChat,
    // Where Threads was left, or null before it has been on screen.
    threadsPath: () => place.path,
    split: () => cur().split,
    // A project's color: its group's while it has one in the strip.
    colorOf: (ws) => colors.get(ws) || chosenColor(ws) || ownColor(ws),
    saveSplit(split) {
      const t = cur();
      const was = away ? null : groupOf(t);
      t.split = split;
      if (!away && groupOf(t) !== was) tabs = regroup(tabs, t, groupOf);
      save();
    },
    // Every repaint of the shell; `route` is the page on screen, which is
    // this tab's. A tab now on another project's page glides to its group.
    update(route) {
      const t = cur();
      let positions = null;
      if (route && t.path !== route.path) {
        const was = away ? null : groupOf(t);
        t.path = route.path;
        if (!away && groupOf(t) !== was) {
          positions = tabPositions();
          tabs = regroup(tabs, t, groupOf);
          inSight = null;
        }
        save();
      }
      paint();
      if (positions) settle(positions);
    },
    destroy() {
      endDrag(false, false);
      life.abort();
      for (const t of [...tabs, place]) drop(t);
    },
  };
}
