#!/usr/bin/env node
// Starts a local (stdio) MCP server on first use instead of at session start.
//   node mcp-lazy.mjs --cache <dir> --name <server> -- <command> [args...]
//
// Every session starts every server it has, and most sessions never call one:
// on 2026-12-24 one machine's 50 sessions held 150 idle copies of one server
// (14.7 GB). To open, a harness only asks what the server is
// (`server/discover`, `initialize`) and for its tool and prompt lists, and the
// answers do not change between sessions. mcp-hub.mjs writes each registry
// server into the harness configs behind this file. It answers those requests
// with what the server said last time and starts the server, in the same
// directory and environment, at the first request it has no answer for. From
// then on everything passes through.
//
// Answers are kept for a day, or for the server's own ttlMs when shorter.
// mcp-hub.mjs deletes them when the server is edited.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { spawn } from "node:child_process";
import { writeFileAtomic } from "./utils.mjs";

const MAX_AGE_MS = 24 * 60 * 60_000;
const OPENING = new Set(["server/discover", "initialize", "tools/list", "prompts/list"]);
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INIT_ID = "rudder-lazy-initialize";

const split = process.argv.indexOf("--");
const flags = process.argv.slice(2, split);
const flag = (name) => flags[flags.indexOf(name) + 1];
const [command, ...args] = split > 0 ? process.argv.slice(split + 1) : [];
if (!command || !flags.includes("--cache") || !flags.includes("--name")) {
  process.stderr.write("usage: mcp-lazy.mjs --cache <dir> --name <server> -- <command> [args...]\n");
  process.exit(2);
}

const key = crypto.createHash("sha256").update(JSON.stringify([command, args])).digest("hex").slice(0, 16);
const file = path.join(flag("--cache"), `${flag("--name")}.${key}.json`);
const load = () => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {});
const saved = load(); // answer key -> { until, result } | { until, error }

let client = null; // who is asking: the last protocol version and client name given
let initialize = null; // the client's initialize request, when it was answered from `saved`
let child = null;
let ready = false; // pass everything through
let ended = false;
const queued = []; // lines held until ready
const watched = new Map(); // id of a request whose answer gets saved -> answer key

const reply = (id, answer) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, ...answer })}\n`);
const parse = (line) => {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
};

/** Where this request's answer is saved, or null when it is not an opening one. */
function answerKey(message) {
  if (!OPENING.has(message?.method) || message.params?.cursor) return null;
  const { params } = message;
  const meta = params?._meta;
  const version = params?.protocolVersion ?? meta?.["io.modelcontextprotocol/protocolVersion"];
  if (version) client = [version, (params.clientInfo ?? meta?.["io.modelcontextprotocol/clientInfo"])?.name];
  return JSON.stringify([message.method, client]);
}

/** An error that says the server does not have the request, so it will say so again. */
function isRefusal(at, { code }) {
  // The Python SDK's servers answer INVALID_PARAMS to a method they do not know.
  return code === METHOD_NOT_FOUND || (code === INVALID_PARAMS && JSON.parse(at)[0] === "server/discover");
}

function save(at, { result, error }) {
  if (error ? !isRefusal(at, error) : result?.nextCursor) return;
  const until = Date.now() + Math.min(MAX_AGE_MS, result?.ttlMs ?? MAX_AGE_MS);
  writeFileAtomic(file, JSON.stringify({ ...load(), [at]: error ? { until, error } : { until, result } }));
}

function forward(line) {
  const message = parse(line);
  const at = answerKey(message);
  if (at) watched.set(message.id, at);
  child.stdin.write(`${line}\n`);
}

/** Start the server, repeating the handshake if the client already had it. */
function start() {
  child = spawn(command, args, { stdio: ["pipe", "pipe", "inherit"] });
  child.on("error", (error) => {
    process.stderr.write(`${flag("--name")}: could not start ${command}: ${error.message}\n`);
    process.exit(1);
  });
  // "close", not "exit": its last output has been passed on by then.
  child.on("close", (code, signal) => process.exit(signal ? 1 : code));
  child.stdin.on("error", () => {}); // it exited; "close" ends this process
  readline.createInterface({ input: child.stdout }).on("line", (line) => {
    const message = ready && !watched.size ? null : parse(line);
    if (!ready && message?.id === INIT_ID) {
      if (message.error) {
        process.stderr.write(`${flag("--name")}: ${message.error.message}\n`);
        process.exit(1);
      }
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
      release();
      return;
    }
    if (message && message.method === undefined && watched.has(message.id)) {
      const at = watched.get(message.id);
      watched.delete(message.id);
      save(at, message);
    }
    process.stdout.write(`${line}\n`);
  });
  if (initialize) child.stdin.write(`${JSON.stringify({ ...initialize, id: INIT_ID })}\n`);
  else release();
}

function release() {
  ready = true;
  for (const line of queued.splice(0)) forward(line);
  if (ended) child.stdin.end();
}

function receive(line) {
  if (!line.trim()) return;
  if (ready) {
    forward(line);
    return;
  }
  if (child) {
    queued.push(line);
    return;
  }
  const message = parse(line);
  // Nothing to tell a server that has not started.
  if (message?.method && message.id === undefined) return;
  if (initialize && message?.method === "ping") {
    reply(message.id, { result: {} });
    return;
  }
  const at = answerKey(message);
  if (at && saved[at]?.until > Date.now()) {
    const { result, error } = saved[at];
    if (message.method === "initialize") initialize = message;
    reply(message.id, error ? { error } : { result });
    return;
  }
  queued.push(line);
  start();
}

for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
  process.on(signal, () => (child ? child.kill(signal) : process.exit(0)));
}
readline.createInterface({ input: process.stdin }).on("line", receive).on("close", () => {
  ended = true;
  if (!child) process.exit(0);
  if (ready) child.stdin.end();
});
