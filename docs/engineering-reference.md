# Rudder engineering reference

Engineering and implementation reference for Rudder. This is the internal map of
how the project is built. End users should read `README.md` instead (install and
usage). Agents start with the concise [repository rules](../AGENTS.md) and read
the relevant sections of this reference when needed.

> Note: `RUDDER.md` in the repo root is generated at runtime by Rudder to
> coordinate live agents in a checkout. It is not authored documentation. Do not
> hand-edit it; it is rewritten on the next run and git-excluded.

---

## 1. What Rudder is

Rudder is a terminal app for running coding agents (Claude Code and Codex) in
parallel. Each task gets an isolated jj (Jujutsu) workspace, colocated with git,
and runs a real agent CLI inside a native terminal pane. Rudder owns the outer
workflow around those agents: a three-pane dashboard, pane focus, scrollback,
task summaries, live review, and merge back to the base branch. Rudder Cloud is
an optional hosted worker mode that keeps the same local control surface.

It ships as the npm package `@exla/rudder`, binary `rudder`
(`dist/index.js`).

Release rule for pushes: when pushing Rudder product changes to `origin/main`,
ship them as an npm versioned release unless the user explicitly asks for a
non-release push. Run the relevant tests, commit the change, run `npm version
patch`/`minor`/`major` as appropriate, then push `main` and the created tag.
After pushing, verify the GitHub release workflow and `npm view
@exla/rudder version` so the user knows which version contains the fix.

Two big pieces, one product:

- A **TypeScript orchestrator** (the `rudder` CLI): argument parsing, run
  lifecycle, jj workspaces (colocated with git), backend adapters, state
  persistence, auth, cloud.
- A **Rust native dashboard** (`rudder-native`): the interactive three-pane TUI
  that hosts the agent PTYs, drawn with ratatui over crossterm, with real
  pseudo-terminals via portable-pty.

A third piece, **Rudder Cloud** (`cloud/`), is a standalone control-plane server
plus a worker image, used only when a task is handed off to the cloud.

---

## 2. Repository layout

```
.
├── src/                  TypeScript orchestrator (compiled to dist/)
├── native/               Rust native dashboard crate (rudder-native)
│   ├── src/main.rs        the App state machine + domain types + entry/run loop
│   ├── src/render.rs      ratatui rendering: panes, prompts, layout, styles
│   ├── src/selection.rs   mouse->coordinate mapping, selection, clipboard, cells
│   ├── src/detect.rs      worker-output heuristics for permission/prompt UX (not completion)
│   ├── src/signals.rs     official completion signals (Claude Stop hook / Codex notify / opencode plugin) — PRIMARY
│   ├── src/handoff.rs     conversation handoff: discovery, transcript titles, queued requests
│   ├── src/models.rs      model/effort tables, model picker, suggestion ranking
│   ├── src/launch.rs      agent launch/resume command building, review-all runs
│   ├── src/tasks.rs       prompt construction, task summaries, rudder-plan parsing
│   ├── src/task_routing.rs automatic task intent routing + optional TS classifier bridge
│   ├── src/gitio.rs       git/jj-workspace/run-record persistence + fs helpers
│   ├── src/cloudio.rs     cloud command plumbing + Codex session-log scanning
│   ├── src/usage.rs       token-usage accounting, pricing, date helpers
│   ├── src/lifecycle.rs   integration evidence + final repository-check discovery
│   ├── src/publish.rs     GitHub publishing: detection, gh/jj argv, DAG -> stacks
│   ├── src/config.rs      ~/.rudder config + model defaults + update notices
│   ├── src/textedit.rs    input editing (drafts, history, cursor/word ops)
│   ├── src/keys.rs        key/mouse event -> terminal byte encoding
│   ├── src/plan_stream.rs streaming planner JSONL -> live transcript + plan capture
│   ├── src/theme.rs       color palette (paper/ink/accent + status colors)
│   ├── src/app_tests.rs   #[cfg(test)] dashboard tests
│   └── src/pty_terminal.rs PTY wrapper + terminal emulation/scrollback (in lib.rs)
├── cloud/                Rudder Cloud control plane (Node http server) + worker image
│   ├── src/server.ts      auth, CLI login, sail (workers), workspace (snapshots)
│   └── worker/            the cloud worker container (entrypoint + supervisor)
├── site/                 Marketing site (static, deployed to rudder.exla.ai on Vercel)
├── tests/                Node integration tests (*.test.mjs against dist/)
├── dist/                 Build output (JS + copied native binary). Not tracked; built on publish.
├── assets/               Static assets bundled into the npm package
├── package.json          npm metadata; build/test scripts
├── Cargo.toml            workspace manifest for the native crate
├── setup.sh              one-shot installer helper
├── README.md             customer-facing install + usage
└── AGENTS.md             this file
```

`dist/` is build output and is NOT tracked in git (it was removed from the repo
in PR #15). The npm `files` allowlist still ships `dist/`, `assets/`, `README.md`,
`package.json`, and `prepack` runs the full build, so `npm publish` always packs
a fresh `dist/` (including `dist/native/rudder-native`). Rebuild before
publishing; there is nothing to commit under `dist/`.

---

## 3. Architecture overview

```
 user
  │  rudder <task> / rudder (no args)
  ▼
 src/index.ts ──> src/main.ts (arg parse + command dispatch)
  │                     │
  │  no args + TTY      │ subcommands (run, doctor, login, cloud, ...)
  ▼                     ▼
 native dashboard   native Rust app (rudder-native)
 (rudder-native)         │  creates jj workspace (jj.ts), writes run.json (state.ts)
  │  hosts PTYs          │  spawns a detached `rudder __worker --repo --run <id>`
  │  reads run.json      ▼
  │  directly        __worker -> backend adapter (backends.ts)
  │                      │  claude / codex / acpx, streamed as events
  ▼                      ▼
 panes: Agents | Worker | Task     .rudder/runs/<id>/{run.json,events.ndjson,output.txt}
```

Key idea: the TypeScript side is the orchestrator and source of truth on disk
(`run.json`). The native dashboard renders that state, hosts the real agent
terminals, and triggers TS operations (start/merge/sync/cleanup) by shelling back
into `rudder`. They communicate through the filesystem (`.rudder/runs/`) and
process spawns, not a socket.

---

## 4. The TypeScript orchestrator

### Entry: `src/index.ts`
- Shebang `#!/usr/bin/env node`. Dynamically imports `main.js` so the cwd-recovery
  guard runs first.
- `recoverCwdIfNeeded()`: if `process.cwd()` throws (deleted/unreadable dir, common
  after a workspace is removed), it walks `$PWD` ancestors, then `~`, `/tmp`, `/`,
  and `chdir`s to the first readable one. Surfaces a notice.
- Top-level try/catch turns any thrown error into `rudder: <message>` + `exit(1)`,
  with `MissingToolError` printed as-is (it carries an install hint).

### Dispatch: `src/main.ts`
- `parseArgs(argv)` builds `{ command, args[], flags{} }`. Flags include
  `--version/-v`, `--help/-h`, `--json`, `--quiet/-q`, `--detach/-d`, `--watch`,
  `--follow/-f`, `--workspace` (alias `--worktree`), `--queue`, `--allow-dirty`, `--force`,
  `--non-interactive`, `--cwd`, `--repo`, `--run`, `--backend`, and `--model`.
- `main()` flow:
  - Before user-facing command dispatch, `autoUpdateAndRerunIfNeeded` checks npm
    and runs `npm install -g @exla/rudder@<latest>` when this global install
    is stale, then re-runs the original command with `RUDDER_SKIP_AUTO_UPDATE=1`.
    Internal `__*` commands, `rudder done` worker callbacks, local source checkouts,
    CI, npx temp installs, and `RUDDER_DISABLE_AUTO_UPDATE`/
    `RUDDER_DISABLE_UPDATE_CHECK` skip this.
  - `--version`/`version`: print version (after auto-update if applicable).
  - `--cwd <dir>`: chdir.
  - No command + args present: treat the args as a task and `startRun`.
  - No command + TTY: `openDashboard` (the native dashboard). This is the default
    `rudder` experience.
  - No command + not TTY: `printHelp`.

Public commands (the `switch (parsed.command)`):

| Command | Purpose |
|---|---|
| `run <task>` | Start a run (workspace-isolated by default policy) |
| `claude` / `codex` / `acpx [args]` | Start a run pinned to a backend |
| `dashboard` | Open the native dashboard (default when no args + TTY) |
| `restart` | Reset the local Rudder session, then open the dashboard |
| `mouse-test` | Native mouse diagnostics |
| `onboard` / `doctor` | Setup wizard / environment check (`src/auth.ts`) |
| `login` | Browser auth for Rudder Cloud |
| `cloud` / `sail` | Cloud worker control (`src/cloud.ts`) |
| `watch` / `logs` / `status` / `runs` | Inspect runs |
| `stop` / `delete` / `merge` / `sync` / `cleanup` | Manage runs |

Internal commands (prefixed `__`, spawned by Rudder itself, not for users):
`__worker` (the per-run worker process), `__agents`, `__task`, `__worker-idle`
(tmux pane drivers).

### The native dashboard launcher
`openDashboard` resolves the native binary via
`src/native-binary.ts::resolveNativeBinaryPath()` which checks, in order:
`dist/native/rudder-native`, `target/release/rudder-native`,
`native/target/release/rudder-native`. There is no tmux or Ink fallback; if the
native binary is unavailable, Rudder reports that directly.

---

## 5. Run lifecycle (the core)

Implemented in `src/run-manager.ts`.

1. **Start** (`startRun`):
   - Resolve repo root (`git.ts::findRepoRoot`, git `rev-parse --show-toplevel`,
     falling back to `path.resolve(cwd)`).
   - Load config, pick backend + model + effort.
   - `ensureJj()` + `ensureColocated(repoRoot)` (`jj.ts`): jj is hard-required and
     auto-colocated (`jj git init --colocate`) so the repo still externally looks
     like git. Only beside an EXISTING git repo whose root is the folder:
     `colocateRefusal` refuses a non-git folder (Rudder never creates a repo; the
     dashboard's main agent just edits the files), the home folder, and a folder
     holding two or more repos (a stray `~/code/.git` once made all of ~/code one
     repo). `rudder undo` in a folder with no jj says there is nothing to undo.
   - Decide jj workspace vs current checkout. Policy: a second concurrent run on
     the same checkout forces a workspace (`activeRunsForCheckout`). `--workspace`
     forces one explicitly.
   - `baseCommit = currentJjChangeId(repoRoot)`. `targetBranch =
     currentJjChangeId(repoRoot)` (else `currentBranch`).
   - `createRunWorkspace` -> `jj.ts::createRunJjWorkspace`: `jj workspace add` at
     `<repo>/.rudder-workspaces/<repo>-<hash>/<run id>` with name `rudder-<run id>`.
     The run records `workspace.workspaceName` and `workspace.jjChangeId`.
   - **Run ids are a few task words plus a 5-character key**:
     `launch-video-k3f9q` (`new_run_id` in gitio.rs, `newRunId` in util.ts;
     at most 4 words / 32 chars from the redacted task summary, filler words
     dropped). The same id is the jj workspace, its folder and, with the
     `rudder/` prefix, the PR branch; the worker title shows just the key
     (`run_short_key`). They used to be `<nanos>-<whole slug>-<dashboard pid>`,
     shown whole in the title. Old ids stay opaque strings and keep their old
     derived names (`is_readable_run_id` / `isReadableRunId` decide), because
     a record without a stored workspace name re-derives it from the id, and
     a plan node id like `n0` keeps `rudder-n0-<hash6>`. Nothing sorts by id:
     rows sort by `created_at`.
   - `createRunRecord` (`state.ts`) writes `.rudder/runs/<id>/run.json`.
   - `writeAgentContext` regenerates `RUDDER.md` and excludes it via
     `.git/info/exclude`.
   - Spawn a **detached** worker: `rudder __worker --repo <root> --run <id>`,
     `unref()`ed so the parent can exit. The run goes `created -> running`.

2. **Worker** (`__worker` in `run-manager.ts`):
   - Loads the run, builds a spec (`brain.ts::createSpec` ->
     `renderContract`), and drives the backend through `backends.ts`.
   - Streams `RudderEvent`s, appended to `.rudder/runs/<id>/events.ndjson`;
     `backend.output`/`backend.error` text is also appended to `output.txt`.
   - On each status/session change it calls `saveRunRecord`.
   - Optional auto-steer loop (`AUTO_STEER_DELAY_MS`, bounded by
     `run.autoSteer.max`) nudges an idle agent to continue.

3. **Backends** (`src/backends.ts`, `getBackend(id)` returns a `BackendAdapter`):
   - **claude**: spawns `claude`. New session: `--session-id <uuid>`. Resume:
     `--resume <id> --fork-session`. Effort goes as chosen (`--effort`).
   - **codex**: spawns the `codex` on PATH with Rudder's `-c` overrides
     (`src/codex-config.ts`), so Rudder controls config without touching the
     user's global Codex setup. Without `codex` on PATH the run fails with the
     install command (`npm install -g @openai/codex`).
   - **acpx**: ensures a Codex session via `acpx codex sessions ensure --name`,
     then runs `acpx codex ...`.
   - All three funnel through `spawnAndStream(...)` which pipes child stdout/stderr
     into `RudderEvent`s and resolves with the exit code.
   - `backendEnv(provider)` injects the right `ANTHROPIC_*` / `OPENAI_*` env from
     the resolved auth profile.

4. **Verify** (`brain.ts::verifyRun`): produces a `VerificationResult`
   (`satisfied`, `missing`, `notes`, `shouldContinue`) written to `verifier.json`.

5. **Merge / sync** (every run is jj):
   - `mergeJjRunIntoCurrentWorkspace(run, allowDirty)` (`jj.ts`):
     captures `currentOpId` first (records it on `MergeState.operationId`), then
     integrates the run's commit into the target BOOKMARK, never into the
     checkout's working-copy commit `@` (merging into an empty `@` put an empty,
     message-less commit on main with every merge). A run based on the current
     bookmark fast-forwards it; otherwise `jj new <bookmark> <run> --no-edit`
     makes a merge whose first parent is the bookmark. jj records any conflict in
     that merge; the merge then becomes the checkout's `@` for the resolver
     (refused when `@` holds the user's own edits; `--abort-on-conflict` restores
     the pre-merge op). Landing moves the bookmark, puts the checkout on top
     (`jj new` when the checkout was the resolved merge, else `jj rebase -b @`,
     so the user's edits stay uncommitted; a conflict there restores the op and
     fails), requires `exportToGit` to succeed, and attaches Git HEAD to the
     bookmark when it names the same commit, so `git status` reads "On branch
     main" and clean. It records the change that landed, the exported Git commit
     and whether `origin/<bookmark>` contains it. A resolver finalizes that
     existing merge instead of creating another merge on top.
   - `syncRunWorkspace(run, baseBranch)` (`jj.ts`): `jj rebase -s <node> -o <trunk>`
     (jj records conflicts in place, never blocks; no rebase-in-progress dance).
   - `removeRunWorkspace(run)` (`jj.ts`): `jj workspace forget <name>` + rm dir.
   - **Global undo:** `currentOpId`/`undoToOp`/`undoLast` back `rudder undo [opId]`;
     `.rudder/undo-stack.json` records `UndoEntry`s. `jj op restore` is global - it
     rewinds all workspaces and refs at once.

---

## 6. Data model and on-disk state

### Types: `src/types.ts`
The important shapes:
- `RunRecord`: the full per-run document. Status union is
  `created | running | steering | verifying | completed | failed | cancelled |
  paused | orphaned | migrated | merge-conflict | merged`. Native also persists a
  `lifecyclePhase` (`working`, `verifying`, `integrating`, `resolving`,
  `merged-locally`, `pushed`, `deployed`, `delivery proof needed`, `orphaned`, or
  `cloud-owned`). Holds
  `workspace{enabled,path,workspaceName?,jjChangeId?}`,
  `process{pid,...}`, `turns[]`, `autoSteer`,
  `session{nativeSessionId,...}`, `terminal{kind:"tmux",...}`, `verification`,
  `merge` (with `operationId`/`mergeChangeId`), `sync`,
  `resolverFor?`/`resolverRunId?`, `taskSummary`/`taskSummaryLlm`, and optional
  `delivery` evidence (`kind`, status, target/url/appPath, provider, revision,
  deployment id/version, verification time, and smoke checks). Process completion,
  local integration, push, and verified delivery are deliberately separate facts.
- `RudderConfig`: `defaultBackend`, `lastUsedBackend`,
  `runPolicy`, `backends{claude,codex,acpx}` (each `BackendConfig` with
  `model`/`effort`/`reasoningEffort`/`profileId`).
- `AuthProfileStore`: provider credentials (`api_key` / `oauth` / `token`),
  plus `order`, `lastGood`, `usageStats` (cooldown/disable tracking).
- `RudderEvent`: the event-stream union appended to `events.ndjson`.
- `SpecContract` / `VerificationResult` / `RunRequest` / `BackendAdapter`.
- `CloudAuthState` / `CloudSail` for cloud.
- `UndoEntry = {opId,label,ts,runIds[]}`: entries on `.rudder/undo-stack.json`
  backing `rudder undo`.

### File layout
Global (`~/.rudder/`, overridable via `RUDDER_HOME`):
- `config.json` (`RudderConfig`, written `0o600`)
- `auth-profiles.json` (`AuthProfileStore`, `0o600`)
- `cloud.json` (`CloudAuthState`)

Per repo (`<repo>/.rudder/`):
- `runs/<id>/run.json` (`RunRecord`)
- `runs/<id>/events.ndjson` (append-only event log)
- `runs/<id>/output.txt` (raw backend stdout/stderr)
- `runs/<id>/spec.json`, `runs/<id>/verifier.json`
- `undo-stack.json` (`UndoEntry[]`, atomic via `updateJson`)

New jj workspaces live at
`<repo>/.rudder-workspaces/<repoSlug>-<repoHash>/<run id>` (older runs:
`<taskSlug>-<runHash>`). The runtime exclusion prevents the parent checkout
from snapshotting them. Legacy sibling groups and `.rudder-worktrees` paths
remain recognized; use saved paths rather than relocating existing runs.
`RUDDER.md` is generated at the repo root and inside
each active workspace, and excluded via each checkout's `.git/info/exclude`.

### Persistence helpers: `src/util.ts`
- `writeJson(path, value, {mode})`: atomic write (temp file + `rename`) under a
  **per-path async lock** (`withPathLock`). The temp name includes
  `process.pid + Date.now() + randomUUID()` so concurrent writers to the same
  file never collide on the temp path.
- `updateJson(path, transform)`: read-modify-write under the same lock; used by
  `saveRunRecord` so a foreground status write cannot clobber the background LLM
  title (`taskSummaryLlm`).
- `readJson<T>`: returns `null` on any read/parse failure.
- `commandExists`, `runCommand`/`runCommandSync` (with a sane default PATH for GUI
  launches), `MissingToolError` (carries `TOOL_INSTALL_HINTS`), `shortenHome`,
  `slugPrefix`, `shortHash`.

### State module: `src/state.ts`
Path helpers (`runRecordPath`, `eventsPath`, ...), `loadConfig`/`saveConfig`
(with `defaultConfig`/`normalizeConfig`), `createRunRecord`, `saveRunRecord`,
`loadRunRecord`/`listRuns`, and the **background LLM summarizer**
(`maybeBackgroundLlmSummarize`): fire-and-forget, gated by an in-flight Set and
the `taskSummaryLlm` flag, upgrades the naive task summary to an LLM-generated
title and persists it via the atomic path above. A headless run's `__worker`
starts it once per launch, and opening the dashboard backfills a capped number
of runs. Loading a record never does.

---

## 7. Native dashboard (`native/src/main.rs`, `native/src/pty_terminal.rs`)

Stack: `ratatui` (rendering) over `crossterm` (input + raw mode + mouse), with
`portable-pty` for real pseudo-terminals. One `App` struct holds all state;
a render loop draws three panes and an input loop dispatches key/mouse events.

The crate is split into focused modules (see the layout in section 2).
`main.rs` keeps the domain types (the enums + structs like `AgentRun`) and the
whole `App` struct + `impl App`, plus the `main`/`run` entry. Free functions live
in topic modules (`render`, `selection`, `detect`, `models`, `launch`, `tasks`,
`gitio`, `cloudio`, `usage`, `config`, `textedit`, `keys`). Module convention:
every module is a child of the binary crate and pulls shared scope with
`use super::*`; the crate root re-exports each module (`mod x; use crate::x::*;`)
so call sites stay unchanged and modules can use each other. Because the modules
are descendants of the crate root, they read crate-root-private items (the `App`
struct's fields and methods, the domain types' fields) for free; only items moved
*out* of the root are marked `pub(crate)`. Keeping the entire `impl App` in
`main.rs` is deliberate: it avoids having to widen the visibility of `App`'s many
private methods. Splitting `App` itself out later would require that visibility
churn, so it was left whole.

### The run loop and the single-thread mutation model
`run()` (in `main.rs`) is the whole engine: one thread, one owned `App`. Each
iteration it (1) calls `poll_agents()` (the heartbeat), (2) redraws if `dirty`, then
(3) blocks for a terminal-input or PTY-output channel signal, with `TICK_RATE` = 33 ms
as a timer backstop. PTY reader threads wake the loop immediately when child output
arrives, so planner streaming does not require a faster polling cadence. Animation-only
spinner redraws are capped at 100 ms. Up to `MAX_EVENTS_PER_FRAME` = 64 queued events
drain per frame.

**Single-writer invariant.** `App` is mutated ONLY from this loop, via `&mut self`
methods, so mutation is serialized: no locks, no races. There is no separate
"scheduler object" to poke; `run_scheduler`/`next_node_to_launch` are stateless logic
that *reads* `App` state, so changing scheduling behavior means changing the state
they read (e.g. `stop_agent_at` sets a node `Stopped`, which the next tick observes).
Exactly three things trigger a mutation: (a) your keystrokes (`handle_key`/
`handle_mouse`), (b) the heartbeat (`poll_agents` → on its tick cadence:
`run_scheduler`, `maybe_ingest_worker_followups`, `integrate_ready_plan_nodes`,
`finalize_merge_resolvers`, `maybe_handle_drift`), and (c) background results drained
from mpsc channels. Work that must not block the UI (the haiku task-summary and
completion-note summarizers, cloud status) runs on background threads that COMPUTE and
SEND a message; the loop drains the channel and applies the write. Threads never touch
`App`. The LLM agents are likewise pure data producers (plan blocks, `rudder done`
notes); they feed data that the loop ingests, they do not mutate `App`.

**PTY input never waits.** The master is nonblocking. `write_input` writes what the PTY
takes and queues the rest in order for a short-lived thread (`PtyInput`), so a program that
is not reading, or that waits for its own output to be read, cannot stop the loop. Whatever is timed from an input counts from
`TerminalPane::input_state` saying `Taken`: a message's Enter follows its text by
`ENTER_SUBMIT_DELAY` from then, later messages and keys stay in the inbox until then, and
the app is not told "delivered" before. Send text plus Enter through `type_and_submit`.

**PTY drain throttling.** `poll_agents` fully drains the FOCUSED agent's PTY every
frame, throttles unfocused agents to once per `UNFOCUSED_DRAIN_INTERVAL` = 500 ms (so
vt100 parse cost scales with focus, not agent count), and always drains a streaming
planner every tick. "Fully" matters when the selection moves: an unselected busy
agent has up to a full queue (256 KB) waiting, and the focused pane drains batches
until its queue is empty (`FOCUSED_DRAIN_BUDGET` = 12 ms) instead of one 64 KB batch
per frame, which replayed the backlog over several frames. Ready input is handled at
the top of the loop, before the waker reset and `poll_agents`, so a selection key's
new pane is drained before it is drawn and a PtyOutput nudge is never swallowed after
the poll (that left mid-poll output a 33 ms tick late). Completion of an interactive agent is declared once it has looked
idle for `READY_GRACE` = 3200 ms (or on clean process exit), which is robust against a
TUI that repaints while idle.

**Perf diagnostics.** The native TUI writes NDJSON timing logs only when
`RUDDER_NATIVE_PERF=1`; normal runs do no perf-log I/O. This logs scroll routing,
queued event drain counts, `poll_agents`,
PTY drain/parse, worker/review line rendering, `terminal.draw`, and frame totals. Logs
rotate at 10MB, keep three rotated files, and startup deletes perf logs older than three
days.

### Panes and focus
`FocusPane = Agents | Worker | Task`.

**Zoom and narrow screens.** Claude Code and Codex reprint their conversation at
the new width on a resize, so the agent panes rewrap themselves; the clipping
people saw when zooming in (Cmd+) was Rudder's own sidebar. Sidebar rows are
built as `Line`s and `wrap_sidebar_line` splits any row wider than the pane
onto indented continuation rows (the click-map spans are shifted to match, so
every list row is still one screen row). The 17-row key list collapses to one
line when the pane cannot fit it and the agents. Below `NARROW_LAYOUT_WIDTH`
(90 columns) one pane takes the width beside the task bar: the worker, or the
agent list while it has focus.

**Hide panels (⌥h).** ⌥h (or `˙` outside the task composer) hides or
shows the agent list on the left and the task composer at the bottom. The
worker stays visible and expands into their space. The header, footer and an
open diff panel stay visible. Toggling back restores focus and the task draft.
Moving focus to a hidden agent list or task composer shows the panels again;
the diff remains usable with the panels hidden. The switch is instant, and
`fit_pane` resizes the PTY only when its dimensions change.

**Subagents under an agent's row (`native/src/subagents.rs`).** A card whose
agent spawned subagents gets a small fold glyph (`├┄` closed, `┬─` open),
without counts or instruction text.
Tab in the agent list opens it into a tree (`├─` / `└─` rows: status glyph,
description, status word when the pane is wide enough, elapsed time) and Tab
closes it; open trees are kept per run id in `subagent_trees_open`. j/k and
the arrows walk the tree rows (`subagent_cursor`) before moving on, and up
from the next row lands on the tree's last row. The worker pane stays on the
parent; the cursor's subagent shows its description, kind, status, time and
last message under its row. Tab on a subagent row closes the tree back onto
the parent; m/d/x/r/b/u there do nothing. Tab on a merged/earlier (or long
done) drawer header opens or closes it, like Enter and Esc. In the worker
pane Tab still goes to the agent. Finished subagents stay, dimmed, until the
parent's next human prompt, at most 8. Detection is the backends' own hooks,
installed with the lifecycle signals (signals.rs): Claude `SubagentStart`,
`SubagentStop`, `PostToolUse` matched to `Agent|Task` (gives the description)
and `UserPromptSubmit` (a `<task-notification>` carries a background
subagent's final status; anything else is the human's turn); Codex
`SubagentStart` / `SubagentStop`, named from the head of the subagent's
rollout (`agent_path`), with no failed state. Each hook drops its payload as a
file in `<rudder_home>/signals/<run_id>.subagents/`; a background scan every
500ms reads and deletes them and the loop applies typed events. Subagents are
view state only: never runs, never persisted, never counted for `/sync`,
scheduling or capacity.

**Context graphs (`native/src/context_panel.rs`).** The selected agent's
context lives at the bottom of the sidebar, never on its card. Charts use
at most a third of its height: three rows for usage and cache counts, five
with a small request-growth trace and timing summary, or seven with base
and timing detail. The meter uses thin lines; tiny shares round naturally
instead of being inflated to a whole cell.
Waiting and unsupported backends take only two rows. `context_panel::carve` takes the rows off `layout.agents` right after
`split_layout`, so `agents_area` and the row maps cover only the list and a
click or wheel on the panel hits nothing. It shows only beside the worker (the
agents gutter exists), at least 24 columns wide and while the list keeps
10 rows; otherwise nothing shows. Rows: window fill (cached, cache write, fresh, free; the scale is the
reported capacity, a Claude `[1m]` model's 1M, else the last observed auto
compaction, else the used tokens alone), a small dot trace of context per
request, and plain text base/conversation and timing counts. The base is the
first request since the conversation started or last compacted, so it also
holds the opening prompt: an estimate. The compaction marker is only ever an
observed Claude `compact_boundary` with trigger `auto`. All of it comes from
`ContextUsage` (`base`, `auto_compact_at`, `history`), filled by timeline.rs
off the App loop; `history` (last 60 requests) is memory only and never written
to timeline.jsonl. Cloud and opencode agents get a two-row note instead.
- **Agents**: the run list, in the app's words (5.0). Pinned and `main` rows
  first, then the status sections (`status_bucket`): `needs you`
  (`agent_needs_you`, the native twin of cloud/src/agent-status.ts
  `agentNeeds`: a prompt or failed turn, a failure, a conflict, merged work
  that left main, or finished workspace work awaiting review; never folds),
  `one-off`, `todo`, `working`, `done` (finished and not waiting on you: a plan
  node merging on its own or an open PR; folds past 5),
  `cloud`, then the `merged` and `earlier` (stopped, paused, orphaned) drawers.
  Card status words follow the app too ("ready for review", "turn failed",
  "interrupted", "merge conflict", "not in main"); the header counts working
  and need you. Select with `j/k` or arrows; `Enter` focuses/starts; `m` review
  then merge, `d` delete, `r` rename, `v` review, `x` stop (a running plan
  worker; keeps its workspace), `g` toggle nested DAG view, `P` the selected
  agent's model and effort (below). (The `u` sync key was removed along with
  the old workspace `/sync`; jj keeps workspaces current.)
- **Model and effort per agent (`agent_model.rs`)**: `P` opens the task pane's
  `/model` picker at the agent's backend with its model marked current and the
  border reading `model for <agent>`; a pick goes through
  `deliver_model_request`, the app's steer kind `model` (relaunch on the same
  conversation at its prompt, refused mid-turn). `model_for` is view state and
  is dropped as soon as the draft stops being a `/model` line. `/model` typed
  on its own (and the app's project model picker, which sends it) sets only the
  model new agents start on (`set_model_defaults`): existing agents, paused main
  chats included, keep their backend, model and session.
- **Speed and context left (`agent_stats.rs`)**: the worker border's right side
  shows the selected agent's `42 tok/s · 63% left`, the numbers the app shows
  in a chat header: output tokens per second over the last 5 finished
  responses (request out to last block, the app's `speedOf`), and context
  against the window the backend compacts at (Claude: the model's models.dev
  window, 1M for `[1m]`, or Claude Code's `autoCompactWindow` when smaller;
  Codex: `model_context_window`). Amber past 70% used, red past 90%. Both are
  folded by timeline.rs in the timeline job the diff panel already runs every
  10 s for the selected agent, off the App loop; the models.dev cache (MBs) is
  parsed again only when it changes.
- **Palette (theme.rs)**: the app's tokens (blue accent, teal working, amber
  needs you, green done, red failed, warm greys). Dark is the app's dark set;
  light keeps the hues, deepened to 4.5:1 on a white terminal.
- **Worker**: the real PTY of the focused agent (claude/codex). Keystrokes are
  forwarded to the child so its prompts, slash commands, selection, and `Tab`
  behave natively. Trackpad scroll moves scrollback like a terminal; alternate
  screen apps are handled in `pty_terminal.rs`.
- **Task**: an input line that starts the next agent. Supports history (`Up`/
  `Down`), readline-style editing (Ctrl+A/E/U/K/W/D/H, Alt/Ctrl+Backspace word
  delete, Alt+Left/Right word nav), and slash-command completion. Fresh plain input
  selects discussion, one isolated worker, or an approval-gated DAG through
  `task_routing.rs`. Discussion/plan-only intent opens a guarded Main session;
  `/main` explicitly selects the shared checkout. `/plan` is an unadvertised
  compatibility entry; `/gam` and `/nudge` no longer launch their old workflows.
  (`/run` and `/ask` were already removed; `OneOff` rows from older
  sessions still load.) `$ <command>` opens a shell pane instead of a task
  (`start_shell_pane`): an interactive `$SHELL -l` in the checkout with the
  command typed in, a `plain_process` row like Rudder's own CLI panes, checked
  before shared-context capture so `$ export X_TOKEN=..` is not filed there.

**Graceful shutdown truth.** A dashboard-owned live PTY becomes `Paused` before it is
dropped, and native persistence removes the `process` object whenever no PTY is owned.
Never persist `Running` after intentionally killing the terminal. `Enter` on a paused
row resumes it, using the saved backend session when available; an uncontrolled record
that merely claims `Running` after a crash is reconciled as orphaned instead.

**Cross-referencing the panes (v2.4.0).** Plan node ids (`n0`, `n1`, …) are the
join key everywhere: the orchestrator DAG row shows `n2 <title>`, the matching
worker's agents-pane status line shows `run n2`, and the worker pane title shows
`worker · n2 · <task summary>`. A completed turn reads `Finished`. Manual
workspaces with confirmed changes read `Review changes`, then `Ready to merge`
after review. Only `Merged` unblocks dependent nodes.

**Mouse hit-testing (v2.4.0).** Clicks resolve through `app.agent_row_map`, a
row→agent-index map recorded from the ACTUALLY rendered frame (a thread-local
span recorder in `render_agents`, harvested per frame). This replaced a
hardcoded "agents start at row 12" offset that silently broke whenever the
header grew. The map is cleared on every `agents` Vec insert/remove so a
same-tick click can never resolve to a shifted neighbor.

**Notices and prompts (v2.6.0).** The transient notice line is severity-styled
by content (`notice_style` in render.rs: errors red, pending confirmations
amber, routine status muted), and `Esc` dismisses it from any pane without
consuming Esc's pane action. Merge/conflict/cloud confirmations are modals with
accent-colored key hints; the merge modal carries the auto-commit caution
itself (no parallel notice), the conflict modal caps its file list at 8 with an
overflow line, and the delete confirm names the agent.

**Clickable links.** `vt100` drops OSC 8, so `TerminalPane` lifts the edges out
of the byte stream (the same scanner as OSC 777/9 notifications), reads the cursor at
each edge, and records the linked TEXT with its url (`TerminalHyperlink`): cells move
on scroll and Ink repaints, the text does not. A plain click (no drag) in a worker
pane opens the agent-marked link under it, else a bare `http(s)://`/`file://` url in
the row (`hyperlink_at`), via `open`/`xdg-open`; only http, https, file and mailto
are ever handed to the OS. Child PTYs get `FORCE_HYPERLINK=1` so Claude Code emits
links whatever the outer terminal is (Codex emits OSC 8 on its own). Among recorded
links the longest text under the click wins, then the newest: Codex redraws a link
while its url streams in, so cut-short pieces are on record too. A Cloud machine
(`RUDDER_CLOUD_WORKER`/`RUDDER_CLOUD_RUNTIME`) has no browser, so there the dashboard
writes `ESC ] 7770 ; open ; <url> BEL` instead and `rudder cloud` on the laptop
opens it (`src/link-open.ts`): http(s) and mailto only, and only right after that
terminal sent a left click, once per click, because the relay replays recent output
to every attach.

**God's view (⌥g).** `⌥g` (Option+g's `©` too, and `g` under `^W` / nav mode; bare
`g` in the agents list is still nest view) replaces the whole screen with every
live agent's terminal tiled as a grid (`render_gods_view`, `gods_view_grid`: near-
square tiles, at least 28x7, paged when they do not fit). Each tile is the bottom of
that pane's styled cells (`styled_tail_window_snapshot`, ending at the last
non-blank or cursor row) cropped to the tile, NEVER a resize of the PTY: resizing
repaints the agent and drops scrollback. Titles carry id, task summary,
backend/model and working / needs you / done / paused in the agents-list colors.
Tiles 1-9 are numbered. ⌥Tab / ⌥Shift+Tab (bare Tab too) cycle the highlight with
wraparound, ⌥1..⌥9 (bare digits and the Option+digit characters ¡ ™ £ ... too) jump
to that tile, arrows or h/j/k/l move it, and Enter or a click focuses that agent in the
worker pane, and Esc or ⌥g closes it. While open it owns the keyboard and mouse
(Ctrl+C still quits). All its state is in `view_state!`.

### Keybindings (the input model in `handle_key`)
Order of handling matters; the early returns gate everything else.
- **Ctrl+C / q**: quit, guarded by `confirm_or_quit` when agents are still
  running (first press asks; a second `q`/Ctrl+C confirms). Every pane's
  `q` routes through the same guard — `q` used to quit instantly.
- **Ctrl+W (leader)**: arms a one-shot leader. The *next* key runs a dashboard
  command and disarms: `1/2/3` focus panes, `v` review, `m` merge, `R` review-all,
  `M` merge-all, `r` rename, `j/k` move, `d` delete, `q` quit, `Esc`
  cancels. See `handle_leader_key`. This is the reliable cross-terminal way to
  drive the dashboard from inside the worker pane. Tradeoff: Ctrl+W no longer
  reaches the worker PTY as readline "delete word".
- **Ctrl+G (nav mode)**: a *sticky* mode (toggle on/off) with the same command
  set; `Esc` exits. Predates the leader; both are kept.
- **Option/Alt + 1/2/3 and v**: jump panes / toggle review directly. Many macOS
  terminals (Terminal.app, default iTerm2) do not send an Alt modifier for
  Option+key, so the dashboard *also* accepts the typographic characters Option
  produces on a US layout: Option+1=`¡` (U+00A1), Option+2=`™` (U+2122),
  Option+3=`£` (U+00A3), Option+v=`√` (U+221A).
- Otherwise the key is dispatched to the focused pane's handler.

### `rudder attach`: other terminals mirroring a pane (`native/src/attach.rs`)
tmux's shape without giving up the single-writer `App`. The dashboard binds a unix
socket on its first heartbeat (`service_attach_clients`); every other terminal is a
thin client (`rudder-native attach`, reached by `rudder attach` or by bare `rudder`
when `attachSocketLive()` finds a dashboard already serving the checkout). Threads
never touch `App`: connections feed `AttachEvent`s over an mpsc and the main loop
applies them. The dashboard renders the pane for the client exactly as it renders
its own worker pane (`styled_line_window_snapshot`), so the scrollback view and
⌥v/⌥b are the same code (`nav_claude_messages` is keyed by run id for this
reason), and streams changed rows as ANSI text; keys come back as PTY bytes via
`terminal_bytes_for_key`, the same encoding the worker pane uses. Rules worth
keeping:
- **The socket lives at `<rudder home>/attach/<hash>.sock`** and
  `<repo>/.rudder/attach.sock` is a SYMLINK to it: `sun_path` is ~104 bytes and a
  checkout path is not (the first test run failed on exactly this). Clients
  `read_link` before connecting; the TS probe uses `realpath`, which also fails on
  the dangling link a crashed dashboard leaves behind.
- **An attached terminal owns the pane size.** The three resize sites in render.rs
  skip a run that `run_is_attached`, because `TerminalPane::resize` drops the
  region scrollback, and bouncing the size between the dashboard's selection and
  the attached tab would wipe the history ⌥v walks every time the selection moved.
- **Attached panes drain every tick** like the focused one (the 500ms unfocused
  throttle is bypassed for them).
- **The single-pane client selects and copies itself.** It captures the mouse for
  the wheel, which takes selection away from the terminal, so it mirrors the rows
  it drew (`AttachScreen`), highlights a drag, copies on release (OSC 52 from the
  client reaches the terminal the user is in) and opens a url on a click.
- A client that falls behind is not waited for: `try_send` on a bounded queue,
  and a dropped frame just marks it `needs_full`.

### Second dashboard views (`native/src/view.rs`)
Bare `rudder` in a checkout whose dashboard is live runs `rudder-native attach
--dashboard`: a FULL second view over the same attach socket, not a second App.
Per-view state (selection, focus, task draft, popups, click maps, areas: the
`view_state!` list) lives in a `ViewState` per client and `App::with_view` swaps
it into `App` around that view's input and its render, so every key handler and
all of render.rs run unchanged. Rules worth keeping:
- **A field that belongs to a person looking at the screen goes in the
  `view_state!` list**, or both tabs will share it (and fight over it).
- **Selection crosses by run id**, not index: rows are inserted and removed while
  a view is stashed. Click maps are dropped when `agents.len()` moved.
- **A shared pane takes the SMALLEST size any view showing it asks for**
  (`App::fit_pane`, tmux's `window-size smallest`; `pane_size_wants` is keyed by
  view and run, cleared per view at `begin_view_frame`). It used to follow the
  view that typed last, and two views a row apart (a notice, a longer task-bar
  hint) resized the agent on every switch between tabs: each resize makes the
  agent repaint its whole screen, which was the flicker. A single-pane
  attachment still owns its pane outright.
- **No visible clears, no torn frames.** Every frame (the dashboard's own and
  each view's) is wrapped in DEC synchronized output (`?2026h`/`?2026l`), and a
  view's reset paints over the old picture (`force_full_repaint` marks the
  previous buffer with a sentinel glyph) instead of sending `ESC[2J`.
- **A view's quit keys close the view** (`confirm_or_quit` returns early when
  `acting_in_remote_view`), never the dashboard.
- Frames are ratatui's own diff: the view's `Terminal` has a fixed viewport and a
  backend writing into a buffer (`ViewOutput`), whose bytes go out as
  `ServerMsg::Screen`. Input comes back as serialized crossterm `Event`s
  (crossterm's `serde` feature).
- The socket falls back to `/tmp/rudder-<uid>/` when even the rudder home is too
  deep for `sun_path`.

### A task starts on Enter; its title arrives after
A typed task (`start_single_run_task`) creates its jj workspace at once, named
from the local `summarize_task` words, and the one-shot haiku title
(`spawn_task_summary_worker`) renames the ROW a few seconds later. It used to
wait for that title before creating the workspace (the directory cannot be
renamed under a live agent), which put ~3s (up to 8s) between Enter and any
agent on every task. A slightly worse directory name beats a dead keystroke.
Planner nodes already arrive titled.

The workspace itself is made OFF the App loop. `start_execute_task_node` (typed
tasks and plan nodes) and `spawn_forked_conversation` (`b`, `/handoff`) push the
row at once with no workspace, session or PTY, record a `PendingLaunch` in
`App::pending_launches`, and hand a `WorkspacePrepJob` (`__launch-node`, plus
a hard link of the Claude transcript for a fork, which only reads it) to a
thread. Launches prepare side by side; `src/repo-lock.ts` lets one of
them write to the jj repo at a time, because concurrent writes leave workspaces stale or on
a sibling operation. `poll_agents` drains `WorkspacePrepOutcome` and
`finish_task_launch` / `finish_fork_launch` fill in the workspace, build the
command and spawn the PTY. While a row is pending it renders as "preparing
workspace", keeps no run record, buffers keys typed into its pane for the
agent, refuses rename/merge/branch, and is skipped by the orphan workspace
sweep, session-id discovery and drift checks. `x` or `dd` cancels it (the
late workspace is removed), and shutdown drops it. Unit tests set
`workspace_prep_inline` so launches finish synchronously. `/gam` still
prepares its generator's workspace on the loop.

### Orchestrator skills
The bottom task pane remains the primary input surface for fresh requests,
slash commands, plan refinements, and empty-Enter approval. When the interactive
Claude orchestrator is running, it can also edit the DAG in `RUDDER.md` and use
generated project skills under `.claude/skills/rudder-*` for dashboard actions
(`model`, `main`, `goal`, `usage`, `cloud/login`, `review-all`, `merge-all`,
`plan/run`, and DAG editing/approval). Rudder consumes the
corresponding one-shot `RUDDER_*` control markers from `RUDDER.md`.

### Agent skills (capabilities shipped to every agent)
Separate from the orchestrator's dashboard-control skills: `assets/skills/<name>/`
holds capability skills (a `SKILL.md` plus optional `scripts/`) that
`src/agent-skills.ts::ensureAgentSkills` installs on every `rudder` invocation
into `~/.claude/skills/rudder-<name>/` and `~/.codex/skills/rudder-<name>/`
(honoring `CLAUDE_CONFIG_DIR` / `CODEX_HOME`). User-level, so isolated jj
workspaces, the main checkout and cloud workers all get them; files are rewritten
only when they differ, other skills in those directories are never touched, and
failures are swallowed. `RUDDER_DISABLE_AGENT_SKILLS=1` turns it off. The skill's
frontmatter `name` must be `rudder-<dir>` (a test enforces it).

- `google-cloud` → `rudder-google-cloud`: GCP projects named after the product,
  API enablement, and Google OAuth done so users see the product's name. Its
  `scripts/gcp.mjs` covers everything with an API (`whoami`, `projects`,
  `ensure-project`, `enable`, `audit`), prints the Console checklist for what has
  none (`oauth-plan`: Branding/Audience/Data access/Clients), and verifies from
  outside with `check-client`, which probes Google's real authorize endpoint
  signed out to catch `redirect_uri_mismatch`/`invalid_client` and read the
  "continue to <App name>" the user will see.
- `namecheap` → `rudder-namecheap`: the whole Namecheap account through the API
  (`scripts/namecheap`, Python stdlib): DNS records, email forwarding,
  nameservers, lock, privacy, domains/expiry/contacts, availability, pricing,
  register/renew (print price + balance; charge only with `--yes`), transfers,
  balance. `setHosts` replaces every record, so record writes always merge with
  the live set, back up, write and re-read. Credentials: `NAMECHEAP_API_USER`/
  `NAMECHEAP_API_KEY` (the Rudder vault on cloud machines) or
  `~/.config/namecheap/credentials.env`; Namecheap also whitelists the caller's
  IPv4, and a cloud machine's egress IP is not static. It was `namecheap-dns`
  for one release; `RETIRED_AGENT_SKILLS` removes the old `rudder-` copy.

### `/sync`: agents share what the others are doing (`native/src/agent_sync.rs`)
Bare `/sync` sends every running, waiting or finished-not-merged agent in the
project (main included; not stopped, merged, preparing, planner, shell or cloud
rows) one compact message: a fixed context-only preamble, then a block per agent
with name, backend, status, one-line task, latest (the completion summary, or the
newest `⏺`/`•` line of its pane while working), the sidebar's cached diff stat and
what it is blocked on. The recipient's own entry is one line marked `(you)`. It is
built from memory only (no jj, no model, no disk), capped near 2,000 characters
(a brief form, then whole entries dropped and counted), and rebuilt when it is
delivered, so a busy agent gets the state at its turn end.

Delivery: `pending_syncs` is flushed every poll tick. A sync is typed in (the
steer path's `live_inject_at`, bracketed paste plus the deferred Enter) only when
the row is Done with no wait, nothing has been typed since its turn ended (a draft
or a local command may sit in the composer), a planned node's completion note was
already ingested, and no menu or prompt owns the keyboard. Never Esc, never
mid-turn. Not typed into: rows without a pane (asleep), `/gam` pairs, resolvers,
conflicted or integrating rows, managed-protocol rows, and planned nodes about to
merge on their own. A newer `/sync` replaces a waiting one; a pane restart or 30
minutes drops it. The notice says `synced N agents (B busy, they get it when their
turn ends)`, plus how many were not sent; one activity line records it.

A sync is not the user talking: no turn is recorded (planned nodes keep their
"one user turn" auto-merge rule and main's done summary is not replaced),
`merge_requested`, `user_typed_runs`, `last_user_input_at` and `current_prompt`
are untouched, `next_conflict_to_resolve` does not read it as recent input
(`sync_was_last_input`), and the reply turn ends through `mark_run_done_quietly`
(`sync_reply_ended`): no sound, no "ready for review" notification, no jj
describe. Each idle agent spends one short reply turn. `/sync cloud|all|move` keep
the cloud machine sync below (section 9).

### Review and merge-all
`v` opens a review pane showing the run's `jj diff` (`ensure_review_diff`). The old
Hunk (`hunk diff --watch`) integration was removed in favor of native jj diff
inspection. `R` (review-all) creates an aggregate Codex agent over all completed
jj workspaces; `M` (merge-all) opens a confirmation to merge them. Review-all creates
a jj aggregate change, combines each source revision into it, and runs a dedicated
agent whose task is a `/review` over the combined diff. Native no longer creates or
integrates Git worktree branches.

### Tests
`native/src/app_tests.rs` holds the dashboard tests (528, plus one `#[ignore]`d live
conductor harness; declared `#[cfg(test)] mod app_tests;` in `main.rs`). Includes the
leader/Option-key coverage: `ctrl_w_leader_then_digit_focuses_pane`,
`ctrl_w_leader_is_one_shot`, `ctrl_w_leader_escape_cancels_without_action`,
`option_typographic_chars_focus_panes`, `alt_digit_still_focuses_pane`, plus the
existing nav-mode, worker-scroll, and rendering tests.

---

## 8. Auth (`src/auth.ts`)

- `detectEnvironment()` checks for `claude`, `codex`, `acpx` on PATH (+ acpx
  version and the latest npm acpx).
- Credentials are mirrored into `~/.rudder/auth-profiles.json` from whatever the
  user already has, in priority order:
  - Claude: macOS Keychain (`Claude Code-credentials`) or
    `~/.claude/.credentials.json`.
  - Codex: `~/.codex/auth.json`.
  - Env: `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`.
- `runDoctor` prints a status report (also `--json`). `runOnboard` is the
  interactive setup. Rudder never requires API keys if you already log in through
  Claude Code or Codex.

---

## 9. Rudder Cloud (`src/cloud.ts` + `cloud/`)

Optional hosted worker mode: run the same agents on a remote machine while the local
dashboard stays the control surface. The CLI client is `src/cloud.ts`; the control
plane is a standalone deployable in `cloud/` (currently hosted at
`https://app.rudder.exla.ai`, override with `RUDDER_CLOUD_URL`). It is
optional and decoupled: the npm package stays light, and nothing here runs unless you
`rudder login` and hand off a task.

### 9.1 Two shapes: sails vs workspaces
Both use the same worker image and snapshot format; they differ in lifecycle + storage.
- **Sails** — ephemeral, task-oriented. The Fly machine lives only as long as the task;
  storage is transient. Statuses: `queued | running | paused | completed | failed`.
  Idle sails are PAUSED (suspended, not destroyed) after `RUDDER_IDLE_PAUSE_MS`
  (default ~2h) so they can resume without re-downloading the snapshot; a separate admin
  GC does true cleanup.
- **Workspaces** — persistent dev environments (Fly-only). Backed by a persistent volume
  (default ~3GB). Statuses: `queued | running | paused | stopped | failed`. Idle-swept
  (`sweepIdleWorkspaces`, every ~60s) and stopped after `RUDDER_WORKSPACE_IDLE_MS`
  (~30 min), except while the supervisor reports at least one active agent with a fresh
  heartbeat. Keyed by `(account_id, workspace_key)` so re-launch reuses the same volume.

### 9.2 CLI (`src/cloud.ts`)
Subcommands: `login`, `logout`, `launch`, `sail`, `list`/`ls`, `status`, `logs`,
`attach`, `workspace`, `onload`, `move`, `pull`, `pause`, `resume`, `stop`,
`setup-github`, `setup-google`, `region`, `secrets`. BYOC was removed in v4.
- `login` runs a browser/device-style flow (polls `/api/cli/login/poll`) and stores
  `CloudAuthState` in `~/.rudder/cloud.json` (`cloudAuthPath()`, mode `0o600`): `token`,
  `cloudUrl`, `defaultRegion`, `accountId`, `email`, `expiresAt`.
- `onload` snapshots the current Rudder workspace (repo + selected HOME auth/config) and
  uploads it via an S3 presigned URL so a worker can continue the task.
- `onload <runId>` is the single-agent cloud handoff (bare `/handoff` in the dashboard):
  it builds a migration plan scoped to that run (`buildSingleRunPlan` — every other
  candidate is forced to "stay" so the cloud dashboard never resumes agents still
  running locally), snapshots the repo with only that run's record
  (`rudderStateRunIds`), stages its workspace + Claude session jsonl, and launches a
  sail with NO task — the worker then boots the bare dashboard, which resumes the
  conversation via `claude --resume`. The manifest field names are a three-way
  contract (CLI writer / `cloud/worker/supervisor.mjs` stager / `native/src/gitio.rs`
  reader) pinned by `tests/cloud-handoff.test.mjs`; the vocabulary is "workspace".
- Error messages prefer the parsed server error, then the body, then `<status>
  <statusText>` (so empty gateway responses still report a code).

### 9.3 Auth + account isolation
Better Auth handles Google + GitHub OAuth; there is also a GitHub device flow and a
`gh auth token` exchange. GitHub sign-in is the "Rudder Cloud" GitHub App
(`GITHUB_CLIENT_ID` in `cloud/fly.toml`, callback
`<BETTER_AUTH_URL>/api/auth/callback/github`). It must be public, because GitHub
lets only the owning account authorize a private app, and it needs the Email
addresses (read) account permission, or people who hide their email fail with
`email_not_found`. The control plane issues a Rudder CLI token stored HASHED as
`rdr_<base64>` in `rudder_tokens`. Every query is keyed to an `account_id`
(`github:<id>` or `better-auth:<uuid>`), so tenants never see each other's sails or
workspaces. Worker-to-control-plane auth uses a separate `RUDDER_WORKER_TOKEN`
(`rdrw_*`); client streaming uses the user token. Admin endpoints are gated by
`RUDDER_ADMIN_EMAILS`.

### 9.4 Snapshots
`createSnapshot` stages the repo (via `git ls-files`) + a small set of HOME paths +
metadata, packaged as a `.tgz` (`repo/`, `home/`, `env/cloud-env.json`,
`manifest.json`) and stored to S3 at `snapshots/{accountId}/{date}/{uuid}.tgz`
(AES256, 1-hour presigned URLs). Ordinary snapshots deliberately EXCLUDE secrets and
bulk: `.ssh`, `.gnupg`, keychains, `.env*`, key files, and
`.cache`/`node_modules`/workspaces. Explicit multi-agent `cloud workspace attach`
migration is the exception for project `.env*` files: it copies repo and nested-package
dotenv files into the staged repo and every migrated worker workspace. On
macOS it extracts Claude OAuth tokens from the Keychain into `.claude/.credentials.json`
so the worker can authenticate. Env capture is allow-listed (`*_API_KEY`/`*_TOKEN`/
`*_SECRET` plus `RUDDER_CLOUD_ENV_VARS`) and excludes `PATH`/`HOME`/`USER`/shell/Rudder
internals.
Explicit multi-agent migration calls `captureCloudEnv(true)`, which captures every inherited
process variable except the blocklist; ordinary snapshots retain the credential/suffix
allowlist. Variables exported only inside a child agent PTY cannot flow back to the parent,
so the dotenv overlay is the durable source for those project-specific values.

### 9.5 Control plane (`cloud/src/server.ts`)
A plain Node `http` server (no framework). Dependencies: `better-auth` +
`better-sqlite3` (auth + state), `@aws-sdk/client-s3` + `s3-request-presigner`
(snapshots), `ws` (streaming). Route groups: `/api/auth/*` (better-auth), `/api/cli/
login*`, `/api/rudder/setup/{github,google}`, `/api/rudder/sail*`,
`/api/rudder/workspace*`, `/api/admin/workspace/gc`. State is a SQLite db (`/tmp/
rudder-cloud/rudder-cloud.sqlite` locally, or restored from S3 at
`RUDDER_CLOUD_STATE_KEY`) with tables: `rudder_tokens`, `rudder_sails`,
`rudder_workspaces` (unique on `account_id + workspace_key`), `rudder_settings` (OAuth
client ids/secrets), plus the Better Auth tables. **Stateless control plane:** when
`RUDDER_CLOUD_PERSIST_STATE=1` and `RUDDER_S3_BUCKET` is set, SQLite is restored from S3
on boot and saved when a row changed (within 750 ms for sign-ins, worker tokens and
machine ids, otherwise within 15 s of a request), so the Fly app can restart without
losing sails/workspaces. Deploy config: `cloud/fly.toml` + `cloud/Dockerfile`.

### 9.6 Runtimes: Fly Machines + BYOC
- **Fly Machines (managed):** `createFlyMachine` POSTs `/v1/apps/{app}/machines` with
  `RUDDER_WORKER_IMAGE` (`auto_destroy:false`). Idle pause via `shouldPauseStaleSail`;
  workspace idle-stop via `sweepIdleWorkspaces`; true cleanup via the admin GC.
- **BYOC (bring your own compute):** `byoVmBootstrapCommand` emits a `docker run` script
  (with `arm64` detection) that `startByoVmWorkerOverSsh` runs over SSH (under `nohup`
  unless `RUDDER_BYOC_AUTOSTART=0`). BYOC cannot pause/resume (only stop); its state
  comes from heartbeats only.
- **External home host (4.2):** the home can run on any Linux host with Docker instead
  of a Fly machine (`rudder_workspaces.host_kind = 'external'`; helpers in
  `cloud/src/home-host.ts`, host side in `cloud/host/`).
  - `rudder cloud host <ssh-target> [--data-disk /dev/X] [--hostname N]` (`src/cloud-host.ts`)
    runs `rudder-host-setup` (docker.io, rsync, `90-rudder.conf` sysctls, an empty data
    disk formatted as `LABEL=rudder-ws` at `/srv/workspace`, units), checks the host can
    pull the image (`registry.fly.io/rudder-worker-images:<version>`, see Registries),
    then `POST /api/rudder/home/host {kind:"external"}`. That rotates the
    home and home-repo worker tokens (the Fly machine can no longer connect; its sockets
    are dropped) and returns `{env, image}` once. The CLI writes `/etc/rudder/home.env`
    (0600, over ssh stdin) and `/etc/rudder/image`, then starts `rudder-home.service`.
    `--copy-from-fly` only prints the manual rsync steps; the disk copy is the operator's.
  - The control plane never calls Fly for an external home while it lives:
    `ensureHomeRunning` and `startHome` answer from the control socket (503 when it is
    down), the idle stop sweep skips it, region moves and stop are 409. Deleting it
    frees the Fly machine and volume its row still holds from before the switch. The row is `stopped` until the supervisor connects (`markExternalHomeRunning`).
  - Updates: the supervisor reports `host: {kind, image}` in its state
    (`cloud/worker/home-host.mjs`). When idle on another image, `updateExternalHome`
    sets a next token and sends the `update` RPC `{image, workerToken}`. The image is
    `RUDDER_WORKER_IMAGE`'s tag in the repository the home reports
    (`externalHomeImage`): `registry.fly.io/rudder-workers-exla` and
    `registry.fly.io/rudder-worker-images` stay there, anything else (and a new
    host) gets `rudder-worker-images`; the Alt+r offer
    uses the same target. A worker image outside these repositories (a dev Cloud) is
    sent unchanged. Fly homes keep `RUDDER_WORKER_IMAGE`.
    `home.mjs` writes `/workspace/.rudder-host/desired.json` (0600) and acks; the host's
    `rudder-home-update.path` runs `rudder-home-apply-update` (same repository only,
    pull, swap the token line in `home.env`, recreate). A refusal clears the next token;
    a timeout keeps it pending, as with Fly. Images before 4.2 report no image and are
    never updated this way.
  - A failed update never blocks the next one (4.2.9). The apply script sets the request
    aside as `desired.failed.json` and writes one plain line saying why to
    `desired.failed.reason`, as the directory's owner (uid 1500, via `setpriv`), never
    as root, since the container can plant links there. A registry refusal names the
    `docker login` to run. `home.mjs` checks every 5 s, puts the reason in
    `status.json` (`failed`, `error`) and sends `{type:"update-failed", tokenHash,
    reason}`; the control plane clears the next token only if the hash matches and
    stores the reason (`update_error`, `updateError` in the home summary). A new
    request deletes both files, and a successful apply removes them. Backstop for
    homes or hosts that never report: a next token older than
    `RUDDER_HOME_UPDATE_TOKEN_TTL_MS` (20 min, `worker_token_next_at`; tokens pending
    before the column existed count from that boot) stops blocking Alt+r and the idle
    sweep. It stays accepted until the next update replaces it, so a slow pull that
    finishes late still connects. A run systemd stops (TERM) is set aside too, and an
    apply whose request changed during the pull leaves the newer one for the next run.
  - `POST /api/rudder/home/host {kind:"fly"}` goes back: the old Fly machine is destroyed
    and a new one is made on the old volume with a new token. Nothing is copied back.
  - Registries: external hosts pull `registry.fly.io/rudder-worker-images:<version>`, a
    Fly app with no machines and no secrets that `scripts/worker-image.mjs` copies each
    release into (blob mounts, same digest). The host logs in once, as root, with a
    deploy token for that app alone (`fly tokens create deploy -a rudder-worker-images
    -x 43800h`): it can pull and push only there, and reaches no home's machines, unlike
    a `rudder-workers-exla` token. The token lives in root's docker config on the host,
    never on the volume. Hosts set up before this run `rudder-workers-exla` with a
    hand-made login that expires; move one once with `docker login`, then
    `echo registry.fly.io/rudder-worker-images:<version> | sudo tee /etc/rudder/image`
    and `sudo rudder-home-start`. The apply script refuses a repository change, so Cloud
    never moves a host between registries.

### 9.6.1 Deleting cloud things (request + reaper)
Sails and workspaces can be DELETED, not just stopped: `rudder cloud delete <sail>`,
`rudder cloud workspace delete [id]` (no id = this repo's), and `dd` on a cloud-owned
row in the dashboard. Every entry point asks first: the CLI prompts `[y/N]` and refuses
outright without a TTY unless `--yes`/`--force` is passed; the dashboard opens a yes/no
modal (`CloudDeleteConfirm`) that names what goes. A migrated row lives in the repo's
SHARED cloud workspace, which cannot drop one agent from the outside, so deleting it
deletes the workspace and the modal says how many agents go with it.

On the control plane a delete is a request that a reaper finishes:
`requestDeletion` flips the row to `deleting` at once (a workspace's `workspace_key`
becomes `deleted:<id>` so a fresh attach for the repo is never blocked), closes its
channels, and tries the teardown for up to 20s: Fly machine (only ours; a BYO VM sail
has none), workspace volume, snapshot object (only when no other live row boots from
the same key; it carries repo + staged auth), then the row. Whatever fails stays
`deleting` with the reason in `delete_error`, and `sweepDeletions`
(`RUDDER_DELETE_SWEEP_MS`, default 30s, plus once at boot) retries it until it is gone.
A `deleting` row is dead to everything else: heartbeats get 410 and cannot resurrect it,
worker/attach upgrades get 410, stop/pause/resume get 409, and the admin GC skips it.
The dashboard removes its local rows as soon as the cloud accepts the delete.
A home on an external host is deleted the same way: the Fly machine and volume it
ran on before the switch are still on its row, and the reaper frees them.

**Deleting an account** (`POST /api/app/account/delete`, the "Delete account" button
at the bottom of Settings in the app, on every platform). One transaction removes
everything that can sign in or holds a secret (tokens, sessions, provider links, the
user row, the vault and its key, integrations, digests, prefs, Slack identities, org
memberships and invites) and marks every sail and workspace `deleting`; the reaper
above then frees the machines and volumes without needing the user row. An org the
account was alone in goes with it. Being the only admin of an org with other members
refuses the whole deletion with 409 before anything changes. Slack tokens are revoked
after the rows are gone, as disconnect does. A row in `rudder_account_deletions` stays
until no `deleting` row of the account is left, then the sweep deletes what the account
had stored under `snapshots/<accountId>/` and the build cache prefix
`cache/v1/accounts/<sha256(accountId)>/` (only objects from before the deletion, since
a GitHub device-code account keeps its id if it signs in again). The fabric store
(`fabric/v1/accounts/<digest>`) is NOT deleted: its bucket policy denies the control
plane every delete there, so removing an account's fabric objects is an operator step.

### 9.7 WebSocket streaming
Each sail/workspace has a `Channel`: one worker WS + N client WS + a ~256KB ring buffer
replayed on attach. The worker pipes PTY bytes as binary frames; the control plane
broadcasts them to clients: raw, except to a viewer whose link is over 128 KB behind,
which gets them compressed for 5 minutes (`sendOutput`; the replay on attach is always
compressed). Compressing for every viewer costs Cloud's shared CPU too much. A channel is
disposed when the worker and all clients disconnect. (This is a WebSocket bridge, not an
SSH tunnel: no key distribution, simpler firewall traversal, but Fly must not strip the
`Upgrade` header.)

Exactly one client is the channel controller. The first live attachment retains input
and PTY-resize ownership; later clients observe read-only and are promoted only when the
controller disconnects. Promotion clears the former controller's queued input/geometry
and asks the promoted client for its current size. Ctrl+C is never buffered while the
worker is absent, because replaying an old interrupt into the next worker boot kills the
new dashboard before it can reconnect.

The exception is the SAME terminal coming back. `rudder cloud` attaches with
`?client=<id>`, one id per run, and a socket with the id of an existing client replaces
it, control and buffered input included. A laptop that slept leaves a half-open socket
the relay still counts as controller until a ping fails (`SOCKET_PING_MS`, now 15s), and
before this the returning terminal sat read-only with its keys dropped. A client without
an id, or with another id, still only watches.

Keys reach the PTY on the machine through `createKeyFramer` in
`cloud/worker/terminal-transport.mjs`, whatever the client: escape sequences whole (one
that ends a message waits up to 50ms for the rest), a lone Esc as its own write, and no
terminal replies (OSC, DCS, APC, `CSI ?`/`>`/`=`). The dashboard's crossterm reads an ESC
that ends a read as Esc and types the rest, and types or swallows keys around replies even
when they are whole. `rudder cloud` frames the same way on the laptop
(`src/key-sequences.ts`).

### 9.8 Worker image (`cloud/worker/`)
`Dockerfile` (base `node:22-slim`, runs as non-root `rudder`) + `entrypoint.sh` +
`supervisor.mjs`. The supervisor installs the agent CLIs (claude-code, codex, acpx,
hunkdiff), fetches + restores the snapshot from `RUDDER_SNAPSHOT_URL`, handles migrated
agents (`migration.json`), spawns `rudder` (workspace) or `rudder codex --workspace
<task>` (sail) under a `node-pty` 120x32, bridges I/O to the control-plane WS, and
reports a final heartbeat on exit. On restart it checks `.rudder-staged.json` and
re-fetches a fresh signed URL from the snapshot-url endpoint.

Release images: `node scripts/worker-image.mjs <version>`, run after
`scripts/release.mjs stage` and before the tag, pushes
`registry.fly.io/rudder-workers-exla:<version>` for Fly homes and copies it to
`registry.fly.io/rudder-worker-images:<version>` for external hosts. With
`RUDDER_SOURCE=release` the builder takes `dist` and the linux-x64
`rudder-native`/`rudder-jj` from the staged npm tarball
(`.release/exla-rudder-<version>.tgz`, the bytes the tag publishes), so the
image matches the release and skips the Rust stage. The default
`RUDDER_SOURCE=checkout` compiles from the checkout (its native stage needs
`package.json`: the header version is embedded). The worker
account and agent CLIs sit in `worker-tools`, cached across releases.

### 9.8.1 The home machine (2.16.0) and the phone app
The default shape is now ONE long-lived machine per account holding every repo,
not a machine per repo. Decided with the user 2026-10-15: GitHub is the source of
truth (work returns as a pushed branch + draft PR, no local<->cloud sync), Rudder's
brain lives in the cloud, and the phone is a first-class client.
- **Rows.** The home is a `rudder_workspaces` row with `source_kind = "home"`
  (`workspace_key = "home"`); it owns the Fly machine (performance 4 CPU / 16 GB,
  `RUDDER_HOME_*` env to resize) and a 50 GB volume. Each repo opened on it is a
  `home-repo` row (`workspace_key = "home:<owner/repo>"`, `home_id` -> the home) that
  owns NO machine or volume, shares the home's worker token hash, and keeps an
  ordinary workspace PTY channel, so `rudder cloud` attaches exactly as before.
  Every path that destroys machines skips rows without `machine_id`; keep it so.
- **Control socket.** `home.mjs` (the supervisor, chosen by `RUDDER_HOME=1` in
  `entrypoint.sh`) holds `/api/rudder/home/<id>/control`: the repo list comes down
  (`repos`), project state is checked every 1.5s (`STATE_INTERVAL_MS`) and goes up when changed (`state`), and the phone's
  requests arrive as `rpc` (transcript, send, task, action, close). The server keeps
  only the latest state in memory; the supervisor re-sends it on reconnect.
- **The phone never touches a PTY.** Messages, new tasks, stop and merge are written
  into the repo dashboard's steer inbox (`.rudder/steer`), the same channel as the
  web board, and the supervisor waits for the receipt. The dashboard stays the single
  writer. `deliver_steer_request` now types into any row with a live PTY (Done or
  Paused included) and RESUMES rows with no process (main via `steer_resume_main`,
  workers via re-goal): after the machine stops, every row is Paused.
- **Boot reopen.** On the home runtime only (`RUDDER_CLOUD_RUNTIME=home`, read once
  into `App::home_runtime`), the first heartbeat runs
  `reopen_live_rows_after_home_boot`: rows that were live when the machine went
  down (Paused, or Running-turned-Orphaned at this start) get their saved session
  resumed through `spawn_claude_resume_for` (hooks re-wired, NO new turn), so each
  Claude pane's `--remote-control` session is back online in the Claude app without
  a steer. Main and Execute rows with a Claude/Codex session id and an existing
  workspace only; Stopped/Done/Failed/Merged/Migrated, cloud-owned, orchestrators,
  shell panes, /gam pairs and merge resolvers are left alone. Capped at 12, most
  recently used first.
- **Region.** Default region is `sjc` (the user is on the US west coast; a
  keystroke crossed to `iad` and back, ~110ms). `rudder cloud home region <code>`
  (`POST /api/rudder/home/region`, background job, GET for progress) stops the
  home, FORKS its volume into the new region, recreates the machine on the copy
  and keeps the old volume as a backup; nothing is deleted.
- **Predictive local echo (`src/predict.ts`).** The attach client keeps an
  xterm-headless model of the cloud screen and draws a typed printable character
  at the caret immediately (the dashboard always parks the real cursor on the
  input caret), between cloud frames only (never inside `?2026h..l` or a split
  escape). The cloud's echo confirms it; a contradiction (caret moved, cell
  drawn differently) or 1.2s without an echo repaints the cells from the model.
  Engages once the relay answers the first ping, however near it is (the ping
  leaves out the relay-to-home leg); `RUDDER_PREDICT=0` disables,
  `RUDDER_PREDICT_DEBUG=1` prints confirmed/rollback counts on exit. Measured:
  first paint 0.8ms vs 115ms, 10/10 confirmed. `rudder cloud` also keeps the
  vault's laptop config in step (Claude/Codex settings, hooks, ~/.aws,
  ~/.kalshi) by checksum.
  Predictions take the look of the input they land in (its background, the
  color of the text before them): opencode's grey box made every predicted
  character flash in a black cell. The first key may type over an empty
  input's grey or dim hint ("Ask anything…"), which it clears like the echo
  will; it used to go unpredicted and hold back every key after it.
- **Light or dark follows the real terminal (`native/src/term_colors.rs`,
  `src/terminal-theme.ts`, `cloud/worker/theme.mjs`).** opencode, Codex and
  Claude Code's auto theme ask the terminal for its colors (OSC 10/11) and, with
  mode 2031, hear appearance changes (`CSI ? 997 ; 1|2 n`). In a pane they asked
  the PANE, which never answered, so they always came up dark. Each pane's
  reader thread now answers from the known colors at once (an unfocused pane
  drains only every 500ms, too late for an agent's startup query) and an agent
  that set 2031 is told when they change. Locally the dashboard asks its own
  terminal at startup (DA1 last, so a terminal that ignores OSC 11 costs no
  wait). In the cloud nobody is on the dashboard's terminal: `rudder cloud`
  asks the laptop terminal, turns on 2031 there, takes the answers out of the
  key stream and sends `{type:"theme", fg, bg}`; the supervisor writes
  `<rudder home>/terminal-colors.json`, which every dashboard on the machine
  re-reads each second. Agents started before the first report keep the theme
  they chose unless they listen for 2031.
- **Claude agents follow a session switch.** A Claude row's `Stop` and
  `UserPromptSubmit` hooks also write the live `session_id` to
  `<rudder home>/signals/<run>.claude-session`; `adopt_reported_claude_sessions`
  (60s reconcile, and first thing in the boot reopen) moves the run record onto
  it. Without it, `/resume` inside the pane left the phone reading an empty
  transcript and a reboot reopening the wrong conversation.
- **Coming back to a terminal.** The phone app calls the home the "cloud machine" (it is not the user's computer) and Remote Control sessions are named `<repo> · <id> (cloud)`. The attach client pings the relay every 5s and
  treats a missed pong (20s) or a timer that fired 15s late (the laptop slept)
  as a dropped connection, which `attachWithReconnect` reopens (waking the home
  through `home/open`). Bare `rudder cloud` on a repo already open on the home,
  and `rudder cloud attach` with no id, reattach without the first-run
  local-work warning and .env offer.
- **A drop is a badge, not an interruption (`src/attach-session.ts`).** One
  `AttachSession` holds the terminal for the whole attach, reconnects included:
  alternate screen, raw keys, mouse and keyboard flags are taken once and given
  back once. A drop used to drop you to the shell with a message, wait up to
  15s, and repaint the dashboard into the main buffer. Now the last picture
  stays, a badge sits top right (`⟳ Reconnecting · your agents keep running`,
  drawn with save/restore cursor and erased by repainting its cells from the
  predictor's screen model), keys typed in the gap are queued (64KB) and sent
  first on the next connection, and Ctrl+C is never queued: twice within 3s
  leaves. Retries go 250ms, 1s, 2s, 3s, then every 5s. The same badge replaces
  the old lines printed into the picture for "worker disconnected" and
  "read-only". Every connection sends `{type:"repaint"}`. The supervisors turn it
  into a SIGWINCH to the dashboard's process group, and the dashboard treats a
  resize to the same size as "draw every cell" (`repaint_all` +
  `force_full_repaint`, painted over in place, no clear), because the relay's
  replay is only the tail of the output. The supervisors also repaint when their
  own socket reconnects, so the relay's fresh replay buffer starts with a whole
  frame.
- **A dashboard nobody watches sends nothing.** A home's `hello` carries
  `watch: true`, and the relay then sends it `{type:"watched",watched}` when the
  first terminal attaches and when the last one leaves, and `true` again at each
  ping a viewer answers. Unwatched, the home drops
  the output and the relay empties its replay buffer, so an attach gets one new
  whole frame instead of up to 256 KB of old ones. A viewer's own `resize` or
  `repaint` turns output on too. With each whole frame a cloud dashboard sends
  its tab title and terminal modes again (`CLOUD_VIEWER_MODES`). Sails and older homes stream all the time.
- **Opening the app wakes the home.** `/api/app/state` starts a sleeping or
  disconnected home in the background (`wakeHomeInBackground`, 60s cooldown after
  a failed wake). Polled reads (transcript, screen) answer `503 {waking:true}`
  and the app shows "Waking" in place instead of a toast; writes (send, task,
  keys, action) wait up to 90s for the control socket so a message sent to a
  sleeping home is delivered, not lost.
- **What survives a stop.** `$HOME` is on the ephemeral rootfs, so `~/.claude`,
  `~/.codex`, `~/.rudder`, `~/.config` are symlinked into `/workspace/home`.
  Vault files are rewritten every boot EXCEPT the Claude/Codex login files, where the
  copy that expires later wins (`keepFresherLogin`): a refreshed token on disk must
  not be replaced by the vault's older one. Repo-scoped vault files
  (`~/code/<repo>/.env.local`) are written after the clone, never before (a
  non-empty clone target fails). Hook configs (`~/.claude/settings.json`,
  `~/.codex/hooks.json`) are fixed after every vault write (`hook-paths.mjs`):
  laptop `/Users/<name>`/`/home/<name>` prefixes become this `$HOME`
  (`~/.claude/hooks` is synced and chmodded +x, the vault keeps no modes), and a
  hook whose command starts with an absolute path still missing here is dropped.
- **Tailscale.** userspace `tailscaled` as the non-root user, state on the volume,
  `--hostname=rudder-home`. The app's Tailscale step joins the tailnet
  (`tailscale-login.mjs`, `cloud/app/tailscale-step.js`): Connect starts
  `tailscaled` when it is not answering and runs `tailscale up` with no auth
  key; the sign-in link it prints goes only to the request that asked, and the
  state reports `backendState`, the tailnet name and the sign-in's status.
  Disconnect is `tailscale logout`. A boot with `tailscaled.state` on the
  volume starts `tailscaled` again and rejoins with no new login. It runs with
  `--socks5-server=localhost:1055 --outbound-http-proxy-listen=localhost:1056`:
  in userspace mode those proxies are the only route from programs here to
  tailnet machines and the exit node. Listening
  ports (from `/proc/net/tcp*`, owner pid -> cwd -> project) that are not
  Rudder/agent processes get `tailscale serve --https`. A process an agent
  started for itself (an MCP server: right below the harness process, not
  below the shell its tools run in) is never published; 16 Gmail MCP ports
  were;
  if HTTPS certs are off on the tailnet the link falls back to plain http (userspace
  mode forwards tailnet connections to 127.0.0.1). The dev server is asked for the
  home's tailnet name, which Vite 6.1 and later answers because every agent
  launch sets `__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS` to it (`agent_tool_env`).
  Older Vite, Next 16, Nuxt, Storybook and webpack-dev-server need the name in
  the project's own config.
- **Remote Control.** `RUDDER_REMOTE_CONTROL=1` (set by the supervisor) makes
  `augment_worker_command` add `--remote-control "<repo> · <id>"` to every Claude
  worker/main pane. The one-time consent is `remoteDialogSeen: true` in
  `~/.claude.json`, written by the supervisor with the folder-trust entries.
- **Publishing in the cloud.** `cloud_worker_publishes()` (RUDDER_CLOUD_WORKER=1 on a
  cloud session) makes `m` always take the Publish route and skips the first-push
  consent modal; a local merge on a machine nobody looks at is never what you want.
- **Failure reasons.** `failure_reason` columns on sails and workspaces, set from
  heartbeat `reason`/`exitCode`, from any create/start that throws
  (`recordStartFailure`), and from a project's clone/dashboard error; cleared on the
  next good start. Shown by `rudder cloud list`, `workspace status`, `home`.
- **Phone app.** Static files in `cloud/app/`, served at `/app` (the control-plane
  Dockerfile copies them). `/api/app/*` accepts the better-auth session cookie OR a
  bearer `rdr_` token. `/app/login` goes straight to Google; `?native=1` ends at
  `/app/native-done`, which mints a bearer token and redirects to `rudder://auth?token=`
  for the iOS shell (Google refuses OAuth inside an embedded web view).
  The home screen leads with Projects, pinned ones first in the order they were
  pinned (`pinned_at` on the home-repo row, set by `POST /api/app/pin`, so every
  device agrees), then Needs you, then the machine card, which moves above the
  projects only while it has failed or a login is broken.
- `rudder cloud --snapshot` and repos without a GitHub origin keep the old
  per-repo snapshot workspace.
- **Moving a laptop's agents onto the home machine** (`src/move-home.ts`). `H` in the
  dashboard (also `^W H`, the quit gate's "N agents are running here. Move them to
  the home machine?", `/handoff` on one row, and `RUDDER_CLOUD_MIGRATE`) pauses the
  running isolated workers and runs `rudder cloud move --yes <ids>`. Nothing is
  pushed to GitHub: ONE git bundle carries every agent's jj `@` commit (minus what
  `origin`'s default branch has, so unpushed local integration changes come along),
  plus each run.json and its Claude transcript / Codex rollout. The control plane
  holds it in a job (`POST /api/rudder/home/move`, polled by id) and asks the
  supervisor to `adopt`; the supervisor pulls the bytes with its worker token
  (`GET /api/rudder/home/<id>/moves/<move>/bundle`, never over the control socket),
  runs `rudder __adopt-moved` (fetch into the clone, `jj workspace add` + `jj edit`
  so the workspace's `@` IS the moved commit, transcript placed for `--resume` at the
  new cwd, a `paused` run.json with a `migration` block), and queues a steer `adopt`
  per run; the repo's dashboard loads the row and resumes it at most once. A row has
  moved only when the CLI has written `migrated` (+ `movedTo: {kind: "home"}`) into
  the LAPTOP's run.json, which it does after the home reported it staged;
  `reconcile_cloud_moves` follows the records and resumes locally whatever a move
  pane did not hand over. (The old paths flipped rows to Migrated at spawn time,
  which raced the CLI into finding nothing to move; they follow the records too now.)
- **Deletes are one fact everywhere.** The phone lists run records, so `dd` on the
  home dashboard removes it from the phone. The phone's swipe/menu Delete is a steer
  `delete` (`deliver_delete_request`, the same core as `dd`). For moved agents the
  laptop asks `rudder cloud home runs <ids>` (backed off, 20s to 300s) and drops rows
  the home no longer has; `known: false` (asleep, cloning) is never read as deleted.
  `dd` on a moved row runs `rudder cloud home delete`, which the control plane queues
  until a sleeping home reconnects.
- **`/sync cloud` (`rudder cloud sync`, `src/checkout-sync.ts`).** Bare `/sync` is
  agent context sharing (section 7); the cloud form is `/sync cloud`. GitHub is the meeting
  point between devices, so sync is: this checkout and the home machine's clone
  (`rudder __sync-checkout`, run by the supervisor's `sync` RPC behind
  `POST /api/rudder/home/sync`, which wakes the home) each fetch and move to the newest
  default branch ONLY when nothing would be lost or tangled: git fast-forwards a clean
  checkout on the default branch; jj runs `jj new main@origin` when `@` is empty and
  nothing below it is unpushed. Uncommitted or unpushed work on either side is reported,
  never pushed, rebased or overwritten. It also brings the vault's copy of the laptop's
  config level (`ensureVaultAws`). `/sync all` / `--all` covers every repo on the home.
  Typed ON the home (`RUDDER_CLOUD_RUNTIME=home`) it is local only (`homeMachineSync`):
  the home has no CLI login (`~/.rudder/cloud.json`) and the laptop path would sync it
  with itself, so it just pulls the newest default branch into its own clone(s) when
  safe; `/sync move` there is a notice. A failed plain pane (`plain_process`) reports
  `<label> exited (exit N): <its last line>`, never "agent process exited".
- **Work travels too, without GitHub (3.2.1).** Each side's work GitHub lacks (the jj
  working copy and unpushed changes below it) is a git bundle (`exportWork`): the
  laptop's rides in the sync request, the home's is PUT back to the control plane
  (`/api/rudder/home/<id>/syncs/<blob>`, worker token; the laptop fetches
  `/api/rudder/home/syncs/<blob>`; in memory, 15 min). Not a pushed WIP branch: jj
  tracks every non-ignored file, so a stray secret would reach GitHub. The receiver
  (`importWork`) moves onto it (`jj new <head>`) only when nothing is lost: it has no
  work of its own, its work is already in the incoming history, or its edits read the
  same there. Otherwise both stay and the
  incoming one is bookmark `rudder-sync/<from>`. The SENDER checkpoints a working copy
  with edits (`jj new`) so its next edits are a child of what was sent, or every second
  sync would read as diverged. `rudder cloud sync <name>` clones a repo that is only on
  the home into `~/code/<name>` first. Agents and their workspaces do not travel (that
  is `/sync move`), only the main checkout.
- **Projects made on the home machine** (the phone's new project without GitHub, `repoUrl` `local:<name>`) have no origin a laptop checkout could name, so `rudder cloud attach <name>` finds a home project by name (`/api/rudder/home/open {project}`, wakes the home) before treating the argument as a sail id.
- **Update when idle (`sweepIdleHomeUpdates`, server.ts).** A release pins a new
  `RUDDER_WORKER_IMAGE`, but the home keeps the image it booted with, and restarting
  cuts off agents mid-turn. Every minute the control plane checks each connected home:
  when its machine image differs from the pinned one and NO agent has been `working`
  / `starting` or holding a prompt (`asks`) for `RUDDER_HOME_IDLE_UPDATE_MS` (5 min),
  and nobody has touched it for as long (`last_activity_at`), it updates the machine
  IN PLACE (`POST machines/<id>` with the current config and the new image: same
  volume, env, mounts). The boot reopen brings the agents back. At most one attempt
  per 15 min. So after a release, you never restart the home by hand.
- **Update now (Alt+r in a dashboard on the home).** Agents running all day keep the
  idle rule from ever firing, so the home also offers the update. After each
  `state`, the control plane sends `{type:"update-available", current, target}`
  when either changes (`offerHomeUpdate`). home.mjs keeps
  `~/.rudder/home-update/status.json` (`current`/`available`/`requested`/`failed`,
  `RUDDER_HOME_UPDATE_DIR` for dashboards). A dashboard writes `request` there on
  Alt+r, Alt+r (`native/src/home_update.rs`). home.mjs sends `{type:"update-now"}`, and `updateHomeNow` runs the same
  update as the idle sweep, busy or not (external: `update` RPC; Fly: in-place
  machine update), answering `update-now-result`. A pending replacement token
  refuses a second press until the home connects with it, its host reports a
  failure (external, 4.2.9), or it is 20 min old (see 9.6). The laptop's `rudder cloud` stays attached and
  reconnects. On the way down each dashboard marks agents that were mid-turn
  (`resume_turn`), and the boot reopen resumes those with one "continue where you
  left off" turn; the rest reopen idle as before.
- **Hourly cleanup (`cloud/worker/cleanup.mjs`).** On 2026-11-02 the 16 GB home
  ran ~100 Claude processes (sessions resumed days earlier, agent teams), 23
  dashboards, dev servers and parallel `rustc`; memory pressure sat at 54% "full",
  the supervisor starved, and every `rudder cloud` attach showed "reconnecting".
  Now the supervisor runs `claude -p` with Sonnet 5.5 (`RUDDER_HOME_CLEANUP_MODEL`)
  10 min after boot, then hourly (`RUDDER_HOME_CLEANUP_MS`), and early when memory
  is short (`memoryIsShort`: under 12% available or memory PSI full avg60 >= 20,
  at most every 15 min); `RUDDER_HOME_CLEANUP=0` turns it off. The model's only
  tool is `Bash(node cleanup.mjs *)`: `inventory` (memory, PSI, live agents with
  idle minutes from transcript mtime and the RSS of their process tree, the biggest
  other processes with their owning agent), `park <project> <runId> "<reason>"`
  and `stop <pid> "<reason>"`. The prompt sets policy (sleep agents idle 3h, or
  30 min while memory is short; stop leftovers idle/ownerless for 2h); the guards
  are code. `park` is steer kind `park`, and the DASHBOARD refuses orchestrators,
  /gam pairs, merge resolvers, shell panes, pending permission prompts, attached
  rows, the row someone has open, and any pane that printed in the last 20 min
  (`PARK_MIN_SILENCE`). A parked row drops its PTY like a machine stop, keeps its
  status (Done stays Done), and records run.json `parked {at, reason}`; the boot
  reopen skips it, a message/Enter/focus wakes it, and any live pane clears the
  marker (`wake_parked_rows_with_panes`). `stop` refuses the cleanup's own
  ancestors, the supervisor/dashboards/tailscale, other uids, agent CLIs (park
  them), anything younger than an hour, and anything an agent active in the last
  20 min owns (process tree, or a team member's `--parent-session-id`). Actions go
  to `<rudder home>/cleanup/actions.jsonl`, the last report to `last.json`, and
  each line of it to the supervisor log as `cleanup: ...`. Steer kinds a dashboard
  does not know now FAIL; they used to fall through to typed input, which would
  have sent a park reason to an older dashboard's agent as a prompt.
- **Agent scratch (4.2).** The home's volume had 100+ top-level leftovers
  (`rudder-a10-*`, `.tmp*`) from agents' test runs. Every agent on a Linux home
  now launches with `RUDDER_SCRATCH=/workspace/scratch/<run id>` and `TMPDIR`
  inside it (`with_home_scratch` in `native/src/signals.rs`, `homeScratchEnv`
  for the detached `__worker`), created at each launch. Each hourly cleanup run
  first calls `sweepScratch` (fixed rules, no model): a run's scratch 24h after
  it merged/completed/was cancelled or its run.json disappeared (and nothing in
  it changed for 24h), any scratch entry untouched for 7 days, and top-level
  `/workspace/.tmp*` directories untouched for 24h. Never one in use (the run's
  pid is alive, or a process has it as cwd or names a path inside it in its
  environment or command line), never anything else at the top level, and with
  `~/code` unreadable no run counts as deleted. The same sweep also
  covers the task scratch agents make by hand, `/workspace/rudder-scratch/<task>`
  (100 entries held 48 GB on 2026-11-24: cargo target dirs, clones, jj
  workspaces): an entry untouched for 3 days and not in use goes. A jj workspace
  inside it (up to two levels down) is forgotten first, which keeps a commit
  holding changes in the repo (`jj log` still shows it). One with a source file
  newer than `.jj/working_copy/tree_state` (edits jj has not snapshotted;
  nothing is snapshotted here) keeps the whole entry and is listed under `kept`
  in `last.json`. Before deleting, the sweep opens directories it cannot list or
  write (overlay work dirs): those made `rmSync` fail with EACCES on the same 20
  `.tmp*` dirs every hour.
- **Chat workspaces (`sweepStaleWorkspaces`)**: a workspace under
  `.rudder-workspaces/<group>/` goes, with its `<name>.fork`, once its run is
  missing, merged, failed or cancelled and no file in it was edited for a day
  (`editedSince`: files outside build output plus an overlay fork's
  `.jj/working_copy/upper`; never directories, jj state or `RUDDER.md` /
  `RUDDER_SHARED.md`, which Rudder rewrites in every workspace and which kept
  all of them looking used). Running, paused, completed and closed
  (`.rudder/closed/<id>`) chats are the dashboard's: it closes and deletes
  untouched ones itself (`agent_life.rs`). `.warm` is never touched, and a
  `.fork` goes only with its workspace or once that is gone.
- **Monitors outlive chats and restarts.** On a Cloud home `monitor_create`
  (native `monitors.rs`) refuses a command or stream monitor whose folder or
  named script is in `/tmp`, scratch, a chat workspace or an unsaved part of
  the home folder; two monitors with scripts in `~/.local/share` crash-looped
  after a restart. A monitor's folder defaults to the project's checkout.
- **Chats with unmerged work** (a change main lacks, or finished and waiting
  for a merge) close after `UNMERGED_AGENT_TTL` (a week) untouched instead of
  never (`agent_life.rs`); their changes stay in `jj log`. Work that can't be
  read keeps the chat.
- **An idle checkout follows its branch.** `currentBaseCommit` (new forks and
  the warm builder) uses the default branch when the checkout's `@` is empty
  and `@-` is behind it: releases and isolated workers move `main` from their
  own workspaces, and the checkout stayed on 5.1.19 for three weeks.
- **Warm snapshots (`pruneWarmPools`)**: every project's `pruneWarmSnapshots`
  after the workspace sweep, so a project whose warm builder stopped still drops
  snapshots no workspace mounts. `layersInUse` reads each workspace's
  `.jj/working_copy/lower`, with or without its `.fork`.
- **Tailnet links (`sweepDeadLinks`)**: a `tailscale serve` link whose loopback
  target has had no listener (`/proc/net/tcp{,6}`) for a day is turned off.
  First-seen times live in `~/.rudder/cleanup/dead-links.json`; the preview
  publisher's own ports and links with a non-loopback handler are skipped.
- **Telemetry**: every removal is a line in `actions.jsonl` with a `kind`
  (scratch, task_scratch, workspace, fork, warm_snapshot, link, tool_cache),
  its bytes and reason. `last.json` holds the run's `gc` ({removed, freed,
  errors} by kind); the machine panel's Cleanup section shows the last run and
  the last 7 days (`cleanupSummary`, through `machineStats`); and
  `rudder.home.cleanup.{removed,freed,errors}{kind}` go to OpenTelemetry.
- **Swap at boot (`provision_home_swap`, root-bootstrap.sh).** A home has no
  swap unless it makes one, and without swap the kernel can only evict program
  text, so the same incident thrashed instead of paging idle agents out. Before
  dropping root, a home enables `/workspace/.rudder-swap` (created with
  `RUDDER_HOME_SWAP_MB`, default 4096, only when 4 GB more stays free; 0 turns
  it off). It never follows a link and only reuses a root-owned regular file;
  no account process exists yet at that point.
- **Metrics (`observability/`).** `cloud/worker/telemetry.mjs` (home: memory,
  swap, PSI, disk, RSS by process group, agents by state, supervisor event loop,
  control socket, cleanup runs) and `cloud/src/telemetry.ts` (control plane:
  request latency by normalized route, homes/sails by state, heartbeat age,
  control disconnects per home) push OTLP when `RUDDER_OTEL_ENDPOINT` is set and
  do nothing otherwise. They use `RUDDER_OTEL_*`, never `OTEL_*`, which agents
  would inherit; the supervisor strips both from agents' env. The control plane
  passes them to homes (`homeTelemetryEnv`). Collector, Prometheus, Grafana and a
  dry-run scaler live in `observability/` with a local compose stack; names are a
  contract in `observability/metrics.md`. Not deployed yet.
- **Codex trust on the home (`cloud/worker/codex-trust.mjs`).** The home's
  `~/.codex/config.toml` is the laptop's copy from the vault and is rewritten at
  every boot and vault refresh, so trust given on the home was lost and every
  restart left each Codex agent at "Trust this folder?" (steer refuses to type
  into a menu). After each vault write and before each dashboard spawn the
  supervisor adds a trusted table for each repo under the code dir (real path),
  never touching a table the user wrote.
- **Burst build pool (`cloud/src/builders.ts`, `cloud/worker/builder.mjs`,
  `burst.mjs`).** Per-home builder machines that scale from zero, off unless the
  control plane has `RUDDER_BUILDERS=1`, as set in production. `rudder-burst <command>` on a home asks
  the supervisor's broker (`RUDDER_BURST_SOCKET`, `burst-broker.mjs`; agents
  never see the worker token) for a lease. The control plane reuses a free
  builder (healthy first, then recent repository match, running state and
  last use), creates one while the home
  is under `RUDDER_BUILDERS_MAX_PER_HOME` (default 2), or answers 429 busy. A
  builder serves one lease at a time, so its warm `target/` is a serialized
  build service, never shared by concurrent agents. Defaults: 16 performance CPU,
  32 GB, 100 GB volume, private network only (no Fly services). External
  homes reach the builder through an HTTPS relay bound to the active lease.
  The client
  uploads with rsync over an authenticated HTTP upgrade (`--filter=:- .gitignore`
  plus `--delete`: ignored paths are neither sent nor deleted, which needs GNU
  rsync on the receiver, as in the image), runs the command over a framed
  stream, pulls `--pull` paths back and releases. The builder exits after
  `RUDDER_BUILDER_IDLE_SECONDS` idle (restart policy "no" stops the machine);
  the minute sweep expires leases, stops a builder still running 10 minutes past
  that, and destroys builders unused for `RUDDER_BUILDER_RETAIN_DAYS` or whose
  home is gone. Builder tokens are HMACs of a per-builder salt
  (`RUDDER_BUILDER_KEY`, else `BETTER_AUTH_SECRET`); the machine gets only the
  SHA-256, and a changed key recreates the machine on the same volume. The
  `rudder-burst` skill tells agents when to use it. The home broker
  queues busy requests in arrival order and wakes the next one on release.
  Queue timeout exits 75 unless the caller explicitly allows `--or-local`.
  No pool or a missing supervisor runs locally unless `--remote` is set.
  Portable checks on the allowlist use an hour of in-memory routing decisions
  keyed by a hash of repo, working directory and command. Two successes of at
  most five seconds, each faster than upload, qualify. Slow or failed local
  runs clear the decision. Shell pipelines and artifact pulls stay remote.
  CLI timings show queue, acquisition, upload, execution, pull and lease use.
  Set `RUDDER_BUILDER_USD_PER_HOUR` on the caller to estimate lease compute
  only. Startup, idle time, network and volume charges are excluded. A warm
  machine or repository match does not prove a compiler cache hit. Compare
  `sccache --show-stats` before and after Cargo within one lease for actual
  hits. No timing history is sent to Cloud.
- **Build caches on a Cloud machine.** Agents and the warm snapshot builder
  share `~/.cache/rudder/tool-cache` (on the volume through `persistHomeDirs`):
  npm, pnpm, uv, pip, cargo, Turborepo, Nx and sccache. It never moves: Cargo
  records CARGO_HOME's paths in its fingerprints, so a snapshot built with one
  CARGO_HOME rebuilds every dependency under another (measured: all deps
  recompiled after only CARGO_HOME changed). The supervisor's `cache-env.sh`
  cache (`/workspace/cache/build`) is separate and only holds downloads. The
  worker image ships a pinned sccache, so every Rust build there goes through
  one read-write sccache server per machine (`src/tool-cache.ts` explains why
  not read-only). Each
  agent and the warm builder (always at `.warm/build`, where it mounts the
  snapshot it builds) pass their build directory as `SCCACHE_BASEDIRS`
  (sccache keys hold absolute target paths), so crates compiled in one
  workspace hit in another. Incremental compiles (a crate's own debug build)
  are never cached; dependencies and release builds are.
  Only burst builders add Cloud's remote sccache tier (`remoteSccache`): their
  paths differ from the home's, so neither can use the other's entries, and a
  home keeps its disk cache.
- **`/sync cloud` also shows the agents.** After syncing it lists the cloud's agents for
  the repo (needs you / working / done, from the home's last state) and the laptop's
  still-running movable agents; `/sync move` hands those over through the same
  pause-then-move path as `H` (`request_move_all_home`).
- **The phone answers prompts like the Claude app** (`native/src/permission_hook.mjs`,
  `cloud/worker/asks.mjs`). On the home runtime every Claude agent's settings get a
  `PermissionRequest` hook (timeout a day). Claude shows its own dialog WHILE the hook
  runs and takes whichever answers first (measured on 2.1.302), so the terminal still
  works. The hook writes `<signals>/<run>.asks/<id>.json`; the supervisor lists it as
  the agent's `asks` (kind permission / question / plan); `POST /api/app/answer`
  writes `<id>.answer.json`, which the hook prints as the decision. Approvals:
  allow, allow always (`updatedPermissions` = Claude's suggestions), deny + reason.
  Questions (AskUserQuestion, bypass mode included): allow with `updatedInput.answers`
  keyed by question text, multi-select joined ", "; the card shows an option's
  `preview` (the picked one's, the first one's until then). Plans (ExitPlanMode):
  Claude IGNORES a hook allow for a plan but takes deny + message as "revise", so
  approve is the key `1` and revise is a deny. A deny's message reaches Claude as a
  bare error result, so it is worded as the user's ("To tell you how to proceed, the
  user said: ...", Claude's own words for the terminal's revise): unattributed, haiku
  took a revision for an error and kept its plan (2.1.327). Claude does not cancel a
  hook whose dialog was answered in the terminal: the hook watches the transcript for
  the call's `tool_result` (or an interrupt) and withdraws. The app's stop-square
  sends Esc (interrupt the turn, not the agent).
- **Codex prompts come from its rollout** (`codexAsks` in `cloud/worker/asks.mjs`).
  No hook covers them (measured on 0.170). Workers run with approvals off, so Codex
  asks three ways. `request_user_input_async`, offered in every mode, is the one a
  worker uses: the turn goes on and the questions wait in the pane's "Queued follow-up
  inputs" until each gets a reply (a user message `<send_user_message_question_reply>`
  whose `questionItemId` names the call and question) or the turn ends, which closes
  the pane. In Plan mode, `request_user_input` blocks the pane until its
  `function_call_output` or a turn end, and a plan (`item_completed` of type Plan,
  then `task_complete`) waits on "Implement this plan?" until the next `task_started`
  or a mode change. Esc on that menu, "No, stay in Plan mode", a resume and "Yes,
  clear context and implement" write nothing to the rollout, so the plan is a card
  only while run.json `codexPlanMenu` is true: the dashboard sets it while the
  pane's live screen shows the menu (`poll_codex_rollouts`). None survive the process.
  The answer is keys in the pane (`codexAskSteps`): Down to the option and Enter per
  question; text of your own is a `paste:<hex>` key (a bracketed paste,
  `remote_input_bytes`) on the entry after the options ("None of the above" in Plan
  mode, "Other" for async). Async questions sit behind the main prompt: one write of
  Shift+Right (back out from any question) and Shift+Left (the first question), then
  the answers in one more write; keys in the same write as that Shift+Left move the
  highlight but Enter does nothing, and each answer wakes the model, so the answers
  go together. Approve is `1`; revise is Esc, then the text as a normal message (in
  one write, Esc and the paste read as Esc plus a literal `[200~`). Known gap: an
  async question skipped in the terminal (Ctrl+]) writes nothing, so its card stays
  until the turn ends.
- **A remote message is never typed into a menu.** The phone once "delivered" two
  messages into Claude's `/config` search box. `terminal_composer_blocked` (detect.rs)
  reads a menu's or permission prompt's key hints off the bottom rows, and the steer
  path refuses with the reason instead; the phone shows it on the failed bubble.
- A task typed on the phone gets its row at once (the dashboard no longer waits on a
  workspace title). `.rudder/pending-tasks.json` is read only for dashboards that
  still write it, and entries over a minute old are ignored as leftovers. The title
  call runs `claude -p` without the user's settings, hooks, plugins, MCP or tools
  (~2s faster), falling back to the plain call on an older CLI.
- `/model` in the phone's task box opens a picker fed by `rudder __models` and sends
  `/model <agent> <model> [effort]`. The supervisor builds the list at start, every
  10 minutes and within a minute of a new claude or codex binary or a new model
  list in Codex's cache; the app keeps the last list on the device and opens on it.
- **Photos and files from the phone.** `POST /api/app/upload?workspace=&name=` takes
  the raw bytes (25 MB cap, refused on `Content-Length` before reading so the phone
  gets a 413 and not a reset), holds them in memory for at most 5 minutes, and asks
  the supervisor over the control socket (`upload` rpc) to pull them once from
  `GET /api/rudder/home/<id>/uploads/<upload>` with its worker token (bytes never
  ride the control socket, same as move bundles). The file lands in
  `<repo>/.rudder/uploads/<YYYYMMDD-HHMMSS>-<name>` and the message goes out with
  an `Attached files:` list of those paths, which the agent reads with its own
  tools; the app turns that list back into chips. The clip opens a menu (Photos,
  Camera, Files) where each goes straight to its picker. WebKit's file input
  cannot do that for Photos (anything accepting images gets WebKit's own Photo
  Library / Take Photo / Choose Files menu first), so the iOS shell from 1.0.2
  (build 4) answers a `pick` message with native pickers (`AttachmentPicker.swift`:
  PHPicker, no permission, HEIC delivered as JPEG; the camera; the document
  picker) and hands the bytes back as base64 through `window.rudderPicked`
  (`RUDDER_NATIVE.picker`). Without it a file input stands in; on iOS Files uses
  `accept="application/octet-stream"`, which makes WebKit skip its menu while
  still allowing every type. Desktop skips the menu. Shells before 1.0.1 have no
  `NSCameraUsageDescription` (a camera pick crashes them), so their menu offers
  Files only and says to update.
- **Pasting from the laptop into a cloud agent (`src/paste-bridge.ts`, 3.3.1).** An agent
  on the home reads the HOME's clipboard and disk, so Claude Code's Ctrl+V found nothing
  (xclip, no clipboard) and a dropped screenshot was a `/Users/...` path that does not
  exist there. The `rudder cloud` client looks at each input chunk before it goes up:
  Ctrl+V (0x16 or kitty `\x1b[118;5u`) with files or an image on the LOCAL clipboard
  (JXA over NSPasteboard: Finder files first, then an image as PNG, ~60ms), or a paste
  made ONLY of existing local files (quoted, backslash-escaped, `file://`), is uploaded
  through `/api/app/upload` into `<repo>/.rudder/uploads` and replaced by a bracketed
  paste of the cloud paths. Claude Code turns a pasted image path into `[Image #N]`
  (checked on 2.1.302), and the dashboard's task box does too (`pasted_image_path`).
  Anything else passes through unbuffered; keys typed during an upload wait behind it
  so order holds; a failed upload sends the original bytes and shows the reason.
- **A compacted conversation is one marker, not a user message.**
  `transcripts.mjs` turns Claude's `compact_boundary` + `isCompactSummary` entry and
  Codex's `compacted` line into a `{role:"system", kind:"compact"}` message carrying
  `{trigger, preTokens, summary}` (preamble and "continue from where it left off"
  trailer stripped). The app renders it as a divider ("Context compacted · 367k
  tokens summarized") that expands to the summary, and recognizes the old shape (a
  user message starting "This session is being continued...") from workers that
  predate it.
- **Add project** is two tabs: "Open a repo" (search, owner chips, Open/Added per
  row) and "New repo" (an owner list with your account and every org, a live
  name check that says the exact `owner/name` it will create or that it already
  exists, Private/Public). The last owner and filter are remembered per device.
- **Signing Claude Code and Codex in from the phone** (`cloud/worker/logins.mjs`,
  `ios/App/AgentLogin.swift`). The home screen has a row per agent CLI under the
  machine card (Signed in · account · plan, Login expired, Not signed in) fed by
  `home.credentials` (now with `plan`) and `home.logins` (the in-flight sign-ins,
  public view only: no urls or codes). Sign in (`POST /api/app/login/start`, rpc
  `loginStart`) runs the CLI's own login on the machine in a pty with `BROWSER`
  pointed at a script that writes the authorize url to a file: `claude auth login
  --claudeai` (its callback is `http://localhost:<random port>/callback`) or
  `codex login` (`127.0.0.1:1455/auth/callback`). The iOS shell (1.0.2 build 5,
  `RUDDER_NATIVE.login`) opens that url in ASWebAuthenticationSession (Safari's
  cookies, so a signed-in user only taps Authorize) and listens on the PHONE's
  loopback at the same port; the redirect lands there, the query goes back through
  `window.rudderAuthorized` and `/api/app/login/finish`, and the machine checks the
  `state` and replays the GET against the CLI's own server. Nothing to copy. A
  wrong state is refused before the replay (Claude's CLI aborts on one). Without
  the shell, or when the listener fails, Claude falls back to its paste-a-code page
  (`code\r` typed into the pty) and Codex to `codex login --device-auth` (the app
  shows the code and polls). `ANTHROPIC_API_KEY`/`CLAUDE_CODE_OAUTH_TOKEN` are
  removed from the login's env so the CLI does not sign in with a key instead. An
  account with no machine sees "Create my cloud machine" (`/api/app/wake` creates
  one), and Sign in on a machine that is not up yet waits for it (503 retries).
  GitHub comes from the vault: the laptop's, or the phone's own Connect GitHub
  (next bullet).
- **Phone and laptop, one sign-in (new-user onboarding).** `rudder login`'s device
  login now carries a single-use `userCode` (`K7P-4QX`, the pairing alphabet, dies
  with the 5 min login) and an `approveUrl` (`/app/approve?code=`). On a terminal
  the CLI prints the code and a QR of that url (`src/qr.ts`, a dependency-free
  encoder checked against libqrencode in `tests/qr.test.mjs`) and opens the
  browser only on Enter; without a terminal it opens the browser as before. The
  phone's "Sign in a computer" (Settings, the "Use Rudder on your computer" card,
  or the QR, which waits in localStorage through a sign-in) calls
  `/api/app/computer/lookup` (shows the hostname the CLI sent) then `/approve`,
  which issues the CLI token on the PHONE's account (verified email only, like
  `/cli/approve`). Any answer burns the code; a deny makes the poll return
  `denied` and the CLI then stops instead of falling back to `gh auth token`.
  Wrong codes: 10 per minute per account and per address. After login (and from
  `rudder doctor`), on a TTY only, `src/onboarding.ts` offers to install Claude
  Code / Codex when neither is present and runs their own login, offers the
  login when installed but signed out, and lists the cloud repos with the
  `rudder cloud sync <name>` hint. It never copies agent logins from the vault
  (refresh-token rotation signs one side out). **Connect GitHub from the phone**
  runs GitHub's device flow on the control plane (`/api/app/github/start|poll|
  cancel`, scope `repo read:org workflow`, the same `RUDDER_GITHUB_DEVICE_CLIENT_ID`
  as the CLI fallback, which today is the GitHub CLI's public OAuth app) and
  stores `GH_TOKEN` (source `phone`) in the vault, then re-sends the home's repo
  list so the supervisor re-reads the vault and re-checks credentials. Needs
  `RUDDER_SECRETS_KEY`; without it the route says so (503). `/api/app/state`
  carries `github: {connected, source}` from the vault so the app knows even
  while the machine sleeps. The home screen's "Get set up" card (GitHub, an agent
  login, a repo) hides once all three are done and stays hidden
  (`rudder.setupDone`); a never-connected GitHub is a setup step there, not a red
  machine-card error.

- **The morning digest (`cloud/src/digest.ts`, `cloud/worker/digest.mjs`).** At 9:01
  in the account's time zone (the app sends `X-Rudder-Timezone` on every state poll,
  kept in `rudder_account_prefs`; default America/Los_Angeles) `sweepDigests` (every
  `RUDDER_DIGEST_SWEEP_MS`, 60s; `RUDDER_DIGEST=0` off) asks the home machine's
  `digest` rpc what every open project's agents did since the previous digest (run.json
  records: started, your messages, finished, merged, pushed, PR, deployed), groups it
  by project with a timeline, and stores one row per local day in `rudder_digests`
  (about two months kept). A sleeping home is woken for it until noon; after that the
  app's `GET /api/app/digest?live=1` finishes it. When the digest was the only reason
  the home woke (`digestWakes`: no use since, no agent activity, no routines or
  monitors, current image), the idle sweep stops it about `RUDDER_HOME_IDLE_UPDATE_MS`
  after the wake instead of after `RUDDER_HOME_IDLE_MS`; any doubt, including a
  control plane restart, keeps the usual idle time. The app leads with the newest digest
  (`state.digest`), `/app/digest[/<id>]` shows it by project, and "So far today" is the
  live, unstored window. The iOS shell schedules a repeating 9:01 local notification
  (`DigestReminder.swift`, turned on from the digest screen, `RUDDER_NATIVE.digest`);
  tapping it opens `/app/digest`. Its text is fixed: a local notification cannot carry
  the day's headline.
- **Talking to Rudder (phone and CarPlay, `cloud/src/voice.ts`).** The phone holds
  the audio and speaks to OpenAI's realtime model directly over a WebSocket
  (`VoiceAssistant.swift`: AVAudioEngine with voice processing for echo
  cancellation, pcm16 24 kHz both ways, barge-in truncates the playing item), with a
  2-minute client secret (40 an hour per account, `RUDDER_VOICE_MINTS_PER_HOUR`) from `POST /api/app/voice/session`. That route configures
  the WHOLE session (instructions with a snapshot of the account's projects and
  agents, semantic VAD, far-field noise reduction, input transcription for
  captions, the tools), so the app sends no config of its own and the prompt and
  tools change with a control-plane deploy, not an App Store build. A 400 from the
  mint is retried without the extras (noise reduction, transcription). Every tool
  call is relayed to `POST /api/app/voice/tool` and run here against the home
  machine with the same RPCs as the app's buttons (overview, agent detail with its
  transcript tail, message, task, answer a permission / questions / plan,
  interrupt = Esc, stop / merge / delete, find and open repos, end). Spoken names
  resolve by word overlap (`resolveProject` / `resolveAgent`); no name means the
  one that needs you; ambiguity goes back to the model as a question. Decided with
  the user: act without spoken confirmation, EXCEPT delete (2026-10-20, after a
  call deleted the wrong agent): `agent_action` delete without `confirmed: true`
  returns "ask the user", naming the agent. Voice acknowledges the destination
  and receipt without repeating the dictated message. Follow-ups use the run
  from the task receipt or a unique recent matching task. After 1.5 seconds
  the user hears that the message is on hold. Delivery waits up to three minutes.
  The read-only `get_briefing` tool summarizes the fleet or one project and
  separates requests for attention from review, merge and finished work.
  Only the top item and a count of other updates are announced. Ask for details
  with `get_agent` or the full list with `get_overview`. The call and Watch
  handlers keep lifecycle diagnostics free of transcripts and tool payloads.
  Transcription is pinned to `RUDDER_VOICE_LANGUAGE` (default `en`; road noise
  was captioned as Korean). Env: `OPENAI_API_KEY` (or
  `RUDDER_OPENAI_API_KEY`, 503 without), `RUDDER_VOICE_MODEL` (default
  `gpt-realtime-2.1`), `RUDDER_VOICE` (`marin`), `RUDDER_VOICE_TRANSCRIBE_MODEL`
  (`""` turns captions off). CarPlay (`CarPlaySceneDelegate.swift`) is a list
  (Talk to Rudder, then what needs you) that presents `CPVoiceControlTemplate`
  while a conversation runs; it only appears once Apple grants the
  `com.apple.developer.carplay-voice-based-conversation` entitlement (iOS 26.4+)
  and the App Store profile carries it, since signing takes entitlements from
  the profile.
- **Voice benchmarks.** The worker image compiles the same Voice and status
  modules as Cloud. Every Self-RSI tick runs `scripts/self-rsi-voice.mjs`
  against a synthetic home. Its fixed checks measure routing, receipts,
  prioritization and brevity of tool text. A missing module has unavailable
  coverage. Failed cases go to product review. A worker image build stops on
  failure. The optional `cloud/scripts/voice-smoke.mjs` uses paid realtime
  audio on synthetic inputs and leaves its recordings in the developer's test
  directory. Only scored checks and build and model identifiers enter the
  separate `voice.realtime` series.
- **Calling Rudder (`cloud/src/voice-call.ts`).** A phone number for the same
  assistant, because a phone call works through CarPlay in any car today while the
  CarPlay voice template waits on Apple. Twilio number -> Elastic SIP trunk whose
  origination URI is `sip:<openai project id>@sip.api.openai.com;transport=tls` ->
  OpenAI posts a signed `realtime.call.incoming` webhook to `POST /api/voice/call`.
  The server checks the Standard Webhooks signature (`RUDDER_VOICE_CALL_WEBHOOK_SECRET`,
  the `whsec_` from the OpenAI project's webhook; unset = 503, fail closed), maps the
  `From` number to an account (`RUDDER_VOICE_PHONES="+14255550100=<account id>,..."`),
  refuses a call whose `X-Twilio-VerStat` is present and not `TN-Validation-Passed-A`
  (caller id can be spoofed), counts it against the voice rate limit, and accepts with
  `voiceSessionConfig({sip: true})` (no audio formats, SIP negotiates them) and the
  `call` surface's instructions. It then drives the call over
  `wss://.../v1/realtime?call_id=` exactly like the phone's loop (one response at a
  time, never over the user, tool batches in order, live updates in quiet moments) and
  hangs up after the goodbye (`output_audio_buffer.stopped`, 6s cap), after 3 idle
  minutes, or at 30 minutes. Audio never touches the control plane.
  **A deploy does not end a call.** OpenAI keeps the SIP call up when our socket
  drops (seen: a deploy killed Rudder's side 7 minutes into a call and the line
  stayed open, toolless, for 6 more). Each live call is a `rudder_voice_calls`
  row (persisted to S3 with the rest of the state on shutdown). On SIGINT the
  server tells each caller it is restarting (`VoiceCallControl.notice`, then 3s,
  `kill_timeout = "10s"` in fly.toml) and keeps the rows; the next server reads
  them AT BOOT (`voiceCallsAtBoot`, so a call answered meanwhile is not joined
  twice), reconnects to `?call_id=` without accepting again (`resume: true`), and
  tells the model it is back and to re-check anything in flight. A call that
  ends normally deletes its row.
- **Twilio's side of the phone line (`cloud/src/twilio-watch.ts`).** Rudder only hears
  about a call once OpenAI's webhook arrives, so a call Twilio failed to route, or one
  OpenAI never handed over, used to leave no trace. With `TWILIO_ACCOUNT_SID` +
  `TWILIO_AUTH_TOKEN` (or `TWILIO_API_KEY` + `TWILIO_API_SECRET`) set as Fly secrets,
  the control plane polls Twilio's Calls and Monitor Alerts every
  `RUDDER_TWILIO_WATCH_MS` (30s) and logs `twilio call <sid tail>: <status> ... rudder
  <tag>: <verdict>` and `twilio alert <code> ...` into the same stream as the
  `voice call` lines (`flyctl logs -a rudder-cloud-control | grep -E "voice call|twilio"`).
  Each finished Twilio call is joined one-to-one with the nearest Rudder call record
  (`noteVoiceCall`, 45s window) and gets a verdict; anything but `ok` (never reached
  Rudder, refused, failed, under 5s) is a warning. The first poll is a baseline, never
  news; caller numbers are masked to their last four digits. `GET
  /api/admin/voice/calls` (admin only) returns the joined list. In memory only: a
  restart forgets the joins, the Fly log keeps the history.
- **Developing Rudder on the home machine.** Rust is not in the worker image; the
  supervisor installs it once onto the volume (`~/.cargo`, `~/.rustup`, persisted
  like `~/.claude`) in the background on first boot, and agents get
  `~/.cargo/bin` on PATH. The dashboard there runs the installed `/opt/rudder`, so
  editing `~/code/rudder` never breaks the session doing the editing.
  The AWS CLI v2 and the Session Manager plugin install the same way
  (`/workspace/tools/bin`, on agents' PATH), so SSH-over-SSM works with the
  vault's `~/.aws`; `rudder cloud` offers to refresh `~/.aws` when the laptop's
  copy changed, and the doctor compares the AWS principal (ARN) too.
  The Vercel and Netlify CLIs install there too. Netlify's login is the
  laptop's (vault: `~/.config/netlify/config.json` + `NETLIFY_AUTH_TOKEN`);
  Vercel's is the cloud's OWN device login, kept in
  `~/.local/share/com.vercel.cli` on the volume, because Vercel rotates the
  refresh token and a shared copy signs one side out (an OAuth CLI token
  also cannot mint a classic token: 403). Namecheap has no API access set up.
  Go installs the same way (latest stable from go.dev into `/workspace/tools`,
  `~/go` persisted). The IMAGE itself carries what a fresh project expects so
  agents never stop to install basics: build-essential, cmake, pkg-config,
  libssl-dev, python3 with pip/venv (`PIP_BREAK_SYSTEM_PACKAGES=1`), uv, bun,
  pnpm, jq, ripgrep, fd, sqlite3, psql, redis-cli, git-lfs, zip/xz/bzip2, tmux,
  htop, vim-tiny. Small and universal goes in the image; big or fast-moving
  toolchains (Rust, Go, cloud CLIs) go on the volume, so they survive a stop
  without bloating every boot. `RUDDER_HOME_TOOLCHAINS=0` skips the volume ones.
  `rudder cloud home stop` refuses to run on the home machine itself
  (`RUDDER_CLOUD_RUNTIME=home`): it would end every agent there, the caller
  included. Restart it from a laptop or the phone. iOS/Xcode and signing stay
  local.

### 9.8.2 The web app, orgs, Slack, and the Mac app (2026-10-20)
Decided with the user: the TUI stays for power users, but the front door is the
WEB app (`cloud/app/`, served at `/app`; rudder.exla.ai `/login` and Get started
redirect there). It is deliberately simple: an agent panel and an orchestrator
(plan) panel, a model picker instead of typing `/model`, no god's view. The Mac
app is the same web UI in a native shell plus local abilities. Agents always run
on the user's own Claude Code / Codex subscription.
- **`:has()` in the app's CSS.** Never end a `:has()` rule in `*` or a bare tag
  (`.a:has(.b) span`): Chromium then restyles the whole page on nearly every DOM
  change. Put a class on the element the rule styles.
- **The tour** (`cloud/app/tutorial.js`, `tutorial.css`): the one first-run flow.
  The first home screen on a device opens it once (localStorage `rudder.tourSeen`,
  cleared on sign-out); Settings > Show the tour reopens it. Five or six steps,
  each a small scripted copy of the app's UI; the shortcuts step adds Cmd+T in
  the Mac app. The last step links the other ways in, minus the one in use:
  Download for Mac (browser), the iPhone app (not on iOS) and the CLI install
  line (`download_mac_clicked`, `phone_link_opened`, `install_cli_copied`).
  Fires `tutorial_viewed`, `tutorial_step`, `tutorial_completed`,
  `tutorial_skipped` (step numbers only). The old server surface picker
  (`rudder_onboarding`) is gone; its table is unused.
- **Orgs** (`cloud/src/orgs.ts`): roles `admin` (adds/removes people, changes
  roles, connects integrations) and `member`. Invites are single-use links
  (`/app/join/<token>`, hash stored, 7 days, optional email lock); nothing sends
  email. An org always keeps one admin (409 otherwise). Membership shares the
  org's integrations and a read-only view of each other's agents (next bullet),
  never machines.
- **Team view and private agents** (`cloud/src/team.ts`, `cloud/app/team.js`):
  `GET /api/app/team[?org=]` lists your org-mates (not you) grouped by person and
  project, built ONLY from the in-memory home state (`homeProjects`), so a sleeping
  machine shows its last state as "Asleep" and looking never wakes or touches it.
  Agent fields are a whitelist (title, status, phase, backend, model, ask KIND,
  updatedAt; never task, lastMessage, remoteUrl or ask content).
  `GET /api/app/team/transcript?member=&workspace=&run=` proxies the owner's
  `transcript` RPC only when viewer and owner share an org, the run is in the
  owner's reported state and it is not private, and only while the owner's
  control socket is open (else 503 `{asleep}`); every miss is one 404. The web
  app opens it as `AgentScreen(..., { member })`: no composer, prompts, terminal
  or menu. Writes stay owner-only: send/task/upload/keys/answer/pin/action/screen
  and visibility all resolve the workspace through the CALLER's account
  (`requireHomeRepo`), and `tests/cloud-team.test.mjs` proves a teammate gets
  404 on each with nothing reaching the owner's machine. Visibility is
  `team` (default) or `private`, set by the owner (`POST /api/app/visibility
  {workspace, run, visibility}` or `{workspace, newAgentsPrivate}`), stored in
  `rudder_agent_visibility` keyed by home-repo workspace id + run id (`run_id
  "*"` = the project default), NOT in run.json: the dashboard owns that file and
  the answer must hold while the machine sleeps. Turning the project default on
  pins every known agent `team`; each agent first seen afterwards is pinned
  `private` in the same tick its state lands (`pinNew`). A private agent reaches
  teammates only as `{id, private, status, asking, updatedAt}`; its own row in
  `homeProjects` carries `visibility` so org Slack channels get "Private agent"
  instead of its title (the personal channel still gets the title), and the
  voice overview lists only teammates' non-private live agents, read only.
- **Analytics** (`cloud/src/product-analytics.ts`): `POST /api/app/event` with a
  whitelist (`PRODUCT_EVENTS`), the same PostHog project as `src/analytics.ts`,
  anonymous (sha256 of the account id), props sanitized. `screen_viewed`
  {screen} is each screen a client moves to, counted once the account's state
  has loaded and never for a redraw, so the three clients can be compared
  screen by screen. Every app event carries `platform`, `app_version` and the
  visit's `session_id`; `session_started` {trigger} and `session_ended`
  {duration_s, screens} bracket each time the app is in front, and
  `client_error` {kind: network_offline|api_5xx|js_error, route, status} is a
  request or script that failed, with the route's shape (`routeTemplate`) and
  never the error's text. Server-side events (org_*, integration_*,
  `task_started` {via app|slack}, `message_failed` {code}) are captured by the
  modules themselves with the request's platform; the client must not resend
  them. A refused sign-in is an anonymous `signin_failed` {provider, platform,
  reason}; the iPhone app sends its own first open and sign-in steps, since
  its web view loads only after sign-in. The server also
  counts what every client does at the route, so web, Mac, phone and voice are
  covered at once (`SERVER_ONLY_EVENTS`, which `/api/app/event` refuses):
  `app_active` (once per account, UTC day and platform, never from a passive
  poll), `message_sent`, `prompt_answered`, `agent_action` {action},
  `plan_approved` {via app|voice}, `agent_branched` {prompted},
  `message_edited`, `agent_pulled`, `voice_session_started`
  {surface}, `voice_tool_used` {tool, ok, surface: phone|carplay|call} (the
  `onTool` hook on `VoiceContext`), `voice_call_started` / `voice_call_ended`
  {duration_s}, and `app_error` {route with ids replaced, status} for a 5xx on
  `/api/app/*`. The client sends `X-Rudder-Platform` (browser, mac, ios) on every
  call and `track()` stamps `platform` itself. PostHog's `source` property is
  always "app", so event props use `via`.
- **Slack** (`cloud/src/integrations.ts`, `slack-app.ts`):
  per org (admins connect) or personal. OAuth tokens sealed with AES-256-GCM under
  a key derived from `RUDDER_SECRETS_KEY` (no key: connect is 503). Slack posts to
  the chosen channel when an agent needs you / is ready / failed (first state per
  account after a restart is a baseline), and `/rudder` (`link`, `status`,
  `projects`, `<project> <task>`) works for Slack users linked to an account.
  Env: `RUDDER_SLACK_CLIENT_ID/_SECRET/_SIGNING_SECRET`. Slack app: redirect
  `<base>/api/integrations/slack/callback`, slash command URL
  `<base>/api/integrations/slack/commands`, bot scopes chat:write,
  chat:write.public, commands, channels:read, groups:read, im:write, public
  distribution on. The older env-only shared-channel glue (`slack.ts`, `/api/slack/events`) is
  untouched and separate.
- **No built-in Linear** (removed 2026-11-18): people file and update Linear
  issues themselves through the Linear tool (an MCP connector) in their agent.
  Old `rudder_linear_*` tables in existing databases are left in place and
  unused.
- **Plans on the phone/web**: the supervisor reads `.rudder/graph.json` and
  `.rudder/plan-queue.json` (`cloud/worker/plan.mjs`, re-read on mtime) into each
  project's `plan` in home state; `homeProjects` passes it through. Approve is a
  steer kind, not a chat message: `POST /api/app/action {action:"approve", plan}`
  -> home `action` -> steer `{kind:"approve", taskId:<plan id>}` ->
  `deliver_approve_request` -> `approve_planned_queue_for` (empty id = the one
  waiting plan; several waiting = refused).
  The voice assistant (app, CarPlay, phone number) sees the same plan: the
  overview says "plan waiting for approval", a newly waiting plan is a live
  update once, and `launch_plan` sends the same approve (words from the
  request pick between several; never confused with an agent's own
  ExitPlanMode plan, which stays `answer_prompt`).
- **Pull an agent to a laptop** (`rudder cloud pull <run> [--json]`,
  `src/cloud-pull.ts`; route `POST /api/rudder/home/pull`; home RPC `pull` runs
  `rudder __pull-export`). A COPY: the cloud agent keeps running. One-agent move
  bundle (commit incl. uncommitted edits, run.json, transcript) through a one-shot
  sync blob, adopted as a paused row in a local jj workspace. Never creates a home.
- **Mac app** (`mac/`, XcodeGen, Developer ID + notarized DMG, not the App Store
  because it runs the local `rudder` CLI): WKWebView on `/app` with
  `RUDDER_NATIVE.platform = "mac"`, Keychain token, notifications, Dock badge, a
  menu bar count of what needs you (polls `/api/app/state?passive=1`, which never
  wakes or touches the home: keep it that way), and "Open a copy on this Mac"
  (`openLocal` -> `rudder cloud pull`). Bridge contract in `mac/README.md`. The
  DMG is served from `rudder.exla.ai/download/mac` -> the latest GitHub release
  asset `Rudder.dmg`.
- **Agent status: one rule, stamped on every agent** (`cloud/worker/agent-status.mjs`,
  `cloud/src/agent-status.ts`). The supervisor reads each run.json into a status
  word plus raw facts: `status` (working / waiting / review / done / paused /
  failed / stopped / merged / orphaned), `phase`, `attention`, `asks`,
  `conflict`, `notInTrunk`, and `pr: {state, number, url}` (state from the
  dashboard's `publish.observedState`; null on dashboards that do not write it).
  A running record reads `paused` while the repo's dashboard is not running and
  `orphaned` when its `process.pid` is dead, so a dead dashboard never shows
  Working (and `activeAgents`, which holds off idle updates, counts only real
  work). `delivery blocked` is `failed`; a merge whose change left trunk is
  `review`, not `merged`; a merged PR is `merged`. The control plane then stamps
  `needsYou` + `reason` in `homeProjects`, and every surface (web, Mac menu bar
  and Dock, team view, voice, Slack) reads those two fields; nothing re-derives
  needs-you. Needs you = a prompt (`permission` / `question` / `plan`), a stopped
  turn (`input` / `interrupted` / `error`), `conflict`, `not-in-trunk`, missing
  delivery proof (`delivery`), `delivery-blocked`, or `failed`. Finished changes
  awaiting review or merge carry `reason: "review"` or `"merge"` with
  `needsYou: false` and have their own Review queue. An open or draft
  PR by itself needs no action. A conflict still needs you with a PR open.
  The app labels by reason ("Needs approval", "Needs your reply", "Review plan",
  "Resolve conflict") and by PR ("PR open", "Draft PR", "PR merged").
- **A sleeping home's state is a memory.** `homeStates` keeps the socket that
  delivered each state; it is live only while that socket is the open control
  socket (`homeStateLive`). Otherwise working / starting / waiting rows are served
  as `paused` with `stale: true` and `lastSeen` (ms), their prompts dropped (the
  hooks died with the machine), and the project carries `live: false` +
  `stateAt`; the app shows "Paused · last seen 5m ago". On SIGTERM the supervisor
  stops the dashboards and publishes one last state (rows read Paused) before
  exiting. Slack holds a first needs-you for 2.5s (`NEEDS_DEBOUNCE_MS`) so an
  interrupt's blip is not posted.
- **All agents** (`cloud/app/all-agents.js`, `cloud/worker/coordinator.mjs`,
  2026-11-18): the button at the top of the sidebar (phone: the home top bar)
  opens one chat that talks to every agent in every project. It is an ordinary
  Main agent (`/main <message>`) in a hidden local project, `rudder-all-agents`
  (slug `~rudder/rudder-all-agents`, `isCoordinatorRow`), so chat, transcript,
  model picker, prompts and edit work unchanged. The server leaves that row out
  of every project list (`homeProjects(home, { coordinator: true })` is the
  app's `state.coordinator`; `rudder cloud list`, attach and sync skip it) and
  the supervisor leaves it out of the digest. At each start the supervisor
  writes the project's CLAUDE.md/AGENTS.md (the coordinator's instructions) and
  registers the `all_agents` MCP server for that project only: `.mcp.json` +
  `.claude/settings.json` for Claude, `.codex/config.toml` for Codex (trusted
  projects only; it forwards `RUDDER_SCRATCH`), all git-excluded. The server is
  `coordinator-mcp.mjs`, a stdio proxy to `$TMPDIR/rudder-all-agents.sock` in
  the supervisor, which holds the tools: `list_agents`, `read_agent`,
  `send_message`, `interrupt_agent`, `start_agent`, `answer_prompt`,
  `wait_for_events`. Every write goes through the supervisor's own RPCs
  (`send`, `keys` esc, `task`, `answer`), that is the owning project's steer
  inbox, so each dashboard stays the one writer and scheduler of its agents.
  `wait_for_events` diffs agent snapshots every 1.5 s (finished, failed,
  stopped, started, needs you) for up to 15 minutes, and returns early when the
  caller's own `lastUserInputAt` moves (the caller is the basename of its
  `RUDDER_SCRATCH`, the run id), so a message typed into the chat is read at
  once. `tests/coordinator.test.mjs` covers the event diff, the early return
  and the MCP round trip.
- **Not built yet**: the cloud agent using the Mac as a runner (xcodebuild /
  simulator on the user's Mac on the agent's behalf), and org-level shared
  credentials / SSO. The Mac app's Sparkle updates are in `mac/README.md`.

### 9.9 Known limitations (current state, not action items)
Documented so they are not rediscovered: workspace re-use ignores a newer snapshot with
the same fingerprint; migrated-agent fresh-prompt fallback is silent on a corrupt
`run.json`; deleting a workspace SQLite row can orphan its Fly volume; worker tokens
(`rdrw_*`) and Rudder CLI tokens never expire/rotate; an expired presigned URL can hang
silently if the snapshot-url endpoint is unreachable; BYOC has no crash timeout (can sit
"running"); OAuth reconfig has no rollback; attach-during-restart replays the pre-pause
buffer (a client then asks for a repaint, which a worker image older than 3.1.11 ignores);
`includeRudderState` copies all `run.json` with no pruning. The cloud path is
functional but less battle-tested than the local dashboard; treat it as beta.

---

## 10. Models and effort

- `src/models.ts`: model discovery for the app's model pickers (`rudder __models`,
  `{ current, harnesses: [{ id, label, account, models }] }`). `HARNESSES` is
  the one list of harnesses: each row names the harness (backend id, label,
  sign-in), its catalog provider, its CLI's own list (`listed`), how its ids
  parse into family and version, its tier order and its effort levels. The app
  shows one section per row in that order (`cloud/app/model-picker.js`), so a
  new harness is a new row there plus its backend in the dashboard. A section
  lists exactly the CLI's own models for this account: Claude Code's headless
  `initialize` answer (aliases, display names, `supportedEffortLevels`) or
  Codex's `~/.codex/models_cache.json` (`supported_reasoning_levels`). The
  catalog (models.dev cache, provider APIs, Claude project models, all written
  to `models-dev.json` for the dashboard) adds detail lines and prices, never
  rows. Rows read the name and then the version (the CLI's display name:
  "Opus 5.5", "Sol 6.1" for "GPT-6.1-Sol", "Opus 5.5 · 1M") and carry `efforts`:
  the CLI's levels that the dashboard also passes (`effort_options_for`). Rows
  sort by the version read from the id, highest first; within one version by
  the harness's tiers: Claude Code's own family order (Opus, Fable, Sonnet,
  Haiku), Codex's families by catalog price (Astra, Sol, Terra, Luna; Codex's
  own order leads with its recommended model). Claude Code aliases close the
  section under "Always the newest", each named and sorted like the model it
  stands for ("opus" reads "Opus 5.5"). No model names or orders are
  hard-coded. Agent rows and chips read "Codex · Sol 6.1" from the same list
  (`agentModelLabel`).
- Claude Code's list is also merged into the catalog: every model and alias it
  lists gets `efforts` (exactly its levels, empty for none; a dated id also sets
  its undated twin), and a model only Claude Code knows gets an entry. The
  dashboard (`effort_options_for`, `cached_model_efforts`) and the picker
  (`modelEfforts`) both take those levels when present, so Haiku 5.5 offers
  low to max and Haiku 4.5 none. The family rule applies only to models Claude
  Code does not list. Listed models stay in the dashboard's list past its 24
  newest rows.
- `native/src/models.rs` mirrors the same discovery for the dashboard picker. Codex
  rows read `~/.codex/models_cache.json` before models.dev so new account-specific
  families (for example GPT-5.6 Sol/Terra/Luna) appear immediately in Codex's own order.
  The models.dev cache (~6MB) is parsed once per (path, mtime, size), not on every
  frame the palette is open (`cached_models_dev_rows`; the memo is off under tests).
- `src/effort.ts`: `EffortLevel = low | medium | high | xhigh | max` and the
  per-backend mapping (Claude uses `effort`, Codex uses `reasoningEffort`).
  OpenCode's effort is the model's variant of that name; a model offers the
  efforts its variants name and no others.
- **Codex launch policy (4.0.0-alpha.17).** Every Codex CLI launch (native
  panes and TS workers) carries one config list, `CODEX_COMMON_CONFIG` (`native/src/launch.rs`), mirrored by
  `CODEX_RUDDER_COMMON_CONFIG_ARGS` (`src/codex-config.ts`); a test in
  `tests/workflow-contracts.test.mjs` fails if they drift. It adds
  `model_auto_compact_token_limit=150000` and `tool_output_token_limit=6000`,
  `check_for_update_on_startup=false` (Codex's "Update available" screen held a
  resumed agent at startup),
  and an effort is always sent: the chosen one, else `DEFAULT_EFFORT` (`high`).
  An unset effort used to fall through to `~/.codex/config.toml`, which ran a
  whole v4 session at `max`. The acpx backend has no Codex config passthrough;
  it gets only the effort default, through its `model/effort` string. Evidence and the analyzer: PLAN.md section 20 and
  `research/agent-efficiency/`.
- **OpenCode (pinned at 1.19.5).** `Backend::Opencode` / `BackendId
  "opencode"`. Model ids are provider-qualified (`anthropic/claude-…`); an
  EMPTY model is legal and means "OpenCode's own default", so `-m` is omitted
  rather than passed empty. The picker reads a cached `opencode models
  --verbose` list (`<rudder home>/opencode-models-verbose.txt`, refreshed
  detached once a day) because only OpenCode knows which providers the user
  authenticated; each model's `variants` are its efforts. Every dashboard
  launch is the interactive TUI (`--auto` for workers; planners go without it
  and follow OpenCode's own permission config, which in 1.19.5 runs bash
  without asking; `--prompt` for the first turn of a new session). The TUI has no effort
  flag and sends the variant it last used with the model in any session,
  whatever an agent's config says, so Rudder's plugin sets the run's effort
  (`RUDDER_OPENCODE_VARIANT`) on every message on the run's model, through
  its `chat.message` hook; `OPENCODE_CONFIG_CONTENT` loads the plugin.
  - Rudder's plugin (`native/src/opencode_plugin.mjs`, installed in the
    signals dir at dashboard start and per worker, loaded through
    `OPENCODE_CONFIG`) maps root-session events to the signal file
    (`session.status` busy is a turn start, `session.idle` done,
    `session.error` error, `permission.asked` / `question.asked` waits),
    writes `<run>.opencode-session` (OpenCode mints its own ids; the dashboard
    adopts it), and writes Claude-shaped ask files whose phone answers it
    posts to `/permission/<id>/reply` and `/question/<id>/reply`. It prints
    nothing, since output would land on the TUI.
  - OpenCode 1.19 ignores `--prompt` with `--session`, so a message into a
    session the TUI opens (fork, regoal, planner refine, conductor resume)
    goes through the plugin: `RUDDER_OPENCODE_PROMPT` (with `_SESSION`,
    `_MODEL`, `_AGENT`, `_VARIANT`), posted to `/session/<id>/prompt_async`.
  - Sessions are read from OpenCode's SQLite database
    (`$XDG_DATA_HOME/opencode/opencode.db`, WAL, opened read-only):
    `native/src/opencode.rs` (usage, a planner's lost plan block) and
    `cloud/worker/opencode.mjs` (the app's chat, preview, handoff files,
    idle time from row times, since WAL leaves the file's mtime stale).
  - Headless `opencode run --format json --auto` takes its message on stdin:
    1.19 stores a message argument that has spaces wrapped in quote marks.
  - Cloud homes check it with one real request and sign its OpenAI provider in
    with ChatGPT's device code (`opencode providers login -p openai -m
    "ChatGPT Pro/Plus (headless)"`); without a sign-in it runs OpenCode Zen's
    free models. No `/fast` preset.
- **Kimi and GLM (Claude Code on OpenRouter, 2026-11).** Not a backend: a Kimi
  or GLM agent is `Backend::Claude` with model `kimi` or `glm`, so hooks,
  signals, the subagent tree, compaction, resume and `--settings` stay on the
  Claude path. Picked like any model: the `kimi`/`glm` rows in the `/model`
  provider list, `/model kimi`, `/model claude glm`, or `--model kimi`.
  `native/src/openrouter.rs` (lib crate) holds the OpenRouter ids (one line
  each) and does two steps. `launch::claude_command`, which builds every Claude
  launch, rewrites `--model kimi` to the slot it rides on (`opus`; GLM `sonnet`)
  and names an OpenRouter model in every slot (`ANTHROPIC_DEFAULT_*_MODEL`,
  `ANTHROPIC_SMALL_FAST_MODEL`, `ANTHROPIC_MODEL`), so nothing falls back to a
  Claude model. `TerminalPane::spawn_shell_or_command` then attaches
  `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN` and blanks `ANTHROPIC_API_KEY` /
  `CLAUDE_CODE_OAUTH_TOKEN`, only on commands marked `RUDDER_OPENROUTER_MODEL`.
  The env marker survives the managed `__claude-sdk` rewrite, which passes its
  env to claude. The key (`$OPENROUTER_API_KEY`, then opencode's
  `auth.json`, then an `openrouter` api-key profile in `auth-profiles.json`) is
  only ever in the child env: never argv, run records or logs. No key: the task
  is refused before a workspace exists, and every other launch path fails at
  spawn with "No OpenRouter key: run opencode auth login or set
  OPENROUTER_API_KEY". Labels say `kimi`/`glm`, never `claude`. Caveats:
  claude.ai connectors do not load (the token outranks the claude.ai login);
  Claude Code's explicit "set as default" key in a worker's `/model` still
  writes its slot alias to `~/.claude/settings.json` (plain Enter is session
  only); Rudder's own title/summary helpers stay on Claude.
  **Morph (2026-11-13)** works the same way with its own `Provider`:
  `morph/kimi` (Kimi K3.1, `morph-kimik31`, on the `opus` slot) and
  `morph/deepseek` (DeepSeek V4.1 Flash, `morph-dsv41flash`, on `sonnet`), every
  slot a Morph model, base URL `https://api.morphllm.com` (Morph serves
  `/v1/messages`). Key: `$MORPH_API_KEY`, then opencode's `auth.json` `morph`
  entry, then a `morph` api-key profile. The marker env holds the alias, which
  picks the provider at spawn. `backend_for_model` checks routed aliases before
  its slash-means-opencode rule.
- **`/fast` (v2.5.0, decided):** the fast preset is the FLAGSHIP model at LOW
  effort — claude `opus(low)`, codex `gpt-6.1-sol(low)` (`fast_model_for`,
  `native/src/models.rs`) — never a downgrade to haiku/spark. This mirrors
  Claude Code's own fast mode (Opus with faster output, not a smaller model).
  The claude CLI has no flag to launch with its native fast output mode
  pre-enabled (verified against `--help` and the settings docs; only
  `CLAUDE_CODE_DISABLE_FAST_MODE` exists), so low effort is the closest
  launchable equivalent. The preset persists via the normal model-defaults path
  and applies to NEW agents only. Small tiers stay reachable via `/model`.

---

## 11. Build, test, release

From `package.json`:
- `npm run build` cleans `dist/`, compiles TypeScript and the board, then builds
  and copies the native/dashboard pair. `scripts/build-native.mjs` uses one
  locked workspace Cargo graph for `rudder-native` and `rudder-jj`, with the
  bridge CLI feature enabled. `prepack` runs this build.
- A release's stage supplies both platform pairs with manifests bound to the
  checked-out revision and each executable's SHA256/size. Only a complete,
  reverified artifact set skips Cargo during packaging. Invalid explicit
  prebuilts fail; they never fall back to a stale local build. Ordinary local
  source/archive builds still use Cargo without requiring Git provenance.
- `npm run check` = `tsc --noEmit` (fast typecheck).
- `npm test` = `tsc` then `node --test tests/*.test.mjs`.
- `npm run test:worker-scroll` = a focused subset of cargo tests for worker-pane
  scrollback behavior.
- Native/engine tests: `cargo test --workspace --locked --features
  rudder-vcs-bridge/cli`. Explicitly ignored provider/VM qualification fixtures
  require their documented inputs; do not run every ignored fixture together.
- Local SDK namespace regression: run `scripts/test-sdk-helper-local.sh` in a
  Linux development container as real/effective UID and GID 1500, with writable
  `/workspace`, enabled user namespaces, `cc` and static libc development
  libraries. It explicitly runs only the two ignored local helper tests,
  serially, using the full locked workspace graph, bridge CLI feature and
  `target/` cache with development debug info and incremental compilation off;
  custom Rust flags are cleared to reuse that graph. The tests exercise the
  actual helper namespace/mount carrier with a tiny static stand-in payload.
  They do not qualify genuine Root custody, Python, Buck2 or SDK compilation.
- **Native TUI harness** (`app_tests.rs`): drive the REAL `App` end-to-end with no
  auth/network. `render_screen(app, w, h)` renders the actual dashboard
  (`render::render`) to a `TestBackend` and returns the screen as text, so tests assert
  on what the USER SEES. `write_fake_bin` + `RUDDER_CLAUDE_BIN`/`RUDDER_CODEX_BIN`
  (`launch.rs` `claude_program()`/`codex_program()`) inject a fake backend: a planner
  fake emits a canned decomposer stream (a `result` event whose text streams the
  RUDDER_PLAN_TASKS block) so the full planner→parse→DAG→render path runs
  deterministically; a worker fake writes files + exits (process-exit completion). `env_guard()` serializes tests
  that mutate the process-global `RUDDER_*_BIN`. Pattern: build `App`, point a fake bin,
  `start_rudder_plan_task` / feed keys, loop `poll_agents()`, then `render_screen` +
  assert. See `tui_harness_drives_planner_to_dag_and_renders_it` and
  `tui_harness_renders_the_plan_mode_card_when_the_planner_asks`.

`tests/` are integration tests that import from `dist/` (so build first):
`board-steer.test.mjs` covers both web-control owners: projector requests become
durable native inbox entries, and a real standalone board redirects a delayed fake
worker end-to-end before returning the same task/workspace to Review.
`e2e-orchestrator.test.mjs` is the WHOLE-WORKFLOW test: it drives the real
`rudder plan` + `rudder board` CLIs against a throwaway git+jj repo and verifies the
DAG drains end-to-end (schedule → isolated jj workspace → worker → verify → jj merge →
unblock dependents), covering both a hard-edge (serialized) and a parallel/fan-in DAG.
It is deterministic via TEST-ONLY env hooks baked into the production code:
`RUDDER_FAKE_MODEL_OUTPUT` (planner returns a canned plan block, see `callTextModel`),
`RUDDER_FAKE_BACKEND=1` (each worker applies `[[FAKE_FILE:..]]` edits from the node prompt
and exits 0, see `getBackend`/`fakeBackend`), and `RUDDER_AUTO_STEER_DELAY_MS` (shrinks the
post-pass steering wait). No auth or real model needed. Note: the `cloud/` subproject has its
own build — `cloud-relay`/`slack` tests need `npm --prefix cloud install` +
`npm --prefix cloud run build` first, and self-skip (rather than error) when
those artifacts are absent so `npm test` stays green in a fresh worktree.

Always, before shipping a source change:
1. `npm run check` (or `npm run build`),
2. `cargo test --manifest-path native/Cargo.toml` if `native/` changed,
3. `node --test tests/*.test.mjs`,
4. rebuild before publishing so the packed `dist/` (incl.
   `dist/native/rudder-native`) is current. `prepack` does this automatically;
   `dist/` is not committed, so there is nothing to stage.

### Releasing (one version everywhere, GitHub only publishes)

A release ships one version to npm, Cloud and the Mac app from one commit.
GitHub builds and tests nothing; `scripts/release.mjs` (its header has the
design) and `.github/workflows/release.yml` do the rest, and the `rudder-ship`
skill has the commands.

1. `npm version X.Y.Z` runs `scripts/version.mjs`, which also sets the Mac
   app's version and build number (`mac/project.yml`) and the worker image pin
   (`cloud/fly.toml`). Commit them together and push the commit to
   `release-check/X.Y.Z`.
2. That push runs Release on the branch: it creates the draft GitHub release
   `vX.Y.Z` targeting the commit, builds the darwin-arm64 pair on an Offstage
   Mac (`.offstage/native.mjs`), and tests, signs, notarizes and packages the
   Mac app on another (`.offstage/mac.mjs`) with the Sparkle feed signed on the
   runner. Both are uploaded to the draft with a `<part>.json` naming the
   version, the revision and each file's sha256.
3. On the home, in a clean clone of the branch: the full checks once, then
   `node scripts/release.mjs stage`. It builds the linux-x64 pair, downloads
   and verifies the darwin pair, runs every `tests/*.test.mjs` against the
   fresh dist (Release CI runs none), packs the npm tarball with both
   (`RUDDER_NATIVE_PREBUILTS`), checks it and uploads it.
4. `node scripts/worker-image.mjs X.Y.Z` builds the worker image from that
   tarball and Cloud is deployed, before the tag.
5. The `vX.Y.Z` tag at the same commit runs Release again. It checks the
   staged files against their manifests, the tag's `package.json` and the
   Offstage darwin pair, publishes the tarball with trusted publishing
   (`npm publish <tarball> --provenance`, OIDC, no token), publishes the Mac
   release once `rudder.exla.ai/health` reports the pinned image, then deletes
   the draft and the branch.

The tag job refuses a tag that differs from `package.json`, so the repo and
the registry never drift apart (the failure mode that left `1.0.70`-`1.0.73`
on npm but never in git). A failed tag job can be re-run: the npm job checks
the registry first and accepts only the staged tarball's integrity there, so
it never publishes twice or publishes different bytes. Do not amend, retag or
force-push; a code fix needs the next version. Every release is a plain
`MAJOR.MINOR.PATCH` on `latest`, because every release ships the Mac app.

Do NOT run `npm publish` by hand. Hand-publishing caused the drift, and the
registry's provenance must point at the Release run.

Platforms: one package serves Apple Silicon Macs and Linux x64:
`copy-native` folds both pairs into `dist/native/<platform>-<arch>/`. Intel
Macs, Windows and linux-arm64 are not built; the Mac app is arm64 only too.

**Old package name retired (4.2.12).** The project moved from `viraatdas/rudder`
to `exla-ai/rudder` (GitHub redirects the old URLs) and the npm package from
`@viraatdas/rudder` to `@exla/rudder` in 3.4.0. Releases up to 4.2.11 published
the same build under both names. From 4.2.12 only `@exla/rudder` is published,
and the Release workflow deprecates every `@viraatdas/rudder` version (npm
refuses to unpublish a package with that many downloads). An install still on
the old name keeps working: `moveToRenamedPackage` (src/version-check.ts)
uninstalls `@viraatdas/rudder` and installs `@exla/rudder` on its next update.
The site moved to rudder.exla.ai (Vercel; DNS in Netlify's exla.ai zone);
rudder.viraat.dev 308-redirects there (site/vercel.json).

---

## 12. Conventions and gotchas

- **jj is the required internal substrate.** Run isolation and merge run on jj
  (Jujutsu), colocated with git (`jj git init --colocate`) so the repo still
  externally looks like git and final output is normal git commits / a PR. jj is
  hard-required but never a separate install: `src/jj-binary.ts` fetches jj's
  own release (pinned version + per-platform sha256) into
  `~/.rudder/bin/jj/<version>/` from the npm postinstall (skipped as root, so a
  `sudo npm i -g` cannot leave a root-owned `~/.rudder`) and again from `main()`
  when jj is not on PATH, then prepends that dir to PATH so the dashboard,
  workers and agents inherit it. A user's own jj wins. The pin stays at 0.41.0:
  jj 0.46 `workspace add` needs git >= 2.42 and stock macOS / Debian 12 have
  2.39. Only when that fails does `ensureJj` throw `MissingToolError("jj")`,
  carrying the reason. The jj driver is `src/jj.ts` (all commands via
  `runCommand("jj", ...)`); `git.ts` keeps only the externally-git contract
  (repo root, branch, commit). Every run records `workspace.jjChangeId`. Use `exportToGit` after each merge. Global
  undo is free via `jj op restore` (`rudder undo`). jj 0.40 note: `jj rebase`
  uses `-o`/`--onto` (not `-d`); `jj git push --allow-new` is gone (plain
  `--bookmark` push handles new bookmarks) - both have fallbacks in `jj.ts`.
- **The workspace GC only touches what Rudder made** (`gc_orphan_workspaces`,
  main.rs). It forgets a jj workspace only when its name is Rudder's
  (`rudder-<run id>`, or `rudder-<id>-<hash>` before 3.9.12,
  `RUDDER_WORKSPACE_NAME_PREFIX`) and no live row owns it
  by name or by root; any other registered workspace keeps its registration and
  its directory. The directory pass reclaims only checkouts (`.jj` or `.git`
  inside) one level under a group, and never treats a checkout sitting straight
  under `.rudder-workspaces/` as a group. Before 3.9.10 it did: a scorer
  workspace made by hand there was forgotten within a minute, and its `tools/`,
  `docs/` and `.jj` folders were each an "orphan" an hour later. With a jj too
  old for the `root` template and a foreign workspace registered, the directory
  pass does not run at all.
- **Atomic, serialized writes.** Anything that persists JSON should go through
  `writeJson`/`updateJson` so the per-path lock and unique temp names hold. Do not
  hand-roll temp-file writes for `run.json`/`config.json`.
- **Keybinding robustness on macOS.** When adding pane/global shortcuts, remember
  Option+key may arrive as a typographic char without a modifier. Prefer the
  Ctrl+W leader for new global actions, and add typographic fallbacks for any new
  Option chord.
- **The native dashboard reads `run.json` directly** and skips the TS load path,
  so it does not see the TS-side background summarizer's in-memory state. Persist
  through `saveRunRecord` and let the native side re-read.
- **Codex binary and capability profiles.** Every Codex agent runs the user's `codex`
  on PATH, the same binary as a direct session. Nothing else resolves or downloads Codex,
  and only a Codex launch needs it: a missing `codex` fails that launch with the install
  command, while Claude agents and the dashboard start without it. `RUDDER_CODEX_BIN`
  exists only for native test fakes (`codex_program()` in `native/src/launch.rs`).
  Implementation/review/resume/shipping commands set
  `features.plugins=true` and `features.computer_use=true`. Read-only planner/conductor
  commands set both false. Keep the TS and Rust command builders in parity and retain
  `notify=[]` before `signals::augment_worker_command` installs the per-run notifier.
- **Parallel-work prompt guidance.** Every implementing agent (Execute/DAG worker,
  Main owner, `/ask` one-off, and the TS `renderContract` used by `rudder run`/cloud
  sails/the daemon) is told to batch independent tool calls in one turn and fan
  independent subtasks out to concurrent subagents, never two on the same file.
  Text lives in `parallel_work_rule!` (`native/src/tasks.rs`) and its TS mirror
  `PARALLEL_WORK_RULE` (`src/brain.ts`); `tests/goal.test.mjs` fails if they drift.
  Planners/orchestrators get `PARALLEL_PLAN_RULE` (soft-edged parallel nodes over
  needless hard chains), mirrored in `src/planner.ts` `DEP_RULES`. Cloud has no
  separate prompt path: the worker runs the same `rudder` binaries.
- **Style.** No em dashes in copy or UI strings. Avoid "massively parallel"
  framing in marketing copy.
- **`dist/` is build output, not committed** (removed from git in PR #15).
  `prepack` rebuilds it on publish; do not `git add dist/`. Forgetting to rebuild
  before publishing would ship stale JS or a stale native binary.

---

## 12.5 Conversation handoff (`native/src/handoff.rs`, `src/handoff.ts`)

Continuing an EXISTING CLI conversation as a Rudder agent. Two entry points, one
launcher (`App::start_handoff_task`):

- **Pull:** `/resume` in the task bar (`/handoff <session-id>` is a working alias — see
  `RESUME_COMMANDS` / `resume_command_rest`, which every call site goes through; BARE
  `/handoff` is different: it routes to `handoff_selected_agent_to_cloud`, the
  single-run cloud handoff described in §9.2).
  `suggestions_for` routes it to `handoff_suggestions`, which reads
  `App::handoff_candidates` — a cache refilled on KEYSTROKES
  (`maybe_refresh_handoff_candidates`, 3s throttle), never on the render path,
  because the palette is consulted every frame. Rows show backend · model · age ·
  short session id; the model comes from the transcript itself (Claude's
  `message.model`, Codex's `turn_context.model`; opencode records none, so it is
  omitted rather than invented).
- **Push:** `rudder handoff "<next step>"` writes a JSON request into
  `.rudder/handoffs/`; `poll_handoff_inbox` drains it inside the existing 1s
  throttled block next to `poll_steer_inbox`. Requests are consumed exactly once
  (the file is removed before the launch) and dropped after 6h.

Invariants worth keeping:
- **Always FORK, never resume in place.** The source chat is usually still open in
  the user's terminal; two processes appending to one transcript corrupt it.
  `spawn_forked_conversation` is shared with `b` (branch a live agent's chat).
- **A conversation that does not exist must never create a workspace.** Both entry
  points verify the session against the backend's own records first
  (`claude_transcript_path` / `codex_session_exists` / `opencode_session_exists`).
- **Session ids are spliced onto a command line**, so `valid_session_id` gates
  every path, including requests read off disk.
- **Discovery excludes Rudder's own machinery**: `.rudder-workspaces` (and legacy `.rudder-worktrees`) project dirs,
  live agent rows' session ids, and non-interactive transcripts (Rudder's one-shot
  `claude -p` calls for titles and completion notes record no session-mode marker).
  If that filter ever empties the list, the unfiltered list is shown instead — a
  noisy picker beats an empty one.
- **Filter before truncating for GLOBAL session stores.** Claude's transcripts are
  already per-directory, so "newest N files" is safe there. Codex keeps one global
  tree (~1200 rollouts here, 52 for this repo, none in the newest 32), so taking
  the newest N first showed the repo nothing. `recent_codex_conversations_in`
  instead walks newest-first and stops at `limit` MATCHES or `CODEX_SCAN_LIMIT`
  files, with a 4KB `"cwd":"…"` prefix reject before the full parse (~90ms over
  1200 rollouts). Path matching tries both the raw and canonicalized cwd — the
  rollout records whatever the shell was in, and a substring test cannot resolve
  `/tmp` -> `/private/tmp`.
- **Claude is scanned on the input thread; Codex and opencode are not.** The Codex
  tree walk and `opencode session list` (~600ms) run on a background thread
  (`handoff_extra_rx`) and merge when they land.
- A seeded fork is told it is now in a different workspace (`worker_orientation`)
  so it re-reads files rather than trusting its memory of the other checkout.

---

## 12.6 Telemetry and feedback (`src/analytics.ts`, `src/feedback.ts`, `native/src/telemetry.rs`)

Anonymous product events, on by default, disclosed on first run
(`pendingTelemetryNotice`, printed by `main()` before the dashboard takes the
screen), off via `rudder telemetry off` or `RUDDER_TELEMETRY=0`.

- **Transport** is PostHog's public capture endpoint — one POST with the PROJECT
  token (write-only, safe to ship) and `$process_person_profile: false`, which
  keeps events anonymous and ~4x cheaper. Verified against the live project.
- **The dashboard has no HTTP client and must not grow one.** Rust appends one
  line per event to `<rudder home>/telemetry/events.jsonl`
  (`native/src/telemetry.rs`), and the `rudder` CLI that launched the dashboard
  sends the spool every minute and at exit, 100 events per request
  (`flushEventSpool`), so one
  implementation owns transport, redaction, and the off switch, and an event
  costs no process. A stalled POST inside the render loop would be a worse bug
  than a missing metric.
- **`projectHash` lives in ONE place** (`src/analytics.ts`). The Rust side sends no
  project id; it spools the dashboard's root and the sender stamps its hash.
- **What may be sent** is whitelisted per call site and filtered again by
  `sanitizeProperties`: any string that looks like a path or a token is DROPPED,
  not shipped. `redactText` (feedback) collapses home-relative and absolute paths
  and token-shaped strings before anything leaves the machine — a GitHub issue is
  public, so redaction runs for that destination too.
- **Events today**: `dashboard_opened`, `agent_started`, `merge_finished`
  (ok/conflict/planned — the "done but never merged" failure mode is the point),
  `command_used` (name only, never the argument), `feedback`.
- **`/feedback`** writes the local JSON copy FIRST (`.rudder/feedback/`), then the
  usage event, then a `gh` issue if available, and reports honestly which
  destinations were skipped and why.

---

## 12.7 Derived state: the reconcile pass (`App::reconcile_rows`)

Every wrong thing the pane has shown came from a STORED answer drifting from
something that already knew better — a row "running" with no process, "merged"
whose change is not in trunk, owning a workspace that is gone, or missing a
session id the backend had on disk the whole time. The rule:

**If an authority can answer it, ask the authority. Do not cache the answer.**

`reconcile_rows` runs on a 60s tick (and on the first poll after launch):
- `ensure_session_ids_recorded` — Codex/opencode ids matched by cwd AND start time
  (see §12.5), pinned while the run is alive so a crash cannot lose the mapping.
- `verify_merged_rows` — `jj_change_in_trunk` asks jj whether each merged row's
  change is still an ancestor of `trunk() | @`. `IntegrationEvidence::in_trunk` is
  DERIVED, never loaded from the record. A row whose work left trunk renders as
  `merged · NOT in main` instead of claiming success forever.
- A merged row whose change left trunk persists `lifecyclePhase:
  "merged-not-in-trunk"` so remote readers stop reporting it as landed.
- `flag_missing_workspaces` — the filesystem decides; the result lives in
  `App::rows_missing_workspace`, not on the row, because it is a question and not
  a fact about the run.

Persisted truth follows the same rule. run.json's `attention` is derived
(`run_attention`), so the poll loop compares it before and after each row's
evaluation and saves on any difference: a spinner lifting an Error/Idle latch used
to change nothing else and left the phone saying "needs input". And `updatedAt`
moves only when the record's content does (`record_content_unchanged`; an
identical save is skipped), so reconcile passes no longer pull old rows back into
the phone's recent groups.

Anything that changes is written through `App::record_event`, which is
`append_activity_jsonl` plus the IDS INVOLVED (run, change, bookmark, commit, jj
op). Prose alone could not answer "what happened to this merge?" three hours
later; these lines join to `jj op log`, which is the only other record of the same
events. `u` on a merged row undoes exactly that operation via `rudder undo <op>`.

---

## 12.75 Publishing to GitHub (`native/src/publish.rs`)

The second road to main. `m` on a reviewed row either merges locally or opens a
pull request — **never both for the same row**. `App::merge_route_for` is the one
place that decision is made, and `MergeRoute` has four answers: `LocalMerge`
(publishing inactive), `ConfirmFirstPublish`, `Publish`, and `Checking` (the probe
has not landed; `m` waits rather than guessing a road that cannot be un-taken).

- **Auto-enables when it can work.** No config command. `probe_publish_capability`
  asks: is `origin` a GitHub url, is `gh` on PATH, does `gh auth status` pass, what
  does `gh repo view --json nameWithOwner,isFork,defaultBranchRef` say, and is
  `github/gh-stack` installed. Missing extension or a fork costs STACKING only, not
  publishing.
- **Cheap and cached.** The probe runs on a background thread (it makes network
  round-trips) with the §12.8 backoff, 20s → 600s. PR state (draft/open/merged) is
  re-derived by ONE `gh pr list --json` covering every published row, not one
  `gh pr view` per row.
- **Consent is asked once per remote.** Rudder had never pushed to a remote, so the
  first publish in a repo shows a modal naming the exact remote, branch and base.
  The acceptance is recorded in `.rudder/publish.json` against the REMOTE URL, so
  repointing `origin` asks again — a different remote is a different promise.
- **Draft, and never the default branch.** `gh pr create --draft`; for stacks,
  `gh stack submit --auto` WITHOUT `--open` (that is what leaves them drafts).
  `stage_publish_branch` refuses a subject whose branch resolved to trunk.
- **A plan is decomposed, not linearized.** `decompose_plan_for_publish` maps the
  DAG to units: a linear hard chain (parent has exactly one hard child, child
  exactly one hard parent) becomes one stack bottom-to-top; a JOIN (≥2 hard
  parents) cannot be stacked and targets trunk; anything else is an independent PR.
  Stacking parallel work would tell a reviewer PR 2 needs PR 1 first, which is
  false.
- **`gh stack sync`, never `gh stack push`.** Push is documented as non-atomic ("a
  branch may update even if another branch is rejected"); sync pushes with
  `--force-with-lease --atomic` and restores every branch on a rebase conflict.
  `classify_stack_sync_failure` turns that safe abort into an actionable notice
  instead of a blind retry. Stack state is read from `gh stack view --json`, never
  scraped from its glyph table.
- **Derive-don't-cache (§12.7).** `PublishEvidence` persists `branch`/`number`/`url`
  — facts about what Rudder did. The PR's state is GitHub's answer: native logic
  re-derives it from `gh pr list` and never loads it back. It IS written to
  run.json as `publish.observedState` (`draft|open|merged|closed`) +
  `publish.observedAt` (ms stamp), a cache for readers that cannot run `gh` (the
  cloud supervisor, the phone), kept across a restart until the next poll answers.
  A PR missing from the answer (failed `gh`, past the list limit) keeps the last
  observation instead of blanking it.
- **A merged PR leaves review.** When the poll sees a published row's PR `merged`
  and the row is Done/Paused/Stopped (never a live turn), `mark_pr_merged` records a
  `pr-merged` event and makes the same transition as a local merge (status `merged`,
  `merge.pushed: true`, plan node credited). `lifecyclePhase` reads `pr-merged`, the
  sidebar `PR merged`; `verify_merged_rows` skips these rows (GitHub may squash, so
  the local change never enters trunk). The poll is not gated on the capability
  probe: any published row that is not yet merged keeps it running, cloud home
  included, with the usual 30s -> 600s backoff.

Command CONSTRUCTION is separated from execution (the `launch.rs` split): every
`gh`/`jj` argv is a pure function asserted in tests, and nothing in the suite
shells out to real GitHub. Every execution goes through `bounded_output`, which
spawns, polls `try_wait` against a deadline and kills on overrun — a synchronous
network call on the 33ms render loop is a freeze, not a slow frame.

---

## 12.8 Performance: what the dashboard costs, and the two rules that keep it cheap

Measured on a live session (macOS, `sample` + `footprint`, one agent running):
27 MB resident / 34 MB peak for the TUI, and ~93% of samples blocked on the event
loop's semaphore. The loop is genuinely event-driven — PTY output wakes it — so
idle cost comes from the two things below, not from spinning.

**Rule 1 — the styled grid is rebuilt every frame, so cells must not allocate.**
`invalidate_render_cache` fires on every PTY drain, and the next frame
re-materializes the whole screen through `compute_styled_lines_snapshot`. That is
~9,300 cells for a full-screen pane. When `StyledTerminalCell.contents` was a
`String` this meant ~9,300 mallocs per frame and profiling attributed ~41% of
render time to it. It is now `CellContents`: 22 bytes inline plus a length,
matching `vt100`'s own fixed cell (`CONTENT_BYTES = 22`, and it refuses to append
past 18, so 21 bytes is the widest cluster the parser can emit — inline storage is
lossless, not a truncation trade). The whole cell is `Copy` at 36 bytes, locked in
by a `const` size assertion. Cost went 295µs → 87µs per frame.

Two things follow, and both are easy to undo by accident:
- **Never put a pointer in `StyledTerminalCell`** — a `String`, `Vec`, or `Box`
  field restores the per-cell allocation and the size assertion will fail. Fix the
  design, not the assertion.
- **Build spans with `CellContents::span_text()`**, which hands out a
  `Cow::Borrowed` from a static ASCII table for single-byte cells. Calling
  `.to_string()` instead re-adds one allocation per cell in the render path.

`native/tests/cell_render_bench.rs` measures this; it is `#[ignore]`d because it
is a timing test:
```
cargo test --manifest-path native/Cargo.toml --release \
  --test cell_render_bench -- --ignored --nocapture
```

**Rule 2 — a poll that spawns a process backs off.** Two background polls shell
out, and both used to run at a fixed cadence forever:
- `refresh_remote_integration_state` spawns `git merge-base` per merged-but-unpushed
  agent. `origin/<bookmark>` only moves on a fetch or push, so a 5s cadence spawned
  thousands of processes a day to re-learn an unchanged answer.
- `refresh_cloud_workspace_status` spawns the **Node CLI** (`rudder cloud workspace
  status`), which costs a full Node startup (~150ms CPU) per poll.

Both now double their interval while the answer holds still and snap back to base
the moment it changes — or, for the git one, when a newly merged agent appears
(`remote_state_watched`). The caps differ on purpose: 300s for the push check,
120s for cloud status, because nothing local signals a cloud workspace starting so
that one has to keep looking. If you add a background poll that spawns anything,
give it the same treatment via `backed_off_interval`.

**Known, not yet addressed:** the Node supervisor that launches the TUI peaks near
950 MB at startup and settles at 46–78 MB while using ~2s of CPU over hours. It
stays resident to host the board daemon in-process (`ensureBoardRunning`), which
starts on every launch whether or not anyone opens the board.

---

## 13. Where to start for common changes

- New CLI command: add a `case` in `src/main.ts` and the implementation in the
  matching module (`run-manager.ts` / `cloud.ts` / `auth.ts`).
- New backend behavior: `src/backends.ts` (`BackendAdapter`) + `src/codex-config.ts`
  for Codex specifics.
- Run isolation/merge/sync behavior: `src/jj.ts` (jj substrate) + `src/run-manager.ts`
  (routing); `src/git.ts` for the externally-git surface + legacy git runs.
- Dashboard input/state/keys: `native/src/main.rs` (`App` + `impl App`).
  Rendering: `render.rs`. Terminal emulation/scroll: `pty_terminal.rs`. Output
  heuristics: `detect.rs`. Add coverage in `app_tests.rs`.
- Persistence/schema: `src/types.ts` + `src/state.ts` (+ `src/util.ts` for write
  primitives).
- Cloud: `src/cloud.ts` (client) + `cloud/src/server.ts` (control plane) +
  `cloud/worker/` (worker image).

---

## 14. Orchestrator: the DAG, the schedulers, and the conductor (v3)

Beyond single runs (sections 5–7), Rudder decomposes a goal into a DAG of tasks
and runs them as a fleet. This section is the map of that orchestrator.

**Several plans at once (v2.x).** `/plan` used to be AT-MOST-ONE: a second `/plan`
retired the running orchestrator row and wiped the plan state. It no longer does.
Each `/plan` owns a `PlanState` (`native/src/main.rs`) in `App::plans` — its own
queue, launch/merge ledgers, approval gate, refine/rebase turn, plan review draft
and final gate. `App::plan()` / `plan_mut()` resolve the plan the UI is acting on,
DERIVED from the selection (the selected orchestrator's `plan_id`, or the plan
owning the selected worker's node), falling back to the most recently started plan;
nothing caches "the active plan". `AgentRun.plan_id` and `PlannedNode.plan_id` link a
row or node back to its plan, and `adopt_plan_nodes` renames a node id that another
plan already uses (deps rewritten with it) so `node_id` stays a unique join key —
a lone plan keeps the planner's `n0`, `n1`, … verbatim. A run with NO `plan_id`
(persisted before plan ids existed) is attributed to the single plan when there is
only one, which is why one-plan sessions behave exactly as before. A fresh `/plan`
RECYCLES a spent plan slot (no queue, no gate, no live workers) rather than stacking,
so repeated single-plan use still shows exactly one orchestrator row.

Deliberately still global: the `activity_log`, the memory check before a plan
launch (`machine_room.rs`; a machine limit, not a per-plan one), `node_review_enabled`, and the `RUDDER.md`
control channel — there is one per repo, so the INTERACTIVE orchestrator's file
channel (`maybe_capture_orchestrator_plan`, `maybe_recapture_orchestrator_plan`,
`scan_orchestrator_markers`) resolves to the live interactive conductor's plan and
handles one at a time. Headless orchestrators stream their DAG through their own PTY
and are fully plan-scoped, so any number run side by side. Plans share no state:
each node gets its own jj workspace and merges independently, and there is no
cross-plan coordination by design.

### 14.1 The model
- A goal → a DAG of task nodes in `.rudder/graph.json`. Edges are typed: **hard**
  (consumer cannot succeed until producer MERGES), **soft** (advisory context, never
  gates — runs in parallel), **judge** (variant gates a judge on reaching review).
- Each node → a worker agent in its OWN isolated jj workspace. Because workspaces are
  isolated, two running agents NEVER collide on disk; the real risks are a future
  *merge* conflict (jj records it; the AI resolver fixes it) or *interface DRIFT*
  (isolated pieces that don't compose).
- `NodeStatus`: planned → running → review → merged (+ blocked / failed). The hard
  edge is the primary anti-drift defense: a consumer launches only after its producer
  is MERGED, so it builds on the real, landed interface.

### 14.2 Two schedulers, one brain (deliberate; deduped)
- **TUI brain** (`native/src/main.rs`): owns the plans in memory (`App::plans` +
  `agents`), spawns each worker's PTY **in-process** (that is what renders the live
  panes), and is the **sole worker scheduler** in interactive use (`run_scheduler`
  fans out over every plan → `run_scheduler_for` → `next_node_to_launch_in` →
  `start_execute_task_node`). It MIRRORS every plan into
  `graph.json` one-way via `rudder __graph-mirror` (`mirror_graph`/`build_mirror_payload`);
  the mirror is one flat node list because node ids are unique across plans.
- **Daemon** (`src/scheduler.ts`): dispatches **only headless** (`rudder board`/`serve`,
  `scheduler:true`), reading `graph.json` as source of truth and spawning detached
  `rudder __worker` subprocesses. When the TUI is up it starts the daemon
  **projector-only** (`scheduler:false`): the board serves HTTP+SSE and reflects
  `graph.json` but never launches — so there is no double-launch.
- **Web control follows the owner.** The board daemon receives an explicit
  `scheduler | projector` control mode. In scheduler mode, task updates call
  `continueRun` under the scheduler lock (a running pass is redirected; Review is
  resumed) and a per-attempt id prevents the superseded worker from writing stale
  terminal state. In projector mode, updates and `+ Task` are queued in
  `.rudder/steer/`; the TUI consumes them through the same paths as worker PTY and
  task-pane input. Never mutate `graph.json` from a projector-mode browser action:
  the TUI deliberately does not read its mirror back.
- `graph.json` is a **one-way mirror**: the TUI writes it (coalesced — the payload is
  hashed and the write skipped when unchanged), the daemon/board read it; the TUI never
  reads it back for scheduling. They are mutually-exclusive schedulers, not duplicates —
  one runtime for live panes (Rust), one for headless/web (TS).

**The scheduler: queue, ledger, gates, cadence.** Each plan's `planned_nodes` is its
pending queue (the Todo section renders every plan's), while `plan_launched_node_ids`
and `plan_merged_node_ids` are that plan's durable at-most-once facts. A launch records the node id and persists
the shrunken queue in one snapshot *before* spawning the worker. Startup reconciles any
older queue snapshot against persisted `AgentRun.node_id` records, so the crash window
between run creation and queue persistence cannot relaunch a node. Presentation cleanup
may delete merged rows without deleting the plan's completion facts. `run_scheduler` runs
on approval and on the
`SCHEDULER_TICK_INTERVAL = 8`-poll-tick cadence (~260 ms), and a node leaves the queue
only when **three gates** all pass: (1) **approval** — nothing launches while
`awaiting_approval`; (2) **readiness** — `next_node_to_launch` picks the first node
whose every hard dep is `merged` (`PlannedNode::is_ready`; a dep absent from the plan
counts satisfied, so dangling deps never deadlock; soft deps never gate); (3)
**memory** (`room_for_plan_agent`): a tenth of the machine stays free after 1 GB for
this agent and each one started in the last minute; a plan with nothing running always
starts. No setting limits how many run. `LAUNCHES_PER_PASS = 8` only paces them; readiness is recomputed before each pick. `next_node_to_launch`
is a **pure decision** and rejects any id already present in the durable launch ledger or
an agent row, which is why scheduling is deterministic and unit-testable without spawning
PTYs. A merge flips a node to `Merged`, which satisfies
its children's hard deps so they launch on the next tick — that ripple is how the DAG
flows. Stopping a node (`stop_agent_at`, `x`) keeps its jj workspace, frees its slot
(`Stopped` is not counted), and never enters the merged set (hard children stay blocked).

### 14.3 Readiness contract (the dedup)
A node is READY iff: it is still `planned`, every HARD parent is `merged` (a hard dep
absent from the plan counts as satisfied — permissive, never deadlock on a dangling
ref), and every JUDGE parent is `review`|`merged`. SOFT parents never gate.
- Single source of truth: **`tests/fixtures/readiness-cases.json`**, consumed by BOTH
  `app_tests::readiness_parity_fixture` (Rust, `include_str!`) and
  `tests/readiness-parity.test.mjs` (TS). Change the rule → edit the fixture once;
  both suites fail until both implementations agree. Judge gating is exercised TS-side
  only until the TUI grows fan-out (noted in the fixture).
- Rust: `PlannedNode::is_ready` (`native/src/tasks.rs`). TS: `isReady`/`readyNodes`
  (`src/graph.ts`).

### 14.4 Lifecycle: plan mode → ask → DAG → approve → conduct (headless, Rudder-owned)
The planner is HEADLESS and fully Rudder-owned: there is no interactive plan-mode TUI. The
user only ever talks to Rudder; the planner can never go off and implement on its own.

1. **Plan (research).** Type a goal → `start_rudder_plan_task` spawns the
   `AgentMode::RudderPlan` planner (`claude -p --output-format stream-json` read-only /
   `codex exec --json`), streamed live in the orchestrator command-center via `plan_stream`
   + `render_orchestrator`. It researches read-only and CANNOT implement (inspection-only
   tools). The pinned row is LABELED as the model's **plan mode** ("plan mode · Claude Code
   · researching the plan").
2. **Ask (conditional).** The planner prompt (`rudder_plan_prompt`) tells it to ask 1–4
   clarifying questions in a `RUDDER_QUESTIONS_START..END` block and STOP without a DAG
   ONLY when something material is missing (scope, approach, key decision, constraint);
   a clear or trivial request emits the COMPLETE DAG on the first turn with assumptions
   stated in the post-block summary. When the planner produces NO DAG (it asked, or needs
   detail), `evaluate_completed_plan` pauses for input and — if the model asked nothing —
   supplies a deterministic fallback question via `planner_questions_or_forced`. The pane
   renders the planner's inspection transcript first, then a bold "❓ The planner needs
   your input" header + the questions as a NUMBERED list anchored at the BOTTOM of the body
   (the body sticks to the bottom, so the questions stay in view above a long transcript
   instead of scrolling off). The raw `RUDDER_QUESTIONS_START..END` block is stripped from
   that transcript (`push_transcript_lines(strip_questions)`) so the questions are not
   shown twice. The user's free-text answer routes through `planner_awaiting_input()` →
   `refine_plan`, which RESUMES the same session with the clarification-answer framing
   (`build_clarification_answer_followup`, distinct from the refine framing). The planner
   then emits the DAG (or asks once more).
3. **DAG ready.** The instant a `RUDDER_PLAN_TASKS` block parses, the pane flips to the
   **pinned DAG** (`orchestrator_phase` Planning → PlanReady) and `awaiting_approval` holds.
   CAPTURE ROBUSTNESS: if the live PTY stream truncated a large block, `evaluate_completed_plan`
   falls back to the backend's authoritative session record (Claude's `~/.claude/projects`
   transcript via `claude_transcript_final_text`, or Codex's `~/.codex/sessions` rollout via
   `latest_codex_rudder_plan_output`), so a plan the model actually produced is never lost.
4. **Refine.** Type in the task pane while awaiting approval (or in the focused
   headless orchestrator chat) → `refine_plan` resumes the session and the DAG
   updates in place (no wipe).
5. **Approve → launch.** Empty-Enter → `approve_planned_queue` → `run_scheduler` dispatches
   ready nodes (todo → running), each in its own jj workspace. The queued plan + gate state
   plus launched/merged node ledgers persist to `.rudder/plan-queue.json` (a `plans: []`
   array — one entry per live plan; a file written in the older single-plan shape is still
   read and becomes one plan), so a mid-plan
   restart resumes without losing or duplicating work. Interactive plan-file capture is
   explicitly armed only by a fresh planning turn; an empty queue/all-merged fleet never
   causes an old `RUDDER_PLAN_TASKS` block to be interpreted as a new request.
   **Worker context at launch:** each worker gets its own checkout (hard-dep parents already
   merged into its base), `RUDDER.md` (the live agent roster) + `DECISIONS.md`, and a launch
   prompt carrying `Objective:` + `Done when:`, the original request, the node prompt, and a
   **`Depends on:` block** (`App::dependency_context`) naming each hard/soft parent by title +
   its `rudder done` interface summary so the worker builds on prerequisites instead of
   reimplementing them.
6. **Conduct.** After launch the orchestrator stays live (not a dead view): it grows the
   DAG from completions, steers agents, and can rebase. Conductor actions are **autonomous
   (no confirm)** but **visible** (`activity_log`) and **undoable** (jj op-log).

### 14.4.1 Planner product decisions (canonical — do not re-litigate without cause)
The planner UX went through several iterations; these are the settled decisions and WHY.
- **Headless, not an interactive TUI.** An earlier "Path B" interactive front-end
  (`AgentMode::PlanFront`, a raw `claude --permission-mode plan` PTY the user typed into)
  was tried (1.4.0–1.5.1) and RETIRED (1.6.0). Its native ExitPlanMode menu handed control
  to a single in-process agent and bypassed the fleet, the user ended up talking to Claude
  instead of Rudder, and Rudder could only seize control via a racy transcript side-channel.
  Do NOT reintroduce an interactive plan-mode TUI.
- **Labeled "plan mode".** The headless decomposer is presented as the model's plan mode
  (the pinned row + header show "plan mode · Claude Code/Codex · …") because that is what it
  is to the user: the model planning read-only. This is a deliberate product framing.
- **Conditional question round (2.12.x, REVERSING the earlier hard gate).** The planner
  asks only when something material is missing; a clear request plans on the first turn
  with stated assumptions. The earlier "hard first question gate" (mandatory round even
  for trivial requests, enforced by `planner_question_round_done`) was retired because it
  DISCARDED an already-parsed first-turn DAG and cost every fresh plan a second full
  planner round-trip — the top user complaint about getting things done. The approval
  gate (empty-Enter) remains the deterministic human checkpoint before anything launches;
  a first-turn DAG is captured straight into it, never thrown away.
- **Free-text answers, not a selectable widget.** Questions render as a numbered list and
  the user answers in the task box with free text (e.g. "1: 6 months, 2: reuse"). Chosen over
  forcing the headless model to invent multiple-choice options, because free text is more
  flexible; the trade-off is it is not the arrow-select widget native plan mode shows.
- **One Enter to launch after the DAG.** The DAG is shown for a single explicit approval
  (empty-Enter) before the fleet runs; refining is just typing while it is shown.
- **Authoritative-record fallback over stream-only capture.** Three capture attempts
  (overlap splice 1.7.1, result-arm unification 1.8.0, transcript fallback 1.10.x); the
  transcript fallback is the robust one because it reads the backend's own session log and
  does not depend on the lossy live PTY stream.
- **INTERACTIVE orchestrator — now the DEFAULT (1.20.0; PR #17/issue #16).** The Claude
  orchestrator is a normal interactive Claude Code PTY you converse with (real plan-mode feel
  + visible thinking, `launch.rs interactive_orchestrator()` now defaults TRUE; set
  `RUDDER_INTERACTIVE_ORCHESTRATOR=0` to opt back into the headless `claude -p` decomposer).
  Codex orchestrators stay headless regardless. Validated against real `claude` (it writes the
  plan file + emits the marker). It uses the orchestrator system prompt
  (`tasks.rs orchestrator_system_prompt`). It writes the DAG to `RUDDER.md`
  outside Rudder's generated block; `App::maybe_capture_orchestrator_plan` reads it into
  `planned_nodes`/`awaiting_approval`; `render_interactive_orchestrator` shows a DAG pane
  ABOVE the live PTY; keys forward to the PTY (converse). Unlike the retired PlanFront, the
  CC writes a DAG file so the DAG actually builds + renders. **SELF-LAUNCH (hardened, 1.21.0):**
  after the user approves in chat, the orchestrator signals approval and Rudder launches.
  `App::scan_orchestrator_markers` (poll_agents) checks even after the conductor's turn
  has completed, because `RUDDER.md` is the durable control channel; a marker must not
  strand merely because the PTY became Done before the next heartbeat. It checks, in
  order: (1) PRIMARY — the orchestrator
  WROTE a `RUDDER_APPROVE_PLAN` line INTO its plan file (a structured Write, exact content, no
  TUI-rendering fragility); (2) FALLBACK — the marker printed in the orchestrator PTY
  (`output_has_approve_marker`, exact full-line match after ANSI + markdown strip). Either calls
  `approve_planned_queue()` → launch; no dedup ledger needed because that fn is idempotent
  (early-returns once `awaiting_approval` flips false). The prompt tells the orchestrator to WRITE
  the marker into RUDDER.md (and may also print it), only after explicit user approval, never
  preemptively, quoting as `RUDDER_APPROVE_PLAN_TEMPLATE`. **APPROVE → GRAPH.JSON → LIVE CONDUCTOR:** on approval `approve_planned_queue`
  (1) mirrors the full DAG into `.rudder/graph.json` (`mirror_graph`), (2) launches the worker
  fleet (`run_scheduler`), then (3) keeps the interactive orchestrator PTY alive as a high-level
  conductor. The orchestrator still must not implement product code itself; its post-approval job is
  to talk with the user, inspect state read-only, and write one-shot `RUDDER_*` control markers into
  `RUDDER.md`. The task pane forwards messages to the live orchestrator while a plan is active, so
  high-level requests route through the conductor instead of bypassing it. The DAG pane survives the
  scheduler draining `planned_nodes` via `orchestrator_dag_tasks`, which reconstructs already-launched
  nodes from their `node_id` agents (deduped per id, latest agent wins) so the tree stays whole with
  live status badges from `orchestrator_task_status`. NOTE: `interactive_orchestrator()` is read ONCE into the `App.interactive_orchestrator`
  field at construction; render/poll/key read the FIELD (not the process-global env) so parallel
  tests don't race — tests set the field directly (the headless-view render helper pins it false).
  The bottom task bar remains available; the interactive orchestrator skills are an additional
  control path generated under `.claude/skills/rudder-*`, with one-shot `RUDDER_*` control
  markers consumed from `RUDDER.md`. Marker controls include add/replan (`RUDDER_ADD_TASK`,
  `RUDDER_REPLAN`), per-worker control (`RUDDER_MERGE`, `RUDDER_STOP`, `RUDDER_RESUME`,
  `RUDDER_REGOAL`, `RUDDER_INJECT`), and broad actions (`RUDDER_REVIEW_ALL`,
  `RUDDER_MERGE_ALL`, `RUDDER_CLOUD_MIGRATE`). `RUDDER_CLOUD_MIGRATE` freezes live
  isolated worker PTYs while leaving their records `running`, then launches `rudder cloud
  workspace attach`; this avoids local/cloud duplicate execution and keeps the records
  eligible for `findMigrationCandidates`.

  `RUDDER_RESUME <node-or-run-id> <claude|codex> <model> [effort] [direction]` is the
  provider/model-aware continuation primitive. It preserves the run's jj workspace and
  identity. Same-provider retargets resume the existing backend session with the new model;
  cross-provider retargets clear the provider-specific session id and start a fresh worker
  with a handoff that tells it to inspect and continue the existing diff. The generated
  `rudder-worker-control` skill maps natural-language pause/resume/model-switch requests to
  ordered `RUDDER_STOP` + `RUDDER_RESUME` markers for each matching live node.

### 14.4b Per-agent done/idle detection: official signals only (`native/src/signals.rs`)
The native TUI runs workers as INTERACTIVE `claude`/`codex` in a PTY (they idle between
turns instead of exiting), so "is this turn done?" can't use process-exit. The robust answer
is each backend's OWN lifecycle signal, NOT scraping its TUI chrome:
- **Claude Code:** a `Stop` hook (fires when the turn ends) + a `Notification` hook matched to
  `idle_prompt` (paused for input), injected via `claude --settings <file>`.
- **Codex:** the `notify` program (fires `agent-turn-complete`), injected via
  `-c notify=["<script>"]` (replacing the baked `notify=[]`). Codex's newer `[hooks]` are
  trust-gated, so unusable for a headless child; `notify` needs no trust.

Both write `<rudder_home>/signals/<run_id>.json` = `{"state":"done"|"input"}`. The poll loop's
interactive arm (`try_wait` Ok(None)) reads this as AUTHORITATIVE: `done` → `mark_run_done`
(one-shot, cleared on consume so a later turn re-fires); `input` → `needs_user_input`. The
`detect.rs` still recognizes permission and user-input prompts for ergonomics, but terminal
chrome is never a completion source. Missing hook wiring fails visibly instead of leaving a
worker stuck or guessing that a mid-tool lull is done. `augment_worker_command`
wires this at the worker spawn sites (Execute/Main/ReviewAll/restart); headless planner modes
(`-p` / `codex exec`) keep process-exit. Both hooks are validated live against the real CLIs
(claude 2.x `Stop`, codex `agent-turn-complete`). The daemon/DAG path (`src/backends.ts`)
already used official signals: `claude -p --output-format stream-json` and `codex exec --json`
(`turn.completed`) + process exit.

**Codex `notify` is not per-conversation (measured on codex 0.162, 2.15.4).** It
fires `agent-turn-complete` for EVERY thread: the hidden title thread Codex runs
~4s into a first turn, and each subagent. Each used to mark the run Done for a
tick (the busy-spinner check reopened it, so the row looked fine) and ring
"ready for review". The script now records the conversation id at
`SessionStart` (the main thread id IS the session id) and ignores `notify` for
other threads and any hook event carrying an `agent_id`; `Stop` and the
conversation's own `notify` report the same turn, so `done` is written once per
turn id. And because Codex fires `Stop` while its spinner is still drawn,
`BUSY_REOPEN_GRACE` keeps a just-completed row from being reopened by it.

**The wiring INVARIANT (v2.5.0, learned the hard way):** every path that (re)spawns a
worker process MUST call `signals::augment_worker_command`. The per-run hook config file
persists across spawns. A relaunch that forgets the wiring is a lifecycle error, not a
different detection mode. Three paths have been bitten: the conflict-resolver respawn,
migration-resume, and re-goal. When adding a spawn path, wire it.
Signal hygiene: hook writes are ATOMIC (`printf > tmp && mv`, v2.6.x) so the poll loop
never reads a torn JSON, and `cleanup_run_signals` removes a run's three signal files on
agent delete.

**What Claude's hooks actually do (measured on 2.1.278, every hook logging, in a pty):**
a normal turn fires `UserPromptSubmit` → `MessageDisplay` (per message) → `Stop`, and
the `idle_prompt` Notification exactly 60s after `Stop`. A local slash command
(`/model`) fires NOTHING. An Esc interrupt fires NOTHING, for four minutes and
counting. Two consequences in the poll loop: a Done Claude row goes back to Running
only on the `working` signal (typing a draft or `/model` repaints without a turn, and
no Stop ever ends a turn that never began), and `WaitSignal::Idle` is the backstop for
any Running row whose pane has been silent at its composer for `IDLE_WITHOUT_SIGNAL`
(60s): a working agent animates its spinner, so a minute of silence with the composer
showing is not a slow turn. Seen live: a main agent whose first prompt got no reply
spun for three hours.

**The one hole in the official signals: a user interrupt.** When you press Esc (or
reject a tool call) in a Claude pane, Claude prints `⎿ Interrupted · What should Claude
do instead?` and fires NOTHING — no `Stop`, no `idle_prompt` notification, verified
against claude 2.1.278 by driving it in a pty. A row used to spin as "running" for a day
after that. `terminal_interrupted_from_lines` (detect.rs) reads that receipt off the pane
and latches `WaitSignal::Interrupted` ("interrupted · waiting for you", tab glyph ⬓); the
`UserPromptSubmit` → `working` signal of the next prompt, or a visible spinner, lifts it.
This is a WAIT state, never completion: an interrupted plan worker must not auto-merge.

**Compaction (measured on Claude 2.1.318 and Codex 0.166).** A manual `/compact` runs
between turns and fires `PreCompact` → `SessionStart` (source `compact`, Claude only)
→ `PostCompact`, all with `trigger: manual`, and no `UserPromptSubmit`, `Stop` or
`notify`. An automatic compaction runs inside a turn (`UserPromptSubmit` … `PreCompact`
→ `PostCompact` … `Stop`), so the turn's own `Stop` ends it. Claude's compaction spinner
(`✻ Compacting conversation… (2s · ↓ 327 tokens)`) used to reopen a Done row through the
busy-screen backstop, Codex reopens on the typed command, and nothing ended either, so
the row read "working" with the agent idle. Now `recent_lines_show_turn_work` (the
reopen and wait-lift test) ignores the compaction spinner, and both backends' `PostCompact`
hooks write `compacted` for a manual compaction only. A Running row with no wait goes
back to Done without the review ping (`settle_after_compaction`); a wait it shows stays.

**The tab glyph reports news, not history** (`tab_status_glyph`). ⊗ marks a failure only
until you next press a key or click in the dashboard (`last_user_activity`), and a Failed
row loaded from disk (no `completed_at`: it died in an earlier session) never pins it.
Before this, two dead runs from a week earlier kept a repo's tab on ⊗ next to a worker
that had quietly finished.

### 14.4c Default task input: automatic intent routing (v4 foundations)
A fresh native task goes through `task_routing.rs`; existing selected-agent
follow-ups retain their addressed path. The actual simple-task default is an
isolated Execute worker. Earlier descriptions of plain input always selecting
Main were stale and are superseded here.

- **Discuss / plan only:** one guarded Main session, no implementation workers.
  Preserve this scope across restart/resume; saving an explicitly requested
  prose artifact does not authorize product edits or delivery.
- **Execute:** one isolated Execute worker, Review then selected `m`/merge-all.
  `/main <task>` is the explicit shared-checkout/delivery-owner path.
- **Plan:** `start_rudder_plan_task` proposes a read-only DAG using the existing
  approval gate. `/plan` remains a hidden compatibility entry, including the
  same protection for explicit discussion/plan-only intent.
- **Optional classifier:** `RUDDER_TASK_ROUTING=decisions` plus `OPENAI_API_KEY`
  invokes TS `__route-task` on a background thread. Rust has no HTTP client.
  The helper redacts outgoing credentials, has bounded stdin/body/deadlines and
  falls back to shared deterministic rules. Fixtures parity-test Rust and TS.
  Home web/phone tasks route once in the home dashboard through the same ingress.
  Legacy task sails retain finite direct execution; non-execute requests are
  rejected until their lifecycle adapter migrates. Do not claim all Cloud task
  entry points already support automatic planning.
- **Retired public workflows:** `/gam` and `/nudge` return a retirement notice;
  existing sessions/transports remain compatible until their users migrate.
- **`/run` was already retired.** Ordinary implementation input supplies the
  one-worker path; do not count this as a new v4 removal.
- **`/ask` was removed.** It used to start a separate `AgentMode::OneOff` agent in the
  main checkout. `OneOff` rows persisted before the removal still load into their own
  `Bucket::OneOff` section and are excluded from merge, merge-all and review-all.

Main and one-off `Done` rows mean direct work completed; they are not mislabeled as
workspace review. If the task explicitly requested shipping, `DeliveryEvidence::for_task`
proof-gates the row as `delivery proof needed` until `rudder done` records kind, target,
verification time, and one or more checks. Only complete evidence may render `deployed`.

### 14.5 Conductor capabilities (BUILT vs PLANNED)
- **Auto-expand from completion** (BUILT). A finished worker reports via **`rudder
  done`** report, and `maybe_ingest_worker_followups` → `ingest_worker_followups` →
  `apply_worker_followups` grows the DAG from its recommended follow-ups. The report
  travels back through one machine-readable channel:
  1. **Sidecar file (authoritative).** The launcher sets `RUDDER_DONE_FILE =
     <workspace>/.rudder/done/<node>.json` on the worker; `rudder done` writes the JSON
     note there (atomic temp+rename, `surfaces.writeCompletionNoteFile`). The conductor
     reads it straight off disk — it never passes through the agent's TUI, so it
     survives any boxing/truncation/wrapping. Keyed by node id; under the gitignored
     `.rudder/` so jj never merges it.
     Main and one-off runs use the same channel keyed by run id. Their reports are
     ingested by `ingest_direct_completion_notes`, including structured `delivery`
     evidence; they do not participate in DAG follow-up expansion.
  2. **Haiku backstop.** If no sidecar yielded structured follow-ups —
     including a FREEFORM prose report (`{summary: raw}` with no `followups` field) —
     `spawn_completion_backstop` runs a one-shot haiku summarizer over the worker's
     `jj_diff_text` (≤16k chars) to reconstruct the note, feeding it the agent's own
     prose. Cleanly-Done workers only (a Failed/Stopped worker's note is read but not
     backstopped, since its half-finished diff invites noise). The run is held
     `pending` (not ingested) until the summarizer returns, so it is never re-spawned.
  `rudder done` enriches the report; it does not determine completion. Backend lifecycle
  hooks or process exit finalize the turn automatically. An explicit empty
  `followups: []` is TRUSTED (no backstop). Guards in
  `apply_worker_followups`: dedupe by normalized title (`followup_title_exists` checks
  queued + running), `MAX_FOLLOWUP_DEPTH = 3` via `followup_gen`, `MAX_PLAN_TASKS = 100`
  cap, soft-by-default deps (hard only with explicit deps), `scope:"out"`
  case-insensitive and recorded-not-injected. The "ingested" ledger
  (`followups_ingested`) is persisted to `.rudder/ingestion-ledger.json` and reloaded
  on startup so a restart never re-ingests/re-summarizes a handled worker; re-goaling a
  worker clears its entry so its NEXT report is ingested. CRITICAL ORDERING: ingest runs
  BEFORE `integrate_ready_plan_nodes` in the poll loop — a candidate is only ingested
  while still `Done`, and integration flips `Done → Merged`, so integrating first would
  drop follow-ups. Every grow is logged to `activity_log`.
- **Reconcile** (BUILT). Typing a task post-launch injects ONE node
  (`reconcile_injection` → `evaluate_completed_reconcile`).
- **Steering** (BUILT: `stop_agent_at` wired to `x`; conductor markers route to
  `merge_agent_at`, `stop_agent_at`, `regoal_agent_at`, and `live_inject_at`):
  merge one, stop, re-goal-via-session-resume, and live-inject. (PLANNED: edge promote/demote,
  extract-shared-node, drop, reorder.)
- **Drift detection + fix** (BUILT). `maybe_handle_drift` (poll loop, ~5s throttle)
  predicts cross-agent collisions: agents are isolated so the signal is two RUNNING
  workers modifying the SAME file (`jj_touched_files` = `jj diff --name-only`).
  **Product decision — AUTONOMOUS, no confirm** (the user chose this; it is consistent
  with the no-confirm conductor bargain): on a newly-detected collision the conductor
  **live-injects a coordination note** into the later-launched agent so it adapts
  in-flight (integrate on top, coordinate via DECISIONS.md) — the LEAST-disruptive
  autonomous fix (no restart, no stop), with the merge-time AI resolver as the
  backstop if they still conflict. Each pair is nudged once (`surfaced_overlaps`) and
  every action is logged to `activity_log`. (Semantic/interface drift via an LLM
  classifier is a gated future enhancement; file-overlap is the shipped heuristic.)
- **Plan-rebase** (BUILT). A typed message while CONDUCTING is classified by
  `classify_new_direction` → `is_structural_direction` (replacement verbs like
  "instead/scrap/rewrite/pivot", OR a message that references a MAJORITY of node
  titles). ADDITIVE → reconcile one node; STRUCTURAL → `start_plan_rebase`, which
  RESUMES the orchestrator session with `build_rebase_request` (states the three zones)
  and sets `rebasing`. `maybe_detect_plan_ready` routes the revised block to
  `evaluate_completed_rebase`, which diffs it against the live zones with the pure
  `diff_plan` (id-join, title-overlap fallback) and applies build-forward, AUTONOMOUSLY:
  **MERGED = baseline** (untouched, referenced as satisfied deps), **RUNNING =
  keep / re-goal (objective changed) / stop (dropped, workspace kept)**, **TODO =
  replaced**. Plan integration is suppressed while `rebasing` so the zones stay stable.
  The diff is logged to `activity_log` (`+N added · M re-goaled · K stopped · J kept`);
  undo rides the jj op-log. A planner that emits no block leaves the current plan intact.

### 14.6 Coordination surfaces
- **`DECISIONS.md`** — jj-tracked, agent-authored shared decisions log. ONE canonical
  entry format (`renderDecisionEntry` in `src/surfaces.ts`): a `## title` heading, labeled
  body lines (**What** / **Did** / **Interfaces** / **Follow-ups** / optional **Why**), and
  a `- **By:** owner · <iso>` footer — uniform and scannable. Three writers, all that
  format: `rudder remember` → `appendDecision`; `rudder done` → `appendCompletionNote`
  (worker completion notes); and the CONDUCTOR → `append_conductor_decision`
  (`native/src/gitio.rs`, via `App::record_decision`) for plan-approval / follow-up
  depth+size-cap deferrals, so its plan/steer reasoning is durable and visible to the
  fleet, not just in the in-pane `activity_log`. Workers re-read it before each step (the
  propagation rules); the board parses it for the memory view (`parseDecisions` in
  `src/board/daemon.ts`, which reads the `## ` blocks and still tolerates legacy bullets).
- **`RUDDER.md`** — read-only, orchestrator-owned, `freshness:`-stamped projection of
  the plan/status that workers re-read (`renderLiveRudderMd`). Git-excluded.
  Native dashboard context writes must mirror the same generated block to every
  known agent workspace, not only the root checkout or a pending workspace.
  The generated status sections are intentionally separate: Active means live or
  waiting, Ready means completed work awaiting review or merge, and Completed is
  terminal history.
- **`RUDDER_SHARED.md`** — local shared context, kept out of Git by `.git/info/exclude`
  (Rudder never edits `.gitignore`), for API tokens, private URLs,
  account ids, env vars, and setup details the user gives Rudder and expects every agent
  to use. It is intentionally separate from `DECISIONS.md` because it may contain
  credential values and must not enter jj/git history. Native task-bar input calls
  `capture_shared_context_from_user_input` for obvious `*_TOKEN=...` / API-key lines,
  `/share <text>` forces an append, and `rudder share "<text>"` does the same from the
  CLI. `write_rudder_context` / `writeLiveRudderMd` mirror the file into active worker
  workspaces next to `RUDDER.md`, and every worker/orchestrator prompt tells agents to
  read it when present. Do not store secret values in `RUDDER.md` or `DECISIONS.md`.
- **`rudder done [--node <id>] '<json>'`** — `{summary, interfaces, followups:[{title,
  why, scope}]}` from stdin or args. `parseCompletionNoteArg` (`src/surfaces.ts`)
  accepts a bare object, a fenced ```json block, and falls back to `{summary: raw}` for
  prose/arrays/primitives. Writes two durable completion channels: the sidecar file at
  `$RUDDER_DONE_FILE` (authoritative) and a human bullet in `DECISIONS.md`. There is no
  PTY-scrape channel. Records only; no jj. See §14.5 for how the
  conductor consumes them.

### 14.7 Merge model
Planned DAG nodes integrate automatically; manually started runs use `m`/`M`. A
hard-dep child launches only once its parent reaches `Merged`. Clean merge is
mechanical jj onto the target bookmark (fast-forward, or `jj new <bookmark>
<run>` when the bookmark moved; see section 5); a
conflict spawns the AI resolver (`start_conflict_resolution_agent` →
`finalize_merge_resolvers`, jj-worded prompt). Undo via `rudder undo` (op-log). See
section 5 / `src/jj.ts` for the run-level merge plumbing.

**Merge-state legibility + durability:**
- There is no auto-merge feature flag or retry-skip ledger. Planned work always
  integrates; a durable conflict state is the blocker until it is resolved.
- A CONFLICTED merge keeps the run `Done` (review bucket) because it is finished
  work awaiting integration. Same rule on
  reload: a run.json with `status:"merge-conflict"` loads as `Done`, not Stopped
  (`agent_status_from_record`).
- Integrated rows persist the jj merge change, target bookmark, exported Git commit,
  and whether `origin/<bookmark>` contains that commit. Native refreshes the remote
  containment state locally and renders `merged locally` versus `pushed`.
- Once every launched DAG node is integrated, the final gate runs `jj resolve --list`,
  `git diff --check`, discovered npm `check`/`test` scripts, and Cargo workspace tests.
  Its durable state is stored in `plan-queue.json`, rendered by the orchestrator, and
  mirrored into `RUDDER.md`; `/verify` reruns a failed gate.
- A persisted `running` row with no native PTY becomes `orphaned` on restart instead
  of being blindly relaunched. A successful fleet handoff becomes `migrated` /
  `cloud-owned`, so local restart cannot duplicate cloud execution.
- A merge REFUSES to start when the integration workspace `@` already has
  unresolved conflicts (`mergeJjRunIntoCurrentWorkspace` guard, unconditional even
  under `--allow-dirty`) — merging onto a conflicted `@` nests conflicts.
- The TUI's `rudder` CLI shell-out (`run_rudder_jj_command`) has a 120s
  timeout with kill+reap, so a hung jj can no longer freeze the dashboard forever.
- Mechanical conflicts (RUDDER.md/DECISIONS.md/RUDDER_SHARED.md, .gitignore
  union, package.json deep-merge, lockfiles) auto-resolve BEFORE any LLM resolver
  (`auto_resolve_mechanical_conflicts`).

**Serialization invariant (`withSchedulerLock`, `src/scheduler.ts`).** The daemon fires
`scheduleTick` (1s interval), `onRunTransition` (per-run `fs.watch`), and the board's
manual approve/merge endpoints — all in ONE process as un-awaited `void` calls. Every op
that reads or moves the graph and the integration bookmark MUST go through
`withSchedulerLock(repoRoot, …)`, which chains them onto a per-repo promise so they run
one-at-a-time. The public entry points lock; internal recursion uses the unlocked `*Core`
variants to avoid self-deadlock (the lock is NOT reentrant). Near-simultaneous
completions are covered by `tests/e2e-orchestrator.test.mjs`.

**Scheduler merges are dashboard merges.** `mergeNodeIntoIntegration` loads the node's
run and calls `mergeJjRunIntoCurrentWorkspace(run, true)`: main gains the node's change,
the checkout follows with its own edits uncommitted, and the node's workspace is sealed.
The commit lands as "rudder: <node title>". Plans make no jj changes (graph edges are
the dependency record); every worker starts from the commit the integration bookmark
points at (`integrationTrunk`), never the checkout's `@`, so a hard dependent sees its
landed parents and `main` gains no empty bookkeeping commits. A conflict leaves the merge as the
checkout's `@` and spawns a resolver in a change on top of it; when the resolver
finishes, `squashResolutionIntoMerge` folds its work into the merge and the same call
lands it. Any other merge failure holds the node blocked with the error.

**Cross-process integration lock (v2.6.x).** `withSchedulerLock` serializes only one
process; a `rudder merge` CLI invocation (what the TUI shells out to) and a daemon tick
are SEPARATE processes sharing the same `@`. The one merge seam,
`mergeJjRunIntoCurrentWorkspace` (jj.ts), takes `.rudder/integrate.lock`
(`withIntegrationLock`, src/rudder-md.ts: mkdir lock, 30s wait, 120s stale takeover,
proceed-unlocked on timeout so a crashed holder never deadlocks). NOT reentrant: its
callers, the scheduler included, must never take it around the call.

### 14.7b Cross-process coordination and locking (the full map)
Multiple OS processes share state: the Rust TUI, each `rudder <cmd>` CLI invocation
(merge/done/share/…), the daemon, worker agent processes, and the orchestrator agent
editing files directly. The rules:
- **Atomic writes everywhere.** Every persisted JSON/state file is written temp+rename
  (TS `writeJson` in src/util.ts — unique temp per write + in-process `withPathLock`;
  Rust `write_config_atomically` / `save_native_run_record` / the ledger persisters;
  signal hooks' `printf > tmp && mv`). A reader can see an OLD file, never a torn one.
- **RUDDER.md** is read-modify-write from BOTH languages, so both take the SAME
  advisory mkdir lock `<repo>/.rudder/rudder-md.lock` (TS `withRudderMdLock`,
  Rust `acquire_rudder_md_lock` in gitio.rs; 50ms retry, 2s wait, 10s stale takeover,
  proceed-unlocked on timeout). The merged write itself is temp+rename on both sides,
  and `merge_generated_rudder_md` / `mergeGeneratedRudderMd` are PARITY
  implementations (duplicate-block collapse, orphan-marker strip, byte-stable
  re-render) — change one, change both, and keep their tests mirrored.
- **Integration into `@`** takes `.rudder/integrate.lock` (above).
- **DECISIONS.md** appends are a SINGLE `appendFile`/append call per entry
  (O_APPEND): concurrent writers can interleave entry ORDER but cannot tear an
  entry. Keep it that way — never split an entry across two appends.
- **`.rudder` ledgers** (ingestion-ledger, followup-gen, plan
  queue) are single-writer BY ASSUMPTION: one dashboard per checkout
  (`runPolicy.sameCheckout: "single-active"`). Two concurrent TUIs on one repo
  would last-writer-win each other's ledgers; that is out of contract.
- **jj** serializes its own op store; concurrent jj commands degrade to
  recoverable "concurrent operation" states, not corruption. The locks above
  exist to avoid stacking LOGICAL merges, not to protect jj internals.

### 14.8 Caps
`MAX_PLAN_TASKS = 100` (per-plan parse cap AND the auto-expand backstop; overflow is
surfaced, never silently truncated). `MAX_FOLLOWUP_DEPTH = 3`. Concurrency:
memory only (`machine_room.rs`), paced by `LAUNCHES_PER_PASS`. A helper whose answer its
parent has is put to sleep after two quiet minutes (`park_answered_helpers`).

### 14.9 Status
Built and shipped: cap=100; the `rudder done` completion report over three channels
(sidecar file, PTY scrape, haiku diff-backstop) with a persisted ingest ledger;
readiness dedup; auto-expand + activity log; steering primitives (re-goal/inject/stop,
`x`); autonomous drift handling (file-overlap to coordination nudge); and plan-rebase
(structural-vs-additive classify to build-forward diff/apply, §14.5). The conductor
loop (plan, approve, then CONDUCT: auto-expand, steer, drift, rebase) is functionally
complete and adversarially hardened across the completion pathway (freeform recovery,
ingest-before-merge ordering, restart durability via the ledger). Planned (approved v3
plan): an explicit `OrchestratorMode` enum/header (behaviour already derives from
`refining`/`rebasing`/`awaiting_approval`), and the remaining DAG-edit steering (edge
promote/demote, extract-shared, reorder).

### 14.10.5 `/gam`: the generator/adversarial pair (2026-08)
Legacy implementation reference. New `/gam` entry is sunset in the v4 foundation
track; resume/transport code is retained for existing sessions and extraction.
The following describes those legacy sessions, not an advertised new workflow.

Two models argue about one piece of work: a GENERATOR implements (normal Execute
worker, dashboard default model, isolated jj workspace unless the `main` keyword
is given), and an ADVERSARIAL reviewer (the model named after `/gam`) questions
it. Only the generator ever edits; the reviewer is read-only by construction —
Claude via a tool ALLOWLIST (`GAM_ADVERSARIAL_CLAUDE_TOOLS`, no Bash because a
Claude Bash call can write), Codex via `--sandbox read-only` (runtime-enforced).
The reviewer is read-only over the FILES, not powerless over the RUN: Rudder
acts on its verdicts, so it can revise, steer the generator mid-turn, or stop it.
The pair renders as a SPLIT worker pane (generator left, adversarial right,
`render_gam_split`) under a status bar and over a dialogue strip carrying the
exchange between them (`^W` `t` hides it); click a half or `^W` `a` to move
between them; wheel routes to whichever half is under the pointer.

- **Transports, not typing (`native/src/gam_link.rs`, 2.14.81).** Packets,
  revisions and steers are PUSHED into the live sessions and answers come back
  STRUCTURED; the old bracket-paste + screen scrape is only the fallback.
  - *Claude halves* get a per-run MCP server (`rudder-native gam-channel <dir>
    <role> --channel`) loaded with `--mcp-config` +
    `--dangerously-load-development-channels server:rudder_gam`. Rudder drops a
    message in `<rudder home>/gam/<run>/inbox/`, the server pushes it as a
    `notifications/claude/channel` event (mid-turn too), and verdicts/rebuttals
    come back as `gam_verdict` / `gam_reply` TOOL CALLS written to `outbox/`.
    Measured, not assumed: Claude treats channel content as untrusted and
    IGNORED a mid-turn steer even when the user prompt vouched for it; it acts
    once `--append-system-prompt` names the channel and a per-run nonce
    (`claude_link_system_prompt`). Both flags are variadic, so they go at the
    FRONT of the argv or they swallow the prompt. Rudder answers the dev-channel
    consent dialog itself, reads the startup banner (joined across wrapped
    lines) to decide the channel is live, and pastes if a push draws no output
    within 20s.
  - *Codex halves* run `codex --remote unix://…` against a private `codex
    app-server` started by a `/bin/sh` wrapper in the pane's process group (a
    group SIGKILL takes both). Rudder connects as a second websocket client
    (tungstenite over the UDS; the socket path is a symlink, resolve it):
    `turn/start` between turns (reviewer turns carry an `outputSchema`, so the
    verdict is schema JSON), `turn/steer` with `expectedTurnId` mid-turn, and
    the turn's agent messages from `turn/completed`. Pick the NON-ephemeral
    loaded thread (the server titles the session in an ephemeral thread of its
    own), retry `thread/resume` while the first rollout is still being written,
    and let the LINK write the run's completion signal: `notify` fires for the
    title thread too and marked a generator Done mid-turn. The link queues the
    answer before writing `done`, and a reply block often sits in an EARLIER
    agent message than the final one.
  - Links are off under `cargo test` and with `RUDDER_GAM_LINK=0`, and only
    wired when the CLI has the feature (Claude Code >= 2.1.80, `codex --help`
    lists `--remote`). The split's half titles show `⇄ channel` / `⇄ app-server`
    while a link carries the traffic.
- **Grammar** (`parse_gam_args`): `/gam [main] [<reviewer>] [gen <generator>]
  <task>`, each side `<claude|codex|opencode> [model] [effort]` or a bare model
  alias; `main` and the two sides go in any order before the task. Bare aliases
  (`/gam fable …`) resolve through `known_model_backend`, NEVER
  `backend_for_model`, which guesses Claude for any word and would eat task
  verbs. After a provider, a word is a model only if that backend knows it or it
  is id-shaped (`gam_token_is_model_for`): "/gam claude fix the bug" used to run
  a model called "fix". A provider alone gets its flagship
  (`flagship_model_for`, the same table as `/fast`), a model alone its default
  effort, and a typed effort is honored (it used to be dropped). No reviewer spec
  means `default_gam_reviewer`: the OTHER provider's flagship, across from the
  GENERATOR's backend (so `gen codex` gets a Claude reviewer). No `gen` means the
  dashboard model writes. opencode can generate but never review.
- **Picker** (`gam_suggestions`, models.rs): a state machine over the typed
  words. Bare `/gam`: first row is "/gam <task>" naming the default pair (the
  default selection never rewrites the line), then "same pair" + "/gam again"
  when a pair is remembered, then the reviewer providers (claude, codex). Then
  the reviewer's models, then an OPTIONAL generator step (first row keeps the
  line, then `gen <provider>` rows), then the generator's models. Model rows are
  `model_suggestions_for`, never a duplicated list. The Enter-capture window
  covers the four gam chooser actions only; task words empty the palette.
  `gam_line_preview` feeds the task-bar hint ("gam · X writes · Y reviews
  (read-only) · isolated workspace"), with same-model and opencode warnings.
- **Last pair** (`GamLastPair`): saved after every successful launch as
  `gam.last {generator, reviewer, inMain, task}` in config.json
  (`save_gam_last_pair`; a no-op under `cfg!(test)` without RUDDER_HOME), loaded
  into `App::gam_last`. `GamLastPair::spec_line` puts it back on the line as
  grammar that parses to the SAME pair (effort always spelled, "auto"
  included). `/gam again` reruns it on its task.
- **Status bar** (`gam_status_bar_lines`, render.rs): one or two rows above the
  split (none under 12 rows) with round, who has the ball (writing the first
  draft / answering objection N / reviewing turn N / checking in), steers,
  queued notes and the last verdict, plus key hints. A settled pair states its
  outcome, reason and next step, wrapping to two rows rather than cutting the
  next step. Sidebar labels come from `gam_row_status_label` ("gam · under
  review", never "done · press m" while a verdict is pending). Each PTY is sized
  to its half's INNER rect (it used to be the outer, so lines wrapped 2 columns
  late), and mouse hit-testing uses the same outer `worker_area` render does.
- **Outcomes**: Accepted, Escalated, Halted (reviewer `stop`), Stalled (same diff
  and same reply two rounds running; was an Escalated), StoppedByUser (`^W x`,
  or the generator's row stopped/failed mid-turn, which used to leave the pair
  "writing" forever). Reasons persist as `outcomeReason`.
- **Keys**: `^W a` swap halves, `^W t` dialogue, `^W i` brief the reviewer
  (`/tell ` on the task line), `^W x` stop the loop (Esc to any running half,
  never a kill; both panes stay live). Nav mode takes the same letters bare.
  `m` on a reviewer row merges its generator.
- **`/tell <note>`**: queued in `GamState::user_notes` (persisted as
  `pendingNotes`) and delivered in the NEXT review or interim packet under a
  "FROM THE USER" section, sentinel-neutralized, then cleared. Typing it into the
  reviewer at once could end its turn without a verdict. A settled pair has no
  next packet, so the note goes straight in via `live_inject_at`. Notes show in
  the dialogue as `GamMessageKind::Note`.
- **Round loop** (`poll_gam_pairs`, runs every heartbeat after status updates):
  generator turn Done → lift its optional `{GAM_REPLY_START..END}` reply note →
  packet (original task + earlier dialogue + last objection/reply + `jj_diff_text`
  bounded at 16k with a VISIBLE truncation marker) pasted into the reviewer pane
  → reviewer turn Done → parse `{GAM_VERDICT_START..END}` JSON from its screen →
  route accept / revise (becomes the generator's next user turn) / escalate /
  stop. No round cap: the pair ends when the reviewer accepts, escalates or
  stops, or when the generator stops making progress (same diff AND same
  rebuttal two rounds running). `GAM_RUNAWAY_ROUNDS = 40` is a pure runaway
  backstop. Unparseable verdicts escalate rather than guess. Both panes stay live
  after settling for manual driving.
- **The reviewer can stop the run** (`stop` verdict → `halt_gam_pair`): it kills
  the generator's PTY through `stop_agent_at`, freezes its workspace, and settles
  `GamOutcome::Halted`. Distinct from `escalate`, which leaves the generator idle
  but alive — an escalation is "a human should decide", a stop is "continuing is
  worse than stopping". The REVIEWER pane is deliberately left running, because
  the user's first question after an unexpected stop is "why?" and it is the only
  agent that can answer.
- **The reviewer can steer mid-turn** (`GamPhase::AwaitingInterim`): a reviewer
  that only speaks between turns cannot stop the turn that is going wrong. While
  the generator is Running, every `GAM_INTERIM_INTERVAL` (150s) Rudder sends the
  reviewer a DIFFERENT packet — partial diff plus the tail of the generator's
  live pane (`gam_pane_tail`) — on a contract of continue / steer / stop.
  `steer` is injected into the running generator's session and does NOT end the
  turn or bump `round` (it bumps `steers`); `stop` halts; anything else,
  including an unparseable block, means continue, because interrupting a turn on
  a guess is worse than missing a check. Skipped with no reviewer turn spent when
  the (diff, pane) fingerprint is unchanged, so a quiet turn is free. The watch
  is armed only by a live turn (`next_interim_at`, transient), so it never runs
  after a restart or after settling, and an unanswered check is abandoned UNREAD
  after `GAM_INTERIM_TIMEOUT` — no review packet flows while one is out, so a
  wedged reviewer would otherwise freeze the pair, and a pane still mid-turn
  holds half a verdict at best.
- **Relayed text cannot forge a control line** (`neutralize_gam_sentinels`): the
  reviewer's PTY echoes whatever we paste, and a diff CONTEXT line (no `+`) or a
  raw pane tail can be a bare sentinel — trivially so when the pair is working on
  Rudder itself. Echoed sentinels are prefixed `(quoted) ` so they stay readable
  and stop matching. The contract template the packet itself carries is caught by
  the existing template guard in `parse_gam_verdict`.
- **The dialogue is first-class** (`GamState.transcript`): every objection,
  rebuttal, steer and final verdict, bounded at `GAM_TRANSCRIPT_LIMIT`. It serves
  three readers — the user (the strip under the split, `^W t`), the reviewer
  (earlier rounds are quoted back in every packet, so an argument survives its own
  session being compacted; the CURRENT round is never duplicated there because it
  has anchored sections), and a restart (it is the only part of the exchange that
  outlives the PTYs).
- **Zero new filesystem state by design**: packets/replies cross through PTY
  stdin + the terminal buffers Rudder already owns; the only durable state is
  the `gam` object inside each run.json (role, peerId, round, runawayRounds,
  phase, task, lastObjection, lastReply, steers, transcript). Signals reuse
  `<rudder_home>/signals/<run_id>.json`.
- **Turn-start window** (`GAM_TURN_START_GRACE`): a revision or a steer is
  injected while the generator row still reads Done — status only flips to
  Running when the new turn's first output arrives. Delivering a review packet in
  that window re-reviews the diff just judged, and since neither the diff nor the
  reply has moved, the progress gate reads it as a stall and ends the pair one
  heartbeat after the revision was sent. `poll_gam_pairs` therefore skips a Done
  generator whose last input landed after its completion, bounded in time so a
  dead PTY cannot wedge the loop shut. (The stall gate only became reachable when
  `last_progress` started being written back to the ROWS: it had been set on a
  local clone and dropped, so no stall was ever detected.)
- **Freshness gate**: `GamState.awaiting_since` (transient, not serialized) is
  stamped at delivery; routing requires the reviewer's `completed_at` AFTER it.
  Without this, the reviewer's PREVIOUS Done satisfied the wait one frame after
  delivery and routed its stale screen ("no verdict block" escalations on
  delivery tick). Post-restart there is no timestamp; the PTYs are gone anyway
  so routing escalates visibly.
- **Testing hazard that cost an afternoon**: test fakes must read their PTY
  stdin in the FOREGROUND. A background `cat >> log &` gets SIGTTIN-stopped on
  the controlling terminal, silently never reads, the ~1KB kernel tty input
  queue fills, and master writes BLOCK until child exit then fail EIO — which
  looks exactly like an App bug. Foreground `cat >> log` drains correctly.

### 14.10.6 Parallel isolated agents across tasks
Parallel attempts or multi-part work run as ordinary isolated workers coordinated from `All agents` or decomposed through `/plan`:
- `/plan` decomposes a goal into a task DAG (`PlanState` in `plan-queue.json`), presents it for approval, and launches ready workers while the machine has memory, each in its own jj workspace.
- Separate tasks or variations started from the dashboard or `All agents` each get their own isolated workspace. A background jj diff checks for changes at the end of the turn. Only confirmed manual changes prompt review or merge with `m`.

### 14.10 Product decisions (the durable "why")
Recorded so future contributors do not relitigate them:- **Autonomy without a confirm gate.** The conductor acts unilaterally (auto-expand,
  drift-fix, plan-rebase, merges). The bargain is VISIBLE (every action lands in
  `activity_log`) and UNDOABLE (jj op-log via `rudder undo`), not gated. The only
  explicit-intent action is reverting already-MERGED work (build-forward).
- **Several plans, no shared state.** `/plan` is no longer at-most-one: each plan owns
  its own `PlanState`, workspaces and merges, and talking to an orchestrator's pane edits
  THAT plan. There is deliberately no cross-plan coordination — two plans that touch the
  same files rejoin at the same place every isolated worker does, the merge. The task pane
  routes into no existing plan: a fresh task chooses discussion, one worker or a
  new proposed plan through automatic intent routing.
- **Explicit isolation.** Automatically planned DAG workers and plain Execute
  workers get their own jj workspace under the excluded managed directory.
  Explicit main-owner runs intentionally
  use the real checkout so one agent can finish repository/release/deployment steps.
  The only real cross-agent risks for isolated work are a future merge conflict (jj
  records it, the AI resolver fixes it) or interface drift (the hard edge is the guard).
- **Delivery is evidence, not inference.** `Done`, local merge, push, and deployment are
  orthogonal. A shipping request stays actionable until the completion sidecar provides
  a concrete kind/target, verification timestamp, and smoke checks. Never infer deployed
  from `git push`, a clean process exit, or a build artifact alone.
- **TUI-primary scheduler, daemon projector.** The Rust TUI is the sole worker scheduler
  in interactive use and hosts the PTYs in-process; the daemon runs projector-only
  (`scheduler:false`) while the TUI is live, so there is never a double-launch. One
  one-way, coalesced `graph.json` mirror; the TUI never reads it back.
- **Determinism by construction.** Scheduling, merge, and lifecycle are a pure state
  machine over the DAG (`next_node_to_launch` has no side effects); the LLM
  non-determinism is quarantined in isolated workspaces and rejoins only at explicit
  gates. Readiness is a single shared spec (`tests/fixtures/readiness-cases.json`),
  parity-tested across Rust and TS.
- **Soft vs hard edges.** Hard edges (wait for MERGE) are the minimal blocking set; soft
  edges are context-only so siblings run in parallel.
- **Graceful completion capture.** Three channels plus a diff-backstop so even a silent
  or prose-only agent advances the plan; an explicit empty follow-up list is trusted.
- **Thin theme.** Emphasis by COLOR, not weight (uniform font). No em dashes in UI or
  copy; no "massively parallel" framing in marketing.
- **jj is the substrate.** Internally jj (Jujutsu), externally git; global undo via
  `jj op restore`. Never reintroduce the removed "R restart" agent feature.

---

## 16. Cloud operations discoveries

- Workspace heartbeats are liveness signals, not user activity. Never advance
  `last_activity_at` from a periodic worker heartbeat; idle shutdown must be based on
  attach/input/control activity while still requiring zero live clients.
- A manual stop is a desired-state boundary. Late worker heartbeats and final exit
  reports must not move a `stopped` workspace back to `running` or `failed`.
- Terminal replay must be byte-bounded and coalesced. Replaying every historical PTY
  chunk separately caused more than 10,000 WebSocket frames for a single attach and
  made local keystroke echo take over a second.
- Fly volumes are billed while unattached. Workspace deletion/GC must retain enough
  state to retry a failed volume deletion and must not lose orphan volume ids.

---

## Execute: Discoveries

### 2026-07-17: direct-task ownership and truthful delivery

- The installed system Codex already supports plugins, Computer Use, goals, and the
  required notifier. Capability loss inside Rudder was self-inflicted by explicit
  `features.*=false` overrides, not a Codex limitation. Keep worker and planner
  profiles separate, and prefer the current system binary over the old managed fork.
- A native `process` record is an ownership claim: it is valid only while the same
  dashboard owns a live `TerminalPane`. Dropping a PTY while persisting `Running`
  produces phantom work. Graceful exit must persist `Paused` and delete `process`.
- Plain tasks need a single owner that can cross the implementation-to-delivery seam.
  DAG planning remains valuable but must be explicit (`/plan`), because a read-only
  planner plus isolated implementation workers has no inherent owner for versioning,
  pushing, installing, or production verification.
- Deployment cannot be inferred from process completion, a local merge, or a push.
  Persist structured evidence and require a target, verification timestamp, and smoke
  checks before any native/web/context surface says `deployed`.
