// Search everything (cloud/app/global-search.js): what the user and the
// agents said in every chat on this machine. Tool calls and their output,
// which the chat folds away, are left out.
//
// A session file can be gigabytes, and what was said is a small part of it.
// So the words are kept in memory: each file is read once, a chunk at a time,
// by the chat's own reader, so a message found here has the id the chat gives
// it (chat-find.js opens the chat at it) and its text as the chat shows it.
// A later search reads only what a file has gained, and all of a file that
// was rewritten. Chats are searched newest first until the time runs out:
// `partial` says the oldest were not reached, and `more` that the same search
// asked again goes on from there. Nothing is written to disk.

import fs from "node:fs";
import path from "node:path";
import { antigravityReader, claudeReader, codexReader, readRunRecord, showAttachments, showUserTask, transcriptFile } from "./transcripts.mjs";
import { codexLineage } from "./session-lineage.mjs";

const RESULTS = 50;
const PER_CHAT = 5;
const BUDGET_MS = 4_000;
// Read at once, and the longest line read: a longer one (a pasted image) holds no words.
const CHUNK = 1024 * 1024;
const LONGEST_LINE = 8 * 1024 * 1024;
// How long a search runs before other work on this machine gets a turn.
const TURN_MS = 5;
// Memory the kept words may take. Past this the oldest chats are not kept, and every search reads them again.
const KEEP_BYTES = 96 * 1024 * 1024;
// What a message takes besides its text.
const MESSAGE_BYTES = 300;
// A file that grew is the one read before if these bytes at its start and
// before the new part are the same.
const EDGE = 1024;
const BEFORE = 50;
const AFTER = 110;

// OpenCode keeps its chats in a database, so its agents are not searched.
const READERS = { claude: claudeReader, codex: codexReader, antigravity: antigravityReader };
// Whether a line can hold something the user or an agent said, from its
// first HEAD bytes. The others repeat words (Claude's copies of its API
// requests, Codex's events) or hold tool calls and output. Claude Code writes
// each block of a message on a line of its own, so a call or a result is the
// first block.
const HEAD = 1000;
const SAYS = {
  claude: (head) => !/^\{"type":"(?!(?:user|assistant|attachment)")/.test(head)
    && !/"content":\[\{"(?:tool_use_id"|type":"(?:tool_use|tool_result)")/.test(head),
  codex: (head) => head.includes('"type":"response_item"') && head.includes('"payload":{"type":"message"'),
  antigravity: (head) => /"type":"(?:USER_INPUT|PLANNER_RESPONSE)"/.test(head),
};

// Session file -> what was said in it (readSaid).
const kept = new Map();
// Session file -> the read of it under way, which a second search waits for.
const reading = new Map();

/**
 * Messages matching `query` in the chats of `projects` ({ workspaceId, dir }),
 * newest first: `{ results: [{ workspaceId, runId, messageId, role, ts,
 * snippet }], partial, more }`.
 */
export async function searchChats(projects, { home, query, budgetMs = BUDGET_MS }) {
  const words = String(query ?? "").replace(/\s+/g, " ").trim();
  if (words.length < 2) {
    throw new Error("Type at least 2 characters to search messages");
  }
  const deadline = Date.now() + budgetMs;
  const turn = turns();
  const pattern = wordsPattern(words);
  const needle = words.toLowerCase();
  const chats = await listChats(projects, home, turn);
  const used = new Set();
  const results = [];
  let partial = false;
  let dropped = false;
  const progress = { read: 0 };
  for (const chat of chats) {
    if (turn.over()) await turn.next();
    const before = progress.read;
    const said = Date.now() > deadline ? null : await readChat(chat, home, { deadline, turn, used, progress });
    if (progress.read > before) {
      dropped = dropOldest() || dropped;
    }
    if (!said) {
      partial = true;
      break;
    }
    results.push(...matches(chat, said, pattern, needle));
  }
  if (!partial) {
    for (const file of kept.keys()) {
      if (!used.has(file)) kept.delete(file); // its chat is gone
    }
  }
  results.sort((a, b) => (b.ts ?? 0) - (a.ts ?? 0));
  return { results: results.slice(0, RESULTS), partial, more: partial && progress.read > 0 && !dropped };
}

// Asked between pieces of work: once TURN_MS has passed, `over()` is true and
// `next()` lets other work in.
function turns() {
  let since = performance.now();
  return {
    over: () => performance.now() - since >= TURN_MS,
    next: async () => {
      await new Promise((resolve) => setImmediate(resolve));
      since = performance.now();
    },
  };
}

// Every chat with a session file, the most recently written first. Runs that
// share a session (a branch that has not said anything yet) are searched once.
async function listChats(projects, home, turn) {
  const chats = [];
  const files = new Set();
  for (const project of projects) {
    let runIds;
    try {
      runIds = fs.readdirSync(path.join(project.dir, ".rudder", "runs"));
    } catch (error) {
      if (error?.code === "ENOENT") {
        continue; // no agent has run in this project yet
      }
      throw error;
    }
    for (const runId of runIds) {
      if (turn.over()) await turn.next();
      const record = readRunRecord(project.dir, runId);
      if (!record || !READERS[record.backend || "claude"]) {
        continue;
      }
      const file = transcriptFile(record, home);
      if (!file || files.has(file)) {
        continue;
      }
      files.add(file);
      chats.push({ workspaceId: project.workspaceId, record, file, mtimeMs: fs.statSync(file).mtimeMs });
    }
  }
  return chats.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

// A chat's newest PER_CHAT matching messages. `said` is its lines, by file.
function matches(chat, said, pattern, needle) {
  const found = [];
  const seen = new Set();
  for (const { lines, end } of said.reverse()) {
    for (let index = lines.length - 1; index >= 0 && found.length < PER_CHAT; index -= 1) {
      const { at, messages } = lines[index];
      if (at >= end || !messages.some((message) => pattern.test(message.text))) {
        continue;
      }
      for (const message of showAttachments(showUserTask(messages, chat.record)).reverse()) {
        if ((message.role !== "user" && message.role !== "assistant") || seen.has(message.id) || found.length >= PER_CHAT) {
          continue;
        }
        const flat = message.text.replace(/\s+/g, " ").trim();
        const hit = flat.toLowerCase().indexOf(needle);
        if (hit < 0) {
          continue;
        }
        seen.add(message.id);
        found.push({
          workspaceId: chat.workspaceId,
          runId: chat.record.id,
          messageId: message.id,
          role: message.role,
          ts: message.ts ?? null,
          snippet: snippet(flat, hit, needle.length),
        });
      }
    }
  }
  return found;
}

/**
 * The query as a message holds it. ASCII letters match in either case, as
 * does any other letter in the cases the query's own has.
 */
function wordsPattern(query) {
  let source = "";
  for (const char of query) {
    const forms = new Set([char, char.toLowerCase(), char.toUpperCase()].filter((form) => [...form].length === 1));
    source += `(?:${[...forms].map((form) => form.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&")).join("|")})`;
  }
  return new RegExp(source);
}

// What was said in a chat, oldest file first: `[{ lines, end }]`, or null when
// the time ran out. A Codex fork shows its parent's history up to `end` first;
// message ids count bytes across both.
async function readChat(chat, home, { deadline, turn, used, progress }) {
  const backend = chat.record.backend || "claude";
  let segments = [{ file: chat.file, end: Infinity }];
  if (backend === "codex") {
    // Where a rollout forked from never changes.
    segments = kept.get(chat.file)?.segments ?? codexLineage(chat.file, home).map((segment) => (segment.file === chat.file ? segments[0] : segment));
  }
  const said = [];
  let base = 0;
  for (const { file, end } of segments) {
    used.add(file);
    while (reading.has(file)) {
      await reading.get(file);
    }
    const read = readSaid(file, { backend, base, deadline, turn, progress, segments: file === chat.file ? segments : undefined });
    reading.set(file, read.catch(() => {})); // a second search reads it again and gets the error itself
    let entry;
    try {
      entry = await read;
    } finally {
      reading.delete(file);
    }
    if (!entry.whole) {
      return null;
    }
    said.push({ lines: entry.open ? [...entry.lines, entry.open] : entry.lines, end });
    base += end;
  }
  return said;
}

/**
 * Brings `kept` up to date with a session file: `lines` ({ at, messages }) hold
 * what the user and the agent said, `next` is the first byte not read yet,
 * `open` the last line while it has no newline, and `whole` is false when the
 * time ran out first.
 */
async function readSaid(file, { backend, base, deadline, turn, progress, segments }) {
  const stat = fs.statSync(file);
  let entry = kept.get(file);
  if (entry?.whole && entry.ino === stat.ino && entry.size === stat.size && entry.mtimeMs === stat.mtimeMs) {
    return entry;
  }
  const handle = await fs.promises.open(file, "r");
  try {
    const rewritten = !entry || entry.ino !== stat.ino || stat.size < entry.size
      || (stat.size === entry.size && stat.mtimeMs !== entry.mtimeMs)
      || !(await edges(handle, entry.next)).equals(entry.edges);
    if (rewritten) {
      entry = { lines: [], bytes: 0, next: 0, passing: false, segments };
      kept.set(file, entry);
    }
    Object.assign(entry, { ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs, open: null, whole: false });
    entry.segments ??= segments;
    let buffer = Buffer.allocUnsafe(Math.min(CHUNK, stat.size - entry.next));
    let filled = 0;
    const add = (from, to) => {
      const line = saidIn(buffer.subarray(from, to), entry.next + from, { backend, base });
      if (line) {
        entry.bytes += line.messages.reduce((sum, { text }) => sum + MESSAGE_BYTES + text.length * (/[^\0-\xff]/.test(text) ? 2 : 1), 0);
      }
      return line;
    };
    while (entry.next + filled < stat.size && Date.now() <= deadline) {
      if (filled === buffer.length) { // one line longer than the buffer
        buffer = Buffer.concat([buffer], Math.min(buffer.length * 2, LONGEST_LINE));
      }
      const { bytesRead } = await handle.read(buffer, filled, Math.min(buffer.length - filled, stat.size - entry.next - filled), entry.next + filled);
      if (bytesRead === 0) {
        throw new Error(`${file} is shorter than the ${stat.size} bytes it had`);
      }
      let search = filled;
      filled += bytesRead;
      let start = 0;
      for (let newline; (newline = buffer.subarray(0, filled).indexOf(0x0a, search)) >= 0; search = start) {
        const line = entry.passing ? null : add(start, newline);
        if (line) {
          entry.lines.push(line);
        }
        entry.passing = false;
        start = newline + 1;
        if (turn.over()) await turn.next();
      }
      if (entry.passing || (start === 0 && filled === LONGEST_LINE)) {
        entry.passing = true;
        start = filled;
      }
      buffer.copy(buffer, 0, start, filled);
      entry.next += start;
      progress.read += start;
      filled -= start;
    }
    entry.whole = entry.next + filled >= stat.size;
    if (entry.whole && filled) {
      entry.open = add(0, filled);
    }
    entry.edges = await edges(handle, entry.next);
    return entry;
  } catch (error) {
    kept.delete(file); // half read: the next search starts it over
    throw error;
  } finally {
    await handle.close();
  }
}

// The bytes at a file's start and just before `end`.
async function edges(handle, end) {
  const length = Math.min(EDGE, end);
  const buffer = Buffer.alloc(length * 2);
  await handle.read(buffer, 0, length, 0);
  await handle.read(buffer, length, length, end - length);
  return buffer;
}

// What the user or the agent said on one line, or null.
function saidIn(bytes, at, { backend, base }) {
  if (!SAYS[backend](bytes.latin1Slice(0, Math.min(HEAD, bytes.length)))) {
    return null;
  }
  const reader = READERS[backend]({});
  reader.addLine(bytes.toString("utf8"), base + at);
  const messages = reader.messages
    .filter((message) => message.role === "user" || message.role === "assistant")
    .map(({ id, role, ts, text }) => ({ id, role, ts, text: String(text || "") }));
  return messages.length ? { at, messages } : null;
}

// Drops the oldest files past KEEP_BYTES. True when it dropped any.
function dropOldest() {
  let bytes = 0;
  for (const entry of kept.values()) {
    bytes += entry.bytes;
  }
  if (bytes <= KEEP_BYTES) {
    return false;
  }
  for (const [file, entry] of [...kept].sort(([, a], [, b]) => a.mtimeMs - b.mtimeMs)) {
    if (bytes <= KEEP_BYTES) break;
    bytes -= entry.bytes;
    kept.delete(file);
  }
  return true;
}

// The words around the match, cut at spaces.
function snippet(flat, at, length) {
  let start = Math.max(0, at - BEFORE);
  if (start > 0) {
    const space = flat.indexOf(" ", start);
    if (space >= 0 && space < at) start = space + 1;
  }
  let end = Math.min(flat.length, at + length + AFTER);
  if (end < flat.length) {
    const space = flat.lastIndexOf(" ", end);
    if (space > at + length) end = space;
  }
  return `${start > 0 ? "…" : ""}${flat.slice(start, end)}${end < flat.length ? "…" : ""}`;
}
