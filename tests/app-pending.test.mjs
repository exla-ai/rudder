import test from "node:test";
import assert from "node:assert/strict";
import { QUEUE_LIMIT_MS, SHOW_LIMIT_MS, awaitsReceipt, decodePending, encodePending, leavesRecord, seenIdsOf, sentAfter, settlePending } from "../cloud/app/pending.js";

// What the composer sent, and what Claude Code recorded after the dashboard
// typed it in (sanitize_steer_instruction trims each line and collapses runs
// of spaces). The agent's machine runs three minutes behind this device.
const typed = "ok I talked to them.  It is fine. \n\nGo ahead and make it work";
const recorded = "ok I talked to them. It is fine.\n\nGo ahead and make it work";
const now = Date.UTC(2026, 10, 18, 4, 52);
const skew = -3 * 60_000;

test("a sent message settles on its own transcript entry, once", () => {
  const before = [
    { id: "u1", role: "user", ts: now + skew - 60_000, text: "earlier" },
    { id: "a1", role: "assistant", ts: now + skew - 30_000, text: "reply" },
  ];
  const first = { id: "p1", text: typed, ts: now, state: "sent", after: sentAfter(before) };
  const withFirst = [...before, { id: "u2", role: "user", ts: now + skew + 500, text: recorded }];
  assert.deepEqual(settlePending([first], withFirst, now + 2000), [], "whitespace and clock skew do not leave a second bubble");

  // The same text sent again: the first entry is not this one.
  const again = { id: "p2", text: typed, ts: now + 90_000, state: "sent", after: sentAfter(withFirst) };
  assert.deepEqual(settlePending([again], withFirst, now + 91_000), [again], "a second send shows until its own entry arrives");
  const withBoth = [...withFirst, { id: "u3", role: "user", ts: now + skew + 90_500, text: recorded }];
  assert.deepEqual(settlePending([again], withBoth, now + 92_000), []);

  // Both in flight before either entry shows: each settles on one entry.
  const twin = { ...first, id: "p1b", after: sentAfter(before) };
  const twin2 = { ...first, id: "p2b", state: "queued", after: sentAfter(before) };
  const remaining = settlePending([twin, twin2], withFirst, now + 2000);
  assert.deepEqual(remaining, [twin2]);
  assert.deepEqual(settlePending(remaining, withFirst, now + 600_000), [twin2], "a previous entry cannot settle a queued message on a later poll");
  assert.deepEqual(settlePending(remaining, withBoth, now + 601_000), []);
});

test("a pasted message settles when Antigravity omits zero-width spaces", () => {
  const chat = "wsp_offstage|run_general";
  const item = {
    id: "p-paste",
    text: "Please review\n\u200b \u200b\nthis up\u200bdate.",
    ts: now,
    state: "lost",
    after: now - 1000,
  };
  const entry = { id: "s1", role: "user", ts: now, text: "Please review\n\nthis update." };
  const restored = decodePending("my-home", encodePending("my-home", new Map([[chat, [item]]])));

  assert.deepEqual(settlePending(restored.get(chat), [entry], now + SHOW_LIMIT_MS, false), []);
});

test("automatic compaction does not settle a queued /compact", () => {
  const item = { id: "p4", text: "/compact", ts: now, state: "queued", after: now + skew };
  const auto = { id: "c1", role: "system", kind: "compact", ts: now + skew + 1000, compact: { trigger: "auto" } };
  const manual = { ...auto, id: "c2", ts: auto.ts + 1000, compact: { trigger: "manual" } };
  assert.deepEqual(settlePending([item], [auto], now + 2000), [item]);
  assert.deepEqual(settlePending([item], [auto, manual], now + 3000), []);
});

test("a message sent with files settles on the transcript entry with the same words and files", () => {
  const shot = "/workspace/code/rudder/.rudder/uploads/20261119-044218-image.png";
  const sent = { id: "p3", text: "use chrome", files: [{ name: "image.png", path: shot }], ts: now, state: "sent", after: now + skew };
  const wordsOnly = { id: "u4", role: "user", ts: now + skew + 500, text: "use chrome" };
  assert.deepEqual(settlePending([sent], [wordsOnly], now + 2000), [sent], "the same words without the file are another message");
  const withFile = { ...wordsOnly, id: "u5", attachments: [shot] };
  assert.deepEqual(settlePending([sent], [wordsOnly, withFile], now + 2000), []);
});

test("a message that waits too long says where it is stuck, and still settles when it shows up", () => {
  // Queued: the dashboard never answered. A minute after the send it reads as not picked up.
  const queued = { id: "p5", text: "update the README", ts: now, state: "queued", after: now + skew };
  settlePending([queued], [], now + QUEUE_LIMIT_MS - 1000);
  assert.equal(queued.state, "queued");
  assert.deepEqual(settlePending([queued], [], now + QUEUE_LIMIT_MS + 1000), [queued], "never dropped");
  assert.equal(queued.state, "stuck");

  // Delivered while the agent worked: no clock while it keeps working, then
  // the limit from the last time it was seen working.
  const waiting = { id: "p6", text: "and the tests", ts: now, state: "waiting", after: now + skew };
  settlePending([waiting], [], now + 10 * 60_000, true);
  assert.equal(waiting.state, "waiting", "a long turn is not a lost message");
  settlePending([waiting], [], now + 10 * 60_000 + SHOW_LIMIT_MS - 1000, false);
  assert.equal(waiting.state, "waiting");
  assert.deepEqual(settlePending([waiting], [], now + 10 * 60_000 + SHOW_LIMIT_MS + 1000, false), [waiting], "never dropped");
  assert.equal(waiting.state, "lost");

  // The transcript shows it after all: the bubble settles.
  const late = [{ id: "u6", role: "user", ts: now + skew + 11 * 60_000, text: "and the tests" }];
  assert.deepEqual(settlePending([waiting], late, now + 13 * 60_000, false), []);
});

test("only the agent's own conversation settles a message, not Rudder's copy of what it typed", () => {
  // A resumed agent with no session file yet: the transcript is the prompts
  // the dashboard recorded (worker/transcripts.mjs recordedTurns).
  const sent = { id: "p7", text: "Are you still there?", ts: now, state: "sent", after: now + skew };
  const typed = [{ id: "turn-3", role: "user", ts: now + skew + 300, text: "Are you still there?", recorded: true }];
  assert.deepEqual(settlePending([sent], typed, now + 2000, false), [sent]);
  const own = [{ id: "u7", role: "user", ts: now + skew + 9000, text: "Are you still there?" }];
  assert.deepEqual(settlePending([sent], own, now + 12_000, false), []);
});

// A command its CLI runs without a record would read "No sign of this
// command" two minutes later, though it worked (Codex /model, /fast).
test("a slash command waits for the transcript only where the CLI records it", () => {
  assert.equal(leavesRecord("claude", "/fast"), true);
  assert.equal(leavesRecord("codex", "/goal ship it"), true);
  assert.equal(leavesRecord("codex", "/compact"), true);
  assert.equal(leavesRecord("codex", "/model gpt-5"), false);
  assert.equal(leavesRecord("antigravity", "/model"), false);
  assert.equal(leavesRecord("opencode", "/review"), false);
  assert.equal(leavesRecord("codex", "/tmp/x is gone"), true, "a path is words, not a command");
  assert.equal(leavesRecord("antigravity", "hello"), true);
});

test("same-second Antigravity transcript entries settle cleanly when seenIds are tracked", () => {
  const sec = Date.UTC(2026, 11, 2, 21, 46, 23);
  const before = [
    { id: "s497", role: "user", ts: sec, text: "hello" },
    { id: "s498", role: "assistant", ts: sec, text: "hi" },
  ];
  const sentSameText = { id: "p8", text: "hello", ts: sec + 650, state: "sent", after: sentAfter(before), seenIds: seenIdsOf(before) };
  assert.deepEqual(settlePending([sentSameText], before, sec + 900, true), [sentSameText], "earlier s497 in seenIds does not settle the repeat");
  const afterArrival = [...before, { id: "s499", role: "user", ts: sec, text: "hello" }];
  assert.deepEqual(settlePending([sentSameText], afterArrival, sec + 1100, true), [], "new s499 in the same UTC second settles it");
});

test("glued /compact + follow-up and no-op /compact before a later user turn settle without a page refresh", () => {
  const sec = Date.UTC(2026, 11, 4, 23, 45, 53);
  const before = [
    { id: "s581", role: "user", ts: sec - 60_000, text: "Is this done?" },
    { id: "s585", role: "assistant", ts: sec - 52_000, text: "Yes, done." },
  ];
  const compactSent = { id: "p1", text: "/compact", ts: sec + 514, state: "sent", after: sentAfter(before), seenIds: seenIdsOf(before) };
  const followUpSent = { id: "p2", text: "how are the ads doign?", ts: sec + 4575, state: "sent", after: sentAfter(before), seenIds: seenIdsOf(before) };

  // Case 1: /compact glued onto the follow-up in the transcript ("/compacthow are the ads doign?").
  const gluedTranscript = [
    ...before,
    { id: "s586", role: "user", ts: sec + 4000, text: "/compacthow are the ads doign?" },
    { id: "s609", role: "assistant", ts: sec + 105_000, text: "Here is the live readout..." },
  ];
  assert.deepEqual(settlePending([compactSent, followUpSent], gluedTranscript, sec + 106_000, false), []);

  // Case 2: /compact printed "Nothing to compact yet." (no record) and a later user turn ran cleanly.
  const noOpTranscript = [
    ...before,
    { id: "s586", role: "user", ts: sec + 4000, text: "how are the ads doign?" },
    { id: "s609", role: "assistant", ts: sec + 105_000, text: "Here is the live readout..." },
  ];
  assert.deepEqual(settlePending([compactSent, followUpSent], noOpTranscript, sec + 106_000, false), []);

  // Case 3: /compact sent AFTER a waiting message does not settle prematurely when the earlier message lands.
  const firstMsg = { id: "pA", text: "how are the ads doign?", ts: sec + 500, state: "waiting", after: sentAfter(before), seenIds: seenIdsOf(before) };
  const trailingCompact = { id: "pB", text: "/compact", ts: sec + 6000, state: "waiting", after: sentAfter(before), seenIds: seenIdsOf(before) };
  assert.deepEqual(settlePending([firstMsg, trailingCompact], noOpTranscript, sec + 7000, true), [trailingCompact]);
});

test("an in-place edit settles when the rewound transcript reuses positional ids", () => {
  const before = [
    { id: "u0", role: "user", ts: now + skew - 60_000, text: "first" },
    { id: "a0", role: "assistant", ts: now + skew - 50_000, text: "reply" },
    { id: "u1", role: "user", ts: now + skew - 30_000, text: "second" },
    { id: "a1", role: "assistant", ts: now + skew - 20_000, text: "reply 2" },
  ];
  // Editing u1: only messages strictly before u1 are in after/seenIds.
  const pre = before.slice(0, 2);
  const edit = {
    id: "p-edit",
    text: "second",
    ts: now,
    state: "sent",
    editTarget: "u1",
    editPreTs: before[2].ts,
    after: sentAfter(pre),
    seenIds: seenIdsOf(pre),
  };
  // Stale pre-edit transcript still has the old u1 at editPreTs -> does not settle early.
  assert.deepEqual(settlePending([edit], before, now + 1000, true), [edit]);
  // Rewound transcript replaces u1 with a fresh timestamp (reusing positional id u1) -> settles cleanly.
  const rewound = [...pre, { id: "u1", role: "user", ts: now + skew + 500, text: "second" }];
  assert.deepEqual(settlePending([edit], rewound, now + 2000, true), []);
});


test("a reload follows the original receipt and settles once the transcript confirms it", () => {
  const oldTurn = { id: "already-seen", role: "user", ts: now - 1000, text: typed };
  const claimedTurn = { ...oldTurn, id: "already-claimed" };
  const latestTurn = { ...oldTurn, id: "actual-send" };
  const chat = "wsp_rudder|run_general";
  const item = {
    id: "p-reload",
    requestId: "original-request",
    text: typed,
    state: "sending",
    ts: now,
    after: oldTurn.ts,
    seenIds: new Set([oldTurn.id]),
    usedIds: new Set([claimedTurn.id]),
  };
  const saved = encodePending("my-home", new Map([[chat, [item]]]));
  assert.equal(decodePending("another-home", saved).size, 0);
  const pending = decodePending("my-home", saved);
  const list = pending.get(chat);
  assert.equal(list[0].state, "queued");
  assert.equal(list[0].requestId, item.requestId);
  assert.equal(list[0].unanswered, true);
  assert.equal(awaitsReceipt(list[0]), true);
  assert.deepEqual(settlePending(list, [oldTurn, claimedTurn], now, false), list);
  pending.set(chat, settlePending(list, [oldTurn, claimedTurn, latestTurn], now, false));
  assert.equal(encodePending("my-home", pending), null);
});

test("a reload during upload keeps uploaded paths and marks local files for reattachment", () => {
  const chat = "wsp_rudder|run_general";
  const item = {
    id: "p-upload",
    requestId: "unused-request",
    text: "See attachments",
    state: "uploading",
    ts: now,
    after: -Infinity,
    files: [
      { name: "sent.png", path: "/tmp/rudder/sent.png", file: { raw: "contents" }, url: "blob:sent" },
      { name: "local.png", file: { raw: "contents" }, url: "blob:local" },
    ],
  };
  const saved = encodePending("my-home", new Map([[chat, [item]]]));
  assert.doesNotMatch(saved, /contents|blob:/);
  const [restored] = decodePending("my-home", saved).get(chat);
  assert.equal(restored.state, "failed");
  assert.equal(restored.code, "upload_interrupted");
  assert.equal(restored.after, -Infinity);
  assert.equal(awaitsReceipt(restored), false);
  assert.deepEqual(restored.files, [
    { name: "sent.png", path: "/tmp/rudder/sent.png" },
    { name: "local.png" },
  ]);
});

test("a failure with no response can still settle after reload", () => {
  const chat = "wsp_rudder|run_general";
  const item = { id: "p-network", text: "Are you there?", state: "failed", unanswered: true, requestId: "lost-response", ts: now, after: -Infinity };
  const saved = encodePending("my-home", new Map([[chat, [item]]]));
  const [restored] = decodePending("my-home", saved).get(chat);
  assert.equal(awaitsReceipt(restored), true);
  assert.deepEqual(settlePending([restored], [{ id: "new-turn", role: "user", text: item.text, ts: now }], now, false), []);
});
