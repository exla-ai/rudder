import assert from "node:assert/strict";
import test from "node:test";
import { runButton } from "../cloud/app/flow-run.js";

// GitHub #46: Run flow on an empty canvas reached the home, which refused it
// with "Add at least one agent to the canvas first.", and the error toast was
// filed as a bug.
test("Run flow is off until the canvas has an agent", () => {
  const empty = runButton({ loaded: true, active: false, agents: 0, busy: false });
  assert.equal(empty.label, "Run flow");
  assert.equal(empty.disabled, true);
  assert.equal(empty.title, "Add an agent to the canvas first");

  assert.equal(runButton({ loaded: true, active: false, agents: 1, busy: false }).disabled, false);
});

// Run saves the canvas first: before the load that is an empty canvas over the user's flow.
test("Run flow is off until the saved canvas loads", () => {
  const loading = runButton({ loaded: false, active: false, agents: 0, busy: false });
  assert.equal(loading.disabled, true);
  assert.equal(loading.title, "");
});

test("Stop works while a run is active, even with no agents left", () => {
  const stop = runButton({ loaded: true, active: true, agents: 0, busy: false });
  assert.deepEqual(stop, { label: "Stop", accent: false, disabled: false, title: "" });
  assert.equal(runButton({ loaded: true, active: true, agents: 2, busy: true }).disabled, true);
});
