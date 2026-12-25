// Spend & token usage aggregation across all four harnesses (Claude Code,
// Codex, Gemini Antigravity, OpenCode) and all signed-in accounts on this home.
//
// Extra Claude/Codex accounts symlink `projects/` and `sessions/` to the main
// config dir (src/accounts.ts), so logs are scanned once per root and attributed
// to specific accounts via `<repo>/.rudder/runs/*/run.json` (`sessionId` ->
// `account`), falling back to `"main"` for standalone CLI sessions.

import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const HARNESSES = ["claude", "codex", "antigravity", "opencode"];

// Monthly subscription list prices in USD, matched from plan tier strings.
// Users can also set custom overrides in the UI, so raw plan labels are returned too.
export function estimatePlanMonthlyUsd(provider, plan) {
  const p = String(plan || "").toLowerCase().trim();
  if (!p || p === "free") return 0;
  if (provider === "claude") {
    if (p.includes("20x")) return 200;
    if (p.includes("5x") || p === "max") return 100;
    if (p.includes("team")) return 30;
    if (p.includes("enterprise")) return 60;
    if (p.includes("pro")) return 20;
    return 20;
  }
  if (provider === "codex") {
    if (p.includes("pro")) return 200;
    if (p.includes("team") || p.includes("business")) return 30;
    if (p.includes("plus")) return 20;
    return 20;
  }
  if (provider === "antigravity") {
    if (p.includes("ultra")) return 250;
    if (p.includes("pro") || p.includes("ai pro") || p.includes("one")) return 20;
    return 0;
  }
  return 0;
}

// Approximate API list rates in USD per 1M tokens: { input, output, cacheWrite, cacheRead }.
export function modelApiRate(model, provider = "") {
  const m = String(model || "").toLowerCase();
  if (m.includes("fable") || m.includes("mythos")) {
    return !m.includes("claude-") || m.includes("-5-2")
      ? { input: 8, output: 40, cacheWrite: 10, cacheRead: 0.2 }
      : { input: 10, output: 50, cacheWrite: 12.5, cacheRead: 1 };
  }
  if (m.includes("opus")) {
    if (m.includes("opus-4-1") || m.includes("opus-4-0") || m.includes("opus-4-2025") || m.includes("3-opus")) {
      return { input: 15, output: 75, cacheWrite: 18.75, cacheRead: 1.5 };
    }
    return !m.includes("claude-") || m.includes("opus-5-5")
      ? { input: 4, output: 20, cacheWrite: 5, cacheRead: 0.2 }
      : { input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 };
  }
  if (m.includes("sonnet")) {
    return !m.includes("claude-") || m.includes("sonnet-5-5")
      ? { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.1 }
      : { input: 3, output: 15, cacheWrite: 3.75, cacheRead: 0.3 };
  }
  if (m.includes("haiku")) {
    return !m.includes("claude-") || m.includes("haiku-5")
      ? { input: 0.1, output: 0.5, cacheWrite: 0.125, cacheRead: 0.01 }
      : { input: 0.8, output: 4, cacheWrite: 1, cacheRead: 0.08 };
  }
  if (m.startsWith("gpt-5") || m.startsWith("gpt-6") || m.startsWith("o3") || m.includes("codex")) {
    return { input: 2.5, output: 15, cacheWrite: 0, cacheRead: 0.25 };
  }
  if (m.startsWith("gpt-4o-mini") || m.includes("mini")) {
    return { input: 0.25, output: 2, cacheWrite: 0, cacheRead: 0.05 };
  }
  if (m.includes("gemini") || m.includes("neon") || m.includes("carbon") || m.includes("argon") || m.includes("hydrogen") || provider === "antigravity") {
    if (m.includes("flash-lite") || m.includes("lite")) {
      return { input: 0.1, output: 0.4, cacheWrite: 0, cacheRead: 0.025 };
    }
    if (m.includes("flash") || m.includes("argon")) {
      return { input: 0.3, output: 2.5, cacheWrite: 0, cacheRead: 0.075 };
    }
    // Pro / Neon / Carbon tier
    return { input: 1.25, output: 10, cacheWrite: 0, cacheRead: 0.31 };
  }
  if (provider === "claude") return { input: 3, output: 15, cacheWrite: 3.75, cacheRead: 0.3 };
  if (provider === "codex") return { input: 2.5, output: 15, cacheWrite: 0, cacheRead: 0.25 };
  return { input: 1.5, output: 8, cacheWrite: 0, cacheRead: 0.2 };
}

export function emptyTotals() {
  return { input: 0, output: 0, cacheWrite: 0, cacheRead: 0, cost: 0, cacheSavings: 0, calls: 0 };
}

function addEvent(totals, event) {
  const rate = modelApiRate(event.model, event.provider);
  totals.input += event.input;
  totals.output += event.output;
  totals.cacheWrite += event.cacheWrite;
  totals.cacheRead += event.cacheRead;
  totals.calls += 1;
  totals.cost += (
    event.input * rate.input
    + event.output * rate.output
    + event.cacheWrite * rate.cacheWrite
    + event.cacheRead * rate.cacheRead
  ) / 1_000_000;
  totals.cacheSavings += (event.cacheRead * Math.max(0, rate.input - rate.cacheRead)) / 1_000_000;
}

function localDay(ts) {
  const d = typeof ts === "number" ? new Date(ts) : new Date(String(ts));
  if (Number.isNaN(d.getTime())) return "";
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function rangeSince(range, now = new Date()) {
  const days = range === "7d" ? 7 : range === "90d" ? 90 : 30;
  const since = new Date(now);
  since.setHours(0, 0, 0, 0);
  since.setDate(since.getDate() - (days - 1));
  return since;
}

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? Math.max(0, v) : 0);

// What a log's rows add up to only changes with the log, so each parsed log is
// kept in ~/.rudder/spend/files.json, as Wrapped keeps its summaries. The first
// line signs the rest together with this parser: a damaged file, or one written
// by another version of it, is read as no cache.
const MAX_LOG_AGE_MS = 91 * 24 * 3600_000; // The longest range is 90 days.
const PARSER = fs.readFileSync(import.meta.filename);
const sign = (body) => createHash("sha256").update(PARSER).update(body).digest("hex");

async function loadParsed(cacheFile) {
  let text;
  try {
    text = await fsp.readFile(cacheFile, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return new Map();
    throw error;
  }
  const end = text.indexOf("\n");
  const body = text.slice(end + 1);
  return new Map(text.slice(0, end) === sign(body) ? Object.entries(JSON.parse(body)) : []);
}

async function saveParsed(cacheFile, parsed) {
  await fsp.mkdir(path.dirname(cacheFile), { recursive: true, mode: 0o700 });
  const tmp = `${cacheFile}.tmp`;
  const body = JSON.stringify(Object.fromEntries(parsed));
  await fsp.writeFile(tmp, `${sign(body)}\n${body}`, { mode: 0o600 });
  await fsp.rename(tmp, cacheFile);
}

/** A log's events as { id, names, rows }: names once each, a row per model call. */
function pack(id, events) {
  const names = new Map();
  const at = (name) => names.get(name) ?? (names.set(name, names.size), names.size - 1);
  const rows = [];
  for (const ev of events) {
    const ts = new Date(ev.ts).getTime();
    if (!Number.isNaN(ts)) rows.push([ts, at(ev.provider), at(ev.model), at(ev.cwd), at(ev.sessionId), ev.input, ev.output, ev.cacheWrite, ev.cacheRead]);
  }
  return { id, names: [...names.keys()], rows };
}

function unpack({ names, rows }, sinceMs) {
  return rows.filter(([ts]) => ts >= sinceMs).map(([ts, provider, model, cwd, sessionId, input, output, cacheWrite, cacheRead]) => ({
    ts, provider: names[provider], model: names[model], cwd: names[cwd], sessionId: names[sessionId], input, output, cacheWrite, cacheRead,
  }));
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

async function parseClaudeFile(file) {
  const byKey = new Map();
  const order = [];
  let idx = 0;
  await eachLine(file, (line) => {
    if (!line.includes('"assistant"')) return;
    let row;
    try { row = JSON.parse(line); } catch { return; }
    if (row?.type !== "assistant") return;
    const msg = row.message;
    const usage = msg?.usage;
    if (!usage || typeof usage !== "object") return;
    const model = String(msg.model ?? "unknown");
    if (model === "<synthetic>") return;
    const ts = String(row.timestamp ?? "");
    if (!ts) return;
    // Skip ephemeral sign-in probe runs (cwd under /tmp/rudder-probe or similar)
    const cwd = String(row.cwd ?? "");
    if (cwd.includes("rudder-probe")) return;
    const key = msg.id && row.requestId ? `${msg.id}:${row.requestId}` : `line:${idx}`;
    if (!byKey.has(key)) order.push(key);
    byKey.set(key, {
      ts,
      provider: "claude",
      model,
      cwd,
      sessionId: String(row.sessionId ?? path.basename(file, ".jsonl")),
      input: num(usage.input_tokens),
      output: num(usage.output_tokens),
      cacheWrite: num(usage.cache_creation_input_tokens),
      cacheRead: num(usage.cache_read_input_tokens),
    });
    idx += 1;
  });
  return order.map((k) => byKey.get(k)).filter(Boolean);
}

async function parseCodexFile(file) {
  const events = [];
  let cwd = "";
  let sessionId = path.basename(file, ".jsonl");
  let model = "gpt-5.4";
  let prev = { input: 0, cached: 0, output: 0 };
  await eachLine(file, (line) => {
    let row;
    try { row = JSON.parse(line); } catch { return; }
    const payload = row?.payload;
    if (row?.type === "session_meta") {
      if (typeof payload?.cwd === "string") cwd = payload.cwd;
      if (typeof payload?.id === "string") sessionId = payload.id;
    } else if (row?.type === "turn_context") {
      if (typeof payload?.model === "string") model = payload.model;
      if (typeof payload?.cwd === "string" && !cwd) cwd = payload.cwd;
    } else if (row?.type === "event_msg" && payload?.type === "token_count") {
      const total = payload?.info?.total_token_usage;
      if (!total || typeof total !== "object") return;
      const cur = {
        input: num(total.input_tokens),
        cached: num(total.cached_input_tokens),
        output: num(total.output_tokens),
      };
      const base = cur.input < prev.input || cur.output < prev.output ? { input: 0, cached: 0, output: 0 } : prev;
      const dIn = cur.input - base.input;
      const dCached = cur.cached - base.cached;
      const dOut = cur.output - base.output;
      prev = cur;
      if (dIn <= 0 && dOut <= 0) return;
      events.push({
        ts: String(row.timestamp ?? ""),
        provider: "codex",
        model,
        cwd,
        sessionId,
        input: Math.max(0, dIn - Math.max(0, dCached)),
        output: Math.max(0, dOut),
        cacheWrite: 0,
        cacheRead: Math.max(0, dCached),
      });
    }
  });
  return events;
}

async function parseAntigravityFile(file) {
  // ~/.gemini/antigravity-cli/brain/<cid>/.system_generated/logs/transcript.jsonl
  const cid = path.basename(path.resolve(file, "..", "..", ".."));
  const events = [];
  await eachLine(file, (line) => {
    if (!line.includes('"PLANNER_RESPONSE"')) return;
    let row;
    try { row = JSON.parse(line); } catch { return; }
    if (row?.type !== "PLANNER_RESPONSE") return;
    const input = num(row.input_tokens);
    const cacheRead = num(row.cache_read_tokens);
    const output = num(row.output_tokens);
    if (input <= 0 && cacheRead <= 0 && output <= 0) return;
    const ts = String(row.created_at ?? "");
    if (!ts) return;
    events.push({
      ts,
      provider: "antigravity",
      model: String(row.model || "gemini-4-carbon"),
      cwd: "",
      sessionId: cid,
      input,
      output,
      cacheWrite: 0,
      cacheRead,
    });
  });
  return events;
}

async function parseOpencodeDb(dbPath, sinceMs) {
  try {
    await fsp.access(dbPath, fs.constants.R_OK);
  } catch {
    return [];
  }
  // The rows are spread across the whole database: milliseconds from memory,
  // over 4 seconds from a cold, busy disk.
  const query = `SELECT session_id, time_created, json_extract(data, '$.modelID'), json_extract(data, '$.tokens.input'), json_extract(data, '$.tokens.output'), json_extract(data, '$.tokens.cache.read'), json_extract(data, '$.tokens.cache.write') FROM message WHERE time_created >= ${Math.floor(sinceMs)} AND json_extract(data, '$.role') = 'assistant';`;
  const { stdout } = await execFileAsync("sqlite3", ["-readonly", "-json", dbPath, query], { timeout: 60_000, maxBuffer: 256 * 1024 * 1024 });
  const rows = JSON.parse(stdout || "[]");
  return rows.map((r) => ({
    ts: new Date(Number(r.time_created || 0)).toISOString(),
    provider: "opencode",
    model: String(r["json_extract(data, '$.modelID')"] || "opencode"),
    cwd: "",
    sessionId: String(r.session_id || "opencode"),
    input: num(Number(r["json_extract(data, '$.tokens.input')"])),
    output: num(Number(r["json_extract(data, '$.tokens.output')"])),
    cacheWrite: num(Number(r["json_extract(data, '$.tokens.cache.write')"])),
    cacheRead: num(Number(r["json_extract(data, '$.tokens.cache.read')"])),
  })).filter((e) => e.input > 0 || e.output > 0 || e.cacheRead > 0);
}

/** Map sessionId -> { account, projectName } from every open project's `.rudder/runs`. */
async function buildSessionIndex(projectDirs) {
  const index = new Map();
  for (const proj of projectDirs) {
    const runsDir = path.join(proj.dir, ".rudder", "runs");
    let entries;
    try {
      entries = await fsp.readdir(runsDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const runFile = path.join(runsDir, entry.name, "run.json");
      let rec;
      try {
        rec = JSON.parse(await fsp.readFile(runFile, "utf8"));
      } catch {
        continue;
      }
      const account = rec.account && rec.account !== "main" ? String(rec.account) : "main";
      const info = { account, projectName: proj.name || path.basename(proj.dir) };
      if (rec.sessionId) index.set(String(rec.sessionId), info);
      if (Array.isArray(rec.conversations)) {
        for (const c of rec.conversations) {
          if (c?.sessionId) index.set(String(c.sessionId), { account: c.account || account, projectName: info.projectName });
        }
      }
    }
  }
  return index;
}

/**
 * Scan session logs across Claude, Codex, Antigravity, and OpenCode, join with
 * live account credentials/quotas, and return a complete spend + usage report.
 */
export async function buildSpendReport({
  range = "30d",
  homeDir = os.homedir(),
  claudeProjectsRoot,
  codexSessionsRoot,
  agyBrainRoot,
  opencodeDbPath,
  projects = [],
  credentials = {},
  quotaReport = null,
  now = new Date(),
  cacheFile = path.join(homeDir, ".rudder", "spend", "files.json"),
} = {}) {
  const validRange = range === "7d" || range === "90d" ? range : "30d";
  const since = rangeSince(validRange, now);
  const sinceMs = since.getTime();

  const claudeRoot = claudeProjectsRoot ?? path.join(homeDir, ".claude", "projects");
  const codexRoot = codexSessionsRoot ?? path.join(homeDir, ".codex", "sessions");
  const brainRoot = agyBrainRoot ?? path.join(homeDir, ".gemini", "antigravity-cli", "brain");
  const ocDb = opencodeDbPath ?? path.join(homeDir, ".local", "share", "opencode", "opencode.db");

  const sessionIndex = await buildSessionIndex(projects);

  // Discover Antigravity transcripts (1 file per brain/<cid>)
  const agyFiles = [];
  try {
    const brains = await fsp.readdir(brainRoot, { withFileTypes: true });
    for (const b of brains) {
      if (!b.isDirectory()) continue;
      agyFiles.push(path.join(brainRoot, b.name, ".system_generated", "logs", "transcript.jsonl"));
    }
  } catch { /* no agy logs */ }

  const candidates = [
    ...(await listJsonl(claudeRoot, 3)).map((file) => ({ file, parser: parseClaudeFile })),
    ...(await listJsonl(codexRoot, 4)).map((file) => ({ file, parser: parseCodexFile })),
    ...agyFiles.map((file) => ({ file, parser: parseAntigravityFile })),
  ];

  const events = [];
  const known = await loadParsed(cacheFile);
  const parsed = new Map();
  let changed = false;
  let scannedFiles = 0;
  for (const { file, parser } of candidates) {
    let stat;
    try { stat = await fsp.stat(file); } catch { continue; }
    if (stat.mtimeMs < now.getTime() - MAX_LOG_AGE_MS) continue;
    const id = `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
    let log = known.get(file);
    if (stat.mtimeMs >= sinceMs) {
      scannedFiles += 1;
      if (log?.id !== id) {
        try {
          log = pack(id, await parser(file));
        } catch (error) {
          if (error.code === "ENOENT") continue; // deleted since the listing
          throw error;
        }
        changed = true;
      }
      for (const ev of unpack(log, sinceMs)) events.push(ev);
    }
    if (log) parsed.set(file, log);
  }
  if (changed || parsed.size !== known.size) {
    // The numbers are right without it; the next report reads the logs again.
    await saveParsed(cacheFile, parsed).catch((error) => console.error(`spend: could not keep the parsed logs: ${error.message}`));
  }

  const unread = [];
  try {
    events.push(...(await parseOpencodeDb(ocDb, sinceMs)).filter((ev) => new Date(ev.ts).getTime() >= sinceMs));
  } catch (error) {
    unread.push({ provider: "opencode", error: error.killed ? "The database took over 60 seconds to answer." : String(error.stderr || error.message).trim().slice(0, 300) });
  }

  const days = new Map();
  for (let d = new Date(since); d.getTime() <= now.getTime(); d.setDate(d.getDate() + 1)) {
    const key = localDay(d);
    days.set(key, {
      day: key,
      claude: emptyTotals(),
      codex: emptyTotals(),
      antigravity: emptyTotals(),
      opencode: emptyTotals(),
      cost: 0,
      tokens: 0,
    });
  }

  const total = emptyTotals();
  const byHarness = Object.fromEntries(HARNESSES.map((h) => [h, emptyTotals()]));
  const modelsMap = new Map();
  const accountsMap = new Map();
  const projectsMap = new Map();

  // Seed accountsMap with all signed-in accounts from `credentials` + `quotaReport`
  for (const provider of HARNESSES) {
    const creds = Array.isArray(credentials?.[provider]) ? credentials[provider] : [];
    for (const c of creds) {
      if (!c.ok && !c.signedIn) continue;
      const id = c.id || "main";
      const quotaAcct = (quotaReport?.accounts ?? []).find((q) => q.provider === provider && (q.account || "main") === id) ?? null;
      const email = quotaAcct?.email || c.account || (id === "main" ? "Main account" : id);
      const plan = quotaAcct?.plan || c.plan || "";
      const monthlyUsd = estimatePlanMonthlyUsd(provider, plan);
      const key = `${provider}:${id}`;
      accountsMap.set(key, {
        provider,
        account: id,
        email,
        plan,
        monthlyUsd,
        blocked: quotaAcct?.blocked || c.usageLimit || null,
        windows: quotaAcct?.windows || [],
        totals: emptyTotals(),
        sessions: new Set(),
      });
    }
  }

  for (const ev of events) {
    const meta = sessionIndex.get(ev.sessionId);
    const accountId = meta?.account || "main";
    const dayKey = localDay(ev.ts);
    const dayBucket = days.get(dayKey);
    if (dayBucket && dayBucket[ev.provider]) {
      const before = dayBucket[ev.provider].cost;
      addEvent(dayBucket[ev.provider], ev);
      dayBucket.cost += dayBucket[ev.provider].cost - before;
      dayBucket.tokens += ev.input + ev.output + ev.cacheWrite + ev.cacheRead;
    }

    addEvent(total, ev);
    if (byHarness[ev.provider]) addEvent(byHarness[ev.provider], ev);

    const mKey = `${ev.provider}:${ev.model}`;
    let mEntry = modelsMap.get(mKey);
    if (!mEntry) {
      mEntry = { provider: ev.provider, model: ev.model, totals: emptyTotals(), sessions: new Set() };
      modelsMap.set(mKey, mEntry);
    }
    addEvent(mEntry.totals, ev);
    mEntry.sessions.add(ev.sessionId);

    const aKey = `${ev.provider}:${accountId}`;
    let aEntry = accountsMap.get(aKey);
    if (!aEntry) {
      const quotaAcct = (quotaReport?.accounts ?? []).find((q) => q.provider === ev.provider && (q.account || "main") === accountId) ?? null;
      const plan = quotaAcct?.plan || "";
      aEntry = {
        provider: ev.provider,
        account: accountId,
        email: quotaAcct?.email || (accountId === "main" ? "Main account" : accountId),
        plan,
        monthlyUsd: estimatePlanMonthlyUsd(ev.provider, plan),
        blocked: quotaAcct?.blocked || null,
        windows: quotaAcct?.windows || [],
        totals: emptyTotals(),
        sessions: new Set(),
      };
      accountsMap.set(aKey, aEntry);
    }
    addEvent(aEntry.totals, ev);
    aEntry.sessions.add(ev.sessionId);

    const projName = meta?.projectName || (ev.cwd ? path.basename(ev.cwd.split("/.rudder-workspaces/")[0]) : "");
    if (projName && projName !== "/" && projName !== ".") {
      let pEntry = projectsMap.get(projName);
      if (!pEntry) {
        pEntry = { name: projName, totals: emptyTotals(), sessions: new Set() };
        projectsMap.set(projName, pEntry);
      }
      addEvent(pEntry.totals, ev);
      pEntry.sessions.add(ev.sessionId);
    }
  }

  const byCostDesc = (a, b) => b.totals.cost - a.totals.cost || (b.monthlyUsd || 0) - (a.monthlyUsd || 0);
  const accounts = [...accountsMap.values()]
    .map(({ sessions, ...rest }) => ({ ...rest, sessions: sessions.size }))
    .sort(byCostDesc);
  const models = [...modelsMap.values()]
    .map(({ sessions, ...rest }) => ({ ...rest, sessions: sessions.size }))
    .sort(byCostDesc);
  const byProject = [...projectsMap.values()]
    .map(({ sessions, ...rest }) => ({ ...rest, sessions: sessions.size }))
    .sort(byCostDesc)
    .slice(0, 15);

  const subscriptionsMonthlyUsd = accounts.reduce((sum, a) => sum + (a.monthlyUsd || 0), 0);

  return {
    range: validRange,
    since: since.toISOString(),
    generatedAt: now.toISOString(),
    scannedFiles,
    unread,
    subscriptionsMonthlyUsd,
    total,
    byHarness,
    accounts,
    models,
    projects: byProject,
    days: [...days.values()],
    pricingNote: "API-equivalent estimates use published Anthropic, OpenAI, and Google token list rates on local CLI session logs. Subscription plans are flat-rate unless Extra usage overage is enabled.",
  };
}

// The longest first scan measured took 55 seconds.
const REPORT_TIMEOUT_MS = 10 * 60_000;

const reports = new Map(); // range -> the report being built
let lastReport = Promise.resolve();

/**
 * buildSpendReport in a process of its own: a first scan reads gigabytes of
 * logs. One at a time, so each finds what the one before it parsed, and
 * requests for the same range share one. One that hangs is stopped, so later
 * reports are not stuck behind it.
 */
export function spendReport(options, log = () => {}, timeoutMs = REPORT_TIMEOUT_MS) {
  const { range } = options;
  if (reports.has(range)) return reports.get(range);
  const report = lastReport.then(() => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(import.meta.dirname, "spend-report.mjs")], {
      stdio: ["pipe", "pipe", "pipe"],
      timeout: timeoutMs,
      killSignal: "SIGKILL",
    });
    const stop = () => child.kill("SIGKILL");
    process.once("exit", stop);
    const out = [];
    let stderr = "";
    child.stdout.on("data", (chunk) => out.push(chunk));
    child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-2000); });
    child.stdin.on("error", () => {}); // It died first; "close" says why.
    child.stdin.end(JSON.stringify(options));
    child.on("error", reject);
    child.on("close", (code, signal) => {
      process.removeListener("exit", stop);
      if (stderr) log(stderr.trim());
      if (code === 0) resolve(JSON.parse(Buffer.concat(out).toString("utf8")));
      else if (child.killed) reject(new Error(`The spend report was stopped: it took over ${Math.round(timeoutMs / 60_000)} minutes. Refresh to try again.`));
      else reject(new Error(`The spend report stopped (${signal ?? `exit ${code}`}) ${stderr.trim()}`.trim()));
    });
  })).finally(() => reports.delete(range));
  reports.set(range, report);
  lastReport = report.catch(() => {});
  return report;
}
