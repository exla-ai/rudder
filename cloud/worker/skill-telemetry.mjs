// Zero-LLM, privacy-safe skill inventory and usage telemetry for Self-RSI.
// Tracks which skills agents actually invoke in transcripts, measures per-harness
// system-prompt tax (frontmatter descriptions), and detects skill sprawl:
// broken symlinks, oversized skills, cross-harness drift, and unused skills.
// Never emits prompts, arguments, file contents, or secrets.

import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { writeFileAtomic } from "./utils.mjs";

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
const USAGE_WINDOW_MS = 30 * DAY_MS;
const MAX_TRACKED_SKILLS = 500;
const MAX_EVENTS_PER_SKILL = 200;
const MAX_SKILL_READ_BYTES = 64 * 1024;
const MAX_PROJECTS = 100;
const MAX_LIST_ITEMS = 25;

const DESCRIPTION_LIMIT_BYTES = 512;
const BODY_LIMIT_BYTES = 16 * 1024;
const HARNESS_PROMPT_TAX_LIMIT_BYTES = 10 * 1024;

const SHELL_RE = /^(?:exec(?:_command)?|local_shell_call|bash|shell(?:_command)?|run_command|terminal|shell_command_action)$/i;
const SKILL_TOOL_RE = /^skill$/i;
const FILE_READ_RE = /^(?:read|read_file|readfile|view_file|viewfile)$/i;
const SKILL_PATH_RE = /(?:^|\/)skills\/([^/\s"'`]+(?:\/[^/\s"'`]+)?)\/SKILL\.md(?:\b|$)/i;
const SAFE_SKILL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,95}$/;
const SKIP_DIRS = new Set([".system", ".trash", ".git", ".jj", "node_modules", "scripts", "references", "resources", "examples", "assets"]);

function safeLstat(p) {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

function safeStat(p) {
  try {
    return fs.statSync(p);
  } catch {
    return null;
  }
}

function safeReaddir(dir) {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

function sanitizeSkillName(raw) {
  if (typeof raw !== "string") return null;
  let cleaned = raw.trim().replace(/^\/+/, "").replace(/\/+$/, "");
  if (!cleaned || cleaned.includes("..") || Object.hasOwn(Object.prototype, cleaned)) return null;
  const firstPart = cleaned.split("/")[0];
  if (SKIP_DIRS.has(firstPart)) return null;
  if (!SAFE_SKILL_NAME_RE.test(cleaned)) return null;
  return cleaned;
}

function extractSkillFromToolInput(toolName, input) {
  if (SKILL_TOOL_RE.test(toolName)) {
    if (typeof input === "string") {
      const trimmed = input.trim();
      if (trimmed.startsWith("{")) {
        try {
          const parsed = JSON.parse(trimmed);
          const candidate = parsed?.skill ?? parsed?.name;
          if (typeof candidate === "string") return sanitizeSkillName(candidate.split(/\s+/)[0]);
        } catch { /* fall through */ }
      }
      const token = trimmed.split(/\s+/)[0];
      return sanitizeSkillName(token);
    }
    if (input && typeof input === "object") {
      const candidate = input.skill ?? input.name;
      if (typeof candidate === "string") return sanitizeSkillName(candidate.split(/\s+/)[0]);
    }
    return null;
  }

  if (FILE_READ_RE.test(toolName)) {
    let filePath = null;
    if (typeof input === "string") {
      const trimmed = input.trim();
      if (trimmed.startsWith("{")) {
        try {
          const parsed = JSON.parse(trimmed);
          filePath = parsed?.file_path ?? parsed?.path ?? parsed?.Path ?? parsed?.AbsolutePath ?? null;
        } catch { /* fall through */ }
      }
      if (!filePath) filePath = trimmed;
    } else if (input && typeof input === "object") {
      filePath = input.file_path ?? input.path ?? input.Path ?? input.AbsolutePath ?? null;
    }
    if (typeof filePath !== "string") return null;
    const normalized = filePath.replace(/\\/g, "/");
    const match = SKILL_PATH_RE.exec(normalized);
    return match ? sanitizeSkillName(match[1]) : null;
  }

  return null;
}

export function shellCommand(tool) {
  if (!SHELL_RE.test(tool?.name)) return null;
  let value = tool.input;
  if (typeof value === "string" && value.trimStart().startsWith("{")) {
    try { value = JSON.parse(value); } catch { return null; }
  }
  const cmd = typeof value === "string" ? value : value?.cmd ?? value?.command ?? value?.CommandLine;
  return typeof cmd === "string" ? cmd.slice(0, 4096).trim() : null;
}

// Normalized Codex exec and Claude Bash calls contain a command, not a file tool.
// Only match explicit unredirected reads. An echo, search, generated script or
// installer mentioning SKILL.md is not evidence that the skill was used.
function shellSkills(tool) {
  const command = shellCommand(tool);
  if (!command || !/SKILL\.md/i.test(command)) return [];
  const skills = new Set();
  for (const part of command.split(/&&|[;\n|]/)) {
    if (!/^\s*(?:\/(?:usr\/)?bin\/)?(?:cat|head|tail|less|more|sed\s+-n)\s/i.test(part) || />/.test(part)) continue;
    for (const arg of part.split(/\s+/)) {
      const file = arg.replace(/^["']|["']$/g, "");
      if (!/\/SKILL\.md$/i.test(file)) continue;
      const match = SKILL_PATH_RE.exec(file);
      const name = match && sanitizeSkillName(match[1]);
      if (name) skills.add(name);
    }
  }
  return [...skills];
}

export function messageSkills(message) {
  const tool = message.tool;
  if (message.role !== "tool" || !tool?.name || tool.running || tool.output === null) return [];
  const skill = extractSkillFromToolInput(tool.name, tool.input);
  const names = skill ? [skill] : shellSkills(tool);
  return names.map((name) => ({
    skill: name, ts: message.ts, isError: Boolean(tool.isError),
    source: SKILL_TOOL_RE.test(tool.name) ? "tool" : SHELL_RE.test(tool.name) ? "shell" : "read",
  }));
}

/** Extract sanitized skill invocations from normalized transcript messages. */
export function extractSkillUsages(messages, { now = Date.now(), windowMs = USAGE_WINDOW_MS } = {}) {
  const usages = [];
  const walk = (list) => {
    for (const message of list) {
      if (Number.isFinite(message?.ts) && message.ts >= now - windowMs && message.ts <= now + 60_000) {
        usages.push(...messageSkills(message));
      }
      if (message?.subagent?.messages?.length) walk(message.subagent.messages);
    }
  };
  walk(messages);
  return usages;
}

function emptyUsageLedger(now) {
  return { startedAt: now, updatedAt: now, skills: {}, observedDays: [] };
}

function readUsageLedger(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (parsed && parsed.skills && typeof parsed.skills === "object") {
      return parsed;
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  return null;
}

/** Rolling 30-day skill usage ledger updated passively during Self-RSI trace scans. */
export function createSkillUsageTracker({ home, log = () => {}, windowMs = USAGE_WINDOW_MS }) {
  const file = path.join(home, ".rudder", "self-rsi", "skills-usage.json");
  let ledger = null;
  let dirty = false;

  function ensureLoaded(now) {
    if (ledger) return;
    const loaded = readUsageLedger(file);
    if (loaded) {
      ledger = loaded;
    } else {
      ledger = emptyUsageLedger(now);
      dirty = true;
    }
  }

  function observeMessages(messages, runId, now = Date.now()) {
    ensureLoaded(now);
    const usages = extractSkillUsages(messages, { now, windowMs });
    const day = Math.floor(now / DAY_MS);
    ledger.observedDays ??= [];
    if (messages.some((m) => m.ts >= now - DAY_MS && m.ts <= now) && !ledger.observedDays.includes(day)) {
      ledger.observedDays.push(day);
      dirty = true;
    }
    if (!usages.length) return 0;
    const runTag = typeof runId === "string" && runId ? runId.slice(0, 12) : "run";
    let added = 0;
    for (const usage of usages) {
      let entry = ledger.skills[usage.skill];
      if (!entry || typeof entry !== "object") {
        entry = { firstUsedAt: usage.ts, lastUsedAt: usage.ts, lifetimeInvocations: 0, recent: [] };
        ledger.skills[usage.skill] = entry;
      }
      if (!Array.isArray(entry.recent)) entry.recent = [];
      // A replay of calls dropped from a full window cannot make the
      // lifetime counter grow on every scan.
      if (entry.recent.length >= MAX_EVENTS_PER_SKILL && usage.ts <= entry.recent[0][0]) continue;
      const duplicate = entry.recent.some((ev) => ev[0] === usage.ts && ev[1] === runTag);
      if (duplicate) continue;
      entry.recent.push([usage.ts, runTag, usage.isError ? 1 : 0]);
      entry.firstUsedAt = Math.min(Number(entry.firstUsedAt) || usage.ts, usage.ts);
      entry.lastUsedAt = Math.max(Number(entry.lastUsedAt) || usage.ts, usage.ts);
      entry.lifetimeInvocations = (Number(entry.lifetimeInvocations) || 0) + 1;
      added += 1;
      dirty = true;
    }
    return added;
  }

  function flush(now = Date.now()) {
    ensureLoaded(now);
    const cutoff = now - windowMs;
    if (ledger.observedDays) ledger.observedDays = ledger.observedDays.filter((day) => day >= Math.floor(cutoff / DAY_MS));
    const entries = Object.entries(ledger.skills);
    for (const [skill, entry] of entries) {
      if (!entry || typeof entry !== "object") {
        delete ledger.skills[skill];
        dirty = true;
        continue;
      }
      const prevLen = Array.isArray(entry.recent) ? entry.recent.length : 0;
      const pruned = (Array.isArray(entry.recent) ? entry.recent : [])
        .filter((ev) => Array.isArray(ev) && Number.isFinite(ev[0]) && ev[0] >= cutoff && ev[0] <= now + 60_000)
        .sort((a, b) => a[0] - b[0])
        .slice(-MAX_EVENTS_PER_SKILL);
      if (pruned.length !== prevLen) dirty = true;
      entry.recent = pruned;
    }
    const keys = Object.keys(ledger.skills);
    if (keys.length > MAX_TRACKED_SKILLS) {
      keys
        .sort((a, b) => (Number(ledger.skills[a]?.lastUsedAt) || 0) - (Number(ledger.skills[b]?.lastUsedAt) || 0))
        .slice(0, keys.length - MAX_TRACKED_SKILLS)
        .forEach((k) => { delete ledger.skills[k]; });
      dirty = true;
    }
    if (!dirty) return;
    ledger.updatedAt = now;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      writeFileAtomic(file, JSON.stringify(ledger) + "\n", 0o600);
      dirty = false;
    } catch (error) {
      log(`self-rsi: could not write skill usage ledger (${error.code || "write-error"})`);
    }
  }

  return { observeMessages, flush, file };
}

/** Parse minimal YAML frontmatter (name and description) from SKILL.md. */
export function parseSkillFrontmatter(text) {
  const src = String(text || "");
  if (!src.startsWith("---")) return { name: null, description: "" };
  const end = src.indexOf("\n---", 3);
  if (end < 0) return { name: null, description: "" };
  const block = src.slice(3, end).replace(/\r\n/g, "\n").split("\n");
  let name = null;
  let description = "";
  for (let i = 0; i < block.length; i += 1) {
    const line = block[i];
    const m = /^([a-zA-Z0-9_-]+):\s*(.*)$/.exec(line);
    if (!m) continue;
    const key = m[1].toLowerCase();
    let val = m[2].trim();
    if (val === "|" || val === ">" || val === "|-" || val === ">-") {
      const parts = [];
      while (i + 1 < block.length && (/^\s+/.test(block[i + 1]) || block[i + 1].trim() === "")) {
        i += 1;
        parts.push(block[i].trim());
      }
      val = parts.filter(Boolean).join(" ");
    } else if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (key === "name" && val) name = val;
    if (key === "description") description = val;
  }
  return { name, description };
}

function skillHash(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

// Prefixes alone never grant Rudder permission to change a user's skill.
function packagedHash(name) {
  const root = process.env.RUDDER_DIST ? path.dirname(process.env.RUDDER_DIST)
    : fileURLToPath(new URL("../../", import.meta.url));
  const source = path.join(root, "assets", "skills", name, "SKILL.md");
  return safeStat(source)?.isFile() ? skillHash(fs.readFileSync(source)) : null;
}

function scanSkillRoot(rootDir, scope, origin, out, brokenSymlinks) {
  const rootStat = safeStat(rootDir);
  if (!rootStat?.isDirectory()) return;

  const inspectSkillDir = (dirPath, relName) => {
    const skillMd = path.join(dirPath, "SKILL.md");
    const mdLstat = safeLstat(skillMd);
    if (!mdLstat) return false;
    const mdStat = safeStat(skillMd);
    if (!mdStat) {
      if (mdLstat.isSymbolicLink()) brokenSymlinks.push({ scope, name: relName });
      return true;
    }
    if (!mdStat.isFile()) return false;
    let buf;
    try {
      const fd = fs.openSync(skillMd, "r");
      try {
        const readLen = Math.min(mdStat.size, MAX_SKILL_READ_BYTES);
        buf = Buffer.alloc(readLen);
        const bytesRead = fs.readSync(fd, buf, 0, readLen, 0);
        buf = buf.subarray(0, bytesRead);
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return false;
    }
    const text = buf.toString("utf8");
    const { name: fmName, description } = parseSkillFrontmatter(text);
    const canonical = sanitizeSkillName(relName);
    if (!canonical) return false;
    const hash = mdStat.size === buf.length ? skillHash(buf) : null;
    const managed = origin === "global" && canonical.startsWith("rudder-") && hash &&
      packagedHash(canonical.slice(7)) === hash;
    const skillOrigin = managed ? "rudder" : origin === "global" ? "user" : origin;
    const frontmatterBytes = Buffer.byteLength(/^---\r?\n[\s\S]*?\n---(?:\r?\n|$)/.exec(text)?.[0] ?? "");
    out.push({
      name: canonical,
      frontmatterName: fmName ? sanitizeSkillName(fmName) : null,
      scope,
      origin: skillOrigin,
      descriptionBytes: Buffer.byteLength(description, "utf8"),
      bodyBytes: mdStat.size - frontmatterBytes,
      contentHash: hash,
      mtimeMs: mdStat.mtimeMs,
    });
    return true;
  };

  for (const entryName of safeReaddir(rootDir)) {
    if (entryName.startsWith(".") || SKIP_DIRS.has(entryName)) continue;
    const entryPath = path.join(rootDir, entryName);
    const lst = safeLstat(entryPath);
    if (!lst) continue;
    const st = safeStat(entryPath);
    if (!st) {
      if (lst.isSymbolicLink()) brokenSymlinks.push({ scope, name: entryName });
      continue;
    }
    if (!st.isDirectory()) continue;

    inspectSkillDir(entryPath, entryName);

    // Check one level deeper for skill packs (e.g. ~/.claude/skills/yc/cold-emails/SKILL.md).
    for (const subName of safeReaddir(entryPath)) {
      if (subName.startsWith(".") || SKIP_DIRS.has(subName)) continue;
      const subPath = path.join(entryPath, subName);
      const subLst = safeLstat(subPath);
      if (!subLst) continue;
      const subSt = safeStat(subPath);
      if (!subSt) {
        if (subLst.isSymbolicLink()) brokenSymlinks.push({ scope, name: `${entryName}/${subName}` });
        continue;
      }
      if (!subSt.isDirectory()) continue;
      inspectSkillDir(subPath, `${entryName}/${subName}`);
    }
  }
}

function summarizeUsage(ledger, now, windowMs) {
  const bySkill = new Map();
  if (!ledger?.skills) return bySkill;
  const cutoff = now - windowMs;
  for (const [skill, entry] of Object.entries(ledger.skills)) {
    if (!entry || typeof entry !== "object") continue;
    const recent = (Array.isArray(entry.recent) ? entry.recent : [])
      .filter((ev) => Array.isArray(ev) && Number.isFinite(ev[0]) && ev[0] >= cutoff && ev[0] <= now + 60_000);
    const runs = new Set(recent.map((ev) => ev[1]).filter(Boolean));
    const errors = recent.reduce((acc, ev) => acc + (ev[2] ? 1 : 0), 0);
    bySkill.set(skill, {
      invocations: recent.length,
      lifetimeInvocations: Number(entry.lifetimeInvocations) || recent.length,
      uniqueRuns: runs.size,
      errors,
      lastUsedAt: Number(entry.lastUsedAt) || (recent.length ? recent.at(-1)[0] : null),
    });
  }
  return bySkill;
}

/** Collect deterministic skill inventory, prompt-tax, usage, and sprawl telemetry. */
export function collectSkillTelemetry({
  homeDir = os.homedir(),
  codeDir = "/workspace/code",
  env = process.env,
  now = Date.now(),
  windowMs = USAGE_WINDOW_MS,
  unusedAfterDays = 14,
  minObservationDays = 14,
} = {}) {
  const installs = [];
  const brokenSymlinks = [];

  const globalRoots = [
    { scope: "claude", dir: path.join(env.CLAUDE_CONFIG_DIR || path.join(homeDir, ".claude"), "skills") },
    { scope: "codex", dir: path.join(env.CODEX_HOME || path.join(homeDir, ".codex"), "skills") },
    { scope: "antigravity", dir: path.join(homeDir, ".gemini", "config", "skills") },
  ];
  for (const root of globalRoots) {
    scanSkillRoot(root.dir, root.scope, "global", installs, brokenSymlinks);
  }

  const projectNames = safeReaddir(codeDir).filter((n) => !n.startsWith(".")).slice(0, MAX_PROJECTS);
  for (const project of projectNames) {
    const projectDir = path.join(codeDir, project);
    if (!safeStat(projectDir)?.isDirectory()) continue;
    scanSkillRoot(path.join(projectDir, ".claude", "skills"), `project:${project}`, "project", installs, brokenSymlinks);
    scanSkillRoot(path.join(projectDir, ".agents", "skills"), `project:${project}`, "project", installs, brokenSymlinks);
  }

  const usageFile = path.join(homeDir, ".rudder", "self-rsi", "skills-usage.json");
  const ledger = readUsageLedger(usageFile);
  const usageMap = summarizeUsage(ledger, now, windowMs);
  const days = new Set(ledger?.observedDays);
  const today = Math.floor(now / DAY_MS);
  let observationDays = 0;
  while (observationDays < windowMs / DAY_MS && days.has(today - observationDays)) observationDays += 1;

  const promptTaxByHarness = {
    claude: { count: 0, descriptionBytes: 0, bodyBytes: 0 },
    codex: { count: 0, descriptionBytes: 0, bodyBytes: 0 },
    antigravity: { count: 0, descriptionBytes: 0, bodyBytes: 0 },
  };

  const byName = new Map();
  for (const item of installs) {
    if (promptTaxByHarness[item.scope]) {
      promptTaxByHarness[item.scope].count += 1;
      promptTaxByHarness[item.scope].descriptionBytes += item.descriptionBytes;
      promptTaxByHarness[item.scope].bodyBytes += item.bodyBytes;
    }
    let agg = byName.get(item.name);
    if (!agg) {
      agg = {
        name: item.name,
        origin: item.origin,
        scopes: [],
        globalHashes: new Map(),
        hashes: new Set(),
        descriptionBytes: item.descriptionBytes,
        bodyBytes: item.bodyBytes,
        oldestMtimeMs: item.mtimeMs,
        newestMtimeMs: item.mtimeMs,
        aliases: new Set([item.name]),
      };
      byName.set(item.name, agg);
    }
    agg.hashes.add(item.contentHash);
    if (agg.origin === "rudder" && item.origin !== "rudder") agg.origin = item.origin;
    if (!agg.scopes.includes(item.scope)) agg.scopes.push(item.scope);
    if (item.origin !== "project") agg.globalHashes.set(item.scope, item.contentHash);
    if (item.frontmatterName) agg.aliases.add(item.frontmatterName);
    if (item.name.includes("/")) agg.aliases.add(item.name.split("/").at(-1));
    agg.descriptionBytes = Math.max(agg.descriptionBytes, item.descriptionBytes);
    agg.bodyBytes = Math.max(agg.bodyBytes, item.bodyBytes);
    agg.oldestMtimeMs = Math.min(agg.oldestMtimeMs, item.mtimeMs);
    agg.newestMtimeMs = Math.max(agg.newestMtimeMs, item.mtimeMs);
  }

  const oversizedSkills = [];
  const driftedDuplicates = [];
  const unusedSkills = [];
  const usedSkills = [];
  let unobservedGlobalSkills = 0;
  let invocationsInWindow = 0;

  const unusedCutoff = now - unusedAfterDays * DAY_MS;
  const inventory = [];
  const observationReady = observationDays >= Math.max(unusedAfterDays, minObservationDays)
    && ledger?.startedAt <= unusedCutoff;

  for (const agg of byName.values()) {
    let invocations = 0;
    let uniqueRuns = 0;
    let errors = 0;
    let lastUsedAt = null;
    for (const alias of agg.aliases) {
      const u = usageMap.get(alias);
      if (!u) continue;
      invocations += u.invocations;
      uniqueRuns = Math.max(uniqueRuns, u.uniqueRuns);
      errors += u.errors;
      if (u.lastUsedAt) lastUsedAt = Math.max(lastUsedAt || 0, u.lastUsedAt);
    }
    invocationsInWindow += invocations;
    inventory.push({
      name: agg.name, modifiedAt: agg.newestMtimeMs, hash: agg.hashes.size === 1 ? [...agg.hashes][0] : null,
      origin: agg.origin, scopes: agg.scopes, descriptionBytes: agg.descriptionBytes,
      bodyBytes: agg.bodyBytes, invocations, uniqueRuns, errors, lastUsedAt,
    });

    if (invocations > 0) {
      usedSkills.push({
        name: agg.name,
        origin: agg.origin,
        scopes: agg.scopes,
        invocations,
        uniqueRuns,
        errors,
        lastUsedAt,
      });
    } else if (agg.origin !== "project") {
      if (observationReady && agg.newestMtimeMs <= unusedCutoff) {
        unusedSkills.push({
          name: agg.name,
          origin: agg.origin,
          scopes: agg.scopes,
          ageDays: Math.floor((now - agg.newestMtimeMs) / DAY_MS),
          descriptionBytes: agg.descriptionBytes,
        });
      } else {
        unobservedGlobalSkills += 1;
      }
    }

    if (agg.descriptionBytes > DESCRIPTION_LIMIT_BYTES || agg.bodyBytes > BODY_LIMIT_BYTES) {
      oversizedSkills.push({
        name: agg.name,
        origin: agg.origin,
        scopes: agg.scopes,
        descriptionBytes: agg.descriptionBytes,
        bodyBytes: agg.bodyBytes,
      });
    }

    if (agg.globalHashes.size >= 2) {
      const distinctHashes = new Set(agg.globalHashes.values());
      if (distinctHashes.size > 1) {
        driftedDuplicates.push({
          name: agg.name,
          origin: agg.origin,
          harnesses: [...agg.globalHashes.keys()].sort(),
        });
      }
    }
  }

  usedSkills.sort((a, b) => b.invocations - a.invocations || a.name.localeCompare(b.name));
  oversizedSkills.sort((a, b) => (b.descriptionBytes + b.bodyBytes) - (a.descriptionBytes + a.bodyBytes) || a.name.localeCompare(b.name));
  unusedSkills.sort((a, b) => b.descriptionBytes - a.descriptionBytes || b.ageDays - a.ageDays || a.name.localeCompare(b.name));
  driftedDuplicates.sort((a, b) => a.name.localeCompare(b.name));
  brokenSymlinks.sort((a, b) => a.scope.localeCompare(b.scope) || a.name.localeCompare(b.name));

  const harnessStats = Object.values(promptTaxByHarness);
  const maxHarnessSkills = Math.max(0, ...harnessStats.map((h) => h.count));
  const maxHarnessPromptTaxBytes = Math.max(0, ...harnessStats.map((h) => h.descriptionBytes));
  const globalInstalls = harnessStats.reduce((sum, h) => sum + h.count, 0);
  const projectSkills = installs.length - globalInstalls;

  const highTaxHarnesses = Object.entries(promptTaxByHarness)
    .filter(([, h]) => h.descriptionBytes > HARNESS_PROMPT_TAX_LIMIT_BYTES)
    .map(([harness, h]) => ({ harness, count: h.count, descriptionBytes: h.descriptionBytes }));

  return {
    collectedAt: new Date(now).toISOString(),
    observationDays,
    observationReady,
    totals: {
      uniqueSkills: byName.size,
      globalInstalls,
      projectSkills,
      usedInWindow: usedSkills.length,
      invocationsInWindow,
      brokenSymlinks: brokenSymlinks.length,
      oversized: oversizedSkills.length,
      driftedDuplicates: driftedDuplicates.length,
      unused: unusedSkills.length,
      unobservedGlobalSkills,
      maxHarnessSkills,
      maxHarnessPromptTaxBytes,
      highTaxHarnesses: highTaxHarnesses.length,
    },
    inventory: inventory.slice(0, MAX_TRACKED_SKILLS),
    promptTaxByHarness,
    highTaxHarnesses,
    brokenSymlinks: brokenSymlinks.slice(0, MAX_LIST_ITEMS),
    oversizedSkills: oversizedSkills.slice(0, MAX_LIST_ITEMS),
    driftedDuplicates: driftedDuplicates.slice(0, MAX_LIST_ITEMS),
    unusedSkills: unusedSkills.slice(0, MAX_LIST_ITEMS),
    topUsedSkills: usedSkills.slice(0, 15),
  };
}

/** Concise, privacy-safe Self-RSI skill hygiene findings (batched for review, never P0). */
export function skillSprawlFindings(telemetry) {
  if (!telemetry?.totals) return [];
  const findings = [];
  if (telemetry.brokenSymlinks?.length) {
    const names = telemetry.brokenSymlinks.slice(0, 5).map((s) => `${s.scope}:${s.name}`).join(", ");
    findings.push(`Skill hygiene: ${telemetry.totals.brokenSymlinks} broken skill symlink(s): ${names}`);
  }
  if (telemetry.driftedDuplicates?.length) {
    const names = telemetry.driftedDuplicates.slice(0, 5).map((s) => `${s.name} (${s.harnesses.join("/")})`).join(", ");
    findings.push(`Skill hygiene: ${telemetry.totals.driftedDuplicates} drifted duplicate skill(s) across harnesses: ${names}`);
  }
  if (telemetry.oversizedSkills?.length) {
    const names = telemetry.oversizedSkills.slice(0, 5).map((s) => `${s.name} (desc ${s.descriptionBytes}B, body ${Math.round(s.bodyBytes / 1024)}KB)`).join(", ");
    findings.push(`Skill hygiene: ${telemetry.totals.oversized} oversized skill(s): ${names}`);
  }
  if (telemetry.highTaxHarnesses?.length) {
    const parts = telemetry.highTaxHarnesses.map((h) => `${h.harness}=${h.count} skills (${(h.descriptionBytes / 1024).toFixed(1)}KB desc)`).join(", ");
    findings.push(`Skill hygiene: high skill prompt tax: ${parts}`);
  }
  if (telemetry.unusedSkills?.length) {
    const names = telemetry.unusedSkills.slice(0, 5).map((s) => `${s.name} (${s.ageDays}d)`).join(", ");
    findings.push(`Skill hygiene: ${telemetry.totals.unused} unused global skill(s) over 14d: ${names}`);
  }
  return findings;
}
