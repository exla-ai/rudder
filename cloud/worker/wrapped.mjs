// Rudder Wrapped: one year of this home's agent work, for the full-screen
// story in Settings (cloud/app/wrapped.js).
//
// It reads the same local session logs as spend-usage.mjs (Claude Code,
// Codex, Antigravity, OpenCode) plus the Git history of the home's repos.
// Logs on a busy home run to many gigabytes, so the first build scans every
// file once in the background and keeps a small summary per file in
// ~/.rudder/wrapped/files.json; later opens read only files that changed.
// Summaries keep activity in 15-minute buckets of absolute time, so one scan
// serves any year and any time zone the app asks for.
//
// Only counts leave this module. The app shows the user their own prompts'
// top words and their first prompt of the year; the cloud keeps just the
// numeric fingerprint (twin matching and ranks, cloud/src/wrapped.ts).

import { execFile } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import { promisify } from "node:util";

import { estimatePlanMonthlyUsd, modelApiRate } from "./spend-usage.mjs";

const execFileAsync = promisify(execFile);

const SUMMARY_VERSION = 5;
const QUARTER_MS = 15 * 60_000;
// Two events in one session closer than this count as one stretch of work.
const ACTIVE_GAP_MS = 10 * 60_000;
// A built profile is reused this long before the logs are read again.
const FRESH_MS = 10 * 60_000;
const HARNESSES = ["claude", "codex", "antigravity", "opencode"];

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? Math.max(0, v) : 0);

/* Prompts ---------------------------------------------------------------- */

// Messages in a user turn that a person did not type: Rudder's own handoffs
// and gates, compaction summaries, and harness notices.
const AUTOMATED = [
  /^Objective:\s*Self-RSI request/i,
  /^Rudder handoff:/i,
  /^Completion gate requires/i,
  /^This session is being continued/i,
  /^Caveat:/,
  /^\[Request interrupted/,
  /^# AGENTS\.md instructions/,
  /^Resuming from a compaction/i,
  // Rudder's sign-in and model checks, and its title and summary helpers.
  /^"?Reply with (exactly|just)\b/i,
  /^What is 17 times 3\?/,
  /^Find the probe server/i,
  /^Summarize this coding agent/i,
  /^Write a (clear, concrete )?\d+-\d+ word/i,
  /^Rudder restarted this machine/i,
  /^You are answering a quick `\/btw`/,
  // A monitor or reminder firing the text it was given, again and again.
  /^Scheduled\b/,
  // One agent's message to another, delivered as a turn.
  /^Another Claude session sent a message/i,
  /<teammate-message\b/,
];

// Longer prompts are mostly pasted logs or specs written elsewhere: they count
// as prompts, but their words stay out of "words you typed".
const TYPED_WORDS_MAX = 600;

/** The words a person typed, from one user message, or null when nobody typed it. */
export function personText(raw) {
  let t = String(raw ?? "");
  const request = t.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/);
  if (request) t = request[1];
  t = t.trim();
  if (!t || t.startsWith("<")) return null;
  if (AUTOMATED.some((re) => re.test(t))) return null;
  // Pasted material is not the person's own words.
  t = t.replace(/<pasted_content[^>]*>[\s\S]*?<\/pasted_content[^>]*>/g, " ");
  // Rudder's task framing around the first message of a chat.
  t = t.replace(/^Objective:\s*/i, "").replace(/\s*Done when:[\s\S]*$/i, "");
  t = t.replace(/\s*Attached files:[\s\S]*$/i, "");
  t = t.trim();
  return t || null;
}

const STOPWORDS = new Set(`
a about above after again all also am an and any are aren as at be because been before being below between both but by can
cannot could did didn do does doesn doing don done down during each else even ever every few for from further get gets got
had hadn has hasn have haven having he her here hers herself him himself his how however i if in into is isn it its itself
just let lets like make me more most much must my myself need no nor not now of off on once one only or other our ours
ourselves out over own same see she should shouldn so some such than that thats the their theirs them themselves then
there these they thing things this those through to too under until up upon us use used using very want was wasn way we
were weren what whats when where which while who whom why will with won would wouldn yeah yes yet you your yours yourself
im ive id ill youre dont cant wont isnt its okay ok sure also into onto via per etc really still well
yea yep nope hmm gonna wanna kinda maybe actually basically something anything everything think know going right good great lol pls plz
`.split(/\s+/).filter(Boolean));

function promptWords(text) {
  const clean = text.replace(/https?:\/\/\S+/g, " ").replace(/\S*[/\\]\S*/g, " ");
  return clean.toLowerCase().match(/[\p{L}][\p{L}\p{N}'’-]*/gu) ?? [];
}

/* Tools ------------------------------------------------------------------- */

/** shell | edit | read | web | agent | mcp | plan | other */
export function toolKind(name, input) {
  const n = String(name || "");
  if (n.startsWith("mcp__") || n === "call_mcp_tool") return "mcp";
  const l = n.toLowerCase();
  if (l === "exec" && typeof input === "string" && input.includes("*** Begin Patch")) return "edit";
  if (["bash", "exec", "shell", "exec_command", "run_command", "local_shell", "bashoutput", "write_stdin"].includes(l)) return "shell";
  if (["edit", "multiedit", "write", "notebookedit", "apply_patch", "write_file", "edit_file", "replace_file_content", "multi_replace_file_content", "write_to_file"].includes(l)) return "edit";
  if (["read", "grep", "glob", "ls", "read_file", "view_file", "list_dir", "grep_search", "find_by_name", "view", "search"].includes(l)) return "read";
  if (["websearch", "webfetch", "web_search", "web_fetch", "read_url_content", "search_web", "browser"].includes(l)) return "web";
  if (["agent", "task", "spawn_agent", "send_message", "send_input", "wait", "wait_agent", "close_agent"].includes(l)) return "agent";
  if (["todowrite", "update_plan", "update_steps", "manage_task", "exitplanmode", "enterplanmode"].includes(l)) return "plan";
  return "other";
}

const lineCount = (s) => (typeof s === "string" && s.length ? s.split("\n").length : 0);

/** Lines an edit or write call puts into files. */
export function linesWritten(name, input) {
  const l = String(name || "").toLowerCase();
  if (typeof input === "string") {
    if (!input.includes("*** Begin Patch")) return 0;
    return input.split("\n").filter((x) => x.startsWith("+") && !x.startsWith("+++")).length;
  }
  if (!input || typeof input !== "object") return 0;
  if (l === "multiedit" && Array.isArray(input.edits)) return input.edits.reduce((n, e) => n + lineCount(e?.new_string), 0);
  if (l === "multi_replace_file_content" && Array.isArray(input.ReplacementChunks)) {
    return input.ReplacementChunks.reduce((n, c) => n + lineCount(c?.ReplacementContent), 0);
  }
  for (const key of ["new_string", "content", "new_source", "CodeContent", "ReplacementContent", "code_edit", "file_text", "contents"]) {
    if (typeof input[key] === "string") return lineCount(input[key]);
  }
  return 0;
}

/* One file's summary ---------------------------------------------------- */

function newSummary(harness, file, stat) {
  return {
    v: SUMMARY_VERSION,
    mt: stat.mtimeMs,
    sz: stat.size,
    h: harness,
    sub: file.includes(`${path.sep}subagents${path.sep}`) ? 1 : 0,
    // 1 for Rudder's own helper sessions and sign-in checks: their tokens are
    // real spend, but they are not chats a person had.
    bg: 0,
    np: 0, // prompts a person typed
    cwd: "",
    q: {}, // quarter index -> [tokens, cost in micro-USD, calls, prompts]
    m: {}, // model -> [tokens, cost micro-USD, calls]
    t: {}, // tool kind -> calls
    ln: 0, // lines written by edit/write tools
    pw: 0, // words in prompts
    pl: 0, // words in the longest prompt
    pq: 0, // prompts that ask a question
    pp: 0, // prompts that say please
    pt: 0, // prompts that say thanks
    w: {}, // top prompt words -> count
    fp: null, // [ms, text] the file's first prompt
    act: 0, // active ms
    iv: [], // stretches of work, [start s, end s]
    first: 0,
    last: 0,
    times: [], // event times, dropped before saving
    seen: new Set(), // prompt texts, dropped before saving
  };
}

function bucket(s, ms) {
  const k = Math.floor(ms / QUARTER_MS);
  let b = s.q[k];
  if (!b) {
    b = [0, 0, 0, 0];
    s.q[k] = b;
  }
  return b;
}

function addCall(s, ms, model, provider, usage) {
  if (!Number.isFinite(ms)) return;
  const rate = modelApiRate(model, provider);
  const tokens = usage.input + usage.output + usage.cacheWrite + usage.cacheRead;
  const cost = Math.round(usage.input * rate.input + usage.output * rate.output + usage.cacheWrite * rate.cacheWrite + usage.cacheRead * rate.cacheRead);
  const b = bucket(s, ms);
  b[0] += tokens;
  b[1] += cost;
  b[2] += 1;
  const m = s.m[model] || (s.m[model] = [0, 0, 0]);
  m[0] += tokens;
  m[1] += cost;
  m[2] += 1;
  s.times.push(ms);
}

function addPrompt(s, ms, raw) {
  if (!Number.isFinite(ms) || s.sub) return;
  const text = personText(raw);
  if (!text) return;
  const all = promptWords(text);
  bucket(s, ms)[3] += 1;
  s.times.push(ms);
  s.np += 1;
  // The same text sent again (a retry, a copied steer) adds no new words.
  const fresh = !s.seen.has(text);
  s.seen.add(text);
  const words = fresh && all.length <= TYPED_WORDS_MAX ? all : [];
  s.pw += words.length;
  if (words.length > s.pl) s.pl = words.length;
  if (/\?\s*$/.test(text)) s.pq += 1;
  if (/\bplease\b|\bpls\b|\bplz\b/i.test(text)) s.pp += 1;
  if (/\bthank(s| you)?\b|\bthx\b|\bty\b/i.test(text)) s.pt += 1;
  for (const w of words) {
    const word = w.replace(/['’-]+$/g, "");
    if (word.length < 3 || STOPWORDS.has(word.replace(/['’]/g, ""))) continue;
    s.w[word] = (s.w[word] || 0) + 1;
  }
  if (!s.fp || ms < s.fp[0]) s.fp = [ms, text.replace(/\s+/g, " ").slice(0, 160)];
}

function addTool(s, name, input) {
  const kind = toolKind(name, input);
  s.t[kind] = (s.t[kind] || 0) + 1;
  if (kind === "edit") s.ln += linesWritten(name, input);
}

function finish(s) {
  const times = s.times.sort((a, b) => a - b);
  // Stretches of work: events closer than ACTIVE_GAP_MS belong to one, and
  // each lasts at least a minute.
  const iv = [];
  for (const t of times) {
    const last = iv[iv.length - 1];
    if (last && t - last[1] <= ACTIVE_GAP_MS) last[1] = t;
    else iv.push([t, t]);
  }
  s.iv = iv.map(([a, b]) => [Math.round(a / 1000), Math.round(Math.max(b, a + 60_000) / 1000)]);
  s.act = s.iv.reduce((n, [a, b]) => n + (b - a) * 1000, 0);
  if (!s.sub && s.np === 0) s.bg = 1;
  s.first = times[0] || 0;
  s.last = times[times.length - 1] || 0;
  delete s.times;
  delete s.seen;
  // Keep the words worth ranking: the 40 most used in this file.
  s.w = Object.fromEntries(Object.entries(s.w).sort((a, b) => b[1] - a[1]).slice(0, 40));
  return s;
}

async function eachLine(file, onLine) {
  const stream = fs.createReadStream(file, { encoding: "utf8" });
  const rl = readline.createInterface({ input: stream, crlfDelay: Number.POSITIVE_INFINITY });
  try {
    for await (const line of rl) onLine(line);
  } finally {
    rl.close();
    stream.destroy();
  }
}

async function summarizeClaude(file, stat) {
  const s = newSummary("claude", file, stat);
  const calls = new Map(); // message id + request id -> call
  const tools = new Set();
  let probe = false;
  await eachLine(file, (line) => {
    const isAssistant = line.includes('"type":"assistant"');
    const isUser = !isAssistant && line.includes('"type":"user"') && !line.includes('"tool_result"');
    if (!isAssistant && !isUser) return;
    let row;
    try { row = JSON.parse(line); } catch { return; }
    if (typeof row?.cwd === "string" && row.cwd) {
      if (row.cwd.includes("rudder-probe")) probe = true;
      if (!s.cwd) s.cwd = row.cwd;
    }
    // Rudder's titles, summaries and checks run through the SDK; people chat in the CLI.
    if (row?.entrypoint === "sdk-cli") s.bg = 1;
    const ms = Date.parse(String(row?.timestamp ?? ""));
    if (row?.type === "user") {
      if (row.isMeta || row.isSidechain) return;
      const c = row.message?.content;
      const text = typeof c === "string" ? c : Array.isArray(c) ? c.filter((x) => x?.type === "text").map((x) => x.text).join("\n") : "";
      if (text) addPrompt(s, ms, text);
      return;
    }
    if (row?.type !== "assistant") return;
    const msg = row.message;
    const model = String(msg?.model ?? "unknown");
    if (model === "<synthetic>") return;
    for (const block of Array.isArray(msg?.content) ? msg.content : []) {
      if (block?.type !== "tool_use") continue;
      const id = block.id || `${msg.id}:${tools.size}`;
      if (tools.has(id)) continue;
      tools.add(id);
      addTool(s, block.name, block.input);
    }
    const usage = msg?.usage;
    if (!usage || typeof usage !== "object") return;
    const key = msg.id && row.requestId ? `${msg.id}:${row.requestId}` : `line:${calls.size}`;
    const prev = calls.get(key);
    calls.set(key, {
      ms: prev?.ms ?? ms,
      model,
      usage: {
        input: num(usage.input_tokens),
        output: num(usage.output_tokens),
        cacheWrite: num(usage.cache_creation_input_tokens),
        cacheRead: num(usage.cache_read_input_tokens),
      },
    });
  });
  if (probe) return null;
  for (const c of calls.values()) addCall(s, c.ms, c.model, "claude", c.usage);
  return finish(s);
}

async function summarizeCodex(file, stat) {
  const s = newSummary("codex", file, stat);
  let model = "unknown";
  let prev = { input: 0, cached: 0, output: 0 };
  await eachLine(file, (line) => {
    let row;
    try { row = JSON.parse(line); } catch { return; }
    const p = row?.payload;
    const ms = Date.parse(String(row?.timestamp ?? ""));
    if (row?.type === "session_meta") {
      if (typeof p?.cwd === "string") s.cwd = p.cwd;
      if ((p?.source && typeof p.source === "object" && p.source.subagent) || p?.thread_source === "subagent") s.sub = 1;
      // `codex exec` is how Rudder checks a sign-in; people chat in the TUI.
      if (p?.source === "exec") s.bg = 1;
    } else if (row?.type === "turn_context") {
      if (typeof p?.model === "string") model = p.model;
      if (typeof p?.cwd === "string" && !s.cwd) s.cwd = p.cwd;
    } else if (row?.type === "response_item") {
      if (p?.type === "message" && p.role === "user" && Array.isArray(p.content)) {
        const text = p.content.filter((c) => c?.type === "input_text").map((c) => c.text).join("\n");
        if (text) addPrompt(s, ms, text);
      } else if (p?.type === "function_call") {
        let args = p.arguments;
        try { args = JSON.parse(args); } catch { /* the raw string */ }
        addTool(s, p.name, args);
      } else if (p?.type === "custom_tool_call") {
        // Codex's exec tool runs a script that calls the real tools (tools.exec_command(...), tools.apply_patch(...)).
        const inner = p.name === "exec" && typeof p.input === "string" ? [...p.input.matchAll(/\btools\.(\w+)\(/g)].map((m) => m[1]) : [];
        if (inner.length) {
          let patch = p.input;
          for (const name of inner) {
            addTool(s, name, name === "apply_patch" ? patch : null);
            if (name === "apply_patch") patch = null; // one script's patch lines count once
          }
        } else {
          addTool(s, p.name, p.input);
        }
      } else if (p?.type === "local_shell_call") {
        addTool(s, "local_shell", null);
      } else if (p?.type === "web_search_call") {
        addTool(s, "web_search", null);
      }
    } else if (row?.type === "event_msg" && p?.type === "token_count") {
      const total = p?.info?.total_token_usage;
      if (!total || typeof total !== "object") return;
      const cur = { input: num(total.input_tokens), cached: num(total.cached_input_tokens), output: num(total.output_tokens) };
      const base = cur.input < prev.input || cur.output < prev.output ? { input: 0, cached: 0, output: 0 } : prev;
      const dIn = cur.input - base.input;
      const dCached = cur.cached - base.cached;
      const dOut = cur.output - base.output;
      prev = cur;
      if (dIn <= 0 && dOut <= 0) return;
      addCall(s, ms, model, "codex", {
        input: Math.max(0, dIn - Math.max(0, dCached)),
        output: Math.max(0, dOut),
        cacheWrite: 0,
        cacheRead: Math.max(0, dCached),
      });
    }
  });
  return finish(s);
}

async function summarizeAntigravity(file, stat) {
  const s = newSummary("antigravity", file, stat);
  await eachLine(file, (line) => {
    const isPlanner = line.includes('"PLANNER_RESPONSE"');
    const isUser = !isPlanner && line.includes('"USER_INPUT"');
    if (!isPlanner && !isUser) return;
    let row;
    try { row = JSON.parse(line); } catch { return; }
    const ms = Date.parse(String(row?.created_at ?? ""));
    if (row?.type === "USER_INPUT") {
      if (row.source === "USER_EXPLICIT") addPrompt(s, ms, row.content);
      return;
    }
    if (row?.type !== "PLANNER_RESPONSE") return;
    for (const call of Array.isArray(row.tool_calls) ? row.tool_calls : []) {
      let args = call?.args;
      if (typeof args === "string") {
        try { args = JSON.parse(args); } catch { /* the raw string */ }
      }
      addTool(s, call?.name, args);
    }
    const usage = { input: num(row.input_tokens), output: num(row.output_tokens), cacheWrite: 0, cacheRead: num(row.cache_read_tokens) };
    if (usage.input + usage.output + usage.cacheRead <= 0) return;
    addCall(s, ms, String(row.model || "gemini-4-carbon"), "antigravity", usage);
  });
  return finish(s);
}

/** OpenCode keeps one SQLite database: one summary per session in it. */
async function summarizeOpencode(dbPath) {
  try {
    await fsp.access(dbPath, fs.constants.R_OK);
  } catch {
    return [];
  }
  const query = `SELECT m.session_id AS s, m.time_created AS t, json_extract(m.data, '$.role') AS role, json_extract(m.data, '$.modelID') AS model,
    json_extract(m.data, '$.tokens.input') AS i, json_extract(m.data, '$.tokens.output') AS o, json_extract(m.data, '$.tokens.cache.read') AS cr, json_extract(m.data, '$.tokens.cache.write') AS cw,
    (SELECT json_extract(p.data, '$.text') FROM part p WHERE p.message_id = m.id AND json_extract(p.data, '$.type') = 'text' LIMIT 1) AS text
    FROM message m;`;
  const { stdout } = await execFileAsync("sqlite3", ["-readonly", "-json", dbPath, query], { timeout: 60_000, maxBuffer: 256 * 1024 * 1024 });
  const bySession = new Map();
  const stat = { mtimeMs: 0, size: 0 };
  for (const r of JSON.parse(stdout || "[]")) {
    const id = String(r.s || "opencode");
    let s = bySession.get(id);
    if (!s) {
      s = newSummary("opencode", `${dbPath}#${id}`, stat);
      bySession.set(id, s);
    }
    const ms = Number(r.t || 0);
    if (r.role === "user") {
      if (typeof r.text === "string") addPrompt(s, ms, r.text);
    } else if (r.role === "assistant") {
      const usage = { input: num(Number(r.i)), output: num(Number(r.o)), cacheWrite: num(Number(r.cw)), cacheRead: num(Number(r.cr)) };
      if (usage.input + usage.output + usage.cacheRead > 0) addCall(s, ms, String(r.model || "opencode"), "opencode", usage);
    }
  }
  return [...bySession.values()].map(finish);
}

/* Scanning ---------------------------------------------------------------- */

async function listJsonl(root, depth) {
  const out = [];
  async function walk(dir, left) {
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (left > 0) await walk(full, left - 1);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        out.push(full);
      }
    }
  }
  await walk(root, depth);
  return out;
}

async function logFiles(homeDir) {
  const brainRoot = path.join(homeDir, ".gemini", "antigravity-cli", "brain");
  const agy = [];
  for (const b of await fsp.readdir(brainRoot, { withFileTypes: true }).catch(() => [])) {
    if (b.isDirectory()) agy.push(path.join(brainRoot, b.name, ".system_generated", "logs", "transcript.jsonl"));
  }
  return [
    ...(await listJsonl(path.join(homeDir, ".claude", "projects"), 3)).map((file) => ({ file, read: summarizeClaude })),
    ...(await listJsonl(path.join(homeDir, ".codex", "sessions"), 4)).map((file) => ({ file, read: summarizeCodex })),
    ...agy.map((file) => ({ file, read: summarizeAntigravity })),
  ];
}

/** Commits this home's Git identity made in `year`, across the repos in codeDir. */
export async function gitYear({ codeDir, year, homeDir }) {
  const env = { ...process.env, HOME: homeDir, GIT_TERMINAL_PROMPT: "0" };
  const email = await execFileAsync("git", ["config", "--global", "user.email"], { env }).then((r) => r.stdout.trim(), () => "");
  const out = { identity: email ? "set" : "missing", commits: 0, coAuthored: 0, repos: 0, days: {} };
  if (!email) return out;
  const since = `${year}-01-01T00:00:00Z`;
  const until = `${year + 1}-01-01T00:00:00Z`;
  // Copies of one repo share commits: each commit counts once.
  const seen = new Set();
  for (const entry of await fsp.readdir(codeDir, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(codeDir, entry.name);
    if (!fs.existsSync(path.join(dir, ".git"))) continue;
    const res = await execFileAsync("git", [
      // Branches, remote branches and tags: not jj's hidden refs, which keep every snapshot.
      "-C", dir, "log", "--branches", "--remotes", "--tags", "--no-merges", `--author=${email}`, `--since=${since}`, `--until=${until}`,
      "--format=%H %at %(trailers:key=Co-authored-by,valueonly,separator=%x1f)",
    ], { env, timeout: 60_000, maxBuffer: 64 * 1024 * 1024 }).catch(() => null);
    if (!res?.stdout) continue;
    let repoCommits = 0;
    for (const line of res.stdout.split("\n")) {
      const [sha, at, ...trailer] = line.split(" ");
      if (!sha || !at || seen.has(sha)) continue;
      seen.add(sha);
      repoCommits += 1;
      out.commits += 1;
      const day = new Date(Number(at) * 1000).toISOString().slice(0, 10);
      out.days[day] = (out.days[day] || 0) + 1;
      if (/claude|codex|gemini|anthropic|openai|copilot|cursor/i.test(trailer.join(" "))) out.coAuthored += 1;
    }
    if (repoCommits) out.repos += 1;
  }
  return out;
}

/* The profile -------------------------------------------------------------- */

function localParts(tz) {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", weekday: "short",
  });
  const cache = new Map();
  const WEEK = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return (quarter) => {
    let hit = cache.get(quarter);
    if (hit) return hit;
    const parts = Object.fromEntries(fmt.formatToParts(new Date(quarter * QUARTER_MS)).map((p) => [p.type, p.value]));
    hit = {
      year: Number(parts.year),
      month: Number(parts.month) - 1,
      day: `${parts.year}-${parts.month}-${parts.day}`,
      hour: Number(parts.hour) % 24,
      weekday: WEEK[parts.weekday],
    };
    cache.set(quarter, hit);
    return hit;
  };
}

function projectOf(cwd) {
  if (!cwd) return "";
  const root = cwd.split("/.rudder-workspaces/")[0];
  const name = path.basename(root);
  return name && name !== "/" && name !== "." && name !== "rudder" && name !== "home" ? name : "";
}

const share = (part, whole) => (whole > 0 ? part / whole : 0);
const clamp01 = (x) => Math.max(0, Math.min(1, x));

/**
 * Who this year says you are: a time of day and a way of working, from shares
 * of activity (thresholds, not ranks, so a profile alone decides it).
 */
export function archetype(p) {
  const h = p.hours;
  const total = h.reduce((a, b) => a + b, 0);
  const span = (from, to) => {
    let n = 0;
    for (let i = from; i !== to; i = (i + 1) % 24) n += h[i];
    return share(n, total);
  };
  // The part of the day with the most work per hour. Work spread evenly
  // (no part a quarter busier than the day's average) is around the clock.
  const windows = [
    ["Midnight", 22, 5, 7],
    ["Sunrise", 5, 11, 6],
    ["Daylight", 11, 17, 6],
    ["Twilight", 17, 22, 5],
  ].map(([name, from, to, hours]) => ({ name, density: span(from, to) / hours }));
  const busiest = windows.sort((a, b) => b.density - a.density)[0];
  let time = busiest.density * 24 < 1.25 ? "Around-the-Clock" : busiest.name;
  if (p.weekendShare >= 0.4) time = "Weekend";

  const hs = HARNESSES.map((k) => share(p.harness[k].calls, p.totals.calls)).sort((a, b) => b - a);
  const avgWords = share(p.totals.words, p.totals.prompts);
  const scores = {
    Conductor: clamp01((p.avgParallel - 1.5) / 3),
    Polyglot: hs[1] >= 0.2 ? clamp01(hs[1] / 0.4) : 0,
    Architect: clamp01((avgWords - 35) / 60),
    Marathoner: clamp01((p.longestSession.minutes - 120) / 360),
    Sprinter: p.totals.prompts >= 50 && avgWords <= 14 ? clamp01((15 - avgWords) / 10) : 0,
  };
  const [style, score] = Object.entries(scores).sort((a, b) => b[1] - a[1])[0];
  const who = score >= 0.25 ? style : "Builder";
  return { time, style: who, name: `The ${time} ${who}` };
}

/** The numbers twin matching compares, each in 0..1 (cloud/src/wrapped.ts). */
export function fingerprint(p) {
  const h = p.hours;
  const total = h.reduce((a, b) => a + b, 0);
  const span = (from, to) => {
    let n = 0;
    for (let i = from; i !== to; i = (i + 1) % 24) n += h[i];
    return share(n, total);
  };
  const tools = Object.values(p.totals.tools).reduce((a, b) => a + b, 0);
  const t = (k) => share(p.totals.tools[k] || 0, tools);
  const perDay = share(p.totals.tokens.total, p.totals.activeDays);
  return [
    ...HARNESSES.map((k) => share(p.harness[k].calls, p.totals.calls)),
    span(22, 5), span(5, 11), span(11, 17), span(17, 22),
    p.weekendShare,
    clamp01((p.avgParallel - 1) / 5),
    clamp01((Math.log10(perDay + 1) - 4) / 5),
    clamp01(share(p.totals.words, p.totals.prompts) / 80),
    t("shell"), t("edit"), t("read"), t("web") + t("agent") + t("mcp"),
  ].map((x) => Math.round(x * 1000) / 1000);
}

/** Aggregate file summaries into the year's profile, in the viewer's time zone. */
export function buildProfile({ summaries, git, year, tz, plans, now = Date.now() }) {
  const parts = localParts(tz);
  const dayOf = (ms) => parts(Math.floor(ms / QUARTER_MS)).day;
  const harness = Object.fromEntries(HARNESSES.map((k) => [k, { sessions: 0, prompts: 0, calls: 0, tokens: 0, cost: 0 }]));
  const days = new Map(); // day -> { prompts, calls, tokens, cost, sessions:Set }
  const months = Array.from({ length: 12 }, () => ({ prompts: 0, calls: 0, tokens: 0, cost: 0 }));
  const hours = Array(24).fill(0);
  const promptHours = Array(24).fill(0);
  const weekdays = Array(7).fill(0);
  const models = new Map();
  const projects = new Map();
  const words = new Map();
  const tools = {};
  const edges = []; // [second, +1|-1] for every stretch of work, for agents at once
  const totals = {
    prompts: 0, words: 0, questions: 0, please: 0, thanks: 0, longestPrompt: 0, calls: 0, sessions: 0, subagents: 0,
    background: 0, linesWritten: 0, cost: 0, tokens: { total: 0 }, agentMinutes: 0,
  };
  let longest = { minutes: 0, project: "", harness: "", day: "" };
  let firstPrompt = null;
  const yearStart = Date.UTC(year, 0, 1) - 14 * 3_600_000;
  const yearEnd = Date.UTC(year + 1, 0, 1) + 14 * 3_600_000;

  summaries.forEach((s, index) => {
    if (s.last < yearStart || s.first > yearEnd) return;
    // People's sessions shape the clock, days and projects; Rudder's own
    // helper sessions add only their spend.
    const person = !s.bg;
    let inYear = false;
    let prompts = 0;
    for (const [key, b] of Object.entries(s.q)) {
      const quarter = Number(key);
      const at = parts(quarter);
      if (at.year !== year) continue;
      inYear = true;
      const [tokens, costMicro, c, pr] = b;
      const cost = costMicro / 1_000_000;
      let d = days.get(at.day);
      if (!d) {
        d = { prompts: 0, calls: 0, tokens: 0, cost: 0, sessions: new Set() };
        days.set(at.day, d);
      }
      d.tokens += tokens;
      d.cost += cost;
      const m = months[at.month];
      m.tokens += tokens;
      m.cost += cost;
      const hb = harness[s.h];
      hb.tokens += tokens;
      hb.cost += cost;
      totals.tokens.total += tokens;
      totals.cost += cost;
      if (!person) continue;
      prompts += pr;
      d.prompts += pr;
      d.calls += c;
      d.sessions.add(index);
      m.prompts += pr;
      m.calls += c;
      hours[at.hour] += pr + c;
      promptHours[at.hour] += pr;
      weekdays[at.weekday] += pr + c;
      hb.calls += c;
      hb.prompts += pr;
      totals.calls += c;
      totals.prompts += pr;
    }
    if (!inYear) return;
    for (const [model, [tokens, costMicro, c]] of Object.entries(s.m)) {
      const key = `${s.h}:${model}`;
      const e = models.get(key) || { harness: s.h, model, tokens: 0, cost: 0, calls: 0 };
      e.tokens += tokens;
      e.cost += costMicro / 1_000_000;
      e.calls += c;
      models.set(key, e);
    }
    if (!person) {
      totals.background += 1;
      return;
    }
    if (s.sub) totals.subagents += 1;
    else {
      totals.sessions += 1;
      harness[s.h].sessions += 1;
    }
    for (const [a, b] of s.iv) {
      if (b * 1000 < yearStart || a * 1000 > yearEnd) continue;
      edges.push([a, 1], [b, -1]);
      totals.agentMinutes += (b - a) / 60;
    }
    for (const [kind, n] of Object.entries(s.t)) tools[kind] = (tools[kind] || 0) + n;
    totals.linesWritten += s.ln;
    totals.words += s.pw;
    totals.questions += s.pq;
    totals.please += s.pp;
    totals.thanks += s.pt;
    totals.longestPrompt = Math.max(totals.longestPrompt, s.pl);
    for (const [w, n] of Object.entries(s.w)) words.set(w, (words.get(w) || 0) + n);
    const project = projectOf(s.cwd);
    if (project) {
      const e = projects.get(project) || { name: project, minutes: 0, sessions: 0, prompts: 0, tokens: 0 };
      e.minutes += s.act / 60_000;
      e.sessions += s.sub ? 0 : 1;
      e.prompts += prompts;
      e.tokens += Object.values(s.m).reduce((n, [t]) => n + t, 0);
      projects.set(project, e);
    }
    const longestStretch = s.iv.reduce((n, [a, b]) => Math.max(n, b - a), 0) / 60;
    if (!s.sub && longestStretch > longest.minutes) {
      longest = { minutes: Math.round(longestStretch), project, harness: s.h, day: s.first ? dayOf(s.first) : "" };
    }
    if (s.fp && parts(Math.floor(s.fp[0] / QUARTER_MS)).year === year && (!firstPrompt || s.fp[0] < firstPrompt.at)) {
      firstPrompt = { at: s.fp[0], text: s.fp[1], harness: s.h, project, day: dayOf(s.fp[0]) };
    }
  });

  const dayList = [...days.entries()]
    .filter(([, d]) => d.prompts + d.calls > 0)
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([day, d]) => ({ day, prompts: d.prompts, calls: d.calls, tokens: d.tokens, cost: Math.round(d.cost * 100) / 100, sessions: d.sessions.size }));
  // The longest run of calendar days with work on each.
  let longestStreak = 0;
  let run = 0;
  let prev = null;
  for (const { day } of dayList) {
    const t = Date.parse(`${day}T12:00:00Z`);
    run = prev != null && t - prev === 86_400_000 ? run + 1 : 1;
    longestStreak = Math.max(longestStreak, run);
    prev = t;
  }
  // Agents at work at once: a sweep over every stretch of work.
  edges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let live = 0;
  let busySeconds = 0;
  let agentSeconds = 0;
  let last = null;
  let peak = { count: 0, day: "", hour: 0 };
  for (const [t, step] of edges) {
    if (last != null && live > 0) {
      busySeconds += t - last;
      agentSeconds += live * (t - last);
    }
    live += step;
    last = t;
    if (live > peak.count) {
      const at = parts(Math.floor((t * 1000) / QUARTER_MS));
      peak = { count: live, day: at.day, hour: at.hour };
    }
  }
  const avgParallel = busySeconds > 0 ? agentSeconds / busySeconds : 0;
  const biggest = dayList.reduce((best, d) => (!best || d.prompts > best.prompts || (d.prompts === best.prompts && d.calls > best.calls) ? d : best), null);
  const weekendShare = share(weekdays[0] + weekdays[6], weekdays.reduce((a, b) => a + b, 0));
  const peakHour = hours.indexOf(Math.max(...hours));
  totals.tools = tools;
  totals.toolCalls = Object.values(tools).reduce((a, b) => a + b, 0);
  totals.activeDays = dayList.length;
  totals.presentHours = Math.round(busySeconds / 3600);
  totals.agentHours = Math.round(totals.agentMinutes / 60);
  delete totals.agentMinutes;
  totals.cost = Math.round(totals.cost * 100) / 100;
  for (const k of HARNESSES) harness[k].cost = Math.round(harness[k].cost * 100) / 100;

  const profile = {
    year,
    tz,
    generatedAt: new Date(now).toISOString(),
    firstDay: dayList[0]?.day ?? null,
    lastDay: dayList[dayList.length - 1]?.day ?? null,
    totals,
    harness,
    models: [...models.values()].sort((a, b) => b.calls - a.calls).slice(0, 8).map((m) => ({ ...m, cost: Math.round(m.cost * 100) / 100 })),
    days: dayList,
    months: months.map((m) => ({ ...m, cost: Math.round(m.cost * 100) / 100 })),
    hours,
    promptHours,
    weekdays,
    peakHour,
    weekendShare: Math.round(weekendShare * 1000) / 1000,
    streak: longestStreak,
    peakParallel: peak,
    avgParallel: Math.round(avgParallel * 100) / 100,
    biggestDay: biggest,
    longestSession: longest,
    projects: [...projects.values()].sort((a, b) => b.minutes - a.minutes).slice(0, 8).map((p) => ({ ...p, minutes: Math.round(p.minutes) })),
    projectCount: projects.size,
    words: [...words.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([word, count]) => ({ word, count })),
    firstPrompt,
    git,
    plans,
  };
  profile.archetype = archetype(profile);
  profile.fingerprint = fingerprint(profile);
  return profile;
}

/**
 * What the signed-in plans on this home cost a month, at the list prices
 * Usage & Spend uses. Credential rows carry the plan the usage meter last saw.
 */
export function planMonthlyUsd(credentials) {
  const plans = [];
  for (const provider of HARNESSES) {
    for (const c of Array.isArray(credentials?.[provider]) ? credentials[provider] : []) {
      if (!c?.plan || (!c.ok && !c.signedIn)) continue;
      plans.push({ provider, plan: String(c.plan), monthlyUsd: estimatePlanMonthlyUsd(provider, c.plan) });
    }
  }
  return { monthlyUsd: plans.reduce((n, p) => n + p.monthlyUsd, 0), plans };
}

/* The home's builder -------------------------------------------------------- */

export function createWrapped({ homeDir, codeDir, log = () => {} }) {
  const cacheDir = path.join(homeDir, ".rudder", "wrapped");
  const cacheFile = path.join(cacheDir, "files.json");
  let summaries = null; // file -> summary
  let scan = null; // { promise, done, total, startedAt }
  let scannedAt = 0;
  let lastError = null;

  async function loadCache() {
    if (summaries) return;
    try {
      const data = JSON.parse(await fsp.readFile(cacheFile, "utf8"));
      summaries = new Map(data.v === SUMMARY_VERSION ? Object.entries(data.files) : []);
    } catch (error) {
      if (error?.code !== "ENOENT") log(`wrapped: cache unreadable, scanning again: ${error.message}`);
      summaries = new Map();
    }
  }

  async function runScan() {
    await loadCache();
    const files = await logFiles(homeDir);
    scan.total = files.length + 1;
    const next = new Map();
    for (const { file, read } of files) {
      let stat;
      try { stat = await fsp.stat(file); } catch { scan.done += 1; continue; }
      const hit = summaries.get(file);
      if (hit && hit.mt === stat.mtimeMs && hit.sz === stat.size) {
        next.set(file, hit);
      } else {
        const s = await read(file, stat);
        if (s) next.set(file, s);
      }
      scan.done += 1;
    }
    for (const s of await summarizeOpencode(path.join(homeDir, ".local", "share", "opencode", "opencode.db"))) {
      next.set(`opencode:${s.first}:${Object.keys(s.q)[0]}`, s);
    }
    scan.done += 1;
    summaries = next;
    await fsp.mkdir(cacheDir, { recursive: true });
    const tmp = `${cacheFile}.${process.pid}.tmp`;
    const persisted = Object.fromEntries([...next].filter(([file]) => !file.startsWith("opencode:")));
    await fsp.writeFile(tmp, JSON.stringify({ v: SUMMARY_VERSION, files: persisted }));
    await fsp.rename(tmp, cacheFile);
    scannedAt = Date.now();
  }

  function startScan() {
    const started = Date.now();
    scan = { done: 0, total: 0, startedAt: started };
    scan.promise = runScan().then(
      () => { log(`wrapped: read ${scan.total - 1} logs in ${Math.round((Date.now() - started) / 1000)}s`); lastError = null; scan = null; },
      (error) => { lastError = error; log(`wrapped: scan failed: ${error.message}`); scan = null; },
    );
  }

  return {
    /** { state: "building", done, total } while logs are read, then { state: "ready", profile }. */
    async get({ year, tz, plans, refresh = false }) {
      if (!Number.isInteger(year) || year < 2000 || year > 3000) throw new Error("year is required");
      new Intl.DateTimeFormat("en-US", { timeZone: tz }); // throws RangeError on an unknown zone
      if (lastError && !scan) {
        const error = lastError;
        lastError = null;
        throw error;
      }
      // Read the logs once before the first profile; after that, a stale or
      // refreshed profile reads them again in the background.
      if (!scannedAt) {
        if (!scan) startScan();
        return { state: "building", done: scan.done, total: scan.total };
      }
      if ((refresh || Date.now() - scannedAt > FRESH_MS) && !scan) startScan();
      const git = await gitYear({ codeDir, year, homeDir });
      return { state: "ready", profile: buildProfile({ summaries: [...summaries.values()], git, year, tz, plans }) };
    },
  };
}
