import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { loadInstructionFiles } from "../dist/brain.js";
import {
  INSTRUCTION_FILE_LIMIT_BYTES,
  lintContextFiles,
  MAX_IDLE_PLAN_BLOCK_BYTES,
  mergeGeneratedRudderMd,
  RUDDER_MD_LIMIT_BYTES,
  rudderMdLockPath,
  withRudderMdLock,
} from "../dist/rudder-md.js";

const START = "<!-- RUDDER_GENERATED_START -->";
const END = "<!-- RUDDER_GENERATED_END -->";

function countOccurrences(haystack, needle) {
  return haystack.split(needle).length - 1;
}

// ---------------------------------------------------------------------------
// mergeGeneratedRudderMd: marker hygiene under corruption.
// ---------------------------------------------------------------------------

test("mergeGeneratedRudderMd: stray END inside the block region still yields one clean block", () => {
  const existing = [
    START,
    "old generated",
    END, // stray: the real block continues below
    "stale generated tail",
    END,
    "",
    "## Orchestrator notes",
    "- keep",
  ].join("\n");
  const merged = mergeGeneratedRudderMd(existing, "new generated\n");
  assert.equal(countOccurrences(merged, START), 1, "exactly one START marker");
  assert.equal(countOccurrences(merged, END), 1, "exactly one END marker");
  assert.match(merged, /new generated/);
  assert.doesNotMatch(merged, /old generated/);
  assert.match(merged, /## Orchestrator notes\n- keep/, "orchestrator content survives");
  // The rebuilt file must round-trip cleanly from here on.
  assert.equal(mergeGeneratedRudderMd(merged, "new generated\n"), merged);
});

test("mergeGeneratedRudderMd: duplicated generated blocks collapse to one", () => {
  const existing = [
    START,
    "old one",
    END,
    "",
    "## Notes between",
    "- keep middle",
    "",
    START,
    "old two",
    END,
    "",
    "## Notes after",
    "- keep tail",
  ].join("\n");
  const merged = mergeGeneratedRudderMd(existing, "new generated\n");
  assert.equal(countOccurrences(merged, START), 1, "exactly one START marker");
  assert.equal(countOccurrences(merged, END), 1, "exactly one END marker");
  assert.match(merged, /new generated/);
  assert.doesNotMatch(merged, /old one/);
  assert.doesNotMatch(merged, /old two/);
  assert.match(merged, /## Notes between\n- keep middle/);
  assert.match(merged, /## Notes after\n- keep tail/);
});

test("mergeGeneratedRudderMd: orphaned lone START is replaced, content preserved", () => {
  const existing = ["intro prose", "", START, "", "## Notes", "- keep"].join("\n");
  const merged = mergeGeneratedRudderMd(existing, "new generated\n");
  assert.equal(countOccurrences(merged, START), 1);
  assert.equal(countOccurrences(merged, END), 1);
  assert.match(merged, /^intro prose/);
  assert.match(merged, /## Notes\n- keep/);
});

test("mergeGeneratedRudderMd: single-block round-trip stays byte-identical", () => {
  const existing = [
    "preamble",
    "",
    START,
    "old generated",
    END,
    "",
    "## Orchestrator notes",
    "- keep",
  ].join("\n");
  const once = mergeGeneratedRudderMd(existing, "fresh\n");
  const twice = mergeGeneratedRudderMd(once, "fresh\n");
  assert.equal(twice, once);
});

test("mergeGeneratedRudderMd: strips oversized zombie RUDDER_PLAN_TASKS blocks by default", () => {
  const hugePlan = [
    "RUDDER_PLAN_TASKS_START",
    JSON.stringify({ tasks: [{ id: "n0", prompt: "x".repeat(MAX_IDLE_PLAN_BLOCK_BYTES + 500) }] }),
    "RUDDER_PLAN_TASKS_END",
  ].join("\n");
  const existing = [
    START,
    "old generated",
    END,
    "",
    "## Orchestrator-authored plan",
    "",
    hugePlan,
    "",
    "## Orchestrator notes",
    "- keep",
  ].join("\n");

  const merged = mergeGeneratedRudderMd(existing, "fresh\n");
  assert.doesNotMatch(merged, /RUDDER_PLAN_TASKS_START/);
  assert.doesNotMatch(merged, /## Orchestrator-authored plan/);
  assert.match(merged, /## Orchestrator notes\n- keep/);
  assert.equal(mergeGeneratedRudderMd(merged, "fresh\n"), merged);

  // Without generated markers, oversized plan blocks are also dropped by default.
  const noMarkers = `# Notes\n\n${hugePlan}\n`;
  const mergedNoMarkers = mergeGeneratedRudderMd(noMarkers, "fresh\n");
  assert.doesNotMatch(mergedNoMarkers, /RUDDER_PLAN_TASKS_START/);
});

test("mergeGeneratedRudderMd: honors hasActivePlan for retaining or clearing plan blocks", () => {
  const smallPlan = [
    "RUDDER_PLAN_TASKS_START",
    JSON.stringify({ tasks: [{ id: "n0", title: "small" }] }),
    "RUDDER_PLAN_TASKS_END",
  ].join("\n");
  const hugePlan = [
    "RUDDER_PLAN_TASKS_START",
    JSON.stringify({ tasks: [{ id: "n0", prompt: "y".repeat(MAX_IDLE_PLAN_BLOCK_BYTES + 500) }] }),
    "RUDDER_PLAN_TASKS_END",
  ].join("\n");

  const withSmall = [START, "old", END, "", "## Orchestrator-authored plan", "", smallPlan].join("\n");
  const cleared = mergeGeneratedRudderMd(withSmall, "fresh\n", { hasActivePlan: false });
  assert.doesNotMatch(cleared, /RUDDER_PLAN_TASKS_START/);
  assert.doesNotMatch(cleared, /## Orchestrator-authored plan/);

  const clearedNoMarkers = mergeGeneratedRudderMd(smallPlan, "fresh\n", { hasActivePlan: false });
  assert.doesNotMatch(clearedNoMarkers, /RUDDER_PLAN_TASKS_START/);

  const withHuge = [START, "old", END, "", "## Orchestrator-authored plan", "", hugePlan].join("\n");
  const kept = mergeGeneratedRudderMd(withHuge, "fresh\n", { hasActivePlan: true });
  assert.match(kept, /RUDDER_PLAN_TASKS_START/);
  assert.match(kept, /## Orchestrator-authored plan/);

  const keptNoMarkers = mergeGeneratedRudderMd(hugePlan, "fresh\n", { hasActivePlan: true });
  assert.match(keptNoMarkers, /RUDDER_PLAN_TASKS_START/);

  assert.throws(() => mergeGeneratedRudderMd("", "fresh\n", { maxPlanBlockBytes: -1 }));
});

test("lintContextFiles: flags RUDDER.md > 4096 bytes and AGENTS.md / CLAUDE.md > 16384 bytes", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "rudder-lint-ctx-"));
  try {
    assert.deepEqual(await lintContextFiles(dir), { warnings: [] });

    await writeFile(path.join(dir, "RUDDER.md"), "a".repeat(RUDDER_MD_LIMIT_BYTES), "utf8");
    await writeFile(path.join(dir, "AGENTS.md"), "b".repeat(INSTRUCTION_FILE_LIMIT_BYTES), "utf8");
    await writeFile(path.join(dir, "CLAUDE.md"), "c".repeat(INSTRUCTION_FILE_LIMIT_BYTES), "utf8");
    assert.deepEqual(await lintContextFiles(dir), { warnings: [] });

    await writeFile(path.join(dir, "RUDDER.md"), "a".repeat(RUDDER_MD_LIMIT_BYTES + 1), "utf8");
    await writeFile(path.join(dir, "AGENTS.md"), "b".repeat(INSTRUCTION_FILE_LIMIT_BYTES + 10), "utf8");
    await writeFile(path.join(dir, "CLAUDE.md"), "c".repeat(INSTRUCTION_FILE_LIMIT_BYTES + 20), "utf8");
    const result = await lintContextFiles(dir);
    assert.equal(result.warnings.length, 3);
    assert.deepEqual(
      result.warnings.map(({ file, bytes, limitBytes }) => ({ file, bytes, limitBytes })),
      [
        { file: "RUDDER.md", bytes: RUDDER_MD_LIMIT_BYTES + 1, limitBytes: RUDDER_MD_LIMIT_BYTES },
        { file: "AGENTS.md", bytes: INSTRUCTION_FILE_LIMIT_BYTES + 10, limitBytes: INSTRUCTION_FILE_LIMIT_BYTES },
        { file: "CLAUDE.md", bytes: INSTRUCTION_FILE_LIMIT_BYTES + 20, limitBytes: INSTRUCTION_FILE_LIMIT_BYTES },
      ],
    );
    for (const warning of result.warnings) {
      assert.ok(warning.message.includes(warning.file));
      assert.ok(!warning.message.includes("\u2014"));
    }

    await assert.rejects(() => lintContextFiles(""));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// withRudderMdLock: cross-process advisory lock (mkdir-based).
// ---------------------------------------------------------------------------

test("withRudderMdLock serializes concurrent critical sections and releases the lock", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "rudder-mdlock-"));
  try {
    const events = [];
    const critical = (label) =>
      withRudderMdLock(dir, async () => {
        events.push(`${label}:start`);
        await new Promise((resolve) => setTimeout(resolve, 40));
        events.push(`${label}:end`);
        return label;
      });
    const results = await Promise.all([critical("a"), critical("b")]);
    assert.deepEqual(results.slice().sort(), ["a", "b"], "both callers get their return value");
    assert.equal(events.length, 4);
    // No interleaving: each start is immediately followed by its own end.
    assert.equal(events[0].split(":")[0], events[1].split(":")[0]);
    assert.equal(events[2].split(":")[0], events[3].split(":")[0]);
    // Released in finally: the lock dir is gone afterwards.
    await assert.rejects(stat(rudderMdLockPath(dir)));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("withRudderMdLock takes over a stale lock and still releases it", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "rudder-mdlock-"));
  try {
    const lockDir = rudderMdLockPath(dir);
    await mkdir(lockDir, { recursive: true });
    const old = new Date(Date.now() - 60_000);
    await utimes(lockDir, old, old);
    const started = Date.now();
    const result = await withRudderMdLock(dir, async () => "ran");
    assert.equal(result, "ran");
    assert.ok(Date.now() - started < 1_500, "stale lock is taken over, not waited out");
    await assert.rejects(stat(lockDir));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("withRudderMdLock proceeds (best-effort) when a fresh lock is never released", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "rudder-mdlock-"));
  try {
    const lockDir = rudderMdLockPath(dir);
    await mkdir(lockDir, { recursive: true });
    const result = await withRudderMdLock(dir, async () => "ran anyway");
    assert.equal(result, "ran anyway");
    // Not ours: a lock we failed to acquire must not be deleted on exit.
    const info = await stat(lockDir);
    assert.ok(info.isDirectory());
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// loadInstructionFiles: visible truncation marker.
// ---------------------------------------------------------------------------

test("workers get context references without duplicating file bodies; API planning has a visible budget", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "rudder-instr-"));
  try {
    await writeFile(path.join(dir, "AGENTS.md"), "x".repeat(12_500), "utf8");
    await writeFile(path.join(dir, "README.md"), "short readme\n", "utf8");
    await writeFile(path.join(dir, "CLAUDE.md"), "c".repeat(12_000), "utf8");
    const files = await loadInstructionFiles(dir, dir);
    const agents = files.find((file) => file.path === "AGENTS.md");
    assert.ok(agents, "AGENTS.md remains discoverable");
    assert.match(agents.content, /read on demand.*12500 bytes/);
    assert.ok(!agents.content.includes("x".repeat(100)), "workers do not reload auto-loaded rules into every prompt");
    const readme = files.find((file) => file.path === "README.md");
    assert.match(readme.content, /Usage reference/);
    const planner = await loadInstructionFiles(dir, dir, { mode: "planning" });
    assert.ok(planner.reduce((bytes, file) => bytes + file.content.length, 0) < 8_300, "one total planning budget instead of a full budget per context file");
    assert.match(planner.find((file) => file.path === "AGENTS.md").content, /truncated; 12500 chars/);
    assert.match(planner.find((file) => file.path === "CLAUDE.md").content, /truncated; 12000 chars/);
    assert.ok(!planner.find((file) => file.path === "README.md").content.includes("short readme"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
