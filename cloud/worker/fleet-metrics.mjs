// Pure deterministic, zero-LLM fleet KPI collector for Rudder Cloud homes.
// Produces privacy-safe aggregates only: counts, rates, filenames, byte sizes,
// and error codes. Never emits secrets, tokens, emails, or raw prompt text.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { pidAlive } from "./agent-status.mjs";
import { collectSkillTelemetry } from "./skill-telemetry.mjs";
import { toMillis } from "./utils.mjs";

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
const DEFAULT_WINDOW_MS = 7 * DAY_MS;
const STUCK_RUN_MS = 2 * HOUR_MS;
const STALE_WORKSPACE_MS = DAY_MS;
const TOP_ERROR_LIMIT = 10;

const LIVE_STATUSES = new Set(["running", "steering", "verifying", "created"]);
const SETTLED_ACTION_OUTCOMES = new Set(["accepted", "confirmed", "failed", "rejected"]);
const FAILED_ACTION_OUTCOMES = new Set(["failed", "rejected"]);
const SAFE_CODE_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const BUCKET_HASH_RE = /-[0-9a-f]{8,}$/i;
const FIXER_TASK_RE = /^Self-RSI request [a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12} for Rudder\./m;

const CONTEXT_FILE_LIMITS = [
  { file: "RUDDER.md", limitBytes: 4096 },
  { file: "AGENTS.md", limitBytes: 16384 },
  { file: "CLAUDE.md", limitBytes: 16384 },
];

function safeReaddir(dir, withFileTypes = false) {
  try {
    return fs.readdirSync(dir, withFileTypes ? { withFileTypes: true } : undefined);
  } catch {
    return [];
  }
}

function safeStat(file) {
  try {
    return fs.statSync(file);
  } catch {
    return null;
  }
}

function safeReadJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function sanitizeErrorCode(receipt) {
  if (receipt?.withdrawn === true) return "withdrawn";
  if (typeof receipt?.code === "string") {
    const code = receipt.code.trim();
    if (SAFE_CODE_RE.test(code)) return code;
  }
  if (typeof receipt?.error === "string") {
    const err = receipt.error.trim();
    if (SAFE_CODE_RE.test(err)) return err;
    if (/withdrawn/i.test(err)) return "withdrawn";
    if (/not running/i.test(err)) return "not_running";
    if (/timed?\s*out|timeout/i.test(err)) return "timeout";
    if (/usage limit/i.test(err)) return "usage_limit";
    if (/permission/i.test(err)) return "permission_denied";
    if (/not found/i.test(err)) return "not_found";
  }
  return "unknown_error";
}

function isAutoShipPolicy(policy) {
  if (!policy || typeof policy !== "object") return false;
  if (policy.tier1AutoShip === true || policy.autoShip === true || policy.auto_ship === true) return true;
  if (policy.autoShip && typeof policy.autoShip === "object" && policy.autoShip.enabled === true) return true;
  if (policy.ship && typeof policy.ship === "object" && (policy.ship.auto === true || policy.ship.enabled === true)) return true;
  const mode = String(policy.mode || policy.autonomy || policy.shipMode || "").trim().toLowerCase();
  return mode === "auto-ship" || mode === "auto_ship" || mode === "autoship";
}

function isFixerRun(runId, record) {
  if (typeof runId === "string" && runId.startsWith("self-rsi-request-")) return true;
  return FIXER_TASK_RE.test(String(record?.task ?? ""));
}

function isBucketDir(dirPath, dirName) {
  if (fs.existsSync(path.join(dirPath, ".jj")) || fs.existsSync(path.join(dirPath, ".git"))) return false;
  if (fs.existsSync(`${dirPath}.fork`)) return false;
  if (fs.existsSync(path.join(dirPath, ".warm"))) return true;
  if (BUCKET_HASH_RE.test(dirName)) return true;
  const children = safeReaddir(dirPath, true);
  for (let i = 0; i < Math.min(children.length, 32); i += 1) {
    const child = children[i];
    if (!child.isDirectory() || child.name.startsWith(".") || child.name.endsWith(".fork")) continue;
    const childPath = path.join(dirPath, child.name);
    if (fs.existsSync(path.join(childPath, ".jj")) || fs.existsSync(path.join(childPath, ".git")) || fs.existsSync(`${childPath}.fork`)) {
      return true;
    }
  }
  return false;
}

function listProjectWorkspaces(projectDir, limit) {
  const wsRoot = path.join(projectDir, ".rudder-workspaces");
  const top = safeReaddir(wsRoot, true);
  const workspaces = [];
  for (const entry of top) {
    if (workspaces.length >= limit) break;
    if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name.endsWith(".fork")) continue;
    const entryPath = path.join(wsRoot, entry.name);
    if (isBucketDir(entryPath, entry.name)) {
      for (const child of safeReaddir(entryPath, true)) {
        if (workspaces.length >= limit) break;
        if (!child.isDirectory() || child.name.startsWith(".") || child.name.endsWith(".fork")) continue;
        workspaces.push({ name: child.name, dir: path.join(entryPath, child.name) });
      }
    } else {
      workspaces.push({ name: entry.name, dir: entryPath });
    }
  }
  return workspaces;
}

function readSteerReceipts(projectDir, cutoff, limit, errorCounts) {
  const dir = path.join(projectDir, ".rudder", "steer-receipts");
  const names = safeReaddir(dir).filter((name) => name.endsWith(".json"));
  if (!names.length) return { total: 0, delivered: 0, failed: 0 };

  // Bound stat work so huge directories never stall collection.
  const statBudget = Math.min(names.length, Math.max(limit * 4, limit));
  const candidates = [];
  for (let i = 0; i < statBudget; i += 1) {
    const file = path.join(dir, names[i]);
    const st = safeStat(file);
    if (!st || !st.isFile()) continue;
    if (st.mtimeMs < cutoff) continue;
    candidates.push({ file, mtimeMs: st.mtimeMs });
  }
  if (candidates.length > limit) {
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    candidates.length = limit;
  }

  let total = 0;
  let delivered = 0;
  let failed = 0;
  for (const { file, mtimeMs } of candidates) {
    const receipt = safeReadJson(file);
    if (!receipt || typeof receipt !== "object") continue;
    const ts = toMillis(receipt.ts) ?? toMillis(receipt.at) ?? mtimeMs;
    if (ts < cutoff) continue;
    if (receipt.status === "delivered") {
      total += 1;
      delivered += 1;
    } else if (receipt.status === "failed" || receipt.status === "refused") {
      total += 1;
      failed += 1;
      const code = sanitizeErrorCode(receipt);
      errorCounts.set(code, (errorCounts.get(code) || 0) + 1);
    }
  }
  return { total, delivered, failed };
}

function readActionsMetrics(homeDir, cutoff, now) {
  const file = path.join(homeDir, ".rudder", "self-rsi", "actions.jsonl");
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return { modelSwitchTotal: 0, modelSwitchFailed: 0, fileOpenTotal: 0, fileOpenFailed: 0 };
  }
  let modelSwitchTotal = 0;
  let modelSwitchFailed = 0;
  let fileOpenTotal = 0;
  let fileOpenFailed = 0;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    const ts = Number(event?.ts);
    if (!Number.isFinite(ts) || ts < cutoff || ts > now) continue;
    if (!SETTLED_ACTION_OUTCOMES.has(event.outcome)) continue;
    if (event.action === "model_switch") {
      modelSwitchTotal += 1;
      if (FAILED_ACTION_OUTCOMES.has(event.outcome)) modelSwitchFailed += 1;
    } else if (event.action === "file_open") {
      fileOpenTotal += 1;
      if (FAILED_ACTION_OUTCOMES.has(event.outcome)) fileOpenFailed += 1;
    }
  }
  return { modelSwitchTotal, modelSwitchFailed, fileOpenTotal, fileOpenFailed };
}

// Only the monitor's aggregate projection can cross the RPC. Never load
// trajectory events, evidence IDs, requests or experiment inputs here.
function readSelfRsiDashboard(homeDir) {
  const file = path.join(homeDir, ".rudder", "self-rsi", "dashboard.json");
  if (!fs.existsSync(file)) return null;
  const data = JSON.parse(fs.readFileSync(file, "utf8"));
  const { at, windowDays, coverage, outcomes, trend, candidates, skills, benchmarks, experiments, autonomy } = data;
  if (!Number.isFinite(at) || ![trend, candidates, skills, benchmarks, experiments].every(Array.isArray)) {
    throw new Error("Invalid Self-RSI dashboard report");
  }
  return { at, windowDays, coverage, outcomes, trend, candidates, skills, benchmarks, experiments, autonomy };
}

function readBatchedCandidateCount(homeDir) {
  const file = path.join(homeDir, ".rudder", "self-rsi", "batched-candidates.json");
  const parsed = safeReadJson(file);
  if (Array.isArray(parsed)) return parsed.length;
  if (Array.isArray(parsed?.candidates)) return parsed.candidates.length;
  return 0;
}

export function collectFleetMetrics({
  homeDir = os.homedir(),
  codeDir = "/workspace/code",
  windowMs = DEFAULT_WINDOW_MS,
  now = Date.now(),
  maxFilesPerProject = 400,
  alive = pidAlive,
} = {}) {
  const effectiveWindowMs = Math.max(1, Number(windowMs) || DEFAULT_WINDOW_MS);
  const limit = Math.max(1, Number(maxFilesPerProject) || 400);
  const cutoff = now - effectiveWindowMs;

  let steerTotal = 0;
  let steerDelivered = 0;
  let steerFailed = 0;
  const steerErrorCounts = new Map();

  const oversizedFiles = [];
  let staleWorkspaces = 0;
  let totalWorkspaces = 0;
  let zombieRuns = 0;

  let activeProjects = 0;
  let autoShipProjects = 0;
  let runsInWindow = 0;
  let stuckRuns = 0;

  let fixerRunsInWindow = 0;
  let stuckFixers = 0;

  const projectEntries = safeReaddir(codeDir, true);
  for (const entry of projectEntries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const project = entry.name;
    const projectDir = path.join(codeDir, project);
    const rudderDir = path.join(projectDir, ".rudder");

    // 1. Oversized context files (checked for every project directory).
    for (const { file, limitBytes } of CONTEXT_FILE_LIMITS) {
      const st = safeStat(path.join(projectDir, file));
      if (st && st.isFile() && st.size > limitBytes) {
        oversizedFiles.push({ project, file, bytes: st.size, limitBytes });
      }
    }

    const hasRudder = Boolean(safeStat(rudderDir)?.isDirectory());
    let projectActive = false;

    // 2. Policy / auto-ship check.
    if (hasRudder) {
      const policy = safeReadJson(path.join(rudderDir, "policy.json"));
      if (isAutoShipPolicy(policy)) autoShipProjects += 1;
    }

    // 3. Steer receipts.
    if (hasRudder) {
      const steer = readSteerReceipts(projectDir, cutoff, limit, steerErrorCounts);
      steerTotal += steer.total;
      steerDelivered += steer.delivered;
      steerFailed += steer.failed;
      if (steer.total > 0) projectActive = true;
    }

    // 4. Runs (autonomy, zombies, stuck runs, fixers) + active workspace map.
    const activeRunIds = new Set();
    const activeWorkspacePaths = new Set();
    const runUpdatedById = new Map();
    const runUpdatedByPath = new Map();

    if (hasRudder) {
      const runsDir = path.join(rudderDir, "runs");
      const runDirs = safeReaddir(runsDir, true).filter((e) => e.isDirectory()).slice(0, limit);
      for (const runEntry of runDirs) {
        const runId = runEntry.name;
        const runFile = path.join(runsDir, runId, "run.json");
        const st = safeStat(runFile);
        if (!st || !st.isFile()) continue;
        const record = safeReadJson(runFile);
        if (!record || typeof record !== "object") continue;

        const status = String(record.status || "");
        const isLiveStatus = LIVE_STATUSES.has(status);
        const pid = record.process?.pid;
        const hasPid = Number.isInteger(pid) && pid > 0;
        const isZombie = status === "orphaned" || (isLiveStatus && hasPid && !alive(pid));
        if (isZombie) zombieRuns += 1;

        const updatedAt = toMillis(record.updatedAt);
        const createdAt = toMillis(record.createdAt);
        const runTs = updatedAt ?? createdAt ?? st.mtimeMs;
        const inWindow = runTs >= cutoff;

        if (inWindow) {
          runsInWindow += 1;
          projectActive = true;
        }
        if (isLiveStatus && !isZombie) {
          projectActive = true;
          activeRunIds.add(runId);
          if (typeof record.workspace?.path === "string" && record.workspace.path) {
            activeWorkspacePaths.add(path.resolve(record.workspace.path));
          }
        }
        if (updatedAt !== null) {
          runUpdatedById.set(runId, updatedAt);
          if (typeof record.workspace?.path === "string" && record.workspace.path) {
            runUpdatedByPath.set(path.resolve(record.workspace.path), updatedAt);
          }
        }

        const isStuck = isLiveStatus && (
          now - st.mtimeMs > STUCK_RUN_MS ||
          (updatedAt !== null && now - updatedAt > STUCK_RUN_MS)
        );
        if (isStuck) stuckRuns += 1;

        if (isFixerRun(runId, record)) {
          if (inWindow) fixerRunsInWindow += 1;
          if (isStuck) stuckFixers += 1;
        }
      }
    }

    if (projectActive) activeProjects += 1;

    // 5. Workspaces health.
    const workspaces = listProjectWorkspaces(projectDir, limit);
    for (const ws of workspaces) {
      const st = safeStat(ws.dir);
      if (!st) continue;
      totalWorkspaces += 1;
      const resolved = path.resolve(ws.dir);
      if (activeRunIds.has(ws.name) || activeWorkspacePaths.has(resolved)) continue;
      const matchedUpdated = runUpdatedByPath.get(resolved) ?? runUpdatedById.get(ws.name) ?? 0;
      const lastTouched = Math.max(st.mtimeMs, matchedUpdated);
      if (now - lastTouched > STALE_WORKSPACE_MS) {
        staleWorkspaces += 1;
      }
    }
  }

  oversizedFiles.sort((a, b) => b.bytes - a.bytes || a.project.localeCompare(b.project) || a.file.localeCompare(b.file));

  const topSteerErrors = [...steerErrorCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, TOP_ERROR_LIMIT)
    .map(([error, count]) => ({ error, count }));

  const actions = readActionsMetrics(homeDir, cutoff, now);
  const skills = collectSkillTelemetry({ homeDir, codeDir, now });
  const steerSuccessRate = steerTotal > 0 ? steerDelivered / steerTotal : null;
  const modelSwitchSuccessRate = actions.modelSwitchTotal > 0
    ? (actions.modelSwitchTotal - actions.modelSwitchFailed) / actions.modelSwitchTotal
    : null;

  return {
    collectedAt: new Date(now).toISOString(),
    windowHours: Math.round((effectiveWindowMs / HOUR_MS) * 100) / 100,
    delivery: {
      steerTotal,
      steerDelivered,
      steerFailed,
      steerSuccessRate,
      topSteerErrors,
      modelSwitchTotal: actions.modelSwitchTotal,
      modelSwitchFailed: actions.modelSwitchFailed,
      modelSwitchSuccessRate,
      fileOpenTotal: actions.fileOpenTotal,
      fileOpenFailed: actions.fileOpenFailed,
    },
    contextHealth: {
      oversizedFiles,
      staleWorkspaces,
      totalWorkspaces,
      zombieRuns,
    },
    autonomy: {
      activeProjects,
      autoShipProjects,
      runsInWindow,
      stuckRuns,
    },
    selfRsi: {
      ...readSelfRsiDashboard(homeDir),
      fixerRunsInWindow,
      stuckFixers,
      batchedEvalCandidates: readBatchedCandidateCount(homeDir),
    },
    skills: {
      observationDays: skills.observationDays,
      observationReady: skills.observationReady,
      totals: skills.totals,
      highTaxHarnesses: skills.highTaxHarnesses,
      brokenSymlinks: skills.brokenSymlinks.slice(0, 5),
      oversizedSkills: skills.oversizedSkills.slice(0, 5),
      driftedDuplicates: skills.driftedDuplicates.slice(0, 5),
      unusedSkills: skills.unusedSkills.slice(0, 5),
      topUsedSkills: skills.topUsedSkills.slice(0, 5),
    },
  };
}

function formatPct(rate) {
  return typeof rate === "number" && Number.isFinite(rate) ? `${(rate * 100).toFixed(1)}%` : "n/a";
}

export function formatFleetMetricsSummary(metrics) {
  const delivery = metrics?.delivery ?? {};
  const ctx = metrics?.contextHealth ?? {};
  const autonomy = metrics?.autonomy ?? {};
  const selfRsi = metrics?.selfRsi ?? {};
  const skillTotals = metrics?.skills?.totals ?? {};
  const hours = metrics?.windowHours ?? 0;

  const topErr = Array.isArray(delivery.topSteerErrors) && delivery.topSteerErrors.length
    ? `, top error: ${delivery.topSteerErrors[0].error}=${delivery.topSteerErrors[0].count}`
    : "";
  const modelOk = (delivery.modelSwitchTotal ?? 0) - (delivery.modelSwitchFailed ?? 0);
  const maxTaxKb = ((skillTotals.maxHarnessPromptTaxBytes ?? 0) / 1024).toFixed(1);

  return [
    `Fleet KPIs (${hours}h): steer ${formatPct(delivery.steerSuccessRate)} (${delivery.steerDelivered ?? 0}/${delivery.steerTotal ?? 0}${topErr}), model switches ${formatPct(delivery.modelSwitchSuccessRate)} (${modelOk}/${delivery.modelSwitchTotal ?? 0}), file opens ${delivery.fileOpenTotal ?? 0} (${delivery.fileOpenFailed ?? 0} failed)`,
    `Context health: ${ctx.oversizedFiles?.length ?? 0} oversized files, ${ctx.staleWorkspaces ?? 0}/${ctx.totalWorkspaces ?? 0} stale workspaces, ${ctx.zombieRuns ?? 0} zombie runs`,
    `Autonomy: ${autonomy.activeProjects ?? 0} active projects (${autonomy.autoShipProjects ?? 0} auto-ship), ${autonomy.runsInWindow ?? 0} runs (${autonomy.stuckRuns ?? 0} stuck), Self-RSI ${selfRsi.fixerRunsInWindow ?? 0} fixers (${selfRsi.stuckFixers ?? 0} stuck, ${selfRsi.batchedEvalCandidates ?? 0} batched evals)`,
    `Skills: ${skillTotals.uniqueSkills ?? 0} unique (${skillTotals.usedInWindow ?? 0} used / ${skillTotals.invocationsInWindow ?? 0} calls), max prompt tax ${maxTaxKb} KB, ${skillTotals.brokenSymlinks ?? 0} broken, ${skillTotals.oversized ?? 0} oversized, ${skillTotals.driftedDuplicates ?? 0} drifted, ${skillTotals.unused ?? 0} unused`,
  ].join("\n");
}
