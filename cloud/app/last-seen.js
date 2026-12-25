// The project list as this browser last saw it, drawn while the first state
// loads. Only what a card draws is kept: each project's id, name, repo and
// branch, pin, place and last activity, and whether the top bar has a Team
// button. No statuses, no machine.
//
// With it, the last chat opened on this device: its title and its newest
// messages, only the words you and the agent wrote (no tool calls, no output,
// no files), drawn while that chat loads. A chat the state no longer lists
// (closed, or its project removed) is not kept.
//
// The session cookie is HttpOnly, so the page cannot ask whose session it is.
// Cloud pairs it with `rudder_viewer`, a readable id of the same session, set
// and cleared in the same answers (createBetterAuth): the copy names the viewer
// it was saved for and is erased, never drawn, for any other or none. The
// iPhone and Mac apps hand the page a token instead of that cookie, a new one
// at every sign-in: their copy names a mark of it. A paired browser keeps
// nothing.
import { NATIVE, ls } from "/app/core.js";
import { rel } from "./time.js";

const KEY = "rudder.lastSeen";
const MAX_AGE_MS = 7 * 86400_000;
const CHAT_MESSAGES = 30;
const CHAT_CHARS = 60_000;
// Tells the app's tokens apart without holding any of one.
function tokenMark(token) {
  let a = 5381, b = 52711;
  for (let i = 0; i < token.length; i += 1) {
    a = Math.imul(a, 33) ^ token.charCodeAt(i);
    b = Math.imul(b, 31) ^ token.charCodeAt(i);
  }
  return `app-${(a >>> 0).toString(36)}-${(b >>> 0).toString(36)}`;
}
const NATIVE_VIEWER = NATIVE?.token ? tokenMark(NATIVE.token) : null;
const viewer = () => (NATIVE ? NATIVE_VIEWER : ls.get("rudder.token") ? null : /(?:^|; )rudder_viewer=([\w-]+)/.exec(document.cookie)?.[1] ?? null);

let latest = null; // { viewer, at, team, projects }: written when the page is left
let chat = null; // { viewer, at, ws, run, title, messages }
let listed = () => false; // whether the newest state has a chat
let epoch = 0;

function write() {
  if (!latest) return;
  // Another tab may have signed out or in since: that session's copy is not ours to leave.
  if (latest.viewer !== viewer()) { forgetLastSeen(); return; }
  try { localStorage.setItem(KEY, JSON.stringify({ ...latest, chat: chat?.viewer === latest.viewer && listed(chat) ? chat : null })); } catch { /* storage full or blocked: the next open waits for the state */ }
}
document.addEventListener("visibilitychange", () => { if (document.hidden) write(); });
addEventListener("pagehide", write);

/** Call before asking for the state; the result keeps the answer, unless the viewer changed or signed out meanwhile. */
export function seeing() {
  const who = viewer();
  const began = epoch;
  return (state, team) => {
    if (!who || began !== epoch || who !== viewer()) return;
    const first = !latest;
    listed = ({ ws, run }) => !!state.projects?.find((p) => p.workspaceId === ws)?.agents?.some((a) => a.id === run);
    latest = {
      viewer: who,
      at: Date.now(),
      team,
      projects: (state.projects || []).map(({ workspaceId, name, repo, ref, pinnedAt, sortOrder, lastActivityAt }) => (
        { workspaceId, name, repo, ref, pinnedAt, sortOrder, lastActivityAt })),
    };
    if (first) write();
  };
}

/** The same for one of the viewer's own chats: call before asking for it, and the result with the answer. */
export function seeingChat(ws, run) {
  const who = viewer();
  const began = epoch;
  return ({ title, messages }) => {
    if (!who || began !== epoch || who !== viewer()) return;
    const kept = [];
    let chars = 0;
    for (const { id, role, kind, ts, text } of [...messages].reverse()) {
      if (kind || !text || (role !== "user" && role !== "assistant")) continue;
      chars += text.length;
      if (chars > CHAT_CHARS || kept.length === CHAT_MESSAGES) break;
      kept.unshift({ id, role, ts, text });
    }
    const opened = chat?.ws !== ws || chat.run !== run;
    chat = kept.length ? { viewer: who, at: Date.now(), ws, run, title, messages: kept } : null;
    if (opened) write();
  };
}

export function forgetLastSeen() {
  epoch += 1;
  latest = null;
  chat = null;
  try { localStorage.removeItem(KEY); } catch { /* storage blocked: nothing was kept */ }
}

/**
 * `{ at, team, projects, chat }` for the viewer of this page, or null. This takes the
 * copy out of storage, and keepLastSeen puts it back once it is drawn: one that
 * a build cannot draw fails that open, not every open after it. A copy that is
 * not this viewer's, old or unreadable is gone for good.
 */
export function lastSeen() {
  try {
    const kept = JSON.parse(localStorage.getItem(KEY));
    localStorage.removeItem(KEY);
    const recent = (at) => Date.now() - at >= 0 && Date.now() - at < MAX_AGE_MS;
    if (kept?.viewer && kept.viewer === viewer() && recent(kept.at)
      && kept.projects.length && kept.projects.every((p) => typeof p.workspaceId === "string")) {
      if (!recent(kept.chat?.at)) kept.chat = null;
      chat = kept.chat;
      return kept;
    }
  } catch { /* unreadable */ }
  forgetLastSeen();
  return null;
}

export function keepLastSeen(kept) {
  try { localStorage.setItem(KEY, JSON.stringify(kept)); } catch { /* storage full: the next open waits for the state */ }
}

export function lastSeenLabel({ at }) {
  const ago = rel(at);
  return `Last seen ${/^\d+[mhd]$/.test(ago) ? `${ago} ago` : ago === "now" ? "just now" : ago}`;
}
