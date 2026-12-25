import fs from "node:fs";
import path from "node:path";

import { createLogger } from "./logger.js";
import { projectStateDir, runsDir } from "./state.js";

const logger = createLogger("state-watch", { fileName: "daemon.log" });

export type StateWatch = { close: () => void };

/**
 * Call `onChange` with the path, relative to `.rudder`, of each file that changes
 * directly there or directly in a run's folder: graph.json, activity.jsonl,
 * runs/<id>/run.json and runs/<id>/output.txt. Folders below those are not watched on Linux.
 *
 * Linux has no recursive watch. Node imitates one with a watch on every file, and
 * a watch on a file follows the old copy when a save replaces it, so only the
 * first change to each run record was ever seen. Watching the folders instead
 * sees every save, and costs one watch per run rather than one per file.
 */
export function watchProjectState(repoRoot: string, onChange: (file: string) => void): StateWatch {
  const dir = projectStateDir(repoRoot);
  const runs = runsDir(repoRoot);
  fs.mkdirSync(runs, { recursive: true });
  if (process.platform !== "linux") {
    const watcher = fs.watch(dir, { recursive: true }, (_event, file) => onChange(String(file ?? "").replace(/\\/g, "/")));
    watcher.on("error", () => undefined);
    return watcher;
  }

  const folders = new Map<string, fs.FSWatcher>();
  const watchFolder = (folder: string, changed: (file: string) => void): void => {
    folders.get(folder)?.close();
    folders.delete(folder);
    let watcher: fs.FSWatcher;
    try {
      watcher = fs.watch(folder, (_event, file) => changed(String(file ?? "")));
    } catch (error) {
      // The run was removed, or the entry is a file.
      if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return;
      throw error;
    }
    watcher.on("error", () => undefined);
    folders.set(folder, watcher);
  };
  const close = (): void => {
    for (const watcher of folders.values()) watcher.close();
    folders.clear();
  };
  // Out of watches or files (ENOSPC, EMFILE): say so once and keep the others.
  let warned = false;
  const attempt = (watch: () => void): void => {
    try {
      watch();
    } catch (error) {
      if (!warned) logger.warn("some runs are not watched for changes", { repoRoot, error: String(error) });
      warned = true;
    }
  };
  const watchRun = (id: string): void =>
    attempt(() => watchFolder(path.join(runs, id), (file) => onChange(`runs/${id}/${file}`)));
  const watchRuns = (): void => {
    watchFolder(runs, (id) => {
      if (!id) return;
      watchRun(id);
      // A new run's record can be written before its folder is watched.
      onChange(`runs/${id}/run.json`);
    });
    if (!folders.has(runs)) return;
    for (const entry of fs.readdirSync(runs, { withFileTypes: true })) {
      if (entry.isDirectory()) watchRun(entry.name);
    }
  };

  try {
    watchFolder(dir, (file) => {
      // The runs folder itself was removed or made again.
      if (file === "runs") attempt(watchRuns);
      onChange(file);
    });
    watchRuns();
  } catch (error) {
    close();
    throw error;
  }
  return { close };
}
