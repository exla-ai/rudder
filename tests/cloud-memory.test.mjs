import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  createMemoryService,
  createMemoryTools,
  MEMORY_SERVER,
  namespaceFor,
  parseEnvFile,
  sanitizeNamespace,
  startMemoryBroker,
} from "../cloud/worker/memory.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MEMORY_MCP_SCRIPT = path.resolve(__dirname, "../cloud/worker/memory-mcp.mjs");

function startMockSupermemory() {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bodyText = Buffer.concat(chunks).toString("utf8");
    let body = null;
    try { body = bodyText ? JSON.parse(bodyText) : null; } catch { body = bodyText; }

    if (req.url === "/v3/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok" }));
      return;
    }

    assert.equal(req.headers.authorization, "Bearer sm_test_token");
    requests.push({ method: req.method, url: req.url, body });

    if (req.method === "POST" && req.url.endsWith("/search")) {
      const ns = decodeURIComponent(req.url.split("/")[2]);
      assert.equal(typeof body.query, "string");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        results: [
          { id: `${ns}-1`, memory: `Memory from ${ns} matching ${body.query}`, similarity: ns === "global" ? 0.85 : 0.92 },
        ],
      }));
      return;
    }
    if (req.method === "POST" && req.url.endsWith("/document")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "doc-1", status: "queued" }));
      return;
    }
    if (req.method === "POST" && req.url.endsWith("/profile")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ static: ["Uses jj + Git"], dynamic: ["Working on Supermemory"] }));
      return;
    }
    if (req.method === "POST" && req.url.endsWith("/list/documents")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ documents: [{ id: "doc-1" }] }));
      return;
    }
    if (req.method === "DELETE" && req.url.endsWith("/memories/semantic")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ deleted: 1 }));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ server, port, requests });
    });
  });
}

test("namespaceFor and parseEnvFile handle edge cases cleanly", () => {
  assert.equal(sanitizeNamespace("Exla-AI / Rudder!"), "exla-ai_rudder");
  assert.equal(namespaceFor("global", "rudder"), "global");
  assert.equal(namespaceFor("project", "exla-ai/rudder"), "project_exla-ai_rudder");
  assert.equal(namespaceFor("project", ""), "global");

  const parsed = parseEnvFile(`
    # comment
    OPENAI_API_KEY="sk-123"
    GEMINI_API_KEY='gm-456'
    INVALID_LINE
  `);
  assert.deepEqual(parsed, { OPENAI_API_KEY: "sk-123", GEMINI_API_KEY: "gm-456" });
});

test("memory service merges project+global search and deduplicates auto-sync", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-mem-test-"));
  const { server, port, requests } = await startMockSupermemory();
  try {
    fs.writeFileSync(path.join(tmp, "api-key"), "sm_test_token\n", { mode: 0o600 });
    const memory = createMemoryService({
      home: tmp,
      dataDir: tmp,
      port,
      syncDebounceMs: 10,
    });
    const st = await memory.start();
    assert.equal(st.state, "ready");

    // Search defaults to both project + global, ranked by similarity.
    const found = await memory.search({ query: "deploy", scope: "all", project: "exla-ai/rudder" });
    assert.deepEqual(found.namespaces, ["project_exla-ai_rudder", "global"]);
    assert.equal(found.results.length, 2);
    assert.equal(found.results[0]._namespace, "project_exla-ai_rudder");
    assert.equal(found.results[1]._namespace, "global");

    // Auto-sync settled agent turns once, and also write done/review to global.
    const snapshots = [{
      workspaceId: "ws-1",
      name: "exla-ai/rudder",
      status: "running",
      agents: [{
        id: "agent-1",
        title: "Fix deploy",
        status: "done",
        backend: "antigravity",
        model: "gemini-4",
        summary: "Shipped 5.1.30 and verified https://rudder.exla.ai/health is ok.",
      }],
    }];
    memory.observeProjects(snapshots);
    await new Promise((r) => setTimeout(r, 50));
    await memory.flushObserved();

    const docWrites = requests.filter((r) => r.method === "POST" && r.url.endsWith("/document"));
    assert.equal(docWrites.length, 2);
    assert.equal(docWrites[0].url, "/ns/project_exla-ai_rudder/document");
    assert.equal(docWrites[1].url, "/ns/global/document");

    // Observing the same unchanged snapshot does not re-ingest.
    memory.observeProjects(snapshots);
    await new Promise((r) => setTimeout(r, 50));
    await memory.flushObserved();
    assert.equal(requests.filter((r) => r.method === "POST" && r.url.endsWith("/document")).length, 2);

    memory.stop();
  } finally {
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("memory-mcp.mjs stdio proxy exposes global Supermemory + read-only sibling agent tools", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-mem-mcp-"));
  const socketPath = path.join(tmp, "memory.sock");
  const { server, port } = await startMockSupermemory();
  let broker = null;
  let child = null;
  try {
    fs.writeFileSync(path.join(tmp, "api-key"), "sm_test_token\n", { mode: 0o600 });
    const memory = createMemoryService({ home: tmp, dataDir: tmp, port });
    await memory.start();

    const coordinatorCalls = [];
    const coordinatorTools = {
      async call(name, args) {
        coordinatorCalls.push({ name, args });
        return `${name}: 1 sibling agent running`;
      },
    };
    const tools = createMemoryTools({
      memory,
      coordinatorTools,
      projects: () => [{ name: "exla-ai/rudder", dir: tmp, status: "running", agents: () => [{ id: "run-42" }] }],
    });
    broker = startMemoryBroker({ socketPath, tools, log: () => {} });
    await new Promise((r) => setTimeout(r, 50));

    child = spawn(process.execPath, [MEMORY_MCP_SCRIPT, "--socket", socketPath], {
      cwd: tmp,
      env: { ...process.env, RUDDER_SCRATCH: path.join(tmp, "run-42") },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const lines = [];
    let pendingResolve = null;
    let buf = "";
    child.stdout.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      while (buf.includes("\n")) {
        const idx = buf.indexOf("\n");
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (line.trim()) {
          const parsed = JSON.parse(line);
          if (pendingResolve) {
            const fn = pendingResolve;
            pendingResolve = null;
            fn(parsed);
          } else {
            lines.push(parsed);
          }
        }
      }
    });
    const rpc = (msg) => new Promise((resolve) => {
      pendingResolve = resolve;
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
    });

    const init = await rpc({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
    assert.equal(init.result.serverInfo.name, "rudder-memory");
    assert.match(init.result.instructions, /Supermemory/);

    const listed = await rpc({ id: 2, method: "tools/list" });
    const names = listed.result.tools.map((t) => t.name);
    assert.ok(names.includes("memory_search"));
    assert.ok(names.includes("memory_save"));
    assert.ok(names.includes("list_agents"));
    assert.ok(names.includes("read_agent"));
    // Write coordinator tools must NOT be exposed on global rudder_memory.
    assert.ok(!names.includes("send_message"));
    assert.ok(!names.includes("interrupt_agent"));

    const searched = await rpc({ id: 3, method: "tools/call", params: { name: "memory_search", arguments: { query: "mcp" } } });
    assert.equal(searched.result.isError, false);
    assert.match(searched.result.content[0].text, /project_exla-ai_rudder/);

    const siblings = await rpc({ id: 4, method: "tools/call", params: { name: "list_agents", arguments: {} } });
    assert.equal(siblings.result.isError, false);
    assert.equal(siblings.result.content[0].text, "list_agents: 1 sibling agent running");
    assert.equal(coordinatorCalls[0].name, "list_agents");

    assert.equal(MEMORY_SERVER, "rudder_memory");
    memory.stop();
  } finally {
    child?.kill("SIGTERM");
    broker?.close();
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
