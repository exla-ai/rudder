// Interactive Project Agent Flow Canvas (/app/p/:ws/flow).
//
// Plain-English model:
//   - Every node is an Agent (name, instructions, model/fallback, live chat).
//   - Every connection between A -> B is one of two modes:
//       1. "next"  ("Then ->"):       When A finishes, pass its result to B.
//       2. "check" ("Check & retry"): B checks A's work; if it passes, continue
//                                     (or finish); if it fails, automatically
//                                     send feedback back to A up to N retries.
//
// Architecture:
//   - Split `design` (app-owned) vs `run` (worker-owned) state so saves and
//     background polls never overwrite each other or clobber focused inputs.
//   - Keyed patch-in-place DOM rendering + ResizeObserver port measurement.
//   - Single-flight save queue with trailing resend and flush on destroy.
//   - Undo/redo command stack, trackpad pan & pinch zoom (incl. WebKit
//     gesturechange), live rubber-band wire dragging, auto-layout, and minimap.

import { api, app, showError, toast, track } from "/app/core.js";
import { escapeHtml, h, icon, setText } from "/app/render.js";
import { harnessLogo } from "/app/harness-logos.js";
import { DEFAULT_NODE_H, DEFAULT_NODE_W, nodeBox, routeDraftWire, routeEdge, routeRetryArc } from "/app/flow-route.js";
import { computeAutoLayout } from "/app/flow-layout.js";
import { runButton } from "/app/flow-run.js";

const EFFORTS = ["auto", "low", "medium", "high", "xhigh", "max"];
const MIN_SCALE = 0.3;
const MAX_SCALE = 2.2;
const MAX_UNDO = 60;
const SVG_NS = "http://www.w3.org/2000/svg";

const uid = (prefix) => `${prefix}_${Math.random().toString(36).slice(2, 8)}`;
const cloneDesign = (d) => ({
  nodes: d.nodes.map((n) => ({ ...n, fallback: (n.fallback || []).map((f) => ({ ...f })) })),
  edges: d.edges.map((e) => ({ ...e })),
});

const UNDO_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5a5.5 5.5 0 0 1-5.5 5.5H11"/></svg>`;
const REDO_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 14 5-5-5-5"/><path d="M20 9H9.5A5.5 5.5 0 0 0 4 14.5A5.5 5.5 0 0 0 9.5 20H13"/></svg>`;

const TEMPLATES = {
  build_check: () => {
    const a = uid("node");
    const b = uid("node");
    return {
      nodes: [
        { id: a, name: "Build", prompt: "Implement the requested change cleanly and run targeted checks.", x: 100, y: 160, backend: "claude", model: null, effort: "auto", account: "main", fallback: [] },
        { id: b, name: "Review & Test", prompt: "Review the diff, run tests, and check edge cases. Start your reply with VERDICT: PASS or VERDICT: FAIL on the first line.", x: 480, y: 160, backend: "codex", model: null, effort: "auto", account: "main", fallback: [] },
      ],
      edges: [
        { id: uid("edge"), from: a, to: b, mode: "check", maxRetries: 5, note: "All checks and tests pass" },
      ],
    };
  },
  research_build_check: () => {
    const a = uid("node");
    const b = uid("node");
    const c = uid("node");
    return {
      nodes: [
        { id: a, name: "Research", prompt: "Investigate the codebase and write a concise implementation spec.", x: 80, y: 160, backend: "antigravity", model: null, effort: "auto", account: "main", fallback: [] },
        { id: b, name: "Build", prompt: "Implement the spec cleanly with minimal diff.", x: 440, y: 160, backend: "claude", model: null, effort: "auto", account: "main", fallback: [] },
        { id: c, name: "Review & Test", prompt: "Verify tests, types, and regressions. Start your reply with VERDICT: PASS or VERDICT: FAIL on the first line.", x: 800, y: 160, backend: "codex", model: null, effort: "auto", account: "main", fallback: [] },
      ],
      edges: [
        { id: uid("edge"), from: a, to: b, mode: "next", maxRetries: 5, note: "" },
        { id: uid("edge"), from: b, to: c, mode: "check", maxRetries: 5, note: "Tests and checks pass" },
      ],
    };
  },
};

function svgEl(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  return el;
}

function statusLabel(status, iterations) {
  const maxIter = Object.values(iterations || {}).reduce((m, v) => Math.max(m, Number(v) || 0), 0);
  if (status === "running") return maxIter ? `Running · retry ${maxIter}` : "Running";
  if (status === "passed") return "Passed";
  if (status === "needs_verdict") return "Needs verdict";
  if (status === "max_retries") return "Max retries";
  if (status === "stopped") return "Stopped";
  return "Idle";
}

function agentStateLabel(live) {
  if (!live) return "Not started";
  if (live.status === "working") return "Working";
  if (live.status === "waiting") return "Waiting";
  if (live.status === "review") return "Ready to review";
  if (live.status === "done") return "Done";
  if (live.status === "failed") return "Failed";
  return live.status || "Active";
}

export function FlowScreen({ ws, store, navigate, projectPath, agentPath, goBack }) {
  const el = h(`<section class="fl-screen" aria-label="Agent Flow">
    <header class="fl-topbar">
      <button type="button" class="icon-btn fl-back" aria-label="Back to project">${icon("back")}</button>
      <div class="fl-title-group">
        <span class="fl-title">Agent Flow</span>
        <span class="fl-pill">Idle</span>
      </div>
      <div class="fl-actions">
        <button type="button" class="btn small fl-add-agent" disabled>${icon("plus")}<span>Agent</span></button>
        <button type="button" class="btn small fl-layout" title="Auto-arrange cards">Tidy</button>
        <select class="input fl-tpl" aria-label="Starter templates" disabled>
          <option value="">Templates…</option>
          <option value="build_check">Build &amp; Check Loop</option>
          <option value="research_build_check">Research → Build → Check</option>
          <option value="sync_live">Import live agents</option>
        </select>
        <button type="button" class="btn small accent fl-run" disabled>Run flow</button>
        <button type="button" class="btn small fl-reset" title="Reset status and retry counters">Reset</button>
      </div>
    </header>
    <div class="fl-stage" tabindex="0">
      <div class="fl-world">
        <svg class="fl-edges" aria-hidden="true">
          <defs>
            <marker id="fl-arrow-next" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
              <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="context-stroke"/>
            </marker>
            <marker id="fl-arrow-check" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
              <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="context-stroke"/>
            </marker>
            <marker id="fl-arrow-retry" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
              <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="context-stroke"/>
            </marker>
          </defs>
          <g class="fl-edge-layer"></g>
          <path class="fl-draft-wire" hidden />
        </svg>
        <div class="fl-edge-labels"></div>
        <div class="fl-nodes"></div>
      </div>

      <div class="fl-empty" hidden>
        <div class="fl-empty-card">
          <h3>Connect agents into a flow</h3>
          <p>Add agents to the canvas and drag from any right port to connect them. Use <strong>Then →</strong> to pass work forward, or <strong>Check &amp; retry</strong> to have one agent review another and loop back until it passes.</p>
          <div class="fl-empty-acts">
            <button type="button" class="btn accent fl-start-loop">Build &amp; Check Loop</button>
            <button type="button" class="btn fl-start-sync">Import live agents</button>
            <button type="button" class="btn fl-start-blank">Blank agent</button>
          </div>
        </div>
      </div>

      <div class="fl-toolbar" role="toolbar" aria-label="Canvas controls">
        <button type="button" class="icon-btn fl-undo" aria-label="Undo" title="Undo (Cmd+Z)" disabled>${UNDO_SVG}</button>
        <button type="button" class="icon-btn fl-redo" aria-label="Redo" title="Redo (Cmd+Shift+Z)" disabled>${REDO_SVG}</button>
        <span class="fl-tb-sep"></span>
        <button type="button" class="icon-btn fl-z-out" aria-label="Zoom out" title="Zoom out (−)">−</button>
        <button type="button" class="btn small fl-z-fit" title="Fit to view (Cmd+0)">100%</button>
        <button type="button" class="icon-btn fl-z-in" aria-label="Zoom in" title="Zoom in (+)">+</button>
      </div>

      <canvas class="fl-minimap" width="168" height="108" hidden aria-label="Flow minimap"></canvas>

      <aside class="fl-inspector" hidden aria-label="Inspector">
        <div class="fl-insp-head">
          <span class="fl-insp-title">Agent</span>
          <button type="button" class="icon-btn fl-insp-close" aria-label="Close inspector">${icon("x")}</button>
        </div>
        <div class="fl-insp-body"></div>
      </aside>
    </div>
  </section>`);

  const $ = (s) => el.querySelector(s);
  const titleEl = $(".fl-title");
  const pillEl = $(".fl-pill");
  const runBtn = $(".fl-run");
  const addBtn = $(".fl-add-agent");
  const tplSel = $(".fl-tpl");
  const stageEl = $(".fl-stage");
  const worldEl = $(".fl-world");
  const edgeLayerEl = $(".fl-edge-layer");
  const draftWireEl = $(".fl-draft-wire");
  const edgeLabelsEl = $(".fl-edge-labels");
  const nodesEl = $(".fl-nodes");
  const emptyEl = $(".fl-empty");
  const undoBtn = $(".fl-undo");
  const redoBtn = $(".fl-redo");
  const zoomFitBtn = $(".fl-z-fit");
  const minimapEl = $(".fl-minimap");
  const inspEl = $(".fl-inspector");
  const inspTitleEl = $(".fl-insp-title");
  const inspBodyEl = $(".fl-insp-body");

  // ---------------------------------------------------------------------------
  // State: split design (app-owned), run (worker-owned), ui (ephemeral)
  // ---------------------------------------------------------------------------
  let design = { rev: 0, nodes: [], edges: [] };
  let run = { seq: 0, active: false, status: "idle", bindings: {}, iterations: {}, log: [] };
  let selected = null; // null | { kind: "node", id } | { kind: "edge", id }
  let modelsCatalog = null;
  let lastMetaKey = "";
  let tx = 40;
  let ty = 40;
  let scale = 1;
  let destroyed = false;
  let loaded = false;
  let runBusy = false; // a Run or Stop request is in flight
  let needsInitialFit = false;

  const sizes = new Map(); // nodeId -> { w, h }
  const nodeEls = new Map(); // nodeId -> { card, refs }
  const edgeEls = new Map(); // edgeId -> { group, hitPath, mainPath, retryPath, labelBtn, retryLbl }
  const launchingNodes = new Set();

  let undoStack = [];
  let redoStack = [];
  let dirty = { header: true, nodes: true, edges: true, inspector: true, viewport: true, minimap: true };
  let rafId = 0;

  // Single-flight save queue with trailing resend (awaited by callers & flushed on destroy).
  let saveTimer = 0;
  let savePromise = null;
  let saveQueued = false;

  // Gesture state: null | { type: "pan" | "drag" | "connect" | "pinch", ... }
  let gesture = null;
  let spaceDown = false;
  const activePointers = new Map();

  // Inspector mount key so inputs are NEVER destroyed/blurred while typing.
  let inspKey = null;
  let inspRefs = null;

  const project = () => (store.state?.projects || []).find((p) => p.workspaceId === ws) || null;
  const projectAgents = () => (project()?.agents || []).filter((a) => a && !a.pending);
  const boundRunIdFor = (nodeId) => run.bindings?.[nodeId] || null;
  const liveAgentFor = (nodeId) => {
    const rid = boundRunIdFor(nodeId);
    return rid ? projectAgents().find((a) => a.id === rid) || null : null;
  };
  const nodeById = (id) => design.nodes.find((n) => n.id === id) || null;
  const edgeById = (id) => design.edges.find((e) => e.id === id) || null;

  function scheduleRender(flags) {
    if (destroyed) return;
    for (const k of Object.keys(flags)) if (flags[k]) dirty[k] = true;
    if (!rafId) rafId = requestAnimationFrame(flushRender);
  }

  function pushUndo(before) {
    undoStack.push(before);
    if (undoStack.length > MAX_UNDO) undoStack.shift();
    redoStack = [];
    updateUndoButtons();
  }

  function updateUndoButtons() {
    undoBtn.disabled = undoStack.length === 0;
    redoBtn.disabled = redoStack.length === 0;
  }

  function mutateDesign(mutator, { recordUndo = true } = {}) {
    const before = recordUndo ? cloneDesign(design) : null;
    mutator();
    if (recordUndo) pushUndo(before);
    scheduleSave();
    scheduleRender({ header: true, nodes: true, edges: true, inspector: true, minimap: true });
  }

  function applyUndo() {
    if (!undoStack.length) return;
    redoStack.push(cloneDesign(design));
    const prev = undoStack.pop();
    design.nodes = prev.nodes;
    design.edges = prev.edges;
    pruneSelection();
    updateUndoButtons();
    scheduleSave();
    scheduleRender({ header: true, nodes: true, edges: true, inspector: true, minimap: true });
  }

  function applyRedo() {
    if (!redoStack.length) return;
    undoStack.push(cloneDesign(design));
    const next = redoStack.pop();
    design.nodes = next.nodes;
    design.edges = next.edges;
    pruneSelection();
    updateUndoButtons();
    scheduleSave();
    scheduleRender({ header: true, nodes: true, edges: true, inspector: true, minimap: true });
  }

  function pruneSelection() {
    if (!selected) return;
    if (selected.kind === "node" && !nodeById(selected.id)) selected = null;
    if (selected.kind === "edge" && !edgeById(selected.id)) selected = null;
  }

  // ---------------------------------------------------------------------------
  // Single-flight save queue (flushed on destroy so edits are never lost)
  // ---------------------------------------------------------------------------
  async function flushSaveNow() {
    clearTimeout(saveTimer);
    saveTimer = 0;
    if (savePromise) {
      saveQueued = true;
      await savePromise;
      return;
    }
    const runQueue = async () => {
      do {
        saveQueued = false;
        const payload = cloneDesign(design);
        try {
          const res = await api("/api/app/flow", {
            method: "POST",
            body: { workspace: ws, op: "saveDesign", nodes: payload.nodes, edges: payload.edges },
          });
          if (res?.design) design.rev = res.design.rev;
          if (res?.run && !destroyed) {
            run = res.run;
            scheduleRender({ header: true, nodes: true, edges: true, inspector: true });
          }
        } catch (err) {
          if (!destroyed) showError(err);
        }
      } while (saveQueued);
    };
    savePromise = runQueue().finally(() => { savePromise = null; });
    await savePromise;
  }

  function scheduleSave(delay = 260) {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => { void flushSaveNow(); }, delay);
  }

  // ---------------------------------------------------------------------------
  // Viewport math, dot-grid sync, fitView, minimap
  // ---------------------------------------------------------------------------
  function applyViewport() {
    worldEl.style.transform = `translate3d(${tx}px, ${ty}px, 0) scale(${scale})`;
    const gridStep = Math.max(10, 24 * scale);
    stageEl.style.backgroundSize = `${gridStep}px ${gridStep}px`;
    stageEl.style.backgroundPosition = `${tx % gridStep}px ${ty % gridStep}px`;
    setText(zoomFitBtn, `${Math.round(scale * 100)}%`);
  }

  function screenToWorld(clientX, clientY) {
    const rect = stageEl.getBoundingClientRect();
    return {
      x: (clientX - rect.left - tx) / scale,
      y: (clientY - rect.top - ty) / scale,
    };
  }

  function zoomAt(clientX, clientY, nextScale) {
    const rect = stageEl.getBoundingClientRect();
    const clamped = Math.max(MIN_SCALE, Math.min(MAX_SCALE, nextScale));
    const mx = clientX - rect.left;
    const my = clientY - rect.top;
    tx = mx - (mx - tx) * (clamped / scale);
    ty = my - (my - ty) * (clamped / scale);
    scale = clamped;
    scheduleRender({ viewport: true, minimap: true });
  }

  function zoomAroundCenter(factor) {
    const rect = stageEl.getBoundingClientRect();
    zoomAt(rect.left + rect.width / 2, rect.top + rect.height / 2, scale * factor);
  }

  function fitView() {
    const rect = stageEl.getBoundingClientRect();
    if (!rect.width || !rect.height) {
      needsInitialFit = true;
      return;
    }
    needsInitialFit = false;
    if (!design.nodes.length) {
      tx = 40;
      ty = 40;
      scale = 1;
      scheduleRender({ viewport: true, minimap: true });
      return;
    }
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const n of design.nodes) {
      const b = nodeBox(n, sizes);
      minX = Math.min(minX, b.x);
      minY = Math.min(minY, b.y);
      maxX = Math.max(maxX, b.x + b.w);
      maxY = Math.max(maxY, b.y + b.h + 56);
    }
    // The inspector covers the stage's right 372px (a sheet under 720px: flow.css).
    const availW = selected && rect.width > 720 ? rect.width - 372 : rect.width;
    const pad = 72;
    const w = Math.max(300, maxX - minX + pad * 2);
    const hgt = Math.max(220, maxY - minY + pad * 2);
    scale = Math.max(0.4, Math.min(1.1, Math.min(availW / w, rect.height / hgt)));
    tx = Math.round((availW - (maxX - minX) * scale) / 2 - minX * scale);
    ty = Math.round((rect.height - (maxY - minY) * scale) / 2 - minY * scale);
    scheduleRender({ viewport: true, minimap: true });
  }

  function renderMinimap() {
    if (design.nodes.length < 2) {
      minimapEl.hidden = true;
      return;
    }
    const rect = stageEl.getBoundingClientRect();
    if (!rect.width || !rect.height) {
      minimapEl.hidden = true;
      return;
    }

    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const n of design.nodes) {
      const b = nodeBox(n, sizes);
      minX = Math.min(minX, b.x);
      minY = Math.min(minY, b.y);
      maxX = Math.max(maxX, b.x + b.w);
      maxY = Math.max(maxY, b.y + b.h);
    }
    const viewLeft = -tx / scale;
    const viewTop = -ty / scale;
    const viewRight = viewLeft + rect.width / scale;
    const viewBottom = viewTop + rect.height / scale;

    // Show minimap only when any node is outside the viewport or graph is large.
    const overflows = minX < viewLeft || maxX > viewRight || minY < viewTop || maxY > viewBottom;
    minimapEl.hidden = !overflows && design.nodes.length < 5;
    if (minimapEl.hidden) return;

    const pad = 80;
    const bx0 = Math.min(minX, viewLeft) - pad;
    const by0 = Math.min(minY, viewTop) - pad;
    const bx1 = Math.max(maxX, viewRight) + pad;
    const by1 = Math.max(maxY, viewBottom) + pad;
    const bw = Math.max(1, bx1 - bx0);
    const bh = Math.max(1, by1 - by0);

    const ctx = minimapEl.getContext("2d");
    const cw = minimapEl.width;
    const ch = minimapEl.height;
    ctx.clearRect(0, 0, cw, ch);

    const s = Math.min((cw - 12) / bw, (ch - 12) / bh);
    const ox = (cw - bw * s) / 2;
    const oy = (ch - bh * s) / 2;
    const mx = (x) => ox + (x - bx0) * s;
    const my = (y) => oy + (y - by0) * s;

    // Edges
    ctx.strokeStyle = "rgba(128,128,128,0.45)";
    ctx.lineWidth = 1;
    for (const e of design.edges) {
      const f = nodeById(e.from);
      const t = nodeById(e.to);
      if (!f || !t) continue;
      const fb = nodeBox(f, sizes);
      const tb = nodeBox(t, sizes);
      ctx.beginPath();
      ctx.moveTo(mx(fb.x + fb.w / 2), my(fb.y + fb.h / 2));
      ctx.lineTo(mx(tb.x + tb.w / 2), my(tb.y + tb.h / 2));
      ctx.stroke();
    }

    // Nodes
    for (const n of design.nodes) {
      const b = nodeBox(n, sizes);
      const isSel = selected?.kind === "node" && selected.id === n.id;
      ctx.fillStyle = isSel ? "#3b82f6" : "rgba(128,128,128,0.55)";
      ctx.fillRect(mx(b.x), my(b.y), Math.max(6, b.w * s), Math.max(4, b.h * s));
    }

    // Viewport rectangle
    ctx.strokeStyle = "#3b82f6";
    ctx.lineWidth = 1.25;
    ctx.fillStyle = "rgba(59,130,246,0.1)";
    const vx = mx(viewLeft);
    const vy = my(viewTop);
    const vw = (viewRight - viewLeft) * s;
    const vh = (viewBottom - viewTop) * s;
    ctx.fillRect(vx, vy, vw, vh);
    ctx.strokeRect(vx, vy, vw, vh);

    minimapEl._map = { bx0, by0, s, ox, oy };
  }

  // Click/drag minimap to jump viewport.
  minimapEl.addEventListener("pointerdown", (ev) => {
    ev.stopPropagation();
    const jump = (e) => {
      const m = minimapEl._map;
      if (!m) return;
      const mr = minimapEl.getBoundingClientRect();
      const sr = stageEl.getBoundingClientRect();
      const wx = m.bx0 + ((e.clientX - mr.left) * (minimapEl.width / mr.width) - m.ox) / m.s;
      const wy = m.by0 + ((e.clientY - mr.top) * (minimapEl.height / mr.height) - m.oy) / m.s;
      tx = sr.width / 2 - wx * scale;
      ty = sr.height / 2 - wy * scale;
      scheduleRender({ viewport: true, minimap: true });
    };
    jump(ev);
    minimapEl.setPointerCapture(ev.pointerId);
    const onMove = (e) => jump(e);
    const onUp = () => {
      minimapEl.removeEventListener("pointermove", onMove);
      minimapEl.removeEventListener("pointerup", onUp);
      minimapEl.removeEventListener("pointercancel", onUp);
    };
    minimapEl.addEventListener("pointermove", onMove);
    minimapEl.addEventListener("pointerup", onUp);
    minimapEl.addEventListener("pointercancel", onUp);
  });

  // ---------------------------------------------------------------------------
  // ResizeObserver: measure every card + stage resize
  // ---------------------------------------------------------------------------
  const cardRO = new ResizeObserver((entries) => {
    let changed = false;
    for (const entry of entries) {
      const id = entry.target.dataset.nodeId;
      if (!id) continue;
      const w = Math.round(entry.target.offsetWidth || DEFAULT_NODE_W);
      const hgt = Math.round(entry.target.offsetHeight || DEFAULT_NODE_H);
      const prev = sizes.get(id);
      if (!prev || prev.w !== w || prev.h !== hgt) {
        sizes.set(id, { w, h: hgt });
        changed = true;
      }
    }
    if (changed) scheduleRender({ edges: true, minimap: true });
  });

  const stageRO = new ResizeObserver(() => {
    if (needsInitialFit) fitView();
    else scheduleRender({ minimap: true });
  });
  stageRO.observe(stageEl);

  // ---------------------------------------------------------------------------
  // Open or launch a node's chat (with in-flight lock to prevent duplicates)
  // ---------------------------------------------------------------------------
  async function openNodeChat(node, { allowLaunch = false } = {}) {
    if (!node) return;
    let live = liveAgentFor(node.id);
    let runId = live?.id || null;

    if (!runId) {
      if (!allowLaunch) {
        toast("Click “Start & open” to launch this agent.");
        return;
      }
      if (launchingNodes.has(node.id)) return;
      launchingNodes.add(node.id);
      scheduleRender({ nodes: true, inspector: true });
      toast(`Starting ${node.name}…`);
      try {
        await flushSaveNow();
        const res = await api("/api/app/flow", {
          method: "POST",
          body: { workspace: ws, op: "launchNode", nodeId: node.id },
        });
        if (res?.flow?.run) run = res.flow.run;
        runId = res?.runId || boundRunIdFor(node.id);
        await app.refreshState?.();
      } catch (err) {
        showError(err);
        return;
      } finally {
        launchingNodes.delete(node.id);
        scheduleRender({ nodes: true, inspector: true });
      }
    }

    if (!runId) {
      toast("Agent is starting. Open it once it appears.", { error: true });
      return;
    }

    track("feature_used", { feature: "flow_canvas_open_chat" });
    const rect = stageEl.getBoundingClientRect();
    const box = nodeBox(node, sizes);
    const cx = box.x + box.w / 2;
    const cy = box.y + box.h / 2;
    const targetScale = Math.min(2.0, Math.max(1.45, scale * 1.55));
    tx = rect.width / 2 - cx * targetScale;
    ty = rect.height / 2 - cy * targetScale;
    scale = targetScale;
    stageEl.classList.add("zooming");
    applyViewport();
    setTimeout(() => {
      stageEl.classList.remove("zooming");
      if (!destroyed) navigate(agentPath(ws, runId));
    }, 220);
  }

  // ---------------------------------------------------------------------------
  // Keyed rendering: Header, Nodes, Edges
  // ---------------------------------------------------------------------------
  function renderHeader() {
    const p = project();
    setText(titleEl, p ? `${p.name} · Flow` : "Agent Flow");
    const st = run.status || "idle";
    pillEl.className = `fl-pill s-${st}`;
    setText(pillEl, statusLabel(st, run.iterations));
    pillEl.title = run.statusDetail || "";
    const btn = runButton({ loaded, active: run.active, agents: design.nodes.length, busy: runBusy });
    setText(runBtn, btn.label);
    runBtn.classList.toggle("accent", btn.accent);
    runBtn.disabled = btn.disabled;
    runBtn.title = btn.title;
    // Before the load the canvas is not the user's flow yet: an edit there
    // would be saved over it.
    addBtn.disabled = !loaded;
    tplSel.disabled = !loaded;
    emptyEl.hidden = !loaded || design.nodes.length > 0;
  }

  function createNodeCard(node) {
    const card = h(`<div class="fl-node" data-node-id="${escapeHtml(node.id)}">
      <div class="fl-port in" data-port="in" title="Drop connection here"></div>
      <div class="fl-port out" data-port="out" title="Drag to another agent to connect"></div>
      <div class="fl-node-head">
        <span class="fl-dot"></span>
        <span class="fl-node-name"></span>
        <span class="fl-badge" hidden></span>
      </div>
      <div class="fl-node-meta">
        <span class="fl-logo"></span>
        <span class="fl-model"></span>
        <span class="fl-fb-tag" hidden></span>
      </div>
      <div class="fl-node-preview"></div>
      <div class="fl-node-foot">
        <span class="fl-node-state"></span>
        <button type="button" class="fl-open-btn"></button>
      </div>
    </div>`);

    const refs = {
      dot: card.querySelector(".fl-dot"),
      name: card.querySelector(".fl-node-name"),
      badge: card.querySelector(".fl-badge"),
      logo: card.querySelector(".fl-logo"),
      model: card.querySelector(".fl-model"),
      fbTag: card.querySelector(".fl-fb-tag"),
      preview: card.querySelector(".fl-node-preview"),
      state: card.querySelector(".fl-node-state"),
      openBtn: card.querySelector(".fl-open-btn"),
      lastBackend: null,
    };

    refs.openBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const n = nodeById(node.id);
      if (n) void openNodeChat(n, { allowLaunch: true });
    });

    card.addEventListener("dblclick", (ev) => {
      if (ev.target.closest("button, .fl-port")) return;
      ev.stopPropagation();
      const n = nodeById(node.id);
      // Double-click only opens an already-started chat; never accidentally launches paid work.
      if (n && liveAgentFor(n.id)) void openNodeChat(n, { allowLaunch: false });
    });

    cardRO.observe(card);
    return { card, refs };
  }

  function renderNodes() {
    const currentIds = new Set(design.nodes.map((n) => n.id));

    // Remove deleted cards
    for (const [id, entry] of nodeEls) {
      if (!currentIds.has(id)) {
        cardRO.unobserve(entry.card);
        entry.card.remove();
        nodeEls.delete(id);
        sizes.delete(id);
      }
    }

    // Create or patch existing cards in place
    for (const node of design.nodes) {
      let entry = nodeEls.get(node.id);
      if (!entry) {
        entry = createNodeCard(node);
        nodeEls.set(node.id, entry);
        nodesEl.appendChild(entry.card);
      }
      const { card, refs } = entry;
      const live = liveAgentFor(node.id);
      const st = live?.status || "idle";
      const isSelected = selected?.kind === "node" && selected.id === node.id;
      const isChecker = design.edges.some((e) => e.to === node.id && e.mode === "check");
      const isLaunching = launchingNodes.has(node.id);

      card.style.transform = `translate3d(${node.x}px, ${node.y}px, 0)`;
      card.classList.toggle("selected", isSelected);
      card.classList.toggle("st-working", st === "working");
      card.classList.toggle("st-failed", st === "failed");
      card.classList.toggle("is-checker", isChecker);

      refs.dot.className = `fl-dot s-${st}`;
      setText(refs.name, node.name);

      refs.badge.hidden = !isChecker;
      if (isChecker) setText(refs.badge, "Checks");

      const backend = live?.backend || node.backend || "claude";
      if (refs.lastBackend !== backend) {
        refs.lastBackend = backend;
        refs.logo.innerHTML = harnessLogo(backend);
      }
      const modelLabel = live?.modelName || live?.model || node.model || "Default model";
      setText(refs.model, modelLabel);

      const fallbacks = (live?.fallback?.models?.length ? live.fallback.models : node.fallback) || [];
      refs.fbTag.hidden = fallbacks.length === 0;
      if (fallbacks.length) {
        setText(refs.fbTag, `+${fallbacks.length} fallback`);
        refs.fbTag.title = `If usage runs out: ${fallbacks.map((f) => f.name || f.model).join(" → ")}`;
      }

      const preview = live?.summary || live?.lastMessage || node.prompt || "Click to configure this agent.";
      setText(refs.preview, preview);

      setText(refs.state, isLaunching ? "Starting…" : agentStateLabel(live));
      refs.openBtn.disabled = isLaunching;
      setText(refs.openBtn, live ? "Open chat →" : isLaunching ? "Starting…" : "Start & open →");
    }
  }

  function createEdgeView(edge) {
    const group = svgEl("g", { class: "fl-edge-g", "data-edge-id": edge.id });
    const hitPath = svgEl("path", { class: "fl-edge-hit" });
    const mainPath = svgEl("path", { class: "fl-edge-path" });
    const retryPath = svgEl("path", { class: "fl-edge-retry", hidden: "" });
    group.append(hitPath, mainPath, retryPath);

    const labelBtn = h(`<button type="button" class="fl-edge-label" data-edge-id="${escapeHtml(edge.id)}"></button>`);
    const retryLbl = h(`<span class="fl-retry-pill" hidden></span>`);

    const selectEdge = (ev) => {
      ev.stopPropagation();
      selected = { kind: "edge", id: edge.id };
      scheduleRender({ nodes: true, edges: true, inspector: true, minimap: true });
    };
    hitPath.addEventListener("pointerdown", selectEdge);
    labelBtn.addEventListener("click", selectEdge);

    edgeLayerEl.appendChild(group);
    edgeLabelsEl.append(labelBtn, retryLbl);
    return { group, hitPath, mainPath, retryPath, labelBtn, retryLbl };
  }

  function renderEdges() {
    const currentIds = new Set(design.edges.map((e) => e.id));
    for (const [id, entry] of edgeEls) {
      if (!currentIds.has(id)) {
        entry.group.remove();
        entry.labelBtn.remove();
        entry.retryLbl.remove();
        edgeEls.delete(id);
      }
    }

    let backLane = 0;
    let retryLane = 0;

    for (const edge of design.edges) {
      const from = nodeById(edge.from);
      const to = nodeById(edge.to);
      if (!from || !to) continue;

      let entry = edgeEls.get(edge.id);
      if (!entry) {
        entry = createEdgeView(edge);
        edgeEls.set(edge.id, entry);
      }

      const isSelected = selected?.kind === "edge" && selected.id === edge.id;
      const isCheck = edge.mode === "check";
      const used = run.iterations?.[edge.id] || 0;
      const routed = routeEdge(edge, from, to, design.nodes, sizes, backLane);
      if (routed.isBack) backLane += 1;

      entry.group.classList.toggle("selected", isSelected);
      entry.group.classList.toggle("m-check", isCheck);
      entry.group.classList.toggle("is-active", Boolean(run.active));

      entry.hitPath.setAttribute("d", routed.d);
      entry.mainPath.setAttribute("d", routed.d);
      entry.mainPath.setAttribute("marker-end", isCheck ? "url(#fl-arrow-check)" : "url(#fl-arrow-next)");

      entry.labelBtn.style.transform = `translate(-50%, -50%) translate3d(${routed.mx}px, ${routed.my}px, 0)`;
      entry.labelBtn.className = `fl-edge-label m-${edge.mode}${isSelected ? " selected" : ""}`;
      setText(entry.labelBtn, isCheck ? "Check & retry" : "Then →");

      if (isCheck) {
        const arc = routeRetryArc(from, to, design.nodes, sizes, retryLane);
        retryLane += 1;
        entry.retryPath.removeAttribute("hidden");
        entry.retryPath.setAttribute("d", arc.d);
        entry.retryPath.setAttribute("marker-end", "url(#fl-arrow-retry)");
        entry.retryLbl.hidden = false;
        entry.retryLbl.style.transform = `translate(-50%, -50%) translate3d(${arc.mx}px, ${arc.my}px, 0)`;
        setText(entry.retryLbl, `If fail, retry ${used}/${edge.maxRetries}`);
      } else {
        entry.retryPath.setAttribute("hidden", "");
        entry.retryLbl.hidden = true;
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Non-destructive Inspector (Node OR Connection)
  // ---------------------------------------------------------------------------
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

  function buildNodeInspector(node) {
    const body = h(`<div class="fl-insp-form">
      <div class="fl-field">
        <label>Agent name</label>
        <input class="input fl-i-name" type="text" maxlength="80" placeholder="e.g. Build, Review & Test">
      </div>
      <div class="fl-field">
        <label>What this agent should do</label>
        <textarea class="input fl-i-prompt" rows="3" placeholder="Instructions sent when this agent runs…"></textarea>
      </div>
      <div class="fl-field">
        <label>Harness &amp; effort</label>
        <div class="fl-row">
          <select class="input fl-i-backend" style="flex:1">
            <option value="claude">Claude Code</option>
            <option value="codex">Codex</option>
            <option value="antigravity">Antigravity</option>
            <option value="opencode">OpenCode</option>
          </select>
          <select class="input fl-i-effort" style="width:94px">
            ${EFFORTS.map((ef) => `<option value="${ef}">${ef}</option>`).join("")}
          </select>
        </div>
      </div>
      <div class="fl-field">
        <label>Model</label>
        <select class="input fl-i-model"></select>
      </div>
      <div class="fl-field">
        <label>If usage runs out (up to 3 fallbacks)</label>
        <div class="fl-fb-list"></div>
        <div class="fl-row">
          <select class="input fl-fb-pick" style="flex:1;font-size:12px"></select>
          <button type="button" class="btn small fl-fb-add">Add</button>
        </div>
      </div>
      <div class="fl-field">
        <label>Connected live chat</label>
        <select class="input fl-i-bind"></select>
      </div>
      <div class="fl-field fl-i-connect-wrap">
        <label>When this agent finishes</label>
        <div class="fl-row">
          <select class="input fl-e-to" style="flex:1;font-size:12px"></select>
          <select class="input fl-e-mode" style="width:122px;font-size:12px">
            <option value="next">Then →</option>
            <option value="check">Check &amp; retry</option>
          </select>
          <button type="button" class="btn small fl-e-add">Link</button>
        </div>
      </div>
      <div class="fl-row fl-insp-foot">
        <button type="button" class="btn accent block fl-i-open">Start &amp; open chat →</button>
        <button type="button" class="btn danger fl-i-del" title="Delete agent">${icon("trash")}</button>
      </div>
    </div>`);

    const refs = {
      nameIn: body.querySelector(".fl-i-name"),
      promptTa: body.querySelector(".fl-i-prompt"),
      backendSel: body.querySelector(".fl-i-backend"),
      effortSel: body.querySelector(".fl-i-effort"),
      modelSel: body.querySelector(".fl-i-model"),
      fbListEl: body.querySelector(".fl-fb-list"),
      fbPickSel: body.querySelector(".fl-fb-pick"),
      bindSel: body.querySelector(".fl-i-bind"),
      connectWrap: body.querySelector(".fl-i-connect-wrap"),
      eToSel: body.querySelector(".fl-e-to"),
      eModeSel: body.querySelector(".fl-e-mode"),
      openBtn: body.querySelector(".fl-i-open"),
      lastModelsKey: "",
      lastFbKey: "",
      lastBindKey: "",
      lastOtherKey: "",
    };

    refs.nameIn.addEventListener("input", () => {
      const n = nodeById(node.id);
      if (!n) return;
      n.name = refs.nameIn.value.trim() || "Agent";
      setText(inspTitleEl, n.name);
      scheduleSave();
      scheduleRender({ nodes: true });
    });
    refs.promptTa.addEventListener("input", () => {
      const n = nodeById(node.id);
      if (!n) return;
      n.prompt = refs.promptTa.value;
      scheduleSave();
      scheduleRender({ nodes: true });
    });
    refs.backendSel.addEventListener("change", () => {
      mutateDesign(() => {
        const n = nodeById(node.id);
        if (!n) return;
        n.backend = refs.backendSel.value;
        n.model = null;
      });
    });
    refs.effortSel.addEventListener("change", () => {
      mutateDesign(() => {
        const n = nodeById(node.id);
        if (n) n.effort = refs.effortSel.value;
      });
    });
    refs.modelSel.addEventListener("change", () => {
      mutateDesign(() => {
        const n = nodeById(node.id);
        if (n) n.model = refs.modelSel.value || null;
      });
    });
    refs.bindSel.addEventListener("change", async () => {
      const runId = refs.bindSel.value || null;
      try {
        await flushSaveNow();
        const res = await api("/api/app/flow", {
          method: "POST",
          body: { workspace: ws, op: "bind", nodeId: node.id, runId },
        });
        if (res?.run) run = res.run;
        scheduleRender({ nodes: true, inspector: true });
      } catch (err) {
        showError(err);
      }
    });

    body.querySelector(".fl-fb-add").addEventListener("click", () => {
      const n = nodeById(node.id);
      if (!n) return;
      if ((n.fallback || []).length >= 3) { toast("Up to 3 fallback models"); return; }
      const val = refs.fbPickSel.value;
      if (!val) return;
      const [backend, model, name] = val.split("|");
      mutateDesign(() => {
        n.fallback = [...(n.fallback || []), { backend, model, effort: "auto", account: "main", name }];
      });
      refs.fbPickSel.value = "";
    });

    body.querySelector(".fl-e-add").addEventListener("click", () => {
      const to = refs.eToSel.value;
      const mode = refs.eModeSel.value;
      if (!to) return;
      addEdge(node.id, to, mode);
    });

    refs.openBtn.addEventListener("click", () => {
      const n = nodeById(node.id);
      if (n) void openNodeChat(n, { allowLaunch: true });
    });

    body.querySelector(".fl-i-del").addEventListener("click", () => deleteSelected());

    inspBodyEl.replaceChildren(body);
    return refs;
  }

  function patchNodeInspector(node, refs) {
    const live = liveAgentFor(node.id);
    setText(inspTitleEl, node.name);

    if (document.activeElement !== refs.nameIn) refs.nameIn.value = node.name || "";
    if (document.activeElement !== refs.promptTa) refs.promptTa.value = node.prompt || "";
    if (document.activeElement !== refs.backendSel) refs.backendSel.value = node.backend || "claude";
    if (document.activeElement !== refs.effortSel) refs.effortSel.value = node.effort || "auto";

    // Populate model dropdown for selected backend
    const allModels = allCatalogModels();
    const backendModels = allModels.filter((m) => m.backend === (node.backend || "claude"));
    const modelsKey = `${node.backend}|${node.model || ""}|${backendModels.map((m) => m.model).join(",")}`;
    if (refs.lastModelsKey !== modelsKey) {
      refs.lastModelsKey = modelsKey;
      const opts = [`<option value="">Default (${escapeHtml(node.backend || "claude")})</option>`];
      for (const m of backendModels) {
        opts.push(`<option value="${escapeHtml(m.model)}">${escapeHtml(m.name)}</option>`);
      }
      if (node.model && !backendModels.some((m) => m.model === node.model)) {
        opts.push(`<option value="${escapeHtml(node.model)}">${escapeHtml(node.model)}</option>`);
      }
      refs.modelSel.innerHTML = opts.join("");
      refs.modelSel.value = node.model || "";
    }

    // Fallback list & picker
    const fallbacks = node.fallback || [];
    const fbKey = `${JSON.stringify(fallbacks)}|${allModels.length}`;
    if (refs.lastFbKey !== fbKey) {
      refs.lastFbKey = fbKey;
      refs.fbListEl.replaceChildren();
      if (!fallbacks.length) {
        refs.fbListEl.appendChild(h(`<div class="fl-hint">Off. The agent pauses if usage runs out.</div>`));
      } else {
        fallbacks.forEach((fb, idx) => {
          const row = h(`<div class="fl-fb-row">
            ${harnessLogo(fb.backend)}
            <span>${escapeHtml(`${idx + 1}. ${fb.name || fb.model}`)}</span>
            <button type="button" class="icon-btn" aria-label="Remove fallback">${icon("x")}</button>
          </div>`);
          row.querySelector("button").addEventListener("click", () => {
            mutateDesign(() => {
              const n = nodeById(node.id);
              if (n) n.fallback = (n.fallback || []).filter((_, i) => i !== idx);
            });
          });
          refs.fbListEl.appendChild(row);
        });
      }
      refs.fbPickSel.innerHTML = `<option value="">Add fallback model…</option>` +
        allModels.map((m) => `<option value="${escapeHtml(`${m.backend}|${m.model}|${m.name}`)}">${escapeHtml(`${m.backend}: ${m.name}`)}</option>`).join("");
    }

    // Live chat binding dropdown
    const liveAgents = projectAgents();
    const curBind = boundRunIdFor(node.id) || "";
    const bindKey = `${curBind}|${liveAgents.map((a) => `${a.id}:${a.status}:${a.title || ""}`).join(",")}`;
    if (refs.lastBindKey !== bindKey && document.activeElement !== refs.bindSel) {
      refs.lastBindKey = bindKey;
      refs.bindSel.innerHTML = `<option value="">(Start a new chat when run)</option>` +
        liveAgents.map((a) => `<option value="${escapeHtml(a.id)}">${escapeHtml(`${a.title || a.id} (${a.status})`)}</option>`).join("");
      refs.bindSel.value = curBind;
    }

    // Outgoing quick-connect dropdown
    const others = design.nodes.filter((n) => n.id !== node.id && !design.edges.some((e) => e.from === node.id && e.to === n.id));
    refs.connectWrap.hidden = others.length === 0;
    const otherKey = others.map((n) => `${n.id}:${n.name}`).join("|");
    if (refs.lastOtherKey !== otherKey && document.activeElement !== refs.eToSel) {
      refs.lastOtherKey = otherKey;
      refs.eToSel.innerHTML = others.map((n) => `<option value="${escapeHtml(n.id)}">${escapeHtml(n.name)}</option>`).join("");
    }

    const isLaunching = launchingNodes.has(node.id);
    refs.openBtn.disabled = isLaunching;
    setText(refs.openBtn, live ? "Open chat →" : isLaunching ? "Starting…" : "Start & open chat →");
  }

  function buildEdgeInspector(edge) {
    const body = h(`<div class="fl-insp-form">
      <div class="fl-edge-summary"></div>
      <div class="fl-field">
        <label>What happens when the first agent finishes</label>
        <div class="fl-mode-cards" role="radiogroup">
          <button type="button" class="fl-mode-card" data-mode="next" aria-checked="false">
            <strong>Then →</strong>
            <span>Pass its result straight to the next agent.</span>
          </button>
          <button type="button" class="fl-mode-card" data-mode="check" aria-checked="false">
            <strong>Check &amp; retry</strong>
            <span>Review the work. If it passes, continue; if it fails, automatically loop feedback back to fix.</span>
          </button>
        </div>
      </div>
      <div class="fl-field fl-retries-field">
        <label>Max retries if check fails</label>
        <input class="input fl-e-retries" type="number" min="1" max="20" step="1">
      </div>
      <div class="fl-field">
        <label class="fl-note-lbl">What to check / pass along (optional)</label>
        <textarea class="input fl-e-note" rows="3" placeholder="e.g. All tests pass and diff is clean…"></textarea>
      </div>
      <div class="fl-row fl-insp-foot">
        <button type="button" class="btn danger block fl-e-del">${icon("trash")}<span>Remove connection</span></button>
      </div>
    </div>`);

    const refs = {
      summary: body.querySelector(".fl-edge-summary"),
      modeBtns: [...body.querySelectorAll(".fl-mode-card")],
      retriesField: body.querySelector(".fl-retries-field"),
      retriesIn: body.querySelector(".fl-e-retries"),
      noteLbl: body.querySelector(".fl-note-lbl"),
      noteTa: body.querySelector(".fl-e-note"),
    };

    for (const btn of refs.modeBtns) {
      btn.addEventListener("click", () => {
        const nextMode = btn.dataset.mode;
        mutateDesign(() => {
          const e = edgeById(edge.id);
          if (e) e.mode = nextMode;
        });
      });
    }
    refs.retriesIn.addEventListener("change", () => {
      mutateDesign(() => {
        const e = edgeById(edge.id);
        if (e) e.maxRetries = Math.max(1, Math.min(20, Math.round(Number(refs.retriesIn.value) || 5)));
      });
    });
    refs.noteTa.addEventListener("input", () => {
      const e = edgeById(edge.id);
      if (!e) return;
      e.note = refs.noteTa.value;
      scheduleSave();
    });
    body.querySelector(".fl-e-del").addEventListener("click", () => deleteSelected());

    inspBodyEl.replaceChildren(body);
    return refs;
  }

  function patchEdgeInspector(edge, refs) {
    const from = nodeById(edge.from);
    const to = nodeById(edge.to);
    setText(inspTitleEl, "Connection");
    setText(refs.summary, `${from?.name || "Agent"} → ${to?.name || "Agent"}`);
    for (const btn of refs.modeBtns) {
      btn.setAttribute("aria-checked", String(btn.dataset.mode === edge.mode));
      const desc = btn.querySelector("span");
      if (btn.dataset.mode === "next") {
        setText(desc, `When ${from?.name || "this agent"} finishes, pass its result straight to ${to?.name || "the next agent"}.`);
      } else {
        setText(desc, `${to?.name || "The checker"} reviews ${from?.name || "this agent"}’s work. On FAIL, feedback loops back automatically.`);
      }
    }
    const isCheck = edge.mode === "check";
    refs.retriesField.hidden = !isCheck;
    setText(refs.noteLbl, isCheck ? "What to check (optional)" : "Note for next agent (optional)");
    if (document.activeElement !== refs.retriesIn) refs.retriesIn.value = String(edge.maxRetries || 5);
    if (document.activeElement !== refs.noteTa) refs.noteTa.value = edge.note || "";
  }

  function renderInspector() {
    pruneSelection();
    if (!selected) {
      inspEl.hidden = true;
      inspKey = null;
      inspRefs = null;
      return;
    }
    inspEl.hidden = false;
    const key = `${selected.kind}:${selected.id}`;
    if (selected.kind === "node") {
      const node = nodeById(selected.id);
      if (!node) return;
      if (inspKey !== key) {
        inspKey = key;
        inspRefs = buildNodeInspector(node);
      }
      patchNodeInspector(node, inspRefs);
    } else {
      const edge = edgeById(selected.id);
      if (!edge) return;
      if (inspKey !== key) {
        inspKey = key;
        inspRefs = buildEdgeInspector(edge);
      }
      patchEdgeInspector(edge, inspRefs);
    }
  }

  function flushRender() {
    rafId = 0;
    if (destroyed) return;
    if (dirty.header) renderHeader();
    if (dirty.nodes) renderNodes();
    if (dirty.edges) renderEdges();
    if (dirty.inspector) renderInspector();
    if (dirty.viewport) applyViewport();
    if (dirty.minimap) renderMinimap();
    dirty = { header: false, nodes: false, edges: false, inspector: false, viewport: false, minimap: false };
  }

  // ---------------------------------------------------------------------------
  // Graph edits
  // ---------------------------------------------------------------------------
  function addNode() {
    const idx = design.nodes.length;
    const rect = stageEl.getBoundingClientRect();
    // Place near viewport center, offset slightly so repeated clicks cascade cleanly.
    const center = rect.width
      ? { x: (rect.width / 2 - tx) / scale - DEFAULT_NODE_W / 2, y: (rect.height / 2 - ty) / scale - DEFAULT_NODE_H / 2 }
      : { x: 120, y: 120 };
    const offset = (idx % 5) * 28;
    const node = {
      id: uid("node"),
      name: `Agent ${idx + 1}`,
      prompt: "",
      x: Math.round(center.x + offset),
      y: Math.round(center.y + offset),
      backend: "claude",
      model: null,
      effort: "auto",
      account: "main",
      fallback: [],
    };
    mutateDesign(() => { design.nodes.push(node); });
    selected = { kind: "node", id: node.id };
    scheduleRender({ nodes: true, inspector: true, minimap: true });
  }

  function addEdge(fromId, toId, mode = "next") {
    if (!fromId || !toId || fromId === toId) return;
    if (design.edges.some((e) => e.from === fromId && e.to === toId)) {
      toast("Those two agents are already connected.");
      return;
    }
    if (design.edges.some((e) => e.from === toId && e.to === fromId && e.mode === "check")) {
      toast("Check & retry already loops back on its own, so no reverse arrow is needed.");
      return;
    }
    const edge = { id: uid("edge"), from: fromId, to: toId, mode, maxRetries: 5, note: "" };
    mutateDesign(() => { design.edges.push(edge); });
    selected = { kind: "edge", id: edge.id };
    scheduleRender({ edges: true, inspector: true, minimap: true });
  }

  function deleteSelected() {
    if (!selected) return;
    if (selected.kind === "node") {
      const id = selected.id;
      mutateDesign(() => {
        design.nodes = design.nodes.filter((n) => n.id !== id);
        design.edges = design.edges.filter((e) => e.from !== id && e.to !== id);
      });
      selected = null;
    } else if (selected.kind === "edge") {
      const id = selected.id;
      mutateDesign(() => {
        design.edges = design.edges.filter((e) => e.id !== id);
      });
      selected = null;
    }
    scheduleRender({ header: true, nodes: true, edges: true, inspector: true, minimap: true });
  }

  function tidyLayout() {
    if (!design.nodes.length) return;
    const pos = computeAutoLayout(design.nodes, design.edges, sizes);
    mutateDesign(() => {
      for (const n of design.nodes) {
        const p = pos.get(n.id);
        if (p) { n.x = p.x; n.y = p.y; }
      }
    });
    requestAnimationFrame(fitView);
  }

  function importLiveAgents() {
    const existingRuns = new Set(Object.values(run.bindings || {}));
    const room = Math.max(0, 40 - design.nodes.length);
    if (!room) {
      toast("Canvas is at the 40-agent limit.");
      return;
    }
    const toImport = projectAgents()
      .filter((a) => !existingRuns.has(a.id))
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .slice(0, room);
    if (!toImport.length) {
      toast("All live project agents are already on the canvas.");
      return;
    }
    const addedPairs = [];
    mutateDesign(() => {
      for (const a of toImport) {
        const idx = design.nodes.length;
        const node = {
          id: uid("node"),
          name: (a.title || a.id).slice(0, 48),
          prompt: a.task || "",
          x: 90 + (idx % 3) * 320,
          y: 90 + Math.floor(idx / 3) * 190,
          backend: a.backend || "claude",
          model: a.model || null,
          effort: a.effort || "auto",
          account: a.account || "main",
          fallback: a.fallback?.models || [],
        };
        design.nodes.push(node);
        addedPairs.push({ nodeId: node.id, runId: a.id });
      }
    });
    // Persist bindings after design save finishes.
    void (async () => {
      await flushSaveNow();
      for (const pair of addedPairs) {
        try {
          const res = await api("/api/app/flow", {
            method: "POST",
            body: { workspace: ws, op: "bind", nodeId: pair.nodeId, runId: pair.runId },
          });
          if (res?.run) run = res.run;
        } catch (err) {
          showError(err);
        }
      }
      scheduleRender({ nodes: true, inspector: true });
    })();
    requestAnimationFrame(fitView);
    toast(`Imported ${addedPairs.length} live agent${addedPairs.length === 1 ? "" : "s"}`);
  }

  function applyTemplate(id) {
    if (id === "sync_live") { importLiveAgents(); return; }
    const maker = TEMPLATES[id];
    if (!maker) return;
    const tpl = maker();
    mutateDesign(() => {
      design.nodes = tpl.nodes;
      design.edges = tpl.edges;
    });
    selected = design.nodes[0] ? { kind: "node", id: design.nodes[0].id } : null;
    requestAnimationFrame(fitView);
  }

  // ---------------------------------------------------------------------------
  // Pointer state machine: pan | drag | connect | pinch
  // ---------------------------------------------------------------------------
  function clearConnectVisuals() {
    draftWireEl.setAttribute("hidden", "");
    stageEl.classList.remove("connecting");
    for (const entry of nodeEls.values()) entry.card.classList.remove("drop-target");
  }

  function finishGesture(ev) {
    if (!gesture) return;
    const g = gesture;
    gesture = null;
    try { stageEl.releasePointerCapture(ev.pointerId); } catch {}
    stageEl.classList.remove("panning");

    if (g.type === "pan") {
      if (!g.moved && selected) {
        selected = null;
        scheduleRender({ nodes: true, edges: true, inspector: true, minimap: true });
      }
    } else if (g.type === "drag") {
      if (g.moved) {
        pushUndo(g.before);
        scheduleSave();
      } else {
        selected = { kind: "node", id: g.nodeId };
        scheduleRender({ nodes: true, edges: true, inspector: true, minimap: true });
      }
    } else if (g.type === "connect") {
      clearConnectVisuals();
      const targetCard = document.elementFromPoint(ev.clientX, ev.clientY)?.closest?.(".fl-node");
      const toId = targetCard?.dataset?.nodeId;
      if (toId && toId !== g.fromId) {
        addEdge(g.fromId, toId, "next");
      }
    }
  }

  stageEl.addEventListener("pointerdown", (ev) => {
    if (ev.target.closest("button, input, textarea, select, .fl-inspector, .fl-toolbar, .fl-minimap, .fl-empty-card, .fl-edge-label")) return;

    if (ev.pointerType === "touch") {
      activePointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
      // Two-finger touch pinch
      if (activePointers.size === 2) {
        if (gesture?.type === "connect") clearConnectVisuals();
        const [p1, p2] = [...activePointers.values()];
        gesture = {
          type: "pinch",
          dist: Math.hypot(p2.x - p1.x, p2.y - p1.y) || 1,
          midX: (p1.x + p2.x) / 2,
          midY: (p1.y + p2.y) / 2,
          startScale: scale,
        };
        return;
      }
    }

    if (ev.button !== 0 && ev.button !== 1) return;

    // Output port -> start live rubber-band wire
    const portEl = ev.target.closest(".fl-port.out");
    if (portEl && !spaceDown) {
      const card = portEl.closest(".fl-node");
      const fromId = card?.dataset?.nodeId;
      const fromNode = fromId ? nodeById(fromId) : null;
      if (fromNode) {
        ev.preventDefault();
        const box = nodeBox(fromNode, sizes);
        const x1 = box.x + box.w;
        const y1 = box.y + box.h / 2;
        const pt = screenToWorld(ev.clientX, ev.clientY);
        gesture = { type: "connect", pointerId: ev.pointerId, fromId, x1, y1 };
        draftWireEl.setAttribute("d", routeDraftWire(x1, y1, pt.x, pt.y));
        draftWireEl.removeAttribute("hidden");
        stageEl.classList.add("connecting");
        stageEl.setPointerCapture(ev.pointerId);
        return;
      }
    }

    // Node card -> drag or select
    const cardEl = ev.target.closest(".fl-node");
    if (cardEl && !ev.target.closest("button, .fl-port") && !spaceDown && ev.button === 0) {
      const nodeId = cardEl.dataset.nodeId;
      const node = nodeById(nodeId);
      if (node) {
        ev.preventDefault();
        gesture = {
          type: "drag",
          pointerId: ev.pointerId,
          nodeId,
          startX: ev.clientX,
          startY: ev.clientY,
          origX: node.x,
          origY: node.y,
          before: cloneDesign(design),
          moved: false,
        };
        stageEl.setPointerCapture(ev.pointerId);
        return;
      }
    }

    // Background -> pan (only deselects if released without dragging)
    gesture = {
      type: "pan",
      pointerId: ev.pointerId,
      startX: ev.clientX,
      startY: ev.clientY,
      origTx: tx,
      origTy: ty,
      moved: false,
    };
    stageEl.classList.add("panning");
    stageEl.setPointerCapture(ev.pointerId);
  });

  stageEl.addEventListener("pointermove", (ev) => {
    if (activePointers.has(ev.pointerId)) {
      activePointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
    }
    if (!gesture) return;

    if (gesture.type === "pinch" && activePointers.size >= 2) {
      const [p1, p2] = [...activePointers.values()];
      const dist = Math.hypot(p2.x - p1.x, p2.y - p1.y) || 1;
      const midX = (p1.x + p2.x) / 2;
      const midY = (p1.y + p2.y) / 2;
      tx += midX - gesture.midX;
      ty += midY - gesture.midY;
      gesture.midX = midX;
      gesture.midY = midY;
      zoomAt(midX, midY, gesture.startScale * (dist / gesture.dist));
      return;
    }

    if (gesture.pointerId !== ev.pointerId) return;

    if (gesture.type === "pan") {
      const dx = ev.clientX - gesture.startX;
      const dy = ev.clientY - gesture.startY;
      if (Math.abs(dx) > 4 || Math.abs(dy) > 4) gesture.moved = true;
      tx = gesture.origTx + dx;
      ty = gesture.origTy + dy;
      scheduleRender({ viewport: true, minimap: true });
    } else if (gesture.type === "drag") {
      const node = nodeById(gesture.nodeId);
      if (!node) return;
      const dx = (ev.clientX - gesture.startX) / scale;
      const dy = (ev.clientY - gesture.startY) / scale;
      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) gesture.moved = true;
      node.x = Math.round(gesture.origX + dx);
      node.y = Math.round(gesture.origY + dy);
      scheduleRender({ nodes: true, edges: true, minimap: true });
    } else if (gesture.type === "connect") {
      const pt = screenToWorld(ev.clientX, ev.clientY);
      draftWireEl.setAttribute("d", routeDraftWire(gesture.x1, gesture.y1, pt.x, pt.y));
      const hoverCard = document.elementFromPoint(ev.clientX, ev.clientY)?.closest?.(".fl-node");
      const hoverId = hoverCard?.dataset?.nodeId;
      for (const [id, entry] of nodeEls) {
        entry.card.classList.toggle("drop-target", id === hoverId && id !== gesture.fromId);
      }
    }
  });

  const onPointerEnd = (ev) => {
    activePointers.delete(ev.pointerId);
    if (gesture?.type === "pinch" && activePointers.size < 2) {
      gesture = null;
      return;
    }
    if (gesture && gesture.pointerId === ev.pointerId) finishGesture(ev);
  };
  stageEl.addEventListener("pointerup", onPointerEnd);
  stageEl.addEventListener("pointercancel", (ev) => {
    activePointers.delete(ev.pointerId);
    if (gesture?.type === "connect") clearConnectVisuals();
    if (gesture?.type === "drag") {
      design.nodes = gesture.before.nodes;
      design.edges = gesture.before.edges;
      scheduleRender({ nodes: true, edges: true, minimap: true });
    }
    gesture = null;
    stageEl.classList.remove("panning");
  });

  // Trackpad two-finger scroll pans; Ctrl/Meta + wheel zooms smoothly at cursor.
  stageEl.addEventListener("wheel", (ev) => {
    if (ev.target.closest(".fl-inspector")) return;
    ev.preventDefault();
    if (ev.ctrlKey || ev.metaKey) {
      const factor = Math.exp(-ev.deltaY * 0.008);
      zoomAt(ev.clientX, ev.clientY, scale * factor);
    } else {
      tx -= ev.deltaX;
      ty -= ev.deltaY;
      scheduleRender({ viewport: true, minimap: true });
    }
  }, { passive: false });

  // Safari & macOS WKWebView trackpad pinch-to-zoom.
  let webkitGestureScale = 1;
  stageEl.addEventListener("gesturestart", (ev) => {
    ev.preventDefault();
    webkitGestureScale = scale;
  }, { passive: false });
  stageEl.addEventListener("gesturechange", (ev) => {
    ev.preventDefault();
    zoomAt(ev.clientX, ev.clientY, webkitGestureScale * (ev.scale || 1));
  }, { passive: false });

  // Keyboard shortcuts (ignored while typing inside an input/textarea/select).
  const onKeyDown = (ev) => {
    if (destroyed) return;
    if (ev.code === "Space" && !ev.target.closest("input, textarea, select, button")) {
      spaceDown = true;
      stageEl.classList.add("space-pan");
    }
    if (ev.target.closest("input, textarea, select, .fl-inspector")) return;

    const mod = ev.metaKey || ev.ctrlKey;
    if (mod && ev.key.toLowerCase() === "z") {
      ev.preventDefault();
      if (ev.shiftKey) applyRedo();
      else applyUndo();
    } else if (mod && ev.key === "0") {
      ev.preventDefault();
      fitView();
    } else if (mod && (ev.key === "=" || ev.key === "+")) {
      ev.preventDefault();
      zoomAroundCenter(1.18);
    } else if (mod && ev.key === "-") {
      ev.preventDefault();
      zoomAroundCenter(1 / 1.18);
    } else if (ev.key === "Escape") {
      if (gesture?.type === "connect") {
        clearConnectVisuals();
        gesture = null;
      } else if (selected) {
        selected = null;
        scheduleRender({ nodes: true, edges: true, inspector: true, minimap: true });
      }
    } else if ((ev.key === "Delete" || ev.key === "Backspace") && selected) {
      ev.preventDefault();
      deleteSelected();
    }
  };
  const onKeyUp = (ev) => {
    if (ev.code === "Space") {
      spaceDown = false;
      stageEl.classList.remove("space-pan");
    }
  };
  window.addEventListener("keydown", onKeyDown);
  window.addEventListener("keyup", onKeyUp);

  // ---------------------------------------------------------------------------
  // Topbar & control wiring
  // ---------------------------------------------------------------------------
  $(".fl-back").addEventListener("click", () => goBack(projectPath(ws)));
  addBtn.addEventListener("click", addNode);
  $(".fl-layout").addEventListener("click", tidyLayout);
  $(".fl-insp-close").addEventListener("click", () => {
    selected = null;
    scheduleRender({ nodes: true, edges: true, inspector: true, minimap: true });
  });
  undoBtn.addEventListener("click", applyUndo);
  redoBtn.addEventListener("click", applyRedo);
  $(".fl-z-in").addEventListener("click", () => zoomAroundCenter(1.18));
  $(".fl-z-out").addEventListener("click", () => zoomAroundCenter(1 / 1.18));
  zoomFitBtn.addEventListener("click", fitView);

  tplSel.addEventListener("change", () => {
    if (tplSel.value) applyTemplate(tplSel.value);
    tplSel.value = "";
  });
  $(".fl-start-loop").addEventListener("click", () => applyTemplate("build_check"));
  $(".fl-start-sync").addEventListener("click", importLiveAgents);
  $(".fl-start-blank").addEventListener("click", addNode);

  runBtn.addEventListener("click", async () => {
    runBusy = true;
    renderHeader();
    try {
      if (!run.active) await flushSaveNow();
      const res = await api("/api/app/flow", {
        method: "POST",
        body: { workspace: ws, op: run.active ? "stop" : "run" },
      });
      if (res?.run) run = res.run;
      toast(run.active ? "Flow started" : "Flow stopped");
      scheduleRender({ header: true, nodes: true, edges: true, inspector: true });
      await app.refreshState?.();
    } catch (err) {
      showError(err);
    } finally {
      runBusy = false;
      renderHeader();
    }
  });

  $(".fl-reset").addEventListener("click", async () => {
    try {
      const res = await api("/api/app/flow", { method: "POST", body: { workspace: ws, op: "reset" } });
      if (res?.run) run = res.run;
      scheduleRender({ header: true, nodes: true, edges: true, inspector: true });
      toast("Flow status and retry counters reset");
    } catch (err) {
      showError(err);
    }
  });

  // ---------------------------------------------------------------------------
  // Initial load + reactive refetch only when project.flow { rev, seq } changes
  // ---------------------------------------------------------------------------
  let refetchInFlight = false;
  async function load({ initial = false } = {}) {
    if (refetchInFlight) return;
    refetchInFlight = true;
    try {
      const reqs = [api(`/api/app/flow?workspace=${encodeURIComponent(ws)}`)];
      if (initial) reqs.push(api(`/api/app/models?workspace=${encodeURIComponent(ws)}`).catch(() => null));
      const [flowRes, modelsRes] = await Promise.all(reqs);
      if (destroyed) return;
      if (initial && modelsRes) modelsCatalog = modelsRes;
      if (flowRes?.run) run = flowRes.run;
      // Only hydrate design on initial load or when server rev is ahead and we have no local pending save.
      if (flowRes?.design && (initial || (!saveTimer && !savePromise && flowRes.design.rev > design.rev))) {
        design = flowRes.design;
      }
      loaded = true;
      const meta = project()?.flow;
      if (meta) lastMetaKey = `${meta.rev}:${meta.seq}`;
      scheduleRender({ header: true, nodes: true, edges: true, inspector: true, viewport: true, minimap: true });
      if (initial && design.nodes.length) requestAnimationFrame(fitView);
    } catch (err) {
      if (!destroyed) showError(err);
    } finally {
      refetchInFlight = false;
    }
  }
  void load({ initial: true });

  return {
    el,
    update: () => {
      if (destroyed) return;
      // Always patch live agent badges/statuses non-destructively.
      scheduleRender({ header: true, nodes: true, inspector: true });
      // Refetch flow run/design ONLY if home snapshot reports a newer rev/seq.
      const meta = project()?.flow;
      if (loaded && meta) {
        const key = `${meta.rev}:${meta.seq}`;
        if (key !== lastMetaKey) {
          lastMetaKey = key;
          void load({ initial: false });
        }
      }
    },
    destroy: () => {
      if (saveTimer || saveQueued) void flushSaveNow();
      destroyed = true;
      if (rafId) cancelAnimationFrame(rafId);
      cardRO.disconnect();
      stageRO.disconnect();
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
    },
  };
}
