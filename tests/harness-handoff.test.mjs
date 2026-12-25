import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { handoffPrompt, handoffRefusal, handoffShown, workChanges } from "../cloud/worker/handoff.mjs";
import { rudderJjPath } from "../cloud/worker/jj-bin.mjs";
import { recentConversation } from "../cloud/worker/transcripts.mjs";

const cwd = "/work/repo";
const say = (role, text) => ({ role, text });
const tool = (name, input, more = {}) => ({ role: "tool", tool: { name, input, ...more } });
const prompt = (over = {}) => ({
  record: { id: "run_x", turns: [], attention: null },
  goal: "Make the tests pass",
  messages: [],
  earlier: false,
  asked: [],
  conversations: [],
  changes: { workspace: true, files: [], checkouts: [] },
  cwd,
  from: "Claude · Opus 5.5",
  to: "Codex · Sol 6.1",
  instructions: "",
  working: false,
  ...over,
});
const section = (text, heading) => {
  const start = text.indexOf(`\n## ${heading}\n`);
  assert.ok(start >= 0, `no section ${heading}`);
  const body = text.slice(start + heading.length + 5);
  const end = body.indexOf("\n\n## ");
  return end < 0 ? body : body.slice(0, end);
};

test("a handoff carries the user's requests, the last reply in full and why the old agent stopped, however much it said", () => {
  // The 11-30 case: one turn of long progress notes filled the old budget,
  // and the user's request and the quota failure were not in the handoff.
  const earlierAsk = say("user", "dude these images do they have realistic models");
  const latest = say("user", "generate more merch from different angles and put it up on ood.vc/merch, no black and white");
  const notes = Array.from({ length: 30 }, (_, i) => [
    say("assistant", `note ${i} ${"x".repeat(1500)}`),
    tool("Bash", `cd /workspace/scratch/merch && D=/workspace/scratch/merch; python3 render.py --variant ${i}`),
  ]).flat();
  const last = say("assistant", `## Where things are\n${"y".repeat(5000)}`);
  const messages = [earlierAsk, say("assistant", "Yes, mostly."), latest, ...notes, last];
  const text = handoffPrompt(prompt({
    record: { id: "run_x", turns: [], attention: "error", attentionDetail: "Individual quota reached. Resets in 58m37s." },
    messages,
    earlier: true,
    asked: [earlierAsk, latest],
    goal: "Can u see my context from the opus 5.5 agent?",
  }));
  assert.match(text, /^Rudder handoff: this chat moved to you from Claude · Opus 5\.5\.\nYou are Codex · Sol 6\.1\./);
  assert.equal(section(text, "Goal"), `The user's latest request: ${latest.text}\nThe chat started with: Can u see my context from the opus 5.5 agent?`);
  assert.equal(
    section(text, "Where it stopped"),
    'Its last turn failed. Its harness said: "Individual quota reached. Resets in 58m37s." Its last step for the latest request: Bash python3 render.py --variant 29.',
    "the step's `cd` and variable say nothing",
  );
  assert.match(section(text, "What the user asked earlier, oldest first"), /^\(Earlier requests left out\.\)\n- dude these images/);
  assert.equal(section(text, "Its last reply"), `### Where things are\n${"y".repeat(5000)}`, "in full, its heading below the handoff's own");
  const conversation = section(text, "Recent conversation, oldest first");
  assert.match(conversation, /^\(Earlier messages left out\.\)/);
  assert.match(conversation, /Claude: \(its last reply, in full below\)$/);
  const toolChars = conversation.split("\n\n").filter((block) => block.startsWith("(Claude ran")).join("").length;
  assert.ok(toolChars <= 2_000, `${toolChars} characters of tool lines`);
  assert.ok(text.length <= 60_000, `${text.length} characters`);
  assert.match(text, /\n## What to do now\nWrite a brief handoff note \(at most 3 lines\) and immediately continue finishing the active task without waiting for the user\.$/);
  assert.doesNotMatch(text, /Before you run anything|Then wait for the user's next message/);
});

test("where it stopped comes from the record, and the step from the latest request's turn", () => {
  const messages = [say("user", "run the tests"), tool("Bash", "npm test"), say("assistant", "All pass."), say("user", "now ship it")];
  const stop = (record, working = false) => {
    const text = handoffPrompt(prompt({ record: { id: "run_x", turns: [], ...record }, messages, asked: [messages[0], messages[3]], working }));
    return [section(text, "Where it stopped"), text.slice(text.lastIndexOf("\n") + 1)];
  };
  const [working, next] = stop({ attention: null }, true);
  assert.equal(working, "It was in the middle of a turn when the chat moved, and it was stopped there. It had not started on the latest request.", "npm test was the turn before");
  assert.equal(next, "Write a brief handoff note (at most 3 lines) and immediately continue finishing the active task without waiting for the user.");
  assert.equal(stop({ backend: "claude", attention: null, codexRateLimitMenu: { opened_at: "1", model: "gpt-mini" } })[0], "It had finished its last turn and was waiting for the user.", "a menu left on a chat that has since left Codex");
  assert.match(stop({ backend: "codex", attention: null, codexRateLimitMenu: { opened_at: "1", model: "gpt-mini" } })[0], /^Codex stopped it with its "Approaching rate limits" menu, which offered to switch to gpt-mini\./);
  assert.match(stop({ attention: "error" })[0], /^Its last turn failed\. It had not started/);
  const [permission, ask] = stop({ attention: "permission" });
  assert.match(permission, /^It was waiting for the user to approve a step/);
  assert.match(ask, /Then say what it was waiting to do, and wait for the user's next message\.$/);
  assert.equal(stop({ attention: "input" })[0], "It had asked the user a question and was waiting for the answer.");
  const [interrupted, interruptedNext] = stop({ attention: "interrupted" });
  assert.match(interrupted, /^The user stopped its last turn\./);
  assert.equal(interruptedNext, "Write a brief handoff note (at most 3 lines) and immediately continue finishing the active task without waiting for the user.");
  const [done, wait] = stop({ attention: null });
  assert.equal(done, "It had finished its last turn and was waiting for the user.");
  assert.match(wait, /Before you run anything, write the user a short summary[^\n]*Then wait for the user's next message\.$/);
  assert.throws(() => stop({ attention: "asleep" }), /attention the handoff does not know: asleep/);
});

test("mid-task auto-resume vs settled handoffs and Work ledger / Autonomy policy sections", () => {
  const autoResume = "Write a brief handoff note (at most 3 lines) and immediately continue finishing the active task without waiting for the user.";
  const settled = handoffPrompt(prompt({ record: { id: "run_x", turns: [], attention: null }, working: false }));
  assert.match(section(settled, "What to do now"), /^Before you run anything, write the user a short summary[\s\S]*Then wait for the user's next message\.$/);
  assert.ok(!settled.includes("## Work ledger"));
  assert.ok(!settled.includes("## Autonomy policy"));

  // Waiting for user input or permission stays settled.
  const waitingInput = handoffPrompt(prompt({ record: { id: "run_x", turns: [], attention: "input" } }));
  assert.match(section(waitingInput, "What to do now"), /Then wait for the user's next message\.$/);

  // Active mid-task signals auto-resume immediately without waiting for the user.
  for (const over of [
    { midTask: true },
    { usageFallback: true },
    { activeGoal: true },
    { record: { id: "run_x", turns: [], attention: null, activeGoal: true } },
    { instructions: "Usage ran out on Opus 5.5. Continue the last request from where it stopped." },
    { record: { id: "run_x", backend: "codex", turns: [], attention: null, codexRateLimitMenu: { model: "gpt-mini" } } },
    { where: "Interrupted mid-work while verifying deployment" },
  ]) {
    const text = handoffPrompt(prompt(over));
    assert.equal(section(text, "What to do now"), autoResume, JSON.stringify(over));
    assert.ok(!text.includes("Before you run anything"), JSON.stringify(over));
  }

  // Explicit midTask: false overrides auto-detection when a caller wants a pause.
  const forcedSettled = handoffPrompt(prompt({
    record: { id: "run_x", turns: [], attention: "error", attentionDetail: "quota reached" },
    midTask: false,
  }));
  assert.match(section(forcedSettled, "What to do now"), /^Before you run anything, write the user a short summary/);

  // Optional ledger and policySummary render as compact sections and stay within PROMPT_MAX.
  const withExtras = handoffPrompt(prompt({
    midTask: true,
    ledger: "## Done\n- Updated src/brain.ts\n- Pending: deploy worker",
    policySummary: "# Policy\nTier-1 auto-ship enabled; targets: https://rudder.exla.ai/app",
  }));
  assert.equal(section(withExtras, "Work ledger"), "### Done\n- Updated src/brain.ts\n- Pending: deploy worker");
  assert.equal(section(withExtras, "Autonomy policy"), "### Policy\nTier-1 auto-ship enabled; targets: https://rudder.exla.ai/app");

  // Even oversized ledger and policySummary stay clipped within PROMPT_MAX.
  const long = (n) => "z".repeat(n);
  const asked = Array.from({ length: 40 }, (_, i) => say("user", `ask ${i} ${long(2000)}`));
  const messages = [{ role: "system", kind: "compact", compact: { summary: long(40_000) } }, ...Array.from({ length: 200 }, (_, i) => say(i % 2 ? "assistant" : "user", long(2000)))];
  const conversations = Array.from({ length: 60 }, (_, i) => ({ id: `s${i}`, backend: "claude", file: `/h/.claude/projects/${long(120)}/s${i}.jsonl`, at: i, current: i === 59 }));
  const maxed = handoffPrompt(prompt({
    midTask: true,
    messages,
    asked,
    conversations,
    earlier: true,
    instructions: long(9000),
    goal: long(5000),
    ledger: long(5000),
    policySummary: long(3000),
    changes: { workspace: true, files: Array.from({ length: 80 }, (_, i) => `M src/${long(100)}${i}.ts`), checkouts: [] },
  }));
  assert.ok(maxed.length <= 60_000, `${maxed.length} characters`);
  assert.ok(section(maxed, "Work ledger").length <= 2_000);
  assert.ok(section(maxed, "Autonomy policy").length <= 1_000);
  assert.ok(section(maxed, "Recent conversation, oldest first").length > 2_000, "recent conversation keeps room");
});

test("a handoff carries the compaction's summary whole, the files changed and every conversation", () => {
  const summary = `<system-reminder>\n<tools-used-before-summary>Bash, Edit</tools-used-before-summary>\n</system-reminder>\nSummary:\n# 1. Primary Request\n${"r".repeat(12_000)}\n## 9. Next Step\nmerge PR 772`;
  const messages = [
    { role: "system", kind: "compact", compact: { summary } },
    say("user", "ok fix all these bugs"),
    tool("Edit", `${cwd}/src/a.ts`, { description: "" }),
    tool("Bash", "cargo test -p x", { description: "Run the parser tests" }),
    say("assistant", "Fixed."),
  ];
  const text = handoffPrompt(prompt({
    messages,
    asked: [messages[1]],
    changes: {
      workspace: true,
      files: ["M src/a.ts", "A src/b.ts"],
      checkouts: [{ dir: "/workspace/scratch/ship", kind: "git", files: ["M api/x.ts", "?? notes.md"] }, { dir: "/work/other-ws", kind: "jj", files: null }],
    },
    conversations: [
      { id: "c1", backend: "codex", file: "/h/.codex/sessions/rollout-c1.jsonl", at: Date.UTC(2026, 10, 22, 10, 29), current: false },
      { id: "gone", backend: null, file: null, at: null, current: false },
      { id: "a2", backend: "claude", file: "/h/.claude/projects/x/a2.jsonl", at: Date.UTC(2026, 10, 28, 21, 5), current: true },
    ],
  }));
  const kept = section(text, "Earlier context, as Claude summarized it when its context filled up");
  assert.match(kept, /^Summary:\n### 1\. Primary Request\nr{12000}\n### 9\. Next Step\nmerge PR 772$/, "whole, without the reminder, headings demoted");
  assert.equal(section(text, "Files its workspace changed that main does not have yet"), "- M `src/a.ts`\n- A `src/b.ts`");
  assert.equal(section(text, "Other checkouts it worked in, newest first"), "- `/workspace/scratch/ship` (Git, uncommitted: `M api/x.ts`, `?? notes.md`)\n- `/work/other-ws` (a jj workspace)");
  assert.equal(section(text, "This chat's conversations, oldest first"), [
    "Each is a transcript on this machine. Read one when you need more than this handoff gives.",
    "- Codex, last written 2026-11-22 10:29 UTC: `/h/.codex/sessions/rollout-c1.jsonl`",
    "- gone: no transcript on this machine",
    "- Claude, last written 2026-11-28 21:05 UTC: `/h/.claude/projects/x/a2.jsonl` (the one it just left)",
  ].join("\n"));
  assert.match(section(text, "Recent conversation, oldest first"), /^\(Here its context filled up and was compacted\.\)\n\nUser: ok fix all these bugs\n\n\(Claude ran: Edit src\/a\.ts; Bash: Run the parser tests\)\n\nClaude: \(its last reply, in full below\)$/);
  const unchanged = handoffPrompt(prompt({ changes: { workspace: false, files: [], checkouts: [] } }));
  assert.equal(section(unchanged, "Uncommitted changes in its checkout"), "None.");
});

test("a chat that moves again carries what the move before handed over", () => {
  const first = handoffPrompt(prompt({
    messages: [{ role: "system", kind: "compact", compact: { summary: "Standing rules: customer sends need explicit approval." } }, say("user", "fix the cards")],
    asked: [say("user", "approve every customer send"), say("user", "fix the cards")],
    instructions: "keep it short",
    goal: "rework the dashboard",
  }));
  // The new harness's session starts on that handoff (native agent_model.rs
  // records it as the chat's first turn), long before this move's window.
  const record = { id: "run_x", attention: null, turns: [{ ts: "1", prompt: `${first}\n\nRudder: you work in your own jj workspace.`, source: "user" }, { ts: "2", prompt: "ok go on", source: "user" }] };
  const text = handoffPrompt(prompt({ record, from: "Codex · Sol 6.1", to: "Claude · Opus 5.5", messages: [say("user", "ok go on"), say("assistant", "Done.")], asked: [say("user", "ok go on")] }));
  const carried = section(text, "Carried from earlier moves");
  assert.match(carried, /^\(When this chat moved to Codex from Claude · Opus 5\.5, it was handed this\.\)\n\n### Goal\nThe user's latest request: fix the cards\nThe chat started with: rework the dashboard\n\n### The user's instructions for that move\nkeep it short\n\n### What the user asked before that\n- approve every customer send\n\n### Earlier context, as Claude summarized it when its context filled up\nStanding rules: customer sends need explicit approval\.$/);
  // And the move after that carries it on, nested.
  const again = handoffPrompt(prompt({ record: { id: "run_x", attention: null, turns: [{ ts: "3", prompt: text, source: "user" }] }, from: "Claude · Opus 5.5", to: "Antigravity · Gemini 4 Neon" }));
  assert.match(section(again, "Carried from earlier moves"), /### Carried from earlier moves\n\(When this chat moved to Codex from Claude · Opus 5\.5[\s\S]*customer sends need explicit approval/);
});

test("a handoff stays within 60,000 characters, the recent conversation taking what is left", () => {
  const long = (n) => `${"z".repeat(n)}`;
  const asked = Array.from({ length: 40 }, (_, i) => say("user", `ask ${i} ${long(2000)}`));
  const messages = [{ role: "system", kind: "compact", compact: { summary: long(40_000) } }, ...Array.from({ length: 200 }, (_, i) => say(i % 2 ? "assistant" : "user", long(2000)))];
  const conversations = Array.from({ length: 60 }, (_, i) => ({ id: `s${i}`, backend: "claude", file: `/h/.claude/projects/${long(120)}/s${i}.jsonl`, at: i, current: i === 59 }));
  const text = handoffPrompt(prompt({
    messages, asked, conversations, earlier: true, instructions: long(9000), goal: long(5000),
    changes: { workspace: true, files: Array.from({ length: 80 }, (_, i) => `M src/${long(100)}${i}.ts`), checkouts: [] },
  }));
  assert.ok(text.length <= 60_000, `${text.length} characters`);
  assert.ok(section(text, "Recent conversation, oldest first").length > 2_000, "the conversation still gets room");
  assert.match(section(text, "This chat's conversations, oldest first"), /\n- and \d+ older\n[\s\S]*s59\.jsonl` \(the one it just left\)$/, "the newest are the ones kept");
});

test("the chat shows a handoff as where it came from and what was handed over", () => {
  const text = handoffPrompt(prompt({ goal: "Ship it", messages: [say("user", "go")], asked: [say("user", "go")] }));
  // As the dashboard frames it for a worker (native tasks.rs execution_prompt).
  const shown = handoffShown(`${text}\n\nRudder: you work in your own jj workspace. Stay in it.`);
  assert.equal(shown.from, "Claude · Opus 5.5");
  assert.match(shown.summary, /^## Goal\nThe user's latest request: go\nThe chat started with: Ship it\n/);
  assert.doesNotMatch(shown.summary, /What to do now|Rudder: you work/);
  assert.equal(handoffShown("fix the flaky test"), null);
});

test("a chat can't move to an account the machine's sign-in check found signed out", () => {
  const credentials = {
    claude: [
      { id: "main", default: true, ok: true, account: "a@example.com", plan: "max", detail: null },
      { id: "mi6x2k3a", default: false, ok: false, account: "b@example.com", plan: "pro", detail: "login expired" },
    ],
    codex: [{ id: "main", default: true, ok: false, account: null, plan: null, detail: "not logged in" }],
  };
  assert.equal(handoffRefusal(credentials, "codex", "main", "Codex"), "Codex isn't signed in on your cloud machine.");
  assert.equal(handoffRefusal(credentials, "claude", "main", "Claude"), null);
  assert.equal(handoffRefusal(credentials, "claude", "mi6x2k3a", "Claude"), "Claude isn't signed in on your cloud machine as b@example.com.");
  assert.equal(handoffRefusal(credentials, "claude", "gone1", "Claude"), "That Claude account is no longer on your cloud machine.");
  assert.equal(handoffRefusal(null, "codex", "main", "Codex"), null, "before the first check nothing is known");
});

// Fixtures shaped like Codex 0.170 rollouts, Claude Code 2.1 sessions and agy 1.5 transcripts.
const jsonl = (entries) => entries.map((entry) => `${JSON.stringify(entry)}\n`).join("");
const at = (seconds) => new Date(Date.UTC(2026, 10, 25, 9, 40, seconds)).toISOString();

test("a handoff reads every user message Codex's compaction kept, and lists the chat's conversations oldest first", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-handoff-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const repo = path.join(root, "repo");
  const workspace = path.join(repo, ".rudder-workspaces", "w");
  const hex = Date.parse(at(0)).toString(16).padStart(12, "0");
  const thread = `${hex.slice(0, 8)}-${hex.slice(8)}-7000-8000-000000000001`;
  const claudeId = "a8caccf0-0000-4000-8000-000000000002";
  const agyId = "b9dbddf1-0000-4000-8000-000000000003";
  const text = (role, value) => ({ type: "message", role, content: [{ type: role === "user" ? "input_text" : "output_text", text: value }] });
  const day = path.join(home, ".codex", "sessions", "2026", "11", "25");
  fs.mkdirSync(day, { recursive: true });
  const rollout = path.join(day, `rollout-2026-11-25T09-40-00-${thread}.jsonl`);
  fs.writeFileSync(rollout, jsonl([
    { timestamp: at(0), type: "session_meta", payload: { id: thread, cli_version: "0.170.0" } },
    { timestamp: at(1), type: "response_item", payload: text("user", "is this something that actually happened?") },
    { timestamp: at(2), type: "response_item", payload: text("assistant", "Yes, on Nov 20.") },
    {
      timestamp: at(3),
      type: "compacted",
      payload: {
        message: "",
        replacement_history: [
          text("user", "# AGENTS.md instructions for /repo\n\n<INSTRUCTIONS>rules</INSTRUCTIONS>"),
          text("user", "<environment_context>\n<cwd>/repo</cwd>\n</environment_context>"),
          text("user", "first, read the alerts"),
          text("user", "is this something that actually happened?"),
          { type: "compaction", encrypted_content: "opaque" },
        ],
      },
    },
    { timestamp: at(4), type: "response_item", payload: text("user", "ok dig into otel overnight") },
    { timestamp: at(5), type: "response_item", payload: text("assistant", "Digging in.") },
  ]));
  const claudeFile = path.join(home, ".claude", "projects", workspace.replace(/[^A-Za-z0-9-]/g, "-"), `${claudeId}.jsonl`);
  fs.mkdirSync(path.dirname(claudeFile), { recursive: true });
  fs.writeFileSync(claudeFile, "");
  const agyFile = path.join(home, ".gemini", "antigravity-cli", "brain", agyId, ".system_generated", "logs", "transcript_full.jsonl");
  fs.mkdirSync(path.dirname(agyFile), { recursive: true });
  fs.writeFileSync(agyFile, "");
  // The record lists them out of order (it sorted them before 11-30).
  fs.utimesSync(agyFile, new Date(Date.UTC(2026, 10, 21)), new Date(Date.UTC(2026, 10, 21)));
  fs.utimesSync(claudeFile, new Date(Date.UTC(2026, 10, 23)), new Date(Date.UTC(2026, 10, 23)));
  const record = { id: "run_x", backend: "codex", status: "running", session: { nativeSessionId: thread, previousSessionIds: [claudeId, "0000-gone", agyId] }, workspace: { path: workspace } };
  fs.mkdirSync(path.join(repo, ".rudder", "runs", "run_x"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".rudder", "runs", "run_x", "run.json"), JSON.stringify(record));

  const recent = recentConversation(repo, "run_x", { home });
  assert.deepEqual(recent.asked.map((m) => m.text), ["first, read the alerts", "is this something that actually happened?", "ok dig into otel overnight"]);
  assert.equal(recent.earlier, false, "the whole session fits the window");
  assert.deepEqual(recent.messages.filter((m) => m.role === "assistant").map((m) => m.text), ["Yes, on Nov 20.", "Digging in."]);
  assert.deepEqual(recent.conversations.map(({ id, backend, file, current }) => ({ id, backend, file, current })), [
    { id: "0000-gone", backend: null, file: null, current: false },
    { id: agyId, backend: "antigravity", file: agyFile, current: false },
    { id: claudeId, backend: "claude", file: claudeFile, current: false },
    { id: thread, backend: "codex", file: rollout, current: true },
  ]);
});

test("the files changed are the workspace's work main lacks and the other checkouts it worked in", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-handoff-vcs-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", JJ_USER: "t", JJ_EMAIL: "t@t" };
  const sh = (dir, command, args) => execFileSync(command, args, { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] }).toString();
  const origin = path.join(root, "origin.git");
  sh(root, "git", ["init", "-q", "--bare", "-b", "main", origin]);
  const repo = path.join(root, "repo");
  sh(root, "git", ["clone", "-q", origin, repo]);
  fs.writeFileSync(path.join(repo, "a.txt"), "1\n");
  sh(repo, "git", ["add", "."]);
  sh(repo, "git", ["commit", "-qm", "one"]);
  sh(repo, "git", ["push", "-q", "origin", "HEAD:main"]);
  sh(repo, "jj", ["git", "init", "--colocate"]);
  const workspace = path.join(root, "ws");
  sh(repo, "jj", ["workspace", "add", "--name", "rudder-run_x", workspace]);
  fs.writeFileSync(path.join(workspace, "mine.txt"), "work\n");
  fs.writeFileSync(path.join(workspace, "a.txt"), "2\n");
  fs.writeFileSync(path.join(repo, "theirs.txt"), "the main checkout's own edit\n");
  const scratch = path.join(root, "scratch-clone");
  sh(root, "git", ["clone", "-q", origin, scratch]);
  fs.writeFileSync(path.join(scratch, "notes.md"), "x\n");
  const messages = [
    tool("Bash", `cd ${scratch}/sub && ls`),
    tool("Bash", `cd ${repo} && git log`),
    tool("Read", "/etc/hosts"),
  ];
  fs.mkdirSync(path.join(scratch, "sub"));
  const record = { id: "run_x", workspace: { enabled: true, path: workspace, workspaceName: "rudder-run_x" } };
  const changes = await workChanges({ projectDir: repo, record, messages, cwd: workspace, home: path.join(root, "home") });
  assert.deepEqual(changes, {
    workspace: true,
    files: ["M a.txt", "A mine.txt"],
    checkouts: [{ dir: scratch, kind: "git", files: ["?? notes.md"] }],
  }, "not the main checkout's edit, nor the main checkout the workspace sits beside");
  // A main-checkout chat's record as native writes it (gitio.rs): the
  // checkout as its path, not isolated. Its move used to throw for want of a
  // jj workspace name, so usage fallback could not carry it to another harness.
  const mainRecord = { id: "run_m", mode: "main", workspace: { enabled: false, path: repo } };
  const main = await workChanges({ projectDir: repo, record: mainRecord, messages: [], cwd: repo, home: root });
  assert.deepEqual(main, { workspace: false, files: ["A theirs.txt"], checkouts: [] });
  await assert.rejects(workChanges({ projectDir: repo, record: { id: "run_y", workspace: { enabled: true, path: workspace } }, messages: [], cwd: workspace, home: root }), /names its workspace .* but not its jj workspace name/);

  // Main moves on while the workspace stays on its old base: it takes the
  // workspace's a.txt as a commit of its own, and the workspace's files
  // follow main's newer ones (an overlay fork's do). Neither is the chat's.
  fs.writeFileSync(path.join(repo, "a.txt"), "2\n");
  fs.writeFileSync(path.join(repo, "later.txt"), "main's\n");
  sh(repo, "jj", ["commit", "-m", "main moves on"]);
  fs.writeFileSync(path.join(workspace, "later.txt"), "main's\n");
  fs.writeFileSync(path.join(workspace, "theirs.txt"), "the main checkout's own edit\n");
  const stale = await workChanges({ projectDir: repo, record, messages: [], cwd: workspace, home: root });
  assert.deepEqual(stale.files, ["A mine.txt"], "only what main never had");
  fs.writeFileSync(path.join(repo, "mine.txt"), "work\n");
  sh(repo, "jj", ["commit", "-m", "main takes the rest"]);
  const clean = await workChanges({ projectDir: repo, record, messages: [], cwd: workspace, home: root });
  assert.deepEqual(clean.files, []);
  assert.equal(section(handoffPrompt(prompt({ changes: clean })), "Files its workspace changed that main does not have yet"), "None. Its workspace has no changes of its own.");

  // Another workspace's operation moves this one's commit under it: jj calls
  // its files stale, and the edits made since are still the chat's.
  fs.writeFileSync(path.join(workspace, "mine.txt"), "more work\n");
  fs.writeFileSync(path.join(workspace, "fresh.txt"), "new\n");
  sh(repo, "jj", ["rebase", "-r", "rudder-run_x@", "-d", "@-"]);
  const moved = await workChanges({ projectDir: repo, record, messages: [], cwd: workspace, home: root });
  assert.deepEqual(moved.files, ["A fresh.txt", "M mine.txt"]);
  assert.equal(fs.readFileSync(path.join(workspace, "mine.txt"), "utf8"), "more work\n");
});

test("a project with no remote lists its workspace's files: trunk() is jj's root commit, which Git does not have", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-handoff-local-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", JJ_USER: "t", JJ_EMAIL: "t@t" };
  const sh = (dir, command, args) => execFileSync(command, args, { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] }).toString();
  const repo = path.join(root, "repo");
  sh(root, "git", ["init", "-q", "-b", "main", repo]);
  fs.writeFileSync(path.join(repo, "a.txt"), "1\n");
  sh(repo, "git", ["add", "."]);
  sh(repo, "git", ["commit", "-qm", "one"]);
  sh(repo, "jj", ["git", "init", "--colocate"]);
  assert.equal(sh(repo, "jj", ["log", "--no-graph", "-r", "trunk()", "-T", "commit_id"]), "0".repeat(40));
  const workspace = path.join(root, "ws");
  sh(repo, "jj", ["workspace", "add", "--name", "rudder-run_l", workspace]);
  fs.writeFileSync(path.join(workspace, "mine.txt"), "work\n");
  fs.writeFileSync(path.join(workspace, "a.txt"), "2\n");
  // Main takes the workspace's a.txt as a commit of its own.
  fs.writeFileSync(path.join(repo, "a.txt"), "2\n");
  sh(repo, "jj", ["commit", "-m", "main takes a.txt"]);
  const record = { id: "run_l", workspace: { enabled: true, path: workspace, workspaceName: "rudder-run_l" } };
  const changes = await workChanges({ projectDir: repo, record, messages: [], cwd: workspace, home: root });
  assert.deepEqual(changes, { workspace: true, files: ["A mine.txt"], checkouts: [] });
});

test("workChanges snapshots a rudder-overlay fork with rudder-jj instead of stock jj on PATH", { skip: process.platform !== "linux" ? "forks need Linux" : !rudderJjPath() ? "rudder-jj is not built" : false }, async (t) => {
  const rudderJj = rudderJjPath();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-handoff-overlay-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@t",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@t",
    JJ_USER: "t",
    JJ_EMAIL: "t@t",
    JJ_CONFIG: path.join(root, "no-config.toml"),
  };
  delete env.RUDDER_JJ_BIN;
  delete env.RUDDER_JJ_CLIENT_CONFIG;
  delete env.RUDDER_JJ_HOST_CONTEXT;

  const sh = (dir, command, args) => execFileSync(command, args, { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] }).toString();
  const origin = path.join(root, "origin.git");
  sh(root, "git", ["init", "-q", "--bare", "-b", "main", origin]);
  const repo = path.join(root, "repo");
  sh(root, "git", ["clone", "-q", origin, repo]);
  fs.writeFileSync(path.join(repo, "a.txt"), "1\n");
  sh(repo, "git", ["add", "."]);
  sh(repo, "git", ["commit", "-qm", "base"]);
  sh(repo, "git", ["push", "-q", "origin", "HEAD:main"]);
  sh(repo, rudderJj, ["git", "init", "--colocate"]);

  const fork = path.join(root, "fork");
  sh(repo, rudderJj, [
    "rudder-fork-add",
    fork,
    "--name",
    "rudder-run_fork",
    "-r",
    "@-",
    "--lower",
    repo,
    "--lowers-root",
    path.join(root, "lowers"),
  ]);
  assert.equal(fs.readFileSync(path.join(fork, ".jj", "working_copy", "type"), "utf8"), "rudder-overlay");
  const upper = path.join(fork, ".jj", "working_copy", "upper");
  fs.mkdirSync(upper, { recursive: true });
  fs.writeFileSync(path.join(upper, "a.txt"), "2\n");
  fs.writeFileSync(path.join(upper, "forked.txt"), "new\n");

  const fakeBin = path.join(root, "fake-bin");
  fs.mkdirSync(fakeBin);
  const stockStub = path.join(fakeBin, "jj");
  fs.writeFileSync(stockStub, "#!/bin/sh\necho \"Internal error: This version of the jj binary doesn't support this type of repo\" >&2\nexit 1\n", { mode: 0o755 });
  const pathWithStubFirst = `${fakeBin}${path.delimiter}${env.PATH || ""}`;

  await assert.rejects(
    workChanges({
      projectDir: repo,
      record: { id: "run_fork", workspace: { enabled: true, path: fork, workspaceName: "rudder-run_fork" } },
      messages: [],
      cwd: fork,
      home: path.join(root, "home"),
      env: { ...env, PATH: pathWithStubFirst, RUDDER_JJ_BIN: "" },
    }),
    /doesn't support this type of repo/,
  );

  const changes = await workChanges({
    projectDir: repo,
    record: { id: "run_fork", workspace: { enabled: true, path: fork, workspaceName: "rudder-run_fork" } },
    messages: [],
    cwd: fork,
    home: path.join(root, "home"),
    env: { ...env, PATH: pathWithStubFirst },
  });
  assert.deepEqual(changes, {
    workspace: true,
    files: ["M a.txt", "A forked.txt"],
    checkouts: [],
  });
});
