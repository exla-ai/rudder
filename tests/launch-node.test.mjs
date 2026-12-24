// `rudder __launch-node` against a real repo and the shipped jj: launches that
// run at the same time, and a workspace that starts on another agent's files.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { rudderJjPath } from "../dist/util.js";

const cli = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const run = promisify(execFile);

test("agents launched together all get clean workspaces, and a copy keeps the files it was made from", { skip: !rudderJjPath() }, async (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-launch-"));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo });
  const jj = (cwd, ...args) => execFileSync(rudderJjPath(), args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const launch = async (id, ...args) => {
    const { stdout } = await run(process.execPath, [cli, "__launch-node", "--repo", repo, "--task", id, "--node", id, ...args]);
    return JSON.parse(stdout).path;
  };
  git("init", "-q", "-b", "main");
  for (let i = 0; i < 300; i += 1) fs.writeFileSync(path.join(repo, `f${i}`), `${i}\n`);
  git("add", "-A");
  git("commit", "-qm", "init");

  const source = await launch("source");
  // Edits jj has not seen yet, in the checkout and in the agent being copied.
  fs.writeFileSync(path.join(repo, "f1"), "checkout edit\n");
  fs.writeFileSync(path.join(source, "f2"), "half done\n");
  // Without one writer at a time this left the checkout on a sibling operation
  // and one or two of twelve workspaces stale, every run.
  const [copy, ...plain] = await Promise.all([
    launch("copy", "--copy-of", source),
    ...Array.from({ length: 9 }, (_, i) => launch(`plain-${i}`)),
  ]);
  for (const workspace of plain) assert.match(jj(workspace, "status"), /no changes/);
  assert.match(jj(repo, "status"), /M f1/);

  fs.writeFileSync(path.join(source, "f2"), "later edit\n");
  assert.match(jj(source, "status"), /M f2/);
  assert.equal(fs.readFileSync(path.join(copy, "f2"), "utf8"), "half done\n");
  assert.match(jj(copy, "status"), /no changes/, "it is built on the copy, so the copied edits are not its own");
});
