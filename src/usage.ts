/**
 * Usage accounting for the web dashboard (`U` in the TUI, `/usage` on the board).
 *
 * Three independent sources, all local to this machine:
 *
 * - **Quota**: the providers' own usage endpoints, called with the sign-ins the
 *   CLIs already hold (Claude Code's OAuth token from the keychain or
 *   `.credentials.json`; Codex's `auth.json`; agy's Google sign-in), one
 *   report per account (src/accounts.ts). Rudder never sees a password and
 *   never stores a token; it reads what the CLI stored and forwards it once.
 * - **Token costs**: the CLIs' own session logs (`~/.claude/projects`,
 *   `~/.codex/sessions`), priced at API list rates. Subscription usage is not
 *   billed per token, so this is "what the same work would cost at API rates",
 *   plus how much prompt caching saved.
 * - **Machine**: `ps` for the agent processes and rudder itself, `os` for the
 *   system RAM split.
 */
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { ACCOUNT_ENV, listAccounts, MAIN_ACCOUNT, type AgentAccount } from "./accounts.js";
import { agyBin } from "./models.js";
import { readJson, rudderHome, writeJson } from "./util.js";

const execFileAsync = promisify(execFile);

export type Provider = "claude" | "codex";
export type UsageRange = "7d" | "30d" | "90d";

/** USD per million tokens. */
export type ModelPrice = { input: number; output: number; cacheWrite: number; cacheRead: number };

export type Totals = {
  input: number;
  output: number;
  cacheWrite: number;
  cacheRead: number;
  /** Estimated USD at API list rates. */
  cost: number;
  /** USD that cache reads saved versus paying full input price. */
  cacheSavings: number;
  /** API calls (Claude assistant messages / Codex responses). */
  calls: number;
};

export type UsageEvent = {
  ts: string;
  provider: Provider;
  model: string;
  cwd: string;
  sessionId: string;
  input: number;
  output: number;
  cacheWrite: number;
  cacheRead: number;
};

export type DayBucket = { day: string; claude: Totals; codex: Totals };
export type ModelRow = { provider: Provider; model: string; totals: Totals; sessions: number };
export type SessionRow = {
  id: string;
  provider: Provider;
  model: string;
  startedAt: string;
  lastAt: string;
  cwd: string;
  totals: Totals;
};
export type ProjectRow = {
  key: string;
  name: string;
  slug: string | null;
  totals: Totals;
  sessions: SessionRow[];
};

export type TokenUsageReport = {
  range: UsageRange;
  since: string;
  generatedAt: string;
  days: DayBucket[];
  providers: Record<Provider, Totals>;
  total: Totals;
  models: ModelRow[];
  projects: ProjectRow[];
  scannedFiles: number;
  pricingNote: string;
};

// ---------------------------------------------------------------------------
// Pricing. Mirrors native/src/usage.rs so the TUI's /usage and the dashboard
// agree; approximate list rates, not billing-grade.
// ---------------------------------------------------------------------------

// [input, output, cache read] per million tokens. Each family is priced at
// its current release unless the id names an older one that cost more.
function claudeRate(m: string): [number, number, number] | null {
  const has = (...parts: string[]) => parts.some((part) => m.includes(part));
  // A bare alias ("opus", "fable[1m]") runs the family's current release.
  const alias = !m.includes("claude-");
  if (has("fable", "mythos")) {
    return alias || has("-5-2") ? [8, 40, 0.2] : [10, 50, 1];
  }
  if (has("opus")) {
    if (has("opus-4-1", "opus-4-0", "opus-4-2025", "3-opus")) return [15, 75, 1.5];
    return alias || has("opus-5-5") ? [4, 20, 0.2] : [5, 25, 0.5];
  }
  if (has("sonnet")) {
    if (alias || has("sonnet-5-5")) return [2, 10, 0.1];
    return has("sonnet-5") ? [2, 10, 0.2] : [3, 15, 0.3];
  }
  if (has("haiku")) {
    if (alias || has("haiku-5")) return [0.1, 0.5, 0.01];
    return has("haiku-4") ? [1, 5, 0.1] : [0.8, 4, 0.08];
  }
  // A Claude family Rudder has not seen: a mid-tier estimate, not free.
  return has("claude") ? [2, 10, 0.2] : null;
}

export function priceFor(model: string): ModelPrice | null {
  const m = model.toLowerCase();
  const claude = claudeRate(m);
  if (claude) {
    const [input, output, cacheRead] = claude;
    return { input, output, cacheWrite: input * 1.25, cacheRead };
  }
  if (m.startsWith("gpt-5") || m.startsWith("gpt-6") || m.startsWith("o3")) {
    return { input: 10, output: 30, cacheWrite: 0, cacheRead: 1 };
  }
  if (m.startsWith("gpt-4o-mini")) {
    return { input: 0.15, output: 0.6, cacheWrite: 0, cacheRead: 0.075 };
  }
  if (m.startsWith("gpt-4o")) {
    return { input: 2.5, output: 10, cacheWrite: 0, cacheRead: 1.25 };
  }
  if (m.startsWith("o1")) {
    return { input: 15, output: 60, cacheWrite: 0, cacheRead: 7.5 };
  }
  return null;
}

export function emptyTotals(): Totals {
  return { input: 0, output: 0, cacheWrite: 0, cacheRead: 0, cost: 0, cacheSavings: 0, calls: 0 };
}

export function addEvent(totals: Totals, event: UsageEvent): void {
  const price = priceFor(event.model) ?? { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 };
  totals.input += event.input;
  totals.output += event.output;
  totals.cacheWrite += event.cacheWrite;
  totals.cacheRead += event.cacheRead;
  totals.calls += 1;
  totals.cost +=
    (event.input * price.input +
      event.output * price.output +
      event.cacheWrite * price.cacheWrite +
      event.cacheRead * price.cacheRead) /
    1_000_000;
  totals.cacheSavings += (event.cacheRead * Math.max(0, price.input - price.cacheRead)) / 1_000_000;
}

// ---------------------------------------------------------------------------
// Session log locations.
// ---------------------------------------------------------------------------

export function claudeConfigDir(): string {
  return path.resolve(process.env.CLAUDE_CONFIG_DIR?.trim() || path.join(os.homedir(), ".claude"));
}

export function codexHomeDir(): string {
  return path.resolve(process.env.CODEX_HOME?.trim() || path.join(os.homedir(), ".codex"));
}

export function rangeSince(range: UsageRange, now = new Date()): Date {
  const days = range === "7d" ? 7 : range === "30d" ? 30 : 90;
  const since = new Date(now);
  since.setHours(0, 0, 0, 0);
  since.setDate(since.getDate() - (days - 1));
  return since;
}

/** Local calendar day for a timestamp, as YYYY-MM-DD. */
export function localDay(ts: string | Date): string {
  const d = typeof ts === "string" ? new Date(ts) : ts;
  if (Number.isNaN(d.getTime())) return "";
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

async function listJsonl(root: string, depth: number): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string, left: number): Promise<void> => {
    let entries: fs.Dirent[];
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
  };
  await walk(root, depth);
  return out;
}

// ---------------------------------------------------------------------------
// Per-file parsing. Session logs only grow, so each file is read from where the
// last scan stopped, and what was read is kept in ~/.rudder/usage-scan.json: a
// new dashboard session reads only what was written since, not every log again.
// ---------------------------------------------------------------------------

type LogScan = {
  mtimeMs: number;
  size: number;
  /** Bytes read so far, always up to the end of a complete line. */
  offset: number;
  /** Hash of the bytes just before `offset`: a rewritten file starts over. */
  mark: string;
  events: UsageEvent[];
  /** Claude: the newest messages' keys and their place in `events`. */
  keys: [key: string, index: number][];
  /** Codex: what the next token count is measured against. */
  codex: { cwd: string; sessionId: string; model: string; input: number; cached: number; output: number };
};

const MARK_BYTES = 256;
/** A streamed message repeats on the next lines, so only the newest keys are kept between scans. */
const KEPT_KEYS = 10;

function newScan(file: string): LogScan {
  return {
    mtimeMs: 0,
    size: 0,
    offset: 0,
    mark: "",
    events: [],
    keys: [],
    codex: { cwd: "", sessionId: path.basename(file, ".jsonl"), model: "unknown-codex", input: 0, cached: 0, output: 0 },
  };
}

/**
 * Pass each JSON line after `offset` that contains one of `markers` to `onValue`,
 * and return the offset reached. A last line still being written is left for the
 * next scan.
 */
async function eachValue(file: string, offset: number, markers: string[], onValue: (value: any) => void): Promise<number> {
  const take = (line: Buffer): boolean => {
    let value: any;
    try {
      value = JSON.parse(line.toString("utf8"));
    } catch {
      return false;
    }
    onValue(value);
    return true;
  };
  let rest: Buffer[] = [];
  let reached = offset;
  for await (const chunk of fs.createReadStream(file, { start: offset, highWaterMark: 1 << 20 }) as AsyncIterable<Buffer>) {
    let from = 0;
    for (let end = chunk.indexOf(10); end >= 0; end = chunk.indexOf(10, from)) {
      const piece = chunk.subarray(from, end);
      const line = rest.length ? Buffer.concat([...rest, piece]) : piece;
      rest = [];
      if (markers.some((marker) => line.includes(marker))) take(line);
      reached += line.length + 1;
      from = end + 1;
    }
    if (from < chunk.length) rest.push(chunk.subarray(from));
  }
  const last = Buffer.concat(rest);
  if (last.length && take(last)) reached += last.length;
  return reached;
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/**
 * Claude Code writes one line per assistant message, and a streamed message can
 * appear several times (same `message.id` + `requestId`) with growing usage; the
 * last line is the complete one, so later occurrences replace earlier ones.
 */
async function readClaudeLog(file: string, scan: LogScan): Promise<void> {
  const places = new Map(scan.keys);
  scan.offset = await eachValue(file, scan.offset, ['"assistant"'], (value) => {
    if (value?.type !== "assistant") return;
    const message = value.message;
    const usage = message?.usage;
    if (!usage || typeof usage !== "object") return;
    const model = String(message.model ?? "unknown");
    if (model === "<synthetic>") return;
    const ts = String(value.timestamp ?? "");
    if (!ts) return;
    const id = String(message.id ?? "");
    const requestId = String(value.requestId ?? "");
    const key = id && requestId ? `${id}:${requestId}` : "";
    const event: UsageEvent = {
      ts,
      provider: "claude",
      model,
      cwd: String(value.cwd ?? ""),
      sessionId: String(value.sessionId ?? path.basename(file, ".jsonl")),
      input: num(usage.input_tokens),
      output: num(usage.output_tokens),
      cacheWrite: num(usage.cache_creation_input_tokens),
      cacheRead: num(usage.cache_read_input_tokens),
    };
    const place = key ? places.get(key) : undefined;
    if (place !== undefined) {
      scan.events[place] = event;
      return;
    }
    if (key) places.set(key, scan.events.length);
    scan.events.push(event);
  });
  scan.keys = [...places].slice(-KEPT_KEYS);
}

/**
 * Codex writes `token_count` events carrying a cumulative `total_token_usage`;
 * each event's delta from the previous one is one response's usage, attributed
 * to that event's timestamp and the model of the latest `turn_context`.
 * Cached input is a subset of input, so billable input = input − cached.
 */
async function readCodexLog(file: string, scan: LogScan): Promise<void> {
  const state = scan.codex;
  scan.offset = await eachValue(file, scan.offset, ['"session_meta"', '"turn_context"', '"token_count"'], (value) => {
    const payload = value?.payload;
    switch (value?.type) {
      case "session_meta":
        if (typeof payload?.cwd === "string") state.cwd = payload.cwd;
        if (typeof payload?.id === "string") state.sessionId = payload.id;
        break;
      case "turn_context":
        if (typeof payload?.model === "string") state.model = payload.model;
        if (typeof payload?.cwd === "string" && !state.cwd) state.cwd = payload.cwd;
        break;
      case "event_msg": {
        if (payload?.type !== "token_count") return;
        const total = payload?.info?.total_token_usage;
        if (!total || typeof total !== "object") return;
        const cur = {
          input: num(total.input_tokens),
          cached: num(total.cached_input_tokens),
          output: num(total.output_tokens),
        };
        // A cumulative counter that went backwards is a fresh counter
        // (compaction / resumed thread): count the new total from zero.
        const base = cur.input < state.input || cur.output < state.output ? { input: 0, cached: 0, output: 0 } : state;
        const dInput = cur.input - base.input;
        const dCached = cur.cached - base.cached;
        const dOutput = cur.output - base.output;
        Object.assign(state, cur);
        if (dInput <= 0 && dOutput <= 0) return;
        scan.events.push({
          ts: String(value.timestamp ?? ""),
          provider: "codex",
          model: state.model,
          cwd: state.cwd,
          sessionId: state.sessionId,
          input: Math.max(0, dInput - Math.max(0, dCached)),
          output: Math.max(0, dOutput),
          cacheWrite: 0,
          cacheRead: Math.max(0, dCached),
        });
        break;
      }
      default:
        break;
    }
  });
}

export async function parseClaudeLog(file: string): Promise<UsageEvent[]> {
  const scan = newScan(file);
  await readClaudeLog(file, scan);
  return scan.events;
}

export async function parseCodexLog(file: string): Promise<UsageEvent[]> {
  const scan = newScan(file);
  await readCodexLog(file, scan);
  return scan.events;
}

async function markBefore(file: string, offset: number): Promise<string> {
  const handle = await fsp.open(file, "r");
  try {
    const length = Math.min(MARK_BYTES, offset);
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(length), 0, length, offset - length);
    return createHash("sha256").update(buffer.subarray(0, bytesRead)).digest("hex").slice(0, 16);
  } finally {
    await handle.close();
  }
}

/** One file's scan brought up to date, or the saved one when the file has not changed. */
async function scanLog(file: string, provider: Provider, stat: fs.Stats, saved: LogScan | undefined): Promise<LogScan> {
  if (saved && saved.mtimeMs === stat.mtimeMs && saved.size === stat.size) return saved;
  const grown = saved && saved.offset <= stat.size && saved.mark === (await markBefore(file, saved.offset));
  const scan = grown
    ? { ...saved, events: [...saved.events], codex: { ...saved.codex } }
    : newScan(file);
  await (provider === "claude" ? readClaudeLog : readCodexLog)(file, scan);
  return { ...scan, mtimeMs: stat.mtimeMs, size: stat.size, mark: await markBefore(file, scan.offset) };
}

/** On disk an event is a row whose model, cwd and session are places in its file's `names`. */
type SavedLog = Omit<LogScan, "events"> & { provider: Provider; names: string[]; rows: [string, ...number[]][] };
/** Each log is one JSON string: writeJson indents every value, which would make the file several times larger. */
type SavedScans = { files: Record<string, string> };

function usageScanPath(): string {
  return path.join(rudderHome(), "usage-scan.json");
}

async function loadScans(): Promise<Map<string, LogScan>> {
  const saved = await readJson<SavedScans>(usageScanPath());
  const scans = new Map<string, LogScan>();
  for (const [file, text] of Object.entries(saved?.files ?? {})) {
    const { provider, names, rows, ...rest } = JSON.parse(text) as SavedLog;
    const events = rows.map(([ts, model, cwd, sessionId, input, output, cacheWrite, cacheRead]) => ({
      ts, provider, model: names[model], cwd: names[cwd], sessionId: names[sessionId], input, output, cacheWrite, cacheRead,
    }));
    scans.set(file, { ...rest, events });
  }
  return scans;
}

async function saveScans(scans: Map<string, LogScan>): Promise<void> {
  const files: SavedScans["files"] = {};
  for (const [file, { events, ...rest }] of scans) {
    const places = new Map<string, number>();
    const place = (name: string): number => {
      if (!places.has(name)) places.set(name, places.size);
      return places.get(name)!;
    };
    const rows = events.map((e): SavedLog["rows"][number] => [
      e.ts, place(e.model), place(e.cwd), place(e.sessionId), e.input, e.output, e.cacheWrite, e.cacheRead,
    ]);
    const log: SavedLog = { ...rest, provider: events[0]?.provider ?? "claude", names: [...places.keys()], rows };
    files[file] = JSON.stringify(log);
  }
  await writeJson(usageScanPath(), { files }, { mode: 0o600 });
}

let scans: Promise<Map<string, LogScan>> | undefined;

export type ProjectLookup = { slug: string; name: string; repoRoot: string }[];

const gitRootCache = new Map<string, string | null>();

/** Nearest ancestor (inclusive) that is a git/jj checkout, or null. Cached per dir. */
export function nearestRepoRoot(cwd: string, exists: (p: string) => boolean = fs.existsSync): string | null {
  if (!cwd || !path.isAbsolute(cwd)) return null;
  const chain: string[] = [];
  let dir = cwd;
  let found: string | null = null;
  for (;;) {
    const hit = gitRootCache.get(dir);
    if (hit !== undefined) {
      found = hit;
      break;
    }
    chain.push(dir);
    if (exists(path.join(dir, ".git")) || exists(path.join(dir, ".jj"))) {
      found = dir;
      break;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  for (const d of chain) gitRootCache.set(d, found);
  return found;
}

/** Rudder worker workspaces are jj workspaces INSIDE the repo, under this dir. */
const AGENT_WORKSPACES_SEGMENT = "/.rudder-workspaces/";

/**
 * Which workspace a session belongs to. The session's own checkout names it:
 * a Rudder worker workspace (`<repo>/.rudder-workspaces/<name>`) counts for
 * `<repo>`, any other cwd for its nearest git/jj root, a bare directory for
 * itself. A registered project wins only when its root IS that checkout —
 * a project registered at `~/code` must not swallow every repo beneath it —
 * or when the cwd is not inside any checkout at all.
 */
export function projectFor(
  cwd: string,
  projects: ProjectLookup,
  repoRootOf: (cwd: string) => string | null = nearestRepoRoot,
): { key: string; name: string; slug: string | null } {
  const resolved = (cwd || "").replace(/\/+$/, "") || "(unknown)";
  const wsAt = resolved.indexOf(AGENT_WORKSPACES_SEGMENT);
  const root = wsAt > 0 ? resolved.slice(0, wsAt) : repoRootOf(resolved);
  const within = (dir: string, parent: string) => dir === parent || dir.startsWith(`${parent}/`);
  let best: { key: string; name: string; slug: string | null } | null = null;
  for (const project of projects) {
    const projectRoot = project.repoRoot.replace(/\/+$/, "");
    const name = project.name || path.basename(projectRoot);
    if (root ? root === projectRoot : within(resolved, projectRoot)) {
      if (!best || projectRoot.length > best.key.length) best = { key: projectRoot, name, slug: project.slug };
    }
  }
  if (best) return best;
  if (root) return { key: root, name: path.basename(root) || root, slug: null };
  return { key: resolved, name: path.basename(resolved) || resolved, slug: null };
}

export async function scanTokenUsage(opts: {
  range: UsageRange;
  projects?: ProjectLookup;
  claudeProjectsRoot?: string;
  codexSessionsRoot?: string;
  now?: Date;
}): Promise<TokenUsageReport> {
  const now = opts.now ?? new Date();
  const since = rangeSince(opts.range, now);
  const sinceMs = since.getTime();
  const claudeRoot = opts.claudeProjectsRoot ?? path.join(claudeConfigDir(), "projects");
  const codexRoot = opts.codexSessionsRoot ?? path.join(codexHomeDir(), "sessions");
  const projects = opts.projects ?? [];

  const files: { file: string; provider: Provider }[] = [];
  for (const file of await listJsonl(claudeRoot, 3)) files.push({ file, provider: "claude" });
  for (const file of await listJsonl(codexRoot, 4)) files.push({ file, provider: "codex" });

  scans ??= loadScans().catch((error) => {
    scans = undefined;
    throw error;
  });
  const known = await scans;
  const oldest = rangeSince("90d", now).getTime();
  let changed = false;
  for (const [file, scan] of known) {
    if (scan.mtimeMs < oldest) changed = known.delete(file);
  }

  const events: UsageEvent[] = [];
  let scanned = 0;
  for (const { file, provider } of files) {
    let stat: fs.Stats;
    try {
      stat = await fsp.stat(file);
    } catch {
      continue;
    }
    // A log's mtime is at or after its last event: older files cannot hold
    // events in range and are skipped without being read.
    if (stat.mtimeMs < sinceMs) continue;
    scanned += 1;
    const saved = known.get(file);
    const scan = await scanLog(file, provider, stat, saved);
    if (scan !== saved) {
      known.set(file, scan);
      changed = true;
    }
    for (const event of scan.events) {
      const t = new Date(event.ts).getTime();
      if (Number.isNaN(t) || t < sinceMs) continue;
      events.push(event);
    }
  }
  if (changed) await saveScans(known);

  const days = new Map<string, DayBucket>();
  for (let d = new Date(since); d.getTime() <= now.getTime(); d.setDate(d.getDate() + 1)) {
    const day = localDay(d);
    days.set(day, { day, claude: emptyTotals(), codex: emptyTotals() });
  }
  const providers: Record<Provider, Totals> = { claude: emptyTotals(), codex: emptyTotals() };
  const models = new Map<string, { row: ModelRow; sessions: Set<string> }>();
  const projectRows = new Map<string, { row: ProjectRow; sessions: Map<string, SessionRow> }>();
  const total = emptyTotals();

  for (const event of events) {
    const day = localDay(event.ts);
    const bucket = days.get(day);
    if (bucket) addEvent(bucket[event.provider], event);
    addEvent(providers[event.provider], event);
    addEvent(total, event);

    const modelKey = `${event.provider}:${event.model}`;
    let model = models.get(modelKey);
    if (!model) {
      model = { row: { provider: event.provider, model: event.model, totals: emptyTotals(), sessions: 0 }, sessions: new Set() };
      models.set(modelKey, model);
    }
    addEvent(model.row.totals, event);
    model.sessions.add(event.sessionId);

    const project = projectFor(event.cwd, projects);
    let entry = projectRows.get(project.key);
    if (!entry) {
      entry = { row: { ...project, totals: emptyTotals(), sessions: [] }, sessions: new Map() };
      projectRows.set(project.key, entry);
    }
    addEvent(entry.row.totals, event);
    let session = entry.sessions.get(event.sessionId);
    if (!session) {
      session = {
        id: event.sessionId,
        provider: event.provider,
        model: event.model,
        startedAt: event.ts,
        lastAt: event.ts,
        cwd: event.cwd,
        totals: emptyTotals(),
      };
      entry.sessions.set(event.sessionId, session);
    }
    if (event.ts < session.startedAt) session.startedAt = event.ts;
    if (event.ts > session.lastAt) {
      session.lastAt = event.ts;
      session.model = event.model;
    }
    addEvent(session.totals, event);
  }

  const byCost = (a: { totals: Totals }, b: { totals: Totals }) => b.totals.cost - a.totals.cost;
  const modelRows = [...models.values()]
    .map(({ row, sessions }) => ({ ...row, sessions: sessions.size }))
    .sort(byCost);
  const projectList = [...projectRows.values()]
    .map(({ row, sessions }) => ({ ...row, sessions: [...sessions.values()].sort(byCost).slice(0, 25) }))
    .sort(byCost);

  return {
    range: opts.range,
    since: since.toISOString(),
    generatedAt: now.toISOString(),
    days: [...days.values()],
    providers,
    total,
    models: modelRows,
    projects: projectList,
    scannedFiles: scanned,
    pricingNote:
      "Estimated at API list rates from the CLIs' local session logs. Subscription usage is not billed per token; this is what the same work would cost on the API.",
  };
}

// ---------------------------------------------------------------------------
// Provider quota, from the sign-ins the CLIs already hold.
// ---------------------------------------------------------------------------

export type QuotaWindow = {
  label: string;
  percent: number;
  resetsAt: string | null;
};

export type SubscriptionLimit = { window: "session" | "weekly" | null; resetsAt: number | null };

/** Antigravity has quota meters but no token-cost logs, so it is not a `Provider`. */
export type QuotaProvider = Provider | "antigravity";

/** One model's spent limit on an account; `resetsAt` in epoch milliseconds, null when unknown. */
export type ModelLimit = { model: string; resetsAt: number | null };

/**
 * A usage reset the provider has granted an account, ready to use: using one
 * refills the account's spent allowance now (redeemUsageReset).
 */
export type UsageReset = {
  /** The provider's id for it, which redeemUsageReset takes back. */
  id: string;
  /** The provider's name for it: "Full reset". */
  title: string;
  /** What it refills, in Rudder's words for the provider. */
  refills: string;
  /** When it can no longer be used (ISO), or null when it does not expire. */
  expiresAt: string | null;
  /** How many of this reset the account holds. */
  count: number;
  /** Why it cannot be used right now, in the provider's words, or null when it can. */
  unavailable: string | null;
};

/** What a redemption did, in words for the app. `ok` is true only when usage was refilled. */
export type UsageResetResult = { ok: boolean; message: string };

export type AccountQuota = {
  provider: QuotaProvider;
  /** Which of the provider's accounts: "main" or an extra account's id. */
  account: string;
  /** New agents on the provider start on this account. */
  default: boolean;
  email: string | null;
  plan: string | null;
  windows: QuotaWindow[];
  /** Human-readable reason a request would be rejected or throttled right now (rate limit hit, credits depleted), or null when clear. */
  blocked: string | null;
  usageLimit: SubscriptionLimit | null;
  /** Claude: models whose own weekly limit is spent while the account still has allowance, each by its display name ("Fable"). */
  modelLimits?: ModelLimit[];
  /** Antigravity: its model pools, each with its own allowance; a spent one says when it resets. */
  pools?: QuotaPool[];
  /** Usage resets the provider holds for the account, the soonest to expire first. */
  resets?: UsageReset[];
  /** Why the account's resets could not be listed, when its meters could. */
  resetsError?: string | null;
  /** Human-readable reason the meters are missing, with the fix. */
  error: string | null;
  /** The meters are missing because the account must sign in: none is stored, or the provider refused or expired it. */
  signIn: "missing" | "expired" | null;
  fetchedAt: string;
};

export type QuotaPool = { name: string; spent: boolean; resetsAt: string | null };

export type QuotaReport = { accounts: AccountQuota[]; fetchedAt: string; ttlSeconds: number };

const QUOTA_TTL_MS = 5 * 60 * 1000;
const ANTIGRAVITY_ASSIST_TTL_MS = 30 * 60 * 1000;
const ANTIGRAVITY_RENEW_COOLDOWN_MS = 60 * 1000;
const quotaAccountCache = new Map<string, { at: number; quota: AccountQuota | null }>();
const agyVersionCache = new Map<string, string>();
const agyAssistCache = new Map<string, { at: number; project: string; codeAssist: any }>();
const agyRenewAttemptAt = new Map<string, number>();

type ClaudeCredentials = { accessToken: string; expiresAt: number | null; subscriptionType: string | null };

/**
 * Claude Code's keychain item on macOS. With CLAUDE_CONFIG_DIR set it adds the
 * first 8 hex of the dir's SHA-256 (read from Claude Code 2.1.328), so every
 * config dir has its own sign-in.
 */
export function claudeKeychainService(configDir: string | null): string {
  return configDir === null
    ? "Claude Code-credentials"
    : `Claude Code-credentials-${createHash("sha256").update(configDir.normalize("NFC")).digest("hex").slice(0, 8)}`;
}

async function readClaudeCredentials(account: AgentAccount, env: NodeJS.ProcessEnv): Promise<ClaudeCredentials | null> {
  let raw: string | null = null;
  const file = path.join(account.dir, ".credentials.json");
  try {
    raw = await fsp.readFile(file, "utf8");
  } catch {
    raw = null;
  }
  if (raw === null && process.platform === "darwin") {
    try {
      // The main account's dir counts only when the env names it.
      const configured = account.id === MAIN_ACCOUNT ? env[ACCOUNT_ENV.claude]?.trim() || null : account.dir;
      const { stdout } = await execFileAsync("security", ["find-generic-password", "-s", claudeKeychainService(configured), "-w"], {
        timeout: 5000,
      });
      raw = stdout;
    } catch {
      raw = null;
    }
  }
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    const oauth = parsed?.claudeAiOauth;
    if (!oauth?.accessToken) return null;
    return {
      accessToken: String(oauth.accessToken),
      expiresAt: typeof oauth.expiresAt === "number" ? oauth.expiresAt : null,
      subscriptionType: typeof oauth.subscriptionType === "string" ? oauth.subscriptionType : null,
    };
  } catch {
    return null;
  }
}

function windowLabel(seconds: number): string {
  if (seconds >= 6 * 24 * 3600 && seconds <= 8 * 24 * 3600) return "Weekly";
  if (seconds === 5 * 3600) return "Session (5h)";
  if (seconds % 3600 === 0) return `${seconds / 3600}h`;
  return `${Math.round(seconds / 60)}m`;
}

function planLabel(tier: string | null | undefined, fallback: string | null): string | null {
  const t = (tier ?? "").toLowerCase();
  const m = t.match(/max_(\d+)x/);
  if (m) return `Max ${m[1]}x`;
  if (t.includes("max")) return "Max";
  if (t.includes("pro")) return "Pro";
  if (t.includes("team")) return "Team";
  if (t.includes("enterprise")) return "Enterprise";
  if (fallback) return fallback.charAt(0).toUpperCase() + fallback.slice(1);
  return null;
}

/**
 * Pure: Claude's `/api/oauth/usage` body → meters. Newer accounts stop
 * populating `seven_day_opus`/`seven_day_sonnet` (both come back `null`) and
 * report the active model's weekly sub-limit in `usage.limits[]` instead,
 * keyed by `scope.model.display_name` — e.g. a Fable-heavy week shows a
 * higher "Weekly · Fable" percent than the blended `seven_day` figure.
 */
export function parseClaudeQuota(usage: any, profile: any, fallbackPlan: string | null): Omit<AccountQuota, "fetchedAt" | "provider" | "account" | "default" | "signIn"> {
  const windows: QuotaWindow[] = [];
  const push = (label: string, w: any) => {
    if (!w || typeof w !== "object" || typeof w.utilization !== "number") return;
    windows.push({ label, percent: Math.max(0, Math.min(100, Math.round(w.utilization))), resetsAt: w.resets_at ?? null });
  };
  push("Session (5h)", usage?.five_hour);
  push("Weekly", usage?.seven_day);
  push("Weekly · Opus", usage?.seven_day_opus);
  push("Weekly · Sonnet", usage?.seven_day_sonnet);
  const seenScopes = new Set(windows.map((w) => w.label));
  const modelLimits: ModelLimit[] = [];
  for (const limit of Array.isArray(usage?.limits) ? usage.limits : []) {
    if (!limit?.is_active || typeof limit.percent !== "number") continue;
    const model = limit.scope?.model?.display_name;
    if (typeof model !== "string" || !model) continue;
    // Spent for this model only: the account still serves its other models,
    // and another account may still serve this one.
    if (limit.percent >= 100 && !modelLimits.some((entry) => entry.model === model)) {
      const resetsAt = Date.parse(limit.resets_at);
      modelLimits.push({ model, resetsAt: Number.isFinite(resetsAt) ? resetsAt : null });
    }
    const label = `Weekly · ${model}`;
    if (seenScopes.has(label)) continue;
    seenScopes.add(label);
    windows.push({ label, percent: Math.max(0, Math.min(100, Math.round(limit.percent))), resetsAt: limit.resets_at ?? null });
  }
  const extra = usage?.extra_usage;
  if (extra?.is_enabled && typeof extra.utilization === "number") {
    windows.push({ label: "Extra usage", percent: Math.round(extra.utilization), resetsAt: null });
  }
  const email = typeof profile?.account?.email === "string" ? profile.account.email : null;
  const plan = planLabel(profile?.organization?.rate_limit_tier, fallbackPlan);
  const lockedReason = [usage?.five_hour, usage?.seven_day].map((w) => w?.locked_reason).find((r) => typeof r === "string" && r);
  const blocked = lockedReason ? `blocked: ${String(lockedReason).replace(/_/g, " ")}` : null;
  // Use the raw account-wide windows. Display percentages are rounded, and
  // a model-specific limit or an enabled extra-usage balance can leave the
  // account available for work.
  const usageLimit = extra?.is_enabled ? null : quotaLimit([
    [usage?.five_hour?.utilization, Date.parse(usage?.five_hour?.resets_at), "session"],
    [usage?.seven_day?.utilization, Date.parse(usage?.seven_day?.resets_at), "weekly"],
  ]);
  return { email, plan, windows, blocked, usageLimit, modelLimits, error: windows.length ? null : "this plan does not expose limits" };
}

async function fetchClaudeQuota(account: AgentAccount, env: NodeJS.ProcessEnv, timeoutMs = 15_000): Promise<AccountQuota> {
  const fetchedAt = new Date().toISOString();
  const base = { provider: "claude" as const, account: account.id, default: account.default, email: null, plan: null, windows: [], blocked: null, usageLimit: null, signIn: null, fetchedAt };
  const creds = await readClaudeCredentials(account, env);
  if (!creds) return { ...base, error: "not signed in: run `claude` and log in", signIn: "missing" };
  if (creds.expiresAt && creds.expiresAt < Date.now()) {
    return { ...base, plan: planLabel(null, creds.subscriptionType), error: "sign-in expired: run `claude` once to refresh it", signIn: "expired" };
  }
  try {
    const headers = await claudeHeaders(creds, env);
    const [usageRes, profileRes] = await Promise.all([
      fetch(CLAUDE_USAGE_URL, { headers, signal: AbortSignal.timeout(timeoutMs) }),
      fetch("https://api.anthropic.com/api/oauth/profile", { headers, signal: AbortSignal.timeout(timeoutMs) }),
    ]);
    if (usageRes.status === 401 || usageRes.status === 403) {
      return { ...base, error: "sign-in rejected: run `claude` once to refresh it", signIn: "expired" };
    }
    if (!usageRes.ok) return { ...base, error: `usage endpoint returned ${usageRes.status}` };
    const usage = (await usageRes.json()) as any;
    const profile = profileRes.ok ? await profileRes.json() : null;
    return { ...base, ...parseClaudeQuota(usage, profile, creds.subscriptionType), resets: parseClaudeResets(usage?.cedar_ember) };
  } catch (error) {
    return { ...base, error: `could not reach api.anthropic.com (${String((error as Error)?.message ?? error)})` };
  }
}

// The usage endpoint also lists Claude Code's limit resets (its /limit-reset,
// program "cedar_ember"), but only when asked with `cedar_ember=1` and only to
// Claude Code's own client, so Rudder sends the installed Claude Code's
// User-Agent, as agy's quota calls send agy's. One call serves both: the
// endpoint is rate limited per account.
const CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage?cedar_ember=1";

/** The User-Agent Claude Code itself sends. */
async function claudeCliUserAgent(env: NodeJS.ProcessEnv): Promise<string> {
  const bin = env.RUDDER_CLAUDE_BIN?.trim() || "claude";
  const cached = claudeVersionCache.get(bin);
  if (cached) return cached;
  const { stdout } = await execFileAsync(bin, ["--version"], { timeout: 10_000, env });
  const match = /^(\d+\.\d+\.\d+)/.exec(String(stdout).trim());
  if (!match) throw new Error(`claude --version printed ${JSON.stringify(String(stdout).trim().slice(0, 60))}`);
  const agent = `claude-cli/${match[1]} (external, cli)`;
  claudeVersionCache.set(bin, agent);
  return agent;
}
const claudeVersionCache = new Map<string, string>();

async function claudeHeaders(creds: ClaudeCredentials, env: NodeJS.ProcessEnv): Promise<Record<string, string>> {
  return {
    Authorization: `Bearer ${creds.accessToken}`,
    "anthropic-beta": "oauth-2025-04-20",
    Accept: "application/json",
    "User-Agent": await claudeCliUserAgent(env),
  };
}

/** The account's `cedar_ember` block: its grants and whether it is at a limit. */
async function readClaudeResets(creds: ClaudeCredentials, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<any> {
  const res = await fetch(CLAUDE_USAGE_URL, { headers: await claudeHeaders(creds, env), signal: AbortSignal.timeout(timeoutMs) });
  if (res.status === 429) throw new Error("Claude's usage check is rate limited right now: try again in a minute");
  if (!res.ok) throw new Error(`Claude's usage check returned ${res.status}`);
  return ((await res.json()) as any)?.cedar_ember ?? null;
}

// The limits a grant's `clears` names. A Fable reset (type "full") clears
// `seven_day_overage_included`, the weekly limit an account hits on Fable.
const CLAUDE_RESET_CLEARS: Record<string, string> = {
  five_hour: "5-hour limit",
  seven_day: "weekly limit",
  seven_day_overage_included: "weekly Fable limit",
  seven_day_opus: "weekly Opus limit",
  seven_day_sonnet: "weekly Sonnet limit",
};

/**
 * Pure: the usage endpoint's `cedar_ember` block -> the grants with resets
 * left: the one Claude uses next first (`next_grant_id`), then the soonest to
 * expire. A grant that cannot be used now says why.
 */
export function parseClaudeResets(state: any): UsageReset[] {
  if (state?.eligible !== true || !Array.isArray(state.grants)) return [];
  const next = state.next_grant_id;
  return state.grants
    .filter((grant: any) => typeof grant?.id === "string" && grant.id && Number(grant.resets_left) > 0)
    .map((grant: any): UsageReset => {
      const ends = typeof grant.ends_at === "string" ? Date.parse(grant.ends_at) : NaN;
      const usable = grant.usable_now === true && grant.paused !== true;
      const why = grant.use_requires_limit === true && state.at_limit !== true
        ? "Usable once you reach a Claude limit."
        : grant.paused === true ? "Paused by Claude for now." : "Claude does not allow using it right now.";
      return {
        id: grant.id,
        title: typeof grant.label === "string" && grant.label ? grant.label : "Limit reset",
        refills: `Refills your ${claudeClears(grant.clears)} now.`,
        expiresAt: Number.isFinite(ends) ? new Date(ends).toISOString() : null,
        count: Number(grant.resets_left),
        unavailable: usable ? null : why,
      };
    })
    .sort((a: UsageReset, b: UsageReset) => Number(b.id === next) - Number(a.id === next) || (a.expiresAt ?? "\uffff").localeCompare(b.expiresAt ?? "\uffff"));
}

function claudeClears(clears: unknown): string {
  const names = (Array.isArray(clears) ? clears : []).map((key) => CLAUDE_RESET_CLEARS[key] ?? `${String(key).replace(/_/g, " ")} limit`);
  return names.length ? `Claude ${names.join(" and ")}` : "Claude limits this reset covers";
}

// A claim Claude has not settled keeps its request id, so trying again cannot
// use a second reset (Claude Code does the same): by grant id, for this process.
const claudeClaimsInFlight = new Map<string, string>();

/** Claude Code's organization id for the account: `oauthAccount.organizationUuid` in its `.claude.json`. */
async function claudeOrganization(account: AgentAccount, env: NodeJS.ProcessEnv): Promise<string> {
  // Claude keeps `.claude.json` in its config dir only when CLAUDE_CONFIG_DIR
  // names one; otherwise it is ~/.claude.json (src/accounts.ts).
  const configured = account.id === MAIN_ACCOUNT ? env.CLAUDE_CONFIG_DIR?.trim() : account.dir;
  const file = configured ? path.join(path.resolve(configured), ".claude.json") : path.join(env.HOME?.trim() || os.homedir(), ".claude.json");
  const org = JSON.parse(await fsp.readFile(file, "utf8"))?.oauthAccount?.organizationUuid;
  if (typeof org !== "string" || !/^[0-9a-f-]{36}$/i.test(org)) throw new Error("Claude Code names no organization for this account: run `claude` once and log in");
  return org;
}

/**
 * Use one of Claude's limit resets the way Claude Code's /limit-reset does,
 * then read the grants again: Claude Code trusts only that re-read, since the
 * claim can answer before it settles.
 */
async function redeemClaudeReset(account: AgentAccount, env: NodeJS.ProcessEnv, resetId: string): Promise<UsageResetResult> {
  const creds = await readClaudeCredentials(account, env);
  if (!creds) throw new Error("Claude is not signed in on this account: run `claude` and log in");
  if (creds.expiresAt && creds.expiresAt < Date.now()) throw new Error("Claude's sign-in expired: run `claude` once to refresh it");
  const before = parseClaudeResets(await readClaudeResets(creds, env, 20_000)).find((reset) => reset.id === resetId);
  if (!before) return { ok: false, message: "That reset is no longer available." };
  if (before.unavailable) return { ok: false, message: before.unavailable };
  const org = await claudeOrganization(account, env);
  const key = `${org}|${resetId}`;
  const requestId = claudeClaimsInFlight.get(key) ?? randomUUID();
  const retry = claudeClaimsInFlight.has(key);
  claudeClaimsInFlight.set(key, requestId);
  const res = await fetch(`https://api.anthropic.com/api/organizations/${org}/reset_rate_limits`, {
    method: "POST",
    headers: { ...(await claudeHeaders(creds, env)), "Content-Type": "application/json" },
    body: JSON.stringify({ program: "cedar_ember", grant_id: resetId, request_id: requestId }),
    signal: AbortSignal.timeout(20_000),
  });
  if (res.status === 401 || res.status === 403) throw new Error("Claude's sign-in was rejected: run `claude` once to refresh it");
  // Claude Code reads only `result`, whatever the status: reset,
  // already_used, or unavailable with a reason (unsettled).
  const answer = (await res.json().catch(() => null)) as { result?: unknown; reason?: unknown } | null;
  if (answer?.result === "reset") {
    claudeClaimsInFlight.delete(key);
    return { ok: true, message: "Claude usage is refilled." };
  }
  if (answer?.result === "already_used") {
    claudeClaimsInFlight.delete(key);
    return retry ? { ok: true, message: "Your earlier Claude reset went through." } : { ok: false, message: "That reset was already used." };
  }
  if (answer?.reason === "not_next_grant") {
    claudeClaimsInFlight.delete(key);
    return { ok: false, message: "Claude uses its resets in order: use the first one listed." };
  }
  // Unsettled: the re-read says whether it went through.
  let after: UsageReset | undefined;
  try {
    after = parseClaudeResets(await readClaudeResets(creds, env, 20_000)).find((reset) => reset.id === resetId);
  } catch {
    after = before;
  }
  if (!after || after.count < before.count) {
    claudeClaimsInFlight.delete(key);
    return { ok: true, message: "Claude usage is refilled." };
  }
  const why = typeof answer?.reason === "string" ? ` (${answer.reason.replace(/_/g, " ")})` : res.ok ? "" : ` (HTTP ${res.status})`;
  return { ok: false, message: `Claude has not confirmed the reset${why}. Check the meters in a minute; trying again cannot use a second one.` };
}

type CodexCredentials = { accessToken: string; accountId: string | null; email: string | null; plan: string | null };

/** A JWT's payload, unverified: only for naming the account a stored sign-in belongs to. */
function jwtClaims(jwt: unknown): Record<string, any> | null {
  const payload = typeof jwt === "string" ? jwt.split(".")[1] : undefined;
  if (!payload) return null;
  try {
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return claims && typeof claims === "object" ? claims : null;
  } catch {
    return null;
  }
}

async function readCodexCredentials(account: AgentAccount): Promise<CodexCredentials | null> {
  try {
    const raw = await fsp.readFile(path.join(account.dir, "auth.json"), "utf8");
    const parsed = JSON.parse(raw);
    const token = parsed?.tokens?.access_token;
    if (typeof token !== "string" || !token) return null;
    const claims = jwtClaims(parsed.tokens.id_token);
    const auth = claims?.["https://api.openai.com/auth"];
    return {
      accessToken: token,
      accountId: typeof parsed.tokens.account_id === "string" ? parsed.tokens.account_id : null,
      email: typeof claims?.email === "string" ? claims.email : null,
      plan: typeof auth?.chatgpt_plan_type === "string" ? auth.chatgpt_plan_type : null,
    };
  } catch {
    return null;
  }
}

/**
 * Codex's own `plan_type` enum (from `codex-backend-openapi-models`, the
 * generated client OpenAI ships inside the Codex CLI source): guest, free,
 * go, plus, pro, prolite, free_workspace, team,
 * self_serve_business_prolite, self_serve_business_usage_based, business,
 * ent26, enterprise_cbp_automation, enterprise_cbp_usage_based, education,
 * quorum, k12, enterprise, edu, edu_plus, edu_pro. Exact-match the common
 * ones for a clean label; title-case anything else rather than leaving
 * underscores in an unfamiliar tier's name.
 */
const CODEX_PLAN_LABELS: Record<string, string> = {
  guest: "Guest",
  free: "Free",
  go: "Go",
  plus: "Plus",
  pro: "Pro",
  prolite: "Pro Lite",
  promax: "Pro Max",
  free_workspace: "Free (workspace)",
  team: "Team",
  business: "Business",
  enterprise: "Enterprise",
  education: "Education",
  quorum: "Quorum",
  k12: "K-12",
  edu: "Edu",
  edu_plus: "Edu Plus",
  edu_pro: "Edu Pro",
};

function codexPlanLabel(planType: unknown): string | null {
  if (typeof planType !== "string" || !planType) return null;
  const known = CODEX_PLAN_LABELS[planType.toLowerCase()];
  if (known) return known;
  return planType
    .split(/[_\s]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

/** Human labels for `rate_limit_reached_type.type`, from the same generated Codex client. */
const CODEX_BLOCK_REASONS: Record<string, string> = {
  rate_limit_reached: "rate limit reached",
  workspace_owner_credits_depleted: "workspace owner's credits are depleted",
  workspace_member_credits_depleted: "workspace member credits are depleted",
  workspace_owner_usage_limit_reached: "workspace owner's usage limit reached",
  workspace_member_usage_limit_reached: "workspace member usage limit reached",
};

/** Pure: Codex's `/backend-api/wham/usage` body → meters. */
export function parseCodexQuota(body: any): Omit<AccountQuota, "fetchedAt" | "provider" | "account" | "default" | "signIn"> {
  const windows: QuotaWindow[] = [];
  const pushWindow = (prefix: string, w: any) => {
    if (!w || typeof w !== "object" || typeof w.used_percent !== "number") return;
    const label = windowLabel(num(w.limit_window_seconds));
    windows.push({
      label: prefix ? `${prefix} · ${label}` : label,
      percent: Math.max(0, Math.min(100, Math.round(w.used_percent))),
      resetsAt: typeof w.reset_at === "number" ? new Date(w.reset_at * 1000).toISOString() : null,
    });
  };
  pushWindow("", body?.rate_limit?.primary_window);
  pushWindow("", body?.rate_limit?.secondary_window);
  for (const extra of Array.isArray(body?.additional_rate_limits) ? body.additional_rate_limits : []) {
    const name = typeof extra?.limit_name === "string" ? extra.limit_name : "extra";
    pushWindow(name, extra?.rate_limit?.primary_window);
    pushWindow(name, extra?.rate_limit?.secondary_window);
  }
  const email = typeof body?.email === "string" ? body.email : null;
  const plan = codexPlanLabel(body?.plan_type);
  const reachedKind = body?.rate_limit_reached_type?.type;
  const blocked = body?.rate_limit?.limit_reached
    ? `blocked: ${CODEX_BLOCK_REASONS[reachedKind] ?? (typeof reachedKind === "string" ? reachedKind.replace(/_/g, " ") : "rate limit reached")}`
    : null;
  const windowLimit = (window: any): [number, number, SubscriptionLimit["window"]] => {
    const seconds = window?.limit_window_seconds;
    return [window?.used_percent, window?.reset_at * 1000, seconds === 604800 ? "weekly" : seconds === 18000 ? "session" : null];
  };
  const usageLimit = body?.rate_limit?.limit_reached && body.rate_limit.allowed !== true
    ? quotaLimit([windowLimit(body.rate_limit.primary_window), windowLimit(body.rate_limit.secondary_window)])
    : null;
  return { email, plan, windows, blocked, usageLimit, error: windows.length ? null : "this plan does not expose limits" };
}

/** A later reset is needed when two account-wide windows are exhausted. */
function quotaLimit(windows: [number, number, SubscriptionLimit["window"]][]): SubscriptionLimit | null {
  const hit = windows.filter(([percent]) => Number.isFinite(percent) && percent >= 100);
  if (!hit.length) return null;
  const validReset = (reset: number) => Number.isFinite(reset) && reset > 0 && reset <= 8_640_000_000_000_000;
  const unknown = hit.find(([, reset]) => !validReset(reset));
  if (unknown) return { window: unknown[2], resetsAt: null };
  const [, reset, window] = hit.reduce((latest, next) => next[1] > latest[1] ? next : latest);
  return { window, resetsAt: reset };
}

export async function fetchAccountQuota(account: AgentAccount, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<AccountQuota> {
  return account.backend === "claude" ? fetchClaudeQuota(account, env, timeoutMs) : fetchCodexQuota(account, timeoutMs);
}

async function fetchCodexQuota(account: AgentAccount, timeoutMs = 15_000): Promise<AccountQuota> {
  const fetchedAt = new Date().toISOString();
  const creds = await readCodexCredentials(account);
  // The sign-in's own claims name the account and plan when the usage call is refused.
  const base = { provider: "codex" as const, account: account.id, default: account.default, email: creds?.email ?? null, plan: codexPlanLabel(creds?.plan), windows: [], blocked: null, usageLimit: null, signIn: null, fetchedAt };
  if (!creds) return { ...base, error: "not signed in: run `codex login`", signIn: "missing" };
  const headers = codexRequestHeaders(creds);
  let body: any;
  try {
    const res = await fetch(`${CODEX_BACKEND}/wham/usage`, { headers, signal: AbortSignal.timeout(timeoutMs) });
    if (res.status === 401 || res.status === 403) return { ...base, error: "sign-in expired: run `codex login`", signIn: "expired" };
    if (!res.ok) return { ...base, error: `usage endpoint returned ${res.status}` };
    body = await res.json();
  } catch (error) {
    return { ...base, error: `could not reach chatgpt.com (${String((error as Error)?.message ?? error)})` };
  }
  const quota = { ...base, ...parseCodexQuota(body) };
  // The usage answer counts the account's resets; their list is a second call.
  if (!(Number(body?.rate_limit_reset_credits?.available_count) > 0)) return { ...quota, resets: [] };
  try {
    const res = await fetch(`${CODEX_BACKEND}/wham/rate-limit-reset-credits`, { headers, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return { ...quota, resetsError: `the reset list returned ${res.status}` };
    return { ...quota, resets: parseCodexResets(await res.json()) };
  } catch (error) {
    return { ...quota, resetsError: `could not list resets (${String((error as Error)?.message ?? error)})` };
  }
}

// Codex's own ChatGPT backend (codex-rs/backend-client, PathStyle::ChatGptApi).
const CODEX_BACKEND = "https://chatgpt.com/backend-api";

/** The headers Codex sends for this account's sign-in, or null when it is signed out. */
async function codexHeaders(account: AgentAccount): Promise<Record<string, string> | null> {
  const creds = await readCodexCredentials(account);
  return creds ? codexRequestHeaders(creds) : null;
}

function codexRequestHeaders(creds: CodexCredentials): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${creds.accessToken}`,
    "User-Agent": "rudder-usage",
  };
  if (creds.accountId) headers["chatgpt-account-id"] = creds.accountId;
  return headers;
}

/** Pure: Codex's `/wham/rate-limit-reset-credits` body -> the resets ready to use, the soonest to expire first. */
export function parseCodexResets(body: any): UsageReset[] {
  const credits = Array.isArray(body?.credits) ? body.credits : [];
  const iso = (value: unknown) => {
    const at = typeof value === "string" ? Date.parse(value) : NaN;
    return Number.isFinite(at) ? new Date(at).toISOString() : null;
  };
  return credits
    .filter((credit: any) => credit?.status === "available" && typeof credit.id === "string" && credit.id)
    .map((credit: any): UsageReset => ({
      id: credit.id,
      title: typeof credit.title === "string" && credit.title ? credit.title : "Usage reset",
      // Help center: a full reset "refreshes your 5-hour and weekly Codex usage windows".
      refills: "Refills your 5-hour and weekly Codex usage now. Your next weekly reset moves to 7 days after your next request.",
      expiresAt: iso(credit.expires_at),
      count: 1,
      // Codex itself answers when there is nothing to refill (CODEX_RESET_OUTCOMES).
      unavailable: null,
    }))
    .sort((a: UsageReset, b: UsageReset) => (a.expiresAt ?? "\uffff").localeCompare(b.expiresAt ?? "\uffff"));
}

// What Codex's consume answer says (codex-rs/backend-client ConsumeRateLimitResetCreditCode).
const CODEX_RESET_OUTCOMES: Record<string, UsageResetResult> = {
  reset: { ok: true, message: "Codex usage is refilled." },
  nothing_to_reset: { ok: false, message: "Codex usage has room left, so the reset was not used." },
  no_credit: { ok: false, message: "That reset is no longer available." },
  already_redeemed: { ok: false, message: "That reset was already used." },
};

async function redeemCodexReset(account: AgentAccount, resetId: string): Promise<UsageResetResult> {
  const headers = await codexHeaders(account);
  if (!headers) throw new Error("Codex is not signed in on this machine: run `codex login`");
  const res = await fetch(`${CODEX_BACKEND}/wham/rate-limit-reset-credits/consume`, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ redeem_request_id: randomUUID(), credit_id: resetId }),
    signal: AbortSignal.timeout(20_000),
  });
  if (res.status === 401 || res.status === 403) throw new Error("Codex's sign-in expired: run `codex login`");
  if (!res.ok) throw new Error(`Codex's reset request returned ${res.status}`);
  const code = ((await res.json()) as { code?: unknown } | null)?.code;
  const outcome = typeof code === "string" ? CODEX_RESET_OUTCOMES[code] : undefined;
  if (!outcome) throw new Error(`Codex answered the reset with an unknown code: ${String(code)}`);
  return outcome;
}

/**
 * Use one of an account's usage resets (AccountQuota.resets) now, then drop
 * the account's cached meters so the next read shows the refill.
 */
export async function redeemUsageReset(
  opts: { provider: QuotaProvider; account: string; resetId: string; env: NodeJS.ProcessEnv },
): Promise<UsageResetResult> {
  const { provider, account: id, resetId, env } = opts;
  let result: UsageResetResult;
  if (provider === "codex") {
    const account = (await listAccounts(env)).codex.find((entry) => entry.id === id);
    if (!account) throw new Error(`no Codex account ${id} on this machine`);
    result = await redeemCodexReset(account, resetId);
  } else if (provider === "claude") {
    const account = (await listAccounts(env)).claude.find((entry) => entry.id === id);
    if (!account) throw new Error(`no Claude account ${id} on this machine`);
    result = await redeemClaudeReset(account, env, resetId);
  } else if (provider === "antigravity") {
    if (id !== MAIN_ACCOUNT) throw new Error(`no Antigravity account ${id} on this machine`);
    result = await redeemAntigravityReset(env, resetId);
  } else {
    throw new Error(`Rudder cannot use ${provider} resets`);
  }
  quotaAccountCache.delete(`${quotaEnvScope(env)}|${provider}:${id}`);
  return result;
}

// Antigravity: the quota summary agy's own `/usage` shows. agy 1.5.15 asks
// this host for it, with the body and User-Agent below (seen on the wire).
// The server picks which groups to send from the client version in the
// User-Agent: an old version gets no Gemini group, so Rudder sends the
// installed agy's own version.
const ANTIGRAVITY_API = "https://daily-cloudcode-pa.googleapis.com/v1internal";

type AntigravityCredentials = { accessToken: string; expiresAt: number; authMethod: string; email: string | null; hasRefreshToken: boolean };

/** agy's stored sign-in: `{ token: { access_token, expiry }, auth_method, id_token_email }`. */
export function parseAntigravityToken(raw: string): AntigravityCredentials {
  const parsed = JSON.parse(raw);
  const token = parsed?.token;
  if (typeof token?.access_token !== "string" || !token.access_token) throw new Error("it has no access token");
  const expiresAt = Date.parse(token.expiry);
  if (!Number.isFinite(expiresAt)) throw new Error("it has no expiry time");
  if (typeof parsed.auth_method !== "string" || !parsed.auth_method) throw new Error("it names no sign-in method");
  return {
    accessToken: token.access_token,
    expiresAt,
    authMethod: parsed.auth_method,
    email: typeof parsed.id_token_email === "string" && parsed.id_token_email ? parsed.id_token_email : null,
    hasRefreshToken: typeof token.refresh_token === "string" && token.refresh_token.length > 0,
  };
}

/**
 * agy keeps its sign-in in the OS keyring when there is one (go-keyring:
 * service "gemini", account "antigravity", value prefixed with its encoding),
 * and in `~/.gemini/antigravity-cli/antigravity-oauth-token` when there is
 * none, as on a Linux home. Null when agy holds no sign-in.
 */
async function readAntigravityCredentials(env: NodeJS.ProcessEnv): Promise<AntigravityCredentials | null> {
  let raw: string;
  if (process.platform === "darwin") {
    try {
      const { stdout } = await execFileAsync("security", ["find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], { timeout: 5000, env });
      raw = stdout.trim();
    } catch (error) {
      // `security` exits 44 when the keychain has no such item.
      if ((error as { code?: unknown }).code === 44) return null;
      throw error;
    }
    if (raw.startsWith("go-keyring-base64:")) raw = Buffer.from(raw.slice("go-keyring-base64:".length), "base64").toString("utf8");
    else if (raw.startsWith("go-keyring-encoded:")) raw = Buffer.from(raw.slice("go-keyring-encoded:".length), "hex").toString("utf8");
  } else {
    const home = env.HOME?.trim() || os.homedir();
    try {
      raw = await fsp.readFile(path.join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token"), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }
  return parseAntigravityToken(raw);
}

function agyBinFor(env: NodeJS.ProcessEnv): string {
  return env.RUDDER_AGY_BIN?.trim() || agyBin();
}

/** The installed agy's version, or null when agy is not installed. Cached per binary path. */
async function agyVersion(env: NodeJS.ProcessEnv): Promise<string | null> {
  const bin = agyBinFor(env);
  const cached = agyVersionCache.get(bin);
  if (cached) return cached;
  const version = await new Promise<string | null>((resolve, reject) => {
    const child = execFile(bin, ["--version"], { timeout: 10_000, env }, (error, stdout) => {
      if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return resolve(null);
      if (error) return reject(error);
      const raw = String(stdout).trim();
      const match = /^(\d+\.\d+\.\d+)/.exec(raw);
      if (!match) return reject(new Error(`agy --version printed ${JSON.stringify(raw.slice(0, 60))}`));
      resolve(match[1]);
    });
    // agy waits on an open stdin pipe it inherits (src/models.ts).
    child.stdin?.end();
  });
  if (version) agyVersionCache.set(bin, version);
  return version;
}

/** Ask agy itself to refresh an expired OAuth access token via a read-only models query. */
async function renewAntigravityToken(env: NodeJS.ProcessEnv): Promise<void> {
  const bin = agyBinFor(env);
  const home = env.HOME?.trim() || os.homedir();
  const key = `${bin}|${home}`;
  const last = agyRenewAttemptAt.get(key) ?? 0;
  if (Date.now() - last < ANTIGRAVITY_RENEW_COOLDOWN_MS) return;
  agyRenewAttemptAt.set(key, Date.now());
  await new Promise<void>((resolve) => {
    const child = execFile(bin, ["--output-format", "json", "models"], { cwd: home, env, timeout: 15_000, maxBuffer: 16 * 1024 * 1024 }, () => resolve());
    child.stdin?.end();
  });
}

/** The User-Agent agy itself sends, minus its build number, which the server does not need. */
export function antigravityUserAgent(version: string, authMethod: string, platform: NodeJS.Platform = process.platform, arch: string = process.arch): string {
  return `antigravity/cli/${version} (aidev_client; os_type=${platform}; arch=${arch === "x64" ? "amd64" : arch}; auth_method=${authMethod})`;
}

const ANTIGRAVITY_WINDOWS: Record<string, string> = { "5h": "Session (5h)", weekly: "Weekly" };

/**
 * Pure: agy's `retrieveUserQuotaSummary` body and `loadCodeAssist` body ->
 * meters. Each group is a pool of models with its own limits (Gemini 4 Neon
 * shares "Gemini Models" with Hydrogen and Flash), each bucket a window with
 * the exact fraction left. A pool is named without its " models" suffix, so
 * "Gemini · Weekly" fits the popover. An untouched bucket's reset time only rolls with
 * the clock, so a full bucket has none, as agy's own `/usage` shows.
 */
export function parseAntigravityQuota(summary: any, codeAssist: any): Omit<AccountQuota, "fetchedAt" | "provider" | "account" | "default" | "email" | "signIn"> {
  const windows: QuotaWindow[] = [];
  const unread: string[] = [];
  const spent = new Set<string>();
  const pools = new Map<string, QuotaPool>();
  const groups: { name: string | null; buckets: any[] }[] = [
    ...(Array.isArray(summary?.groups) ? summary.groups : []).map((g: any) => ({ name: typeof g?.displayName === "string" ? g.displayName.replace(/\s+models$/i, "") : null, buckets: Array.isArray(g?.buckets) ? g.buckets : [] })),
    { name: null, buckets: Array.isArray(summary?.buckets) ? summary.buckets : [] },
  ];
  for (const group of groups) {
    const isPrimary = group.name === null || group.name === "Gemini";
    for (const bucket of group.buckets) {
      if (bucket?.disabled === true) continue;
      const span = ANTIGRAVITY_WINDOWS[bucket?.window] ?? String(bucket?.displayName || bucket?.window || bucket?.bucketId);
      const label = group.name ? `${group.name} · ${span}` : span;
      const left = bucket?.remainingFraction;
      if (typeof left !== "number" || !Number.isFinite(left)) {
        unread.push(label);
        continue;
      }
      const fraction = Math.max(0, Math.min(1, left));
      if (isPrimary && fraction <= 0) spent.add(group.name ?? "Gemini");
      // A pool is spent when any of its windows is; it works again at the
      // latest reset among those.
      const pool = pools.get(group.name ?? "Gemini") ?? { name: group.name ?? "Gemini", spent: false, resetsAt: null };
      if (fraction <= 0) {
        const resetsAt = typeof bucket.resetTime === "string" && Number.isFinite(Date.parse(bucket.resetTime)) ? bucket.resetTime : null;
        pool.resetsAt = pool.spent && pool.resetsAt !== null && (resetsAt === null || Date.parse(pool.resetsAt) >= Date.parse(resetsAt)) ? pool.resetsAt : resetsAt;
        pool.spent = true;
      }
      pools.set(pool.name, pool);
      windows.push({
        label,
        percent: Math.round((1 - fraction) * 100),
        resetsAt: fraction < 1 && typeof bucket.resetTime === "string" ? bucket.resetTime : null,
      });
    }
  }
  const tier = codeAssist?.paidTier?.name ?? codeAssist?.currentTier?.name;
  const error = unread.length
    ? `Antigravity did not say how much is left of ${unread.join(", ")}`
    : windows.length ? null : "Antigravity sent no quota for this account";
  // Which pool ran out: the other pools' models still work.
  const blocked = spent.size ? `${[...spent].join(" and ")} models used up` : null;
  const resets = parseAntigravityResets(summary);
  return { plan: typeof tier === "string" && tier ? tier : null, windows, blocked, usageLimit: null, pools: [...pools.values()], resets, error };
}

// Why agy will not use a banked reset yet (QuotaSummaryBankedResetIneligibleReason), in agy's own words.
const ANTIGRAVITY_RESET_INELIGIBLE: Record<string, string> = {
  QUOTA_SUMMARY_BANKED_RESET_INELIGIBLE_REASON_USAGE_BELOW_THRESHOLD: "Usable once less than 20% of this pool is left.",
  QUOTA_SUMMARY_BANKED_RESET_INELIGIBLE_REASON_PLAN_MANAGER_ONLY: "Only your Google One family plan manager can use banked resets.",
};

/**
 * Pure: the banked resets in agy's `retrieveUserQuotaSummary` body
 * (`bankedResets`, agy 1.5.29 quota_summary.proto), the soonest to expire
 * first. Each refills the groups whose buckets it names, to full, and keeps
 * the weekly schedule.
 */
export function parseAntigravityResets(summary: any): UsageReset[] {
  const banked = Array.isArray(summary?.bankedResets) ? summary.bankedResets : [];
  const groups = Array.isArray(summary?.groups) ? summary.groups : [];
  const poolOf = (bucketId: unknown) => {
    const group = groups.find((g: any) => Array.isArray(g?.buckets) && g.buckets.some((b: any) => b?.bucketId === bucketId));
    return typeof group?.displayName === "string" ? group.displayName.replace(/\s+models$/i, "") : null;
  };
  return banked
    .filter((reset: any) => typeof reset?.resetId === "string" && reset.resetId && Number(reset.remainingCount) > 0)
    .map((reset: any): UsageReset => {
      const names = [...new Set((Array.isArray(reset.bucketIds) ? reset.bucketIds : []).map(poolOf).filter(Boolean))] as string[];
      const expires = typeof reset.expireTime === "string" ? Date.parse(reset.expireTime) : NaN;
      const why = typeof reset.ineligibleReason === "string" ? ANTIGRAVITY_RESET_INELIGIBLE[reset.ineligibleReason] : undefined;
      return {
        id: reset.resetId,
        title: typeof reset.displayLabel === "string" && reset.displayLabel ? reset.displayLabel : "Banked reset",
        refills: `Refills your ${names.length ? names.join(" and ") : "Antigravity"} usage to full now. Your weekly reset date stays the same.`,
        expiresAt: Number.isFinite(expires) ? new Date(expires).toISOString() : null,
        count: Number(reset.remainingCount),
        unavailable: reset.claimable === true ? null : (why ?? "Antigravity does not allow using it right now."),
      };
    })
    .sort((a: UsageReset, b: UsageReset) => (a.expiresAt ?? "\uffff").localeCompare(b.expiresAt ?? "\uffff"));
}

/**
 * Null when agy is not installed or holds no sign-in: nothing to meter.
 */
export async function fetchAntigravityQuota(env: NodeJS.ProcessEnv, { force = false, timeoutMs = 15_000 } = {}): Promise<AccountQuota | null> {
  const fetchedAt = new Date().toISOString();
  const base = { provider: "antigravity" as const, account: MAIN_ACCOUNT, default: true, email: null, plan: null, windows: [], blocked: null, usageLimit: null, signIn: null, fetchedAt };
  const reason = (error: unknown) => String((error as Error)?.message ?? error);
  let version: string | null;
  try {
    version = await agyVersion(env);
  } catch (error) {
    return { ...base, error: `could not run agy --version (${reason(error)})` };
  }
  if (version === null) return null;
  let creds: AntigravityCredentials | null;
  try {
    creds = await readAntigravityCredentials(env);
  } catch (error) {
    return { ...base, error: `could not read agy's sign-in (${reason(error)})` };
  }
  if (!creds) return null;
  creds = await renewedAntigravityCredentials(env, creds);
  const signedIn = { ...base, email: creds.email };
  if (creds.expiresAt <= Date.now()) return { ...signedIn, error: "sign-in expired: start an Antigravity agent or run `agy` once to renew it", signIn: "expired" };
  const post = antigravityPoster(version, creds, timeoutMs);
  const assistKey = `${creds.email || ""}|${creds.authMethod}`;
  try {
    const cachedAssist = !force ? agyAssistCache.get(assistKey) : undefined;
    let project: string;
    let codeAssist: any;
    if (cachedAssist && Date.now() - cachedAssist.at < ANTIGRAVITY_ASSIST_TTL_MS) {
      project = cachedAssist.project;
      codeAssist = cachedAssist.codeAssist;
    } else {
      const assistRes = await post("loadCodeAssist", { metadata: { ideType: "ANTIGRAVITY" } });
      if (assistRes.status === 401) {
        agyAssistCache.delete(assistKey);
        return { ...signedIn, error: "sign-in rejected: run `agy` once to renew it", signIn: "expired" };
      }
      if (!assistRes.ok) return { ...signedIn, error: `Antigravity's account lookup returned ${assistRes.status}` };
      codeAssist = await assistRes.json();
      project = codeAssist?.cloudaicompanionProject;
      if (typeof project !== "string" || !project) return { ...signedIn, error: "Antigravity named no quota project for this account" };
      agyAssistCache.set(assistKey, { at: Date.now(), project, codeAssist });
    }
    const summaryRes = await post("retrieveUserQuotaSummary", { project });
    if (summaryRes.status === 401) {
      agyAssistCache.delete(assistKey);
      return { ...signedIn, error: "sign-in rejected: run `agy` once to renew it", signIn: "expired" };
    }
    if (!summaryRes.ok) {
      agyAssistCache.delete(assistKey);
      // Google's own message says why, in words a person can act on.
      const message = ((await summaryRes.json().catch(() => null)) as any)?.error?.message;
      return { ...signedIn, error: `Antigravity does not report usage for this account (${summaryRes.status}${typeof message === "string" && message ? `: ${message}` : ""})` };
    }
    return { ...signedIn, ...parseAntigravityQuota(await summaryRes.json(), codeAssist) };
  } catch (error) {
    return { ...signedIn, error: `could not reach daily-cloudcode-pa.googleapis.com (${reason(error)})` };
  }
}

/** agy's sign-in, renewed by agy itself when its access token has expired and it can be. */
async function renewedAntigravityCredentials(env: NodeJS.ProcessEnv, creds: AntigravityCredentials): Promise<AntigravityCredentials> {
  if (creds.expiresAt > Date.now() || !creds.hasRefreshToken) return creds;
  await renewAntigravityToken(env);
  try {
    return (await readAntigravityCredentials(env)) ?? creds;
  } catch {
    // Keep the prior credentials to report the expiry cleanly.
    return creds;
  }
}

/** Calls agy's backend the way agy does: its sign-in and its own User-Agent. */
function antigravityPoster(version: string, creds: AntigravityCredentials, timeoutMs: number) {
  const headers = {
    Authorization: `Bearer ${creds.accessToken}`,
    "Content-Type": "application/json",
    "User-Agent": antigravityUserAgent(version, creds.authMethod),
  };
  return (method: string, body: unknown) =>
    fetch(`${ANTIGRAVITY_API}:${method}`, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
}

/** Google's own message for a failed call, which says why in words a person can act on. */
async function antigravityFailure(res: Response, what: string): Promise<Error> {
  const message = ((await res.json().catch(() => null)) as any)?.error?.message;
  return new Error(`${what} returned ${res.status}${typeof message === "string" && message ? `: ${message}` : ""}`);
}

/**
 * Claim one of agy's banked resets (agy 1.5.29 `claimBankedQuotaReset`):
 * the account's quota project, the reset's id and a request id agy uses
 * to recognize a repeat. The answer carries the refreshed quota summary.
 */
async function redeemAntigravityReset(env: NodeJS.ProcessEnv, resetId: string): Promise<UsageResetResult> {
  const version = await agyVersion(env);
  if (!version) throw new Error("Antigravity is not installed on this machine");
  const stored = await readAntigravityCredentials(env);
  if (!stored) throw new Error("Antigravity is not signed in on this machine");
  const creds = await renewedAntigravityCredentials(env, stored);
  if (creds.expiresAt <= Date.now()) throw new Error("Antigravity's sign-in expired: start an Antigravity agent or run `agy` once to renew it");
  const post = antigravityPoster(version, creds, 20_000);
  const assistRes = await post("loadCodeAssist", { metadata: { ideType: "ANTIGRAVITY" } });
  if (!assistRes.ok) throw await antigravityFailure(assistRes, "Antigravity's account lookup");
  const project = ((await assistRes.json()) as any)?.cloudaicompanionProject;
  if (typeof project !== "string" || !project) throw new Error("Antigravity named no quota project for this account");
  const res = await post("claimBankedQuotaReset", { project, resetId, requestId: randomUUID() });
  if (!res.ok) throw await antigravityFailure(res, "Antigravity's reset request");
  return { ok: true, message: "Antigravity usage is refilled." };
}

/** A failed lookup is retried soon, not cached for the full five minutes. */
const QUOTA_ERROR_TTL_MS = 20 * 1000;

function quotaEnvScope(env: NodeJS.ProcessEnv): string {
  return [env.HOME ?? "", env.RUDDER_HOME ?? "", env.CLAUDE_CONFIG_DIR ?? "", env.CODEX_HOME ?? "", env.RUDDER_AGY_BIN ?? ""].join("|");
}

async function cachedAccountQuota(
  key: string,
  force: boolean,
  load: () => Promise<AccountQuota | null>,
): Promise<AccountQuota | null> {
  const hit = quotaAccountCache.get(key);
  if (!force && hit) {
    const ttl = hit.quota?.error ? QUOTA_ERROR_TTL_MS : QUOTA_TTL_MS;
    if (Date.now() - hit.at < ttl) return hit.quota;
  }
  const quota = await load();
  quotaAccountCache.set(key, { at: Date.now(), quota });
  return quota;
}

/**
 * Every account's meters, main first within each provider. `env` is the one
 * agents run with (src/accounts.ts says why the home passes its own). Each
 * account has its own cache TTL so a failed lookup on one provider retries in
 * 20s without re-fetching healthy providers before their 5-minute TTL.
 */
export async function fetchQuota(opts: { force?: boolean; env: NodeJS.ProcessEnv }): Promise<QuotaReport> {
  const env = opts.env;
  const force = Boolean(opts.force);
  const scope = quotaEnvScope(env);
  const all = await listAccounts(env);
  const [accounts, antigravity] = await Promise.all([
    Promise.all([
      ...all.claude.map((account) => cachedAccountQuota(`${scope}|claude:${account.id}`, force, () => fetchClaudeQuota(account, env))),
      ...all.codex.map((account) => cachedAccountQuota(`${scope}|codex:${account.id}`, force, () => fetchCodexQuota(account))),
    ]),
    cachedAccountQuota(`${scope}|antigravity:${MAIN_ACCOUNT}`, force, () => fetchAntigravityQuota(env, { force })),
  ]);
  const list = accounts.filter((a): a is AccountQuota => a !== null);
  if (antigravity) list.push(antigravity);
  const latest = list.reduce((max, a) => (a.fetchedAt > max ? a.fetchedAt : max), "");
  return { accounts: list, fetchedAt: latest || new Date().toISOString(), ttlSeconds: QUOTA_TTL_MS / 1000 };
}

// ---------------------------------------------------------------------------
// Machine resources.
// ---------------------------------------------------------------------------

export type ProcessKind = "rudder" | "claude" | "codex" | "opencode" | "other";

export type ProcessRow = {
  pid: number;
  ppid: number;
  kind: ProcessKind;
  cpu: number;
  /** Resident set, bytes. */
  rss: number;
  elapsed: string;
  command: string;
};

export type MachineReport = {
  at: string;
  cpus: number;
  load: number[];
  totalMem: number;
  freeMem: number;
  rudder: { cpu: number; rss: number; pid: number };
  processes: ProcessRow[];
  byKind: Record<ProcessKind, { cpu: number; rss: number; count: number }>;
};

/**
 * Classify by the EXECUTABLE, not the whole command line: a Claude worker's
 * argv carries `--settings ~/.rudder/signals/...`, so matching "rudder"
 * anywhere in the line filed every agent under rudder. For interpreters
 * (`node`, `bun`) the script path is the executable.
 */
export function classifyCommand(command: string): ProcessKind {
  const argv = command.trim().split(/\s+/);
  let exe = (argv[0] ?? "").toLowerCase();
  if (/(^|\/)(node|bun|deno)(\d+)?$/.test(exe) && argv[1]) exe = argv[1].toLowerCase();
  const base = exe.split("/").pop() ?? "";
  if (base === "rudder-native" || base === "rudder" || exe.includes("/rudder/dist/") || exe.includes("@exla/rudder/") || exe.includes("@viraatdas/rudder/")) {
    return "rudder";
  }
  if (base === "claude" || exe.includes("/claude/versions/") || exe.includes("@anthropic-ai/claude-code")) return "claude";
  if (base === "codex" || base === "codex.js" || exe.includes("@openai/codex") || exe.includes("codex computer use.app") || exe.includes("codex-code-mode-host")) {
    return "codex";
  }
  if (base === "opencode" || exe.includes("/.opencode/")) return "opencode";
  return "other";
}

/** Pure: `ps -axo pid=,ppid=,pcpu=,rss=,etime=,args=` → agent-related rows. */
export function parsePsOutput(text: string): ProcessRow[] {
  const rows: ProcessRow[] = [];
  for (const line of text.split("\n")) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+([\d.]+)\s+(\d+)\s+(\S+)\s+(.*)$/);
    if (!m) continue;
    const command = m[6] ?? "";
    const kind = classifyCommand(command);
    if (kind === "other") continue;
    rows.push({
      pid: Number(m[1]),
      ppid: Number(m[2]),
      kind,
      cpu: Number(m[3]),
      rss: Number(m[4]) * 1024,
      elapsed: m[5] ?? "",
      command,
    });
  }
  return rows.sort((a, b) => b.cpu - a.cpu || b.rss - a.rss);
}

/**
 * `os.freemem()` on macOS counts only truly free pages, so a healthy Mac reads
 * as 99% used. vm_stat's inactive + speculative + purgeable pages are
 * reclaimable and count as available, which is what Activity Monitor shows.
 */
export function parseVmStat(text: string): number | null {
  const pageSize = Number(text.match(/page size of (\d+) bytes/)?.[1] ?? 0);
  if (!pageSize) return null;
  const page = (name: string) => Number(text.match(new RegExp(`${name}:\\s+(\\d+)`))?.[1] ?? 0);
  const available = page("Pages free") + page("Pages inactive") + page("Pages speculative") + page("Pages purgeable");
  return available * pageSize;
}

async function availableMemory(): Promise<number> {
  if (process.platform === "darwin") {
    try {
      const { stdout } = await execFileAsync("vm_stat", [], { timeout: 3000 });
      const available = parseVmStat(stdout);
      if (available !== null) return available;
    } catch {
      // fall through to os.freemem
    }
  }
  return os.freemem();
}

export async function machineResources(): Promise<MachineReport> {
  let processes: ProcessRow[] = [];
  try {
    const { stdout } = await execFileAsync("ps", ["-axo", "pid=,ppid=,pcpu=,rss=,etime=,args="], {
      timeout: 5000,
      maxBuffer: 16 * 1024 * 1024,
    });
    processes = parsePsOutput(stdout);
  } catch {
    processes = [];
  }
  const byKind: MachineReport["byKind"] = {
    rudder: { cpu: 0, rss: 0, count: 0 },
    claude: { cpu: 0, rss: 0, count: 0 },
    codex: { cpu: 0, rss: 0, count: 0 },
    opencode: { cpu: 0, rss: 0, count: 0 },
    other: { cpu: 0, rss: 0, count: 0 },
  };
  for (const row of processes) {
    byKind[row.kind].cpu += row.cpu;
    byKind[row.kind].rss += row.rss;
    byKind[row.kind].count += 1;
  }
  const self = processes.find((p) => p.pid === process.pid);
  return {
    at: new Date().toISOString(),
    cpus: os.cpus().length,
    load: os.loadavg(),
    totalMem: os.totalmem(),
    freeMem: await availableMemory(),
    rudder: { cpu: self?.cpu ?? 0, rss: self?.rss ?? process.memoryUsage().rss, pid: process.pid },
    processes: processes.slice(0, 60),
    byKind,
  };
}
