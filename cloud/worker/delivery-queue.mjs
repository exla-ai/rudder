// Self-healing durable delivery queue for steer and model-switch requests.
// Wraps raw dashboard delivery with strict per-requestId idempotency,
// atomic tmp+rename persistence, and targeted recovery for transient races,
// open menus, and usage limits.

import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { sleep as defaultSleep } from "./utils.mjs";

export const NON_RECOVERABLE_CODES = new Set([
  "chat_closed",
  "not_found",
  "bad_request",
  "permission_prompt",
  "withdrawn",
]);

export const TRANSIENT_CODES = new Set([
  "not_submitted",
  "request_failed",
  "routing_refused",
  "composer_not_empty",
  "turn_did_not_stop",
]);

const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_RETRY_DELAY_MS = 350;
const MAX_IN_MEMORY_RECORDS = 2048;
const SAFE_REQUEST_ID = /^[A-Za-z0-9._-]{1,128}$/;

function recordFile(storeDir, requestId) {
  const safe = SAFE_REQUEST_ID.test(requestId) && !requestId.includes("..")
    ? requestId
    : createHash("sha256").update(requestId).digest("hex");
  return path.join(storeDir, `${safe}.json`);
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // Best-effort cleanup of temp file.
    }
    throw error;
  }
}

function readJsonOrNull(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function isSettledState(state) {
  return state === "delivered" || state === "failed" || state === "queued";
}

function normalizeFailure(raw) {
  if (!raw || typeof raw !== "object") {
    return {
      ok: false,
      status: "failed",
      code: "request_failed",
      error: "empty delivery response",
    };
  }
  const code = raw.withdrawn
    ? "withdrawn"
    : (typeof raw.code === "string" && raw.code
      ? raw.code
      : (raw.error === "withdrawn" ? "withdrawn" : "request_failed"));
  return {
    ...raw,
    ok: false,
    status: raw.status === "refused" ? "refused" : "failed",
    code,
    error: typeof raw.error === "string" && raw.error ? raw.error : `delivery failed (${code})`,
  };
}

function isFallbackSwitched(result) {
  if (result === true) return true;
  if (!result || typeof result !== "object") return false;
  if ("switched" in result) return Boolean(result.switched);
  return true;
}

function cloneRecord(record) {
  if (!record) return null;
  return {
    ...record,
    result: record.result ? { ...record.result } : null,
  };
}

export function createDurableDeliveryQueue({
  deliverRaw,
  dismissMenu = null,
  triggerUsageFallback = null,
  waitTurnSettled = null,
  storeDir = null,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  retryDelayMs = DEFAULT_RETRY_DELAY_MS,
  sleep = defaultSleep,
  log = () => {},
} = {}) {
  if (typeof deliverRaw !== "function") {
    throw new TypeError("createDurableDeliveryQueue requires a deliverRaw function.");
  }
  const maxTries = Math.max(1, Math.floor(Number(maxAttempts) || DEFAULT_MAX_ATTEMPTS));
  const parsedDelay = Number(retryDelayMs);
  const baseDelayMs = Number.isFinite(parsedDelay) && parsedDelay >= 0 ? parsedDelay : DEFAULT_RETRY_DELAY_MS;
  const maxBackoffMs = Math.max(10_000, baseDelayMs * 5);
  const customSleep = sleep !== defaultSleep;

  const inFlight = new Map();
  const records = new Map();

  function remember(record) {
    records.delete(record.requestId);
    records.set(record.requestId, record);
    if (records.size > MAX_IN_MEMORY_RECORDS) {
      for (const [key, entry] of records) {
        if (!inFlight.has(key) && isSettledState(entry.state)) {
          records.delete(key);
          if (records.size <= MAX_IN_MEMORY_RECORDS) break;
        }
      }
    }
  }

  function persist(record) {
    remember(record);
    if (!storeDir) return;
    writeJsonAtomic(recordFile(storeDir, record.requestId), record);
  }

  function getRecord(requestId) {
    const cached = records.get(requestId);
    if (cached) return cached;
    if (!storeDir) return null;
    const disk = readJsonOrNull(recordFile(storeDir, requestId));
    if (disk && disk.requestId === requestId) {
      remember(disk);
      return disk;
    }
    return null;
  }

  // Hydrate previously persisted queue records so restarts preserve idempotency.
  if (storeDir && fs.existsSync(storeDir)) {
    try {
      for (const name of fs.readdirSync(storeDir)) {
        if (!name.endsWith(".json")) continue;
        const disk = readJsonOrNull(path.join(storeDir, name));
        if (disk && typeof disk.requestId === "string" && disk.requestId) {
          remember(disk);
        }
      }
    } catch (error) {
      log(`delivery-queue: could not preload store (${error instanceof Error ? error.message : String(error)})`);
    }
  }

  async function waitMs(ms) {
    if (ms > 0 || customSleep) {
      await sleep(ms);
    }
  }

  function send(project, payload) {
    if (!payload || typeof payload !== "object") {
      throw Object.assign(new Error("delivery payload is required"), { code: "bad_request" });
    }
    const requestId = typeof payload.requestId === "string" && payload.requestId.trim()
      ? payload.requestId.trim()
      : randomUUID();

    // Coalesce concurrent callers sharing the same requestId.
    const active = inFlight.get(requestId);
    if (active) return active.then((res) => ({ ...res }));

    // Return already settled deliveries immediately without double-sending.
    const existing = getRecord(requestId);
    if (existing && isSettledState(existing.state) && existing.result) {
      return Promise.resolve({ ...existing.result });
    }

    const createdAt = existing?.createdAt ?? new Date().toISOString();
    let record = {
      requestId,
      state: "pending",
      taskId: payload.taskId ?? null,
      kind: payload.kind ?? null,
      attempts: 0,
      healedBy: null,
      lastCode: null,
      lastError: null,
      result: null,
      createdAt,
      updatedAt: createdAt,
    };
    persist(record);

    const runPromise = (async () => {
      let currentPayload = { ...payload };
      let attempts = 0;
      let healedBy = null;
      let lastFailure = null;
      let exhausted = false;

      while (attempts < maxTries) {
        attempts += 1;
        record = {
          ...record,
          taskId: currentPayload.taskId ?? null,
          attempts,
          updatedAt: new Date().toISOString(),
        };
        persist(record);

        let raw;
        try {
          raw = await deliverRaw(project, currentPayload);
        } catch (error) {
          raw = {
            ok: false,
            status: "failed",
            code: typeof error?.code === "string" && error.code ? error.code : "request_failed",
            error: error instanceof Error ? error.message : String(error),
          };
        }

        if (raw && raw.status === "delivered") {
          const finalResult = { ...raw, attempts, healedBy };
          record = {
            ...record,
            state: "delivered",
            taskId: currentPayload.taskId ?? null,
            attempts,
            healedBy,
            lastCode: null,
            lastError: null,
            result: finalResult,
            updatedAt: new Date().toISOString(),
          };
          persist(record);
          return finalResult;
        }

        if (raw && raw.status !== "failed" && raw.status !== "refused" && raw.ok !== false) {
          const finalResult = { ...raw, attempts, healedBy };
          record = {
            ...record,
            state: raw.status === "queued" ? "queued" : "delivered",
            taskId: currentPayload.taskId ?? null,
            attempts,
            healedBy,
            lastCode: null,
            lastError: null,
            result: finalResult,
            updatedAt: new Date().toISOString(),
          };
          persist(record);
          return finalResult;
        }

        const failure = normalizeFailure(raw);
        lastFailure = failure;
        record = {
          ...record,
          lastCode: failure.code,
          lastError: failure.error,
          updatedAt: new Date().toISOString(),
        };
        persist(record);

        if (NON_RECOVERABLE_CODES.has(failure.code)) {
          log(`delivery-queue: non-recoverable failure ${failure.code} for ${requestId}`);
          break;
        }

        if (attempts >= maxTries) {
          exhausted = true;
          break;
        }

        if (failure.code === "menu_open") {
          if (typeof dismissMenu === "function") {
            try {
              await dismissMenu(project, currentPayload.taskId);
            } catch (error) {
              log(`delivery-queue: dismissMenu error for ${requestId}: ${error instanceof Error ? error.message : String(error)}`);
            }
          }
          await waitMs(baseDelayMs);
          healedBy = "dismiss_menu";
          continue;
        }

        if (failure.code === "usage_limit") {
          if (typeof triggerUsageFallback !== "function") {
            log(`delivery-queue: usage_limit without fallback handler for ${requestId}`);
            break;
          }
          let fallbackResult = null;
          try {
            fallbackResult = await triggerUsageFallback(project, currentPayload.taskId);
          } catch (error) {
            log(`delivery-queue: triggerUsageFallback error for ${requestId}: ${error instanceof Error ? error.message : String(error)}`);
            break;
          }
          if (!isFallbackSwitched(fallbackResult)) {
            log(`delivery-queue: usage fallback did not switch for ${requestId}`);
            break;
          }
          if (fallbackResult && typeof fallbackResult === "object" && typeof fallbackResult.taskId === "string" && fallbackResult.taskId) {
            currentPayload = { ...currentPayload, taskId: fallbackResult.taskId };
          }
          healedBy = "usage_fallback";
          continue;
        }

        if (TRANSIENT_CODES.has(failure.code)) {
          if (typeof waitTurnSettled === "function") {
            try {
              await waitTurnSettled(project, currentPayload.taskId);
            } catch (error) {
              log(`delivery-queue: waitTurnSettled error for ${requestId}: ${error instanceof Error ? error.message : String(error)}`);
            }
          }
          const backoffMs = Math.min(baseDelayMs * attempts, maxBackoffMs);
          await waitMs(backoffMs);
          healedBy = "retry_after_settle";
          continue;
        }

        // Unknown error code: do not loop on unclassifiable failures.
        log(`delivery-queue: unrecognized failure ${failure.code} for ${requestId}`);
        break;
      }

      const finalResult = {
        ...lastFailure,
        attempts,
        healedBy: null,
        exhausted,
      };
      record = {
        ...record,
        state: "failed",
        taskId: currentPayload.taskId ?? null,
        attempts,
        healedBy: null,
        lastCode: lastFailure.code,
        lastError: lastFailure.error,
        result: finalResult,
        updatedAt: new Date().toISOString(),
      };
      persist(record);
      return finalResult;
    })().finally(() => {
      inFlight.delete(requestId);
    });

    inFlight.set(requestId, runPromise);
    return runPromise;
  }

  function status(requestId) {
    if (typeof requestId !== "string" || !requestId.trim()) return null;
    return cloneRecord(getRecord(requestId.trim()));
  }

  function pendingCount() {
    return inFlight.size;
  }

  return { send, status, pendingCount };
}
