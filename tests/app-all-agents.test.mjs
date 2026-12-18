import assert from "node:assert/strict";
import test from "node:test";
import { classifyFleet } from "../cloud/app/all-agents-state.js";
import { answeredAsks } from "../cloud/app/agent-status.js";

function fleet(...agents) {
  const updatedAt = Date.now();
  return classifyFleet({ projects: [{ workspaceId: "demo", agents: agents.map((a) => ({ updatedAt, ...a })) }] });
}

test("Mission Control separates replies, approvals and change actions from completed chats", () => {
  const { needs, review, finished, totalActive } = fleet(
    { id: "draft", status: "done", needsYou: false },
    { id: "new", status: "done", phase: "idle", needsYou: false },
    { id: "conflict", status: "review", needsYou: true, reason: "conflict" },
    { id: "delivery", status: "review", needsYou: true, reason: "delivery" },
    { id: "changes", status: "review", needsYou: false, reason: "review" },
    { id: "merge", status: "review", needsYou: false, reason: "merge" },
    { id: "approve", status: "review", asks: [{ id: "permission", kind: "permission" }], needsYou: true, reason: "permission" },
    { id: "input", status: "waiting", needsYou: true, reason: "input" },
    { id: "pr", status: "review", needsYou: false, pr: { state: "open" } },
  );
  assert.deepEqual(needs.map(({ run }) => run), ["approve", "input", "conflict", "delivery"]);
  assert.deepEqual(needs.filter(({ reason }) => reason.changes).map(({ run }) => run), ["conflict"]);
  assert.deepEqual(review.map(({ status }) => status.label), ["Review changes", "Ready to merge"]);
  assert.ok(review.every(({ reason }) => reason.changes));
  assert.deepEqual(finished.map(({ status }) => status.label), ["Finished", "PR open"]);
  assert.equal(totalActive, needs.length);
});

test("automatic steps stay in progress while a blocked delivery needs attention", () => {
  const { needs, working, finished } = fleet(
    { id: "auto", status: "done", phase: "auto-merging", needsYou: false },
    { id: "shell", status: "working", background: { shells: 1 }, needsYou: false },
    { id: "publish", status: "failed", needsYou: true, reason: "delivery-blocked" },
    { id: "local", status: "merged", phase: "merged-locally", needsYou: false },
    { id: "verified", status: "done", phase: "deployed", needsYou: false },
  );
  assert.deepEqual(needs.map(({ reason }) => reason.label), ["Delivery blocked"]);
  assert.deepEqual(working.map(({ run }) => run), ["auto", "shell"]);
  assert.deepEqual(finished.map(({ status }) => status.label), ["Merged locally", "Deployed"]);
});

test("a prompt answered in chat immediately leaves the triage queue", (t) => {
  const question = { id: "ask", kind: "question" };
  const agent = { id: "reply", status: "waiting", asks: [question], needsYou: true, reason: "question" };
  assert.equal(fleet(agent).needs.length, 1);
  answeredAsks.add(question.id);
  t.after(() => answeredAsks.delete(question.id));
  assert.equal(fleet(agent).needs.length, 0);
});
