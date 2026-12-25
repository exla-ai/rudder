import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createMcpHub } from "../cloud/worker/mcp-hub.mjs";

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

async function freePort() {
  const { server, port } = await listen(() => {});
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function machine(t, builtins = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "rudder-mcp-hub-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  // Antigravity and OpenCode only: their configs are files this module
  // writes; Claude and Codex go through their CLIs.
  const bin = path.join(root, "bin");
  await mkdir(bin);
  for (const name of ["agy", "opencode"]) {
    await writeFile(path.join(bin, name), "#!/bin/sh\nexit 0\n");
    await chmod(path.join(bin, name), 0o755);
  }
  const port = await freePort();
  const hub = createMcpHub({
    home: root,
    stateDir: path.join(root, ".rudder", "mcp"),
    baseEnv: { PATH: bin, HOME: root, XDG_CONFIG_HOME: path.join(root, ".config") },
    accountsOf: async (_backend, env) => [env],
    log: () => {},
    port,
    builtins,
  });
  await hub.start();
  t.after(() => hub.stop());
  return { root, hub, port };
}

test("one server goes into each chosen harness and out of the others", async (t) => {
  const { root, hub, port } = await machine(t);
  const agy = path.join(root, ".gemini", "config", "mcp_config.json");
  const opencode = path.join(root, ".config", "opencode", "opencode.json");
  await mkdir(path.dirname(agy), { recursive: true });
  // Rudder's own agent server stays as it is.
  await writeFile(agy, JSON.stringify({ mcpServers: { rudder_agents: { command: "rudder" } } }));
  await hub.handle({ op: "save", name: "docs", server: { url: "https://docs.example.com/mcp", headers: { "X-Key": "k" }, harnesses: ["antigravity", "opencode"] } });
  assert.deepEqual(JSON.parse(await readFile(agy, "utf8")).mcpServers, {
    rudder_agents: { command: "rudder" },
    docs: { serverUrl: `http://127.0.0.1:${port}/mcp/docs` },
  });
  assert.deepEqual(JSON.parse(await readFile(opencode, "utf8")).mcp.docs, { type: "remote", url: `http://127.0.0.1:${port}/mcp/docs`, enabled: true });
  await hub.handle({ op: "save", name: "docs", harnesses: ["opencode"] });
  assert.equal(JSON.parse(await readFile(agy, "utf8")).mcpServers.docs, undefined);
  const listed = await hub.handle({ op: "list" });
  assert.deepEqual(listed.servers.map((s) => [s.name, s.harnesses, s.headerKeys]), [["docs", ["opencode"], ["X-Key"]]]);
  assert.deepEqual(listed.found, [], "Rudder's own server is never offered");
  await assert.rejects(hub.handle({ op: "save", name: "rudder_agents", server: { command: "x", harnesses: ["opencode"] } }), /Rudder's own server/);
});

test("a local server is written behind the lazy starter, and an edit forgets its saved answers", async (t) => {
  const { root, hub } = await machine(t);
  const opencode = path.join(root, ".config", "opencode", "opencode.json");
  const answers = path.join(root, ".rudder", "mcp", "answers");
  await mkdir(answers, { recursive: true });
  for (const name of ["mail.aa.json", "mail-2.bb.json"]) await writeFile(path.join(answers, name), "{}");
  await hub.handle({ op: "save", name: "mail", server: { command: "mail-mcp", args: ["--x"], env: { KEY: "v" }, harnesses: ["opencode"] } });
  const entry = JSON.parse(await readFile(opencode, "utf8")).mcp.mail;
  assert.equal(entry.command[0], process.execPath);
  assert.match(entry.command[1], /mcp-lazy\.mjs$/);
  assert.deepEqual(entry.command.slice(2), ["--cache", answers, "--name", "mail", "--", "mail-mcp", "--x"]);
  assert.deepEqual(entry.environment, { KEY: "v" });
  assert.deepEqual(await readdir(answers), ["mail-2.bb.json"]);
  const listed = await hub.handle({ op: "list" });
  assert.equal(listed.servers[0].command, "mail-mcp --x", "Settings shows the server's own command");
  await hub.handle({ op: "remove", name: "mail" });
  assert.equal(JSON.parse(await readFile(opencode, "utf8")).mcp.mail, undefined);
});

test("the hub signs requests in, refreshes an expired token and hides the server's own challenge", async (t) => {
  const { root, hub, port } = await machine(t);
  const seen = [];
  let refreshes = 0;
  const { server: upstream, port: upstreamPort } = await listen((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      if (req.url === "/token") {
        refreshes += 1;
        assert.match(body, /grant_type=refresh_token/);
        assert.match(body, /refresh_token=r1/);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ access_token: "fresh", expires_in: 3600 }));
        return;
      }
      seen.push({ auth: req.headers.authorization, key: req.headers["x-key"], body });
      if (req.headers.authorization !== "Bearer fresh") {
        res.writeHead(401, { "www-authenticate": 'Bearer resource_metadata="http://elsewhere"' });
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "s1" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } }));
    });
  });
  t.after(() => new Promise((resolve) => upstream.close(resolve)));
  await hub.handle({ op: "save", name: "svc", server: { url: `http://127.0.0.1:${upstreamPort}/mcp`, headers: { "X-Key": "k" }, harnesses: ["opencode"] } });
  const call = () => fetch(`http://127.0.0.1:${port}/mcp/svc`, { method: "POST", headers: { "content-type": "application/json" }, body: '{"jsonrpc":"2.0","id":1,"method":"ping"}' });

  // Not signed in: the server's 401 comes back as Rudder's, without its challenge.
  const unsigned = await call();
  assert.equal(unsigned.status, 401);
  assert.equal(unsigned.headers.get("www-authenticate"), null);
  assert.match((await unsigned.json()).error.message, /Sign in to svc in Rudder/);

  // Signed in with a token that has expired: refreshed once, then sent.
  const authFile = path.join(root, ".rudder", "mcp", "auth", "svc.json");
  await mkdir(path.dirname(authFile), { recursive: true });
  await writeFile(authFile, JSON.stringify({
    client: { id: "c", secret: null, method: "none" },
    accessToken: "old", refreshToken: "r1", expiresAt: Date.now() - 1000,
    tokenEndpoint: `http://127.0.0.1:${upstreamPort}/token`, resource: `http://127.0.0.1:${upstreamPort}/mcp`,
  }));
  const signed = await call();
  assert.equal(signed.status, 200);
  assert.equal(signed.headers.get("mcp-session-id"), "s1");
  assert.deepEqual(await signed.json(), { jsonrpc: "2.0", id: 1, result: { ok: true } });
  assert.equal(refreshes, 1);
  assert.deepEqual(seen.at(-1), { auth: "Bearer fresh", key: "k", body: '{"jsonrpc":"2.0","id":1,"method":"ping"}' });
  assert.equal(JSON.parse(await readFile(authFile, "utf8")).accessToken, "fresh");

  // A token the server stops taking is refreshed once and the call retried.
  await writeFile(authFile, JSON.stringify({ ...JSON.parse(await readFile(authFile, "utf8")), accessToken: "revoked", expiresAt: Date.now() + 3_600_000 }));
  assert.equal((await call()).status, 200);
  assert.equal(refreshes, 2);
});

test("a built-in remote server reaches every harness through the hub with Rudder's instructions first", async (t) => {
  const seen = [];
  const { server: upstream, port: upstreamPort } = await listen((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const message = JSON.parse(body);
      seen.push(message.method);
      res.writeHead(200, { "content-type": "text/event-stream", "mcp-session-id": "s1" });
      const result = message.method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: {}, instructions: "Theirs." } : { tools: [] };
      res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}\n\n`);
    });
  });
  t.after(() => new Promise((resolve) => upstream.close(resolve)));
  const { root, hub, port } = await machine(t, { rudder_browser: { url: `http://127.0.0.1:${upstreamPort}/mcp`, headers: {}, instructions: "Ours." } });
  await hub.apply();
  const opencode = JSON.parse(await readFile(path.join(root, ".config", "opencode", "opencode.json"), "utf8"));
  assert.deepEqual(opencode.mcp.rudder_browser, { type: "remote", url: `http://127.0.0.1:${port}/mcp/rudder_browser`, enabled: true });
  const rpc = (body) => fetch(`http://127.0.0.1:${port}/mcp/rudder_browser`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify(body) });
  const init = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  assert.equal(init.status, 200);
  assert.equal(init.headers.get("mcp-session-id"), "s1");
  const data = JSON.parse((await init.text()).split("\n").find((line) => line.startsWith("data:")).slice(5));
  assert.equal(data.result.instructions, "Ours.\n\nTheirs.");
  const listed = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
  assert.match(await listed.text(), /"tools":\[\]/);
  assert.deepEqual(seen, ["initialize", "tools/list"]);
  assert.deepEqual((await hub.handle({ op: "list" })).found, [], "Rudder's own server is never offered");
});

test("home.mjs dispatches machine-wide mcp RPCs before requiring a workspaceId", async () => {
  const source = await readFile(new URL("../cloud/worker/home.mjs", import.meta.url), "utf8");
  const mcpAt = source.indexOf('if (method === "mcp")');
  const projectLookupAt = source.indexOf("const project = projects.get(params.workspaceId);\n  if (!project)");
  assert.ok(mcpAt > 0, "expected mcp RPC handler in cloud/worker/home.mjs");
  assert.ok(projectLookupAt > 0, "expected workspaceId guard in cloud/worker/home.mjs");
  assert.ok(mcpAt < projectLookupAt, "mcp RPC must run before projects.get(params.workspaceId)");
});
