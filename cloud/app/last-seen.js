// The project list as this browser last saw it, drawn while the first state
// loads. Only what a card draws is kept: each project's id, name, repo and
// branch, pin, place and last activity, and whether the top bar has a Team
// button. No chats, no statuses, no machine.
//
// The session cookie is HttpOnly, so the page cannot ask whose session it is.
// Cloud pairs it with `rudder_viewer`, a readable id of the same session, set
// and cleared in the same answers (createBetterAuth): the copy names the viewer
// it was saved for and is erased, never drawn, for any other or none. The
// iPhone and Mac apps and a paired browser sign in with a token of their own,
// not that cookie, and keep nothing.
import { NATIVE, ls } from "/app/core.js";
import { rel } from "./time.js";

const KEY = "rudder.lastSeen";
const MAX_AGE_MS = 7 * 86400_000;
const viewer = () => (NATIVE || ls.get("rudder.token") ? null : /(?:^|; )rudder_viewer=([\w-]+)/.exec(document.cookie)?.[1] ?? null);

let latest = null; // { viewer, at, team, projects }: written when the page is left
let epoch = 0;

function write() {
  if (!latest) return;
  // Another tab may have signed out or in since: that session's copy is not ours to leave.
  if (latest.viewer !== viewer()) { forgetLastSeen(); return; }
  try { localStorage.setItem(KEY, JSON.stringify(latest)); } catch { /* storage full or blocked: the next open waits for the state */ }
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

export function forgetLastSeen() {
  epoch += 1;
  latest = null;
  try { localStorage.removeItem(KEY); } catch { /* storage blocked: nothing was kept */ }
}

/** `{ at, team, projects }` for the viewer of this page, or null. A copy that is not theirs, old or unreadable is erased. */
export function lastSeen() {
  try {
    const kept = JSON.parse(localStorage.getItem(KEY));
    const age = Date.now() - kept?.at;
    if (kept?.viewer && kept.viewer === viewer() && age >= 0 && age < MAX_AGE_MS
      && kept.projects.length && kept.projects.every((p) => typeof p.workspaceId === "string")) return kept;
  } catch { /* unreadable */ }
  forgetLastSeen();
  return null;
}

export function lastSeenLabel({ at }) {
  const ago = rel(at);
  return `Last seen ${/^\d+[mhd]$/.test(ago) ? `${ago} ago` : ago === "now" ? "just now" : ago}`;
}
