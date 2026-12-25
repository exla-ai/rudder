// An open chat hears at once of new words or a new status in it. The chat read (GET transcript)
// asked with `watch=1` carries a ticket in WATCH_HEADER, and the page opens a
// socket with it: a browser socket cannot carry the app's sign-in token. The
// ticket names the one chat its read was allowed, and works once, within half
// a minute.
//
// A page has one socket, only while it is in front (app/chat-watch.js). Its
// other chats join it: { watch: ticket }, and leave: { workspace, run }. The
// only frame back is { workspace, run }, a chat that changed. The page then
// reads that chat as it does every second anyway, so nothing is lost with a
// socket that dies, and no request is ever left waiting for an answer.
//
// Each socket takes one of the 200 requests Fly lets through to Cloud at once
// (fly.toml), so only so many are open, in all and per home. When they are
// taken a chat read brings no ticket: that page opens no socket, reads every
// second as before, and gets a ticket with a later read once there is room.
import { randomBytes } from "node:crypto";
import type { WebSocket } from "ws";

export const WATCH_HEADER = "x-rudder-watch";
const TICKET_MS = 30_000;
const MAX_SOCKETS = 80;
const MAX_SOCKETS_PER_HOME = 20;

type Chat = { homeId: string; workspaceId: string; runId: string };
const name = ({ workspaceId, runId }: Pick<Chat, "workspaceId" | "runId">) => `${workspaceId} ${runId}`;

export class ChatWatch {
  /** One control message to the home; dropped when its socket is down. */
  #post: (homeId: string, message: Record<string, string | boolean>) => void;
  #tickets = new Map<string, { chat: Chat; expires: number }>();
  #homes = new Map<string, Map<string, Set<WebSocket>>>();
  /** Every open socket, with the home of its first chat. */
  #sockets = new Map<WebSocket, string>();

  constructor(post: (homeId: string, message: Record<string, string | boolean>) => void) {
    this.#post = post;
  }

  /** Null when every place is taken. A ticket holds one until it is used or expires. */
  ticket(chat: Chat, now = Date.now()): string | null {
    for (const [ticket, { expires }] of this.#tickets) if (expires <= now) this.#tickets.delete(ticket);
    const homes = [...this.#sockets.values(), ...[...this.#tickets.values()].map((held) => held.chat.homeId)];
    if (homes.length >= MAX_SOCKETS || homes.filter((homeId) => homeId === chat.homeId).length >= MAX_SOCKETS_PER_HOME) return null;
    const ticket = randomBytes(24).toString("base64url");
    this.#tickets.set(ticket, { chat, expires: now + TICKET_MS });
    return ticket;
  }

  /** The chat a ticket was made for, once. */
  redeem(ticket: string, now = Date.now()): Chat | null {
    const held = this.#tickets.get(ticket);
    this.#tickets.delete(ticket);
    return held && held.expires > now ? held.chat : null;
  }

  /** A page's socket, opened for its first chat. */
  attach(first: Chat, ws: WebSocket): void {
    this.#sockets.set(ws, first.homeId);
    const chats = new Map<string, Chat>();
    const join = (chat: Chat) => {
      chats.set(name(chat), chat);
      this.#join(chat, ws);
    };
    join(first);
    ws.on("message", (data) => {
      let frame: { watch?: unknown; workspace?: unknown; run?: unknown };
      try { frame = JSON.parse(String(data)); } catch { ws.close(4400, "bad frame"); return; }
      if (typeof frame.watch === "string") {
        const chat = this.redeem(frame.watch);
        if (chat) join(chat);
        return;
      }
      const chat = chats.get(`${frame.workspace} ${frame.run}`);
      if (!chat) return;
      chats.delete(name(chat));
      this.#leave(chat, ws);
    });
    ws.on("close", () => {
      this.#sockets.delete(ws);
      for (const chat of chats.values()) this.#leave(chat, ws);
    });
    ws.on("error", () => undefined);
  }

  #join(chat: Chat, ws: WebSocket): void {
    const { homeId, workspaceId, runId } = chat;
    let watched = this.#homes.get(homeId);
    if (!watched) this.#homes.set(homeId, watched = new Map());
    let pages = watched.get(name(chat));
    if (!pages) {
      watched.set(name(chat), pages = new Set());
      this.#post(homeId, { type: "chat-watch", workspaceId, runId, on: true });
    }
    pages.add(ws);
  }

  #leave(chat: Chat, ws: WebSocket): void {
    const { homeId, workspaceId, runId } = chat;
    const watched = this.#homes.get(homeId);
    const pages = watched?.get(name(chat));
    if (!watched || !pages?.delete(ws) || pages.size) return;
    watched.delete(name(chat));
    if (!watched.size) this.#homes.delete(homeId);
    this.#post(homeId, { type: "chat-watch", workspaceId, runId, on: false });
  }

  changed(homeId: string, workspaceId: string, runId: string): void {
    const text = JSON.stringify({ workspace: workspaceId, run: runId });
    for (const ws of this.#homes.get(homeId)?.get(name({ workspaceId, runId })) ?? []) {
      if (ws.readyState === 1) ws.send(text);
    }
  }

  /** The home's control socket dropped, and its watches with it: the pages ask again. */
  homeGone(homeId: string): void {
    const watched = this.#homes.get(homeId);
    this.#homes.delete(homeId);
    for (const pages of watched?.values() ?? []) for (const ws of pages) ws.close(4001, "the cloud machine disconnected");
  }
}
