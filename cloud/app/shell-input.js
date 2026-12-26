// What is typed and pasted into the Terminal (shell-panel.js), on its way to
// the machine. Cloud takes an input frame of at most 65,536 characters
// (src/shell-relay.ts), so longer text goes in pieces, in order, and what is
// typed meanwhile goes behind them. Cloud answers each piece, so only so much
// is on its way at once, and a paste the connection cut off is noticed: the
// browser cannot say whether text it sent has arrived.
const PIECE = 32 * 1024;
const PIECES_SENT = 8;
export const MAX_PASTE = 2 * 1024 * 1024;
const PASTE_START = "\x1b[200~", PASTE_END = "\x1b[201~";

/** `send(frame)` puts one frame on the socket; `tell(text)` says why text was not sent. */
export function createShellInput({ send, tell }) {
  let up = false;
  let waiting = "";
  let unanswered = 0;
  let inPaste = false; // the program is reading a bracketed paste that has not ended

  const pump = () => {
    while (waiting && unanswered < PIECES_SENT) {
      let end = Math.min(PIECE, waiting.length);
      // Not between the two halves of a character.
      if (end < waiting.length && /[\ud800-\udbff]/.test(waiting[end - 1])) end--;
      send({ type: "input", data: waiting.slice(0, end), part: true });
      waiting = waiting.slice(end);
      unanswered++;
    }
  };

  return {
    /** The shell is open on a new socket. */
    ready() {
      up = true;
      // A program left in a paste takes everything typed later as more of it.
      if (inPaste) send({ type: "input", data: PASTE_END });
      inPaste = false;
    },
    type(data) {
      const busy = waiting || unanswered;
      if (!busy && data.length <= PIECE) return send({ type: "input", data });
      if (waiting.length + data.length > MAX_PASTE) return tell("That is too much text for the Terminal at once (2 MB at most). Save it as a file instead.");
      if (!up) return tell("The Terminal is not connected. Paste again once it is back.");
      inPaste ||= data.startsWith(PASTE_START);
      waiting += data;
      pump();
    },
    /** Cloud took one piece. */
    taken() {
      unanswered--;
      pump();
      if (!waiting && !unanswered) inPaste = false;
    },
    /** The socket is gone. True when it cut text off. */
    down() {
      const cut = Boolean(waiting || unanswered);
      up = false;
      waiting = "";
      unanswered = 0;
      return cut;
    },
    /** The shell ended, and any paste with it. */
    ended() {
      inPaste = false;
    },
  };
}
