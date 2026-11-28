import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { CloudProjectFileError } from "./relay.js";

/** A file the app saves to the device, any kind up to 16 MB. The app asks for
 * a link with its session (routes.ts): Cloud reads the file through the home
 * right then, so a refusal shows in the app, and holds the bytes for a minute
 * behind an unguessable link. The link needs no session, so the iPhone and Mac
 * apps hand it to the system browser, which saves it like any download; their
 * web views save nothing. */
export const DOWNLOAD_PATH = "/api/app/file-download";
const LINK_MS = 60_000;
const HELD_BYTES = 128 * 1024 * 1024;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

type Held = { bytes: Buffer; name: string; expires: number };

/** `filename` for any browser, `filename*` with the real name. */
function disposition(name: string): string {
  const plain = name.replace(/[^\x20-\x7e]|["\\%;]/g, "_");
  return `attachment; filename="${plain}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

export class FileDownloads {
  #held = new Map<string, Held>();
  #prune(): number {
    let total = 0;
    for (const [token, item] of this.#held) {
      if (item.expires <= Date.now()) this.#held.delete(token);
      else total += item.bytes.length;
    }
    return total;
  }
  /** Hold a file the home sent (`path` in the project or on the machine) for one minute. */
  hold(file: { path: string; base64: string }): { url: string; name: string; bytes: number } {
    const name = file.path.split("/").pop();
    if (!name || !BASE64.test(file.base64) || file.base64.length % 4 !== 0) throw new CloudProjectFileError(502, "Invalid file download");
    const bytes = Buffer.from(file.base64, "base64");
    if (this.#prune() + bytes.length > HELD_BYTES) throw new CloudProjectFileError(429, "Too many downloads are waiting. Try again in a minute.");
    const token = randomBytes(32).toString("base64url");
    this.#held.set(token, { bytes, name, expires: Date.now() + LINK_MS });
    return { url: `${DOWNLOAD_PATH}/${token}`, name, bytes: bytes.length };
  }
  /** GET or HEAD `DOWNLOAD_PATH/<token>`, before any account check. True when it answered.
   * A link works until it expires: Safari can fetch it twice. */
  serve(req: IncomingMessage, res: ServerResponse, url: URL): boolean {
    if (!url.pathname.startsWith(`${DOWNLOAD_PATH}/`)) return false;
    const token = url.pathname.slice(DOWNLOAD_PATH.length + 1);
    this.#prune();
    const item = TOKEN.test(token) ? this.#held.get(token) : undefined;
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { Allow: "GET, HEAD", "Content-Type": "text/plain; charset=utf-8" }).end("Use GET to download this file.\n");
    } else if (!item || url.search) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }).end("This download link has expired. Download the file again in Rudder.\n");
    } else {
      res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": item.bytes.length, "Content-Disposition": disposition(item.name) });
      res.end(req.method === "HEAD" ? undefined : item.bytes);
    }
    return true;
  }
}
