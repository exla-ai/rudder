// Moving a chat to another harness: the app's model control picks a model of
// another harness (Claude Code to Codex, say), and the dashboard starts that
// harness in the same agent and workspace on a new conversation (native
// agent_model.rs deliver_harness_request). Its first prompt is this handoff.
//
// The handoff is built here from what Rudder already has, not written by a
// model: asking the old agent (or any model) for a summary would cost a whole
// turn before the new harness could start, and a chat often moves because the
// old harness can't answer at all (its quota is used up). The new harness
// gets what the user asked, why and where the old one stopped, the files it
// changed, the old harness's own summary from its last compaction, what the
// chat's earlier moves handed over, as much of the recent conversation as
// fits, the old agent's last reply in full and where each of the chat's
// conversations is on disk. It writes the summary for the user itself as its
// first reply, shaped by the user's instructions.
//
// The handoff reaches the new harness as one launch argument, and Linux takes
// at most 128 KiB per argument, so it stays within PROMPT_MAX characters: the
// recent conversation gets what the other sections leave, up to its own cap.

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { accountReady, activeUsageLimit, antigravityPoolOf, quotaDetail } from "./account-usage.mjs";
import { jjProgram } from "./jj-bin.mjs";

const execFileAsync = promisify(execFile);

const HEADER = "Rudder handoff: this chat moved to you from ";
// Its own line: a mode that frames the prompt (plan mode) puts words before it.
const HEADER_LINE = /(?:^|\n)Rudder handoff: this chat moved to you from ([^\n]{1,120})\.\n/;
const NEXT = "\n## What to do now\n";
const PROMPT_MAX = 60_000;
const ARG_BYTES_MAX = 128 * 1024 - 1;
// The recent conversation: about 4k tokens when the other sections leave room.
const CONVERSATION_MAX = 14_000;
const GOAL_MAX = 2_000;
const STARTED_MAX = 300;
const INSTRUCTIONS_MAX = 4_000;
const ASK_MAX = 1_500;
const ASKED_MAX = 6_000;
const REPLY_MAX = 8_000;
const SUMMARY_MAX = 16_000;
const CARRIED_MAX = 8_000;
const CARRIED_SUMMARY_MAX = 5_000;
const LEDGER_MAX = 2_000;
const POLICY_MAX = 1_000;
const MESSAGE_MAX = 1_600;
const TOOL_MAX = 100;
const TOOLS_PER_STEP = 6;
// All the conversation's tool lines together: what was said matters more.
const TOOLS_MAX = 2_000;
const LIST_MAX = 3_000; // each of the files, checkouts and conversations lists
const FILES_MAX = 30;
const CHECKOUTS_MAX = 5;
const CHECKOUT_FILES_MAX = 10;
// Paths in one Git command, well within what a command line holds.
const PATHS_PER_CALL = 500;
const SUMMARY_FIRST = "Before you run anything, write the user a short summary, at most 8 lines: the goal, decisions made, the current state, files touched and next steps. Follow the user's instructions above, if any.";
const MID_TASK_RESUME = "Write a brief handoff note (at most 3 lines) and immediately continue finishing the active task without waiting for the user.";
const USAGE_SWITCH_HINT = /usage ran out|usage limit|usage window reset|quota reached|rate.?limit|continue the last request/i;
const MID_TASK_WHERE_HINT = /interrupted|stopped its last turn|failed|error|quota|rate.?limit|usage limit|mid-work|middle of a turn/i;
const HARNESSES = { claude: "Claude", codex: "Codex", antigravity: "Antigravity", opencode: "OpenCode" };
const ATTENTIONS = new Set(["error", "permission", "interrupted", "input"]);
// Tools whose files are ones they changed, in every harness's naming.
const EDIT_TOOL = /edit|write|patch|replace/i;
// A `cd` into an absolute path, at the start of a shell command or after `&&` or `;`.
const CD = /(?:^|&&|;|\|\|)\s*cd\s+("[^"]+"|'[^']+'|\/[^\s;&|)]+)/g;
// What a shell command starts with that says nothing about it: `cd <path> &&`
// and variable assignments such as `D=/workspace/x;`.
const COMMAND_PREFIX = /^(?:cd\s+(?:"[^"]*"|'[^']*'|\S+)\s*(?:&&|;)\s*|[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s;&]*)\s*(?:&&|;)?\s*)+/;

const clip = (text, max) => {
  const value = String(text || "").trim();
  return value.length > max ? `${value.slice(0, max - 1).trimEnd()}…` : value;
};

// Someone else's words inside the handoff: their headings go below the
// handoff's own, so none reads as one of its sections.
const quote = (text) => String(text || "").replace(/^#{1,2}(?= )/gm, "###");

/**
 * The handoff prompt. `record` is the chat's run.json; `messages`, `earlier`,
 * `asked` and `conversations` are the old conversation as transcripts.mjs
 * recentConversation reads it; `changes` the files changed (workChanges);
 * `goal` what the chat started with; `from` and `to` the harness and model
 * in words ("Claude · Opus 5.5"); `working` whether the old one was mid-turn;
 * `midTask`, `usageFallback`, `activeGoal` and `where` optionally mark active
 * mid-task auto-resume handoffs; `ledger` and `policySummary` add compact
 * work-ledger and autonomy-policy sections within PROMPT_MAX.
 */
export function handoffPrompt({
  record,
  goal,
  messages,
  earlier,
  asked,
  conversations,
  changes,
  cwd,
  from,
  to,
  instructions,
  working,
  midTask,
  usageFallback,
  activeGoal,
  where,
  ledger,
  policySummary,
}) {
  const fromHarness = from.split(" · ")[0];
  const latest = asked.at(-1) ?? null;
  const lastReply = messages.findLast((m) => m.role === "assistant" && String(m.text || "").trim()) ?? null;
  const summary = messages.findLast((m) => m.kind === "compact" && m.compact?.summary)?.compact.summary ?? "";
  const previous = (record.turns ?? []).map((turn) => handoffShown(turn.prompt)).find(Boolean) ?? null;
  const state = stopState(record, working);
  const whereText = String(where || "").trim() ? quote(clip(where, 600)) : stopped(state, messages, cwd);
  const active = isMidTaskHandoff({ record, working, state, midTask, usageFallback, activeGoal, where, instructions });
  const section = (heading, body) => (body ? [`## ${heading}\n${body}`] : []);
  const head = [
    `${HEADER}${from}.\nYou are ${to}. You are taking over this chat from another coding agent, and you have not seen its conversation, so this is what it knew. You work in the same workspace and files.`,
    ...section("Goal", goalText(latest, goal)),
    ...section("Autonomy policy", quote(clip(policySummary, POLICY_MAX))),
    ...section("The user's instructions for this handoff", quote(clip(instructions, INSTRUCTIONS_MAX))),
    ...section("Where it stopped", whereText),
    ...section("Work ledger", quote(clip(ledger, LEDGER_MAX))),
    ...changesSections(changes),
    ...section("Carried from earlier moves", carried(previous, fromHarness)),
    ...section(`Earlier context, as ${fromHarness} summarized it when its context filled up`, quote(clip(withoutReminders(summary), SUMMARY_MAX))),
    ...section("What the user asked earlier, oldest first", askedEarlier(asked.slice(0, -1), earlier)),
  ];
  const nextStep = active ? MID_TASK_RESUME : `${SUMMARY_FIRST} ${state.next}`;
  const tail = [
    ...section("Its last reply", lastReply ? quote(clip(lastReply.text, REPLY_MAX)) : ""),
    ...section("This chat's conversations, oldest first", conversationList(conversations)),
    `${NEXT.trim()}\n${nextStep}`,
  ];
  const fixed = [...head, ...tail].join("\n\n").length + "\n\n## Recent conversation, oldest first\n\n".length;
  const conversation = recent(messages, { fromHarness, cwd, lastReply, earlier, budget: Math.min(CONVERSATION_MAX, PROMPT_MAX - fixed) });
  const text = [...head, ...section("Recent conversation, oldest first", conversation), ...tail].join("\n\n");
  if (text.length > PROMPT_MAX) {
    throw new Error(`the handoff came to ${text.length} characters, over its ${PROMPT_MAX}`);
  }
  // It is one command-line argument, which Linux caps at 128 KiB in bytes.
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > ARG_BYTES_MAX) {
    throw new Error(`the handoff came to ${bytes} bytes, over the ${ARG_BYTES_MAX} one argument can hold`);
  }
  return text;
}

/**
 * A handoff prompt as the chat shows it: where the chat came from and what
 * the new harness was told (transcripts.mjs shows it as one marker). Null
 * for any other message.
 */
export function handoffShown(text) {
  const value = String(text || "");
  const match = HEADER_LINE.exec(value);
  if (!match) {
    return null;
  }
  const body = value.slice(match.index + match[0].length);
  const start = body.indexOf("## ");
  const end = body.indexOf(NEXT);
  return { from: match[1], summary: body.slice(Math.max(0, start), end < 0 ? body.length : end).trim() };
}

/**
 * Why a chat can't move to `account` of `backend` (named `label`) now, or
 * null. An account the machine's last sign-in check found signed out would
 * start an agent that fails at once. `credentials` is that check (home.mjs
 * checkCredentials, a list of accounts per harness): before its first answer
 * nothing is known, and the move goes ahead. The app's model sheet refuses
 * the same way (model-picker.js).
 */
export function handoffRefusal(credentials, backend, account, label, model = null) {
  const cred = credentials?.[backend]?.find((entry) => entry.id === account);
  if (credentials?.[backend] && !cred) {
    return `That ${label} account is no longer on your cloud machine.`;
  }
  const limit = activeUsageLimit(cred);
  if (limit) return `${quotaDetail(limit)} for this ${label} account. Choose another account or wait for the reset.`;
  if (cred?.signedIn && !accountReady(cred)) return `Rudder could not check whether this ${label} account can run. ${cred.detail ?? ""}`.trim();
  if (cred && !accountReady(cred)) return `${label} isn't signed in on your cloud machine${cred.account ? ` as ${cred.account}` : ""}.`;
  // Antigravity: the account works, but this model's pool is used up.
  const pool = model && cred?.modelPools ? antigravityPoolOf(model, cred.modelPools) : null;
  if (pool?.spent && (pool.resetsAt === null || pool.resetsAt > Date.now())) {
    const what = /\d/.test(pool.name) ? `${pool.name} is` : `${pool.name} models are`;
    return `${what} used up on this ${label} account. Choose a model from another pool or wait for the reset.`;
  }
  return null;
}

/**
 * The files a chat changed, for its handoff. An isolated chat's are its
 * workspace's work that main does not have yet: the commits the dashboard
 * counts (native agent_life.rs has_unmerged_work), after snapshotting the
 * workspace so edits it never committed count, less the files whose content
 * main has or had (notInMain). A chat in the main checkout
 * has its uncommitted changes. Native writes every record's `workspace` with
 * its cwd as `path`, the main checkout's too, so `enabled` alone says it is
 * isolated (gitio.rs). `checkouts` are the other repositories the
 * old conversation `cd`ed into or edited files in, newest first, with a Git
 * checkout's uncommitted changes (a jj-only one is named without them: it is
 * another agent's workspace, and only its owner snapshots it).
 */
export async function workChanges({ projectDir, record, messages, cwd, home, env }) {
  const workspace = record.workspace?.enabled === true ? record.workspace : null;
  let files;
  if (workspace) {
    if (!workspace.workspaceName) {
      throw new Error(`${record.id}'s record names its workspace ${workspace.path} but not its jj workspace name`);
    }
    await snapshot(workspace.path, ["util", "snapshot"], env);
    const name = `"${workspace.workspaceName.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"@`;
    const mine = summaryLines(await vcs("jj", projectDir, ["--ignore-working-copy", "diff", "--summary", "-r", `::${name} ~ ::(trunk() | @)`], env));
    files = mine.length ? await notInMain(projectDir, name, mine, env) : mine;
  } else {
    files = summaryLines(await snapshot(projectDir, ["diff", "--summary", "-r", "@"], env));
  }
  const checkouts = [];
  for (const dir of checkoutRoots(messages, { cwd, projectDir, home })) {
    if (fs.existsSync(path.join(dir, ".git"))) {
      const status = await vcs("git", dir, ["status", "--porcelain=v1"], env);
      checkouts.push({ dir, kind: "git", files: status.split("\n").filter(Boolean).map((line) => `${line.slice(0, 2).trim()} ${line.slice(3)}`) });
    } else {
      checkouts.push({ dir, kind: "jj", files: null });
    }
  }
  return { workspace: Boolean(workspace), files, checkouts };
}

// The workspace's changed files without those main has: a file whose content
// in the workspace is what main holds, or held in a commit the workspace is
// not built on. A workspace that stays on an old base while its files follow
// main (an overlay fork reads main's checkout under its own edits), and work
// that landed on main as other commits, would otherwise list main's changes
// as the chat's. Content is compared by Git blob id: jj names commits and
// paths, not file contents.
async function notInMain(projectDir, name, files, env) {
  const commits = async (revset) => summaryLines(await vcs("jj", projectDir, ["--ignore-working-copy", "log", "--no-graph", "-r", revset, "-T", 'commit_id ++ "\\n"'], env));
  const [tip] = await commits(name);
  // With no remote main, trunk() is jj's root commit: it holds no files,
  // and Git has no object for its all-zero id.
  const mains = await commits("(trunk() | @) ~ root()");
  const gitDir = (await vcs("jj", projectDir, ["--ignore-working-copy", "git", "root"], env)).trim();
  const git = (args) => vcs("git", projectDir, ["--git-dir", gitDir, "--literal-pathspecs", ...args], env);
  // "M src/a.ts": a rename's line names two paths and is kept as it is.
  const paths = files.map((line) => (/^[MAD] /.test(line) ? line.slice(2) : null));
  const asked = paths.filter(Boolean);
  const blobs = new Map();
  const had = new Set();
  const blob = (id) => (/^0+$/.test(id) ? "gone" : id);
  for (let at = 0; at < asked.length; at += PATHS_PER_CALL) {
    const some = asked.slice(at, at + PATHS_PER_CALL);
    for (const entry of (await git(["ls-tree", "-r", "-z", tip, "--", ...some])).split("\0").filter(Boolean)) {
      const tab = entry.indexOf("\t");
      blobs.set(entry.slice(tab + 1), entry.slice(0, tab).split(" ")[2]);
    }
    // ":100644 100644 <before> <after> M", then the path, for every file of
    // every commit under main that the workspace is not built on.
    const raw = (await git(["log", "-z", "--raw", "--no-abbrev", "--no-renames", "-m", "--format=", ...mains, "--not", tip, "--", ...some])).split("\0");
    for (let i = 0; i + 1 < raw.length; i += 2) {
      had.add(`${blob(raw[i].trim().split(" ")[3])} ${raw[i + 1]}`);
    }
  }
  return files.filter((line, i) => !paths[i] || !had.has(`${blobs.get(paths[i]) ?? "gone"} ${paths[i]}`));
}

// A jj command that reads the checkout's files. jj refuses one in a checkout
// that another workspace's operation moved ("The working copy is stale");
// `rudder-update-stale` updates it and keeps the edits on disk, which jj's own
// `workspace update-stale` does not (diff.mjs runJj does the same for the
// app's diff). Without it a chat in a stale workspace could not move at all.
async function snapshot(cwd, args, env) {
  try {
    return await vcs("jj", cwd, args, env);
  } catch (error) {
    if (!/working copy is stale/i.test(error.message)) throw error;
    await vcs("jj", cwd, ["rudder-update-stale"], env);
    return await vcs("jj", cwd, args, env);
  }
}

async function vcs(program, cwd, args, env = process.env) {
  const bin = program === "jj" ? jjProgram(env) : program;
  try {
    const { stdout } = await execFileAsync(bin, args, { cwd, env, encoding: "utf8", timeout: 30_000, maxBuffer: 16 * 1024 * 1024 });
    return stdout;
  } catch (error) {
    const detail = String(error?.stderr || error?.message || error).trim().split("\n")[0];
    throw new Error(`could not list the files changed in ${cwd}: ${program} ${args.join(" ")}: ${detail}`);
  }
}

// `jj diff --summary` lines: "M src/a.ts".
const summaryLines = (stdout) => stdout.split("\n").filter(Boolean);

// The repositories the conversation worked in besides its own checkout,
// newest first: where its commands `cd`ed and where its edit tools wrote.
function checkoutRoots(messages, { cwd, projectDir, home }) {
  const roots = [];
  const own = [cwd, projectDir].map((dir) => path.resolve(dir));
  const consider = (dir) => {
    const root = repoRoot(dir);
    if (!root || roots.includes(root) || root === path.resolve(home)) return;
    // Its own checkout, a folder in it, or the main checkout its workspace sits in.
    if (own.some((mine) => root === mine || root.startsWith(`${mine}/`) || mine.startsWith(`${root}/`))) return;
    roots.push(root);
  };
  for (let i = messages.length - 1; i >= 0 && roots.length < CHECKOUTS_MAX; i -= 1) {
    const tool = messages[i].role === "tool" ? messages[i].tool : null;
    if (!tool) continue;
    const input = String(tool.input || "");
    for (const match of input.matchAll(CD)) consider(match[1].replace(/^["']|["']$/g, ""));
    if (EDIT_TOOL.test(tool.name || "")) {
      const paths = [...(tool.files ?? []).map((file) => file.path), input.split(/\s/)[0]];
      for (const file of paths.filter((value) => value && path.isAbsolute(value))) consider(path.dirname(file));
    }
  }
  return roots.slice(0, CHECKOUTS_MAX);
}

// The nearest folder at or above `dir` that is a Git or jj checkout.
function repoRoot(dir) {
  let at = path.resolve(dir);
  if (!fs.existsSync(at)) return null;
  for (;;) {
    if (fs.existsSync(path.join(at, ".git")) || fs.existsSync(path.join(at, ".jj"))) return at;
    const up = path.dirname(at);
    if (up === at) return null;
    at = up;
  }
}

function changesSections({ workspace, files, checkouts }) {
  const sections = [];
  const shown = files.slice(0, FILES_MAX).map((line) => {
    const [status, ...rest] = line.split(" ");
    return `- ${status} \`${rest.join(" ")}\``;
  });
  const more = files.length > FILES_MAX ? [`- and ${files.length - FILES_MAX} more`] : [];
  const heading = workspace ? "Files its workspace changed that main does not have yet" : "Uncommitted changes in its checkout";
  const none = workspace ? "None. Its workspace has no changes of its own." : "None.";
  sections.push(`## ${heading}\n${files.length ? listWithin([...shown, ...more]) : none}`);
  if (checkouts.length) {
    const lines = checkouts.map(({ dir, kind, files: changed }) => {
      if (changed === null) return `- \`${dir}\` (a jj workspace)`;
      if (!changed.length) return `- \`${dir}\` (Git, no uncommitted changes)`;
      const named = changed.slice(0, CHECKOUT_FILES_MAX).map((line) => `\`${line}\``).join(", ");
      const rest = changed.length > CHECKOUT_FILES_MAX ? ` and ${changed.length - CHECKOUT_FILES_MAX} more` : "";
      return `- \`${dir}\` (Git, uncommitted: ${named}${rest})`;
    });
    sections.push(`## Other checkouts it worked in, newest first\n${listWithin(lines)}`);
  }
  return sections;
}

// List lines that fit LIST_MAX, then how many did not.
function listWithin(lines) {
  const kept = [];
  let used = 0;
  for (const line of lines) {
    if (used + line.length + 1 > LIST_MAX) {
      kept.push(`- and ${lines.length - kept.length} more`);
      break;
    }
    kept.push(line);
    used += line.length + 1;
  }
  return kept.join("\n");
}

function goalText(latest, goal) {
  const lines = [];
  if (latest) {
    lines.push(`The user's latest request: ${quote(clip(latest.text, GOAL_MAX))}${attached(latest)}`);
  }
  const start = clip(goal, STARTED_MAX);
  if (start && (!latest || String(latest.text).trim() !== String(goal).trim())) {
    lines.push(`The chat started with: ${quote(start)}`);
  }
  return lines.length ? lines.join("\n") : "Not recorded.";
}

const attached = (m) => (m.attachments?.length ? `\n(Attached: ${m.attachments.join(", ")})` : "");

// Why and where the old agent stopped, from the chat's record (native
// run_attention and its detail, Codex's rate limit menu) and the
// conversation, and what the new one does after its summary.
function stopState(record, working) {
  const attention = record.attention ?? null;
  if (attention !== null && !ATTENTIONS.has(attention)) {
    throw new Error(`${record.id}'s record has an attention the handoff does not know: ${attention}`);
  }
  const carryOn = "Then say where it stopped, and carry on with the latest request.";
  const wait = "Then wait for the user's next message.";
  if (attention === "error") {
    const detail = String(record.attentionDetail || "").trim();
    return {
      text: detail ? `Its last turn failed. Its harness said: "${clip(detail, 300)}"` : "Its last turn failed.",
      steps: true,
      midTask: true,
      waitingOnUser: false,
      next: carryOn,
    };
  }
  if (record.backend === "codex" && record.codexRateLimitMenu) {
    return {
      text: `Codex stopped it with its "Approaching rate limits" menu, which offered to switch to ${record.codexRateLimitMenu.model}.`,
      steps: true,
      midTask: true,
      waitingOnUser: false,
      next: carryOn,
    };
  }
  if (attention === "permission") {
    return {
      text: "It was waiting for the user to approve a step when the chat moved.",
      steps: true,
      midTask: false,
      waitingOnUser: true,
      next: "Then say what it was waiting to do, and wait for the user's next message.",
    };
  }
  if (attention === "interrupted") {
    return {
      text: "The user stopped its last turn.",
      steps: true,
      midTask: true,
      waitingOnUser: false,
      next: wait,
    };
  }
  if (attention === "input") {
    return {
      text: "It had asked the user a question and was waiting for the answer.",
      steps: false,
      midTask: false,
      waitingOnUser: true,
      next: wait,
    };
  }
  if (working) {
    return {
      text: "It was in the middle of a turn when the chat moved, and it was stopped there.",
      steps: true,
      midTask: true,
      waitingOnUser: false,
      next: "Then say what it was doing when it stopped, and carry on with that work.",
    };
  }
  return {
    text: "It had finished its last turn and was waiting for the user.",
    steps: false,
    midTask: false,
    waitingOnUser: false,
    next: wait,
  };
}

function isMidTaskHandoff({ record, working, state, midTask, usageFallback, activeGoal, where, instructions }) {
  if (typeof midTask === "boolean") {
    return midTask;
  }
  if (state.waitingOnUser) {
    return false;
  }
  if (state.midTask || working || usageFallback || activeGoal || record?.activeGoal === true) {
    return true;
  }
  if (where && MID_TASK_WHERE_HINT.test(String(where))) {
    return true;
  }
  return USAGE_SWITCH_HINT.test(String(instructions || ""));
}

// The stop, then the last step it took for the latest request: a step from
// an earlier turn says nothing about where this one stopped.
function stopped(state, messages, cwd) {
  if (!state.steps) {
    return state.text;
  }
  const lastUser = messages.findLastIndex((m) => m.role === "user");
  if (lastUser < 0) {
    return state.text;
  }
  const after = messages.slice(lastUser + 1);
  const step = after.findLast((m) => m.role === "tool");
  if (step) {
    return `${state.text} Its last step for the latest request: ${toolLine(step.tool, cwd)}.`;
  }
  return after.some((m) => m.role === "assistant") ? state.text : `${state.text} It had not started on the latest request.`;
}

// What the move before this one handed over, the part that still holds:
// the goal, the user's instructions and requests, the old harness's summary
// and what moves before that carried. Its own conversation is this one's
// history and is read again from the session.
function carried(previous, fromHarness) {
  if (!previous) {
    return "";
  }
  const parts = sections(previous.summary);
  const pick = (prefix) => parts.find(([heading]) => heading.startsWith(prefix)) ?? null;
  const summary = pick("Earlier context");
  const pieces = [
    ["Goal", pick("Goal")?.[1]],
    ["Autonomy policy", pick("Autonomy policy")?.[1] ? clip(pick("Autonomy policy")[1], POLICY_MAX) : ""],
    ["The user's instructions for that move", pick("The user's instructions")?.[1]],
    ["Work ledger", pick("Work ledger")?.[1] ? clip(pick("Work ledger")[1], LEDGER_MAX) : ""],
    ["What the user asked before that", pick("What the user asked")?.[1]],
    [summary?.[0], summary ? clip(summary[1], CARRIED_SUMMARY_MAX) : ""],
    ["Carried from earlier moves", pick("Carried from earlier moves")?.[1]],
  ].filter(([, body]) => body);
  if (!pieces.length) {
    return "";
  }
  const body = pieces.map(([heading, text]) => `### ${heading}\n${text}`).join("\n\n");
  return clip(`(When this chat moved to ${fromHarness} from ${previous.from}, it was handed this.)\n\n${body}`, CARRIED_MAX);
}

// A handoff's sections: [heading, body] for each "## " heading.
function sections(text) {
  return String(text).split(/^## /m).filter(Boolean).map((part) => {
    const end = part.indexOf("\n");
    return end < 0 ? [part.trim(), ""] : [part.slice(0, end).trim(), part.slice(end + 1).trim()];
  });
}

// Claude wraps notes for the model in <system-reminder> tags, and a compaction
// summary can start with one listing the tools used before it.
const withoutReminders = (text) => String(text || "").replace(/<system-reminder>[\s\S]*?<\/system-reminder>\s*/g, "").trim();

// The user's requests before the latest, newest kept first until ASKED_MAX.
function askedEarlier(asks, earlier) {
  const kept = [];
  let used = 0;
  for (let i = asks.length - 1; i >= 0; i -= 1) {
    const line = `- ${quote(clip(asks[i].text, ASK_MAX)).replace(/\n/g, "\n  ")}${attached(asks[i]).replace(/\n/g, "\n  ")}`;
    if (used + line.length > ASKED_MAX && kept.length) break;
    kept.push(line);
    used += line.length + 1;
  }
  const cut = kept.length < asks.length || earlier ? "(Earlier requests left out.)\n" : "";
  return kept.length ? cut + kept.reverse().join("\n") : "";
}

function conversationList(conversations) {
  if (!conversations.length) {
    return "";
  }
  const lines = conversations.map(({ id, backend, file, at, current }) => {
    const mark = current ? " (the one it just left)" : "";
    if (!file) return `- ${id}: no transcript on this machine${mark}`;
    const harness = HARNESSES[backend];
    if (!harness) throw new Error(`no handoff names ${backend} conversations`);
    const when = new Date(at).toISOString().slice(0, 16).replace("T", " ");
    const where = backend === "opencode" ? `session ${id} in \`${file}\`` : `\`${file}\``;
    return `- ${harness}, last written ${when} UTC: ${where}${mark}`;
  });
  // The newest matter most: the list keeps them when it is cut.
  const kept = [];
  let used = 0;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (used + lines[i].length + 1 > LIST_MAX) {
      kept.push(`- and ${i + 1} older`);
      break;
    }
    kept.push(lines[i]);
    used += lines[i].length + 1;
  }
  return `Each is a transcript on this machine. Read one when you need more than this handoff gives.\n${kept.reverse().join("\n")}`;
}

// The conversation, newest kept first until the budget is spent, then in
// order. Tool calls between two things said fold into one line, and tool
// lines together stay within TOOLS_MAX. The last reply is in full in its own
// section.
function recent(messages, { fromHarness, cwd, lastReply, earlier, budget }) {
  if (budget <= 0) {
    return "";
  }
  const blocks = [];
  let tools = [];
  const flush = () => {
    if (!tools.length) return;
    const more = tools.length > TOOLS_PER_STEP ? `, and ${tools.length - TOOLS_PER_STEP} more` : "";
    blocks.push({ text: `(${fromHarness} ran: ${tools.slice(0, TOOLS_PER_STEP).map((tool) => toolLine(tool, cwd)).join("; ")}${more})`, tools: tools.length });
    tools = [];
  };
  for (const m of messages) {
    if (m.role === "tool") {
      tools.push(m.tool || {});
      continue;
    }
    if (m.kind === "compact") {
      flush();
      blocks.push({ text: "(Here its context filled up and was compacted.)" });
    } else if (m.kind === "handoff") {
      flush();
      blocks.push({ text: `(Here this chat moved to ${fromHarness} from ${m.handoff.from}.)` });
    } else if (m.kind === "peer" && m.text) {
      // What another agent (a teammate, a subagent) sent it.
      flush();
      blocks.push({ text: `From ${m.peer.from}, another agent: ${quote(clip(m.text, MESSAGE_MAX))}` });
    } else if (m.role === "user") {
      flush();
      blocks.push({ text: `User: ${quote(clip(m.text, MESSAGE_MAX))}${attached(m)}` });
    } else if (m.role === "assistant") {
      flush();
      blocks.push({ text: m === lastReply ? `${fromHarness}: (its last reply, in full below)` : `${fromHarness}: ${quote(clip(m.text, MESSAGE_MAX))}` });
    }
  }
  flush();
  const kept = [];
  let used = 0;
  let toolChars = 0;
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    let { text } = blocks[i];
    if (blocks[i].tools) {
      if (toolChars + text.length > TOOLS_MAX) {
        text = `(${fromHarness} ran ${blocks[i].tools} tool call${blocks[i].tools === 1 ? "" : "s"}.)`;
      }
      toolChars += text.length;
    }
    if (used + text.length > budget && kept.length) break;
    kept.push(text);
    used += text.length + 2;
  }
  const cut = kept.length < blocks.length || earlier ? "(Earlier messages left out.)\n\n" : "";
  return kept.length ? cut + kept.reverse().join("\n\n") : "";
}

// A tool call in a few words: the harness's own description of it when it
// has one, else its input without what says nothing (a leading `cd <path>`,
// variable assignments, the workspace's path).
function toolLine(tool, cwd) {
  const name = tool?.name || "tool";
  if (tool?.description) {
    return `${name}: ${clip(String(tool.description).replace(/\s+/g, " "), TOOL_MAX)}`;
  }
  const raw = String(tool?.input || "").replace(/\s+/g, " ").trim().replace(COMMAND_PREFIX, "");
  const input = clip(cwd ? raw.split(`${cwd}/`).join("") : raw, TOOL_MAX);
  return input ? `${name} ${input}` : name;
}
