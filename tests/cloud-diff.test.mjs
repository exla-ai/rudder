// Tests for the Changes / Diff Viewer backend engine (cloud/worker/diff.mjs)
// and pure UI model helpers (cloud/app/diff-model.js).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadWorkspaceDiff, parseUnifiedDiff } from "../cloud/worker/diff.mjs";
import { rudderJjPath } from "../cloud/worker/jj-bin.mjs";
import { computeIntralineRanges, formatReviewPrompt, pairSplitLines } from "../cloud/app/diff-model.js";

test("parseUnifiedDiff handles modified, added, deleted, renamed, binary, and per-file caps", () => {
  const raw = [
    "diff --git a/src/old.ts b/src/new.ts",
    "similarity index 88%",
    "rename from src/old.ts",
    "rename to src/new.ts",
    "@@ -10,3 +10,4 @@ function greet() {",
    " const x = 1;",
    "-return x;",
    "+const y = x + 1;",
    "+return y;",
    " }",
    "diff --git a/assets/logo.png b/assets/logo.png",
    "new file mode 100644",
    "Binary files /dev/null and b/assets/logo.png differ",
    "diff --git a/big.lock b/big.lock",
    "@@ -1,2 +1,6 @@",
    "-a",
    "+b1",
    "+b2",
    "+b3",
    "+b4",
    "+b5",
    "diff --git a/after.ts b/after.ts",
    "deleted file mode 100644",
    "--- a/after.ts",
    "+++ /dev/null",
    "@@ -1,2 +0,0 @@",
    "-gone();",
    "-done();",
  ].join("\n");

  const parsed = parseUnifiedDiff(raw, { maxLinesPerFile: 3 });
  assert.equal(parsed.fileCount, 4);
  assert.equal(parsed.totalAdditions, 7);
  assert.equal(parsed.totalDeletions, 4);
  assert.equal(parsed.truncated, true);

  const [renamed, binary, big, after] = parsed.files;
  assert.equal(renamed.kind, "renamed");
  assert.equal(renamed.oldPath, "src/old.ts");
  assert.equal(renamed.path, "src/new.ts");
  assert.equal(renamed.hunks[0].context, "function greet() {");

  assert.equal(binary.kind, "added");
  assert.equal(binary.binary, true);

  assert.equal(big.truncated, true);
  assert.equal(big.additions, 5);
  assert.equal(big.deletions, 1);
  assert.equal(big.hunks[0].lines.length, 3);

  // Subsequent files after a truncated lockfile still parse in full
  assert.equal(after.path, "after.ts");
  assert.equal(after.kind, "deleted");
  assert.equal(after.deletions, 2);
  assert.equal(after.hunks[0].lines.length, 2);
});

test("computeIntralineRanges, pairSplitLines, and formatReviewPrompt produce clean review structures", () => {
  const { oldRanges, newRanges } = computeIntralineRanges(
    "const ready = await waitForSocket(socketPath);",
    "const ready = await waitForSocket(socketPath, { timeoutMs });",
  );
  assert.deepEqual(oldRanges, []);
  assert.deepEqual(newRanges, [[44, 59]]);

  const paired = pairSplitLines([
    { kind: "ctx", oldNo: 1, newNo: 1, text: "a" },
    { kind: "del", oldNo: 2, newNo: null, text: "b1" },
    { kind: "del", oldNo: 3, newNo: null, text: "b2" },
    { kind: "add", oldNo: null, newNo: 2, text: "c1" },
  ]);
  assert.equal(paired.length, 3);
  assert.equal(paired[0].left, paired[0].right);
  assert.equal(paired[1].left.text, "b1");
  assert.equal(paired[1].right.text, "c1");
  assert.equal(paired[2].left.text, "b2");
  assert.equal(paired[2].right, null);

  const prompt = formatReviewPrompt([
    {
      path: "src/server.ts",
      side: "new",
      startLine: 18,
      endLine: 20,
      snippet: "+const port = Number(env.PORT);",
      body: "Validate NaN before binding.",
    },
  ]);
  assert.match(prompt, /1\. \*\*`src\/server\.ts` \(lines 18-20\)\*\*/);
  assert.match(prompt, /\+const port = Number\(env\.PORT\);/);
  assert.match(prompt, /Validate NaN before binding\./);
});

test("a failed agent diff rejects for its caller and leaves no unhandled rejection to end the home", async (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-diff-fail-"));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const workspace = path.join(repo, "ws");
  const run = path.join(repo, ".rudder", "runs", "agent1");
  for (const dir of [path.join(repo, ".jj"), path.join(workspace, ".jj"), run]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(run, "run.json"), JSON.stringify({ id: "agent1", status: "running", workspace: { path: workspace, workspaceName: "agent1" } }));
  const jj = path.join(repo, "failing-jj");
  fs.writeFileSync(jj, "#!/bin/sh\necho 'no space left' >&2\nexit 1\n", { mode: 0o755 });
  const unhandled = [];
  const seen = (error) => unhandled.push(error);
  process.on("unhandledRejection", seen);
  t.after(() => process.off("unhandledRejection", seen));
  await assert.rejects(loadWorkspaceDiff(repo, { runId: "agent1", env: { ...process.env, RUDDER_JJ_BIN: jj } }), /no space left/);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(unhandled, []);
});

test("loadWorkspaceDiff reads isolated jj workspaces, scopes, ETag 304s, and merged runs", { skip: !rudderJjPath() ? "rudder-jj is not built" : false }, async (t) => {
  const rudderJj = rudderJjPath();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-diff-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
    JJ_USER: "Test",
    JJ_EMAIL: "test@example.com",
    JJ_CONFIG: path.join(root, "empty-jj.toml"),
  };
  const sh = (cwd, cmd, args) => execFileSync(cmd, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] }).toString();

  const origin = path.join(root, "origin.git");
  sh(root, "git", ["init", "-q", "--bare", "-b", "main", origin]);
  const repo = path.join(root, "repo");
  sh(root, "git", ["clone", "-q", origin, repo]);
  fs.writeFileSync(path.join(repo, "hello.ts"), "export const v = 1;\n");
  sh(repo, "git", ["add", "."]);
  sh(repo, "git", ["commit", "-qm", "initial"]);
  sh(repo, "git", ["push", "-q", "origin", "HEAD:main"]);
  fs.appendFileSync(path.join(repo, ".git", "info", "exclude"), "\n.rudder/\n");
  const branch = await loadWorkspaceDiff(repo, { env });
  assert.equal(branch.ref, "main");
  sh(repo, "git", ["switch", "-qc", "editor"]);
  const switched = await loadWorkspaceDiff(repo, { env, etag: branch.etag });
  assert.equal(switched.ref, "editor");
  sh(repo, "git", ["switch", "-q", "main"]);
  sh(repo, rudderJj, ["git", "init", "--colocate"]);

  const wsDir = path.join(root, "ws-agent");
  sh(repo, rudderJj, ["workspace", "add", "--name", "rudder-agent1", wsDir, "-r", "main"]);
  fs.writeFileSync(path.join(wsDir, "hello.ts"), "export const v = 2;\n");
  sh(wsDir, rudderJj, ["commit", "-m", "rudder: bump v"]);
  // Unsnapshotted second edit in working copy
  fs.writeFileSync(path.join(wsDir, "extra.ts"), "export const extra = true;\n");

  const runDir = path.join(repo, ".rudder", "runs", "agent1");
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, "run.json"), JSON.stringify({
    id: "agent1",
    status: "done",
    task: "Update values",
    taskSummary: "Update values",
    workspace: { enabled: true, path: wsDir, workspaceName: "rudder-agent1" },
  }));

  const allDiff = await loadWorkspaceDiff(repo, { runId: "agent1", env });
  assert.equal(allDiff.workspace, "agent1");
  assert.equal(allDiff.ref, "rudder-agent1");
  assert.equal(allDiff.scope, "all");
  assert.equal(allDiff.fileCount, 2);
  assert.deepEqual(allDiff.files.map((f) => f.path).sort(), ["extra.ts", "hello.ts"]);
  assert.ok(allDiff.scopes.some((s) => s.id === "working"));
  assert.ok(allDiff.scopes.some((s) => s.id.startsWith("commit:")));

  // Conditional ETag check returns notModified
  const unchanged = await loadWorkspaceDiff(repo, { runId: "agent1", etag: allDiff.etag, env });
  assert.deepEqual(unchanged, { notModified: true, etag: allDiff.etag });

  // Working-copy scope shows only unsnapshotted current revision (extra.ts)
  const wcDiff = await loadWorkspaceDiff(repo, { runId: "agent1", scope: "working", env });
  assert.deepEqual(wcDiff.files.map((f) => f.path), ["extra.ts"]);

  // Specific earlier commit scope shows hello.ts
  const commitScopes = allDiff.scopes.filter((s) => s.id.startsWith("commit:"));
  assert.equal(commitScopes.length, 2);
  const earlierCommitDiff = await loadWorkspaceDiff(repo, { runId: "agent1", scope: commitScopes[1].id, env });
  assert.deepEqual(earlierCommitDiff.files.map((f) => f.path), ["hello.ts"]);

  // Merged run (including a 2-parent merge commit) whose workspace folder was removed still serves the full landed diff
  const headSha = commitScopes[0].commitId;
  sh(repo, rudderJj, ["new", "main", headSha, "-m", "Merge agent1"]);
  const mergeSha = sh(repo, rudderJj, ["log", "--no-graph", "-r", "@", "-T", "commit_id"]).trim();
  sh(repo, rudderJj, ["git", "export"]);
  sh(repo, rudderJj, ["workspace", "forget", "rudder-agent1"]);
  fs.rmSync(wsDir, { recursive: true, force: true });
  fs.writeFileSync(path.join(runDir, "run.json"), JSON.stringify({
    id: "agent1",
    status: "merged",
    task: "Update values",
    workspace: { enabled: true, path: wsDir, workspaceName: "rudder-agent1" },
    merge: { status: "merged", localCommit: mergeSha },
  }));
  const mergedDiff = await loadWorkspaceDiff(repo, { runId: "agent1", env });
  assert.equal(mergedDiff.merged, true);
  assert.equal(mergedDiff.scope, "merged");
  assert.deepEqual(mergedDiff.files.map((f) => f.path).sort(), ["extra.ts", "hello.ts"]);
});
