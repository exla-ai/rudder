// Mission Control and the triage deck must agree on which chats need a person.
// A completed turn with a pending approval still belongs in the action queue.
import { agentStatus, canMergeChanges, isRecentFinish, needsYou, pendingAsks } from "./agent-status.js";

const URGENCY = {
  permission: 1, question: 1, plan: 1, input: 1,
  conflict: 2, error: 2, failed: 2, "delivery-blocked": 2,
};
const byUpdated = (x, y) => (y.a.updatedAt || 0) - (x.a.updatedAt || 0);

function advice(agent) {
  if (agent.stale || agent.visibility !== "team") return null;
  return agent.outcomeAdvice;
}

export function outcomeLabel(agent) {
  const hint = advice(agent);
  if (hint?.gap) return "AI suggests checking for unfinished work";
  return hint?.first ? "AI suggests reviewing this first" : "";
}

const byPriority = (x, y) => Number(!!advice(y.a)?.first) - Number(!!advice(x.a)?.first) || byUpdated(x, y);

// The inbox is newest first. Annotate just the current turn's newest alert.
// Never change the original event, its read state or its delivery level.
export function inboxWithAdvice(items, state) {
  const chats = new Map();
  for (const project of state?.projects || []) {
    for (const agent of project.agents || []) {
      if (agent.inputAt && outcomeLabel(agent)) {
        chats.set(`/app/p/${encodeURIComponent(project.workspaceId)}/a/${encodeURIComponent(agent.id)}`, agent);
      }
    }
  }
  const rows = items.map((item) => {
    const agent = chats.get(item.url);
    if (!agent || !["agent-attention", "agent-reply"].includes(item.source)) return { item };
    chats.delete(item.url);
    if (item.readAt || item.createdAt < agent.inputAt) return { item };
    return { item, label: outcomeLabel(agent), first: advice(agent).first };
  });
  if (rows.some((row) => row.first)) {
    const rank = ({ item, first }) => !item.readAt && item.level === "urgent" ? 2 : first ? 1 : 0;
    rows.sort((a, b) => rank(b) - rank(a));
  }
  return rows;
}

export function classifyFleet(state) {
  const needs = [];
  const review = [];
  const working = [];
  const finished = [];
  const projects = state?.projects || [];
  for (const p of projects) {
    for (const a of p.agents || []) {
      if (!a || a.pending) continue;
      const status = agentStatus(a);
      const item = { p, a, ws: p.workspaceId, run: a.id, key: `${p.workspaceId}|${a.id}`, status };
      const forReview = canMergeChanges(a);
      if (needsYou(a) || forReview) {
        const ask = pendingAsks(a)[0] || null;
        const kind = ask?.kind || a.reason || a.status;
        const changes = forReview || (!ask && (kind === "conflict" || kind === "not-in-trunk"));
        const reason = { ...status, kind, detail: status.title, urgent: URGENCY[kind] ?? 3, review: forReview, changes };
        const lane = forReview ? "review" : "needs";
        (forReview ? review : needs).push({ ...item, lane, ask, reason });
      } else if (status.live) {
        working.push({ ...item, lane: "working" });
      } else if (isRecentFinish(a)) {
        finished.push({ ...item, lane: "finished" });
      }
    }
  }
  needs.sort((x, y) => (x.reason.urgent - y.reason.urgent) || byPriority(x, y));
  review.sort(byPriority);
  working.sort(byUpdated);
  finished.sort(byUpdated);
  return { needs, review, working, finished, totalActive: needs.length + working.length, projectCount: projects.length };
}
