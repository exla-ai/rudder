// Drive the supervisor through its real Unix socket. Only the Cloud pool is mocked.
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { startBurstBroker } from "../cloud/worker/burst-broker.mjs";

const busy = () => Response.json({ error: "all builders are busy", retryAfterSeconds: 300 }, { status: 429 });
const grant = (leaseId) => Response.json({ kind: "granted", leaseId });

async function broker(t, cloud) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rbq-"));
  const socketPath = path.join(root, "b.sock");
  const server = startBurstBroker({
    socketPath, cloudUrl: "https://cloud.example", homeId: "home", workerToken: "test",
    fetchImpl: (url, init) => init.method === "GET" ? Response.json({ builders: [] })
      : cloud(url.split("/builders/")[1], JSON.parse(init.body)),
  });
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function call(url, body, signal) {
    return new Promise((resolve, reject) => {
      const req = http.request({ socketPath, path: url, method: body ? "POST" : "GET", agent: false, signal }, async (res) => {
        let text = "";
        for await (const chunk of res) text += chunk;
        resolve({ status: res.statusCode, body: JSON.parse(text) });
      });
      req.on("error", reject);
      req.end(JSON.stringify(body));
    });
  }
  async function submit(holder) {
    const controller = new AbortController();
    const received = once(server, "request");
    const result = call("/lease", { holder, waitMs: 3_000 }, controller.signal);
    const [, res] = await received;
    const closed = once(res, "close");
    return {
      result,
      async cancel() {
        controller.abort();
        await assert.rejects(result, { name: "AbortError" });
        await closed;
      },
    };
  }
  return { call, submit, queued: async () => (await call("/builders")).body.queued };
}

test("a release wakes the oldest waiter immediately, even with a 300 second Cloud retry hint", async (t) => {
  let free = false;
  const grants = [];
  const { call, submit, queued } = await broker(t, (route, { holder }) => {
    if (route.endsWith("/release")) {
      free = true;
      return Response.json({ ok: true });
    }
    if (!free) return busy();
    free = false;
    grants.push(holder);
    return grant(holder);
  });
  const first = await submit("first");
  const second = await submit("second");
  assert.equal(await queued(), 2);
  assert.equal((await call("/lease", { waitMs: 0 })).status, 429);
  await call("/leases/original/release", {});
  const { body } = await first.result;
  assert.equal(body.leaseId, "first");
  assert.ok(Number.isInteger(body.queueMs));
  assert.equal(await queued(), 1);
  await call("/leases/first/release", {});
  assert.equal((await second.result).body.leaseId, "second");
  assert.equal(await queued(), 0);
  assert.deepEqual(grants, ["first", "second"]);
});

test("wait budgets stay local, expire independently and never let a canceled waiter take a lease", async (t) => {
  const attempts = [];
  const { call, submit, queued } = await broker(t, (route, body) => {
    if (route !== "lease") return Response.json({ ok: true });
    attempts.push(body);
    return busy();
  });
  const cacheKey = "a".repeat(64);
  assert.equal((await call("/lease", { holder: "old" })).status, 429);
  assert.equal((await call("/lease", { cacheKey, waitMs: 0, seconds: 120 })).status, 429);
  const waiting = await submit("waiting");
  const expired = await call("/lease", { waitMs: 80 });
  assert.equal(expired.status, 429);
  assert.ok(expired.body.queueMs >= 75);
  assert.equal(await queued(), 1);
  await waiting.cancel();
  assert.equal(await queued(), 0);
  await call("/leases/other/release", {});
  assert.deepEqual(attempts, [{ holder: "old" }, { cacheKey, seconds: 120 }, { holder: "waiting" }]);
});

test("a disconnected cold start returns its eventual lease and other slots can start in parallel", { timeout: 5_000 }, async (t) => {
  const cold = Promise.withResolvers();
  const released = Promise.withResolvers();
  const { call, submit } = await broker(t, (route, { holder }) => {
    if (route === "lease") return holder === "cold" ? cold.promise : grant("warm");
    released.resolve(route);
    return Response.json({ ok: true });
  });
  const first = await submit("cold");
  assert.equal((await call("/lease", { waitMs: 0 })).body.leaseId, "warm");
  await first.cancel();
  cold.resolve(grant("orphan"));
  assert.equal(await released.promise, "orphan/release");
});

test("a release that races a delayed busy response still wakes the requester", async (t) => {
  const response = Promise.withResolvers();
  let free = false;
  const { call, submit } = await broker(t, (route) => {
    if (route === "lease") return free ? grant("available") : response.promise;
    free = true;
    return Response.json({ ok: true });
  });
  const first = await submit("first");
  await call("/leases/other/release", {});
  response.resolve(busy());
  assert.equal((await first.result).body.leaseId, "available");
});
