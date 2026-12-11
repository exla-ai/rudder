import type { EffortLevel } from "./types.js";

/** Rudder's one default reasoning tier. Matches `DEFAULT_EFFORT` in native/src/models.rs. */
export const DEFAULT_EFFORT: EffortLevel = "high";

export const EFFORT_LEVELS: readonly EffortLevel[] = ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"];

export function isEffortLevel(value: unknown): value is EffortLevel {
  return EFFORT_LEVELS.includes(value as EffortLevel);
}

/**
 * Effort config for every Codex launch. Always explicit: unset would fall
 * through to the user's global Codex config, which is how the measured v4
 * session ran every step at its highest tier (PLAN.md section 20).
 */
export function codexEffortConfigArgs(effort: EffortLevel | undefined): string[] {
  return ["-c", `model_reasoning_effort="${effort ?? DEFAULT_EFFORT}"`];
}
