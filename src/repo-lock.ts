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

/** Longer than any checkout; a holder this slow is reported, never overtaken. */
const WAIT_MS = 180_000;

function holderAlive(lock: string): boolean {
  let pid: number;
  try {
    pid = Number(fs.readFileSync(lock, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  try {
    process.kill(pid, 0);
    return true;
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
  const deadline = Date.now() + WAIT_MS;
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
      if (Date.now() >= deadline) {
        throw new Error(`another jj write in ${repoRoot} has held ${lock} for ${WAIT_MS / 1000} seconds`);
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
