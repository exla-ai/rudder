import path from "node:path";
import type { BackendId, RunRecord } from "../types.js";

/** Where a harness saves the files it makes for one conversation outside the
 * agent's workspace: the images it generates, the documents it writes for
 * itself. A chat names them by bare file name, so the viewer looks there after
 * the workspace and the checkout (file-refs.ts). A harness that writes into
 * its workspace needs no entry. */
const OUTPUTS: Partial<Record<BackendId, (home: string, conversation: string) => string>> = {
  antigravity: (home, id) => path.join(home, ".gemini", "antigravity-cli", "brain", id),
  codex: (home, id) => path.join(home, ".codex", "generated_images", id),
};
const CONVERSATION = /^[A-Za-z0-9._-]{1,128}$/;

/** The folders a chat's harness saved its files in: its current conversation
 * first, then the ones it left (an edited message, a rewind, a model switch),
 * newest first. */
export function harnessOutputs(run: Pick<RunRecord, "backend" | "session">, home: string): string[] {
  const folder = OUTPUTS[run.backend];
  if (!folder) return [];
  const ids = [run.session?.nativeSessionId, ...[...run.session?.previousSessionIds ?? []].reverse()];
  return ids.filter((id): id is string => typeof id === "string" && CONVERSATION.test(id) && id !== "." && id !== "..").map((id) => folder(home, id));
}
