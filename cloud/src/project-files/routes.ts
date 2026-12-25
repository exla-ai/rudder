import type { IncomingMessage, ServerResponse } from "node:http";
import { CloudProjectFiles, CloudProjectFileError, jsonBody, SAVE_BODY_BYTES, SAVE_TOO_LARGE, type CloudFileScope } from "./relay.js";
import { AgentSetupRoutes, AGENT_SETUP_PATHS } from "./agent-setup.js";
import { AgentNotesRoutes, AGENT_NOTES_PATH } from "./agent-notes.js";
import { FileRefRoutes, FILE_REF_PATH } from "./file-refs.js";
import { DOWNLOAD_PATH, FileDownloads } from "./downloads.js";
import { RequestSlots } from "../request-slots.js";

type Dependencies = {
  workspace(accountId: string, workspaceId: string): { homeId: string };
  /** The account's own connected home (the Files page's agent setup), or null. */
  ownHome(accountId: string): string | null;
  rpc(homeId: string, method: string, params: Record<string, unknown>, signal: AbortSignal): Promise<unknown>;
};
/** The most one file's answer can take (home-control-sessions.ts), held for a
 * request until its real size is known. */
const FILE_BYTES = 24 * 1024 * 1024;
/** Closes the connection of a browser that takes nothing for this long, so it
 * cannot keep its room. A slow one is safe: at 250 kbit/s the socket still moves
 * every 30 s, because the kernel buffers megabytes at a time. */
const STALLED_MS = 60_000;
type Binding = { scope: CloudFileScope; accountId: string; homeId: string; workspaceId: string; expires: number };
const key = (scope: CloudFileScope, accountId: string): string => JSON.stringify([accountId, scope.projectId, scope.workspaceId, scope.attemptId, scope.ownerEpoch]);
function validScope(value: unknown): value is CloudFileScope {
  const scope = value as CloudFileScope;
  return Boolean(scope && [scope.projectId, scope.workspaceId, scope.attemptId].every(value => typeof value === "string" && value.length > 0 && value.length <= 256 && !/[\x00-\x1f\x7f]/.test(value))
    && Number.isSafeInteger(scope.ownerEpoch) && scope.ownerEpoch >= 0);
}

/** The Cloud repository id routes RPC; FileScope.workspaceId remains the actual
 * execution workspace id. Keep that distinction rather than redefining either.
 * Cached bindings only route reads. The home reauthorizes actual custody twice.
 */
export class ProjectFileRoutes {
  #bindings = new Map<string, Binding>();
  #relay: CloudProjectFiles<string>;
  readonly #listing = new RequestSlots(8, 64);
  readonly #lists = new RequestSlots(8, 64);
  /** Bytes of files on their way to browsers: 4 of the largest for an account
   * and 11 in all, so a 1 GB machine keeps room for the rest of Cloud. */
  readonly #contents = new RequestSlots(4 * FILE_BYTES, 11 * FILE_BYTES);
  #setup: AgentSetupRoutes;
  #notes: AgentNotesRoutes;
  #fileRefs: FileRefRoutes;
  #downloads = new FileDownloads();
  constructor(private readonly dependencies: Dependencies) {
    this.#setup = new AgentSetupRoutes(dependencies);
    this.#notes = new AgentNotesRoutes(dependencies);
    this.#fileRefs = new FileRefRoutes(dependencies);
    this.#relay = new CloudProjectFiles({
      authorize: async (accountId, scope, signal) => {
        signal.throwIfAborted();
        const binding = this.#binding(accountId, scope);
        return { scope, homeId: binding.homeId };
      },
      rpc: (homeId, method, request, signal, accountId) => {
        // authorize immediately precedes this callback. The binding is keyed
        // by scope and was supplied only by the selected authenticated home.
        const binding = this.#binding(accountId, request.scope);
        if (binding.homeId !== homeId) throw new CloudProjectFileError(403, "Project file access changed");
        return this.dependencies.rpc(homeId, method, { workspaceId: binding.workspaceId, request }, signal);
      },
    });
  }
  #binding(accountId: string, scope: CloudFileScope): Binding {
    const binding = this.#bindings.get(key(scope, accountId));
    if (!binding || binding.accountId !== accountId || binding.expires <= Date.now()
      || this.dependencies.workspace(accountId, binding.workspaceId).homeId !== binding.homeId) {
      throw new CloudProjectFileError(403, "Refresh this project's file workspaces");
    }
    return binding;
  }
  /** A download link (downloads.ts), answered before any account check. */
  serveDownload(req: IncomingMessage, res: ServerResponse, url: URL): boolean {
    return this.#downloads.serve(req, res, url);
  }
  /** POST {from, query}: a download link for the file a Files GET (`project-files`,
   * operation=download) or a chat file link (`file-ref`, download=1) names. */
  async #download(req: IncomingMessage, url: URL, accountId: string, signal: AbortSignal): Promise<unknown> {
    if (req.method !== "POST" || url.search) throw new CloudProjectFileError(405, "Send the download as a JSON POST");
    const body = await jsonBody(req, 16 * 1024, "Invalid download request", signal) as { from?: unknown; query?: unknown } | null;
    if (!body || typeof body !== "object" || Object.keys(body).some((k) => k !== "from" && k !== "query")
      || typeof body.query !== "string" || body.query.length > 8192) throw new CloudProjectFileError(400, "Invalid download request");
    const file = body.from === "project-files" ? await this.#relay.download(accountId, body.query, signal)
      : body.from === "file-ref" ? await this.#fileRefs.download(body.query, accountId, signal)
      : null;
    if (!file) throw new CloudProjectFileError(400, "Invalid download request");
    return this.#downloads.hold(file);
  }
  /** Holds room until the response is written or its connection closes. A folder
   * list over the limit is refused; a file waits its turn, and the answer tells
   * it how large it turned out to be. */
  async #admit(res: ServerResponse, accountId: string, list: boolean, signal: AbortSignal): Promise<((bytes: number) => void) | null> {
    const hold = list ? this.#lists.take(accountId) : await this.#contents.wait(accountId, FILE_BYTES, signal).catch(() => null);
    if (!hold) throw new CloudProjectFileError(429, "Too many project files are open");
    if (res.closed) {
      hold();
      return null;
    }
    res.once("close", () => hold());
    res.setTimeout(STALLED_MS);
    return list ? null : hold;
  }
  async handle(req: IncomingMessage, res: ServerResponse, url: URL, accountId: string): Promise<boolean> {
    const setup = AGENT_SETUP_PATHS.includes(url.pathname);
    const notes = url.pathname === AGENT_NOTES_PATH;
    const fileRef = url.pathname === FILE_REF_PATH;
    const download = url.pathname === DOWNLOAD_PATH;
    if (!setup && !notes && !fileRef && !download && !["/api/app/project-files", "/api/app/project-file-scopes"].includes(url.pathname)) return false;
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("X-Content-Type-Options", "nosniff");
    const controller = new AbortController();
    const cancel = () => controller.abort();
    req.once("aborted", cancel); res.once("close", cancel);
    try {
      const save = req.method === "POST" && url.pathname === "/api/app/project-files";
      if (!setup && !notes && !fileRef && !download && req.method !== "GET" && !save) throw new CloudProjectFileError(405, "Use GET to read project files and POST to save one");
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
      let sized: ((bytes: number) => void) | null = null;
      if (url.pathname === "/api/app/project-files" || url.pathname === "/api/app/agent-setup/files" || fileRef || download) {
        sized = await this.#admit(res, accountId, req.method === "GET" && !fileRef && url.searchParams.get("operation") === "list", signal);
      }
      let result: unknown;
      if (setup) {
        result = await this.#setup.handle(req, url, accountId, signal);
      } else if (notes) {
        result = await this.#notes.handle(req, url, accountId, signal);
      } else if (fileRef) {
        result = await this.#fileRefs.handle(req, url, accountId, signal);
      } else if (download) {
        result = await this.#download(req, url, accountId, signal);
      } else if (save) {
        if (url.search) throw new CloudProjectFileError(400, "Send the save as JSON");
        result = await this.#relay.save(accountId, await jsonBody(req, SAVE_BODY_BYTES, SAVE_TOO_LARGE, signal), signal);
      } else if (url.pathname.endsWith("project-file-scopes")) {
        const workspaceId = url.searchParams.get("workspaceId") ?? "";
        if (!workspaceId || workspaceId.length > 256 || [...url.searchParams.keys()].some(key => key !== "workspaceId")
          || url.searchParams.getAll("workspaceId").length !== 1) throw new CloudProjectFileError(400, "Select a project workspace");
        const { homeId } = this.dependencies.workspace(accountId, workspaceId);
        const release = this.#listing.take(accountId);
        if (!release) throw new CloudProjectFileError(429, "Too many projects are open");
        let scopes: unknown;
        try { scopes = await this.dependencies.rpc(homeId, "projectFileScopes", { workspaceId }, signal); }
        finally { release(); }
        if (signal.aborted || this.dependencies.workspace(accountId, workspaceId).homeId !== homeId
          || !Array.isArray(scopes) || scopes.length > 16 || !scopes.every(validScope)) throw new CloudProjectFileError(403, "Project file access changed");
        for (const [id, item] of this.#bindings) {
          if (item.expires <= Date.now() || item.accountId === accountId && item.workspaceId === workspaceId) this.#bindings.delete(id);
        }
        if (this.#bindings.size + scopes.length > 1024) throw new CloudProjectFileError(429, "Too many file workspaces are open");
        for (const scope of scopes) {
          const prior = this.#bindings.get(key(scope, accountId));
          if (prior && (prior.accountId !== accountId || prior.homeId !== homeId || prior.workspaceId !== workspaceId)) throw new CloudProjectFileError(403, "Project file identity conflicts");
          this.#bindings.set(key(scope, accountId), { scope, accountId, workspaceId, homeId, expires: Date.now() + 60_000 });
        }
        result = { scopes };
      } else {
        result = await this.#relay.query(accountId, url, signal);
      }
      if (!controller.signal.aborted && !res.destroyed) {
        // As bytes: Node keeps a second copy of a string it has not sent yet.
        const body = Buffer.from(JSON.stringify(result));
        sized?.(body.length);
        res.end(body);
      }
    } catch (error) {
      if (!controller.signal.aborted && !res.destroyed) {
        // Anything but a route error answers 403, so the browser renews its
        // file bindings. A failed home RPC or project check keeps its own
        // message (a save the home refused, a skill that already exists, a
        // sleeping home); only an unexpected failure is hidden, and logged.
        const reported = error instanceof CloudProjectFileError
          || (error instanceof Error && typeof (error as { status?: unknown }).status === "number");
        if (!reported) console.error(`project files ${req.method} ${url.pathname}:`, error);
        res.statusCode = error instanceof CloudProjectFileError ? error.status : 403;
        const needsUpdate = (error as { needsUpdate?: unknown }).needsUpdate === true;
        res.end(JSON.stringify({ error: reported ? (error as Error).message : "Project file access is unavailable", ...(needsUpdate ? { needsUpdate } : {}) }));
      }
    } finally { req.off("aborted", cancel); res.off("close", cancel); }
    return true;
  }
}
