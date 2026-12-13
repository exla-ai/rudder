import fsp from "node:fs/promises";
import path from "node:path";

const RUDDER_GENERATED_START = "<!-- RUDDER_GENERATED_START -->";
const RUDDER_GENERATED_END = "<!-- RUDDER_GENERATED_END -->";
const PLAN_START = "RUDDER_PLAN_TASKS_START";
const PLAN_END = "RUDDER_PLAN_TASKS_END";
const PLAN_HEADING = "## Orchestrator-authored plan";

export const MAX_IDLE_PLAN_BLOCK_BYTES = 4096;
export const RUDDER_MD_LIMIT_BYTES = 4096;
export const INSTRUCTION_FILE_LIMIT_BYTES = 16384;

export type MergeGeneratedRudderMdOptions = {
  /**
   * Whether an active orchestrator plan is in flight.
   * - true: keep RUDDER_PLAN_TASKS blocks of any size.
   * - false: strip all RUDDER_PLAN_TASKS blocks.
   * - omitted: strip stale/oversized RUDDER_PLAN_TASKS blocks larger than maxPlanBlockBytes (default 4096).
   */
  hasActivePlan?: boolean;
  maxPlanBlockBytes?: number;
};

export type ContextBudgetWarning = {
  file: string;
  bytes: number;
  limitBytes: number;
  message: string;
};

export type ContextBudgetLintResult = {
  warnings: ContextBudgetWarning[];
};

// A well-formed generated block. Non-greedy + global so repeated blocks (from a
// prior corruption) are each removed instead of swallowing orchestrator content
// between them.
const GENERATED_BLOCK_RE = new RegExp(
  `${RUDDER_GENERATED_START.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[\\s\\S]*?${RUDDER_GENERATED_END.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`,
  "g",
);

// Remove every well-formed generated block, then any orphaned single markers a
// stray literal (e.g. in orchestrator prose) or torn write left behind, so the
// rebuilt file always carries exactly one marker pair.
function stripGeneratedMarkers(text: string): string {
  return text
    .replace(GENERATED_BLOCK_RE, "")
    .split(RUDDER_GENERATED_START)
    .join("")
    .split(RUDDER_GENERATED_END)
    .join("");
}

function resolveMaxKeepPlanBytes(opts?: MergeGeneratedRudderMdOptions): number | null {
  if (opts?.maxPlanBlockBytes !== undefined) {
    if (!Number.isFinite(opts.maxPlanBlockBytes) || opts.maxPlanBlockBytes < 0) {
      throw new Error(`maxPlanBlockBytes must be a non-negative finite number, got ${opts.maxPlanBlockBytes}`);
    }
  }
  if (opts?.hasActivePlan === true) {
    return Number.POSITIVE_INFINITY;
  }
  if (opts?.hasActivePlan === false) {
    return null;
  }
  return opts?.maxPlanBlockBytes ?? MAX_IDLE_PLAN_BLOCK_BYTES;
}

function shouldKeepPlanBlock(block: string, maxKeepBytes: number | null): boolean {
  if (maxKeepBytes === null) {
    return false;
  }
  if (maxKeepBytes === Number.POSITIVE_INFINITY) {
    return true;
  }
  return Buffer.byteLength(block, "utf8") <= maxKeepBytes;
}

function stripPlanBlocks(text: string, maxKeepBytes: number | null): string {
  if (maxKeepBytes === Number.POSITIVE_INFINITY) {
    return text;
  }
  const out: string[] = [];
  let current: string[] | null = null;
  let strippedAny = false;
  for (const line of text.replace(/\r/g, "").split("\n")) {
    const trimmed = line.trim();
    if (trimmed === PLAN_START) {
      if (current) {
        const prevBlock = current.join("\n");
        if (shouldKeepPlanBlock(prevBlock, maxKeepBytes)) {
          out.push(...current);
        } else {
          strippedAny = true;
        }
      }
      current = [line];
    } else if (trimmed === PLAN_END) {
      if (current) {
        current.push(line);
        const block = current.join("\n");
        if (shouldKeepPlanBlock(block, maxKeepBytes)) {
          out.push(...current);
        } else {
          strippedAny = true;
        }
        current = null;
      } else {
        out.push(line);
      }
    } else if (current) {
      current.push(line);
    } else {
      out.push(line);
    }
  }
  if (current) {
    const block = current.join("\n");
    if (shouldKeepPlanBlock(block, maxKeepBytes)) {
      out.push(...current);
    } else {
      strippedAny = true;
    }
  }
  if (!strippedAny) {
    return text;
  }
  const cleaned: string[] = [];
  let prevBlank = false;
  for (let i = 0; i < out.length; i += 1) {
    const line = out[i];
    if (line.trim() === PLAN_HEADING) {
      let nextNonBlank: string | null = null;
      for (let j = i + 1; j < out.length; j += 1) {
        if (out[j].trim().length > 0) {
          nextNonBlank = out[j];
          break;
        }
      }
      if (nextNonBlank === null || nextNonBlank.trimStart().startsWith("#")) {
        continue;
      }
    }
    const isBlank = line.trim().length === 0;
    if (isBlank && (prevBlank || cleaned.length === 0)) {
      continue;
    }
    cleaned.push(line);
    prevBlank = isBlank;
  }
  return cleaned.join("\n");
}

export function mergeGeneratedRudderMd(
  existing: string,
  generated: string,
  opts?: MergeGeneratedRudderMdOptions,
): string {
  const maxKeepBytes = resolveMaxKeepPlanBytes(opts);
  const wrapped = `${RUDDER_GENERATED_START}\n${generated.trimEnd()}\n${RUDDER_GENERATED_END}\n`;
  const startIdx = existing.indexOf(RUDDER_GENERATED_START);
  const endIdx = existing.indexOf(RUDDER_GENERATED_END);
  if (startIdx >= 0 || endIdx >= 0) {
    // The fresh block goes where the first marker sat so it keeps its position
    // relative to orchestrator content; everything before that point cannot
    // contain markers and is preserved verbatim.
    const insertAt =
      startIdx >= 0 && (endIdx < 0 || startIdx < endIdx) ? startIdx : endIdx;
    const prefix = stripPlanBlocks(existing.slice(0, insertAt), maxKeepBytes);
    const suffix = stripPlanBlocks(stripGeneratedMarkers(existing.slice(insertAt)), maxKeepBytes);
    // suffix.trim() (not trimStart) keeps repeated renders byte-identical:
    // trailing newlines would otherwise accumulate one per merge.
    return [prefix.trimEnd(), wrapped.trimEnd(), suffix.trim()].filter(Boolean).join("\n\n") + "\n";
  }

  const plan = latestRudderPlanBlock(existing);
  return plan && shouldKeepPlanBlock(plan, maxKeepBytes)
    ? `${wrapped}\n${PLAN_HEADING}\n\n${plan}\n`
    : wrapped;
}

const CONTEXT_BUDGET_FILES: ReadonlyArray<{ file: string; limitBytes: number }> = [
  { file: "RUDDER.md", limitBytes: RUDDER_MD_LIMIT_BYTES },
  { file: "AGENTS.md", limitBytes: INSTRUCTION_FILE_LIMIT_BYTES },
  { file: "CLAUDE.md", limitBytes: INSTRUCTION_FILE_LIMIT_BYTES },
];

export async function lintContextFiles(repoRoot: string): Promise<ContextBudgetLintResult> {
  if (typeof repoRoot !== "string" || repoRoot.trim().length === 0) {
    throw new Error("lintContextFiles requires a non-empty repoRoot path");
  }
  const warnings: ContextBudgetWarning[] = [];
  for (const { file, limitBytes } of CONTEXT_BUDGET_FILES) {
    const filePath = path.join(repoRoot, file);
    let st;
    try {
      st = await fsp.stat(filePath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        continue;
      }
      throw error;
    }
    if (!st.isFile()) {
      continue;
    }
    if (st.size > limitBytes) {
      warnings.push({
        file,
        bytes: st.size,
        limitBytes,
        message: `${file} is ${st.size} bytes (limit ${limitBytes} bytes); trim or move details to referenced docs.`,
      });
    }
  }
  return { warnings };
}

export function latestRudderPlanBlock(text: string): string | null {
  let current: string[] | null = null;
  let latest: string | null = null;
  for (const line of text.replace(/\r/g, "").split("\n")) {
    const trimmed = line.trim();
    if (trimmed === PLAN_START) {
      current = [PLAN_START];
    } else if (trimmed === PLAN_END) {
      if (current) {
        current.push(PLAN_END);
        latest = current.join("\n");
      }
      current = null;
    } else if (current) {
      current.push(line);
    }
  }
  return latest;
}

const LOCK_RETRY_MS = 50;
const LOCK_WAIT_MS = 2_000;
const LOCK_STALE_MS = 10_000;

export function rudderMdLockPath(repoRoot: string): string {
  return path.join(repoRoot, ".rudder", "rudder-md.lock");
}

/**
 * Generic cross-process advisory lock: mkdir is atomic across processes, so an
 * existing lock dir means "held". Best-effort by design: a lock older than
 * staleMs is treated as a crashed holder and taken over, and if acquisition
 * never succeeds within waitMs the caller proceeds unlocked, so a crashed
 * holder can never deadlock or fail a writer. NOT re-entrant: never nest two
 * sections taking the same lock dir.
 */
export async function withDirLock<T>(
  lockDir: string,
  fn: () => Promise<T>,
  opts?: { waitMs?: number; staleMs?: number },
): Promise<T> {
  const waitMs = opts?.waitMs ?? LOCK_WAIT_MS;
  const staleMs = opts?.staleMs ?? LOCK_STALE_MS;
  let acquired = false;
  const deadline = Date.now() + waitMs;
  try {
    await fsp.mkdir(path.dirname(lockDir), { recursive: true }).catch(() => undefined);
    for (;;) {
      try {
        // recursive:false so an existing dir (= lock held) throws.
        await fsp.mkdir(lockDir);
        acquired = true;
        break;
      } catch {
        const age = await fsp
          .stat(lockDir)
          .then((st) => Date.now() - st.mtimeMs)
          .catch(() => null);
        if (age !== null && age > staleMs) {
          // Holder likely crashed mid-write; take the lock over.
          await fsp.rm(lockDir, { recursive: true, force: true }).catch(() => undefined);
          continue;
        }
        if (Date.now() >= deadline) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
      }
    }
  } catch {
    // Lock machinery must never fail the caller; fall through unlocked.
  }
  try {
    return await fn();
  } finally {
    if (acquired) {
      await fsp.rm(lockDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

/**
 * Cross-process advisory lock around RUDDER.md read-modify-write. The Rust
 * TUI (acquire_rudder_md_lock in gitio.rs takes the same lock dir), CLI
 * invocations, the daemon, and the orchestrator agent all write the file;
 * serializing the merge keeps interleavings from dropping a freshly written
 * DAG or control marker.
 */
export async function withRudderMdLock<T>(repoRoot: string, fn: () => Promise<T>): Promise<T> {
  return withDirLock(rudderMdLockPath(repoRoot), fn);
}

export function integrationLockPath(repoRoot: string): string {
  return path.join(repoRoot, ".rudder", "integrate.lock");
}

/**
 * Cross-process lock for the INTEGRATION critical section (merging a run/node
 * into the shared workspace @). withSchedulerLock serializes only within one
 * process; a `rudder merge` CLI invocation and a daemon tick are separate
 * processes operating on the same jj workspace, and concurrent merges there
 * stack merge changes on a moving @. Longer windows than the RUDDER.md lock
 * because a merge legitimately takes seconds.
 */
export async function withIntegrationLock<T>(repoRoot: string, fn: () => Promise<T>): Promise<T> {
  return withDirLock(integrationLockPath(repoRoot), fn, { waitMs: 30_000, staleMs: 120_000 });
}
