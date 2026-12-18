import { api } from "/app/core.js";
import { icon, escapeHtml } from "/app/render.js";

const blocks = new Set(["composer_not_empty", "menu_open", "permission_prompt", "rate_limit_prompt", "goal_menu"]);
export const inputBlocked = (code) => blocks.has(code);

// A refusal describes the instant of the send. Only live state can describe
// what's blocking the next one. One short check sequence per visible chat,
// shared by all its refused messages. Never send a key or retry a message.
export function watchInput(ws, run, change) {
  let timer, controller;

  async function check(attempt) {
    if (document.hidden) return;
    const request = new AbortController();
    controller = request;
    const timeout = setTimeout(() => request.abort(), 4500);
    let state, pickerId;
    try {
      const data = await api("/api/app/input-state?" + new URLSearchParams({ workspace: ws, run }), { signal: request.signal });
      state = data?.state === "clear" || inputBlocked(data?.state) ? data.state : "unavailable";
      if (state === "menu_open" && /^[a-f0-9]{64}$/.test(data.pickerId)) pickerId = data.pickerId;
    } catch (err) {
      state = err.needsUpdate ? "update" : "unavailable";
    } finally {
      clearTimeout(timeout);
    }
    if (controller !== request || document.hidden) return;
    const delays = [1500, 4000, 10000];
    if ((inputBlocked(state) || (state === "unavailable" && attempt === 0)) && attempt < delays.length) {
      timer = setTimeout(() => check(attempt + 1), delays[attempt]);
    } else if (state === "clear" || inputBlocked(state)) {
      timer = setTimeout(() => change("expired"), 30000);
    }
    change(state, pickerId);
  }
  const pause = () => {
    clearTimeout(timer);
    controller?.abort();
    controller = null;
  };
  const onVisibility = () => {
    pause();
    if (!document.hidden) void check(0);
  };
  document.addEventListener("visibilitychange", onVisibility);
  void check(0);
  return () => {
    document.removeEventListener("visibilitychange", onVisibility);
    pause();
  };
}

export function inputNotice(state, ask) {
  if (ask) {
    const label = ask.kind === "question" ? "View question" : ask.kind === "plan" ? "Review plan" : "Review request";
    return ["Not sent", "ask", label];
  }
  switch (state) {
    case "checking": return ["Checking input…"];
    case "clear": return ["Ready to send", "retry", "Send now"];
    case "composer_not_empty": return ["Not sent", "terminal", "Review draft"];
    case "permission_prompt": return ["Not sent", "terminal", "Review request"];
    case "rate_limit_prompt": return ["Not sent", "terminal", "View limit"];
    case "goal_menu": return ["Not sent", "terminal", "View goal"];
    case "menu_open": return ["Not sent", "terminal", "View menu"];
    case "update": return ["Update home to check input", "retry", "Try again"];
    case "expired": return ["Not sent", "check", "Check input"];
    default: return ["Couldn’t check input", "retry", "Try again"];
  }
}

export function inputNoteHtml(notice, acting) {
  const [status, action, label] = notice;
  const button = (id, title, glyph) => '<button type="button" data-act="' + id + '" title="' + title
    + '" aria-label="' + title + '"' + (acting ? " disabled" : "") + '>' + (glyph ? icon(glyph) : escapeHtml(title)) + '</button>';
  return '<div class="m-note input-note"><span>' + escapeHtml(status) + '</span>'
    + (action ? button(action, acting && action === "retry" ? "Sending…" : label) : "")
    + (action === "terminal" ? button("check", "Check input again", "refresh") : "")
    + button("edit", "Edit unsent message", "edit") + button("drop", "Remove unsent message", "x") + '</div>';
}
