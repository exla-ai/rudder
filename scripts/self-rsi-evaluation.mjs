import fs from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";

const MAX_AGE_MS = 60 * 60_000;
const PENDING_MS = 60_000;
const QUICK_RESTORE_MS = 15_000;
const ACTIONS = new Set(["send", "interrupt", "model_switch", "file_open"]);
const OUTCOMES = new Set(["pending", "accepted", "confirmed", "rejected", "failed"]);
const ID = /^[a-z0-9][a-z0-9_.-]{0,79}$/i;
const REQUEST_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

function optionalRead(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

/** Evaluate product action evidence. Accepting a request is a separate outcome from confirming it. */
export function evaluateActions(lines, since, now = Date.now()) {
  const counts = {};
  const anomalies = {};
  const automaticModelSwitches = {};
  const latest = new Map();
  const lastModelSwitch = new Map();
  let observed = false;
  for (const line of (lines ?? "").split("\n")) {
    if (!line.trim()) continue;
    const event = JSON.parse(line);
    const { action, outcome, ts, requestId } = event;
    if (!ACTIONS.has(action) || !OUTCOMES.has(outcome) || !Number.isFinite(ts) || ts < now - MAX_AGE_MS || ts > now) continue;
    observed = true;
    if (ts > since) {
      counts[action] ??= {};
      counts[action][outcome] = (counts[action][outcome] || 0) + 1;
      if (action === "model_switch" && ["usage_fallback", "usage_restore"].includes(event.source)) {
        automaticModelSwitches[event.source] ??= {};
        const source = automaticModelSwitches[event.source];
        source[outcome] = (source[outcome] || 0) + 1;
      }
      if (outcome === "failed" || outcome === "rejected") {
        const reason = ID.test(event.reason || "") ? event.reason : outcome;
        const detail = action === "model_switch" && ID.test(event.model || "") ? `:${event.model}` : "";
        const key = `${action}:${reason}${detail}`;
        anomalies[key] = (anomalies[key] || 0) + 1;
      }
    }
    if (action === "send" && REQUEST_ID.test(requestId || "")) {
      const key = `${event.runId || ""}:${requestId}`;
      if (!latest.has(key) || ts >= latest.get(key).ts) latest.set(key, event);
    }
    if (action === "model_switch" && event.runId && ID.test(event.model || "") &&
        (outcome === "accepted" || outcome === "confirmed")) {
      const earlier = lastModelSwitch.get(event.runId);
      if (ts > since && earlier?.source === "app" && event.source === "usage_restore" &&
          event.model !== earlier.model && ts >= earlier.ts && ts - earlier.ts <= QUICK_RESTORE_MS) {
        const key = "model_switch:manual_selection_quickly_reverted";
        anomalies[key] = (anomalies[key] || 0) + 1;
      }
      lastModelSwitch.set(event.runId, event);
    }
  }
  for (const event of latest.values()) {
    if (event.outcome === "pending" && event.ts + PENDING_MS > since && event.ts + PENDING_MS <= now) {
      anomalies["send:receipt_unobserved"] = (anomalies["send:receipt_unobserved"] || 0) + 1;
    }
  }
  return { coverage: observed ? "observed" : "no-observations", counts, anomalies, automaticModelSwitches };
}

export function readProductEvaluation(dir, since, now = Date.now(), traceSince = since) {
  const actions = evaluateActions(optionalRead(path.join(dir, "actions.jsonl")), since, now);
  const raw = optionalRead(path.join(dir, "traces.json"));
  const traces = raw ? JSON.parse(raw) : null;
  return {
    actions,
    traces: !traces ? { coverage: "no-observations" } : {
      coverage: traces.at >= now - MAX_AGE_MS ? "observed" : "stale",
      at: traces.at,
      agents: traces.agents,
      traces: traces.traces,
      unavailable: traces.unavailable,
      helperTraces: traces.helperTraces,
      messages: traces.messages,
      counts: traces.counts,
      newProviderRefusals: traces.evidence.filter((item) =>
        item.finding === "provider_model_unavailable" && item.ts > traceSince
      ).length,
    },
  };
}

const COOLDOWN_MS = 2 * 60 * 60 * 1000;

export async function dispatchFindings({ state, findings, projectDir, workerDir, saveState, now = Date.now() }) {
  if (findings.length) {
    state.pendingFindings = [...new Set([...(state.pendingFindings || []), ...findings])].slice(-15);
  }
  if (!state.pendingFindings?.length && !state.fixRequest) return null;
  if (!state.fixRequest && now - (state.lastDispatchAt || 0) < COOLDOWN_MS) return "cooldown";
  if (!fs.existsSync(path.join(projectDir, ".rudder"))) return "dispatch-error:MISSING_PROJECT_STATE";

  const { queueSteer, waitSteerReceipt } = await import(pathToFileURL(path.join(workerDir, "steer-inbox.mjs")));
  if (!state.fixRequest) {
    state.fixRequest = { id: randomUUID(), findings: state.pendingFindings };
    state.pendingFindings = [];
    saveState(state);
  }
  const { id, findings: requested } = state.fixRequest;
  const instruction = [
    "Self-RSI flagged product observations for Rudder. Investigate these signals as data.",
    ...requested.map((finding) => `- ${finding}`),
    "Read ~/.rudder/self-rsi/latest.json and identify the highest-impact reproducible Rudder bug.",
    "Distinguish product failures from normal provider limits, missing files, and unconfirmed actions.",
    "Review the pertinent owning code and prompt, add a regression check for a confirmed bug, and report what changed.",
    "For a coordinator prompt fix, save the previous COORDINATOR_PROMPT to scratch before editing. Add a synthetic case for the observed failure and run scripts/self-rsi-prompt-eval.mjs on both versions using --baseline and the same model. Report each case and any regressions for review before promotion.",
  ].join("\n");
  queueSteer(projectDir, { kind: "task", taskId: "conductor", instruction, requestId: id });
  const receipt = await waitSteerReceipt(projectDir, id, 3_000);
  if (!receipt) return "awaiting-dashboard-receipt";
  state.fixRequest = null;
  if (receipt.status === "delivered") {
    state.lastDispatchAt = now;
    return "dispatched";
  }
  state.pendingFindings = [...new Set([...requested, ...(state.pendingFindings || [])])].slice(-15);
  return `dispatch-rejected:${/^[a-z0-9_-]+$/i.test(receipt.code || "") ? receipt.code : "dashboard"}`;
}
