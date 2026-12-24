// Builds the "/" lists with the claude, codex and tmux installed on this
// machine, from synthetic config folders. Neither holds a login and nothing is
// sent, so no model is called. It checks those CLIs, not Rudder's code, so it
// is not part of `npm test`: run `npm run test:clis` when a CLI pin changes.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CODEX_VERSIONS, buildClaudeCommands, buildCodexCommands, claudeInitialize, codexHasVoice, codexPackageDir, readClaudeBinaryCommands, readClaudeMenu, readCodexState,
} from "../../cloud/worker/slash-commands.mjs";

function onPath(name) {
  for (const dir of String(process.env.PATH).split(path.delimiter)) {
    const file = path.join(dir, name);
    if (fs.existsSync(file)) return file;
  }
  throw new Error(`${name} must be installed for this test`);
}

// Not a real key: it only lets Claude Code start without a login screen.
const FAKE_KEY = "sk-ant-api03-rudder-slash-test-000000000000000000000000";

// A stdio MCP server with two prompts.
const MCP_SERVER = `import readline from "node:readline";
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.id === undefined) return;
  if (m.method === "initialize") return send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { prompts: {} }, serverInfo: { name: "testmcp", version: "1.0.0" } } });
  if (m.method === "prompts/list") return send({ jsonrpc: "2.0", id: m.id, result: { prompts: [
    { name: "summarize", description: "Summarize a file", arguments: [{ name: "path", required: true }] },
    { name: "standup", description: "Write my standup" },
  ] } });
  send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "unknown method" } });
});
`;

function writeFixture(root) {
  const write = (rel, body) => {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof body === "string" ? body : JSON.stringify(body, null, 2));
  };
  const claude = "home/.claude";
  const project = path.join(root, "project");
  write(`${claude}/.claude.json`, {
    hasCompletedOnboarding: true,
    customApiKeyResponses: { approved: [FAKE_KEY.slice(-20)], rejected: [] },
    projects: { [project]: { hasTrustDialogAccepted: true } },
  });
  write(`${claude}/commands/hello.md`, "---\ndescription: Say hello to someone\nargument-hint: <name>\n---\nSay hello to $ARGUMENTS\n");
  write(`${claude}/commands/ops/deploy.md`, "---\ndescription: Deploy the service\n---\nDeploy it\n");
  write(`${claude}/skills/tidy/SKILL.md`, "---\nname: tidy\ndescription: Tidy the working tree\n---\nTidy up.\n");
  write(`${claude}/skills/model-only/SKILL.md`, "---\nname: model-only\ndescription: Only the model uses this\nuser-invocable: false\n---\nx\n");
  // An installed, enabled plugin from a local marketplace.
  const market = path.join(root, "market");
  const installed = path.join(root, claude, "plugins/cache/testmkt/greeter/1.0.0");
  write("market/.claude-plugin/marketplace.json", { name: "testmkt", owner: { name: "Test" }, plugins: [{ name: "greeter", source: "./greeter" }] });
  for (const dir of [path.join(market, "greeter"), installed]) {
    write(path.relative(root, path.join(dir, ".claude-plugin/plugin.json")), { name: "greeter", version: "1.0.0", description: "Greets people" });
    write(path.relative(root, path.join(dir, "commands/greet.md")), "---\ndescription: Greet the team\nargument-hint: '[team]'\n---\nGreet\n");
  }
  const now = new Date().toISOString();
  write(`${claude}/plugins/known_marketplaces.json`, { testmkt: { source: { source: "directory", path: market }, installLocation: market, lastUpdated: now } });
  write(`${claude}/plugins/installed_plugins.json`, { version: 2, plugins: { "greeter@testmkt": [{ scope: "user", installPath: installed, version: "1.0.0", installedAt: now, lastUpdated: now }] } });
  // Accepted once per account, as on a home whose agents run in this mode.
  write(`${claude}/settings.json`, { enabledPlugins: { "greeter@testmkt": true }, skipDangerousModePermissionPrompt: true });
  write("project/.claude/commands/ship.md", "---\ndescription: Ship this project\n---\nShip\n");
  write("project/.claude/commands/greet-args.md", "---\ndescription: Greet with named arguments\narguments: [who, when]\n---\nGreet $who at $when\n");
  write("mcp-server.mjs", MCP_SERVER);
  // Never approved for this folder, like a branch workspace below a checkout
  // with .mcp.json: the agent's bypassPermissions mode starts it unasked.
  write("project/.mcp.json", { mcpServers: { testmcp: { command: process.execPath, args: [path.join(root, "mcp-server.mjs")] } } });
  // Codex: a catalog whose model has a Fast tier, and a custom prompt that
  // Codex's "/" popup does not list.
  write("home/.codex/config.toml", 'model = "test-model"\n');
  write("home/.codex/models_cache.json", { models: [{ slug: "test-model", service_tiers: [{ id: "priority", name: "Fast", description: "Quicker answers" }], available_access_programs: { cyber: ["standard"] } }] });
  write("home/.codex/prompts/standup.md", "---\ndescription: Write my standup\n---\nWrite it\n");
}

test("Claude and Codex '/' lists from the installed CLIs", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rudder-slash-")));
  try {
    writeFixture(root);
    const env = {
      PATH: process.env.PATH,
      HOME: path.join(root, "home"),
      CLAUDE_CONFIG_DIR: path.join(root, "home/.claude"),
      CODEX_HOME: path.join(root, "home/.codex"),
      ANTHROPIC_API_KEY: FAKE_KEY,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    };
    const cwd = path.join(root, "project");

    const claudeBin = onPath("claude");
    onPath("tmux");
    const started = Date.now();
    let first = null;
    const [menu, answer, binary] = await Promise.all([
      readClaudeMenu({ bin: claudeBin, cwd, env, permissionMode: "bypassPermissions", onFirst: async (rows) => { first = { rows, at: Date.now() - started }; } }),
      claudeInitialize({ bin: claudeBin, cwd, env }),
      readClaudeBinaryCommands(fs.realpathSync(claudeBin)),
    ]);
    // The app is served the popup's first reading while MCP servers' prompts
    // may still be joining it; the list itself waits for them to settle.
    assert.ok(first, "the popup's first reading is handed over");
    assert.ok(first.at + 1500 < Date.now() - started, `the first reading (${first.at} ms) comes well before the settled list`);
    const settledRows = new Set(menu.map((r) => r.display));
    assert.ok(first.rows.some((r) => r.display === "compact"), "the first reading has the built-ins");
    assert.deepEqual(first.rows.filter((r) => !settledRows.has(r.display)), [], "no row of the first reading leaves the menu");
    const commands = buildClaudeCommands({ menu, headless: answer.commands, binary });
    const names = commands.map((c) => c.name);
    const byName = new Map(commands.map((c) => [c.name, c]));
    assert.deepEqual(byName.get("hello"), { name: "hello", description: "Say hello to someone (user)", hint: "<name>", args: null, opens: null, aliases: [] });
    assert.equal(byName.get("ops:deploy")?.description, "Deploy the service (user)", "a subfolder namespaces the command");
    assert.equal(byName.get("tidy")?.description, "Tidy the working tree (user)");
    assert.equal(byName.has("model-only"), false, "a skill that is not user-invocable stays out");
    assert.equal(byName.get("greeter:greet")?.hint, "[team]");
    assert.deepEqual(byName.get("greet-args"), {
      name: "greet-args", description: "Greet with named arguments (project) (arguments: who, when)", hint: "[who] [when]", args: "required", opens: null, aliases: [],
    });
    assert.deepEqual(byName.get("mcp__testmcp__summarize"), {
      name: "mcp__testmcp__summarize", label: "testmcp:summarize (MCP)", description: "Summarize a file (arguments: path)", hint: "[path]", args: "required", opens: null, aliases: [],
    });
    // Claude's order: built-ins, then user, then project, then plugins, MCP
    // prompts and bundled skills, each A to Z.
    const at = (name) => {
      assert.ok(names.includes(name), `/${name} is listed`);
      return names.indexOf(name);
    };
    const order = ["resume", "hello", "ops:deploy", "tidy", "greet-args", "ship", "greeter:greet", "mcp__testmcp__standup", "mcp__testmcp__summarize"];
    assert.deepEqual([...order].sort((a, b) => at(a) - at(b)), order);
    assert.equal(byName.get("resume").opens, "terminal");
    assert.ok(byName.get("resume").aliases.includes("continue"));
    assert.equal(byName.get("model").opens, "model");
    assert.equal(byName.get("compact").opens, null);

    const state = await readCodexState({ bin: onPath("codex"), cwd, env, plugins: true });
    assert.ok(CODEX_VERSIONS.includes(state.version), `CODEX_BUILTINS is checked against Codex ${CODEX_VERSIONS.join(", ")}, not ${state.version}`);
    assert.equal(state.chatgpt, false);
    assert.equal(state.voice, codexHasVoice(codexPackageDir(onPath("codex"))));
    const models = JSON.parse(fs.readFileSync(path.join(env.CODEX_HOME, "models_cache.json"), "utf8")).models;
    const codex = buildCodexCommands({ ...state, models, model: "test-model", platform: "linux" });
    const codexNames = codex.map((c) => c.name);
    assert.deepEqual(codexNames.slice(0, 4), ["model", "fast", "presets", "ide"], "popup order, the model's tiers right after /model");
    assert.equal(codex[0].opens, "model");
    assert.equal(codex[1].description, "Quicker answers");
    assert.ok(codexNames.includes("plugins") && codexNames.includes("goal"), "Rudder starts Codex with plugins and goals on");
    assert.equal(codexNames.includes("voice"), state.voice);
    for (const absent of ["usage", "apps", "debug-config", "app", "prompts:standup", "standup"]) {
      assert.equal(codexNames.includes(absent), false, `/${absent} is not in this popup`);
    }
    assert.deepEqual(codex.find((c) => c.name === "btw"), {
      name: "btw",
      description: "Ask a quick side question in a side panel without interrupting the agent",
      hint: "[question]",
      args: null,
      opens: "btw",
      aliases: [],
    });
    assert.equal(codex.find((c) => c.name === "compact")?.hint, "[instructions]");
    assert.throws(() => buildCodexCommands({ ...state, version: "0.0.1", models, model: "test-model" }), /this machine has Codex 0\.0\.1\. Install /);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
