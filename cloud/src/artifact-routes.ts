import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { RequestSlots } from "./request-slots.js";

/**
 * The pages agents publish for the user to look at (native/src/artifacts.rs,
 * cloud/worker/artifacts.mjs):
 *
 * GET  /api/app/artifacts?workspace=<project>  the project's artifacts, newest first
 * POST /api/app/artifacts {workspace, id}      open one: Markdown comes back as text, a page,
 *                                               image or PDF as a link the viewer frames
 * GET  /api/app/artifact-view/<token>          that link, answered before any account check
 *
 * An HTML page is the agent's own, scripts included. Its link is served with
 * a CSP sandbox and no allow-same-origin, so it never runs as Rudder's
 * origin, framed in the app or opened on its own: it cannot read the app's
 * token or call the API as the user. As with a file download
 * (project-files/downloads.ts), Cloud reads the artifact through the home
 * when the app opens it and holds the bytes behind an unguessable link, here
 * for 15 minutes, long enough to keep a page open and reload it. Opening
 * the same revision again gives the same link for another 15 minutes.
 */
export const VIEW_PATH = "/api/app/artifact-view";
const LINK_MS = 15 * 60_000;
const HELD_BYTES = 128 * 1024 * 1024;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const ID = /^[A-Za-z0-9_-]{1,256}$/;
const ARTIFACT = /^[a-z0-9][a-z0-9-]{0,79}$/;
const RUN = /^[A-Za-z0-9._-]{1,128}$/;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
/** What a framed page may do: run, open links, submit, download. Never be Rudder's origin. */
export const PAGE_SANDBOX = "allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms allow-modals allow-downloads";

const MIMES: Record<string, { kind: Kind; mime: string; sandbox: boolean }> = {
  "content.html": { kind: "html", mime: "text/html; charset=utf-8", sandbox: true },
  "content.md": { kind: "markdown", mime: "text/markdown; charset=utf-8", sandbox: true },
  "content.svg": { kind: "image", mime: "image/svg+xml", sandbox: true },
  "content.png": { kind: "image", mime: "image/png", sandbox: false },
  "content.jpg": { kind: "image", mime: "image/jpeg", sandbox: false },
  "content.gif": { kind: "image", mime: "image/gif", sandbox: false },
  "content.webp": { kind: "image", mime: "image/webp", sandbox: false },
  "content.pdf": { kind: "pdf", mime: "application/pdf", sandbox: false },
  "content.zip": { kind: "archive", mime: "application/zip", sandbox: false },
};

type Kind = "html" | "markdown" | "image" | "pdf" | "archive";
export type Artifact = {
  id: string; title: string; description: string | null; kind: Kind;
  runId: string; backend: string; model: string;
  createdAt: number; updatedAt: number; revision: number;
  /** The chat it came from, as it is titled now; null once that chat is deleted. */
  chat: { title: string; closed: boolean } | null;
};

type Dependencies = {
  /** Account and project check; the home and the repo id its RPCs name. */
  workspace(accountId: string, workspaceId: string): { homeId: string; repoId: string };
  rpc(homeId: string, params: Record<string, unknown>, signal: AbortSignal): Promise<unknown>;
};

class ArtifactRouteError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

const text = (value: unknown, max: number): value is string => typeof value === "string" && value.length > 0 && value.length <= max;
const count = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

/** One artifact as the home described it, or a 502: only well-formed rows reach the browser. */
export function checkArtifact(raw: unknown): Artifact & { file: string } {
  const value = raw as Record<string, unknown> | null;
  const file = typeof value?.file === "string" ? MIMES[value.file] : undefined;
  const chat = value?.chat as Record<string, unknown> | null | undefined;
  if (!value || !text(value.id, 80) || !ARTIFACT.test(value.id) || !text(value.title, 200) || !file || file.kind !== value.kind
    || !(value.description === null || text(value.description, 600)) || !text(value.runId, 128) || !RUN.test(value.runId)
    || !text(value.backend, 40) || typeof value.model !== "string" || value.model.length > 120
    || !count(value.createdAt) || !count(value.updatedAt) || !count(value.revision)
    || !(chat === null || (text(chat?.title, 200) && typeof chat?.closed === "boolean"))) {
    throw new ArtifactRouteError(502, "The home sent an invalid artifact");
  }
  return {
    id: value.id, title: value.title, description: value.description as string | null, kind: file.kind,
    file: value.file as string, runId: value.runId, backend: value.backend, model: value.model,
    createdAt: value.createdAt as number, updatedAt: value.updatedAt as number, revision: value.revision as number,
    chat: chat ? { title: chat.title as string, closed: chat.closed as boolean } : null,
  };
}

async function jsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 4096) throw new ArtifactRouteError(413, "Request too large");
    chunks.push(chunk as Buffer);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch { /* reported below */ }
  throw new ArtifactRouteError(400, "Send JSON");
}

type Held = { bytes: Buffer; mime: string; sandbox: boolean; name: string; expires: number; key: string };

export class ArtifactRoutes {
  #held = new Map<string, Held>();
  /** Account, project, artifact and revision, to the token holding it. */
  #tokens = new Map<string, string>();
  readonly #slots = new RequestSlots(8, 16);
  constructor(private readonly dependencies: Dependencies) {}

  #prune(): number {
    let total = 0;
    for (const [token, item] of this.#held) {
      if (item.expires <= Date.now()) {
        this.#held.delete(token);
        if (this.#tokens.get(item.key) === token) this.#tokens.delete(item.key);
      } else total += item.bytes.length;
    }
    return total;
  }

  #hold(key: string, bytes: Buffer, file: string, id: string): string {
    const { mime, sandbox } = MIMES[file];
    const ext = file.slice(file.lastIndexOf("."));
    const name = `${id}${ext}`;
    const total = this.#prune();
    const open = this.#tokens.get(key);
    const held = open ? this.#held.get(open) : undefined;
    if (open && held && held.mime === mime && held.bytes.equals(bytes)) {
      held.expires = Date.now() + LINK_MS;
      return `${VIEW_PATH}/${open}`;
    }
    if (total + bytes.length > HELD_BYTES) throw new ArtifactRouteError(429, "Too many artifacts are open. Try again in a few minutes.");
    const token = randomBytes(32).toString("base64url");
    this.#held.set(token, { bytes, mime, sandbox, name, expires: Date.now() + LINK_MS, key });
    this.#tokens.set(key, token);
    return `${VIEW_PATH}/${token}`;
  }

  /** GET or HEAD `VIEW_PATH/<token>`, before any account check. True when it answered. */
  serveView(req: IncomingMessage, res: ServerResponse, url: URL): boolean {
    if (!url.pathname.startsWith(`${VIEW_PATH}/`)) return false;
    const token = url.pathname.slice(VIEW_PATH.length + 1);
    this.#prune();
    const item = TOKEN.test(token) ? this.#held.get(token) : undefined;
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { Allow: "GET, HEAD", "Content-Type": "text/plain; charset=utf-8" }).end("Use GET to view this artifact.\n");
    } else if (!item || url.search) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }).end("This artifact link has expired. Open the artifact again in Rudder.\n");
    } else {
      res.writeHead(200, {
        "Content-Type": item.mime,
        "Content-Length": item.bytes.length,
        ...(item.mime === "application/zip" ? { "Content-Disposition": `attachment; filename="${item.name}"` } : {}),
        ...(item.sandbox ? { "Content-Security-Policy": `sandbox ${PAGE_SANDBOX}` } : {}),
      });
      res.end(req.method === "HEAD" ? undefined : item.bytes);
    }
    return true;
  }

  async handle(req: IncomingMessage, res: ServerResponse, url: URL, accountId: string): Promise<boolean> {
    if (url.pathname !== "/api/app/artifacts") return false;
    const send = (status: number, value: unknown) => {
      res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
      res.end(JSON.stringify(value));
    };
    try {
      const release = this.#slots.take(accountId);
      if (!release) throw new ArtifactRouteError(429, "Too many artifact requests");
      try {
        let workspace: string;
        let params: Record<string, unknown>;
        if (req.method === "GET") {
          if ([...url.searchParams.keys()].some((key) => key !== "workspace") || url.searchParams.getAll("workspace").length !== 1) {
            throw new ArtifactRouteError(400, "Select a project");
          }
          workspace = url.searchParams.get("workspace") ?? "";
          params = { op: "list" };
        } else if (req.method === "POST") {
          if (url.search) throw new ArtifactRouteError(400, "Send the artifact as JSON");
          const body = await jsonBody(req);
          if (Object.keys(body).some((key) => key !== "workspace" && key !== "id")) throw new ArtifactRouteError(400, "Unknown artifact request");
          workspace = typeof body.workspace === "string" ? body.workspace : "";
          if (typeof body.id !== "string" || !ARTIFACT.test(body.id)) throw new ArtifactRouteError(400, "Select an artifact");
          params = { op: "read", id: body.id };
        } else throw new ArtifactRouteError(405, "Use GET or POST");
        if (!ID.test(workspace)) throw new ArtifactRouteError(400, "Select a project");
        const { homeId, repoId } = this.dependencies.workspace(accountId, workspace);
        let raw: unknown;
        try {
          raw = await this.dependencies.rpc(homeId, { workspaceId: repoId, ...params }, AbortSignal.timeout(20_000));
        } catch (error) {
          throw new ArtifactRouteError(409, error instanceof Error && error.message ? error.message.slice(0, 300) : "The home could not read the artifacts");
        }
        if (params.op === "list") {
          const list = (raw as { artifacts?: unknown } | null)?.artifacts;
          if (!Array.isArray(list) || list.length > 200) throw new ArtifactRouteError(502, "The home sent an invalid artifact list");
          send(200, { artifacts: list.map((row) => { const { file: _, ...artifact } = checkArtifact(row); return artifact; }) });
          return true;
        }
        const { file, ...artifact } = checkArtifact(raw);
        const base64 = (raw as { base64?: unknown }).base64;
        if (artifact.id !== params.id || typeof base64 !== "string" || base64.length % 4 !== 0 || !BASE64.test(base64)) {
          throw new ArtifactRouteError(502, "The home sent an invalid artifact");
        }
        const bytes = Buffer.from(base64, "base64");
        if (artifact.kind === "markdown") send(200, { ...artifact, text: bytes.toString("utf8") });
        else send(200, { ...artifact, url: this.#hold(JSON.stringify([accountId, workspace, artifact.id, artifact.revision]), bytes, file, artifact.id) });
      } finally { release(); }
    } catch (error) {
      // Anything else (a project the account cannot reach, a bug) goes to the
      // server's handler, which answers with its status and logs it.
      if (!(error instanceof ArtifactRouteError)) throw error;
      send(error.status, { error: error.message });
    }
    return true;
  }
}
