// Structured workspace and agent diff engine for the app's Changes panel
// (cloud/app/diff-panel.js). Supports isolated jj workspaces (including Linux
// rudder-overlay forks via rudder-jj), merged agent runs whose workspace folder
// was already cleaned up, main jj checkouts, and plain Git checkouts.

import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { jjProgram } from "./jj-bin.mjs";
import { toMillis } from "./utils.mjs";

const execFileAsync = promisify(execFile);

const CHECKOUT = "checkout";
const RUN_ID = /^[A-Za-z0-9._-]{1,256}$/;
const HEX_OR_CHANGE = /^[A-Za-z0-9]{4,64}$/;
const MAX_BUFFER = 24 * 1024 * 1024;
const MAX_FILES = 300;
const MAX_LINES_PER_FILE = 2500;
const MAX_UNTRACKED_FILES = 200;
const MAX_UNTRACKED_BYTES = 512 * 1024;
const MAX_TARGETS = 40;
const UNTRACKED_CONCURRENCY = 8;

// Coalesce concurrent identical diff calls (e.g. overlapping polls or dual panes).
const inflightDiffs = new Map();

/**
 * Parse `jj diff --git` or `git diff` output into structured files and hunks.
 * Caps rendered lines per file (`maxLinesPerFile`) while still counting full
 * additions/deletions and continuing to parse subsequent files so a large
 * lockfile never hides source changes after it.
 */
export function parseUnifiedDiff(text, { maxFiles = MAX_FILES, maxLinesPerFile = MAX_LINES_PER_FILE } = {}) {
  const files = [];
  let totalAdditions = 0;
  let totalDeletions = 0;
  let truncated = false;
  let current = null;
  let currentLines = 0;
  let skippedFiles = 0;
  let oldNo = 0;
  let newNo = 0;

  const lines = String(text || "").split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    if (i === lines.length - 1 && raw === "") break;

    if (raw.startsWith("diff --git ")) {
      const { oldPath, newPath } = splitGitPaths(raw.slice("diff --git ".length));
      if (files.length >= maxFiles) {
        truncated = true;
        skippedFiles += 1;
        current = null;
        continue;
      }
      current = {
        path: newPath,
        oldPath: oldPath !== newPath ? oldPath : null,
        kind: "modified",
        binary: false,
        truncated: false,
        additions: 0,
        deletions: 0,
        hunks: [],
      };
      currentLines = 0;
      files.push(current);
      continue;
    }

    if (!current) {
      if (skippedFiles > 0) {
        if (raw.startsWith("+") && !raw.startsWith("+++ ")) totalAdditions += 1;
        else if (raw.startsWith("-") && !raw.startsWith("--- ")) totalDeletions += 1;
      }
      continue;
    }

    if (raw.startsWith("new file mode")) {
      current.kind = "added";
      continue;
    }
    if (raw.startsWith("deleted file mode")) {
      current.kind = "deleted";
      continue;
    }
    if (raw.startsWith("rename from ")) {
      current.kind = "renamed";
      current.oldPath = unquoteGitPath(raw.slice("rename from ".length).trim());
      continue;
    }
    if (raw.startsWith("rename to ")) {
      current.kind = "renamed";
      current.path = unquoteGitPath(raw.slice("rename to ".length).trim());
      continue;
    }
    if (raw.startsWith("Binary files ") || raw.startsWith("GIT binary patch")) {
      current.binary = true;
      continue;
    }
    if (raw.startsWith("--- ") || raw.startsWith("+++ ")) {
      if (raw === "+++ /dev/null") current.kind = "deleted";
      else if (raw === "--- /dev/null") current.kind = "added";
      continue;
    }
    if (
      raw.startsWith("index ")
      || raw.startsWith("similarity index")
      || raw.startsWith("dissimilarity index")
      || raw.startsWith("old mode")
      || raw.startsWith("new mode")
      || raw.startsWith("copy from ")
      || raw.startsWith("copy to ")
    ) {
      continue;
    }

    if (raw.startsWith("@@")) {
      const range = parseHunkHeader(raw);
      oldNo = range.oldStart;
      newNo = range.newStart;
      if (currentLines < maxLinesPerFile) {
        current.hunks.push({
          header: raw,
          oldStart: range.oldStart,
          oldCount: range.oldCount,
          newStart: range.newStart,
          newCount: range.newCount,
          context: range.context,
          lines: [],
        });
      } else {
        current.truncated = true;
        truncated = true;
      }
      continue;
    }

    const hunk = current.hunks.at(-1);
    if (!hunk && !current.truncated) continue;

    if (raw.startsWith("+")) {
      current.additions += 1;
      totalAdditions += 1;
      if (currentLines < maxLinesPerFile && hunk) {
        hunk.lines.push({ kind: "add", oldNo: null, newNo, text: raw.slice(1) });
        currentLines += 1;
      } else {
        current.truncated = true;
        truncated = true;
      }
      newNo += 1;
    } else if (raw.startsWith("-")) {
      current.deletions += 1;
      totalDeletions += 1;
      if (currentLines < maxLinesPerFile && hunk) {
        hunk.lines.push({ kind: "del", oldNo, newNo: null, text: raw.slice(1) });
        currentLines += 1;
      } else {
        current.truncated = true;
        truncated = true;
      }
      oldNo += 1;
    } else if (raw.startsWith("\\")) {
      if (currentLines < maxLinesPerFile && hunk) {
        hunk.lines.push({ kind: "meta", oldNo: null, newNo: null, text: raw.slice(1).trim() });
        currentLines += 1;
      }
    } else {
      const content = raw.startsWith(" ") ? raw.slice(1) : raw;
      if (currentLines < maxLinesPerFile && hunk) {
        hunk.lines.push({ kind: "ctx", oldNo, newNo, text: content });
        currentLines += 1;
      } else if (currentLines >= maxLinesPerFile) {
        current.truncated = true;
        truncated = true;
      }
      oldNo += 1;
      newNo += 1;
    }
  }

  for (const file of files) {
    file.hunks = file.hunks.filter((h) => h.lines.length > 0);
  }

  return {
    files,
    fileCount: files.length + skippedFiles,
    totalAdditions,
    totalDeletions,
    truncated,
  };
}

function unquoteGitPath(raw) {
  const s = raw.trim();
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try {
      const inner = s.slice(1, -1);
      const bytes = [];
      for (let i = 0; i < inner.length; i += 1) {
        if (inner[i] === "\\" && i + 1 < inner.length) {
          const next = inner[i + 1];
          if (/[0-7]/.test(next)) {
            const oct = inner.slice(i + 1, i + 4).match(/^[0-7]{1,3}/)?.[0] || next;
            bytes.push(parseInt(oct, 8));
            i += oct.length;
            continue;
          }
          const esc = { n: 10, r: 13, t: 9, b: 8, f: 12, "\\": 92, '"': 34 }[next];
          bytes.push(esc ?? next.charCodeAt(0));
          i += 1;
          continue;
        }
        const encoded = Buffer.from(inner[i], "utf8");
        for (const b of encoded) bytes.push(b);
      }
      return Buffer.from(bytes).toString("utf8");
    } catch {
      return s.slice(1, -1);
    }
  }
  return s;
}

function stripPrefix(p, prefix) {
  return p.startsWith(prefix) ? p.slice(prefix.length) : p;
}

function splitGitPaths(rest) {
  const trimmed = rest.trim();
  if (trimmed.startsWith('"')) {
    const m = /^("(?:[^"\\]|\\.)*")\s+("(?:[^"\\]|\\.)*"|\S+)$/.exec(trimmed);
    if (m) {
      return {
        oldPath: stripPrefix(unquoteGitPath(m[1]), "a/"),
        newPath: stripPrefix(unquoteGitPath(m[2]), "b/"),
      };
    }
  }
  const bIdx = trimmed.indexOf(" b/");
  if (bIdx > 0) {
    return {
      oldPath: stripPrefix(unquoteGitPath(trimmed.slice(0, bIdx)), "a/"),
      newPath: unquoteGitPath(trimmed.slice(bIdx + 3)),
    };
  }
  const sp = trimmed.lastIndexOf(" ");
  if (sp > 0) {
    return {
      oldPath: stripPrefix(unquoteGitPath(trimmed.slice(0, sp)), "a/"),
      newPath: stripPrefix(unquoteGitPath(trimmed.slice(sp + 1)), "b/"),
    };
  }
  return { oldPath: trimmed, newPath: trimmed };
}

function parseHunkHeader(raw) {
  const m = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@(.*)$/.exec(raw);
  if (!m) return { oldStart: 1, oldCount: 0, newStart: 1, newCount: 0, context: "" };
  return {
    oldStart: Number.parseInt(m[1], 10) || 1,
    oldCount: m[2] !== undefined ? Number.parseInt(m[2], 10) : 1,
    newStart: Number.parseInt(m[3], 10) || 1,
    newCount: m[4] !== undefined ? Number.parseInt(m[4], 10) : 1,
    context: (m[5] || "").trim(),
  };
}

/**
 * Load structured diff, scope options, and workspace targets for a project or
 * specific agent run. Supports conditional ETag (`notModified: true`).
 */
export async function loadWorkspaceDiff(projectDir, { runId = "", scope = "", etag = null, env = process.env } = {}) {
  if (!projectDir || !fs.existsSync(projectDir)) {
    throw new Error("Project checkout is not available on the home machine");
  }
  const targetId = !runId || runId === CHECKOUT ? CHECKOUT : String(runId).trim();
  if (targetId !== CHECKOUT && !RUN_ID.test(targetId)) {
    throw new Error("Invalid agent run identifier");
  }

  const record = targetId !== CHECKOUT ? readRunRecord(projectDir, targetId) : null;
  if (targetId !== CHECKOUT && !record) {
    throw new Error("Agent run not found");
  }

  const targets = listDiffTargets(projectDir, targetId);
  const hasJj = fs.existsSync(path.join(projectDir, ".jj"));
  const hasGit = fs.existsSync(path.join(projectDir, ".git"));
  if (!hasJj && !hasGit) {
    throw new Error("Project folder is not a Jujutsu or Git repository");
  }

  const isolated = Boolean(
    record
      && record.mode !== "main"
      && (record.workspace?.path || record.workspace?.workspaceName || record.workspace?.jjChangeId || record.merge?.mergeChangeId || record.merge?.localCommit),
  );

  const inflightKey = `${projectDir}\0${targetId}\0${scope}`;
  let resolvedPromise = inflightDiffs.get(inflightKey);
  if (!resolvedPromise) {
    resolvedPromise = (async () => {
      if (isolated && hasJj) return diffIsolatedJjRun(projectDir, record, scope, env);
      if (hasJj) return diffMainJjCheckout(projectDir, scope, env);
      return diffPlainGitCheckout(projectDir, scope, env);
    })();
    inflightDiffs.set(inflightKey, resolvedPromise);
    const done = () => {
      if (inflightDiffs.get(inflightKey) === resolvedPromise) inflightDiffs.delete(inflightKey);
    };
    // Not finally(): its promise would reject too, with nobody to handle it, and
    // end the home process. The callers below get the error.
    resolvedPromise.then(done, done);
  }
  const resolved = await resolvedPromise;

  const digest = crypto
    .createHash("sha256")
    .update(JSON.stringify([
      targetId,
      resolved.scope,
      resolved.ref,
      resolved.scopes,
      resolved.merged,
      record?.status ?? null,
      targets.map((t) => [t.id, t.status, t.title]),
    ]))
    .update("\0")
    .update(resolved.raw)
    .digest("hex")
    .slice(0, 24);

  if (etag && etag === digest) {
    return { notModified: true, etag: digest };
  }

  const parsed = parseUnifiedDiff(resolved.raw);

  return {
    workspace: targetId,
    scope: resolved.scope,
    scopes: resolved.scopes,
    targets,
    vcs: resolved.vcs,
    ref: resolved.ref,
    merged: resolved.merged,
    status: record?.status ?? null,
    note: resolved.note || "",
    ...parsed,
    etag: digest,
  };
}

function readRunRecord(projectDir, runId) {
  try {
    const raw = fs.readFileSync(path.join(projectDir, ".rudder", "runs", runId, "run.json"), "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function cleanSubject(text) {
  const first = String(text || "")
    .split("\n")
    .map((line) => line.trim())
    .find(Boolean) || "";
  return first
    .replace(/^rudder(?:\[[^\]]+\])?:\s*/i, "")
    .replace(/\s+\[(?:running|done|review|merged|paused|failed|stopped)\]$/i, "")
    .trim()
    .slice(0, 100);
}

function listDiffTargets(projectDir, ensureId) {
  const out = [{ id: CHECKOUT, title: "Main checkout", status: "checkout" }];
  const runsDir = path.join(projectDir, ".rudder", "runs");
  let entries = [];
  try {
    entries = fs.readdirSync(runsDir, { withFileTypes: true });
  } catch {
    return out;
  }
  const rows = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !RUN_ID.test(entry.name)) continue;
    const record = readRunRecord(projectDir, entry.name);
    if (!record || record.parentRunId) continue;
    if (record.mode === "main" && entry.name !== ensureId) continue;
    const updatedAt = toMillis(record.updatedAt) ?? toMillis(record.createdAt) ?? 0;
    const title = cleanSubject(record.taskSummary || record.task || record.id) || record.id;
    rows.push({
      id: entry.name,
      status: record.status || "paused",
      title,
      updatedAt,
    });
  }
  rows.sort((a, b) => b.updatedAt - a.updatedAt);
  const capped = rows.slice(0, MAX_TARGETS);
  if (ensureId !== CHECKOUT && !capped.some((r) => r.id === ensureId)) {
    const hit = rows.find((r) => r.id === ensureId);
    if (hit) capped.push(hit);
  }
  for (const r of capped) {
    out.push({ id: r.id, title: r.title, status: r.status });
  }
  return out;
}

async function runJj(cwd, args, env, { ignoreWorkingCopy = false, recoverStale = true } = {}) {
  const jj = jjProgram(env);
  const fullArgs = ignoreWorkingCopy ? ["--ignore-working-copy", ...args] : args;
  try {
    const { stdout } = await execFileAsync(jj, fullArgs, { cwd, env, encoding: "utf8", timeout: 30_000, maxBuffer: MAX_BUFFER });
    return stdout;
  } catch (error) {
    const stderr = String(error?.stderr || error?.message || error);
    if (recoverStale && !ignoreWorkingCopy && stderr.includes("stale")) {
      // The newest edits are only on disk, so the workspace has to be updated to
      // show them. This keeps them; jj's own `workspace update-stale` does not.
      await runJj(cwd, ["rudder-update-stale"], env, { recoverStale: false });
      const { stdout } = await execFileAsync(jj, fullArgs, { cwd, env, encoding: "utf8", timeout: 30_000, maxBuffer: MAX_BUFFER });
      return stdout;
    }
    const detail = stderr.trim().split("\n")[0] || "jj command failed";
    throw new Error(detail);
  }
}

async function snapshotJjWorkspace(wsPath, env) {
  await runJj(wsPath, ["util", "snapshot"], env, { recoverStale: true });
}

const LOG_TEMPLATE = 'commit_id ++ "\\t" ++ change_id.short(8) ++ "\\t" ++ if(empty, "1", "0") ++ "\\t" ++ description.first_line() ++ "\\n"';

function parseJjLog(stdout) {
  return String(stdout || "")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [commitId = "", changeId = "", emptyFlag = "0", ...descParts] = line.split("\t");
      const rawDesc = descParts.join("\t").trim();
      return {
        commitId: commitId.trim(),
        changeId: changeId.trim(),
        empty: emptyFlag === "1",
        description: cleanSubject(rawDesc),
      };
    })
    .filter((row) => HEX_OR_CHANGE.test(row.commitId));
}

function escapeJjSymbol(name) {
  return `"${String(name).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

async function diffIsolatedJjRun(projectDir, record, requestedScope, env) {
  const wsPath = record.workspace?.path ? String(record.workspace.path) : "";
  const wsName = record.workspace?.workspaceName ? String(record.workspace.workspaceName) : "";
  const wsOnDisk = Boolean(wsPath && wsName && fs.existsSync(path.join(wsPath, ".jj")));

  if (wsOnDisk) {
    await snapshotJjWorkspace(wsPath, env);
    const wsHead = `${escapeJjSymbol(wsName)}@`;
    const branchRevset = `::${wsHead} ~ ::(trunk() | @)`;
    const logOut = await runJj(projectDir, ["log", "--no-graph", "--limit", "40", "-r", branchRevset, "-T", LOG_TEMPLATE], env, { ignoreWorkingCopy: true });
    const branchCommits = parseJjLog(logOut);
    const nonEmptyCommits = branchCommits.filter((c) => !c.empty);

    if (nonEmptyCommits.length === 0 && (record.status === "merged" || record.merge?.status === "merged")) {
      const mergedResult = await tryMergedRevisionDiff(projectDir, record, env);
      if (mergedResult) return mergedResult;
    }

    const scopes = [
      {
        id: "all",
        label: "All branch changes",
        detail: nonEmptyCommits.length > 1 ? `${nonEmptyCommits.length} revisions` : "vs main",
      },
      {
        id: "working",
        label: "Working copy",
        detail: "Current revision",
      },
      ...nonEmptyCommits.map((c) => ({
        id: `commit:${c.commitId}`,
        commitId: c.commitId,
        changeId: c.changeId,
        label: c.description || `Revision ${c.changeId}`,
        detail: c.changeId,
      })),
    ];

    const chosen = scopes.some((s) => s.id === requestedScope) ? requestedScope : "all";
    let raw = "";
    if (chosen === "all") {
      if (branchCommits.length > 0) {
        raw = await runJj(projectDir, ["diff", "--no-pager", "--git", "-r", branchRevset], env, { ignoreWorkingCopy: true });
      }
    } else if (chosen === "working") {
      raw = await runJj(projectDir, ["diff", "--no-pager", "--git", "-r", wsHead], env, { ignoreWorkingCopy: true });
    } else if (chosen.startsWith("commit:")) {
      const sha = chosen.slice("commit:".length);
      if (HEX_OR_CHANGE.test(sha)) {
        raw = await runJj(projectDir, ["diff", "--no-pager", "--git", "-r", `present(${sha})`], env, { ignoreWorkingCopy: true });
      }
    }

    return {
      vcs: "jj",
      ref: wsName,
      merged: record.status === "merged" || record.merge?.status === "merged",
      scope: chosen,
      scopes,
      raw,
      note: "",
    };
  }

  const mergedResult = await tryMergedRevisionDiff(projectDir, record, env);
  if (mergedResult) return mergedResult;

  return {
    vcs: "jj",
    merged: record.status === "merged" || record.merge?.status === "merged",
    scope: "all",
    scopes: [{ id: "all", label: "All branch changes", detail: "" }],
    raw: "",
    note: record.status === "merged"
      ? "This agent's work was merged and its temporary workspace was cleaned up."
      : "This agent's workspace is no longer on disk.",
  };
}

async function tryMergedRevisionDiff(projectDir, record, env) {
  const candidates = [
    record.merge?.localCommit,
    record.merge?.mergeChangeId,
    record.workspace?.jjChangeId,
  ].filter((v) => typeof v === "string" && HEX_OR_CHANGE.test(v.trim())).map((v) => v.trim());

  const hasGit = fs.existsSync(path.join(projectDir, ".git"));
  for (const rev of candidates) {
    try {
      const check = await runJj(projectDir, ["log", "--no-graph", "--limit", "1", "-r", `present(${rev})`, "-T", LOG_TEMPLATE], env, { ignoreWorkingCopy: true });
      const [found] = parseJjLog(check);
      if (!found) continue;
      // For colocated Git repos, `--first-parent` diffs against the first parent
      // so both rebased commits and 2-parent merge commits show the full landed diff.
      const raw = hasGit
        ? await runGit(projectDir, ["show", "--format=", "--no-color", "--no-ext-diff", "--patch", "--first-parent", found.commitId], env)
          .catch(() => runJj(projectDir, ["diff", "--no-pager", "--git", "-r", `present(${found.commitId})`], env, { ignoreWorkingCopy: true }))
        : await runJj(projectDir, ["diff", "--no-pager", "--git", "-r", `present(${found.commitId})`], env, { ignoreWorkingCopy: true });
      return {
        vcs: "jj",
        merged: true,
        scope: "merged",
        scopes: [{ id: "merged", label: "Merged revision", detail: found.changeId }],
        raw,
        note: "",
      };
    } catch {
      // Try next candidate
    }
  }
  return null;
}

async function diffMainJjCheckout(projectDir, requestedScope, env) {
  await snapshotJjWorkspace(projectDir, env).catch(() => {});
  const [recentOut, aheadOut] = await Promise.all([
    runJj(projectDir, ["log", "--no-graph", "--limit", "16", "-r", "@ | ancestors(@-, 15)", "-T", LOG_TEMPLATE], env, { ignoreWorkingCopy: true }),
    runJj(projectDir, ["log", "--no-graph", "--limit", "30", "-r", "(::@) ~ ::trunk() ~ empty()", "-T", LOG_TEMPLATE], env, { ignoreWorkingCopy: true }).catch(() => ""),
  ]);
  const recent = parseJjLog(recentOut);
  const wc = recent[0] || null;
  const ahead = parseJjLog(aheadOut);

  const scopes = [
    { id: "uncommitted", label: "Working copy", detail: "Uncommitted (@)" },
    ...(ahead.length > 0
      ? [{ id: "unpushed", label: "Ahead of main", detail: `${ahead.length} ${ahead.length === 1 ? "revision" : "revisions"}` }]
      : []),
    ...recent.slice(1).filter((c) => !c.empty).map((c) => ({
      id: `commit:${c.commitId}`,
      commitId: c.commitId,
      changeId: c.changeId,
      label: c.description || `Revision ${c.changeId}`,
      detail: c.changeId,
    })),
  ];

  const defaultScope = !requestedScope && wc?.empty && ahead.length > 0 ? "unpushed" : "uncommitted";
  const chosen = scopes.some((s) => s.id === requestedScope) ? requestedScope : defaultScope;

  let raw = "";
  if (chosen === "uncommitted") {
    raw = await runJj(projectDir, ["diff", "--no-pager", "--git", "-r", "@"], env, { ignoreWorkingCopy: true });
  } else if (chosen === "unpushed") {
    raw = await runJj(projectDir, ["diff", "--no-pager", "--git", "-r", "(::@) ~ ::trunk()"], env, { ignoreWorkingCopy: true });
  } else if (chosen.startsWith("commit:")) {
    const sha = chosen.slice("commit:".length);
    if (HEX_OR_CHANGE.test(sha)) {
      raw = await runJj(projectDir, ["diff", "--no-pager", "--git", "-r", `present(${sha})`], env, { ignoreWorkingCopy: true });
    }
  }

  return {
    vcs: "jj",
    ref: wc?.changeId,
    merged: false,
    scope: chosen,
    scopes,
    raw,
    note: "",
  };
}

async function runGit(cwd, args, env, { allowExit1 = false } = {}) {
  try {
    const { stdout } = await execFileAsync("git", args, { cwd, env, encoding: "utf8", timeout: 30_000, maxBuffer: MAX_BUFFER });
    return stdout;
  } catch (error) {
    if (allowExit1 && error?.code === 1 && typeof error.stdout === "string") {
      return error.stdout;
    }
    const detail = String(error?.stderr || error?.message || error).trim().split("\n")[0] || "git command failed";
    throw new Error(detail);
  }
}

async function diffPlainGitCheckout(projectDir, requestedScope, env) {
  const logOut = await runGit(projectDir, ["log", "-n", "15", "--format=%H\t%h\t%s"], env).catch(() => "");
  const commits = logOut
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [commitId = "", shortId = "", ...rest] = line.split("\t");
      return { commitId: commitId.trim(), shortId: shortId.trim(), subject: rest.join("\t").trim().slice(0, 100) };
    })
    .filter((c) => HEX_OR_CHANGE.test(c.commitId));

  const scopes = [
    { id: "uncommitted", label: "Working copy", detail: "Uncommitted" },
    ...commits.map((c) => ({
      id: `commit:${c.commitId}`,
      commitId: c.commitId,
      changeId: c.shortId,
      label: c.subject || `Commit ${c.shortId}`,
      detail: c.shortId,
    })),
  ];

  const chosen = scopes.some((s) => s.id === requestedScope) ? requestedScope : "uncommitted";
  let raw = "";
  if (chosen.startsWith("commit:")) {
    const sha = chosen.slice("commit:".length);
    if (HEX_OR_CHANGE.test(sha)) {
      raw = await runGit(projectDir, ["show", "--format=", "--no-color", "--no-ext-diff", "--patch", "--first-parent", sha], env);
    }
  } else {
    raw = await gitWorkingTreeDiff(projectDir, env);
  }

  return {
    vcs: "git",
    ref: commits.length
      ? (await runGit(projectDir, ["rev-parse", "--abbrev-ref", "HEAD"], env)).trim().replace(/^HEAD$/, `Detached ${commits[0].shortId}`)
      : (await runGit(projectDir, ["symbolic-ref", "--short", "HEAD"], env)).trim(),
    merged: false,
    scope: chosen,
    scopes,
    raw,
    note: "",
  };
}

async function gitWorkingTreeDiff(cwd, env) {
  let text = await runGit(cwd, ["diff", "HEAD", "--no-color", "--no-ext-diff", "--patch"], env)
    .catch(() => runGit(cwd, ["diff", "--no-color", "--no-ext-diff", "--patch"], env));

  const untrackedRaw = await runGit(cwd, ["ls-files", "--others", "--exclude-standard", "-z"], env).catch(() => "");
  const untracked = untrackedRaw.split("\0").filter(Boolean).slice(0, MAX_UNTRACKED_FILES);
  const chunks = new Array(untracked.length).fill("");
  let cursor = 0;
  const worker = async () => {
    while (cursor < untracked.length) {
      const idx = cursor++;
      const name = untracked[idx];
      const full = path.join(cwd, name);
      let stat;
      try {
        stat = fs.statSync(full);
      } catch {
        continue;
      }
      if (!stat.isFile()) continue;
      if (stat.size > MAX_UNTRACKED_BYTES) {
        chunks[idx] = `diff --git a/${name} b/${name}\nnew file mode 100644\nBinary files /dev/null and b/${name} differ\n`;
        continue;
      }
      const patch = await runGit(cwd, ["diff", "--no-color", "--no-ext-diff", "--no-index", "--", "/dev/null", name], env, { allowExit1: true }).catch(() => "");
      if (!patch.trim()) continue;
      let out = "";
      for (const line of patch.split("\n")) {
        if (line.startsWith("diff --git ")) {
          out += `diff --git a/${name} b/${name}\nnew file mode 100644\n`;
        } else if (line.startsWith("--- ")) {
          out += "--- /dev/null\n";
        } else if (line.startsWith("+++ ")) {
          out += `+++ b/${name}\n`;
        } else if (line) {
          out += `${line}\n`;
        }
      }
      chunks[idx] = out;
    }
  };
  await Promise.all(Array.from({ length: Math.min(UNTRACKED_CONCURRENCY, untracked.length) }, worker));
  return text + chunks.join("");
}
