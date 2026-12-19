// A home on an external host (v4.2): the control plane's host switch, fence,
// refusals and update RPC against the real server with a fake Fly API that
// must never hear about the home (cloud/src/home-host.ts, server.ts); the
// worker's desired.json (cloud/worker/home-host.mjs); the host scripts with a
// fake docker (cloud/host/); and the CLI's pure parts (src/cloud-host.ts).
import { test as nodeTest } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";

import { createHostUpdates, hostInfo, hostUpdatePath, hostUpdateReasonPath, homeUpdateRequestPath, homeUpdateStatusPath, offeredHomeUpdate, readHostUpdateFailure, takeHomeUpdateRequest, validHostImage, validWorkerToken, withdrawHostUpdate, workerTokenHash, writeHomeUpdateStatus, writeHostUpdate } from "../cloud/worker/home-host.mjs";
import { HOST_FILES, copyFromFlySteps, hostFilesDir, parseHostArgs, renderHomeEnv, validImage } from "../dist/cloud-host.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const cloudDir = path.join(repoRoot, "cloud");
const hostDir = path.join(cloudDir, "host");
const builtHomeHost = new URL("../cloud/dist/home-host.js", import.meta.url);
const lib = fs.existsSync(builtHomeHost) ? await import(builtHomeHost.href) : null;
const libTest = lib ? nodeTest : (name, fn) => nodeTest(name, { skip: "cloud not built" }, fn);
const cloudReady =
  fs.existsSync(path.join(cloudDir, "dist", "server.js")) &&
  fs.existsSync(path.join(cloudDir, "node_modules", "better-sqlite3"));
const serverTest = cloudReady
  ? nodeTest
  : (name, fn) => nodeTest(name, { skip: "cloud not built (npm --prefix cloud install && npm --prefix cloud run build)" }, fn);
const Database = cloudReady ? createRequire(path.join(cloudDir, "package.json"))("better-sqlite3") : null;

const tokenHash = (token) => createHash("sha256").update(token).digest("hex").slice(0, 32);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const OLD_IMAGE = "registry.fly.io/workers:old";
const NEW_IMAGE = "registry.fly.io/workers:new";
const tmpdir = (prefix) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));

async function waitFor(fn, { timeout = 8000, interval = 50 } = {}) {
  const start = Date.now();
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch {
      // keep polling
    }
    if (Date.now() - start > timeout) throw new Error("waitFor timed out");
    await sleep(interval);
  }
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function bootServer(t, extraEnv) {
  const port = await freePort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-host-test-"));
  const dbPath = path.join(dataDir, "state.sqlite");
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [path.join(cloudDir, "dist", "server.js")], {
    cwd: cloudDir,
    env: {
      ...process.env,
      PORT: String(port),
      BETTER_AUTH_URL: base,
      BETTER_AUTH_SECRET: "test-secret-test-secret",
      RUDDER_CLOUD_DATA_DIR: dataDir,
      RUDDER_CLOUD_DB: dbPath,
      RUDDER_CLOUD_PERSIST_STATE: "0",
      RUDDER_S3_BUCKET: "",
      SLACK_BOT_TOKEN: "",
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout.on("data", (d) => { log += d.toString(); });
  child.stderr.on("data", (d) => { log += d.toString(); });
  t.after(() => {
    child.kill("SIGKILL");
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  await waitFor(async () => (await fetch(`${base}/health`).catch(() => null))?.ok);
  await waitFor(() => fs.existsSync(dbPath));
  await sleep(150);
  return { port, base, dbPath, log: () => log };
}

serverTest("an external home never touches Fly while it lives: switch, fence, refusals, update RPC, deletion and back", async (t) => {
  const flyCalls = [];
  const fly = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    flyCalls.push({ method: req.method, url: req.url });
    if (req.method === "POST" && req.url === "/v1/apps/workers/machines") {
      res.end(JSON.stringify({ id: "m-new", state: "started" }));
      return;
    }
    res.end("{}");
  });
  await new Promise((resolve) => fly.listen(0, "127.0.0.1", resolve));
  t.after(() => { fly.closeAllConnections(); fly.close(); });
  const bootedAt = Date.now();
  const { port, base, dbPath, log } = await bootServer(t, {
    FLY_API_TOKEN: "fly-fixture-only",
    FLY_API_HOSTNAME: `http://127.0.0.1:${fly.address().port}`,
    RUDDER_FLY_APP_NAME: "workers",
    RUDDER_WORKER_IMAGE: NEW_IMAGE,
    // Only so starting a Fly home passes its configuration check; homes keep no snapshots.
    RUDDER_S3_BUCKET: "rudder-host-fixture-bucket",
    RUDDER_HOME_IDLE_UPDATE_MS: "1",
    RUDDER_HOME_UPDATE_SWEEP_MS: "1000",
    // The idle stop sweep runs every 10 s and would stop a 1 ms idle Fly home.
    RUDDER_WORKSPACE_IDLE_MS: "60000",
    RUDDER_WORKSPACE_SWEEP_MS: "10000",
    RUDDER_HOME_IDLE_MS: "1",
  });
  const old = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const db = new Database(dbPath);
  t.after(() => db.close());
  const insertToken = db.prepare("insert into rudder_tokens (token_hash, account_id, email, created_at, last_used_at) values (?,?,?,?,?)");
  const insertRow = db.prepare(`
    insert into rudder_workspaces (id, account_id, workspace_key, repo_name, status, machine_id, volume_id, worker_token_hash,
      source_kind, repo_url, home_id, created_at, updated_at, last_activity_at)
    values (@id, @account, @key, @name, 'running', @machine, @volume, @hash, @kind, @url, @home, @old, @old, @old)
  `);
  const tokenA = "rdrw_host_fixture_a_old_token";
  const tokenB = "rdrw_host_fixture_b_old_token";
  for (const [account, cli] of [["acct-a", "rdr_host_cli_a"], ["acct-b", "rdr_host_cli_b"]]) {
    insertToken.run(tokenHash(cli), account, `${account}@example.com`, old, old);
  }
  insertRow.run({ id: "home-a", account: "acct-a", key: "home", name: "home", machine: "m-a", volume: "vol-a", hash: tokenHash(tokenA), kind: "home", url: null, home: null, old });
  insertRow.run({ id: "repo-a", account: "acct-a", key: "home:a/b", name: "b", machine: null, volume: null, hash: tokenHash(tokenA), kind: "home-repo", url: "https://github.com/a/b.git", home: "home-a", old });
  insertRow.run({ id: "home-b", account: "acct-b", key: "home", name: "home", machine: "m-b", volume: "vol-b", hash: tokenHash(tokenB), kind: "home", url: null, home: null, old });

  const api = (cli) => (route, method = "GET", body) => fetch(`${base}${route}`, {
    method,
    headers: { authorization: `Bearer ${cli}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const a = api("rdr_host_cli_a");
  const b = api("rdr_host_cli_b");
  const row = (id) => db.prepare("select status, host_kind, machine_id, worker_token_hash as hash, worker_token_next_hash as next from rudder_workspaces where id = ?").get(id);
  const opens = (homeId, token) => new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/rudder/home/${homeId}/control`, { headers: { authorization: `Bearer ${token}` } });
    ws.on("open", () => { ws.close(); resolve(true); });
    ws.on("error", () => resolve(false));
  });
  // A fake supervisor: answers `update` with `reply`, records every RPC.
  const supervisor = async (homeId, token, reply) => {
    const rpcs = [];
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/rudder/home/${homeId}/control`, { headers: { authorization: `Bearer ${token}` } });
    t.after(() => ws.close());
    ws.on("message", (data) => {
      const message = JSON.parse(data.toString());
      if (message.type !== "rpc") return;
      rpcs.push(message);
      ws.send(JSON.stringify({ type: "rpc-result", id: message.id, ...reply(message) }));
    });
    await new Promise((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
    const publish = (image) => ws.send(JSON.stringify({
      type: "state",
      host: { kind: "external", image },
      projects: [{ workspaceId: "r", repo: "a/b", name: "b", agents: [{ id: "1", status: "done", asks: [] }] }],
    }));
    return { ws, rpcs, publish };
  };

  assert.equal((await a("/api/rudder/home/host", "POST", { kind: "aws" })).status, 400);
  assert.equal((await (await a("/api/rudder/home/host")).json()).hostKind, "fly");

  // Switch: a new token, handed out once in the env bundle with the image.
  const switched = await (await a("/api/rudder/home/host", "POST", { kind: "external" })).json();
  assert.equal(switched.hostKind, "external");
  assert.equal(switched.image, NEW_IMAGE);
  const { RUDDER_WORKER_TOKEN: hostToken, ...env } = switched.env;
  assert.deepEqual(env, {
    RUDDER_WORKSPACE_ID: "home-a",
    RUDDER_ACCOUNT_ID: "acct-a",
    RUDDER_CLOUD_URL: base,
    RUDDER_HOME: "1",
    RUDDER_REPO_NAME: "home",
    RUDDER_HOST_KIND: "external",
  });
  assert.match(hostToken, /^rdrw_[A-Za-z0-9_-]{40,}$/);
  assert.ok(validWorkerToken(hostToken), "the worker and host scripts accept the token shape");
  assert.equal(switched.home.hostKind, "external");
  assert.ok(!log().includes(hostToken), "the token is never logged");
  assert.deepEqual(row("home-a"), { status: "stopped", host_kind: "external", machine_id: "m-a", hash: tokenHash(hostToken), next: null });
  assert.equal(row("repo-a").hash, tokenHash(hostToken), "the home's repos move to the new token too");
  assert.equal(await opens("home-a", tokenA), false, "the Fly machine's token no longer connects");

  // Nothing to start from here, and nothing Fly-shaped to do.
  const offline = await a("/api/rudder/home/start", "POST", {});
  assert.equal(offline.status, 503);
  assert.match((await offline.json()).error, /external host is offline/);
  const region = await a("/api/rudder/home/region", "POST", { region: "iad" });
  assert.equal(region.status, 409);
  assert.match((await region.json()).error, /external host/);
  assert.equal((await a("/api/rudder/home/stop", "POST", {})).status, 409);
  assert.equal((await a("/api/rudder/workspace/home-a/stop", "POST", {})).status, 409);

  // The host's supervisor connecting is what makes the home running.
  const hostA = await supervisor("home-a", hostToken, () => ({ result: { ok: true } }));
  const summary = await waitFor(async () => {
    const { home } = await (await a("/api/rudder/home")).json();
    return home.connected && home.status === "running" ? home : null;
  });
  assert.equal(summary.hostKind, "external");
  assert.equal((await a("/api/rudder/home/start", "POST", {})).status, 200);

  // Idle on an older image: the update travels over the socket with a
  // replacement token accepted alongside the current one.
  hostA.publish(OLD_IMAGE);
  const update = await waitFor(() => hostA.rpcs.find((m) => m.method === "update"));
  assert.equal(update.params.image, NEW_IMAGE);
  assert.equal(update.params.whenIdle, true, "the home checks its agents again before its host restarts it");
  assert.ok(validWorkerToken(update.params.workerToken));
  assert.notEqual(update.params.workerToken, hostToken);
  await waitFor(() => row("home-a").next === tokenHash(update.params.workerToken));
  assert.equal(row("home-a").hash, tokenHash(hostToken));
  assert.ok(!log().includes(update.params.workerToken));
  assert.equal(await opens("home-a", update.params.workerToken), true, log());
  assert.deepEqual([row("home-a").hash, row("home-a").next], [tokenHash(update.params.workerToken), null]);
  hostA.publish(NEW_IMAGE);
  await sleep(1500);
  assert.equal(hostA.rpcs.filter((m) => m.method === "update").length, 1, "once is enough");

  // A Fly home switching drops the socket its machine holds. A refused
  // update leaves no pending token behind.
  const flyB = new WebSocket(`ws://127.0.0.1:${port}/api/rudder/home/home-b/control`, { headers: { authorization: `Bearer ${tokenB}` } });
  await new Promise((resolve) => flyB.once("open", resolve));
  const closed = new Promise((resolve) => flyB.once("close", resolve));
  const switchedB = await (await b("/api/rudder/home/host", "POST", { kind: "external" })).json();
  await closed;
  const hostB = await supervisor("home-b", switchedB.env.RUDDER_WORKER_TOKEN, () => ({ error: "update: this home is not on an external host" }));
  hostB.publish(OLD_IMAGE);
  await waitFor(() => hostB.rpcs.some((m) => m.method === "update"));
  await waitFor(() => log().includes("home-b external update failed"));
  assert.equal(row("home-b").next, null);
  assert.equal(row("home-b").hash, tokenHash(switchedB.env.RUDDER_WORKER_TOKEN));

  // Deleting an external home frees the Fly machine and volume it ran on
  // before the switch: its row was the last thing that knew about them.
  const deleted = await (await b("/api/rudder/workspace/home-b", "DELETE")).json();
  assert.equal(deleted.status, "deleted", JSON.stringify(deleted));
  assert.deepEqual(flyCalls.filter((call) => /m-b|vol-b/.test(call.url)), [
    { method: "DELETE", url: "/v1/apps/workers/machines/m-b?force=true" },
    { method: "DELETE", url: "/v1/apps/workers/volumes/vol-b" },
  ], log());

  // Through at least one idle stop sweep: not a single call about the home that stays.
  await sleep(Math.max(0, bootedAt + 11_500 - Date.now()));
  const touched = flyCalls.filter((call) => /m-a|vol-a/.test(call.url));
  assert.deepEqual(touched, [], log());

  // Back to Fly: the old machine goes, a new one on the same volume gets a
  // new token, and the external host is fenced.
  const back = await a("/api/rudder/home/host", "POST", { kind: "fly" });
  assert.equal(back.status, 200, log());
  assert.equal((await back.json()).hostKind, "fly");
  assert.ok(flyCalls.some((call) => call.method === "DELETE" && call.url.startsWith("/v1/apps/workers/machines/m-a")));
  assert.ok(flyCalls.some((call) => call.method === "POST" && call.url === "/v1/apps/workers/machines"));
  const after = row("home-a");
  assert.equal(after.host_kind, null);
  assert.equal(after.machine_id, "m-new");
  assert.notEqual(after.hash, tokenHash(update.params.workerToken));
  assert.equal(await opens("home-a", update.params.workerToken), false, "the external host's token stops working");
});

serverTest("a write to an external home waits out a dropped control link instead of failing as host offline", async (t) => {
  const { port, base, dbPath, log } = await bootServer(t, { RUDDER_HOME_IDLE_MS: String(60 * 60 * 1000) });
  const old = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const db = new Database(dbPath);
  t.after(() => db.close());
  const token = "rdrw_redial_fixture_token";
  db.prepare("insert into rudder_tokens (token_hash, account_id, email, created_at, last_used_at) values (?,?,?,?,?)")
    .run(tokenHash("rdr_redial_cli"), "acct-w", "w@example.com", old, old);
  const insert = db.prepare(`insert into rudder_workspaces (id, account_id, workspace_key, repo_name, status, host_kind, worker_token_hash,
      source_kind, repo_url, home_id, created_at, updated_at, last_activity_at)
    values (@id, 'acct-w', @key, @name, 'running', @host, @hash, @kind, @url, @home, @old, @old, @old)`);
  insert.run({ id: "home-w", key: "home", name: "home", host: "external", hash: tokenHash(token), kind: "home", url: null, home: null, old });
  insert.run({ id: "repo-w", key: "home:a/b", name: "b", host: null, hash: tokenHash(token), kind: "home-repo", url: "https://github.com/a/b.git", home: "home-w", old });
  const connect = async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/rudder/home/home-w/control`, { headers: { authorization: `Bearer ${token}` } });
    t.after(() => ws.close());
    ws.on("message", (data) => {
      const message = JSON.parse(data.toString());
      if (message.type === "rpc") ws.send(JSON.stringify({ type: "rpc-result", id: message.id, result: { synced: message.method } }));
    });
    await new Promise((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
    return ws;
  };
  const sync = () => fetch(`${base}/api/rudder/home/sync`, {
    method: "POST",
    headers: { authorization: "Bearer rdr_redial_cli", "content-type": "application/json" },
    body: JSON.stringify({ repos: [] }),
  });
  const first = await connect();
  assert.equal((await sync()).status, 200, log());

  // The link drops; the supervisor redials 3 s later (worker/home.mjs connectControl).
  const gone = new Promise((resolve) => first.once("close", resolve));
  first.close();
  await gone;
  const startedAt = Date.now();
  const pending = sync();
  await sleep(3000);
  await connect();
  const res = await pending;
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  assert.ok(Date.now() - startedAt >= 3000, "the write waited for the redial");
  assert.deepEqual(body.results, [{ repo: "a/b", report: { synced: "sync" } }]);
});

serverTest("a busy home asks to update now: Cloud offers the newer image, then updates it at once", async (t) => {
  const { port, dbPath, log } = await bootServer(t, {
    RUDDER_WORKER_IMAGE: NEW_IMAGE,
    // The idle update must never be what moves this home.
    RUDDER_HOME_IDLE_UPDATE_MS: String(60 * 60 * 1000),
    RUDDER_HOME_UPDATE_SWEEP_MS: "1000",
    RUDDER_HOME_IDLE_MS: String(60 * 60 * 1000),
  });
  const old = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const db = new Database(dbPath);
  t.after(() => db.close());
  const token = "rdrw_update_now_fixture_token";
  db.prepare(`insert into rudder_workspaces (id, account_id, workspace_key, repo_name, status, host_kind, worker_token_hash,
      source_kind, created_at, updated_at, last_activity_at)
    values ('home-n', 'acct-n', 'home', 'home', 'running', 'external', ?, 'home', ?, ?, ?)`).run(tokenHash(token), old, old, old);
  const row = () => db.prepare("select worker_token_hash as hash, worker_token_next_hash as next from rudder_workspaces where id = 'home-n'").get();

  const messages = [];
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/rudder/home/home-n/control`, { headers: { authorization: `Bearer ${token}` } });
  t.after(() => ws.close());
  ws.on("message", (data) => {
    const message = JSON.parse(data.toString());
    messages.push(message);
    if (message.type === "rpc") ws.send(JSON.stringify({ type: "rpc-result", id: message.id, result: { ok: true } }));
  });
  await new Promise((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
  // An agent is working, so the idle rule would wait.
  ws.send(JSON.stringify({
    type: "state",
    host: { kind: "external", image: OLD_IMAGE },
    projects: [{ workspaceId: "r", repo: "a/b", name: "b", agents: [{ id: "1", status: "working", asks: [] }] }],
  }));
  const offer = await waitFor(() => messages.find((m) => m.type === "update-available"));
  assert.deepEqual([offer.current, offer.target], [OLD_IMAGE, NEW_IMAGE]);
  await sleep(1500);
  assert.ok(!messages.some((m) => m.type === "rpc" && m.method === "update"), "busy: no idle update");

  ws.send(JSON.stringify({ type: "update-now" }));
  const update = await waitFor(() => messages.find((m) => m.type === "rpc" && m.method === "update"));
  assert.equal(update.params.image, NEW_IMAGE);
  assert.equal(update.params.whenIdle, false, "the user said to restart busy agents");
  assert.ok(validWorkerToken(update.params.workerToken));
  assert.deepEqual(await waitFor(() => messages.find((m) => m.type === "update-now-result")), { type: "update-now-result", ok: true });
  assert.deepEqual(row(), { hash: tokenHash(token), next: tokenHash(update.params.workerToken) });
  assert.ok(!log().includes(update.params.workerToken));

  // A second press while that one is on its way is refused, not repeated.
  const updates = () => messages.filter((m) => m.type === "rpc" && m.method === "update");
  const results = () => messages.filter((m) => m.type === "update-now-result");
  ws.send(JSON.stringify({ type: "update-now" }));
  const refused = await waitFor(() => results()[1]);
  assert.equal(refused.ok, false);
  assert.match(refused.error, /already on its way/);
  assert.equal(updates().length, 1);

  // The host could not apply it, and the home reports that with the hash of
  // the token it carried. A report about another token changes nothing.
  ws.send(JSON.stringify({ type: "update-failed", tokenHash: tokenHash("rdrw_an_older_request_token"), reason: "old" }));
  ws.send(JSON.stringify({ type: "update-now" }));
  assert.equal((await waitFor(() => results()[2])).ok, false, "a report about another token changes nothing");
  const reason = "docker pull was refused by registry.fly.io; log this host in again (sudo docker login registry.fly.io)";
  ws.send(JSON.stringify({ type: "update-failed", tokenHash: tokenHash(update.params.workerToken), reason }));
  await waitFor(() => row().next === null);
  assert.equal(row().hash, tokenHash(token), "the old token keeps working");
  assert.equal(db.prepare("select update_error as error from rudder_workspaces where id = 'home-n'").get().error, reason);
  assert.match(log(), /home-n update failed on its host: docker pull was refused/);

  // So the next press goes at once.
  ws.send(JSON.stringify({ type: "update-now" }));
  const retry = await waitFor(() => updates()[1]);
  assert.equal((await waitFor(() => results()[3])).ok, true);
  assert.deepEqual(row(), { hash: tokenHash(token), next: tokenHash(retry.params.workerToken) });

  // An update nobody reports (a host or home from before 4.2.9) stops
  // blocking once its token is older than 20 minutes; the next press replaces it.
  db.prepare("update rudder_workspaces set worker_token_next_at = ? where id = 'home-n'").run(new Date(Date.now() - 21 * 60_000).toISOString());
  ws.send(JSON.stringify({ type: "update-now" }));
  const third = await waitFor(() => updates()[2]);
  assert.equal((await waitFor(() => results()[4])).ok, true);
  assert.deepEqual(row(), { hash: tokenHash(token), next: tokenHash(third.params.workerToken) });
  assert.ok(![retry, third].some((m) => log().includes(m.params.workerToken)));

  // The home took a request back before its host applied it (an agent got
  // busy during the pull): its token stops blocking the next update, and
  // nothing is shown as failed.
  ws.send(JSON.stringify({ type: "update-withdrawn", tokenHash: tokenHash("rdrw_an_older_request_token") }));
  ws.send(JSON.stringify({ type: "update-withdrawn", tokenHash: tokenHash(third.params.workerToken) }));
  await waitFor(() => row().next === null);
  assert.equal(row().hash, tokenHash(token));
  assert.equal(db.prepare("select update_error as error from rudder_workspaces where id = 'home-n'").get().error, null);
  assert.match(log(), /home-n took its idle update back/);
});

serverTest("Update now from the app: versions, asking before it interrupts agents, the same update, why one failed", async (t) => {
  const OLD = "registry.fly.io/workers:5.0.5";
  const NEW = "registry.fly.io/workers:5.0.10";
  const { port, base, dbPath } = await bootServer(t, {
    RUDDER_WORKER_IMAGE: NEW,
    // Only the app's request may move this home.
    RUDDER_HOME_IDLE_UPDATE_MS: String(60 * 60 * 1000),
    RUDDER_HOME_IDLE_MS: String(60 * 60 * 1000),
  });
  const old = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const db = new Database(dbPath);
  t.after(() => db.close());
  const token = "rdrw_app_update_fixture_token";
  db.prepare("insert into rudder_tokens (token_hash, account_id, email, created_at, last_used_at) values (?,?,?,?,?)")
    .run(tokenHash("rdr_app_update_cli"), "acct-u", "u@example.com", old, old);
  const insert = db.prepare(`insert into rudder_workspaces (id, account_id, workspace_key, repo_name, status, host_kind, worker_token_hash,
      source_kind, repo_url, home_id, created_at, updated_at, last_activity_at)
    values (@id, 'acct-u', @key, @name, 'running', @host, @hash, @kind, @url, @home, @old, @old, @old)`);
  insert.run({ id: "home-u", key: "home", name: "home", host: "external", hash: tokenHash(token), kind: "home", url: null, home: null, old });
  // The All agents chat's hidden project (server.ts COORDINATOR_SLUG).
  insert.run({ id: "repo-all", key: "home:~rudder/rudder-all-agents", name: "rudder-all-agents", host: null, hash: tokenHash(token), kind: "home-repo", url: "local:rudder-all-agents", home: "home-u", old });
  const app = (route, body) => fetch(`${base}${route}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: "Bearer rdr_app_update_cli", "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const state = async () => (await app("/api/app/state")).json();

  // A home on 5.0.5: it serves the chat but does not mark it, and lacks `usage`.
  const connect = async (workerToken) => {
    const messages = [];
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/rudder/home/home-u/control`, { headers: { authorization: `Bearer ${workerToken}` } });
    t.after(() => ws.close());
    ws.on("message", (data) => {
      const message = JSON.parse(data.toString());
      messages.push(message);
      if (message.type !== "rpc") return;
      const reply = message.method === "usage" ? { error: "unknown method usage" } : { result: { ok: true } };
      ws.send(JSON.stringify({ type: "rpc-result", id: message.id, ...reply }));
    });
    await new Promise((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
    const publish = (image, { working = false, marked = false } = {}) => ws.send(JSON.stringify({
      type: "state",
      host: { kind: "external", image },
      projects: [
        { workspaceId: "repo-all", name: "rudder-all-agents", dashboard: "running", agents: [], ...(marked ? { coordinator: true } : {}) },
        { workspaceId: "r", name: "b", agents: [{ id: "1", status: working ? "working" : "done", asks: [] }] },
      ],
    }));
    return { ws, messages, publish, updates: () => messages.filter((m) => m.type === "rpc" && m.method === "update") };
  };
  const home = await connect(token);
  home.publish(OLD, { working: true });
  const before = await waitFor(async () => { const s = await state(); return s.home?.version ? s : null; });
  assert.deepEqual([before.home.version, before.home.updateTo, before.home.updating], ["5.0.5", "5.0.10", false]);
  assert.equal(before.coordinator.failureReason, "Your cloud machine runs Rudder 5.0.5. The All agents chat needs a newer version.");
  assert.deepEqual([before.coordinator.dashboard, before.coordinator.needsUpdate], ["failed", true]);
  const usage = await app("/api/app/usage");
  assert.equal(usage.status, 400);
  assert.deepEqual(await usage.json(), { error: "Your cloud machine runs Rudder 5.0.5, which does not have this yet.", needsUpdate: true });

  // An agent is working: nothing happens until the user says to interrupt it.
  const refused = await app("/api/app/home/update", {});
  assert.equal(refused.status, 409);
  assert.match((await refused.json()).error, /^1 agent is working or waiting on you, and updating restarts it$/);
  await sleep(300);
  assert.equal(home.updates().length, 0);

  const started = await app("/api/app/home/update", { interrupt: true });
  assert.equal(started.status, 200);
  assert.equal((await started.json()).home.updating, true);
  const first = await waitFor(() => home.updates()[0]);
  assert.equal(first.params.image, NEW);
  assert.equal((await state()).home.updating, true);
  const again = await app("/api/app/home/update", { interrupt: true });
  assert.equal(again.status, 409);
  assert.match((await again.json()).error, /already on its way/);

  // The host could not apply it: the app gets the reason and can try again.
  const reason = "docker pull was refused by registry.fly.io; log this host in again (sudo docker login registry.fly.io)";
  home.ws.send(JSON.stringify({ type: "update-failed", tokenHash: tokenHash(first.params.workerToken), reason }));
  const failed = await waitFor(async () => { const s = await state(); return s.home.updateError ? s.home : null; });
  assert.deepEqual([failed.updating, failed.updateError], [false, reason]);

  // Idle now: no interrupt needed, and the old reason goes with the new attempt.
  home.publish(OLD);
  await sleep(200);
  assert.equal((await app("/api/app/home/update", {})).status, 200);
  const second = await waitFor(() => home.updates()[1]);
  const during = (await state()).home;
  assert.deepEqual([during.updating, during.updateError], [true, null]);

  // The host applies it: the home connects on the new version with the new token.
  const updated = await connect(second.params.workerToken);
  updated.publish(NEW, { marked: true });
  const after = await waitFor(async () => { const s = await state(); return s.home.version === "5.0.10" && s.home.stateLive ? s : null; });
  assert.deepEqual([after.home.updateTo, after.home.updating, after.home.updateError], [null, false, null]);
  assert.equal(after.coordinator.needsUpdate, undefined);
  assert.equal(after.coordinator.failureReason, null);
  assert.equal(after.coordinator.dashboard, "running");
});

serverTest("an external home on the Fly registry stays there; one elsewhere is offered the image-only app", async (t) => {
  const FLY = "registry.fly.io/rudder-workers-exla";
  const IMAGES = "registry.fly.io/rudder-worker-images";
  // Rudder stopped publishing this copy; a host still on it gets the image-only app.
  const GHCR = "ghcr.io/exla-ai/rudder-worker";
  const { port, base, dbPath } = await bootServer(t, {
    RUDDER_WORKER_IMAGE: `${FLY}:4.2.9`,
    RUDDER_HOME_IDLE_UPDATE_MS: String(60 * 60 * 1000),
    RUDDER_HOME_IDLE_MS: String(60 * 60 * 1000),
  });
  const old = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const db = new Database(dbPath);
  t.after(() => db.close());
  const token = "rdrw_ghcr_offer_fixture_token";
  db.prepare("insert into rudder_tokens (token_hash, account_id, email, created_at, last_used_at) values (?,?,?,?,?)")
    .run(tokenHash("rdr_ghcr_cli"), "acct-g", "g@example.com", old, old);
  db.prepare(`insert into rudder_workspaces (id, account_id, workspace_key, repo_name, status, host_kind, worker_token_hash,
      source_kind, created_at, updated_at, last_activity_at)
    values ('home-g', 'acct-g', 'home', 'home', 'running', 'external', ?, 'home', ?, ?, ?)`).run(tokenHash(token), old, old, old);

  // A new host is set up on the image-only Fly app.
  const host = await (await fetch(`${base}/api/rudder/home/host`, { headers: { authorization: "Bearer rdr_ghcr_cli" } })).json();
  assert.equal(host.image, `registry.fly.io/rudder-worker-images:4.2.9`);

  const messages = [];
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/rudder/home/home-g/control`, { headers: { authorization: `Bearer ${token}` } });
  t.after(() => ws.close());
  ws.on("message", (data) => {
    const message = JSON.parse(data.toString());
    messages.push(message);
    if (message.type === "rpc") ws.send(JSON.stringify({ type: "rpc-result", id: message.id, result: { ok: true } }));
  });
  await new Promise((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
  const publish = (image) => ws.send(JSON.stringify({
    type: "state",
    host: { kind: "external", image },
    projects: [{ workspaceId: "r", repo: "a/b", name: "b", agents: [{ id: "1", status: "working", asks: [] }] }],
  }));
  const offers = () => messages.filter((m) => m.type === "update-available");

  publish(`${FLY}:4.2.0`);
  assert.equal((await waitFor(() => offers()[0])).target, `${FLY}:4.2.9`, "an old host keeps its registry");
  publish(`${GHCR}:4.2.8`);
  assert.deepEqual(await waitFor(() => offers()[1]), { type: "update-available", current: `${GHCR}:4.2.8`, target: `${IMAGES}:4.2.9` });

  ws.send(JSON.stringify({ type: "update-now" }));
  const update = await waitFor(() => messages.find((m) => m.type === "rpc" && m.method === "update"));
  assert.equal(update.params.image, `${IMAGES}:4.2.9`);
  assert.equal((await waitFor(() => messages.find((m) => m.type === "update-now-result"))).ok, true);
});

nodeTest("the home keeps an update status for its dashboards and takes their requests once", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-home-update-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const offer = { current: OLD_IMAGE, target: NEW_IMAGE };
  const available = offeredHomeUpdate(null, offer);
  assert.deepEqual(available, { current: OLD_IMAGE, target: NEW_IMAGE, state: "available", error: null });
  assert.equal(offeredHomeUpdate(available, { current: NEW_IMAGE, target: NEW_IMAGE }).state, "current");
  assert.equal(offeredHomeUpdate(available, { current: null, target: NEW_IMAGE }).state, "current", "an unknown image is left alone");
  // A request on its way, or one that failed, holds for the same target only.
  const failed = { ...available, state: "failed", error: "no" };
  assert.deepEqual(offeredHomeUpdate(failed, offer), failed);
  assert.equal(offeredHomeUpdate({ ...available, state: "requested" }, offer).state, "requested");
  assert.equal(offeredHomeUpdate({ ...failed, target: "registry.fly.io/workers:older" }, offer).state, "available");

  writeHomeUpdateStatus(dir, available);
  const written = JSON.parse(fs.readFileSync(homeUpdateStatusPath(dir), "utf8"));
  assert.equal(written.state, "available");
  assert.ok(written.at);
  assert.deepEqual(fs.readdirSync(dir), ["status.json"], "no temp file left behind");
  assert.equal(takeHomeUpdateRequest(dir), false);
  fs.writeFileSync(homeUpdateRequestPath(dir), "{}");
  assert.equal(takeHomeUpdateRequest(dir), true);
  assert.equal(takeHomeUpdateRequest(dir), false, "once per request");
});

libTest("home-host.ts: host kind, env bundle, refusals and the update decision", () => {
  assert.equal(lib.homeHostKind(null), "fly");
  assert.equal(lib.homeHostKind("fly"), "fly");
  assert.equal(lib.homeHostKind("external"), "external");
  assert.equal(lib.homeHostKind("EXTERNAL"), "fly");
  assert.equal(lib.parseHomeHostKind("external"), "external");
  assert.equal(lib.parseHomeHostKind("aws"), null);
  assert.deepEqual(Object.keys(lib.homeHostEnv({ homeId: "h", accountId: "a", workerToken: "rdrw_x", cloudUrl: "https://c" })).sort(), [
    "RUDDER_ACCOUNT_ID", "RUDDER_CLOUD_URL", "RUDDER_HOME", "RUDDER_HOST_KIND", "RUDDER_REPO_NAME", "RUDDER_WORKER_TOKEN", "RUDDER_WORKSPACE_ID",
  ]);
  for (const action of ["region", "stop", "resize"]) {
    assert.match(lib.externalHomeRefusal(action), /external host/);
  }
  const decide = (reportedImage, pendingNextToken = false) => lib.externalHomeNeedsUpdate({ reportedImage, targetImage: NEW_IMAGE, pendingNextToken });
  assert.equal(decide(OLD_IMAGE), true);
  assert.equal(decide(NEW_IMAGE), false);
  assert.equal(decide(OLD_IMAGE, true), false, "a pending token is still unresolved");
  assert.equal(decide(null), false, "a home that never said what it runs is left alone");
  assert.equal(lib.externalHomeNeedsUpdate({ reportedImage: OLD_IMAGE, targetImage: "", pendingNextToken: false }), false);
  const FLY = "registry.fly.io/rudder-workers-exla";
  const GHCR = "ghcr.io/exla-ai/rudder-worker";
  const IMAGES = "registry.fly.io/rudder-worker-images";
  assert.equal(lib.externalHomeImage(`${FLY}:4.2.9`, `${GHCR}:4.2.8`), `${IMAGES}:4.2.9`, "Rudder no longer publishes to GHCR");
  assert.equal(lib.externalHomeImage(`${FLY}:4.2.9`, `${FLY}:4.2.0`), `${FLY}:4.2.9`);
  assert.equal(lib.externalHomeImage(`${FLY}:4.2.9@sha256:abc`, `${IMAGES}:4.2.8@sha256:def`), `${IMAGES}:4.2.9`);
  assert.equal(lib.externalHomeImage(`${IMAGES}:4.2.9`, `${FLY}:4.2.0`), `${FLY}:4.2.9`);
  assert.equal(lib.externalHomeImage(`${FLY}:4.2.9`), `${IMAGES}:4.2.9`, "a new host gets the image-only app");
  assert.equal(lib.externalHomeImage(`${FLY}:4.2.9`, "localhost:5000/mine:1"), `${IMAGES}:4.2.9`);
  assert.equal(lib.externalHomeImage(`${FLY}:4.2.10`, `${IMAGES}:4.2.9`), `${IMAGES}:4.2.10`, "a host on it stays there");
  assert.equal(lib.externalHomeImage(NEW_IMAGE, OLD_IMAGE), NEW_IMAGE, "a dev Cloud's own image is sent as it is");
  assert.equal(lib.imageRepository("localhost:5000/a/b:1@sha256:x"), "localhost:5000/a/b");
});

nodeTest("the worker writes desired.json atomically, 0600, and only with sane values", () => {
  const volume = tmpdir("rudder-host-volume-");
  const token = "rdrw_worker_fixture_token_0123456789";
  const file = writeHostUpdate({ volume, image: NEW_IMAGE, workerToken: token });
  assert.equal(file, hostUpdatePath(volume));
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
  const desired = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(desired.image, NEW_IMAGE);
  assert.equal(desired.workerToken, token);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ["desired.json"], "no temp file left behind");
  for (const image of ["", "a b", "img;rm -rf /", "$(id)", "-oops"]) {
    assert.throws(() => writeHostUpdate({ volume, image, workerToken: token }), /image/);
  }
  for (const workerToken of ["", "rdr_user_token_0123456789", "rdrw_short", "rdrw_$(id)0123456789abc", 42]) {
    assert.throws(() => writeHostUpdate({ volume, image: NEW_IMAGE, workerToken }), /workerToken/);
  }
  assert.ok(validHostImage("registry.fly.io/rudder-workers-exla:4.2.0@sha256:abc"));
  assert.deepEqual(hostInfo({}), { kind: "fly", image: null });
  assert.deepEqual(hostInfo({ FLY_IMAGE_REF: OLD_IMAGE }), { kind: "fly", image: OLD_IMAGE });
  assert.deepEqual(hostInfo({ RUDDER_HOST_KIND: "external", RUDDER_HOST_IMAGE: NEW_IMAGE }), { kind: "external", image: NEW_IMAGE });
});

nodeTest("an idle update waits for the home's own agents and is taken back if one starts", (t) => {
  const volume = tmpdir("rudder-host-volume-");
  t.after(() => fs.rmSync(volume, { recursive: true, force: true }));
  let busy = 1;
  const withdrawn = [];
  const updates = createHostUpdates({ volume, busyAgents: () => busy, withdrawn: (hash, why) => withdrawn.push([hash, why]) });
  const token = "rdrw_idle_update_token_0123456789";
  const file = hostUpdatePath(volume);

  // Cloud saw it idle, but an agent here is working: refused, nothing written.
  assert.throws(() => updates.request({ image: NEW_IMAGE, workerToken: token, whenIdle: true }), /1 agent is working or waiting on an answer/);
  assert.ok(!fs.existsSync(file));

  busy = 0;
  updates.request({ image: NEW_IMAGE, workerToken: token, whenIdle: true });
  updates.check();
  assert.ok(fs.existsSync(file), "still idle: the host applies it");
  busy = 2;
  updates.check();
  assert.ok(!fs.existsSync(file), "an agent started during the pull");
  assert.deepEqual(withdrawn, [[workerTokenHash(token), "2 agents started working"]]);
  updates.check();
  assert.equal(withdrawn.length, 1, "told once");

  // A message or task for an agent, before any row shows it working.
  busy = 0;
  updates.request({ image: NEW_IMAGE, workerToken: token, whenIdle: true });
  updates.beforeRequest();
  assert.ok(!fs.existsSync(file));
  assert.deepEqual(withdrawn[1], [workerTokenHash(token), "a request came in for an agent"]);
  updates.beforeRequest();
  assert.equal(withdrawn.length, 2, "nothing left to take back");

  // The host took the request first: nothing to take back, Cloud is not told.
  updates.request({ image: NEW_IMAGE, workerToken: token, whenIdle: true });
  fs.rmSync(file);
  busy = 1;
  updates.check();
  assert.equal(withdrawn.length, 2);

  // Update now restarts busy agents as the user asked, and stays requested.
  updates.request({ image: NEW_IMAGE, workerToken: token, whenIdle: false });
  updates.check();
  updates.beforeRequest();
  assert.ok(fs.existsSync(file));
  assert.equal(withdrawn.length, 2);
});

// A stand-in docker that logs its argv and answers from FAKE_* variables.
function fakeHost() {
  const root = tmpdir("rudder-host-scripts-");
  const bin = path.join(root, "bin");
  const conf = path.join(root, "conf");
  const data = path.join(root, "data");
  fs.mkdirSync(bin);
  fs.mkdirSync(conf);
  fs.mkdirSync(data);
  const dockerLog = path.join(root, "docker.log");
  fs.writeFileSync(path.join(bin, "docker"), `#!/bin/sh
printf '%s\\n' "$*" >> "${dockerLog}"
case "$1" in
  inspect) [ -n "\${FAKE_INSPECT:-}" ] || exit 1; printf '%s\\n' "$FAKE_INSPECT" ;;
  container) [ "\${FAKE_EXISTS:-0}" = 1 ] ;;
  images) [ -z "\${FAKE_IMAGES:-}" ] || printf '%s\\n' $FAKE_IMAGES ;;
  pull) [ "\${FAKE_PULL_FAIL:-0}" != 1 ] || { echo 'Error response from daemon: Head "https://registry.fly.io/v2/workers/manifests/4.2.1": unauthorized: authentication required' >&2; exit 1; }
    [ -z "\${FAKE_DURING_PULL:-}" ] || "$FAKE_DURING_PULL" ;;
esac
`, { mode: 0o755 });
  const startLog = path.join(root, "start.log");
  const start = path.join(bin, "fake-start");
  fs.writeFileSync(start, `#!/bin/sh\necho started >> "${startLog}"\n`, { mode: 0o755 });
  const run = (script, args = [], env = {}) => spawnSync(path.join(hostDir, script), args, {
    encoding: "utf8",
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, RUDDER_HOST_CONF: conf, RUDDER_HOST_DATA: data, RUDDER_HOME_START: start, ...env },
  });
  const read = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "");
  return { conf, data, run, dockerLog: () => read(dockerLog), started: () => read(startLog), reset: () => { fs.rmSync(dockerLog, { force: true }); fs.rmSync(startLog, { force: true }); } };
}

nodeTest("rudder-home-start recreates the container with the env file and volume, and --keep leaves a current one", () => {
  const host = fakeHost();
  const missing = host.run("rudder-home-start");
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /image is missing/);
  fs.writeFileSync(path.join(host.conf, "image"), `${NEW_IMAGE}\n`);
  fs.writeFileSync(path.join(host.conf, "home.env"), "RUDDER_WORKER_TOKEN=rdrw_x\n", { mode: 0o600 });
  fs.writeFileSync(path.join(host.conf, "hostname"), "8edd225a7d0378\n");

  const kept = host.run("rudder-home-start", ["--keep"], { FAKE_INSPECT: `true ${NEW_IMAGE}` });
  assert.equal(kept.status, 0, kept.stderr);
  assert.doesNotMatch(host.dockerLog(), /^run /m, "a running container on the right image is left alone");

  host.reset();
  const recreated = host.run("rudder-home-start", ["--keep"], { FAKE_INSPECT: `true ${OLD_IMAGE}`, FAKE_EXISTS: "1" });
  assert.equal(recreated.status, 0, recreated.stderr);
  const calls = host.dockerLog().trim().split("\n");
  assert.ok(calls.includes("stop -t 90 rudder-home"), calls.join("\n"));
  assert.ok(calls.includes("rm rudder-home"));
  const run = calls.find((line) => line.startsWith("run "));
  for (const part of ["--name rudder-home", "--restart unless-stopped", "--privileged", "--hostname 8edd225a7d0378",
    `--env-file ${host.conf}/home.env`, `RUDDER_HOST_IMAGE=${NEW_IMAGE}`, `-v ${host.data}:/workspace`]) {
    assert.ok(run.includes(part), `${part} in: ${run}`);
  }
  assert.ok(run.endsWith(` ${NEW_IMAGE}`));
  assert.ok(!run.includes("rdrw_"), "the token reaches docker through the env file only");
});

nodeTest("rudder-home-apply-update pulls, swaps only the token, and sets bad requests aside", () => {
  const host = fakeHost();
  const envPath = path.join(host.conf, "home.env");
  const imagePath = path.join(host.conf, "image");
  const original = "RUDDER_WORKSPACE_ID=home-x\nRUDDER_WORKER_TOKEN=rdrw_previous_token_0123456789\nRUDDER_HOST_KIND=external\n";
  fs.writeFileSync(envPath, original, { mode: 0o600 });
  fs.writeFileSync(imagePath, `${OLD_IMAGE}\n`);
  const desired = hostUpdatePath(host.data);
  const failed = path.join(path.dirname(desired), "desired.failed.json");

  assert.equal(host.run("rudder-home-apply-update").status, 0, "nothing asked, nothing done");
  assert.equal(host.dockerLog(), "");

  const token = "rdrw_applied_token_abcdefghijklmnop";
  writeHostUpdate({ volume: host.data, image: NEW_IMAGE, workerToken: token });
  // What an earlier failure left goes once an update works.
  fs.writeFileSync(failed, "{}");
  fs.writeFileSync(hostUpdateReasonPath(host.data), "an earlier failure\n");
  // Old images of the repository go before the pull (51 filled a 77 GB disk
  // on 2026-12-19); the running one stays for a rollback.
  const older = "registry.fly.io/workers:older";
  const applied = host.run("rudder-home-apply-update", [], {
    FAKE_INSPECT: "true 0", RUDDER_HOME_STABLE_SECS: "0", FAKE_IMAGES: `${older} ${OLD_IMAGE} ${NEW_IMAGE} registry.fly.io/workers:<none>`,
  });
  assert.equal(applied.status, 0, applied.stderr);
  assert.ok(!`${applied.stdout}${applied.stderr}`.includes(token), "the token is never printed");
  const calls = host.dockerLog().trim().split("\n");
  assert.deepEqual(calls.slice(0, 4), [
    "images --format {{.Repository}}:{{.Tag}} registry.fly.io/workers", `rmi ${older}`, "image prune -f", `pull -q ${NEW_IMAGE}`,
  ]);
  assert.match(host.dockerLog(), /^inspect -f \{\{\.State\.Running\}\} \{\{\.RestartCount\}\} rudder-home$/m, "the new container is checked");
  assert.equal(fs.readFileSync(envPath, "utf8"), `RUDDER_WORKSPACE_ID=home-x\nRUDDER_HOST_KIND=external\nRUDDER_WORKER_TOKEN=${token}\n`);
  assert.equal(fs.statSync(envPath).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(imagePath, "utf8").trim(), NEW_IMAGE);
  assert.equal(host.started().trim(), "started");
  assert.ok(!fs.existsSync(desired));
  assert.ok(!fs.existsSync(failed) && !fs.existsSync(hostUpdateReasonPath(host.data)));
  assert.equal(readHostUpdateFailure(host.data), null);

  // An idle update the home takes back while the host pulls (an agent started
  // working; worker home.mjs holdIdleUpdate): the host stops after the pull,
  // and nothing restarts. A different token's request is left alone.
  host.reset();
  const withdrawn = "rdrw_withdrawn_token_abcdefghijklmn";
  writeHostUpdate({ volume: host.data, image: NEW_IMAGE, workerToken: withdrawn });
  assert.equal(withdrawHostUpdate(host.data, workerTokenHash(token)), false, "another request's token");
  assert.ok(fs.existsSync(desired));
  const during = path.join(host.data, "withdraw.mjs");
  fs.writeFileSync(during, `#!${process.execPath}
import assert from "node:assert/strict";
import { withdrawHostUpdate } from ${JSON.stringify(path.join(cloudDir, "worker", "home-host.mjs"))};
assert.equal(withdrawHostUpdate(${JSON.stringify(host.data)}, ${JSON.stringify(workerTokenHash(withdrawn))}), true);
`, { mode: 0o755 });
  const envBefore = fs.readFileSync(envPath, "utf8");
  const kept = host.run("rudder-home-apply-update", [], { FAKE_DURING_PULL: during });
  assert.equal(kept.status, 0, kept.stderr);
  assert.equal(host.dockerLog().trim().split("\n").at(-1), `pull -q ${NEW_IMAGE}`, "the pull is the last docker call");
  assert.equal(host.started(), "", "no restart");
  assert.equal(fs.readFileSync(envPath, "utf8"), envBefore, "the env file keeps the current token");
  assert.ok(!fs.existsSync(desired) && !fs.existsSync(failed), "nothing set aside as failed");
  assert.equal(withdrawHostUpdate(host.data, workerTokenHash(withdrawn)), false, "already gone");
  fs.rmSync(during);

  const refused = (write, pattern, env = {}) => {
    host.reset();
    const before = fs.readFileSync(envPath, "utf8");
    write();
    const result = host.run("rudder-home-apply-update", [], env);
    assert.equal(result.status, 1);
    assert.match(result.stderr, pattern);
    assert.ok(!fs.existsSync(desired) && fs.existsSync(failed), "set aside so the path unit does not loop");
    assert.equal(fs.readFileSync(envPath, "utf8"), before, "the env file is untouched");
    assert.equal(host.started(), "");
    // The host says why in one line the home reads, never with the token.
    const reasonFile = fs.readFileSync(hostUpdateReasonPath(host.data), "utf8");
    assert.equal(reasonFile.split("\n").length, 2, reasonFile);
    assert.ok(!reasonFile.includes("rdrw_"));
    const failure = readHostUpdateFailure(host.data);
    assert.match(failure.reason, pattern);
    fs.rmSync(failed);
    return failure;
  };
  // The volume is writable from the container: another repository is refused.
  refused(() => writeHostUpdate({ volume: host.data, image: "evil.example/miner:1", workerToken: token }), /not the same repository/);
  refused(() => fs.writeFileSync(desired, JSON.stringify({ image: NEW_IMAGE, workerToken: "rdrw_$(touch /tmp/x)abcdefgh" })), /malformed/);
  refused(() => fs.writeFileSync(desired, JSON.stringify({ image: "a b", workerToken: token })), /valid reference/);
  const pull = refused(() => writeHostUpdate({ volume: host.data, image: "registry.fly.io/workers:4.2.1", workerToken: token }),
    /docker pull was refused by registry\.fly\.io; log this host in again \(sudo docker login registry\.fly\.io\)/, { FAKE_PULL_FAIL: "1" });
  assert.deepEqual(pull, { key: pull.key, image: "registry.fly.io/workers:4.2.1", tokenHash: workerTokenHash(token), reason: pull.reason });
  assert.equal(workerTokenHash(token), tokenHash(token), "the control plane's hash");
});

nodeTest("rudder-home-apply-update rolls back an image that does not stay up, and refuses it after", () => {
  const host = fakeHost();
  const envPath = path.join(host.conf, "home.env");
  const imagePath = path.join(host.conf, "image");
  fs.writeFileSync(envPath, "RUDDER_WORKSPACE_ID=home-x\nRUDDER_WORKER_TOKEN=rdrw_previous_token_0123456789\n", { mode: 0o600 });
  fs.writeFileSync(imagePath, `${OLD_IMAGE}\n`);
  const desired = hostUpdatePath(host.data);
  const failed = path.join(path.dirname(desired), "desired.failed.json");

  // The new container restarted (5.1.23: a module missing from the image).
  const token = "rdrw_rollback_token_abcdefghijklmn";
  writeHostUpdate({ volume: host.data, image: NEW_IMAGE, workerToken: token });
  const rolled = host.run("rudder-home-apply-update", [], { FAKE_INSPECT: "true 1", RUDDER_HOME_STABLE_SECS: "0" });
  assert.equal(rolled.status, 1);
  assert.match(rolled.stderr, /did not stay up; going back to/);
  assert.ok(!`${rolled.stdout}${rolled.stderr}`.includes(token), "the token is never printed");
  assert.equal(fs.readFileSync(imagePath, "utf8").trim(), OLD_IMAGE, "back on the image that ran before");
  assert.equal(host.started().trim().split("\n").length, 2, "started on the new image, then on the old one");
  assert.match(fs.readFileSync(envPath, "utf8"), new RegExp(`^RUDDER_WORKER_TOKEN=${token}$`, "m"), "the new token stays: Cloud accepts it");
  assert.equal(fs.readFileSync(path.join(host.conf, "failed-images"), "utf8"), `${NEW_IMAGE}\n`);
  assert.ok(!fs.existsSync(desired), "the path unit does not run it again");

  // Cloud asks for the same image again: set aside at once, nothing pulled or restarted.
  host.reset();
  const again = "rdrw_again_token_abcdefghijklmnopq";
  writeHostUpdate({ volume: host.data, image: NEW_IMAGE, workerToken: again });
  const refused = host.run("rudder-home-apply-update", [], { FAKE_INSPECT: "true 0", RUDDER_HOME_STABLE_SECS: "0" });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /did not stay up on this host before/);
  assert.equal(host.dockerLog(), "", "no pull");
  assert.equal(host.started(), "", "no restart");
  assert.ok(fs.existsSync(failed), "set aside so the home tells Cloud");
  assert.equal(readHostUpdateFailure(host.data).tokenHash, workerTokenHash(again));
  assert.match(fs.readFileSync(envPath, "utf8"), new RegExp(`^RUDDER_WORKER_TOKEN=${token}$`, "m"));
});

nodeTest("host scripts parse, and the units point at what setup installs", () => {
  for (const script of ["rudder-host-setup", "rudder-home-start", "rudder-home-apply-update"]) {
    const result = spawnSync("sh", ["-n", path.join(hostDir, script)], { encoding: "utf8" });
    assert.equal(result.status, 0, `${script}: ${result.stderr}`);
    assert.ok(fs.statSync(path.join(hostDir, script)).mode & 0o100, `${script} is executable`);
  }
  const unit = (name) => fs.readFileSync(path.join(hostDir, name), "utf8");
  assert.match(unit("rudder-home.service"), /^ExecStart=\/usr\/local\/bin\/rudder-home-start --keep$/m);
  assert.match(unit("rudder-home.service"), /^RequiresMountsFor=\/srv\/workspace$/m);
  assert.match(unit("rudder-home-update.path"), /^PathExists=\/srv\/workspace\/\.rudder-host\/desired\.json$/m);
  assert.match(unit("rudder-home-update.service"), /^ExecStart=\/usr\/local\/bin\/rudder-home-apply-update$/m);
  const setup = unit("rudder-host-setup");
  for (const file of HOST_FILES.filter((name) => name !== "rudder-host-setup")) {
    assert.ok(setup.includes(`$HERE/${file}`), `setup installs ${file}`);
  }
});

nodeTest("rudder cloud host: arguments, env file and the shipped files", () => {
  assert.deepEqual(parseHostArgs(["ubuntu@44.0.0.1", "--data-disk", "/dev/nvme1n1", "--hostname=8edd225a7d0378", "--yes"]), {
    target: "ubuntu@44.0.0.1", dataDisk: "/dev/nvme1n1", hostname: "8edd225a7d0378", copyFromFly: false, skipSetup: false, yes: true,
  });
  assert.equal(parseHostArgs(["box", "--copy-from-fly", "--skip-setup"]).copyFromFly, true);
  for (const bad of [[], ["-oProxyCommand=sh"], ["box;rm"], ["box", "extra"], ["box", "--data-disk"], ["box", "--data-disk", "/dev/x;y"], ["box", "--hostname", "a.b"], ["box", "--nope"]]) {
    assert.throws(() => parseHostArgs(bad), undefined, JSON.stringify(bad));
  }
  assert.equal(renderHomeEnv({ RUDDER_HOME: "1", RUDDER_WORKER_TOKEN: "rdrw_x" }), "RUDDER_HOME=1\nRUDDER_WORKER_TOKEN=rdrw_x\n");
  assert.throws(() => renderHomeEnv({ RUDDER_WORKER_TOKEN: "rdrw_x\nEVIL=1" }));
  assert.throws(() => renderHomeEnv({ lower: "x", RUDDER_WORKER_TOKEN: "rdrw_x" }));
  assert.throws(() => renderHomeEnv({ RUDDER_HOME: "1" }), /worker token/);
  assert.ok(validImage(NEW_IMAGE));
  assert.ok(!validImage("img; reboot"));
  assert.equal(hostFilesDir(), hostDir);
  for (const name of HOST_FILES) {
    assert.ok(fs.existsSync(path.join(hostDir, name)), name);
  }
  assert.ok(JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8")).files.includes("cloud/host/"), "the npm package ships cloud/host");
  assert.match(copyFromFlySteps("ubuntu@box"), /rudder cloud host ubuntu@box --skip-setup/);
});

nodeTest("no em dashes in the new product copy", () => {
  const files = [...HOST_FILES.map((name) => path.join(hostDir, name)), path.join(cloudDir, "src", "home-host.ts"),
    path.join(cloudDir, "worker", "home-host.mjs"), path.join(repoRoot, "src", "cloud-host.ts")];
  for (const file of files) {
    assert.ok(!fs.readFileSync(file, "utf8").includes(String.fromCharCode(0x2014)), file);
  }
});
