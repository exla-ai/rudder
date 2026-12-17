// The home supervisor's side of the burst build pool. Agents never see the
// worker token (buildChildEnv strips it), so `rudder-burst` asks the
// supervisor over a local socket and the supervisor asks the control plane.
// What comes back is a lease on one builder and that builder's own token.
//
//   GET  /builders              this home's builders
//   POST /lease                 { seconds?, holder?, cacheKey?, waitMs? }
//   POST /leases/<id>/renew     { seconds? }
//   POST /leases/<id>/release
//   POST /plan and /outcome     local build scheduling only

import fs from "node:fs";
import http from "node:http";
import { createBurstScheduler } from "./burst-scheduler.mjs";

const MAX_BODY = 16 * 1024;
const RETRY_MS = 5_000;

export function startBurstBroker({ socketPath, cloudUrl, homeId, workerToken, log = () => {}, fetchImpl = fetch }) {
  const base = `${cloudUrl.replace(/\/$/, "")}/api/rudder/workspace/${encodeURIComponent(homeId)}/builders`;
  const scheduler = createBurstScheduler();

  async function forward(method, suffix, body) {
    const response = await fetchImpl(`${base}${suffix}`, {
      method,
      headers: { authorization: `Bearer ${workerToken}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      // A cold builder takes a while to create and start.
      signal: AbortSignal.timeout(180_000),
    });
    const text = await response.text();
    let parsed;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = { error: text.slice(0, 300) || `control plane answered ${response.status}` };
    }
    return { status: response.status, body: parsed };
  }

  // Cloud reserves a slot before booting it. Let those starts run in
  // parallel. Once Cloud reports saturation, only the oldest waiter retries.
  const queue = [];
  let sequence = 0;
  let releases = 0;
  let retryTimer;
  function wake() {
    clearTimeout(retryTimer);
    retryTimer = undefined;
    while (queue.length && !queue[0].finish(true)) {
      // Skip disconnected or expired requests even if their events are pending.
    }
    armRetry();
  }

  function armRetry() {
    // A lease can expire or be released outside this broker.
    if (queue.length && !retryTimer) retryTimer = setTimeout(wake, RETRY_MS);
  }

  function waitForTurn(ticket, deadline, res) {
    return new Promise((resolve) => {
      const cancel = () => entry.finish(false);
      const timeout = setTimeout(cancel, Math.ceil(deadline - performance.now()));
      const entry = {
        ticket,
        finish(wakeUp) {
          clearTimeout(timeout);
          res.off("close", cancel);
          queue.splice(queue.indexOf(entry), 1);
          if (!queue.length) {
            clearTimeout(retryTimer);
            retryTimer = undefined;
          }
          const dispatch = wakeUp && !res.destroyed && performance.now() < deadline;
          resolve(dispatch);
          return dispatch;
        },
      };
      res.once("close", cancel);
      queue.push(entry);
      // Concurrent busy replies can arrive out of order.
      queue.sort((a, b) => a.ticket - b.ticket);
      armRetry();
    });
  }

  async function release(id) {
    const result = await forward("POST", `/${id}/release`, {});
    if (result.status === 200) {
      releases++;
      wake();
    }
    return result;
  }

  async function lease(body, waitMs, res) {
    const ticket = sequence++;
    const deadline = performance.now() + waitMs;
    let queueMs = 0;
    let busy = { status: 429, body: { error: "all builders are busy", retryAfterSeconds: RETRY_MS / 1000 } };
    let queued = queue.length > 0;
    while (!res.destroyed) {
      if (queued) {
        const start = performance.now();
        if (start >= deadline) break;
        const dispatch = await waitForTurn(ticket, deadline, res);
        queueMs += performance.now() - start;
        if (!dispatch) break;
      }
      const before = releases;
      const result = await forward("POST", "/lease", body);
      if (result.status === 429) {
        busy = result;
        if (deadline <= performance.now()) break;
        // Don't miss a release that crossed this busy reply in flight.
        queued = before === releases || queue.length > 0;
        continue;
      }
      if (result.status === 200) {
        result.body.queueMs = Math.round(queueMs);
        // Never abort an in-flight reservation. If the CLI went away while
        // Cloud started the machine, return its lease as soon as we know it.
        const reclaim = async () => {
          if (res.writableFinished) return;
          try {
            const released = await release(result.body.leaseId);
            if (released.status !== 200) log(`burst broker: unused lease release returned HTTP ${released.status}`);
          } catch {
            log("burst broker: could not release unused lease");
          }
        };
        if (res.destroyed) void reclaim();
        else res.once("close", reclaim);
      }
      if (queued) wake();
      return result;
    }
    busy.body.queueMs = Math.round(queueMs);
    return busy;
  }

  const server = http.createServer(async (req, res) => {
    const reply = (status, body) => {
      if (res.destroyed) return;
      const text = JSON.stringify(body);
      res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
      res.end(text);
    };
    try {
      const url = new URL(req.url, "http://burst");
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > MAX_BODY) return reply(413, { error: "request too large" });
        chunks.push(chunk);
      }
      const input = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
      if (req.method === "POST" && (url.pathname === "/plan" || url.pathname === "/outcome")) {
        try {
          return reply(200, url.pathname === "/plan" ? scheduler.plan(input) : scheduler.outcome(input));
        } catch (error) {
          if (error.status === 400) return reply(400, { error: error.message });
          throw error;
        }
      }
      const pick = (keys) => Object.fromEntries(keys.filter((key) => input[key] !== undefined).map((key) => [key, input[key]]));
      let result;
      const leaseMatch = url.pathname.match(/^\/leases\/([A-Za-z0-9-]{1,64})\/(renew|release)$/);
      if (req.method === "GET" && url.pathname === "/builders") {
        result = await forward("GET", "");
        if (result.status === 200) result.body.queued = queue.length;
      } else if (req.method === "POST" && url.pathname === "/lease") {
        const { waitMs = 0, cacheKey } = input;
        if (!Number.isInteger(waitMs) || waitMs < 0 || waitMs > 2_147_483_647) return reply(400, { error: "invalid waitMs" });
        if (cacheKey !== undefined && (typeof cacheKey !== "string" || !/^[a-f0-9]{64}$/.test(cacheKey))) return reply(400, { error: "invalid cacheKey" });
        result = await lease(pick(["seconds", "holder", "cacheKey"]), waitMs, res);
      } else if (req.method === "POST" && leaseMatch) {
        result = leaseMatch[2] === "release" ? await release(leaseMatch[1]) : await forward("POST", `/${leaseMatch[1]}/renew`, pick(["seconds"]));
      } else return reply(404, { error: "not found" });
      reply(result.status, result.body);
    } catch (error) {
      reply(502, { error: `the control plane did not answer: ${error instanceof Error ? error.message : String(error)}` });
    }
  });

  try {
    if (fs.lstatSync(socketPath).isSocket()) fs.unlinkSync(socketPath);
  } catch {
    // no stale socket
  }
  server.on("error", (error) => log(`burst broker: ${error.message}`));
  server.listen(socketPath, () => {
    // Same user as the agents; nobody else on the machine.
    try {
      fs.chmodSync(socketPath, 0o600);
    } catch {
      // best effort
    }
  });
  return server;
}
