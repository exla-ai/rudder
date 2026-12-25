// ⌥d diff panel, end to end on the REAL binary: a worker writes a file into
// its jj workspace, the panel opens beside the worker with that file parsed
// from `jj diff`, stays visible with the worker under ⌥h, and closes on Esc.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { assertPrerequisites, fakeBackends, launchRudder, removeScratch, scratchRepo, waitUntil } from "./helpers.mjs";

assertPrerequisites();

const ALT_D = "\x1bd";
const ALT_H = "\x1bh";

async function finishedWorker(t, prefix) {
  const repo = await scratchRepo(prefix);
  t.after(() => removeScratch(repo));
  const { completer } = await fakeBackends(repo);
  const session = await launchRudder(t, { repo, claudeBin: completer, cols: 160, rows: 40 });
  await session.waitForText("describe a task", { timeout: 20_000 });
  await session.type("write the done marker");
  await session.press("Enter");
  // The completer exits after writing DONE.txt; the row reaches review.
  await session.waitForText("review changes", { timeout: 30_000 });
  return { repo, session };
}

test("⌥d opens a diff panel with the worker's change set and Esc closes it", { timeout: 90_000 }, async (t) => {
  const { session } = await finishedWorker(t, "rudder-tui-diffpanel-");
  await session.press("Ctrl+W");
  await session.press("2");

  await session.write(ALT_D);
  await session.waitForText("╭ diff", { timeout: 10_000 });
  // The panel parses the real jj diff of the workspace: the completer's file,
  // its one added line, and the running totals in the title.
  await session.waitForText("DONE.txt", { timeout: 15_000 });
  const screen = await session.screen();
  assert.ok(screen.includes("+1 −0"), `stats for the one-line file:\n${screen}`);
  assert.ok(screen.includes("done marker"), `the added line itself:\n${screen}`);
  assert.ok(screen.includes("A DONE.txt"), `an added file is badged A:\n${screen}`);
  assert.ok(screen.includes("╭ claude"), `the worker pane stays beside it:\n${screen}`);

  // ⌥h hides only the agent list and task line. The diff and header stay
  // visible alongside the worker. Its title repeats the task
  // with the sidebar gone, so it reads "<task> · claude ..." there.
  await session.write(ALT_H);
  await session.waitFor(
    (s) =>
      s.includes("· claude") &&
      s.includes("╭ diff") && // The open diff remains visible.
      s.includes("\u2387") && // The header remains visible.
      !s.includes("describe a task"),
    { timeout: 10_000, label: "worker and diff with agents and task hidden" },
  );
  // ⌥h again: the split comes back with focus on the panel (Esc below needs it).
  await session.write(ALT_H);
  await session.waitForText("╭ diff", { timeout: 10_000 });
  await session.waitForText("╭ claude", { timeout: 10_000 });

  // Esc closes the panel and the worker pane widens again.
  await session.press("Escape");
  await session.waitFor((s) => !s.includes("╭ diff"), { timeout: 10_000, label: "the diff panel closing" });
  assert.ok((await session.screen()).includes("╭ claude"));
});

test("a finished Codex turn records its own rollout's tokens", { timeout: 90_000 }, async (t) => {
  const repo = await scratchRepo("rudder-tui-codex-tokens-");
  t.after(() => removeScratch(repo));
  const home = path.join(repo, "home");
  const rudderHome = path.join(repo, ".tui-home");
  await fs.mkdir(home);
  await fs.mkdir(rudderHome);
  await fs.writeFile(path.join(rudderHome, "config.json"), JSON.stringify({ version: 1, defaultBackend: "codex" }));
  // The worker's rollout opens with its own session_meta and its parent's, as
  // a subagent's does; the other rollout belongs to another folder.
  const codex = path.join(repo, "codex-fake");
  await fs.writeFile(codex, `#!/bin/sh
case " $* " in *" exec "*) exit 0 ;; esac
day="$HOME/.codex/sessions/2099/01/01"
mkdir -p "$day"
meta() { printf '{"timestamp":"2099-01-01T00:00:00.000Z","type":"session_meta","payload":{"id":"%s","timestamp":"2099-01-01T00:00:00.000Z","cwd":"%s"}}\\n' "$1" "$2"; }
total() { printf '{"timestamp":"2099-01-01T00:00:01.000Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":%s,"cached_input_tokens":0,"output_tokens":%s}}}}\\n' "$1" "$2"; }
{ meta own /somewhere/else; meta parent "$PWD"; total 1200 34; } > "$day/own.jsonl"
{ meta other /somewhere/else; total 9999 9999; } > "$day/other.jsonl"
echo "done marker" > DONE.txt
sleep 1
`, { mode: 0o755 });
  const session = await launchRudder(t, { repo, claudeBin: codex, home, cols: 160, rows: 40 });
  await session.waitForText("describe a task", { timeout: 20_000 });
  await session.type("write the done marker");
  await session.press("Enter");
  await session.waitForText("review changes", { timeout: 30_000 });

  const runs = path.join(repo, ".rudder", "runs");
  await waitUntil(async () => {
    const [id] = await fs.readdir(runs);
    const run = JSON.parse(await fs.readFile(path.join(runs, id, "run.json"), "utf8"));
    return run.tokens?.input === 1200 && run.tokens.output === 34;
  }, { label: "the turn's tokens in run.json" });
  await session.press("Ctrl+W");
  await session.press("2");
  await session.write(ALT_D);
  await session.waitForText("tokens in 1.2k · out 34", { timeout: 10_000 });

  // The next dashboard finishes the scan of one that stopped before it was in.
  await session.kill();
  await session.close();
  const [id] = await fs.readdir(runs);
  const record = path.join(runs, id, "run.json");
  const { tokens, ...stopped } = JSON.parse(await fs.readFile(record, "utf8"));
  assert.equal(stopped.tokensDue, undefined);
  await fs.writeFile(record, JSON.stringify({ ...stopped, tokensDue: true }));
  await launchRudder(t, { repo, claudeBin: codex, home, cols: 160, rows: 40 });
  await waitUntil(async () => {
    const run = JSON.parse(await fs.readFile(record, "utf8"));
    return run.tokens?.input === tokens.input && run.tokensDue === undefined;
  }, { label: "the owed tokens in run.json" });
});
