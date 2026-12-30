import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { readSteerReceipt } from "./steer-inbox.mjs";

const MAX_BYTES = 1024 * 1024;
const MAX_PENDING = 128;
const MAX_SEEN = 1024;
const PENDING_MS = 30 * 60_000;
const REQUEST_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
const REJECTION_CODES = new Set([
  "menu_open", "permission_prompt", "rate_limit_prompt", "goal_menu", "composer_not_empty",
  "chat_closed", "not_found", "usage_limit", "signed_out", "refused", "routing_refused", "bad_request", "project_unavailable",
  "interrupt_prompt_open", "interrupt_terminal_required", "withdrawn",
]);
const FILE_CODES = new Set(["denied", "invalid", "missing", "changed", "large", "busy", "unsupported"]);
const DELIVERY_FAILURE_CODES = new Set(["turn_did_not_stop", "not_submitted", "agent_exited", "dashboard_unavailable"]);

// Keeps dashboard-only evidence off the public app RPC response.
export const RSI_RECEIPT = Symbol("self-RSI receipt");

export function rsiRunId(workspaceId, runId) {
  if (!workspaceId || !runId || typeof workspaceId !== "string" || typeof runId !== "string") return undefined;
  return createHash("sha256").update(workspaceId).update("\0").update(runId).digest("hex").slice(0, 24);
}

function rpcAction(method, params) {
  if (method === "send") return "send";
  if (method === "keys" && typeof params.keys === "string" && params.keys.trim().toLowerCase() === "esc") return "interrupt";
  if (method === "agentModel" || method === "agentHarness") return "model_switch";
  if (method === "projectFiles" && params.request?.operation === "read") return "file_open";
  if (method === "fileRef" && params.request?.download !== true) return "file_open";
  return null;
}

function failure(action, code, reason) {
  if (action === "file_open" && FILE_CODES.has(code)) return { outcome: "failed", reason: code };
  if (REJECTION_CODES.has(code)) return { outcome: "rejected", reason: code };
  return { outcome: "failed", reason: DELIVERY_FAILURE_CODES.has(code) ? code : reason };
}

function receiptResult(action, result) {
  if (result?.answered === true) return { outcome: "accepted", reason: "answer_sent" };
  if (result?.status === "delivered") {
    const evidence = result[RSI_RECEIPT]?.evidence ?? result.evidence;
    if (action === "send" && evidence === "transcript_observed") {
      return { outcome: "confirmed", reason: "transcript_observed" };
    }
    // Raw writes, queued model changes and other dashboard operations share
    // the delivered status without proof of their effect.
    return { outcome: "accepted", reason: action === "interrupt" ? "escape_receipt" : "delivery_receipt" };
  }
  if (result?.status === "failed" || result?.status === "refused" || result?.ok === false) {
    return failure(action, result.withdrawn ? "withdrawn" : result.code, "dashboard_refused");
  }
  if (result?.status === "queued") return { outcome: "pending", reason: "receipt_pending" };
  return { outcome: "pending", reason: "receipt_unavailable" };
}

function retainRecent(file, size, maxBytes) {
  // Keep complete recent rows. A reader sees either the old file or the
  // replacement, never a file truncated in place.
  const data = Buffer.alloc(Math.min(size, Math.floor(maxBytes / 2)));
  const descriptor = fs.openSync(file, "r");
  let length;
  try {
    length = fs.readSync(descriptor, data, 0, data.length, size - data.length);
  } finally {
    fs.closeSync(descriptor);
  }
  const newline = data.indexOf(10);
  const recent = newline < 0 || newline >= length ? Buffer.alloc(0) : data.subarray(newline + 1, length);
  const next = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(next, recent, { mode: 0o600 });
  fs.renameSync(next, file);
}

/** Receipts for app actions, written on the home under the user's private
 * Self-RSI directory. The supervisor is the only writer. */
export function createSelfRsiActions({ home, projectDir, log, enabled, maxBytes = MAX_BYTES }) {
  const dir = path.join(home, ".rudder", "self-rsi");
  const file = path.join(dir, "actions.jsonl");
  const pending = new Map();
  const seen = new Map();
  let writeError;
  function append(row) {
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const line = `${JSON.stringify(row)}\n`;
      const size = fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0;
      if (size > 0 && size + Buffer.byteLength(line) > maxBytes) retainRecent(file, size, maxBytes);
      fs.appendFileSync(file, line, { mode: 0o600 });
      writeError = undefined;
      return true;
    } catch (error) {
      const code = error.code || error.name;
      if (writeError !== code) log(`self-RSI actions: could not record an observation (${code})`);
      writeError = code;
      return false;
    }
  }

  function emit(key, event, result, ts = Date.now()) {
    const observation = `${result.outcome}:${result.reason}`;
    const previous = seen.get(key);
    if (previous === observation || (result.outcome === "pending" && previous && !previous.startsWith("pending:"))) return true;
    if (!append({ ts, ...event, ...result })) return false;
    if (key) {
      seen.delete(key);
      seen.set(key, observation);
      if (seen.size > MAX_SEEN) seen.delete(seen.keys().next().value);
    }
    return true;
  }

  return {
    async observeRpc(method, params, dispatch, source = "app") {
      const action = rpcAction(method, params);
      if (!action || !enabled()) return dispatch();
      const event = { action, runId: rsiRunId(params.workspaceId, params.runId || params.request?.runId) };
      if (action === "model_switch") {
        event.source = source;
        if (typeof params.model === "string" && MODEL_ID.test(params.model)) event.model = params.model;
      }
      let result;
      try {
        result = await dispatch();
      } catch (error) {
        const requestId = typeof params.requestId === "string" && REQUEST_ID.test(params.requestId) ? params.requestId : undefined;
        emit(requestId && `${params.workspaceId}:${action}:${requestId}`, { ...event, requestId }, failure(action, error?.code, "request_failed"));
        throw error;
      }
      if (action === "file_open") {
        // A revision recheck happens in the background while the file is open.
        if (params.request?.knownRevision === undefined) emit(null, event, { outcome: "confirmed", reason: "file_read" });
        return result;
      }
      const request = result?.[RSI_RECEIPT]?.requestId || result?.requestId || params.requestId;
      const requestId = typeof request === "string" && REQUEST_ID.test(request) ? request : undefined;
      const key = requestId && `${params.workspaceId}:${action}:${requestId}`;
      const observation = receiptResult(action, result);
      const receiptEvent = { ...event, requestId };
      emit(key, receiptEvent, observation);
      if (key && result?.status === "queued") {
        const repo = projectDir(params.workspaceId);
        if (repo && !pending.has(key) && (!seen.has(key) || seen.get(key).startsWith("pending:"))) {
          pending.set(key, { repo, event: receiptEvent, expires: Date.now() + PENDING_MS });
          if (pending.size > MAX_PENDING) pending.delete(pending.keys().next().value);
        }
      } else if (key) {
        pending.delete(key);
      }
      return result;
    },
    pollReceipts(now = Date.now()) {
      for (const [key, item] of pending) {
        const receipt = readSteerReceipt(item.repo, item.event.requestId);
        const recorded = receipt && emit(key, item.event, receiptResult(item.event.action, receipt), now);
        if (recorded || now >= item.expires) pending.delete(key);
      }
    },
  };
}
