// Deterministic external completion stop-gate (no LLM judge).
//
// Evaluates concrete repo, check receipt, and live health facts before allowing
// an agent run to stop, and enforces a hard anti-Termination-Lag circuit breaker
// persisted at <repoDir>/.rudder/runs/<runId>/completion-gate.json.

import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

import {
  classifyTaskMode,
  loadAutonomyPolicy,
  normalizeCheckCommand,
} from "./autonomy-policy.mjs";
import { jjProgram } from "./jj-bin.mjs";

const execFileAsync = promisify(execFile);
const RUN_ID_RE = /^[A-Za-z0-9._-]{1,256}$/;
const MAX_HISTORY_ENTRIES = 20;
const MAX_HASH_FILE_BYTES = 2 * 1024 * 1024;
export const inspectLimits = { commandMs: 120_000 };
const CROSS_MODEL_FILE_THRESHOLD = 12;
const DEFAULT_HEALTH_TIMEOUT_MS = 10_000;
const MAX_CONTINUATIONS_CAP = 3;

function validateRunId(runId) {
  const id = String(runId ?? "").trim();
  if (!id || id === "." || id === ".." || !RUN_ID_RE.test(id)) {
    throw new Error(`Invalid runId: ${JSON.stringify(runId)}`);
  }
  return id;
}

function validateRepoDir(repoDir) {
  if (typeof repoDir !== "string" || !repoDir.trim()) {
    throw new Error("repoDir must be a non-empty string");
  }
  return repoDir.trim();
}

function normalizeRelPath(filePath) {
  return String(filePath ?? "")
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .replace(/^\/+/, "");
}

function isInternalRudderPath(filePath) {
  const norm = normalizeRelPath(filePath);
  return (
    norm === ".rudder/runs"
    || norm.startsWith(".rudder/runs/")
    || norm === ".rudder-workspaces"
    || norm.startsWith(".rudder-workspaces/")
  );
}

function uniqueCleanPaths(paths) {
  const seen = new Set();
  const out = [];
  for (const raw of paths || []) {
    const norm = normalizeRelPath(raw);
    if (!norm || isInternalRudderPath(norm) || seen.has(norm)) continue;
    seen.add(norm);
    out.push(norm);
  }
  return out.sort();
}

function escapeRegexChar(ch) {
  return ch.replace(/[.+^$()|[\]\\{}]/g, "\\$&");
}

export function matchGlob(filePath, pattern) {
  const target = normalizeRelPath(filePath);
  let glob = normalizeRelPath(pattern);
  if (!target || !glob) return false;
  if (glob.endsWith("/")) {
    glob = `${glob}**`;
  }

  let regexSrc = "^";
  let i = 0;
  while (i < glob.length) {
    if (glob.startsWith("/**/", i)) {
      regexSrc += "(?:/.*)?/";
      i += 4;
      continue;
    }
    if (glob.startsWith("**/", i)) {
      regexSrc += "(?:.*/)?";
      i += 3;
      continue;
    }
    if (glob.slice(i) === "/**") {
      regexSrc += "(?:/.*)?";
      i += 3;
      continue;
    }
    if (glob.startsWith("**", i)) {
      regexSrc += ".*";
      i += 2;
      continue;
    }
    const ch = glob[i];
    if (ch === "*") {
      regexSrc += "[^/]*";
      i += 1;
      continue;
    }
    if (ch === "?") {
      regexSrc += "[^/]";
      i += 1;
      continue;
    }
    if (ch === "{") {
      const close = glob.indexOf("}", i + 1);
      if (close !== -1) {
        const inner = glob.slice(i + 1, close);
        const parts = inner.split(",").map((part) => [...part].map(escapeRegexChar).join(""));
        regexSrc += `(?:${parts.join("|")})`;
        i = close + 1;
        continue;
      }
    }
    regexSrc += escapeRegexChar(ch);
    i += 1;
  }
  regexSrc += "$";

  return new RegExp(regexSrc).test(target);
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

function gateStatePath(repoDir, runId) {
  return path.join(validateRepoDir(repoDir), ".rudder", "runs", validateRunId(runId), "completion-gate.json");
}

function readGateState(filePath) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (error) {
    if (error && error.code === "ENOENT") {
      return { continuations: 0, lastSignature: null, history: [] };
    }
    throw new Error(`Failed to read completion gate state at ${filePath}: ${error.message}`);
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Corrupt completion gate state JSON at ${filePath}: ${error.message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Completion gate state at ${filePath} must be a JSON object`);
  }
  return {
    continuations: Number.isInteger(parsed.continuations) && parsed.continuations >= 0
      ? parsed.continuations
      : 0,
    lastSignature: typeof parsed.lastSignature === "string" ? parsed.lastSignature : null,
    history: Array.isArray(parsed.history) ? parsed.history.slice(-MAX_HISTORY_ENTRIES) : [],
  };
}

// ---------------------------------------------------------------------------
// Default workspace inspection (jj and git). Asynchronous: it can take a second
// on a big or busy repo, and the worker answers every chat on one thread.

class InspectionTimeout extends Error {}

/** A command that hangs is killed and ends the whole inspection, so the next
 * one waiting on the repo gets its turn. */
async function execQuiet(bin, args, cwd) {
  try {
    const { stdout } = await execFileAsync(bin, args, {
      cwd,
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
      timeout: inspectLimits.commandMs,
      killSignal: "SIGKILL",
    });
    return stdout;
  } catch (error) {
    if (!error.killed || error.code) throw error; // a code here says why it was killed: too much output
    throw new InspectionTimeout(`Cannot inspect workspace "${cwd}": ${path.basename(bin)} ${args.find((arg) => !arg.startsWith("-"))} did not finish in ${inspectLimits.commandMs / 1000} s`);
  }
}

async function tryExec(bin, args, cwd) {
  try {
    return await execQuiet(bin, args, cwd);
  } catch (error) {
    if (error instanceof InspectionTimeout) throw error;
    return null;
  }
}

async function computeTreeHashAndMtime(baseTree, dirtyFiles, workspaceDir, commitTimestampMs = null) {
  let lastEditAt = Number.isFinite(commitTimestampMs) ? commitTimestampMs : null;
  if (dirtyFiles.length === 0) {
    return {
      treeHash: baseTree || null,
      lastEditAt,
    };
  }

  const hash = crypto.createHash("sha256");
  hash.update(String(baseTree || "empty"));
  hash.update("\0");

  for (const relPath of dirtyFiles) {
    hash.update(relPath);
    hash.update("\0");
    const abs = path.join(workspaceDir, relPath);
    let stat;
    try {
      stat = await fs.promises.lstat(abs);
    } catch {
      hash.update("__MISSING__\0");
      continue;
    }

    if (Number.isFinite(stat.mtimeMs)) {
      lastEditAt = lastEditAt === null ? stat.mtimeMs : Math.max(lastEditAt, stat.mtimeMs);
    }

    if (stat.isSymbolicLink()) {
      hash.update(`__LINK__:${await fs.promises.readlink(abs)}\0`);
    } else if (!stat.isFile()) { // a directory, or a pipe that would never finish reading
      hash.update("__DIR__\0");
    } else if (stat.size <= MAX_HASH_FILE_BYTES) {
      hash.update(await fs.promises.readFile(abs));
      hash.update("\0");
    } else {
      hash.update(`__LARGE__:${stat.size}:${Math.floor(stat.mtimeMs)}\0`);
    }
  }

  return {
    treeHash: hash.digest("hex"),
    lastEditAt,
  };
}

function parseGitPorcelainPaths(output) {
  const paths = [];
  for (const line of String(output || "").split("\n")) {
    if (line.length < 4) continue;
    let filePart = line.slice(3).trim();
    if (!filePart) continue;
    const arrow = filePart.indexOf(" -> ");
    if (arrow !== -1) {
      filePart = filePart.slice(arrow + 4).trim();
    }
    if (filePart.startsWith('"') && filePart.endsWith('"')) {
      try {
        filePart = JSON.parse(filePart);
      } catch {
        filePart = filePart.slice(1, -1);
      }
    }
    paths.push(filePart);
  }
  return uniqueCleanPaths(paths);
}

async function inspectGitWorkspace(workspaceDir) {
  // No optional locks: a killed status would leave index.lock behind, and a
  // running one would fail the agent's own commit.
  const porcelain = await execQuiet("git", ["--no-optional-locks", "status", "--porcelain=v1", "-uall"], workspaceDir);
  const dirtyFiles = parseGitPorcelainPaths(porcelain);

  const headRaw = await tryExec("git", ["rev-parse", "--verify", "HEAD"], workspaceDir);
  const headCommit = headRaw ? headRaw.trim() : null;
  const baseTreeRaw = headCommit
    ? await tryExec("git", ["rev-parse", "--verify", "HEAD^{tree}"], workspaceDir)
    : null;
  const baseTree = baseTreeRaw ? baseTreeRaw.trim() : null;

  const commitSecRaw = headCommit
    ? await tryExec("git", ["show", "-s", "--format=%ct", "HEAD"], workspaceDir)
    : null;
  const commitSec = commitSecRaw ? Number(commitSecRaw.trim()) : NaN;
  const commitTimestampMs = Number.isFinite(commitSec) ? commitSec * 1000 : null;

  let unpushedCommits = 0;
  const unpushedRaw = await tryExec("git", ["rev-list", "--count", "@{u}..HEAD"], workspaceDir);
  if (unpushedRaw !== null) {
    const parsedCount = Number(unpushedRaw.trim());
    if (Number.isInteger(parsedCount) && parsedCount >= 0) {
      unpushedCommits = parsedCount;
    }
  }

  const touched = [...dirtyFiles];
  if (unpushedCommits > 0) {
    const diffOut = await tryExec("git", ["diff", "--name-only", "@{u}..HEAD"], workspaceDir);
    if (diffOut) {
      touched.push(...diffOut.split("\n"));
    }
  } else if (dirtyFiles.length === 0 && headCommit) {
    const headFiles = await tryExec(
      "git",
      ["diff-tree", "--no-commit-id", "--name-only", "-r", "--root", "HEAD"],
      workspaceDir,
    );
    if (headFiles) {
      touched.push(...headFiles.split("\n"));
    }
  }

  const { treeHash, lastEditAt } = await computeTreeHashAndMtime(
    baseTree,
    dirtyFiles,
    workspaceDir,
    commitTimestampMs,
  );

  return {
    dirtyFiles,
    headCommit,
    treeHash,
    unpushedCommits,
    touchedFiles: uniqueCleanPaths(touched),
    lastEditAt,
  };
}

async function inspectJjWorkspace(workspaceDir, listCommitted) {
  const jj = jjProgram();
  const dirtyRaw = await execQuiet(jj, ["diff", "--name-only", "-r", "@"], workspaceDir);
  const dirtyFiles = uniqueCleanPaths(dirtyRaw.split("\n"));

  const parentCommitRaw = await tryExec(
    jj,
    ["log", "-r", "@-", "--no-graph", "-T", 'if(root, "", commit_id)'],
    workspaceDir,
  );
  const parentCommit = parentCommitRaw ? parentCommitRaw.trim() || null : null;

  const currentCommitRaw = await tryExec(
    jj,
    ["log", "-r", "@", "--no-graph", "-T", "commit_id"],
    workspaceDir,
  );
  const currentCommit = currentCommitRaw ? currentCommitRaw.trim() || null : null;

  const headCommit = dirtyFiles.length === 0 ? parentCommit : currentCommit;

  let unpushedCommits = 0;
  const hasRemotesRaw = await tryExec(
    jj,
    ["log", "-r", "remote_bookmarks()", "--no-graph", "-T", 'commit_id ++ "\\n"'],
    workspaceDir,
  );
  const hasRemotes = Boolean(hasRemotesRaw && hasRemotesRaw.trim());
  if (hasRemotes && parentCommit) {
    const unpushedRaw = await tryExec(
      jj,
      ["log", "-r", "mutable() & ancestors(@-) & ~::remote_bookmarks()", "--no-graph", "-T", 'commit_id ++ "\\n"'],
      workspaceDir,
    );
    if (unpushedRaw) {
      unpushedCommits = unpushedRaw.split("\n").map((s) => s.trim()).filter(Boolean).length;
    }
  }

  const touched = [...dirtyFiles];
  if (listCommitted && unpushedCommits > 0) {
    const unpushedDiff = await tryExec(
      jj,
      ["diff", "--name-only", "-r", "mutable() & ancestors(@-) & ~::remote_bookmarks()"],
      workspaceDir,
    );
    if (unpushedDiff) {
      touched.push(...unpushedDiff.split("\n"));
    }
  } else if (listCommitted && dirtyFiles.length === 0 && parentCommit) {
    const parentDiff = await tryExec(jj, ["diff", "--name-only", "-r", "@-"], workspaceDir);
    if (parentDiff) {
      touched.push(...parentDiff.split("\n"));
    }
  }

  const { treeHash, lastEditAt } = await computeTreeHashAndMtime(
    parentCommit || "root",
    dirtyFiles,
    workspaceDir,
    null,
  );

  return {
    dirtyFiles,
    headCommit,
    treeHash,
    unpushedCommits,
    touchedFiles: uniqueCleanPaths(touched),
    lastEditAt,
  };
}

const inspections = new Map(); // jj repo -> its last inspection

/** One at a time in a repo: `jj diff` first records the working copy, and
 * workspaces of one repo share its operation log. `listCommitted: false` leaves
 * committed files out of touchedFiles: jj takes 12 s to list 100,000. */
export async function inspectWorkspaceDefault(workspaceDir, { listCommitted = true } = {}) {
  const dir = validateRepoDir(workspaceDir);
  const repo = jjRepo(dir) ?? dir;
  const turn = (inspections.get(repo) ?? Promise.resolve()).then(() => inspectWorkspace(dir, listCommitted));
  const done = turn.catch(() => {});
  inspections.set(repo, done);
  try {
    return await turn;
  } finally {
    if (inspections.get(repo) === done) inspections.delete(repo);
  }
}

/** The repo a workspace belongs to: a directory in the first workspace, a file naming it in the others. */
function jjRepo(dir) {
  const repo = path.join(dir, ".jj", "repo");
  const stat = fs.statSync(repo, { throwIfNoEntry: false });
  if (!stat) return null;
  return fs.realpathSync(stat.isFile() ? path.resolve(path.join(dir, ".jj"), fs.readFileSync(repo, "utf8").trim()) : repo);
}

async function inspectWorkspace(dir, listCommitted) {
  if (fs.existsSync(path.join(dir, ".jj"))) {
    return inspectJjWorkspace(dir, listCommitted);
  }
  if (await tryExec("git", ["rev-parse", "--show-toplevel"], dir) !== null) {
    return inspectGitWorkspace(dir);
  }
  if (await tryExec(jjProgram(), ["root"], dir) !== null) {
    return inspectJjWorkspace(dir, listCommitted);
  }
  throw new Error(`Cannot inspect workspace "${dir}": not a git or jj repository`);
}

// ---------------------------------------------------------------------------
// Default live health probe

function getByFieldPath(obj, fieldPath) {
  if (!obj || typeof obj !== "object" || !fieldPath) return null;
  const parts = String(fieldPath).split(".");
  let cursor = obj;
  for (const part of parts) {
    if (cursor === null || cursor === undefined || typeof cursor !== "object") {
      return null;
    }
    cursor = cursor[part];
  }
  if (cursor === undefined || cursor === null) return null;
  const text = String(cursor).trim();
  return text || null;
}

function commitsMatch(liveValue, headCommit) {
  const a = String(liveValue ?? "").trim().toLowerCase();
  const b = String(headCommit ?? "").trim().toLowerCase();
  if (!a || !b) return false;
  if (a === b) return true;
  const shorter = Math.min(a.length, b.length);
  if (shorter >= 7 && (a.startsWith(b) || b.startsWith(a))) {
    return true;
  }
  return false;
}

export async function probeHealthDefault(deployTarget, options = {}) {
  const fetchImpl = options.fetch || globalThis.fetch;
  if (!deployTarget || typeof deployTarget.healthUrl !== "string" || !deployTarget.healthUrl) {
    throw new Error("deployTarget.healthUrl is required to probe health");
  }
  const expectStatus = Number.isInteger(deployTarget.expectStatus) ? deployTarget.expectStatus : 200;
  const timeoutMs = Number.isFinite(deployTarget.timeoutMs) && deployTarget.timeoutMs > 0
    ? deployTarget.timeoutMs
    : DEFAULT_HEALTH_TIMEOUT_MS;

  try {
    const res = await fetchImpl(deployTarget.healthUrl, {
      method: "GET",
      headers: {
        "user-agent": "Rudder-CompletionGate/1.0",
        ...(deployTarget.headers || {}),
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const rawText = (await res.text()).slice(0, 65_536);
    let body = null;
    if (rawText.trim()) {
      try {
        body = JSON.parse(rawText);
      } catch {
        body = rawText;
      }
    }
    const statusOk = res.status === expectStatus;
    const commit = deployTarget.commitField && body && typeof body === "object"
      ? getByFieldPath(body, deployTarget.commitField)
      : null;
    const version = deployTarget.versionField && body && typeof body === "object"
      ? getByFieldPath(body, deployTarget.versionField)
      : null;

    return {
      ok: statusOk,
      status: res.status,
      url: deployTarget.healthUrl,
      commit,
      version,
      body,
      error: statusOk ? null : `HTTP ${res.status} (expected ${expectStatus})`,
    };
  } catch (error) {
    const msg = error?.name === "TimeoutError" || error?.name === "AbortError"
      ? `timed out after ${Math.round(timeoutMs / 1000)}s`
      : (error?.message || String(error));
    return {
      ok: false,
      status: null,
      url: deployTarget.healthUrl,
      commit: null,
      version: null,
      body: null,
      error: msg,
    };
  }
}

// ---------------------------------------------------------------------------
// Check receipts and follow-up prompt generation

// The transcript records tool start times. A check launched before the most
// recent edit cannot verify it, even if the tool returned after that edit.
export function extractTurnCommandReceipts(messages, turnStartedAt = 0) {
  const receipts = [];
  const first = messages.findLastIndex((message) => message.role === "user") + 1;
  for (const { role, ts, tool } of messages.slice(first)) {
    if (role !== "tool" || !Number.isFinite(ts) || ts < turnStartedAt) continue;
    // Detached sessions return before command exit. Their poll results are
    // separate messages, so the launch output cannot prove success.
    if (tool?.output == null || tool.open !== undefined || tool.background || typeof tool.isError !== "boolean") continue;
    if (!/^(?:bash|shell|shell_command|local_shell_call|exec|exec_command|run_command|terminal)$/i.test(tool.name)) continue;
    if (typeof tool.input !== "string" || !tool.input.trim()) continue;
    // Codex also emits plain text completion headers without a structured error.
    const failed = tool.isError || (tool.name === "exec_command" && /^Process exited with code [1-9]/m.test(tool.output));
    receipts.push({ command: tool.input.trim(), exitCode: failed ? 1 : 0, startedAt: ts });
  }
  return receipts;
}

function isReceiptFresh(receipt, ws) {
  const receiptTree = typeof receipt.treeHash === "string" ? receipt.treeHash.trim() : "";
  const wsTree = typeof ws.treeHash === "string" ? ws.treeHash.trim() : "";
  if (receiptTree && wsTree) {
    return receiptTree === wsTree;
  }
  if (receiptTree && !wsTree) {
    return false;
  }
  const at = receipt.startedAt ?? receipt.finishedAt;
  return Number.isFinite(at) && (!Number.isFinite(ws.lastEditAt) || at >= ws.lastEditAt);
}

function readPackageVersion(dir) {
  if (!dir) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
    return typeof parsed?.version === "string" && parsed.version.trim() ? parsed.version.trim() : null;
  } catch {
    return null;
  }
}

function receiptMatchesCommand(receiptCommand, requiredCommand) {
  const actual = String(receiptCommand ?? "").trim();
  const required = String(requiredCommand ?? "").trim();
  if (!actual || !required) return false;
  if (actual === required) return true;
  // A successful, simple && chain ran every command. Do not accept command
  // names inside quoted strings, comments, pipelines or error suppression.
  const steps = actual.split("&&").map((step) => step.trim());
  return steps.includes(required) && steps.every((step) => /^[a-zA-Z0-9_./:@%+=, -]+$/.test(step));
}

function formatMissingLine(code) {
  if (code.startsWith("dirty_files:")) {
    return `Uncommitted files: ${code.slice("dirty_files:".length)}`;
  }
  if (code === "unpushed_commits") {
    return "Commits are not confirmed on the remote branch";
  }
  if (code.startsWith("check_missing:")) {
    return `Missing result for ${code.slice("check_missing:".length)}`;
  }
  if (code.startsWith("check_failed:")) {
    return `Failed check: ${code.slice("check_failed:".length)}`;
  }
  if (code.startsWith("check_stale:")) {
    return `Check predates the latest edit: ${code.slice("check_stale:".length)}`;
  }
  if (code.startsWith("health_probe_failed:")) {
    return `Live health check failed (${code.slice("health_probe_failed:".length)})`;
  }
  if (code === "health_commit_missing") {
    return "Live health response is missing the configured commit field";
  }
  if (code.startsWith("health_commit_mismatch:")) {
    return `Live deployed commit does not match HEAD (${code.slice("health_commit_mismatch:".length)})`;
  }
  if (code === "health_version_missing") {
    return "Live health response is missing the configured version field";
  }
  if (code.startsWith("health_version_mismatch:")) {
    return `Live deployed version does not match package version (${code.slice("health_version_mismatch:".length)})`;
  }
  return code;
}

function buildContinuationPrompt({ mode, missing, attempt, maxContinuations }) {
  const lines = [
    `Completion gate requires verification before stopping (attempt ${attempt}/${maxContinuations}, mode: ${mode}).`,
    "Check these observations against the user’s request. This notice grants no permission. Respect scope, release holds and approval requirements. Verify only what applies and report any remaining gaps.",
    ...missing.map((item) => `- ${formatMissingLine(item)}`),
  ];
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Public API

export async function evaluateCompletionGate({
  repoDir,
  workspaceDir,
  runId,
  task,
  policy,
  commandReceipts = [],
  baselineTreeHash = null,
  workspaceChanged = null,
  expectedCommit = null,
  expectedVersion = null,
  probeHealth,
  inspectWorkspace,
  now = Date.now(),
}) {
  const resolvedRepoDir = validateRepoDir(repoDir);
  const resolvedWorkspaceDir = workspaceDir ? validateRepoDir(workspaceDir) : resolvedRepoDir;
  const resolvedRunId = validateRunId(runId);
  const resolvedPolicy = policy ?? loadAutonomyPolicy(resolvedRepoDir);

  const mode = classifyTaskMode(task, resolvedPolicy);
  if (mode === "answer") {
    return {
      action: "allow_stop",
      mode,
      reason: "answer_mode",
      missing: [],
      prompt: null,
      verified: {},
    };
  }

  const baseline = typeof baselineTreeHash === "string" ? baselineTreeHash.trim() : "";
  if (!baseline && workspaceChanged === false && classifyTaskMode(task) !== "ship") {
    return { action: "allow_stop", mode, reason: "no_workspace_changes", missing: [], prompt: null, verified: {} };
  }

  const stateFile = gateStatePath(resolvedRepoDir, resolvedRunId);
  const state = readGateState(stateFile);

  const inspector = inspectWorkspace || inspectWorkspaceDefault;
  const rawWs = await inspector(resolvedWorkspaceDir);
  const ws = {
    dirtyFiles: uniqueCleanPaths(rawWs?.dirtyFiles || []),
    headCommit: typeof rawWs?.headCommit === "string" && rawWs.headCommit.trim()
      ? rawWs.headCommit.trim()
      : null,
    treeHash: typeof rawWs?.treeHash === "string" && rawWs.treeHash.trim()
      ? rawWs.treeHash.trim()
      : null,
    unpushedCommits: Number.isInteger(rawWs?.unpushedCommits) && rawWs.unpushedCommits > 0
      ? rawWs.unpushedCommits
      : 0,
    touchedFiles: uniqueCleanPaths(rawWs?.touchedFiles || rawWs?.dirtyFiles || []),
    lastEditAt: Number.isFinite(rawWs?.lastEditAt) ? rawWs.lastEditAt : null,
  };

  // If the workspace tree did not change at all during this turn and the user
  // did not explicitly ask to ship/deploy, do not nag over pre-existing files.
  if (baseline && ws.treeHash === baseline && classifyTaskMode(task) !== "ship") {
    return {
      action: "allow_stop",
      mode,
      reason: "no_workspace_changes",
      missing: [],
      prompt: null,
      verified: {
        headCommit: ws.headCommit,
        treeHash: ws.treeHash,
        dirtyFiles: ws.dirtyFiles,
        unpushedCommits: ws.unpushedCommits,
        touchedFiles: [],
        matchedChecks: [],
        passedChecks: [],
        health: null,
        continuations: 0,
      },
    };
  }

  const missing = [];

  // Condition 1: workspace cleanliness and push status for ship mode
  if (mode === "ship") {
    if (ws.dirtyFiles.length > 0) {
      const preview = ws.dirtyFiles.slice(0, 5).join(",");
      const suffix = ws.dirtyFiles.length > 5 ? `,+${ws.dirtyFiles.length - 5}` : "";
      missing.push(`dirty_files:${preview}${suffix}`);
    }
    if (ws.unpushedCommits > 0) {
      missing.push("unpushed_commits");
    }
  } else if (resolvedPolicy?.requireCleanBuild === true && ws.dirtyFiles.length > 0) {
    const preview = ws.dirtyFiles.slice(0, 5).join(",");
    const suffix = ws.dirtyFiles.length > 5 ? `,+${ws.dirtyFiles.length - 5}` : "";
    missing.push(`dirty_files:${preview}${suffix}`);
  }

  // Condition 2: matching checkCommands must have a fresh passing receipt
  const rawCheckCommands = Array.isArray(resolvedPolicy?.checkCommands)
    ? resolvedPolicy.checkCommands
    : [];
  const matchedChecks = [];
  const seenCommands = new Set();

  for (let i = 0; i < rawCheckCommands.length; i += 1) {
    const normalized = normalizeCheckCommand(rawCheckCommands[i], i);
    const matchesAnyFile = ws.touchedFiles.some((file) =>
      normalized.paths.some((pattern) => matchGlob(file, pattern)));
    if (matchesAnyFile && !seenCommands.has(normalized.command)) {
      seenCommands.add(normalized.command);
      matchedChecks.push(normalized.command);
    }
  }

  const receipts = Array.isArray(commandReceipts) ? commandReceipts : [];
  const passedChecks = [];

  for (const cmd of matchedChecks) {
    const latest = receipts.findLast((receipt) => receiptMatchesCommand(receipt?.command, cmd));
    if (!latest) {
      missing.push(`check_missing:${cmd}`);
    } else if (latest.exitCode !== 0) {
      missing.push(`check_failed:${cmd}`);
    } else if (!isReceiptFresh(latest, ws)) {
      missing.push(`check_stale:${cmd}`);
    } else {
      passedChecks.push(cmd);
    }
  }

  // Condition 3: explicit releases need the same live check as automatic ones.
  let healthResult = null;
  if (mode === "ship" && resolvedPolicy?.deployTarget) {
    const target = resolvedPolicy.deployTarget;
    const probeFn = probeHealth || probeHealthDefault;
    let probe;
    try {
      probe = await probeFn(target, { headCommit: ws.headCommit });
    } catch (error) {
      probe = {
        ok: false,
        status: null,
        url: target.healthUrl,
        commit: null,
        version: null,
        body: null,
        error: error?.message || String(error),
      };
    }

    const expectStatus = Number.isInteger(target.expectStatus) ? target.expectStatus : 200;
    const statusOk = probe && probe.ok !== false
      && (probe.status === undefined || probe.status === null || probe.status === expectStatus);

    const liveCommit = target.commitField
      ? (getByFieldPath(probe?.body, target.commitField)
        ?? getByFieldPath(probe, target.commitField)
        ?? (typeof probe?.commit === "string" && probe.commit.trim() ? probe.commit.trim() : null))
      : (typeof probe?.commit === "string" && probe.commit.trim() ? probe.commit.trim() : null);

    const liveVersion = target.versionField
      ? (getByFieldPath(probe?.body, target.versionField)
        ?? getByFieldPath(probe, target.versionField)
        ?? (typeof probe?.version === "string" && probe.version.trim() ? probe.version.trim() : null))
      : (typeof probe?.version === "string" && probe.version.trim() ? probe.version.trim() : null);

    healthResult = {
      ok: Boolean(statusOk),
      status: Number.isInteger(probe?.status) ? probe.status : null,
      url: probe?.url || target.healthUrl || null,
      commit: liveCommit,
      version: liveVersion,
      error: probe?.error || (statusOk ? null : `HTTP ${probe?.status ?? "unknown"}`),
    };

    const targetCommit = (typeof expectedCommit === "string" && expectedCommit.trim() ? expectedCommit.trim() : null)
      || ws.headCommit;
    const targetVersion = (typeof expectedVersion === "string" && expectedVersion.trim() ? expectedVersion.trim() : null)
      || readPackageVersion(resolvedWorkspaceDir)
      || readPackageVersion(resolvedRepoDir);

    if (!statusOk) {
      const detail = healthResult.error
        ? String(healthResult.error).replace(/\s+/g, "_").slice(0, 80)
        : `http_${healthResult.status ?? "error"}`;
      missing.push(`health_probe_failed:${detail}`);
    } else {
      if (target.commitField && targetCommit) {
        if (!liveCommit) {
          missing.push("health_commit_missing");
        } else if (!commitsMatch(liveCommit, targetCommit)) {
          missing.push(`health_commit_mismatch:${liveCommit}!=${targetCommit.slice(0, 12)}`);
        }
      }
      if (target.versionField && targetVersion) {
        if (!liveVersion) {
          missing.push("health_version_missing");
        } else if (String(liveVersion).trim() !== targetVersion) {
          missing.push(`health_version_mismatch:${liveVersion}!=${targetVersion}`);
        }
      }
    }
  }

  const sortedMissing = [...new Set(missing)].sort();
  const signature = sortedMissing.join("|");

  const rawMax = resolvedPolicy?.maxAutoContinuations;
  const maxContinuations = Number.isInteger(rawMax)
    ? Math.max(0, Math.min(MAX_CONTINUATIONS_CAP, rawMax))
    : 2;

  const baseVerified = {
    headCommit: ws.headCommit,
    treeHash: ws.treeHash,
    dirtyFiles: ws.dirtyFiles,
    unpushedCommits: ws.unpushedCommits,
    touchedFiles: ws.touchedFiles,
    matchedChecks,
    passedChecks,
    health: healthResult,
  };

  if (sortedMissing.length === 0) {
    const nextHistory = [
      ...state.history,
      {
        at: now,
        mode,
        action: "allow_stop",
        reason: "verified",
        signature: "",
        missing: [],
        headCommit: ws.headCommit,
        treeHash: ws.treeHash,
      },
    ].slice(-MAX_HISTORY_ENTRIES);

    writeJsonAtomic(stateFile, {
      continuations: 0,
      lastSignature: null,
      history: nextHistory,
      updatedAt: now,
    });

    return {
      action: "allow_stop",
      mode,
      reason: "verified",
      missing: [],
      prompt: null,
      verified: { ...baseVerified, continuations: 0 },
    };
  }

  const hitLimit = state.continuations >= maxContinuations;
  const repeatedFailure = state.continuations >= 1 && signature === state.lastSignature;

  if (hitLimit || repeatedFailure) {
    const nextHistory = [
      ...state.history,
      {
        at: now,
        mode,
        action: "escalate_blocker",
        reason: "circuit_breaker",
        signature,
        missing: sortedMissing,
        headCommit: ws.headCommit,
        treeHash: ws.treeHash,
      },
    ].slice(-MAX_HISTORY_ENTRIES);

    writeJsonAtomic(stateFile, {
      continuations: state.continuations,
      lastSignature: signature,
      history: nextHistory,
      updatedAt: now,
    });

    return {
      action: "escalate_blocker",
      mode,
      reason: "circuit_breaker",
      missing: sortedMissing,
      prompt: null,
      verified: { ...baseVerified, continuations: state.continuations },
    };
  }

  const nextContinuations = state.continuations + 1;
  const nextHistory = [
    ...state.history,
    {
      at: now,
      mode,
      action: "continue",
      reason: "unmet_gate",
      signature,
      missing: sortedMissing,
      headCommit: ws.headCommit,
      treeHash: ws.treeHash,
    },
  ].slice(-MAX_HISTORY_ENTRIES);

  writeJsonAtomic(stateFile, {
    continuations: nextContinuations,
    lastSignature: signature,
    history: nextHistory,
    updatedAt: now,
  });

  const prompt = buildContinuationPrompt({
    mode,
    missing: sortedMissing,
    attempt: nextContinuations,
    maxContinuations,
  });

  return {
    action: "continue",
    mode,
    reason: "unmet_gate",
    missing: sortedMissing,
    prompt,
    verified: { ...baseVerified, continuations: nextContinuations },
  };
}

export function shouldRequestCrossModelReview(policy, touchedFiles) {
  const uniqueFiles = uniqueCleanPaths(Array.isArray(touchedFiles) ? touchedFiles : []);
  const highRiskPatterns = Array.isArray(policy?.highRiskPaths) ? policy.highRiskPaths : [];

  const matchedPaths = uniqueFiles.filter((file) =>
    highRiskPatterns.some((pattern) => matchGlob(file, pattern)));

  const hitHighRisk = matchedPaths.length > 0;
  const hitThreshold = uniqueFiles.length >= CROSS_MODEL_FILE_THRESHOLD;

  if (!hitHighRisk && !hitThreshold) {
    return { needed: false, matchedPaths: [], reason: null };
  }

  let reason;
  if (hitHighRisk && hitThreshold) {
    reason = `Touched ${matchedPaths.length} high-risk path(s) and ${uniqueFiles.length} total files (threshold: ${CROSS_MODEL_FILE_THRESHOLD})`;
  } else if (hitHighRisk) {
    const preview = matchedPaths.slice(0, 5).join(", ");
    const suffix = matchedPaths.length > 5 ? ` (+${matchedPaths.length - 5} more)` : "";
    reason = `Touched high-risk path(s): ${preview}${suffix}`;
  } else {
    reason = `Touched ${uniqueFiles.length} files (threshold: ${CROSS_MODEL_FILE_THRESHOLD})`;
  }

  return {
    needed: true,
    matchedPaths,
    reason,
  };
}

export function resetCompletionGate(repoDir, runId) {
  const filePath = gateStatePath(repoDir, runId);
  try {
    fs.unlinkSync(filePath);
    return { reset: true, existed: true };
  } catch (error) {
    if (error && error.code === "ENOENT") {
      return { reset: true, existed: false };
    }
    throw new Error(`Failed to reset completion gate state at ${filePath}: ${error.message}`);
  }
}
