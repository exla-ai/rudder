// Desktop editor chrome for a Files panel. The file service still owns all
// reads and writes. Only paths and tab choices survive a change of agent.
import { app, coarse, PLATFORM, pollApi, toast } from "/app/core.js";
import { h, icon } from "/app/render.js";
import { iconButton, nameOf } from "/app/file-view.js";

export const editorEnabled = () => app.isDesktop() && !coarse && PLATFORM !== "ios";
const sessions = new Map();

function latestFile(messages) {
  for (let i = messages.length - 1; i >= 0; --i) {
    const m = messages[i];
    if (m.subagent || m.tool?.isError || !m.tool?.files) continue;
    for (const f of m.tool.files) {
      const path = f.path.startsWith("/") ? f.editorPath : f.path.replace(/^\.\//, "");
      if (!path || path.startsWith("~/") || path.split("/").some((p) => !p || p === ".." || p === ".")) continue;
      return { path, line: f.line, end: f.end, id: JSON.stringify([m.id, m.ts, path, f.line, f.end]) };
    }
  }
  return null;
}

export function AgentEditor({ panel, target, source, tree, view, own }) {
  const { ws, run } = target;
  const workspace = source.scope.workspaceId;
  const key = JSON.stringify([ws, run, source.key]);
  const session = sessions.get(key) ?? { tabs: [], path: null, follow: own, inline: true };
  sessions.delete(key);
  sessions.set(key, session);
  if (sessions.size > 40) sessions.delete(sessions.keys().next().value);
  const life = new AbortController();
  let last = null, loading = false, etag = null, diff = null;

  const tabs = h('<nav class="ed-tabs" aria-label="Open files"></nav>');
  const follow = iconButton("ed-follow", "Follow agent", '<i></i><span></span>', () => {
    if (!session.follow && view.dirty()) { toast("Save your edits before following the agent."); return; }
    setFollow(!session.follow);
    sync();
  });
  follow.hidden = !own;
  const footer = h(`<footer class="ed-footer">
    ${icon("branch")}<span class="ed-ref">Reading revision…</span>
    <button type="button" class="ed-changes" aria-label="Show inline changes" hidden><span></span><span></span></button>
  </footer>`);
  const ref = footer.querySelector(".ed-ref"), changes = footer.querySelector(".ed-changes");
  panel.querySelector(".fp-refresh").before(follow);
  panel.querySelector(".fp-body").before(tabs);
  panel.appendChild(footer);

  function setFollow(on) {
    if (!on) session.preview = null;
    session.follow = on;
    last = null;
    follow.setAttribute("aria-pressed", String(on));
    follow.querySelector("span").textContent = on ? "Following" : "Follow agent";
    follow.title = on ? "Pin this file and stop following" : "Follow the latest file the agent reads or changes";
  }

  // Reorder the strip visually while the pointer is down. Commit on release
  // only, without opening another file or disturbing the current selection.
  tabs.addEventListener("pointerdown", (event) => {
    const button = event.target.closest(".ed-open");
    if (!button || !event.isPrimary || event.button !== 0 || session.tabs.length < 2) return;
    const tab = button.parentElement;
    const items = Array.from(tabs.children);
    const from = items.indexOf(tab);
    const original = items.map((el) => el.offsetLeft + el.offsetWidth / 2);
    const drag = new AbortController();
    const opts = { signal: drag.signal };
    const start = tabs.scrollLeft;
    let to = from, moved = false;
    button.setPointerCapture(event.pointerId);
    button.addEventListener("pointermove", (e) => {
      if (e.pointerId !== event.pointerId || (!moved && Math.abs(e.clientX - event.clientX) < 5)) return;
      if (!moved) { moved = true; setFollow(false); tab.classList.add("moving"); }
      const rect = tabs.getBoundingClientRect();
      if (e.clientX < rect.left + 24) tabs.scrollLeft -= 12;
      if (e.clientX > rect.right - 24) tabs.scrollLeft += 12;
      const dx = e.clientX - event.clientX + tabs.scrollLeft - start;
      const center = original[from] + dx;
      to = from;
      while (to > 0 && center < original[to - 1]) to--;
      while (to < items.length - 1 && center > original[to + 1]) to++;
      items.forEach((el, i) => {
        const shift = i === from ? dx : i >= to && i < from ? tab.offsetWidth : i <= to && i > from ? -tab.offsetWidth : 0;
        el.style.transform = `translateX(${shift}px)`;
      });
    }, opts);
    function stop(cancel) {
      drag.abort();
      if (button.hasPointerCapture(event.pointerId)) button.releasePointerCapture(event.pointerId);
      if (!moved || !tabs.contains(tab)) return;
      if (!cancel) session.tabs.splice(to, 0, session.tabs.splice(from, 1)[0]);
      paintTabs();
    }
    button.addEventListener("pointerup", () => stop(false), opts);
    button.addEventListener("lostpointercapture", () => stop(true), opts);
    window.addEventListener("blur", () => stop(true), opts);
    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); stop(true); }
    }, { capture: true, signal: drag.signal });
    life.signal.addEventListener("abort", () => drag.abort(), opts);
  });
  view.el.addEventListener("pointerdown", (e) => {
    if (session.follow && e.target.closest(".cm-content")) setFollow(false);
  }, { signal: life.signal });

  function paintTabs() {
    tabs.hidden = !session.tabs.length;
    tabs.replaceChildren(...session.tabs.map((path) => {
      const tab = h('<div class="ed-tab"></div>');
      const select = iconButton("ed-open", path, "", () => void open(path));
      select.textContent = session.tabs.some((p) => p !== path && nameOf(p) === nameOf(path)) ? path : nameOf(path);
      if (path === session.path) select.setAttribute("aria-current", "page");
      const close = iconButton("ed-close", "Close " + nameOf(path), icon("x"), async () => {
        const active = path === session.path;
        if (active && !(await view.discardOk())) return;
        if (life.signal.aborted) return;
        const index = session.tabs.indexOf(path);
        session.tabs.splice(index, 1);
        if (active) {
          setFollow(false);
          view.close();
          decorate();
          session.path = null;
          const next = session.tabs[Math.min(index, session.tabs.length - 1)];
          if (next) { void open(next); return; }
        }
        paintTabs();
      });
      tab.append(select, close);
      return tab;
    }));
    tabs.querySelector('[aria-current]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  async function open(path, location) {
    const automatic = !!location;
    if (automatic && view.dirty()) return;
    if (!automatic) {
      setFollow(false);
      if (path !== view.file?.path && !(await view.discardOk())) return;
    }
    if (life.signal.aborted) return;
    if (!session.tabs.includes(path)) {
      // Keep a single moving preview while following. Pinned tabs stay put.
      if (session.preview && session.tabs.includes(session.preview)) session.tabs.splice(session.tabs.indexOf(session.preview), 1);
      session.tabs.push(path);
      session.preview = automatic ? path : null;
    }
    if (!automatic) session.preview = null;
    session.path = path;
    paintTabs();
    if (view.file?.path !== path) {
      await view.open(source, path, { ...location, code: true });
      if (life.signal.aborted || session.path !== path) return;
      void tree.reveal(path, !automatic);
    } else if (location?.line) {
      await view.refresh();
      if (life.signal.aborted || session.path !== path || !session.follow || view.dirty()) return;
      view.goto(location.line, location.end);
    }
    panel.classList.add("show-file");
    decorate();
  }

  function sync() {
    if (!own || !session.follow || life.signal.aborted || view.dirty()) return;
    const t = app.store.transcripts.get(`${ws}|${run}`);
    const file = latestFile(t?.messages || []);
    if (!file || last === file.id) return;
    last = file.id;
    void open(file.path, file);
  }

  function decorate() {
    const file = diff?.files.find((f) => f.path === view.file?.path);
    changes.hidden = !file;
    if (file) {
      changes.firstElementChild.textContent = "+" + file.additions;
      changes.lastElementChild.textContent = "−" + file.deletions;
      changes.setAttribute("aria-pressed", String(session.inline));
      changes.title = session.inline ? "Hide inline changes" : "Show inline changes";
    }
    view.setDiff(session.inline && !view.dirty() ? file : null);
  }
  changes.onclick = () => { session.inline = !session.inline; decorate(); };
  async function refresh() {
    if (loading || document.hidden || life.signal.aborted) return;
    loading = true;
    try {
      const params = new URLSearchParams({ workspace: ws });
      if (workspace !== "checkout") params.set("run", workspace);
      else params.set("scope", "uncommitted");
      const result = await pollApi(`/api/app/diff?${params}`, { etag, signal: life.signal });
      if (life.signal.aborted || !result.data) return;
      diff = result.data;
      etag = result.etag;
      const revision = diff.ref ? (diff.vcs === "jj" ? "jj · " : "") + diff.ref : "Revision unavailable";
      ref.textContent = revision;
      ref.title = revision + (diff.truncated ? " (partial diff)" : "");
      decorate();
    } catch (error) {
      if (life.signal.aborted) return;
      diff = etag = null;
      ref.textContent = "Changes unavailable";
      ref.title = error.message;
      decorate();
    } finally { loading = false; }
  }
  setFollow(session.follow);
  sync();
  if (!last && session.path) void open(session.path, {});
  else if (!last) paintTabs();
  void refresh();
  return {
    open, sync, refresh, decorate,
    pin() { if (session.follow) setFollow(false); },
    destroy() { life.abort(); tabs.remove(); follow.remove(); footer.remove(); view.setDiff(null); },
  };
}
