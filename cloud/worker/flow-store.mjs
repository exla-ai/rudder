// Per-project Agent Flow storage (`.rudder/flow.json`, v2).
//
// Splits persisted state cleanly into two halves so UI edits and live worker
// runs can never overwrite each other:
//   - `design`: { rev, nodes, edges }      (written only by the app via saveDesign)
//   - `run`:    { seq, active, status, bindings, iterations, handled, log }
//                                          (written only by the worker)
//
// Every operation runs through a per-project promise-chain lock and reads
// inside the lock before writing atomically.

import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "./utils.mjs";

export const FLOW_FILE = "flow.json";
export const MAX_NODES = 40;
export const MAX_EDGES = 80;
export const MAX_LOG = 50;
export const MAX_FALLBACKS = 3;
export const VALID_EDGE_MODES = new Set(["next", "check"]);

const projectLocks = new Map();

export function withProjectLock(projectDir, fn) {
  const prev = projectLocks.get(projectDir) || Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.then(
    () => { if (projectLocks.get(projectDir) === tail) projectLocks.delete(projectDir); },
    () => { if (projectLocks.get(projectDir) === tail) projectLocks.delete(projectDir); },
  );
  projectLocks.set(projectDir, tail);
  return next;
}

export function flowPath(projectDir) {
  return path.join(projectDir, ".rudder", FLOW_FILE);
}

export function emptyFlow() {
  return {
    version: 2,
    design: {
      rev: 0,
      nodes: [],
      edges: [],
    },
    run: {
      seq: 0,
      active: false,
      status: "idle",
      statusDetail: "",
      updatedAt: 0,
      stepCount: 0,
      bindings: {},
      iterations: {},
      pendingChecks: {},
      handled: {},
      log: [],
    },
  };
}

export function readFlow(projectDir) {
  const file = flowPath(projectDir);
  if (!fs.existsSync(file)) return emptyFlow();
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    throw new Error(`Corrupt flow file (${FLOW_FILE}): ${err.message}`);
  }
  if (!raw || typeof raw !== "object" || raw.version !== 2 || !raw.design || !raw.run) {
    throw new Error(`Unsupported flow file format in ${FLOW_FILE} (expected version 2).`);
  }
  return {
    version: 2,
    design: {
      rev: Math.max(0, Number(raw.design.rev) || 0),
      nodes: Array.isArray(raw.design.nodes) ? raw.design.nodes : [],
      edges: Array.isArray(raw.design.edges) ? raw.design.edges : [],
    },
    run: {
      seq: Math.max(0, Number(raw.run.seq) || 0),
      active: Boolean(raw.run.active),
      status: typeof raw.run.status === "string" ? raw.run.status : "idle",
      statusDetail: typeof raw.run.statusDetail === "string" ? raw.run.statusDetail : "",
      updatedAt: Number(raw.run.updatedAt) || 0,
      stepCount: Math.max(0, Number(raw.run.stepCount) || 0),
      bindings: raw.run.bindings && typeof raw.run.bindings === "object" ? { ...raw.run.bindings } : {},
      iterations: raw.run.iterations && typeof raw.run.iterations === "object" ? { ...raw.run.iterations } : {},
      pendingChecks: raw.run.pendingChecks && typeof raw.run.pendingChecks === "object" ? { ...raw.run.pendingChecks } : {},
      handled: raw.run.handled && typeof raw.run.handled === "object" ? { ...raw.run.handled } : {},
      log: Array.isArray(raw.run.log) ? raw.run.log.slice(-MAX_LOG) : [],
    },
  };
}

export function readFlowMeta(projectDir) {
  try {
    const file = flowPath(projectDir);
    if (!fs.existsSync(file)) return { rev: 0, seq: 0, active: false, status: "idle" };
    const flow = readFlow(projectDir);
    return {
      rev: flow.design.rev,
      seq: flow.run.seq,
      active: flow.run.active,
      status: flow.run.status,
    };
  } catch {
    return { rev: 0, seq: 0, active: false, status: "error" };
  }
}

export function writeFlow(projectDir, flow) {
  const clean = {
    version: 2,
    design: {
      rev: Math.max(0, Number(flow.design.rev) || 0),
      nodes: (flow.design.nodes || []).slice(0, MAX_NODES),
      edges: (flow.design.edges || []).slice(0, MAX_EDGES),
    },
    run: {
      seq: Math.max(0, Number(flow.run.seq) || 0),
      active: Boolean(flow.run.active),
      status: String(flow.run.status || "idle"),
      statusDetail: String(flow.run.statusDetail || "").slice(0, 240),
      updatedAt: Date.now(),
      stepCount: Math.max(0, Number(flow.run.stepCount) || 0),
      bindings: flow.run.bindings && typeof flow.run.bindings === "object" ? flow.run.bindings : {},
      iterations: flow.run.iterations && typeof flow.run.iterations === "object" ? flow.run.iterations : {},
      pendingChecks: flow.run.pendingChecks && typeof flow.run.pendingChecks === "object" ? flow.run.pendingChecks : {},
      handled: flow.run.handled && typeof flow.run.handled === "object" ? flow.run.handled : {},
      log: (flow.run.log || []).slice(-MAX_LOG),
    },
  };
  writeFileAtomic(flowPath(projectDir), `${JSON.stringify(clean, null, 2)}\n`, 0o600);
  return clean;
}

export function publicFlow(flow) {
  const { handled: _handled, ...publicRun } = flow.run;
  return {
    version: 2,
    design: flow.design,
    run: publicRun,
  };
}

function validateFallback(list) {
  if (list == null) return [];
  if (!Array.isArray(list)) throw new Error("Node fallback must be an array.");
  if (list.length > MAX_FALLBACKS) throw new Error(`At most ${MAX_FALLBACKS} fallback models are allowed.`);
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== "object") throw new Error("Invalid fallback entry.");
    const backend = String(item.backend || "").trim();
    const model = String(item.model || "").trim();
    if (!backend || !model) throw new Error("Fallback model requires backend and model.");
    out.push({
      backend,
      model,
      effort: String(item.effort || "auto").trim() || "auto",
      account: String(item.account || "main").trim() || "main",
      ...(item.name ? { name: String(item.name).slice(0, 80) } : {}),
    });
  }
  return out;
}

export function validateDesign(rawNodes, rawEdges) {
  if (!Array.isArray(rawNodes)) throw new Error("nodes must be an array.");
  if (!Array.isArray(rawEdges)) throw new Error("edges must be an array.");
  if (rawNodes.length > MAX_NODES) throw new Error(`At most ${MAX_NODES} agent nodes are allowed.`);
  if (rawEdges.length > MAX_EDGES) throw new Error(`At most ${MAX_EDGES} connections are allowed.`);

  const seenNodes = new Set();
  const nodes = [];
  for (const raw of rawNodes) {
    if (!raw || typeof raw !== "object") throw new Error("Invalid node object.");
    const id = String(raw.id || "").trim();
    if (!id || id.length > 64) throw new Error("Node id must be 1..64 characters.");
    if (seenNodes.has(id)) throw new Error(`Duplicate node id: ${id}`);
    seenNodes.add(id);
    const x = Number(raw.x);
    const y = Number(raw.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error(`Node ${id} has invalid coordinates.`);
    nodes.push({
      id,
      name: String(raw.name || "Agent").trim().slice(0, 80) || "Agent",
      prompt: String(raw.prompt || "").slice(0, 4000),
      x: Math.round(x),
      y: Math.round(y),
      backend: typeof raw.backend === "string" && raw.backend.trim() ? raw.backend.trim() : "claude",
      model: typeof raw.model === "string" && raw.model.trim() ? raw.model.trim() : null,
      effort: typeof raw.effort === "string" && raw.effort.trim() ? raw.effort.trim() : "auto",
      account: typeof raw.account === "string" && raw.account.trim() ? raw.account.trim() : "main",
      fallback: validateFallback(raw.fallback),
    });
  }

  const seenEdges = new Set();
  const seenPairs = new Set();
  const edges = [];
  for (const raw of rawEdges) {
    if (!raw || typeof raw !== "object") throw new Error("Invalid edge object.");
    const id = String(raw.id || "").trim();
    if (!id || id.length > 64) throw new Error("Edge id must be 1..64 characters.");
    if (seenEdges.has(id)) throw new Error(`Duplicate edge id: ${id}`);
    seenEdges.add(id);
    const from = String(raw.from || "").trim();
    const to = String(raw.to || "").trim();
    if (!seenNodes.has(from) || !seenNodes.has(to)) throw new Error(`Edge ${id} references unknown node.`);
    if (from === to) throw new Error(`Edge ${id} cannot connect a node to itself.`);
    const pairKey = `${from}->${to}`;
    if (seenPairs.has(pairKey)) throw new Error(`Duplicate connection from ${from} to ${to}.`);
    seenPairs.add(pairKey);
    const mode = String(raw.mode || "next").trim();
    if (!VALID_EDGE_MODES.has(mode)) throw new Error(`Invalid connection mode: ${mode}`);
    const maxRetries = Math.max(1, Math.min(20, Math.round(Number(raw.maxRetries) || 5)));
    edges.push({
      id,
      from,
      to,
      mode,
      maxRetries,
      note: String(raw.note || "").slice(0, 240),
    });
  }

  // Reject a manual reverse arrow on any `check` pair (check already loops back automatically).
  const checkPairs = new Set(edges.filter((e) => e.mode === "check").map((e) => `${e.from}->${e.to}`));
  for (const e of edges) {
    if (checkPairs.has(`${e.to}->${e.from}`)) {
      throw new Error("A Check & retry connection already loops back automatically; remove the reverse arrow.");
    }
  }

  return { nodes, edges };
}
