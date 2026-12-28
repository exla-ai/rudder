// The ONE definition of "needs you" (AGENTS.md §9.8.2). The supervisor sends
// each agent's status word plus raw facts (asks, attention, phase, conflict,
// notInTrunk, pr); the control plane stamps `needsYou` + `reason` on every
// agent it serves, and the web app, Mac menu bar, team view, voice and Slack
// all read those two fields instead of re-deriving them.
//
// Also: what a sleeping home's last state means. Agents can only work while
// the supervisor is connected, so a state from a closed socket is served with
// its live rows frozen as "paused" + `stale: true` + `lastSeen`.

export type NeedsReason =
  | "permission"
  | "question"
  | "plan"
  | "input"
  | "interrupted"
  | "error"
  | "conflict"
  | "not-in-trunk"
  | "delivery"
  | "delivery-blocked"
  | "merge"
  | "review"
  | "failed";

export type StatusAgent = {
  status?: unknown;
  phase?: unknown;
  attention?: unknown;
  asks?: unknown;
  conflict?: unknown;
  notInTrunk?: unknown;
  pending?: unknown;
  pr?: unknown;
  needsYou?: unknown;
  reason?: unknown;
  [key: string]: unknown;
};

/** Statuses that are only true while the machine is up. */
export const LIVE_STATUSES = new Set(["working", "starting", "waiting"]);

const ASK_KINDS = new Set(["permission", "question", "plan"]);
const ATTENTION = new Set(["permission", "input", "interrupted", "error"]);

const text = (value: unknown): string => (typeof value === "string" ? value : "");

function prState(agent: StatusAgent): string | null {
  const pr = agent.pr;
  if (!pr || typeof pr !== "object") {
    return null;
  }
  const state = (pr as { state?: unknown }).state;
  return typeof state === "string" ? state : null;
}

function firstAskKind(asks: unknown): string | null {
  if (!Array.isArray(asks) || asks.length === 0) {
    return null;
  }
  const kind = (asks[0] as { kind?: unknown } | null)?.kind;
  return typeof kind === "string" && ASK_KINDS.has(kind) ? kind : "permission";
}

/** The turn has ended, but its result is still being checked or integrated. */
export function settling(agent: StatusAgent): boolean {
  return agent.status === "done" && ["checking-changes", "auto-merging", "integrating"].includes(text(agent.phase));
}

/** Never let an earlier PR success hide a new blocker or verified deployment. */
export function normalizedStatus(agent: StatusAgent): string {
  const status = text(agent.status);
  const phase = text(agent.phase);
  if (status !== "done" && status !== "review") return status;
  if (phase === "delivery blocked") return "failed";
  if (agent.conflict === true || agent.notInTrunk === true || phase === "integration-blocked") return "review";
  // A helper reports to the thread that started it, which owns any deploy.
  if (phase === "delivery proof needed") return text(agent.parentRunId) ? "done" : "review";
  if (settling(agent) || phase === "idle" || phase === "deployed") return "done";
  if (prState(agent) === "merged") return "merged";
  return status;
}

/**
 * Needs you = a prompt is waiting (permission / question / plan), the agent
 * stopped on input / an interrupt / an error, its merge has conflicts, its
 * merged work left main, delivery proof is missing or its turn failed.
 * Review and merge are separate, nonblocking reasons. An open or draft
 * PR already has a review destination on GitHub.
 */
export function agentNeeds(agent: StatusAgent): { needsYou: boolean; reason: NeedsReason | null } {
  const none = { needsYou: false, reason: null };
  if (!agent || agent.pending === true) {
    return none;
  }
  const ask = firstAskKind(agent.asks);
  if (ask) {
    return { needsYou: true, reason: ask as NeedsReason };
  }
  const status = normalizedStatus(agent);
  const phase = text(agent.phase);
  if (status === "waiting") {
    const attention = text(agent.attention);
    return { needsYou: true, reason: (ATTENTION.has(attention) ? attention : "input") as NeedsReason };
  }
  if (status === "failed") {
    return { needsYou: true, reason: phase === "delivery blocked" ? "delivery-blocked" : "failed" };
  }
  if (status === "review") {
    if (agent.conflict === true || phase === "integration-blocked") {
      return { needsYou: true, reason: "conflict" };
    }
    if (agent.notInTrunk === true) {
      return { needsYou: true, reason: "not-in-trunk" };
    }
    if (phase === "delivery proof needed") {
      return { needsYou: true, reason: "delivery" };
    }
    const pr = prState(agent);
    if (pr === "open" || pr === "draft" || pr === "merged") {
      return none;
    }
    return { needsYou: false, reason: phase === "ready-to-merge" ? "merge" : "review" };
  }
  return none;
}

// A sentence ending shared by spoken updates and Slack notifications.
const ACTIONS: Record<NeedsReason, string> = {
  permission: "needs your approval",
  question: "needs your reply",
  input: "needs your reply",
  plan: "has a plan for you to review",
  interrupted: "was interrupted",
  error: "could not finish the last turn",
  conflict: "has a merge conflict to resolve",
  "not-in-trunk": "has changes missing from main",
  delivery: "needs delivery verification",
  "delivery-blocked": "is blocked on delivery",
  review: "has changes to review",
  merge: "is ready to merge",
  failed: "failed",
};

export function statusPhrase(agent: StatusAgent): string {
  const reason = typeof agent.needsYou === "boolean"
    ? text(agent.reason) as NeedsReason
    : agentNeeds(agent).reason;
  if (reason && ACTIONS[reason]) return ACTIONS[reason];
  const status = normalizedStatus(agent);
  if (status === "merged") {
    if (agent.phase === "merged-locally") return "was merged locally";
    return agent.phase === "pushed" ? "was pushed" : "was merged";
  }
  if (status === "review" || status === "done") {
    if (settling(agent)) return agent.phase === "checking-changes" ? "is checking changes" : "is merging";
    if (agent.phase === "idle") return "is ready";
    if (agent.phase === "deployed") return "was deployed";
    if (prState(agent) === "open") return "has an open pull request";
    if (prState(agent) === "draft") return "has a draft pull request";
    return "finished";
  }
  return status === "orphaned" ? "lost its connection" : status || "unavailable";
}

/** Reads the stamped field; derives it for an agent that was never stamped. */
export function isNeedsYou(agent: StatusAgent): boolean {
  return typeof agent?.needsYou === "boolean" ? agent.needsYou : agentNeeds(agent).needsYou;
}

/**
 * Stamps `needsYou` + `reason` on one agent. With `live: false` (the home's
 * control socket is gone), rows that could only be true on a running machine
 * become "paused" with `stale: true` and `lastSeen` (ms), and their prompts
 * are dropped: the hook processes holding them died with the machine.
 */
export function annotateAgent<T extends StatusAgent>(agent: T, options: { live: boolean; lastSeen?: number | null }): T {
  if (!agent || typeof agent !== "object") {
    return agent;
  }
  let next: StatusAgent = { ...agent, status: normalizedStatus(agent) || agent.status };
  if (!options.live) {
    const live = LIVE_STATUSES.has(text(next.status)) || settling(next) || next.phase === "idle";
    const frozen = live || (Array.isArray(next.asks) && next.asks.length > 0);
    if (frozen) {
      next = {
        ...next,
        status: live ? "paused" : next.status,
        asks: [],
        attention: null,
        stale: true,
        lastSeen: options.lastSeen ?? null,
      };
    }
  }
  const needs = agentNeeds(next);
  return { ...next, needsYou: needs.needsYou, reason: needs.reason } as T;
}
