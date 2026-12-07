// Per-project RSI Agent Flow Canvas persistence and autonomous loop runner.
//
// Stores each project's node/edge diagram in `<projectDir>/.rudder/rsi-canvas.json`
// and observes settled agent turns from `home.mjs` so handoff, validation, and
// builder<->validator loops keep executing even when the app is closed.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "./utils.mjs";

const GRAPH_FILE = "rsi-canvas.json";
const SETTLED = new Set(["done", "review", "waiting"]);
const VALID_ROLES = new Set(["builder", "validator", "reviewer", "researcher", "custom"]);
const VALID_EDGE_KINDS = new Set(["handoff", "validate", "loop"]);
const MAX_NODES = 40;
const MAX_EDGES = 80;
const MAX_LOG = 40;
const MAX_FALLBACKS = 3;

function graphPath(projectDir) {
  return path.join(projectDir, ".rudder", GRAPH_FILE);
}

export function emptyGraph() {
  return {
    version: 1,
    active: false,
    status: "idle",
    updatedAt: 0,
    nodes: [],
    edges: [],
    log: [],
    handled: {},
  };
}

export function readGraph(projectDir) {
  try {
    const raw = JSON.parse(fs.readFileSync(graphPath(projectDir), "utf8"));
    if (!raw || typeof raw !== "object") return emptyGraph();
    return {
      version: 1,
      active: Boolean(raw.active),
      status: typeof raw.status === "string" ? raw.status : "idle",
      updatedAt: Number(raw.updatedAt) || 0,
      nodes: Array.isArray(raw.nodes) ? raw.nodes : [],
      edges: Array.isArray(raw.edges) ? raw.edges : [],
      log: Array.isArray(raw.log) ? raw.log.slice(-MAX_LOG) : [],
      handled: raw.handled && typeof raw.handled === "object" ? raw.handled : {},
    };
  } catch {
    return emptyGraph();
  }
}

export function writeGraph(projectDir, graph) {
  const clean = {
    version: 1,
    active: Boolean(graph.active),
    status: String(graph.status || "idle"),
    updatedAt: Date.now(),
    nodes: (graph.nodes || []).slice(0, MAX_NODES),
    edges: (graph.edges || []).slice(0, MAX_EDGES),
    log: (graph.log || []).slice(-MAX_LOG),
    handled: graph.handled && typeof graph.handled === "object" ? graph.handled : {},
  };
  writeFileAtomic(graphPath(projectDir), `${JSON.stringify(clean, null, 2)}\n`, 0o600);
  return clean;
}

function sanitizeFallback(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list.slice(0, MAX_FALLBACKS)) {
    if (!item || typeof item !== "object") continue;
    const backend = String(item.backend || "").trim();
    const model = String(item.model || "").trim();
    if (!backend || !model) continue;
    out.push({
      backend,
      model,
      ...(item.effort ? { effort: String(item.effort) } : {}),
      ...(item.account ? { account: String(item.account) } : {}),
      ...(item.name ? { name: String(item.name).slice(0, 80) } : {}),
    });
  }
  return out;
}

export function sanitizeNodes(rawNodes) {
  if (!Array.isArray(rawNodes)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of rawNodes.slice(0, MAX_NODES)) {
    if (!raw || typeof raw !== "object") continue;
    const id = String(raw.id || "").trim().slice(0, 64);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const role = VALID_ROLES.has(raw.role) ? raw.role : "builder";
    out.push({
      id,
      name: String(raw.name || "Agent").trim().slice(0, 80) || "Agent",
      role,
      prompt: String(raw.prompt || "").slice(0, 4000),
      x: Number.isFinite(Number(raw.x)) ? Math.round(Number(raw.x)) : 120,
      y: Number.isFinite(Number(raw.y)) ? Math.round(Number(raw.y)) : 120,
      runId: typeof raw.runId === "string" && raw.runId.trim() ? raw.runId.trim().slice(0, 128) : null,
      backend: typeof raw.backend === "string" && raw.backend.trim() ? raw.backend.trim() : null,
      model: typeof raw.model === "string" && raw.model.trim() ? raw.model.trim() : null,
      effort: typeof raw.effort === "string" && raw.effort.trim() ? raw.effort.trim() : null,
      account: typeof raw.account === "string" && raw.account.trim() ? raw.account.trim() : null,
      fallback: sanitizeFallback(raw.fallback),
    });
  }
  return out;
}

export function sanitizeEdges(rawEdges, validNodeIds) {
  if (!Array.isArray(rawEdges)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of rawEdges.slice(0, MAX_EDGES)) {
    if (!raw || typeof raw !== "object") continue;
    const id = String(raw.id || "").trim().slice(0, 64) || `edge_${out.length + 1}`;
    const from = String(raw.from || "").trim();
    const to = String(raw.to || "").trim();
    if (!from || !to || from === to || !validNodeIds.has(from) || !validNodeIds.has(to)) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    const kind = VALID_EDGE_KINDS.has(raw.kind) ? raw.kind : "handoff";
    const maxIterations = Math.max(1, Math.min(20, Math.round(Number(raw.maxIterations) || 5)));
    const iterations = Math.max(0, Math.round(Number(raw.iterations) || 0));
    out.push({
      id,
      from,
      to,
      kind,
      maxIterations,
      iterations,
      condition: String(raw.condition || "").slice(0, 240),
    });
  }
  return out;
}

/**
 * Determine whether a validator/reviewer node's reply indicates a pass or failure.
 * Explicit `VERDICT: PASS` / `VERDICT: FAIL` markers take precedence; otherwise
 * looks for clear failure keywords before falling back to pass.
 */
export function evaluateVerdict(text) {
  const s = String(text || "").trim();
  if (!s) return "fail";
  if (/\b(?:VERDICT\s*:\s*FAIL|CHANGES[_\s]REQUESTED|VALIDATION\s+FAILED|TESTS?\s+FAILED)\b/i.test(s)) return "fail";
  if (/\b(?:VERDICT\s*:\s*PASS|VALIDATION\s+PASSED|ALL\s+CHECKS?\s+PASSED|LGTM)\b/i.test(s)) return "pass";
  if (/\b(?:failed|failure|broken|regression|error:|bug found|does not pass|needs fix)\b/i.test(s)) return "fail";
  return "pass";
}

function publicGraph(graph) {
  const { handled: _handled, ...rest } = graph;
  return rest;
}

function clip(text, max) {
  const s = String(text || "").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

export function createRsiGraphManager({ projects, rpc, usageFallback, log = () => {} }) {
  const busyProjects = new Set();

  async function applyNodeFallback(project, runId, node) {
    if (!runId || !usageFallback || !Array.isArray(node.fallback) || !node.fallback.length) return;
    try {
      await usageFallback.set(project.dir, runId, node.fallback);
    } catch (error) {
      log(`rsi-graph: fallback apply failed for ${runId}: ${error.message}`);
    }
  }

  async function launchOrSteerNode(project, graph, node, messageText) {
    const existingAgents = project.agents();
    const live = node.runId ? existingAgents.find((a) => a.id === node.runId) : null;
    if (live) {
      await applyNodeFallback(project, live.id, node);
      await rpc("send", {
        workspaceId: project.workspaceId,
        runId: live.id,
        text: messageText,
      });
      return live.id;
    }

    const beforeIds = new Set(existingAgents.map((a) => a.id));
    const roleHeader = node.role === "validator"
      ? `[RSI Validator: ${node.name}]\nWhen done validating, end with either "VERDICT: PASS" or "VERDICT: FAIL" plus concise findings.`
      : `[RSI Agent: ${node.name} (${node.role})]`;
    const prompt = [roleHeader, node.prompt, messageText].filter(Boolean).join("\n\n");
    const taskRes = await rpc("task", {
      workspaceId: project.workspaceId,
      task: prompt,
      ...(node.backend ? { backend: node.backend } : {}),
      ...(node.model ? { model: node.model } : {}),
      ...(node.effort ? { effort: node.effort } : {}),
      ...(node.account ? { account: node.account } : {}),
    });

    let newRunId = taskRes?.runId || taskRes?.id || null;
    if (!newRunId) {
      await new Promise((r) => setTimeout(r, 800));
      const after = project.agents();
      const spawned = after.find((a) => !beforeIds.has(a.id));
      newRunId = spawned?.id || null;
    }
    if (newRunId) {
      node.runId = newRunId;
      await applyNodeFallback(project, newRunId, node);
    }
    return newRunId;
  }

  async function handle(project, params = {}) {
    const op = String(params.op || "get");
    const graph = readGraph(project.dir);

    if (op === "get") {
      return publicGraph(graph);
    }

    if (op === "save") {
      const nodes = sanitizeNodes(params.nodes);
      const nodeIds = new Set(nodes.map((n) => n.id));
      const prevEdgesById = new Map(graph.edges.map((e) => [e.id, e]));
      const edges = sanitizeEdges(params.edges, nodeIds).map((e) => {
        const prev = prevEdgesById.get(e.id);
        return prev ? { ...e, iterations: prev.iterations } : e;
      });
      const saved = writeGraph(project.dir, { ...graph, nodes, edges });
      // Keep live fallback configs in sync for any bound agents whose fallback changed.
      for (const node of saved.nodes) {
        if (node.runId && node.fallback?.length) {
          await applyNodeFallback(project, node.runId, node);
        }
      }
      return publicGraph(saved);
    }

    if (op === "bind") {
      const node = graph.nodes.find((n) => n.id === params.nodeId);
      if (!node) throw new Error("Node not found");
      node.runId = typeof params.runId === "string" && params.runId.trim() ? params.runId.trim() : null;
      if (Array.isArray(params.fallback)) node.fallback = sanitizeFallback(params.fallback);
      if (node.runId && node.fallback?.length) {
        await applyNodeFallback(project, node.runId, node);
      }
      const saved = writeGraph(project.dir, graph);
      return publicGraph(saved);
    }

    if (op === "launchNode") {
      const node = graph.nodes.find((n) => n.id === params.nodeId);
      if (!node) throw new Error("Node not found");
      const runId = await launchOrSteerNode(
        project,
        graph,
        node,
        String(params.message || node.prompt || `Start work as ${node.name}.`),
      );
      const saved = writeGraph(project.dir, graph);
      return { graph: publicGraph(saved), runId };
    }

    if (op === "run") {
      if (!graph.nodes.length) throw new Error("Add at least one agent node to the canvas first.");
      graph.active = true;
      graph.status = "running";
      if (params.resetIterations !== false) {
        for (const edge of graph.edges) edge.iterations = 0;
        graph.handled = {};
      }
      const incoming = new Set(graph.edges.filter((e) => e.kind !== "loop").map((e) => e.to));
      const targets = params.nodeId
        ? graph.nodes.filter((n) => n.id === params.nodeId)
        : graph.nodes.filter((n) => !incoming.has(n.id));
      const starters = targets.length ? targets : [graph.nodes[0]];
      for (const node of starters) {
        await launchOrSteerNode(project, graph, node, node.prompt || `Begin ${node.name} task.`);
        graph.log.push({ ts: Date.now(), from: null, to: node.id, kind: "start", verdict: null, iteration: 0 });
      }
      const saved = writeGraph(project.dir, graph);
      return publicGraph(saved);
    }

    if (op === "stop") {
      graph.active = false;
      graph.status = "stopped";
      const saved = writeGraph(project.dir, graph);
      return publicGraph(saved);
    }

    if (op === "reset") {
      graph.active = false;
      graph.status = "idle";
      for (const edge of graph.edges) edge.iterations = 0;
      graph.log = [];
      graph.handled = {};
      const saved = writeGraph(project.dir, graph);
      return publicGraph(saved);
    }

    throw new Error(`Unknown rsiCanvas op: ${op}`);
  }

  async function processProject(projectSnapshot) {
    const project = projects().find((p) => p.workspaceId === projectSnapshot.workspaceId);
    if (!project || project.coordinator || project.status === "cloning") return;
    if (busyProjects.has(project.workspaceId)) return;

    const graph = readGraph(project.dir);
    if (!graph.active || !graph.nodes.length || !graph.edges.length) return;

    busyProjects.add(project.workspaceId);
    try {
      const agentsById = new Map((projectSnapshot.agents || []).map((a) => [a.id, a]));
      let dirty = false;

      for (const node of graph.nodes) {
        if (!node.runId) continue;
        const agent = agentsById.get(node.runId);
        if (!agent || !SETTLED.has(agent.status)) continue;
        const outcome = String(agent.summary || agent.lastMessage || "").trim();
        if (!outcome) continue;

        const fp = crypto
          .createHash("sha256")
          .update(`${agent.id}|${agent.status}|${agent.updatedAt || 0}|${outcome.slice(0, 600)}`)
          .digest("hex")
          .slice(0, 16);
        if (graph.handled[node.id] === fp) continue;

        const outgoing = graph.edges.filter((e) => e.from === node.id);
        if (!outgoing.length) {
          graph.handled[node.id] = fp;
          dirty = true;
          continue;
        }

        graph.handled[node.id] = fp;
        dirty = true;

        for (const edge of outgoing) {
          const target = graph.nodes.find((n) => n.id === edge.to);
          if (!target) continue;

          if (edge.kind === "loop") {
            const verdict = evaluateVerdict(outcome);
            if (verdict === "pass") {
              graph.active = false;
              graph.status = "passed";
              graph.log.push({ ts: Date.now(), edgeId: edge.id, from: node.id, to: target.id, kind: "loop", verdict: "pass", iteration: edge.iterations });
              break;
            }
            if (edge.iterations >= edge.maxIterations) {
              graph.active = false;
              graph.status = "max_iterations";
              graph.log.push({ ts: Date.now(), edgeId: edge.id, from: node.id, to: target.id, kind: "loop", verdict: "max_iterations", iteration: edge.iterations });
              break;
            }
            edge.iterations += 1;
            const feedbackMsg = [
              `[RSI Loop iteration ${edge.iterations}/${edge.maxIterations} from ${node.name}]`,
              edge.condition ? `Validation criteria: ${edge.condition}` : "",
              `Feedback:\n${clip(outcome, 1800)}`,
              "Address the issues above and verify your changes.",
            ].filter(Boolean).join("\n\n");
            await launchOrSteerNode(project, graph, target, feedbackMsg);
            graph.log.push({ ts: Date.now(), edgeId: edge.id, from: node.id, to: target.id, kind: "loop", verdict: "fail", iteration: edge.iterations });
          } else {
            const label = edge.kind === "validate" ? "Validation request" : "Handoff";
            const msg = [
              `[RSI ${label} from ${node.name}]`,
              edge.condition ? `Criteria: ${edge.condition}` : "",
              `Upstream output:\n${clip(outcome, 1800)}`,
              edge.kind === "validate"
                ? 'Validate the work above and end your reply with "VERDICT: PASS" or "VERDICT: FAIL" plus specific findings.'
                : "",
            ].filter(Boolean).join("\n\n");
            await launchOrSteerNode(project, graph, target, msg);
            graph.log.push({ ts: Date.now(), edgeId: edge.id, from: node.id, to: target.id, kind: edge.kind, verdict: null, iteration: edge.iterations });
          }
        }
      }

      if (dirty) writeGraph(project.dir, graph);
    } catch (error) {
      log(`rsi-graph: ${project.name}: ${error.message}`);
    } finally {
      busyProjects.delete(project.workspaceId);
    }
  }

  function observeProjects(projectSnapshots) {
    for (const snap of projectSnapshots || []) {
      if (!snap || snap.coordinator || snap.status === "cloning") continue;
      void processProject(snap);
    }
  }

  return { handle, observeProjects };
}
