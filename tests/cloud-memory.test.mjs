import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  checkGitFreshness,
  claudeProjectSlug,
  createMemoryService,
  createMemoryTools,
  currentCommit,
  extractCodeAnchors,
  formatMemoryList,
  formatProfile,
  formatSearchResults,
  MEMORY_SERVER,
  namespaceFor,
  normalizeMemoryText,
  parseMarkdownEntries,
  readRepoCommit,
  sanitizeNamespace,
  serializeMarkdownEntries,
  startMemoryBroker,
  titleMatchesOutcome,
} from "../cloud/worker/memory.mjs";

import { createContextAccess } from "../cloud/worker/context-decisions.mjs";
import { createMcpHub } from "../cloud/worker/mcp-hub.mjs";
import { memoryEvalSummary } from "../scripts/self-rsi-memory-eval.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MEMORY_MCP_SCRIPT = path.resolve(__dirname, "../cloud/worker/memory-mcp.mjs");

function initTempGitRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@rudder.local"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Rudder Test"], { cwd: dir });
}

function commitFile(dir, relPath, content, message) {
  const full = path.join(dir, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
  execFileSync("git", ["add", relPath], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", message], { cwd: dir });
  return readRepoCommit(dir);
}

test("helpers sanitize namespaces, extract code anchors, detect title drift, and round-trip Markdown", () => {
  assert.equal(sanitizeNamespace("Exla-AI / Rudder!"), "exla-ai_rudder");
  assert.equal(namespaceFor("global", "rudder"), "global");
  assert.equal(namespaceFor("project", "exla-ai/rudder"), "project_exla-ai_rudder");
  assert.equal(namespaceFor("project", ""), "global");

  assert.equal(
    normalizeMemoryText("[exla-ai-rudder] Never use em dashes!"),
    normalizeMemoryText("Never use em dashes"),
  );
  assert.equal(titleMatchesOutcome("Fix Gemini usage-limit bugs in Rudder", "Both Gmail accounts are connected"), false);
  assert.equal(titleMatchesOutcome("Fix deploy health check", "Shipped deploy and verified health ok"), true);
  assert.equal(titleMatchesOutcome("general", "Anything about general topics"), false);

  const anchors = extractCodeAnchors("Bug in cloud/worker/flow-runner.mjs:299 and cloud/app/render.js");
  assert.deepEqual(anchors, ["cloud/worker/flow-runner.mjs", "cloud/app/render.js"]);

  const md = serializeMarkdownEntries("Global Preferences", [{
    id: "mem_abc123",
    content: "Never use em dashes in product copy.",
    updatedAt: "2026-12-09T00:00:00.000Z",
    commitSha: "4f93a0d9",
    anchors: ["cloud/worker/memory.mjs"],
    tags: ["style", "copy"],
    agentId: "run-1",
  }]);
  const parsed = parseMarkdownEntries(md, { scope: "global", project: "", kind: "preference", filePath: "preferences.md" });
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].id, "mem_abc123");
  assert.equal(parsed[0].commitSha, "4f93a0d9");
  assert.deepEqual(parsed[0].anchors, ["cloud/worker/memory.mjs"]);
  assert.deepEqual(parsed[0].tags, ["style", "copy"]);
  assert.equal(parsed[0].content, "Never use em dashes in product copy.");
});

test("native memory persists Markdown + SQLite FTS5, checks Git-anchor staleness, and filters helpers/drifted titles", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-native-mem-"));
  const dataDir = path.join(tmp, "memory");
  const repoDir = path.join(tmp, "repo");
  try {
    initTempGitRepo(repoDir);
    const c1 = commitFile(repoDir, "cloud/worker/flow-runner.mjs", "export function run() { usageFallback.set(); }\n", "initial");
    commitFile(repoDir, "cloud/worker/memory.mjs", "export const v = 1;\n", "add memory");

    const memory = createMemoryService({
      dataDir,
      repoDirForProject: (name) => (name === "exla-ai/rudder" || name === "exla-ai_rudder" ? repoDir : null),
      syncDebounceMs: 10,
    });
    const st = await memory.start();
    assert.equal(st.state, "ready");
    assert.equal(st.engine, "native-git-fts5");

    // 1. Save curated global preference + project landmine anchored to flow-runner.mjs.
    const pref = await memory.save({
      content: "Never ask repeatedly before shipping; commit, push, and deploy directly.",
      scope: "global",
      kind: "preference",
      tags: ["shipping"],
    });
    assert.equal(pref.namespace, "global");
    assert.ok(fs.existsSync(path.join(dataDir, "global", "preferences.md")));

    const landmine = await memory.save({
      content: "applyNodeFallback in cloud/worker/flow-runner.mjs used to call usageFallback.set instead of usageFallback.save.",
      scope: "project",
      project: "exla-ai/rudder",
      kind: "landmine",
      metadata: { commit: c1 },
    });
    assert.deepEqual(landmine.anchors, ["cloud/worker/flow-runner.mjs"]);
    assert.equal(landmine.commitSha, c1);
    assert.ok(fs.existsSync(path.join(dataDir, "projects", "exla-ai_rudder", "landmines.md")));

    // Before flow-runner.mjs changes, the anchor is verified against HEAD.
    assert.equal(checkGitFreshness(repoDir, c1, ["cloud/worker/flow-runner.mjs"]).status, "verified");

    // 2. Modify cloud/worker/flow-runner.mjs in a newer commit -> Git freshness automatically flips to STALE!
    const c2 = commitFile(repoDir, "cloud/worker/flow-runner.mjs", "export function run() { usageFallback.save(); }\n", "fix usageFallback");
    assert.notEqual(c2, c1);
    const freshness = checkGitFreshness(repoDir, c1, ["cloud/worker/flow-runner.mjs"]);
    assert.equal(freshness.status, "stale");
    assert.deepEqual(freshness.changed, ["cloud/worker/flow-runner.mjs"]);

    // Save a fresh verified decision at c2.
    await memory.save({
      content: "cloud/worker/flow-runner.mjs now calls usageFallback.save cleanly on fallback.",
      scope: "project",
      project: "exla-ai/rudder",
      kind: "decision",
    });

    const found = await memory.search({ query: "usageFallback flow-runner.mjs", scope: "all", project: "exla-ai/rudder" });
    assert.equal(found.results.length, 2);
    // Verified memory at HEAD must outrank stale memory!
    assert.equal(found.results[0].freshness.status, "verified");
    assert.equal(found.results[1].freshness.status, "stale");
    const formatted = formatSearchResults(found.namespaces, found.results);
    assert.match(formatted, /verified/);
    assert.match(formatted, /STALE: cloud\/worker\/flow-runner\.mjs changed/);

    // 3. Episodic auto-sync: skips helper subagents (parentRunId), omits drifted title & raw slug, never leaks into global or other projects.
    memory.observeProjects([
      {
        workspaceId: "ws-1",
        name: "exla-ai/rudder",
        path: repoDir,
        dashboard: "running",
        agents: [
          {
            id: "agent-release",
            title: "Ship 5.1.35 bytecode slash commands",
            status: "done",
            backend: "antigravity",
            model: "gemini-4",
            summary: "Shipped Rudder 5.1.35 with Claude Code 2.1.339 bytecode slash-command fix and verified health ok.",
          },
          {
            id: "look-how-gemini-models-asbgd",
            title: "Fix Gemini usage-limit bugs in Rudder",
            status: "review",
            backend: "claude",
            summary: "Verified both Gmail MCP accounts (gmail-1 and gmail-2) return valid profiles and messages.",
          },
          {
            id: "helper-review-1",
            parentRunId: "agent-release",
            title: "Review PR",
            status: "review",
            backend: "claude",
            summary: "Not ready to ship: applyNodeFallback calls usageFallback.set instead of save.",
          },
        ],
      },
      {
        workspaceId: "ws-smol",
        name: "smol",
        path: repoDir,
        dashboard: "running",
        agents: [
          {
            id: "rtl-bench-1",
            title: "RTL eval",
            status: "review",
            backend: "codex",
            summary: "Repaired vec_decoder.sv opcode[3:0] masking across 16 Verilog RTL files.",
          },
        ],
      },
    ]);
    await new Promise((r) => setTimeout(r, 30));
    await memory.flushObserved();

    // Searching exla-ai/rudder for Claude bytecode finds the exact run and NEVER leaks smol Verilog runs.
    const q2 = await memory.search({ query: "Claude Code 2.1.339 bytecode slash commands", scope: "all", project: "exla-ai/rudder" });
    assert.equal(q2.results.length, 1);
    assert.equal(q2.results[0].agentId, "agent-release");

    // Searching exla-ai/rudder for Gemini usage limit bugs never matches the drifted Gmail chat,
    // and only surfaces the genuine usageFallback curated decisions (never helper pre-fix review notes).
    const q3 = await memory.search({ query: "Gemini usage limit fallback bugs", scope: "all", project: "exla-ai/rudder" });
    assert.ok(q3.results.every((r) => r.agentId !== "look-how-gemini-models-asbgd"));
    assert.ok(q3.results.every((r) => r.agentId !== "helper-review-1"));
    const qNone = await memory.search({ query: "Kubernetes ingress TLS cert rotation", scope: "all", project: "exla-ai/rudder" });
    assert.equal(qNone.results.length, 0);

    // Searching for Gmail accounts finds the clean Gmail outcome!
    const q4 = await memory.search({ query: "Gmail MCP accounts valid profiles", scope: "all", project: "exla-ai/rudder" });
    assert.equal(q4.results.length, 1);
    assert.equal(q4.results[0].agentId, "look-how-gemini-models-asbgd");

    // Profile pairs curated global + project digest with optional focus query.
    const prof = await memory.profile({ scope: "all", project: "exla-ai/rudder", query: "bytecode" });
    const profText = formatProfile(prof);
    assert.match(profText, /Global \(1\):/);
    assert.match(profText, /Project \(2\):/);
    assert.match(profText, /Matching memories:/);

    const unscoped = await memory.search({ query: "fallback deploy", scope: "all" });
    assert.deepEqual(unscoped.results.map(({ id }) => id), [pref.id]);
    const projectOnly = await memory.profile({ scope: "project", project: "exla-ai/rudder", query: "deploy fallback" });
    assert.ok(projectOnly.matches.results.length > 0);
    assert.ok(projectOnly.matches.results.every(({ project }) => project === "exla-ai_rudder"));

    // List and forget cleanly remove from both SQLite and Markdown on disk.
    const listed = await memory.list({ scope: "global", tier: "curated" });
    assert.equal(listed.items.length, 1);
    assert.match(formatMemoryList(listed), /mem_/);

    const del = await memory.forget({ id: pref.id });
    assert.equal(del.deleted, 1);
    assert.equal(fs.existsSync(path.join(dataDir, "global", "preferences.md")), false);

    // Reopening from disk preserves curated Markdown memories cleanly.
    memory.stop();
    const memory2 = createMemoryService({ dataDir, repoDirForProject: () => repoDir });
    await memory2.start();
    const afterReopen = await memory2.list({ scope: "project", project: "exla-ai/rudder", tier: "curated" });
    assert.equal(afterReopen.items.length, 2);
    memory2.stop();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("memory-mcp.mjs stdio proxy exposes native Git-grounded memory + read-only sibling agent tools", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-mem-mcp-"));
  const socketPath = path.join(tmp, "memory.sock");
  let broker = null;
  let child = null;
  try {
    const memory = createMemoryService({ dataDir: path.join(tmp, "mem") });
    await memory.start();
    await memory.save({ content: "Use gh auth git-credential for git push on this machine.", scope: "global", kind: "environment" });

    const coordinatorCalls = [];
    const coordinatorTools = {
      async call(name, args) {
        coordinatorCalls.push({ name, args });
        return `${name}: 1 sibling agent running`;
      },
    };
    const hub = createMcpHub({ home: tmp, stateDir: tmp, baseEnv: { PATH: "" } });
    await hub.handle({ op: "save", name: "docs", server: { url: "https://mcp.context7.com/mcp", harnesses: ["codex"] } });
    await hub.handle({ op: "save", name: "local", server: { command: "private-binary", harnesses: ["claude"] } });
    fs.mkdirSync(path.join(tmp, "mac"));
    fs.writeFileSync(path.join(tmp, "mac", "signing.swift"), "");
    await memory.save({
      content: "Signing uses the keychain. Local-only note.", scope: "project", project: "exla-ai/rudder",
      kind: "landmine", anchors: ["mac/signing.swift"], tags: ["signing"],
    });
    const runs = [
      { id: "run-42", backend: "codex" },
      ...[1, 2, 3].map((day) => ({
        id: "check-" + day, taskSummary: "Daily signing review", task: "local-only task",
        updatedAt: "2026-12-0" + day + "T12:00:00Z", status: "completed",
      })),
      { id: "private", taskSummary: "private title" },
      { id: "helper", taskSummary: "helper title", parentRunId: "run-42" },
      { id: "other", taskSummary: "Contact person@example.com" },
      { id: "untitled", task: "unpublished body" },
    ];
    let enabled = false;
    let privateCaller = false;
    const access = createContextAccess(({ workspaceId, request }) => {
      assert.equal(workspaceId, "rudder");
      const visible = runs.filter((r) => r.id !== "private" && !(privateCaller && r.id === "run-42"));
      access.receive({ request, runs: visible.map((r) => r.id) });
    });
    const batches = [];
    const tools = createMemoryTools({
      discoverTools: hub.discoverTools,
      memory,
      coordinatorTools,
      projects: () => [{
        workspaceId: "rudder", name: "exla-ai/rudder", dir: tmp, status: "running",
        agents: (summarize = (row) => row) => runs.map(summarize),
      }],
      visibleRuns: access.visibleRuns,
      getApiKey: () => enabled ? "fixture" : null,
      redact: (label, max) => label.replace(/\S+@\S+/g, "[redacted]").slice(0, max),
      decide: async ({ input, questions }) => {
        batches.push({ input, questions });
        if (input.topic === "timeout") throw new Error("Decision timed out");
        return Object.fromEntries(Object.keys(questions).map((key) => [key, {
          choice: key === "integration" ? input.integration.find((t) => t.name === "context7").key : input[key][0].key,
          confidence: key === "chat" ? 0.2 : 0.9,
        }]));
      },
    });
    broker = startMemoryBroker({ socketPath, tools, log: () => {} });
    await new Promise((r) => setTimeout(r, 40));

    child = spawn(process.execPath, [MEMORY_MCP_SCRIPT, "--socket", socketPath], {
      cwd: tmp,
      env: { ...process.env, RUDDER_SCRATCH: path.join(tmp, "run-42") },
      stdio: ["pipe", "pipe", "pipe"],
    });

    let pendingResolve = null;
    let buf = "";
    child.stdout.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      while (buf.includes("\n")) {
        const idx = buf.indexOf("\n");
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (line.trim() && pendingResolve) {
          const fn = pendingResolve;
          pendingResolve = null;
          fn(JSON.parse(line));
        }
      }
    });
    const rpc = (msg) => new Promise((resolve) => {
      pendingResolve = resolve;
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
    });

    const init = await rpc({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
    assert.equal(init.result.serverInfo.name, "rudder-memory");
    assert.match(init.result.instructions, /Git-grounded/i);

    const listed = await rpc({ id: 2, method: "tools/list" });
    const names = listed.result.tools.map((t) => t.name);
    assert.deepEqual(names, ["memory_search", "memory_save", "memory_profile", "memory_list", "memory_forget", "list_agents", "read_agent", "discover_tools"]);
    assert.ok(!names.includes("send_message"));
    assert.ok(!names.includes("interrupt_agent"));

    const discovered = await rpc({ id: 8, method: "tools/call", params: { name: "discover_tools", arguments: {} } });
    const discovery = discovered.result.content[0].text;
    const { configured, catalog } = JSON.parse(discovery);
    assert.deepEqual(configured, [
      { name: "docs", harnesses: ["codex"], catalog: "context7", lastCheck: null },
      { name: "local", harnesses: ["claude"], catalog: null, lastCheck: null },
    ]);
    assert.ok(catalog.some(({ name, about }) => name === "exa" && /search/i.test(about)));
    assert.doesNotMatch(discovery, /private-binary|https?:|command|header|envKeys/i);

    const select = (args) => rpc({ id: 9, method: "tools/call", params: { name: "select_context", arguments: args } });
    assert.equal((await select({ topic: "signing" })).result.isError, true);
    enabled = true;
    assert.ok((await rpc({ id: 10, method: "tools/list" })).result.tools.some((t) => t.name === "select_context"));
    assert.equal((await select({ topic: "signing", project: "other" })).result.isError, true);
    await assert.rejects(tools.call("select_context", { topic: "signing" }, { caller: "unknown", cwd: tmp }), /visible project agent/);
    privateCaller = true;
    assert.match((await select({ topic: "signing" })).result.content[0].text, /team-visible/);
    privateCaller = false;
    assert.equal((await select({ topic: "private title" })).result.isError, true);
    const direct = async (topic) => JSON.parse((await select({ topic })).result.content[0].text);
    assert.equal((await direct("context7")).integration.configuredForAgent, true);
    assert.equal((await direct("mac/signing.swift")).file, "mac/signing.swift");
    assert.equal((await direct("check-2")).chat.title, "Daily signing review");
    assert.equal(batches.length, 0);
    const context = await direct("signing");
    assert.equal(batches.length, 1);
    assert.equal(Object.keys(batches[0].questions).length, 5);
    assert.doesNotMatch(JSON.stringify(batches), /local-only|private|helper title|unpublished body|@example|check-1|https?:/i);
    assert.equal(context.file, "mac/signing.swift");
    assert.match(context.memory.content, /Local-only note/);
    assert.equal(context.integration.name, "context7");
    assert.equal(context.chat, undefined, "low confidence cannot select a sibling");
    assert.match(context.routine.suggestion, /Schedule routine/);
    const timeout = await select({ topic: "timeout" });
    assert.equal(timeout.result.isError, true);
    assert.match(timeout.result.content[0].text, /Decision timed out/);

    const searched = await rpc({ id: 3, method: "tools/call", params: { name: "memory_search", arguments: { query: "git push credential" } } });
    assert.equal(searched.result.isError, false);
    assert.match(searched.result.content[0].text, /gh auth git-credential/);

    const saved = await rpc({ id: 4, method: "tools/call", params: { name: "memory_save", arguments: { content: "Always build cloud with npm --prefix cloud run build", scope: "project", kind: "landmine" } } });
    assert.equal(saved.result.isError, false);
    assert.match(saved.result.content[0].text, /Saved mem_/);

    const siblings = await rpc({ id: 5, method: "tools/call", params: { name: "list_agents", arguments: {} } });
    assert.equal(siblings.result.isError, false);
    assert.equal(siblings.result.content[0].text, "list_agents: 1 sibling agent running");
    assert.equal(coordinatorCalls[0].name, "list_agents");

    assert.equal(MEMORY_SERVER, "rudder_memory");
    memory.stop();
  } finally {
    child?.kill("SIGTERM");
    broker?.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Self-RSI confirms repeated model failures and ignores stale or unavailable measurements", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-memory-report-"));
  const file = path.join(tmp, "report.json");
  try {
    const now = Date.parse("2026-12-10T01:00:00Z");
    const failed = { id: "alpha_uses_current_build_code", stage: "answer", status: "fail" };
    const report = {
      at: new Date(now).toISOString(), model: "haiku", source: "source-1",
      coverage: "complete", checks: [failed],
    };
    const write = (data) => fs.writeFileSync(file, JSON.stringify(data));
    assert.equal(memoryEvalSummary(file, now).report.coverage, "no-run");
    write(report);
    assert.equal(memoryEvalSummary(file, now).finding, null);

    const old = { ...report, at: new Date(now - 1800_000).toISOString() };
    write({ ...report, history: [{ ...old, source: "source-2" }] });
    assert.equal(memoryEvalSummary(file, now).finding, null);
    write({ ...report, history: [old] });
    const confirmed = memoryEvalSummary(file, now);
    assert.match(confirmed.finding, /alpha_uses_current_build_code/);
    assert.equal(memoryEvalSummary(file, now, confirmed.signature).finding, null);
    const stale = memoryEvalSummary(file, now + 27 * 3600_000);
    assert.equal(stale.report.coverage, "stale-report");
    assert.match(stale.finding, /has not run since/);
    assert.equal(memoryEvalSummary(file, now + 28 * 3600_000, stale.signature).finding, null);

    write({ ...report, coverage: "partial", checks: [{ ...failed, status: "unavailable" }] });
    assert.equal(memoryEvalSummary(file, now, confirmed.signature).signature, confirmed.signature);
    write({ ...report, checks: [{ ...failed, stage: "retrieval" }] });
    assert.match(memoryEvalSummary(file, now).finding, /alpha_uses_current_build_code/);
    write({ ...report, checks: [{ ...failed, status: "pass" }] });
    assert.equal(memoryEvalSummary(file, now, confirmed.signature).signature, "");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("a checkout behind its default branch does not hide that a note's file changed", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-mem-branch-"));
  try {
    initTempGitRepo(tmp);
    execFileSync("git", ["checkout", "-q", "-b", "main"], { cwd: tmp });
    const old = commitFile(tmp, "src/a.ts", "one\n", "first");
    commitFile(tmp, "src/a.ts", "two\n", "second");
    const main = commitFile(tmp, "src/b.ts", "new\n", "third");
    execFileSync("git", ["checkout", "-q", "--detach", old], { cwd: tmp });
    assert.equal(readRepoCommit(tmp), old);
    assert.equal(currentCommit(tmp), main);
    assert.equal(checkGitFreshness(tmp, old, ["src/a.ts"]).status, "stale");
    // Only main has this file; the checkout does not yet.
    assert.equal(checkGitFreshness(tmp, main, ["src/b.ts"]).status, "verified");
    assert.deepEqual(extractCodeAnchors("see src/b.ts and src/gone.ts", tmp), ["src/b.ts"]);
    // Work of its own makes the checkout the answer.
    const own = commitFile(tmp, "src/c.ts", "mine\n", "own work");
    assert.equal(currentCommit(tmp), own);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Claude's notes are searchable in their project, follow their files, and reach the launch list", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-mem-claude-"));
  const repo = path.join(tmp, "My_repo");
  const claudeProjectsDir = path.join(tmp, "claude");
  const notesDir = path.join(claudeProjectsDir, claudeProjectSlug(repo), "memory");
  const note = path.join(notesDir, "live-home.md");
  const write = (text) => fs.writeFileSync(note, `---\nname: live-home\ndescription: "Never restart the \\"live\\" home"\nmetadata:\n  node_type: memory\n  type: feedback\n---\n\n${text}\n`);
  fs.mkdirSync(repo);
  fs.mkdirSync(notesDir, { recursive: true });
  fs.writeFileSync(path.join(notesDir, "MEMORY.md"), "- [index](live-home.md) restart home\n");
  write("Updates wait until it is idle. Token hunter2.");
  const memory = createMemoryService({
    dataDir: path.join(tmp, "store"), claudeProjectsDir, repoDirForProject: (name) => (name === "mine" ? repo : null),
    syncDebounceMs: 5, redact: (text) => text.replaceAll("hunter2", "[redacted]"),
  });
  try {
    await memory.start();
    const find = async (query, project = "mine") => (await memory.search({ query, project })).results;
    const [hit, ...others] = await find("restart live home");
    assert.equal(others.length, 0, "the index file is not a note");
    assert.equal(hit.tier, "claude");
    assert.equal(hit.kind, "feedback");
    assert.match(hit.content, /^live-home: Never restart the "live" home\n\nUpdates wait/);
    assert.ok(!hit.content.includes("hunter2"));
    assert.equal((await find("restart live home", "other")).length, 0);

    const launchFile = path.join(tmp, "store", "launch", `${claudeProjectSlug(repo)}.json`);
    memory.observeProjects([{ name: "mine", path: repo, agents: [] }]);
    await memory.flushObserved();
    const launch = () => JSON.parse(fs.readFileSync(launchFile, "utf8"));
    assert.deepEqual(launch(), [{ kind: "feedback", text: 'live-home: Never restart the "live" home' }]);
    await memory.save({ content: "Ship on Fridays only.", project: "mine", kind: "decision" });
    assert.equal(launch().length, 2);

    // Rudder never touches Claude's files.
    const kept = await memory.forget({ id: hit.id });
    assert.deepEqual([kept.deleted, kept.kept], [0, [note]]);
    write("Changed: ask the user about zebras first.");
    assert.equal((await find("zebras")).length, 1);
    fs.rmSync(note);
    assert.equal((await find("zebras")).length, 0);
  } finally {
    memory.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
