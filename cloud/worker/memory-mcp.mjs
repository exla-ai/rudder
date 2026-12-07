#!/usr/bin/env node
// Global `rudder_memory` MCP server synced to every agent harness via mcp-hub.mjs.
// Stdio JSON-RPC proxy to the home supervisor's memory socket (memory.mjs).
//   node memory-mcp.mjs --socket <path>

import net from "node:net";
import path from "node:path";
import readline from "node:readline";

const at = process.argv.indexOf("--socket");
const socketPath = at > 0 ? process.argv[at + 1] : "";
if (!socketPath) {
  process.stderr.write("usage: memory-mcp.mjs --socket <path>\n");
  process.exit(2);
}

const caller = process.env.RUDDER_SCRATCH ? path.basename(process.env.RUDDER_SCRATCH) : null;
const cwd = process.cwd();
const calls = new Map();

const INSTRUCTIONS = [
  "Rudder global shared memory (backed by local Supermemory) and read-only sibling agent visibility.",
  "Use memory_search / memory_profile to check what other agents and past tasks learned across this project or globally.",
  "Use memory_save to store durable decisions, user preferences, environment quirks, or discoveries for other agents.",
  "Use list_agents / read_agent to inspect what live sibling agents are doing across tasks.",
].join(" ");

function send(message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
}

function ask(request, id) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let buffer = "";
    if (id !== undefined) calls.set(id, socket);
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(`${JSON.stringify(request)}\n`));
    socket.on("data", (chunk) => { buffer += chunk; });
    socket.on("error", (error) => reject(new Error(`Rudder memory broker is not reachable (${error.code || error.message})`)));
    socket.on("close", () => {
      calls.delete(id);
      try {
        resolve(JSON.parse(buffer));
      } catch {
        reject(new Error("the call was cancelled or the supervisor closed it"));
      }
    });
  });
}

async function handle(message) {
  const { id, method, params } = message;
  if (method === "initialize") {
    send({
      id,
      result: {
        protocolVersion: typeof params?.protocolVersion === "string" ? params.protocolVersion : "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "rudder-memory", version: "1.0.0" },
        instructions: INSTRUCTIONS,
      },
    });
    return;
  }
  if (method === "notifications/cancelled") {
    calls.get(params?.requestId)?.destroy();
    return;
  }
  if (id === undefined) return;
  if (method === "ping") {
    send({ id, result: {} });
    return;
  }
  if (method === "tools/list") {
    const reply = await ask({ op: "tools" });
    if (!reply.ok) throw new Error(reply.error);
    send({ id, result: { tools: reply.tools } });
    return;
  }
  if (method === "tools/call") {
    const reply = await ask({ op: "call", name: params?.name, arguments: params?.arguments ?? {}, caller, cwd }, id);
    send({ id, result: { content: [{ type: "text", text: reply.ok ? reply.text : reply.error }], isError: !reply.ok } });
    return;
  }
  send({ id, error: { code: -32601, message: `method not found: ${method}` } });
}

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  handle(message).catch((error) => {
    if (message.id !== undefined) send({ id: message.id, error: { code: -32603, message: error?.message || String(error) } });
  });
});
