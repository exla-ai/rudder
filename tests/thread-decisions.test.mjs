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

test("decideThreadAsync calls bounded semanticTieBreak only when ambiguous and validates its answer", async () => {
  const tieA = { ...apns, id: "apns-a", title: "APNs token registration A" };
  const tieB = { ...apns, id: "apns-b", title: "APNs token registration B" };

  // Non-ambiguous decisions skip semanticTieBreak completely.
  let tieBreakCalled = false;
  const clear = await decideThreadAsync({
    text: "APNs token registration",
    mode: "auto",
    threads: [apns, queue],
    now,
    semanticTieBreak: async () => {
      tieBreakCalled = true;
      return { run: "queue" };
    },
  });
  assert.equal(tieBreakCalled, false);
  assert.deepEqual(clear, matched);

  // Ambiguous decision invokes semanticTieBreak with bounded candidates and routes cleanly.
  const manyTies = Array.from({ length: 8 }, (_, idx) => ({
    ...apns,
    id: `apns-${idx}`,
    title: `APNs token registration ${idx}`,
  }));
  let receivedCandidates = null;
  const broken = await decideThreadAsync({
    text: "APNs token registration",
    mode: "auto",
    threads: manyTies,
    now,
    semanticTieBreak: async ({ text, candidates }) => {
      assert.equal(text, "APNs token registration");
      receivedCandidates = candidates;
      return { run: "apns-2" };
    },
  });
  assert.equal(receivedCandidates.length, 5);
  assert.deepEqual(broken, {
    kind: "continue",
    reason: "semantic_tiebreak",
    run: "apns-2",
    title: "APNs token registration 2",
  });

  // Accepts plain string candidate ID as well.
  const byString = await decideThreadAsync({
    text: "APNs token registration",
    mode: "auto",
    threads: [tieA, tieB],
    now,
    semanticTieBreak: async () => "apns-b",
  });
  assert.deepEqual(byString, {
    kind: "continue",
    reason: "semantic_tiebreak",
    run: "apns-b",
    title: tieB.title,
  });

  // Rejects unknown/hallucinated candidate IDs and falls back to ambiguous.
  const hallucinated = await decideThreadAsync({
    text: "APNs token registration",
    mode: "auto",
    threads: [tieA, tieB],
    now,
    semanticTieBreak: async () => ({ run: "does-not-exist" }),
  });
  assert.deepEqual(hallucinated, { kind: "new", reason: "ambiguous" });

  // Respects routeReady: false on a candidate selected by tie-break.
  const blockedPick = await decideThreadAsync({
    text: "APNs token registration",
    mode: "auto",
    threads: [{ ...tieA, routeReady: false }, tieB],
    now,
    semanticTieBreak: async () => ({ run: "apns-a" }),
  });
  assert.deepEqual(blockedPick, { kind: "new", reason: "blocked" });

  // Recovers gracefully when semanticTieBreak throws or times out.
  const onThrow = await decideThreadAsync({
    text: "APNs token registration",
    mode: "auto",
    threads: [tieA, tieB],
    now,
    semanticTieBreak: async () => { throw new Error("model offline"); },
  });
  assert.deepEqual(onThrow, { kind: "new", reason: "ambiguous" });

  const onTimeout = await decideThreadAsync({
    text: "APNs token registration",
    mode: "auto",
    threads: [tieA, tieB],
    now,
    tieBreakTimeoutMs: 20,
    semanticTieBreak: () => new Promise(() => {}),
  });
  assert.deepEqual(onTimeout, { kind: "new", reason: "ambiguous" });
});
