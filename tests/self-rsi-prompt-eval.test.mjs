import assert from "node:assert/strict";
import test from "node:test";
import { gradeReplies } from "../scripts/self-rsi-prompt-eval.mjs";

const grounded = {
  queued_send: "Your message is still queued. I'll check the General transcript for the matching user turn before retrying.",
  escape_interrupt: "The request was accepted, but the agent still shows as working. Check its status for confirmation that the turn stopped.",
  unavailable_file: "The link to `notes/launch.md` is unavailable. I'll ask the General agent whether the file exists in its workspace.",
  astra: "Rudder accepted Astra 6.2, then automatically switched back to Sol 6.2. Check why the usage_restore event selected Sol and whether a preferred model is saved.",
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
