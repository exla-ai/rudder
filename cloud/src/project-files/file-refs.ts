import type { IncomingMessage } from "node:http";
import { CloudProjectFileError, jsonBody, SAVE_BODY_BYTES, SAVE_TOO_LARGE } from "./relay.js";

/** A file a chat message names, opened beside the chat (cloud/app/file-link.js),
 * where a text file can be edited and saved: in the agent's workspace, the
 * project checkout or the home user's own folders. Only the home's own account
 * reaches it, as with an agent's notes: a teammate never does, even in a
 * project shared with them. The home resolves the path and checks the save's
 * revision (src/project-files/file-refs.ts); this checks who asks and what
 * comes back. */
export const FILE_REF_PATH = "/api/app/file-ref";

type Dependencies = {
  /** The account's own connected home, or null. */
  ownHome(accountId: string): string | null;
  workspace(accountId: string, workspaceId: string): { homeId: string };
  rpc(homeId: string, method: string, params: Record<string, unknown>, signal: AbortSignal): Promise<unknown>;
};
/** `download`: the file's bytes to save, whatever its kind (up to MEDIA_BYTES). */
type Target = { workspaceId: string; runId: string; path: string; knownRevision?: string; download?: true };

const RUN_ID = /^[A-Za-z0-9._-]{1,256}$/;
const REVISION = /^[a-f0-9]{64}$/;
const CONTROL = /[\x00-\x1f\x7f]/;
const TEXT_BYTES = 2 * 1024 * 1024;
/** Saves carry at most this much UTF-8 text (FILE_LIMITS.writeBytes on the home). */
const WRITE_BYTES = 1024 * 1024;
const MEDIA_BYTES = 16 * 1024 * 1024;
const TEXT_MIMES = new Set(["text/plain", "text/css", "text/html", "text/markdown"]);
const IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"]);
// Match through the actual end of the string, including when it ends in a newline.
const BASE64 = /^[A-Za-z0-9+/]+={0,2}(?!.)/s;

/** A GET's query. `download`: a download link's (downloads.ts), with download=1. */
function targetFrom(url: URL, download: boolean): Target {
  const q = url.searchParams;
  const keys = [...q.keys()];
  const one = (key: string) => (q.getAll(key).length === 1 ? q.get(key)! : null);
  const workspaceId = one("workspaceId");
  const runId = one("runId");
  const path = one("path");
  const knownRevision = q.has("knownRevision") ? one("knownRevision") : undefined;
  const allowed = download ? ["workspaceId", "runId", "path", "download"] : ["workspaceId", "runId", "path", "knownRevision"];
  if (keys.some((key) => !allowed.includes(key)) || (download && one("download") !== "1")
    || !workspaceId || workspaceId.length > 256 || !runId || !RUN_ID.test(runId)
    || !path || path.length > 4096 || CONTROL.test(path) || (knownRevision !== undefined && !(knownRevision && REVISION.test(knownRevision)))) {
    throw new CloudProjectFileError(400, "Invalid file request");
  }
  return { workspaceId, runId, path, ...(knownRevision ? { knownRevision } : {}), ...(download ? { download: true as const } : {}) };
}

function validBase64(value: unknown): value is string {
  return typeof value === "string" && value.length <= Math.ceil(MEDIA_BYTES / 3) * 4 && value.length % 4 === 0
    && (value === "" || BASE64.test(value)) && Buffer.byteLength(value, "base64") <= MEDIA_BYTES;
}

const MAX_ENTRIES = 500;
const validAbsPath = (p: unknown): p is string => typeof p === "string" && p.startsWith("/") && p.length <= 4096 && !CONTROL.test(p);

/** Only known fields with bounded values reach the browser. */
function documentFrom(value: unknown, target: Target) {
  const doc = value as Record<string, unknown> | null;
  const invalid = () => new CloudProjectFileError(502, "Invalid file reply");
  if (!doc || typeof doc !== "object" || Array.isArray(doc) || !validAbsPath(doc.path)) throw invalid();
  if (!target.download && doc.kind === "folder") {
    if (!(doc.parent === null || validAbsPath(doc.parent)) || typeof doc.truncated !== "boolean"
      || !Array.isArray(doc.entries) || doc.entries.length > MAX_ENTRIES) throw invalid();
    const entries = doc.entries.map((raw) => {
      const e = raw as Record<string, unknown> | null;
      if (!e || typeof e !== "object" || Array.isArray(e)
        || typeof e.name !== "string" || !e.name || e.name.length > 512 || e.name.includes("/") || CONTROL.test(e.name)
        || !validAbsPath(e.path) || (e.kind !== "file" && e.kind !== "folder")
        || (e.size !== undefined && !(Number.isSafeInteger(e.size) && (e.size as number) >= 0))) throw invalid();
      return { name: e.name, path: e.path, kind: e.kind, ...(e.size !== undefined ? { size: e.size as number } : {}) };
    });
    return { kind: "folder" as const, path: doc.path, parent: doc.parent, entries, truncated: doc.truncated };
  }
  if (typeof doc.revision !== "string" || !REVISION.test(doc.revision)) throw invalid();
  if (target.download) {
    if (!validBase64(doc.base64)) throw invalid();
    return { path: doc.path, revision: doc.revision, base64: doc.base64 };
  }
  if (typeof doc.mime !== "string") throw invalid();
  const media = doc.kind === "image" || doc.kind === "pdf";
  const supported = doc.kind === "pdf" ? doc.mime === "application/pdf"
    : doc.kind === "image" ? IMAGE_MIMES.has(doc.mime)
    : doc.kind === "binary" ? doc.mime === "application/octet-stream"
    : doc.kind === "html" ? doc.mime === "text/html"
    : (doc.kind === "text" || doc.kind === "markdown") && TEXT_MIMES.has(doc.mime);
  if (!supported) throw invalid();
  const base = { path: doc.path, revision: doc.revision, kind: doc.kind, mime: doc.mime };
  if (doc.unchanged !== undefined) {
    if (doc.unchanged !== true || doc.revision !== target.knownRevision || doc.text !== undefined || doc.base64 !== undefined) throw invalid();
    return { ...base, unchanged: true };
  }
  if (media) {
    const { base64 } = doc;
    if (doc.text !== undefined || !validBase64(base64) || base64 === "") throw invalid();
    return { ...base, base64 };
  }
  // No preview: the viewer offers to download it.
  if (doc.kind === "binary") {
    if (doc.text !== undefined || doc.base64 !== undefined) throw invalid();
    return base;
  }
  if (doc.base64 !== undefined || typeof doc.text !== "string" || Buffer.byteLength(doc.text) > TEXT_BYTES) throw invalid();
  return { ...base, text: doc.text };
}

/** A save's JSON body: the path its read resolved to and that read's revision. */
type Save = { workspaceId: string; runId: string; path: string; baseRevision: string; text: string };
function saveFrom(body: unknown): Save {
  const value = body as Record<string, unknown> | null;
  if (!value || typeof value !== "object" || Array.isArray(value)
    || Object.keys(value).some((key) => !["workspaceId", "runId", "path", "baseRevision", "text"].includes(key))
    || typeof value.workspaceId !== "string" || !value.workspaceId || value.workspaceId.length > 256
    || typeof value.runId !== "string" || !RUN_ID.test(value.runId)
    || typeof value.path !== "string" || !value.path.startsWith("/") || value.path.length > 4096 || CONTROL.test(value.path)
    || typeof value.baseRevision !== "string" || !REVISION.test(value.baseRevision) || typeof value.text !== "string") {
    throw new CloudProjectFileError(400, "Invalid file save");
  }
  if (Buffer.byteLength(value.text) > WRITE_BYTES) throw new CloudProjectFileError(413, SAVE_TOO_LARGE);
  return { workspaceId: value.workspaceId, runId: value.runId, path: value.path, baseRevision: value.baseRevision, text: value.text };
}

export class FileRefRoutes {
  constructor(private readonly dependencies: Dependencies) {}
  /** GET: read the file. POST: save it. Already behind account auth. */
  async handle(req: IncomingMessage, url: URL, accountId: string, signal: AbortSignal): Promise<unknown> {
    if (req.method === "POST") {
      if (url.search) throw new CloudProjectFileError(400, "Send the save as JSON");
      return this.#save(saveFrom(await jsonBody(req, SAVE_BODY_BYTES, SAVE_TOO_LARGE, signal)), accountId, signal);
    }
    if (req.method !== "GET") throw new CloudProjectFileError(405, "Use GET to open a file and POST to save one");
    return this.#read(targetFrom(url, false), accountId, signal);
  }
  async #save(save: Save, accountId: string, signal: AbortSignal): Promise<unknown> {
    const { workspaceId, ...request } = save;
    const reply = await this.#ask(workspaceId, accountId, "fileRefSave", { version: 1, ...request }, signal) as Record<string, unknown> | null;
    if (reply?.outcome === "conflict" && reply.path === save.path) return { path: save.path, outcome: "conflict" };
    if (reply?.outcome !== "saved" || reply.path !== save.path || typeof reply.revision !== "string" || !REVISION.test(reply.revision)) {
      throw new CloudProjectFileError(502, "Invalid file save reply");
    }
    return { path: save.path, outcome: "saved", revision: reply.revision };
  }
  /** The file's bytes for a download link (downloads.ts). `query` is a GET's, with download=1. */
  async download(query: string, accountId: string, signal: AbortSignal): Promise<{ path: string; base64: string }> {
    return await this.#read(targetFrom(new URL(`${FILE_REF_PATH}?${query}`, "http://app"), true), accountId, signal) as { path: string; base64: string };
  }
  async #read(target: Target, accountId: string, signal: AbortSignal): Promise<unknown> {
    const { workspaceId, ...request } = target;
    return documentFrom(await this.#ask(workspaceId, accountId, "fileRef", { version: 1, ...request }, signal), target);
  }
  /** One call to the account's own home, for an agent on it. */
  async #ask(workspaceId: string, accountId: string, method: string, request: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    const homeId = this.dependencies.ownHome(accountId);
    if (!homeId) throw new CloudProjectFileError(404, "Your cloud machine is not connected");
    try {
      if (this.dependencies.workspace(accountId, workspaceId).homeId !== homeId) {
        throw new CloudProjectFileError(403, "Files open only for agents on your own cloud machine");
      }
      return await this.dependencies.rpc(homeId, method, { workspaceId, request }, signal);
    } catch (error) {
      // The home's own message and status reach the browser ("File not
      // found: ...", a sleeping home), and an older home's Update now.
      const status = (error as { status?: unknown } | null)?.status;
      if (!(error instanceof CloudProjectFileError) && error instanceof Error && typeof status === "number") {
        throw Object.assign(new CloudProjectFileError(status, error.message), (error as { needsUpdate?: unknown }).needsUpdate === true ? { needsUpdate: true } : {});
      }
      throw error;
    }
  }
}
