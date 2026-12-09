#!/usr/bin/env node
// The `all_agents` MCP server of the "All agents" chat (coordinator.mjs): a
// stdio JSON-RPC proxy to the home supervisor's socket, which holds the tools.
//   node coordinator-mcp.mjs --socket <path>

import { runSocketMcp } from "./socket-mcp.mjs";

runSocketMcp({
  usage: "coordinator-mcp.mjs",
  serverName: "rudder-all-agents",
  unreachableMessage: "the Rudder home supervisor is not reachable",
});
