import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { redactTaskSummarySecrets } from "../dist/task-summary.js";
import { decideThreadAsync, rememberThreadDecision } from "../cloud/worker/thread-decisions.mjs";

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
const matched = { kind: "continue", reason: "matched", run: "apns", title: apns.title };

const general = { ...apns, id: "lobby", title: "General" };
const route = (overrides) => decideThreadAsync({
  text: "Do devices need to enroll again?", now, mode: "auto", redact: redactTaskSummarySecrets, threads: [apns, queue, general],
  ...overrides,
});
const response = (choice, confidence = 0.92) => Response.json({
  answers: { destination: { type: "choice", choice, confidence } },
});

test("local routing follows a unique active title, never reply-only overlap, stale, ambiguous or blocked chats", async () => {
  const live = { ...apns, active: true,
    get lastMessage() { assert.fail("read a transcript"); },
    get lastMessageAt() { assert.fail("read a transcript"); },
    get ledger() { assert.fail("read ledger without an actual path"); },
  };
  const threads = [live, queue, general];
  const text = "What about APNs token registration after reinstall?";
  assert.deepEqual(await route({ text, threads }), matched);
  for (const message of ["Keep working on it", "Can you check PushToken.swift?", "Can you explain the reconnect retry?",
    "Check this problem.\n\nAttached files:\n- ios/Sources/PushToken.swift"]) {
    assert.equal((await route({ text: message, threads })).run, "lobby");
  }
  for (const other of [
    [{ ...apns, createdAt: now - 8 * 86400_000 }],
    [{ ...apns, routeReady: false, active: true }], [live, { ...apns, id: "other", active: true }],
  ]) assert.equal((await route({ text, threads: [...other, general] })).run, "lobby");
});

test("auto sends semantic conflicts to Gemini without exposing transcripts, credentials, or ledger text", async () => {
  const thread = { ...apns, active: true, title: "APNs token registration person@example.org",
    ledger: { goal: "private notes", touchedFiles: ["cloud/worker/delivery-queue.mjs"] } };
  const text = "Leave APNs token registration alone. Focus on cloud/worker/new.mjs.\nAPI_KEY = private value\nBearer token-value\nhttps://example.org/private\n" + " ".repeat(4000) + "private suffix";
  let classified;
  const result = await route({
    text, apiKey: "test", threads: [thread, queue, general],
    fetchImpl: async (_, init) => {
      classified = JSON.parse(JSON.parse(init.body).input);
      return response("agent_1");
    },
  });
  assert.equal(result.run, queue.id);
  assert.equal(result.reason, "gemini");
  assert.equal(classified.topics[0].localMatch, true);
  assert.equal(classified.topics[0].title, "APNs token registration [redacted]");
  assert.doesNotMatch(JSON.stringify(classified), /private|example\.org|token-value|delivery-queue|reconnect/);
});

test("exact active file owners bypass Gemini and explicit new threads warn on overlapping paths", async () => {
  const activeWorker = {
    id: "active-worker", title: "Worker queue overhaul", active: true, routeReady: true,
    touchedFiles: ["cloud/worker/home.mjs", "src/brain.ts"],
    ledger: { touchedFiles: ["cloud/worker/delivery-queue.mjs"] },
  };
  const idle = { ...activeWorker, active: false, id: "idle", updatedAt: now };
  const options = { threads: [activeWorker, idle, general], apiKey: "test", fetchImpl: () => assert.fail("local decision") };
  for (const file of ["cloud/worker/home.mjs", "cloud/worker/delivery-queue.mjs"]) {
    const text = "Patch " + file;
    assert.equal((await route({ ...options, text })).run, "active-worker");
    assert.deepEqual((await route({ ...options, mode: "new", text })).collisionWarning,
      { run: "active-worker", title: activeWorker.title, overlappingPaths: [file] });
  }
  for (const path of ["cloud/worker/metrics.mjs", "cloud/worker/", "cloud/worker"]) {
    assert.deepEqual((await route({ ...options, mode: "new", text: "Audit " + path })).collisionWarning,
      { run: "active-worker", title: activeWorker.title, overlappingPaths: ["cloud/worker/"] });
  }
  for (const text of ["Edit web/app/button.css", "Adjust src/scheduler.ts", "Look.\n\nAttached files:\n- cloud/worker/home.mjs"]) {
    assert.deepEqual(await route({ ...options, mode: "new", text }), { kind: "new", reason: "explicit_new" });
  }
  assert.deepEqual(await decideThreadAsync({ mode: "new", text: "No paths", get threads() { assert.fail("read roster"); } }), { kind: "new", reason: "explicit_new" });
  for (const thread of [idle, { ...activeWorker, routeReady: false }]) {
    const result = await route({ mode: "new", text: "Patch cloud/worker/home.mjs", threads: [thread] });
    assert.equal(result.collisionWarning, undefined);
  }
});

test("auto never reassigns an approval to a different conversation", async () => {
  const active = { ...apns, active: true };
  const asks = { ...queue, routeReady: false, hasOpenAsk: true };
  const options = { apiKey: "test", fetchImpl: () => assert.fail("sent an approval to Gemini") };
  for (const text of ["ok fix the login form", "no one can log in", "yes the error still happens", "a new feature"]) {
    const routed = await route({ text, threads: [active, asks, general], apiKey: "test", fetchImpl: () => response("agent_0") });
    assert.equal(routed.reason, "gemini");
  }
  for (const text of ["yes", "yes, ship it", "deploy it", "option 2", "the first one", "go ahead", "approved"]) {
    await assert.rejects(route({ ...options, text, threads: [active, asks, general] }), /Needs you/);
    await assert.rejects(route({ ...options, text, threads: [active, general] }), /Choose the thread/);
    assert.equal((await route({ ...options, text, mode: "general", threads: [active, asks, general] })).run, "lobby");
  }
});

test("auto continues matching live work and short follow-ups without calling Gemini", async () => {
  const live = { ...apns, active: true, createdAt: now - 8 * 86400_000 };
  const threads = [queue, live, general];
  const options = { threads, apiKey: "test", fetchImpl: () => assert.fail("local decision") };
  assert.deepEqual(await route({ ...options, text: "Check ios/Sources/PushToken.swift too" }), matched);
  assert.deepEqual(await route({ ...options, text: "APNs token registration" }), matched);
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
  await assert.rejects(() => rememberThreadDecision(dir, { ...request, mode: "new" }, () => {}), { code: "bad_request" });
  const record = fs.readFileSync(path.join(dir, ".rudder", "thread-decisions", `${request.requestId}.json`), "utf8");
  assert.equal(record.includes("Do devices need to enroll again?"), false);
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
