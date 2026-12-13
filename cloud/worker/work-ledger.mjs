// Compact per-run Work Ledger for fresh-session seeding, handoffs, and
// context-rot reset recommendations.
//
// Persisted atomically at <repoDir>/.rudder/runs/<runId>/ledger.json with
// bounded arrays so the ledger stays tiny across long-running threads.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const RUN_ID_RE = /^[A-Za-z0-9._-]{1,256}$/;
const VALID_MODES = new Set(["answer", "build", "ship"]);

export const LEDGER_LIMITS = Object.freeze({
  maxCommits: 20,
  maxTouchedFiles: 40,
  maxOpenBlockers: 15,
  maxCompletedTasks: 15,
  maxBriefChars: 1500,
});

function validateRepoDir(repoDir) {
  if (typeof repoDir !== "string" || !repoDir.trim()) {
    throw new Error("repoDir must be a non-empty string");
  }
  return repoDir.trim();
}

function validateRunId(runId) {
  const id = String(runId ?? "").trim();
  if (!id || id === "." || id === ".." || !RUN_ID_RE.test(id)) {
    throw new Error(`Invalid runId: ${JSON.stringify(runId)}`);
  }
  return id;
}

function ledgerPath(repoDir, runId) {
  return path.join(validateRepoDir(repoDir), ".rudder", "runs", validateRunId(runId), "ledger.json");
}

function clipText(value, max) {
  if (value === undefined || value === null) return null;
  const cleaned = String(value).replace(/\s+/g, " ").trim();
  if (!cleaned) return null;
  if (cleaned.length <= max) return cleaned;
  return `${cleaned.slice(0, Math.max(0, max - 3))}...`;
}

function normalizeStringList(values, maxItems, maxItemChars) {
  if (!Array.isArray(values)) return [];
  const seen = new Set();
  const deduped = [];
  for (const raw of values) {
    const item = clipText(raw, maxItemChars);
    if (!item || seen.has(item)) continue;
    seen.add(item);
    deduped.push(item);
  }
  return deduped.length > maxItems ? deduped.slice(-maxItems) : deduped;
}

function normalizeCompletedTasks(tasks) {
  if (!Array.isArray(tasks)) return [];
  const out = [];
  for (const raw of tasks) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const goal = clipText(raw.goal, 240);
    const commit = clipText(raw.commit, 64);
    const liveUrl = clipText(raw.liveUrl, 512);
    if (!goal && !commit && !liveUrl) continue;
    const at = Number.isFinite(raw.at) ? Number(raw.at) : Date.now();
    out.push({
      goal: goal || "(untitled task)",
      commit: commit || null,
      liveUrl: liveUrl || null,
      at,
    });
  }
  return out.length > LEDGER_LIMITS.maxCompletedTasks
    ? out.slice(-LEDGER_LIMITS.maxCompletedTasks)
    : out;
}

function normalizeNonNegativeInt(value, fallback = 0) {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return Math.floor(value);
  }
  return fallback;
}

function normalizeMode(value, strict = false) {
  if (value === undefined || value === null || value === "") {
    return null;
  }
  const str = String(value).trim();
  if (!VALID_MODES.has(str)) {
    if (strict) {
      throw new Error(`Invalid ledger mode: ${JSON.stringify(value)} (expected answer, build, ship or null)`);
    }
    return null;
  }
  return str;
}

function defaultLedger() {
  return {
    goal: null,
    mode: null,
    commits: [],
    liveUrl: null,
    liveVersion: null,
    touchedFiles: [],
    openTier3Blockers: [],
    completedTasks: [],
    turns: 0,
    compactions: 0,
    updatedAt: null,
  };
}

function normalizeLedger(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return defaultLedger();
  }
  return {
    goal: clipText(raw.goal, 300),
    mode: normalizeMode(raw.mode, false),
    commits: normalizeStringList(raw.commits, LEDGER_LIMITS.maxCommits, 64),
    liveUrl: clipText(raw.liveUrl, 512),
    liveVersion: clipText(raw.liveVersion, 120),
    touchedFiles: normalizeStringList(raw.touchedFiles, LEDGER_LIMITS.maxTouchedFiles, 260),
    openTier3Blockers: normalizeStringList(raw.openTier3Blockers, LEDGER_LIMITS.maxOpenBlockers, 200),
    completedTasks: normalizeCompletedTasks(raw.completedTasks),
    turns: normalizeNonNegativeInt(raw.turns, 0),
    compactions: normalizeNonNegativeInt(raw.compactions, 0),
    updatedAt: Number.isFinite(raw.updatedAt) ? Number(raw.updatedAt) : null,
  };
}

function writeJsonAtomic(filePath, value) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`,
  );
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, filePath);
}

export function readWorkLedger(repoDir, runId) {
  const filePath = ledgerPath(repoDir, runId);
  let raw;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (error) {
    if (error && error.code === "ENOENT") {
      return defaultLedger();
    }
    throw new Error(`Failed to read work ledger at ${filePath}: ${error.message}`);
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Corrupt work ledger JSON at ${filePath}: ${error.message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Work ledger at ${filePath} must be a JSON object`);
  }
  return normalizeLedger(parsed);
}

export function updateWorkLedger(repoDir, runId, patch = {}) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    throw new Error("Work ledger patch must be an object");
  }

  const filePath = ledgerPath(repoDir, runId);
  const current = readWorkLedger(repoDir, runId);

  const next = { ...current };

  if (Object.prototype.hasOwnProperty.call(patch, "goal")) {
    next.goal = clipText(patch.goal, 300);
  }
  if (Object.prototype.hasOwnProperty.call(patch, "mode")) {
    next.mode = normalizeMode(patch.mode, true);
  }
  if (Object.prototype.hasOwnProperty.call(patch, "commits")) {
    if (!Array.isArray(patch.commits)) {
      throw new Error("patch.commits must be an array");
    }
    next.commits = normalizeStringList(patch.commits, LEDGER_LIMITS.maxCommits, 64);
  }
  if (Object.prototype.hasOwnProperty.call(patch, "liveUrl")) {
    next.liveUrl = clipText(patch.liveUrl, 512);
  }
  if (Object.prototype.hasOwnProperty.call(patch, "liveVersion")) {
    next.liveVersion = clipText(patch.liveVersion, 120);
  }
  if (Object.prototype.hasOwnProperty.call(patch, "touchedFiles")) {
    if (!Array.isArray(patch.touchedFiles)) {
      throw new Error("patch.touchedFiles must be an array");
    }
    next.touchedFiles = normalizeStringList(patch.touchedFiles, LEDGER_LIMITS.maxTouchedFiles, 260);
  }
  if (Object.prototype.hasOwnProperty.call(patch, "openTier3Blockers")) {
    if (!Array.isArray(patch.openTier3Blockers)) {
      throw new Error("patch.openTier3Blockers must be an array");
    }
    next.openTier3Blockers = normalizeStringList(
      patch.openTier3Blockers,
      LEDGER_LIMITS.maxOpenBlockers,
      200,
    );
  }
  if (Object.prototype.hasOwnProperty.call(patch, "completedTasks")) {
    if (!Array.isArray(patch.completedTasks)) {
      throw new Error("patch.completedTasks must be an array");
    }
    next.completedTasks = normalizeCompletedTasks(patch.completedTasks);
  }
  if (Object.prototype.hasOwnProperty.call(patch, "turns")) {
    if (typeof patch.turns !== "number" || !Number.isFinite(patch.turns) || patch.turns < 0) {
      throw new Error("patch.turns must be a non-negative number");
    }
    next.turns = Math.floor(patch.turns);
  }
  if (Object.prototype.hasOwnProperty.call(patch, "compactions")) {
    if (typeof patch.compactions !== "number" || !Number.isFinite(patch.compactions) || patch.compactions < 0) {
      throw new Error("patch.compactions must be a non-negative number");
    }
    next.compactions = Math.floor(patch.compactions);
  }

  next.updatedAt = Number.isFinite(patch.updatedAt) ? Number(patch.updatedAt) : Date.now();

  writeJsonAtomic(filePath, next);
  return next;
}

// ---------------------------------------------------------------------------
// Markdown brief formatter (strictly <= 1500 chars, plain copy, no em dashes)

function summarizeList(items, limit) {
  if (!items || items.length === 0) return null;
  if (items.length <= limit) return items.join(", ");
  return `${items.slice(-limit).join(", ")} (+${items.length - limit} earlier)`;
}

export function formatLedgerBrief(rawLedger) {
  const ledger = normalizeLedger(rawLedger);
  const lines = ["# Work Ledger"];

  if (ledger.goal) {
    lines.push(`- Goal: ${clipText(ledger.goal, 220)}`);
  }
  if (ledger.mode) {
    lines.push(`- Mode: ${ledger.mode}`);
  }
  if (ledger.liveUrl || ledger.liveVersion) {
    const parts = [];
    if (ledger.liveUrl) parts.push(clipText(ledger.liveUrl, 160));
    if (ledger.liveVersion) parts.push(`version ${clipText(ledger.liveVersion, 48)}`);
    lines.push(`- Live: ${parts.join(" | ")}`);
  }

  const commitsSummary = summarizeList(ledger.commits.map((c) => c.slice(0, 12)), 8);
  if (commitsSummary) {
    lines.push(`- Commits: ${commitsSummary}`);
  }

  const filesSummary = summarizeList(ledger.touchedFiles, 10);
  if (filesSummary) {
    lines.push(`- Touched files: ${filesSummary}`);
  }

  if (ledger.openTier3Blockers.length > 0) {
    lines.push(`- Open tier-3 blockers: ${summarizeList(ledger.openTier3Blockers, 6)}`);
  }

  if (ledger.completedTasks.length > 0) {
    lines.push("- Completed tasks:");
    const recent = ledger.completedTasks.slice(-5);
    for (const task of recent) {
      const meta = [];
      if (task.commit) meta.push(`commit ${task.commit.slice(0, 12)}`);
      if (task.liveUrl) meta.push(clipText(task.liveUrl, 90));
      const suffix = meta.length > 0 ? ` (${meta.join(", ")})` : "";
      lines.push(`  - ${clipText(task.goal, 120)}${suffix}`);
    }
    if (ledger.completedTasks.length > recent.length) {
      lines.push(`  - (+${ledger.completedTasks.length - recent.length} earlier completed)`);
    }
  }

  lines.push(`- Stats: turns=${ledger.turns}, compactions=${ledger.compactions}`);

  const brief = lines.join("\n");
  if (brief.length <= LEDGER_LIMITS.maxBriefChars) {
    return brief;
  }
  return `${brief.slice(0, LEDGER_LIMITS.maxBriefChars - 3)}...`;
}

// ---------------------------------------------------------------------------
// Context-rot reset recommendation

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "this", "that", "from", "into", "have", "has",
  "had", "are", "was", "were", "will", "would", "could", "should", "can", "may",
  "please", "fix", "add", "update", "make", "change", "now", "also", "then",
  "next", "our", "your", "about", "just", "need", "want", "more", "some", "all",
  "after", "before", "when", "what", "how", "why", "where", "does", "did",
  "thanks", "thank", "okay", "sure", "great", "good", "nice", "yes", "nope",
]);

function contentTokens(text) {
  const words = String(text ?? "").toLowerCase().match(/[a-z0-9]{3,}/g) || [];
  const tokens = new Set();
  for (const word of words) {
    if (!STOP_WORDS.has(word)) {
      tokens.add(word);
    }
  }
  return tokens;
}

function detectTopicShift(ledger, nextText) {
  const nextTokens = contentTokens(nextText);
  if (nextTokens.size === 0) {
    return false;
  }

  const prevSources = [];
  if (ledger.goal) prevSources.push(ledger.goal);
  if (ledger.completedTasks.length > 0) {
    const latest = ledger.completedTasks[ledger.completedTasks.length - 1];
    if (latest?.goal) prevSources.push(latest.goal);
  }
  const prevTokens = contentTokens(prevSources.join(" "));
  if (prevTokens.size === 0) {
    return false;
  }

  let shared = 0;
  for (const token of nextTokens) {
    if (prevTokens.has(token)) shared += 1;
  }
  const denom = Math.min(prevTokens.size, nextTokens.size);
  return shared / denom < 0.2;
}

export function shouldRecommendReset(rawLedger, opts = {}) {
  const ledger = normalizeLedger(rawLedger);
  const maxTurns = Number.isFinite(opts?.maxTurns) ? opts.maxTurns : 35;
  const maxCompactions = Number.isFinite(opts?.maxCompactions) ? opts.maxCompactions : 3;

  if (ledger.turns >= maxTurns) {
    return {
      reset: true,
      reason: `turn_limit_reached (${ledger.turns}/${maxTurns})`,
    };
  }

  if (ledger.compactions >= maxCompactions) {
    return {
      reset: true,
      reason: `compaction_limit_reached (${ledger.compactions}/${maxCompactions})`,
    };
  }

  const hasVerifiedCompletedTask = ledger.completedTasks.length > 0;
  if (hasVerifiedCompletedTask) {
    const nextText = opts?.nextTask ?? opts?.nextGoal ?? null;
    if (opts?.topicShift === true || (typeof nextText === "string" && detectTopicShift(ledger, nextText))) {
      return {
        reset: true,
        reason: "completed_task_topic_shift",
      };
    }
  }

  return {
    reset: false,
    reason: null,
  };
}
