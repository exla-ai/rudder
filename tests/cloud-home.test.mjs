// The home machine + phone app, end to end against the real control plane:
// a fake home supervisor holds the control socket, and the phone's routes
// (/api/app/*, /app, /app/native-done) are driven over HTTP. Plus the
// transcript reader the supervisor uses, on Claude and Codex fixtures.
import { test as nodeTest } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";

import { readTranscript, lastAssistantText, transcriptFile } from "../cloud/worker/transcripts.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const cloudDir = path.join(repoRoot, "cloud");
const cloudReady =
  fs.existsSync(path.join(cloudDir, "dist", "server.js")) &&
  fs.existsSync(path.join(cloudDir, "node_modules", "better-sqlite3"));
const serverTest = cloudReady
  ? nodeTest
  : (name, fn) =>
      nodeTest(name, { skip: "cloud not built (npm --prefix cloud install && npm --prefix cloud run build)" }, fn);
const require = createRequire(path.join(cloudDir, "package.json"));
const Database = cloudReady ? require("better-sqlite3") : null;

const tokenHash = (token) => createHash("sha256").update(token).digest("hex").slice(0, 32);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

async function bootServer(t, extraEnv = {}) {
  const port = await freePort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-home-test-"));
  const dbPath = extraEnv.RUDDER_CLOUD_DB ?? path.join(dataDir, "state.sqlite");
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
      FLY_API_TOKEN: "",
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
  return { port, base, dbPath, child, log: () => log };
}

serverTest("a home machine's repos, state and phone requests flow over its control socket", async (t) => {
  const { port, base, dbPath, log } = await bootServer(t);
  const cliToken = "rdr_home_test_cli";
  const workerToken = "rdrw_home_test_worker";
  const accountId = "acct-home";
  const now = new Date().toISOString();
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.prepare(
    "insert or replace into rudder_tokens (token_hash, account_id, email, created_at, last_used_at) values (?,?,?,?,?)",
  ).run(tokenHash(cliToken), accountId, "me@example.com", now, now);
  const insert = db.prepare(`
    insert into rudder_workspaces (id, account_id, workspace_key, repo_name, status, machine_id, worker_token_hash,
      source_kind, repo_url, home_id, created_at, updated_at, last_activity_at)
    values (@id, @account, @key, @name, 'running', @machine, @hash, @kind, @url, @home, @now, @now, @now)
  `);
  insert.run({ id: "home-test", account: accountId, key: "home", name: "home", machine: "m-home", hash: tokenHash(workerToken), kind: "home", url: null, home: null, now });
  insert.run({ id: "libra-test", account: accountId, key: "home:exla-ai/libra", name: "libra", machine: null, hash: tokenHash(workerToken), kind: "home-repo", url: "https://github.com/exla-ai/libra.git", home: "home-test", now });
  // Someone else's repo must never show up.
  insert.run({ id: "other-test", account: "acct-other", key: "home:x/y", name: "y", machine: null, hash: tokenHash("rdrw_other"), kind: "home-repo", url: "https://github.com/x/y.git", home: "home-other", now });
  db.close();

  const auth = { authorization: `Bearer ${cliToken}`, "content-type": "application/json" };

  // Signed out: the app API refuses, the shell still serves.
  assert.equal((await fetch(`${base}/api/app/state`)).status, 401);
  const shell = await fetch(`${base}/app/p/libra-test/a/some-run`);
  assert.equal(shell.status, 200, "client routes fall back to the app shell");
  assert.equal(shell.headers.get("cache-control"), "no-cache", "a deploy shows on the next open");
  const shellHtml = await shell.text();
  assert.match(shellHtml, /<html/i);
  // The bundle the shell names never changes under its name; one this build lacks is a 404, not the shell.
  const bundle = await fetch(`${base}${/src="(\/app\/assets\/app-[^"]+\.js)"/.exec(shellHtml)[1]}`);
  assert.equal(bundle.status, 200);
  assert.equal(bundle.headers.get("cache-control"), "public, max-age=31536000, immutable");
  assert.equal((await fetch(`${base}/app/assets/app-GONE1234.js`)).status, 404);
  const sw = await fetch(`${base}/app/sw.js`);
  assert.equal(sw.headers.get("service-worker-allowed"), "/app");
  assert.equal(sw.headers.get("cache-control"), "no-cache");
  const traversal = await fetch(`${base}/app/..%2f..%2fpackage.json`);
  assert.doesNotMatch(await traversal.text(), /"better-auth"/, "no reads outside the app dir");

  // The iOS shell's sign-in ends here; with no browser session it reports an error on its scheme.
  const nativeDone = await fetch(`${base}/app/native-done`, { redirect: "manual" });
  assert.equal(nativeDone.status, 302);
  assert.match(nativeDone.headers.get("location"), /^rudder:\/\/auth\?error=signin&message=Sign-in%20did%20not%20finish/);
  // A refused sign-in (Better Auth's errorCallbackURL) says why, to the shell and on the web.
  const refused = await fetch(`${base}/app/native-done?error=account_not_linked`, { redirect: "manual" });
  assert.match(decodeURIComponent(refused.headers.get("location")), /error=account_not_linked&message=This email already has a Rudder account/);
  const webRefused = await fetch(`${base}/app/signin-error?error=account_not_linked`);
  assert.equal(webRefused.status, 200);
  assert.match(await webRefused.text(), /already has a Rudder account[\s\S]*href="\/app"/);

  // A worker token is not a user token.
  assert.equal((await fetch(`${base}/api/app/state`, { headers: { authorization: `Bearer ${workerToken}` } })).status, 401);

  // Before the supervisor connects: the project is listed, phone requests explain why they can't run.
  let state = await (await fetch(`${base}/api/app/state`, { headers: auth })).json();
  assert.equal(state.home.id, "home-test");
  assert.equal(state.home.connected, false);
  assert.deepEqual(state.projects.map((p) => p.workspaceId), ["libra-test"]);
  const early = await fetch(`${base}/api/app/send`, { method: "POST", headers: auth, body: JSON.stringify({ workspace: "libra-test", run: "r1", text: "hi" }) });
  assert.equal(early.status, 503);
  assert.match((await early.json()).error, /not connected/);
  // Polled reads never surface an error: they wake the home and say so.
  const earlyRead = await fetch(`${base}/api/app/transcript?workspace=libra-test&run=r1`, { headers: auth });
  assert.equal(earlyRead.status, 503);
  assert.equal((await earlyRead.json()).waking, true);

  // A bad worker token can't take the control socket.
  const rejected = await new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/rudder/home/home-test/control`, { headers: { authorization: "Bearer rdrw_wrong" } });
    ws.on("unexpected-response", (_req, res) => resolve(res.statusCode));
    ws.on("open", () => resolve("open"));
    ws.on("error", () => undefined);
  });
  assert.equal(rejected, 401);

  // The fake supervisor connects, gets its repo list, publishes state, answers RPCs.
  const messages = [];
  const control = new WebSocket(`ws://127.0.0.1:${port}/api/rudder/home/home-test/control`, {
    headers: { authorization: `Bearer ${workerToken}` },
  });
  t.after(() => control.close());
  const uploads = [];
  control.on("message", async (data) => {
    const message = JSON.parse(data.toString());
    messages.push(message);
    // A held chat poll: the home answers when the chat changes.
    if (message.type === "rpc" && message.method === "transcript" && message.params.runId === "held") return;
    if (message.type === "rpc" && message.method === "transcript" && message.params.runId === "disconnect") {
      control.close();
      return;
    }
    if (message.type === "rpc" && message.method === "upload") {
      // Like home.mjs: pull the bytes with the worker token.
      const res = await fetch(`${base}${message.params.uploadPath}`, { headers: { authorization: `Bearer ${workerToken}` } });
      const bytes = Buffer.from(await res.arrayBuffer());
      uploads.push({ params: message.params, status: res.status, bytes });
      control.send(JSON.stringify({ type: "rpc-result", id: message.id, result: { path: `/workspace/code/libra/.rudder/uploads/x-${message.params.name}`, name: message.params.name, size: bytes.length } }));
      return;
    }
    if (message.type === "rpc") {
      const reply = message.method === "send" && message.params.text === "boom"
        ? { type: "rpc-result", id: message.id, error: "the libra dashboard is starting" }
        : message.method === "threadMessage"
          ? { type: "rpc-result", id: message.id, result: { ok: true, status: "queued", decision: { kind: "continue", reason: "matched", run: "r1" }, params: message.params } }
          : message.method === "createRepo"
          ? { type: "rpc-result", id: message.id, result: { repo: `${message.params.owner}/${message.params.name}` } }
          // The chat poll answers with its ETag (worker/transcripts.mjs transcriptPoll).
          : { type: "rpc-result", id: message.id, result: { ok: true, echo: message.method, params: message.params, ...(message.method === "transcript" ? { etag: "chat-1" } : {}) } };
      control.send(JSON.stringify(reply));
    }
  });
  await new Promise((resolve, reject) => { control.on("open", resolve); control.on("error", reject); });
  const repos = await waitFor(() => messages.find((m) => m.type === "repos"));
  assert.deepEqual(repos.repos, [{ workspaceId: "libra-test", name: "libra", repo: "exla-ai/libra", remote: "https://github.com/exla-ai/libra.git", ref: null }]);

  control.send(JSON.stringify({
    type: "state",
    tailnet: { hostname: "rudder-home", dnsName: "rudder-home.tail1.ts.net", online: true, https: true },
    credentials: { github: { ok: true, account: "me" }, claude: [{ id: "main", default: true, ok: false, account: "me@example.com", detail: "login expired" }], checkedAt: "2026-10-16T00:00:00.000Z" },
    logins: { claude: { id: "l1", provider: "claude", mode: "browser", status: "waiting", error: null } },
    projects: [{
      workspaceId: "libra-test",
      name: "libra",
      dashboard: "running",
      error: null,
      agents: [{ id: "r1", title: "Fix the webhook", status: "waiting", attention: "permission" }],
      ports: [{ port: 3000, label: "next dev", url: "https://rudder-home.tail1.ts.net:3000" }],
    }],
  }));
  state = await waitFor(async () => {
    const next = await (await fetch(`${base}/api/app/state`, { headers: auth })).json();
    return next.projects[0]?.agents?.length ? next : null;
  });
  assert.equal(state.email, "me@example.com");
  assert.equal(state.home.connected, true);
  assert.equal(state.home.tailnet.dnsName, "rudder-home.tail1.ts.net");
  assert.deepEqual(state.home.credentials.claude, [{ id: "main", default: true, ok: false, account: "me@example.com", detail: "login expired" }], "the phone sees which login is broken");
  assert.equal(state.home.logins.claude.status, "waiting", "and a sign-in in progress");
  assert.equal(state.projects[0].dashboard, "running");
  assert.equal(state.projects[0].agents[0].attention, "permission");
  assert.equal(state.projects[0].ports[0].url, "https://rudder-home.tail1.ts.net:3000");

  // Phone requests become RPCs to the supervisor, scoped to that project.
  const sent = await (await fetch(`${base}/api/app/send`, { method: "POST", headers: auth, body: JSON.stringify({ workspace: "libra-test", run: "r1", text: "yes, allow it" }) })).json();
  assert.deepEqual(sent, { ok: true, echo: "send", params: { workspaceId: "libra-test", runId: "r1", text: "yes, allow it", interrupt: false } });
  const interrupted = await (await fetch(`${base}/api/app/send`, { method: "POST", headers: auth, body: JSON.stringify({ workspace: "libra-test", run: "r1", text: "change direction", interrupt: true }) })).json();
  assert.deepEqual(interrupted, { ok: true, echo: "send", params: { workspaceId: "libra-test", runId: "r1", text: "change direction", interrupt: true } });
  const task = await (await fetch(`${base}/api/app/task`, { method: "POST", headers: auth, body: JSON.stringify({ workspace: "libra-test", text: "add a health check" }) })).json();
  assert.equal(task.echo, "task");
  const requestId = "4c54250d-6d40-4ca9-af22-aeb00b9d9bc4";
  const routeThread = (body) => fetch(`${base}/api/app/thread-decisions`, {
    method: "POST", headers: auth, body: JSON.stringify({ workspace: "libra-test", text: "Follow up on the webhook signature check", requestId, mode: "auto", ...body }),
  });
  const routed = await routeThread();
  assert.equal(routed.status, 200);
  assert.deepEqual(await routed.json(), {
    ok: true, status: "queued", decision: { kind: "continue", reason: "matched", run: "r1" },
    params: { workspaceId: "libra-test", text: "Follow up on the webhook signature check", mode: "auto", requestId },
  });
  assert.equal((await routeThread({ requestId: undefined })).status, 400);
  assert.equal((await routeThread({ mode: "anything" })).status, 400);
  const general = await routeThread({ mode: "general", requestId: "add9ac1b-910a-4b80-af79-13aa9d3152aa" });
  assert.equal(general.status, 200);
  assert.equal((await general.json()).params.mode, "general");
  assert.equal(messages.filter((message) => message.method === "threadMessage").length, 2);

  // Long messages reach the home intact, including the attachment suffix.
  const end = "\n\nAttached files:\n- /workspace/code/libra/.rudder/uploads/notes.txt";
  const longText = "a".repeat(64 * 1024 - end.length) + end;
  const oversizedText = "\u{1f600}".repeat(16 * 1024) + "!";
  for (const route of ["send", "task"]) {
    const post = (text) => fetch(`${base}/api/app/${route}`, {
      method: "POST", headers: auth, body: JSON.stringify({ workspace: "libra-test", run: "r1", text }),
    });
    const accepted = await post(longText);
    assert.equal(accepted.status, 200);
    assert.equal((await accepted.json()).params.text, longText);
    const forwarded = messages.filter((message) => message.method === route).length;
    const refused = await post(oversizedText);
    assert.equal(refused.status, 413);
    assert.match((await refused.json()).error, /Message exceeds 64 KB.*attach/);
    assert.equal(messages.filter((message) => message.method === route).length, forwarded);
  }
  const action = await (await fetch(`${base}/api/app/action`, { method: "POST", headers: auth, body: JSON.stringify({ workspace: "libra-test", run: "r1", action: "merge" }) })).json();
  assert.deepEqual(action.params, { workspaceId: "libra-test", runId: "r1", action: "merge" });
  const pending = "28913cb0-0050-45e9-bac1-59683b9a5b66";
  const transcript = await (await fetch(`${base}/api/app/transcript?workspace=libra-test&run=r1&limit=5&pending=${pending}`, { headers: auth })).json();
  assert.deepEqual(transcript.params, { workspaceId: "libra-test", runId: "r1", limit: 20, before: null, after: null, pending: [pending], etag: null, wait: false });

  // 50 chat polls are held at once. One more is answered at once, until an app that waited goes away.
  const heldRequests = () => messages.filter((m) => m.method === "transcript" && m.params.runId === "held" && m.params.wait);
  const pollChat = (run, signal) => fetch(`${base}/api/app/transcript?workspace=libra-test&run=${run}&wait=1`, { headers: auth, signal });
  const app = new AbortController();
  const waiting = Array.from({ length: 50 }, (_, i) => pollChat("held", i ? undefined : app.signal).catch((error) => error));
  await waitFor(() => heldRequests().length === 50);
  assert.equal((await (await pollChat("r1")).json()).params.wait, false);
  const cancels = () => messages.filter((m) => m.type === "rpc-cancel").map((m) => m.id);
  assert.deepEqual(cancels(), []);
  app.abort();
  // The home is told to drop that one, and an answer that crosses with this is ignored.
  await waitFor(() => cancels().length === 1);
  const [cancelled] = cancels();
  assert.ok(heldRequests().some((m) => m.id === cancelled));
  await waitFor(async () => (await (await pollChat("r1")).json()).params.wait);
  for (const { id } of heldRequests()) control.send(JSON.stringify({ type: "rpc-result", id, result: { messages: [], etag: "chat-2" } }));
  assert.equal((await waiting[0]).name, "AbortError");
  assert.ok((await Promise.all(waiting.slice(1))).every((res) => res.status === 200));
  // An app that leaves any other request takes nothing back.
  const leaving = new AbortController();
  const left = fetch(`${base}/api/app/transcript?workspace=libra-test&run=held`, { headers: auth, signal: leaving.signal }).catch((error) => error);
  await waitFor(() => messages.some((m) => m.method === "transcript" && m.params.runId === "held" && !m.params.wait));
  leaving.abort();
  assert.equal((await left).name, "AbortError");
  await (await pollChat("r1")).json();
  assert.deepEqual(cancels(), [cancelled]);

  // Add project: the repo list and creating a repo run on the home machine.
  const repoList = await (await fetch(`${base}/api/app/repos`, { headers: auth })).json();
  assert.equal(repoList.echo, "repos");
  const refreshedModels = await (await fetch(`${base}/api/app/models?refresh=true`, { headers: auth })).json();
  assert.deepEqual(refreshedModels, { ok: true, echo: "models", params: { refresh: true } }, "opening the model picker asks the home to refresh CLI model lists");
  const created = await (await fetch(`${base}/api/app/create`, { method: "POST", headers: auth, body: JSON.stringify({ owner: "exla-ai", name: "fresh", private: true }) })).json();
  assert.ok(created.workspace, `create opens the new repo on the home machine: ${JSON.stringify(created)}`);
  const createRpc = messages.find((m) => m.type === "rpc" && m.method === "createRepo");
  assert.deepEqual(createRpc.params, { owner: "exla-ai", name: "fresh", private: true, description: "" });

  // Signing Claude Code or Codex in from the phone: the CLI's own login runs
  // on the machine (cloud/worker/logins.mjs); these routes only carry it.
  const post = (route, body) => fetch(`${base}${route}`, { method: "POST", headers: auth, body: JSON.stringify(body) });
  assert.deepEqual(await (await post("/api/app/login/start", { provider: "codex", account: "new", device: true })).json(),
    { ok: true, echo: "loginStart", params: { provider: "codex", account: "new", device: true } });
  assert.equal((await post("/api/app/login/start", { provider: "gemini", account: "main" })).status, 400);
  assert.equal((await post("/api/app/login/start", { provider: "claude" })).status, 400, "a sign-in names its account");
  assert.deepEqual((await (await post("/api/app/agent-account", { provider: "claude", account: "mi6x2k3a", action: "default" })).json()).params,
    { provider: "claude", account: "mi6x2k3a", action: "default" });
  assert.equal((await post("/api/app/agent-account", { provider: "claude", account: "../x", action: "remove" })).status, 400);
  assert.equal((await post("/api/app/agent-account", { provider: "claude", account: "main", action: "wipe" })).status, 400);
  const finished = await (await post("/api/app/login/finish", { provider: "claude", id: "l1", callback: "code=c&state=s" })).json();
  assert.deepEqual(finished.params, { provider: "claude", id: "l1", callback: "code=c&state=s" });
  const pasted = await (await post("/api/app/login/finish", { provider: "claude", id: "l1", code: "abc#s" })).json();
  assert.deepEqual(pasted.params, { provider: "claude", id: "l1", code: "abc#s" });
  assert.equal((await post("/api/app/login/finish", { provider: "claude", id: "l1" })).status, 400, "nothing to finish with");
  assert.deepEqual(await (await post("/api/app/login/cancel", { provider: "claude", id: "l1" })).json(), { ok: true });
  assert.deepEqual(messages.find((m) => m.type === "rpc" && m.method === "loginCancel").params, { provider: "claude", id: "l1" });

  // The terminal view and key strip go to the supervisor too; key names are checked here.
  const screen = await (await fetch(`${base}/api/app/screen?workspace=libra-test&run=r1`, { headers: auth })).json();
  assert.deepEqual(screen.params, { workspaceId: "libra-test", runId: "r1" });
  const keys = await (await fetch(`${base}/api/app/keys`, { method: "POST", headers: auth, body: JSON.stringify({ workspace: "libra-test", run: "r1", keys: "down,enter" }) })).json();
  assert.deepEqual(keys.params, { workspaceId: "libra-test", runId: "r1", keys: "down,enter" });
  const badKeys = await fetch(`${base}/api/app/keys`, { method: "POST", headers: auth, body: JSON.stringify({ workspace: "libra-test", run: "r1", keys: "rm -rf /" }) });
  assert.equal(badKeys.status, 400);

  // A supervisor error is the phone's error message.
  const failed = await fetch(`${base}/api/app/send`, { method: "POST", headers: auth, body: JSON.stringify({ workspace: "libra-test", run: "r1", text: "boom" }) });
  assert.equal(failed.status, 400);
  assert.equal((await failed.json()).error, "the libra dashboard is starting");

  // Another account's project is not reachable, even by id.
  const foreign = await fetch(`${base}/api/app/send`, { method: "POST", headers: auth, body: JSON.stringify({ workspace: "other-test", run: "r1", text: "hi" }) });
  assert.equal(foreign.status, 404, log());
  // Photos and files from the phone: the bytes reach the machine through a
  // one-time fetch with its worker token, under a cleaned-up name.
  const photo = Buffer.from(Array.from({ length: 70_000 }, (_, i) => i % 251));
  const uploaded = await fetch(`${base}/api/app/upload?workspace=libra-test&name=${encodeURIComponent("../My Photo (1).png")}`, {
    method: "POST", headers: { ...auth, "Content-Type": "image/png" }, body: photo,
  });
  assert.equal(uploaded.status, 200, log());
  assert.deepEqual(await uploaded.json(), { path: "/workspace/code/libra/.rudder/uploads/x-My-Photo-1.png", name: "My-Photo-1.png", size: photo.length });
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].status, 200);
  assert.ok(uploads[0].bytes.equals(photo), "the machine gets the exact bytes");
  assert.equal(uploads[0].params.workspaceId, "libra-test");
  assert.match(uploads[0].params.uploadPath, /^\/api\/rudder\/home\/home-test\/uploads\/[0-9a-f-]+$/);
  const again = await fetch(`${base}${uploads[0].params.uploadPath}`, { headers: { authorization: `Bearer ${workerToken}` } });
  assert.equal(again.status, 404, "an upload is fetched once, then dropped");
  const empty = await fetch(`${base}/api/app/upload?workspace=libra-test&name=a.txt`, { method: "POST", headers: auth, body: "" });
  assert.equal(empty.status, 400);
  const foreignUpload = await fetch(`${base}/api/app/upload?workspace=other-test&name=a.txt`, { method: "POST", headers: auth, body: "hi" });
  assert.equal(foreignUpload.status, 404);
  const huge = await fetch(`${base}/api/app/upload?workspace=libra-test&name=big.bin`, { method: "POST", headers: auth, body: Buffer.alloc(26 * 1024 * 1024) });
  assert.equal(huge.status, 413, "a file over 25 MB gets a readable refusal, not a reset connection");
  assert.equal((await huge.json()).error, "that file is over 25 MB");
  assert.equal(uploads.length, 1, "nothing too large or foreign reached the machine");

  // Pins live on the project row: every device sees them, pinning twice keeps
  // the first time (the list is in pin order), and only your own projects pin.
  const pinOf = async () => (await (await fetch(`${base}/api/app/state`, { headers: auth })).json())
    .projects.find((p) => p.workspaceId === "libra-test").pinnedAt;
  assert.equal(await pinOf(), null);
  const pinBody = (pinned, workspace = "libra-test") => ({ method: "POST", headers: auth, body: JSON.stringify({ workspace, pinned }) });
  const pinned = await (await fetch(`${base}/api/app/pin`, pinBody(true))).json();
  assert.equal(pinned.workspaceId, "libra-test");
  assert.ok(Date.parse(pinned.pinnedAt), `pinning stamps a time: ${JSON.stringify(pinned)}`);
  assert.equal((await (await fetch(`${base}/api/app/pin`, pinBody(true))).json()).pinnedAt, pinned.pinnedAt);
  assert.equal(await pinOf(), pinned.pinnedAt);
  assert.equal((await fetch(`${base}/api/app/pin`, pinBody(true, "other-test"))).status, 404);
  assert.equal((await (await fetch(`${base}/api/app/pin`, pinBody(false))).json()).pinnedAt, null);
  assert.equal(await pinOf(), null);
  // The project order is the account's too, and lists only its own projects.
  const orderOf = async () => (await (await fetch(`${base}/api/app/state`, { headers: auth })).json())
    .projects.find((p) => p.workspaceId === "libra-test").sortOrder;
  const orderBody = (workspaces) => ({ method: "POST", headers: auth, body: JSON.stringify({ workspaces }) });
  assert.equal(await orderOf(), null);
  assert.equal((await fetch(`${base}/api/app/project-order`, orderBody(["libra-test"]))).status, 200);
  assert.equal(await orderOf(), 0);
  assert.equal((await fetch(`${base}/api/app/project-order`, orderBody(["libra-test", "other-test"]))).status, 404);
  assert.equal((await fetch(`${base}/api/app/project-order`, orderBody(["libra-test", "libra-test"]))).status, 400);
  assert.equal(await orderOf(), 0, "a refused order changes nothing");
  assert.equal((await fetch(`${base}/api/app/project-order`, orderBody([]))).status, 200);
  assert.equal(await orderOf(), null, "a project left out goes back to having no place");
  // So is a project's color, one of the app's palette.
  const colorOf = async () => (await (await fetch(`${base}/api/app/state`, { headers: auth })).json())
    .projects.find((p) => p.workspaceId === "libra-test").color;
  const colorBody = (color, workspace = "libra-test") => ({ method: "POST", headers: auth, body: JSON.stringify({ workspace, color }) });
  assert.equal(await colorOf(), null);
  assert.deepEqual(await (await fetch(`${base}/api/app/project-color`, colorBody("sage"))).json(), { workspaceId: "libra-test", color: "sage" });
  assert.equal(await colorOf(), "sage");
  assert.equal((await fetch(`${base}/api/app/project-color`, colorBody("teal"))).status, 400);
  assert.equal((await fetch(`${base}/api/app/project-color`, colorBody(null))).status, 400);
  assert.equal((await fetch(`${base}/api/app/project-color`, colorBody("rose", "other-test"))).status, 404);
  assert.equal(await colorOf(), "sage", "a refused color changes nothing");
  // (delete is a real action now: cloud-home-move.test.mjs covers it.)
  const badAction = await fetch(`${base}/api/app/action`, { method: "POST", headers: auth, body: JSON.stringify({ workspace: "libra-test", run: "r1", action: "reboot" }) });
  assert.equal(badAction.status, 400);

  // The CLI view of the same machine.
  const home = await (await fetch(`${base}/api/rudder/home`, { headers: auth })).json();
  assert.equal(home.home.id, "home-test");
  assert.equal(home.projects.find((p) => p.workspaceId === "libra-test").ports[0].port, 3000);

  // A project error reported by the supervisor is persisted as its failure reason.
  control.send(JSON.stringify({ type: "state", projects: [{ workspaceId: "libra-test", name: "libra", dashboard: "failed", error: "git clone failed: Repository not found", agents: [], ports: [] }] }));
  await waitFor(async () => {
    const next = await (await fetch(`${base}/api/app/state`, { headers: auth })).json();
    return next.projects.find((p) => p.workspaceId === "libra-test")?.failureReason === "git clone failed: Repository not found";
  });

  const interruptedRead = await fetch(`${base}/api/app/transcript?workspace=libra-test&run=disconnect`, { headers: auth });
  assert.equal(interruptedRead.status, 503);
  assert.equal((await interruptedRead.json()).transcriptUnavailable, true);
});

serverTest("a new thread survives a control connection that drops before the answer (issue #57)", async (t) => {
  const { port, base, dbPath } = await bootServer(t);
  const now = new Date().toISOString();
  const db = new Database(dbPath);
  db.prepare("insert into rudder_tokens (token_hash, account_id, created_at) values (?,?,?)").run(tokenHash("rdr_drop_cli"), "acct-drop", now);
  const insert = db.prepare(`
    insert into rudder_workspaces (id, account_id, workspace_key, repo_name, status, worker_token_hash, source_kind, host_kind, repo_url, home_id, created_at, updated_at)
    values (?, 'acct-drop', ?, ?, 'running', ?, ?, ?, ?, ?, ?, ?)
  `);
  const hash = tokenHash("rdrw_drop");
  insert.run("home-drop", "home", "home", hash, "home", "external", null, null, now, now);
  insert.run("repo-drop", "home:x/drop", "drop", hash, "home-repo", null, "https://github.com/x/drop.git", "home-drop", now, now);
  db.close();

  const calls = [];
  let answer;
  let reconnect;
  t.after(() => clearTimeout(reconnect));
  const connect = () => new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/api/rudder/home/home-drop/control`, { headers: { authorization: "Bearer rdrw_drop" } });
    t.after(() => socket.terminate());
    socket.on("open", resolve);
    socket.on("error", reject);
    socket.on("message", (data) => {
      const message = JSON.parse(data.toString());
      if (message.type !== "rpc") return;
      calls.push(message);
      const result = answer(message);
      if (result) { socket.send(JSON.stringify({ type: "rpc-result", id: message.id, result })); return; }
      socket.terminate();
      reconnect = setTimeout(() => void connect(), 300);
    });
  });
  await connect();
  const post = async (route, body) => {
    calls.length = 0;
    const res = await fetch(`${base}/api/app/${route}`, {
      method: "POST",
      headers: { authorization: "Bearer rdr_drop_cli", "content-type": "application/json" },
      body: JSON.stringify({ workspace: "repo-drop", text: "Fix the flaky login test", ...body }),
    });
    return { status: res.status, body: await res.json() };
  };
  const requestId = "4c54250d-6d40-4ca9-af22-aeb00b9d9bc4";
  const started = { ok: true, status: "delivered", run: "r1", decision: { kind: "new", reason: "explicit" } };

  for (const [route, extra] of [["thread-decisions", { mode: "new" }], ["task", {}]]) {
    answer = () => (calls.length === 1 ? null : started);
    const sent = await post(route, { requestId, ...extra });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    assert.equal(sent.body.run, "r1");
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1].params, calls[0].params, "the same request, so the home takes it once");
    assert.equal(calls[1].params.requestId, requestId);
  }

  // Still no answer, or a restarted home whose dashboard is not up: say so once, in plain words.
  for (const second of [null, { ok: false, status: "refused", code: "dashboard_unavailable", decision: started.decision }]) {
    answer = () => (calls.length === 1 ? null : second);
    const lost = await post("thread-decisions", { requestId, mode: "new" });
    assert.equal(lost.status, 503);
    assert.match(lost.body.error, /did not confirm this message/);
    assert.equal(calls.length, 2);
  }

  // Nothing marks these as repeatable, so they are asked once.
  answer = () => null;
  assert.equal((await post("task", {})).status, 503);
  assert.equal(calls.length, 1);
  await waitFor(async () => (await fetch(`${base}/api/app/state`, { headers: { authorization: "Bearer rdr_drop_cli" } }).then((r) => r.json())).home.connected);
  assert.equal((await post("send", { run: "r1", requestId })).status, 503);
  assert.equal(calls.length, 1);
});

serverTest("a signed-in laptop pairs a phone with a one-time code", async (t) => {
  const { base, dbPath } = await bootServer(t);
  const cliToken = "rdr_pair_test_cli";
  const now = new Date().toISOString();
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.prepare(
    "insert or replace into rudder_tokens (token_hash, account_id, email, created_at, last_used_at) values (?,?,?,?,?)",
  ).run(tokenHash(cliToken), "acct-pair", "me@example.com", now, now);
  db.close();
  const post = (path, body, headers = {}) => fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body ?? {}),
  });

  // Only a signed-in device can start a pairing.
  assert.equal((await post("/api/app/pair/start")).status, 401);
  const started = await (await post("/api/app/pair/start", {}, { authorization: `Bearer ${cliToken}` })).json();
  assert.match(started.code, /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
  assert.equal(started.link, `rudder://pair?code=${started.code}`);
  assert.equal(started.url, `${base}/app/pair?code=${started.code}`);

  // Lowercase, no dash: still the same code. It yields a token on the same account.
  const loose = started.code.replace("-", "").toLowerCase();
  const finished = await (await post("/api/app/pair/finish", { code: loose })).json();
  assert.match(finished.token, /^rdr_/);
  assert.equal(finished.email, "me@example.com");
  const state = await (await fetch(`${base}/api/app/state`, { headers: { authorization: `Bearer ${finished.token}` } })).json();
  assert.equal(state.email, "me@example.com");

  // Single use.
  const again = await post("/api/app/pair/finish", { code: started.code });
  assert.equal(again.status, 400);
  assert.match((await again.json()).error, /wrong or expired/);

  // Guessing is rate limited per address.
  let last = 0;
  for (let attempt = 0; attempt < 11; attempt += 1) {
    last = (await post("/api/app/pair/finish", { code: "AAAA-AAAA" })).status;
  }
  assert.equal(last, 429);
});

serverTest("signing out of the app revokes its token and the next sign-in can pick another account", async (t) => {
  const { base, dbPath } = await bootServer(t, {
    GOOGLE_CLIENT_ID: "test-google-client",
    GOOGLE_CLIENT_SECRET: "test-google-secret",
    GITHUB_CLIENT_ID: "test-github-client",
    GITHUB_CLIENT_SECRET: "test-github-secret",
  });
  const appToken = "rdr_signout_test_app";
  const otherToken = "rdr_signout_test_other";
  const now = new Date().toISOString();
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  const insertToken = db.prepare(
    "insert or replace into rudder_tokens (token_hash, account_id, email, created_at, last_used_at) values (?,?,?,?,?)",
  );
  insertToken.run(tokenHash(appToken), "acct-first", "first@example.com", now, now);
  insertToken.run(tokenHash(otherToken), "acct-first", "first@example.com", now, now);
  db.close();
  const bearer = (token) => ({ authorization: `Bearer ${token}` });

  assert.equal((await fetch(`${base}/api/app/state`, { headers: bearer(appToken) })).status, 200);
  assert.equal((await fetch(`${base}/api/app/sign-out`)).status, 405);
  const out = await fetch(`${base}/api/app/sign-out`, { method: "POST", headers: bearer(appToken) });
  assert.equal(out.status, 200);
  assert.equal((await fetch(`${base}/api/app/state`, { headers: bearer(appToken) })).status, 401, "the signed-out token is revoked");
  assert.equal((await fetch(`${base}/api/app/state`, { headers: bearer(otherToken) })).status, 200, "other devices stay signed in");
  // Already signed out, or no token at all: still fine.
  assert.equal((await fetch(`${base}/api/app/sign-out`, { method: "POST", headers: bearer(appToken) })).status, 200);
  assert.equal((await fetch(`${base}/api/app/sign-out`, { method: "POST" })).status, 200);

  // The shells share the system browser's Google and GitHub sessions, so the
  // provider must show its account picker instead of reusing the old account.
  for (const [provider, host] of [["google", "accounts.google.com"], ["github", "github.com"]]) {
    const login = await fetch(`${base}/app/login?native=1&provider=${provider}`, { redirect: "manual" });
    assert.equal(login.status, 302, `${provider} login redirects`);
    const target = new URL(login.headers.get("location"));
    assert.equal(target.host, host);
    assert.equal(target.searchParams.get("prompt"), "select_account", `${provider} shows the account picker`);
  }
});

// GitHub lets only the owner authorize a private app, and without Email
// addresses a user who hides their email has none to sign in with.
serverTest("the GitHub App manifest makes a sign-in anyone can use", async (t) => {
  const { base } = await bootServer(t, { RUDDER_ADMIN_TOKEN: "admin-test-token" });
  assert.equal((await fetch(`${base}/setup/github`)).status, 401);
  const page = await (await fetch(`${base}/setup/github`, { headers: { authorization: "Bearer admin-test-token" } })).text();
  const raw = page.match(/name="manifest" value="([^"]*)"/)?.[1];
  assert.ok(raw, "the setup page posts a manifest");
  const manifest = JSON.parse(raw.replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&"));
  assert.equal(manifest.public, true);
  assert.deepEqual(manifest.default_permissions, { emails: "read" });
  assert.deepEqual(manifest.callback_urls, [`${base}/api/auth/callback/github`]);
});

serverTest("a failed worker heartbeat records why", async (t) => {
  const { base, dbPath } = await bootServer(t);
  const workerToken = "rdrw_fail_test";
  const now = new Date().toISOString();
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.prepare(
    "insert into rudder_workspaces (id, account_id, workspace_key, status, worker_token_hash, created_at, updated_at) values (?,?,?,?,?,?,?)",
  ).run("ws-fail", "acct", "k", "running", tokenHash(workerToken), now, now);
  db.close();
  const res = await fetch(`${base}/api/rudder/workspace/ws-fail/heartbeat`, {
    method: "POST",
    headers: { authorization: `Bearer ${workerToken}`, "content-type": "application/json" },
    body: JSON.stringify({ state: "failed", exitCode: 2, reason: "git clone failed: Repository not found" }),
  });
  assert.equal(res.status, 200);
  const check = new Database(dbPath, { readonly: true });
  const row = check.prepare("select status, failure_reason from rudder_workspaces where id = 'ws-fail'").get();
  check.close();
  assert.deepEqual(row, { status: "failed", failure_reason: "git clone failed: Repository not found" });
});

// ---------------------------------------------------------------------------
// Transcripts.
// ---------------------------------------------------------------------------

function fixtureRepo(record) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-transcript-"));
  fs.mkdirSync(path.join(dir, ".rudder", "runs", record.id), { recursive: true });
  fs.writeFileSync(path.join(dir, ".rudder", "runs", record.id, "run.json"), JSON.stringify(record));
  return dir;
}

nodeTest("a Claude transcript becomes chat messages with tool calls matched to their results", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-home-"));
  const cwd = "/workspace/code/libra";
  const sessionId = "11111111-2222-3333-4444-555555555555";
  const projectDir = path.join(home, ".claude", "projects", cwd.replace(/[^A-Za-z0-9-]/g, "-"));
  fs.mkdirSync(projectDir, { recursive: true });
  const lines = [
    { type: "user", uuid: "u1", timestamp: "2026-10-15T10:00:00Z", message: { role: "user", content: "Objective: fix the webhook\nDone when: tests pass\n\nRudder-specific context injected by Rudder:\n- use jj\n\nfix the webhook" } },
    { type: "user", uuid: "u0", message: { role: "user", content: "<system-reminder>internal</system-reminder>" } },
    { type: "assistant", uuid: "a1", timestamp: "2026-10-15T10:00:05Z", message: { role: "assistant", content: [
      { type: "thinking", thinking: "hidden" },
      { type: "text", text: "Looking at **the handler**." },
      { type: "tool_use", id: "t1", name: "Bash", input: { command: "npm test" } },
    ] } },
    { type: "assistant", uuid: "side", isSidechain: true, message: { role: "assistant", content: [{ type: "text", text: "subagent chatter" }] } },
    { type: "user", uuid: "u2", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", is_error: true, content: [{ type: "text", text: "1 failing" }] }] } },
    { type: "attachment", attachment: { type: "remote_session", url: "https://claude.ai/code/session_01AbCdEf" } },
    { type: "assistant", uuid: "a2", message: { role: "assistant", content: [{ type: "text", text: "Fixed; tests pass." }] } },
  ];
  fs.writeFileSync(path.join(projectDir, `${sessionId}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
  const record = { id: "run-1", backend: "claude", task: "Objective: fix the webhook\nDone when: tests pass\n\nfix the webhook", taskSummary: "Fix the webhook", session: { nativeSessionId: sessionId }, workspace: { path: cwd } };
  const repo = fixtureRepo(record);

  const transcript = readTranscript(repo, "run-1", { limit: 50, home });
  assert.equal(transcript.title, "Fix the webhook");
  assert.deepEqual(
    transcript.messages.map((m) => [m.role, m.text || m.tool?.name]),
    [["user", "fix the webhook"], ["assistant", "Looking at **the handler**."], ["tool", "Bash"], ["assistant", "Fixed; tests pass."]],
  );
  const tool = transcript.messages[2].tool;
  assert.deepEqual(tool, { name: "Bash", input: "npm test", output: "1 failing", isError: true });
  assert.equal(transcript.messages[0].ts, Date.parse("2026-10-15T10:00:00Z"));
  const preview = lastAssistantText(record, { home });
  assert.equal(preview.text, "Fixed; tests pass.");
  assert.equal(preview.remoteUrl, "https://claude.ai/code/session_01AbCdEf", "the Remote Control session link");
  assert.throws(() => readTranscript(repo, "../../etc", { home }), /agent not found/);
});

nodeTest("transcript lookups and previews are remembered between state publishes", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-home-"));
  try {
    const sessionId = "5f1d2c3b-aaaa-bbbb-cccc-000000000001";
    const record = { id: "run-x", backend: "claude", session: { nativeSessionId: sessionId }, workspace: { path: "/nowhere" } };
    // A miss searches every project folder, so it is not repeated right away.
    assert.equal(transcriptFile(record, home, 1_000), null);
    const projectDir = path.join(home, ".claude", "projects", "-elsewhere");
    fs.mkdirSync(projectDir, { recursive: true });
    const file = path.join(projectDir, `${sessionId}.jsonl`);
    const say = (text) => fs.writeFileSync(file, `${JSON.stringify({ type: "assistant", uuid: text, message: { role: "assistant", content: [{ type: "text", text }] } })}\n`);
    say("first");
    assert.equal(transcriptFile(record, home, 2_000), null, "still the remembered miss");
    assert.equal(transcriptFile(record, home, 40_000), file, "searched again after the recheck window");
    // The session's own folder is one stat, checked every time: a session
    // that starts writing after a miss shows at once.
    const ownId = "5f1d2c3b-aaaa-bbbb-cccc-000000000002";
    const own = { ...record, session: { nativeSessionId: ownId }, workspace: { path: "/work/repo" } };
    assert.equal(transcriptFile(own, home, 1_000), null);
    const ownFile = path.join(home, ".claude", "projects", "-work-repo", `${ownId}.jsonl`);
    fs.mkdirSync(path.dirname(ownFile), { recursive: true });
    fs.writeFileSync(ownFile, "{}\n");
    assert.equal(transcriptFile(own, home, 2_000), ownFile);
    // A busy transcript is read again at most every few seconds.
    const first = lastAssistantText(record, { home, now: 40_000 });
    assert.equal(first.text, "first");
    say("second");
    assert.equal(lastAssistantText(record, { home, cache: first.cacheEntry, now: 41_000 }).text, "first");
    assert.equal(lastAssistantText(record, { home, cache: first.cacheEntry, now: 46_000 }).text, "second");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

nodeTest("a Codex rollout written after a miss shows at once", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-home-"));
  try {
    const threadId = "01a1f1a1-c179-7e72-8511-eff6456435d9";
    const record = { id: "run-c", backend: "codex", session: { nativeSessionId: threadId } };
    // Late on the 14th in UTC: a zone ahead of UTC files it under the 15th.
    const now = Date.parse("2026-10-14T23:30:00Z");
    assert.equal(transcriptFile(record, home, now), null, "the thread has no rollout yet");
    const day = path.join(home, ".codex", "sessions", "2026", "10", "15");
    fs.mkdirSync(day, { recursive: true });
    const file = path.join(day, `rollout-2026-10-15T08-30-01-${threadId}.jsonl`);
    fs.writeFileSync(file, `${JSON.stringify({ type: "session_meta", payload: { id: threadId } })}\n`);
    assert.equal(transcriptFile(record, home, now + 1_000), file, "found within the recheck window");
    assert.equal(transcriptFile(record, home, now + 2_000), file);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

nodeTest("a Codex rollout becomes chat messages, including code-mode tool calls", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-home-"));
  const sessionId = "01a13ce1-6861-7893-b4a0-9fb8e889dd57";
  const day = path.join(home, ".codex", "sessions", "2026", "10", "14");
  fs.mkdirSync(day, { recursive: true });
  const item = (payload) => ({ type: "response_item", timestamp: "2026-10-14T17:06:07Z", payload });
  const lines = [
    { type: "session_meta", payload: { id: sessionId } },
    item({ type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>cwd</environment_context>" }] }),
    item({ type: "message", role: "user", content: [{ type: "input_text", text: "Rudder-specific context injected by Rudder: be the owner\n\nadd billing" }] }),
    item({ type: "custom_tool_call", name: "exec", call_id: "c1", input: 'text(await tools.exec_command({cmd:"rg billing src"}))' }),
    item({ type: "custom_tool_call_output", call_id: "c1", output: [{ type: "input_text", text: "src/billing.ts" }] }),
    item({ type: "function_call", name: "shell", call_id: "c2", arguments: JSON.stringify({ command: ["bash", "-lc", "npm test"] }) }),
    item({ type: "function_call_output", call_id: "c2", output: JSON.stringify({ output: "boom", metadata: { exit_code: 1 } }) }),
    item({ type: "message", role: "assistant", content: [{ type: "output_text", text: "Billing is in." }] }),
    // An answer to an async question reads as what was answered.
    item({ type: "message", role: "user", content: [{ type: "input_text", text: `<send_user_message_question_reply>\n${JSON.stringify([{ answer: "Ship it", question: "Ship now?", questionItemId: JSON.stringify(["request_user_input_async", "call_9", 0]) }])}\n</send_user_message_question_reply>` }] }),
  ];
  fs.writeFileSync(path.join(day, `rollout-2026-10-14T17-06-07-${sessionId}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
  const repo = fixtureRepo({ id: "run-2", backend: "codex", task: "add billing", session: { nativeSessionId: sessionId } });

  const transcript = readTranscript(repo, "run-2", { limit: 50, home });
  assert.deepEqual(
    transcript.messages.map((m) => [m.role, m.text || m.tool?.input]),
    [["user", "add billing"], ["tool", "rg billing src"], ["tool", "npm test"], ["assistant", "Billing is in."], ["user", "Ship it"]],
  );
  assert.equal(transcript.messages[1].tool.output, "src/billing.ts");
  assert.deepEqual([transcript.messages[2].tool.output, transcript.messages[2].tool.isError], ["boom", true]);
});

nodeTest("a discussion's, main agent's or All agents chat's first message shows as what the user asked", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-home-"));
  const cwd = "/workspace/code/libra";
  const projectDir = path.join(home, ".claude", "projects", cwd.replace(/[^A-Za-z0-9-]/g, "-"));
  fs.mkdirSync(projectDir, { recursive: true });
  const framed = {
    "33333333-2222-3333-4444-555555555551": "Rudder discussion scope:\nYou own one discussion or planning session in the current checkout.\n\nOriginal request:\nlet's discuss the webhook",
    "33333333-2222-3333-4444-555555555552": "let's discuss the webhook\n\nRudder: you own this request in the user's checkout. Preserve unrelated edits.\n- Ship only when asked.",
    "33333333-2222-3333-4444-555555555553": "let's discuss the webhook\n\nRudder: you are the All agents chat. You talk to the user's agents in every project on this machine through your all_agents tools.",
  };
  for (const [sessionId, content] of Object.entries(framed)) {
    const lines = [
      { type: "user", uuid: "u1", message: { role: "user", content } },
      { type: "assistant", uuid: "a1", parentUuid: "u1", message: { role: "assistant", content: [{ type: "text", text: "Sure." }] } },
    ];
    fs.writeFileSync(path.join(projectDir, `${sessionId}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
    const repo = fixtureRepo({ id: "run-5", backend: "claude", task: "let's discuss the webhook", session: { nativeSessionId: sessionId }, workspace: { path: cwd } });
    const transcript = readTranscript(repo, "run-5", { limit: 50, home });
    assert.deepEqual(transcript.messages.map((m) => [m.role, m.text]), [["user", "let's discuss the webhook"], ["assistant", "Sure."]]);
  }
});

nodeTest("Claude Code's error notes name the chat's controls, not its terminal keys", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-home-"));
  try {
    const cwd = "/workspace/code/libra";
    const sessionId = "44444444-2222-3333-4444-555555555555";
    const projectDir = path.join(home, ".claude", "projects", cwd.replace(/[^A-Za-z0-9-]/g, "-"));
    fs.mkdirSync(projectDir, { recursive: true });
    const note = "API Error: Fable 5.2's safeguards flagged this message.\n\nDouble press esc to edit your last message, or try a different model with /model.\n\nRequest ID: req_1";
    const lines = [
      { type: "user", uuid: "u1", message: { role: "user", content: "disable the alerts" } },
      { type: "assistant", uuid: "a1", isApiErrorMessage: true, message: { model: "<synthetic>", role: "assistant", content: [{ type: "text", text: note }] } },
      // The agent's own words are never changed.
      { type: "user", uuid: "u2", message: { role: "user", content: "what did it say?" } },
      { type: "assistant", uuid: "a2", message: { role: "assistant", content: [{ type: "text", text: "It said: Double press esc to edit your last message, or try a different model with /model." }] } },
    ];
    fs.writeFileSync(path.join(projectDir, `${sessionId}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
    const repo = fixtureRepo({ id: "run-7", backend: "claude", task: "disable the alerts", session: { nativeSessionId: sessionId }, workspace: { path: cwd } });
    const [, error, , reply] = readTranscript(repo, "run-7", { limit: 50, home }).messages;
    assert.equal(error.text, "API Error: Fable 5.2's safeguards flagged this message.\n\nEdit your last message, or pick a different model under the message box.\n\nRequest ID: req_1");
    assert.match(reply.text, /Double press esc/);
    fs.rmSync(repo, { recursive: true, force: true });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

nodeTest("a compacted conversation shows one marker with its sizes, its duration and the summary, not a message from the user", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-home-"));
  const repos = [];
  try {
    const cwd = "/workspace/code/libra";
    const sessionId = "22222222-2222-3333-4444-555555555555";
    const projectDir = path.join(home, ".claude", "projects", cwd.replace(/[^A-Za-z0-9-]/g, "-"));
    fs.mkdirSync(projectDir, { recursive: true });
    // Claude Code 2.1.328 writes the boundary and the summary once the compaction ends.
    const lines = [
      { type: "user", uuid: "u1", message: { role: "user", content: "fix the webhook" } },
      { type: "assistant", uuid: "a1", message: { role: "assistant", content: [{ type: "text", text: "On it." }] } },
      { type: "system", subtype: "compact_boundary", uuid: "cb1", timestamp: "2026-10-16T11:21:00.799Z", content: "Conversation compacted", level: "info", version: "2.1.328",
        compactMetadata: { trigger: "auto", preTokens: 367082, postTokens: 24989, cumulativeDroppedTokens: 342093, durationMs: 63301, preservedSegment: { headUuid: "h", anchorUuid: "s1", tailUuid: "t" } } },
      { type: "user", uuid: "s1", isCompactSummary: true, isVisibleInTranscriptOnly: true, message: { role: "user", content: "This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\nSummary:\n1. Fix the **webhook**.\n\nIf you need specific details from before compaction (like exact code snippets), read the full transcript at: /x.jsonl\nContinue the conversation from where it left off without asking the user any further questions." } },
      { type: "assistant", uuid: "a2", message: { role: "assistant", content: [{ type: "text", text: "Picking up the webhook fix." }] } },
      // A prompt that sets off an auto-compaction is written before the
      // boundary and again, with the same uuid, after the summary.
      { type: "user", uuid: "u2", timestamp: "2026-10-16T11:30:00.000Z", message: { role: "user", content: "and the retries?" } },
      { type: "system", subtype: "compact_boundary", uuid: "cb2", timestamp: "2026-10-16T11:30:00.100Z", content: "Conversation compacted", level: "info", version: "2.1.328", compactMetadata: { trigger: "auto", preTokens: 367000, postTokens: 27000 } },
      { type: "user", uuid: "s2", isCompactSummary: true, isVisibleInTranscriptOnly: true, message: { role: "user", content: "This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\nSummary:\n1. Retries." } },
      { type: "user", uuid: "u2", timestamp: "2026-10-16T11:30:00.000Z", message: { role: "user", content: "and the retries?" } },
      { type: "assistant", uuid: "a3", message: { role: "assistant", content: [{ type: "text", text: "Retries are in." }] } },
    ];
    fs.writeFileSync(path.join(projectDir, `${sessionId}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
    // While a compaction runs, only the dashboard's reading of the pane says so:
    // here a second one, started after the first one's marker.
    const since = Date.parse("2026-10-16T11:40:00Z");
    const record = { id: "run-4", backend: "claude", task: "fix the webhook", session: { nativeSessionId: sessionId }, workspace: { path: cwd }, compactingSince: since };
    const repo = fixtureRepo({ ...record, process: { pid: process.pid } });
    repos.push(repo);
    const transcript = readTranscript(repo, "run-4", { limit: 50, home });
    assert.deepEqual(transcript.messages.map((m) => [m.role, m.kind ?? null, m.text]), [
      ["user", null, "fix the webhook"],
      ["assistant", null, "On it."],
      ["system", "compact", "Context compacted"],
      ["assistant", null, "Picking up the webhook fix."],
      ["user", null, "and the retries?"],
      ["system", "compact", "Context compacted"],
      ["assistant", null, "Retries are in."],
    ]);
    assert.deepEqual(transcript.messages[2].compact, { trigger: "auto", preTokens: 367082, postTokens: 24989, durationMs: 63301, summary: "1. Fix the **webhook**." });
    assert.equal(transcript.messages[2].ts, Date.parse("2026-10-16T11:21:00.799Z"));
    assert.deepEqual(transcript.compacting, { since });
    // A record left behind by a process that is gone is not compacting, nor
    // is one whose compaction's marker has landed.
    const gone = fixtureRepo({ ...record, process: { pid: 2 ** 22 + 1 } });
    const landed = fixtureRepo({ ...record, compactingSince: Date.parse("2026-10-16T11:20:00Z"), process: { pid: process.pid } });
    repos.push(gone, landed);
    assert.equal(readTranscript(gone, "run-4", { limit: 50, home }).compacting, null);
    assert.equal(readTranscript(landed, "run-4", { limit: 50, home }).compacting, null);

    // Codex 0.170: `compacted` (its summary encrypted, `message` empty), the
    // first token_count of the smaller context, then the ContextCompaction item.
    const codexId = "01a13ce1-6861-7893-b4a0-9fb8e889dd58";
    const day = path.join(home, ".codex", "sessions", "2026", "10", "16");
    fs.mkdirSync(day, { recursive: true });
    const tokens = (total) => ({ type: "event_msg", timestamp: "2026-10-16T11:59:00Z", payload: { type: "token_count", info: { last_token_usage: { total_tokens: total }, total_token_usage: { total_tokens: 8_536_053 }, model_context_window: 258_400 } } });
    const codexLines = [
      { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "add billing" }] } },
      tokens(150_629),
      { type: "compacted", timestamp: "2026-10-16T12:00:00Z", payload: { message: "", window_number: 1, replacement_history: [{ type: "message", role: "user", content: [{ type: "input_text", text: "add billing" }] }, { type: "compaction", encrypted_content: "x" }] } },
      tokens(32_710),
      { type: "event_msg", timestamp: "2026-10-16T12:00:00Z", payload: { type: "item_completed", started_at_ms: 1_795_078_966_325, completed_at_ms: 1_795_079_016_200, item: { id: "c1", type: "ContextCompaction" } } },
      { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Billing is in." }] } },
      tokens(33_100),
    ];
    fs.writeFileSync(path.join(day, `rollout-2026-10-16T12-00-00-${codexId}.jsonl`), `${codexLines.map((l) => JSON.stringify(l)).join("\n")}\n`);
    const codexRepo = fixtureRepo({ id: "run-5", backend: "codex", task: "add billing", session: { nativeSessionId: codexId } });
    repos.push(codexRepo);
    const codex = readTranscript(codexRepo, "run-5", { limit: 50, home });
    assert.deepEqual(codex.messages.map((m) => [m.role, m.kind ?? null]), [["user", null], ["system", "compact"], ["assistant", null]]);
    assert.deepEqual(codex.messages[1].compact, { trigger: "auto", preTokens: 150_629, postTokens: 32_710, durationMs: 49_875, summary: "" });
    assert.equal(codex.compacting, null);
  } finally {
    for (const dir of [home, ...repos]) fs.rmSync(dir, { recursive: true, force: true });
  }
});

nodeTest("an Antigravity transcript becomes chat messages, and its prompts can be edited", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const conversation = "7f0c2a52-1b9e-4c55-9f43-2d0a8e6c1b10";
  const logs = path.join(home, ".gemini", "antigravity-cli", "brain", conversation, ".system_generated", "logs");
  fs.mkdirSync(logs, { recursive: true });
  const steps = [
    { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-11-19T05:10:00Z", content: "<USER_REQUEST>\nObjective: run the tests\nDone when: they pass\n\nRudder-specific context injected by Rudder:\n- use jj\n\nrun the tests\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-11-19T05:10:00Z.\n</ADDITIONAL_METADATA>" },
    // agy 1.5 logs a response's tool calls on it (arg values JSON-encoded)
    // and each call's result as a GENERIC step after it, in order.
    { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", model: "gemini-3.8-flash", input_tokens: 2233, output_tokens: 69, content: "Running them.", tool_calls: [
      { name: "read_file", args: { Path: '"/repo/package.json"', StartLine: "1", EndLine: "20" } },
      { name: "run_command", args: { CommandLine: '"npm test"', WaitMsBeforeAsync: "5000", toolSummary: '"Run the tests"' } },
    ] },
    { step_index: 3, source: "MODEL", type: "GENERIC", status: "DONE", created_at: "2026-11-19T05:10:02Z", content: "Created At: 2026-11-19T05:10:02Z\nCompleted At: 2026-11-19T05:10:02Z\nShowing lines 1-20 of 20\n1: {" },
    { step_index: 4, source: "MODEL", type: "GENERIC", status: "DONE", created_at: "2026-11-19T05:10:03Z", content: "Created At: 2026-11-19T05:10:03Z\nCompleted At: 2026-11-19T05:10:09Z\nCreated At: 2026-11-19T05:10:03Z\nCompleted At: 2026-11-19T05:10:09Z\nCommand exited with code 1.\n\nCommand output:\n1 failing" },
    { step_index: 5, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", model: "gemini-3.8-flash", input_tokens: 2344, output_tokens: 5, content: "One test fails." },
    // The notes agy adds for the model after what was typed are not the user's words.
    { step_index: 6, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-11-19T05:11:00Z", content: "<USER_REQUEST>\nfix it\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-11-19T05:11:00Z.\n</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from None to Gemini 4 Neon (Low). No need to comment on this change if the user doesn't ask about it.\n</USER_SETTINGS_CHANGE>" },
    { step_index: 7, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", model: "gemini-3.8-flash", input_tokens: 2400, output_tokens: 5, content: LONG_REPLY },
  ];
  // agy 1.5.14 writes each step twice: whole in transcript_full.jsonl, and
  // cut at about 4 KB in transcript.jsonl, which the chat must not show.
  fs.writeFileSync(path.join(logs, "transcript_full.jsonl"), `${steps.map((s) => JSON.stringify(s)).join("\n")}\n{"step_index":8,"sou`);
  const cut = steps.map((s) => (s.content === LONG_REPLY ? { ...s, content: `${LONG_REPLY.slice(0, 4096)}<truncated ${LONG_REPLY.length - 4096} bytes>`, truncated_fields: ["content"] } : s));
  fs.writeFileSync(path.join(logs, "transcript.jsonl"), `${cut.map((s) => JSON.stringify(s)).join("\n")}\n`);
  const record = { id: "run-agy", backend: "antigravity", task: "Objective: run the tests\nDone when: they pass\n\nrun the tests", session: { nativeSessionId: conversation } };
  const repo = fixtureRepo(record);
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const transcript = readTranscript(repo, "run-agy", { limit: 50, home });
  assert.deepEqual(transcript.messages.map((m) => [m.role, m.text || m.tool?.name]), [
    ["user", "run the tests"],
    ["assistant", "Running them."],
    ["tool", "read_file"],
    ["tool", "run_command"],
    ["assistant", "One test fails."],
    ["user", "fix it"],
    ["assistant", LONG_REPLY],
  ]);
  assert.equal(transcript.messages[2].tool.input, "/repo/package.json:1-20");
  assert.equal(transcript.messages[2].tool.output, "Showing lines 1-20 of 20\n1: {");
  assert.deepEqual([transcript.messages[3].tool.input, transcript.messages[3].tool.isError], ["npm test", true]);
  assert.equal(transcript.messages[3].tool.output, "Command exited with code 1.\n\nCommand output:\n1 failing");
  assert.deepEqual(transcript.edits, [
    {
      messageId: "s0",
      entry: "s0",
      text: "Objective: run the tests\nDone when: they pass\n\nRudder-specific context injected by Rudder:\n- use jj\n\nrun the tests",
    },
    {
      messageId: "s6",
      entry: "s6",
      text: "fix it",
    },
  ]);
  assert.equal(transcript.stats.model, "gemini-3.8-flash");
  assert.ok(lastAssistantText(record, { home }).text.startsWith("Fixed. Every test passes"));
  assert.doesNotMatch(lastAssistantText(record, { home }).text, /<truncated/);

  // Only the cut-short file: the chat says so instead of showing cut replies.
  fs.rmSync(path.join(logs, "transcript_full.jsonl"));
  assert.throws(() => readTranscript(repo, "run-agy", { limit: 50, home }), /no transcript_full\.jsonl/);
});

// An Antigravity reply longer than the 4 KB agy keeps in transcript.jsonl.
const LONG_REPLY = `Fixed. ${"Every test passes now, and the flaky one waits for its server. ".repeat(120)}`.trim();

nodeTest("agent stats: output speed over the last five responses and context left, through a compaction", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-home-"));
  const repos = [];
  try {
    const at = (s) => new Date(Date.parse("2026-10-20T10:00:00Z") + s * 1000).toISOString();
    const jsonl = (lines) => `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`;
    fs.mkdirSync(path.join(home, ".rudder"), { recursive: true });
    fs.writeFileSync(path.join(home, ".rudder", "models-dev.json"), JSON.stringify({ anthropic: { models: { "claude-opus-5-5": { limit: { context: 1_000_000 } } } } }));
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(home, ".claude", "settings.json"), JSON.stringify({ modelSettings: { "claude-opus-5-5": { autoCompactWindow: 400_000 } } }));

    // Claude: each response starts at its api-request (or the tool result
    // before it) and ends at its last block; blocks repeat the usage.
    const cwd = "/workspace/code/libra";
    const sessionId = "33333333-2222-3333-4444-555555555555";
    const projectDir = path.join(home, ".claude", "projects", cwd.replace(/[^A-Za-z0-9-]/g, "-"));
    fs.mkdirSync(projectDir, { recursive: true });
    const usage = (output, cacheRead = 1000) => ({ input_tokens: 2, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: 3000, output_tokens: output });
    const reply = (id, end, output, cacheRead) => [
      { type: "assistant", uuid: `${id}a`, timestamp: at(end - 1), message: { id, model: "claude-opus-5-5", role: "assistant", stop_reason: "tool_use", usage: usage(output, cacheRead), content: [{ type: "thinking", thinking: "" }] } },
      { type: "assistant", uuid: `${id}b`, timestamp: at(end), message: { id, model: "claude-opus-5-5", role: "assistant", stop_reason: "tool_use", usage: usage(output, cacheRead), content: [{ type: "tool_use", id: `${id}t`, name: "Bash", input: { command: "ls" } }] } },
      { type: "user", uuid: `${id}r`, timestamp: at(end + 0.5), message: { role: "user", content: [{ type: "tool_result", tool_use_id: `${id}t`, content: "ok" }] } },
    ];
    const request = (s) => ({ type: "api-request", timestamp: at(s), querySource: "repl_main_thread" });
    const claudeFile = path.join(projectDir, `${sessionId}.jsonl`);
    fs.writeFileSync(claudeFile, jsonl([
      { type: "user", uuid: "u1", timestamp: at(0), message: { role: "user", content: "fix the webhook" } },
      request(0), ...reply("m1", 10, 100), // 10 tok/s, older than the last five
      request(11), ...reply("m2", 16, 400), // 80
      // A subagent's response and Claude Code's own error note are not the agent's output.
      { type: "assistant", uuid: "side", isSidechain: true, timestamp: at(17), message: { id: "side", model: "claude-opus-5-5", stop_reason: "end_turn", usage: usage(9000), content: [] } },
      { type: "assistant", uuid: "syn", timestamp: at(17), message: { id: "syn", model: "<synthetic>", stop_reason: "stop_sequence", usage: usage(0), content: [] } },
      ...reply("m3", 26.5, 1200), // 120, timed from the tool result at 16.5 (no api-request entry)
      request(27), ...reply("m4", 29, 200), // 100
      request(30), ...reply("m5", 33, 300), // 100
      request(34), ...reply("m6", 40, 500, 150_000), // 83
    ]));
    const claudeRepo = fixtureRepo({ id: "run-6", backend: "claude", task: "fix the webhook", session: { nativeSessionId: sessionId }, workspace: { path: cwd } });
    repos.push(claudeRepo);
    const claude = readTranscript(claudeRepo, "run-6", { limit: 50, home }).stats;
    assert.equal(claude.model, "claude-opus-5-5");
    // Summed over the last five: 2600 tokens in 26 s, not the mean of the rates (96.7).
    assert.equal(claude.speed.tokensPerSecond, 100);
    assert.deepEqual(claude.speed.responses.map((r) => [r.tokens, r.ms]), [[400, 5000], [1200, 10000], [200, 2000], [300, 3000], [500, 6000]]);
    // Context: the newest response's input and output, against the smaller of
    // the model's window and the auto-compact window Claude Code was given.
    assert.deepEqual(claude.context, { used: 2 + 150_000 + 3000 + 500, at: Date.parse(at(40)), window: 400_000, modelWindow: 1_000_000, autoCompactWindow: 400_000, compactedAt: null });

    fs.appendFileSync(claudeFile, jsonl([
      { type: "system", subtype: "compact_boundary", uuid: "cb", timestamp: at(60), compactMetadata: { trigger: "auto", preTokens: 367_000, postTokens: 21_000 } },
    ]));
    const compacted = readTranscript(claudeRepo, "run-6", { limit: 50, home }).stats;
    assert.equal(compacted.context.used, 21_000, "drops to the compacted size at once");
    assert.equal(compacted.context.compactedAt, Date.parse(at(60)));
    fs.appendFileSync(claudeFile, jsonl([request(61), ...reply("m7", 65, 400, 18_000)]));
    assert.equal(readTranscript(claudeRepo, "run-6", { limit: 50, home }).stats.context.used, 2 + 18_000 + 3000 + 400);

    // Codex: a response runs from the newest input before its first output
    // item to its token_usage_record; context is Codex's own token_count.
    const codexId = "01a13ce1-6861-7893-b4a0-9fb8e889dd59";
    const day = path.join(home, ".codex", "sessions", "2026", "10", "20");
    fs.mkdirSync(day, { recursive: true });
    const item = (s, payload) => ({ type: "response_item", timestamp: at(s), payload });
    const record = (s, output) => ({ type: "token_usage_record", timestamp: at(s), payload: { usage: { input_tokens: 50_000, cached_input_tokens: 49_000, output_tokens: output } } });
    const count = (s, total) => ({ type: "event_msg", timestamp: at(s), payload: { type: "token_count", info: { last_token_usage: { total_tokens: total }, model_context_window: 475_000 } } });
    fs.writeFileSync(path.join(day, `rollout-2026-10-20T10-00-00-${codexId}.jsonl`), jsonl([
      { type: "turn_context", timestamp: at(0), payload: { model: "gpt-6.2-sol" } },
      item(0.1, { type: "message", role: "user", content: [{ type: "input_text", text: "add billing" }] }),
      item(2, { type: "reasoning", summary: [] }),
      item(4, { type: "custom_tool_call", name: "exec", call_id: "c1", input: "x" }),
      record(4.1, 390), // 4 s from the user message
      item(5, { type: "custom_tool_call_output", call_id: "c1", output: "ok" }),
      count(5.01, 50_390),
      item(6, { type: "reasoning", summary: [] }),
      item(8.5, { type: "function_call", name: "shell", call_id: "c2", arguments: "{}" }),
      // Output of a tool started mid-response does not move that response's start.
      item(8.8, { type: "function_call_output", call_id: "c2", output: "ok" }),
      record(9, 410), // 4 s from the tool output at 5
      count(9.01, 51_000),
      { type: "compacted", timestamp: at(20), payload: { message: "" } },
      count(20.02, 30_000),
    ]));
    const codexRepo = fixtureRepo({ id: "run-7", backend: "codex", task: "add billing", session: { nativeSessionId: codexId } });
    repos.push(codexRepo);
    const codex = readTranscript(codexRepo, "run-7", { limit: 50, home }).stats;
    assert.equal(codex.model, "gpt-6.2-sol");
    assert.deepEqual(codex.speed.responses.map((r) => [r.tokens, r.ms]), [[390, 4000], [410, 4000]]);
    assert.equal(codex.speed.tokensPerSecond, 100);
    assert.deepEqual(codex.context, { used: 30_000, window: 475_000, at: Date.parse(at(20.02)), modelWindow: 475_000, autoCompactWindow: null, compactedAt: Date.parse(at(20)) });

    // Antigravity: a response with tool calls runs from its created_at to its
    // first MODEL tool step; a finished tool-free response at the end of the
    // log ends at transcript_full.jsonl's mtime, while an earlier tool-free
    // reply before a user turn has no recorded end time and is skipped.
    const agyId = "ad37a2cd-509e-4441-ad7e-4ce9fb8a2273";
    const agyLogs = path.join(home, ".gemini", "antigravity-cli", "brain", agyId, ".system_generated", "logs");
    fs.mkdirSync(agyLogs, { recursive: true });
    const agyFile = path.join(agyLogs, "transcript_full.jsonl");
    fs.writeFileSync(agyFile, jsonl([
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: at(0), content: "<USER_REQUEST>\ncheck status\n</USER_REQUEST>" },
      { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: at(0), model: "gemini-4-carbon-medium", input_tokens: 4000, cache_read_tokens: 12_000, output_tokens: 400, tool_calls: [{ name: "run_command", args: { CommandLine: '"ls"', toolSummary: '"List files"' } }] },
      { step_index: 2, source: "MODEL", type: "GENERIC", status: "DONE", created_at: at(8), content: `Created At: ${at(8)}\nCompleted At: ${at(10)}\nok` },
      { step_index: 3, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: at(10), model: "gemini-4-carbon-medium", input_tokens: 2000, cache_read_tokens: 16_000, output_tokens: 250, content: "First pass done." },
      { step_index: 4, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: at(120), content: "<USER_REQUEST>\nship it\n</USER_REQUEST>" },
      { step_index: 5, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: at(120), model: "gemini-4-carbon-medium", input_tokens: 2500, cache_read_tokens: 18_000, output_tokens: 600, content: "Shipped." },
    ]));
    const agyEndSec = Date.parse(at(132)) / 1000;
    fs.utimesSync(agyFile, agyEndSec, agyEndSec);
    const agyRepo = fixtureRepo({ id: "run-8", backend: "antigravity", task: "check status", session: { nativeSessionId: agyId } });
    repos.push(agyRepo);
    const agy = readTranscript(agyRepo, "run-8", { limit: 50, home }).stats;
    assert.equal(agy.model, "gemini-4-carbon-medium");
    assert.deepEqual(agy.speed.responses.map((r) => [r.tokens, r.ms]), [[400, 8000], [600, 12_000]]);
    assert.equal(agy.speed.tokensPerSecond, 50);
  } finally {
    for (const dir of [home, ...repos]) fs.rmSync(dir, { recursive: true, force: true });
  }
});

nodeTest("an agent with no session yet shows the prompts Rudder recorded", () => {
  const repo = fixtureRepo({ id: "run-3", backend: "claude", task: "t", turns: [{ ts: "1789425365440", prompt: "start here", source: "user" }] });
  const transcript = readTranscript(repo, "run-3", { home: os.tmpdir() });
  assert.deepEqual(transcript.messages, [{ id: "turn-0", role: "user", ts: 1789425365440, text: "start here", recorded: true }]);
});

// The supervisor itself must boot. 2.16.5 shipped a home.mjs that crashed in
// its first second (a `let` read before initialization), and every project on
// the machine went down with it; nothing short of running it caught that.
const workerDir = path.join(cloudDir, "worker");
const workerReady = cloudReady && fs.existsSync(path.join(workerDir, "node_modules", "ws")) && fs.existsSync(path.join(workerDir, "node_modules", "node-pty"));
(workerReady ? nodeTest : (name, fn) => nodeTest(name, { skip: "worker deps not installed (npm --prefix cloud/worker install)" }, fn))(
  "the home supervisor boots, connects its control socket and reports credentials",
  async (t) => {
    const newImage = "registry.fly.io/workers:new";
    const { base, dbPath, log: serverLog } = await bootServer(t, { RUDDER_WORKER_IMAGE: newImage });
    const cliToken = "rdr_boot_test_cli";
    const workerToken = "rdrw_boot_test_worker";
    // An update this home's host could not apply before this boot: Cloud still
    // waits on its token, and the host left the request and its reason on the
    // volume (cloud/host/rudder-home-apply-update).
    const failedToken = "rdrw_boot_test_failed_update_token";
    const reason = "docker pull was refused by registry.fly.io; log this host in again (sudo docker login registry.fly.io)";
    const now = new Date().toISOString();
    const db = new Database(dbPath);
    db.pragma("journal_mode = WAL");
    db.prepare("insert or replace into rudder_tokens (token_hash, account_id, email, created_at, last_used_at) values (?,?,?,?,?)")
      .run(tokenHash(cliToken), "acct-boot", "me@example.com", now, now);
    db.prepare(`insert into rudder_workspaces (id, account_id, workspace_key, repo_name, status, machine_id, worker_token_hash,
        worker_token_next_hash, worker_token_next_at, source_kind, created_at, updated_at, last_activity_at)
      values ('home-boot', 'acct-boot', 'home', 'home', 'running', 'm-boot', ?, ?, ?, 'home', ?, ?, ?)`).run(tokenHash(workerToken), tokenHash(failedToken), now, now, now, now);
    db.close();

    // Stand-ins for the agent CLIs: logged out, so the credential check finishes
    // fast and never touches a real account.
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-home-boot-"));
    const hostState = path.join(scratch, "volume", ".rudder-host");
    fs.mkdirSync(hostState, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(hostState, "desired.failed.json"), `${JSON.stringify({ image: newImage, workerToken: failedToken })}\n`, { mode: 0o600 });
    fs.writeFileSync(path.join(hostState, "desired.failed.reason"), `${reason}\n`);
    const bin = path.join(scratch, "bin");
    fs.mkdirSync(bin);
    for (const tool of ["codex", "opencode", "gh", "aws", "tailscaled", "tailscale"]) {
      fs.writeFileSync(path.join(bin, tool), "#!/bin/sh\necho '{\"loggedIn\":false}'\nexit 1\n", { mode: 0o755 });
    }
    // Claude signs in like the real CLI: `auth login` hands $BROWSER a URL
    // whose redirect is a server it runs here, and finishes on the callback.
    const fakeLogin = path.join(scratch, "fake-login.cjs");
    fs.writeFileSync(fakeLogin, `
      const http = require("node:http"), fs = require("node:fs"), path = require("node:path");
      const { execFileSync } = require("node:child_process");
      const state = "st" + Date.now();
      const server = http.createServer((req, res) => {
        const url = new URL(req.url, "http://localhost");
        if (url.pathname !== "/callback" || url.searchParams.get("state") !== state) { res.writeHead(400); res.end(); process.exit(1); }
        fs.writeFileSync(path.join(process.env.CLAUDE_CONFIG_DIR || process.env.HOME, ".claude-ok"), "1");
        res.writeHead(302, { location: "https://example.com/ok" }); res.end();
        console.log("Login successful."); setTimeout(() => process.exit(0), 20);
      });
      server.listen(0, "127.0.0.1", () => {
        const port = server.address().port;
        execFileSync(process.env.BROWSER, ["https://claude.example/oauth/authorize?redirect_uri=" + encodeURIComponent("http://localhost:" + port + "/callback") + "&state=" + state]);
        console.log("If the browser didn't open, visit: https://claude.example/oauth/authorize?code=true&redirect_uri=" + encodeURIComponent("https://platform.example/oauth/code/callback") + "&state=" + state);
        process.stdout.write("Paste code here if prompted > ");
      });
    `);
    const loginExpiresAt = new Date(Date.now() + 5 * 86_400_000).toISOString();
    fs.writeFileSync(path.join(bin, "agy"), `#!/usr/bin/env node
const fs = require("node:fs"), path = require("node:path");
const profile = path.join(process.env.HOME, ".agy-ok");
const args = process.argv.slice(2);
const logAt = args.indexOf("--log-file");
const logFile = logAt === -1 ? null : args.splice(logAt, 2)[1];
const [cmd] = args;
if (cmd === "models") {
  if (fs.existsSync(path.join(process.env.HOME, ".agy-models-error"))) {
    console.error("Model service unavailable"); process.exit(1);
  }
  if (fs.existsSync(profile)) {
    fs.writeFileSync(logFile, "I1122 21:10:53.314322 1 server_oauth.go:221] applyAuthResult: email=me@gmail.example, authMethod=consumer, quotaProject=\\n");
    console.log("Signed-in account models"); process.exit(0);
  }
  console.error("Error: Please sign in to view available models."); process.exit(1);
}
if (cmd === "-p") { console.error("Daily model usage limit reached"); process.exit(1); }
if (cmd || !process.stdin.isTTY || fs.readdirSync(process.cwd()).length) process.exit(2);
process.stdin.setRawMode(true);
let step = 0;
const keys = ["\\r", "/logout", "\\r"];
const output = ["? for shortcuts", "> /logout  Log out", "Select login method:"];
console.log("> Yes, I trust this folder\\nNo, exit");
process.stdin.on("data", (data) => {
  if (data.toString() !== keys[step]) process.exit(2);
  if (step === 2) fs.unlinkSync(profile);
  console.log(output[step++]);
});
`, { mode: 0o755 });
    // Each account's sign-in is in its own config dir (CLAUDE_CONFIG_DIR).
    fs.writeFileSync(path.join(bin, "claude"), `#!/bin/sh
dir="\${CLAUDE_CONFIG_DIR:-$HOME}"
case "$1 $2" in
  "auth login") exec "${process.execPath}" "${fakeLogin}" ;;
  "auth logout") rm -f "$dir/.claude-ok" ;;
  "auth status") if [ -f "$dir/.claude-ok" ]; then if [ -n "$CLAUDE_CONFIG_DIR" ]; then email=work@example.com; else email=me@example.com; fi; echo '{"loggedIn":true,"authMethod":"claude.ai","email":"'$email'","subscriptionType":"max","loginExpiresAt":"${loginExpiresAt}"}'; else echo '{"loggedIn":false}'; fi ;;
  *)
    [ "$5 $6" = "--output-format stream-json" ] || exit 1
    echo 'Warning: this sign-in ends soon.' >&2
    if [ -z "$CLAUDE_CONFIG_DIR" ]; then
      echo '{"type":"rate_limit_event","rate_limit_info":{"status":"rejected","rateLimitType":"seven_day","resetsAt":${Date.parse(loginExpiresAt) / 1000}}}'
      echo '{"type":"result","subtype":"error_during_execution","is_error":true,"errors":["Usage limit reached"]}'
      exit 1
    fi
    echo '{"type":"result","subtype":"success","is_error":false,"result":"Okay."}'
    ;;
esac
`, { mode: 0o755 });
    const home = path.join(scratch, "home");
    fs.mkdirSync(home);
    fs.writeFileSync(path.join(bin, "rudder"), `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
if (process.argv[2] !== "__models") process.exit(2);
const neon = fs.existsSync(path.join(process.env.HOME, "models-changed"));
const model = neon
  ? { value: "gemini-4-neon-medium", label: "Gemini 4 Neon (Medium)", efforts: [] }
  : { value: "gemini-3.8-flash-medium", label: "Gemini 3.8 Flash (Medium)", efforts: [] };
process.stdout.write(JSON.stringify({ current: null, harnesses: [{ id: "antigravity", label: "Antigravity", account: "Google", models: [model], default: null }] }) + "\\n");
`, { mode: 0o755 });
    let log = "";
    const tmp = path.join(scratch, "tmp");
    fs.mkdirSync(tmp);
    const child = spawn(process.execPath, [path.join(workerDir, "home.mjs")], {
      cwd: workerDir,
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        HOME: home,
        RUDDER_CLOUD_URL: base,
        RUDDER_WORKSPACE_ID: "home-boot",
        RUDDER_WORKER_TOKEN: workerToken,
        RUDDER_HOME_VOLUME: path.join(scratch, "volume"),
        RUDDER_HOME_TOOLCHAINS: "0",
        RUDDER_REMOTE_CACHE: "0", // this supervisor fixture runs outside the worker image
        RUDDER_HOST_KIND: "external",
        RUDDER_HOST_IMAGE: "registry.fly.io/workers:old",
        // Its own temp dir: the supervisor binds its sockets there, and the
        // default /tmp would replace a live Cloud home's own sockets.
        TMPDIR: tmp,
        // The checkout's build (`npm run build`), as the image's /opt/rudder/dist.
        RUDDER_DIST: path.join(repoRoot, "dist"),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let exited = null;
    child.on("exit", (code) => { exited = code; });
    child.stdout.on("data", (d) => { log += d.toString(); });
    child.stderr.on("data", (d) => { log += d.toString(); });
    t.after(() => {
      child.kill("SIGKILL");
      try { fs.rmSync(scratch, { recursive: true, force: true }); } catch { /* ignore */ }
    });

    const auth = { authorization: `Bearer ${cliToken}` };
    const state = await waitFor(async () => {
      if (exited !== null) throw new Error(`supervisor exited (${exited}):\n${log}`);
      const next = await (await fetch(`${base}/api/app/state`, { headers: auth })).json();
      return next.home?.connected && next.home?.credentials?.checkedAt ? next : null;
    }, { timeout: 20_000 }).catch((error) => assert.fail(`${error.message}\n--- supervisor log ---\n${log}`));
    assert.deepEqual(state.home.credentials.claude.map((row) => [row.id, row.default, row.ok]), [["main", true, false]]);
    assert.equal(state.home.credentials.github.detail, "no GitHub token in the vault");
    assert.equal(state.home.credentials.antigravity[0].detail, "not logged in");

    const listModels = async (refresh = false) => {
      const suffix = refresh ? "?refresh=true" : "";
      const response = await fetch(`${base}/api/app/models${suffix}`, { headers: auth });
      assert.equal(response.status, 200);
      return response.json();
    };
    const beforeSignIn = await listModels();
    assert.equal(beforeSignIn.harnesses[0].models[0].value, "gemini-3.8-flash-medium");
    fs.writeFileSync(path.join(home, "models-changed"), "signed in");
    assert.equal((await listModels()).harnesses[0].models[0].value, "gemini-3.8-flash-medium", "ordinary reads keep the home cache");
    assert.equal((await listModels(true)).harnesses[0].models[0].value, "gemini-4-neon-medium", "the picker refresh reads the newly available Antigravity model");
    assert.equal((await listModels()).harnesses[0].models[0].value, "gemini-4-neon-medium", "the refreshed model list becomes the home cache");

    // The supervisor reports the failed update: Cloud stops waiting on its
    // token and keeps why, and the dashboards' status file shows it.
    const failedUpdate = await waitFor(async () => {
      const next = await (await fetch(`${base}/api/app/state`, { headers: auth })).json();
      return next.home?.updateError ? next.home : null;
    }, { timeout: 15_000 }).catch((error) => assert.fail(`${error.message}\n--- supervisor log ---\n${log}`));
    assert.equal(failedUpdate.updateError, reason);
    const check = new Database(dbPath, { readonly: true });
    assert.equal(check.prepare("select worker_token_next_hash as next from rudder_workspaces where id = 'home-boot'").get().next, null);
    check.close();
    const updateStatus = JSON.parse(fs.readFileSync(path.join(home, ".rudder", "home-update", "status.json"), "utf8"));
    assert.deepEqual([updateStatus.state, updateStatus.target, updateStatus.error], ["failed", newImage, reason]);
    assert.ok(!log.includes(failedToken) && !serverLog().includes(failedToken), "the token is never logged");

    // Signing Claude Code in from the phone, through the real supervisor: the
    // app gets the CLI's URL, and the callback the phone caught finishes it.
    const post = async (route, body) => {
      const res = await fetch(`${base}${route}`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(body) });
      const json = await res.json();
      assert.equal(res.status, 200, `${route}: ${JSON.stringify(json)}\n${log}`);
      return json;
    };
    const signIn = async (account, done) => {
      const started = await post("/api/app/login/start", { provider: "claude", account });
      assert.equal(started.status, "waiting");
      assert.equal(started.callback.path, "/callback");
      assert.match(started.codeUrl, /code=true/);
      const loginState = new URL(started.url).searchParams.get("state");
      const finished = await post("/api/app/login/finish", { provider: "claude", id: started.id, callback: `code=abc&state=${loginState}` });
      assert.equal(finished.status, "done", log);
      return await waitFor(async () => {
        const next = await (await fetch(`${base}/api/app/state`, { headers: auth })).json();
        return done(next.home?.credentials?.claude ?? []) ? next : null;
      }, { timeout: 20_000 }).catch((error) => assert.fail(`${error.message}\n--- supervisor log ---\n${log}`));
    };
    fs.writeFileSync(path.join(home, ".agy-ok"), "1");
    const signedIn = await signIn("main", (rows) => rows[0]?.signedIn && !rows[0].checking);
    assert.equal(signedIn.home.credentials.antigravity[0].signedIn, true, "an inference quota error leaves sign-out available");
    assert.equal(signedIn.home.credentials.antigravity[0].account, "me@gmail.example", "agy's own log names its Google account");
    assert.deepEqual(signedIn.home.credentials.claude.map((row) => [row.id, row.account, row.plan]), [["main", "me@example.com", "max"]]);
    assert.equal(signedIn.home.credentials.claude[0].ok, false);
    assert.equal(signedIn.home.credentials.claude[0].detail, "Reached the weekly usage limit");
    assert.deepEqual(signedIn.home.credentials.claude[0].usageLimit, { window: "weekly", resetsAt: Date.parse(loginExpiresAt) });
    assert.equal(signedIn.home.logins.claude.status, "done");

    // Another Claude account: its own config dir under ~/.rudder/accounts,
    // whose sign-in is checked on its own, made the default, then removed.
    const added = await signIn("new", (rows) => rows.length === 2 && rows[1].ok && !rows[1].checking);
    const [, extra] = added.home.credentials.claude;
    assert.deepEqual([extra.account, extra.default], ["work@example.com", false]);
    assert.equal(extra.loginExpiresAt, loginExpiresAt);
    assert.equal(extra.detail, null);
    const extraDir = path.join(home, ".rudder", "accounts", "claude", extra.id);
    assert.ok(fs.existsSync(path.join(extraDir, ".claude-ok")), "the new account's sign-in is in its own dir");
    assert.equal(fs.readlinkSync(path.join(extraDir, "projects")), path.join(home, ".claude", "projects"), "its conversations are the main dir's");
    const madeDefault = await post("/api/app/agent-account", { provider: "claude", account: extra.id, action: "default" });
    assert.deepEqual(madeDefault.credentials.claude.map((row) => row.default), [false, true]);
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, ".rudder", "config.json"), "utf8")).backends.claude.account, extra.id);
    const signedOutExtra = await post("/api/app/agent-account", { provider: "claude", account: extra.id, action: "signOut" });
    assert.deepEqual(signedOutExtra.credentials.claude.map((row) => [row.id, row.default, row.ok, row.detail]), [
      ["main", false, false, "Reached the weekly usage limit"],
      [extra.id, true, false, "not signed in"],
    ], "sign-out publishes the known local result without waiting for provider probes");
    assert.ok(!fs.existsSync(path.join(extraDir, ".claude-ok")));
    const removed = await post("/api/app/agent-account", { provider: "claude", account: extra.id, action: "remove" });
    assert.deepEqual(removed.credentials.claude.map((row) => [row.id, row.default]), [["main", true]]);
    assert.ok(!fs.existsSync(extraDir));
    assert.ok(fs.existsSync(path.join(home, ".claude", "projects")), "removing an account leaves what it linked to");
    const googleAction = { provider: "antigravity", account: "main", action: "signOut" };
    fs.writeFileSync(path.join(home, ".agy-models-error"), "1");
    const unverifiable = await fetch(`${base}/api/app/agent-account`, {
      method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(googleAction),
    });
    assert.equal(unverifiable.ok, false);
    assert.match(await unverifiable.text(), /Could not verify Antigravity sign-out: Model service unavailable/);
    fs.unlinkSync(path.join(home, ".agy-models-error"));
    fs.writeFileSync(path.join(home, ".agy-ok"), "1");
    const signedOutGoogle = await post("/api/app/agent-account", googleAction);
    assert.equal(signedOutGoogle.credentials.antigravity[0].detail, "not signed in");
    assert.ok(!fs.existsSync(path.join(home, ".agy-ok")), "Antigravity logout clears the CLI profile");
    await sleep(1500);
    assert.equal(exited, null, `the supervisor is still running:\n${log}`);
  },
);


serverTest("a home on an old image is updated in place once its agents are idle, never mid-turn", async (t) => {
  // A fake Fly API: the home machine runs img:old.
  const flyCalls = [];
  let image = "registry.fly.io/workers:old";
  const fly = (await import("node:http")).createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    flyCalls.push({ method: req.method, url: req.url, body: body ? JSON.parse(body) : null });
    if (req.url === "/v1/apps/workers/machines/m-home" && req.method === "GET") {
      res.end(JSON.stringify({ id: "m-home", state: "started", config: { image, env: { A: "1" }, mounts: [{ volume: "vol_1", path: "/workspace" }] } }));
      return;
    }
    if (req.url === "/v1/apps/workers/machines/m-home" && req.method === "POST") {
      image = JSON.parse(body).config.image;
      res.end(JSON.stringify({ id: "m-home", state: "replacing" }));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise((resolve) => fly.listen(0, "127.0.0.1", resolve));
  t.after(() => fly.close());
  const { port, dbPath, log } = await bootServer(t, {
    FLY_API_TOKEN: "fly-test",
    FLY_API_HOSTNAME: `http://127.0.0.1:${fly.address().port}`,
    RUDDER_FLY_APP_NAME: "workers",
    RUDDER_WORKER_IMAGE: "registry.fly.io/workers:new",
    RUDDER_HOME_IDLE_UPDATE_MS: "1500",
    RUDDER_HOME_UPDATE_SWEEP_MS: "1000",
  });
  const workerToken = "rdrw_idle_update";
  const old = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const db = new Database(dbPath);
  db.prepare(`
    insert into rudder_workspaces (id, account_id, workspace_key, repo_name, status, machine_id, worker_token_hash,
      source_kind, repo_url, home_id, created_at, updated_at, last_activity_at)
    values ('home-idle', 'acct-idle', 'home', 'home', 'running', 'm-home', ?, 'home', null, null, ?, ?, ?)
  `).run(tokenHash(workerToken), old, old, old);
  db.close();
  const control = new WebSocket(`ws://127.0.0.1:${port}/api/rudder/home/home-idle/control`, { headers: { authorization: `Bearer ${workerToken}` } });
  t.after(() => control.close());
  await new Promise((resolve) => control.on("open", resolve));
  const publish = (agents) => control.send(JSON.stringify({ type: "state", projects: [{ workspaceId: "r", repo: "a/b", name: "b", agents }] }));

  // Busy: one agent working, another waiting on a question. Reported ONCE, the
  // way the supervisor does (it sends state only when it changes): a long
  // steady turn must still count as busy.
  publish([{ id: "1", status: "working", asks: [] }, { id: "2", status: "done", asks: [{ id: "x" }] }]);
  await sleep(4000);
  assert.ok(!flyCalls.some((call) => call.method === "POST"), `updated mid-turn: ${JSON.stringify(flyCalls)}\n${log()}`);
  // A question or approval the agent reported itself, with no prompt in
  // `asks` (an MCP elicitation, an OpenCode question): a restart drops it.
  publish([{ id: "1", status: "waiting", attention: "input", asks: [] }]);
  await sleep(3000);
  assert.ok(!flyCalls.some((call) => call.method === "POST"), `updated while an agent waited on an answer: ${JSON.stringify(flyCalls)}\n${log()}`);

  // Idle: everything done, also reported once and then silence. An
  // interrupted turn has ended. Within idle time + a sweep, the machine gets
  // the new image, same config.
  publish([{ id: "1", status: "done", asks: [] }, { id: "2", status: "waiting", attention: "interrupted", asks: [] }]);
  const update = await waitFor(() => flyCalls.find((call) => call.method === "POST"), { timeout: 8000 });
  assert.equal(update.body.config.image, "registry.fly.io/workers:new");
  assert.deepEqual(update.body.config.mounts, [{ volume: "vol_1", path: "/workspace" }]);
  // Same config, plus a fresh worker token for the restarted home.
  const { RUDDER_WORKER_TOKEN: newToken, ...env } = update.body.config.env;
  assert.deepEqual(env, { A: "1" });
  assert.match(newToken, /^rdrw_/);
  assert.notEqual(newToken, workerToken);
  // Once is enough.
  await sleep(2500);
  assert.equal(flyCalls.filter((call) => call.method === "POST").length, 1);

  // A repo added while the update is in flight still moves with its home.
  const live = new Database(dbPath);
  live.prepare(`
    insert into rudder_workspaces (id, account_id, workspace_key, repo_name, status, machine_id, worker_token_hash,
      source_kind, repo_url, home_id, created_at, updated_at, last_activity_at)
    values ('repo-idle', 'acct-idle', 'home:a/b', 'b', 'running', null, ?, 'home-repo', 'https://github.com/a/b.git', 'home-idle', ?, ?, ?)
  `).run(tokenHash(workerToken), old, old, old);
  const opens = (token, path = "home/home-idle/control") => new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/rudder/${path}`, { headers: { authorization: `Bearer ${token}` } });
    ws.on("open", () => { ws.close(); resolve(true); });
    ws.on("error", () => resolve(false));
  });
  const repo = "workspace/repo-idle/worker";
  // Until the home boots with the new token, the old one keeps working, so an
  // update that never landed cannot lock the home out.
  assert.equal(await opens(workerToken), true, log());
  // The restarted home's first call may come through that newer repo.
  assert.equal(await opens(newToken, repo), true, log());
  assert.equal(await opens(workerToken), false, "the replaced token stops working once the new one is used");
  assert.equal(await opens(workerToken, repo), false, "the replaced token stops working for the home's repos too");
  assert.equal(await opens(newToken), true, log());
  const hashes = live.prepare("select id, worker_token_hash as hash, worker_token_next_hash as next from rudder_workspaces where id in ('home-idle', 'repo-idle') order by id").all();
  live.close();
  assert.deepEqual(hashes, [
    { id: "home-idle", hash: tokenHash(newToken), next: null },
    { id: "repo-idle", hash: tokenHash(newToken), next: null },
  ]);
});

// Fly prepares a machine's disk again on every config update, before it can
// start. A wake sends one only for a new image.
serverTest("waking a home on the current image starts it without updating the machine", async (t) => {
  const image = "registry.fly.io/workers:7.0.0";
  const calls = [];
  let state = "stopped";
  const fly = (await import("node:http")).createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    if (req.method === "POST") {
      const start = req.url.endsWith("/start");
      calls.push(start ? "start" : "update");
      if (start) state = "started";
    }
    res.end(JSON.stringify({ id: "m-same", state, config: { image, mounts: [{ volume: "vol_1", path: "/workspace" }] } }));
  });
  await new Promise((resolve) => fly.listen(0, "127.0.0.1", resolve));
  t.after(() => { fly.closeAllConnections(); fly.close(); });
  const { base, dbPath, log } = await bootServer(t, {
    FLY_API_TOKEN: "fly-fixture-only",
    FLY_API_HOSTNAME: `http://127.0.0.1:${fly.address().port}`,
    RUDDER_FLY_APP_NAME: "workers",
    RUDDER_WORKER_IMAGE: image,
    RUDDER_S3_BUCKET: "fixture",
    RUDDER_DIGEST: "0",
  });
  const now = new Date().toISOString();
  const db = new Database(dbPath);
  t.after(() => db.close());
  db.prepare("insert into rudder_tokens (token_hash, account_id, email, created_at, last_used_at) values (?,?,?,?,?)")
    .run(tokenHash("rdr_same_image"), "acct-same", "same@example.com", now, now);
  db.prepare(`insert into rudder_workspaces (id, account_id, workspace_key, repo_name, status, machine_id,
    worker_token_hash, source_kind, created_at, updated_at, last_activity_at)
    values ('home-same', 'acct-same', 'home', 'home', 'stopped', 'm-same', ?, 'home', ?, ?, ?)`)
    .run(tokenHash("rdrw_same_image"), now, now, now);
  const status = () => db.prepare("select status from rudder_workspaces where id = 'home-same'").get().status;

  await fetch(`${base}/api/app/wake`, { method: "POST", headers: { authorization: "Bearer rdr_same_image", "content-type": "application/json" }, body: "{}" });
  await waitFor(() => status() === "running");
  assert.deepEqual(calls, ["start"], log());
});

// After a release Cloud gives sleeping homes the new image one at a time. That
// waits until one home has booted the image, must never start a machine or change
// anything but its image, and a home that Fly refused, that is opened meanwhile,
// or whose disk Fly never finished, wakes as it did before.
serverTest("a sleeping home gets a new image without starting, and its wake only starts it", async (t) => {
  const old = "registry.fly.io/workers:7.0.0";
  const image = "registry.fly.io/workers:7.0.1";
  const config = (name) => ({ image: name === "current" ? image : old, env: { SECRET: name }, guest: { cpus: 2 }, mounts: [{ volume: `vol_${name}`, path: "/workspace" }] });
  const names = ["asleep", "refused", "half", "opened", "current", "stopping", "awake", "external"];
  const machines = Object.fromEntries(names.map((name) => [name, { state: { awake: "started", stopping: "stopping" }[name] ?? "stopped", config: config(name), calls: [] }]));
  let releaseOpened;
  const openedAnswer = new Promise((resolve) => { releaseOpened = resolve; });
  let updating = 0;
  let mostUpdating = 0;
  const fly = (await import("node:http")).createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const [, name, start] = /\/machines\/m-(\w+)(\/start)?$/.exec(req.url);
    const machine = machines[name];
    if (start) {
      machine.calls.push("start");
      if (name === "half" && machine.calls.length === 2) {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: "machine disk is not ready" }));
        return;
      }
      machine.state = "started";
    } else if (req.method === "POST") {
      const body = JSON.parse(raw);
      machine.calls.push(body);
      mostUpdating = Math.max(mostUpdating, updating += 1);
      if (name === "opened") await openedAnswer;
      updating -= 1;
      if (name === "refused" && machine.calls.length === 1) {
        res.statusCode = 429;
        res.end(JSON.stringify({ error: "rate limit exceeded" }));
        return;
      }
      machine.config = body.config;
    }
    res.end(JSON.stringify({ id: `m-${name}`, state: machine.state, config: machine.config }));
  });
  await new Promise((resolve) => fly.listen(0, "127.0.0.1", resolve));
  t.after(() => { fly.closeAllConnections(); fly.close(); });
  const { port, base, dbPath, log } = await bootServer(t, {
    FLY_API_TOKEN: "fly-fixture-only",
    FLY_API_HOSTNAME: `http://127.0.0.1:${fly.address().port}`,
    RUDDER_FLY_APP_NAME: "workers",
    RUDDER_WORKER_IMAGE: image,
    RUDDER_S3_BUCKET: "fixture",
    RUDDER_DIGEST: "0",
    RUDDER_HOME_UPDATE_SWEEP_MS: "1000",
  });
  const now = new Date().toISOString();
  const db = new Database(dbPath);
  t.after(() => db.close());
  db.transaction(() => {
    for (const name of names) {
      db.prepare("insert into rudder_tokens (token_hash, account_id, created_at, last_used_at) values (?,?,?,?)")
        .run(tokenHash(`rdr_${name}`), `acct-${name}`, now, now);
      db.prepare(`insert into rudder_workspaces (id, account_id, workspace_key, repo_name, status, machine_id,
        worker_token_hash, source_kind, host_kind, created_at, updated_at, last_activity_at)
        values (?, ?, 'home', 'home', ?, ?, ?, 'home', ?, ?, ?, ?)`)
        .run(`home-${name}`, `acct-${name}`, name === "awake" ? "running" : "stopped", `m-${name}`, tokenHash(`rdrw_${name}`), name === "external" ? "external" : "fly", now, now, now);
    }
  })();
  const wake = (name) => fetch(`${base}/api/app/wake`, { method: "POST", headers: { authorization: `Bearer rdr_${name}`, "content-type": "application/json" }, body: "{}" });
  const status = (name) => db.prepare("select status from rudder_workspaces where id = ?").get(`home-${name}`).status;
  const update = (name) => ({ config: { ...config(name), image } });

  const connect = async (name, kind, booted) => {
    const control = new WebSocket(`ws://127.0.0.1:${port}/api/rudder/home/home-${name}/control`, { headers: { authorization: `Bearer rdrw_${name}` } });
    t.after(() => control.terminate());
    await new Promise((resolve, reject) => control.once("open", resolve).once("error", reject));
    return () => control.send(JSON.stringify({ type: "state", host: { kind, image: booted }, projects: [{ workspaceId: "r", agents: [{ id: "a", status: "working" }] }] }));
  };
  // The old image, or the new one on somebody's own host, proves nothing.
  (await connect("external", "external", image))();
  (await connect("awake", "fly", old))();
  await sleep(2500);
  assert.deepEqual(names.flatMap((name) => machines[name].calls), [], log());
  (await connect("awake", "fly", `${image}@sha256:${"0".repeat(64)}`))();

  // Opened while Fly is still answering its preparation: one update, then the start.
  await waitFor(() => machines.opened.calls.length === 1);
  void wake("opened");
  await sleep(300);
  assert.deepEqual(machines.opened.calls, [update("opened")]);
  releaseOpened();
  await waitFor(() => status("opened") === "running");
  assert.deepEqual(machines.opened.calls, [update("opened"), "start"], log());

  machines.stopping.state = "stopped";
  await waitFor(() => machines.asleep.calls.length && machines.refused.calls.length && machines.half.calls.length && machines.stopping.calls.length, { timeout: 15_000 });
  await sleep(2500);
  assert.deepEqual(Object.fromEntries(names.map((name) => [name, machines[name].calls])), {
    asleep: [update("asleep")], refused: [update("refused")], half: [update("half")], opened: [update("opened"), "start"],
    current: [], stopping: [update("stopping")], awake: [], external: [],
  }, "each once, and no machine started or touched without need");
  assert.equal(mostUpdating, 1);
  assert.equal(status("asleep"), "stopped");
  assert.match(log(), /home-refused asleep; could not give it .*rate limit exceeded/);

  await wake("asleep");
  await wake("refused");
  await wake("half");
  await waitFor(() => ["asleep", "refused", "half"].every((name) => status(name) === "running"));
  assert.deepEqual(machines.asleep.calls, [update("asleep"), "start"]);
  assert.deepEqual(machines.refused.calls, [update("refused"), update("refused"), "start"]);
  assert.deepEqual(machines.half.calls, [update("half"), "start", update("half"), "start"]);
});

serverTest("admin cleanup never deletes the disk of a home whose machine is gone", async (t) => {
  const deleted = [];
  const fly = (await import("node:http")).createServer((req, res) => {
    if (req.method === "DELETE") deleted.push(req.url);
    res.statusCode = req.method === "GET" ? 404 : 200;
    res.end("{}");
  });
  await new Promise((resolve) => fly.listen(0, "127.0.0.1", resolve));
  t.after(() => { fly.closeAllConnections(); fly.close(); });
  const { base, dbPath, log } = await bootServer(t, {
    FLY_API_TOKEN: "fly-fixture-only",
    FLY_API_HOSTNAME: `http://127.0.0.1:${fly.address().port}`,
    RUDDER_FLY_APP_NAME: "workers",
    RUDDER_WORKER_IMAGE: "registry.fly.io/workers:1.0.0",
    RUDDER_ADMIN_TOKEN: "admin-fixture-only",
    RUDDER_S3_BUCKET: "fixture",
  });
  const now = new Date().toISOString();
  const db = new Database(dbPath);
  t.after(() => db.close());
  for (const kind of ["home", "repo"]) {
    db.prepare(`insert into rudder_workspaces (id, account_id, workspace_key, repo_name, status, machine_id, volume_id,
      worker_token_hash, source_kind, created_at, updated_at) values (?, 'acct', ?, ?, 'stopped', ?, ?, ?, ?, ?, ?)`)
      .run(`w-${kind}`, kind, kind, `m-${kind}`, `vol_${kind}`, tokenHash(kind), kind, now, now);
  }
  const res = await fetch(`${base}/api/admin/workspace/gc`, { method: "POST", headers: { authorization: "Bearer admin-fixture-only" } });
  const body = await res.json();
  assert.equal(res.status, 200, log());
  assert.deepEqual(body.errors, []);
  assert.deepEqual(body.reclaimedWorkspaces.map((w) => w.id).sort(), ["w-home", "w-repo"]);
  assert.deepEqual(body.reclaimedVolumes, [{ id: "w-repo", volumeId: "vol_repo" }]);
  assert.equal(deleted.length, 1);
  assert.match(deleted[0], /\/volumes\/vol_repo$/);
  assert.deepEqual(db.prepare("select machine_id as machine, volume_id as volume from rudder_workspaces where id = 'w-home'").get(), { machine: null, volume: "vol_home" });
});

serverTest("a home whose Fly host is full answers 503 in plain words, then wakes once there is room", async (t) => {
  let full = true;
  let state = "stopped";
  const fly = (await import("node:http")).createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    if (req.method === "POST" && full) {
      res.statusCode = 412;
      res.end(JSON.stringify({ error: "aborted: could not reserve resource for machine: insufficient CPUs available to fulfill request on the current host" }));
      return;
    }
    if (req.method === "POST") state = "started";
    res.end(JSON.stringify({ id: "m-full", state, config: { image: "registry.fly.io/workers:old", mounts: [{ volume: "vol_1", path: "/workspace" }] } }));
  });
  await new Promise((resolve) => fly.listen(0, "127.0.0.1", resolve));
  t.after(() => { fly.closeAllConnections(); fly.close(); });
  const { port, base, dbPath, log } = await bootServer(t, {
    FLY_API_TOKEN: "fly-fixture-only",
    FLY_API_HOSTNAME: `http://127.0.0.1:${fly.address().port}`,
    RUDDER_FLY_APP_NAME: "workers",
    RUDDER_WORKER_IMAGE: "registry.fly.io/workers:new",
    RUDDER_S3_BUCKET: "fixture",
  });
  const cliToken = "rdr_full_host_cli";
  const workerToken = "rdrw_full_host_worker";
  const now = new Date().toISOString();
  const db = new Database(dbPath);
  t.after(() => db.close());
  db.prepare("insert into rudder_tokens (token_hash, account_id, email, created_at, last_used_at) values (?,?,?,?,?)")
    .run(tokenHash(cliToken), "acct-full", "full@example.com", now, now);
  db.prepare(`insert into rudder_workspaces (id, account_id, workspace_key, repo_name, status, machine_id,
    worker_token_hash, source_kind, created_at, updated_at, last_activity_at)
    values ('home-full', 'acct-full', 'home', 'home', 'stopped', 'm-full', ?, 'home', ?, ?, ?)`)
    .run(tokenHash(workerToken), now, now, now);
  const models = () => fetch(`${base}/api/app/models`, { headers: { authorization: `Bearer ${cliToken}` } });
  const row = () => db.prepare("select status, failure_reason as reason from rudder_workspaces where id = 'home-full'").get();

  const refused = await models();
  const { error } = await refused.json();
  assert.equal(refused.status, 503, `${error}\n${log()}`);
  assert.match(error, /cloud machine is full right now.*Try again/);
  assert.deepEqual(row(), { status: "failed", reason: error }, "the machine card says the same");
  assert.match(log(), /insufficient CPUs available/, "Fly's own words stay in the log");

  full = false;
  const waking = models();
  await waitFor(() => row().status === "running");
  const control = new WebSocket(`ws://127.0.0.1:${port}/api/rudder/home/home-full/control`, { headers: { authorization: `Bearer ${workerToken}` } });
  t.after(() => control.close());
  control.on("message", (data) => {
    const message = JSON.parse(String(data));
    if (message.method === "models") control.send(JSON.stringify({ type: "rpc-result", id: message.id, result: { harnesses: [] } }));
  });
  const woke = await waking;
  assert.equal(woke.status, 200, log());
});

async function idleRotationFixture(t, respond) {
  const calls = [];
  const fly = (await import("node:http")).createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const call = { method: req.method, body: body ? JSON.parse(body) : null };
    calls.push(call);
    await respond(call, res);
  });
  await new Promise((resolve) => fly.listen(0, "127.0.0.1", resolve));
  t.after(() => { fly.closeAllConnections(); fly.close(); });
  const env = {
    FLY_API_TOKEN: "fly-fixture-only",
    FLY_API_HOSTNAME: `http://127.0.0.1:${fly.address().port}`,
    RUDDER_FLY_APP_NAME: "workers",
    RUDDER_WORKER_IMAGE: "registry.fly.io/workers:new",
    RUDDER_HOME_IDLE_UPDATE_MS: "1",
    RUDDER_HOME_UPDATE_SWEEP_MS: "1000",
  };
  const server = await bootServer(t, env);
  const oldToken = "rdrw_rotation_fixture_only";
  const db = new Database(server.dbPath);
  const old = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  db.prepare(`insert into rudder_workspaces (id, account_id, workspace_key, repo_name, status, machine_id,
    worker_token_hash, source_kind, created_at, updated_at, last_activity_at)
    values ('home-rotation', 'acct-rotation', 'home', 'home', 'running', 'm-rotation', ?, 'home', ?, ?, ?)`)
    .run(tokenHash(oldToken), old, old, old);
  t.after(() => db.close());
  const connect = async (target = server, token = oldToken) => {
    const socket = new WebSocket(`ws://127.0.0.1:${target.port}/api/rudder/home/home-rotation/control`,
      { headers: { authorization: `Bearer ${token}` } });
    t.after(() => socket.close());
    await new Promise((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
    return socket;
  };
  const publish = (socket, busy = false) => socket.send(JSON.stringify({ type: "state", projects: [
    { workspaceId: "repo", repo: "a/b", name: "b", agents: [{ id: "agent", status: busy ? "working" : "done", asks: [] }] },
  ] }));
  return { server, env, db, calls, connect, publish, oldToken };
}

const oldRotationConfig = () => ({ image: "registry.fly.io/workers:old", env: { A: "1" }, mounts: [{ volume: "vol_1", path: "/workspace" }] });

serverTest("idle rotation claims a slow provider read before another sweep and rechecks busy state", async (t) => {
  const reads = [];
  const f = await idleRotationFixture(t, async (call, res) => {
    if (call.method === "GET") { reads.push(res); return; }
    res.end(JSON.stringify({ id: "m-rotation", state: "replacing" }));
  });
  const control = await f.connect(); f.publish(control);
  await waitFor(() => reads.length);
  // Multiple sweep ticks happen while the original GET remains outstanding.
  // Previously a later GET could return first and both sweeps would POST.
  await sleep(2200);
  assert.equal(reads.length, 1, "one unresolved GET owns this home's update flight");
  f.publish(control, true);
  await sleep(100);
  reads[0].end(JSON.stringify({ id: "m-rotation", config: oldRotationConfig() }));
  await sleep(1200);
  assert.equal(f.calls.filter((call) => call.method === "POST").length, 0, "becoming busy during GET prevents mutation");
  // The read-only refusal releases the local flight, so a later idle read can run.
  f.publish(control);
  await waitFor(() => reads.length === 2);
  reads[1].end(JSON.stringify({ id: "m-rotation", config: oldRotationConfig() }));
  await waitFor(() => f.calls.some((call) => call.method === "POST"));
  assert.equal(f.calls.filter((call) => call.method === "POST").length, 1);
});

serverTest("an uncertain idle update retains its pending token across restart without another mutation", async (t) => {
  const f = await idleRotationFixture(t, async (call, res) => {
    if (call.method === "GET") {
      res.end(JSON.stringify({ id: "m-rotation", config: oldRotationConfig() }));
    } else {
      // The request body arrived; losing the reply cannot establish whether
      // the provider applied it. A subsequent old-image GET cannot settle it.
      res.destroy();
    }
  });
  const control = await f.connect(); f.publish(control);
  await waitFor(() => f.server.log().includes("idle update failed"));
  const post = f.calls.find((call) => call.method === "POST");
  assert(post);
  const pending = f.db.prepare("select worker_token_hash as current, worker_token_next_hash as next from rudder_workspaces where id = 'home-rotation'").get();
  assert.equal(pending.current, tokenHash(f.oldToken));
  assert.equal(pending.next, tokenHash(post.body.config.env.RUDDER_WORKER_TOKEN));
  const exited = new Promise((resolve) => f.server.child.once("exit", resolve));
  f.server.child.kill("SIGTERM"); await exited;
  const restarted = await bootServer(t, { ...f.env, RUDDER_CLOUD_DB: f.server.dbPath });
  const oldControl = await f.connect(restarted); f.publish(oldControl);
  await sleep(2200);
  assert.equal(f.calls.filter((call) => call.method === "POST").length, 1, "persisted pending token fences a second update after restart");
  assert.deepEqual(f.db.prepare("select worker_token_hash as current, worker_token_next_hash as next from rudder_workspaces where id = 'home-rotation'").get(), pending);
  // Actual authenticated use of that same replacement resolves the pending
  // transition, even though the provider response was lost.
  await f.connect(restarted, post.body.config.env.RUDDER_WORKER_TOKEN);
  assert.deepEqual(f.db.prepare("select worker_token_hash as current, worker_token_next_hash as next from rudder_workspaces where id = 'home-rotation'").get(),
    { current: pending.next, next: null });
});

serverTest("a sleeping home's last state is a memory: live rows read paused, never working", async (t) => {
  const { port, base, dbPath } = await bootServer(t);
  const cliToken = "rdr_stale_test_cli";
  const workerToken = "rdrw_stale_test_worker";
  const now = new Date().toISOString();
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.prepare(
    "insert or replace into rudder_tokens (token_hash, account_id, email, created_at, last_used_at) values (?,?,?,?,?)",
  ).run(tokenHash(cliToken), "acct-stale", "stale@example.com", now, now);
  const insert = db.prepare(`
    insert into rudder_workspaces (id, account_id, workspace_key, repo_name, status, machine_id, worker_token_hash,
      source_kind, repo_url, home_id, created_at, updated_at, last_activity_at)
    values (@id, 'acct-stale', @key, @name, 'running', @machine, @hash, @kind, @url, @home, @now, @now, @now)
  `);
  insert.run({ id: "home-stale", key: "home", name: "home", machine: "m-stale", hash: tokenHash(workerToken), kind: "home", url: null, home: null, now });
  insert.run({ id: "repo-stale", key: "home:a/b", name: "b", machine: null, hash: tokenHash(workerToken), kind: "home-repo", url: "https://github.com/a/b.git", home: "home-stale", now });
  db.prepare("insert into rudder_agent_visibility values (?, ?, ?, ?)").run("repo-stale", "rv", "private", Date.now());
  db.close();
  const auth = { authorization: `Bearer ${cliToken}` };
  const agentsNow = async () => (await (await fetch(`${base}/api/app/state`, { headers: auth })).json()).projects[0];
  const connect = async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/rudder/home/home-stale/control`, { headers: { authorization: `Bearer ${workerToken}` } });
    await new Promise((resolve, reject) => { ws.on("open", resolve); ws.on("error", reject); });
    return ws;
  };
  const agents = [
    { id: "w", title: "working", status: "working" },
    { id: "q", title: "asking", status: "working", asks: [{ id: "1-aaaaaaaa", kind: "question" }] },
    { id: "i", title: "interrupted", status: "waiting", attention: "interrupted" },
    { id: "rv", title: "review", status: "review", phase: "review" },
    { id: "merge", title: "ready", status: "review", phase: "ready-to-merge" },
    { id: "pr", title: "pr open", status: "review", phase: "review", pr: { state: "open", number: 7, url: "https://github.com/a/b/pull/7" } },
    { id: "cf", title: "conflict", status: "review", phase: "integration-blocked", conflict: true, pr: { state: "open" } },
    { id: "pm", title: "pr merged (old supervisor)", status: "done", phase: "completed", pr: { state: "merged" } },
    { id: "db", title: "delivery blocked (old supervisor)", status: "done", phase: "delivery blocked" },
  ];
  const preview = { port: 3000, label: "dev", url: "https://rudder-home.tail1.ts.net:3000" };
  const first = await connect();
  // Only the control plane knows that rv is private. Exercise a full turn
  // through its clearance, the worker's advice, and the app's live state.
  const { createOutcomeAdvisor } = await import("../cloud/worker/outcome-decisions.mjs");
  const { createContextAccess } = await import("../cloud/worker/context-decisions.mjs");
  const { decisionText, decide } = await import("../dist/decisions.js");
  const access = createContextAccess((message) => first.send(JSON.stringify(message)));
  const inputs = [];
  const inputAt = Date.now() - 1000;
  const advisor = createOutcomeAdvisor({
    env: { RUDDER_DECISION_ASSIST: "1", GEMINI_API_KEY: "fixture" },
    decisionText, visibleRuns: access.visibleRuns,
    decide: (request) => decide({ ...request, fetchImpl: async (_url, { body }) => {
      const input = JSON.parse(JSON.parse(body).input);
      inputs.push(input);
      return Response.json({ answers: {
        priority: { type: "choice", choice: "first", confidence: 0.93 },
        ...(!input.waiting && { completion: { type: "choice", choice: "gap", confidence: 0.9 } }),
      } });
    } }),
    changed: () => publish("review"), log: assert.fail,
  });
  function publish(previous) {
    const snapshot = agents.map((row) => {
      if (!["merge", "rv", "q"].includes(row.id)) return row;
      const agent = { ...row, inputAt, task: "raw task", lastMessage: "raw answer", summary: "Only built the fix for person@example.com" };
      advisor.observe("repo-stale", previous, agent, () => ({ merge: "Release the fix", q: "Restore service", rv: "Private" })[row.id]);
      return agent;
    });
    first.send(JSON.stringify({ type: "state", projects: [{ workspaceId: "repo-stale", name: "b", dashboard: "running", agents: snapshot, ports: [preview] }] }));
  }
  first.on("message", (raw) => {
    const message = JSON.parse(raw);
    if (message.type === "context-access") access.receive(message);
  });
  first.send(JSON.stringify({ type: "state", projects: [{ workspaceId: "repo-stale", name: "b", dashboard: "running",
    agents: ["rv", "merge", "q"].map((id) => ({ id, status: "working" })) }] }));
  publish("working");
  let project = await waitFor(async () => {
    const next = await agentsNow();
    return next.agents?.filter((a) => a.outcomeAdvice).length === 2 ? next : null;
  });
  const byId = (p) => Object.fromEntries(p.agents.map((a) => [a.id, a]));
  let rows = byId(project);
  assert.equal(project.live, true);
  assert.deepEqual(project.ports, [preview], "the live home's ready preview is visible");
  assert.deepEqual([rows.w.status, rows.w.needsYou, rows.w.reason], ["working", false, null]);
  assert.deepEqual([rows.q.needsYou, rows.q.reason], [true, "question"]);
  assert.deepEqual([rows.i.needsYou, rows.i.reason], [true, "interrupted"]);
  assert.deepEqual([rows.rv.needsYou, rows.rv.reason], [false, "review"]);
  assert.deepEqual(inputs.sort((a, b) => a.goal.localeCompare(b.goal)), [
    { goal: "Release the fix", outcome: "Only built the fix for [redacted]" },
    { goal: "Restore service", waiting: true },
  ]);
  assert.deepEqual(rows.q.outcomeAdvice, { first: true, gap: false });
  assert.ok(!rows.rv.outcomeAdvice);
  const { classifyFleet, inboxWithAdvice } = await import("../cloud/app/all-agents-state.js");
  const fleet = classifyFleet({ projects: [project] });
  assert.equal(fleet.review[0].run, "merge");
  const notice = { source: "agent-reply", createdAt: Date.now(), url: "/app/p/repo-stale/a/merge", level: "success" };
  const inbox = inboxWithAdvice([{ source: "monitor" }, notice, { ...notice, createdAt: inputAt - 1 }], { projects: [project] });
  assert.equal(inbox[0].item, notice);
  assert.match(inbox[0].label, /unfinished/);
  assert.equal(inbox[2].label, undefined);
  assert.equal(notice.level, "success");
  assert.deepEqual(fleet.review.map((item) => item.status.label).sort(), ["Ready to merge", "Review changes"]);
  assert.deepEqual(fleet.needs.map((item) => item.run).sort(), ["cf", "db", "i", "q"]);
  assert.deepEqual([rows.pr.needsYou, rows.pr.reason], [false, null], "an open PR waits on GitHub, not on you");
  assert.deepEqual([rows.cf.needsYou, rows.cf.reason], [true, "conflict"], "a conflict needs you even with a PR open");
  assert.deepEqual([rows.pm.status, rows.pm.needsYou], ["merged", false], "a merged PR is merged");
  assert.deepEqual([rows.db.status, rows.db.reason], ["failed", "delivery-blocked"]);
  assert.ok(!rows.w.stale);

  // The machine goes to sleep: the socket closes and nothing new arrives.
  first.close();
  project = await waitFor(async () => {
    const next = await agentsNow();
    return next.live === false ? next : null;
  });
  rows = byId(project);
  assert.deepEqual(project.ports, [], "an offline home cannot advertise a remembered preview as ready");
  for (const id of ["w", "q", "i"]) {
    assert.equal(rows[id].status, "paused", `${id} is not live on a sleeping machine`);
    assert.equal(rows[id].stale, true);
    assert.equal(typeof rows[id].lastSeen, "number");
  }
  assert.deepEqual(rows.q.asks, [], "a prompt held by a dead hook cannot be answered");
  assert.equal(rows.q.needsYou, false);
  assert.equal(rows.rv.reason, "review", "finished work still waits for review while it sleeps");
  assert.ok(!rows.rv.stale);

  // It wakes: until it reports again the old state stays a memory, then it is live.
  const second = await connect();
  t.after(() => second.close());
  const notYetReported = await agentsNow();
  assert.equal(notYetReported.live, false);
  assert.deepEqual(notYetReported.ports, [], "a new socket needs fresh state before previews return");
  second.send(JSON.stringify({ type: "state", projects: [{ workspaceId: "repo-stale", name: "b", dashboard: "running", agents: [agents[0]] }] }));
  project = await waitFor(async () => {
    const next = await agentsNow();
    return next.live === true ? next : null;
  });
  assert.equal(project.agents[0].status, "working");
});

serverTest("the All agents project reaches the supervisor and the app, and a supervisor without its tools is told to update", async (t) => {
  const { port, base, dbPath } = await bootServer(t);
  const cliToken = "rdr_all_test_cli";
  const workerToken = "rdrw_all_test_worker";
  const now = new Date().toISOString();
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.prepare(
    "insert or replace into rudder_tokens (token_hash, account_id, email, created_at, last_used_at) values (?,?,?,?,?)",
  ).run(tokenHash(cliToken), "acct-all", "all@example.com", now, now);
  const insert = db.prepare(`
    insert into rudder_workspaces (id, account_id, workspace_key, repo_name, status, machine_id, worker_token_hash,
      source_kind, repo_url, home_id, created_at, updated_at, last_activity_at)
    values (@id, 'acct-all', @key, @name, 'running', @machine, @hash, @kind, @url, @home, @now, @now, @now)
  `);
  insert.run({ id: "home-all", key: "home", name: "home", machine: "m-all", hash: tokenHash(workerToken), kind: "home", url: null, home: null, now });
  insert.run({ id: "repo-all", key: "home:a/b", name: "b", machine: null, hash: tokenHash(workerToken), kind: "home-repo", url: "https://github.com/a/b.git", home: "home-all", now });
  db.close();
  const auth = { authorization: `Bearer ${cliToken}`, "content-type": "application/json" };
  const messages = [];
  const control = new WebSocket(`ws://127.0.0.1:${port}/api/rudder/home/home-all/control`, { headers: { authorization: `Bearer ${workerToken}` } });
  t.after(() => control.close());
  control.on("message", (data) => messages.push(JSON.parse(data.toString())));
  await new Promise((resolve, reject) => { control.on("open", resolve); control.on("error", reject); });
  await waitFor(() => messages.find((m) => m.type === "repos"));

  const opened = await (await fetch(`${base}/api/app/coordinator`, { method: "POST", headers: auth, body: "{}" })).json();
  const pushed = await waitFor(() => messages.findLast((m) => m.type === "repos" && m.repos.some((r) => r.coordinator)));
  assert.deepEqual(pushed.repos.find((r) => r.coordinator), { workspaceId: opened.workspace, name: "rudder-all-agents", repo: "", remote: "local:rudder-all-agents", ref: null, coordinator: true });
  const state = async () => (await fetch(`${base}/api/app/state`, { headers: auth })).json();
  const reported = async (project, expect) => {
    control.send(JSON.stringify({ type: "state", projects: [{ workspaceId: "repo-all", name: "b", dashboard: "running", agents: [] }, { workspaceId: opened.workspace, name: "rudder-all-agents", agents: [], ...project }] }));
    return waitFor(async () => {
      const next = await state();
      return next.coordinator?.dashboard === expect ? next : null;
    });
  };

  // An older supervisor runs it as a plain project, without the tools.
  let next = await reported({ dashboard: "running" }, "failed");
  assert.match(next.coordinator.failureReason, /^Your cloud machine runs an older Rudder\. The All agents chat needs a newer version\.$/);
  next = await reported({ dashboard: "running", coordinator: true }, "running");
  assert.equal(next.coordinator.workspaceId, opened.workspace);
  assert.equal(next.coordinator.failureReason, null);
  assert.deepEqual(next.projects.map((p) => p.workspaceId), ["repo-all"], "it is never one of the projects");
});
