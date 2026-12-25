import fs from "node:fs";
import path from "node:path";

import { projectStateDir, runsDir } from "./state.js";

export type StateWatch = { close: () => void };

/**
 * Call `onChange` with the path, relative to `.rudder`, of each file that changes
 * there: graph.json, activity.jsonl and runs/<id>/run.json among them.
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
  const watchRun = (id: string): void => watchFolder(path.join(runs, id), (file) => onChange(`runs/${id}/${file}`));

  watchFolder(dir, onChange);
  watchFolder(runs, (id) => {
    if (!id) return;
    watchRun(id);
    // A new run's record can be written before its folder is watched.
    onChange(`runs/${id}/run.json`);
  });
  for (const entry of fs.readdirSync(runs, { withFileTypes: true })) {
    if (entry.isDirectory()) watchRun(entry.name);
  }
  return {
    close: () => {
      for (const watcher of folders.values()) watcher.close();
      folders.clear();
    },
  };
}
