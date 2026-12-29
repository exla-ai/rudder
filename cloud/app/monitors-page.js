// The Monitors page: everything on your machine that watches something for
// you, in every project. What needs you is first, then what looks finished,
// then what works normally, folded. Scheduled tasks and stopped monitors have
// their own parts. monitors-state.js decides which group each one is in.

import { escapeHtml, h, icon, setText } from "/app/render.js";
import { app, confirmDialog, openSheet, rel, showError, toast } from "/app/core.js";
import { actOnMonitor, lastWords, loadMonitors, monitorsBox, needsYouCount, onMonitors, placeMonitor, publish } from "/app/monitors-state.js";

export const MONITORS_PATH = "/app/monitors";
export const monitorPath = (id) => (id ? `${MONITORS_PATH}/${encodeURIComponent(id)}` : MONITORS_PATH);
const PULSE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 12h-4l-3 9L9 3l-3 9H2"/></svg>';
const POLL_MS = 6000;
const KINDS = [["routine", "Scheduled task"], ["http", "Web page"], ["command", "Check"], ["stream", "Watcher"], ["reminder", "Reminder"]];
const routineIntervals = new Map([[3600, "Hourly"], [86400, "Daily"], [604800, "Weekly"]]);

/** The line next to All agents, with a number only when something needs you. */
export function monitorsButton({ variant }) {
  const el = h(`<a class="mon-btn ${variant}" href="${MONITORS_PATH}" data-link>${PULSE}<span class="mon-l">Monitors</span><span class="mon-n" hidden></span></a>`);
  const badge = el.querySelector(".mon-n");
  const paint = () => {
    const n = needsYouCount();
    badge.hidden = !n;
    setText(badge, String(n));
    el.setAttribute("aria-label", n ? `Monitors, ${n} ${n === 1 ? "needs" : "need"} you` : "Monitors");
  };
  onMonitors(paint);
  paint();
  return {
    el,
    on(shown) {
      el.classList.toggle("on", shown);
      if (shown) el.setAttribute("aria-current", "page"); else el.removeAttribute("aria-current");
    },
  };
}

// The chat a monitor belongs to and its project, as the app lists them.
function homeOf(m, projects) {
  const run = m.lastRunId ?? m.runId;
  const project = projects.find((p) => p.workspaceId === (m.workspaceId ?? m.keep?.workspaceId))
    ?? projects.find((p) => (p.agents || []).some((a) => a.id === run));
  const listed = project && (project.agents || []).some((a) => a.id === run);
  return {
    name: project?.name || project?.repo || String(m.workspacePath ?? "").split("/").filter(Boolean).pop() || "This machine",
    chat: listed ? `/app/p/${encodeURIComponent(project.workspaceId)}/a/${encodeURIComponent(run)}` : null,
  };
}

function timeOf(m, group) {
  if (m.kind === "routine" && group === "task") return `Next ${until(m.nextRunAt)}`;
  if (m.kind === "reminder" && m.enabled) return until(m.fireAt);
  if (m.kind === "stream" && group === "fine") return "Live";
  return ago(m.lastCheckedAt);
}
function ago(at) {
  const t = rel(at);
  return t === "now" ? "Just now" : /^\d+[mhd]$/.test(t) ? `${t} ago` : t;
}
function until(at) {
  const minutes = Math.round((at - Date.now()) / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `in ${minutes}m`;
  return minutes < 1440 ? `in ${Math.round(minutes / 60)}h` : `in ${Math.round(minutes / 1440)}d`;
}

const EXPLAIN = {
  needs: "Open the chat that started it to see what happened and fix it.",
  finished: "It's still running, but there doesn't seem to be anything left to watch.",
  fine: "Working normally. You hear about it if that changes.",
};

export function MonitorsScreen({ store, navigate, goBack, id = null }) {
  const el = h(`<section class="screen mon-screen">
    <header class="topbar">
      <a class="icon-btn back" href="/app" aria-label="Back">${icon("back")}</a>
      <div class="titles"><div class="title">Monitors</div><div class="subtitle"></div></div>
      <button type="button" class="btn small mon-new">${icon("plus")}<span>New</span></button>
    </header>
    <div class="scroller mon-scroll"><div class="mon-body"></div></div>
  </section>`);
  const body = el.querySelector(".mon-body");
  const open = new Set(id ? [id] : []);
  const folds = new Set();
  const busy = new Set();
  // The one a tapped alert names: its fold opens and it scrolls into view once.
  let target = id;
  let painted = "";

  el.querySelector(".back").addEventListener("click", (e) => { e.preventDefault(); goBack("/app"); });
  el.querySelector(".mon-new").addEventListener("click", () => openMonitorForm({ store, kind: "http" }));

  const change = (list, fields) => {
    const ids = new Set(list.map((m) => m.id));
    monitorsBox.monitors = monitorsBox.monitors.map((m) => (ids.has(m.id) ? { ...m, ...fields } : m));
    publish();
  };
  async function act(action, m, params = {}) {
    busy.add(m.id);
    paint();
    try {
      return await actOnMonitor(action, { id: m.id, ...params });
    } catch (err) {
      showError(err);
      void loadMonitors();
      return null;
    } finally {
      busy.delete(m.id);
      paint();
    }
  }
  async function turn(list, enabled) {
    change(list, { enabled, status: enabled ? "pending" : "paused" });
    try {
      for (const m of list) await actOnMonitor("toggle", { id: m.id, enabled });
      return true;
    } catch (err) {
      showError(err);
      void loadMonitors();
      return false;
    }
  }
  async function stop(list) {
    for (const m of list) open.delete(m.id);
    if (await turn(list, false)) {
      toast(list.length === 1 ? `Stopped ${list[0].name}` : `Stopped ${list.length} monitors`, { action: { label: "Undo", run: () => void turn(list, true) } });
    }
  }
  async function remove(m) {
    const ok = await confirmDialog({ title: `Delete ${m.name}?`, body: "It can't be brought back.", confirm: "Delete", danger: true });
    if (ok && await act("delete", m)) toast(`Deleted ${m.name}`);
  }

  function buttons(m, group, chat) {
    const list = [];
    const add = (label, run, cls = "") => list.push({ label, run, cls });
    const again = async (label) => { if (await act("runNow", m)) toast(label); };
    if (chat) add(m.kind === "routine" ? "Open last chat" : "Open chat", () => navigate(chat), group === "needs" ? "primary" : "");
    if (group === "off") {
      if (m.status !== "completed") add("Start again", () => void turn([m], true));
      add("Delete", () => void remove(m));
      return list;
    }
    if (m.kind === "routine") {
      if (!m.requestId) add("Run now", () => void again("Started"));
    } else if (group === "needs" && monitorsBox.keepSupported) add("Dismiss", () => void act("seen", m));
    else if (group === "finished" && monitorsBox.keepSupported) add("Keep it", () => void act("stillNeeded", m));
    if (m.kind === "http" || m.kind === "command") add("Check now", () => void again("Checked"));
    if (m.kind === "stream" && group !== "finished") add("Restart", () => void again("Restarted"));
    add(m.kind === "routine" ? "Pause" : "Stop", () => void stop([m]));
    return list;
  }

  function row({ m, group, say }, projects) {
    const { name: project, chat } = homeOf(m, projects);
    const shown = open.has(m.id);
    const item = h(`<div class="mon-item ${group}" data-id="${escapeHtml(m.id)}">
      <button type="button" class="mon-row" aria-expanded="${shown}">
        <i class="mon-dot" aria-hidden="true"></i>
        <span class="mon-main"><strong>${escapeHtml(m.name)}</strong><span class="mon-sub"><span class="mon-say">${escapeHtml(say)}</span><span class="mon-proj">${escapeHtml(project)}</span></span></span>
        <span class="mon-time">${escapeHtml(timeOf(m, group) || "")}</span>
      </button>
    </div>`);
    item.querySelector(".mon-row").addEventListener("click", () => {
      if (open.has(m.id)) open.delete(m.id); else open.add(m.id);
      paint();
    });
    if (!shown) return item;
    const said = lastWords(m);
    const alerts = monitorsBox.history.filter((x) => x.monitorId === m.id).slice(0, 3);
    const explain = m.keep && group === "fine" ? "Keeps going if its chat closes or the machine restarts. Work it finds goes to that chat."
      : m.kind === "routine" ? m.target
        : m.kind === "reminder" ? m.target
          : group === "needs" && !chat ? (m.runId ? "The chat that started it is closed." : "") : EXPLAIN[group];
    const more = h(`<div class="mon-more">
      ${explain ? `<p>${escapeHtml(explain)}</p>` : ""}
      ${said && said !== say && m.kind !== "reminder" ? `<p class="mon-said"><span>Last said</span> ${escapeHtml(said)}</p>` : ""}
      ${alerts.length ? `<div class="mon-alerts"><span>Recent alerts</span>${alerts.map((a) => `<p><span>${escapeHtml(a.title === m.name ? a.body || a.title : a.title)}</span><time>${escapeHtml(ago(a.ts))}</time></p>`).join("")}</div>` : ""}
      <div class="mon-acts"></div>
      ${m.target && m.kind !== "routine" && m.kind !== "reminder" ? `<details><summary>${m.kind === "http" ? "Address" : "Command"}</summary><code>${escapeHtml(m.target)}</code></details>` : ""}
    </div>`);
    const acts = more.querySelector(".mon-acts");
    for (const b of buttons(m, group, chat)) {
      const btn = h(`<button type="button" class="btn small ${b.cls}">${b.label}</button>`);
      btn.disabled = busy.has(m.id);
      btn.addEventListener("click", b.run);
      acts.appendChild(btn);
    }
    item.appendChild(more);
    return item;
  }

  const rows = (list, projects) => {
    const box = h('<div class="mon-list"></div>');
    box.append(...list.map((x) => row(x, projects)));
    return box;
  };
  function head(title, sub, button) {
    const box = h(`<div class="mon-h"><div><h2>${title}</h2>${sub ? `<p>${sub}</p>` : ""}</div></div>`);
    if (button) box.appendChild(button);
    return box;
  }
  function fold(key, title, list, content) {
    if (target && list.some((x) => x.m.id === target)) folds.add(key);
    const shown = folds.has(key);
    const btn = h(`<button type="button" class="mon-fold" data-fold="${key}" aria-expanded="${shown}">${icon("chevron")}<span>${title}</span></button>`);
    btn.addEventListener("click", () => { if (folds.has(key)) folds.delete(key); else folds.add(key); paint(); });
    return shown ? [btn, ...content()] : [btn];
  }

  function paint() {
    const projects = store.state?.projects || [];
    const placed = monitorsBox.monitors.map((m) => ({ m, ...placeMonitor(m) }));
    const of = (group) => placed.filter((x) => x.group === group);
    const [needs, finished, fine, tasks, off] = ["needs", "finished", "fine", "task", "off"].map(of);
    const summary = !monitorsBox.loaded || monitorsBox.offline || !placed.length ? ""
      : `${needs.length ? `${needs.length} ${needs.length === 1 ? "needs" : "need"} you` : "All good"}, ${fine.length} working normally`;
    setText(el.querySelector(".subtitle"), summary);
    // Times move on their own; nothing else repaints an unchanged page.
    const next = JSON.stringify([placed, monitorsBox.history.map((x) => x.id), [...open], [...folds], [...busy], monitorsBox.loaded, monitorsBox.offline, monitorsBox.error, monitorsBox.keepSupported, Math.floor(Date.now() / 60_000), projects.map((p) => (p.agents || []).length)]);
    if (next === painted) return;
    painted = next;
    const focus = document.activeElement?.closest?.(".mon-body") ? { id: document.activeElement.closest(".mon-item")?.dataset.id, fold: document.activeElement.dataset.fold, text: document.activeElement.textContent } : null;

    const parts = [];
    if (!monitorsBox.loaded) parts.push(h('<div class="sk sk-card" style="height:56px"></div>'), h('<div class="sk sk-card" style="height:56px"></div>'));
    else if (monitorsBox.offline) parts.push(empty("Your machine is asleep", "Monitors run while it is awake. They carry on by themselves when it wakes."));
    else if (monitorsBox.error) {
      const box = empty("Can't load your monitors", monitorsBox.error);
      const again = h('<button type="button" class="btn small">Try again</button>');
      again.addEventListener("click", () => void loadMonitors());
      box.appendChild(again);
      parts.push(box);
    } else if (!placed.length) {
      parts.push(empty("Nothing is being watched", "Ask an agent to keep an eye on something, or press New."));
    } else {
      if (needs.length) parts.push(head("Needs you"), rows(needs, projects));
      if (finished.length) {
        const all = h(`<button type="button" class="btn small">${finished.length === 1 ? "Stop it" : `Stop all ${finished.length}`}</button>`);
        all.addEventListener("click", () => void stop(finished.map((x) => x.m)));
        parts.push(head(finished.length === 1 ? "Looks finished" : "Look finished", "Still running, with nothing left to watch.", all), rows(finished, projects));
      }
      if (fine.length) {
        parts.push(...fold("fine", `${fine.length} working normally`, fine, () => {
          const groups = Map.groupBy(fine, (x) => homeOf(x.m, projects).name);
          return [...groups].sort(([a], [b]) => a.localeCompare(b)).flatMap(([name, list]) => {
            const box = rows(list, projects);
            box.classList.add("grouped");
            return [h(`<p class="mon-group">${escapeHtml(name)}</p>`), box];
          });
        }));
      }
      if (tasks.length) parts.push(head("Scheduled tasks", "Each run opens a new chat."), rows(tasks, projects));
      if (off.length) parts.push(...fold("off", `${off.length} stopped or done`, off, () => [rows(off, projects)]));
    }
    body.replaceChildren(...parts);
    if (focus) {
      const near = focus.id ? body.querySelector(`[data-id="${CSS.escape(focus.id)}"]`) : body;
      [...(near?.querySelectorAll("button") ?? [])].find((b) => (focus.fold ? b.dataset.fold === focus.fold : b.textContent === focus.text))?.focus({ preventScroll: true });
    }
    const found = target && body.querySelector(`[data-id="${CSS.escape(target)}"]`);
    if (found) {
      target = null;
      requestAnimationFrame(() => found.scrollIntoView({ block: "center" }));
    }
  }
  const empty = (title, sub) => h(`<div class="mon-empty">${PULSE}<strong>${title}</strong><p>${escapeHtml(sub)}</p></div>`);

  const off = onMonitors(paint);
  const timer = setInterval(() => { if (!document.hidden) void loadMonitors(); }, POLL_MS);
  paint();
  void loadMonitors();
  return {
    el,
    update: paint,
    destroy() {
      off();
      clearInterval(timer);
    },
  };
}

/** New monitor, reminder or scheduled task, in a sheet. */
export function openMonitorForm({ store, kind, workspaceId }) {
  const sheet = openSheet({ title: "New monitor", className: "mc-sheet" });
  const show = (createKind) => {
    sheet.body.replaceChildren(createCard({
      createKind, workspaceId,
      projects: store.state?.projects || [],
      pick: show,
      done(id) {
        sheet.close();
        app.navigate(monitorPath(id));
      },
    }));
    sheet.body.querySelector('[name="name"]').focus();
  };
  show(kind);
}

// datetime-local uses wall time. Send the selected instant in epoch milliseconds.
function localMinute(ms) {
  return new Date(ms - new Date(ms).getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

function createCard({ createKind, projects, workspaceId, pick, done }) {
  const routine = createKind === "routine";
  const now = Date.now();
  const first = new Date(now + 10 * 60000);
  first.setHours(first.getHours() + 1, 0, 0, 0);
  const isHttp = createKind === "http";
  const isCmd = createKind === "command";
  const isStream = createKind === "stream";
  const isRem = createKind === "reminder";

  const submitLabel = routine ? "Schedule task" : isRem ? "Set reminder" : "Start monitor";
  const card = h(`<form class="card mc-create-card" data-kind="${createKind}">
    <div class="mc-kind-tabs" role="group" aria-label="What to add">
      ${KINDS.map(([kind, label]) => `<button type="button" class="${kind === createKind ? "on" : ""}" aria-pressed="${kind === createKind}" data-pick="${kind}">${label}</button>`).join("")}
    </div>

    <label class="mc-field">
      <span>Name</span>
      <input class="input" name="name" required maxlength="140" placeholder="${
        routine ? "Review recent changes" : isHttp ? "Prod API health" : isCmd ? "Check build queue" : isStream ? "Watch error stream" : "Check ad review"
      }">
    </label>

    ${routine ? `
      <label class="mc-field">
        <span>Project</span>
        <select class="input" name="workspaceId" required>
          <option value="">Choose a project</option>
          ${projects.map((p) => `<option value="${escapeHtml(p.workspaceId)}" ${p.workspaceId === workspaceId || projects.length === 1 ? "selected" : ""}>${escapeHtml(p.name || p.repo)}</option>`).join("")}
        </select>
      </label>
      <label class="mc-field">
        <span>Goal</span>
        <textarea class="input mc-textarea" name="target" rows="3" required maxlength="4000" placeholder="Review yesterday’s changes for regressions and summarize any risks."></textarea>
      </label>
      <div class="mc-grid-2">
        <label class="mc-field">
          <span>Repeat</span>
          <select class="input" name="intervalSec">
            ${[...routineIntervals].map(([secs, label]) => `<option value="${secs}" ${secs === 86400 ? "selected" : ""}>${label}</option>`).join("")}
          </select>
        </label>
        <label class="mc-field">
          <span>First run (local time)</span>
          <input class="input" type="datetime-local" name="nextRunAt" min="${localMinute(now + 60000)}" max="${localMinute(now + 604800000)}" value="${localMinute(first.getTime())}" required>
        </label>
      </div>
      <div class="mc-subtle-note">Start within seven days. Runs repeat at fixed intervals, so local time can shift with daylight saving.</div>
      <div class="mc-subtle-note">Each run opens a new chat with the project’s default agent and uses your plan.</div>
    ` : `<label class="mc-field">
      <span>${isHttp ? "Target URL" : isCmd ? "Shell command" : isStream ? "Command that keeps running" : "Note (optional)"}</span>
      <input class="input${isCmd || isStream ? " mono" : ""}" name="target" ${isRem ? "" : "required"} placeholder="${
        isHttp
          ? "https://api.example.com/health"
          : isCmd
            ? "curl -fsS http://127.0.0.1:3000/health"
            : isStream
              ? "tail -n 0 -F /var/log/app.log | grep --line-buffered ERROR"
              : "Optional context shown in the alert"
      }">
    </label>`}

    ${isHttp || isCmd ? `
      <div class="mc-grid-2">
        <label class="mc-field">
          <span>Interval (seconds)</span>
          <input class="input" type="number" name="intervalSec" min="15" max="86400" value="60">
        </label>
        <label class="mc-field">
          <span>Notify when</span>
          <select class="input" name="notifyOn">
            <option value="failure">Fails (+ recovery)</option>
            <option value="change">Output or status changes</option>
            <option value="always">Every check</option>
          </select>
        </label>
      </div>
    ` : ""}

    ${isHttp ? `
      <div class="mc-grid-2">
        <label class="mc-field">
          <span>Expected status</span>
          <input class="input" type="number" name="expectStatus" min="100" max="599" value="200">
        </label>
        <label class="mc-field">
          <span>Body contains (optional)</span>
          <input class="input" name="contains" placeholder="ok">
        </label>
      </div>
    ` : ""}

    ${isCmd || isStream ? `
      <label class="mc-field">
        <span>${isStream ? "Only alert when line contains (optional)" : "Stdout contains (optional)"}</span>
        <input class="input" name="contains" placeholder="${isStream ? "ERROR" : "healthy"}">
      </label>
    ` : ""}

    ${isRem ? `
      <div class="mc-field">
        <span>Fire after</span>
        <div class="mc-delay-row">
          <div class="mc-delay-chips">
            <button type="button" class="mc-chip" data-delay="300">5m</button>
            <button type="button" class="mc-chip" data-delay="900">15m</button>
            <button type="button" class="mc-chip on" data-delay="1800">30m</button>
            <button type="button" class="mc-chip" data-delay="3600">1h</button>
            <button type="button" class="mc-chip" data-delay="14400">4h</button>
          </div>
          <input class="input mc-delay-input" type="number" name="delaySec" min="5" max="604800" value="1800" aria-label="Delay in seconds">
        </div>
      </div>
    ` : ""}

    <div role="alert" class="mc-error" hidden></div>
    <div class="mc-create-foot">
      <label class="mc-urgent-toggle">
        <input type="checkbox" name="urgent" checked>
        <span>${routine ? "Urgent alert if launch fails" : "Urgent alert on phone &amp; desktop"}</span>
      </label>
      <button type="submit" class="btn primary small mc-submit-btn">${submitLabel}</button>
    </div>
  </form>`);

  for (const b of card.querySelectorAll("[data-pick]")) b.addEventListener("click", () => pick(b.dataset.pick));

  const delayInput = card.querySelector('[name="delaySec"]');
  for (const dChip of card.querySelectorAll("[data-delay]")) {
    dChip.addEventListener("click", () => {
      if (delayInput) delayInput.value = dChip.dataset.delay;
      for (const c of card.querySelectorAll("[data-delay]")) {
        c.classList.toggle("on", c === dChip);
      }
    });
  }

  card.addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(card);
    const submitBtn = card.querySelector(".mc-submit-btn");
    submitBtn.disabled = true;
    setText(submitBtn, "Saving");

    const payload = {
      action: "create",
      kind: createKind,
      name: String(fd.get("name") || "").trim(),
      target: String(fd.get("target") || "").trim() || undefined,
      contains: String(fd.get("contains") || "").trim() || undefined,
      urgent: fd.get("urgent") === "on",
    };
    if (routine) {
      payload.workspaceId = fd.get("workspaceId");
      payload.intervalSec = Number(fd.get("intervalSec"));
      payload.nextRunAt = new Date(fd.get("nextRunAt")).getTime();
    }
    if (isHttp || isCmd) {
      payload.intervalSec = Number(fd.get("intervalSec")) || 60;
      payload.notifyOn = String(fd.get("notifyOn") || "failure");
    }
    if (isHttp) {
      payload.expectStatus = Number(fd.get("expectStatus")) || 200;
    }
    if (isRem) {
      payload.delaySec = Number(fd.get("delaySec")) || 1800;
    }

    const error = card.querySelector('[role="alert"]');
    error.hidden = true;
    try {
      if (routine && localMinute(payload.nextRunAt) !== fd.get("nextRunAt")) {
        throw new Error("Daylight saving skips this local time. Choose another time.");
      }
      const { action, ...params } = payload;
      const res = await actOnMonitor(action, params);
      toast(routine ? "Task scheduled" : isRem ? "Reminder set" : "Monitor started");
      done(res.monitor?.id);
    } catch (err) {
      error.hidden = false;
      setText(error, err.message);
      submitBtn.disabled = false;
      setText(submitBtn, submitLabel);
    }
  });

  return card;
}
