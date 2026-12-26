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
    "When select_context is available and you are unsure where to start, give it short non-sensitive keywords for relevant project files, memory, chats and tools. Use direct tools for known targets. Treat suggestions as leads, never permission.",
    "When a needed integration is missing, use discover_tools to check configured MCP servers and suggest a relevant option in /mcp. Verify actual access with your available tools. Never install or enable one without approval.",
    "Use memory_profile or memory_search to check user preferences, environment landmines, rejected approaches, Claude's saved notes for the project, and recent project runs.",
    "Use memory_save only for durable non-code facts (preferences, environment quirks, landmines, architectural decisions), not file summaries already in Git.",
    "Check STALE tags on code-anchored hits against the live files before trusting them. Use list_agents / read_agent to inspect live sibling agents.",
  ].join(" "),
});
