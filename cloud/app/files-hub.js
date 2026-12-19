// The Files page: setup every agent on your cloud machine reads (the one
// AGENTS.md, skills, Claude's rules, subagents and commands), then each
// project's instruction files and its checkout. Desktop shows
// the list beside the open file; phones show the list, then the file.
//
// Only the machine's own account reaches this (the Cloud routes check it).
import { api, app, confirmDialog, openSheet, showError, toast } from "/app/core.js";
import { h, icon } from "/app/render.js";
import { FileTree, FileView } from "/app/file-view.js";
import { projectFileSource, projectFileScopes } from "/app/files-panel.js";

const SETUP = "agent-setup";
const NAME = { claude: "Claude Code", codex: "Codex", antigravity: "Antigravity", opencode: "OpenCode" };
const SHORT = { claude: "Claude", codex: "Codex", antigravity: "Antigravity", opencode: "OpenCode" };
const CHECKOUT = "checkout";
const SCOPE_RENEW_MS = 40000;

/** One agent setup root (from the overview) as a file source. */
function setupSource(id) {
  const scope = { projectId: SETUP, workspaceId: id, attemptId: id, ownerEpoch: 0 };
  const query = (params) => api(`/api/app/agent-setup/files?${new URLSearchParams({ version: "1", ...params, projectId: SETUP, workspaceId: id, attemptId: id, ownerEpoch: "0" })}`);
  return {
    key: `setup:${id}`,
    list: (path) => query({ operation: "list", path }),
    read: (path, knownRevision) => query({ operation: "read", path, ...(knownRevision ? { knownRevision } : {}) }),
    save: (path, baseRevision, text) => api("/api/app/agent-setup/files", { method: "POST", body: { version: 1, operation: "write", scope, path, baseRevision, text } }),
  };
}

const chips = (agents) => `<span class="fh-chips">${agents.map((a) => `<span class="fh-chip fh-${a}">${SHORT[a]}</span>`).join("")}</span>`;
const textEl = (tag, className, text) => { const n = document.createElement(tag); n.className = className; n.textContent = text; return n; };

/** A part of the page that could not load, inside that part: what failed, the
 * reason, and a retry. `line` is the one-line form inside a project. */
function sectionError(e, title, retry, { line = false } = {}) {
  const box = h(`<div class="fh-error${line ? " line" : ""}" role="alert">${icon("alert")}<div class="fh-error-text"></div></div>`);
  const body = box.querySelector(".fh-error-text");
  // Plain spaces between the parts, so a wrapped line starts flush.
  body.append(textEl("span", "fh-error-title", line ? `${title}:` : title), " ", textEl("span", "fh-error-detail", e.message));
  const again = textEl("button", line ? "fh-retry" : "btn fh-retry", "Try again");
  again.type = "button";
  again.addEventListener("click", retry);
  if (line) body.append(" ", again); else box.appendChild(again);
  return box;
}

export function FilesHubScreen({ projects }) {
  const el = h(`<section class="screen fh-screen">
    <header class="topbar">
      <a class="icon-btn back" href="/app" aria-label="Back">${icon("back")}</a>
      <div class="titles"><div class="title">Files</div><div class="subtitle">Agent setup and project files</div></div>
      <button type="button" class="icon-btn fh-refresh" aria-label="Refresh" title="Refresh">${icon("refresh")}</button>
    </header>
    <div class="fh">
      <div class="fh-side">
        <section class="fh-sec">
          <h2 class="fh-h">Everywhere</h2>
          <p class="fh-sub">What every agent on your cloud machine reads, in any project.</p>
          <div class="fh-instr"><div class="fh-loading">Loading</div></div>
          <div class="fh-setup" hidden>
            <div class="fh-subh"><h3>Skills</h3><button type="button" class="btn fh-new">${icon("plus")}<span>New skill</span></button></div>
            <div class="fh-skills"></div>
            <div class="fh-folders"></div>
          </div>
        </section>
        <section class="fh-sec">
          <h2 class="fh-h">Projects</h2>
          <div class="fh-projects"></div>
        </section>
      </div>
      <div class="fh-main">
        <div class="fh-empty">${icon("folder")}<p>Choose a file to view or edit it.</p></div>
      </div>
    </div>
  </section>`);
  const $ = (s) => el.querySelector(s);
  const fh = $(".fh"), main = $(".fh-main"), emptyEl = $(".fh-empty");
  const instrEl = $(".fh-instr"), setupEl = $(".fh-setup"), skillsEl = $(".fh-skills"), foldersEl = $(".fh-folders"), projectsEl = $(".fh-projects");
  const back = $(".back");
  back.addEventListener("click", (e) => { e.preventDefault(); app.goBack?.("/app"); });

  let overview = null;
  const sources = new Map();          // setup root id -> source (stable, so trees can tell what is open)
  const items = new Map();            // row key -> { tree, open }
  // ws -> { open, loading, loaded, generation, guide, guideError, filesError, scopesAt, source, tree, paint }
  const projectState = new Map();
  let paintedProjects = "";

  const view = FileView({
    onBack: () => fh.classList.remove("show-file"),
    onLink: (path) => { const source = view.file?.source; if (source) void openFile(source, path); },
    onChange: () => {
      fh.classList.toggle("show-file", !!view.file);
      emptyEl.hidden = !!view.file;
      for (const item of items.values()) item.tree?.paint();
      for (const p of projectState.values()) p.tree?.paint();
    },
  });
  main.appendChild(view.el);

  const sourceFor = (id) => { if (!sources.has(id)) sources.set(id, setupSource(id)); return sources.get(id); };
  const openPath = (source) => (view.file?.source === source ? view.file.path : null);

  async function openFile(source, path) {
    if (view.file?.source === source && view.file.path === path) { fh.classList.add("show-file"); return; }
    if (!(await view.discardOk())) return;
    await view.open(source, path);
  }
  /** The first file of a root that shows one file (instructions). */
  async function openRoot(id) {
    try {
      const listing = await sourceFor(id).list("");
      const file = listing.entries.find((e) => e.kind === "file");
      if (file) await openFile(sourceFor(id), file.path);
    } catch (e) { showError(e); }
  }

  // ---------- Everywhere ----------

  let setupLoads = 0;
  /** The overview. A failure shows inside Everywhere only; projects load on their own. */
  async function load() {
    const mine = ++setupLoads;
    if (!overview) instrEl.replaceChildren(textEl("div", "fh-loading", "Loading"));
    let next;
    try { next = await api("/api/app/agent-setup"); }
    catch (e) {
      if (mine !== setupLoads) return;
      overview = null;
      setupEl.hidden = true;
      instrEl.replaceChildren(sectionError(e, "Could not load the agent setup", () => { void load(); }));
      return;
    }
    if (mine !== setupLoads) return;
    overview = next;
    setupEl.hidden = false;
    paintSetup();
  }

  async function act(body, done) {
    try { overview = await api("/api/app/agent-setup/actions", { method: "POST", body: { version: 1, ...body } }); paintSetup(); toast(done); return true; }
    catch (e) { showError(e); return false; }
  }

  function paintSetup() {
    paintInstructions();
    paintSkills();
    paintFolders();
  }

  /** The one AGENTS.md and, for each agent on the machine, whether its own
   * instructions path leads there (src/agent-instructions.ts). */
  function paintInstructions() {
    const ins = overview.instructions;
    const card = h(`<div class="fh-card"><div class="fh-card-h">${icon("file")}<span>Instructions for all agents</span></div><div class="fh-paths"></div><p class="fh-note"></p><div class="fh-actions"></div></div>`);
    const paths = card.querySelector(".fh-paths"), noteEl = card.querySelector(".fh-note"), actions = card.querySelector(".fh-actions");
    const line = (agent, at, state) => {
      const row = h(`<div class="fh-path-line">${agent ? chips([agent]) : ""}<code></code><span class="fh-state"></span></div>`);
      row.querySelector("code").textContent = at;
      row.querySelector(".fh-state").textContent = state;
      paths.appendChild(row);
    };
    line(null, ins.path, ins.state === "missing" ? "does not exist yet" : "");
    const override = ins.agents.find((a) => a.agent === "codex" && a.path.endsWith("AGENTS.override.md"));
    for (const a of ins.agents) line(a.agent, a.path, a.state === "shared" ? "leads to AGENTS.md" : a === override ? "read instead" : a.state === "separate" ? "a separate file" : "does not exist");
    const drift = ins.agents.filter((a) => a.state !== "shared" && a !== override);
    const button = (label, run, primary = false) => { const b = h(`<button type="button" class="btn${primary ? " accent" : ""}"></button>`); b.textContent = label; b.addEventListener("click", run); actions.appendChild(b); };
    if (ins.root) button("Open", () => openRoot(ins.root), true);
    if (drift.length) button("Link every agent to it", () => { void consolidate(drift); }, !ins.root);
    const names = (list) => list.map((a) => NAME[a.agent]).join(", ");
    noteEl.textContent = [
      !ins.agents.length ? "No agent is set up on this machine yet."
        : drift.length ? `${names(drift)} ${drift.length === 1 ? "does" : "do"} not read it yet.`
        : "Every agent reads this one file, so a change here reaches all of them.",
      override ? "Codex reads ~/.codex/AGENTS.override.md instead while that file has text." : "",
    ].filter(Boolean).join(" ");
    instrEl.replaceChildren(card);
  }

  async function consolidate(drift) {
    const ok = await confirmDialog({
      title: "Link every agent to AGENTS.md?",
      body: `${drift.map((a) => a.path).join(", ")} ${drift.length === 1 ? "becomes a link" : "become links"} to ${overview.instructions.path}. Text there that AGENTS.md does not have yet is added to it first, so nothing is lost.`,
      confirm: "Link",
    });
    if (!ok || !(await view.discardOk())) return;
    if (await act({ operation: "consolidate-instructions" }, "Every agent reads AGENTS.md now")) view.close();
  }

  /** A row that expands to the tree of its root. */
  function rootRow(key, { title, agents = null, description = "", note = "", root, extra = null, glyph = "folder" }) {
    const item = items.get(key) ?? { tree: null, open: false };
    items.set(key, item);
    const row = h(`<div class="fh-item"><button type="button" class="fh-row"><span class="fp-chev">${icon("chevron")}</span>${icon(glyph)}<span class="fh-name"></span>${agents ? chips(agents) : ""}</button></div>`);
    const toggle = row.querySelector(".fh-row");
    toggle.querySelector(".fh-name").textContent = title;
    toggle.disabled = !root;
    if (description) row.appendChild(textEl("p", "fh-desc", description));
    if (note) row.appendChild(textEl("p", "fh-note", note));
    if (extra) row.appendChild(extra);
    const paint = () => {
      toggle.classList.toggle("open", item.open);
      toggle.setAttribute("aria-expanded", String(item.open));
      if (item.open && root) {
        if (!item.tree || item.tree.source !== sourceFor(root)) {
          item.tree?.destroy();
          const source = sourceFor(root);
          item.tree = FileTree({ source, label: title, current: () => openPath(source), onOpen: (path) => { void openFile(source, path); } });
          void item.tree.refresh();
        }
        row.appendChild(item.tree.el);
      } else item.tree?.el.remove();
    };
    toggle.addEventListener("click", () => { item.open = !item.open; paint(); });
    paint();
    return row;
  }

  function paintSkills() {
    const names = new Map();
    for (const s of overview.skills) names.set(s.name, (names.get(s.name) ?? 0) + 1);
    const rows = overview.skills.map((s) => {
      let extra = null;
      if (s.agents.length === 1 && s.root && names.get(s.name) === 1) {
        const other = s.agents[0] === "claude" ? "codex" : "claude";
        if (overview.agents[other].present) {
          extra = h(`<div class="fh-actions"><button type="button" class="btn">Use with both agents</button></div>`);
          extra.querySelector("button").addEventListener("click", async () => {
            const ok = await confirmDialog({ title: `Use ${s.name} with ${NAME[other]} too?`, body: `${NAME[other]}'s skills folder gets a link to ${s.location}, so both agents load the same skill.`, confirm: "Use with both" });
            // The home finds the skill by its folder (the root's last part), which
            // can differ from the name in its SKILL.md.
            if (ok) await act({ operation: "share-skill", name: s.root.split(":")[2], from: s.agents[0] }, `${NAME[other]} can use ${s.name} now`);
          });
        }
      }
      return rootRow(`skill:${s.location}`, { title: s.name, agents: s.agents, description: s.description, note: s.note, root: s.root, extra, glyph: "file" });
    });
    skillsEl.replaceChildren(...(rows.length ? rows : [textEl("p", "fh-note", "No skills yet. A skill is a folder with a SKILL.md that tells agents when and how to do something.")]));
  }

  function paintFolders() {
    foldersEl.replaceChildren(...overview.folders.map((f) => rootRow(`folder:${f.id}`, { title: f.label, agents: ["claude"], root: f.root })));
  }

  $(".fh-new").addEventListener("click", () => {
    const { body, close } = openSheet({ title: "New skill", className: "fh-sheet" });
    body.append(h(`<form class="fh-form" novalidate>
      <label class="field-label" for="fh-skill-name">Name</label>
      <input id="fh-skill-name" class="input" name="name" placeholder="release-notes" maxlength="64" autocapitalize="off" autocorrect="off" spellcheck="false">
      <label class="field-label" for="fh-skill-desc">When agents should use it</label>
      <input id="fh-skill-desc" class="input" name="description" placeholder="Use when writing release notes for a version" maxlength="1024">
      <p class="hint">It goes in ~/.agents/skills, which Codex reads, with a link from Claude's skills folder, so both agents use it.</p>
      <button type="submit" class="btn accent block" disabled>Create</button>
    </form>`));
    const form = body.querySelector("form");
    const submit = form.querySelector("button");
    const valid = () => /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(form.name.value.trim()) && !!form.description.value.trim();
    form.addEventListener("input", () => { submit.disabled = !valid(); });
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!valid()) return;
      submit.disabled = true;
      const name = form.name.value.trim();
      if (await act({ operation: "new-skill", name, description: form.description.value.trim() }, `Created ${name}`)) {
        close();
        const row = overview.skills.find((s) => s.name === name);
        if (row?.root) await openFile(sourceFor(row.root), "SKILL.md");
      } else submit.disabled = false;
    });
    setTimeout(() => form.name.focus(), 50);
  });

  // ---------- Projects ----------

  function paintProjects() {
    const list = projects();
    const key = JSON.stringify(list.map((p) => [p.workspaceId, p.name]));
    if (key === paintedProjects && projectsEl.childElementCount) return;
    paintedProjects = key;
    if (!list.length) { projectsEl.replaceChildren(textEl("p", "fh-note", "No projects on your cloud machine yet.")); return; }
    projectsEl.replaceChildren(...list.map((p) => projectRow(p)));
  }

  function projectRow(p) {
    const ws = p.workspaceId;
    const st = projectState.get(ws) ?? { open: false };
    projectState.set(ws, st);
    const row = h(`<div class="fh-item fh-project"><button type="button" class="fh-row"><span class="fp-chev">${icon("chevron")}</span>${icon("folder")}<span class="fh-name"></span></button><div class="fh-project-body"></div></div>`);
    const toggle = row.querySelector(".fh-row"), bodyEl = row.querySelector(".fh-project-body");
    toggle.querySelector(".fh-name").textContent = p.name || ws;
    // The instruction files and the file tree load and fail on their own. When
    // both fail for the same reason, one line says so.
    const paint = () => {
      toggle.classList.toggle("open", st.open);
      toggle.setAttribute("aria-expanded", String(st.open));
      bodyEl.hidden = !st.open;
      if (!st.open) return;
      if (!st.loaded) { bodyEl.replaceChildren(textEl("div", "fh-loading", "Loading")); return; }
      const retry = () => { void loadProject(ws, st); };
      const same = st.guideError && st.filesError && st.guideError.message === st.filesError.message;
      const parts = [];
      if (same) parts.push(sectionError(st.guideError, "Could not open this project", retry, { line: true }));
      else if (st.guideError) parts.push(sectionError(st.guideError, "Could not read its instruction files", retry, { line: true }));
      else parts.push(guideView(st));
      if (st.filesError) { if (!same) parts.push(sectionError(st.filesError, "Could not list its files", retry, { line: true })); }
      else if (st.tree) parts.push(textEl("h4", "fh-tree-h", "All files"), st.tree.el);
      else parts.push(textEl("p", "fh-note", "The project's engine is not running on your cloud machine, so its files cannot be opened right now."));
      bodyEl.replaceChildren(...parts);
    };
    st.paint = paint;
    toggle.addEventListener("click", () => {
      st.open = !st.open;
      paint();
      if (st.open && !st.loaded && !st.loading) void loadProject(ws, st);
    });
    paint();
    return row;
  }

  async function loadProject(ws, st) {
    const mine = st.generation = (st.generation ?? 0) + 1;
    st.tree?.destroy();
    Object.assign(st, { loading: true, loaded: false, guide: null, guideError: null, filesError: null, source: null, tree: null });
    st.paint?.();
    const [guide, scopes] = await Promise.allSettled([
      api(`/api/app/project-guide?${new URLSearchParams({ workspaceId: ws })}`),
      projectFileScopes(ws),
    ]);
    if (mine !== st.generation) return;
    if (guide.status === "fulfilled") st.guide = guide.value; else st.guideError = guide.reason;
    if (scopes.status === "rejected") st.filesError = scopes.reason;
    else {
      st.scopesAt = Date.now();
      const checkout = scopes.value.find((s) => s.workspaceId === CHECKOUT);
      if (checkout) {
        const renew = async () => { if (Date.now() - st.scopesAt >= SCOPE_RENEW_MS) { await projectFileScopes(ws); st.scopesAt = Date.now(); } };
        st.source = projectFileSource(checkout, { renew, denied: () => { st.scopesAt = 0; } });
        st.tree = FileTree({ source: st.source, label: "Project files", current: () => openPath(st.source), onOpen: (path) => { void openFile(st.source, path); } });
        void st.tree.refresh();
      }
    }
    Object.assign(st, { loading: false, loaded: true });
    st.paint?.();
  }

  function guideView(st) {
    const box = h(`<div class="fh-guide"></div>`);
    const { files, shared } = st.guide;
    if (!files.length) { box.appendChild(textEl("p", "fh-note", "This project has no AGENTS.md, CLAUDE.md, RUDDER.md or README.md.")); return box; }
    for (const f of files) {
      // Name and link in one ellipsized label: a narrow row cuts the link's end, not the name.
      const b = h(`<button type="button" class="fh-guide-file"><span class="fp-chev"></span>${icon("file")}<span class="fh-guide-label"><span class="fh-guide-name"></span></span>${chips(f.readBy)}</button>`);
      b.querySelector(".fh-guide-name").textContent = f.path;
      const link = f.linksTo ? `links to ${f.linksTo}` : f.imports.length ? `includes ${f.imports.join(", ")}` : "";
      if (link) b.querySelector(".fh-guide-label").append(" ", textEl("span", "fh-link", link));
      b.disabled = !st.source;
      b.addEventListener("click", () => { if (st.source) void openFile(st.source, f.linksTo ?? f.path); });
      box.appendChild(b);
    }
    const claude = files.some((f) => f.readBy.includes("claude")), codex = files.some((f) => f.readBy.includes("codex"));
    const note = shared ? "Every agent reads AGENTS.md here."
      : claude && codex ? "Claude Code reads CLAUDE.md here instead of AGENTS.md. Delete CLAUDE.md, or make it a link to AGENTS.md, so every agent reads one file."
      : claude ? "Only Claude Code has instructions here. Move them to AGENTS.md, which every agent reads."
      : codex ? "Only Codex has instructions here."
      : "";
    if (note) box.appendChild(textEl("p", "fh-note", note));
    return box;
  }

  $(".fh-refresh").addEventListener("click", () => {
    void load();
    for (const item of items.values()) if (item.open) void item.tree?.refresh();
    paintProjects();
    // Open projects reload now; closed ones when next opened.
    for (const [ws, st] of projectState) {
      if (st.open) void loadProject(ws, st);
      else if (!st.loading) st.loaded = false;
    }
    void view.refresh();
  });

  void load();
  paintProjects();
  return {
    el,
    find: () => view.find(),
    update() { paintProjects(); },
    destroy() {
      view.destroy();
      for (const item of items.values()) item.tree?.destroy();
      for (const st of projectState.values()) st.tree?.destroy();
    },
  };
}
