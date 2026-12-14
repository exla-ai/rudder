import path from "node:path";
import type { EffortLevel } from "./types.js";
import { rudderHome } from "./util.js";

/**
 * OpenCode's TUI ignores `-m` when reopening a `--session` and sends the
 * variant it last used in `model.json`, whatever the config says, so Rudder's
 * plugin (`native/src/opencode_plugin.mjs`, installed in the signals dir)
 * enforces the run's model and effort on every root message. The environment
 * that loads the plugin and names them, as `NAME=value` pairs; none without a
 * model. The dashboard builds the same (`native/src/launch.rs` `opencode_tui`).
 */
export function opencodeEffortEnv(model: string | undefined, effort: EffortLevel | undefined): string[] {
  const trimmed = model?.trim();
  if (!trimmed) {
    return [];
  }
  const plugin = path.join(rudderHome(), "signals", "opencode-plugin.mjs");
  const env = [
    `OPENCODE_CONFIG_CONTENT=${JSON.stringify({ plugin: [plugin] })}`,
    `RUDDER_OPENCODE_MODEL=${trimmed}`,
  ];
  if (effort) {
    env.push(`RUDDER_OPENCODE_VARIANT=${effort}`);
  }
  return env;
}
