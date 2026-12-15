import { createHash } from "node:crypto";
import { agentNeeds, normalizedStatus, settling, statusPhrase, type StatusAgent } from "./agent-status.js";

type Project = {
  workspaceId: string;
  name: string;
  agents?: StatusAgent[];
};

const MAX_EVENT_AGE_MS = 2 * 60_000;
const COMPLETE = new Set(["done", "review", "merged"]);

function millis(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/**
 * A home heartbeat can miss the entire working state of a fast turn. Check
 * the settled run against its transcript timestamp to recognize that reply.
 */
export function agentReplyAlerts(accountId: string, projects: Project[], now = Date.now()) {
  const events = [];
  for (const project of projects) {
    for (const agent of project.agents ?? []) {
      if (typeof agent.id !== "string" || agent.pending || agent.stale) continue;
      const updatedAt = millis(agent.updatedAt);
      if (updatedAt <= now - MAX_EVENT_AGE_MS) continue;

      const inputAt = millis(agent.inputAt);
      const replyAt = millis(agent.lastMessageAt);
      const reason = agentNeeds(agent).reason;
      const hasReply = !settling(agent) && agent.phase !== "idle" && COMPLETE.has(normalizedStatus(agent)) && replyAt > 0 &&
        (inputAt > 0 ? replyAt >= inputAt : replyAt > now - MAX_EVENT_AGE_MS);
      const needsAttention = reason !== null;
      if (!needsAttention && !hasReply) continue;

      const ask = Array.isArray(agent.asks) ? agent.asks[0] : undefined;
      const turn = needsAttention ? [inputAt || updatedAt, reason, ask?.id] : [inputAt || replyAt];
      const key = JSON.stringify([accountId, project.workspaceId, agent.id, ...turn]);
      const id = `turn_${createHash("sha256").update(key).digest("hex").slice(0, 32)}`;
      const chat = typeof agent.title === "string" && agent.title.trim() ? agent.title.trim() : "Agent";
      events.push({
        id,
        title: needsAttention ? `${chat} ${statusPhrase(agent)}` : `${chat} replied`,
        subtitle: project.name,
        level: needsAttention ? "warning" : "success",
        source: needsAttention ? "agent-attention" : "agent-reply",
        url: `/app/p/${encodeURIComponent(project.workspaceId)}/a/${encodeURIComponent(agent.id)}`,
      });
    }
  }
  return events;
}
