// Per-project Agent Flow autonomous runner.
//
// Plain-English execution model:
//   - Every node is an Agent.
//   - Every connection `from -> to` has one of two modes:
//       1. "next":  When `from` finishes a turn, pass its output to `to`.
//       2. "check": When `from` finishes a turn, ask `to` to check the work and
//                   start its reply with `VERDICT: PASS` or `VERDICT: FAIL`.
//                   When `to` finishes:
//                     - Explicit `VERDICT: PASS` -> continue along `to`'s outgoing
//                       connections (and any deferred `next` connections from `from`),
//                       or finish the flow as "passed" if none.
//                     - Explicit `VERDICT: FAIL` -> automatically send `to`'s
//                       feedback back to the exact author that requested the check,
//                       up to `edge.maxRetries` times (or stop as "max_retries").
//                     - Missing explicit verdict -> stop cleanly as "needs_verdict".

import crypto from "node:crypto";
import {
  publicFlow,
  readFlow,
  readFlowMeta,
  validateDesign,
  withProjectLock,
  writeFlow,
} from "./flow-store.mjs";

// Only genuinely completed turns advance the flow. "waiting" means blocked on
// a permission prompt, question, error, or interrupt — never treat it as done.
const SETTLED = new Set(["done", "review"]);
const MAX_RUN_STEPS = 40;

/**
 * Extract the explicit `VERDICT: PASS` or `VERDICT: FAIL` marker from an
 * agent's reply. Checks the first non-empty line first (matching our prompt),
 * otherwise takes the last explicit marker so echoed instructions never win.
 */
export function evaluateVerdict(text) {
  const s = String(text || "").trim();
  if (!s) return null;
  const firstLine = s.split(/\r?\n/, 1)[0];
  const firstMatch = /^\s*(?:[*_`>#-]+\s*)*VERDICT\s*:\s*(PASS|FAIL)\b/i.exec(firstLine);
  if (firstMatch) return firstMatch[1].toLowerCase();
  const re = /\bVERDICT\s*:\s*(PASS|FAIL)\b/gi;
  let last = null;
  let m;
  while ((m = re.exec(s)) !== null) {
    last = m[1].toLowerCase();
  }
  return last;
}

function clip(text, max) {
  const s = String(text || "").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/**
 * Key a settled turn by (agent.id, inputAt, outcome prefix) — NOT by mutable
 * `status` or `updatedAt` — so one finished turn is handled exactly once.
 */
function fingerprintTurn(agent) {
  const outcome = String(agent.summary || agent.lastMessage || "").trim();
  if (!outcome) return null;
  return crypto
    .createHash("sha256")
    .update(`${agent.id}|${agent.inputAt || 0}|${outcome.slice(0, 400)}`)
    .digest("hex")
    .slice(0, 16);
}

/**
 * Pure step planner: given the current flow state and a map of live project
 * agents, returns the next `run` state and a list of outbound effects
 * (`{ targetNodeId, message, isChecker }`) to execute.
 */
export function planFlowStep(flow, agentsById, now = Date.now()) {
  const { nodes, edges } = flow.design;
  const run = {
    ...flow.run,
    bindings: { ...flow.run.bindings },
    iterations: { ...flow.run.iterations },
    pendingChecks: { ...(flow.run.pendingChecks || {}) },
    handled: { ...flow.run.handled },
    log: [...flow.run.log],
  };
  const effects = [];
  let changed = false;

  if (!run.active || !nodes.length || !edges.length) {
    return { run, effects, changed: false };
  }

  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const edgeById = new Map(edges.map((e) => [e.id, e]));

  for (const node of nodes) {
    if (!run.active) break;
    const runId = run.bindings[node.id];
    if (!runId) continue;
    const agent = agentsById.get(runId);
    if (!agent) continue;

    if (agent.status === "failed") {
      run.active = false;
      run.status = "stopped";
      run.statusDetail = `${node.name} failed.`;
      changed = true;
      break;
    }

    if (!SETTLED.has(agent.status)) continue;
    const fp = fingerprintTurn(agent);
    if (!fp || run.handled[node.id] === fp) continue;

    if (run.stepCount >= MAX_RUN_STEPS) {
      run.active = false;
      run.status = "max_retries";
      run.statusDetail = `Reached safety cap of ${MAX_RUN_STEPS} steps.`;
      changed = true;
      break;
    }

    const outcome = String(agent.summary || agent.lastMessage || "").trim();
    const pending = run.pendingChecks[node.id] || null;
    const incomingChecks = edges.filter((e) => e.to === node.id && e.mode === "check");
    const checkEdge = (pending && edgeById.get(pending.edgeId)) || incomingChecks[0] || null;
    const outgoing = edges.filter((e) => e.from === node.id);

    run.handled[node.id] = fp;
    changed = true;

    // 1. If this node was acting as a checker, evaluate its explicit verdict.
    if (checkEdge) {
      delete run.pendingChecks[node.id];
      const verdict = evaluateVerdict(outcome);
      const author = nodeById.get(pending?.authorId || checkEdge.from);

      if (verdict === null) {
        run.active = false;
        run.status = "needs_verdict";
        run.statusDetail = `${node.name} finished without a VERDICT: PASS or VERDICT: FAIL line.`;
        run.log.push({
          ts: now,
          edgeId: checkEdge.id,
          from: node.id,
          to: checkEdge.from,
          kind: "needs_verdict",
          verdict: null,
          iteration: run.iterations[checkEdge.id] || 0,
        });
        break;
      }

      if (verdict === "fail") {
        const used = run.iterations[checkEdge.id] || 0;
        if (used >= checkEdge.maxRetries) {
          run.active = false;
          run.status = "max_retries";
          run.statusDetail = `${node.name} still found issues after ${checkEdge.maxRetries} retries.`;
          run.log.push({
            ts: now,
            edgeId: checkEdge.id,
            from: node.id,
            to: checkEdge.from,
            kind: "max_retries",
            verdict: "fail",
            iteration: used,
          });
          break;
        }
        const nextIter = used + 1;
        run.iterations[checkEdge.id] = nextIter;
        run.stepCount += 1;
        if (author) {
          const feedbackMsg = [
            `[Flow retry ${nextIter}/${checkEdge.maxRetries} — feedback from ${node.name}]`,
            checkEdge.note ? `Check criteria: ${checkEdge.note}` : "",
            `Findings:\n${clip(outcome, 1800)}`,
            "Please address the findings above and verify your changes.",
          ].filter(Boolean).join("\n\n");
          effects.push({ targetNodeId: author.id, message: feedbackMsg, isChecker: false });
          run.log.push({
            ts: now,
            edgeId: checkEdge.id,
            from: node.id,
            to: author.id,
            kind: "retry",
            verdict: "fail",
            iteration: nextIter,
          });
        }
        continue;
      }

      // verdict === "pass"
      run.log.push({
        ts: now,
        edgeId: checkEdge.id,
        from: node.id,
        to: checkEdge.from,
        kind: "passed",
        verdict: "pass",
        iteration: run.iterations[checkEdge.id] || 0,
      });

      // Release any `next` edges that were waiting on this check from the author,
      // plus any outgoing edges from the checker itself.
      const authorDeferredNext = author
        ? edges.filter((e) => e.from === author.id && e.mode === "next" && e.to !== node.id)
        : [];
      const toFire = [...authorDeferredNext, ...outgoing];
      if (!toFire.length) {
        run.active = false;
        run.status = "passed";
        run.statusDetail = `${node.name} passed the check.`;
        break;
      }
      for (const edge of toFire) {
        const target = nodeById.get(edge.to);
        if (!target) continue;
        const isCheck = edge.mode === "check";
        if (isCheck) run.pendingChecks[target.id] = { edgeId: edge.id, authorId: edge.from };
        run.stepCount += 1;
        const srcName = nodeById.get(edge.from)?.name || node.name;
        const msg = [
          isCheck ? `[Check request from ${srcName}]` : `[Passed from ${srcName} (approved by ${node.name})]`,
          edge.note ? (isCheck ? `What to check: ${edge.note}` : `Note: ${edge.note}`) : "",
          `Approved summary:\n${clip(outcome, 1800)}`,
          isCheck ? 'Start your reply with "VERDICT: PASS" or "VERDICT: FAIL" on the first line, followed by concise findings.' : "",
        ].filter(Boolean).join("\n\n");
        effects.push({ targetNodeId: target.id, message: msg, isChecker: isCheck });
        run.log.push({ ts: now, edgeId: edge.id, from: edge.from, to: target.id, kind: edge.mode, verdict: null, iteration: run.iterations[edge.id] || 0 });
      }
      continue;
    }

    // 2. Regular node finished. If it has outgoing `check` edges, run those FIRST
    //    (holding any sibling `next` edges until the check passes!).
    if (!outgoing.length) {
      // Terminal node of a pure `Then` chain finished. If no other bound agent
      // is still working and no check is pending, mark the flow complete.
      const anyWorking = nodes.some((n) => {
        if (n.id === node.id) return false;
        const rid = run.bindings[n.id];
        const a = rid ? agentsById.get(rid) : null;
        return a && a.status === "working";
      });
      if (!anyWorking && !Object.keys(run.pendingChecks).length) {
        run.active = false;
        run.status = "passed";
        run.statusDetail = `${node.name} finished.`;
      }
      continue;
    }

    const outgoingChecks = outgoing.filter((e) => e.mode === "check");
    const toTrigger = outgoingChecks.length ? outgoingChecks : outgoing;

    for (const edge of toTrigger) {
      const target = nodeById.get(edge.to);
      if (!target) continue;
      const isCheck = edge.mode === "check";
      if (isCheck) run.pendingChecks[target.id] = { edgeId: edge.id, authorId: node.id };
      run.stepCount += 1;
      const msg = [
        isCheck ? `[Check request from ${node.name}]` : `[Passed from ${node.name}]`,
        edge.note ? (isCheck ? `What to check: ${edge.note}` : `Note: ${edge.note}`) : "",
        `Previous agent output:\n${clip(outcome, 1800)}`,
        isCheck
          ? 'Start your reply with "VERDICT: PASS" or "VERDICT: FAIL" on the first line, followed by concise findings.'
          : "",
      ].filter(Boolean).join("\n\n");
      effects.push({ targetNodeId: target.id, message: msg, isChecker: isCheck });
      run.log.push({
        ts: now,
        edgeId: edge.id,
        from: node.id,
        to: target.id,
        kind: edge.mode,
        verdict: null,
        iteration: run.iterations[edge.id] || 0,
      });
    }
  }

  if (changed) run.seq += 1;
  return { run, effects, changed };
}

function fallbacksEqual(a, b) {
  return JSON.stringify(a || []) === JSON.stringify(b || []);
}

export function createFlowManager({ projects, rpc, usageFallback, log = () => {} }) {
  function applyNodeFallback(project, runId, node) {
    if (!runId || !usageFallback || !Array.isArray(node.fallback)) return;
    try {
      if (typeof usageFallback.save === "function") {
        usageFallback.save(project.dir, runId, node.fallback);
      }
    } catch (error) {
      log(`flow: fallback apply failed for ${runId}: ${error.message}`);
    }
  }

  async function launchOrSteerNode(project, flow, node, messageText, { isChecker = false } = {}) {
    const existingAgents = project.agents();
    const boundId = flow.run.bindings[node.id] || null;
    const live = boundId ? existingAgents.find((a) => a.id === boundId) : null;
    if (live) {
      const sent = await rpc("send", {
        workspaceId: project.workspaceId,
        runId: live.id,
        text: messageText,
      });
      if (sent && sent.ok === false && sent.status === "refused") {
        throw new Error(`${node.name} could not accept the message (${sent.code || sent.error || "refused"}).`);
      }
      return live.id;
    }

    const beforeIds = new Set(existingAgents.map((a) => a.id));
    const header = isChecker
      ? `[Flow Agent: ${node.name}]\nStart your reply with "VERDICT: PASS" or "VERDICT: FAIL" on the first line, followed by concise findings.`
      : `[Flow Agent: ${node.name}]`;
    // Avoid duplicating node.prompt when messageText already equals node.prompt.
    const parts = [header];
    if (node.prompt && node.prompt.trim() !== String(messageText || "").trim()) {
      parts.push(node.prompt.trim());
    }
    if (messageText && String(messageText).trim()) parts.push(String(messageText).trim());
    const prompt = parts.join("\n\n");

    const taskRes = await rpc("task", {
      workspaceId: project.workspaceId,
      text: prompt,
    });

    let newRunId = taskRes?.runId || taskRes?.id || null;
    if (!newRunId) {
      // Wait briefly for the dashboard to materialize the new agent run so we bind it immediately.
      for (let i = 0; i < 16; i++) {
        await new Promise((r) => setTimeout(r, 200));
        const after = project.agents();
        const spawned = after.find((a) => !beforeIds.has(a.id));
        if (spawned?.id) {
          newRunId = spawned.id;
          break;
        }
      }
    }
    if (newRunId) {
      flow.run.bindings[node.id] = newRunId;
      if (node.fallback?.length) applyNodeFallback(project, newRunId, node);
    }
    return newRunId;
  }

  async function handle(project, params = {}) {
    const op = String(params.op || "get");

    if (op === "get") {
      return withProjectLock(project.dir, () => publicFlow(readFlow(project.dir)));
    }

    if (op === "saveDesign") {
      return withProjectLock(project.dir, () => {
        const flow = readFlow(project.dir);
        const prevNodesById = new Map(flow.design.nodes.map((n) => [n.id, n]));
        const { nodes, edges } = validateDesign(params.nodes, params.edges);
        const validNodeIds = new Set(nodes.map((n) => n.id));
        const validEdgeIds = new Set(edges.map((e) => e.id));

        for (const id of Object.keys(flow.run.iterations)) {
          if (!validEdgeIds.has(id)) delete flow.run.iterations[id];
        }
        for (const id of Object.keys(flow.run.pendingChecks || {})) {
          if (!validNodeIds.has(id)) delete flow.run.pendingChecks[id];
        }

        flow.design = { rev: flow.design.rev + 1, nodes, edges };
        const saved = writeFlow(project.dir, flow);

        // Only sync usage fallback on live bound agents whose fallback list actually changed.
        for (const node of saved.design.nodes) {
          const boundId = saved.run.bindings[node.id];
          if (!boundId) continue;
          const prev = prevNodesById.get(node.id);
          if (!prev || !fallbacksEqual(prev.fallback, node.fallback)) {
            applyNodeFallback(project, boundId, node);
          }
        }
        return publicFlow(saved);
      });
    }

    if (op === "bind") {
      return withProjectLock(project.dir, () => {
        const flow = readFlow(project.dir);
        const node = flow.design.nodes.find((n) => n.id === params.nodeId);
        if (!node) throw new Error("Agent node not found.");
        const runId = typeof params.runId === "string" && params.runId.trim() ? params.runId.trim().slice(0, 128) : null;
        if (runId) {
          flow.run.bindings[node.id] = runId;
          if (node.fallback?.length) applyNodeFallback(project, runId, node);
        } else {
          delete flow.run.bindings[node.id];
        }
        flow.run.seq += 1;
        return publicFlow(writeFlow(project.dir, flow));
      });
    }

    if (op === "launchNode") {
      return withProjectLock(project.dir, async () => {
        const flow = readFlow(project.dir);
        const node = flow.design.nodes.find((n) => n.id === params.nodeId);
        if (!node) throw new Error("Agent node not found.");

        const existingAgents = project.agents();
        const boundId = flow.run.bindings[node.id];
        const live = boundId ? existingAgents.find((a) => a.id === boundId) : null;
        if (live) {
          return { flow: publicFlow(flow), runId: live.id, alreadyRunning: true };
        }

        const isChecker = flow.design.edges.some((e) => e.to === node.id && e.mode === "check");
        const runId = await launchOrSteerNode(
          project,
          flow,
          node,
          String(params.message || node.prompt || `Start work as ${node.name}.`),
          { isChecker },
        );
        flow.run.seq += 1;
        const saved = writeFlow(project.dir, flow);
        return { flow: publicFlow(saved), runId, alreadyRunning: false };
      });
    }

    if (op === "run") {
      return withProjectLock(project.dir, async () => {
        const flow = readFlow(project.dir);
        if (!flow.design.nodes.length) throw new Error("Add at least one agent to the canvas first.");
        flow.run.active = true;
        flow.run.status = "running";
        flow.run.statusDetail = "";
        flow.run.stepCount = 0;
        flow.run.iterations = {};
        flow.run.pendingChecks = {};

        // Snapshot current settled turns into `handled` so stale turns from
        // before this run do not immediately replay.
        const agentsById = new Map((project.agents() || []).map((a) => [a.id, a]));
        const nextHandled = {};
        for (const node of flow.design.nodes) {
          const runId = flow.run.bindings[node.id];
          const live = runId ? agentsById.get(runId) : null;
          const fp = live ? fingerprintTurn(live) : null;
          if (fp) nextHandled[node.id] = fp;
        }
        flow.run.handled = nextHandled;

        const incoming = new Set(flow.design.edges.map((e) => e.to));
        const targets = params.nodeId
          ? flow.design.nodes.filter((n) => n.id === params.nodeId)
          : flow.design.nodes.filter((n) => !incoming.has(n.id));
        const starters = targets.length ? targets : [flow.design.nodes[0]];

        // Persist run state before firing starter RPCs so a partial failure doesn't leave stale state.
        flow.run.seq += 1;
        writeFlow(project.dir, flow);

        for (const node of starters) {
          const isChecker = flow.design.edges.some((e) => e.to === node.id && e.mode === "check");
          await launchOrSteerNode(project, flow, node, node.prompt || `Begin ${node.name} task.`, { isChecker });
          flow.run.log.push({ ts: Date.now(), from: null, to: node.id, kind: "start", verdict: null, iteration: 0 });
        }

        flow.run.seq += 1;
        return publicFlow(writeFlow(project.dir, flow));
      });
    }

    if (op === "stop") {
      return withProjectLock(project.dir, () => {
        const flow = readFlow(project.dir);
        flow.run.active = false;
        flow.run.status = "stopped";
        flow.run.statusDetail = "Stopped by user (running agents continue on their own).";
        flow.run.seq += 1;
        return publicFlow(writeFlow(project.dir, flow));
      });
    }

    if (op === "reset") {
      return withProjectLock(project.dir, () => {
        const flow = readFlow(project.dir);
        flow.run.active = false;
        flow.run.status = "idle";
        flow.run.statusDetail = "";
        flow.run.stepCount = 0;
        flow.run.iterations = {};
        flow.run.pendingChecks = {};
        flow.run.handled = {};
        flow.run.log = [];
        flow.run.seq += 1;
        return publicFlow(writeFlow(project.dir, flow));
      });
    }

    throw new Error(`Unknown flow op: ${op}`);
  }

  async function processProject(projectSnapshot) {
    const project = projects().find((p) => p.workspaceId === projectSnapshot.workspaceId);
    if (!project || project.coordinator || project.status === "cloning") return;

    await withProjectLock(project.dir, async () => {
      let flow;
      try {
        flow = readFlow(project.dir);
      } catch (err) {
        log(`flow: ${project.name}: ${err.message}`);
        return;
      }
      if (!flow.run.active || !flow.design.nodes.length || !flow.design.edges.length) return;

      const agentsById = new Map((projectSnapshot.agents || []).map((a) => [a.id, a]));
      const { run, effects, changed } = planFlowStep(flow, agentsById);
      if (!changed) return;

      // Persist `handled` / `iterations` / `pendingChecks` BEFORE executing
      // effects so a failed downstream effect NEVER replays earlier effects.
      flow.run = run;
      writeFlow(project.dir, flow);

      const nodeById = new Map(flow.design.nodes.map((n) => [n.id, n]));
      for (const eff of effects) {
        const target = nodeById.get(eff.targetNodeId);
        if (!target) continue;
        try {
          await launchOrSteerNode(project, flow, target, eff.message, { isChecker: eff.isChecker });
        } catch (err) {
          flow.run.active = false;
          flow.run.status = "stopped";
          flow.run.statusDetail = err.message;
          flow.run.seq += 1;
          writeFlow(project.dir, flow);
          log(`flow: ${project.name}: ${err.message}`);
          return;
        }
      }
      writeFlow(project.dir, flow);
    }).catch((error) => {
      log(`flow: ${project.name}: ${error.message}`);
    });
  }

  function observeProjects(projectSnapshots) {
    for (const snap of projectSnapshots || []) {
      if (!snap || snap.coordinator || snap.status === "cloning") continue;
      void processProject(snap);
    }
  }

  return { handle, observeProjects, meta: readFlowMeta };
}
