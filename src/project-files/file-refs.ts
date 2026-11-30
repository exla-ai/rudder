import { constants } from "node:fs";
import { lstat, open, opendir, realpath, stat as statPath } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import { classification, DOWNLOAD_TOO_LARGE, FILE_LIMITS, mediaDocument, ProjectFileError, ProjectFileService, revisionOf, textOf, type FileGrant } from "./service.js";
import type { FileDocument, FileDownload, FileEntry, FileListing, FileScope, FileWriteResult } from "./types.js";

/** A file a chat message names (cloud/app/file-refs.js): a Markdown link or
 * inline code holding a path, opened beside the chat, where a text file can
 * be edited and saved. Only the home's own account asks
 * (cloud/src/project-files/file-refs.ts).
 *
 * A relative path is the agent's: it resolves against the agent's live
 * workspace first, then the project checkout, then the folders its harness
 * saves its own files in (harness-outputs.ts). A file inside a Linux overlay
 * fork is read through the file service, which sees the agent's own mount.
 * Any other file comes from the home's filesystem, when both the requested
 * and resolved path are under one of the roots and it is a regular file within
 * the preview limits. No file is held back for what it may hold (keys, tokens,
 * another harness's folder): only the machine's own account opens them. */
export const FILE_REF_LIMITS = { textBytes: 2 * 1024 * 1024, pathChars: 4096 } as const;
const CHECKOUT = "checkout";
const RUN_ID = /^[A-Za-z0-9._-]{1,256}$/;
const REVISION = /^[a-f0-9]{64}$/;
const CONTROL = /[\x00-\x1f\x7f]/;

/** `download`: the file's bytes to save, whatever its kind, instead of a preview. */
export type FileRefRequest = { version: 1; runId: string; path: string; knownRevision?: string; download?: true };
/** A save of a file the viewer opened: `path` is the absolute path its read
 * resolved to, `baseRevision` the revision that read returned. */
export type FileRefSave = { version: 1; runId: string; path: string; baseRevision: string; text: string };
/** Where host files may come from. */
export type FileRefPolicy = {
  /** `~` in a path. */
  home: string;
  /** Host files are read only under these. */
  roots: readonly string[];
};
/** A folder a chat message names, opened in the viewer to browse its files. */
export type FileRefListing = { kind: "folder"; path: string; parent: string | null; entries: FileEntry[]; truncated: boolean };
export type FileRefDependencies = {
  /** The project's live file grants: its checkout, and each running agent's workspace. */
  grants(signal: AbortSignal): Promise<FileGrant[]>;
  /** List a folder through the file service, for a fork only its agent's mount holds. */
  list?(scope: FileScope, relative: string, signal: AbortSignal): Promise<FileListing>;
  /** Read through the file service, for a fork only its agent's mount holds. */
  read(scope: FileScope, relative: string, knownRevision: string | undefined, signal: AbortSignal): Promise<FileDocument>;
  download(scope: FileScope, relative: string, signal: AbortSignal): Promise<FileDownload>;
  /** Save through the file service, into a fork's own mount like an agent edit. */
  write(scope: FileScope, relative: string, baseRevision: string, text: string, signal: AbortSignal): Promise<FileWriteResult>;
  /** The folders the chat's harness saves its own files in (harness-outputs.ts). */
  outputs(runId: string, signal: AbortSignal): Promise<string[]>;
  policy: FileRefPolicy;
};

/** `file` relative to `folder`, or null when it is not inside it. */
export function inside(folder: string, file: string): string | null {
  if (file === folder) return "";
  const prefix = folder.endsWith("/") ? folder : `${folder}/`;
  return file.startsWith(prefix) ? file.slice(prefix.length) : null;
}

/** Why a host file outside the roots does not open, or null. */
export function outsideReason(file: string, roots: readonly string[]): string | null {
  return roots.some((root) => inside(root, file) !== null) ? null : `Only files under ${roots.join(", ")} open in the viewer`;
}

// ---------- Reading ----------

const tooLarge = (limit: number) => new ProjectFileError("large", `This file is over ${limit / (1024 * 1024)} MB, too large to show here`);

function validRequest(value: unknown): FileRefRequest {
  const request = value as FileRefRequest | undefined;
  if (request?.version !== 1 || typeof request.runId !== "string" || !RUN_ID.test(request.runId)
    || typeof request.path !== "string" || !request.path || request.path.length > FILE_REF_LIMITS.pathChars || CONTROL.test(request.path)
    || (request.knownRevision !== undefined && !(typeof request.knownRevision === "string" && REVISION.test(request.knownRevision)))
    || (request.download !== undefined && (request.download !== true || request.knownRevision !== undefined))) {
    throw new ProjectFileError("invalid", "Invalid file request");
  }
  return request;
}

/** Read the file or folder `request.path` names, as the chat's agent meant it.
 * The result's `path` is the absolute path it resolved to: later reads (the
 * viewer's refresh or clicking into a folder) ask for that. */
export async function readFileRef(value: unknown, dependencies: FileRefDependencies, signal: AbortSignal): Promise<FileDocument | FileDownload | FileRefListing> {
  const request = validRequest(value);
  const input = request.path.length > 1 ? request.path.replace(/\/+$/, "") : request.path;
  const grants = await dependencies.grants(signal);
  const places = [request.runId, CHECKOUT].map((id) => grants.find((grant) => grant.scope.workspaceId === id)).filter((grant): grant is FileGrant => !!grant);
  const policy = await canonical(dependencies.policy);
  let candidates: string[];
  if (input === "~" || input.startsWith("~/")) candidates = [path.join(policy.home, input.slice(1))];
  else if (path.isAbsolute(input)) candidates = [path.normalize(input)];
  else candidates = [...new Set([...places.map((place) => place.root), ...await dependencies.outputs(request.runId, signal)].map((folder) => path.resolve(folder, input)))];
  if (!candidates.length) throw new ProjectFileError("denied", "This project's files are not available right now");
  for (const [index, file] of candidates.entries()) {
    try {
      return await readAt(file, places, request, dependencies, policy, signal);
    } catch (error) {
      if (!(error instanceof ProjectFileError && error.code === "missing")) throw error;
      if (index === candidates.length - 1) throw new ProjectFileError("missing", `File not found: ${input}`);
    }
  }
  throw new ProjectFileError("missing", `File not found: ${input}`);
}

/** The policy's roots, also as the paths they resolve to. */
async function canonical(policy: FileRefPolicy): Promise<FileRefPolicy> {
  return { home: policy.home, roots: [...new Set([...policy.roots, ...await Promise.all(policy.roots.map((root) => realpath(root)))])] };
}

function parentFolder(file: string, real: string, policy: FileRefPolicy): string | null {
  const up = path.dirname(file);
  const upReal = path.dirname(real);
  return up !== file && !outsideReason(up, policy.roots) && !outsideReason(upReal, policy.roots) ? up : null;
}

async function listFork(file: string, relative: string, fork: FileGrant, dependencies: FileRefDependencies, policy: FileRefPolicy, signal: AbortSignal): Promise<FileRefListing> {
  if (!dependencies.list) throw new ProjectFileError("unsupported", "Folder browsing is not available for this workspace");
  const listing = await dependencies.list(fork.scope, relative, signal);
  return {
    kind: "folder",
    path: file,
    parent: relative ? path.dirname(file) : parentFolder(file, file, policy),
    entries: listing.entries.map((entry) => ({
      name: entry.name,
      path: path.join(file, entry.name),
      kind: entry.kind,
      ...(entry.size !== undefined ? { size: entry.size } : {}),
    })),
    truncated: listing.truncated,
  };
}

async function readAt(file: string, places: FileGrant[], request: FileRefRequest, dependencies: FileRefDependencies,
  policy: FileRefPolicy, signal: AbortSignal): Promise<FileDocument | FileDownload | FileRefListing> {
  const { knownRevision } = request;
  // A fork's files exist only in its agent's mount: the file service reads them there.
  const fork = places.find((place) => place.access.kind === "namespace" && inside(place.root, file) !== null);
  if (!fork) return readHost(file, request, policy, signal);
  const relative = inside(fork.root, file)!;
  if (!relative) {
    if (request.download) throw new ProjectFileError("unsupported", "That is a folder. Open it to download a file inside");
    return listFork(file, "", fork, dependencies, policy, signal);
  }
  if (request.download) {
    try { return { ...await dependencies.download(fork.scope, relative, signal), path: file }; }
    catch (error) {
      if (error instanceof ProjectFileError && error.code === "unsupported") {
        throw new ProjectFileError("unsupported", "That is a folder. Open it to download a file inside");
      }
      throw error;
    }
  }
  const kind = classification(file).kind;
  const limit = kind === "image" || kind === "pdf" ? FILE_LIMITS.mediaBytes : FILE_REF_LIMITS.textBytes;
  let doc: FileDocument;
  try { doc = await dependencies.read(fork.scope, relative, knownRevision, signal); }
  catch (error) {
    if (error instanceof ProjectFileError && error.code === "unsupported" && dependencies.list) {
      return listFork(file, relative, fork, dependencies, policy, signal);
    }
    throw error instanceof ProjectFileError && error.code === "large" ? tooLarge(limit) : error;
  }
  if (doc.kind === "image" || doc.kind === "pdf" || doc.kind === "binary") return { ...doc, path: file };
  if (typeof doc.text === "string" && Buffer.byteLength(doc.text) > limit) throw tooLarge(limit);
  return shown(file, doc.revision, doc.text, doc.unchanged === true);
}

/** Markdown previews; everything else shows as text with its syntax colored. */
function shown(file: string, revision: string, text: string | undefined, unchanged: boolean): FileDocument {
  const format = classification(file);
  const kind = format.kind === "markdown" ? "markdown" : "text";
  return unchanged ? { path: file, revision, mime: format.mime, kind, unchanged: true } : { path: file, revision, mime: format.mime, kind, text };
}

async function listHost(handle: FileHandle, file: string, real: string, policy: FileRefPolicy, signal: AbortSignal): Promise<FileRefListing> {
  const directory = await opendir(process.platform === "linux" ? `/proc/self/fd/${handle.fd}` : real);
  const entries: FileEntry[] = [];
  let examined = 0;
  let truncated = false;
  for await (const entry of directory) {
    signal.throwIfAborted();
    if (entry.name === ".git" || entry.name === ".jj") continue;
    if (++examined > FILE_LIMITS.entries) { truncated = true; break; }
    const childReal = path.join(real, entry.name);
    let kind: "file" | "folder" | null = null;
    let size: number | undefined;
    if (entry.isSymbolicLink()) {
      try {
        const target = await realpath(childReal);
        if (outsideReason(target, policy.roots)) continue;
        const st = await statPath(target);
        if (st.isDirectory()) kind = "folder";
        else if (st.isFile()) { kind = "file"; size = st.size; }
      } catch { continue; }
    } else if (entry.isDirectory()) {
      kind = "folder";
    } else if (entry.isFile()) {
      kind = "file";
      try { size = (await lstat(childReal)).size; } catch { continue; }
    }
    if (!kind) continue;
    entries.push({
      name: entry.name,
      path: path.join(file, entry.name),
      kind,
      ...(size !== undefined ? { size } : {}),
    });
  }
  entries.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "folder" ? -1 : 1));
  return { kind: "folder", path: file, parent: parentFolder(file, real, policy), entries, truncated };
}

async function readHost(file: string, request: FileRefRequest, policy: FileRefPolicy, signal: AbortSignal): Promise<FileDocument | FileDownload | FileRefListing> {
  const { knownRevision } = request;
  const check = (at: string) => {
    const reason = outsideReason(at, policy.roots);
    if (reason) throw new ProjectFileError("denied", reason);
  };
  check(file);
  let real: string;
  let handle: FileHandle;
  try {
    // What the path names after every symlink is checked too: a link in a
    // project never reaches outside the roots.
    real = await realpath(file);
    check(real);
    handle = await open(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) { throw fsError(error); }
  try {
    const stat = await handle.stat();
    // The descriptor is the path the checks passed: a folder above it swapped
    // for a symlink after realpath is refused.
    const named = process.platform === "linux" ? null : await lstat(real);
    const opened = named ? named.ino === stat.ino && named.dev === stat.dev : await realpath(`/proc/self/fd/${handle.fd}`) === real;
    if (!opened) throw new ProjectFileError("changed", "The file moved while opening it");
    if (stat.isDirectory()) {
      if (request.download) throw new ProjectFileError("unsupported", "That is a folder. Open it to download a file inside");
      return await listHost(handle, file, real, policy, signal);
    }
    if (!stat.isFile()) throw new ProjectFileError("unsupported", "Only regular files and folders open in the viewer");
    const format = classification(file);
    const media = format.kind === "image" || format.kind === "pdf";
    const limit = request.download ? FILE_LIMITS.downloadBytes : media ? FILE_LIMITS.mediaBytes : FILE_REF_LIMITS.textBytes;
    if (stat.size > limit) throw request.download ? new ProjectFileError("large", DOWNLOAD_TOO_LARGE) : tooLarge(limit);
    const bytes = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      signal.throwIfAborted();
      const read = await handle.read(bytes, offset, Math.min(64 * 1024, bytes.length - offset), offset);
      if (!read.bytesRead) break;
      offset += read.bytesRead;
    }
    if (offset !== stat.size) throw new ProjectFileError("changed", "The file changed while reading it");
    const content = bytes.subarray(0, offset);
    if (request.download) return { path: file, revision: revisionOf(content), base64: content.toString("base64") };
    if (media) return mediaDocument(file, format, content, knownRevision);
    const revision = revisionOf(content);
    if (revision === knownRevision) return shown(file, revision, undefined, true);
    const text = textOf(content);
    // No preview, but the viewer offers to download it.
    if (text === null) return { path: file, revision, mime: "application/octet-stream", kind: "binary" };
    return shown(file, revision, text, false);
  } catch (error) { throw error instanceof ProjectFileError ? error : fsError(error); }
  finally { await handle.close(); }
}

// ---------- Saving ----------

function validSave(value: unknown): FileRefSave {
  const request = value as FileRefSave | undefined;
  if (!request || typeof request !== "object" || Object.keys(request).some((key) => !["version", "runId", "path", "baseRevision", "text"].includes(key))
    || request.version !== 1 || typeof request.runId !== "string" || !RUN_ID.test(request.runId)
    || typeof request.path !== "string" || !path.isAbsolute(request.path) || path.normalize(request.path) !== request.path
    || request.path.length > FILE_REF_LIMITS.pathChars || CONTROL.test(request.path)
    || typeof request.baseRevision !== "string" || !REVISION.test(request.baseRevision) || typeof request.text !== "string") {
    throw new ProjectFileError("invalid", "Invalid file save");
  }
  return request;
}

/** Save a file the viewer opened from a chat, at the path its read resolved
 * to, only while it still holds `baseRevision`: a change made since (by an
 * agent) is a conflict, never replaced. Both kinds of place save through the
 * project file service's own write (a temporary file and one rename): a fork's
 * file in its agent's mount, any other file as the one file of a grant at its
 * folder, under the same roots reads allow. */
export async function saveFileRef(value: unknown, dependencies: FileRefDependencies, signal: AbortSignal): Promise<FileWriteResult> {
  const request = validSave(value);
  const file = request.path;
  const grants = await dependencies.grants(signal);
  const places = [request.runId, CHECKOUT].map((id) => grants.find((grant) => grant.scope.workspaceId === id)).filter((grant): grant is FileGrant => !!grant);
  const fork = places.find((place) => place.access.kind === "namespace" && inside(place.root, file) !== null);
  if (fork) {
    const relative = inside(fork.root, file)!;
    if (!relative) throw new ProjectFileError("unsupported", "That is a folder. Only files can be saved");
    return { ...await dependencies.write(fork.scope, relative, request.baseRevision, request.text, signal), path: file };
  }
  const policy = await canonical(dependencies.policy);
  const check = (at: string) => {
    if (outsideReason(at, policy.roots)) throw new ProjectFileError("denied", `Only files under ${policy.roots.join(", ")} can be saved here`);
  };
  check(file);
  let real: string;
  try { real = await realpath(file); } catch (error) { throw fsError(error); }
  check(real);
  const scope: FileScope = { projectId: "file-ref", workspaceId: request.runId, attemptId: "host", ownerEpoch: 0 };
  const grant: FileGrant = { scope, root: path.dirname(real), access: { kind: "host" }, only: path.basename(real) };
  const result = await new ProjectFileService(async () => grant).dispatch(
    { version: 1, operation: "write", scope, path: grant.only!, baseRevision: request.baseRevision, text: request.text }, signal) as FileWriteResult;
  return { ...result, path: file };
}

/** A filesystem failure as a message the viewer shows; never a raw errno with a path. */
function fsError(error: unknown): unknown {
  if (error instanceof ProjectFileError) return error;
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code === "ENOENT" || code === "ENOTDIR") return new ProjectFileError("missing", "File not found");
  if (code === "EACCES" || code === "EPERM") return new ProjectFileError("denied", "The cloud machine's user cannot read this file");
  if (code === "ELOOP") return new ProjectFileError("denied", "This path loops through symlinks");
  if (code === "ENAMETOOLONG") return new ProjectFileError("invalid", "This path is too long");
  return new ProjectFileError("changed", "The file could not be read");
}
