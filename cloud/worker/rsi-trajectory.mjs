import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { rsiRunId } from "./self-rsi-actions.mjs";
import { messageSkills, shellCommand } from "./skill-telemetry.mjs";
import { writeFileAtomic } from "./utils.mjs";

const WINDOW_MS = 30 * 86_400_000;
const MAX_RUNS = 500;
const MAX_EVENTS = 128;
const MAX_SKILLS = 32;
const MODEL = /^[a-z0-9][a-z0-9._:/+-]{0,95}$/i;
const FIXER = /^(?:Objective: )?Self-RSI request [a-f0-9-]{36} for Rudder\./im;
const TOOL_FAMILIES = [
  ["release", /\b(?:npm publish|gh release|release\.mjs stage|npm version)\b/],
  ["deploy", /\b(?:flyctl|fly|netlify|vercel|wrangler|gcloud run) deploy\b/],
  ["build", /\b(?:cargo build|npm (?:run )?build|pnpm (?:run )?build|go build|buck2 build|bazel build|xcodebuild|make)\b/],
  ["test", /\b(?:npm (?:run )?test|pnpm test|node --test|cargo test|go test|pytest|vitest|jest|buck2 test|bazel test)\b/],
  ["dependency", /\b(?:npm (?:ci|install)|pnpm install|pip install|cargo fetch|go mod download)\b/],
  ["review", /\b(?:jj diff|git diff|gh pr (?:diff|view|checks))\b/],
];
const HEAVY = /\b(?:cargo (?:test --workspace|build --release)|npm (?:run build|test)(?:\s*$|\s*[;&|])|bazel (?:build|test) \/\/\.\.\.|buck2 (?:build|test) \/\/\.\.\.)/;
const POLL = /\b(?:gh run view|gh run list|tail -[fn]|flyctl status|ps (?:-p|aux)|kill -0|sleep [0-9]+)\b/;
const AUTH = /\b(?:unauthori[sz]ed|not logged in|authentication (?:failed|required)|invalid credentials|expired (?:access )?token|token (?:has )?expired|E401)\b/i;
const MISSING = /\b(?:command not found|module not found|cannot find (?:module|package)|no module named|ERR_MODULE_NOT_FOUND)\b/i;
const UNAVAILABLE = /model_not_found|model .*?(?:not supported|not available|does not exist)/i;
const hash = (s) => createHash("sha256").update(s).digest("hex").slice(0, 24);

function workflow(command) {
  return TOOL_FAMILIES.find(([, re]) => re.test(command))?.[0];
}

function taskFamily(text) {
  if (/\b(?:docs|documentation|readme|blog)\b/i.test(text)) return "documentation";
  return TOOL_FAMILIES.find(([name]) => new RegExp("\\b" + name + "\\b", "i").test(text))?.[0] ?? "other";
}

function classify(message, runId) {
  const tool = message.role === "tool" ? message.tool : null;
  const event = { ts: message.ts };
  // Identifiers are scoped to the run. Never persist paths, command strings,
  // outputs, chat or task text, provider call IDs or tool arguments.
  const key = (value) => hash(runId + "\0" + value);
  if (tool) {
    if (tool.running || tool.output === null) return null;
    const command = shellCommand(tool);
    const input = command ?? (typeof tool.input === "string" ? tool.input : JSON.stringify(tool.input));
    if (command) {
      event.family = workflow(command);
      event.command = key(command);
      if (POLL.test(command)) event.poll = true;
      if (HEAVY.test(command) && !/\brudder-burst\b/.test(command)) event.localHeavy = true;
    }
    if (input && (/^(?:read|read_file|readfile|view_file|viewfile)$/i.test(tool.name) ||
        (command && /^(?:cat|head|tail|sed -n)\s/.test(command)))) event.read = key(input);
    if (tool.isError) {
      const reason = typeof tool.output === "string" ? tool.output.slice(0, 2048) : "";
      event.failure = AUTH.test(reason) ? "auth_failure" : MISSING.test(reason) ? "missing_dependency"
        : event.family === "build" ? "build_failure" : "tool_failure";
    }
    const skills = messageSkills(message);
    if (skills.length) event.skills = skills.slice(0, 8).map((s) => s.skill);
  } else if (message.kind === "compact") {
    event.compact = true;
  } else if (message.role === "system" && message.kind === "notice" && message.level === "error" &&
      UNAVAILABLE.test(String(message.text).slice(0, 2048))) {
    event.failure = "provider_unavailable";
  } else if (message.role === "user" && /^Completion gate requires verification before stopping/.test(message.text)) {
    event.failure = "verification_retry";
  } else if (message.role === "user" && /^(?:no,? (?:i (?:asked|meant|said)|that['’]s (?:wrong|not what))|that['’]s not what i (?:asked|meant)|you (?:missed|forgot|ignored) (?:the|my))\b/i.test(String(message.text).trim())) {
    event.failure = "user_correction";
  } else return null;
  event.id = key(message.id ?? JSON.stringify(event));
  return event;
}

function summarize(events, task, complete) {
  const skills = new Map();
  const signals = new Map();
  const families = new Map();
  const steps = [];
  const reads = new Map();
  const polls = new Map();
  const failed = new Set();
  let localHeavy = 0;
  function count(map, key) {
    const n = (map.get(key) ?? 0) + 1;
    map.set(key, n);
    return n;
  }
  function signal(kind, fields = {}) {
    const key = kind + "/" + (fields.skill ?? fields.subtype ?? "");
    if (!signals.has(key)) signals.set(key, { kind, count: 0, ...fields });
    signals.get(key).count++;
  }
  for (const event of events) {
    if (event.failure) signal(event.failure);
    if (event.compact) signal("context_compaction");
    if (event.read && count(reads, event.read) >= 3) signal("repeated_read");
    if (event.poll && count(polls, event.command) >= 4) signal("excessive_polling");
    if (event.command && failed.delete(event.command)) signal("command_retry");
    if (event.command && event.failure) failed.add(event.command);
    if (event.localHeavy) localHeavy++;
    if (event.family) {
      count(families, event.family);
      steps.push(event);
    }
    for (const name of event.skills ?? []) {
      if (!skills.has(name)) {
        if (skills.size >= MAX_SKILLS) continue;
        skills.set(name, { name, hash: event.versions?.[name] ?? null, invocations: 0, errors: 0 });
      }
      const skill = skills.get(name);
      if (skill.hash !== (event.versions?.[name] ?? null)) skill.hash = null;
      skill.invocations++;
      if (skill.invocations >= 3) signal("repeated_skill", { skill: name });
      if (event.failure) {
        skill.errors++;
        signal("skill_error", { skill: name });
      }
    }
  }
  // Incomplete trace coverage cannot establish that a skill was missed.
  if (complete && localHeavy && !skills.has("rudder-burst")) signal("missed_skill", { skill: "rudder-burst" });
  // Learn from specific recovery patterns. Three unrelated builds or an
  // identical failing command on a loop are not a new workflow.
  for (let i = 2; i < steps.length; i++) {
    const [first, fix, retry] = steps.slice(i - 2, i + 1);
    if (first.failure && !fix.failure && !retry.failure && first.family === retry.family &&
        first.family !== fix.family && first.command === retry.command) {
      signal("repeated_workflow", { subtype: [first.family, fix.family, retry.family].join("/") });
    }
  }
  const primary = [...families].sort((a, b) => b[1] - a[1])[0]?.[0];
  return { workflow: primary ?? taskFamily(task), skills: [...skills.values()], signals: [...signals.values()] };
}

function runMetrics(agent, record, at) {
  const verified = record?.delivery?.verifiedAt && ["deployed", "verified"].includes(record.delivery.status);
  const failed = agent.status === "failed" || record?.delivery?.status === "failed";
  const success = agent.status === "merged" && !agent.notInTrunk && !record?.delivery?.required ||
    verified && ["done", "review", "merged"].includes(agent.status);
  const outcome = failed ? "failure" : success ? "success" : "unknown";
  const { input, output } = record?.tokens ?? {};
  const tokens = Number.isSafeInteger(input) && input >= 0 && Number.isSafeInteger(output) && output >= 0
    && input + output > 0 ? input + output : null;
  const startedAt = Number.isFinite(agent.createdAt) && agent.createdAt > 0 && agent.createdAt <= at ? agent.createdAt : null;
  const durationMs = outcome !== "unknown" && startedAt ? at - startedAt : null;
  return { startedAt, outcome, tokens, durationMs, costUsd: Number.isFinite(record?.costUsd) && record.costUsd >= 0 ? record.costUsd : null };
}

function optionalJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return null;
  }
}

function startCoverage() {
  return { agents: 0, traces: 0, unavailable: 0, excluded: 0, truncated: 0 };
}

// A bounded sliding window of typed facts lets overlapping scans and restarts
// refine the same trajectory without ever persisting the underlying trace.
export function createTrajectoryTracker({ home, readRecord }) {
  const dir = path.join(home, ".rudder", "self-rsi");
  const file = path.join(dir, "trajectories.json");
  let coverage = startCoverage();
  let runs;

  function restore() {
    if (runs) return;
    const previous = optionalJson(file);
    runs = new Map(previous?.runs.map((row) => [row.runId, row]));
  }

  function observe({ snapshot, agent, messages, projectDir, earlier }, now) {
    restore();
    coverage.agents++;
    const runId = rsiRunId(snapshot.workspaceId, agent.id);
    if (!runId || snapshot.coordinator || agent.parentRunId || agent.id.startsWith("self-rsi-request-") ||
        FIXER.test(agent.task)) {
      coverage.excluded++;
      runs.delete(runId);
      return false;
    }
    if (!messages?.length) {
      if (messages == null) coverage.unavailable++;
      else coverage.excluded++;
      return false;
    }
    const record = projectDir && /^[a-z0-9_-][a-z0-9_.-]*$/i.test(agent.id) ? readRecord(projectDir, agent.id) : null;
    if (FIXER.test(record?.task)) {
      coverage.excluded++;
      runs.delete(runId);
      return false;
    }
    coverage.traces++;
    const previous = runs.get(runId);
    const cutoff = now - WINDOW_MS;
    const events = new Map(previous?.events.filter((e) => e.ts >= cutoff).map((e) => [e.id, e]));
    let at = 0;
    let truncated = Boolean(previous?.truncated);
    let overlapping = false;
    let lastMessageAt = previous?.lastMessageAt ?? 0;
    function walk(list) {
      for (const message of list) {
        if (Number.isFinite(message.ts) && message.ts >= cutoff && message.ts <= now + 60_000) {
          if (message.ts <= previous?.lastMessageAt) overlapping = true;
          lastMessageAt = Math.max(lastMessageAt, message.ts);
          at = Math.max(at, message.ts);
          const event = classify(message, runId);
          if (event) {
            if (event.skills) event.versions = events.get(event.id)?.versions ?? {};
            events.set(event.id, event);
          }
        }
        if (message.subagent?.messages?.length) {
          if (message.subagent.earlier) truncated = true;
          walk(message.subagent.messages);
        }
      }
    }
    walk(messages);
    if (!at) return false;
    if (events.size > MAX_EVENTS || earlier && !overlapping) truncated = true;
    if (truncated) coverage.truncated++;
    const facts = [...events.values()].sort((a, b) => a.ts - b.ts).slice(-MAX_EVENTS);
    at = Math.max(at, previous?.at ?? 0);
    if (Number.isFinite(agent.updatedAt) && agent.updatedAt <= now) at = Math.max(at, agent.updatedAt);
    const harness = ["codex", "claude", "antigravity", "opencode"].includes(agent.backend) ? agent.backend : "unknown";
    const installedCommit = process.env.RUDDER_WORKER_COMMIT;
    const currentCommit = /^[0-9a-f]{40}$/.test(installedCommit) ? installedCommit : null;
    const metrics = runMetrics(agent, record, at);
    // A replay of a completed trace remains evidence for the original build.
    // A run that continues across builds cannot be attributed to either.
    const unchanged = previous && previous.at === at && previous.lastMessageAt === lastMessageAt && previous.outcome === metrics.outcome;
    const commit = !previous ? currentCommit : unchanged || previous.commit === currentCommit ? previous.commit : null;
    runs.set(runId, {
      runId, at, lastMessageAt, harness, model: typeof agent.model === "string" && MODEL.test(agent.model) ? agent.model : null,
      project: hash(snapshot.workspaceId), truncated,
      commit, ...metrics, ...summarize(facts, agent.task, !truncated),
      events: facts,
    });
    return true;
  }

  function finish(now) {
    restore();
    const retained = [...runs.values()].filter((row) => row.at >= now - WINDOW_MS)
      .sort((a, b) => b.at - a.at).slice(0, MAX_RUNS);
    // The inventory scan can lag the transcript. Resolve unknown hashes even
    // for runs that have closed, and never relabel an observed skill upgrade.
    const inventory = optionalJson(path.join(dir, "skills.json"));
    if (inventory?.inventory) {
      const collectedAt = Date.parse(inventory.collectedAt);
      const installed = new Map(inventory.inventory.map((item) => [item.name, item]));
      for (const run of retained) {
        let changed = false;
        for (const event of run.events) {
          if (!event.skills || !(event.ts <= collectedAt)) continue;
          for (const name of event.skills) {
            const item = installed.get(name);
            if (!event.versions[name] && item?.hash && item.modifiedAt <= event.ts) {
              event.versions[name] = item.hash;
              changed = true;
            }
          }
        }
        if (changed) run.skills = summarize(run.events, "", !run.truncated).skills;
      }
    }
    runs = new Map(retained.map((r) => [r.runId, r]));
    writeFileAtomic(file, JSON.stringify({ at: now, coverage, runs: retained }) + "\n");
    coverage = startCoverage();
  }

  return { observe, finish };
}
