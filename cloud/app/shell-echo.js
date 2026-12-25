// Typed keys in the machine's Terminal (shell-panel.js), drawn at once instead
// of after the trip to the home and back. They are drawn in a layer over
// xterm.js, whose screen only ever holds what the shell sent; the layer goes
// as the shell's own echo arrives.
//
// Nothing the shell would not echo may be drawn: a password prompt looks like
// any other from here. So keys are drawn only while bash is known to wait at
// its own prompt. Bash says so itself (worker/machine-shell.mjs): just before a
// prompt, with echo on and no typed line waiting, it prints a mark with the
// time. The home answers every key that is not plain text (Enter, Ctrl+C, an
// arrow) with the time it reached the terminal. A mark later than the last of
// them means bash has taken every Enter, and only another one can leave the
// prompt. After any other key, nothing is drawn until the next Enter's prompt.
//
// Another device in the same shell could press that Enter, and this page would
// hear of it late. So keys are drawn only while Cloud has said, in the last
// ALONE_MS, that no other page has the shell; until then Cloud holds what
// another one types (src/shell-relay.ts). After one was here, nothing is drawn
// until this page's own next Enter.
const MARK = 7737;
const SETTLE_MS = 30; // the prompt follows its mark, maybe in another message
const ECHO_MS = 2000;
const ALONE_MS = 2500; // less than Cloud's

const plain = (ch) => ch >= " " && ch <= "~";

/** `term` is the xterm.js terminal. Tell it of every key sent, every answer and every write. */
export function shellEcho(term) {
  let key = "", mark = 0, at = 0;
  let waiting = null;  // the last such key's id, until the home answers it
  let blocked = true;  // a key was sent whose effect is not known: wait for an Enter
  let early = "";      // typed since the last Enter and not drawn here
  let line = null;     // { row, x, shown, text, steps }: what the shell shows after the prompt, what was typed, and the texts on the way
  let writes = 0, wroteAt = 0, timer = 0;
  let alone = 0;       // when this page last asked, and was told, whether it is alone; 0 once another page came

  const layer = document.createElement("div");
  layer.className = "tp-echo";
  layer.setAttribute("aria-hidden", "true");
  layer.innerHTML = "<span></span><i></i>";
  layer.hidden = true;
  const screen = term.element.querySelector(".xterm-screen");
  screen.appendChild(layer);

  // Bash turns bracketed paste on once it reads keys, after anything the prompt itself runs.
  const isAlone = () => Date.now() - alone < ALONE_MS;
  const atPrompt = () => isAlone() && !blocked && waiting === null && mark > at && term.modes.bracketedPasteMode;
  const rowText = (row, from, to) => term.buffer.active.getLine(row)?.translateToString(false, from, to) ?? "";

  function draw() {
    const view = term.buffer.active;
    const top = line ? line.row.line - view.viewportY : -1;
    layer.hidden = !line || line.text === line.shown || line.row.isDisposed || top < 0 || top >= term.rows;
    if (layer.hidden) return;
    const { text, shown, x } = line;
    let same = 0;
    while (same < text.length && text[same] === shown[same]) same++;
    const cell = screen.clientWidth / term.cols, height = screen.clientHeight / term.rows;
    Object.assign(layer.style, {
      left: `${(x + same) * cell}px`, top: `${top * height}px`, height: `${height}px`, lineHeight: `${height}px`,
      width: `${(Math.max(text.length, shown.length) - same + 1) * cell}px`,
      fontFamily: term.options.fontFamily, fontSize: `${term.options.fontSize}px`,
    });
    const [typed, cursor] = layer.children;
    typed.textContent = text.slice(same);
    // The font's own advance is a fraction off the grid xterm.js draws on.
    typed.style.letterSpacing = "0";
    const width = typed.getBoundingClientRect().width;
    if (width) typed.style.letterSpacing = `${cell - width / typed.textContent.length}px`;
    Object.assign(cursor.style, { left: `${(text.length - same) * cell}px`, width: `${cell}px` });
  }

  function drop() {
    if (line?.steps.length) blocked ||= !line.sent;
    line?.row.dispose();
    line = null;
    draw();
  }

  /** The shell's screen changed: how much of what was typed does it show? */
  function follow() {
    if (!line) return;
    const view = term.buffer.active, row = line.row.line;
    const shown = !line.row.isDisposed && view.baseY + view.cursorY === row && view.cursorX >= line.x
      ? rowText(row, line.x, view.cursorX) : null;
    const step = line.steps.lastIndexOf(shown);
    if (step >= 0) {
      line.shown = shown;
      line.steps.splice(0, step + 1);
    } else if (shown !== line.shown) {
      // The shell did something else with the keys.
      blocked ||= !line.sent;
      line.steps = [];
    }
    if (!line.steps.length && (line.sent || blocked)) { line.row.dispose(); line = null; }
  }

  /** Where typing starts, once the prompt and what was typed before it are on screen. */
  function begin() {
    if (writes || performance.now() - wroteAt < SETTLE_MS) return false;
    const view = term.buffer.active, row = view.baseY + view.cursorY, x = view.cursorX - early.length;
    if (x < 0 || rowText(row, x, view.cursorX) !== early || rowText(row, view.cursorX).trim()) return false;
    line = { row: term.registerMarker(0), x, shown: early, text: early, steps: [], sent: false };
    early = "";
    return true;
  }

  function type(ch) {
    if (!atPrompt() || (!line && !begin())) { early += ch; return; }
    if (line.x + line.text.length >= term.cols - 2) { blocked = true; return; } // it wraps
    step(line.text + ch);
  }

  function erase() {
    if (!atPrompt() || !line) early = early.slice(0, -1);
    else if (line.text) step(line.text.slice(0, -1));
  }

  function step(text) {
    line.text = text;
    line.steps.push(text);
    clearTimeout(timer);
    timer = setTimeout(() => { if (line?.steps.length && line.text !== line.shown) drop(); }, ECHO_MS);
  }

  term.parser.registerOscHandler(MARK, (data) => {
    const [from, time] = data.split(";");
    if (key && from === key) mark = Number(time) / 1000;
    return true;
  });
  term.onRender(draw); // with xterm.js's own drawing, so an echo replaces its key in one frame
  term.onResize(drop);

  return {
    /** Keys on their way to the shell. The id to send with them, when the home has to answer. */
    typed(data) {
      let id;
      if (!isAlone()) drop();
      for (const ch of data) {
        if (plain(ch)) type(ch);
        else if (ch === "\x7f") erase();
        else {
          if (ch === "\r") blocked = !alone;
          else if (ch !== "\x03") blocked = true;
          if (ch < " ") waiting = id = Math.random();
          early = "";
          if (line) line.sent = true;
        }
      }
      draw();
      return id;
    },
    /** The home wrote key `id`, from here or another device, at `time`. */
    entered(id, time) {
      at = Math.max(at, time);
      if (id === waiting) waiting = null;
    },
    /** Cloud: no other page has the shell, asked at `time`; or, with 0, one opened it. */
    alone(time) {
      alone = time;
      if (!time) { drop(); blocked = true; }
    },
    /** Before the terminal is repainted for a new socket. */
    opened(shellKey, time, replay) {
      drop();
      // A key the last socket took with it may still arrive.
      blocked = waiting !== null || typeof time !== "number";
      key = ""; alone = 0; at = time; mark = 0; waiting = null; early = "";
      term.reset();
      term.write(replay, () => { key = shellKey; }); // a prompt from before says nothing about now
    },
    closed: drop,
    write(data) {
      // Something else prints at the prompt, and may ask for a secret there.
      if (atPrompt() && !writes && !early && !line?.steps.length && performance.now() - wroteAt >= SETTLE_MS) blocked = true;
      writes++;
      term.write(data, () => { writes--; wroteAt = performance.now(); follow(); });
    },
  };
}
