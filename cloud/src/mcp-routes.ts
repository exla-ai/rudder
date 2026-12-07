import type { IncomingMessage, ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";

// The app's MCP servers sheet (cloud/app/mcp-panel.js) and the OAuth redirect
// for signing a server in. The account's cloud machine keeps the servers and
// their tokens (cloud/worker/mcp-hub.mjs); Cloud only carries requests to it
// and owns the redirect URL, which a provider sends the browser back to with
// the code. A sign-in's state maps to the account and machine that started
// it, so the callback needs no session: whoever holds the state started it.

type Dependencies = {
  /** The account's cloud machine, woken when asleep. Throws when it has none. */
  home(accountId: string): Promise<string>;
  rpc(homeId: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown>;
  memoryRpc?: (homeId: string, params: Record<string, unknown>, timeoutMs: number) => Promise<unknown>;
  /** The public URL of GET /api/mcp/callback. */
  redirectUri: string;
};

class McpRouteError extends Error {
  constructor(readonly status: number, message: string, readonly needsUpdate = false) { super(message); }
}

const NAME = /^[A-Za-z0-9_-]{1,48}$/;
const OPS = new Set(["save", "adopt", "remove", "check", "signout", "signin"]);
const MEMORY_OPS = new Set(["status", "setKey", "clearKey", "restart", "search", "save", "profile", "list"]);
const SIGNIN_TTL_MS = 15 * 60_000;
const BODY_LIMIT = 64 * 1024;

async function jsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > BODY_LIMIT) throw new McpRouteError(413, "Request too large");
    chunks.push(chunk as Buffer);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch { /* reported below */ }
  throw new McpRouteError(400, "Send JSON");
}

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function page(res: ServerResponse, status: number, title: string, line: string): void {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
    "referrer-policy": "no-referrer",
  });
  res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title>
<style>:root{color-scheme:light dark}body{margin:0;min-height:100vh;display:grid;place-items:center;font:16px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:#faf9f6;color:#1d1d1b}
@media (prefers-color-scheme:dark){body{background:#161615;color:#ecebe7}}main{max-width:420px;padding:24px 16px;text-align:center}h1{font-size:20px;margin:0 0 8px}p{margin:0;opacity:.75}</style></head>
<body><main><h1>${escapeHtml(title)}</h1><p>${escapeHtml(line)}</p></main></body></html>`);
}

/**
 * GET  /api/app/mcp                    the servers on the account's machine, by harness
 * POST /api/app/mcp {op, name, ...}    op: save (server, or harnesses) | adopt (from) | remove | check | signout
 *                                      | signin (answers {url}: the provider's sign-in page)
 * GET  /api/mcp/callback?code&state    where a provider sends the browser back after sign-in (public)
 */
export class McpRoutes {
  #pending = new Map<string, { accountId: string; homeId: string; name: string; expires: number }>();
  constructor(private readonly dependencies: Dependencies) {}

  async handle(req: IncomingMessage, res: ServerResponse, url: URL, accountId: string): Promise<boolean> {
    if (url.pathname === "/api/app/memory") {
      return this.#handleMemory(req, res, accountId);
    }
    if (url.pathname !== "/api/app/mcp") return false;
    const send = (status: number, value: unknown) => {
      res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
      res.end(JSON.stringify(value));
    };
    try {
      let params: Record<string, unknown>;
      let timeoutMs = 30_000;
      if (req.method === "GET") {
        params = { op: "list" };
      } else if (req.method === "POST") {
        const body = await jsonBody(req);
        const op = typeof body.op === "string" ? body.op : "";
        if (!OPS.has(op)) throw new McpRouteError(400, "Unknown MCP request");
        if (typeof body.name !== "string" || !NAME.test(body.name)) throw new McpRouteError(400, "Names use letters, digits, - and _ (up to 48)");
        params = { ...body, op };
        // A first run of a local server can download it (npx, uvx).
        if (op === "check") timeoutMs = 120_000;
      } else throw new McpRouteError(405, "Use GET or POST");
      let homeId: string;
      try {
        homeId = await this.dependencies.home(accountId);
      } catch (error) {
        throw new McpRouteError(409, error instanceof Error ? error.message : "No cloud machine");
      }
      if (params.op === "signin") {
        for (const [key, row] of this.#pending) if (row.expires < Date.now()) this.#pending.delete(key);
        const state = randomBytes(32).toString("base64url");
        this.#pending.set(state, { accountId, homeId, name: params.name as string, expires: Date.now() + SIGNIN_TTL_MS });
        params = { op: "signinStart", name: params.name, redirectUri: this.dependencies.redirectUri, state };
      }
      let reply: unknown;
      try {
        reply = await this.dependencies.rpc(homeId, params, timeoutMs);
      } catch (error) {
        const needsUpdate = Boolean(error && typeof error === "object" && (error as { needsUpdate?: unknown }).needsUpdate === true);
        throw new McpRouteError(400, error instanceof Error && error.message ? error.message.slice(0, 400) : "The cloud machine could not do that", needsUpdate);
      }
      send(200, reply);
    } catch (error) {
      if (!(error instanceof McpRouteError)) throw error;
      send(error.status, error.needsUpdate ? { error: error.message, needsUpdate: true } : { error: error.message });
    }
    return true;
  }

  async #handleMemory(req: IncomingMessage, res: ServerResponse, accountId: string): Promise<boolean> {
    const send = (status: number, value: unknown) => {
      res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
      res.end(JSON.stringify(value));
    };
    try {
      if (!this.dependencies.memoryRpc) throw new McpRouteError(501, "Shared memory is not enabled on this control plane");
      let params: Record<string, unknown>;
      if (req.method === "GET") {
        params = { op: "status" };
      } else if (req.method === "POST") {
        const body = await jsonBody(req);
        const op = typeof body.op === "string" ? body.op : "";
        if (!MEMORY_OPS.has(op)) throw new McpRouteError(400, "Unknown memory request");
        params = { ...body, op };
      } else {
        throw new McpRouteError(405, "Use GET or POST");
      }
      let homeId: string;
      try {
        homeId = await this.dependencies.home(accountId);
      } catch (error) {
        throw new McpRouteError(409, error instanceof Error ? error.message : "No cloud machine");
      }
      let reply: unknown;
      try {
        reply = await this.dependencies.memoryRpc(homeId, params, 30_000);
      } catch (error) {
        const needsUpdate = Boolean(error && typeof error === "object" && (error as { needsUpdate?: unknown }).needsUpdate === true);
        throw new McpRouteError(400, error instanceof Error && error.message ? error.message.slice(0, 400) : "The cloud machine could not do that", needsUpdate);
      }
      send(200, reply);
    } catch (error) {
      if (!(error instanceof McpRouteError)) throw error;
      send(error.status, error.needsUpdate ? { error: error.message, needsUpdate: true } : { error: error.message });
    }
    return true;
  }

  async handlePublic(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    if (url.pathname !== "/api/mcp/callback") return false;
    if (req.method !== "GET") {
      page(res, 405, "Not signed in", "Open this page from the sign-in link.");
      return true;
    }
    const state = url.searchParams.get("state") ?? "";
    const row = this.#pending.get(state);
    this.#pending.delete(state);
    if (!row || row.expires < Date.now()) {
      page(res, 400, "This sign-in expired", "Start it again from MCP servers in Rudder.");
      return true;
    }
    const refused = url.searchParams.get("error");
    if (refused) {
      page(res, 400, `Not signed in to ${row.name}`, url.searchParams.get("error_description") || refused);
      return true;
    }
    try {
      await this.dependencies.rpc(row.homeId, { op: "signinFinish", state, code: url.searchParams.get("code") ?? "" }, 30_000);
    } catch (error) {
      page(res, 502, `Not signed in to ${row.name}`, error instanceof Error ? error.message.slice(0, 300) : "The cloud machine could not finish the sign-in.");
      return true;
    }
    page(res, 200, `Signed in to ${row.name}`, "Every agent on your cloud machine can use it now. You can close this tab and go back to Rudder.");
    return true;
  }
}
