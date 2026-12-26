// Native Git-grounded shared memory across every agent, task, and harness on
// this home. Zero external daemons, zero extra API keys, <15 MB RAM, instant
// write-to-read visibility:
//
// - Curated memory lives as human-readable Markdown files in
//   `<dataDir>/global/*.md` and `<dataDir>/projects/<slug>/*.md` (outside repo
//   working trees so parallel jj workspaces never conflict).
// - Local SQLite FTS5 (`node:sqlite`) indexes both curated Markdown entries and
//   settled top-level episodic run outcomes with BM25 + coverage + freshness ranking.
// - Code-anchored project memories record the repo HEAD commit SHA and check
//   what changed since on read, so memories referencing changed or deleted files
//   are automatically flagged STALE and demoted. "Now" is the default branch
//   when an idle checkout sits behind it (`currentCommit`).
// - Claude Code's own notes (`~/.claude/projects/<dir>/memory/*.md`) are indexed
//   read-only for their project, so every harness finds them. Claude owns the files.
// - `<dataDir>/launch/<dir>.json` lists each project's notes, one line each. The
//   dashboard picks the ones that match a new agent's task (native launch_notes.rs).

import { CONTEXT_TOOL, selectContext } from "./context-decisions.mjs";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { clip, readText, writeFileAtomic } from "./utils.mjs";

export const MEMORY_SERVER = "rudder_memory";

const SETTLED_STATUSES = new Set(["done", "review", "waiting"]);
const MIN_SYNC_CHARS = 60;
const SYNC_DEBOUNCE_MS = 3000;
const MAX_EPISODIC_PER_PROJECT = 200;
const MAX_PROFILE_LINES = 40;
const GIT_DIFF_TIMEOUT_MS = 1500;
const GIT_DIFF_CACHE_MAX = 128;
const NOTES_SCAN_MS = 60_000;
const MAX_NOTE_CHARS = 6000;
const LAUNCH_NOTE_CHARS = 260;

export const GLOBAL_KINDS = new Set(["preference", "environment"]);
export const PROJECT_KINDS = new Set(["landmine", "decision", "active"]);
export const VALID_KINDS = new Set([...GLOBAL_KINDS, ...PROJECT_KINDS]);

const KIND_TO_FILE = {
  preference: "preferences.md",
  environment: "environment.md",
  landmine: "landmines.md",
  decision: "decisions.md",
  active: "active.md",
};

const GENERIC_TITLES = new Set(["general", "untitled", "chat", "task", "new chat", "new task"]);
const STOPWORDS = new Set([
  "the", "and", "for", "with", "this", "that", "from", "into", "your", "our", "not", "are", "was", "were",
  "has", "have", "had", "but", "can", "all", "new", "fix", "add", "update", "check", "make", "use", "run",
  "how", "why", "what", "when", "where", "about", "also", "then", "just", "now", "more", "some", "work",
  "working", "rudder", "project", "agent", "task", "review", "done", "status", "does", "did", "will", "should",
]);

const FILE_EXTS = new Set([
  "ts", "tsx", "js", "mjs", "cjs", "jsx", "rs", "py", "go", "sh", "sql", "css", "html", "json", "toml", "yaml", "yml", "md", "swift", "kt", "sv", "v", "c", "cc", "cpp", "h", "hpp",
]);

export function sanitizeNamespace(raw) {
  const slug = String(raw || "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 64);
  return slug || "global";
}

export function namespaceFor(scope, projectName) {
  if (scope === "global") return "global";
  if (projectName) return `project_${sanitizeNamespace(projectName)}`;
  return "global";
}

export function normalizeMemoryText(text) {
  return String(text || "")
    .replace(/^\s*\[[^\]]{1,64}\]\s*/, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function significantTokens(text) {
  const tokens = new Set();
  for (const match of String(text || "").toLowerCase().matchAll(/[a-z0-9_./-]{2,}/g)) {
    for (const part of match[0].split(/[./_-]+/)) {
      if (part.length >= 2 && !STOPWORDS.has(part)) tokens.add(part);
    }
  }
  return tokens;
}

export function titleMatchesOutcome(title, outcome, { agentId = "" } = {}) {
  const cleanTitle = String(title || "").trim();
  if (!cleanTitle) return false;
  if (agentId && cleanTitle === agentId) return false;
  if (GENERIC_TITLES.has(cleanTitle.toLowerCase())) return false;
  const titleTokens = significantTokens(cleanTitle);
  if (titleTokens.size === 0) return false;
  const outcomeTokens = significantTokens(outcome);
  let matched = 0;
  for (const token of titleTokens) {
    if (outcomeTokens.has(token)) matched += 1;
  }
  const minMatches = Math.min(2, titleTokens.size);
  return matched >= minMatches && matched / titleTokens.size >= 0.4;
}

export function extractCodeAnchors(text, repoDir = null) {
  const found = new Set();
  const re = /(?:^|[\s(`"'\[])([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+\.[A-Za-z0-9]{1,6})(?::\d+(?:-\d+)?)?(?=$|[\s)`"',;:\].!?])/g;
  for (const match of String(text || "").matchAll(re)) {
    const candidate = match[1].replace(/^\.\//, "");
    if (candidate.startsWith("http") || candidate.includes("..")) continue;
    const ext = candidate.split(".").pop()?.toLowerCase() || "";
    if (!FILE_EXTS.has(ext)) continue;
    found.add(candidate);
  }
  const present = repoDir ? presentFiles(repoDir, [...found]) : found;
  return [...found].filter((rel) => present.has(rel)).slice(0, 8);
}

function gitDirsOf(repoDir) {
  let gitDir = path.join(repoDir, ".git");
  if (fs.statSync(gitDir).isFile()) {
    const m = /^gitdir:\s*(.+)$/i.exec(fs.readFileSync(gitDir, "utf8").trim());
    if (!m) return [];
    gitDir = path.resolve(repoDir, m[1].trim());
  }
  const commonRaw = readText(path.join(gitDir, "commondir"))?.trim();
  return commonRaw ? [gitDir, path.resolve(gitDir, commonRaw)] : [gitDir];
}

const shortSha = (value) => (/^[0-9a-f]{7,40}$/i.test(value || "") ? value.slice(0, 8).toLowerCase() : null);

function readRef(dirs, refName) {
  for (const dir of dirs) {
    const sha = shortSha(readText(path.join(dir, refName))?.trim());
    if (sha) return sha;
    for (const line of (readText(path.join(dir, "packed-refs")) || "").split(/\r?\n/)) {
      if (!line || line.startsWith("#") || line.startsWith("^")) continue;
      const [packed, name] = line.trim().split(/\s+/);
      if (name === refName && shortSha(packed)) return shortSha(packed);
    }
  }
  return null;
}

export function readRepoCommit(repoDir) {
  if (!repoDir) return null;
  try {
    const dirs = gitDirsOf(repoDir);
    if (!dirs.length) return null;
    const head = fs.readFileSync(path.join(dirs[0], "HEAD"), "utf8").trim();
    const ref = /^ref:\s*(.+)$/.exec(head);
    return ref ? readRef(dirs, ref[1].trim()) : shortSha(head);
  } catch {
    return null;
  }
}

function readDefaultBranchCommit(repoDir) {
  try {
    const dirs = gitDirsOf(repoDir);
    for (const dir of dirs) {
      const remote = /^ref:\s*refs\/remotes\/origin\/(.+)$/.exec(readText(path.join(dir, "refs/remotes/origin/HEAD"))?.trim() || "");
      if (remote) return readRef(dirs, `refs/heads/${remote[1]}`);
    }
    return readRef(dirs, "refs/heads/main") || readRef(dirs, "refs/heads/master");
  } catch {
    return null;
  }
}

function git(repoDir, args) {
  return execFileSync("git", args, {
    cwd: repoDir, encoding: "utf8", timeout: GIT_DIFF_TIMEOUT_MS, stdio: ["ignore", "pipe", "ignore"],
  });
}

const ancestorCache = new Map(); // `${repoDir}|${older}|${newer}` -> boolean

function isAncestor(repoDir, older, newer) {
  const key = `${repoDir}|${older}|${newer}`;
  if (!ancestorCache.has(key)) {
    let ancestor = false;
    try {
      git(repoDir, ["merge-base", "--is-ancestor", older, newer]);
      ancestor = true;
    } catch { /* not an ancestor, or a commit this clone lacks */ }
    if (ancestorCache.size >= GIT_DIFF_CACHE_MAX) ancestorCache.delete(ancestorCache.keys().next().value);
    ancestorCache.set(key, ancestor);
  }
  return ancestorCache.get(key);
}

/**
 * The commit a project's code is at. Releases and isolated agents move the
 * default branch without moving the checkout, so a checkout behind it says
 * nothing about today's code: one sat 530 commits back and every note read as
 * verified. A checkout with its own commits is its own answer.
 */
export function currentCommit(repoDir) {
  const head = readRepoCommit(repoDir);
  const branch = head && readDefaultBranchCommit(repoDir);
  return branch && branch !== head && isAncestor(repoDir, head, branch) ? branch : head;
}

/** Which of `paths` the project has: in its checkout, or in its current commit. */
function presentFiles(repoDir, paths) {
  const present = new Set(paths.filter((rel) => fs.existsSync(path.join(repoDir, rel))));
  const rest = paths.filter((rel) => !present.has(rel));
  const commit = rest.length ? currentCommit(repoDir) : null;
  if (commit && commit !== readRepoCommit(repoDir)) {
    try {
      for (const rel of git(repoDir, ["ls-tree", "--name-only", "-z", commit, "--", ...rest]).split("\0")) if (rel) present.add(rel);
    } catch { /* unreadable commit: only the checkout answers */ }
  }
  return present;
}

const gitDiffCache = new Map(); // `${repoDir}|${from}|${to}` -> Set<string> | null

function changedFilesSince(repoDir, fromCommit, headCommit) {
  const key = `${repoDir}|${fromCommit}|${headCommit}`;
  if (gitDiffCache.has(key)) return gitDiffCache.get(key);
  let changed = null;
  try {
    const out = git(repoDir, ["diff", "--name-only", `${fromCommit}..${headCommit}`]);
    changed = new Set(out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean));
  } catch {
    changed = null;
  }
  if (gitDiffCache.size >= GIT_DIFF_CACHE_MAX) {
    const firstKey = gitDiffCache.keys().next().value;
    gitDiffCache.delete(firstKey);
  }
  gitDiffCache.set(key, changed);
  return changed;
}

export function checkGitFreshness(repoDir, recordedCommit, anchors = []) {
  const cleanAnchors = Array.isArray(anchors) ? anchors.filter(Boolean) : [];
  if (!repoDir || !cleanAnchors.length) return { status: "current", changed: [] };
  const present = presentFiles(repoDir, cleanAnchors);
  const missing = cleanAnchors.filter((rel) => !present.has(rel));
  if (missing.length) return { status: "stale", changed: missing };
  const headCommit = currentCommit(repoDir);
  if (!recordedCommit || !headCommit) return { status: "current", changed: [] };
  if (recordedCommit.toLowerCase() === headCommit.toLowerCase()) {
    return { status: "verified", changed: [] };
  }
  const diffFiles = changedFilesSince(repoDir, recordedCommit, headCommit);
  if (!diffFiles) return { status: "current", changed: [] };
  const touched = cleanAnchors.filter((rel) => diffFiles.has(rel));
  if (touched.length) return { status: "stale", changed: touched };
  return { status: "verified", changed: [] };
}

// ---------------------------------------------------------------------------
// Curated Markdown file codec (human-editable, deterministic round-trip)
// ---------------------------------------------------------------------------

export function parseMarkdownEntries(text, { scope, project, kind, filePath }) {
  const entries = [];
  const lines = String(text || "").split(/\r?\n/);
  let current = null;

  const flush = () => {
    if (!current) return;
    const content = current.lines.join("\n").trim();
    if (content) {
      entries.push({
        id: current.id,
        tier: "curated",
        kind,
        scope,
        project: scope === "global" ? "" : project,
        content,
        normalized: normalizeMemoryText(content),
        tags: current.tags,
        anchors: current.anchors,
        commitSha: current.commitSha,
        agentId: current.agentId,
        status: "curated",
        createdAt: current.updatedAt,
        updatedAt: current.updatedAt,
        filePath,
      });
    }
    current = null;
  };

  for (const line of lines) {
    const header = /^##\s+(mem_[a-z0-9_-]+)(?:\s+·\s+(.+))?$/i.exec(line.trim());
    if (header) {
      flush();
      const id = header[1];
      const metaParts = (header[2] || "").split(/\s+·\s+/).map((s) => s.trim()).filter(Boolean);
      let updatedAt = new Date().toISOString();
      let commitSha = null;
      let anchors = [];
      let tags = [];
      let agentId = null;
      for (const part of metaParts) {
        if (/^\d{4}-\d{2}-\d{2}/.test(part)) {
          updatedAt = part.length === 10 ? `${part}T00:00:00.000Z` : part;
        } else if (part.startsWith("commit:")) {
          commitSha = part.slice(7).trim() || null;
        } else if (part.startsWith("anchors:")) {
          anchors = part.slice(8).split(",").map((s) => s.trim()).filter(Boolean);
        } else if (part.startsWith("tags:")) {
          tags = part.slice(5).split(",").map((s) => s.trim()).filter(Boolean);
        } else if (part.startsWith("agent:")) {
          agentId = part.slice(6).trim() || null;
        }
      }
      current = { id, updatedAt, commitSha, anchors, tags, agentId, lines: [] };
      continue;
    }
    if (current) {
      current.lines.push(line);
    }
  }
  flush();
  return entries;
}

export function serializeMarkdownEntries(title, entries) {
  const blocks = [`# ${title}`, ""];
  for (const entry of entries) {
    const meta = [entry.id, String(entry.updatedAt || new Date().toISOString()).slice(0, 10)];
    if (entry.commitSha) meta.push(`commit:${entry.commitSha}`);
    if (entry.anchors?.length) meta.push(`anchors:${entry.anchors.join(",")}`);
    if (entry.tags?.length) meta.push(`tags:${entry.tags.join(",")}`);
    if (entry.agentId) meta.push(`agent:${entry.agentId}`);
    blocks.push(`## ${meta.join(" · ")}`);
    blocks.push(entry.content.trim());
    blocks.push("");
  }
  return `${blocks.join("\n").trimEnd()}\n`;
}

/** The folder name Claude Code gives a project: its path with every other character a dash. */
export function claudeProjectSlug(dir) {
  return String(dir || "").replace(/[^a-zA-Z0-9]/g, "-");
}

/** One of Claude Code's notes: frontmatter (name, description, type), then the note. */
export function parseClaudeNote(text, fileName) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(String(text || ""));
  const front = m ? m[1] : "";
  const field = (name) => {
    const raw = new RegExp(`^\\s*${name}:[ \\t]*(.+)$`, "m").exec(front)?.[1].trim() || "";
    const quoted = /^"(.*)"$/.exec(raw) || /^'(.*)'$/.exec(raw);
    return quoted ? quoted[1].replace(/\\"/g, '"').replace(/''/g, "'") : raw;
  };
  return {
    name: field("name") || fileName.replace(/\.md$/, ""),
    description: field("description"),
    kind: field("type") || "note",
    body: (m ? m[2] : String(text || "")).trim(),
  };
}

function defaultKindFor(scope, rawKind) {
  const k = String(rawKind || "").toLowerCase().trim();
  if (scope === "global") return GLOBAL_KINDS.has(k) ? k : "preference";
  return PROJECT_KINDS.has(k) ? k : "landmine";
}

function markdownHeadingTitle(scope, project, kind) {
  const titles = {
    preference: "Global Preferences",
    environment: "Global Environment & Landmines",
    landmine: `${project} Landmines`,
    decision: `${project} Decisions`,
    active: `${project} Active Context`,
  };
  return titles[kind] || `${scope === "global" ? "Global" : project} Memory`;
}

function buildFtsQuery(rawQuery) {
  const tokens = [...significantTokens(rawQuery)];
  if (!tokens.length) {
    const raw = String(rawQuery || "").toLowerCase().match(/[a-z0-9]{2,}/g) || [];
    for (const w of raw) tokens.push(w);
  }
  const unique = [...new Set(tokens)].slice(0, 14);
  if (!unique.length) return { fts: "", tokens: [] };
  const fts = unique.map((tok) => `"${tok.replace(/"/g, "")}"`).join(" OR ");
  return { fts, tokens: unique };
}

function shortDate(iso) {
  if (!iso) return null;
  const s = String(iso);
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : null;
}

export function createMemoryService({
  dataDir,
  repoDirForProject = () => null,
  log = () => {},
  syncDebounceMs = SYNC_DEBOUNCE_MS,
  claudeProjectsDir = null,
  redact = (text) => text,
}) {
  const dbFile = path.join(dataDir, "index.sqlite");
  const syncStateFile = path.join(dataDir, "sync-state.json");

  let db = null;
  let state = "stopped"; // stopped | ready | error
  let lastError = null;
  let syncTimer = null;
  let syncing = false;
  let pendingSnapshots = null;
  let syncCount = 0;
  let lastSyncAt = null;
  const projectDirs = new Map(); // sanitizedSlug -> repoDir
  const noteStamps = new Map(); // sanitizedSlug -> Map of file path -> "mtime:size"
  const notesRefreshedAt = new Map(); // sanitizedSlug -> ms
  const launchLists = new Map(); // launch file -> its last text

  function resolveRepoDir(projectName) {
    if (!projectName) return null;
    const slug = sanitizeNamespace(projectName);
    const live = repoDirForProject(projectName);
    if (live) {
      projectDirs.set(slug, live);
      return live;
    }
    return projectDirs.get(slug) || null;
  }

  function markdownPath(scope, projectSlug, kind) {
    const fileName = KIND_TO_FILE[kind] || "landmines.md";
    if (scope === "global") return path.join(dataDir, "global", fileName);
    return path.join(dataDir, "projects", projectSlug, fileName);
  }

  function openDb() {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const conn = new DatabaseSync(dbFile);
    conn.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY,
        tier TEXT NOT NULL,
        kind TEXT NOT NULL,
        scope TEXT NOT NULL,
        project TEXT NOT NULL,
        content TEXT NOT NULL,
        normalized TEXT NOT NULL,
        tags TEXT NOT NULL DEFAULT '',
        anchors TEXT NOT NULL DEFAULT '',
        commit_sha TEXT,
        agent_id TEXT,
        status TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        file_path TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_memories_scope_project ON memories(scope, project, tier);
      CREATE INDEX IF NOT EXISTS idx_memories_norm ON memories(normalized);
      CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
        id UNINDEXED,
        project,
        kind,
        tags,
        anchors,
        content,
        tokenize='porter unicode61'
      );
    `);
    return conn;
  }

  function upsertRow(entry) {
    const tagsStr = Array.isArray(entry.tags) ? entry.tags.join(",") : String(entry.tags || "");
    const anchorsStr = Array.isArray(entry.anchors) ? entry.anchors.join(",") : String(entry.anchors || "");
    db.prepare(`
      INSERT INTO memories (id, tier, kind, scope, project, content, normalized, tags, anchors, commit_sha, agent_id, status, created_at, updated_at, file_path)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        tier=excluded.tier,
        kind=excluded.kind,
        scope=excluded.scope,
        project=excluded.project,
        content=excluded.content,
        normalized=excluded.normalized,
        tags=excluded.tags,
        anchors=excluded.anchors,
        commit_sha=excluded.commit_sha,
        agent_id=excluded.agent_id,
        status=excluded.status,
        updated_at=excluded.updated_at,
        file_path=excluded.file_path
    `).run(
      entry.id,
      entry.tier,
      entry.kind,
      entry.scope,
      entry.project || "",
      entry.content,
      entry.normalized || normalizeMemoryText(entry.content),
      tagsStr,
      anchorsStr,
      entry.commitSha || null,
      entry.agentId || null,
      entry.status || null,
      entry.createdAt || entry.updatedAt,
      entry.updatedAt,
      entry.filePath || null,
    );
    db.prepare("DELETE FROM memories_fts WHERE id = ?").run(entry.id);
    db.prepare("INSERT INTO memories_fts (id, project, kind, tags, anchors, content) VALUES (?, ?, ?, ?, ?, ?)").run(
      entry.id,
      entry.project || "global",
      entry.kind,
      tagsStr,
      anchorsStr,
      entry.content,
    );
  }

  function deleteRow(id) {
    db.prepare("DELETE FROM memories WHERE id = ?").run(id);
    db.prepare("DELETE FROM memories_fts WHERE id = ?").run(id);
  }

  function hydrateMarkdownFiles() {
    // Re-read canonical Markdown files on boot so manual edits on disk are always respected.
    const existingCurated = db.prepare("SELECT id FROM memories WHERE tier = 'curated'").all().map((r) => r.id);
    const seen = new Set();

    const loadFile = (filePath, meta) => {
      const raw = readText(filePath);
      if (!raw) return;
      for (const entry of parseMarkdownEntries(raw, { ...meta, filePath })) {
        upsertRow(entry);
        seen.add(entry.id);
      }
    };

    for (const kind of GLOBAL_KINDS) {
      loadFile(markdownPath("global", "", kind), { scope: "global", project: "", kind });
    }
    const projectsRoot = path.join(dataDir, "projects");
    if (fs.existsSync(projectsRoot)) {
      for (const ent of fs.readdirSync(projectsRoot, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        for (const kind of PROJECT_KINDS) {
          loadFile(markdownPath("project", ent.name, kind), { scope: "project", project: ent.name, kind });
        }
      }
    }

    for (const id of existingCurated) {
      if (!seen.has(id)) deleteRow(id);
    }
  }

  function rewriteMarkdownBucket(scope, projectSlug, kind) {
    const filePath = markdownPath(scope, projectSlug, kind);
    const rows = db.prepare(`
      SELECT * FROM memories
      WHERE tier = 'curated' AND scope = ? AND project = ? AND kind = ?
      ORDER BY updated_at DESC, id ASC
    `).all(scope, scope === "global" ? "" : projectSlug, kind);

    if (!rows.length) {
      fs.rmSync(filePath, { force: true });
      return;
    }
    const entries = rows.map((r) => ({
      id: r.id,
      content: r.content,
      updatedAt: r.updated_at,
      commitSha: r.commit_sha,
      anchors: r.anchors ? r.anchors.split(",").filter(Boolean) : [],
      tags: r.tags ? r.tags.split(",").filter(Boolean) : [],
      agentId: r.agent_id,
    }));
    writeFileAtomic(filePath, serializeMarkdownEntries(markdownHeadingTitle(scope, projectSlug, kind), entries), 0o600);
  }

  // Claude's notes change under it at any time, so a scan compares each file's
  // stamp and reads only what changed.
  function syncClaudeNotes(projectSlug, repoDir) {
    if (!claudeProjectsDir || !projectSlug || !repoDir) return;
    let stamps = noteStamps.get(projectSlug);
    if (!stamps) {
      db.prepare("SELECT id FROM memories WHERE tier = 'claude' AND project = ?").all(projectSlug).forEach((row) => deleteRow(row.id));
      stamps = new Map();
      noteStamps.set(projectSlug, stamps);
    }
    const dir = path.join(claudeProjectsDir, claudeProjectSlug(repoDir), "memory");
    const names = fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.endsWith(".md") && name !== "MEMORY.md") : [];
    const noteId = (file) => `note_${crypto.createHash("sha256").update(file).digest("hex").slice(0, 10)}`;
    const seen = new Set();
    for (const name of names) {
      const file = path.join(dir, name);
      const stat = fs.statSync(file, { throwIfNoEntry: false });
      if (!stat?.isFile()) continue;
      seen.add(file);
      const stamp = `${stat.mtimeMs}:${stat.size}`;
      if (stamps.get(file) === stamp) continue;
      const note = parseClaudeNote(readText(file), name);
      const title = redact(note.description ? `${note.name}: ${note.description}` : note.name);
      const content = clip(`${title}\n\n${redact(note.body)}`.trim(), MAX_NOTE_CHARS);
      const at = stat.mtime.toISOString();
      upsertRow({
        id: noteId(file), tier: "claude", kind: note.kind, scope: "project", project: projectSlug,
        content, normalized: normalizeMemoryText(content), tags: ["claude", ...note.name.split(/[^A-Za-z0-9]+/).filter(Boolean)], anchors: [], commitSha: null,
        agentId: null, status: "claude", createdAt: at, updatedAt: at, filePath: file,
      });
      stamps.set(file, stamp);
    }
    for (const file of stamps.keys()) {
      if (seen.has(file)) continue;
      deleteRow(noteId(file));
      stamps.delete(file);
    }
  }

  function writeLaunchNotes(projectSlug, repoDir) {
    const rows = db.prepare(`
      SELECT * FROM memories
      WHERE tier IN ('curated', 'claude') AND (scope = 'global' OR project = ?)
      ORDER BY id
    `).all(projectSlug);
    const notes = rows
      .filter((r) => r.scope === "global" ||
        checkGitFreshness(repoDir, r.commit_sha, r.anchors ? r.anchors.split(",").filter(Boolean) : []).status !== "stale")
      .map((r) => ({
        kind: r.kind,
        text: clip((r.tier === "claude" ? r.content.split("\n")[0] : redact(r.content)).replace(/\s+/g, " ").trim(), LAUNCH_NOTE_CHARS),
      }));
    const file = path.join(dataDir, "launch", `${claudeProjectSlug(repoDir)}.json`);
    const text = `${JSON.stringify(notes)}\n`;
    if (launchLists.get(file) === text) return;
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writeFileAtomic(file, text, 0o600);
    launchLists.set(file, text);
  }

  function refreshNotes(projectSlug, repoDir) {
    notesRefreshedAt.set(projectSlug, Date.now());
    syncClaudeNotes(projectSlug, repoDir);
    writeLaunchNotes(projectSlug, repoDir);
  }

  // A saved or forgotten note reaches the next agent, not the next scan.
  function refreshLaunchNotes(projectSlug) {
    for (const [slug, dir] of projectDirs) if (!projectSlug || slug === projectSlug) writeLaunchNotes(slug, dir);
  }

  function ensureReady() {
    if (state !== "ready" || !db) {
      start();
    }
  }

  async function start() {
    try {
      if (!db) db = openDb();
      hydrateMarkdownFiles();
      state = "ready";
      lastError = null;
      return status();
    } catch (error) {
      state = "error";
      lastError = error?.message || String(error);
      log(`memory: failed to open native memory store: ${lastError}`);
      return status();
    }
  }

  function stop() {
    if (syncTimer) {
      clearTimeout(syncTimer);
      syncTimer = null;
    }
    if (db) {
      try { db.close(); } catch { /* closing */ }
      db = null;
    }
    state = "stopped";
  }

  function counts() {
    if (!db) return { curated: 0, episodic: 0, projects: 0 };
    const curated = Number(db.prepare("SELECT COUNT(*) AS n FROM memories WHERE tier = 'curated'").get()?.n || 0);
    const episodic = Number(db.prepare("SELECT COUNT(*) AS n FROM memories WHERE tier = 'episodic'").get()?.n || 0);
    const projects = Number(db.prepare("SELECT COUNT(DISTINCT project) AS n FROM memories WHERE scope = 'project' AND project != ''").get()?.n || 0);
    return { curated, episodic, projects };
  }

  function status() {
    const c = counts();
    return {
      state,
      engine: "native-git-fts5",
      dataDir,
      curatedCount: c.curated,
      episodicCount: c.episodic,
      projectCount: c.projects,
      syncCount,
      lastSyncAt,
      ...(lastError ? { error: lastError } : {}),
    };
  }

  // -------------------------------------------------------------------------
  // Core operations: save, search, profile, list, forget
  // -------------------------------------------------------------------------

  async function save({
    content,
    scope = "project",
    project,
    kind,
    tags = [],
    anchors,
    customId,
    metadata = {},
    repoDir,
  }) {
    ensureReady();
    const text = String(content || "").trim();
    if (!text) throw new Error("content is required");

    const effectiveScope = scope === "global" || !project ? "global" : "project";
    const projectSlug = effectiveScope === "project" ? sanitizeNamespace(project) : "";
    const effectiveKind = defaultKindFor(effectiveScope, kind);
    const resolvedRepo = effectiveScope === "project" ? (repoDir || resolveRepoDir(project)) : null;
    const commitSha = metadata.commit || (resolvedRepo ? currentCommit(resolvedRepo) : null);
    const effectiveAnchors = Array.isArray(anchors) && anchors.length
      ? anchors.map((a) => String(a).trim()).filter(Boolean).slice(0, 8)
      : (effectiveScope === "project" ? extractCodeAnchors(text, resolvedRepo) : []);
    const cleanTags = (Array.isArray(tags) ? tags : [])
      .map((t) => String(t).trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-"))
      .filter(Boolean)
      .slice(0, 12);
    const norm = normalizeMemoryText(text);
    const now = new Date().toISOString();

    // Deduplicate identical curated memories in the same bucket by updating in place.
    const existing = customId
      ? db.prepare("SELECT id, created_at FROM memories WHERE id = ?").get(String(customId))
      : db.prepare("SELECT id, created_at FROM memories WHERE tier = 'curated' AND scope = ? AND project = ? AND normalized = ? LIMIT 1")
          .get(effectiveScope, projectSlug, norm);

    const id = existing?.id || (customId ? String(customId) : `mem_${crypto.randomBytes(5).toString("hex")}`);
    const filePath = markdownPath(effectiveScope, projectSlug, effectiveKind);
    const entry = {
      id,
      tier: "curated",
      kind: effectiveKind,
      scope: effectiveScope,
      project: projectSlug,
      content: text,
      normalized: norm,
      tags: cleanTags,
      anchors: effectiveAnchors,
      commitSha,
      agentId: metadata.agentId ? String(metadata.agentId) : null,
      status: "curated",
      createdAt: existing?.created_at || now,
      updatedAt: now,
      filePath,
    };

    upsertRow(entry);
    rewriteMarkdownBucket(effectiveScope, projectSlug, effectiveKind);
    refreshLaunchNotes(projectSlug);
    return {
      id,
      namespace: namespaceFor(effectiveScope, project),
      kind: effectiveKind,
      commitSha,
      anchors: effectiveAnchors,
      updated: Boolean(existing),
    };
  }

  async function search({
    query,
    scope = "all",
    project,
    limit = 8,
    includeEpisodic = true,
    repoDir,
  }) {
    ensureReady();
    const q = String(query || "").trim();
    if (!q) throw new Error("query is required");
    const cappedLimit = Math.max(1, Math.min(25, Math.round(Number(limit) || 8)));
    const { fts, tokens } = buildFtsQuery(q);
    const projectSlug = project ? sanitizeNamespace(project) : "";
    const namespaces = [];
    if (scope === "global") namespaces.push("global");
    else if (scope === "project") namespaces.push(namespaceFor("project", project));
    else {
      if (projectSlug) namespaces.push(namespaceFor("project", project));
      if (!namespaces.includes("global")) namespaces.push("global");
    }
    if (!fts) return { namespaces, results: [] };
    if (projectSlug && scope !== "global") syncClaudeNotes(projectSlug, repoDir || resolveRepoDir(project));

    const where = [];
    const bind = [fts];
    if (scope === "global" || !projectSlug) {
      where.push("m.scope = 'global'");
    } else if (scope === "project") {
      where.push("m.scope = 'project' AND m.project = ?");
      bind.push(projectSlug);
    } else {
      where.push("(m.scope = 'global' OR (m.scope = 'project' AND m.project = ?))");
      bind.push(projectSlug);
    }
    if (!includeEpisodic) {
      where.push("m.tier = 'curated'");
    }

    const sql = `
      SELECT m.*, bm25(memories_fts, 0.0, 1.5, 1.2, 2.0, 2.5, 1.0) AS bm25_rank
      FROM memories_fts
      JOIN memories m ON m.id = memories_fts.id
      WHERE memories_fts MATCH ?
      ${where.length ? `AND ${where.join(" AND ")}` : ""}
      LIMIT 80
    `;

    let rows = [];
    try {
      rows = db.prepare(sql).all(...bind);
    } catch (error) {
      log(`memory: fts search failed: ${error.message}`);
      return { namespaces, results: [] };
    }

    const nowMs = Date.now();
    const scored = [];
    for (const row of rows) {
      const hayTokens = significantTokens(`${row.content} ${row.tags} ${row.anchors} ${row.kind}`);
      let matchedTokens = 0;
      for (const tok of tokens) {
        if (hayTokens.has(tok) || row.content.toLowerCase().includes(tok)) matchedTokens += 1;
      }
      const coverage = tokens.length ? matchedTokens / tokens.length : 0;
      // Require meaningful coverage on multi-word queries to avoid incidental single-word noise.
      const minCoverage = tokens.length >= 4 ? 0.34 : tokens.length >= 2 ? 0.5 : 1.0;
      if (coverage < minCoverage) continue;

      const bm25Pos = Math.max(0, -Number(row.bm25_rank || 0));
      const bm25Norm = bm25Pos / (bm25Pos + 3); // 0..1
      const ageDays = Math.max(0, (nowMs - (Date.parse(row.updated_at) || nowMs)) / 86_400_000);
      const recency = row.tier === "episodic"
        ? 1 / (1 + ageDays / 14)
        : 1 / (1 + ageDays / 90);

      const anchors = row.anchors ? row.anchors.split(",").filter(Boolean) : [];
      const rowRepo = row.scope === "project" ? (repoDir || resolveRepoDir(row.project)) : null;
      const freshness = row.scope === "project"
        ? checkGitFreshness(rowRepo, row.commit_sha, anchors)
        : { status: "current", changed: [] };

      let score = 0.50 * coverage + 0.32 * bm25Norm + 0.18 * recency;
      if (row.tier !== "episodic") score += 0.16;
      if (row.tier === "claude") {
        // A note's first line says what it is about; its body mentions much more.
        const title = significantTokens(row.content.split("\n")[0]);
        score += 0.25 * (tokens.filter((tok) => title.has(tok)).length / tokens.length);
      }
      if (projectSlug && row.scope === "project" && row.project === projectSlug) score += 0.08;
      if (freshness.status === "verified") score += 0.04;
      if (freshness.status === "stale") score -= 0.25;

      scored.push({
        id: row.id,
        tier: row.tier,
        kind: row.kind,
        scope: row.scope,
        project: row.project,
        _namespace: row.scope === "global" ? "global" : `project_${row.project}`,
        content: row.content,
        normalized: row.normalized,
        tags: row.tags ? row.tags.split(",").filter(Boolean) : [],
        anchors,
        commitSha: row.commit_sha,
        agentId: row.agent_id,
        updatedAt: row.updated_at,
        freshness,
        coverage: Number(coverage.toFixed(2)),
        score: Number(Math.max(0.01, score).toFixed(3)),
      });
    }

    // Content deduplication: prefer curated over episodic, project over global, higher score.
    const byNorm = new Map();
    for (const item of scored) {
      const key = item.normalized || item.id;
      const prev = byNorm.get(key);
      if (!prev) {
        byNorm.set(key, item);
        continue;
      }
      const prevCurated = prev.tier === "curated";
      const currCurated = item.tier === "curated";
      if ((currCurated && !prevCurated) || (currCurated === prevCurated && item.score > prev.score)) {
        byNorm.set(key, item);
      }
    }

    const merged = [...byNorm.values()];
    merged.sort((a, b) => {
      const bucketDiff = Math.round(b.score * 100) - Math.round(a.score * 100);
      if (bucketDiff !== 0) return bucketDiff;
      return (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0);
    });

    return { namespaces, results: merged.slice(0, cappedLimit) };
  }

  async function profile({ scope = "all", project, query, repoDir } = {}) {
    ensureReady();
    const projectSlug = project ? sanitizeNamespace(project) : "";
    const includeGlobal = scope !== "project" || !projectSlug;
    const includeProject = scope !== "global" && Boolean(projectSlug);

    const readRows = (tier, s, p) => db.prepare(`
      SELECT * FROM memories
      WHERE tier = ? AND scope = ? AND project = ?
      ORDER BY CASE kind WHEN 'preference' THEN 1 WHEN 'environment' THEN 2 WHEN 'landmine' THEN 3 WHEN 'decision' THEN 4 ELSE 5 END,
               updated_at DESC
      LIMIT ?
    `).all(tier, s, p, MAX_PROFILE_LINES);

    const resolvedRepo = includeProject ? (repoDir || resolveRepoDir(project)) : null;
    if (includeProject) syncClaudeNotes(projectSlug, resolvedRepo);
    const globalRows = includeGlobal ? readRows("curated", "global", "") : [];
    const projectRows = includeProject ? readRows("curated", "project", projectSlug) : [];
    const claudeRows = includeProject ? readRows("claude", "project", projectSlug) : [];

    const enrich = (r) => {
      const anchors = r.anchors ? r.anchors.split(",").filter(Boolean) : [];
      const freshness = r.scope === "project"
        ? checkGitFreshness(resolvedRepo, r.commit_sha, anchors)
        : { status: "current", changed: [] };
      return {
        id: r.id,
        kind: r.kind,
        scope: r.scope,
        project: r.project,
        content: r.content,
        commitSha: r.commit_sha,
        updatedAt: r.updated_at,
        freshness,
      };
    };

    const matches = String(query || "").trim()
      ? await search({ query, scope, project, limit: 6, repoDir })
      : null;

    return {
      namespace: includeProject ? `project_${projectSlug}` : "global",
      global: globalRows.map(enrich),
      project: projectRows.map(enrich),
      claude: claudeRows.map(enrich),
      ...(matches ? { matches } : {}),
    };
  }

  async function list({ scope = "all", project, tier = "all", limit = 30 } = {}) {
    ensureReady();
    const capped = Math.max(1, Math.min(100, Math.round(Number(limit) || 30)));
    const projectSlug = project ? sanitizeNamespace(project) : "";
    if (projectSlug && scope !== "global") syncClaudeNotes(projectSlug, resolveRepoDir(project));
    const where = [];
    const bind = [];

    if (scope === "global") {
      where.push("scope = 'global'");
    } else if (scope === "project" && projectSlug) {
      where.push("scope = 'project' AND project = ?");
      bind.push(projectSlug);
    } else if (projectSlug) {
      where.push("(scope = 'global' OR (scope = 'project' AND project = ?))");
      bind.push(projectSlug);
    }
    if (["curated", "claude", "episodic"].includes(tier)) {
      where.push("tier = ?");
      bind.push(tier);
    }
    bind.push(capped);

    const rows = db.prepare(`
      SELECT * FROM memories
      ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY CASE tier WHEN 'curated' THEN 0 WHEN 'claude' THEN 1 ELSE 2 END, updated_at DESC
      LIMIT ?
    `).all(...bind);

    return {
      namespace: scope === "global" ? "global" : projectSlug ? `project_${projectSlug}` : "all",
      items: rows.map((r) => ({
        id: r.id,
        tier: r.tier,
        kind: r.kind,
        scope: r.scope,
        project: r.project,
        content: r.content,
        tags: r.tags ? r.tags.split(",").filter(Boolean) : [],
        anchors: r.anchors ? r.anchors.split(",").filter(Boolean) : [],
        commitSha: r.commit_sha,
        agentId: r.agent_id,
        updatedAt: r.updated_at,
      })),
    };
  }

  async function forget({ id, ids, query, scope = "all", project } = {}) {
    ensureReady();
    const targetIds = new Set();
    if (id) targetIds.add(String(id).trim());
    if (Array.isArray(ids)) {
      for (const x of ids) if (String(x || "").trim()) targetIds.add(String(x).trim());
    }
    if (!targetIds.size && String(query || "").trim()) {
      const found = await search({ query, scope, project, limit: 10 });
      for (const item of found.results) targetIds.add(item.id);
    }
    if (!targetIds.size) {
      return { deleted: 0, ids: [], kept: [] };
    }

    const touchedBuckets = new Set();
    const deletedIds = [];
    const kept = []; // Claude's own files: only Claude, or a person, removes them.
    for (const delId of targetIds) {
      const row = db.prepare("SELECT id, tier, scope, project, kind, file_path FROM memories WHERE id = ?").get(delId);
      if (!row) continue;
      if (row.tier === "claude") {
        kept.push(row.file_path);
        continue;
      }
      deleteRow(delId);
      deletedIds.push(delId);
      if (row.tier === "curated") {
        touchedBuckets.add(`${row.scope}|${row.project}|${row.kind}`);
      }
    }
    for (const bucket of touchedBuckets) {
      const [bScope, bProject, bKind] = bucket.split("|");
      rewriteMarkdownBucket(bScope, bProject, bKind);
    }
    refreshLaunchNotes();
    return { deleted: deletedIds.length, ids: deletedIds, kept };
  }

  // -------------------------------------------------------------------------
  // Automatic episodic indexing of settled top-level agent runs
  // -------------------------------------------------------------------------

  function loadSyncState() {
    try {
      const raw = JSON.parse(readText(syncStateFile) || "{}");
      return raw && typeof raw === "object" ? raw : {};
    } catch {
      return {};
    }
  }

  function saveSyncState(map) {
    const entries = Object.entries(map);
    const trimmed = entries.length > 500 ? Object.fromEntries(entries.slice(-500)) : map;
    writeFileAtomic(syncStateFile, `${JSON.stringify(trimmed, null, 2)}\n`, 0o600);
  }

  function pruneEpisodic(projectSlug) {
    const excess = db.prepare(`
      SELECT id FROM memories
      WHERE tier = 'episodic' AND scope = 'project' AND project = ?
      ORDER BY updated_at DESC
      LIMIT -1 OFFSET ?
    `).all(projectSlug, MAX_EPISODIC_PER_PROJECT);
    for (const row of excess) deleteRow(row.id);
  }

  async function flushObserved() {
    if (syncing || !pendingSnapshots || state !== "ready") return;
    syncing = true;
    const snapshots = pendingSnapshots;
    pendingSnapshots = null;
    try {
      const watermarks = loadSyncState();
      let dirty = false;
      for (const proj of snapshots) {
        if (!proj || proj.coordinator || proj.dashboard === "cloning") continue;
        const projectName = proj.name || proj.workspaceId;
        const projectSlug = sanitizeNamespace(projectName);
        if (proj.path) {
          projectDirs.set(projectSlug, proj.path);
          if (Date.now() - (notesRefreshedAt.get(projectSlug) ?? 0) >= NOTES_SCAN_MS) refreshNotes(projectSlug, proj.path);
        }
        const commitSha = currentCommit(proj.path);
        let projectTouched = false;

        for (const agent of proj.agents || []) {
          // Skip helper/review/batch subagents so pre-fix review notes never pollute recall.
          if (!agent?.id || agent.parentRunId || !SETTLED_STATUSES.has(agent.status)) continue;
          const outcome = String(agent.summary || agent.lastMessage || "").trim();
          if (outcome.length < MIN_SYNC_CHARS) continue;

          const useTitle = titleMatchesOutcome(agent.title, outcome, { agentId: agent.id });
          const digestInput = JSON.stringify({
            id: agent.id,
            status: agent.status,
            title: useTitle ? agent.title : "",
            outcome: outcome.slice(0, 1800),
          });
          const hash = crypto.createHash("sha256").update(digestInput).digest("hex").slice(0, 16);
          const wmKey = `${proj.workspaceId || projectSlug}/${agent.id}`;
          if (watermarks[wmKey] === hash) continue;

          // Keep embedded text clean: no raw agent slug, no drifted initial title.
          const text = [
            ...(useTitle ? [`${clip(agent.title, 180)}:`] : []),
            clip(outcome, 1800),
          ].join(" ");
          const anchors = extractCodeAnchors(text, proj.path);
          const now = new Date().toISOString();

          upsertRow({
            id: `ep_${projectSlug}_${agent.id}`,
            tier: "episodic",
            kind: "run",
            scope: "project",
            project: projectSlug,
            content: text,
            normalized: normalizeMemoryText(text),
            tags: ["run", agent.status, agent.backend || "agent"],
            anchors,
            commitSha,
            agentId: agent.id,
            status: agent.status,
            createdAt: now,
            updatedAt: now,
            filePath: null,
          });
          watermarks[wmKey] = hash;
          dirty = true;
          projectTouched = true;
          syncCount += 1;
          lastSyncAt = now;
        }
        if (projectTouched) pruneEpisodic(projectSlug);
      }
      if (dirty) saveSyncState(watermarks);
    } catch (error) {
      log(`memory: episodic sync failed: ${error.message}`);
    } finally {
      syncing = false;
      if (pendingSnapshots) {
        syncTimer = setTimeout(() => { void flushObserved(); }, syncDebounceMs);
        syncTimer.unref?.();
      }
    }
  }

  function observeProjects(projectSnapshots) {
    if (state !== "ready") return;
    pendingSnapshots = projectSnapshots;
    if (syncTimer) return;
    syncTimer = setTimeout(() => {
      syncTimer = null;
      void flushObserved();
    }, syncDebounceMs);
    syncTimer.unref?.();
  }

  async function handle(params) {
    const op = params?.op;
    if (op === "status") return status();
    if (op === "search") return search(params);
    if (op === "save") return save(params);
    if (op === "profile") return profile(params);
    if (op === "list") return list(params);
    if (op === "forget") return forget(params);
    throw new Error(`Unknown memory op: ${op}`);
  }

  return {
    start,
    stop,
    status,
    search,
    save,
    profile,
    list,
    forget,
    observeProjects,
    flushObserved,
    handle,
  };
}

// ---------------------------------------------------------------------------
// Global MCP tools for every agent on every harness:
//   - Native Git-grounded memory (search, save, profile, list, forget)
//   - Read-only sibling agent visibility (list_agents, read_agent)
// ---------------------------------------------------------------------------

export const MEMORY_TOOLS = [
  {
    name: "memory_search",
    description: "Search Rudder's native Git-grounded shared memory (curated preferences/landmines, the project's Claude notes and recent settled runs) with automatic staleness checks against Git HEAD.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Keywords, symbols, file paths, or a natural-language question." },
        scope: { type: "string", enum: ["all", "project", "global"], description: "all (current project + global, default), project, or global." },
        project: { type: "string", description: "Optional project name when searching a specific project." },
        limit: { type: "integer", minimum: 1, maximum: 25, description: "Max memories to return (default 8)." },
        include_episodic: { type: "boolean", description: "Include recent top-level agent runs alongside curated notes (default true)." },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "memory_save",
    description: "Save a durable non-code fact (user preference, environment quirk, repo landmine, or rejected design decision) to Rudder's Markdown + SQLite shared memory.",
    inputSchema: {
      type: "object",
      properties: {
        content: { type: "string", description: "Concise, self-contained fact, preference, or landmine to remember." },
        scope: { type: "string", enum: ["project", "global"], description: "project (default, for repo landmines/decisions) or global (user preferences, machine quirks)." },
        kind: { type: "string", enum: ["preference", "environment", "landmine", "decision", "active"], description: "Optional memory type." },
        project: { type: "string", description: "Optional project name (defaults to caller's project)." },
        tags: { type: "array", items: { type: "string" }, description: "Optional short tags." },
        anchors: { type: "array", items: { type: "string" }, description: "Optional repo-relative file paths this memory depends on for automatic Git staleness checks." },
      },
      required: ["content"],
      additionalProperties: false,
    },
  },
  {
    name: "memory_profile",
    description: "Get the compact curated memory digest (global preferences/environment + current project landmines/decisions), optionally paired with a focused search query.",
    inputSchema: {
      type: "object",
      properties: {
        scope: { type: "string", enum: ["all", "project", "global"], description: "all (default), project, or global." },
        project: { type: "string", description: "Optional project name." },
        query: { type: "string", description: "Optional focus query to attach matching memories." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "memory_list",
    description: "List stored curated memories and recent episodic run entries with IDs, dates, and Git commits.",
    inputSchema: {
      type: "object",
      properties: {
        scope: { type: "string", enum: ["all", "project", "global"], description: "all (default), project, or global." },
        project: { type: "string", description: "Optional project name." },
        tier: { type: "string", enum: ["all", "curated", "claude", "episodic"], description: "Filter by tier (default all). claude: Claude Code's own notes, read-only here." },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Max entries to list (default 30)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "memory_forget",
    description: "Delete outdated or incorrect memories by exact ID(s) or matching search query.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Single memory ID to delete." },
        ids: { type: "array", items: { type: "string" }, description: "Exact memory IDs to delete." },
        query: { type: "string", description: "Search query matching memories to remove when IDs are not given." },
        scope: { type: "string", enum: ["all", "project", "global"], description: "Scope for query-based deletion (default all)." },
        project: { type: "string", description: "Optional project name." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "list_agents",
    description: "Read-only list of projects and sibling agents on this machine (id, title, status, backend, model, last activity and last message).",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "Only this project (name or id)." },
        include_old: { type: "boolean", description: "Also list agents idle for more than a day." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "read_agent",
    description: "Read-only view of a sibling agent's task, status, pending prompts, and latest conversation messages.",
    inputSchema: {
      type: "object",
      properties: {
        agent: { type: "string", description: "The agent's id, as list_agents shows it." },
        project: { type: "string", description: "Project name or id. Optional when the agent id is unique." },
        messages: { type: "integer", minimum: 1, maximum: 80, description: "How many recent messages (default 20)." },
      },
      required: ["agent"],
      additionalProperties: false,
    },
  },
  {
    name: "discover_tools",
    description: "List MCP servers configured in Rudder by agent harness, their last check, and the catalog of integrations available through /mcp. Read-only. A catalog entry alone does not mean the server is installed.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
];

export function formatSearchResults(namespaces, results) {
  if (!results.length) return `No memories found in ${namespaces.join(", ")}.`;
  return results.map((item, idx) => {
    const parts = [item._namespace || item.scope || "memory", item.kind || item.tier];
    const date = shortDate(item.updatedAt);
    if (date) parts.push(date);
    if (item.commitSha) parts.push(String(item.commitSha).slice(0, 8));
    if (item.freshness?.status === "verified") parts.push("verified");
    if (item.freshness?.status === "stale") {
      parts.push(`STALE: ${item.freshness.changed.slice(0, 3).join(", ")} changed`);
    }
    const body = item.tier === "episodic" ? clip(item.content.replace(/\s+/g, " "), 420) : item.content;
    return `${idx + 1}. [${parts.join(" · ")}] (${item.id})\n${body}`;
  }).join("\n\n");
}

export function formatProfile(data) {
  const sections = [`Memory profile (${data.namespace})`];
  const renderLine = (item) => {
    const tags = [item.kind];
    if (item.commitSha) tags.push(item.commitSha.slice(0, 8));
    if (item.freshness?.status === "stale") tags.push(`STALE: ${item.freshness.changed.join(", ")}`);
    return `- [${tags.join(" · ")}] ${clip(item.content.replace(/\s+/g, " "), 220)} (${item.id})`;
  };
  if (data.global?.length) {
    sections.push(`Global (${data.global.length}):\n${data.global.map(renderLine).join("\n")}`);
  }
  if (data.project?.length) {
    sections.push(`Project (${data.project.length}):\n${data.project.map(renderLine).join("\n")}`);
  }
  if (data.claude?.length) {
    sections.push(`Claude's notes (${data.claude.length}):\n${data.claude.map(renderLine).join("\n")}`);
  }
  if (!data.global?.length && !data.project?.length && !data.claude?.length) {
    sections.push("No curated memories saved yet. Use memory_save to record preferences, environment quirks, or repo landmines.");
  }
  if (data.matches?.results?.length) {
    sections.push(`Matching memories:\n${formatSearchResults(data.matches.namespaces, data.matches.results)}`);
  }
  return sections.join("\n\n");
}

export function formatMemoryList(data) {
  const items = data.items || [];
  if (!items.length) return `Memories (${data.namespace}): none.`;
  const lines = items.map((item, idx) => {
    const date = shortDate(item.updatedAt) || "-";
    const commit = item.commitSha ? ` · ${item.commitSha.slice(0, 8)}` : "";
    const where = item.scope === "global" ? "global" : item.project;
    return `${idx + 1}. ${item.id} [${where} · ${item.tier}/${item.kind} · ${date}${commit}] ${clip(item.content.replace(/\s+/g, " "), 110)}`;
  });
  return `Memories (${data.namespace}, ${items.length}):\n${lines.join("\n")}`;
}

function resolveCallerProject(projects, { caller, cwd }) {
  const list = projects().filter((p) => !p.coordinator && p.status !== "cloning");
  if (caller) {
    for (const p of list) {
      if (p.agents().some((a) => a.id === caller)) return p;
    }
  }
  if (cwd) {
    const resolved = path.resolve(cwd);
    for (const p of list) {
      if (p.dir && (resolved === p.dir || resolved.startsWith(`${p.dir}${path.sep}`))) {
        return p;
      }
    }
  }
  return null;
}

export function createMemoryTools({ memory, coordinatorTools, projects, discoverTools, visibleRuns, decide, getApiKey, redact }) {
  return {
    list: () => getApiKey?.() ? [...MEMORY_TOOLS, CONTEXT_TOOL] : MEMORY_TOOLS,
    async call(name, args = {}, context = {}) {
      if (name === "discover_tools") return JSON.stringify(discoverTools());
      if (name === CONTEXT_TOOL.name) {
        const project = resolveCallerProject(projects, { cwd: context.cwd });
        return JSON.stringify(await selectContext({
          args, caller: context.caller, project, memory, discoverTools, visibleRuns, apiKey: getApiKey?.(), redact, decide,
        }));
      }
      if (name === "list_agents" || name === "read_agent") {
        if (!coordinatorTools) throw new Error("Agent directory is not available.");
        return coordinatorTools.call(name, args, context);
      }
      const callerProj = resolveCallerProject(projects, context);
      const project = args.project || callerProj?.name || null;
      const repoDir = project
        ? (projects().find((p) => p.name === project || sanitizeNamespace(p.name) === sanitizeNamespace(project))?.dir || null)
        : null;

      if (name === "memory_search") {
        const { namespaces, results } = await memory.search({
          query: args.query,
          scope: args.scope || "all",
          project,
          limit: args.limit,
          includeEpisodic: args.include_episodic !== false,
          repoDir,
        });
        return formatSearchResults(namespaces, results);
      }
      if (name === "memory_save") {
        const res = await memory.save({
          content: args.content,
          scope: args.scope || "project",
          kind: args.kind,
          project,
          tags: args.tags,
          anchors: args.anchors,
          metadata: context.caller ? { agentId: context.caller } : {},
          repoDir,
        });
        const anchorNote = res.anchors.length ? ` · anchors: ${res.anchors.join(", ")}` : "";
        const commitNote = res.commitSha ? ` @ ${res.commitSha}` : "";
        return `${res.updated ? "Updated" : "Saved"} ${res.id} in ${res.namespace} (${res.kind}${commitNote}${anchorNote}).`;
      }
      if (name === "memory_profile") {
        const data = await memory.profile({
          scope: args.scope || "all",
          project,
          query: args.query,
          repoDir,
        });
        return formatProfile(data);
      }
      if (name === "memory_list") {
        const data = await memory.list({
          scope: args.scope || "all",
          project,
          tier: args.tier || "all",
          limit: args.limit,
        });
        return formatMemoryList(data);
      }
      if (name === "memory_forget") {
        const res = await memory.forget({
          id: args.id,
          ids: args.ids,
          query: args.query,
          scope: args.scope || "all",
          project,
        });
        const kept = res.kept.length ? ` Claude's own notes are files, edit or delete them there: ${res.kept.join(", ")}.` : "";
        return `${res.deleted ? `Deleted ${res.deleted} memory item(s): ${res.ids.join(", ")}.` : "No matching memories found to delete."}${kept}`;
      }
      throw new Error(`unknown tool: ${name}`);
    },
  };
}

// ---------------------------------------------------------------------------
// Unix socket broker for memory-mcp.mjs (same framing as coordinator.mjs).
// ---------------------------------------------------------------------------

export function startMemoryBroker({ socketPath, tools, log }) {
  fs.rmSync(socketPath, { force: true });
  const server = net.createServer((socket) => {
    const abort = new AbortController();
    let buffer = "";
    let handled = false;
    socket.setEncoding("utf8");
    socket.on("close", () => abort.abort());
    socket.on("error", () => abort.abort());
    socket.on("data", (chunk) => {
      if (handled) return;
      buffer += chunk;
      if (buffer.length > 1_000_000) {
        handled = true;
        socket.destroy();
        return;
      }
      const end = buffer.indexOf("\n");
      if (end < 0) return;
      handled = true;
      const reply = (message) => {
        if (!socket.destroyed) socket.end(`${JSON.stringify(message)}\n`);
      };
      let request;
      try {
        request = JSON.parse(buffer.slice(0, end));
      } catch {
        reply({ ok: false, error: "bad request" });
        return;
      }
      if (request?.op === "tools") {
        reply({ ok: true, tools: tools.list() });
        return;
      }
      if (request?.op !== "call") {
        reply({ ok: false, error: "unknown op" });
        return;
      }
      tools.call(String(request.name || ""), request.arguments ?? {}, {
        signal: abort.signal,
        caller: typeof request.caller === "string" ? request.caller : null,
        cwd: typeof request.cwd === "string" ? request.cwd : null,
      })
        .then((text) => reply({ ok: true, text: String(text) }))
        .catch((error) => reply({ ok: false, error: error?.message || String(error) }));
    });
  });
  server.on("error", (error) => log(`memory broker: ${error.message}`));
  server.listen(socketPath, () => {
    try { fs.chmodSync(socketPath, 0o600); } catch { /* gone */ }
  });
  return server;
}
