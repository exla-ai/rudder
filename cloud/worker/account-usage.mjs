// The provider's subscription allowance and its credentials are independent.
const CLAUDE_WINDOWS = new Map([
  ["five_hour", "session"],
  ["seven_day", "weekly"],
  ["seven_day_overage_included", "weekly"],
]);

export function jsonEvents(text) {
  return text.split("\n").flatMap((line) => {
    try {
      return [JSON.parse(line)];
    } catch {
      return [];
    }
  });
}

function resetTime(epochSeconds) {
  return Number.isFinite(epochSeconds) && epochSeconds > 0 && epochSeconds < 8_640_000_000_000
    ? epochSeconds * 1000
    : null;
}

export function claudeUsageLimit(events) {
  const limit = events.findLast((event) => event?.type === "rate_limit_event")?.rate_limit_info;
  if (limit?.status !== "rejected" || limit.isUsingOverage || limit.overageInUse
      || limit.overageStatus === "allowed" || limit.overageStatus === "allowed_warning") return null;
  const window = CLAUDE_WINDOWS.get(limit.rateLimitType);
  if (window) return { window, resetsAt: resetTime(limit.resetsAt) };
  return null;
}

export function claudeUsageLimitText(detail) {
  if (typeof detail !== "string") return null;
  // Claude Code's own messages. Warnings and model-specific limits don't
  // block the entire account.
  const described = /^you['’]ve hit your (?:(weekly|session) )?limit(?:[. ·]|$)/i.exec(detail);
  if (described && !/^you['’]ve hit your (?:weekly |session )?limit for /i.test(detail)) {
    return { window: described[1]?.toLowerCase() ?? null, resetsAt: null };
  }
  return /^usage limit reached[.!]?$/i.test(detail) ? { window: null, resetsAt: null } : null;
}

// Codex exec --json exposes the CLI's final provider error in turn.failed.
// Do not treat a generic 429, a retry error, or the output of an agent as a cap.
export function codexUsageLimit(events) {
  const detail = events.findLast((event) => event?.type === "turn.failed")?.error?.message;
  return typeof detail === "string" && /^you['’]ve hit your usage limit\./i.test(detail)
    ? { window: null, resetsAt: null }
    : null;
}

// agy prints a failed request as one line:
//   AGY_ERROR: {"short_error":"RESOURCE_EXHAUSTED (code 429): Individual quota
//   reached. Please upgrade your subscription to increase your limits. Resets
//   in 2h29m59s.","status":"RESOURCE_EXHAUSTED","error_code":429,...}
// `message` is the short error without its "STATUS (code N): " prefix.
export function antigravityError(text) {
  const line = /^AGY_ERROR: (\{.*\})$/m.exec(text);
  if (!line) return null;
  let error;
  try {
    error = JSON.parse(line[1]);
  } catch {
    return null;
  }
  const short = String(error?.short_error ?? "");
  return { status: error?.status ?? null, code: error?.error_code ?? null, message: short.replace(/^[A-Z_]+ \(code \d+\): /, "") || short };
}

// A spent Antigravity quota ("Individual quota reached") with the reset agy
// gives as a duration. A capacity error or a plain rate limit is not one.
export function antigravityUsageLimit(error, now = Date.now()) {
  if (error?.status !== "RESOURCE_EXHAUSTED" || !/\bquota reached\b/i.test(error.message)) return null;
  const reset = /\bresets in\s+(?:(\d+)d\s*)?(?:(\d+)h\s*)?(?:(\d+)m\s*)?(?:(\d+)s)?/i.exec(error.message);
  const [, d, h, m, s] = reset ?? [];
  const ms = d || h || m || s
    ? (((Number(d ?? 0) * 24 + Number(h ?? 0)) * 60 + Number(m ?? 0)) * 60 + Number(s ?? 0)) * 1000
    : null;
  return { window: null, resetsAt: ms === null ? null : now + ms };
}

// Antigravity meters its models in pools, each with its own allowance
// (src/usage.ts parseAntigravityQuota names them as agy does). The pools from
// its quota report: [{ name, spent, resetsAt }], resetsAt in milliseconds or
// null; a pool whose reset has passed is no longer spent. Null when the report
// has no pools to go by.
export function antigravityPools(quota, now = Date.now()) {
  if (!quota || quota.error || !quota.pools?.length) return null;
  return quota.pools.map((pool) => {
    const parsed = pool.spent && pool.resetsAt !== null ? Date.parse(pool.resetsAt) : null;
    const resetsAt = Number.isFinite(parsed) ? parsed : null;
    const spent = pool.spent && (resetsAt === null || resetsAt > now);
    return { name: pool.name, spent, resetsAt: spent ? resetsAt : null };
  });
}

// Each pool from `quota` paired with the listed model ids that draw on it.
export function antigravityModelPools(quota, listed, now = Date.now()) {
  const metered = antigravityPools(quota, now);
  if (!metered) return null;
  return metered.map((pool) => ({ ...pool, models: listed.filter((id) => antigravityPoolOf(id, metered) === pool) }));
}

// When every pool is spent, the account works again at the earliest pool reset
// (or null if any spent pool gave no reset time). Null when any pool has room.
export function antigravityAllPoolsLimit(modelPools) {
  if (!modelPools?.length || modelPools.some((pool) => !pool.spent)) return null;
  const resets = modelPools.map((pool) => pool.resetsAt);
  return { window: null, resetsAt: resets.every((at) => at !== null) ? Math.min(...resets) : null };
}

// The pools are named as agy names them: "Gemini" (Neon, Hydrogen, Flash), "Claude and GPT", and
// pools of one model family such as "Gemini 4 Argon". The pool among `pools`
// ([{ name }]) that `model` (an agy model id) draws on, or null when none of
// them is it.
export function antigravityPoolOf(model, pools) {
  const id = String(model || "").toLowerCase();
  if (/^(claude|gpt)/.test(id)) return pools.find((pool) => /claude|gpt/i.test(pool.name)) ?? null;
  // "gemini-4-argon-low" is Argon; the orchestrators are named after theirs,
  // the plain one being Carbon's.
  const family = /^gemini-pro-orchestrator(?:-([a-z]+))?$/.exec(id)?.[1]
    ?? (id === "gemini-pro-orchestrator" ? "carbon" : /^gemini-[\d.]+-([a-z]+)/.exec(id)?.[1]);
  if (!family) return null;
  const own = pools.find((pool) => pool.name.toLowerCase().split(/\s+/).includes(family));
  return own ?? pools.find((pool) => pool.name === "Gemini") ?? null;
}

export function activeUsageLimit(account, now = Date.now()) {
  const limit = account?.usageLimit;
  return limit && (limit.resetsAt === null || limit.resetsAt > now) ? limit : null;
}

// A stored limit can lift before its reset time: a usage reset used here or in
// the provider's own app, or a refill from the provider. The account's own
// quota read decides. Returns the row usable again when that read shows room,
// else null; a failed read decides nothing.
export function liftedAccount(row, quota, now = Date.now()) {
  if (!activeUsageLimit(row, now) || !quota || quota.error || activeUsageLimit(quota, now)) return null;
  const { usageLimit: _, ...rest } = row;
  return { ...rest, ok: true, detail: null };
}

export function routingQuotaCheckFresh(checkedAt, record, now = Date.now()) {
  // The last send can have been rejected after a probe still showed capacity.
  // Native records store both input and lifecycle times in epoch milliseconds.
  const inputAt = Number(record.lastUserInputAt) || 0;
  const failedAt = record.attention === "error" ? Number(record.updatedAt) || 0 : 0;
  return now - checkedAt < 30_000 && checkedAt > Math.max(inputAt, failedAt);
}

export function accountReady(account, now = Date.now()) {
  return !activeUsageLimit(account, now) && (account?.ok === true || account?.signedIn === true && account.usageLimit != null);
}

// Keep the confirmed limit when a later probe is inconclusive. A successful
// request or actual logout replaces the status immediately.
export function checkedAccount(previous, result, now = Date.now()) {
  const confirmed = activeUsageLimit(previous, now);
  if (!confirmed || result.ok || !result.signedIn || result.account !== previous.account) return result;
  const next = result.usageLimit;
  const usageLimit = next?.resetsAt != null && (confirmed.resetsAt === null || next.resetsAt >= confirmed.resetsAt) ? next : confirmed;
  return { ...result, usageLimit };
}

export function applyAccountChecks(configured, latest, checks) {
  return configured.flatMap(({ id, default: preferred }) => {
    const current = latest.find((row) => row.id === id);
    const check = checks.find((probe) => probe.id === id);
    if (!check || current !== check.previous) {
      return current ? [{ ...current, default: preferred }] : [];
    }
    return [{ ...checkedAccount(current, check.result), id, default: preferred }];
  });
}

export function quotaDetail(limit) {
  return limit.window ? `Reached the ${limit.window} usage limit` : "Reached the usage limit";
}

const PROBE_PROMPT = "Reply with exactly: OK";

export function claudeProbeArgs(prompt = PROBE_PROMPT) {
  return [
    "-p",
    prompt,
    "--model",
    "haiku",
    "--output-format",
    "stream-json",
    "--verbose",
    "--setting-sources",
    "",
    "--strict-mcp-config",
    "--disable-slash-commands",
    "--tools",
    "",
    "--no-session-persistence",
  ];
}

export function codexProbeArgs(prompt = PROBE_PROMPT) {
  return [
    "exec",
    "--json",
    "--ephemeral",
    "--ignore-user-config",
    "--skip-git-repo-check",
    "-c",
    'model_reasoning_effort="low"',
    prompt,
  ];
}

export function antigravityProbeArgs(prompt = PROBE_PROMPT) {
  return ["--disable-slash-commands", "-p", prompt];
}

export function opencodeProbeArgs(prompt = PROBE_PROMPT) {
  return ["run", "--pure", "--format", "json", prompt];
}
