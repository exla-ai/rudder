/**
 * One jj write at a time per repo, across processes. Two launches that write
 * the operation log together leave workspaces stale or on a sibling operation
 * ("The repo was loaded at operation X, which seems to be a sibling of ..."),
 * so each launch takes this lock around its jj writes only. Everything else in
 * a launch (Node startup, reads, mounts, writing the files that differ) runs
 * side by side.
 */
import fs from "node:fs";
import path from "node:path";

/**
 * How long one holder may keep the lock before a waiter gives up and says so.
 * A full checkout of a big repo on a busy disk takes minutes, so this counts
 * from when that holder took it, never the whole time spent in the queue.
 */
const HOLDER_MS = 15 * 60_000;

/** The holder's pid, or "" when nobody holds the lock. */
function holderOf(lock: string): string {
  try {
    return fs.readFileSync(lock, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

/** A process that ended but whose parent has not collected it still takes signals. */
function exited(pid: string): boolean {
  if (process.platform !== "linux") return false;
  const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
  return stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z");
}

function holderAlive(lock: string): boolean {
  const pid = holderOf(lock);
  if (!pid) return false;
  try {
    process.kill(Number(pid), 0);
    return !exited(pid);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Not re-entrant: `fn` must not take the same repo's lock again. */
export async function withRepoWriteLock<T>(repoRoot: string, fn: () => Promise<T>): Promise<T> {
  const lock = path.join(repoRoot, ".rudder", "jj-write.lock");
  // The pid is in the file before the lock exists, so it never reads empty.
  const mine = `${lock}.${process.pid}`;
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(mine, String(process.pid));
  let holder = "";
  let holderSince = 0;
  try {
    for (;;) {
      try {
        fs.linkSync(mine, lock);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      if (!holderAlive(lock)) {
        // Rename is atomic: of several waiters, one takes the dead lock away.
        // Put it back if a new holder slipped in between.
        const stale = `${mine}.stale`;
        try {
          fs.renameSync(lock, stale);
          if (holderAlive(stale)) fs.linkSync(stale, lock);
        } catch (error) {
          if (!["ENOENT", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
        }
        fs.rmSync(stale, { force: true });
        continue;
      }
      const current = holderOf(lock);
      if (!current) continue; // Let go since the check above: take it now.
      if (current !== holder) {
        holder = current;
        holderSince = Date.now();
      } else if (Date.now() - holderSince >= HOLDER_MS) {
        throw new Error(`process ${holder} has held ${lock} for ${HOLDER_MS / 60_000} minutes; stop it to start agents in this project again`);
      }
      await new Promise((resolve) => setTimeout(resolve, 5 + Math.random() * 10));
    }
    try {
      return await fn();
    } finally {
      fs.rmSync(lock, { force: true });
    }
  } finally {
    fs.rmSync(mine, { force: true });
  }
}
