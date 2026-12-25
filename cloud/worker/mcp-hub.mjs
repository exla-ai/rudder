// MCP servers set up once for every agent harness on this machine.
//
// Claude Code, Codex, Antigravity and OpenCode each keep their own MCP list
// and their own sign-ins, so a server added to one was missing from the rest,
// and an OAuth server needed a sign-in per harness that ended at a localhost
// page a cloud machine cannot catch. Rudder keeps one registry instead
// (~/.rudder/mcp/servers.json) and writes each server into every harness's
// own config:
//   - A remote server goes through the hub, an HTTP proxy on
//     127.0.0.1:HUB_PORT that adds the server's headers and Rudder's OAuth
//     token and refreshes the token when it expires. Each harness gets the
//     hub's URL (http://127.0.0.1:HUB_PORT/mcp/<name>), so one sign-in serves
//     them all. Streamable HTTP only: the old two-endpoint SSE transport
//     would need its endpoint event rewritten.
//   - A local (stdio) server is written as its command, args and env, behind
//     mcp-lazy.mjs, which starts it at its first tool call.
// Sign-in is OAuth 2.1 (protected resource metadata, dynamic client
// registration, PKCE) with the redirect at Cloud (/api/mcp/callback), which
// hands the code back here (signinFinish).
//
// The vault rewrites ~/.claude.json and ~/.codex/config.toml at boot and on
// refresh, so the home applies the registry again after every vault write.
// Claude and Codex are written through their own CLIs, which lock and format
// their files; Antigravity's and OpenCode's JSON files are written here.

import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import https from "node:https";
import crypto from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { writeFileAtomic } from "./utils.mjs";
import { DIRECTORY } from "../app/mcp-catalog.mjs";

export const HUB_PORT = 47391;
const LAZY_PATH = fileURLToPath(new URL("./mcp-lazy.mjs", import.meta.url));
export const HARNESSES = [
  { id: "claude", name: "Claude Code", bin: "claude" },
  { id: "codex", name: "Codex", bin: "codex" },
  { id: "antigravity", name: "Antigravity", bin: "agy" },
  { id: "opencode", name: "OpenCode", bin: "opencode" },
];
const HARNESS_IDS = new Set(HARNESSES.map((h) => h.id));
// Servers Rudder itself gives its agents (native agent_mcp.rs,
// coordinator.mjs, memory.mjs, browser.mjs): never listed, imported or
// overwritten here.
const RESERVED = new Set(["rudder_agents", "all_agents", "rudder_memory", "rudder_browser"]);
export const NAME = /^[A-Za-z0-9_-]{1,48}$/;
const PROTOCOL = "2025-06-18";
const SIGNIN_TTL_MS = 15 * 60_000;
const CHECK_HTTP_MS = 20_000;
const CHECK_STDIO_MS = 90_000;
const CLI_MS = 60_000;
const BODY_LIMIT = 20 * 1024 * 1024;
const HOP = new Set(["connection", "keep-alive", "proxy-connection", "transfer-encoding", "upgrade", "te", "trailer", "host", "content-length", "authorization", "www-authenticate"]);

export class McpError extends Error {
  constructor(message, code = "invalid") {
    super(message);
    this.code = code;
  }
}

function strings(value, what) {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new McpError(`${what} must be an object of strings`);
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (!key || typeof item !== "string") throw new McpError(`${what} must be an object of strings`);
    out[key] = item;
  }
  return out;
}

/** One server as the app sends it: a URL (+ headers) or a command (+ args, env). */
export function checkServer(raw) {
  const value = raw ?? {};
  const harnesses = Array.isArray(value.harnesses) ? [...new Set(value.harnesses)] : null;
  if (!harnesses || harnesses.some((id) => !HARNESS_IDS.has(id))) throw new McpError("Pick the agents that get this server");
  if (typeof value.url === "string" && value.url) {
    let url;
    try {
      url = new URL(value.url);
    } catch {
      throw new McpError("That URL does not parse");
    }
    if (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) {
      throw new McpError("A remote server needs an https URL");
    }
    return { url: url.toString(), headers: strings(value.headers, "Headers"), harnesses };
  }
  if (typeof value.command === "string" && value.command.trim()) {
    const args = value.args ?? [];
    if (!Array.isArray(args) || args.some((arg) => typeof arg !== "string")) throw new McpError("Arguments must be strings");
    return { command: value.command.trim(), args, env: strings(value.env, "Environment"), harnesses };
  }
  throw new McpError("Give the server a URL or a command");
}

function checkName(name) {
  if (typeof name !== "string" || !NAME.test(name)) throw new McpError("Names use letters, digits, - and _ (up to 48)");
  if (RESERVED.has(name)) throw new McpError(`${name} is Rudder's own server`);
  return name;
}

function readJsonFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new McpError(`${file} is not valid JSON`, "config");
  }
}

// Equal as config: key order and empty env, args or headers do not count
// (a CLI may write `env: {}` or leave it out).
const sameJson = (a, b) => JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b));
function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    const empty = (item) => item === null || item === undefined || (Array.isArray(item) && !item.length) || (typeof item === "object" && !Array.isArray(item) && !Object.keys(item).length);
    return Object.fromEntries(Object.keys(value).filter((key) => !empty(value[key])).sort().map((key) => [key, sortKeys(value[key])]));
  }
  return value;
}

function run(bin, args, env, input) {
  return new Promise((resolve, reject) => {
    const child = execFile(bin, args, { env, timeout: CLI_MS, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        const said = String(stderr || stdout || "").trim().split("\n").slice(-3).join(" ");
        reject(new McpError(`${bin} ${args.slice(0, 2).join(" ")}: ${said || error.message}`, "harness"));
        return;
      }
      resolve(String(stdout));
    });
    if (input !== undefined) child.stdin.end(input);
  });
}

/** A server as one harness's own config entry describes it, or null when it is not one Rudder can read. */
function plain({ url, headers, command, args, env }) {
  if (url) return { url, headers: headers ?? {} };
  if (command) return { command, args: args ?? [], env: env ?? {} };
  return null;
}

// Each harness: which accounts' configs to write, what they hold, and how
// to put or take out one entry.
function adapters({ home, accountsOf, hubUrl }) {
  const claudeState = (env) => env.CLAUDE_CONFIG_DIR?.trim() ? path.join(path.resolve(env.CLAUDE_CONFIG_DIR.trim()), ".claude.json") : path.join(home, ".claude.json");
  const agyFile = path.join(home, ".gemini", "config", "mcp_config.json");
  const opencodeFile = (env) => path.join(env.XDG_CONFIG_HOME?.trim() || path.join(home, ".config"), "opencode", "opencode.json");
  return {
    claude: {
      envs: (env) => accountsOf("claude", env),
      read: async (env) => {
        const servers = readJsonFile(claudeState(env))?.mcpServers ?? {};
        return Object.fromEntries(Object.entries(servers).map(([name, s]) => [name, plain({ url: s.url, headers: s.headers, command: s.command, args: s.args, env: s.env })]));
      },
      entry: (server, name) => (server.url ? { type: "http", url: hubUrl(name) } : { type: "stdio", command: server.command, args: server.args, env: server.env }),
      current: async (env, name) => readJsonFile(claudeState(env))?.mcpServers?.[name] ?? null,
      put: async (env, name, entry, had) => {
        if (had) await run("claude", ["mcp", "remove", "--scope", "user", name], env);
        await run("claude", ["mcp", "add-json", "--scope", "user", name, JSON.stringify(entry)], env);
      },
      remove: (env, name) => run("claude", ["mcp", "remove", "--scope", "user", name], env),
    },
    codex: {
      envs: (env) => accountsOf("codex", env),
      list: async (env) => JSON.parse(await run("codex", ["mcp", "list", "--json"], env)),
      read: async function (env) {
        const out = {};
        for (const row of await this.list(env)) {
          const t = row.transport ?? {};
          if (t.type === "stdio") out[row.name] = plain({ command: t.command, args: t.args, env: t.env ?? {} });
          else if (t.url) {
            const headers = { ...(t.http_headers ?? {}) };
            if (t.bearer_token_env_var) {
              const token = env[t.bearer_token_env_var];
              if (token) headers.Authorization = `Bearer ${token}`;
            }
            out[row.name] = plain({ url: t.url, headers });
          }
        }
        return out;
      },
      entry: (server, name) => (server.url ? { url: hubUrl(name) } : { command: server.command, args: server.args, env: server.env }),
      current: async function (env, name) {
        const row = (await this.list(env)).find((r) => r.name === name);
        if (!row) return null;
        const t = row.transport ?? {};
        return t.type === "stdio" ? { command: t.command, args: t.args ?? [], env: t.env ?? {} } : { url: t.url, ...(t.http_headers && Object.keys(t.http_headers).length ? { headers: t.http_headers } : {}), ...(t.bearer_token_env_var ? { bearer: t.bearer_token_env_var } : {}) };
      },
      put: async (env, name, entry, had) => {
        if (had) await run("codex", ["mcp", "remove", name], env);
        const args = entry.url
          ? ["mcp", "add", name, "--url", entry.url]
          : ["mcp", "add", name, ...Object.entries(entry.env).flatMap(([k, v]) => ["--env", `${k}=${v}`]), "--", entry.command, ...entry.args];
        await run("codex", args, env);
      },
      remove: (env, name) => run("codex", ["mcp", "remove", name], env),
    },
    antigravity: {
      envs: (env) => [env],
      read: async () => {
        const servers = readJsonFile(agyFile)?.mcpServers ?? {};
        return Object.fromEntries(Object.entries(servers).map(([name, s]) => [name, plain({ url: s.serverUrl ?? s.url ?? s.httpUrl, headers: s.headers, command: s.command, args: s.args, env: s.env })]));
      },
      entry: (server, name) => (server.url ? { serverUrl: hubUrl(name) } : { command: server.command, args: server.args, env: server.env }),
      current: async (_env, name) => readJsonFile(agyFile)?.mcpServers?.[name] ?? null,
      put: async (_env, name, entry) => {
        const config = readJsonFile(agyFile) ?? {};
        config.mcpServers = { ...(config.mcpServers ?? {}), [name]: entry };
        writeFileAtomic(agyFile, `${JSON.stringify(config, null, 2)}\n`);
      },
      remove: async (_env, name) => {
        const config = readJsonFile(agyFile) ?? {};
        if (!config.mcpServers?.[name]) return;
        delete config.mcpServers[name];
        writeFileAtomic(agyFile, `${JSON.stringify(config, null, 2)}\n`);
      },
    },
    opencode: {
      envs: (env) => [env],
      read: async (env) => {
        const servers = readJsonFile(opencodeFile(env))?.mcp ?? {};
        return Object.fromEntries(Object.entries(servers).map(([name, s]) => [name, s.type === "remote"
          ? plain({ url: s.url, headers: s.headers })
          : plain({ command: Array.isArray(s.command) ? s.command[0] : undefined, args: Array.isArray(s.command) ? s.command.slice(1) : [], env: s.environment })]));
      },
      entry: (server, name) => (server.url
        ? { type: "remote", url: hubUrl(name), enabled: true }
        : { type: "local", command: [server.command, ...server.args], environment: server.env, enabled: true }),
      current: async (env, name) => readJsonFile(opencodeFile(env))?.mcp?.[name] ?? null,
      put: async (env, name, entry) => {
        const file = opencodeFile(env);
        const config = readJsonFile(file) ?? { $schema: "https://opencode.ai/config.json" };
        config.mcp = { ...(config.mcp ?? {}), [name]: entry };
        writeFileAtomic(file, `${JSON.stringify(config, null, 2)}\n`);
      },
      remove: async (env, name) => {
        const file = opencodeFile(env);
        const config = readJsonFile(file) ?? {};
        if (!config.mcp?.[name]) return;
        delete config.mcp[name];
        writeFileAtomic(file, `${JSON.stringify(config, null, 2)}\n`);
      },
    },
  };
}

/**
 * An `initialize` answer with Rudder's own instructions for a built-in server
 * put first, as JSON or as the SSE body of a streamable HTTP reply.
 */
export function withInstructions(body, contentType, instructions) {
  const add = (message) => {
    if (!message?.result?.protocolVersion) return message;
    const theirs = typeof message.result.instructions === "string" && message.result.instructions.trim();
    return { ...message, result: { ...message.result, instructions: theirs ? `${instructions}\n\n${theirs}` : instructions } };
  };
  if (!(contentType || "").includes("text/event-stream")) return JSON.stringify(add(JSON.parse(body)));
  return body.split("\n").map((line) => {
    if (!line.startsWith("data:")) return line;
    let message;
    try {
      message = JSON.parse(line.slice(5));
    } catch {
      return line;
    }
    return `data: ${JSON.stringify(add(message))}`;
  }).join("\n");
}

/** The first JSON-RPC reply with this id in an SSE body. */
async function sseReply(res, id, signal) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      if (signal.aborted) throw new McpError("Timed out");
      const { value, done } = await reader.read();
      if (done) throw new McpError("The server closed the stream without an answer");
      buffer += decoder.decode(value, { stream: true });
      let at;
      while ((at = buffer.indexOf("\n\n")) >= 0) {
        const event = buffer.slice(0, at);
        buffer = buffer.slice(at + 2);
        const data = event.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
        if (!data) continue;
        let message;
        try {
          message = JSON.parse(data);
        } catch {
          continue;
        }
        if (message?.id === id) return message;
      }
    }
  } finally {
    reader.cancel().catch(() => {});
  }
}

async function postRpc(url, message, { sessionId, version, signal }) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(sessionId ? { "mcp-session-id": sessionId } : {}),
      ...(version ? { "mcp-protocol-version": version } : {}),
    },
    body: JSON.stringify(message),
    signal,
  });
  const nextSession = res.headers.get("mcp-session-id") ?? sessionId;
  if (res.status === 401) {
    await res.body?.cancel();
    throw new McpError("Needs sign-in", "signin");
  }
  if (!("id" in message)) {
    await res.body?.cancel();
    return { sessionId: nextSession };
  }
  if (!res.ok) throw new McpError(`HTTP ${res.status}: ${(await res.text()).trim().slice(0, 200)}`);
  const reply = (res.headers.get("content-type") || "").includes("text/event-stream") ? await sseReply(res, message.id, signal) : await res.json();
  if (reply?.error) throw new McpError(String(reply.error.message || "The server refused"));
  return { result: reply?.result, sessionId: nextSession };
}

const INITIALIZE = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: "rudder", version: "1" } } };

async function checkHttp(url) {
  const signal = AbortSignal.timeout(CHECK_HTTP_MS);
  const init = await postRpc(url, INITIALIZE, { signal });
  const version = init.result?.protocolVersion || PROTOCOL;
  await postRpc(url, { jsonrpc: "2.0", method: "notifications/initialized" }, { sessionId: init.sessionId, version, signal });
  const listed = await postRpc(url, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, { sessionId: init.sessionId, version, signal });
  if (init.sessionId) {
    fetch(url, { method: "DELETE", headers: { "mcp-session-id": init.sessionId, "mcp-protocol-version": version } }).then((r) => r.body?.cancel(), () => {});
  }
  return (listed.result?.tools ?? []).map((tool) => String(tool.name));
}

function checkStdio(server, env, cwd) {
  return new Promise((resolve, reject) => {
    let done = false;
    let out = "";
    let err = "";
    const child = spawn(server.command, server.args, { env: { ...env, ...server.env }, cwd, stdio: ["pipe", "pipe", "pipe"] });
    const said = () => err.trim().split("\n").slice(-2).join(" ").slice(0, 300);
    const finish = (error, tools) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.kill("SIGTERM");
      if (error) reject(error);
      else resolve(tools);
    };
    const timer = setTimeout(() => finish(new McpError(`No answer in ${CHECK_STDIO_MS / 1000}s${said() ? `: ${said()}` : ""}`)), CHECK_STDIO_MS);
    const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
    child.on("error", (error) => finish(new McpError(error.code === "ENOENT" ? `${server.command} is not installed on this machine` : error.message)));
    child.on("exit", (code) => finish(new McpError(`It exited (code ${code})${said() ? `: ${said()}` : ""}`)));
    child.stdin.on("error", () => {});
    child.stderr.on("data", (chunk) => { err = (err + chunk).slice(-4000); });
    child.stdout.on("data", (chunk) => {
      out += chunk;
      let at;
      while ((at = out.indexOf("\n")) >= 0) {
        const line = out.slice(0, at).trim();
        out = out.slice(at + 1);
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (message.id === 1) {
          if (message.error) return finish(new McpError(String(message.error.message)));
          send({ jsonrpc: "2.0", method: "notifications/initialized" });
          send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
        } else if (message.id === 2) {
          if (message.error) return finish(new McpError(String(message.error.message)));
          finish(null, (message.result?.tools ?? []).map((tool) => String(tool.name)));
        }
      }
    });
    send(INITIALIZE);
  });
}

function base64url(buffer) {
  return buffer.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function getJson(url) {
  const res = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) {
    await res.body?.cancel();
    return null;
  }
  return await res.json();
}

/** Where to sign in for this server (MCP authorization: RFC 9728, then RFC 8414 or OpenID discovery). */
export async function discoverAuth(serverUrl) {
  const probe = await fetch(serverUrl, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify(INITIALIZE),
    signal: AbortSignal.timeout(15_000),
  });
  await probe.body?.cancel();
  const challenge = probe.headers.get("www-authenticate") || "";
  const url = new URL(serverUrl);
  const named = /resource_metadata="([^"]+)"/.exec(challenge)?.[1];
  let resource = null;
  for (const candidate of named ? [named] : [`${url.origin}/.well-known/oauth-protected-resource${url.pathname.replace(/\/$/, "")}`, `${url.origin}/.well-known/oauth-protected-resource`]) {
    resource = await getJson(candidate);
    if (resource) break;
  }
  // Servers from before RFC 9728 are their own authorization server.
  const issuer = new URL(resource?.authorization_servers?.[0] ?? url.origin);
  const rest = issuer.pathname.replace(/\/$/, "");
  let metadata = null;
  for (const candidate of rest
    ? [`${issuer.origin}/.well-known/oauth-authorization-server${rest}`, `${issuer.origin}/.well-known/openid-configuration${rest}`, `${issuer.origin}${rest}/.well-known/openid-configuration`]
    : [`${issuer.origin}/.well-known/oauth-authorization-server`, `${issuer.origin}/.well-known/openid-configuration`]) {
    metadata = await getJson(candidate);
    if (metadata) break;
  }
  if (!metadata?.authorization_endpoint || !metadata?.token_endpoint) throw new McpError("This server does not say where to sign in. Add its token as a header instead.");
  const scopes = /scope="([^"]+)"/.exec(challenge)?.[1] ?? resource?.scopes_supported?.join(" ") ?? null;
  return { metadata, resource: resource?.resource ?? serverUrl, scope: scopes || null };
}

function onPath(bin, env) {
  return (env.PATH || "").split(":").some((dir) => {
    try {
      fs.accessSync(path.join(dir, bin), fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

export function createMcpHub({ home, stateDir, baseEnv, accountsOf, log, port = HUB_PORT, builtins = {} }) {
  const binExists = (bin) => onPath(bin, baseEnv);
  const hubUrl = (name) => `http://127.0.0.1:${port}/mcp/${name}`;
  const registryFile = path.join(stateDir, "servers.json");
  const authDir = path.join(stateDir, "auth");
  const answersDir = path.join(stateDir, "answers"); // mcp-lazy.mjs's saved answers
  const harness = adapters({ home, accountsOf, hubUrl });
  const pending = new Map(); // state -> sign-in in progress
  const checks = new Map(); // name -> { ok, tools, error, needsSignIn, at }
  const refreshing = new Map(); // name -> Promise<token>
  let applying = Promise.resolve();
  let server = null;

  const registry = () => {
    const value = readJsonFile(registryFile);
    if (value === null) return { servers: {} };
    if (!value.servers || typeof value.servers !== "object") throw new McpError(`${registryFile} has no servers`, "config");
    return value;
  };
  const saveRegistry = (value) => writeFileAtomic(registryFile, `${JSON.stringify(value, null, 2)}\n`);
  const authFile = (name) => path.join(authDir, `${name}.json`);
  const readAuth = (name) => readJsonFile(authFile(name));
  const writeAuth = (name, value) => writeFileAtomic(authFile(name), `${JSON.stringify(value, null, 2)}\n`);
  // A registry server as the harnesses get it: a local one starts on first use.
  const lazy = (name, entry) => (entry.url ? entry : {
    ...entry,
    command: process.execPath,
    args: [LAZY_PATH, "--cache", answersDir, "--name", name, "--", entry.command, ...entry.args],
  });
  // An edited server may offer other tools: forget what it answered before.
  const forgetAnswers = (name) => {
    if (!fs.existsSync(answersDir)) return;
    for (const file of fs.readdirSync(answersDir)) {
      if (file.startsWith(`${name}.`)) fs.rmSync(path.join(answersDir, file), { force: true });
    }
  };
  const installed = () => HARNESSES.filter((h) => binExists(h.bin)).map((h) => h.id);

  // Every registry server (plus built-in Rudder global servers like rudder_memory)
  // into every installed harness that should have it, and out of those that
  // should not (only where the entry is Rudder's).
  async function applyNow() {
    const installedIds = installed();
    const servers = Object.fromEntries(Object.entries(registry().servers).map(([name, entry]) => [name, lazy(name, entry)]));
    for (const [name, entry] of Object.entries(builtins || {})) {
      if (!entry) continue;
      servers[name] = {
        ...entry,
        args: entry.args ?? [],
        env: entry.env ?? {},
        harnesses: Array.isArray(entry.harnesses) ? entry.harnesses : installedIds,
      };
    }
    const failures = [];
    for (const id of installedIds) {
      const adapter = harness[id];
      for (const env of await adapter.envs(baseEnv)) {
        for (const [name, entry] of Object.entries(servers)) {
          const want = adapter.entry(entry, name);
          try {
            const have = await adapter.current(env, name);
            if (entry.harnesses.includes(id)) {
              if (!have || !sameJson(have, want)) await adapter.put(env, name, want, Boolean(have));
            } else if (have && sameJson(have, want)) {
              await adapter.remove(env, name);
            }
          } catch (error) {
            failures.push(`${id} ${name}: ${error.message}`);
          }
        }
      }
    }
    if (failures.length) throw new McpError(failures.join("; "), "harness");
  }
  function apply() {
    const next = applying.then(applyNow, applyNow);
    applying = next.catch(() => {});
    return next;
  }

  async function removeEverywhere(name, entry) {
    for (const id of installed()) {
      const adapter = harness[id];
      for (const env of await adapter.envs(baseEnv)) {
        const have = await adapter.current(env, name);
        if (have && sameJson(have, adapter.entry(lazy(name, entry), name))) await adapter.remove(env, name);
      }
    }
  }

  // Agents can reason about missing tools without probing servers, reading
  // harness configs, or seeing commands, URLs, headers or provider errors.
  function discoverTools() {
    const configured = Object.entries(registry().servers).map(([name, server]) => {
      const check = checks.get(name);
      return {
        name: checkName(name),
        harnesses: server.harnesses.filter((id) => HARNESS_IDS.has(id)),
        catalog: DIRECTORY.find((entry) => entry.url === server.url)?.name ?? null,
        lastCheck: check ? {
          at: check.at,
          status: check.ok ? "passed" : check.needsSignIn ? "needs_sign_in" : "failed",
        } : null,
      };
    });
    return { configured, catalog: DIRECTORY.map(({ name, title, about }) => ({ name, title, about })) };
  }

  async function list() {
    const servers = registry().servers;
    const found = new Map();
    for (const id of installed()) {
      const adapter = harness[id];
      let read = {};
      try {
        read = await adapter.read(baseEnv);
      } catch (error) {
        log(`mcp: could not read ${id}'s servers: ${error.message}`);
      }
      for (const [name, def] of Object.entries(read)) {
        if (RESERVED.has(name) || servers[name] || !def) continue;
        const row = found.get(name) ?? { name, kind: def.url ? "remote" : "local", ...(def.url ? { url: def.url } : { command: [def.command, ...def.args].join(" ") }), harnesses: [] };
        row.harnesses.push(id);
        found.set(name, row);
      }
    }
    return {
      hub: { port },
      harnesses: HARNESSES.map((h) => ({ id: h.id, name: h.name, installed: binExists(h.bin) })),
      servers: Object.entries(servers).map(([name, s]) => {
        const auth = s.url ? readAuth(name) : null;
        return {
          name,
          kind: s.url ? "remote" : "local",
          ...(s.url ? { url: s.url, headerKeys: Object.keys(s.headers) } : { command: [s.command, ...s.args].join(" "), envKeys: Object.keys(s.env) }),
          harnesses: s.harnesses,
          signedIn: Boolean(auth?.accessToken),
          ...(checks.has(name) ? { check: checks.get(name) } : {}),
        };
      }).sort((a, b) => a.name.localeCompare(b.name)),
      found: [...found.values()].sort((a, b) => a.name.localeCompare(b.name)),
    };
  }

  async function save({ name, server: raw, harnesses }) {
    checkName(name);
    const reg = registry();
    if (raw) {
      reg.servers[name] = { ...checkServer(raw), addedAt: reg.servers[name]?.addedAt ?? new Date().toISOString() };
    } else {
      const existing = reg.servers[name];
      if (!existing) throw new McpError(`No server named ${name}`, "missing");
      reg.servers[name] = { ...existing, harnesses: checkServer({ ...existing, harnesses }).harnesses };
    }
    saveRegistry(reg);
    forgetAnswers(name);
    checks.delete(name);
    await apply();
    return list();
  }

  // A server one harness already had, given to every agent through Rudder.
  async function adopt({ name, from }) {
    checkName(name);
    if (!HARNESS_IDS.has(from) || !binExists(HARNESSES.find((h) => h.id === from).bin)) throw new McpError("Pick a harness on this machine");
    const def = (await harness[from].read(baseEnv))[name];
    if (!def) throw new McpError(`${from} has no server named ${name}`, "missing");
    return save({ name, server: { ...def, harnesses: installed() } });
  }

  async function remove({ name }) {
    checkName(name);
    const reg = registry();
    const entry = reg.servers[name];
    if (!entry) throw new McpError(`No server named ${name}`, "missing");
    delete reg.servers[name];
    saveRegistry(reg);
    fs.rmSync(authFile(name), { force: true });
    forgetAnswers(name);
    checks.delete(name);
    await removeEverywhere(name, entry);
    return list();
  }

  async function check({ name }) {
    checkName(name);
    const entry = registry().servers[name];
    if (!entry) throw new McpError(`No server named ${name}`, "missing");
    let row;
    try {
      const tools = entry.url ? await checkHttp(hubUrl(name)) : await checkStdio(entry, baseEnv, home);
      row = { ok: true, tools: tools.length, toolNames: tools.slice(0, 40), at: new Date().toISOString() };
    } catch (error) {
      row = { ok: false, needsSignIn: error.code === "signin", error: error.code === "signin" ? "Needs sign-in" : String(error.message || error).slice(0, 300), at: new Date().toISOString() };
    }
    checks.set(name, row);
    return row;
  }

  async function signinStart({ name, redirectUri, state }) {
    checkName(name);
    const entry = registry().servers[name];
    if (!entry?.url) throw new McpError(`${name} is not a remote server`, "missing");
    if (typeof state !== "string" || state.length < 32) throw new McpError("Bad sign-in state");
    const { metadata, resource, scope } = await discoverAuth(entry.url);
    let client = readAuth(name)?.client;
    if (!client || client.redirectUri !== redirectUri || client.registration !== metadata.registration_endpoint) {
      if (!metadata.registration_endpoint) throw new McpError("This server only signs in apps it registered itself. Add its token as a header instead.");
      const res = await fetch(metadata.registration_endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ client_name: "Rudder", redirect_uris: [redirectUri], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none", ...(scope ? { scope } : {}) }),
        signal: AbortSignal.timeout(15_000),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok || !body?.client_id) throw new McpError(`The server refused Rudder's registration (HTTP ${res.status})`);
      client = { id: body.client_id, secret: body.client_secret ?? null, method: body.token_endpoint_auth_method ?? (body.client_secret ? "client_secret_basic" : "none"), redirectUri, registration: metadata.registration_endpoint };
      writeAuth(name, { ...(readAuth(name) ?? {}), client });
    }
    const verifier = base64url(crypto.randomBytes(32));
    const challenge = base64url(crypto.createHash("sha256").update(verifier).digest());
    const authorize = new URL(metadata.authorization_endpoint);
    for (const [key, value] of Object.entries({ response_type: "code", client_id: client.id, redirect_uri: redirectUri, code_challenge: challenge, code_challenge_method: "S256", state, resource, ...(scope ? { scope } : {}) })) {
      authorize.searchParams.set(key, value);
    }
    for (const [key, row] of pending) if (row.expires < Date.now()) pending.delete(key);
    pending.set(state, { name, verifier, redirectUri, resource, tokenEndpoint: metadata.token_endpoint, expires: Date.now() + SIGNIN_TTL_MS });
    return { url: authorize.toString() };
  }

  async function tokenRequest(name, client, tokenEndpoint, fields) {
    const headers = { "content-type": "application/x-www-form-urlencoded", accept: "application/json" };
    const form = new URLSearchParams(fields);
    if (client.secret && client.method === "client_secret_basic") {
      headers.authorization = `Basic ${Buffer.from(`${encodeURIComponent(client.id)}:${encodeURIComponent(client.secret)}`).toString("base64")}`;
    } else {
      form.set("client_id", client.id);
      if (client.secret) form.set("client_secret", client.secret);
    }
    const res = await fetch(tokenEndpoint, { method: "POST", headers, body: form, signal: AbortSignal.timeout(20_000) });
    const body = await res.json().catch(() => null);
    if (!res.ok || !body?.access_token) {
      throw new McpError(`${name} would not issue a token: ${body?.error_description || body?.error || `HTTP ${res.status}`}`, "signin");
    }
    return {
      accessToken: body.access_token,
      refreshToken: body.refresh_token ?? fields.refresh_token ?? null,
      expiresAt: typeof body.expires_in === "number" ? Date.now() + body.expires_in * 1000 : null,
    };
  }

  async function signinFinish({ state, code }) {
    const row = pending.get(state);
    if (!row || row.expires < Date.now()) throw new McpError("This sign-in expired. Start it again in Rudder.", "expired");
    pending.delete(state);
    if (typeof code !== "string" || !code) throw new McpError("The sign-in came back without a code");
    const auth = readAuth(row.name);
    if (!auth?.client) throw new McpError("Start the sign-in again", "expired");
    const tokens = await tokenRequest(row.name, auth.client, row.tokenEndpoint, { grant_type: "authorization_code", code, redirect_uri: row.redirectUri, code_verifier: row.verifier, resource: row.resource });
    writeAuth(row.name, { ...auth, ...tokens, tokenEndpoint: row.tokenEndpoint, resource: row.resource, signedInAt: new Date().toISOString() });
    checks.delete(row.name);
    return { name: row.name };
  }

  function signout({ name }) {
    checkName(name);
    const auth = readAuth(name);
    if (auth) writeAuth(name, { client: auth.client });
    checks.delete(name);
    return list();
  }

  // The token to send upstream: refreshed first when it expires within a minute.
  async function token(name, { force = false } = {}) {
    const auth = readAuth(name);
    if (!auth?.accessToken) return null;
    const stale = force || (auth.expiresAt && auth.expiresAt - Date.now() < 60_000);
    if (!stale) return auth.accessToken;
    if (!auth.refreshToken) return force ? null : auth.accessToken;
    if (!refreshing.has(name)) {
      refreshing.set(name, tokenRequest(name, auth.client, auth.tokenEndpoint, { grant_type: "refresh_token", refresh_token: auth.refreshToken, resource: auth.resource })
        .then((tokens) => {
          writeAuth(name, { ...readAuth(name), ...tokens });
          return tokens.accessToken;
        })
        .catch((error) => {
          log(`mcp: ${name}: ${error.message}`);
          return null;
        })
        .finally(() => refreshing.delete(name)));
    }
    return refreshing.get(name);
  }

  function upstream(target, method, headers, body) {
    return new Promise((resolve, reject) => {
      const url = new URL(target);
      const request = (url.protocol === "https:" ? https : http).request(url, { method, headers }, resolve);
      request.on("error", reject);
      request.end(body);
    });
  }

  function refuse(res, status, message) {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32001, message } }));
  }

  async function proxy(req, res) {
    const match = /^\/mcp\/([^/?]+)(\?.*)?$/.exec(req.url || "");
    const name = match && decodeURIComponent(match[1]);
    // A built-in remote server (browser.mjs) runs on this machine: no sign-in.
    const builtin = name && builtins[name]?.url ? builtins[name] : null;
    const entry = builtin ?? (name && NAME.test(name) ? registry().servers[name] : null);
    if (!entry?.url) {
      // Also what a harness's own OAuth discovery and registration get here.
      refuse(res, 404, `Rudder signs in MCP servers itself: type /mcp in a Rudder chat, or open Settings, MCP servers, and press Sign in`);
      return;
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > BODY_LIMIT) {
        refuse(res, 413, "Request too large");
        return;
      }
      chunks.push(chunk);
    }
    const body = Buffer.concat(chunks);
    const headers = Object.fromEntries(Object.entries(req.headers).filter(([key]) => !HOP.has(key.toLowerCase())));
    Object.assign(headers, entry.headers);
    if (body.length) headers["content-length"] = String(body.length);
    const target = `${entry.url}${match[2] ?? ""}`;
    const send = async (bearer) => upstream(target, req.method, bearer ? { ...headers, authorization: `Bearer ${bearer}` } : headers, body);
    if (builtin) {
      const reply = await send(null);
      const replyHeaders = Object.fromEntries(Object.entries(reply.headers).filter(([key]) => !HOP.has(key.toLowerCase())));
      let initialize = false;
      try {
        initialize = builtin.instructions && JSON.parse(String(body)).method === "initialize";
      } catch {
        // Not a JSON-RPC request (an SSE GET, a session DELETE): pass it on.
      }
      if (!initialize || reply.statusCode !== 200) {
        res.writeHead(reply.statusCode, Object.fromEntries(Object.entries(reply.headers).filter(([key]) => !HOP.has(key.toLowerCase()) || key.toLowerCase() === "content-length")));
        reply.pipe(res);
        res.on("close", () => reply.destroy());
        return;
      }
      const chunks = [];
      for await (const chunk of reply) chunks.push(chunk);
      const out = Buffer.from(withInstructions(Buffer.concat(chunks).toString("utf8"), reply.headers["content-type"], builtin.instructions));
      res.writeHead(reply.statusCode, { ...replyHeaders, "content-length": String(out.length) });
      res.end(out);
      return;
    }
    let bearer = await token(name);
    let reply = await send(bearer);
    if (reply.statusCode === 401 && bearer) {
      reply.resume();
      bearer = await token(name, { force: true });
      reply = bearer ? await send(bearer) : reply;
    }
    if (reply.statusCode === 401) {
      reply.resume();
      // No WWW-Authenticate: a harness that sees one starts its own OAuth
      // against the hub, which ends at a localhost page again.
      refuse(res, 401, `Sign in to ${name} in Rudder: type /mcp in a Rudder chat, or open Settings, MCP servers, and press Sign in`);
      return;
    }
    res.writeHead(reply.statusCode, Object.fromEntries(Object.entries(reply.headers).filter(([key]) => !HOP.has(key.toLowerCase()) || key.toLowerCase() === "content-length")));
    reply.pipe(res);
    res.on("close", () => reply.destroy());
  }

  function start() {
    server = http.createServer((req, res) => {
      proxy(req, res).catch((error) => {
        log(`mcp hub: ${error.message}`);
        if (!res.headersSent) refuse(res, 502, `Rudder could not reach this server: ${error.message}`);
        else res.destroy();
      });
    });
    server.on("error", (error) => log(`mcp hub: cannot listen on 127.0.0.1:${port}: ${error.message}`));
    return new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  }

  function stop() {
    return new Promise((resolve) => (server ? server.close(() => resolve()) : resolve()));
  }

  async function handle(params) {
    const op = params?.op;
    if (op === "list") return list();
    if (op === "save") return save(params);
    if (op === "adopt") return adopt(params);
    if (op === "remove") return remove(params);
    if (op === "check") return check(params);
    if (op === "signinStart") return signinStart(params);
    if (op === "signinFinish") return signinFinish(params);
    if (op === "signout") return signout(params);
    throw new McpError(`Unknown MCP request ${op}`);
  }

  return { start, stop, apply, handle, discoverTools };
}
