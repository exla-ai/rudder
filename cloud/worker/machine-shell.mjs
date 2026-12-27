// The machine's shell: one login shell on the home, typed into from the app's
// Terminal (cloud/app/shell-panel.js) through Cloud (server.ts, the shell
// relay). It starts on the first open and stays up between visits, so a
// reload or another device picks it back up; once it exits, the next open
// starts a new one. Output goes to Cloud in small batches as `shell-output`
// control messages. The newest REPLAY_CHARS of it are kept to repaint a
// terminal that opens later. Nothing typed or shown is logged.
//
// Every chat shares that control socket, so only so much output is on its way
// to Cloud at once: past that the shell is not read, which blocks the program
// printing. A ping goes out behind every MARK characters, and its pong says
// they arrived. The window grows while pongs come back quickly and shrinks
// once they queue, so a fast link stays fast. The shell also waits while Cloud
// says a terminal is behind (`shell-hold`). cloud/src/shell-relay.ts does the
// same for each terminal. Once Cloud says no terminal is open
// (`shell-unwatched`), output is only kept here, at full speed.
//
// The app draws typed keys before their echo arrives, and must never draw a
// password (app/shell-echo.js). Two times on this machine's clock tell it when
// bash waits at its own prompt: PROMPT prints one just before each prompt, and
// `shell-entered` carries when a key that is not plain text reached the terminal.
import { randomBytes } from "node:crypto";

const REPLAY_CHARS = 256 * 1024;
const BATCH_MS = 5;
const MARK = 64 * 1024;
const MIN_WINDOW = 256 * 1024;
const MAX_WINDOW = 4 * 1024 * 1024;
const QUEUE_MS = 200;

// Bash runs this as the last thing before a prompt, or it says nothing. The
// time is taken before the check for a waiting line, so a line written by then
// was either taken by an earlier program or is found here. With a trap set, or
// a plain letter bound to a command, something could ask for a secret at the
// prompt without an Enter: it says nothing then either.
const PROMPT = (key) => `() { { local - at; set +x; } 2>/dev/null
  export -n PROMPT_COMMAND; export -nf __rudder_prompt
  [[ "\${PROMPT_COMMAND[*]}" == *__rudder_prompt && "\${PROMPT_COMMAND[*]}" != *__rudder_prompt*__rudder_prompt ]] || return 0
  at="$(builtin trap -p; builtin bind -sX 2>/dev/null; command stty -a 2>/dev/null)"
  [[ "$at" == *" echo "* && ! "$at" =~ (^|$'\\n')(trap|'"'[^\\\\]) ]] || return 0
  at=\${EPOCHREALTIME/[^0-9]/}
  builtin read -t 0 || builtin printf '\\e]7737;%s;%s\\a' ${key} "$at"
}`;
const CONTROL = /[\x00-\x1f]/;

const size = (value, max) => {
  if (!Number.isInteger(value) || value < 2 || value > max) throw new Error("the terminal's size is not valid");
  return value;
};

/** Characters sent on one control socket, up to its last ping and up to its last pong. */
const newFlow = () => ({ sent: 0, marked: 0, arrived: 0, window: MIN_WINDOW, best: Infinity });

/** `spawn` is node-pty's; `send(message)` posts one control message to Cloud,
 * false when the socket is down; `ping(data)` pings Cloud on that socket. */
export function createMachineShell({ spawn, cwd, env, send, ping }) {
  let term = null;
  let replay = "";
  let pending = "";
  let timer = null;
  let flow = newFlow();
  let watched = false;
  let held = false;
  let paused = false;
  let key = "";
  let at = 0; // when the last key that is not plain text reached the terminal; null while one is on its way

  /** Tell every terminal once `shell` has taken what was written to it (node-pty queues writes and has no callback). */
  const entered = (shell, id, since = performance.now()) => {
    if (term !== shell) return;
    if (shell._writeStream._writeQueue.length) {
      // A write takes a moment, unless the program there does not read.
      if (performance.now() - since < 10) setImmediate(entered, shell, id, since);
      else setTimeout(entered, 50, shell, id, since);
      return;
    }
    at = Date.now() + 1;
    send({ type: "shell-entered", id, at });
  };

  const balance = () => {
    const pause = held || flow.sent - flow.arrived > flow.window;
    if (!term || pause === paused) return;
    paused = pause;
    if (pause) term.pause();
    else term.resume();
  };

  const flush = () => {
    clearTimeout(timer);
    timer = null;
    if (!pending) return;
    const data = pending;
    pending = "";
    if (!watched || !send({ type: "shell-output", data })) return;
    flow.sent += data.length;
    if (flow.sent - flow.marked >= MARK) {
      flow.marked = flow.sent;
      ping(`shell ${flow.sent} ${Math.round(performance.now())}`);
    }
    balance();
  };

  const start = (cols, rows) => {
    key = randomBytes(12).toString("hex");
    at = 0;
    const shell = spawn("/bin/bash", ["-l"], { name: "xterm-256color", cols, rows, cwd, env: { ...env, TERM: "xterm-256color",
      PROMPT_COMMAND: [env.PROMPT_COMMAND, "__rudder_prompt"].filter(Boolean).join(";"), "BASH_FUNC___rudder_prompt%%": PROMPT(key) } });
    term = shell;
    replay = "";
    paused = false;
    balance();
    shell.onData((data) => {
      if (term !== shell) return;
      replay = (replay + data).slice(-REPLAY_CHARS);
      pending += data;
      timer ??= setTimeout(flush, BATCH_MS);
    });
    shell.onExit(() => {
      if (term !== shell) return;
      flush();
      term = null;
      send({ type: "shell-exit" });
    });
  };

  return {
    /** A terminal opened: the shell at that size, and what to repaint. What
     * was waiting goes out first, so nothing in `replay` arrives twice. */
    open({ cols, rows }) {
      size(cols, 1000);
      size(rows, 500);
      if (term) {
        flush();
        term.resize(cols, rows);
      } else start(cols, rows);
      watched = true;
      return { replay, key, at };
    },
    input(data, id) {
      if (!term || typeof data !== "string" || data.length > 65536) return;
      term.write(data);
      if (CONTROL.test(data)) { at = null; entered(term, id); }
    },
    /** Cloud's answer to a ping. */
    pong(data) {
      const mark = /^shell (\d+) (\d+)$/.exec(data);
      if (!mark) return;
      const arrived = Number(mark[1]), ms = performance.now() - Number(mark[2]);
      flow.best = Math.min(flow.best, ms);
      if (ms > flow.best + QUEUE_MS) flow.window = Math.max(MIN_WINDOW, flow.window - (arrived - flow.arrived));
      else if (flow.sent - flow.arrived > flow.window / 2) flow.window = Math.min(MAX_WINDOW, flow.window + arrived - flow.arrived);
      flow.arrived = arrived;
      balance();
    },
    /** Cloud: a terminal is behind (true), or none is any more (false). */
    hold(on) {
      held = on;
      balance();
    },
    /** Cloud: no terminal is open, until the next `open`. */
    unwatched() {
      watched = false;
    },
    /** The control socket closed: nothing is on its way, and nobody is behind. */
    linkDown() {
      flow = newFlow();
      held = false;
      balance();
    },
    resize({ cols, rows }) {
      if (term) term.resize(size(cols, 1000), size(rows, 500));
    },
  };
}
