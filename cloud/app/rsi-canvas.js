// Interactive Project RSI Agent Flow Canvas (/app/p/:ws/flow).
// Build diagrams of named agents, validators, and feedback loops for a project,
// configure "When usage runs out" fallback chains per node, and click/double-click
// any node to smoothly zoom in and open its live chat.

import { api, app, showError, toast, track } from "/app/core.js";
import { escapeHtml, h, icon, setText } from "/app/render.js";
import { harnessLogo } from "/app/harness-logos.js";

const NODE_W = 248;
const NODE_H = 128;
const ROLES = [
  { id: "builder", label: "Builder" },
  { id: "validator", label: "Validator" },
  { id: "reviewer", label: "Reviewer" },
  { id: "researcher", label: "Researcher" },
  { id: "custom", label: "Custom" },
];
const EDGE_KINDS = ["handoff", "validate", "loop"];
const EFFORTS = ["auto", "low", "medium", "high", "xhigh", "max"];

const uid = (prefix) => `${prefix}_${Math.random().toString(36).slice(2, 8)}`;

const TEMPLATES = {
  rsi_loop: () => {
    const a = uid("node");
    const b = uid("node");
    return {
      nodes: [
        { id: a, name: "Builder", role: "builder", prompt: "Implement the requested change cleanly and run targeted checks.", x: 140, y: 180, runId: null, backend: "claude", model: null, effort: "auto", account: "main", fallback: [] },
        { id: b, name: "Validator", role: "validator", prompt: "Review the diff, run tests, and check for edge cases. End with VERDICT: PASS or VERDICT: FAIL.", x: 520, y: 180, runId: null, backend: "codex", model: null, effort: "auto", account: "main", fallback: [] },
      ],
      edges: [
        { id: uid("edge"), from: a, to: b, kind: "validate", maxIterations: 5, iterations: 0, condition: "All checks and tests pass" },
        { id: uid("edge"), from: b, to: a, kind: "loop", maxIterations: 5, iterations: 0, condition: "Fix validator findings" },
      ],
    };
  },
  pipeline: () => {
    const a = uid("node");
    const b = uid("node");
    const c = uid("node");
    return {
      nodes: [
        { id: a, name: "Researcher", role: "researcher", prompt: "Investigate the codebase and produce a concise implementation spec.", x: 80, y: 180, runId: null, backend: "antigravity", model: null, effort: "auto", account: "main", fallback: [] },
        { id: b, name: "Builder", role: "builder", prompt: "Implement the spec cleanly with minimal diff.", x: 410, y: 180, runId: null, backend: "claude", model: null, effort: "auto", account: "main", fallback: [] },
        { id: c, name: "Validator", role: "validator", prompt: "Verify tests, types, and regressions. End with VERDICT: PASS or VERDICT: FAIL.", x: 740, y: 180, runId: null, backend: "codex", model: null, effort: "auto", account: "main", fallback: [] },
      ],
      edges: [
        { id: uid("edge"), from: a, to: b, kind: "handoff", maxIterations: 5, iterations: 0, condition: "" },
        { id: uid("edge"), from: b, to: c, kind: "validate", maxIterations: 5, iterations: 0, condition: "Tests & checks pass" },
        { id: uid("edge"), from: c, to: b, kind: "loop", maxIterations: 5, iterations: 0, condition: "Retry on failure" },
      ],
    };
  },
};

export function RsiCanvasScreen({ ws, store, navigate, projectPath, agentPath, goBack }) {
  const el = h(`<section class="rsi-screen" aria-label="Agent Flow Canvas">
    <header class="rsi-topbar">
      <button type="button" class="icon-btn rsi-back" aria-label="Back to project">${icon("back")}</button>
      <div class="rsi-title-group">
        <span class="rsi-title">Agent Flow</span>
        <span class="rsi-pill">Idle</span>
      </div>
      <button type="button" class="btn small rsi-add-agent">${icon("plus")}<span>Agent</span></button>
      <button type="button" class="btn small rsi-add-val">${icon("check")}<span>Validator</span></button>
      <select class="input rsi-tpl" aria-label="Starter templates" style="width:auto;padding:5px 8px;font-size:12px">
        <option value="">Templates…</option>
        <option value="rsi_loop">Builder → Validator Loop</option>
        <option value="pipeline">Research → Build → Verify</option>
        <option value="sync_live">Import live project agents</option>
      </select>
      <button type="button" class="btn small accent rsi-run">Run loop</button>
      <button type="button" class="btn small rsi-reset" title="Reset loop counters">Reset</button>
    </header>
    <div class="rsi-stage">
      <div class="rsi-world">
        <svg class="rsi-edges"></svg>
        <div class="rsi-edge-labels"></div>
        <div class="rsi-nodes"></div>
      </div>
      <div class="rsi-empty-hint" hidden>
        <div class="rsi-empty-card">
          <h3>Design your project's agent loop</h3>
          <p>Drop agents and validators on the canvas, wire handoff or validation loops, set fallback models for when usage runs out, and click any node to zoom straight into its chat.</p>
          <div class="rsi-empty-acts">
            <button type="button" class="btn accent rsi-start-loop">Builder → Validator Loop</button>
            <button type="button" class="btn rsi-start-sync">Import live agents</button>
          </div>
        </div>
      </div>
      <div class="rsi-zoom-controls">
        <button type="button" class="icon-btn rsi-z-out" aria-label="Zoom out" title="Zoom out">−</button>
        <button type="button" class="btn small rsi-z-fit" title="Fit to view">100%</button>
        <button type="button" class="icon-btn rsi-z-in" aria-label="Zoom in" title="Zoom in">+</button>
      </div>
      <aside class="rsi-inspector" hidden aria-label="Node inspector">
        <div class="rsi-insp-head">
          <span class="rsi-insp-title">Agent</span>
          <button type="button" class="icon-btn rsi-insp-close" aria-label="Close inspector">${icon("x")}</button>
        </div>
        <div class="rsi-insp-body"></div>
      </aside>
    </div>
  </section>`);

  const $ = (s) => el.querySelector(s);
  const titleEl = $(".rsi-title");
  const pillEl = $(".rsi-pill");
  const runBtn = $(".rsi-run");
  const tplSel = $(".rsi-tpl");
  const stageEl = $(".rsi-stage");
  const worldEl = $(".rsi-world");
  const edgesSvg = $(".rsi-edges");
  const edgeLabelsEl = $(".rsi-edge-labels");
  const nodesEl = $(".rsi-nodes");
  const emptyEl = $(".rsi-empty-hint");
  const zoomFitBtn = $(".rsi-z-fit");
  const inspEl = $(".rsi-inspector");
  const inspTitle = $(".rsi-insp-title");
  const inspBody = $(".rsi-insp-body");

  let graph = { version: 1, active: false, status: "idle", nodes: [], edges: [], log: [] };
  let selectedId = null;
  let modelsCatalog = null;
  let tx = 40;
  let ty = 40;
  let scale = 1;
  let saveTimer = 0;
  let connectingFrom = null;
  let destroyed = false;

  const project = () => (store.state?.projects || []).find((p) => p.workspaceId === ws) || null;
  const projectAgents = () => (project()?.agents || []).filter((a) => a && !a.pending);
  const liveAgentFor = (node) => (node?.runId ? projectAgents().find((a) => a.id === node.runId) || null : null);

  function applyTransform() {
    worldEl.style.transform = `translate(${tx}px, ${ty}px) scale(${scale})`;
    setText(zoomFitBtn, `${Math.round(scale * 100)}%`);
  }

  function fitView() {
    if (!graph.nodes.length) { tx = 40; ty = 40; scale = 1; applyTransform(); return; }
    const rect = stageEl.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const n of graph.nodes) {
      minX = Math.min(minX, n.x);
      minY = Math.min(minY, n.y);
      maxX = Math.max(maxX, n.x + NODE_W);
      maxY = Math.max(maxY, n.y + NODE_H);
    }
    const availW = selectedId && rect.width > 720 ? rect.width - 370 : rect.width;
    const pad = 80;
    const w = Math.max(320, maxX - minX + pad * 2);
    const hgt = Math.max(240, maxY - minY + pad * 2);
    scale = Math.max(0.45, Math.min(1.15, Math.min(availW / w, rect.height / hgt)));
    tx = (availW - (maxX - minX) * scale) / 2 - minX * scale;
    ty = (rect.height - (maxY - minY) * scale) / 2 - minY * scale;
    applyTransform();
  }

  function scheduleSave() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(async () => {
      if (destroyed) return;
      try {
        const res = await api("/api/app/rsi-canvas", {
          method: "POST",
          body: { workspace: ws, op: "save", nodes: graph.nodes, edges: graph.edges },
        });
        if (res && !destroyed) graph = { ...graph, ...res };
      } catch (err) {
        showError(err);
      }
    }, 350);
  }

  async function zoomIntoNodeAndOpenChat(node) {
    if (!node) return;
    let runId = node.runId;
    if (!runId) {
      toast(`Starting ${node.name}…`);
      try {
        // Flush any unsaved edits first so launchNode uses latest prompt/model/fallback.
        await api("/api/app/rsi-canvas", {
          method: "POST",
          body: { workspace: ws, op: "save", nodes: graph.nodes, edges: graph.edges },
        });
        const res = await api("/api/app/rsi-canvas", {
          method: "POST",
          body: { workspace: ws, op: "launchNode", nodeId: node.id },
        });
        if (res?.graph) graph = res.graph;
        runId = res?.runId || graph.nodes.find((n) => n.id === node.id)?.runId;
        await app.refreshState?.();
      } catch (err) {
        showError(err);
        return;
      }
    }
    if (!runId) {
      toast("Agent is starting; open it once it appears.", { error: true });
      return;
    }
    track("feature_used", { feature: "rsi_canvas_zoom_chat" });
    const rect = stageEl.getBoundingClientRect();
    const cx = node.x + NODE_W / 2;
    const cy = node.y + NODE_H / 2;
    const targetScale = Math.min(2.1, Math.max(1.55, scale * 1.65));
    tx = rect.width / 2 - cx * targetScale;
    ty = rect.height / 2 - cy * targetScale;
    scale = targetScale;
    stageEl.classList.add("zooming");
    applyTransform();
    setTimeout(() => {
      if (!destroyed) navigate(agentPath(ws, runId));
    }, 230);
  }

  function renderHeader() {
    const p = project();
    setText(titleEl, p ? `${p.name} · Agent Flow` : "Agent Flow");
    const status = graph.status || "idle";
    pillEl.className = `rsi-pill ${status}`;
    const maxIter = graph.edges.reduce((m, e) => (e.kind === "loop" ? Math.max(m, e.iterations || 0) : m), 0);
    const label = status === "running"
      ? (maxIter ? `Running · iter ${maxIter}` : "Running")
      : status === "passed"
        ? "Validated"
        : status === "max_iterations"
          ? "Max iterations"
          : status === "stopped"
            ? "Stopped"
            : "Idle";
    setText(pillEl, label);
    setText(runBtn, graph.active ? "Stop loop" : "Run loop");
    runBtn.classList.toggle("accent", !graph.active);
  }

  function renderEdges() {
    const byId = new Map(graph.nodes.map((n) => [n.id, n]));
    const paths = [];
    const labels = [];
    for (const edge of graph.edges) {
      const from = byId.get(edge.from);
      const to = byId.get(edge.to);
      if (!from || !to) continue;
      const x1 = from.x + NODE_W;
      const y1 = from.y + NODE_H / 2;
      const x2 = to.x;
      const y2 = to.y + NODE_H / 2;
      let d, mx, my;
      if (x1 <= x2 - 20) {
        const dx = Math.max(60, (x2 - x1) * 0.45);
        d = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
        mx = (x1 + x2) / 2;
        my = (y1 + y2) / 2;
      } else {
        // Loop-back arc underneath nodes.
        const loopY = Math.max(from.y, to.y) + NODE_H + 56;
        d = `M ${x1} ${y1} C ${x1 + 70} ${y1}, ${x1 + 70} ${loopY}, ${(x1 + x2) / 2} ${loopY} S ${x2 - 70} ${y2}, ${x2} ${y2}`;
        mx = (x1 + x2) / 2;
        my = loopY;
      }
      paths.push(`<path class="rsi-edge-path k-${edge.kind}${graph.active ? " active" : ""}" data-edge="${escapeHtml(edge.id)}" d="${d}" />`);
      const text = edge.kind === "loop"
        ? `loop ${edge.iterations || 0}/${edge.maxIterations || 5}`
        : edge.kind;
      const lbl = h(`<button type="button" class="rsi-edge-label k-${edge.kind}" style="left:${mx}px;top:${my}px" title="Click to cycle type, Shift+click to remove">${escapeHtml(text)}</button>`);
      lbl.addEventListener("click", (ev) => {
        ev.stopPropagation();
        if (ev.shiftKey) {
          graph.edges = graph.edges.filter((x) => x.id !== edge.id);
        } else {
          edge.kind = EDGE_KINDS[(EDGE_KINDS.indexOf(edge.kind) + 1) % EDGE_KINDS.length];
        }
        scheduleSave();
        render();
      });
      labels.push(lbl);
    }
    edgesSvg.innerHTML = paths.join("");
    edgeLabelsEl.replaceChildren(...labels);
  }

  function renderNodes() {
    emptyEl.hidden = graph.nodes.length > 0;
    const frag = document.createDocumentFragment();
    for (const node of graph.nodes) {
      const live = liveAgentFor(node);
      const st = live?.status || "blueprint";
      const backend = live?.backend || node.backend || "claude";
      const modelLabel = live?.modelName || live?.model || node.model || "Default model";
      const fallbacks = (live?.fallback?.models?.length ? live.fallback.models : node.fallback) || [];
      const preview = live?.summary || live?.lastMessage || node.prompt || "Click to configure or double-click to zoom into chat.";

      const card = h(`<div class="rsi-node st-${escapeHtml(st)}${selectedId === node.id ? " selected" : ""}" style="left:${node.x}px;top:${node.y}px">
        <div class="rsi-port in" title="Drop connection here"></div>
        <div class="rsi-port out" title="Drag to another node to connect"></div>
        <div class="rsi-node-head">
          <span class="rsi-dot ${escapeHtml(st)}" title="${escapeHtml(st)}"></span>
          <span class="rsi-node-name"></span>
          <span class="rsi-role r-${escapeHtml(node.role)}">${escapeHtml(node.role)}</span>
        </div>
        <div class="rsi-node-meta">
          ${harnessLogo(backend)}
          <span>${escapeHtml(modelLabel)}</span>
          ${fallbacks.length ? `<span class="rsi-fb-tag" title="When usage runs out: ${escapeHtml(fallbacks.map((f) => f.name || f.model).join(' → '))}">${fallbacks.length} fallback${fallbacks.length === 1 ? "" : "s"}</span>` : ""}
        </div>
        <div class="rsi-node-preview"></div>
        <div class="rsi-node-foot">
          <span style="font-size:11px;color:var(--muted)">${live ? escapeHtml(st) : "Not started"}</span>
          <button type="button" class="rsi-open-btn">${live ? "Zoom into chat →" : "Launch & open →"}</button>
        </div>
      </div>`);
      setText(card.querySelector(".rsi-node-name"), node.name);
      setText(card.querySelector(".rsi-node-preview"), preview);

      card.querySelector(".rsi-open-btn").addEventListener("click", (ev) => {
        ev.stopPropagation();
        void zoomIntoNodeAndOpenChat(node);
      });

      // Output port drag -> connect to another node's input port or card
      card.querySelector(".rsi-port.out").addEventListener("pointerdown", (ev) => {
        ev.stopPropagation();
        connectingFrom = node.id;
        toast(`Click another node to connect from ${node.name}`);
      });

      // Drag node or click to select / double-click to zoom into chat
      let dragging = false;
      let startX = 0, startY = 0, origX = 0, origY = 0, moved = false;
      card.addEventListener("pointerdown", (ev) => {
        if (ev.target.closest("button, .rsi-port")) return;
        ev.stopPropagation();
        if (connectingFrom && connectingFrom !== node.id) {
          const fromNode = graph.nodes.find((n) => n.id === connectingFrom);
          const kind = fromNode?.role === "validator" ? "loop" : node.role === "validator" ? "validate" : "handoff";
          graph.edges.push({ id: uid("edge"), from: connectingFrom, to: node.id, kind, maxIterations: 5, iterations: 0, condition: "" });
          connectingFrom = null;
          scheduleSave();
          render();
          return;
        }
        dragging = true;
        moved = false;
        startX = ev.clientX;
        startY = ev.clientY;
        origX = node.x;
        origY = node.y;
        card.setPointerCapture(ev.pointerId);
      });
      card.addEventListener("pointermove", (ev) => {
        if (!dragging) return;
        const dx = (ev.clientX - startX) / scale;
        const dy = (ev.clientY - startY) / scale;
        if (Math.abs(dx) > 3 || Math.abs(dy) > 3) moved = true;
        node.x = Math.round(origX + dx);
        node.y = Math.round(origY + dy);
        card.style.left = `${node.x}px`;
        card.style.top = `${node.y}px`;
        renderEdges();
      });
      card.addEventListener("pointerup", (ev) => {
        if (!dragging) return;
        dragging = false;
        try { card.releasePointerCapture(ev.pointerId); } catch {}
        if (moved) {
          scheduleSave();
        } else {
          selectedId = node.id;
          render();
        }
      });
      card.addEventListener("dblclick", (ev) => {
        ev.stopPropagation();
        void zoomIntoNodeAndOpenChat(node);
      });

      frag.appendChild(card);
    }
    nodesEl.replaceChildren(frag);
  }

  function allCatalogModels() {
    const out = [];
    const harnesses = modelsCatalog?.harnesses || modelsCatalog?.backends || [];
    for (const hr of harnesses) {
      const bId = hr.id || hr.backend;
      for (const m of hr.models || []) {
        const mId = m.id || m.model || m.value;
        if (bId && mId) out.push({ backend: bId, model: mId, name: m.name || m.label || mId });
      }
    }
    return out;
  }

  function renderInspector() {
    const node = graph.nodes.find((n) => n.id === selectedId);
    if (!node) {
      inspEl.hidden = true;
      return;
    }
    inspEl.hidden = false;
    const live = liveAgentFor(node);
    setText(inspTitle, node.name);

    const models = allCatalogModels();
    const fallbacks = (live?.fallback?.models?.length ? live.fallback.models : node.fallback) || [];
    const otherNodes = graph.nodes.filter((n) => n.id !== node.id);
    const liveAgents = projectAgents();

    const body = h(`<div style="display:flex;flex-direction:column;gap:11px">
      <div class="rsi-field">
        <label>Agent name</label>
        <input class="input rsi-i-name" type="text" maxlength="80">
      </div>
      <div class="rsi-field">
        <label>Role</label>
        <select class="input rsi-i-role">
          ${ROLES.map((r) => `<option value="${r.id}">${r.label}</option>`).join("")}
        </select>
      </div>
      <div class="rsi-field">
        <label>Prompt / validation instructions</label>
        <textarea class="input rsi-i-prompt" rows="3" placeholder="What this agent or validator should do…"></textarea>
      </div>
      <div class="rsi-field">
        <label>Harness &amp; model</label>
        <div style="display:flex;gap:6px">
          <select class="input rsi-i-backend" style="flex:1">
            <option value="claude">Claude Code</option>
            <option value="codex">Codex</option>
            <option value="antigravity">Antigravity</option>
            <option value="opencode">OpenCode</option>
          </select>
          <select class="input rsi-i-effort" style="width:92px">
            ${EFFORTS.map((ef) => `<option value="${ef}">${ef}</option>`).join("")}
          </select>
        </div>
        <input class="input rsi-i-model" type="text" placeholder="Model id (optional, defaults to harness default)" list="rsi-models-datalist">
      </div>
      <div class="rsi-field">
        <label>When usage runs out (fallback chain, up to 3)</label>
        <div class="rsi-fb-list" style="display:flex;flex-direction:column;gap:5px"></div>
        <div class="rsi-fb-add-row" style="display:flex;gap:6px;margin-top:4px">
          <select class="input rsi-fb-pick" style="flex:1;font-size:12px">
            <option value="">Add fallback model…</option>
            ${models.map((m) => `<option value="${escapeHtml(`${m.backend}|${m.model}|${m.name}`)}">${escapeHtml(`${m.backend}: ${m.name}`)}</option>`).join("")}
          </select>
          <button type="button" class="btn small rsi-fb-add">Add</button>
        </div>
      </div>
      <div class="rsi-field">
        <label>Bind to existing project agent</label>
        <select class="input rsi-i-bind">
          <option value="">(New agent when launched)</option>
          ${liveAgents.map((a) => `<option value="${escapeHtml(a.id)}">${escapeHtml(`${a.title || a.id} (${a.status})`)}</option>`).join("")}
        </select>
      </div>
      ${otherNodes.length ? `
      <div class="rsi-field">
        <label>Connect outgoing edge</label>
        <div style="display:flex;gap:5px">
          <select class="input rsi-e-to" style="flex:1;font-size:12px">
            ${otherNodes.map((n) => `<option value="${escapeHtml(n.id)}">${escapeHtml(n.name)}</option>`).join("")}
          </select>
          <select class="input rsi-e-kind" style="width:96px;font-size:12px">
            <option value="handoff">handoff</option>
            <option value="validate">validate</option>
            <option value="loop">loop</option>
          </select>
          <button type="button" class="btn small rsi-e-add">Link</button>
        </div>
      </div>` : ""}
      <div style="display:flex;gap:8px;margin-top:4px">
        <button type="button" class="btn accent block rsi-i-open">${live ? "Zoom into chat →" : "Launch & open chat →"}</button>
        <button type="button" class="btn danger rsi-i-del" title="Delete node">${icon("trash")}</button>
      </div>
    </div>`);

    const nameIn = body.querySelector(".rsi-i-name");
    const roleSel = body.querySelector(".rsi-i-role");
    const promptTa = body.querySelector(".rsi-i-prompt");
    const backendSel = body.querySelector(".rsi-i-backend");
    const effortSel = body.querySelector(".rsi-i-effort");
    const modelIn = body.querySelector(".rsi-i-model");
    const bindSel = body.querySelector(".rsi-i-bind");
    const fbListEl = body.querySelector(".rsi-fb-list");

    nameIn.value = node.name || "";
    roleSel.value = node.role || "builder";
    promptTa.value = node.prompt || "";
    backendSel.value = live?.backend || node.backend || "claude";
    effortSel.value = live?.effort || node.effort || "auto";
    modelIn.value = live?.model || node.model || "";
    bindSel.value = node.runId || "";

    nameIn.addEventListener("input", () => { node.name = nameIn.value.trim() || "Agent"; setText(inspTitle, node.name); renderNodes(); scheduleSave(); });
    roleSel.addEventListener("change", () => { node.role = roleSel.value; renderNodes(); scheduleSave(); });
    promptTa.addEventListener("input", () => { node.prompt = promptTa.value; renderNodes(); scheduleSave(); });
    backendSel.addEventListener("change", () => { node.backend = backendSel.value; renderNodes(); scheduleSave(); });
    effortSel.addEventListener("change", () => { node.effort = effortSel.value; scheduleSave(); });
    modelIn.addEventListener("input", () => { node.model = modelIn.value.trim() || null; renderNodes(); scheduleSave(); });
    bindSel.addEventListener("change", () => { node.runId = bindSel.value || null; render(); scheduleSave(); });

    async function persistFallbacks(nextList) {
      node.fallback = nextList;
      if (node.runId) {
        try {
          const res = await api("/api/app/agent-fallback", {
            method: "POST",
            body: {
              workspace: ws,
              run: node.runId,
              models: nextList.map((m) => ({
                backend: m.backend,
                model: m.model,
                effort: m.effort || "auto",
                account: m.account || "main",
              })),
            },
          });
          if (live) live.fallback = res?.fallback ?? { models: nextList };
          toast(nextList.length ? `Saved ${nextList.length} fallback model(s) on live agent` : "Cleared usage fallback on live agent");
        } catch (err) {
          showError(err);
        }
      }
      scheduleSave();
      render();
    }

    if (!fallbacks.length) {
      fbListEl.appendChild(h(`<div style="font-size:11.5px;color:var(--muted)">Off — agent stops when usage runs out.</div>`));
    } else {
      fallbacks.forEach((fb, idx) => {
        const row = h(`<div class="rsi-fb-row">
          ${harnessLogo(fb.backend)}
          <span>${escapeHtml(`${idx + 1}. ${fb.name || fb.model}`)}</span>
          <button type="button" class="icon-btn" aria-label="Remove fallback">${icon("x")}</button>
        </div>`);
        row.querySelector("button").addEventListener("click", () => {
          void persistFallbacks(fallbacks.filter((_, i) => i !== idx));
        });
        fbListEl.appendChild(row);
      });
    }

    body.querySelector(".rsi-fb-add").addEventListener("click", () => {
      if (fallbacks.length >= 3) { toast("Up to 3 fallback models"); return; }
      const val = body.querySelector(".rsi-fb-pick").value;
      if (!val) return;
      const [backend, model, name] = val.split("|");
      const next = [...fallbacks, { backend, model, effort: "auto", account: "main", name }];
      void persistFallbacks(next);
    });

    body.querySelector(".rsi-e-add")?.addEventListener("click", () => {
      const to = body.querySelector(".rsi-e-to").value;
      const kind = body.querySelector(".rsi-e-kind").value;
      if (!to) return;
      graph.edges.push({ id: uid("edge"), from: node.id, to, kind, maxIterations: 5, iterations: 0, condition: "" });
      scheduleSave();
      render();
    });

    body.querySelector(".rsi-i-open").addEventListener("click", () => { void zoomIntoNodeAndOpenChat(node); });
    body.querySelector(".rsi-i-del").addEventListener("click", () => {
      graph.nodes = graph.nodes.filter((n) => n.id !== node.id);
      graph.edges = graph.edges.filter((e) => e.from !== node.id && e.to !== node.id);
      selectedId = null;
      scheduleSave();
      render();
    });

    inspBody.replaceChildren(body);
  }

  function render() {
    if (destroyed) return;
    renderHeader();
    renderEdges();
    renderNodes();
    renderInspector();
    applyTransform();
  }

  function addNode(role = "builder") {
    const idx = graph.nodes.length;
    const node = {
      id: uid("node"),
      name: role === "validator" ? `Validator ${idx + 1}` : `Agent ${idx + 1}`,
      role,
      prompt: role === "validator" ? "Verify tests and diff quality. End with VERDICT: PASS or VERDICT: FAIL." : "",
      x: 120 + (idx % 3) * 310,
      y: 120 + Math.floor(idx / 3) * 190,
      runId: null,
      backend: role === "validator" ? "codex" : "claude",
      model: null,
      effort: "auto",
      account: "main",
      fallback: [],
    };
    graph.nodes.push(node);
    selectedId = node.id;
    scheduleSave();
    render();
  }

  function importLiveAgents() {
    const existingRuns = new Set(graph.nodes.map((n) => n.runId).filter(Boolean));
    let added = 0;
    for (const a of projectAgents()) {
      if (existingRuns.has(a.id)) continue;
      const idx = graph.nodes.length;
      graph.nodes.push({
        id: uid("node"),
        name: (a.title || a.id).slice(0, 48),
        role: "builder",
        prompt: a.task || "",
        x: 100 + (idx % 3) * 300,
        y: 100 + Math.floor(idx / 3) * 185,
        runId: a.id,
        backend: a.backend || "claude",
        model: a.model || null,
        effort: a.effort || "auto",
        account: a.account || "main",
        fallback: a.fallback?.models || [],
      });
      added += 1;
    }
    if (!added) { toast("All live project agents are already on the canvas"); return; }
    scheduleSave();
    render();
    fitView();
    toast(`Imported ${added} live agent${added === 1 ? "" : "s"}`);
  }

  // Pan & zoom interactions on stage
  let panning = false, panX = 0, panY = 0, panTx = 0, panTy = 0;
  stageEl.addEventListener("pointerdown", (ev) => {
    if (ev.target.closest(".rsi-node, .rsi-inspector, .rsi-zoom-controls, .rsi-edge-label, .rsi-empty-card")) return;
    connectingFrom = null;
    if (selectedId) { selectedId = null; renderInspector(); renderNodes(); }
    panning = true;
    panX = ev.clientX;
    panY = ev.clientY;
    panTx = tx;
    panTy = ty;
    stageEl.classList.add("panning");
    stageEl.setPointerCapture(ev.pointerId);
  });
  stageEl.addEventListener("pointermove", (ev) => {
    if (!panning) return;
    tx = panTx + (ev.clientX - panX);
    ty = panTy + (ev.clientY - panY);
    applyTransform();
  });
  stageEl.addEventListener("pointerup", (ev) => {
    if (!panning) return;
    panning = false;
    stageEl.classList.remove("panning");
    try { stageEl.releasePointerCapture(ev.pointerId); } catch {}
  });
  stageEl.addEventListener("wheel", (ev) => {
    ev.preventDefault();
    const rect = stageEl.getBoundingClientRect();
    const mx = ev.clientX - rect.left;
    const my = ev.clientY - rect.top;
    const factor = ev.deltaY < 0 ? 1.1 : 0.91;
    const next = Math.max(0.35, Math.min(2.2, scale * factor));
    tx = mx - (mx - tx) * (next / scale);
    ty = my - (my - ty) * (next / scale);
    scale = next;
    applyTransform();
  }, { passive: false });

  $(".rsi-back").addEventListener("click", () => goBack(projectPath(ws)));
  $(".rsi-add-agent").addEventListener("click", () => addNode("builder"));
  $(".rsi-add-val").addEventListener("click", () => addNode("validator"));
  $(".rsi-insp-close").addEventListener("click", () => { selectedId = null; render(); });
  $(".rsi-z-in").addEventListener("click", () => { scale = Math.min(2.2, scale * 1.15); applyTransform(); });
  $(".rsi-z-out").addEventListener("click", () => { scale = Math.max(0.35, scale * 0.85); applyTransform(); });
  zoomFitBtn.addEventListener("click", fitView);

  const applyTemplate = (id) => {
    if (id === "sync_live") { importLiveAgents(); return; }
    const maker = TEMPLATES[id];
    if (!maker) return;
    const tpl = maker();
    graph.nodes = tpl.nodes;
    graph.edges = tpl.edges;
    selectedId = graph.nodes[0]?.id || null;
    scheduleSave();
    render();
    fitView();
  };
  tplSel.addEventListener("change", () => { applyTemplate(tplSel.value); tplSel.value = ""; });
  $(".rsi-start-loop").addEventListener("click", () => applyTemplate("rsi_loop"));
  $(".rsi-start-sync").addEventListener("click", () => importLiveAgents());

  runBtn.addEventListener("click", async () => {
    runBtn.disabled = true;
    try {
      if (!graph.active) {
        await api("/api/app/rsi-canvas", { method: "POST", body: { workspace: ws, op: "save", nodes: graph.nodes, edges: graph.edges } });
      }
      const res = await api("/api/app/rsi-canvas", {
        method: "POST",
        body: { workspace: ws, op: graph.active ? "stop" : "run" },
      });
      if (res) graph = res;
      toast(graph.active ? "RSI loop started" : "RSI loop stopped");
      render();
      await app.refreshState?.();
    } catch (err) {
      showError(err);
    } finally {
      runBtn.disabled = false;
    }
  });

  $(".rsi-reset").addEventListener("click", async () => {
    try {
      const res = await api("/api/app/rsi-canvas", { method: "POST", body: { workspace: ws, op: "reset" } });
      if (res) graph = res;
      render();
      toast("Loop counters reset");
    } catch (err) {
      showError(err);
    }
  });

  async function load() {
    try {
      const [g, m] = await Promise.all([
        api(`/api/app/rsi-canvas?workspace=${encodeURIComponent(ws)}`),
        api(`/api/app/models?workspace=${encodeURIComponent(ws)}`).catch(() => null),
      ]);
      if (destroyed) return;
      if (g) graph = g;
      modelsCatalog = m;
      render();
      if (graph.nodes.length) requestAnimationFrame(fitView);
    } catch (err) {
      showError(err);
    }
  }
  void load();

  return {
    el,
    update: () => { render(); },
    destroy: () => {
      destroyed = true;
      clearTimeout(saveTimer);
    },
  };
}
