// Repo autonomy policy loader, task mode classifier, action tier classifier,
// and prompt summary formatter.
//
// Policy lives at <repoDir>/.rudder/policy.json. When absent (ENOENT), a safe
// unconfigured default is returned. When present, JSON and field types are
// validated strictly so corrupt config fails fast with a clear error.

import fs from "node:fs";
import path from "node:path";

export const DEFAULT_TIER3_GATES = Object.freeze([
  "external_send",
  "destructive_db",
  "billing_or_payment",
  "dns_delete",
  "app_store_submit",
  "force_push",
  "quota_reset",
]);

const MAX_CONTINUATIONS_LIMIT = 3;
const DEFAULT_MAX_CONTINUATIONS = 2;
const MAX_POLICY_PROMPT_CHARS = 399;

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validateNonEmptyString(value, label) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value.trim();
}

function validateStringArray(value, label) {
  if (!Array.isArray(value)) {
    throw new Error(`${label} must be an array of non-empty strings`);
  }
  const seen = new Set();
  const out = [];
  for (let i = 0; i < value.length; i += 1) {
    const item = validateNonEmptyString(value[i], `${label}[${i}]`);
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

export function normalizeCheckCommand(entry, index = 0) {
  const label = `policy.checkCommands[${index}]`;
  if (typeof entry === "string") {
    return {
      command: validateNonEmptyString(entry, label),
      paths: ["**"],
    };
  }
  if (!isPlainObject(entry)) {
    throw new Error(`${label} must be a string or an object with a command field`);
  }
  const command = validateNonEmptyString(entry.command, `${label}.command`);
  let name;
  if (entry.name !== undefined && entry.name !== null) {
    name = validateNonEmptyString(entry.name, `${label}.name`);
  }

  const rawPaths = entry.paths !== undefined
    ? entry.paths
    : (entry.globs !== undefined ? entry.globs : entry.glob);

  let paths;
  if (rawPaths === undefined || rawPaths === null) {
    paths = ["**"];
  } else if (typeof rawPaths === "string") {
    paths = [validateNonEmptyString(rawPaths, `${label}.paths`)];
  } else if (Array.isArray(rawPaths)) {
    if (rawPaths.length === 0) {
      throw new Error(`${label}.paths must not be an empty array`);
    }
    paths = validateStringArray(rawPaths, `${label}.paths`);
  } else {
    throw new Error(`${label}.paths must be a string or an array of non-empty strings`);
  }

  return name ? { name, command, paths } : { command, paths };
}

function validateDeployTarget(raw) {
  if (raw === undefined || raw === null) {
    return null;
  }
  if (!isPlainObject(raw)) {
    throw new Error("policy.deployTarget must be an object or null");
  }
  const healthUrl = validateNonEmptyString(raw.healthUrl, "policy.deployTarget.healthUrl");
  if (!/^https?:\/\//i.test(healthUrl)) {
    throw new Error("policy.deployTarget.healthUrl must start with http:// or https://");
  }

  const target = { healthUrl };

  if (raw.name !== undefined && raw.name !== null) {
    target.name = validateNonEmptyString(raw.name, "policy.deployTarget.name");
  }
  if (raw.url !== undefined && raw.url !== null) {
    const url = validateNonEmptyString(raw.url, "policy.deployTarget.url");
    if (!/^https?:\/\//i.test(url)) {
      throw new Error("policy.deployTarget.url must start with http:// or https://");
    }
    target.url = url;
  }
  if (raw.commitField !== undefined && raw.commitField !== null) {
    target.commitField = validateNonEmptyString(raw.commitField, "policy.deployTarget.commitField");
  }
  if (raw.versionField !== undefined && raw.versionField !== null) {
    target.versionField = validateNonEmptyString(raw.versionField, "policy.deployTarget.versionField");
  }
  if (raw.expectStatus !== undefined && raw.expectStatus !== null) {
    if (!Number.isInteger(raw.expectStatus) || raw.expectStatus < 100 || raw.expectStatus > 599) {
      throw new Error("policy.deployTarget.expectStatus must be an integer between 100 and 599");
    }
    target.expectStatus = raw.expectStatus;
  }
  if (raw.timeoutMs !== undefined && raw.timeoutMs !== null) {
    if (typeof raw.timeoutMs !== "number" || !Number.isFinite(raw.timeoutMs) || raw.timeoutMs <= 0) {
      throw new Error("policy.deployTarget.timeoutMs must be a positive number");
    }
    target.timeoutMs = Math.floor(raw.timeoutMs);
  }
  if (raw.headers !== undefined && raw.headers !== null) {
    if (!isPlainObject(raw.headers)) {
      throw new Error("policy.deployTarget.headers must be a plain object of string values");
    }
    const headers = {};
    for (const [key, val] of Object.entries(raw.headers)) {
      if (typeof val !== "string") {
        throw new Error(`policy.deployTarget.headers.${key} must be a string`);
      }
      headers[key] = val;
    }
    target.headers = headers;
  }

  return target;
}

function defaultUnconfiguredPolicy() {
  return {
    configured: false,
    tier1AutoShip: false,
    deployTarget: null,
    checkCommands: [],
    highRiskPaths: [],
    tier3HardGates: [...DEFAULT_TIER3_GATES],
    maxAutoContinuations: DEFAULT_MAX_CONTINUATIONS,
  };
}

export function loadAutonomyPolicy(repoDir) {
  const dir = validateNonEmptyString(repoDir, "repoDir");
  const policyPath = path.join(dir, ".rudder", "policy.json");

  let rawText;
  try {
    rawText = fs.readFileSync(policyPath, "utf8");
  } catch (error) {
    if (error && error.code === "ENOENT") {
      return defaultUnconfiguredPolicy();
    }
    throw new Error(`Failed to read autonomy policy at ${policyPath}: ${error.message}`);
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    throw new Error(`Invalid JSON in autonomy policy at ${policyPath}: ${error.message}`);
  }

  if (!isPlainObject(parsed)) {
    throw new Error(`Autonomy policy at ${policyPath} must be a JSON object`);
  }

  let tier1AutoShip = false;
  if (parsed.tier1AutoShip !== undefined) {
    if (typeof parsed.tier1AutoShip !== "boolean") {
      throw new Error("policy.tier1AutoShip must be a boolean");
    }
    tier1AutoShip = parsed.tier1AutoShip;
  }

  const deployTarget = validateDeployTarget(parsed.deployTarget);

  let checkCommands = [];
  if (parsed.checkCommands !== undefined) {
    if (!Array.isArray(parsed.checkCommands)) {
      throw new Error("policy.checkCommands must be an array");
    }
    checkCommands = parsed.checkCommands.map((entry, idx) => normalizeCheckCommand(entry, idx));
  }

  let highRiskPaths = [];
  if (parsed.highRiskPaths !== undefined) {
    highRiskPaths = validateStringArray(parsed.highRiskPaths, "policy.highRiskPaths");
  }

  let tier3HardGates = [...DEFAULT_TIER3_GATES];
  if (parsed.tier3HardGates !== undefined) {
    const configured = validateStringArray(parsed.tier3HardGates, "policy.tier3HardGates");
    tier3HardGates = [...new Set([...DEFAULT_TIER3_GATES, ...configured])];
  }

  let maxAutoContinuations = DEFAULT_MAX_CONTINUATIONS;
  if (parsed.maxAutoContinuations !== undefined) {
    if (typeof parsed.maxAutoContinuations !== "number" || !Number.isInteger(parsed.maxAutoContinuations)) {
      throw new Error("policy.maxAutoContinuations must be an integer between 0 and 3");
    }
    if (parsed.maxAutoContinuations < 0 || parsed.maxAutoContinuations > MAX_CONTINUATIONS_LIMIT) {
      throw new Error(
        `policy.maxAutoContinuations must be between 0 and ${MAX_CONTINUATIONS_LIMIT} (got ${parsed.maxAutoContinuations})`,
      );
    }
    maxAutoContinuations = parsed.maxAutoContinuations;
  }

  return {
    configured: true,
    tier1AutoShip,
    deployTarget,
    checkCommands,
    highRiskPaths,
    tier3HardGates,
    maxAutoContinuations,
  };
}

// ---------------------------------------------------------------------------
// Task mode classification: "answer" | "build" | "ship"

const GREETING_OR_ACK_RE = /^(hi|hello|hey|yo|sup|ping|thanks|thank you|thx|ok|okay|cool|nice|great|got it|sounds good|good morning|good afternoon|good evening|morning|afternoon|evening|cheers|lgtm|yes|no|yep|nope|sure)[\s!.,?]*$/i;

const STATUS_ONLY_RE = /^(status|git status|jj status|prod status|health|health check|build status|deploy status|check status|check health|check prod|is it up|is prod up|are tests green|what'?s up)[\s?!.]*$/i;

const INFORMATIONAL_QUESTION_START_RE = /^(what|what's|whats|why|why's|whys|where|where's|wheres|when|when's|whens|who|who's|whos|which|how|how's|hows|is|are|was|were|do|does|did|has|have|had)\b/i;

const POLITE_PREFIX_RE = /^(?:please|can you|could you|would you|will you|could we|can we|let'?s)\s+/i;

const READ_ONLY_VERB_START_RE = /^(explain|describe|summarize|summary|show|list|tell|check|inspect|read|find|search|grep|status|diff|review|audit|compare|walk me through|walk through|help me understand|look at|look into|investigate|diagnose|report|count|measure|verify|check if|check whether|see if)\b/i;

// A hold overrides both an explicit release verb and the repo's auto-ship policy.
const SHIP_HOLD_RE = /\b(?:(?:do not|don['’]?t|no|never|without|hold off(?: on)?)[ -](?:auto[ -]?)?(?:ship(?:ping)?|(?:re)?deploy(?:ing|ment)?|releas(?:e|ing)|push(?:ing)?|publish(?:ing)?)|(?:local|review|push)[ -]only)\b/gi;

const EXPLICIT_SHIP_RE = /\b(ship|deploy|redeploy|release|publish|roll\s*out|rollout|promote\s+to\s+prod(?:uction)?|push\s+to\s+prod(?:uction)?|go\s+live|cut\s+(?:a\s+)?release|land\s+and\s+deploy)\b/i;

const CODE_CHANGE_VERB_RE = /\b(fix|implement|add|build|create|write|edit|update|change|modify|refactor|remove|delete|rename|migrate|wire|integrate|patch|upgrade|bump|configure|set\s+up|setup|optimize|enable|disable|replace|port|convert|extract|clean\s+up|cleanup|scaffold|generate|resolve|repair|revert|rollback|commit|push|merge|rebase)\b/i;

export function classifyTaskMode(text, policy = null) {
  const raw = String(text ?? "").trim();
  if (!raw) return "answer";

  const collapsed = raw.replace(/\s+/g, " ");
  if (GREETING_OR_ACK_RE.test(collapsed) || STATUS_ONLY_RE.test(collapsed)) {
    return "answer";
  }

  // Pure informational questions ("how do we deploy?", "what version is deployed?",
  // "why did the build fail?", "is prod healthy?") stay in answer mode.
  if (INFORMATIONAL_QUESTION_START_RE.test(collapsed)) {
    return "answer";
  }

  const request = collapsed.replace(POLITE_PREFIX_RE, "");
  const stripped = request.replace(SHIP_HOLD_RE, "").trim();
  const hold = stripped !== request;
  const editMode = !hold && policy?.tier1AutoShip === true ? "ship" : "build";

  // Explicit read-only directives ("explain ...", "show me ...", "check if ...",
  // "review this diff") stay in answer mode unless they also ask for a code edit or ship.
  if (READ_ONLY_VERB_START_RE.test(stripped)) {
    const afterStart = stripped.replace(READ_ONLY_VERB_START_RE, "").trim();
    const asksShip = /\b(?:and|then)\s+(?:please\s+)?(?:ship|deploy|redeploy|release|publish|roll\s*out|go\s+live)\b/i.test(afterStart);
    const asksEdit = /\b(?:and|then)\s+(?:please\s+)?(?:fix|implement|add|build|create|write|edit|update|change|modify|refactor|remove|delete|patch|resolve|repair|clean\s+up)\b/i.test(afterStart);
    if (!hold && asksShip) return "ship";
    if (asksEdit) return editMode;
    return "answer";
  }

  if (!hold && EXPLICIT_SHIP_RE.test(stripped)) {
    return "ship";
  }

  if (CODE_CHANGE_VERB_RE.test(stripped)) {
    return editMode;
  }

  // Standalone question ending with "?" that did not match an edit or ship request.
  if (hold || collapsed.endsWith("?")) {
    return "answer";
  }

  return editMode;
}

// ---------------------------------------------------------------------------
// Action tier classification: 0 | 1 | 2 | 3

const TIER0_EXACT = new Set([
  "local",
  "read",
  "check",
  "preview",
  "inspect",
  "search",
  "status",
  "diff",
  "list",
  "edit",
  "write",
  "build",
  "test",
  "lint",
  "typecheck",
  "verify",
  "probe",
  "probe_health",
  "health_check",
  "health_probe",
  "commit",
  "local_edit",
  "local_write",
  "local_commit",
  "local_test",
  "local_build",
  "local_check",
  "local_preview",
  "git_status",
  "jj_status",
  "git_diff",
  "jj_diff",
]);

const TIER0_PREFIX_OR_SUFFIX_RE = /^(?:local|read|check|preview|inspect|test|lint|verify)_|_(?:read|check|preview|status|diff|test|lint|probe)$/;

const REVERSIBLE_SHIP_EXACT = new Set([
  "deploy",
  "ship",
  "release",
  "publish",
  "redeploy",
  "rollout",
  "promote",
  "push",
  "git_push",
  "jj_push",
  "reversible_deploy",
  "reversible_ship",
  "tier1_deploy",
  "tier1_ship",
]);

const REVERSIBLE_SHIP_RE = /^(?:deploy|ship|release|publish|redeploy|rollout|promote)_|_(?:deploy|ship|release|publish|rollout)$/;

function normalizeActionToken(value) {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
}

export function classifyActionTier(actionKind, policy = null) {
  const kind = normalizeActionToken(actionKind);
  if (!kind) {
    return 0;
  }

  const gates = Array.isArray(policy?.tier3HardGates)
    ? policy.tier3HardGates
    : DEFAULT_TIER3_GATES;

  for (const gate of gates) {
    const normalizedGate = normalizeActionToken(gate);
    if (!normalizedGate) continue;
    if (
      kind === normalizedGate
      || kind.startsWith(`${normalizedGate}_`)
      || kind.endsWith(`_${normalizedGate}`)
    ) {
      return 3;
    }
  }

  if (TIER0_EXACT.has(kind) || TIER0_PREFIX_OR_SUFFIX_RE.test(kind)) {
    return 0;
  }

  if (REVERSIBLE_SHIP_EXACT.has(kind) || REVERSIBLE_SHIP_RE.test(kind)) {
    return policy?.tier1AutoShip === true ? 1 : 2;
  }

  return 2;
}

// ---------------------------------------------------------------------------
// Prompt formatting (< 400 chars, plain copy, no em dashes)

export function formatPolicyPrompt(policy) {
  const p = isPlainObject(policy) ? policy : defaultUnconfiguredPolicy();
  const configured = Boolean(p.configured);
  const autoShip = p.tier1AutoShip === true;
  const maxCont = Number.isInteger(p.maxAutoContinuations)
    ? Math.max(0, Math.min(MAX_CONTINUATIONS_LIMIT, p.maxAutoContinuations))
    : DEFAULT_MAX_CONTINUATIONS;
  const checksCount = Array.isArray(p.checkCommands) ? p.checkCommands.length : 0;
  const highRiskCount = Array.isArray(p.highRiskPaths) ? p.highRiskPaths.length : 0;
  const gates = Array.isArray(p.tier3HardGates) && p.tier3HardGates.length > 0
    ? p.tier3HardGates
    : DEFAULT_TIER3_GATES;

  const details = [];
  if (!configured) {
    details.push("unconfigured");
  }
  details.push(`auto-ship=${autoShip ? "on" : "off"}`);
  if (p.deployTarget?.healthUrl) {
    const shortUrl = String(p.deployTarget.healthUrl).slice(0, 80);
    details.push(`health=${shortUrl}`);
  }
  if (checksCount > 0) {
    details.push(`checks=${checksCount}`);
  }
  if (highRiskCount > 0) {
    details.push(`high-risk=${highRiskCount}`);
  }
  details.push(`max-retries=${maxCont}`);

  const prefix = `Autonomy policy (${details.join("; ")}). Tier-3 gates: `;
  const gatesText = gates.join(", ");
  const full = `${prefix}${gatesText}.`;
  if (full.length <= MAX_POLICY_PROMPT_CHARS) {
    return full;
  }
  return `${full.slice(0, MAX_POLICY_PROMPT_CHARS - 3)}...`;
}
