// Pure SVG path geometry for Agent Flow connections.
//
// Uses measured node box sizes (`sizes.get(id)`) so wires always terminate at
// the exact vertical center of each card's input/output port.

export const DEFAULT_NODE_W = 264;
export const DEFAULT_NODE_H = 128;

export function nodeBox(node, sizes) {
  const s = sizes?.get(node.id);
  const w = s?.w || DEFAULT_NODE_W;
  const h = s?.h || DEFAULT_NODE_H;
  return { x: node.x, y: node.y, w, h };
}

export function anchorsFor(fromNode, toNode, sizes) {
  const a = nodeBox(fromNode, sizes);
  const b = nodeBox(toNode, sizes);
  return {
    x1: a.x + a.w,
    y1: a.y + a.h / 2,
    x2: b.x,
    y2: b.y + b.h / 2,
    a,
    b,
  };
}

/**
 * Compute a smooth cubic Bezier path for a forward connection (`x1 <= x2 - 24`),
 * or a rounded orthogonal detour below all spanned nodes for a back-edge.
 */
export function routeEdge(edge, fromNode, toNode, nodes, sizes, laneIndex = 0) {
  const { x1, y1, x2, y2, a, b } = anchorsFor(fromNode, toNode, sizes);

  if (x1 <= x2 - 24) {
    const span = x2 - x1;
    const dx = Math.max(48, Math.min(180, span * 0.45));
    const d = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
    // Exact cubic Bezier midpoint at t = 0.5
    const mx = 0.125 * x1 + 0.375 * (x1 + dx) + 0.375 * (x2 - dx) + 0.125 * x2;
    const my = 0.5 * (y1 + y2);
    return { d, mx, my, isBack: false };
  }

  // Back-edge: route cleanly beneath every box whose horizontal span overlaps.
  const minX = Math.min(a.x, b.x) - 24;
  const maxX = Math.max(a.x + a.w, b.x + b.w) + 24;
  let bottom = Math.max(a.y + a.h, b.y + b.h);
  for (const n of nodes || []) {
    const nb = nodeBox(n, sizes);
    if (nb.x + nb.w >= minX && nb.x <= maxX) {
      bottom = Math.max(bottom, nb.y + nb.h);
    }
  }
  const laneY = bottom + 42 + laneIndex * 28;
  const stub = 28;
  const r = 14;
  const rx = x1 + stub;
  const lx = x2 - stub;

  // Rounded orthogonal path: right stub -> down -> left along laneY -> up -> left port.
  const d = [
    `M ${x1} ${y1}`,
    `L ${rx - r} ${y1}`,
    `Q ${rx} ${y1} ${rx} ${y1 + r}`,
    `L ${rx} ${laneY - r}`,
    `Q ${rx} ${laneY} ${rx - r} ${laneY}`,
    `L ${lx + r} ${laneY}`,
    `Q ${lx} ${laneY} ${lx} ${laneY - r}`,
    `L ${lx} ${y2 + r}`,
    `Q ${lx} ${y2} ${lx + r} ${y2}`,
    `L ${x2} ${y2}`,
  ].join(" ");

  return {
    d,
    mx: (rx + lx) / 2,
    my: laneY,
    isBack: true,
  };
}

/**
 * For a `check` connection (`from -> to`), compute the subtle return-loop arc
 * underneath showing that `to` automatically sends failures back to `from`.
 */
export function routeRetryArc(fromNode, toNode, nodes, sizes, laneIndex = 0) {
  const a = nodeBox(fromNode, sizes);
  const b = nodeBox(toNode, sizes);
  const startX = b.x + b.w / 2;
  const startY = b.y + b.h;
  const endX = a.x + a.w / 2;
  const endY = a.y + a.h;

  const minX = Math.min(a.x, b.x) - 12;
  const maxX = Math.max(a.x + a.w, b.x + b.w) + 12;
  let bottom = Math.max(startY, endY);
  for (const n of nodes || []) {
    const nb = nodeBox(n, sizes);
    if (nb.x + nb.w >= minX && nb.x <= maxX) {
      bottom = Math.max(bottom, nb.y + nb.h);
    }
  }
  const arcY = bottom + 38 + laneIndex * 24;
  const d = `M ${startX} ${startY} C ${startX} ${arcY}, ${endX} ${arcY}, ${endX} ${endY + 4}`;
  return {
    d,
    mx: (startX + endX) / 2,
    my: arcY - 6,
  };
}

/**
 * Live rubber-band wire while dragging from an output port to cursor `(tx, ty)`.
 */
export function routeDraftWire(x1, y1, tx, ty) {
  const dx = Math.max(48, Math.abs(tx - x1) * 0.45);
  return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${tx - dx} ${ty}, ${tx} ${ty}`;
}
