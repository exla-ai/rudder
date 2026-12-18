import { queryOwnerSurface } from "./project-files/engine.js";

function validateRunId(runId: string) {
  if (!runId || runId.length > 256 || /[\x00-\x1f\x7f]/.test(runId)) throw new Error("Invalid terminal identity");
}

/** Read only the current owner's classification. Even an explicit UI
 * refresh must not start streaming or persisting terminal output. */
export async function readOwnedInputState(repo: string, runId: string, signal = AbortSignal.timeout(3000)) {
  validateRunId(runId);
  const { raw } = await queryOwnerSurface(repo, "input-state", signal, undefined, runId);
  const frame = JSON.parse(raw).input_state;
  if (frame?.state === "unavailable" && frame.updatedAt === null) return { state: "unavailable", updatedAt: null };
  if (!["clear", "menu_open", "composer_not_empty", "permission_prompt", "rate_limit_prompt", "goal_menu"].includes(frame?.state)
    || !Number.isSafeInteger(frame.updatedAt) || frame.updatedAt <= 0) throw new Error("Invalid terminal input state");
  if (frame.pickerId !== undefined && (frame.state !== "menu_open" || typeof frame.pickerId !== "string"
    || !/^[0-9a-f]{64}$/.test(frame.pickerId))) throw new Error("Invalid terminal picker");
  return { state: frame.state, updatedAt: frame.updatedAt, pickerId: frame.pickerId };
}

/** A historical marker grants no terminal stream authority. Only the current
 * owner may authorize reading a retired run's persisted mirror. */
export async function readOwnedScreen(repo: string, runId: string, signal = AbortSignal.timeout(3000), allowHistory = true) {
  validateRunId(runId);
  const { raw, status } = await queryOwnerSurface(repo, "screen", signal, undefined, runId);
  const frame = JSON.parse(raw).terminal_screen;
  if (allowHistory && frame?.version === 1 && frame.type === "terminal-history" && frame.runId === runId) {
    return { ...frame, owner: status.owner };
  }
  if (frame?.version !== 1 || frame.type !== "terminal-screen" || typeof frame.generation !== "string"
    || !Number.isSafeInteger(frame.sequence) || frame.sequence < 0 || frame.screen?.format !== "vt100-ansi-v1"
    || typeof frame.text !== "string") throw new Error("Complete terminal screen is unavailable");
  return { ...frame, owner: status.owner, updatedAt: Date.now() };
}
