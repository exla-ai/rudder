// The "/" menu in a chat's composer: what "/" offers in the agent's own CLI,
// Claude Code's, Codex's, OpenCode's or Antigravity's, with their names and
// descriptions, plus `/btw` for a non-interrupting side question. Every
// `/command` at the start of the box is tinted as a command pill while the
// native textarea keeps its own caret, selection and scrolling.

import { h, setText } from "/app/render.js";
import { api, app, coarse, ls } from "/app/core.js";
import { labelOf, rank } from "/app/slash-rank.js";

const SAVED_INDEX = "rudder.slash";
const SAVED_LISTS = 10;
const savedKey = (key) => `rudder.slash.${key}`;
function savedList(key, backend) {
  const index = ls.get(SAVED_INDEX, []);
  const hit = index.find((e) => e.key === key) ?? index.find((e) => e.backend === backend);
  return hit ? ls.get(savedKey(hit.key)) : null;
}
function saveList(key, data) {
  const index = [{ key, backend: data.backend }, ...ls.get(SAVED_INDEX, []).filter((e) => e.key !== key)];
  for (const old of index.splice(SAVED_LISTS)) ls.remove(savedKey(old.key));
  ls.set(savedKey(key), data);
  ls.set(SAVED_INDEX, index);
}

const REFRESH_MS = 10_000;
const RETRY_MS = 4_000;
const SETTLING_MS = 4_000;
const SLASH_TOKEN = /^(\/[A-Za-z][A-Za-z0-9_.:-]*)(?=\s|$)/;
const BUILTIN_BTW = {
  name: "btw",
  description: "Ask a quick side question without interrupting the agent",
  hint: "[question]",
  args: null,
  opens: "btw",
  aliases: [],
};
const BUILTIN_DIFF = {
  name: "diff",
  description: "Review workspace and branch changes in the diff viewer",
  hint: null,
  args: null,
  opens: "diff",
  immediate: true,
  aliases: ["changes"],
};
const BUILTIN_GUIDE = {
  name: "guide",
  description: "Walk through branch changes chapter by chapter in the diff viewer",
  hint: null,
  args: null,
  opens: "guide",
  immediate: true,
  aliases: ["walkthrough"],
};
const BUILTIN_PREVIEW = {
  name: "preview",
  description: "Open live localhost and Tailnet app previews beside the chat",
  hint: null,
  args: null,
  opens: "preview",
  immediate: true,
  aliases: ["ports"],
};
const BUILTIN_TRIAGE = {
  name: "triage",
  description: "Step through agents waiting on your approval, answers or review",
  hint: null,
  args: null,
  opens: "triage",
  immediate: true,
  aliases: ["needs"],
};
const BUILTIN_BRANCH = {
  name: "branch",
  description: "Branch this conversation and workspace into a new agent",
  hint: "[prompt]",
  args: null,
  opens: "branch",
  aliases: ["fork"],
};
const BUILTIN_THREAD = {
  name: "thread",
  description: "Start a side thread from this conversation",
  hint: "[prompt]",
  args: null,
  opens: "thread",
  aliases: ["th"],
};
const BUILTIN_MONITORS = {
  name: "monitors",
  description: "Open cross-device Notifications, Monitors, and Webhooks",
  hint: null,
  args: null,
  opens: "monitors",
  immediate: true,
  aliases: ["notify", "alerts"],
};
const BUILTIN_FEEDBACK = {
  name: "feedback",
  description: "Send anonymized feedback or report a UI bug",
  hint: null,
  args: null,
  opens: "feedback",
  immediate: true,
  aliases: ["bug"],
};

const lists = new Map(); // `${workspace}|${run}` -> { data, model, at, promise, error, version }
let seq = 0;

function listFor(workspace, run) {
  const key = `${workspace}|${run}`;
  let entry = lists.get(key);
  if (!entry) {
    entry = { data: null, model: undefined, at: 0, promise: null, error: null, version: 0 };
    lists.set(key, entry);
  }
  return entry;
}

function withBuiltins(commands, { hasGuide, hasPreview, hasTriage, hasBranch, hasThread } = {}) {
  let list = Array.isArray(commands) ? [...commands] : [];
  if (hasBranch) {
    // Unify CLI `/fork` with Rudder `/branch` so both copy conversation + jj workspace into a new agent.
    list = list.filter((c) => c.name !== "fork" && c.name !== "branch");
    list.push(BUILTIN_BRANCH);
  }
  if (hasThread) {
    list = list.filter((c) => c.name !== "thread");
    list.push(BUILTIN_THREAD);
  }
  const idx = list.findIndex((c) => c.name === "btw");
  if (idx >= 0) list[idx] = { ...list[idx], opens: "btw", args: null, hint: list[idx].hint || "[question]" };
  else list.push(BUILTIN_BTW);
  const diffIdx = list.findIndex((c) => c.name === "diff");
  if (diffIdx >= 0) list[diffIdx] = { ...list[diffIdx], opens: "diff", args: null, hint: null, immediate: true };
  else list.push(BUILTIN_DIFF);
  if (hasGuide && !list.some((c) => c.name === "guide")) list.push(BUILTIN_GUIDE);
  if (hasPreview && !list.some((c) => c.name === "preview")) list.push(BUILTIN_PREVIEW);
  if (hasTriage && !list.some((c) => c.name === "triage")) list.push(BUILTIN_TRIAGE);
  if (!list.some((c) => c.name === "monitors")) list.push(BUILTIN_MONITORS);
  if (!list.some((c) => c.name === "feedback")) list.push(BUILTIN_FEEDBACK);
  return list;
}

function refresh(workspace, run, entry, model, done, { force = false } = {}) {
  if (entry.promise) return;
  if (!force && entry.model === model && Date.now() - entry.at < (entry.error ? RETRY_MS : REFRESH_MS)) return;
  entry.model = model;
  entry.promise = api(`/api/app/slash-commands?workspace=${encodeURIComponent(workspace)}&run=${encodeURIComponent(run)}`)
    .then((data) => {
      entry.data = data;
      entry.error = null;
      saveList(`${workspace}|${run}`, data);
      if (data.settling) setTimeout(() => refresh(workspace, run, entry, model, done, { force: true }), SETTLING_MS);
    })
    .catch((err) => { entry.error = err; })
    .finally(() => {
      entry.promise = null;
      entry.at = Date.now();
      entry.version += 1;
      done();
    });
}

/**
 * The "/" menu for one agent's composer.
 * `agent()` returns the agent's row; `modelControl` is the chat's model chip;
 * `openTerminal()` shows the agent's terminal view; `openBtw(question)` opens
 * the Side question (/btw) panel.
 */
export function mountSlashMenu(composer, { workspace, run, agent, modelControl, openTerminal, openBtw, openDiff, openGuide, openPreview, openTriage, openBranch, openThread }) {
  const ta = composer.textarea;
  const form = composer.el.querySelector("form");
  const input = h(`<div class="slash-input"><div class="slash-mirror" aria-hidden="true" hidden><mark class="slash-pill"></mark><span class="slash-rest"></span></div></div>`);
  const mirror = input.firstElementChild;
  const pill = mirror.firstElementChild;
  const restSpan = mirror.lastElementChild;
  ta.before(input);
  input.append(ta);

  const syncScroll = () => {
    mirror.scrollTop = ta.scrollTop;
  };
  const paintSlash = () => {
    const val = ta.value;
    const hit = SLASH_TOKEN.exec(val);
    if (!hit) {
      mirror.hidden = true;
      input.classList.remove("has-slash");
      return;
    }
    pill.textContent = hit[1];
    const tail = val.slice(hit[1].length);
    // Trailing newline needs a space/newline in pre-wrap so scrollHeight matches textarea.
    restSpan.textContent = tail.endsWith("\n") ? `${tail} ` : tail;
    mirror.hidden = false;
    input.classList.add("has-slash");
    syncScroll();
  };
  paintSlash();
  ta.addEventListener("scroll", syncScroll);

  const menu = h(`<div class="slash-menu" role="listbox" aria-label="Commands" hidden></div>`);
  menu.id = `slash-menu-${seq++}`;
  composer.el.appendChild(menu);
  ta.setAttribute("aria-autocomplete", "list");
  ta.setAttribute("aria-controls", menu.id);
  ta.setAttribute("aria-expanded", "false");

  let shown = []; // { command, alias } in the menu now
  let active = 0;
  let dismissed = null;
  let painted = null;

  const list = listFor(workspace, run);
  const ask = () => {
    const a = agent();
    if (a) refresh(workspace, run, list, a.model ?? null, paint);
  };
  ask();
  const data = () => {
    const raw = (list.data ??= savedList(`${workspace}|${run}`, agent()?.backend ?? null));
    return raw
      ? { ...raw, commands: withBuiltins(raw.commands, { hasGuide: !!openGuide, hasPreview: !!openPreview, hasTriage: !!openTriage, hasBranch: !!openBranch, hasThread: !!openThread }) }
      : null;
  };

  const query = () => {
    const m = /^\/(\S*)$/.exec(ta.value);
    return m ? m[1] : null;
  };
  const chipWorks = () => !!modelControl && !modelControl.el.hidden;
  const opensTerminal = (c) => c.opens === "terminal" || (c.opens === "model" && !chipWorks());
  const find = (name) => {
    const n = name.toLowerCase();
    if (n === "btw") return BUILTIN_BTW;
    if ((n === "diff" || n === "changes") && openDiff) return BUILTIN_DIFF;
    if ((n === "guide" || n === "walkthrough") && openGuide) return BUILTIN_GUIDE;
    if ((n === "preview" || n === "ports") && openPreview) return BUILTIN_PREVIEW;
    if ((n === "triage" || n === "needs") && openTriage) return BUILTIN_TRIAGE;
    if ((n === "branch" || n === "fork") && openBranch) return BUILTIN_BRANCH;
    if ((n === "thread" || n === "th") && openThread) return BUILTIN_THREAD;
    return data()?.commands.find((c) => c.name.toLowerCase() === n || (c.aliases || []).some((a) => a.toLowerCase() === n)) ?? null;
  };

  const setValue = (value) => {
    ta.value = value;
    ta.focus();
    ta.dispatchEvent(new Event("input", { bubbles: true }));
    ta.setSelectionRange(value.length, value.length);
  };
  const close = () => {
    menu.hidden = true;
    painted = null;
    ta.setAttribute("aria-expanded", "false");
    ta.removeAttribute("aria-activedescendant");
  };

  const row = ({ command: c, alias }, i) => {
    const el = h(`<div class="sm-row" role="option"><div class="sm-line"><span class="sm-name"></span><span class="sm-hint"></span><span class="sm-note"></span></div><div class="sm-desc"></div></div>`);
    el.id = `${menu.id}-${i}`;
    setText(el.querySelector(".sm-name"), `/${labelOf(c)}${alias && alias !== labelOf(c) ? ` (${alias})` : ""}`);
    const hint = el.querySelector(".sm-hint");
    if (c.hint) setText(hint, c.hint); else hint.remove();
    const note = el.querySelector(".sm-note");
    if (c.opens === "btw") setText(note, "Opens side panel");
    else if (c.opens === "diff" && openDiff) setText(note, "Opens Changes");
    else if (c.opens === "guide" && openGuide) setText(note, "Opens Diff Guide");
    else if (c.opens === "preview" && openPreview) setText(note, "Opens Preview");
    else if (c.opens === "triage" && openTriage) setText(note, "Opens Triage");
    else if (c.opens === "branch" && openBranch) setText(note, "Branches into a new agent");
    else if (c.opens === "thread" && openThread) setText(note, "Opens side thread");
    else if (c.opens === "monitors") setText(note, "Opens Monitors");
    else if (c.opens === "feedback") setText(note, "Opens Feedback");
    else if (c.opens === "model" && chipWorks()) setText(note, "Opens the model picker");
    else if (opensTerminal(c)) setText(note, "Opens in the terminal");
    else note.remove();
    setText(el.querySelector(".sm-desc"), c.description);
    el.title = c.description;
    el.addEventListener("mousedown", (e) => e.preventDefault());
    el.addEventListener("mousemove", () => { if (active !== i) { active = i; markActive(); } });
    el.addEventListener("click", () => pick(shown[i], "click"));
    return el;
  };
  const message = (title, detail) => {
    const el = h(`<div class="sm-row sm-msg" role="option" aria-disabled="true"><div class="sm-line"><span class="sm-name"></span></div><div class="sm-desc"></div></div>`);
    setText(el.querySelector(".sm-name"), title);
    setText(el.querySelector(".sm-desc"), detail);
    return el;
  };
  const markActive = () => {
    [...menu.children].forEach((el, i) => el.setAttribute("aria-selected", String(i === active)));
    const el = menu.children[active];
    if (el && shown.length) {
      ta.setAttribute("aria-activedescendant", el.id);
      el.scrollIntoView({ block: "nearest" });
    }
  };

  function paint() {
    const q = query();
    if (q === null || ta.value === dismissed || document.activeElement !== ta) { close(); return; }
    if (menu.hidden) ask();
    const d = data();
    const sig = `${q}|${list.version}|${!!d}|${chipWorks()}`;
    if (sig === painted && !menu.hidden) return;
    const keep = !menu.hidden && painted?.startsWith(`${q}|`) ? shown[active]?.command.name : null;
    painted = sig;
    const e = list.error;
    const why = e && (e.status === 401 ? "Signed out." : e.waking ? "Waking the cloud machine…" : e.message);
    const commands = d ? d.commands : [
      BUILTIN_BTW,
      ...(openDiff ? [BUILTIN_DIFF] : []),
      ...(openGuide ? [BUILTIN_GUIDE] : []),
      ...(openPreview ? [BUILTIN_PREVIEW] : []),
      ...(openTriage ? [BUILTIN_TRIAGE] : []),
      ...(openBranch ? [BUILTIN_BRANCH] : []),
      ...(openThread ? [BUILTIN_THREAD] : []),
    ];
    shown = rank(commands, q, d?.backend ?? null);
    if (d) {
      if (!shown.length) { close(); return; }
      menu.replaceChildren(...shown.map(row), ...(why ? [message("Could not refresh commands", why)] : []));
    } else {
      menu.replaceChildren(...shown.map(row), why ? message("Commands unavailable", why) : message("Loading commands…", ""));
    }
    active = keep ? Math.max(0, shown.findIndex((s) => s.command.name === keep)) : 0;
    menu.hidden = false;
    ta.setAttribute("aria-expanded", "true");
    markActive();
    if (!keep) menu.scrollTop = 0;
  }

  function pick({ command: c, alias }, how) {
    if (c.opens === "btw" && openBtw) {
      if (how === "tab") {
        setValue("/btw ");
        close();
        return;
      }
      setValue("");
      close();
      openBtw("");
      return;
    }
    if (c.opens === "diff" && openDiff) {
      if (how === "tab") {
        setValue("/diff");
        close();
        return;
      }
      setValue("");
      close();
      openDiff();
      return;
    }
    if (c.opens === "guide" && openGuide) {
      if (how === "tab") { setValue("/guide"); close(); return; }
      setValue(""); close(); openGuide(); return;
    }
    if (c.opens === "preview" && openPreview) {
      if (how === "tab") { setValue("/preview"); close(); return; }
      setValue(""); close(); openPreview(); return;
    }
    if (c.opens === "triage" && openTriage) {
      if (how === "tab") { setValue("/triage"); close(); return; }
      setValue(""); close(); openTriage(); return;
    }
    if (c.opens === "branch" && openBranch) {
      if (how === "tab") { setValue(`/${alias || "branch"} `); close(); return; }
      setValue(""); close(); openBranch(""); return;
    }
    if (c.opens === "thread" && openThread) {
      if (how === "tab") { setValue(`/${alias || "thread"} `); close(); return; }
      setValue(""); close(); openThread(""); return;
    }
    if (c.opens === "monitors") {
      setValue(""); close(); app.openMonitors?.(); return;
    }
    if (c.opens === "feedback") {
      setValue(""); close(); app.openFeedback?.(); return;
    }
    if (c.opens === "mcp") {
      setValue("");
      close();
      app.openMcp();
      return;
    }
    if (c.opens === "model" && chipWorks()) {
      setValue("");
      close();
      modelControl.el.click();
      return;
    }
    const name = data()?.backend === "opencode" ? c.name : alias ?? c.name;
    if (c.args === "required" || how === "tab" || (how === "click" && !c.immediate && !opensTerminal(c))) {
      setValue(`/${name} `);
      close();
      return;
    }
    setValue(`/${name}`);
    close();
    form.requestSubmit();
  }

  function beforeSend(e) {
    const m = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(ta.value.trim());
    if (!m) return;
    const rest = (m[2] || "").trim();
    if (m[1].toLowerCase() === "btw" && openBtw) {
      e.preventDefault();
      e.stopPropagation();
      setValue("");
      close();
      openBtw(rest);
      return;
    }
    if ((m[1].toLowerCase() === "diff" || m[1].toLowerCase() === "changes") && !rest && openDiff) {
      e.preventDefault();
      e.stopPropagation();
      setValue("");
      close();
      openDiff();
      return;
    }
    if ((m[1].toLowerCase() === "guide" || m[1].toLowerCase() === "walkthrough") && !rest && openGuide) {
      e.preventDefault(); e.stopPropagation(); setValue(""); close(); openGuide(); return;
    }
    if ((m[1].toLowerCase() === "preview" || m[1].toLowerCase() === "ports") && !rest && openPreview) {
      e.preventDefault(); e.stopPropagation(); setValue(""); close(); openPreview(); return;
    }
    if ((m[1].toLowerCase() === "triage" || m[1].toLowerCase() === "needs") && !rest && openTriage) {
      e.preventDefault(); e.stopPropagation(); setValue(""); close(); openTriage(); return;
    }
    if ((m[1].toLowerCase() === "branch" || m[1].toLowerCase() === "fork") && openBranch) {
      e.preventDefault(); e.stopPropagation(); setValue(""); close(); openBranch(rest); return;
    }
    if ((m[1].toLowerCase() === "thread" || m[1].toLowerCase() === "th") && openThread) {
      e.preventDefault(); e.stopPropagation(); setValue(""); close(); openThread(rest); return;
    }
    if ((m[1].toLowerCase() === "monitors" || m[1].toLowerCase() === "notify" || m[1].toLowerCase() === "alerts") && !rest && app.openMonitors) {
      e.preventDefault(); e.stopPropagation(); setValue(""); close(); app.openMonitors(); return;
    }
    if ((m[1].toLowerCase() === "feedback" || m[1].toLowerCase() === "bug") && app.openFeedback) {
      e.preventDefault(); e.stopPropagation(); setValue(""); close(); app.openFeedback(rest ? { errorText: rest } : undefined); return;
    }
    const c = find(m[1]);
    if (!c) return;
    if (data()?.backend === "opencode" && m[1] !== c.name) {
      ta.value = `/${c.name}${rest ? ` ${rest}` : ""}`;
    }
    if (c.opens === "mcp") {
      e.preventDefault();
      e.stopPropagation();
      setValue("");
      close();
      app.openMcp();
      return;
    }
    if (c.opens === "model" && !rest && chipWorks()) {
      e.preventDefault();
      e.stopPropagation();
      setValue("");
      close();
      modelControl.el.click();
      return;
    }
    if (opensTerminal(c) && (c.when === "always" || !rest || c.opens === "model")) openTerminal();
  }

  composer.el.addEventListener("keydown", (e) => {
    if (e.target !== ta || e.isComposing) return;
    if (!menu.hidden && shown.length) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        active = (active + (e.key === "ArrowDown" ? 1 : shown.length - 1)) % shown.length;
        markActive();
        return;
      }
      if ((e.key === "Enter" && !e.shiftKey) || (e.key === "Tab" && !e.shiftKey)) {
        e.preventDefault();
        e.stopPropagation();
        const c = shown[active].command;
        const exact = query()?.toLowerCase() === c.name.toLowerCase();
        const opensPanel = c.opens === "btw" || (c.opens === "diff" && openDiff) || (c.opens === "guide" && openGuide)
          || (c.opens === "preview" && openPreview) || (c.opens === "triage" && openTriage)
          || (c.opens === "branch" && openBranch) || (c.opens === "thread" && openThread) || c.opens === "monitors" || c.opens === "feedback"
          || (c.opens === "model" && chipWorks());
        if (e.key === "Enter" && exact && c.args !== "required" && !opensPanel) {
          close();
          form.requestSubmit();
          return;
        }
        pick(shown[active], e.key === "Enter" ? "enter" : "tab");
        return;
      }
    }
    if (!menu.hidden && e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      dismissed = ta.value;
      close();
      return;
    }
    if (e.key === "Enter" && menu.hidden && (e.metaKey || e.ctrlKey || (!coarse && !e.shiftKey))) beforeSend(e);
  }, true);
  composer.el.addEventListener("submit", beforeSend, true);
  ta.addEventListener("input", () => {
    paintSlash();
    if (ta.value !== dismissed) dismissed = null;
    paint();
  });
  ta.addEventListener("focus", paint);
  ta.addEventListener("blur", close);
}
