import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// One instructions file for every agent on a machine: ~/.agents/AGENTS.md.
// Each CLI reads its instructions for all projects from its own path (Claude
// Code 2.1.353, codex-cli 0.177.1, agy and opencode, from their binaries), so
// Rudder keeps each of those a link to that one file:
//   Codex        ~/.codex/AGENTS.md
//   Claude Code  ~/.claude/CLAUDE.md (outside a project it reads no AGENTS.md)
//   Antigravity  ~/.gemini/AGENTS.md
//   OpenCode     ~/.config/opencode/AGENTS.md
// The account folders Rudder makes (src/accounts.ts) link to these in turn.
// Text at one of those paths that AGENTS.md does not hold yet is added to it
// before the path becomes a link, so nothing an agent read is lost.

export type InstructionAgent = "codex" | "claude" | "antigravity" | "opencode";
export type InstructionPath = { agent: InstructionAgent; dir: string; path: string };

export function agentsInstructionsFile(home = os.homedir()): string {
  return path.join(home, ".agents", "AGENTS.md");
}

/** Codex first: when texts are put together, its AGENTS.md leads. */
export function agentInstructionPaths(home = os.homedir()): InstructionPath[] {
  const at = (agent: InstructionAgent, dir: string, file: string) => ({ agent, dir, path: path.join(dir, file) });
  return [
    at("codex", path.join(home, ".codex"), "AGENTS.md"),
    at("claude", path.join(home, ".claude"), "CLAUDE.md"),
    at("antigravity", path.join(home, ".gemini"), "AGENTS.md"),
    at("opencode", path.join(home, ".config", "opencode"), "AGENTS.md"),
  ];
}

const missing = (error: unknown) => ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException)?.code ?? "");
function lstatOrNull(at: string): fs.Stats | null {
  try { return fs.lstatSync(at); } catch (error) { if (missing(error)) return null; throw error; }
}
function realOrNull(at: string): string | null {
  try { return fs.realpathSync(at); } catch (error) { if (missing(error)) return null; throw error; }
}

/** The agents set up on this machine: their config folder exists. */
export function presentInstructionPaths(home = os.homedir()): InstructionPath[] {
  return agentInstructionPaths(home).filter(({ dir }) => fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory());
}

/** Whether `at` is a link that reaches AGENTS.md. */
export function readsAgentsInstructions(at: string, home = os.homedir()): boolean {
  const real = realOrNull(agentsInstructionsFile(home));
  return !!real && !!lstatOrNull(at)?.isSymbolicLink() && realOrNull(at) === real;
}

/** Every agent set up on this machine reads ~/.agents/AGENTS.md. Returns the
 * paths it made or changed. Links point at the file's real path, so they hold
 * where ~ itself is rebuilt at each start (a Cloud home). */
export function consolidateAgentInstructions(home = os.homedir()): string[] {
  const agents = presentInstructionPaths(home);
  if (!agents.length) return [];
  const shared = agentsInstructionsFile(home);
  const changed: string[] = [];
  if (!lstatOrNull(shared)) {
    fs.mkdirSync(path.dirname(shared), { recursive: true });
    fs.writeFileSync(shared, "", { flag: "wx", mode: 0o644 });
    changed.push(shared);
  }
  const real = realOrNull(shared);
  if (!real || !fs.statSync(real).isFile()) throw new Error(`${shared} is not a file`);
  for (const { path: at } of agents) {
    const info = lstatOrNull(at);
    const target = info ? realOrNull(at) : null;
    if (info?.isSymbolicLink() && target === real) continue;
    if (info && !info.isSymbolicLink() && !info.isFile()) throw new Error(`${at} is not a file, so it cannot link to ${shared}`);
    if (target) {
      if (!fs.statSync(target).isFile()) throw new Error(`${at} leads to ${target}, which is not a file`);
      fold(real, fs.readFileSync(target, "utf8"));
    }
    const tmp = `${at}.rudder-${process.pid}`;
    fs.rmSync(tmp, { force: true });
    fs.symlinkSync(real, tmp);
    fs.renameSync(tmp, at);
    changed.push(at);
  }
  return changed;
}

/** `text` joins `file` unless the file already holds it; a text that holds
 * the whole file (the same file, edited) replaces it. */
function fold(file: string, text: string): void {
  const incoming = text.trim();
  if (!incoming) return;
  const current = fs.readFileSync(file, "utf8");
  if (current.includes(incoming)) return;
  const next = incoming.includes(current.trim()) ? text : `${current.trimEnd()}\n\n${text}`;
  const tmp = `${file}.rudder-${process.pid}`;
  fs.writeFileSync(tmp, next.endsWith("\n") ? next : `${next}\n`, { mode: fs.statSync(file).mode & 0o777 });
  fs.renameSync(tmp, file);
}

/** At every CLI start, like the agent skills. A failure is reported and the run goes on. */
export function ensureAgentInstructions(home = os.homedir()): void {
  try {
    consolidateAgentInstructions(home);
  } catch (error) {
    process.stderr.write(`rudder: could not point every agent at ~/.agents/AGENTS.md: ${(error as Error).message}\n`);
  }
}
