import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { decideThread, decideThreadAsync, rememberThreadDecision } from "../cloud/worker/thread-decisions.mjs";

const now = Date.UTC(2026, 11, 10);
const apns = {
  id: "apns",
  title: "APNs token registration",
  task: "Refresh APNs tokens across builds and check ios/Sources/PushToken.swift",
  lastMessage: "The registration retry now survives reconnect.",
  createdAt: now,
  routeReady: true,
};
const queue = {
  id: "queue",
  title: "Notification queue retry",
  task: "Check the queue and redis connection.",
  createdAt: now,
  routeReady: true,
};
const decide = (text, threads, mode = "auto") => decideThread({ text, threads, mode, now });
const matched = { kind: "continue", reason: "matched", run: "apns", title: apns.title };

test("a clear topic or exact project path continues one ready thread", () => {
  assert.deepEqual(decide("What about APNs token registration after reinstall?", [apns, queue]), matched);
  assert.deepEqual(decide("Can we cover malformed data in ios/Sources/PushToken.swift?", [apns, queue]), matched);
});

test("generic prompts, attachment paths and reply-only overlap cannot choose a thread", () => {
  for (const text of [
    "Keep working on it",
    "Can you check PushToken.swift?",
    "Check this problem.\n\nAttached files:\n- ios/Sources/PushToken.swift",
    "Can you explain the reconnect retry?",
  ]) {
    assert.deepEqual(decide(text, [apns, queue]), { kind: "new", reason: "no_match" });
  }
  assert.deepEqual(decide("APNs token registration", [{ ...apns, createdAt: now - 8 * 86400_000 }]), { kind: "new", reason: "no_match" });
  assert.deepEqual(decide("APNs token registration", [queue]), { kind: "new", reason: "no_match" });
});

test("an ambiguous or unavailable match starts work through the project composer", () => {
  const blocked = { ...apns, routeReady: false };
  assert.deepEqual(decide("APNs token registration", [blocked, queue]), { kind: "new", reason: "blocked" });
  assert.deepEqual(decide("APNs token registration", [blocked, { ...apns, id: "other" }]), { kind: "new", reason: "ambiguous" });
  assert.deepEqual(decide("APNs token registration", [apns], "new"), { kind: "new", reason: "explicit_new" });
  assert.deepEqual(decide("/main APNs token registration", [apns]), { kind: "new", reason: "command" });
});

test("retries keep the same decision across changed context and do not save the message", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-thread-decisions-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const request = {
    requestId: "4c54250d-6d40-4ca9-af22-aeb00b9d9bc4",
    text: "Keep testing APNs token registration after reinstall",
    mode: "auto",
  };
  assert.deepEqual(await rememberThreadDecision(dir, request, () => decide(request.text, [apns])), matched);
  assert.deepEqual(await rememberThreadDecision(dir, request, () => assert.fail("retry recomputed its destination")), matched);
  await assert.rejects(() => rememberThreadDecision(dir, { ...request, mode: "new" }, () => {}), { code: "bad_request" });
  const record = fs.readFileSync(path.join(dir, ".rudder", "thread-decisions", `${request.requestId}.json`), "utf8");
  assert.equal(record.includes(request.text), false);
});

test("matches work ledger touchedFiles, goal, completedTasks, directory prefixes, and bigrams", () => {
  const workerThread = {
    id: "worker-delivery",
    title: "Worker reliability",
    task: "Improve home worker queue handling",
    touchedFiles: ["cloud/worker/delivery-queue.mjs"],
    ledger: {
      goal: "Eliminate steer drops on menu prompts",
      touchedFiles: ["cloud/worker/thread-decisions.mjs"],
      completedTasks: ["Added webhook idempotency guard"],
    },
    createdAt: now,
    routeReady: true,
  };
  const nativeThread = {
    id: "native-ui",
    title: "Terminal rendering",
    task: "Fix pane resize flicker",
    touchedFiles: ["native/src/render.rs"],
    createdAt: now,
    routeReady: true,
  };

  // Exact touchedFiles and ledger.touchedFiles matches.
  assert.deepEqual(
    decide("Add backoff jitter to cloud/worker/delivery-queue.mjs", [workerThread, nativeThread]),
    { kind: "continue", reason: "matched", run: "worker-delivery", title: workerThread.title },
  );
  assert.deepEqual(
    decide("Check edge cases in cloud/worker/thread-decisions.mjs", [workerThread, nativeThread]),
    { kind: "continue", reason: "matched", run: "worker-delivery", title: workerThread.title },
  );

  // Bigram + completedTasks match from work ledger.
  assert.deepEqual(
    decide("Revisit webhook idempotency behavior", [workerThread, nativeThread]),
    { kind: "continue", reason: "matched", run: "worker-delivery", title: workerThread.title },
  );

  // Directory prefix + topic keyword match.
  assert.deepEqual(
    decide("Fix flicker inside native/src/", [workerThread, nativeThread]),
    { kind: "continue", reason: "matched", run: "native-ui", title: nativeThread.title },
  );
});

test("routes short replies cleanly for a single open ask or single recent thread", () => {
  const asking = {
    id: "deploy-ask",
    title: "Release staging",
    task: "Deploy staging build",
    hasOpenAsk: true,
    updatedAt: now - 10 * 60_000,
    routeReady: true,
  };
  const quiet = {
    id: "older-docs",
    title: "Docs cleanup",
    task: "Update README",
    updatedAt: now - 30 * 60_000,
    routeReady: true,
  };

  for (const reply of ["yes", "deploy it", "check again", "option 2", "staging"]) {
    assert.deepEqual(
      decide(reply, [asking, quiet]),
      { kind: "continue", reason: "open_ask", run: "deploy-ask", title: asking.title },
      `expected "${reply}" to route to single open-ask thread`,
    );
  }

  // Two open asks are ambiguous instead of guessing.
  const secondAsk = { ...quiet, hasOpenAsk: true };
  assert.deepEqual(decide("yes", [asking, secondAsk]), { kind: "new", reason: "ambiguous" });

  // Single thread updated within 5 minutes with no competing recent thread absorbs short replies.
  const recentOnly = {
    id: "recent-1",
    title: "Fix metrics",
    task: "Patch telemetry exporter",
    updatedAt: now - 2 * 60_000,
    routeReady: true,
  };
  for (const reply of ["yes", "deploy it", "check again"]) {
    assert.deepEqual(
      decide(reply, [recentOnly, quiet]),
      { kind: "continue", reason: "recent_followup", run: "recent-1", title: recentOnly.title },
      `expected "${reply}" to route to single recent thread`,
    );
  }

  // Competing recent thread within 5 minutes prevents guessing.
  const competingRecent = {
    ...quiet,
    updatedAt: now - 3 * 60_000,
  };
  assert.deepEqual(decide("deploy it", [recentOnly, competingRecent]), { kind: "new", reason: "no_match" });

  // Stale thread older than 5 minutes without an open ask does not absorb a short reply.
  assert.deepEqual(decide("deploy it", [quiet]), { kind: "new", reason: "no_match" });

  // Unrelated multi-keyword new task is not hijacked into a single recent or open-ask thread.
  assert.deepEqual(decide("Refactor Stripe billing webhook verification", [asking]), { kind: "new", reason: "no_match" });
  assert.deepEqual(decide("Refactor Stripe billing webhook verification", [recentOnly]), { kind: "new", reason: "no_match" });
});

test("collision guard prevents duplicate writers on overlapping paths in auto mode and warns in new mode", () => {
  const activeWorker = {
    id: "active-worker",
    title: "Worker queue overhaul",
    task: "Rewrite delivery retries",
    active: true,
    routeReady: true,
    touchedFiles: ["cloud/worker/home.mjs", "cloud/worker/delivery-queue.mjs"],
    updatedAt: now - 60_000,
  };
  const idleWorker = {
    id: "idle-worker",
    title: "Old worker cleanup",
    task: "Clean up cloud/worker/home.mjs",
    active: false,
    routeReady: true,
    touchedFiles: ["cloud/worker/home.mjs"],
    updatedAt: now - 10 * 60_000,
  };

  // Sibling file in same subsystem directory (cloud/worker/) triggers collision_avoided in auto mode.
  assert.deepEqual(
    decide("Add rate metrics to cloud/worker/metrics.mjs", [activeWorker]),
    {
      kind: "continue",
      reason: "collision_avoided",
      run: "active-worker",
      title: activeWorker.title,
      collision: {
        run: "active-worker",
        overlappingPaths: ["cloud/worker/"],
      },
    },
  );

  // Explicit directory prefix mention also triggers collision_avoided.
  assert.deepEqual(
    decide("Audit logging across cloud/worker/", [activeWorker]),
    {
      kind: "continue",
      reason: "collision_avoided",
      run: "active-worker",
      title: activeWorker.title,
      collision: {
        run: "active-worker",
        overlappingPaths: ["cloud/worker/"],
      },
    },
  );

  // Ambiguous tie on exact file resolves to the active writer via collision_avoided.
  assert.deepEqual(
    decide("Patch cloud/worker/home.mjs", [activeWorker, idleWorker]),
    {
      kind: "continue",
      reason: "collision_avoided",
      run: "active-worker",
      title: activeWorker.title,
      collision: {
        run: "active-worker",
        overlappingPaths: ["cloud/worker/home.mjs"],
      },
    },
  );

  // mode: "new" honors kind: "new" but attaches collisionWarning with overlappingPaths.
  assert.deepEqual(
    decide("Rewrite startup in cloud/worker/home.mjs", [activeWorker], "new"),
    {
      kind: "new",
      reason: "explicit_new",
      collisionWarning: {
        run: "active-worker",
        title: activeWorker.title,
        overlappingPaths: ["cloud/worker/home.mjs"],
      },
    },
  );
  assert.deepEqual(
    decide("Add helper to cloud/worker/new-file.mjs", [activeWorker], "new"),
    {
      kind: "new",
      reason: "explicit_new",
      collisionWarning: {
        run: "active-worker",
        title: activeWorker.title,
        overlappingPaths: ["cloud/worker/"],
      },
    },
  );

  // No collision warning for unrelated paths, inactive threads, blocked active threads, or attachment paths.
  assert.deepEqual(
    decide("Fix styling in web/app/button.css", [activeWorker], "new"),
    { kind: "new", reason: "explicit_new" },
  );
  assert.deepEqual(
    decide("Add helper to cloud/worker/new-file.mjs", [idleWorker]),
    { kind: "new", reason: "no_match" },
  );
  assert.deepEqual(
    decide("Add helper to cloud/worker/new-file.mjs", [{ ...activeWorker, routeReady: false }]),
    { kind: "new", reason: "no_match" },
  );
  assert.deepEqual(
    decide("Look at this screenshot.\n\nAttached files:\n- cloud/worker/home.mjs", [activeWorker], "new"),
    { kind: "new", reason: "explicit_new" },
  );

  // Shallow 1-segment dir overlap (src/ alone, score 2 < 4) does not spuriously collide.
  const srcActive = {
    id: "src-active",
    title: "Brain prompt",
    active: true,
    touchedFiles: ["src/brain.ts"],
    updatedAt: now,
  };
  assert.deepEqual(
    decide("Adjust scheduler logic in src/scheduler.ts", [srcActive]),
    { kind: "new", reason: "no_match" },
  );
});

const general = { ...apns, id: "lobby", title: "General" };
const route = (overrides) => decideThreadAsync({
  text: "Do devices need to enroll again?", now, mode: "auto", threads: [apns, queue, general],
  ...overrides,
});
const response = (choice, confidence = 0.92) => Response.json({
  answers: { destination: { type: "choice", choice, confidence } },
});

test("auto continues matching live work and short follow-ups without calling Gemini", async () => {
  const live = { ...apns, active: true, createdAt: now - 8 * 86400_000 };
  const threads = [queue, live, general];
  const options = { threads, apiKey: "test", fetchImpl: () => assert.fail("local decision") };
  assert.deepEqual(await route({ ...options, text: "Check ios/Sources/PushToken.swift too" }), matched);
  assert.deepEqual(await route({ threads, text: "APNs token registration" }), matched);
  assert.deepEqual(await route({ ...options, text: "keep going" }), { ...matched, reason: "active_followup" });
  assert.equal((await route({ ...options, mode: "new", text: "keep going" })).kind, "new");
  assert.equal((await route({ ...options, mode: "general", text: "keep going" })).run, "lobby");
  assert.equal((await route({ threads, text: "Redesign the checkout form" })).run, "lobby");
  assert.equal((await route({ threads: [live, { ...queue, active: true }, general], text: "keep going" })).run, "lobby");
  assert.equal((await route({ threads: [{ ...live, routeReady: false }, general], text: "keep going" })).run, "lobby");
});

test("Gemini can route a paraphrase only to a ready project thread and a retry keeps that exact choice", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-routing-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const request = { text: "Do devices need to enroll again?\n\nAttached files:\n- private.png", mode: "auto", requestId: "4c54250d-6d40-4ca9-af22-aeb00b9d9bc4" };
  const decision = await rememberThreadDecision(dir, request, () => route({
    ...request, apiKey: "test",
    threads: [
      { ...queue, routeReady: false }, { ...queue, id: "child", parentRunId: apns.id },
      { ...queue, id: "old", createdAt: now - 8 * 86400_000 }, { ...apns, active: true }, general,
    ],
    fetchImpl: async (url, init) => {
      assert.equal(url, "https://generativelanguage.googleapis.com/v1beta/decisions");
      assert.equal(init.headers["x-goog-api-key"], "test");
      const body = JSON.parse(init.body);
      assert.equal(body.model, "gemini-decision-2");
      assert.equal(body.questions.destination.type, "choice");
      assert.deepEqual(Object.keys(body.questions.destination.criteria), ["general", "agent_0"]);
      assert.deepEqual(JSON.parse(body.input), {
        topics: [{ key: "agent_0", title: apns.title, active: true, localMatch: false }],
        message: "Do devices need to enroll again?",
      });
      return response("agent_0");
    },
  }));
  assert.deepEqual(decision, { ...matched, reason: "gemini" });
  assert.deepEqual(await rememberThreadDecision(dir, request, () => assert.fail("duplicate classification")), decision);
});

test("General is reused for unrelated or uncertain messages, never silently duplicating a blocked chat", async () => {
  const lobby = { kind: "continue", reason: "general", run: "lobby", title: "General" };
  assert.deepEqual(await route({ mode: "general" }), lobby);
  assert.deepEqual(await route({ apiKey: "test", fetchImpl: () => response("general") }), lobby);
  assert.deepEqual(await route({ apiKey: "test", fetchImpl: () => response("agent_0", 0.3) }), lobby);
  assert.deepEqual(await route({ threads: [] }), { kind: "new", reason: "general", title: "General" });
  await assert.rejects(route({ threads: [{ ...general, routeReady: false }] }), /busy/);
  await assert.rejects(route({ mode: "general", threads: [general, { ...general, id: "other" }] }), /More than one/);
});

test("invalid routes and outages stop before delivery, commands and new threads bypass Gemini", async () => {
  await assert.rejects(route({ text: "Yes!", threads: [{ ...queue, routeReady: false, hasOpenAsk: true }, apns] }), /Needs you/);
  await assert.rejects(route({ apiKey: "test", fetchImpl: () => response("apns") }), /invalid destination/);
  await assert.rejects(route({ apiKey: "test", fetchImpl: () => response("agent_0", 2) }), /invalid destination/);
  await assert.rejects(route({ apiKey: "test", fetchImpl: () => new Response(null, { status: 429 }) }), /could not route/);
  assert.deepEqual(await route({ text: "  $ echo test" }), { kind: "new", reason: "command" });
  assert.deepEqual(await route({ mode: "new" }), { kind: "new", reason: "explicit_new" });
});
