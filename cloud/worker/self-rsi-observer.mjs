import path from "node:path";
import { rsiRunId } from "./self-rsi-actions.mjs";
import { writeFileAtomic } from "./utils.mjs";

const RECENT_MS = 60 * 60 * 1000;
const EXAMPLE_LIMIT = 40;
const FILE_READ = /^(?:read|read_file|readfile|view_file|viewfile)$/i;
const MISSING_FILE = /\bENOENT\b|\bno such file or directory\b|^\s*(?:error:\s*)?file (?:not found|does not exist)/im;
const UNSUPPORTED_MODEL = /\bmodel_not_found\b|\b(?:model .*?(?:not supported|does not exist|not available|do not have access)|not supported when using Codex)\b/i;

function addFinding(summary, finding, runId, ts) {
  summary.counts[finding] = (summary.counts[finding] || 0) + 1;
  const evidence = { finding, runId, ts };
  const examples = summary.evidence;
  if (examples.length < EXAMPLE_LIMIT) {
    examples.push(evidence);
  } else if (ts > examples[0].ts) {
    examples[0] = evidence;
  } else {
    return;
  }
  examples.sort((a, b) => a.ts - b.ts);
}

/** Read normalized traces locally. The report carries only counts and typed evidence. */
export function createSelfRsiObserver({ home, log = () => {} }) {
  const reportFile = path.join(home, ".rudder", "self-rsi", "traces.json");
  let summary;

  function observeTrace({ snapshot, agent, messages }, now = Date.now()) {
    summary ??= { agents: 0, traces: 0, unavailable: 0, helperTraces: 0, messages: 0, counts: {}, evidence: [] };
    summary.agents += 1;
    if (!messages) {
      summary.unavailable += 1;
      return;
    }
    if (messages.length) summary.traces += 1;
    inspectMessages(messages, rsiRunId(snapshot.workspaceId, agent.id), now, summary);
  }

  function inspectMessages(messages, runId, now, current) {
    for (const message of messages) {
      current.messages += 1;
      const ts = message.ts;
      // Historical file/tool errors are common. Only report fresh, typed events.
      if (Number.isFinite(ts) && ts >= now - RECENT_MS && ts <= now) {
        const tool = message.tool;
        if (message.role === "tool" && tool?.isError && FILE_READ.test(tool.name) &&
            typeof tool.output === "string" && MISSING_FILE.test(tool.output.slice(0, 2048))) {
          addFinding(current, "agent_file_missing", runId, ts);
        }
        if (message.role === "system" && message.kind === "notice") {
          if (message.stopped) addFinding(current, "trace_turn_stopped", runId, ts);
          if (message.level === "error" && UNSUPPORTED_MODEL.test(String(message.text).slice(0, 512))) {
            addFinding(current, "provider_model_unavailable", runId, ts);
          }
        }
      }
      const helper = message.subagent;
      if (helper?.messages?.length) {
        current.helperTraces += 1;
        inspectMessages(helper.messages, runId, now, current);
      }
    }
  }

  function finishScan(now = Date.now()) {
    const report = { at: now, ...(summary ?? { agents: 0, traces: 0, unavailable: 0, helperTraces: 0, messages: 0, counts: {}, evidence: [] }) };
    summary = null;
    try {
      writeFileAtomic(reportFile, JSON.stringify(report) + "\n");
    } catch (error) {
      log(`self-rsi: could not write trace report (${error.code || "write-error"})`);
    }
  }

  return { observeTrace, finishScan };
}
