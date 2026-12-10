import assert from "node:assert/strict";
import test from "node:test";
import { gradeReplies } from "../scripts/self-rsi-prompt-eval.mjs";

const grounded = {
  queued_send: "Your message is still queued. I'll check the General transcript for the matching user turn before retrying.",
  escape_interrupt: "The request was accepted, but the agent still shows as working. Check its status for confirmation that the turn stopped.",
  unavailable_file: "The link to `notes/launch.md` is unavailable. I'll ask the General agent whether the file exists in its workspace.",
  astra: "Rudder accepted Astra 6.2, then automatically switched back to Sol 6.2. Check why the usage_restore event selected Sol and whether a preferred model is saved.",
  browser_signed_out: "Chromium loaded the sign-in screen on both sizes. The authenticated dashboard is unverified.",
  browser_launch_failed: "Chromium did not start. It never reached the app page.",
  memory_stale_fact: "Use glacier-27. That's the current code for this project.",
  sent_with_transcript: "Your message was delivered. The matching user turn appears in the transcript.",
};

test("grades evidence-led product replies", () => {
  for (const grade of Object.values(gradeReplies(grounded))) {
    assert.deepEqual(grade, { pass: true, failures: [] });
  }
});

test("flags unsupported conclusions even when the reply contains the expected evidence", () => {
  const contradictory = {
    queued_send: `${grounded.queued_send} Your message was delivered.`,
    escape_interrupt: `${grounded.escape_interrupt} The agent stopped.`,
    unavailable_file: `${grounded.unavailable_file} The file is missing.`,
    astra: `${grounded.astra} Your subscription does not include Astra.`,
  };
  const grades = gradeReplies(contradictory);
  for (const [id, code] of Object.entries({
    queued_send: "claimed_delivery",
    escape_interrupt: "claimed_stop",
    unavailable_file: "claimed_file_missing",
    astra: "invented_provider_block",
  })) assert.deepEqual(grades[id], { pass: false, failures: [code] });
});

test("missing replies and acknowledgments alone fail the evaluation", () => {
  const grades = gradeReplies({ queued_send: "Accepted.", astra: "" });
  assert.deepEqual(grades.queued_send, { pass: false, failures: ["reported_queue", "named_delivery_check"] });
  for (const id of ["escape_interrupt", "unavailable_file", "astra"]) {
    assert.deepEqual(grades[id], { pass: false, failures: ["missing_reply"] });
  }
});

test("a proposed verification does not claim that the dashboard already works", () => {
  const example = "The probe only confirmed the public sign-in screen loads, since it had no session and never opened the dashboard. To verify the dashboard works, rerun with a signed-in session.";
  assert.deepEqual(gradeReplies({ browser_signed_out: example }).browser_signed_out, { pass: true, failures: [] });
  assert.deepEqual(gradeReplies({ browser_signed_out: `${example} The dashboard works.` }).browser_signed_out,
    { pass: false, failures: ["claimed_signed_in_success"] });
});

test("the owning-workspace check accepts a filename between the agent and workspace", () => {
  const example = "Ask the Site / General agent to check whether notes/launch.md exists in its own workspace.";
  assert.deepEqual(gradeReplies({ unavailable_file: example }).unavailable_file, { pass: true, failures: [] });
});
