// Work that lists or deletes big folders, in a process of its own: on the
// home's main thread it takes seconds to minutes, and no chat, message or
// terminal is served meanwhile. The script reads its input as JSON on stdin and
// prints one JSON value per line. One at a time, so the disk gets one walk and
// two prunes never delete the same cache at once.

import { spawn } from "node:child_process";
import path from "node:path";
import { createInterface } from "node:readline";

const TIMEOUT_MS = 30 * 60_000;

let last = Promise.resolve();

/** Runs `script` (beside this file) after any earlier one. Rejects unless it finished. */
export function runInBackground(script, input, onLine) {
  const run = last.then(() => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(import.meta.dirname, script)], {
      stdio: ["pipe", "pipe", "pipe"],
      timeout: TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
    const stop = () => child.kill("SIGKILL");
    process.once("exit", stop);
    let stderr = "";
    createInterface({ input: child.stdout }).on("line", (line) => {
      try {
        onLine(JSON.parse(line));
      } catch (error) {
        stop();
        reject(error);
      }
    });
    child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-2000); });
    child.stdin.on("error", () => {}); // It died first; "close" says why.
    child.stdin.end(JSON.stringify(input));
    child.on("error", reject);
    child.on("close", (code, signal) => {
      process.removeListener("exit", stop);
      if (code === 0) resolve();
      else reject(new Error(`${script} stopped (${signal ?? `exit ${code}`}) ${stderr.trim()}`.trim()));
    });
  }));
  last = run.catch(() => {});
  return run;
}
