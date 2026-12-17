// Per-supervisor routing state. Keep only a bounded set of opaque fingerprints
// and decision thresholds in memory. Nothing is written to disk or exported.
const TTL_MS = 60 * 60_000;
const MAX_KEYS = 512;
const invalid = () => { throw Object.assign(new Error("invalid burst scheduling input"), { status: 400 }); };

export function createBurstScheduler(now = () => performance.now()) {
  const decisions = new Map();

  function read(key) {
    if (typeof key !== "string" || !/^[0-9a-f]{64}$/.test(key)) invalid();
    const row = decisions.get(key);
    if (row && now() - row.started < TTL_MS) return row;
    decisions.delete(key);
  }

  return {
    plan({ key }) {
      return { local: read(key)?.count === 2 };
    },
    outcome({ key, local, ok, runMs, uploadMs }) {
      const row = read(key);
      const valid = (n) => Number.isFinite(n) && n >= 0;
      if (typeof local !== "boolean" || typeof ok !== "boolean" || !valid(runMs) || (!local && !valid(uploadMs))) invalid();
      // Two consecutive quick successes must both cost more to upload
      // than to execute. Don't use queue delays or cold starts as signals.
      // A slow or failed local trial sends the next run back to the pool.
      if (!ok || runMs > 5_000 || runMs >= (local ? row?.maxLocalMs ?? 0 : uploadMs)) {
        decisions.delete(key);
      } else if (!local) {
        decisions.delete(key);
        decisions.set(key, {
          started: row?.started ?? now(),
          count: Math.min(2, (row?.count ?? 0) + 1),
          maxLocalMs: Math.min(row?.maxLocalMs ?? Infinity, uploadMs + runMs),
        });
        if (decisions.size > MAX_KEYS) decisions.delete(decisions.keys().next().value);
      }
      return { ok: true };
    },
  };
}
