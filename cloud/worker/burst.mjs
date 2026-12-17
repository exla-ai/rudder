#!/usr/bin/env node
// rudder-burst: run a heavy command (a release build, a full test suite) on a
// builder from this home's burst build pool instead of on the home itself.
//
// It leases a builder through the supervisor (RUDDER_BURST_SOCKET), uploads
// the repository with rsync (only what changed; .gitignored paths stay
// behind, and the builder keeps its own build outputs between runs), runs the
// command in the same relative directory with output streamed back, pulls any
// --pull paths home, and releases the builder.

import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { WebSocket, createWebSocketStream } from "ws";

import { FRAME, RSYNC_UPGRADE, frameDecoder, safeKey, sha256Hex, shellJoin } from "./burst-protocol.mjs";
import { jjProgram } from "./jj-bin.mjs";

export const EXIT = { usage: 64, unavailable: 69, failed: 70, busy: 75 };

const USAGE = `usage: rudder-burst [options] [--] <command...>
       rudder-burst status
       rudder-burst clean

Runs <command> on a builder machine from this home's build pool, in the same
directory relative to the repository root, and exits with its exit code.

options:
  --pull <path>      copy <path> (relative to the repo root) back afterwards; repeatable
  --exclude <rule>   rsync exclude rule for the upload; repeatable
  --env NAME=VALUE   set an environment variable for the command; repeatable
  --git              upload .git too (left out by default)
  --no-sync          skip the upload and use what the builder already has
  --key <name>       build directory on the builder (default: from the repo)
  --minutes <n>      lease length, renewed while the command runs (default 10)
  --wait <minutes>   how long to wait when every builder is busy (default 10)
  --remote           require a builder even for short checks
  --or-local         allow running here after a queue timeout

Portable checks learn from recent timings. Without a pool commands run here.
A queue timeout exits 75. A failed command is never replayed.`;

class BurstError extends Error {
  constructor(message, code = EXIT.failed) {
    super(message);
    this.code = code;
  }
}

export function parseArgs(argv) {
  const opts = { pull: [], exclude: [], env: {}, git: false, sync: true, key: "", minutes: 10, wait: 10, command: [], action: "run" };
  if (argv[0] === "status" || argv[0] === "clean") {
    opts.action = argv[0];
    argv = argv.slice(1);
  }
  const value = (i, flag) => {
    if (i >= argv.length) throw new BurstError(`${flag} needs a value\n${USAGE}`, EXIT.usage);
    return argv[i];
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") {
      opts.command = argv.slice(i + 1);
      break;
    }
    if (arg === "--pull") opts.pull.push(value(++i, arg));
    else if (arg === "--exclude") opts.exclude.push(value(++i, arg));
    else if (arg === "--env") {
      const pair = value(++i, arg);
      const eq = pair.indexOf("=");
      if (eq <= 0) throw new BurstError(`--env wants NAME=VALUE, got ${pair}`, EXIT.usage);
      opts.env[pair.slice(0, eq)] = pair.slice(eq + 1);
    } else if (arg === "--git") opts.git = true;
    else if (arg === "--no-sync") opts.sync = false;
    else if (arg === "--remote") opts.remote = true;
    else if (arg === "--key") opts.key = value(++i, arg);
    else if (arg === "--minutes" || arg === "--wait") {
      const n = Number(value(++i, arg));
      if (!Number.isFinite(n) || n < 0) throw new BurstError(`${arg} wants a number of minutes`, EXIT.usage);
      opts[arg.slice(2)] = n;
    } else if (arg === "--or-local") {
      opts.orLocal = true;
    }
    else if (arg === "-h" || arg === "--help") throw new BurstError(USAGE, 0);
    else if (arg.startsWith("-")) throw new BurstError(`unknown option ${arg}\n${USAGE}`, EXIT.usage);
    else {
      opts.command = argv.slice(i);
      break;
    }
  }
  if (opts.remote && opts.orLocal) throw new BurstError("--remote conflicts with --or-local", EXIT.usage);
  for (const pulled of opts.pull) {
    if (path.isAbsolute(pulled) || pulled.split(/[\\/]/).includes("..")) throw new BurstError(`--pull paths are relative to the repo root: ${pulled}`, EXIT.usage);
  }
  if (opts.action === "run" && opts.command.length === 0) throw new BurstError(USAGE, EXIT.usage);
  return opts;
}

/** One word stays as typed (a shell line); several are quoted word by word. */
export function commandLine(words) {
  return words.length === 1 ? words[0] : shellJoin(words);
}

function quiet(command, args, cwd) {
  const bin = command === "jj" ? jjProgram() : command;
  try {
    return execFileSync(bin, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 }).trim();
  } catch {
    return "";
  }
}

/**
 * The repo root, where cwd sits inside it, and the builder directory key.
 * Worktrees of one repo share a key (same origin), so they share the
 * builder's warm target directory; the builder runs one lease at a time.
 */
export function repoInfo(cwd, run = quiet) {
  const root = run("git", ["rev-parse", "--show-toplevel"], cwd) || run("jj", ["root"], cwd) || cwd;
  let remote = run("git", ["remote", "get-url", "origin"], root);
  if (!remote) {
    const line = run("jj", ["git", "remote", "list"], root).split("\n").find((entry) => entry.startsWith("origin "));
    remote = line ? line.slice("origin ".length).trim() : "";
  }
  const name = path.basename((remote || root).replace(/\/+$/, "").replace(/\.git$/, "")) || "repo";
  return { root, rel: path.relative(root, cwd), key: safeKey(`${name}-${sha256Hex(remote || root).slice(0, 8)}`) };
}

export function uploadArgs({ root, key, git, exclude }, rsh) {
  return [
    "-a",
    // Independent workspaces can produce different bytes with the same
    // length and mtime. Size + timestamp would reuse another agent's file.
    "--checksum",
    // Changed inputs must be newer than the previous lease's build outputs,
    // even when an agent switches back to an older revision.
    "--no-times",
    "--delete",
    // Ignored paths are neither sent nor deleted on the builder, so its own
    // target/, node_modules/ and dist/ survive from run to run.
    "--filter=:- .gitignore",
    "--exclude=/.jj",
    ...(git ? [] : ["--exclude=/.git"]),
    ...exclude.map((rule) => `--exclude=${rule}`),
    "-e",
    rsh,
    `${root.replace(/\/+$/, "")}/`,
    `burst:${key}/`,
  ];
}

/** rsync args to copy one builder path home, and the local directory it lands in. */
export function pullArgs({ root, key }, pulled, rsh) {
  const rel = pulled.replace(/^(\.\/)+/, "");
  // "dir/" copies the directory's contents into dir/; "dir" or "file" lands
  // beside its siblings, the way rsync treats a trailing slash.
  const dest = rel.endsWith("/") ? path.join(root, rel) : path.join(root, path.dirname(rel));
  return { dest, args: ["-a", "--checksum", "-e", rsh, `burst:${key}/${rel}`, `${dest.replace(/\/+$/, "")}/`] };
}

function brokerRequest(socketPath, method, pathname, body) {
  return new Promise((resolve, reject) => {
    const text = body === undefined ? "" : JSON.stringify(body);
    const req = http.request({ socketPath, method, path: pathname, headers: text ? { "content-type": "application/json", "content-length": Buffer.byteLength(text) } : {} }, (res) => {
      const chunks = [];
      res.on("error", reject);
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        let parsed = {};
        try {
          parsed = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
        } catch {
          parsed = { error: Buffer.concat(chunks).toString("utf8").slice(0, 300) };
        }
        resolve({ status: res.statusCode || 0, body: parsed });
      });
    });
    req.on("error", reject);
    req.end(text);
  });
}

function builderUrl(base, pathname) {
  return new URL(base.replace(/\/$/, "") + pathname);
}

function builderRequest(url, ...args) {
  return (url.protocol === "https:" ? https : http).request(url, ...args);
}

function builderJson(lease, method, pathname, body) {
  return new Promise((resolve, reject) => {
    const text = body === undefined ? "" : JSON.stringify(body);
    const req = builderRequest(builderUrl(lease.url, pathname), {
      method,
      headers: { authorization: `Bearer ${lease.token}`, ...(text ? { "content-type": "application/json", "content-length": Buffer.byteLength(text) } : {}) },
      timeout: 10_000,
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        let parsed = {};
        try {
          parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          // not JSON
        }
        resolve({ status: res.statusCode || 0, body: parsed });
      });
    });
    req.on("timeout", () => req.destroy(new Error("timed out")));
    req.on("error", reject);
    req.end(text);
  });
}

/** A freshly started machine needs a few seconds before its server listens. */
async function waitForBuilder(lease, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  let last = "";
  while (Date.now() < deadline) {
    try {
      const reply = await builderJson(lease, "GET", "/v1/health");
      if (reply.status === 200) return reply.body;
      if (reply.status === 401 || reply.status === 403) throw new BurstError("the builder rejected the lease credential");
      last = `HTTP ${reply.status}`;
    } catch (error) {
      if (error instanceof BurstError) throw error;
      last = error.message;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new BurstError(`the builder did not come up (${last})`);
}

function spawnExit(program, args, { cwd = process.cwd(), env = process.env, stdio = "inherit" } = {}) {
  return new Promise((resolve) => {
    const child = spawn(program, args, { cwd, env, stdio });
    child.on("close", (code, signal) => resolve(code ?? (signal ? 128 + 15 : 1)));
    child.on("error", () => resolve(127));
  });
}

function runHere(reason, command, cwd, env) {
  process.stderr.write(`rudder-burst: ${reason}; running here instead\n`);
  return spawnExit("bash", ["-c", command], { cwd, env: { ...process.env, ...env } });
}

function rsync(args, env) {
  return spawnExit("rsync", args, { env, stdio: ["ignore", "inherit", "inherit"] });
}

/** Stream one command's output; resolves with its exit status. */
export function execRemote(lease, body, { stdout = process.stdout, stderr = process.stderr, signal } = {}) {
  return new Promise((resolve, reject) => {
    const text = JSON.stringify(body);
    const req = builderRequest(builderUrl(lease.url, "/v1/exec"), {
      method: "POST",
      headers: { authorization: `Bearer ${lease.token}`, "content-type": "application/json", "content-length": Buffer.byteLength(text) },
      signal,
    }, (res) => {
      if (res.statusCode !== 200) {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          let error = `HTTP ${res.statusCode}`;
          try {
            error = JSON.parse(Buffer.concat(chunks).toString("utf8")).error || error;
          } catch {
            // keep the status
          }
          reject(new BurstError(`the builder refused the command: ${error}`));
        });
        return;
      }
      let exit = null;
      const push = frameDecoder((type, payload) => {
        if (type === FRAME.stdout) stdout.write(payload);
        else if (type === FRAME.stderr) stderr.write(payload);
        else if (type === FRAME.exit) exit = JSON.parse(payload.toString("utf8"));
      });
      res.on("data", (chunk) => {
        try {
          push(chunk);
        } catch (error) {
          req.destroy(error);
        }
      });
      res.on("end", () => (exit ? resolve(exit) : reject(new BurstError("the connection to the builder dropped before the command finished"))));
      res.on("error", reject);
    });
    req.on("error", (error) => reject(error instanceof BurstError ? error : new BurstError(`lost the builder: ${error.message}`)));
    req.end(text);
  });
}

// Only move portable checks. Never redirect arbitrary shell scripts, builds
// with requested artifacts, or commands depending on a builder's environment.
function portable(opts, command) {
  if (opts.action !== "run" || opts.remote || opts.key || opts.pull.length || opts.git ||
      !opts.sync || opts.exclude.length || Object.keys(opts.env).length) return false;
  return /^(?:cargo (?:check|test)(?: --(?:workspace|locked|all-targets|all-features))*|(?:npm|pnpm) (?:test|run (?:check|test|typecheck|lint))|go test \.\/\.\.\.|(?:buck2|bazel) test \/\/\.\.\.|node --test)$/.test(command);
}

async function schedule(socketPath, route, body) {
  const reply = await brokerRequest(socketPath, "POST", route, body);
  if (reply.status !== 200) throw new BurstError(`scheduler ${route} failed (HTTP ${reply.status})`);
  return reply.body;
}

async function remember(socketPath, key, local, code, runMs, uploadMs) {
  // A completed command's exit code is authoritative even if the home stops.
  try {
    await schedule(socketPath, "/outcome", { key, local, ok: code === 0, runMs, uploadMs });
  } catch (error) {
    process.stderr.write(`rudder-burst: could not update routing (${error.message})\n`);
  }
}

async function lease(socketPath, opts, cacheKey) {
  const tool = opts.command[0];
  const holder = opts.action === "clean" ? "clean" :
    /^(cargo|npm|pnpm|go|bazel|buck2|node|make|pytest)$/.test(tool) ? tool : "build";
  const reply = await brokerRequest(socketPath, "POST", "/lease", {
    seconds: Math.round(Math.max(1, opts.minutes) * 60), holder, cacheKey, waitMs: Math.round(opts.wait * 60_000),
  });
  if (reply.status === 200) return reply.body;
  if (reply.status === 404) throw new BurstError(reply.body.error || "the build pool is not enabled", EXIT.unavailable);
  if (reply.status === 429) throw new BurstError(`all builders busy after ${opts.wait} min. No command ran. Increase --wait for the next attempt.`, EXIT.busy);
  throw new BurstError(reply.body.error || `lease failed (HTTP ${reply.status})`);
}

async function status(socketPath) {
  const reply = await brokerRequest(socketPath, "GET", "/builders");
  if (reply.status !== 200) throw new BurstError(reply.body.error || `HTTP ${reply.status}`, reply.status === 404 ? EXIT.unavailable : EXIT.failed);
  const { policy, builders, queued } = reply.body;
  process.stdout.write(`queued: ${queued}\n`);
  process.stdout.write(`build pool: up to ${policy.maxPerHome} builders, ${policy.cpus} CPU / ${Math.round(policy.memoryMb / 1024)} GB each, stop after ${policy.idleSeconds}s idle\n`);
  if (!builders.length) process.stdout.write("no builders yet; the first rudder-burst creates one\n");
  for (const b of builders) {
    const state = b.leased ? `leased by ${b.leaseHolder || "?"} until ${b.leaseExpiresAt}` : b.status === "ready" ? `free, machine ${b.machineState || "unknown"}` : b.status;
    process.stdout.write(`  ${b.id} (slot ${b.slot}): ${state}${b.error ? ` [last error: ${b.error}]` : ""}\n`);
  }
  return 0;
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const opts = parseArgs(argv);
  const socketPath = env.RUDDER_BURST_SOCKET || "";
  const command = commandLine(opts.command);
  const cwd = process.cwd();
  if (!socketPath) {
    if (opts.action === "run" && !opts.remote) return await runHere("no build pool here (RUDDER_BURST_SOCKET is not set)", command, cwd, opts.env);
    throw new BurstError("no build pool here: rudder-burst runs on Rudder Cloud homes (RUDDER_BURST_SOCKET is not set)", EXIT.unavailable);
  }
  if (opts.action === "status") return await status(socketPath);
  const repo = repoInfo(cwd);
  const key = opts.key ? safeKey(opts.key) : repo.key;
  const rate = env.RUDDER_BUILDER_USD_PER_HOUR;
  if (rate !== undefined && (!rate.trim() || !Number.isFinite(Number(rate)) || Number(rate) < 0)) {
    throw new BurstError("RUDDER_BUILDER_USD_PER_HOUR must be a nonnegative hourly rate", EXIT.usage);
  }
  const fingerprint = portable(opts, command) ? sha256Hex(JSON.stringify([key, repo.rel, command])) : null;
  const requested = performance.now();
  let granted;
  try {
    if (fingerprint && (await schedule(socketPath, "/plan", { key: fingerprint })).local) {
      const start = performance.now();
      const code = await runHere("two recent runs took less time than uploading", command, cwd, opts.env);
      const runMs = performance.now() - start;
      await remember(socketPath, fingerprint, true, code, runMs);
      process.stderr.write(`rudder-burst: local ${(runMs / 1000).toFixed(1)}s, exit ${code}\n`);
      return code;
    }
    granted = await lease(socketPath, opts, sha256Hex(key));
  } catch (error) {
    const noPool = error.code === EXIT.unavailable || error.code === "ECONNREFUSED" || error.code === "ENOENT";
    if (opts.action === "run" && !opts.remote && (noPool || (error.code === EXIT.busy && opts.orLocal))) {
      return runHere(error.message, command, cwd, opts.env);
    }
    throw error;
  }
  const acquired = performance.now();
  const abort = new AbortController();
  let interrupted = false;
  const onSignal = () => {
    interrupted = true;
    abort.abort();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  const renew = setInterval(() => {
    void brokerRequest(socketPath, "POST", `/leases/${granted.leaseId}/renew`, { seconds: Math.round(Math.max(1, opts.minutes) * 60) }).catch(() => undefined);
  }, Math.max(30_000, Math.min(120_000, opts.minutes * 20_000)));
  try {
    const health = await waitForBuilder(granted);
    process.stderr.write(`rudder-burst: ${granted.builderId} (${health.cpus ?? granted.cpus} CPU, ${Math.round((health.memoryBytes ?? granted.memoryMb * 1048576) / 1073741824)} GB, ${granted.warm ? "warm" : "cold start"})\n`);
    if (opts.action === "clean") {
      const reply = await builderJson(granted, "POST", "/v1/clean", { key });
      if (reply.status !== 200) throw new BurstError(reply.body.error || `clean failed (HTTP ${reply.status})`);
      process.stderr.write(`rudder-burst: removed ${key} on ${granted.builderId}\n`);
      return 0;
    }
    const rsh = `${process.execPath} ${fileURLToPath(import.meta.url)} --rsh`;
    const rsyncEnv = { ...process.env, RUDDER_BURST_URL: granted.url, RUDDER_BURST_TOKEN: granted.token };
    let uploadMs = 0;
    if (opts.sync) {
      const started = performance.now();
      const code = await rsync(uploadArgs({ root: repo.root, key, git: opts.git, exclude: opts.exclude }, rsh), rsyncEnv);
      if (code !== 0) throw new BurstError(`upload failed (rsync exited ${code})`);
      uploadMs = performance.now() - started;
      process.stderr.write(`rudder-burst: uploaded in ${(uploadMs / 1000).toFixed(1)}s\n`);
    }
    let result;
    try {
      result = await execRemote(granted, { key, cwd: repo.rel, command, env: opts.env, pull: opts.pull }, { signal: abort.signal });
    } catch (error) {
      if (interrupted) return 130;
      throw error;
    }
    if (result.code === 0 && result.missing >= 0) {
      throw new BurstError(`build passed but could not pull ${opts.pull[result.missing]} (missing on builder)`);
    }
    const pullStart = performance.now();
    for (const pulled of opts.pull) {
      const { dest, args } = pullArgs({ root: repo.root, key }, pulled, rsh);
      fs.mkdirSync(dest, { recursive: true });
      const code = await rsync(args, rsyncEnv);
      if (code !== 0) {
        if (result.code === 0) throw new BurstError(`build passed but could not pull ${pulled} (rsync exited ${code})`);
        process.stderr.write(`rudder-burst: could not pull ${pulled} (rsync exited ${code})\n`);
      }
    }
    const code = result.code ?? (result.signal ? 128 + 9 : 1);
    const done = performance.now();
    const sec = (ms) => (ms / 1000).toFixed(1);
    const queueMs = granted.queueMs;
    const estimate = rate === undefined ? "" : `, estimated lease compute USD ${((done - acquired) * Number(rate) / 3_600_000).toFixed(5)}`;
    process.stderr.write(`rudder-burst: finished in ${Number(result.seconds).toFixed(1)}s (exit ${code}, queued ${sec(queueMs)}s, provisioning ${sec(Math.max(0, acquired - requested - queueMs))}s, pull ${sec(done - pullStart)}s, builder held ${sec(done - acquired)}s, total ${sec(done - requested)}s${estimate})\n`);
    if (fingerprint) await remember(socketPath, fingerprint, false, code, result.seconds * 1000, uploadMs);
    return code;
  } finally {
    clearInterval(renew);
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    await brokerRequest(socketPath, "POST", `/leases/${granted.leaseId}/release`).catch(() => undefined);
  }
}

/** rsync's remote shell: carry its stdio to the builder's rsync endpoint. */
function rsh(args, env = process.env) {
  let rest = args;
  if (rest[0] === "-l") rest = rest.slice(2);
  const remote = rest.slice(1);
  const url = builderUrl(env.RUDDER_BURST_URL, "/v1/rsync");
  const headers = {
    authorization: `Bearer ${env.RUDDER_BURST_TOKEN || ""}`,
    "x-rudder-rsync-argv": Buffer.from(JSON.stringify(remote)).toString("base64url"),
  };
  if (url.pathname.startsWith("/api/rudder/builder-relay/")) {
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(url, { headers, perMessageDeflate: false, handshakeTimeout: 15_000, maxPayload: 256 * 1024 });
    const wire = createWebSocketStream(ws);
    wire.pipe(process.stdout, { end: false });
    wire.on("error", (error) => {
      process.stderr.write(`rudder-burst: rsync relay: ${error.message}\n`);
      process.exitCode = 1;
    });
    ws.on("close", (code) => {
      process.stdin.destroy();
      if (code !== 1000 && code !== 1005) process.exitCode = 1;
    });
    ws.once("open", async () => {
      try {
        for await (const data of process.stdin) {
          await new Promise((resolve, reject) => ws.send(data, (error) => error ? reject(error) : resolve()));
        }
        if (ws.readyState === WebSocket.OPEN) ws.send("eof");
      } catch {
        if (ws.readyState === WebSocket.OPEN) ws.terminate();
      }
    });
    return;
  }
  const req = http.request(url, {
    headers: {
      connection: "Upgrade",
      upgrade: RSYNC_UPGRADE,
      ...headers,
    },
  });
  req.on("upgrade", (_res, socket, head) => {
    if (head.length) process.stdout.write(head);
    process.stdin.pipe(socket);
    socket.pipe(process.stdout);
    socket.on("close", () => process.stdout.write("", () => process.exit(0)));
    socket.on("error", () => process.exit(1));
  });
  req.on("response", (res) => {
    process.stderr.write(`rudder-burst: the builder refused rsync (HTTP ${res.statusCode})\n`);
    process.exit(1);
  });
  req.on("error", (error) => {
    process.stderr.write(`rudder-burst: ${error.message}\n`);
    process.exit(1);
  });
  req.end();
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const argv = process.argv.slice(2);
  if (argv[0] === "--rsh") {
    rsh(argv.slice(1));
  } else {
    main(argv).then((code) => process.exit(code), (error) => {
      process.stderr.write(error.code === 0 ? `${error.message}\n` : `rudder-burst: ${error.message}\n`);
      process.exit(error instanceof BurstError ? error.code : EXIT.failed);
    });
  }
}
