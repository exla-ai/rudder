// Unit tests for the Changes panel's Chapter Walkthrough Guide model
// (cloud/app/diff-guide.js).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  ARCHITECTURE_LAYERS,
  buildDiffGuide,
  classifyFileLayer,
  detectFileNotes,
  extractChangedSymbols,
} from "../cloud/app/diff-guide.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function makeFile(filePath, {
  kind = "modified",
  binary = false,
  additions = 4,
  deletions = 1,
  hunks = [],
} = {}) {
  return {
    path: filePath,
    oldPath: null,
    kind,
    binary,
    additions,
    deletions,
    hunks,
  };
}

test("buildDiffGuide handles empty input cleanly", () => {
  assert.deepEqual(buildDiffGuide([]), {
    chapters: [],
    layers: [],
    totalFiles: 0,
    totalAdditions: 0,
    totalDeletions: 0,
  });
  assert.deepEqual(buildDiffGuide(null).chapters, []);
});

test("classifyFileLayer and buildDiffGuide order chapters across all 6 architectural layers", () => {
  assert.equal(ARCHITECTURE_LAYERS.length, 6);

  // Scrambled input order: docs, tests, app, backend, engine, schema
  const files = [
    makeFile("docs/engineering-reference.md", {
      additions: 12,
      deletions: 2,
      hunks: [{ oldStart: 1, oldCount: 2, newStart: 1, newCount: 12, context: "## Diff Guide", lines: [] }],
    }),
    makeFile("tests/cloud-diff.test.mjs", {
      kind: "added",
      additions: 40,
      deletions: 0,
      hunks: [{
        oldStart: 0,
        oldCount: 0,
        newStart: 1,
        newCount: 40,
        context: "",
        lines: [{ kind: "add", oldNo: null, newNo: 8, text: 'test("orders chapters cleanly", () => {' }],
      }],
    }),
    makeFile("cloud/app/diff-panel.js", {
      additions: 55,
      deletions: 10,
      hunks: [{
        oldStart: 520,
        oldCount: 10,
        newStart: 520,
        newCount: 55,
        context: "export async function openDiffPanel(target) {",
        lines: [{ kind: "add", oldNo: null, newNo: 525, text: "export async function openDiffGuide(target) {" }],
      }],
    }),
    makeFile("cloud/src/server.ts", {
      additions: 18,
      deletions: 4,
      hunks: [{
        oldStart: 80,
        oldCount: 6,
        newStart: 80,
        newCount: 20,
        context: "async function handleDiffRequest(req: IncomingMessage) {",
        lines: [{ kind: "add", oldNo: null, newNo: 84, text: "  const etag = computeTag(payload);" }],
      }],
    }),
    makeFile("engine/src/cas.rs", {
      additions: 24,
      deletions: 3,
      hunks: [{
        oldStart: 42,
        oldCount: 5,
        newStart: 42,
        newCount: 26,
        context: "pub fn verify_blob_digest(buf: &[u8]) -> Result<Digest> {",
        lines: [{ kind: "add", oldNo: null, newNo: 46, text: "    ensure_pinned(buf)?;" }],
      }],
    }),
    makeFile("migrations/0012_guide_prefs.sql", {
      kind: "added",
      additions: 9,
      deletions: 0,
      hunks: [{
        oldStart: 0,
        oldCount: 0,
        newStart: 1,
        newCount: 9,
        context: "",
        lines: [{ kind: "add", oldNo: null, newNo: 1, text: "CREATE TABLE review_guides (id TEXT PRIMARY KEY);" }],
      }],
    }),
  ];

  assert.equal(classifyFileLayer("tests/fixtures/sample.json").key, "tests");

  const guide = buildDiffGuide(files);
  assert.equal(guide.totalFiles, 6);
  assert.equal(guide.totalAdditions, 158);
  assert.equal(guide.totalDeletions, 19);

  assert.deepEqual(
    guide.chapters.map((c) => c.title),
    [
      "Schema & Configuration",
      "Engine & Native Core",
      "Backend & Worker",
      "App & Interface",
      "Tests & Verification",
      "Documentation",
    ],
  );
  assert.deepEqual(guide.chapters.map((c) => c.index), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(guide.chapters.map((c) => c.id), [
    "chapter-1",
    "chapter-2",
    "chapter-3",
    "chapter-4",
    "chapter-5",
    "chapter-6",
  ]);

  // Connected Architecture Flow Map matches touched layers with accurate counts and deltas
  assert.equal(guide.layers.length, 6);
  assert.deepEqual(
    guide.layers.map((l) => ({ key: l.key, fileCount: l.fileCount, chapterId: l.chapterId })),
    [
      { key: "schema", fileCount: 1, chapterId: "chapter-1" },
      { key: "engine", fileCount: 1, chapterId: "chapter-2" },
      { key: "backend", fileCount: 1, chapterId: "chapter-3" },
      { key: "app", fileCount: 1, chapterId: "chapter-4" },
      { key: "tests", fileCount: 1, chapterId: "chapter-5" },
      { key: "docs", fileCount: 1, chapterId: "chapter-6" },
    ],
  );

  // Extracted symbol names appear in chapter summaries without em dashes
  const appChapter = guide.chapters[3];
  assert.ok(appChapter.symbols.includes("openDiffPanel"));
  assert.ok(appChapter.symbols.includes("openDiffGuide"));
  assert.match(appChapter.summary, /openDiffPanel/);
  for (const ch of guide.chapters) {
    assert.ok(!ch.summary.includes("\u2014"), `Unexpected em dash in summary: ${ch.summary}`);
    assert.ok(!ch.title.includes("\u2014"), `Unexpected em dash in title: ${ch.title}`);
  }
});

test("buildDiffGuide sub-groups single-layer diffs with >= 4 files into 2-4 crisp chapters", () => {
  // Case A: multiple directory prefixes inside Backend & Worker
  const multiDir = [
    makeFile("cloud/src/server.ts"),
    makeFile("cloud/src/builders.ts"),
    makeFile("cloud/worker/diff.mjs"),
    makeFile("src/run-manager.ts"),
    makeFile("scripts/release.mjs"),
  ];
  const guideA = buildDiffGuide(multiDir);
  assert.ok(guideA.chapters.length >= 2 && guideA.chapters.length <= 4);
  assert.equal(guideA.layers.length, 1);
  assert.equal(guideA.layers[0].key, "backend");
  assert.equal(guideA.layers[0].fileCount, 5);
  assert.equal(guideA.chapters.reduce((n, c) => n + c.files.length, 0), 5);

  // Case B: single directory (all in cloud/app/) still splits into 2-4 crisp chapters
  const singleDir = [
    makeFile("cloud/app/diff-guide.js", { kind: "added" }),
    makeFile("cloud/app/diff-panel.js"),
    makeFile("cloud/app/diff-panel.css"),
    makeFile("cloud/app/styles.css"),
  ];
  const guideB = buildDiffGuide(singleDir);
  assert.ok(guideB.chapters.length >= 2 && guideB.chapters.length <= 4);
  assert.equal(guideB.layers.length, 1);
  assert.equal(guideB.layers[0].key, "app");
  assert.equal(guideB.chapters.reduce((n, c) => n + c.files.length, 0), 4);
});

test("extractChangedSymbols pulls JS, Rust, SQL, and CSS identifiers cleanly", () => {
  const file = makeFile("native/src/engine_host.rs", {
    hunks: [
      {
        oldStart: 10,
        oldCount: 4,
        newStart: 10,
        newCount: 12,
        context: "impl EngineHost {",
        lines: [
          { kind: "add", oldNo: null, newNo: 14, text: "pub async fn reconcile_epoch(&mut self) -> Result<()> {" },
          { kind: "add", oldNo: null, newNo: 20, text: "  if ready { return Ok(()); }" },
        ],
      },
    ],
  });
  assert.deepEqual(extractChangedSymbols(file), ["EngineHost", "reconcile_epoch"]);
});

test("detectFileNotes emits high-signal static callouts and caps at 2 per file", () => {
  const securityAndEpochAndExport = makeFile("cloud/src/auth.ts", {
    hunks: [
      {
        oldStart: 12,
        oldCount: 3,
        newStart: 12,
        newCount: 9,
        context: "function handleSession(req) {",
        lines: [
          { kind: "add", oldNo: null, newNo: 14, text: "  if (!verifyToken(req.headers.authorization)) return 401;" },
          { kind: "add", oldNo: null, newNo: 16, text: "  const next = state.owner_epoch + 1;" },
          { kind: "add", oldNo: null, newNo: 22, text: "export function issueCapability(userId) {" },
        ],
      },
    ],
  });
  const notes = detectFileNotes(securityAndEpochAndExport);
  assert.equal(notes.length, 2);
  assert.equal(notes[0].kind, "caution");
  assert.equal(notes[0].text, "Touches auth or capability check");
  assert.equal(notes[0].line, 14);
  assert.equal(notes[1].kind, "caution");
  assert.equal(notes[1].text, "Touches concurrency or epoch invariant");

  const sqlFile = makeFile("migrations/002_runs.sql", {
    kind: "added",
    hunks: [{
      oldStart: 0,
      oldCount: 0,
      newStart: 1,
      newCount: 3,
      context: "",
      lines: [{ kind: "add", oldNo: null, newNo: 1, text: "ALTER TABLE runs ADD COLUMN guide_seen INTEGER;" }],
    }],
  });
  const sqlNotes = detectFileNotes(sqlFile);
  assert.deepEqual(sqlNotes.map((n) => n.text), ["Schema or persistence format change"]);

  const exportedApi = makeFile("cloud/app/diff-guide.js", {
    kind: "added",
    hunks: [{
      oldStart: 0,
      oldCount: 0,
      newStart: 1,
      newCount: 5,
      context: "",
      lines: [{ kind: "add", oldNo: null, newNo: 1, text: "export function buildDiffGuide(files) {" }],
    }],
  });
  assert.deepEqual(detectFileNotes(exportedApi).map((n) => n.text), ["New exported API surface"]);

  const testFile = makeFile("tests/app-diff-guide.test.mjs", {
    kind: "added",
    hunks: [{
      oldStart: 0,
      oldCount: 0,
      newStart: 1,
      newCount: 4,
      context: "",
      lines: [{ kind: "add", oldNo: null, newNo: 3, text: 'test("builds chapters", () => {' }],
    }],
  });
  assert.deepEqual(detectFileNotes(testFile).map((n) => n.text), ["Test coverage added"]);

  // Routine CSS change produces zero noise
  const cssFile = makeFile("cloud/app/diff-panel.css", {
    hunks: [{
      oldStart: 10,
      oldCount: 2,
      newStart: 10,
      newCount: 3,
      context: ".df-modes {",
      lines: [{ kind: "add", oldNo: null, newNo: 12, text: "  gap: 4px;" }],
    }],
  });
  assert.deepEqual(detectFileNotes(cssFile), []);
});

test("diff guide and diff panel files contain zero em dashes", () => {
  const checked = [
    "cloud/app/diff-guide.js",
    "cloud/app/diff-panel.js",
    "cloud/app/diff-panel.css",
    "tests/app-diff-guide.test.mjs",
  ];
  for (const rel of checked) {
    const src = fs.readFileSync(path.join(repoRoot, rel), "utf8");
    assert.equal(src.includes("\u2014"), false, `${rel} must not contain em dashes`);
  }
});
