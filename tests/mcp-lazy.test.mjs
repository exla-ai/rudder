// cloud/worker/mcp-lazy.mjs: a local MCP server starts at the first request
// that needs it, and a session cannot tell the difference.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const LAZY = fileURLToPath(new URL("../cloud/worker/mcp-lazy.mjs", import.meta.url));

// A server that logs its start and every message, and answers like a real one.
const SERVER = `
import fs from "node:fs";
import readline from "node:readline";
const log = (line) => fs.appendFileSync(process.env.LOG, line + "\\n");
log("start " + process.cwd());
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  log(method);
  if (method === "initialize") send({ id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } } });
  else if (method === "tools/list") send({ id, result: { tools: [{ name: "echo" }] } });
  else if (method === "tools/call") send({ id, result: { content: [{ type: "text", text: params.arguments.text }] } });
  // As the Python SDK's servers answer a method they do not know.
  else if (method === "server/discover") send({ id, error: { code: -32602, message: "Invalid request parameters", data: "" } });
  else if (id !== undefined) send({ id, error: { code: -32601, message: "Method not found" } });
}).on("close", () => { log("end"); process.exit(0); });
`;

function setup(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rudder-mcp-lazy-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const server = path.join(root, "server.mjs");
  const log = path.join(root, "log");
  fs.writeFileSync(server, SERVER);
  fs.writeFileSync(log, "");
  const session = () => {
    const child = spawn(process.execPath, [LAZY, "--cache", path.join(root, "answers"), "--name", "fake", "--", process.execPath, server], { cwd: root, env: { ...process.env, LOG: log } });
    t.after(() => child.kill("SIGKILL"));
    const waiting = new Map();
    readline.createInterface({ input: child.stdout }).on("line", (line) => {
      const message = JSON.parse(line);
      assert.ok(waiting.has(message.id), `unexpected message ${line}`);
      waiting.get(message.id)(message);
      waiting.delete(message.id);
    });
    const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    let next = 0;
    const ask = (method, params) => new Promise((resolve) => {
      const id = next++;
      waiting.set(id, resolve);
      send({ id, method, params });
    });
    const open = async () => {
      // Claude Code 2.1.358 asks this first, before initialize.
      const discover = await ask("server/discover", { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "test" } } });
      assert.equal(discover.error.code, -32602);
      const hello = await ask("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
      send({ method: "notifications/initialized" });
      return [hello.result, (await ask("tools/list", {})).result, (await ask("prompts/list", {})).error];
    };
    const close = () => new Promise((resolve) => { child.on("exit", resolve); child.stdin.end(); });
    return { ask, open, close };
  };
  return { root, session, log: () => fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean), clear: () => fs.writeFileSync(log, "") };
}

test("the second session gets the same tools without starting the server, and a call starts it", async (t) => {
  const { root, session, log, clear } = setup(t);
  const first = session();
  const answers = await first.open();
  assert.equal(answers[1].tools[0].name, "echo");
  assert.equal(answers[2].code, -32601);
  assert.equal(await first.close(), 0);
  assert.equal(log()[0], `start ${root}`);
  assert.equal(log().at(-1), "end", "the server sees its input close");

  clear();
  const idle = session();
  assert.deepEqual(await idle.open(), answers);
  assert.deepEqual((await idle.ask("ping")).result, {});
  assert.equal(await idle.close(), 0);
  assert.deepEqual(log(), [], "a session that calls nothing never starts the server");

  const busy = session();
  await busy.open();
  const replies = await Promise.all(["one", "two"].map((text) => busy.ask("tools/call", { name: "echo", arguments: { text } })));
  assert.deepEqual(replies.map((reply) => reply.result.content[0].text), ["one", "two"]);
  assert.deepEqual(log(), [`start ${root}`, "initialize", "notifications/initialized", "tools/call", "tools/call"]);
  assert.deepEqual((await busy.ask("tools/list", {})).result, answers[1]);
  assert.equal(await busy.close(), 0);
});

test("answers over a day old are asked for again", async (t) => {
  const { root, session, log, clear } = setup(t);
  const first = session();
  await first.open();
  await first.close();
  const dir = path.join(root, "answers");
  const file = path.join(dir, fs.readdirSync(dir)[0]);
  const old = JSON.parse(fs.readFileSync(file, "utf8"));
  for (const answer of Object.values(old)) answer.until = Date.now() - 1;
  fs.writeFileSync(file, JSON.stringify(old));
  clear();
  const later = session();
  await later.open();
  await later.close();
  assert.ok(log().includes("tools/list"));
  assert.ok(Object.values(JSON.parse(fs.readFileSync(file, "utf8"))).every((answer) => answer.until > Date.now()));
});
