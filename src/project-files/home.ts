import { engineFileGrants, sameFileScope } from "./engine.js";
import { runRecordPath } from "../state.js";
import type { RunRecord } from "../types.js";
import { readJson } from "../util.js";
import { readFileRef, saveFileRef, type FileRefDependencies, type FileRefPolicy } from "./file-refs.js";
import { harnessOutputs } from "./harness-outputs.js";
import { FILE_LIMITS, ProjectFileError, ProjectFileService } from "./service.js";
import type { FileDocument, FileDownload, FileListing, FileScope, FileWriteResult, ProjectFileRequest, ProjectFileResult } from "./types.js";

/** Used only by the authenticated home RPC receiver, after selecting its own
 * registered project. No browser path or control-plane cwd chooses the root.
 */
export class HomeProjectFiles {
  #services = new Map<string, ProjectFileService>();
  #active = 0;
  constructor(private readonly grants = engineFileGrants) {}
  async scopes(repo: string, signal = AbortSignal.timeout(3000)): Promise<FileScope[]> {
    return this.#bounded(async () => (await this.grants(repo, signal)).map(grant => grant.scope));
  }
  async dispatch(repo: string, request: ProjectFileRequest, signal?: AbortSignal): Promise<ProjectFileResult> {
    return this.#bounded(async () => this.#service(repo).dispatch(request, signal));
  }
  /** A file a chat message in this project names (file-refs.ts). The home's
   * own account only: the Cloud route checks that before it asks. */
  async fileRef(repo: string, request: unknown, policy: FileRefPolicy, signal = AbortSignal.timeout(FILE_LIMITS.timeoutMs)) {
    return this.#bounded(async () => readFileRef(request, this.#fileRefs(repo, policy), signal));
  }
  /** Save a file opened from a chat (file-refs.ts saveFileRef). The home's own account only. */
  async fileRefSave(repo: string, request: unknown, policy: FileRefPolicy, signal = AbortSignal.timeout(FILE_LIMITS.timeoutMs)): Promise<FileWriteResult> {
    return this.#bounded(async () => saveFileRef(request, this.#fileRefs(repo, policy), signal));
  }
  #fileRefs(repo: string, policy: FileRefPolicy): FileRefDependencies {
    return {
      grants: (bounded) => this.grants(repo, bounded),
      list: async (scope, path, bounded) => await this.#service(repo).dispatch({ version: 1, operation: "list", scope, path }, bounded) as FileListing,
      read: async (scope, path, knownRevision, bounded) => await this.#service(repo).dispatch(
        { version: 1, operation: "read", scope, path, ...(knownRevision ? { knownRevision } : {}) }, bounded) as FileDocument,
      download: async (scope, path, bounded) => await this.#service(repo).dispatch({ version: 1, operation: "download", scope, path }, bounded) as FileDownload,
      write: async (scope, path, baseRevision, text, bounded) => await this.#service(repo).dispatch(
        { version: 1, operation: "write", scope, path, baseRevision, text }, bounded) as FileWriteResult,
      outputs: async (runId) => {
        const run = await readJson<RunRecord>(runRecordPath(repo, runId));
        return run ? harnessOutputs(run, policy.home) : [];
      },
      policy,
    };
  }
  #service(repo: string): ProjectFileService {
    let service = this.#services.get(repo);
    if (!service) {
      if (this.#services.size >= 64) throw new ProjectFileError("busy", "Too many file workspaces are open");
      service = new ProjectFileService(async (scope, bounded) => {
        const grant = (await this.grants(repo, bounded)).find(item => sameFileScope(scope, item.scope));
        if (!grant) throw new ProjectFileError("denied", "Project file access is no longer current");
        return grant;
      });
      this.#services.set(repo, service);
    }
    return service;
  }
  async #bounded<T>(work: () => Promise<T>): Promise<T> {
    if (this.#active >= 8) throw new ProjectFileError("busy", "Too many project files are open");
    this.#active++;
    try { return await work(); } finally { this.#active--; }
  }
  close(repo: string): void { this.#services.delete(repo); }
}
