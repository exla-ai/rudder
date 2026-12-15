import { createHash } from "node:crypto";
import { readJson, writeJson } from "./util.js";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Capability skills Rudder ships to every agent it runs (Claude Code, Codex
// and Antigravity), unlike the orchestrator's `.claude/skills/rudder-*` dashboard
// controls. Sources live in the package under assets/skills/<name>/ and are
// installed user-wide as rudder-<name>, so isolated workspaces, the main
// checkout and cloud workers all see them. Files are rewritten only while they match
// our install record; anything else in those directories is the user's and left alone.

export type AgentSkillTarget = { agent: "claude" | "codex" | "antigravity"; dir: string };

export function agentSkillsSourceDir(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "assets", "skills");
}

export function agentSkillTargets(home = os.homedir(), env: NodeJS.ProcessEnv = process.env): AgentSkillTarget[] {
  return [
    { agent: "claude", dir: path.join(env.CLAUDE_CONFIG_DIR || path.join(home, ".claude"), "skills") },
    { agent: "codex", dir: path.join(env.CODEX_HOME || path.join(home, ".codex"), "skills") },
    // agy's global customization root; it has no variable to move it.
    { agent: "antigravity", dir: path.join(home, ".gemini", "config", "skills") },
  ];
}

async function listFiles(root: string, rel = ""): Promise<string[]> {
  const entries = await fsp.readdir(path.join(root, rel), { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const child = path.join(rel, entry.name);
    if (entry.isDirectory()) files.push(...(await listFiles(root, child)));
    else if (entry.isFile()) files.push(child);
  }
  return files;
}

// Retirement only removes files matching a previous install record.
export const RETIRED_AGENT_SKILLS = ["namecheap-dns"];

export type InstallResult = { installed: string[]; updatedFiles: number; removed: string[] };

// A rudder- prefix alone cannot authorize replacing or deleting user files.
// Walk actual files during retirement, never paths supplied by a manifest.
const receipt = ".rudder-skill.json";
type Hashes = Record<string, string>;
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
async function entry(file: string) {
  try {
    return await fsp.lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function tracked(dir: string): Promise<Hashes | null | undefined> {
  const root = await entry(dir);
  if (root && !root.isDirectory()) return undefined;
  const file = path.join(dir, receipt);
  const marker = await entry(file);
  if (marker && !marker.isFile()) return undefined;
  if (root && !marker && !(await entry(path.join(dir, "SKILL.md")))) return undefined;
  return readJson<Hashes>(file);
}

async function installable(dir: string, files: string[], hashes: Hashes, previous: Hashes | null) {
  const updates = [];
  for (const file of files) {
    let parent = path.dirname(path.join(dir, file));
    while (parent !== dir) {
      const stat = await entry(parent);
      if (stat && !stat.isDirectory()) return null;
      parent = path.dirname(parent);
    }
    const target = path.join(dir, file);
    const stat = await entry(target);
    if (stat && !stat.isFile()) return null;
    if (stat) {
      const current = hash(await fsp.readFile(target));
      if (current === hashes[file]) continue;
      if (previous?.[file] !== current) return null;
    }
    updates.push(file);
  }
  return updates;
}

export async function installAgentSkills(options: { sourceDir?: string; targets?: AgentSkillTarget[] } = {}): Promise<InstallResult> {
  const sourceDir = options.sourceDir ?? agentSkillsSourceDir();
  const targets = options.targets ?? agentSkillTargets();
  let skills: string[];
  try {
    skills = (await fsp.readdir(sourceDir, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return { installed: [], updatedFiles: 0, removed: [] };
  }
  const installed: string[] = [];
  let updatedFiles = 0;
  for (const skill of skills) {
    const files = await listFiles(path.join(sourceDir, skill));
    if (!files.includes("SKILL.md")) continue;
    const content = new Map(await Promise.all(files.map(async (file) =>
      [file, await fsp.readFile(path.join(sourceDir, skill, file))] as const)));
    const hashes = Object.fromEntries(files.map(file => [file, hash(content.get(file)!)]));
    for (const target of targets) {
      const dest = path.resolve(target.dir, `rudder-${skill}`);
      const previous = await tracked(dest);
      if (previous === undefined) continue;
      const updates = await installable(dest, files, hashes, previous);
      if (!updates) continue;
      for (const file of updates) {
        const to = path.join(dest, file);
        await fsp.mkdir(path.dirname(to), { recursive: true });
        const tmp = `${to}.${process.pid}.${crypto.randomUUID()}.tmp`;
        await fsp.writeFile(tmp, content.get(file)!, { flag: "wx", mode: file.startsWith(`scripts${path.sep}`) ? 0o755 : 0o644 });
        await fsp.rename(tmp, to);
        updatedFiles++;
      }
      if (!previous || files.some(file => previous[file] !== hashes[file])) {
        await writeJson(path.join(dest, receipt), hashes);
      }
      installed.push(`${target.agent}:rudder-${skill}`);
    }
  }
  const removed: string[] = [];
  for (const retired of RETIRED_AGENT_SKILLS) {
    if (skills.includes(retired)) continue;
    for (const target of targets) {
      const dir = path.join(target.dir, `rudder-${retired}`);
      const previous = await tracked(dir);
      if (!previous?.["SKILL.md"]) continue;
      const files = (await listFiles(dir)).filter(file => Object.hasOwn(previous, file));
      if (!files.includes("SKILL.md")) continue;
      const unchanged = await Promise.all(files.map(async file =>
        hash(await fsp.readFile(path.join(dir, file))) === previous[file]));
      if (!unchanged.every(Boolean)) continue;
      for (const file of [...files, receipt]) await fsp.unlink(path.join(dir, file));
      removed.push(`${target.agent}:rudder-${retired}`);
    }
  }
  return { installed, updatedFiles, removed };
}

/** Best effort: a read-only home or odd permissions must never block a run. */
export async function ensureAgentSkills(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  if (env.RUDDER_DISABLE_AGENT_SKILLS === "1") return;
  await installAgentSkills({ targets: agentSkillTargets(os.homedir(), env) }).catch(() => undefined);
}
