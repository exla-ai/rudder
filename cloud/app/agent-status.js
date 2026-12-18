// One vocabulary for chat, lists, team, triage and notifications. The server
// decides who needs attention. Keep already answered prompts out during sync.
import { rel } from "./time.js";

const STATUS = {
  starting: { label: "Starting", cls: "s-working", live: true },
  working: { label: "Working", cls: "s-working", live: true },
  waiting: { label: "Needs your reply", cls: "s-needs" },
  review: { label: "Review changes", cls: "s-accent" },
  failed: { label: "Failed", cls: "s-failed" },
  deployed: { label: "Deployed", cls: "s-done" },
  done: { label: "Finished", cls: "s-done" },
  merged: { label: "Merged", cls: "s-accent" },
  paused: { label: "Paused", cls: "s-idle" },
  stopped: { label: "Stopped", cls: "s-idle" },
  orphaned: { label: "Connection lost", cls: "s-idle" },
};
export const statusOf = (s) => STATUS[s] || { label: s ? s[0].toUpperCase() + s.slice(1) : "Unknown", cls: "s-idle" };
export const answeredAsks = new Set();
export const pendingAsks = (a) => (Array.isArray(a?.asks) ? a.asks : []).filter((q) => q && !answeredAsks.has(q.id));
const ASK_LABEL = { permission: "Needs approval", question: "Needs your reply", plan: "Review plan" };
const askLabel = (q) => ASK_LABEL[q?.kind] || "Needs approval";
// Why an agent needs you, as the control plane decided it (agent-status.ts
// stamps `needsYou` + `reason` on every agent; AGENTS.md §9.8.2).
const REASON = {
  permission: { label: "Needs approval", cls: "s-needs" },
  question: { label: "Needs your reply", cls: "s-needs" },
  plan: { label: "Review plan", cls: "s-needs" },
  input: { label: "Needs your reply", cls: "s-needs" },
  interrupted: { label: "Interrupted", cls: "s-needs" },
  error: { label: "Failed", cls: "s-failed" },
  conflict: { label: "Resolve conflict", cls: "s-needs" },
  "not-in-trunk": { label: "Changes missing from main", cls: "s-needs" },
  delivery: { label: "Verify delivery", cls: "s-needs" },
  "delivery-blocked": { label: "Delivery blocked", cls: "s-failed" },
  review: { label: "Review changes", cls: "s-accent" },
  merge: { label: "Ready to merge", cls: "s-accent" },
  failed: { label: "Failed", cls: "s-failed" },
};
const ASK_REASONS = new Set(["permission", "question", "plan"]);
// A failed turn says why when the agent's hook did (agent-status.mjs
// attentionDetail): a used-up quota reads as one, the agent's own message
// ("Individual quota reached ... Resets in 1h50m") on hover.
const QUOTA = /quota|usage limit|limit reached|rate.?limit|resource.?exhausted|out of credits|insufficient credits/i;
export const failedTurn = (a) => {
  const detail = typeof a.attentionDetail === "string" ? a.attentionDetail : "";
  if (!detail) return REASON.error;
  return QUOTA.test(detail) ? { label: "Quota used up", cls: "s-failed", title: detail } : { ...REASON.error, title: detail };
};
export const needsYou = (a) => {
  if (!a || a.pending) return false;
  if (pendingAsks(a).length) return true;
  if (typeof a.needsYou === "boolean") {
    // A prompt answered from this screen stops counting before the state agrees.
    if (a.needsYou && ASK_REASONS.has(a.reason) && (a.asks || []).length) return false;
    return a.needsYou;
  }
  return false;
};
const prState = (a) => a?.pr?.state || null;
// A working agent whose turn ended while work it started still runs
// (agent-status.mjs backgroundWork): it is waiting on that, not typing.
export const backgroundLabel = (b) => {
  const helpers = (b.agents || 0) + (b.teammates || 0);
  const shells = b.shells || 0;
  const n = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;
  if (helpers && shells) return `Waiting on ${n(helpers, "helper")} and ${n(shells, "command")}`;
  if (helpers) return `Waiting on ${n(helpers, "helper")}`;
  if (shells) return `Waiting on ${n(shells, "background command")}`;
  return "Waiting on background work";
};
// The row's label: the prompt it is blocked on, why it needs you, what its PR
// is doing, or (from a sleeping machine) when it was last seen.
export const agentStatus = (a) => {
  if (a?.asking) return { label: ASK_LABEL[a.asking] || "Needs approval", cls: "s-needs" };
  const asks = pendingAsks(a);
  if (asks.length) return { label: askLabel(asks[0]), cls: "s-needs" };
  if (a?.stale) {
    const ago = rel(a.lastSeen);
    return { label: ago && ago !== "now" ? `Paused · last seen ${/^\d/.test(ago) ? `${ago} ago` : ago}` : "Paused", cls: "s-idle" };
  }
  if (!asks.length && a?.needsYou && ASK_REASONS.has(a.reason) && a.asks?.length) return STATUS.working;
  if ((needsYou(a) || canMergeChanges(a)) && REASON[a.reason]) return a.reason === "error" ? failedTurn(a) : REASON[a.reason];
  // A transcript poll may settle before the next stamped project state.
  if (a?.status === "waiting" && a.attention && REASON[a.attention]) return a.attention === "error" ? failedTurn(a) : REASON[a.attention];
  if (a?.status === "review" && a.phase === "ready-to-merge") return REASON.merge;
  if (a?.status === "review" && a.phase === "integration-blocked") return REASON.conflict;
  if (a?.status === "review" && a.phase === "delivery proof needed") return REASON.delivery;
  if (a?.status === "failed" && a.phase === "delivery blocked") return REASON["delivery-blocked"];
  const pr = prState(a);
  if (a?.status === "merged" && pr === "merged") return { label: "PR merged", cls: "s-accent" };
  if ((a?.status === "review" || a?.status === "done") && (pr === "open" || pr === "draft")) {
    return { label: pr === "draft" ? "Draft PR" : "PR open", cls: "s-accent" };
  }
  if (a?.status === "merged") {
    if (a.phase === "merged-locally") return { label: "Merged locally", cls: "s-accent" };
    if (a.phase === "pushed") return { label: "Pushed", cls: "s-accent" };
  }
  if (a?.status === "done") {
    if (a.phase === "idle") return { label: "Ready", cls: "s-idle", title: "You can send a message whenever you're ready." };
    if (a.phase === "deployed") return STATUS.deployed;
    if (a.phase === "checking-changes") return { ...STATUS.working, label: "Checking changes" };
    if (a.phase === "integrating" || a.phase === "auto-merging") return { ...STATUS.working, label: "Merging" };
  }
  if (a?.status === "working" && a.phase === "resolving") return { ...STATUS.working, label: "Resolving conflict" };
  if (a?.status === "working" && a.background) return { label: backgroundLabel(a.background), cls: "s-working", live: true };
  return statusOf(a?.status);
};

export function canMergeChanges(a) {
  return a?.status === "review" && a.needsYou === false && (a.reason === "review" || a.reason === "merge")
    && !pendingAsks(a).length && !a.pending && !a.stale;
}

export function isFinished(a) {
  return ["done", "review", "merged"].includes(a?.status) && a.phase !== "idle"
    && !needsYou(a) && !canMergeChanges(a) && !agentStatus(a).live;
}

export function isRecentFinish(a) {
  return isFinished(a) && Date.now() - (a.updatedAt || 0) < 36 * 3600 * 1000;
}

// Read state belongs to this device. Folding a chat never closes or stops it.
export function agentGroup(a, unread) {
  if (a.pinned) return "pinned";
  if (needsYou(a)) return "needs";
  if (a.pending || agentStatus(a).live) return "working";
  if (canMergeChanges(a)) return "review";
  if (unread) return "unread";
  if (["done", "merged", "paused", "stopped"].includes(a.status)) return "inactive";
  return "review";
}
