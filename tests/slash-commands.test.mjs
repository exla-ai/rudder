// The "/" lists of an agent's CLI (cloud/worker/slash-commands.mjs) and how
// the app orders them for what is typed (cloud/app/slash-rank.js). The check
// against the installed CLIs is tests/installed-clis (npm run test:clis).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CODEX_VERSION, buildClaudeCommands, buildCodexCommands, buildQueue, claudeListKey, claudeStamp, codexHasVoice, buildAntigravityCommands, ensureAntigravityTrust, parseAntigravityMenu, parseClaudeMenu, withRudderMcp,
} from "../cloud/worker/slash-commands.mjs";
import { rank } from "../cloud/app/slash-rank.js";

test("the worker image pins the Codex whose '/' commands Rudder lists", () => {
  const dockerfile = fs.readFileSync(new URL("../cloud/worker/Dockerfile", import.meta.url), "utf8");
  assert.equal(/^ARG CODEX_VERSION=(\S+)$/m.exec(dockerfile)?.[1], CODEX_VERSION);
});

test("a list the app waits on is built before warm-up lists", async () => {
  // A home that just started queues a Claude Code start per recent agent;
  // the app's request must not wait behind all of them.
  const queue = buildQueue();
  const ran = [];
  const job = (name) => () => { ran.push(name); };
  const warm = ["w1", "w2", "w3", "w4"].map((name) => queue.add(job(name), false));
  const asked = queue.add(job("asked"), true);
  warm[3].hurry();
  await Promise.all([asked.promise, ...warm.map((w) => w.promise)]);
  assert.deepEqual(ran, ["w1", "asked", "w4", "w2", "w3"]);
});

test("a branch's workspace shares its checkout's Claude list unless its own files differ", () => {
  // Claude reads project commands, skills, settings and .mcp.json from the
  // working folder up to the checkout and counts a name with the same content
  // once (measured on 2.1.330). A jj workspace below the checkout has no .git.
  // Built per folder, every new branch waited for a cold Claude Code start.
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rudder-slash-key-")));
  try {
    const write = (rel, body) => {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), body);
    };
    write("config/.claude.json", JSON.stringify({ projects: {} }));
    write("repo/.git/HEAD", "ref: refs/heads/main\n");
    write("repo/.mcp.json", JSON.stringify({ mcpServers: { docs: { command: "docs-mcp" } } }));
    write("repo/.claude/commands/ship.md", "Ship it\n");
    write("repo/.claude/skills/tidy/SKILL.md", "---\nname: tidy\n---\n");
    const branch = (name) => path.join(root, "repo/.rudder-workspaces/repo-1", name);
    fs.mkdirSync(branch("empty"), { recursive: true });
    write("repo/.rudder-workspaces/repo-1/copy/.claude/commands/ship.md", "Ship it\n");
    write("repo/.rudder-workspaces/repo-1/copy/.mcp.json", fs.readFileSync(path.join(root, "repo/.mcp.json")));
    write("repo/.rudder-workspaces/repo-1/edited/.claude/commands/ship.md", "Ship it carefully\n");
    write("repo/.rudder-workspaces/repo-1/more/.claude/commands/lint.md", "Lint\n");
    const env = { HOME: path.join(root, "home"), CLAUDE_CONFIG_DIR: path.join(root, "config") };
    const key = (cwd, extra = {}, keyEnv = env) => claudeListKey({ cwd, model: "opus", permissionMode: "bypassPermissions", ...extra }, keyEnv);
    const checkout = key(path.join(root, "repo"));
    assert.equal(key(branch("empty")), checkout, "a workspace with nothing of its own");
    assert.equal(key(branch("copy")), checkout, "a workspace holding the checkout's own files");
    assert.notEqual(key(branch("edited")), checkout, "a command the branch changed");
    assert.notEqual(key(branch("more")), checkout, "a command only the branch has");
    assert.notEqual(key(branch("empty"), { model: "haiku" }), checkout, "the menu names the model");
    assert.notEqual(key(branch("empty"), { permissionMode: "plan" }), checkout, "plan mode asks before starting .mcp.json servers");
    assert.notEqual(key(branch("empty"), {}, { ...env, CLAUDE_CONFIG_DIR: path.join(root, "other") }), checkout, "another account");
    // The account's MCP entry for the checkout counts for every folder below it.
    write("config/.claude.json", JSON.stringify({ projects: { [path.join(root, "repo")]: { disabledMcpjsonServers: ["docs"] } } }));
    const disabled = key(path.join(root, "repo"));
    assert.notEqual(disabled, checkout);
    assert.equal(key(branch("empty")), disabled);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a Claude list is rebuilt only when what its menu shows changes", () => {
  // Rebuilt every 30 minutes and on every rewrite or skill use, 36 lists on a
  // home started a 300 MB Claude Code about once a minute (perf audit §9).
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rudder-slash-stamp-")));
  try {
    const write = (rel, body) => {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), body);
    };
    const later = (rel) => {
      const at = new Date(Date.now() + 60_000);
      fs.utimesSync(path.join(root, rel), at, at);
    };
    write("bin/claude", "#!/bin/sh\n");
    write("config/.claude.json", JSON.stringify({ oauthAccount: { accountUuid: "a" }, skillUsage: {}, numStartups: 1 }));
    write("config/settings.json", "{}\n");
    write("config/commands/hello.md", "Say hello\n");
    write("config/skills/tidy/SKILL.md", "---\nname: tidy\n---\n");
    write("config/skills/synced/acct/manifest.json", "{\"skills\":[]}\n");
    const env = { HOME: path.join(root, "home"), CLAUDE_CONFIG_DIR: path.join(root, "config") };
    const stamp = () => claudeStamp({ bin: path.join(root, "bin/claude"), env });
    const first = stamp();

    // Rewritten unchanged, used, counted, or a marketplace refreshed (every
    // Claude Code start, a list build's own too): the same rows.
    for (const rel of ["config/settings.json", "config/commands/hello.md", "config/skills/tidy/SKILL.md", "config/skills/synced/acct/manifest.json"]) later(rel);
    write("config/.claude.json", JSON.stringify({ oauthAccount: { accountUuid: "a" }, skillUsage: { tidy: { usageCount: 3, lastUsedAt: Date.now() } }, numStartups: 9 }));
    write("config/plugins/known_marketplaces.json", JSON.stringify({ m: { source: { source: "github" }, lastUpdated: new Date().toISOString() } }));
    assert.equal(stamp(), first);

    const changes = [
      () => write("config/settings.json", "{\"enabledPlugins\":{\"x@y\":true}}\n"),
      () => write("config/commands/hello.md", "Say hello warmly\n"),
      () => write("config/skills/lint/SKILL.md", "---\nname: lint\n---\n"),
      () => write("config/skills/synced/acct/manifest.json", "{\"skills\":[\"standup\"]}\n"),
      () => write("config/plugins/installed_plugins.json", "{}\n"),
      () => write("config/.claude.json", JSON.stringify({ oauthAccount: { accountUuid: "b" } })),
    ];
    let previous = first;
    for (const change of changes) {
      change();
      const next = stamp();
      assert.notEqual(next, previous, change.toString());
      previous = next;
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Claude Code's popup is read off its screen", () => {
  // The prompt arrow is followed by a no-break space; rows are indented two
  // columns, the selected one marked; a long description wraps under itself.
  const below = [
    "╭────╮",
    "❯ /",
    "────",
    "  ❯ /code-review                       Review the current diff",
    "    /add-dir                           Add a working directory",
    "    /docs                              Read this before any search, file read or plan,",
    "                                       even with files attached. (claude.ai sync)",
    "    /claude.ai Notion:make-page (MCP)  Turn the current work into a page",
    "    /tidy",
    "",
  ].join("\n");
  assert.deepEqual(parseClaudeMenu(below), [
    { display: "code-review", description: "Review the current diff" },
    { display: "add-dir", description: "Add a working directory" },
    { display: "docs", description: "Read this before any search, file read or plan, even with files attached. (claude.ai sync)" },
    { display: "claude.ai Notion:make-page (MCP)", description: "Turn the current work into a page" },
    { display: "tidy", description: "" },
  ]);
  // With no room below, the popup is drawn above the prompt.
  const above = ["    /plan     Plan first", "", "  ❯ /add-dir   Add a working directory", "    /clear    Clear the conversation", "────", "❯ /", "  ? for shortcuts"].join("\n");
  assert.deepEqual(parseClaudeMenu(above).map((r) => r.display), ["add-dir", "clear"], "the popup is the longest block of rows");
  assert.equal(parseClaudeMenu("❯ hello\n"), null, "no menu until / is typed");
  assert.throws(() => parseClaudeMenu(`❯ /\n  ❯ /add-dir   Add\n    ↓ 117 more\n`), /did not fit/);
});

test("Antigravity's commands are read off the commands tab of its /help", () => {
  // agy 1.5.18, read in a terminal.
  const screen = [
    "──────────────────────────────",
    ">",
    "──────────────────────────────",
    "",
    "Antigravity CLI   general    commands    shortcuts   (←/→ or tab to cycle)",
    "",
    "Available Commands",
    "",
    "> /add-dir                        Add a directory to the workspace",
    "  /codesearch (cs, search)        Search code in the workspace (usage: /codesearch <query>)",
    "  /config (settings)              Open settings panel",
    "  /model                          Set a model, or run a single prompt on another model",
    "  /swarm                          (Preview & Quota Heavy) Run a swarm: several agents working in parallel on one task",
    "",
    "Keyboard: ↑/↓ Navigate  ←/→ Switch View  esc Close",
  ].join("\n");
  const commands = buildAntigravityCommands(parseAntigravityMenu(screen));
  assert.deepEqual(commands.map((c) => [c.name, c.aliases, c.opens, c.args]), [
    ["add-dir", [], null, "required"],
    ["codesearch", ["cs", "search"], null, "required"],
    ["config", ["settings"], "terminal", null],
    ["model", [], "model", null],
    ["swarm", [], null, "required"],
  ]);
  assert.equal(commands[4].description, "(Preview & Quota Heavy) Run a swarm: several agents working in parallel on one task");
  // The general tab, or the "/" popup, is not the list.
  assert.equal(parseAntigravityMenu("> /\n> /add-dir  Add a directory to the workspace\n   ↓ 46 more"), null);
  assert.throws(() => parseAntigravityMenu("Available Commands\n> /add-dir  Add a directory\n   ↓ 46 more"), /did not fit/);
  // An alias finds its row, as in agy's own popup.
  assert.deepEqual(rank(commands, "settings", "antigravity").map(({ command, alias }) => [command.name, alias]), [["config", "settings"]]);
});

test("Claude rows get the inserted name, argument rule and what they open", () => {
  const binary = new Map([
    ["resume", [{ type: "local-jsx", argumentHint: "[session ID]", aliases: ["continue"] }]],
    ["model", [{ type: "local-jsx", argumentHint: "[model]", aliases: [] }]],
    ["rename", [{ type: "local-jsx", argumentHint: "[name]", aliases: [] }]],
    ["goal", [{ type: "local-jsx", argumentHint: "[<condition> | clear]", aliases: [] }]],
    ["compact", [{ type: "local", headless: true, argumentHint: "<instructions>", aliases: [] }]],
    ["context", [{ type: "local-jsx", aliases: [] }, { type: "local", headless: true, aliases: [] }]],
  ]);
  const headless = [
    { name: "compact", builtin: true, aliases: [] },
    { name: "context", builtin: false, argumentHint: "", aliases: [] },
    { name: "greet", builtin: false, argumentHint: "<who>", aliases: [] },
  ];
  const menu = [
    { display: "resume", description: "Resume a previous session" },
    { display: "model", description: "Switch model (currently Opus)" },
    { display: "rename", description: "Rename the current conversation" },
    { display: "goal", description: "Set a goal Claude checks before stopping" },
    { display: "compact", description: "Free up context" },
    { display: "context", description: "My own context command (project)" },
    { display: "greet", description: "Greet (project) (arguments: who, when)" },
    { display: "my server:sum up (MCP)", description: "Summarize" },
  ];
  const byName = new Map(buildClaudeCommands({ menu, headless, binary }).map((c) => [c.name, c]));
  assert.deepEqual(byName.get("resume"), { name: "resume", description: "Resume a previous session", hint: "[session ID]", args: null, opens: "terminal", when: "always", aliases: ["continue"] });
  assert.equal(byName.get("model").opens, "model");
  // Given its argument a command applies it and prints a line; only bare does it open UI.
  assert.deepEqual([byName.get("rename").opens, byName.get("rename").when], ["terminal", undefined]);
  // The chat's goal chip shows the goal: never the terminal.
  assert.equal(byName.get("goal").opens, null);
  assert.equal(byName.get("compact").opens, null);
  assert.equal(byName.get("context").opens, null, "a project command that shares a built-in's name is the project's");
  assert.deepEqual([byName.get("greet").args, byName.get("greet").hint], ["required", "<who>"]);
  assert.deepEqual(byName.get("mcp__my_server__sum_up"), { name: "mcp__my_server__sum_up", label: "my server:sum up (MCP)", description: "Summarize", hint: null, args: null, opens: null, aliases: [] });
});

test("Codex gates /daybreak on the sign-in and /voice on the install", () => {
  const base = { version: CODEX_VERSION, models: [], model: null, platform: "linux", chatgpt: false, apiKey: true, voice: false };
  const names = (state) => buildCodexCommands({ ...base, ...state }).map((c) => c.name);
  const daybreak = { cli_daybreak: true };
  assert.equal(names({ features: daybreak }).includes("daybreak"), false, "an API key needs the access-program feature too");
  assert.equal(names({ features: { ...daybreak, api_key_cyber_access_programs: true } }).includes("daybreak"), true);
  assert.equal(names({ features: daybreak, apiKey: false, chatgpt: true }).includes("daybreak"), true);
  const daybreakRow = (models, model) => buildCodexCommands({ ...base, features: daybreak, apiKey: false, chatgpt: true, models, model }).find((c) => c.name === "daybreak");
  const access = (slug, cyber) => ({ slug, available_access_programs: { cyber } });
  assert.equal(daybreakRow([access("cyber-only", ["daybreak_blue"]), access("open", ["standard"])], "cyber-only").description, "Daybreak is required for this model");
  assert.equal(daybreakRow([access("both", ["standard", "daybreak_blue"])], "both").description, "Enable broader access for cybersecurity work");
  assert.deepEqual(["pets", "dot"].map((name) => names({ features: {} }).includes(name)), [false, false]);
  assert.deepEqual(["pets", "dot"].map((name) => names({ features: { pets: true, tui_dots: true } }).includes(name)), [true, true]);
  assert.equal(names({ features: {} }).includes("voice"), false);
  assert.equal(names({ features: {}, voice: true }).includes("voice"), true);

  const pkg = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-codex-pkg-"));
  try {
    fs.mkdirSync(path.join(pkg, "codex-resources/voice/bin"), { recursive: true });
    fs.writeFileSync(path.join(pkg, "codex-resources/voice/bin/codex-voice-host"), "");
    assert.equal(codexHasVoice(pkg, "linux"), false, "the helper alone is not the runtime");
    fs.mkdirSync(path.join(pkg, "codex-resources/voice/lib"));
    fs.writeFileSync(path.join(pkg, "codex-resources/voice/lib/libgstreamer-1.0.so.0"), "");
    assert.equal(codexHasVoice(pkg, "linux"), true);
  } finally {
    fs.rmSync(pkg, { recursive: true, force: true });
  }
});

test("Codex /fast runs immediately without opening the terminal", () => {
  const model = "test-model";
  const models = [{ slug: model, service_tiers: [{ id: "priority", name: "Fast", description: "Quicker answers" }] }];
  const commands = buildCodexCommands({ version: CODEX_VERSION, features: { fast_mode: true }, model, models });
  const fast = commands.find((command) => command.name === "fast");
  assert.equal(fast.opens, null);
  assert.equal(fast.immediate, true);
});

test("typed text orders Claude rows as Claude does and Codex rows as Codex does", () => {
  const c = (name, description, extra = {}) => ({ name, description, aliases: [], ...extra });
  const claude = [
    c("code-review", "Review the diff", { aliases: ["review"] }),
    c("compact", "Free up context"),
    c("context", "Show what fills the context"),
    c("copy", "Copy the last reply"),
    c("resume", "Resume a session", { aliases: ["continue"] }),
    c("security-review", "Review for security"),
    c("usage", "Show plan usage", { aliases: ["cost", "stats"] }),
    c("status", "Show status"),
    c("mcp__srv__standup", "Write my standup", { label: "srv:standup (MCP)" }),
  ];
  const show = (rows) => rows.map(({ command, alias }) => (alias ? `${command.name} (${alias})` : command.name));
  assert.deepEqual(show(rank(claude, "co", "claude")).slice(0, 4), ["copy", "compact", "context", "code-review"], "prefix matches, shortest first");
  assert.deepEqual(show(rank(claude, "rev", "claude")).slice(0, 2), ["code-review (review)", "security-review"], "an alias match shows the alias");
  assert.deepEqual(show(rank(claude, "stat", "claude")).slice(0, 2), ["status", "usage (stats)"], "a name prefix before an alias prefix");
  assert.deepEqual(show(rank(claude, "cont", "claude")).slice(0, 2), ["context", "resume (continue)"]);
  assert.equal(show(rank(claude, "stand", "claude"))[0], "mcp__srv__standup", "an MCP prompt is found by what its row shows");
  assert.equal(rank(claude, "", "claude").length, claude.length);

  const codex = [c("model", "choose model"), c("review", "review changes"), c("btw", "ask aside", { alias: true }), c("resume", "resume a chat")];
  assert.deepEqual(show(rank(codex, "", "codex")), ["model", "review", "resume"], "alias rows wait for typed text");
  assert.deepEqual(show(rank(codex, "re", "codex")), ["review", "resume"], "Codex keeps its own order and only prefixes");
  assert.deepEqual(show(rank(codex, "b", "codex")), ["btw"]);
});

test("/btw opens the btw side panel across all 4 harnesses, /compact gets [instructions] hint, and Antigravity trusts cwd", () => {
  const expectedBtw = {
    name: "btw",
    description: "Ask a quick side question in a side panel without interrupting the agent",
    hint: "[question]",
    args: null,
    opens: "btw",
    aliases: [],
  };

  // Claude override + /compact default hint when missing.
  const claude = buildClaudeCommands({
    menu: [
      { display: "btw", description: "Ask a quick side question" },
      { display: "compact", description: "Compact context" },
    ],
    headless: [],
    binary: new Map([["btw", [{ type: "local-jsx", argumentHint: "<question>", aliases: [] }]]]),
  });
  assert.deepEqual(claude[0], expectedBtw);
  assert.equal(claude[1].hint, "[instructions]");

  // Antigravity override + /compact default hint.
  const agy = buildAntigravityCommands([
    { name: "btw", aliases: [], description: "Side question" },
    { name: "compact", aliases: [], description: "Summarize context" },
  ]);
  assert.deepEqual(agy[0], expectedBtw);
  assert.equal(agy[1].hint, "[instructions]");

  // withRudderMcp injects /btw when absent (e.g. OpenCode) and keeps sorted order for OpenCode.
  const opencode = withRudderMcp({
    backend: "opencode",
    commands: [
      { name: "agents", description: "Switch agent", aliases: [], opens: "terminal", hint: null, args: null },
      { name: "compact", description: "Compact session", aliases: ["summarize"], opens: null, hint: null, args: null },
    ],
  });
  assert.deepEqual(opencode.commands.map((c) => c.name), ["agents", "btw", "compact"]);
  assert.deepEqual(opencode.commands[1], expectedBtw);
  assert.equal(opencode.commands[2].hint, "[instructions]");

  // ensureAntigravityTrust creates and merges ~/.gemini/antigravity-cli/settings.json atomically.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-agy-trust-"));
  try {
    const home = path.join(root, "home");
    const ws1 = path.join(root, "ws1");
    const ws2 = path.join(root, "ws2");
    fs.mkdirSync(ws1, { recursive: true });
    fs.mkdirSync(ws2, { recursive: true });
    const settingsFile = path.join(home, ".gemini", "antigravity-cli", "settings.json");
    assert.equal(ensureAntigravityTrust(ws1, { HOME: home }), true);
    assert.equal(ensureAntigravityTrust(ws1, { HOME: home }), false, "already trusted");
    const first = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
    assert.ok(first.trustedWorkspaces.includes(path.resolve(ws1)));

    fs.writeFileSync(settingsFile, JSON.stringify({ theme: "dark", trustedWorkspaces: first.trustedWorkspaces }));
    assert.equal(ensureAntigravityTrust(ws2, { HOME: home }), true);
    const merged = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
    assert.equal(merged.theme, "dark");
    assert.ok(merged.trustedWorkspaces.includes(path.resolve(ws1)));
    assert.ok(merged.trustedWorkspaces.includes(path.resolve(ws2)));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
