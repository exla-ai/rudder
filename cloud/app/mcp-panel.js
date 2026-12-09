// MCP servers: /mcp in any chat, and Settings. One list for every agent
// harness on the cloud machine (cloud/worker/mcp-hub.mjs): add a server once
// (from the directory, a URL, a command or a pasted config), sign it in once
// on its own page, and choose which agents get it. A server one harness
// already had shows under "Also on this machine", ready to share.
// Plain ES module, no build step.
import { h, icon, setText } from "/app/render.js";
import { api, toast, showError, openSheet, openExternal, PLATFORM, confirmDialog } from "/app/core.js";
import { UpdateNow } from "/app/home-update.js";
import { harnessLogo } from "/app/harness-logos.js";

// Remote servers that sign in on their own page (checked 2026-11-30: each
// answers with OAuth metadata and registers apps itself), plus a few that
// need no sign-in, and GitHub, whose server takes a personal access token.
const DIRECTORY = [
  { name: "linear", title: "Linear", url: "https://mcp.linear.app/mcp", about: "Issues, projects and cycles", signin: true },
  { name: "notion", title: "Notion", url: "https://mcp.notion.com/mcp", about: "Pages and databases", signin: true },
  { name: "github", title: "GitHub", url: "https://api.githubcopilot.com/mcp/", about: "Repos, issues and pull requests",
    token: { header: "Authorization", prefix: "Bearer ", label: "Personal access token", link: "https://github.com/settings/personal-access-tokens/new" } },
  { name: "sentry", title: "Sentry", url: "https://mcp.sentry.dev/mcp", about: "Errors and performance", signin: true },
  { name: "vercel", title: "Vercel", url: "https://mcp.vercel.com", about: "Deployments, logs and domains", signin: true },
  { name: "supabase", title: "Supabase", url: "https://mcp.supabase.com/mcp", about: "Databases, auth and storage", signin: true },
  { name: "stripe", title: "Stripe", url: "https://mcp.stripe.com", about: "Payments, customers and billing", signin: true },
  { name: "figma", title: "Figma", url: "https://mcp.figma.com/mcp", about: "Designs and components", signin: true },
  { name: "posthog", title: "PostHog", url: "https://mcp.posthog.com/mcp", about: "Product analytics and flags", signin: true },
  { name: "neon", title: "Neon", url: "https://mcp.neon.tech/mcp", about: "Serverless Postgres", signin: true },
  { name: "atlassian", title: "Atlassian", url: "https://mcp.atlassian.com/v1/mcp", about: "Jira and Confluence", signin: true },
  { name: "context7", title: "Context7", url: "https://mcp.context7.com/mcp", about: "Current docs for any library" },
  { name: "exa", title: "Exa", url: "https://mcp.exa.ai/mcp", about: "Web search made for agents" },
  { name: "huggingface", title: "Hugging Face", url: "https://huggingface.co/mcp", about: "Models, datasets and Spaces" },
  { name: "cloudflare-docs", title: "Cloudflare Docs", url: "https://docs.mcp.cloudflare.com/mcp", about: "Cloudflare's documentation" },
];
const NAME = /^[A-Za-z0-9_-]{1,48}$/;
const SIGNIN_POLL_MS = 2500;
const SIGNIN_WAIT_MS = 10 * 60_000;

const post = (body) => api("/api/app/mcp", { method: "POST", body });
const hostOf = (url) => { try { return new URL(url).host; } catch { return url; } };
const titleOf = (name) => DIRECTORY.find((d) => d.name === name)?.title ?? name;

function avatar(name) {
  const el = h(`<span class="mcp-avatar" aria-hidden="true"></span>`);
  setText(el, titleOf(name).slice(0, 1).toUpperCase());
  // A steady tint per name, so a list of servers is easy to scan.
  let hash = 0;
  for (const c of name) hash = (hash * 31 + c.charCodeAt(0)) >>> 0;
  el.style.setProperty("--mcp-hue", String(hash % 360));
  return el;
}

// A sign-in page opens in its own tab. On the web it is opened before the
// request so the browser counts it as the click's; the apps open it natively.
function signinWindow() {
  if (PLATFORM) return { go: (url) => openExternal(url), cancel: () => {} };
  const win = window.open("", "_blank");
  if (win) win.opener = null;
  return {
    go: (url) => {
      if (win && !win.closed) win.location.href = url;
      else toast("Your browser blocked the sign-in tab", { action: { label: "Open", run: () => openExternal(url) } });
    },
    cancel: () => win?.close(),
  };
}

/** Split a command line the way a shell would for plain words and quotes. */
export function splitCommand(line) {
  const out = [];
  let word = null;
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i];
    if (quote) {
      if (c === quote) quote = null;
      else if (c === "\\" && quote === '"' && i + 1 < line.length) word += line[++i];
      else word += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      word ??= "";
    } else if (/\s/.test(c)) {
      if (word !== null) out.push(word);
      word = null;
    } else if (c === "\\" && i + 1 < line.length) {
      word = (word ?? "") + line[++i];
    } else {
      word = (word ?? "") + c;
    }
  }
  if (quote) throw new Error("A quote is not closed");
  if (word !== null) out.push(word);
  return out;
}

/**
 * Servers from a pasted config, as READMEs give them: {"mcpServers": {...}}
 * (Claude, Cursor, Antigravity), {"servers": {...}} (VS Code), {"mcp": {...}}
 * (OpenCode), {name: server} or one server alone (then `fallbackName`).
 */
export function parsePastedServers(text, fallbackName) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error("That is not valid JSON");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Paste a JSON object");
  const one = (raw, name) => {
    if (!raw || typeof raw !== "object") throw new Error(`${name} is not a server`);
    const url = raw.url ?? raw.serverUrl ?? raw.httpUrl;
    if (typeof url === "string") return { name, server: { url, ...(raw.headers ? { headers: raw.headers } : {}) } };
    const command = Array.isArray(raw.command) ? raw.command : typeof raw.command === "string" ? [raw.command, ...(raw.args ?? [])] : null;
    if (!command?.length) throw new Error(`${name} has no url or command`);
    const env = raw.env ?? raw.environment;
    return { name, server: { command: String(command[0]), args: command.slice(1).map(String), ...(env ? { env } : {}) } };
  };
  const group = value.mcpServers ?? value.servers ?? value.mcp;
  if (group && typeof group === "object") return Object.entries(group).map(([name, raw]) => one(raw, name));
  if ("url" in value || "serverUrl" in value || "command" in value) {
    if (!fallbackName) throw new Error("Give this server a name");
    return [one(value, fallbackName)];
  }
  return Object.entries(value).map(([name, raw]) => one(raw, name));
}

function harnessToggles(harnesses, chosen, { label, onChange }) {
  const row = h(`<div class="mcp-agents" role="group"></div>`);
  row.setAttribute("aria-label", label);
  for (const harness of harnesses.filter((x) => x.installed)) {
    const b = h(`<button type="button" class="mcp-agent"><span class="mcp-agent-name"></span></button>`);
    b.insertAdjacentHTML("afterbegin", harnessLogo(harness.id));
    setText(b.querySelector(".mcp-agent-name"), harness.name);
    b.title = harness.name;
    const paint = () => b.setAttribute("aria-pressed", String(chosen.has(harness.id)));
    paint();
    b.addEventListener("click", async () => {
      const next = new Set(chosen);
      if (next.has(harness.id)) next.delete(harness.id);
      else next.add(harness.id);
      if (!next.size) {
        toast("Keep at least one agent, or remove the server");
        return;
      }
      const before = new Set(chosen);
      chosen.clear();
      for (const id of next) chosen.add(id);
      paint();
      if (onChange && !(await onChange([...chosen]))) {
        chosen.clear();
        for (const id of before) chosen.add(id);
        paint();
      }
    });
    row.appendChild(b);
  }
  return row;
}

export function openMcpPanel() {
  const { dlg, body } = openSheet({ title: "MCP servers", className: "mcp-sheet" });
  const lede = h(`<p class="mcp-lede">Add a server once. Rudder signs it in and gives it to every agent on your cloud machine.</p>`);
  const memCard = h(`<div class="card mcp-row mcp-memory-card" hidden></div>`);
  const list = h(`<div class="mcp-list" aria-live="polite"><div class="mcp-empty">Loading</div></div>`);
  const add = h(`<button type="button" class="btn block mcp-add-btn" hidden>${icon("plus")}<span>Add a server</span></button>`);
  const foundWrap = h(`<section class="mcp-found-wrap" hidden><h4>Also on this machine</h4>
    <p class="hint">Set up in one agent only. Share one to give it to every agent; servers that sign in do so once more, in Rudder.</p>
    <div class="mcp-found"></div></section>`);
  body.append(lede, memCard, list, add, foundWrap);

  let memState = null;
  let memExpanded = false;
  let memItems = null;
  let memLoadingItems = false;

  const memChip = (m) => {
    if (!m) return { cls: "wait", text: "Loading" };
    if (m.state === "ready") {
      const parts = [];
      if (m.curatedCount) parts.push(`${m.curatedCount} saved`);
      if (m.episodicCount) parts.push(`${m.episodicCount} runs`);
      return { cls: "ok", text: parts.length ? `Ready · ${parts.join(" · ")}` : "Ready" };
    }
    return { cls: "bad", text: m.state || "Error" };
  };

  async function loadMemItems() {
    memLoadingItems = true;
    renderMemory();
    try {
      const res = await api("/api/app/memory", { method: "POST", body: { op: "list", scope: "all", tier: "curated", limit: 40 } });
      memItems = Array.isArray(res?.items) ? res.items : [];
    } catch (error) {
      showError(error);
    } finally {
      memLoadingItems = false;
      renderMemory();
    }
  }

  function renderMemory() {
    if (closed || !memState) return;
    memCard.hidden = false;
    const chip = memChip(memState);
    const wrap = h(`<div>
      <div class="mcp-head">
        <div class="mcp-id">
          <div class="mcp-name">Shared Memory</div>
          <div class="mcp-where">Git-grounded Markdown + SQLite memory &amp; read-only sibling agents on all harnesses</div>
        </div>
        <span class="mcp-status ${chip.cls}"></span>
        <div class="mcp-acts"></div>
      </div>
      <div class="mcp-error" hidden></div>
    </div>`);
    wrap.querySelector(".mcp-head").prepend(avatar("memory"));
    setText(wrap.querySelector(".mcp-status"), chip.text);
    if (memState.error && memState.state !== "ready") {
      const err = wrap.querySelector(".mcp-error");
      err.hidden = false;
      setText(err, memState.error);
    }
    const acts = wrap.querySelector(".mcp-acts");
    const manageBtn = h(`<button type="button" class="btn small"></button>`);
    setText(manageBtn, memExpanded ? "Hide" : "Manage");
    manageBtn.addEventListener("click", () => {
      memExpanded = !memExpanded;
      if (memExpanded && memItems === null) void loadMemItems();
      else renderMemory();
    });
    acts.appendChild(manageBtn);

    if (memExpanded) {
      const panel = h(`<div class="mcp-form" style="margin-top:10px;display:flex;flex-direction:column;gap:8px"></div>`);
      const row = h(`<div style="display:flex;gap:6px;flex-wrap:wrap"></div>`);
      const scopeSel = h(`<select class="input" style="flex:0 0 auto;width:auto" aria-label="Memory scope">
        <option value="global:preference">Global preference</option>
        <option value="global:environment">Global environment</option>
      </select>`);
      const textInput = h(`<input type="text" class="input" style="flex:1;min-width:180px" placeholder="Add a durable preference or machine quirk…">`);
      const saveBtn = h(`<button type="button" class="btn small accent">Save</button>`);
      saveBtn.addEventListener("click", async () => {
        const content = textInput.value.trim();
        if (!content) return toast("Type a memory first");
        const [scope, kind] = scopeSel.value.split(":");
        saveBtn.disabled = true;
        try {
          await api("/api/app/memory", { method: "POST", body: { op: "save", content, scope, kind } });
          textInput.value = "";
          toast("Saved to shared memory");
          await Promise.all([loadMemory(), loadMemItems()]);
        } catch (error) {
          showError(error);
        } finally {
          saveBtn.disabled = false;
        }
      });
      row.append(scopeSel, textInput, saveBtn);
      panel.appendChild(row);

      const listEl = h(`<div style="display:flex;flex-direction:column;gap:6px"></div>`);
      if (memLoadingItems) {
        listEl.appendChild(h(`<div class="hint">Loading memories…</div>`));
      } else if (!memItems?.length) {
        listEl.appendChild(h(`<div class="hint">No saved notes yet. Agents also search recent settled runs automatically.</div>`));
      } else {
        for (const item of memItems) {
          const itemEl = h(`<div style="display:flex;align-items:flex-start;gap:8px;padding:7px 9px;border:1px solid var(--line);border-radius:8px;font-size:12.5px">
            <div style="flex:1;min-width:0">
              <div style="font-size:11px;color:var(--muted);margin-bottom:2px"></div>
              <div class="mem-body" style="white-space:pre-wrap;overflow-wrap:anywhere"></div>
            </div>
            <button type="button" class="icon-btn mcp-icon" aria-label="Delete memory" title="Delete">${icon("x")}</button>
          </div>`);
          const where = item.scope === "global" ? "global" : item.project;
          const date = item.updatedAt ? String(item.updatedAt).slice(0, 10) : "";
          setText(itemEl.firstElementChild.firstElementChild, `${where} · ${item.kind}${date ? ` · ${date}` : ""}`);
          setText(itemEl.querySelector(".mem-body"), item.content);
          itemEl.querySelector("button").addEventListener("click", async () => {
            try {
              await api("/api/app/memory", { method: "POST", body: { op: "forget", id: item.id } });
              memItems = (memItems || []).filter((x) => x.id !== item.id);
              await loadMemory();
              renderMemory();
            } catch (error) {
              showError(error);
            }
          });
          listEl.appendChild(itemEl);
        }
      }
      panel.appendChild(listEl);
      wrap.appendChild(panel);
    }
    memCard.replaceChildren(wrap);
  }

  async function loadMemory() {
    try {
      memState = await api("/api/app/memory");
      renderMemory();
    } catch {
      // Older homes without memory RPC stay hidden.
    }
  }

  let state = null;
  let updater = null;
  const checking = new Set();
  const waiting = new Map(); // name -> sign-in deadline
  let pollTimer = null;
  let closed = false;
  dlg.addEventListener("close", () => {
    closed = true;
    clearTimeout(pollTimer);
    updater?.destroy();
    updater = null;
  });

  const statusOf = (s) => {
    if (waiting.has(s.name)) return { cls: "wait", text: "Waiting for sign-in" };
    if (checking.has(s.name)) return { cls: "wait", text: "Checking" };
    if (!s.check) return { cls: "wait", text: "Not checked" };
    if (s.check.ok) return { cls: "ok", text: s.check.tools === 1 ? "1 tool" : `${s.check.tools} tools` };
    if (s.check.needsSignIn) return { cls: "needs", text: "Needs sign-in" };
    return { cls: "bad", text: "Not working" };
  };

  function row(s) {
    const el = h(`<div class="card mcp-row">
      <div class="mcp-head"><div class="mcp-id"><div class="mcp-name"></div><div class="mcp-where"></div></div>
      <span class="mcp-status"></span><div class="mcp-acts"></div></div>
      <div class="mcp-error" hidden></div>
      <div class="mcp-foot"></div>
    </div>`);
    el.querySelector(".mcp-head").prepend(avatar(s.name));
    setText(el.querySelector(".mcp-name"), s.name);
    setText(el.querySelector(".mcp-where"), s.kind === "remote" ? hostOf(s.url) : s.command);
    el.querySelector(".mcp-where").title = s.kind === "remote" ? s.url : s.command;
    const status = statusOf(s);
    const chip = el.querySelector(".mcp-status");
    chip.classList.add(status.cls);
    setText(chip, status.text);
    if (s.check && !s.check.ok && !s.check.needsSignIn && s.check.error) {
      const err = el.querySelector(".mcp-error");
      err.hidden = false;
      setText(err, s.check.error);
    }
    const chosen = new Set(s.harnesses);
    el.querySelector(".mcp-foot").prepend(harnessToggles(state.harnesses, chosen, {
      label: `Agents that get ${s.name}`,
      onChange: async (harnesses) => {
        try {
          state = await post({ op: "save", name: s.name, harnesses });
          return true;
        } catch (error) {
          showError(error);
          return false;
        }
      },
    }));
    const acts = el.querySelector(".mcp-acts");
    if (s.kind === "remote" && (s.check?.needsSignIn || waiting.has(s.name))) {
      const b = h(`<button type="button" class="btn small accent mcp-signin"></button>`);
      setText(b, waiting.has(s.name) ? "Open again" : "Sign in");
      b.addEventListener("click", () => signin(s.name));
      acts.appendChild(b);
    }
    const iconAct = (name, label, fn, cls = "") => {
      const b = h(`<button type="button" class="icon-btn mcp-icon ${cls}">${icon(name)}</button>`);
      b.setAttribute("aria-label", label);
      b.title = label;
      b.addEventListener("click", fn);
      acts.appendChild(b);
    };
    iconAct("refresh", "Check again", () => check(s.name));
    if (s.signedIn) iconAct("unlock", "Sign out", () => signout(s.name));
    iconAct("trash", `Remove ${s.name}`, () => remove(s.name), "danger");
    return el;
  }

  function render() {
    if (closed || !state) return;
    add.hidden = false;
    list.replaceChildren(...(state.servers.length ? state.servers.map(row) : [h(`<div class="mcp-empty">No servers yet. Add one to give every agent its tools.</div>`)]));
    const found = foundWrap.querySelector(".mcp-found");
    foundWrap.hidden = !state.found.length;
    found.replaceChildren(...state.found.map((f) => {
      const el = h(`<div class="mcp-found-row"><div class="mcp-id"><div class="mcp-name"></div><div class="mcp-where"></div></div>
        <span class="mcp-have"></span><button type="button" class="btn small">Share</button></div>`);
      el.prepend(avatar(f.name));
      setText(el.querySelector(".mcp-name"), f.name);
      setText(el.querySelector(".mcp-where"), f.kind === "remote" ? hostOf(f.url) : f.command);
      const have = el.querySelector(".mcp-have");
      have.innerHTML = f.harnesses.map(harnessLogo).join("");
      have.title = `In ${f.harnesses.map((id) => state.harnesses.find((x) => x.id === id)?.name ?? id).join(", ")}`;
      el.querySelector("button").addEventListener("click", async (e) => {
        e.currentTarget.disabled = true;
        try {
          state = await post({ op: "adopt", name: f.name, from: f.harnesses[0] });
          render();
          check(f.name);
        } catch (error) {
          showError(error);
          e.currentTarget.disabled = false;
        }
      });
      return el;
    }));
  }

  async function load() {
    updater?.destroy();
    updater = null;
    try {
      state = await api("/api/app/mcp");
    } catch (error) {
      add.hidden = true;
      const box = h(`<div class="mcp-empty"></div>`);
      setText(box, error.message || "Could not reach your cloud machine");
      if (error?.needsUpdate) {
        updater = UpdateNow({ onDone: () => load() });
        box.appendChild(updater.el);
      }
      list.replaceChildren(box);
      return;
    }
    render();
    for (const s of state.servers) if (!s.check) check(s.name);
  }

  async function check(name) {
    if (checking.has(name)) return;
    checking.add(name);
    render();
    try {
      const result = await post({ op: "check", name });
      const s = state?.servers.find((x) => x.name === name);
      if (s) s.check = result;
    } catch (error) {
      showError(error);
    } finally {
      checking.delete(name);
      render();
    }
  }

  async function signin(name, win = signinWindow()) {
    try {
      const { url } = await post({ op: "signin", name });
      win.go(url);
    } catch (error) {
      win.cancel();
      showError(error);
      return;
    }
    waiting.set(name, Date.now() + SIGNIN_WAIT_MS);
    render();
    poll();
  }

  // While a sign-in page is open, look for its token (the redirect lands at
  // Cloud, which hands the code to the machine), then check the server.
  function poll() {
    clearTimeout(pollTimer);
    if (closed || !waiting.size) return;
    pollTimer = setTimeout(async () => {
      try {
        const next = await api("/api/app/mcp");
        for (const [name, deadline] of waiting) {
          const s = next.servers.find((x) => x.name === name);
          if (!s || s.signedIn || Date.now() > deadline) {
            waiting.delete(name);
            if (s?.signedIn) {
              toast(`Signed in to ${titleOf(name)}`);
              checking.delete(name);
              delete s.check;
            }
          }
        }
        state = { ...next, servers: next.servers.map((s) => ({ ...s, check: s.check ?? state.servers.find((x) => x.name === s.name)?.check })) };
        render();
        for (const s of state.servers) if (!s.check && !checking.has(s.name)) check(s.name);
      } catch {
        // a hiccup: the next round asks again
      }
      poll();
    }, SIGNIN_POLL_MS);
  }

  async function signout(name) {
    try {
      state = await post({ op: "signout", name });
      render();
      check(name);
    } catch (error) {
      showError(error);
    }
  }

  async function remove(name) {
    const ok = await confirmDialog({ title: `Remove ${name}?`, body: "Every agent loses its tools, and Rudder forgets its sign-in.", confirm: "Remove", danger: true });
    if (!ok) return;
    try {
      state = await post({ op: "remove", name });
      waiting.delete(name);
      render();
    } catch (error) {
      showError(error);
    }
  }

  // After an add: the list again, and a server that signs in goes straight
  // to its sign-in page (opened on the same click).
  async function added(names, win) {
    for (const name of names) {
      const s = state.servers.find((x) => x.name === name);
      if (s) delete s.check;
    }
    render();
    if (win) await signin(names[0], win);
    for (const name of names) if (!waiting.has(name)) check(name);
  }

  add.addEventListener("click", () => {
    if (!state) return;
    openAddSheet({
      state,
      save: async (servers, { signinFirst = false } = {}) => {
        const win = signinFirst ? signinWindow() : null;
        try {
          for (const { name, server } of servers) state = await post({ op: "save", name, server });
        } catch (error) {
          win?.cancel();
          throw error;
        }
        await added(servers.map((s) => s.name), win);
      },
    });
  });

  load();
  void loadMemory();
}

function openAddSheet({ state, save }) {
  const { body, close } = openSheet({ title: "Add an MCP server", className: "mcp-sheet mcp-add-sheet" });
  const TABS = [["popular", "Popular"], ["url", "URL"], ["command", "Command"], ["paste", "Paste"]];
  const tabs = h(`<div class="seg modes mcp-tabs" role="tablist" aria-label="How to add"></div>`);
  const panes = h(`<div class="mcp-panes"></div>`);
  const chosen = new Set(state.harnesses.filter((x) => x.installed).map((x) => x.id));
  const agents = h(`<div class="mcp-give"><div class="mcp-give-label">Give it to</div></div>`);
  agents.appendChild(harnessToggles(state.harnesses, chosen, { label: "Agents that get the new server" }));
  // Chosen before a tile is tapped: a tile adds its server at once.
  body.append(tabs, agents, panes);

  const taken = new Set(state.servers.map((s) => s.name));
  const submit = async (button, servers, opts) => {
    for (const { name } of servers) {
      if (!NAME.test(name)) throw new Error(`"${name}": use letters, digits, - and _ (up to 48)`);
    }
    button.disabled = true;
    try {
      await save(servers.map(({ name, server }) => ({ name, server: { ...server, harnesses: [...chosen] } })), opts);
      close();
    } finally {
      button.disabled = false;
    }
  };
  const guard = (fn) => async (e) => {
    try {
      await fn(e);
    } catch (error) {
      showError(error);
    }
  };
  const field = (label, input, hint) => {
    const el = h(`<label class="mcp-field"><span class="mcp-label"></span></label>`);
    setText(el.querySelector(".mcp-label"), label);
    el.appendChild(input);
    if (hint) {
      const p = h(`<span class="hint"></span>`);
      setText(p, hint);
      el.appendChild(p);
    }
    return el;
  };
  const input = (placeholder, value = "") => {
    const el = h(`<input class="input" autocomplete="off" autocapitalize="off" spellcheck="false">`);
    el.placeholder = placeholder;
    el.value = value;
    return el;
  };
  // Key/value rows (headers, environment) with a button for one more.
  const pairs = (keyHint, valueHint, addLabel) => {
    const wrap = h(`<div class="mcp-pairs"></div>`);
    const rows = h(`<div></div>`);
    const more = h(`<button type="button" class="btn small mcp-more-pair">${icon("plus")}<span></span></button>`);
    setText(more.querySelector("span"), addLabel);
    const addRow = () => {
      const r = h(`<div class="mcp-pair"></div>`);
      const k = input(keyHint);
      const v = input(valueHint);
      v.type = "password";
      const x = h(`<button type="button" class="icon-btn" aria-label="Remove">${icon("x")}</button>`);
      x.addEventListener("click", () => r.remove());
      r.append(k, v, x);
      rows.appendChild(r);
      k.focus();
    };
    more.addEventListener("click", addRow);
    wrap.append(rows, more);
    return {
      el: wrap,
      value: () => Object.fromEntries([...rows.children].map((r) => [...r.querySelectorAll("input")].map((i) => i.value.trim())).filter(([k]) => k)),
    };
  };

  const pane = {};
  // Popular: one click adds it; one that signs in opens its page at once.
  pane.popular = (() => {
    const grid = h(`<div class="mcp-grid"></div>`);
    for (const d of DIRECTORY) {
      const tile = h(`<button type="button" class="mcp-tile"><span class="mcp-tile-text"><span class="mcp-tile-title"></span><span class="mcp-tile-about"></span></span><span class="mcp-tile-tag"></span></button>`);
      tile.prepend(avatar(d.name));
      setText(tile.querySelector(".mcp-tile-title"), d.title);
      setText(tile.querySelector(".mcp-tile-about"), d.about);
      const tag = tile.querySelector(".mcp-tile-tag");
      if (taken.has(d.name)) {
        setText(tag, "Added");
        tile.disabled = true;
      } else {
        setText(tag, d.token ? "Token" : d.signin ? "Sign in" : "Free");
      }
      tile.addEventListener("click", guard(async () => {
        if (d.token) {
          openTokenForm(d);
          return;
        }
        await submit(tile, [{ name: d.name, server: { url: d.url } }], { signinFirst: Boolean(d.signin) });
      }));
      grid.appendChild(tile);
    }
    const openTokenForm = (d) => {
      const token = input(d.token.label);
      token.type = "password";
      const form = h(`<div class="mcp-form"></div>`);
      const head = h(`<div class="mcp-token-head"></div>`);
      head.appendChild(avatar(d.name));
      head.appendChild(h(`<div><div class="mcp-name"></div><a class="mcp-link" target="_blank" rel="noopener">Make a token</a></div>`));
      setText(head.querySelector(".mcp-name"), d.title);
      head.querySelector("a").href = d.token.link;
      const go = h(`<button type="button" class="btn block accent">Add</button>`);
      const back = h(`<button type="button" class="btn block">Back</button>`);
      go.addEventListener("click", guard(async () => {
        if (!token.value.trim()) throw new Error(`Paste the ${d.token.label.toLowerCase()}`);
        await submit(go, [{ name: d.name, server: { url: d.url, headers: { [d.token.header]: `${d.token.prefix}${token.value.trim()}` } } }]);
      }));
      back.addEventListener("click", () => pane.popular.replaceChildren(grid));
      form.append(head, field(d.token.label, token, "Rudder keeps it on your cloud machine and sends it only to this server."), go, back);
      pane.popular.replaceChildren(form);
      token.focus();
    };
    const el = h(`<div></div>`);
    el.appendChild(grid);
    return el;
  })();

  pane.url = (() => {
    const url = input("https://mcp.example.com/mcp");
    const name = input("example");
    let named = false;
    name.addEventListener("input", () => { named = true; });
    url.addEventListener("input", () => {
      if (named) return;
      try {
        const host = new URL(url.value.trim()).hostname.replace(/^(www|mcp|api)\./, "").split(".")[0];
        name.value = host.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 48);
      } catch {
        // not a URL yet
      }
    });
    const headers = pairs("Header", "Value", "Add a header");
    const go = h(`<button type="button" class="btn block accent">Add</button>`);
    go.addEventListener("click", guard(async () => {
      if (!url.value.trim()) throw new Error("Give the server's URL");
      await submit(go, [{ name: name.value.trim(), server: { url: url.value.trim(), headers: headers.value() } }]);
    }));
    const el = h(`<div class="mcp-form"></div>`);
    el.append(field("Server URL", url, "Streamable HTTP. A server that signs in shows a Sign in button once added."), field("Name", name), field("Headers", headers.el, "For a server that takes an API key instead of a sign-in."), go);
    return el;
  })();

  pane.command = (() => {
    const line = input("npx -y @modelcontextprotocol/server-filesystem /workspace");
    const name = input("filesystem");
    const env = pairs("Variable", "Value", "Add a variable");
    const go = h(`<button type="button" class="btn block accent">Add</button>`);
    go.addEventListener("click", guard(async () => {
      const words = splitCommand(line.value.trim());
      if (!words.length) throw new Error("Give the command that starts the server");
      await submit(go, [{ name: name.value.trim(), server: { command: words[0], args: words.slice(1), env: env.value() } }]);
    }));
    const el = h(`<div class="mcp-form"></div>`);
    el.append(field("Command", line, "Runs on your cloud machine and talks over stdio."), field("Name", name), field("Environment", env.el), go);
    return el;
  })();

  pane.paste = (() => {
    const text = h(`<textarea class="input mcp-json" rows="9" spellcheck="false" autocapitalize="off"></textarea>`);
    text.placeholder = '{\n  "mcpServers": {\n    "linear": { "url": "https://mcp.linear.app/mcp" }\n  }\n}';
    const name = input("Name, if the JSON is one server");
    const go = h(`<button type="button" class="btn block accent">Add</button>`);
    go.addEventListener("click", guard(async () => {
      const servers = parsePastedServers(text.value, name.value.trim());
      if (!servers.length) throw new Error("No servers in that JSON");
      await submit(go, servers);
    }));
    const el = h(`<div class="mcp-form"></div>`);
    el.append(field("Config from a README", text, "Claude, Cursor, VS Code and OpenCode formats all work."), name, go);
    return el;
  })();

  const show = (id) => {
    for (const b of tabs.children) b.setAttribute("aria-selected", String(b.dataset.tab === id));
    panes.replaceChildren(pane[id]);
  };
  for (const [id, label] of TABS) {
    const b = h(`<button type="button" role="tab"></button>`);
    b.dataset.tab = id;
    setText(b, label);
    b.addEventListener("click", () => show(id));
    tabs.appendChild(b);
  }
  show("popular");
}
