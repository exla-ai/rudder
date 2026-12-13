import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { createDurableDeliveryQueue } from "../cloud/worker/delivery-queue.mjs";

const project = { name: "rudder", dir: "/tmp/mock-project" };

function makeTempStore(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-delivery-queue-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("delivers immediately on first attempt and tracks pendingCount and status", async (t) => {
  const storeDir = makeTempStore(t);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const queue = createDurableDeliveryQueue({
    storeDir,
    deliverRaw: async () => {
      await gate;
      return { ok: true, status: "delivered", run: "run-1" };
    },
  });

  assert.equal(queue.pendingCount(), 0);
  const promise = queue.send(project, {
    requestId: "req-immediate",
    kind: "steer",
    taskId: "run-1",
    instruction: "run tests",
  });

  assert.equal(queue.pendingCount(), 1);
  const during = queue.status("req-immediate");
  assert.equal(during.state, "pending");
  assert.equal(during.attempts, 1);
  assert.equal(during.result, null);

  release();
  const res = await promise;
  assert.deepEqual(res, {
    ok: true,
    status: "delivered",
    run: "run-1",
    attempts: 1,
    healedBy: null,
  });
  assert.equal(queue.pendingCount(), 0);

  const after = queue.status("req-immediate");
  assert.equal(after.state, "delivered");
  assert.equal(after.attempts, 1);
  assert.equal(after.healedBy, null);
  assert.deepEqual(after.result, res);

  // Atomic writes must leave no temp files behind.
  const files = fs.readdirSync(storeDir);
  assert.deepEqual(files, ["req-immediate.json"]);
});

test("enforces strict idempotency for concurrent, repeated, and post-restart requestIds", async (t) => {
  const storeDir = makeTempStore(t);
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });

  const queue = createDurableDeliveryQueue({
    storeDir,
    deliverRaw: async () => {
      calls += 1;
      await gate;
      return { ok: true, status: "delivered", run: "run-1" };
    },
  });

  const payload = {
    requestId: "4c54250d-6d40-4ca9-af22-aeb00b9d9bc4",
    kind: "steer",
    taskId: "run-1",
    instruction: "ship it",
  };

  const p1 = queue.send(project, payload);
  const p2 = queue.send(project, payload);
  assert.equal(queue.pendingCount(), 1);

  release();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(calls, 1);
  assert.deepEqual(r1, { ok: true, status: "delivered", run: "run-1", attempts: 1, healedBy: null });
  assert.deepEqual(r2, r1);
  assert.notEqual(r1, r2);

  // Settled duplicate in the same process never calls deliverRaw again.
  const r3 = await queue.send(project, payload);
  assert.equal(calls, 1);
  assert.deepEqual(r3, r1);

  // Fresh queue instance hydrated from storeDir never double-sends after restart.
  let restartCalls = 0;
  const restarted = createDurableDeliveryQueue({
    storeDir,
    deliverRaw: async () => {
      restartCalls += 1;
      return { ok: true, status: "delivered" };
    },
  });
  const r4 = await restarted.send(project, payload);
  assert.equal(restartCalls, 0);
  assert.deepEqual(r4, r1);
  assert.equal(restarted.status(payload.requestId).state, "delivered");
});

test("heals menu_open by dismissing the menu, waiting retryDelayMs, and retrying", async () => {
  const events = [];
  let attempt = 0;
  const queue = createDurableDeliveryQueue({
    retryDelayMs: 250,
    sleep: async (ms) => { events.push(["sleep", ms]); },
    dismissMenu: async (proj, taskId) => { events.push(["dismissMenu", proj.name, taskId]); },
    deliverRaw: async (_proj, payload) => {
      attempt += 1;
      events.push(["deliver", attempt, payload.taskId]);
      if (attempt === 1) {
        return { ok: false, status: "failed", code: "menu_open", error: "codex menu is open" };
      }
      return { ok: true, status: "delivered" };
    },
  });

  const res = await queue.send(project, {
    requestId: "req-menu",
    kind: "steer",
    taskId: "run-menu",
    instruction: "continue",
  });

  assert.deepEqual(res, {
    ok: true,
    status: "delivered",
    attempts: 2,
    healedBy: "dismiss_menu",
  });
  assert.deepEqual(events, [
    ["deliver", 1, "run-menu"],
    ["dismissMenu", "rudder", "run-menu"],
    ["sleep", 250],
    ["deliver", 2, "run-menu"],
  ]);
  assert.equal(queue.status("req-menu").healedBy, "dismiss_menu");
});

test("heals usage_limit by triggering usage fallback and retrying against the switched target", async () => {
  const seenTargets = [];
  let fallbackArgs = null;
  let attempt = 0;

  const queue = createDurableDeliveryQueue({
    triggerUsageFallback: async (proj, taskId) => {
      fallbackArgs = [proj.name, taskId];
      return { switched: true, taskId: "run-fallback" };
    },
    deliverRaw: async (_proj, payload) => {
      attempt += 1;
      seenTargets.push(payload.taskId);
      if (attempt === 1) {
        return { ok: false, status: "failed", code: "usage_limit", error: "5-hour window exceeded" };
      }
      return { ok: true, status: "delivered", run: payload.taskId };
    },
  });

  const res = await queue.send(project, {
    requestId: "req-usage",
    kind: "steer",
    taskId: "run-primary",
    instruction: "finish refactor",
  });

  assert.deepEqual(fallbackArgs, ["rudder", "run-primary"]);
  assert.deepEqual(seenTargets, ["run-primary", "run-fallback"]);
  assert.deepEqual(res, {
    ok: true,
    status: "delivered",
    run: "run-fallback",
    attempts: 2,
    healedBy: "usage_fallback",
  });
  assert.equal(queue.status("req-usage").taskId, "run-fallback");
});

test("usage_limit supports truthy fallback return and stops cleanly when fallback declines", async () => {
  let callsA = 0;
  const queueTruthy = createDurableDeliveryQueue({
    triggerUsageFallback: async () => true,
    deliverRaw: async () => {
      callsA += 1;
      return callsA === 1
        ? { ok: false, status: "failed", code: "usage_limit", error: "limit hit" }
        : { ok: true, status: "delivered" };
    },
  });
  const okRes = await queueTruthy.send(project, { requestId: "req-usage-true", taskId: "run-1", instruction: "go" });
  assert.equal(okRes.status, "delivered");
  assert.equal(okRes.attempts, 2);
  assert.equal(okRes.healedBy, "usage_fallback");

  let callsB = 0;
  const queueDeclined = createDurableDeliveryQueue({
    triggerUsageFallback: async () => ({ switched: false }),
    deliverRaw: async () => {
      callsB += 1;
      return { ok: false, status: "failed", code: "usage_limit", error: "no fallback configured" };
    },
  });
  const failRes = await queueDeclined.send(project, { requestId: "req-usage-false", taskId: "run-1", instruction: "go" });
  assert.equal(callsB, 1);
  assert.equal(failRes.ok, false);
  assert.equal(failRes.code, "usage_limit");
  assert.equal(failRes.attempts, 1);
  assert.equal(failRes.healedBy, null);
  assert.equal(failRes.exhausted, false);
});

test("heals transient steer and model-switch races with waitTurnSettled and linear backoff", async () => {
  const transientCodes = [
    "not_submitted",
    "request_failed",
    "routing_refused",
    "composer_not_empty",
    "turn_did_not_stop",
  ];

  for (const code of transientCodes) {
    const events = [];
    let attempt = 0;
    const queue = createDurableDeliveryQueue({
      maxAttempts: 4,
      retryDelayMs: 100,
      sleep: async (ms) => { events.push(["sleep", ms]); },
      waitTurnSettled: async (_proj, taskId) => { events.push(["settle", taskId]); },
      deliverRaw: async () => {
        attempt += 1;
        events.push(["deliver", attempt]);
        if (attempt === 1) {
          // Exercise both returned failure objects and thrown coded errors.
          if (code === "routing_refused") {
            throw Object.assign(new Error("temporary routing refusal"), { code });
          }
          return { ok: false, status: "failed", code, error: `transient ${code}` };
        }
        if (attempt === 2) {
          return { ok: false, status: "refused", code, error: `transient ${code}` };
        }
        return { ok: true, status: "delivered" };
      },
    });

    const res = await queue.send(project, {
      requestId: `req-${code}`,
      kind: "model",
      taskId: "run-race",
      instruction: "claude-sonnet auto main",
    });

    assert.deepEqual(res, {
      ok: true,
      status: "delivered",
      attempts: 3,
      healedBy: "retry_after_settle",
    }, `expected ${code} to self-heal`);
    assert.deepEqual(events, [
      ["deliver", 1],
      ["settle", "run-race"],
      ["sleep", 100],
      ["deliver", 2],
      ["settle", "run-race"],
      ["sleep", 200],
      ["deliver", 3],
    ]);
  }
});

test("fails immediately without retries for non-recoverable errors", async () => {
  const cases = [
    { code: "chat_closed", res: { ok: false, status: "failed", code: "chat_closed", error: "chat is closed" } },
    { code: "not_found", res: { ok: false, status: "failed", code: "not_found", error: "missing run" } },
    { code: "bad_request", res: { ok: false, status: "failed", code: "bad_request", error: "empty message" } },
    { code: "permission_prompt", res: { ok: false, status: "failed", code: "permission_prompt", error: "awaiting permission" } },
    { code: "withdrawn", res: { status: "failed", error: "withdrawn", withdrawn: true } },
  ];

  for (const entry of cases) {
    let deliverCalls = 0;
    let recoveryCalls = 0;
    const queue = createDurableDeliveryQueue({
      maxAttempts: 3,
      retryDelayMs: 50,
      sleep: async () => { recoveryCalls += 1; },
      dismissMenu: async () => { recoveryCalls += 1; },
      triggerUsageFallback: async () => { recoveryCalls += 1; return { switched: true }; },
      waitTurnSettled: async () => { recoveryCalls += 1; },
      deliverRaw: async () => {
        deliverCalls += 1;
        return entry.res;
      },
    });

    const out = await queue.send(project, {
      requestId: `req-nonrec-${entry.code}`,
      taskId: "run-1",
      instruction: "hello",
    });

    assert.equal(deliverCalls, 1, `should not retry ${entry.code}`);
    assert.equal(recoveryCalls, 0, `should not run recovery for ${entry.code}`);
    assert.equal(out.ok, false);
    assert.equal(out.code, entry.code);
    assert.equal(out.attempts, 1);
    assert.equal(out.healedBy, null);
    assert.equal(out.exhausted, false);
  }
});

test("returns structured exhausted failure without silently dropping when all attempts fail", async (t) => {
  const storeDir = makeTempStore(t);
  let deliverCalls = 0;
  let settleCalls = 0;
  const delays = [];

  const queue = createDurableDeliveryQueue({
    storeDir,
    maxAttempts: 3,
    retryDelayMs: 120,
    sleep: async (ms) => { delays.push(ms); },
    waitTurnSettled: async () => { settleCalls += 1; },
    deliverRaw: async () => {
      deliverCalls += 1;
      return {
        ok: false,
        status: "failed",
        code: "composer_not_empty",
        error: `composer busy on try ${deliverCalls}`,
      };
    },
  });

  const out = await queue.send(project, {
    requestId: "req-exhausted",
    kind: "steer",
    taskId: "run-busy",
    instruction: "please check logs",
  });

  assert.equal(deliverCalls, 3);
  assert.equal(settleCalls, 2);
  assert.deepEqual(delays, [120, 240]);
  assert.deepEqual(out, {
    ok: false,
    status: "failed",
    code: "composer_not_empty",
    error: "composer busy on try 3",
    attempts: 3,
    healedBy: null,
    exhausted: true,
  });

  const persisted = queue.status("req-exhausted");
  assert.equal(persisted.state, "failed");
  assert.equal(persisted.attempts, 3);
  assert.equal(persisted.lastCode, "composer_not_empty");
  assert.deepEqual(persisted.result, out);
});

test("does not retry queued receipts and sanitizes unusual requestIds safely in storeDir", async (t) => {
  const storeDir = makeTempStore(t);
  let calls = 0;
  const queue = createDurableDeliveryQueue({
    storeDir,
    deliverRaw: async (_proj, payload) => {
      calls += 1;
      return { ok: true, status: "queued", requestId: payload.requestId };
    },
  });

  const trickyId = "../escape/req:42";
  const r1 = await queue.send(project, {
    requestId: trickyId,
    kind: "steer",
    taskId: "run-1",
    instruction: "ping",
  });
  assert.equal(calls, 1);
  assert.deepEqual(r1, { ok: true, status: "queued", requestId: trickyId, attempts: 1, healedBy: null });
  assert.equal(queue.status(trickyId).state, "queued");

  // File must stay inside storeDir with a hashed filename.
  const entries = fs.readdirSync(storeDir);
  assert.equal(entries.length, 1);
  assert.match(entries[0], /^[0-9a-f]{64}\.json$/);

  // Restarted instance recognizes the hashed persisted record.
  const reloaded = createDurableDeliveryQueue({
    storeDir,
    deliverRaw: async () => {
      calls += 1;
      return { ok: true, status: "delivered" };
    },
  });
  const r2 = await reloaded.send(project, {
    requestId: trickyId,
    kind: "steer",
    taskId: "run-1",
    instruction: "ping",
  });
  assert.equal(calls, 1);
  assert.deepEqual(r2, r1);
});
