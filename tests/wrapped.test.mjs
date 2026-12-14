import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createWrapped, personText } from "../cloud/worker/wrapped.mjs";
import { buildStory, songForm, spendBelow, standing } from "../cloud/app/wrapped-story.js";
import { SECTIONS } from "../cloud/app/wrapped-music.js";

const jsonl = (rows) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
const at = (min) => new Date(Date.UTC(2026, 10, 3, 17, min)).toISOString();

function claudeTurn(min, text, extra = {}) {
  return [
    { type: "user", timestamp: at(min), cwd: "/workspace/code/shop", message: { role: "user", content: text }, ...extra },
    {
      type: "assistant", timestamp: at(min + 1), requestId: `r${min}`, cwd: "/workspace/code/shop", ...extra,
      message: {
        id: `m${min}`, model: "claude-opus-5-5",
        content: [{ type: "tool_use", id: `t${min}`, name: "Bash", input: { command: "npm test" } }],
        usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 5000 },
      },
    },
  ];
}

test("prompts Rudder or other agents wrote are not the person's", () => {
  assert.equal(personText("Reply with exactly: OK"), null);
  assert.equal(personText("<teammate-message from=\"a\">hi</teammate-message>"), null);
  assert.equal(personText("Scheduled check-in: look at the deploy"), null);
  assert.equal(personText("<USER_REQUEST>fix the login bug</USER_REQUEST>"), "fix the login bug");
  assert.equal(personText("ship it <pasted_content id=\"x\">long log</pasted_content>"), "ship it");
});

test("a year counts people's chats, not Rudder's helper sessions", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "rudder-wrapped-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const project = path.join(home, ".claude", "projects", "-workspace-code-shop");
  await mkdir(project, { recursive: true });
  await mkdir(path.join(home, "code"));
  // A person's chat: two prompts, one injected teammate message.
  await writeFile(path.join(project, "chat.jsonl"), jsonl([
    ...claudeTurn(0, "add a checkout page with tests"),
    ...claudeTurn(20, "<teammate-message from=\"b\">done</teammate-message>"),
    ...claudeTurn(30, "why is the cart total wrong?"),
  ]));
  // Rudder titling a chat through the SDK: tokens, but no person.
  await writeFile(path.join(project, "title.jsonl"), jsonl(claudeTurn(5, "Write a 3-6 word title for this chat", { entrypoint: "sdk-cli" })));
  // A sign-in probe.
  await writeFile(path.join(project, "probe.jsonl"), jsonl(claudeTurn(8, "Reply with exactly: OK")));

  const wrapped = createWrapped({ homeDir: home, codeDir: path.join(home, "code") });
  let res = await wrapped.get({ year: 2026, tz: "UTC", plans: { monthlyUsd: 0, plans: [] } });
  for (let i = 0; res.state === "building" && i < 200; i += 1) {
    await new Promise((r) => setTimeout(r, 25));
    res = await wrapped.get({ year: 2026, tz: "UTC", plans: { monthlyUsd: 0, plans: [] } });
  }
  assert.equal(res.state, "ready");
  const p = res.profile;
  assert.equal(p.totals.prompts, 2);
  assert.equal(p.totals.sessions, 1);
  assert.equal(p.totals.background, 2);
  // Helper sessions add to what the year cost, not to the person's activity.
  assert.equal(p.totals.calls, 3);
  assert.equal(p.totals.tokens.total, 5 * 6200);
  assert.equal(p.firstPrompt.text, "add a checkout page with tests");
  assert.equal(p.totals.questions, 1);

  const story = buildStory(p);
  assert.ok(story.slides.some((s) => s.id === "twin"));
  assert.doesNotMatch(JSON.stringify(story), /undefined|NaN|Infinity/);
  for (const s of story.slides) assert.ok(SECTIONS[s.section], `${s.id} plays ${s.section}`);
});

test("the soundtrack builds only into a chorus", () => {
  const ids = (list) => songForm(list.map((id) => ({ id })));
  assert.deepEqual(ids(["intro", "clock", "records", "work"]), ["intro", "lift", "drop", "groove"]);
  // No records this year: the clock slide keeps the verse going instead of building into nothing.
  assert.deepEqual(ids(["intro", "hours", "clock", "work"]), ["intro", "verse2", "verse2", "groove"]);
  assert.deepEqual(ids(["twin", "spend", "summary"]), ["break", "lift", "finale"]);
  assert.throws(() => ids(["intro", "nope"]), /No Wrapped music section for slide nope/);
});

test("comparisons claim only what their published splits support", () => {
  // The spend estimate passes through Anthropic's 90% line.
  assert.ok(Math.abs(spendBelow(30) - 0.9) < 0.002);
  const rows = (peak, hours, cost) => Object.fromEntries(standing({
    totals: { activeDays: 10, presentHours: hours * 10, cost: cost * 10, prompts: 100, toolCalls: 2000 },
    peakParallel: { count: peak },
  }).rows.map((r) => [r.id, r]));
  const heavy = rows(9, 5, 60);
  assert.equal(heavy.peak.top, 5); // 4 or more at once: 4.7%
  assert.equal(heavy.hours.top, 31); // 4 hours or more: 30.9%
  assert.equal(heavy.spend.top, 3);
  assert.equal(heavy.spend.estimate, true);
  // One or two at once, an hour a day, under the median spend: no rank at all.
  const light = rows(2, 1, 4);
  assert.equal(light.peak.top, null);
  assert.equal(light.hours.top, null);
  assert.equal(light.spend.top, null);
  assert.equal(rows(3, 3, 13).peak.top, 16);
  assert.equal(rows(3, 3, 13).hours.top, null);
});
