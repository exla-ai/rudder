---
name: rudder-burst
description: Use rudder-burst on a Rudder Cloud home for portable builds and full test suites. Submit once and wait. Rudder queues builds, prefers warm project caches and learns which quick checks to keep local. Keep interactive work and commands requiring home services local.
---

# Heavy builds on the burst build pool

The home machine is shared by every agent on the account. A release build or a
full test suite there slows all of them down and can run the machine out of
memory. `rudder-burst` runs the command on a builder machine instead: a
dedicated machine (16 CPU, 32 GB by default) with its own warm caches, leased
for the length of the command.

Only use it when `command -v rudder-burst` succeeds. Elsewhere (a laptop, a
plain VM), run the command normally.

## Run a command

Run the command once from inside the repository and wait for it to finish.
Skip availability checks and status loops. The queue dispatches automatically
as builders free up. Keep quick single-file tests and trivial commands local.

```sh
rudder-burst cargo build --release
rudder-burst npm test
rudder-burst 'cargo test --workspace && npm run build'
```

It uploads the repository (only what changed since the last run; `.gitignore`d
paths such as `target/` and `node_modules/` stay home and are never deleted on
the builder, so its build outputs stay warm), runs the command in the same
directory relative to the repo root, streams stdout and stderr, and exits with
the command's exit code. Ctrl-C stops the remote command.

## Bring outputs home

Nothing comes back unless asked for. Use `--pull` with a path relative to the
repo root, as often as needed:

```sh
rudder-burst --pull target/release/rudder-native cargo build --release
rudder-burst --pull dist/ npm run build
```

A trailing slash copies a directory's contents into the same directory at home.

## Scheduling

- Two successful checks that each run in at most five seconds and less time
  than their upload put that same check on the home next time. A slow or
  failed local run clears the decision. Use `--remote` to require a builder.
- `--wait N` sets the queue budget in minutes (default 10). Zero requests an
  immediate slot. Timeout exits 75 without running the command. Use
  `--or-local` only when the home can safely handle it. Without a configured
  pool the command runs on the home unless you require a builder.
- `--minutes N` sets the renewable lease after startup (default 10). A cold
  start may take a minute. The builder installs Rust and Go on first boot.
- `--env NAME=VALUE` sets a command variable. Keep secrets out of arguments.
  Rust uses sccache by default. `--env CARGO_INCREMENTAL=1` selects incremental
  compilation for that command and disables sccache.
- `--git` includes Git metadata. Use it only for builds that require it.
- `rudder-burst status` shows queue depth and leases for diagnosis.
  `rudder-burst clean` deletes this repo's build directory on one builder.
