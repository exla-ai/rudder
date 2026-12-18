// Which part of an agent's session file is the conversation it is on now,
// and which messages in it can be edited.
//
// Claude Code gives every entry a parentUuid. Going back to an earlier
// message (Claude's own rewind, or a prompt sent twice) leaves the old branch
// in the same file, so reading the file top to bottom shows both branches.
//
// Codex forks a thread (thread/fork) by writing a new rollout that refers
// back to the old one (session_meta.history_base: the old thread and how many
// bytes of its rollout came before the fork) instead of copying it. The new
// file alone holds only what came after the fork.
//
// Editing a sent message (native/src/chat_edit.rs) makes a new conversation
// of each kind: a Claude cut copy of the history before the edited prompt
// (without branches gone back from), and a Codex fork through the turn before
// the edited prompt's.

import fs from "node:fs";
import path from "node:path";
import { statOrNull } from "./utils.mjs";

// ---------------------------------------------------------------------------
// Claude: the active branch.
// ---------------------------------------------------------------------------

// Harness-injected turns (command output, reminders, caveats) are not the user.
// The chat (transcripts.mjs) and the edit list read user text the same way, so
// an editable prompt is always a message the chat shows. A teammate's message
// starts a turn and counts as a prompt here, as in native chat_edit.rs, so the
// latest prompt an edit names agrees with native; the chat shows it as a card
// from that agent (transcripts.mjs peerMessages), which has no Edit.
export const CLAUDE_HARNESS_TEXT = /^<(local-command|command-|system-reminder|bash-|user-memory|task-notification)/;

// The note Claude records when a turn is interrupted ("[Request interrupted
// by user]", "... for tool use]"). The chat shows it, but it starts no turn:
// an edit sent mid-turn interrupts the turn first and still names that turn's
// prompt as the latest (native chat_edit.rs typed_text).
const CLAUDE_INTERRUPT_NOTE = "[Request interrupted by user";

// A multi-line message reaches Claude Code as a terminal paste, which it
// records wrapped in <pasted_content id="..."> tags. The chat shows the text.
export function unwrapPastedContent(text) {
  return String(text || "").replace(/<pasted_content id="[^"]*">\n?([\s\S]*?)\n?<\/pasted_content[^>]*>/g, "$1");
}

function typedText(text) {
  const value = String(text || "").trim();
  return value !== "" && !CLAUDE_HARNESS_TEXT.test(value) && !value.startsWith(CLAUDE_INTERRUPT_NOTE);
}

// A prompt a person typed: what the chat shows as their message.
function claudeTypedPrompt(entry) {
  if (entry?.type !== "user" || entry.isSidechain || entry.isMeta || entry.isCompactSummary) {
    return false;
  }
  const content = entry.message?.content;
  if (typeof content === "string") {
    return typedText(content);
  }
  return Array.isArray(content)
    && !content.some((block) => block?.type === "tool_result")
    && content.some((block) => block?.type === "text" && typedText(block.text));
}

// A message sent while a turn runs follows a tool call or its result.
function claudeMidTurn(parent) {
  const inside = parent?.type === "user" ? "tool_result" : parent?.type === "assistant" ? "tool_use" : null;
  const content = parent?.message?.content;
  return !!inside && Array.isArray(content) && content.some((block) => block?.type === inside);
}

function parseLines(lines) {
  return lines.map((line) => {
    if (!line.trim()) {
      return null;
    }
    try {
      return JSON.parse(line);
    } catch {
      return null; // a partial line at either end of a tail read
    }
  });
}

/**
 * Which lines of a read of a Claude session file are on the conversation it
 * is on now, without the branches it went back from: `{ keep, leafBefore }`,
 * `keep` holding one boolean per line.
 *
 * The active path runs back along parentUuid from `leaf` (an entry's uuid),
 * or from the newest entry when `leaf` is "". A compact boundary starts a new
 * chain (no parent), so the path continues from the entry written just before
 * it. Entries off the path stay unless their branch starts with a typed
 * prompt: parallel tool calls branch too (each result hangs off its own call)
 * and belong to the conversation, while a branch starting with a prompt is
 * one the user went back from. A `leaf` that is not in these lines comes
 * before them: they all lie on a branch the user went back from. When the
 * lines start the file (`fromStart`) such a leaf is in no line at all, and
 * like a whole read, which finds no path through them, they all stay.
 *
 * `leafBefore(index)` is the `leaf` a read of the lines before `index` starts
 * from, so a chat read page by page shows the branch a whole read would.
 */
export function activeClaudeLines(lines, leaf = "", fromStart = false) {
  const entries = parseLines(lines);
  const byUuid = new Map();
  let newest = -1;
  entries.forEach((entry, index) => {
    if (entry?.uuid && !entry.isSidechain) {
      byUuid.set(entry.uuid, index);
      newest = index;
    }
  });
  const start = leaf ? byUuid.get(leaf) : newest;
  if (start === undefined) {
    return { keep: entries.map((entry) => fromStart || !entry?.uuid || !!entry.isSidechain), leafBefore: () => leaf };
  }
  if (start < 0) {
    return { keep: lines.map(() => true), leafBefore: () => "" };
  }
  const onPath = new Set();
  // Where the path goes on before these lines: an entry's uuid, or "" for
  // the newest entry before them (after a compact boundary or a read's start).
  let beyond = "";
  for (let index = start; index >= 0 && !onPath.has(index);) {
    onPath.add(index);
    const entry = entries[index];
    if (entry.parentUuid) {
      const parent = byUuid.get(entry.parentUuid);
      if (parent === undefined) {
        beyond = entry.parentUuid;
      }
      index = parent ?? -1;
    } else if (entry.type === "system" && entry.subtype === "compact_boundary") {
      index -= 1;
      while (index >= 0 && !(entries[index]?.uuid && !entries[index].isSidechain)) {
        index -= 1;
      }
    } else {
      index = -1;
    }
  }
  const abandoned = new Map(); // index -> whether its branch was gone back from
  const isAbandoned = (from) => {
    const walked = [];
    let index = from;
    let verdict = false;
    while (true) {
      if (abandoned.has(index)) {
        verdict = abandoned.get(index);
        break;
      }
      walked.push(index);
      const parent = byUuid.get(entries[index].parentUuid);
      if (parent === undefined || walked.includes(parent)) {
        break; // the start of the file (or of a read)
      }
      if (onPath.has(parent)) {
        verdict = claudeTypedPrompt(entries[index]);
        break;
      }
      index = parent;
    }
    for (const seen of walked) {
      abandoned.set(seen, verdict);
    }
    return verdict;
  };
  const keep = entries.map((entry, index) => !entry?.uuid || entry.isSidechain || onPath.has(index) || !isAbandoned(index));
  const leafBefore = (index) => {
    for (let at = Math.min(index, entries.length) - 1; at >= 0; at -= 1) {
      if (onPath.has(at)) {
        return entries[at].uuid;
      }
    }
    return beyond;
  };
  return { keep, leafBefore };
}

// ---------------------------------------------------------------------------
// Codex: follow history_base back through the forks.
// ---------------------------------------------------------------------------

// A resumed thread can start a new rollout on another day, leaving its
// original file intact. Index each day's names once across all threads and
// watch directory changes, including new year/month/day folders.
const rolloutDirs = new Map();
const ROLLOUT = /^rollout-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-([A-Za-z0-9-]+)(?:_[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})?\.jsonl$/i;

function rolloutDir(dir, depth, depend) {
  const stat = statOrNull(dir);
  depend?.(dir, stat);
  if (!stat) return null;
  const cached = rolloutDirs.get(dir);
  if (cached?.mtime === stat.mtimeMs && cached.ino === stat.ino) return cached;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const index = { mtime: stat.mtimeMs, ino: stat.ino, dirs: [], files: new Map() };
  if (depth < 3) {
    index.dirs = entries.filter((e) => e.isDirectory()).map((e) => e.name).sort().reverse();
  } else {
    for (const entry of entries) {
      const id = entry.isFile() && ROLLOUT.exec(entry.name)?.[1];
      if (!id) continue;
      if (!index.files.has(id)) index.files.set(id, []);
      index.files.get(id).push(entry.name);
    }
    for (const names of index.files.values()) names.sort().reverse();
  }
  rolloutDirs.set(dir, index);
  return index;
}

/** Most recent rollout of a thread, optionally as of a fork. */
export function codexRolloutFile(home, threadId, { depend, child } = {}) {
  const walk = (dir, depth) => {
    const index = rolloutDir(dir, depth, depend);
    if (!index) return null;
    for (const name of index.files.get(threadId) ?? []) {
      const file = path.join(dir, name);
      // A resumed rollout's history_base can name its own thread. Follow
      // the preceding file, never the new head or a later continuation.
      if (child && name.includes("_") && file >= child) continue;
      return file;
    }
    for (const subdir of index.dirs) {
      const found = walk(path.join(dir, subdir), depth + 1);
      if (found) return found;
    }
    return null;
  };
  return walk(path.join(home, ".codex", "sessions"), 0);
}

// The first line of a rollout is its session_meta.
function historyBase(file) {
  const fd = fs.openSync(file, "r");
  try {
    const chunks = [];
    const chunk = Buffer.alloc(64 * 1024);
    let position = 0;
    while (true) {
      const read = fs.readSync(fd, chunk, 0, chunk.length, position);
      if (read === 0) {
        break;
      }
      const piece = chunk.subarray(0, read);
      const newline = piece.indexOf(0x0a);
      chunks.push(Buffer.from(newline >= 0 ? piece.subarray(0, newline) : piece));
      if (newline >= 0) {
        break;
      }
      position += read;
    }
    const meta = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const base = meta?.type === "session_meta" ? meta.payload?.history_base : null;
    if (!base) {
      return null;
    }
    if (typeof base.thread_id !== "string" || !/^[A-Za-z0-9_-]+$/.test(base.thread_id) || !Number.isInteger(base.end_byte_offset)) {
      throw new Error(`${file} has an unreadable history_base`);
    }
    return { threadId: base.thread_id, end: base.end_byte_offset };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * The byte ranges that make up a Codex thread's conversation, oldest first:
 * each base rollout up to its fork point, then the thread's own rollout.
 */
export function codexLineage(file, home) {
  const segments = [{ file, end: fs.statSync(file).size }];
  const seen = new Set([file]);
  for (let base = historyBase(file); base; base = historyBase(segments[0].file)) {
    const baseFile = codexRolloutFile(home, base.threadId, { child: segments[0].file });
    if (!baseFile) {
      throw new Error(`This chat continues Codex conversation ${base.threadId}, which is missing from ${path.join(home, ".codex", "sessions")}`);
    }
    if (seen.has(baseFile)) {
      throw new Error(`Codex conversation ${base.threadId} refers back to itself`);
    }
    seen.add(baseFile);
    if (fs.statSync(baseFile).size < base.end) {
      throw new Error(`${baseFile} is shorter than the ${base.end} bytes this chat builds on`);
    }
    segments.unshift({ file: baseFile, end: base.end });
  }
  return segments;
}

/**
 * The whole lines of a conversation between byte offsets `start` and `end`:
 * `{ lines, offsets }`, one offset per line. `segments` are the conversation's
 * byte ranges, oldest first (codexLineage; a Claude session is its one file),
 * and offsets count across them. A line cut by `start` is dropped. The piece
 * after the last newline is kept: a line still being written fails to parse
 * and is passed over.
 */
export function readSessionLines(segments, start, end) {
  const lines = [];
  const offsets = [];
  let base = 0;
  for (const segment of segments) {
    const from = Math.max(start, base);
    const to = Math.min(end, base + segment.end);
    if (from < to) {
      // One byte more before `from` says whether a line starts there. A
      // segment starts a line (a fork point is a line's end).
      const lead = from > base ? 1 : 0;
      const buffer = readBytes(segment.file, from - base - lead, to - from + lead);
      let at = lead;
      if (lead && buffer[0] !== 0x0a) {
        const newline = buffer.indexOf(0x0a, lead);
        at = newline < 0 ? buffer.length : newline + 1;
      }
      while (at < buffer.length) {
        const newline = buffer.indexOf(0x0a, at);
        const stop = newline < 0 ? buffer.length : newline;
        lines.push(buffer.toString("utf8", at, stop));
        offsets.push(from - lead + at);
        at = stop + 1;
      }
    }
    base += segment.end;
  }
  return { lines, offsets };
}

function readBytes(file, position, length) {
  const buffer = Buffer.alloc(length);
  const fd = fs.openSync(file, "r");
  try {
    for (let done = 0; done < length;) {
      const read = fs.readSync(fd, buffer, done, length - done, position + done);
      if (read === 0) {
        throw new Error(`${file} ended ${length - done} bytes early`);
      }
      done += read;
    }
  } finally {
    fs.closeSync(fd);
  }
  return buffer;
}

// ---------------------------------------------------------------------------
// The messages the chat can edit.
// ---------------------------------------------------------------------------

/**
 * The chat's turn-starting prompts, oldest first: `[{ messageId, entry, text }]`.
 * `messageId` is the transcript message the Edit action goes on, `entry` is
 * what the edit request names (Claude's entry uuid, Codex's message id). The
 * first one starts the conversation over when edited (native chat_edit.rs).
 * The last one is the chat's latest prompt, which the request also names so
 * native chat_edit.rs can refuse when a newer one has arrived since; when
 * that cannot hold the list is empty. Pass only the Claude lines
 * activeClaudeLines keeps.
 */
export function editablePrompts(lines, backend) {
  if (backend === "codex") return codexEditable(lines);
  if (backend === "antigravity") return antigravityEditable(lines);
  return claudeEditable(lines);
}

const AGY_CUT_USER_REQUEST = /^<USER_REQUEST>([\s\S]*?)\n<truncated (\d+) bytes>\n\nNOTE: The output was truncated because it was too long\.[^\n]*$/;

function antigravityEditable(lines) {
  const prompts = [];
  for (const step of parseLines(lines)) {
    if (step?.type !== "USER_INPUT" || !Number.isInteger(step.step_index) || step.step_index < 0) {
      continue;
    }
    const content = typeof step.content === "string" ? step.content.trim() : "";
    const request = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/.exec(content);
    const cut = request ? null : AGY_CUT_USER_REQUEST.exec(content);
    const text = request ? request[1].trim() : cut ? cut[1].trim() : content;
    if (!text) {
      continue;
    }
    const id = `s${step.step_index}`;
    prompts.push({ messageId: id, entry: id, text });
  }
  return prompts;
}

function claudeEditable(lines) {
  const entries = parseLines(lines);
  const byUuid = new Map();
  for (const entry of entries) {
    if (entry?.uuid) {
      byUuid.set(entry.uuid, entry);
    }
  }
  // A prompt that sets off an auto-compaction is written twice with one
  // uuid, before the boundary and after the summary: one prompt, listed once.
  const listed = new Set();
  const prompts = entries.filter((entry) => {
    if (!entry || !claudeTypedPrompt(entry) || claudeMidTurn(byUuid.get(entry.parentUuid)) || listed.has(entry.uuid)) {
      return false;
    }
    listed.add(entry.uuid);
    return true;
  });
  return prompts.map((prompt) => {
    const content = prompt.message.content;
    if (typeof content === "string") {
      return { messageId: prompt.uuid, entry: prompt.uuid, text: unwrapPastedContent(content).trim() };
    }
    // The transcript makes one message per text block: `${uuid}:${index}`.
    const index = content.findIndex((block) => block?.type === "text" && typedText(block.text));
    return { messageId: `${prompt.uuid}:${index}`, entry: prompt.uuid, text: unwrapPastedContent(content[index].text).trim() };
  });
}

const CODEX_HARNESS_TEXT = /^<(environment_context|user_instructions|permissions|turn_aborted)/;

/** Whether a Codex user message is something the person typed (not Codex's own context). */
export function codexTypedText(text) {
  return text !== "" && !CODEX_HARNESS_TEXT.test(text) && !text.startsWith("# AGENTS.md instructions");
}

function codexEditable(lines) {
  let prompted = false;
  const prompts = [];
  for (const entry of parseLines(lines)) {
    const payload = entry?.payload;
    if (entry?.type === "event_msg" && payload?.type === "task_started") {
      prompted = false;
      continue;
    }
    if (entry?.type !== "response_item" || payload?.type !== "message" || payload.role !== "user") {
      continue;
    }
    const text = (payload.content || []).map((part) => part?.text || "").join("\n").trim();
    if (!codexTypedText(text)) {
      continue;
    }
    if (!prompted) {
      prompts.push({ id: payload.id, text });
    }
    prompted = true;
  }
  // The edit names prompts by id, and the request names the latest prompt too.
  const editable = prompts.filter((prompt) => typeof prompt.id === "string" && prompt.id);
  if (editable[editable.length - 1] !== prompts[prompts.length - 1]) {
    return [];
  }
  return editable.map((prompt) => ({ messageId: prompt.id, entry: prompt.id, text: prompt.text }));
}
