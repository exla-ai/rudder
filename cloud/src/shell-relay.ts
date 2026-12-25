// The app's Terminal: a shell on the account's own cloud machine
// (worker/machine-shell.mjs), typed into from the app (app/shell-panel.js).
// The app asks for a ticket over its signed-in API, then opens a socket with
// it: a browser socket cannot carry the app's sign-in token, and the Mac and
// iPhone apps have no cookie. A ticket opens one socket, within half a minute.
//
// Frames are JSON text. From the app: { type: "open" | "resize", cols, rows }
// and { type: "input", data, id }. To the app: { type: "ready", replay, key, at },
// { type: "output", data }, { type: "entered", id, at }, { type: "exit" } and
// { type: "error", message }. `key`, `id` and `at` are for app/shell-echo.js.
// A page draws keys ahead of the shell only while it is told it is alone there:
// it asks { type: "alone", at } and gets the same back, good for ALONE_MS. When
// another page opens the shell it is told { type: "alone", at: 0, until } and
// says that back. What the other one types waits for it, or for the time to run out.
// The home sends its output as control messages; every terminal the account
// has open sees the same shell.
//
// A terminal with a window of output still on its way holds the shell
// (`shell-hold`) until it has caught up, so the slowest one sets the pace and
// none misses anything. The window is sized as worker/machine-shell.mjs says.
// One that takes nothing for STALL_MS is dropped; the app opens it again. The
// repaint it opens with is one long frame, so only the socket's own liveness
// check limits that. With no terminal open, Cloud tells the home to keep its
// output (`shell-unwatched`) until the next `shell-open`.
import { randomBytes } from "node:crypto";
import type { WebSocket } from "ws";

const TICKET_MS = 30_000;
const MAX_INPUT = 65_536;
const MARK = 64 * 1024;
const MIN_WINDOW = 256 * 1024;
const MAX_WINDOW = 4 * 1024 * 1024;
const QUEUE_MS = 200;
const STALL_MS = 10_000;
const ALONE_MS = 3_000;

/** Characters sent to one terminal (none until its repaint, which `arrived` then waits on), up to its last ping and up to its last pong. */
type Viewer = { sent: number; marked: number; arrived: number; window: number; best: number; stall?: NodeJS.Timeout; page?: unknown };

export type ShellRelayDeps = {
  /** The account's home with its control socket up, woken if it sleeps. Throws when there is none. */
  home(accountId: string): Promise<string>;
  rpc(homeId: string, method: string, params: Record<string, number>): Promise<unknown>;
  /** One control message to the home; dropped when its socket is down. */
  post(homeId: string, message: Record<string, unknown>): void;
};

export class ShellRelay {
  #deps: ShellRelayDeps;
  #tickets = new Map<string, { accountId: string; expires: number }>();
  #clients = new Map<string, Map<WebSocket, Viewer>>();
  #held = new Set<string>();
  #unwatched = new Set<string>();
  /** The page that was last told it is alone in a home's shell. It outlives its socket: the page may not know that is gone. */
  #alone = new Map<string, { viewer: Viewer; until: number }>();

  constructor(deps: ShellRelayDeps) {
    this.#deps = deps;
  }

  ticket(accountId: string, now = Date.now()): string {
    for (const [ticket, { expires }] of this.#tickets) if (expires <= now) this.#tickets.delete(ticket);
    const ticket = randomBytes(24).toString("base64url");
    this.#tickets.set(ticket, { accountId, expires: now + TICKET_MS });
    return ticket;
  }

  /** The account a ticket was made for, once. */
  redeem(ticket: string, now = Date.now()): string | null {
    const held = this.#tickets.get(ticket);
    this.#tickets.delete(ticket);
    return held && held.expires > now ? held.accountId : null;
  }

  attach(accountId: string, ws: WebSocket): void {
    let homeId: string | null = null;
    let opening = false;
    let turn: Promise<void> = Promise.resolve();
    const viewer: Viewer = { sent: 0, marked: 0, arrived: 0, window: MIN_WINDOW, best: Infinity };
    const say = (frame: Record<string, unknown>) => { if (ws.readyState === 1) ws.send(JSON.stringify(frame)); };
    const dims = (frame: Record<string, unknown>) => ({ cols: Number(frame.cols), rows: Number(frame.rows) });
    ws.on("message", (data) => {
      let frame: Record<string, unknown>;
      try { frame = JSON.parse(String(data)) as Record<string, unknown>; } catch { ws.close(4400, "bad frame"); return; }
      if (frame.type === "open" && !homeId && !opening) {
        opening = true;
        void (async () => {
          const id = await this.#deps.home(accountId);
          if (ws.readyState !== 1) return;
          homeId = id;
          let clients = this.#clients.get(id);
          if (!clients) this.#clients.set(id, clients = new Map());
          clients.set(ws, viewer);
          viewer.page = frame.page;
          for (const other of this.#others(id, viewer)) other.send(JSON.stringify({ type: "alone", at: 0, until: this.#alone.get(id)?.until }));
          turn = (async () => { while (this.#waits(id, viewer)) await new Promise((done) => setTimeout(done, 10)); })();
          this.#unwatched.delete(id);
          const opened = await this.#deps.rpc(id, "shell-open", dims(frame)) as { replay: string; key?: string; at?: number };
          if (ws.readyState !== 1) return;
          const ready = JSON.stringify({ type: "ready", ...opened });
          ws.send(ready);
          viewer.sent = viewer.marked = ready.length;
          ws.ping(`shell ${viewer.sent} ${Math.round(performance.now())}`);
        })().catch((error: unknown) => {
          say({ type: "error", message: error instanceof Error ? error.message : String(error) });
          ws.close(4500, "the shell did not open");
        });
        return;
      }
      if (!homeId || !viewer.sent) return;
      if (frame.type === "input" && typeof frame.data === "string" && frame.data.length <= MAX_INPUT) {
        const home = homeId;
        void turn.then(() => {
          if (this.#clients.get(home)?.has(ws)) this.#deps.post(home, { type: "shell-input", data: frame.data, id: frame.id });
        });
      } else if (frame.type === "alone" && !frame.at) {
        if (this.#alone.get(homeId)?.until === frame.until) this.#alone.delete(homeId); // not one given since
      } else if (frame.type === "alone" && !this.#waits(homeId, viewer) && !this.#others(homeId, viewer).length) {
        this.#alone.set(homeId, { viewer, until: performance.now() + ALONE_MS });
        say(frame);
      } else if (frame.type === "resize") {
        this.#deps.post(homeId, { type: "shell-resize", ...dims(frame) });
      }
    });
    ws.on("pong", (data) => {
      const mark = /^shell (\d+) (\d+)$/.exec(String(data));
      if (!homeId || !mark) return;
      const arrived = Number(mark[1]), ms = performance.now() - Number(mark[2]);
      if (viewer.arrived) { // the repaint's own time says nothing about the link
        viewer.best = Math.min(viewer.best, ms);
        if (ms > viewer.best + QUEUE_MS) viewer.window = Math.max(MIN_WINDOW, viewer.window - (arrived - viewer.arrived));
        else if (viewer.sent - viewer.arrived > viewer.window / 2) viewer.window = Math.min(MAX_WINDOW, viewer.window + arrived - viewer.arrived);
      }
      viewer.arrived = arrived;
      clearTimeout(viewer.stall);
      viewer.stall = undefined;
      this.#balance(homeId);
    });
    ws.on("close", (code) => {
      if (!homeId) return;
      if (code !== 1006 && this.#alone.get(homeId)?.viewer === viewer) this.#alone.delete(homeId); // the page knows
      const clients = this.#clients.get(homeId);
      clearTimeout(viewer.stall);
      clients?.delete(ws);
      this.#balance(homeId);
      if (clients && !clients.size) this.#clients.delete(homeId);
    });
    ws.on("error", () => undefined);
  }

  #others(homeId: string, viewer: Viewer): WebSocket[] {
    return [...this.#clients.get(homeId) ?? []].filter(([, other]) => other.page !== viewer.page).map(([ws]) => ws);
  }

  /** Whether another page may still draw keys ahead of the shell. */
  #waits(homeId: string, viewer: Viewer): boolean {
    const alone = this.#alone.get(homeId);
    return !!alone && alone.viewer.page !== viewer.page && alone.until > performance.now();
  }

  /** Holds the home's shell while a terminal is behind. */
  #balance(homeId: string): void {
    const held = this.#held.has(homeId);
    let behind = false;
    for (const [ws, viewer] of this.#clients.get(homeId) ?? []) {
      if (viewer.sent - viewer.arrived <= viewer.window) continue;
      behind = true;
      if (viewer.arrived) viewer.stall ??= setTimeout(() => ws.terminate(), STALL_MS);
    }
    if (behind === held) return;
    if (behind) this.#held.add(homeId);
    else this.#held.delete(homeId);
    this.#deps.post(homeId, { type: "shell-hold", on: behind });
  }

  /** A control message from a home. True when it was the shell's. */
  fromHome(homeId: string, message: Record<string, unknown>): boolean {
    const frame = message.type === "shell-output" && typeof message.data === "string" ? { type: "output", data: message.data }
      : message.type === "shell-entered" ? { type: "entered", id: message.id, at: message.at }
      : message.type === "shell-exit" ? { type: "exit" } : null;
    if (!frame) return false;
    if (!this.#clients.has(homeId)) {
      if (frame.type === "output" && !this.#unwatched.has(homeId)) {
        this.#unwatched.add(homeId);
        this.#deps.post(homeId, { type: "shell-unwatched" });
      }
      return true;
    }
    const text = JSON.stringify(frame);
    for (const [ws, viewer] of this.#clients.get(homeId) ?? []) {
      if (ws.readyState !== 1 || !viewer.sent) continue;
      ws.send(text);
      viewer.sent += text.length;
      if (viewer.sent - viewer.marked >= MARK) {
        viewer.marked = viewer.sent;
        ws.ping(`shell ${viewer.sent} ${Math.round(performance.now())}`);
      }
    }
    this.#balance(homeId);
    return true;
  }

  /** The home's control socket dropped: its terminals close, and the app opens them again. */
  homeGone(homeId: string): void {
    const clients = this.#clients.get(homeId);
    this.#clients.delete(homeId);
    this.#held.delete(homeId);
    this.#unwatched.delete(homeId);
    for (const [ws, viewer] of clients ?? []) {
      clearTimeout(viewer.stall);
      ws.close(4001, "the cloud machine disconnected");
    }
  }
}
