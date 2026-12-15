import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { agentSkillTargets, agentSkillsSourceDir, installAgentSkills } from "../dist/agent-skills.js";

const tempDirs = [];
test.afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await fsp.rm(dir, { recursive: true, force: true });
});

async function tempDir(name) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), `rudder-agent-skills-${name}-`));
  tempDirs.push(dir);
  return dir;
}

test("the shipped Google Cloud skill is installed for Claude and Codex as rudder-google-cloud", async () => {
  const home = await tempDir("home");
  const targets = agentSkillTargets(home, {});
  const result = await installAgentSkills({ targets });
  assert.ok(result.installed.includes("claude:rudder-google-cloud"));
  assert.ok(result.installed.includes("codex:rudder-google-cloud"));
  for (const target of targets) {
    const skill = await fsp.readFile(path.join(target.dir, "rudder-google-cloud", "SKILL.md"), "utf8");
    assert.match(skill, /^---\nname: rudder-google-cloud\ndescription: .+\n---\n/);
    const script = path.join(target.dir, "rudder-google-cloud", "scripts", "gcp.mjs");
    assert.ok((await fsp.stat(script)).mode & 0o100, "helper script is executable");
  }
});

test("the shipped Namecheap skill is installed for Claude and Codex as rudder-namecheap", async () => {
  const home = await tempDir("namecheap");
  const targets = agentSkillTargets(home, {});
  const result = await installAgentSkills({ targets });
  assert.ok(result.installed.includes("claude:rudder-namecheap"));
  assert.ok(result.installed.includes("codex:rudder-namecheap"));
  for (const target of targets) {
    const skill = await fsp.readFile(path.join(target.dir, "rudder-namecheap", "SKILL.md"), "utf8");
    assert.match(skill, /^---\nname: rudder-namecheap\ndescription: .+\n---\n/);
    const script = path.join(target.dir, "rudder-namecheap", "scripts", "namecheap");
    assert.ok((await fsp.stat(script)).mode & 0o100, "helper script is executable");
  }
});

test("the shipped burst build skill is installed for Claude and Codex as rudder-burst", async () => {
  const home = await tempDir("burst");
  const targets = agentSkillTargets(home, {});
  const result = await installAgentSkills({ targets });
  assert.ok(result.installed.includes("claude:rudder-burst"));
  assert.ok(result.installed.includes("codex:rudder-burst"));
  assert.ok(result.installed.includes("antigravity:rudder-burst"));
  for (const target of targets) {
    const skill = await fsp.readFile(path.join(target.dir, "rudder-burst", "SKILL.md"), "utf8");
    assert.match(skill, /^---\nname: rudder-burst\ndescription: .+\n---\n/);
    assert.match(skill, /command -v rudder-burst/, "it tells agents to check the command exists first");
  }
});

test("installing again rewrites nothing, preserves edits, and leaves the user's own skills alone", async () => {
  const home = await tempDir("idempotent");
  const targets = agentSkillTargets(home, {});
  await installAgentSkills({ targets });
  const mine = path.join(targets[0].dir, "my-skill", "SKILL.md");
  await fsp.mkdir(path.dirname(mine), { recursive: true });
  await fsp.writeFile(mine, "mine");
  assert.equal((await installAgentSkills({ targets })).updatedFiles, 0);

  const shipped = path.join(targets[0].dir, "rudder-google-cloud", "SKILL.md");
  await fsp.writeFile(shipped, "stale");
  assert.equal((await installAgentSkills({ targets })).updatedFiles, 0);
  assert.equal(await fsp.readFile(shipped, "utf8"), "stale");
  assert.equal(await fsp.readFile(mine, "utf8"), "mine");
});

test("skill targets honor CLAUDE_CONFIG_DIR and CODEX_HOME", () => {
  const targets = agentSkillTargets("/home/u", { CLAUDE_CONFIG_DIR: "/cfg/claude", CODEX_HOME: "/cfg/codex" });
  assert.deepEqual(targets.map((t) => t.dir), ["/cfg/claude/skills", "/cfg/codex/skills", "/home/u/.gemini/config/skills"]);
});

test("a missing source directory installs nothing instead of throwing", async () => {
  const result = await installAgentSkills({ sourceDir: path.join(await tempDir("none"), "absent"), targets: agentSkillTargets(await tempDir("h"), {}) });
  assert.deepEqual(result, { installed: [], updatedFiles: 0, removed: [] });
});

test("every shipped skill has a SKILL.md whose name matches its installed directory", async () => {
  for (const entry of await fsp.readdir(agentSkillsSourceDir(), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const skill = await fsp.readFile(path.join(agentSkillsSourceDir(), entry.name, "SKILL.md"), "utf8");
    assert.match(skill, new RegExp(`^---\\nname: rudder-${entry.name}\\n`));
  }
});

test("a retired skill's old rudder- copy is removed on install, and nothing else", async () => {
  const home = await tempDir("retired");
  const targets = agentSkillTargets(home, {});
  const old = path.join(targets[0].dir, "rudder-namecheap-dns", "SKILL.md");
  const mine = path.join(targets[0].dir, "namecheap-dns", "SKILL.md");
  for (const file of [old, mine]) {
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(file, "x");
  }
  const extra = path.join(path.dirname(old), "notes.md");
  await fsp.writeFile(extra, "mine");
  const marker = path.join(path.dirname(old), ".rudder-skill.json");
  assert.deepEqual((await installAgentSkills({ targets })).removed, []);
  await fsp.writeFile(marker, JSON.stringify({ "SKILL.md": createHash("sha256").update("x").digest("hex") }));
  const result = await installAgentSkills({ targets });
  assert.equal(await fsp.readFile(extra, "utf8"), "mine");
  assert.deepEqual(result.removed, ["claude:rudder-namecheap-dns"]);
  await assert.rejects(fsp.stat(old));
  assert.equal(await fsp.readFile(mine, "utf8"), "x");
});

test("an upgrade updates tracked files but leaves symlinked skill roots and markers untouched", async () => {
  const home = await tempDir("upgrade");
  const targets = agentSkillTargets(home, {});
  const sourceDir = await tempDir("source");
  const src = path.join(sourceDir, "test", "SKILL.md");
  await fsp.mkdir(path.dirname(src));
  await fsp.writeFile(src, "version one");
  const [managed, linked, marker] = targets.map(target => path.join(target.dir, "rudder-test"));
  await fsp.mkdir(path.dirname(linked), { recursive: true });
  await fsp.symlink(home, linked);
  await fsp.mkdir(marker, { recursive: true });
  await fsp.symlink(src, path.join(marker, ".rudder-skill.json"));
  await installAgentSkills({ sourceDir, targets });
  await fsp.writeFile(src, "version two");
  assert.equal((await installAgentSkills({ sourceDir, targets })).updatedFiles, 1);
  assert.equal(await fsp.readFile(path.join(managed, "SKILL.md"), "utf8"), "version two");
  for (const dir of [home, marker]) await assert.rejects(fsp.stat(path.join(dir, "SKILL.md")), { code: "ENOENT" });
});
