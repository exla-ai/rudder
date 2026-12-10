import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { decideThread, rememberThreadDecision } from "../cloud/worker/thread-decisions.mjs";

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

test("retries keep the same decision across changed context and do not save the message", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-thread-decisions-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const request = {
    requestId: "4c54250d-6d40-4ca9-af22-aeb00b9d9bc4",
    text: "Keep testing APNs token registration after reinstall",
    mode: "auto",
  };
  assert.deepEqual(rememberThreadDecision(dir, request, () => decide(request.text, [apns])), matched);
  assert.deepEqual(rememberThreadDecision(dir, request, () => assert.fail("retry recomputed its destination")), matched);
  assert.throws(() => rememberThreadDecision(dir, { ...request, mode: "new" }, () => {}), { code: "bad_request" });
  const record = fs.readFileSync(path.join(dir, ".rudder", "thread-decisions", `${request.requestId}.json`), "utf8");
  assert.equal(record.includes(request.text), false);
});
