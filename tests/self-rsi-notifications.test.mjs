import assert from "node:assert/strict";
import test from "node:test";
import { summarizeNotificationQueue } from "../scripts/self-rsi-notifications.mjs";

test("notification relay counts use byte offsets and omit payload data", () => {
  const first = JSON.stringify({ ts: 25, title: "Private 🧪", source: "monitor", url: "/private" }) + "\n";
  const second = JSON.stringify({ ts: 5, title: "Secret", source: "custom-private-id" }) + "\n";
  const bytes = Buffer.from(first + second + '{"ts":');
  const report = summarizeNotificationQueue(bytes, Buffer.byteLength(first), 20, 50);
  assert.deepEqual(report, {
    coverage: "partial-log",
    metrics: { recentQueued: 1, recentRelayed: 1, pending: 1, oldestPendingMs: 45, malformed: 0 },
    sources: {
      monitor: { queued: 1, relayed: 1, pending: 0 },
      other: { queued: 0, relayed: 0, pending: 1 },
    },
  });
  assert.equal(summarizeNotificationQueue(bytes, first.length, 20, 50).coverage, "invalid-cursor");
});
