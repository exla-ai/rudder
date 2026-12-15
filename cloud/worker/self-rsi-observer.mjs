import fs from "node:fs";
import path from "node:path";
import { rsiRunId } from "./self-rsi-actions.mjs";
import { createTrajectoryTracker } from "./rsi-trajectory.mjs";
import { createSkillUsageTracker } from "./skill-telemetry.mjs";
import { writeFileAtomic } from "./utils.mjs";

const RECENT_MS = 60 * 60 * 1000;
const EXAMPLE_LIMIT = 40;
const FINDING_LIMIT = 500;
const FILE_READ = /^(?:read|read_file|readfile|view_file|viewfile)$/i;
const MISSING_FILE = /\bENOENT\b|\bno such file or directory\b|^\s*(?:error:\s*)?file (?:not found|does not exist)/im;
const UNSUPPORTED_MODEL = /\bmodel_not_found\b|\b(?:model .*?(?:not supported|does not exist|not available|do not have access)|not supported when using Codex)\b/i;

/** Read normalized traces locally. The report carries only counts and typed evidence. */
export function createSelfRsiObserver({ home, readRecord, log = () => {} }) {
  const reportFile = path.join(home, ".rudder", "self-rsi", "traces.json");
  const trajectories = createTrajectoryTracker({ home, readRecord });
  const skillUsage = createSkillUsageTracker({ home, log });
  // Findings from the last hour, keyed by type, run and message time. A scan
  // reads only each agent's newest messages and the monitor reads only the
  // latest report, so a finding stays here after its message leaves that
  // window. One common finding type cannot push out another's evidence.
  const recent = new Map();
  let restored = false;
  let scan;

  function addFinding(finding, runId, ts, firstSeenAt) {
    const key = `${finding}:${runId}:${ts}`;
    if (!recent.has(key)) recent.set(key, { finding, runId, ts, firstSeenAt });
  }

  // A restarted worker keeps the findings its last report already held.
  function restore() {
    restored = true;
    let report;
    try {
      report = JSON.parse(fs.readFileSync(reportFile, "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") log(`self-rsi: could not read the last trace report (${error.code || "parse-error"})`);
      return;
    }
    for (const item of report.evidence) addFinding(item.finding, item.runId, item.ts, item.firstSeenAt);
  }

  function observeTrace(trace, now = Date.now()) {
    const { snapshot, agent, messages } = trace;
    if (!restored) restore();
    scan ??= { agents: 0, traces: 0, unavailable: 0, helperTraces: 0, messages: 0 };
    scan.agents += 1;
    const eligible = trajectories.observe(trace, now);
    if (!messages) {
      scan.unavailable += 1;
      return;
    }
    if (messages.length) scan.traces += 1;
    if (!eligible) return;
    const runId = rsiRunId(snapshot.workspaceId, agent.id);
    inspectMessages(messages, runId, now);
    skillUsage.observeMessages(messages, runId, now);
  }

  function inspectMessages(messages, runId, now) {
    for (const message of messages) {
      scan.messages += 1;
      const ts = message.ts;
      // Historical file/tool errors are common. Only report fresh, typed events.
      if (Number.isFinite(ts) && ts >= now - RECENT_MS && ts <= now) {
        const tool = message.tool;
        if (message.role === "tool" && tool?.isError && FILE_READ.test(tool.name) &&
            typeof tool.output === "string" && MISSING_FILE.test(tool.output.slice(0, 2048))) {
          addFinding("agent_file_missing", runId, ts);
        }
        if (message.role === "system" && message.kind === "notice") {
          if (message.stopped) addFinding("trace_turn_stopped", runId, ts);
          if (message.level === "error" && UNSUPPORTED_MODEL.test(String(message.text).slice(0, 512))) {
            addFinding("provider_model_unavailable", runId, ts);
          }
        }
      }
      const helper = message.subagent;
      if (helper?.messages?.length) {
        scan.helperTraces += 1;
        inspectMessages(helper.messages, runId, now);
      }
    }
  }

  function finishScan(now = Date.now()) {
    if (!restored) restore();
    const byFinding = {};
    for (const [key, item] of recent) {
      if (!(item.ts >= now - RECENT_MS)) recent.delete(key);
      else {
        // Use the first published scan time so late-arriving trace messages
        // still reach the monitor after it has checked an earlier scan.
        item.firstSeenAt ??= now;
        (byFinding[item.finding] ??= []).push(item);
      }
    }
    const counts = {};
    const evidence = [];
    for (const [finding, items] of Object.entries(byFinding)) {
      items.sort((a, b) => a.ts - b.ts);
      for (const item of items.splice(0, Math.max(0, items.length - FINDING_LIMIT))) {
        recent.delete(`${finding}:${item.runId}:${item.ts}`);
      }
      counts[finding] = items.length;
      evidence.push(...items.slice(-EXAMPLE_LIMIT));
    }
    evidence.sort((a, b) => a.ts - b.ts);
    const report = { at: now, ...(scan ?? { agents: 0, traces: 0, unavailable: 0, helperTraces: 0, messages: 0 }), counts, evidence };
    scan = null;
    try {
      writeFileAtomic(reportFile, JSON.stringify(report) + "\n");
    } catch (error) {
      log(`self-rsi: could not write trace report (${error.code || "write-error"})`);
    }
    skillUsage.flush(now);
    trajectories.finish(now);
  }

  return { observeTrace, finishScan };
}
