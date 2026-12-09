#!/usr/bin/env node
// Global `rudder_memory` MCP server synced to every agent harness via mcp-hub.mjs.
// Stdio JSON-RPC proxy to the home supervisor's memory socket (memory.mjs).
//   node memory-mcp.mjs --socket <path>

import { runSocketMcp } from "./socket-mcp.mjs";

runSocketMcp({
  usage: "memory-mcp.mjs",
  serverName: "rudder-memory",
  unreachableMessage: "Rudder memory broker is not reachable",
  includeCwd: true,
  instructions: [
    "Rudder native Git-grounded shared memory (Markdown + local SQLite FTS5) and read-only sibling agent visibility.",
    "Use memory_profile or memory_search to check user preferences, environment landmines, rejected approaches, and recent project runs.",
    "Use memory_save only for durable non-code facts (preferences, environment quirks, landmines, architectural decisions), not file summaries already in Git.",
    "Check STALE tags on code-anchored hits against the live files before trusting them. Use list_agents / read_agent to inspect live sibling agents.",
  ].join(" "),
});
