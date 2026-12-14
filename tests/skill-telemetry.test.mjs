import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  collectSkillTelemetry,
  createSkillUsageTracker,
  extractSkillUsages,
  parseSkillFrontmatter,
  skillSprawlFindings,
} from "../cloud/worker/skill-telemetry.mjs";
import { createSelfRsiObserver } from "../cloud/worker/self-rsi-observer.mjs";
import { classifyFinding, fixInstruction, triageFindings } from "../scripts/self-rsi-evaluation.mjs";

const DAY_MS = 24 * 60 * 60_000;

function writeSkill(dir, name, content, mtimeMs = null) {
  const file = path.join(dir, name, "SKILL.md");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  if (mtimeMs !== null) {
    const sec = mtimeMs / 1000;
    fs.utimesSync(file, sec, sec);
  }
}

test("parseSkillFrontmatter extracts single-line, quoted, and folded descriptions", () => {
  const plain = "---\nname: rudder-burst\ndescription: Run heavy builds on burst builders.\n---\n# Body\n";
  assert.deepEqual(parseSkillFrontmatter(plain), {
    name: "rudder-burst",
    description: "Run heavy builds on burst builders.",
  });

  const folded = "---\nname: \"seo-audit\"\ndescription: >\n  Audit a website\n  and deliver a report.\n---\n";
  assert.deepEqual(parseSkillFrontmatter(folded), {
    name: "seo-audit",
    description: "Audit a website and deliver a report.",
  });
});

test("extractSkillUsages detects Skill tool calls, SKILL.md reads, and subagent usages without leaking secrets", () => {
  const now = Date.UTC(2026, 11, 14, 1, 0, 0);
  const messages = [
    { role: "tool", ts: now - 5000, tool: { name: "Skill", input: "rudder-ship --secret sk-live-999", isError: false } },
    { role: "tool", ts: now - 4000, tool: { name: "read_file", input: JSON.stringify({ Path: "/home/rudder/.gemini/config/skills/rudder-burst/SKILL.md" }), isError: false } },
    { role: "tool", ts: now - 3000, tool: { name: "Read", input: "/home/rudder/.claude/skills/yc/cold-emails/SKILL.md", isError: true } },
    { role: "tool", ts: now - 2000, tool: { name: "Read", input: "/home/rudder/.codex/skills/.system/skill-creator/SKILL.md", isError: false } },
    {
      role: "assistant",
      ts: now - 1000,
      subagent: {
        messages: [
          { role: "tool", ts: now - 900, tool: { name: "Skill", input: "{\"skill\":\"seo-audit\"}", isError: false } },
        ],
      },
    },
  ];
  const usages = extractSkillUsages(messages, { now });
  assert.deepEqual(usages, [
    { skill: "rudder-ship", ts: now - 5000, isError: false, source: "tool" },
    { skill: "rudder-burst", ts: now - 4000, isError: false, source: "read" },
    { skill: "yc/cold-emails", ts: now - 3000, isError: true, source: "read" },
    { skill: "seo-audit", ts: now - 900, isError: false, source: "tool" },
  ]);
  assert.doesNotMatch(JSON.stringify(usages), /sk-live-999/);
});

test("createSkillUsageTracker deduplicates across repeated scans and persists across restarts", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-skill-usage-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const now = Date.UTC(2026, 11, 14, 1, 0, 0);

  const observer1 = createSelfRsiObserver({ home });
  const trace = {
    snapshot: { workspaceId: "ws-1" },
    agent: { id: "run-1" },
    messages: [
      { role: "tool", ts: now - 5000, tool: { name: "Skill", input: "rudder-ship", isError: false } },
    ],
  };
  observer1.observeTrace(trace, now);
  observer1.observeTrace(trace, now + 1000);
  observer1.finishScan(now + 1000);

  const usageFile = path.join(home, ".rudder", "self-rsi", "skills-usage.json");
  const saved1 = JSON.parse(fs.readFileSync(usageFile, "utf8"));
  assert.equal(saved1.skills["rudder-ship"].lifetimeInvocations, 1);
  assert.equal(saved1.skills["rudder-ship"].recent.length, 1);

  // Restarted tracker loads existing ledger and ignores already-counted event while adding new ones.
  const tracker2 = createSkillUsageTracker({ home });
  tracker2.observeMessages(trace.messages, "run-2", now + 2000);
  tracker2.flush(now + 2000);
  const saved2 = JSON.parse(fs.readFileSync(usageFile, "utf8"));
  assert.equal(saved2.skills["rudder-ship"].lifetimeInvocations, 2);
  assert.equal(saved2.skills["rudder-ship"].recent.length, 2);
});

test("collectSkillTelemetry detects broken symlinks, drift, bloat, and gates unused flags by observation window", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-skill-telemetry-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homeDir = path.join(root, "home");
  const codeDir = path.join(root, "code");
  const now = Date.UTC(2026, 11, 14, 1, 0, 0);
  const oldTime = now - 25 * DAY_MS;

  const claudeSkills = path.join(homeDir, ".claude", "skills");
  const codexSkills = path.join(homeDir, ".codex", "skills");
  const agySkills = path.join(homeDir, ".gemini", "config", "skills");

  // Active Rudder skill matching across harnesses.
  const burstDoc = "---\nname: rudder-burst\ndescription: Burst builds.\n---\nBody\n";
  writeSkill(claudeSkills, "rudder-burst", burstDoc, oldTime);
  writeSkill(codexSkills, "rudder-burst", burstDoc, oldTime);

  // Drifted duplicate across claude + codex.
  writeSkill(claudeSkills, "yc/cold-emails", "---\nname: cold-emails\ndescription: v1\n---\nA\n", oldTime);
  writeSkill(codexSkills, "yc/cold-emails", "---\nname: cold-emails\ndescription: v2\n---\nB\n", oldTime);

  // Oversized description skill.
  writeSkill(agySkills, "bloated-skill", `---\nname: bloated-skill\ndescription: ${"x".repeat(600)}\n---\nBody\n`, oldTime);

  // Broken symlink.
  fs.mkdirSync(agySkills, { recursive: true });
  fs.symlinkSync("/nonexistent/target/skill", path.join(agySkills, "dead-link"));

  // Project-local skill.
  writeSkill(path.join(codeDir, "demo", ".claude", "skills"), "demo-deploy", "---\nname: demo-deploy\ndescription: Deploy demo.\n---\nBody\n", oldTime);

  // Ledger started only 2 days ago: unused flags must stay gated (not ready).
  const usageFile = path.join(homeDir, ".rudder", "self-rsi", "skills-usage.json");
  fs.mkdirSync(path.dirname(usageFile), { recursive: true });
  fs.writeFileSync(usageFile, JSON.stringify({
    version: 1,
    startedAt: now - 2 * DAY_MS,
    updatedAt: now,
    skills: {
      "rudder-burst": { firstUsedAt: now - DAY_MS, lastUsedAt: now - 1000, lifetimeInvocations: 3, recent: [[now - 3000, "r1", 0], [now - 2000, "r1", 0], [now - 1000, "r2", 0]] },
    },
  }));

  const early = collectSkillTelemetry({ homeDir, codeDir, env: {}, now });
  assert.equal(early.observationReady, false);
  assert.equal(early.totals.unused, 0);
  assert.equal(early.totals.brokenSymlinks, 1);
  assert.equal(early.totals.driftedDuplicates, 1);
  assert.equal(early.totals.oversized, 1);
  assert.equal(early.totals.usedInWindow, 1);
  assert.equal(early.totals.invocationsInWindow, 3);

  // Advance observation window past 7 days: unused global skills installed >= 14d ago now surface.
  fs.writeFileSync(usageFile, JSON.stringify({
    version: 1,
    startedAt: now - 10 * DAY_MS,
    updatedAt: now,
    skills: {
      "rudder-burst": { firstUsedAt: now - DAY_MS, lastUsedAt: now - 1000, lifetimeInvocations: 3, recent: [[now - 3000, "r1", 0], [now - 2000, "r1", 0], [now - 1000, "r2", 0]] },
    },
  }));

  const ready = collectSkillTelemetry({ homeDir, codeDir, env: {}, now });
  assert.equal(ready.observationReady, true);
  assert.deepEqual(ready.unusedSkills.map((s) => s.name).sort(), ["bloated-skill", "yc/cold-emails"]);

  const findings = skillSprawlFindings(ready);
  assert.ok(findings.length >= 4);
  for (const f of findings) {
    assert.equal(classifyFinding(f), "skill_hygiene");
  }
  const triaged = triageFindings(findings);
  assert.equal(triaged.immediate.length, 0);
  assert.equal(triaged.batched.length, findings.length);

  const instruction = fixInstruction({
    id: "11111111-1111-1111-1111-111111111111",
    findings: ["Product actions: send:failed (1)"],
    observedFrom: now - 60_000,
    createdAt: now,
  }, false);
  assert.match(instruction, /3-tier Self-RSI priority ladder/);
  assert.match(instruction, /RETIRED_AGENT_SKILLS/);
  assert.match(instruction, /never write a skill as a workaround for a Rudder bug/);
});
