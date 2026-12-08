// Pure layered auto-layout for Agent Flow graphs (<= 40 nodes).
//
// Assigns columns by longest-path depth (breaking cycles cleanly), orders nodes
// within each column by parent barycenter to reduce edge crossings, and spaces
// rows/columns using measured card dimensions.

import { DEFAULT_NODE_H, DEFAULT_NODE_W, nodeBox } from "/app/flow-route.js";

const COL_GAP = 110;
const ROW_GAP = 56;
const ORIGIN_X = 80;
const ORIGIN_Y = 80;

export function computeAutoLayout(nodes, edges, sizes) {
  if (!nodes.length) return new Map();

  const ids = nodes.map((n) => n.id);
  const idSet = new Set(ids);
  const out = new Map(ids.map((id) => [id, []]));
  const inc = new Map(ids.map((id) => [id, []]));
  const indeg = new Map(ids.map((id) => [id, 0]));

  for (const e of edges || []) {
    if (!idSet.has(e.from) || !idSet.has(e.to) || e.from === e.to) continue;
    out.get(e.from).push(e.to);
    inc.get(e.to).push(e.from);
    indeg.set(e.to, indeg.get(e.to) + 1);
  }

  // Topological order (Kahn's algorithm; break remaining cycles by original x/order).
  const order = [];
  const remaining = new Set(ids);
  const deg = new Map(indeg);
  const queue = ids.filter((id) => deg.get(id) === 0);

  while (remaining.size) {
    if (!queue.length) {
      // Pick the leftmost remaining node to break a cycle cleanly.
      const next = [...remaining].sort((a, b) => {
        const na = nodes.find((n) => n.id === a);
        const nb = nodes.find((n) => n.id === b);
        return (na?.x ?? 0) - (nb?.x ?? 0);
      })[0];
      queue.push(next);
    }
    const id = queue.shift();
    if (!remaining.has(id)) continue;
    remaining.delete(id);
    order.push(id);
    for (const nxt of out.get(id)) {
      if (!remaining.has(nxt)) continue;
      const d = deg.get(nxt) - 1;
      deg.set(nxt, d);
      if (d <= 0) queue.push(nxt);
    }
  }

  const orderIdx = new Map(order.map((id, i) => [id, i]));
  const layer = new Map(ids.map((id) => [id, 0]));

  // Longest-path layer assignment over forward edges in topological order.
  for (const id of order) {
    const l = layer.get(id);
    for (const nxt of out.get(id)) {
      if (orderIdx.get(nxt) > orderIdx.get(id)) {
        layer.set(nxt, Math.max(layer.get(nxt), l + 1));
      }
    }
  }

  const maxLayer = Math.max(0, ...layer.values());
  const columns = Array.from({ length: maxLayer + 1 }, () => []);
  for (const id of order) columns[layer.get(id)].push(id);

  // Two barycenter sweeps to reduce crossings.
  const rank = new Map();
  const refreshRank = () => {
    for (const col of columns) col.forEach((id, i) => rank.set(id, i));
  };
  refreshRank();

  for (let pass = 0; pass < 2; pass++) {
    for (let c = 1; c < columns.length; c++) {
      columns[c].sort((a, b) => {
        const pa = inc.get(a).filter((p) => layer.get(p) < c);
        const pb = inc.get(b).filter((p) => layer.get(p) < c);
        const avgA = pa.length ? pa.reduce((s, p) => s + (rank.get(p) ?? 0), 0) / pa.length : rank.get(a);
        const avgB = pb.length ? pb.reduce((s, p) => s + (rank.get(p) ?? 0), 0) / pb.length : rank.get(b);
        return avgA - avgB;
      });
      refreshRank();
    }
  }

  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const colWidths = columns.map((col) =>
    Math.max(DEFAULT_NODE_W, ...col.map((id) => nodeBox(nodeById.get(id), sizes).w)),
  );
  const colHeights = columns.map((col) =>
    col.reduce((sum, id, idx) => sum + nodeBox(nodeById.get(id), sizes).h + (idx > 0 ? ROW_GAP : 0), 0),
  );
  const maxColH = Math.max(DEFAULT_NODE_H, ...colHeights);

  const positions = new Map();
  let curX = ORIGIN_X;
  for (let c = 0; c < columns.length; c++) {
    const col = columns[c];
    let curY = ORIGIN_Y + Math.round((maxColH - colHeights[c]) / 2);
    for (const id of col) {
      const box = nodeBox(nodeById.get(id), sizes);
      positions.set(id, { x: Math.round(curX), y: Math.round(curY) });
      curY += box.h + ROW_GAP;
    }
    curX += colWidths[c] + COL_GAP;
  }

  return positions;
}
