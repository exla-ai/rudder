// Antigravity advertises each available effort as its own model ID.
export function groupAntigravityEfforts(models) {
  const rows = [];
  const groups = new Map();
  for (const row of models) {
    const variant = /^(.*)-(low|medium|high|xhigh|max)$/.exec(row.value);
    const label = /^(.*) \((Low|Medium|High|XHigh|Extra(?: High)?|Max)\)$/i.exec(row.label);
    if (!variant || !label || label[2].toLowerCase().replace(/^extra(?: high)?$/, "xhigh") !== variant[2]) {
      rows.push(row);
      continue;
    }
    const [, family, effort] = variant;
    let group = groups.get(family);
    if (!group) {
      // `family` is the id without the effort, which the picker chooses apart.
      group = { ...row, family, label: label[1], efforts: [], variants: {} };
      groups.set(family, group);
      rows.push(group);
    }
    group.efforts.push(effort);
    group.variants[effort] = row;
  }
  return rows;
}

export function matchesModel(row, model) {
  return row.value === model || Object.values(row.variants ?? {}).some((variant) => variant.value === model);
}

export function variantEffort(row, model) {
  return Object.entries(row?.variants ?? {}).find(([, variant]) => variant.value === model)?.[0];
}

export function modelRequest(row, effort) {
  if (!row.variants) return { model: row.value, effort, name: row.label };
  const variant = row.variants[effort];
  return { model: variant.value, effort: null, name: variant.label };
}

/** The rows a search shows: every word of `query` in the row's name, id or detail. */
export function searchModels(models, query) {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return models;
  return models.filter((row) => {
    const text = `${row.label} ${row.value} ${row.detail || ""}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

/**
 * Where a key moves among `count` choices from the one at `at` (-1: none of
 * them): the index, or -1 for a key that does not move. `axis` is the arrows
 * that move: "x" (tabs), "y" (a list) or "xy" (chips that wrap). A list stops
 * at its ends; `wrap` goes round.
 */
export function arrowIndex(key, at, count, { axis, wrap = false }) {
  if (!count) return -1;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  const step = (axis.includes("y") && { ArrowDown: 1, ArrowUp: -1 }[key]) || (axis.includes("x") && { ArrowRight: 1, ArrowLeft: -1 }[key]) || 0;
  if (!step) return -1;
  if (at < 0) return step > 0 ? 0 : count - 1;
  const to = at + step;
  return wrap ? (to + count) % count : Math.max(0, Math.min(count - 1, to));
}
