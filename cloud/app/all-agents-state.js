// Mission Control and the triage deck must agree on which chats need a person.
// A completed turn with a pending approval still belongs in the action queue.
import { agentStatus, canMergeChanges, isRecentFinish, needsYou, pendingAsks } from "./agent-status.js";

const URGENCY = {
  permission: 1, question: 1, plan: 1, input: 1,
  conflict: 2, error: 2, failed: 2, "delivery-blocked": 2,
};
const byUpdated = (x, y) => (y.a.updatedAt || 0) - (x.a.updatedAt || 0);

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
  needs.sort((x, y) => (x.reason.urgent - y.reason.urgent) || byUpdated(x, y));
  review.sort(byUpdated);
  working.sort(byUpdated);
  finished.sort(byUpdated);
  return { needs, review, working, finished, totalActive: needs.length + working.length, projectCount: projects.length };
}
