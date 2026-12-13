// A page runs the code it was opened with. The iPhone and Mac apps keep one
// page for days: coming back to the foreground refreshes its data
// (rudderRefresh), never its code, so a Cloud deploy reached them only when
// the system ended the app. A fix shipped on 12-09 was still missing from a
// phone on 12-12. The build writes its id into the shell
// (scripts/build-app.mjs); when the page comes back into view it reads the id
// of the shell Cloud serves now and reloads onto a different one. Drafts
// (localStorage) and sends waiting for a receipt (sessionStorage) outlive the
// reload.

const ID = /^[0-9a-f]{16}$/;
const META = /<meta name="rudder-build" content="([0-9a-f]{16})">/;
/** At most one look at the served shell this often. */
export const BUILD_CHECK_MS = 60_000;

/** The shell's tag naming build `id`. */
export function buildMeta(id) {
  if (!ID.test(id)) throw new Error(`bad build id ${id}`);
  return `<meta name="rudder-build" content="${id}">`;
}

/** The build a shell names, or null for a page that is not a Rudder shell. */
export function shellBuild(html) {
  return META.exec(html)?.[1] ?? null;
}

/**
 * `check()` compares `current`, this page's build, with the served shell's
 * and calls `reload` when they differ. `fetchShell` resolves to the served
 * shell's HTML. The page stays while `holds()` is true (unsaved work a
 * reload would lose), and when the shell cannot be read (offline, a deploy in
 * progress) or is not Rudder's (a captive portal): the next return into view
 * looks again.
 */
export function createBuildCheck({ current, fetchShell, reload, holds, now = Date.now }) {
  if (!ID.test(current ?? "")) throw new Error("this page names no build");
  let lastAt = -Infinity;
  return async function check() {
    if (holds() || now() - lastAt < BUILD_CHECK_MS) return false;
    lastAt = now();
    let html;
    try {
      html = await fetchShell();
    } catch {
      // Unreachable: the state poll already says so.
      return false;
    }
    const served = shellBuild(html);
    if (!served || served === current || holds()) return false;
    reload();
    return true;
  };
}
