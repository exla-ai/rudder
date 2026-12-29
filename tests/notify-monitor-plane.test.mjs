import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createMonitorManager } from "../cloud/worker/monitors.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `rudder-${prefix}-`));
}

function resolveCloudModule(pkgName) {
  const candidates = [
    path.join(repoRoot, "cloud", "package.json"),
    path.resolve(repoRoot, "..", "..", "..", "cloud", "package.json"),
  ];
  for (const pkgJson of candidates) {
    if (!fs.existsSync(pkgJson)) continue;
    try {
      const req = createRequire(pkgJson);
      return req(pkgName);
    } catch { /* try next */ }
  }
  throw new Error(`Could not resolve ${pkgName} from cloud/node_modules`);
}

async function loadNotifyPlaneClass(tempDir) {
  const esbuild = resolveCloudModule("esbuild");
  const Database = resolveCloudModule("better-sqlite3");
  const srcFile = path.join(repoRoot, "cloud", "src", "notify-plane.ts");
  const outFile = path.join(tempDir, "notify-plane.mjs");

  await esbuild.build({
    entryPoints: [srcFile],
    outfile: outFile,
    bundle: false,
    format: "esm",
    platform: "node",
    target: "node20",
  });

  const mod = await import(`${pathToFileURL(outFile).href}?t=${Date.now()}`);
  return { NotifyPlane: mod.NotifyPlane, Database };
}

test("monitors.mjs: HTTP failure -> recovery transitions and no duplicate spam", async () => {
  const dir = makeTempDir("mon-http");
  try {
    let statusToReturn = 200;
    let bodyToReturn = "all systems ok";
    const emitted = [];

    const manager = createMonitorManager({
      homeDir: dir,
      rudderDir: path.join(dir, ".rudder"),
      fetch: async () => ({
        ok: statusToReturn >= 200 && statusToReturn < 300,
        status: statusToReturn,
        text: async () => bodyToReturn,
      }),
      onNotification: (ev) => {
        emitted.push(ev);
        return true;
      },
    });

    const created = await manager.handleMonitorRpc("create", {
      name: "Prod API health",
      kind: "http",
      target: "https://api.example.com/health",
      intervalSec: 15,
      expectStatus: 200,
      contains: "ok",
    });

    assert.equal(created.monitor.status, "healthy");
    assert.equal(emitted.length, 0, "initial healthy check does not spam");

    // Transition healthy -> failing: the second miss emits an urgent alert
    statusToReturn = 502;
    bodyToReturn = "bad gateway";
    const failed1 = await manager.handleMonitorRpc("runNow", { id: created.monitor.id });
    assert.equal(failed1.monitor.status, "failing");
    assert.equal(emitted.length, 0, "one missed answer is checked again before anyone hears of it");
    await manager.handleMonitorRpc("runNow", { id: created.monitor.id });
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].level, "urgent");
    assert.match(emitted[0].title, /Prod API health is failing/);

    // Still failing: does not emit duplicate alert
    await manager.handleMonitorRpc("runNow", { id: created.monitor.id });
    assert.equal(emitted.length, 1);

    // Transition failing -> healthy: emits success recovery alert
    statusToReturn = 200;
    bodyToReturn = "all systems ok";
    const recovered = await manager.handleMonitorRpc("runNow", { id: created.monitor.id });
    assert.equal(recovered.monitor.status, "healthy");
    assert.equal(emitted.length, 2);
    assert.equal(emitted[1].level, "success");
    assert.match(emitted[1].title, /Prod API health recovered/);
    assert.equal(recovered.history.length, 2);

    manager.stop();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("monitors.mjs: command check, one-shot reminder, and supervised stream monitor", async () => {
  const dir = makeTempDir("mon-cmd-stream");
  try {
    const emitted = [];
    const flagFile = path.join(dir, "healthy.flag");
    fs.writeFileSync(flagFile, "ready\n", "utf8");

    const manager = createMonitorManager({
      homeDir: dir,
      rudderDir: path.join(dir, ".rudder"),
      streamRateLimitMs: 120,
      streamInitialBackoffMs: 80,
      onNotification: (ev) => {
        emitted.push(ev);
        return true;
      },
    });

    // 1. Command check
    const cmdRes = await manager.handleMonitorRpc("create", {
      name: "Queue file check",
      kind: "command",
      target: `cat "${flagFile}"`,
      contains: "ready",
      intervalSec: 15,
    });
    assert.equal(cmdRes.monitor.status, "healthy");
    assert.equal(emitted.length, 0);

    fs.writeFileSync(flagFile, "broken\n", "utf8");
    const cmdFail = await manager.handleMonitorRpc("runNow", { id: cmdRes.monitor.id });
    assert.equal(cmdFail.monitor.status, "failing");
    assert.equal(emitted.length, 1);
    assert.match(emitted[0].title, /Queue file check is failing/);

    // 2. Timed reminder
    const remRes = await manager.handleMonitorRpc("create", {
      name: "Check ad review",
      kind: "reminder",
      target: "Verify campaign status",
      delaySec: 5,
    });
    assert.equal(remRes.monitor.status, "scheduled");
    assert.equal(remRes.monitor.enabled, true);

    // Force fire reminder
    const remFired = await manager.handleMonitorRpc("runNow", { id: remRes.monitor.id });
    assert.equal(remFired.monitor.status, "completed");
    assert.equal(remFired.monitor.enabled, false);
    assert.equal(emitted.length, 2);
    assert.equal(emitted[1].source, "reminder");
    assert.equal(emitted[1].title, "Check ad review");

    // 3. Stream monitor: emits stdout lines with debounce & stops cleanly on delete
    const streamRes = await manager.handleMonitorRpc("create", {
      name: "Live error watcher",
      kind: "stream",
      target: "printf 'ERROR spike 1\\nERROR spike 2\\n'; sleep 10",
      contains: "ERROR",
    });

    await new Promise((r) => setTimeout(r, 260));
    const streamAlerts = emitted.filter((e) => e.title === "Live error watcher");
    assert.ok(streamAlerts.length >= 1 && streamAlerts.length <= 2, `expected debounced stream alerts, got ${streamAlerts.length}`);
    assert.match(streamAlerts[0].body, /ERROR spike/);

    const delRes = await manager.handleMonitorRpc("delete", { id: streamRes.monitor.id });
    assert.equal(delRes.deleted, true);

    manager.stop();

    // A routine survives a supervisor restart, including the slot between
    // queueing its request and the dashboard answering it.
    let now = Date.now(), busy = false;
    const hour = 3600_000;
    const config = {
      homeDir: dir, now: () => now,
      routineProject: (id) => id === "project" ? { dir, ready: true, busy: () => busy } : null,
      onNotification: (event) => emitted.push(event),
    };
    const first = createMonitorManager(config);
    const spec = { kind: "routine", workspaceId: "project", name: "Build status",
      target: "Review the latest build", intervalSec: 3600, nextRunAt: now + hour };
    await assert.rejects(first.handleMonitorRpc("create", { ...spec, workspaceId: "wrong" }), /project/);
    await assert.rejects(first.handleMonitorRpc("create", { ...spec, intervalSec: 5 }), /hourly/);
    const { monitor: routine } = await first.handleMonitorRpc("create", spec);
    const inbox = path.join(dir, ".rudder", "steer");
    const receipts = path.join(dir, ".rudder", "steer-receipts");
    await first.tick();
    assert.equal(fs.existsSync(inbox), false);
    now += hour;
    await first.tick();
    const [file] = fs.readdirSync(inbox);
    const sent = JSON.parse(fs.readFileSync(path.join(inbox, file)));
    assert.equal(sent.kind, "routine");
    assert.equal(sent.taskId, "conductor");
    assert.match(sent.instruction, /^Build status\n\nReview the latest build/);
    assert.equal(sent.from, undefined);
    first.stop();
    const restarted = createMonitorManager(config);
    const current = async () => (await restarted.handleMonitorRpc("list")).monitors.find((r) => r.id === routine.id);
    const act = (action, enabled) => restarted.handleMonitorRpc(action, { id: routine.id, enabled });
    await restarted.tick();
    await assert.rejects(act("runNow"), /waiting/);
    assert.equal(fs.readdirSync(inbox).length, 1);
    fs.mkdirSync(receipts, { recursive: true });
    fs.writeFileSync(path.join(receipts, sent.requestId + ".json"), JSON.stringify({ status: "delivered", run: "run-1" }));
    await restarted.tick();
    assert.equal((await current()).lastRunId, "run-1");
    now += 4 * hour;
    busy = true;
    await restarted.tick();
    assert.equal((await current()).status, "skipped");
    assert.equal((await current()).nextRunAt, now + hour);
    await act("toggle", false);
    busy = false;
    now += 2 * hour;
    await restarted.tick();
    assert.equal(fs.readdirSync(inbox).length, 1);
    await act("toggle", true);
    const next = (await current()).nextRunAt;
    await act("runNow");
    assert.equal((await current()).nextRunAt, next);
    assert.equal(fs.readdirSync(inbox).length, 2);
    now += 125_000;
    await restarted.tick();
    assert.equal((await current()).enabled, false);
    assert.match(emitted.at(-1).body, /unconfirmed/);
    await act("delete");
    assert.equal(await current(), undefined);
    restarted.stop();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("monitors.mjs: a kept monitor wakes its chat, then tells the user only when work has waited", async () => {
  const dir = makeTempDir("mon-kept");
  const job = path.join(dir, "job");
  let clock = 1_000_000;
  let chat = "idle";
  let accepts = true;
  const woken = [];
  const alerts = [];
  const told = [];
  const manager = createMonitorManager({
    homeDir: dir,
    now: () => clock,
    onNotification: (event) => { alerts.push(event); return true; },
    keptChats: {
      // Ends when there is a job, as the portraits watcher does.
      command: () => ({ command: `until [ -s "${job}" ]; do sleep 0.02; done; cat "${job}"`, cwd: dir, until: "exit", name: "Portraits for visitors", dir }),
      told: async (monitor) => { told.push(monitor.name); },
      wake: async (_monitor, text) => { woken.push(text); return accepts ? { ok: true } : { ok: false, error: "menu open" }; },
      chat: () => chat,
    },
  });
  const row = () => manager.readMonitors()[0];
  const until = async (check) => {
    for (let i = 0; i < 250; i += 1) {
      if (check()) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.fail(`never happened: ${check}\n${JSON.stringify(row(), null, 2)}`);
  };
  try {
    const keep = { workspaceId: "wsp", runId: "run", callId: "call" };
    await manager.handleMonitorRpc("keep", keep);
    const again = await manager.handleMonitorRpc("keep", keep);
    assert.equal(again.monitors.length, 1, "a second press keeps the same one");
    assert.deepEqual(told, ["Portraits for visitors"]);

    // Work arrives: the chat gets it, the user is not bothered.
    fs.writeFileSync(job, "visitor 7 at pick 20");
    await until(() => row().keep.phase === "chat");
    assert.match(woken[0], /visitor 7 at pick 20/);
    chat = "working";
    clock += 6 * 60_000;
    await manager.tick();
    assert.equal(alerts.length, 0, "a chat still working on it is not stuck");

    // The chat finished it: the command runs on and the wait is over.
    fs.rmSync(job);
    chat = "idle";
    await manager.tick();
    clock += 11_000;
    await manager.tick();
    assert.equal(row().keep.work.since, null, JSON.stringify(row()));

    // The next one cannot reach the chat: one alert, after five minutes.
    accepts = false;
    fs.writeFileSync(job, "visitor 8 at pick 20");
    await until(() => row().keep.deliveryError === "menu open");
    clock += 4 * 60_000;
    await manager.tick();
    assert.equal(alerts.length, 0);
    clock += 61_000;
    await manager.tick();
    await manager.tick();
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].url, `/app/monitors/${row().id}`);
    assert.match(alerts[0].title, /waited 5 minutes/);

    // Another manager (the machine restarted) picks the same work up.
    manager.stop();
    accepts = true;
    chat = "working";
    const count = woken.length;
    const next = createMonitorManager({
      homeDir: dir, now: () => clock + 60_000, onNotification: () => true,
      keptChats: { wake: async (_m, text) => { woken.push(text); return { ok: true }; }, chat: () => chat },
    });
    await next.tick();
    await until(() => row().keep.phase === "chat");
    assert.match(woken[count], /visitor 8/);
    next.stop();
  } finally {
    manager.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("monitors.mjs: events.jsonl cursor buffers offline writes and never replays on restart", () => {
  const dir = makeTempDir("events-cursor");
  try {
    const rudderDir = path.join(dir, ".rudder");
    const eventsFile = path.join(rudderDir, "notifications", "events.jsonl");
    fs.mkdirSync(path.dirname(eventsFile), { recursive: true });

    let connected = false;
    const delivered1 = [];
    const m1 = createMonitorManager({
      homeDir: dir,
      rudderDir,
      isConnected: () => connected,
      onNotification: (ev) => {
        delivered1.push(ev);
        return true;
      },
    });

    // Agent appends while home control socket is disconnected
    fs.appendFileSync(
      eventsFile,
      `${JSON.stringify({ id: "ntf_1", ts: Date.now(), title: "Offline build done", level: "success", source: "agent" })}\n`,
      "utf8",
    );
    assert.equal(m1.flushEvents(), 0);
    assert.equal(delivered1.length, 0);

    // Control reconnects: flushes buffered line once
    connected = true;
    assert.equal(m1.flushEvents(), 1);
    assert.equal(delivered1.length, 1);
    assert.equal(delivered1[0].id, "ntf_1");
    m1.stop();

    // Restarting supervisor on the same directory does NOT replay ntf_1
    const delivered2 = [];
    const m2 = createMonitorManager({
      homeDir: dir,
      rudderDir,
      isConnected: () => true,
      onNotification: (ev) => {
        delivered2.push(ev);
        return true;
      },
    });
    assert.equal(m2.flushEvents(), 0);
    assert.equal(delivered2.length, 0);

    // Appending ntf_2 delivers only ntf_2
    fs.appendFileSync(
      eventsFile,
      `${JSON.stringify({ id: "ntf_2", ts: Date.now(), title: "Second alert", level: "info", source: "agent" })}\n`,
      "utf8",
    );
    assert.equal(m2.flushEvents(), 1);
    assert.equal(delivered2.length, 1);
    assert.equal(delivered2[0].id, "ntf_2");
    m2.stop();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a reply that settles between home snapshots reaches the inbox once", async () => {
  const dir = makeTempDir("reply-alert");
  let db;
  let server;
  try {
    const { NotifyPlane, Database } = await loadNotifyPlaneClass(dir);
    const source = path.join(repoRoot, "cloud", "src", "agent-reply-alerts.ts");
    const bundle = path.join(dir, "agent-reply-alerts.mjs");
    await resolveCloudModule("esbuild").build({
      entryPoints: [source], outfile: bundle, bundle: true, platform: "node", format: "esm",
    });
    const { agentReplyAlerts } = await import(pathToFileURL(bundle).href);
    const now = 1_790_000_000_000;
    const agent = { id: "general", title: "General", status: "done", inputAt: now - 9_000,
      lastMessageAt: now - 2_000, updatedAt: now - 1_000 };
    const projects = [{ workspaceId: "offstage", name: "Offstage", agents: [agent] }];
    const delivered = [];
    db = new Database(":memory:");
    const plane = new NotifyPlane({
      database: db, baseURL: "http://127.0.0.1", now: () => now,
      onIngest: (_account, item) => delivered.push(item),
    });

    const [reply] = agentReplyAlerts("owner", projects, now);
    assert.equal(reply.source, "agent-reply");
    assert.equal(reply.title, "General replied");
    assert.equal(reply.url, "/app/p/offstage/a/general");
    plane.ingestAgentAlert("owner", reply);

    server = http.createServer((req, res) =>
      plane.handleAppApi(req, res, new URL(req.url, "http://127.0.0.1"), "owner"));
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const read = await fetch(`http://127.0.0.1:${server.address().port}/api/app/notifications/read`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ ids: [reply.id] }),
    });
    assert.equal(read.status, 200);
    assert.equal((await read.json()).unreadCount, 0);
    plane.ingestAgentAlert("owner", agentReplyAlerts("owner", projects, now + 100)[0]);
    assert.equal(plane.summaryForState("owner").unreadCount, 0);
    assert.equal(delivered.length, 1);
    assert.equal(plane.summaryForState("another-account").items.length, 0);

    assert.deepEqual(agentReplyAlerts("owner", projects, now + 120_000), []);
    agent.inputAt = now - 100;
    assert.deepEqual(agentReplyAlerts("owner", projects, now), []);
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    db?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("NotifyPlane: SQLite persistence, dedupe, public webhook, and app API routes", async () => {
  const dir = makeTempDir("notify-plane");
  let db = null;
  let server = null;
  try {
    const { NotifyPlane, Database } = await loadNotifyPlaneClass(dir);
    db = new Database(":memory:");

    let currentNow = 1_700_000_000_000;
    let homeOnline = false;
    const ingested = [];
    let baseURL = "http://127.0.0.1";

    const plane = new NotifyPlane({
      database: db,
      baseURL,
      now: () => currentNow,
      onIngest: (accountId, item) => ingested.push({ accountId, item }),
      homeRpc: async (_accountId, method, params) => {
        if (!homeOnline) throw new Error("home offline");
        return { monitors: [{ id: "mon_1", name: "API", method, action: params.action }], history: [] };
      },
      ensureHomeAndRpc: async (_accountId, _method, params) => {
        homeOnline = true;
        return { monitor: { id: "mon_new", name: params.name, kind: params.kind }, monitors: [{ id: "mon_new", name: params.name }] };
      },
    });

    // 1. Ingest + 60s dedupe coalescing
    const first = plane.ingestFromHome("acct_1", {
      id: "ntf_home_1",
      ts: currentNow,
      title: "API latency high",
      body: "p99 = 1400ms",
      level: "warning",
      source: "monitor",
      dedupeKey: "api-lat",
    });
    assert.equal(first.id, "ntf_home_1");

    currentNow += 15_000;
    const deduped = plane.ingestFromHome("acct_1", {
      id: "ntf_home_2",
      ts: currentNow,
      title: "API latency high",
      body: "p99 = 1900ms",
      level: "urgent",
      source: "monitor",
      dedupeKey: "api-lat",
    });
    assert.equal(deduped.id, "ntf_home_1", "unread alert with matching dedupeKey within 60s updates in place");
    assert.equal(deduped.body, "p99 = 1900ms");
    assert.equal(deduped.level, "urgent");

    const summary = plane.summaryForState("acct_1");
    assert.equal(summary.unreadCount, 1);
    assert.equal(summary.items.length, 1);

    // 2. Spin up HTTP server to test public webhook + authenticated app endpoints end-to-end
    server = http.createServer(async (req, res) => {
      const url = new URL(req.url || "/", baseURL);
      if (plane.servePublicWebhook(req, res, url)) return;
      if (await plane.handleAppApi(req, res, url, "acct_1")) return;
      res.writeHead(404).end();
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    baseURL = `http://127.0.0.1:${port}`;

    // GET /api/app/notifications returns items + personal webhook URL
    const listRes = await fetch(`${baseURL}/api/app/notifications`);
    assert.equal(listRes.status, 200);
    const listJson = await listRes.json();
    assert.equal(listJson.unreadCount, 1);
    assert.match(listJson.webhookUrl, /\/api\/public\/notify\/[A-Za-z0-9_-]{43}$/);

    const token = listJson.webhookUrl.split("/").pop();

    // Public webhook curl POST triggers cross-device notification without auth headers
    const whRes = await fetch(`${baseURL}/api/public/notify/${token}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "GitHub deploy finished", body: "Commit abc123 live", level: "success" }),
    });
    assert.equal(whRes.status, 200);
    const whJson = await whRes.json();
    assert.equal(whJson.ok, true);

    const afterWebhook = plane.summaryForState("acct_1");
    assert.equal(afterWebhook.unreadCount, 2);
    assert.equal(afterWebhook.items[0].source, "webhook");
    assert.equal(afterWebhook.items[0].title, "GitHub deploy finished");

    // GET /api/app/monitors when home is asleep returns homeOffline: true (never 500s)
    const monOffline = await (await fetch(`${baseURL}/api/app/monitors`)).json();
    assert.equal(monOffline.homeOffline, true);
    assert.deepEqual(monOffline.monitors, []);

    // POST /api/app/monitors wakes home and creates monitor
    const monCreate = await fetch(`${baseURL}/api/app/monitors`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "create", name: "Prod Health", kind: "http", target: "https://example.com" }),
    });
    assert.equal(monCreate.status, 200);
    assert.equal((await monCreate.json()).monitor.name, "Prod Health");

    // Mark all read & clear
    const readRes = await (await fetch(`${baseURL}/api/app/notifications/read`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ all: true }),
    })).json();
    assert.equal(readRes.unreadCount, 0);

    // Rotate webhook invalidates old token
    const rotRes = await (await fetch(`${baseURL}/api/app/notifications/webhook/rotate`, { method: "POST" })).json();
    assert.equal(rotRes.ok, true);
    const oldWhRes = await fetch(`${baseURL}/api/public/notify/${token}`, {
      method: "POST",
      body: "should 404",
    });
    assert.equal(oldWhRes.status, 404);
  } finally {
    if (server) await new Promise((r) => server.close(r));
    if (db) db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the notification and monitor modules parse", () => {
  for (const jsRel of ["cloud/app/notifications.js", "cloud/app/monitor-center.js", "cloud/worker/monitors.mjs"]) {
    const check = spawnSync(process.execPath, ["--check", path.join(repoRoot, jsRel)], { encoding: "utf8" });
    assert.equal(check.status, 0, `${jsRel} failed syntax check: ${check.stderr}`);
  }
});
