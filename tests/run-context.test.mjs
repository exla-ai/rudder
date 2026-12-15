import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { writeAgentContext } from "../dist/run-manager.js";
import { createRunRecord, loadRunRecord, saveRunRecord } from "../dist/state.js";

test("writeAgentContext separates active, ready, completed, and merge-ready runs", async (t) => {
  const repo = await fsp.mkdtemp(path.join(os.tmpdir(), "rudder-run-context-"));
  t.after(async () => {
    await fsp.rm(repo, { recursive: true, force: true });
  });

  async function makeRun(id, status, { backend = "codex", isolated = true } = {}) {
    const workspace = isolated ? path.join(repo, `${id}-workspace`) : repo;
    await fsp.mkdir(workspace, { recursive: true });
    const run = await createRunRecord({
      id,
      repoRoot: repo,
      task: `${id} task`,
      backend,
      targetBranch: "base",
      baseCommit: "base",
      useWorkspace: isolated,
      workspacePath: workspace,
      workspaceName: isolated ? `rudder-${id}` : undefined,
      workspaceChangeId: isolated ? `${id}-change` : undefined,
    });
    run.status = status;
    run.taskSummaryLlm = true;
    if (status === "steering") {
      run.autoSteer = { count: 0, max: 2, waitingSince: "2026-06-26T00:00:00.000Z" };
    }
    await saveRunRecord(run);
    return run;
  }

  await makeRun("created-run", "created", { backend: "claude" });
  await makeRun("running-run", "running");
  await makeRun("waiting-run", "steering");
  const changed = await makeRun("ready-workspace", "completed");
  changed.workspace.hasChanges = true;
  changed.lifecyclePhase = "review";
  await saveRunRecord(changed);
  const chat = await makeRun("draft-reply", "completed");
  chat.workspace.hasChanges = false;
  chat.lifecyclePhase = "completed";
  await saveRunRecord(chat);
  await makeRun("ready-current", "completed", { isolated: false });
  await makeRun("merged-run", "merged", { backend: "claude" });

  await writeAgentContext(repo);

  const text = await fsp.readFile(path.join(repo, "RUDDER.md"), "utf8");
  assert.match(
    text,
    /- totals: total=7 running=1 waiting=1 done=3 merged=1 failed=0 stopped=0 pending-starts=1/,
  );
  assert.match(
    text,
    /- active-now: running=1 waiting=1 review-ready=1 merge-ready=0 pending-starts=1/,
  );
  assert.match(text, /- backends: claude=2 codex=5 acpx=0/);

  const active = text.split("## Active local Rudder agents")[1].split("## Ready local Rudder agents")[0];
  assert.match(active, /created-run/);
  assert.match(active, /running-run/);
  assert.match(active, /waiting-run/);
  assert.doesNotMatch(active, /ready-workspace/);
  assert.doesNotMatch(active, /merged-run/);

  const ready = text.split("## Ready local Rudder agents")[1].split("## Completed local Rudder agents")[0];
  assert.match(ready, /ready-workspace/);
  assert.doesNotMatch(ready, /ready-current|draft-reply/);
  assert.doesNotMatch(ready, /merged-run/);

  const completed = text.split("## Completed local Rudder agents")[1];
  assert.match(completed, /merged-run/);
  assert.match(completed, /draft-reply/);
  assert.match(completed, /ready-current/);

  const workspaceCopy = await fsp.readFile(path.join(repo, "ready-workspace-workspace", "RUDDER.md"), "utf8");
  assert.equal(workspaceCopy, text);
});

test("legacy startedAt ownership cannot overwrite a newly redirected attempt", async (t) => {
  const repo = await fsp.mkdtemp(path.join(os.tmpdir(), "rudder-run-ownership-"));
  t.after(() => fsp.rm(repo, { recursive: true, force: true }));
  const run = await createRunRecord({
    id: "legacy-run",
    repoRoot: repo,
    task: "legacy task",
    backend: "claude",
    targetBranch: "base",
    baseCommit: "base",
    useWorkspace: false,
    workspacePath: repo,
  });
  const legacyStartedAt = "2026-01-01T00:00:00.000Z";
  run.status = "running";
  run.process = { startedAt: legacyStartedAt };
  await saveRunRecord(run);

  const redirected = await loadRunRecord(repo, run.id);
  redirected.status = "running";
  redirected.process = { attemptId: "new-attempt", startedAt: "2026-01-01T00:00:01.000Z" };
  await saveRunRecord(redirected);

  run.status = "failed";
  const saved = await saveRunRecord(run, { expectedStartedAt: legacyStartedAt });
  assert.equal(saved, false);
  const final = await loadRunRecord(repo, run.id);
  assert.equal(final.process.attemptId, "new-attempt");
  assert.equal(final.status, "running");
});
