// Hears of new words in an open chat (cloud/src/chat-watch.ts), so it is read
// at once instead of at the next poll. The chat's own read brings a ticket, so
// this sends no request of its own, and the poll goes on whether or not the
// socket is up. All chats on the page share one socket, open only while one of
// them is watched: hidden, the page has none.
const AGAIN_MS = 10_000;

let ws = null;
const watched = new Set();

function join(ticket) {
  if (ws) {
    const mine = ws;
    const say = () => { if (ws === mine) mine.send(JSON.stringify({ watch: ticket })); };
    if (mine.readyState === WebSocket.OPEN) say();
    else mine.addEventListener("open", say);
    return;
  }
  const url = new URL("/api/app/chat-watch", location.origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("ticket", ticket);
  const mine = ws = new WebSocket(url.href);
  mine.onmessage = ({ data }) => {
    if (ws !== mine) return;
    const { workspace, run } = JSON.parse(data);
    for (const chat of [...watched]) if (chat.workspace === workspace && chat.run === run) chat.onChange();
  };
  mine.onclose = () => {
    if (ws !== mine) return;
    ws = null;
    watched.clear();
  };
}

export function chatWatch(workspace, run, onChange) {
  const chat = { workspace, run, onChange };
  let askedAt = -Infinity;
  return {
    /** Whether the chat's next read should ask for a ticket. */
    wanted: () => !watched.has(chat) && performance.now() - askedAt >= AGAIN_MS,
    open(ticket) {
      askedAt = performance.now();
      join(ticket);
      watched.add(chat);
    },
    /** Hidden, back again, or no answer: the next read brings a new ticket. */
    close() {
      askedAt = -Infinity;
      if (!watched.delete(chat)) return;
      if (!watched.size) {
        ws.close();
        ws = null;
        return;
      }
      const elsewhere = [...watched].some((other) => other.workspace === workspace && other.run === run);
      if (!elsewhere && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ workspace, run }));
    },
  };
}
