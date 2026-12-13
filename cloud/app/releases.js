// Settings > Production releases, for Rudder's own admins: what every surface
// runs right now, as GET /api/admin/releases reads it from each one
// (cloud/src/releases.ts). A row is Live when it runs the newest vX.Y.Z tag,
// Behind when it runs an older one, and Not tagged yet while a release is
// going out (Cloud and the worker image go live before the tag is pushed).
import { h, icon, setText } from "/app/render.js";
import { api, openExternal, rel } from "/app/core.js";

const REPO = "https://github.com/exla-ai/rudder";
const SVG = (paths) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
const ICONS = {
  cli: icon("terminal"),
  mac: SVG(`<rect x="4" y="5" width="16" height="11" rx="1.5"/><path d="M2 19h20"/>`),
  iphone: SVG(`<rect x="7" y="2.5" width="10" height="19" rx="2.5"/><path d="M11 18.5h2"/>`),
  cloud: icon("globe"),
  homes: icon("server"),
};
const STATUS = {
  live: ["Live", "rl-live"],
  behind: ["Behind", "rl-behind"],
  ahead: ["Not tagged yet", "rl-ahead"],
  error: ["Can't check", "rl-error"],
};

const short = (sha) => (sha ? sha.slice(0, 7) : "");
// "published 40m ago", "released Nov 29": when that version went live there.
const WHEN = { cli: "published", mac: "published", iphone: "released", cloud: "started" };
const ago = (t) => { const r = rel(t); return /^\d+[mhd]$/.test(r) ? `${r} ago` : r === "now" ? "just now" : r; };

function commitLink(sha) {
  const a = h(`<a class="rl-commit" target="_blank" rel="noopener"></a>`);
  a.href = `${REPO}/commit/${sha}`;
  setText(a, short(sha));
  a.addEventListener("click", (e) => { e.preventDefault(); openExternal(a.href); });
  return a;
}

function surfaceRow(s) {
  const row = h(`<div class="rl-row" role="listitem">
    <span class="rl-ic">${ICONS[s.id] || icon("tool")}</span>
    <span class="rl-main"><span class="rl-name"></span><span class="rl-where"></span><span class="rl-note" hidden></span></span>
    <span class="rl-side"><span class="rl-ver"></span><span class="rl-st"><i aria-hidden="true"></i><span></span></span></span>
  </div>`);
  setText(row.querySelector(".rl-name"), s.name);
  const where = row.querySelector(".rl-where");
  const bits = [s.where];
  if (s.id === "homes") {
    const list = s.homes || [];
    bits.push(list.length ? `connected homes: ${list.map((x) => `${x.count} on ${x.version || "an unknown version"}`).join(", ")}` : "no homes connected");
  }
  where.append(bits.join(" · "));
  if (s.commit) where.append(" · ", commitLink(s.commit));
  if (s.at) where.append(` · ${WHEN[s.id]} ${ago(s.at)}`);
  const note = s.error || s.note;
  if (note) {
    const el = row.querySelector(".rl-note");
    el.hidden = false;
    el.classList.toggle("rl-note-error", Boolean(s.error));
    setText(el, note);
  }
  setText(row.querySelector(".rl-ver"), s.version || "");
  const [label, cls] = STATUS[s.status] || STATUS.error;
  const st = row.querySelector(".rl-st");
  st.classList.add(cls);
  setText(st.querySelector("span"), label);
  return row;
}

export function ReleasesCard() {
  const el = h(`<div class="card rl">
    <div class="rl-head">
      <span class="rl-release"><span class="rl-title"></span><span class="rl-sub"></span></span>
      <button type="button" class="icon-btn rl-refresh" aria-label="Check again" title="Check again">${icon("refresh")}</button>
    </div>
    <div class="rl-rows" role="list"></div>
    <p class="rl-foot" role="status"></p>
  </div>`);
  const title = el.querySelector(".rl-title");
  const sub = el.querySelector(".rl-sub");
  const rows = el.querySelector(".rl-rows");
  const foot = el.querySelector(".rl-foot");
  const refresh = el.querySelector(".rl-refresh");
  let alive = true;
  let loading = false;
  let last = null;
  let tick = 0;

  const paintFoot = () => { if (last) setText(foot, `Checked ${rel(last.checkedAt)}`); };

  function paint(data) {
    last = data;
    const r = data.release;
    setText(title, r ? `Release ${r.version}` : "No release tag");
    sub.replaceChildren();
    if (r) sub.append(commitLink(r.commit));
    else setText(sub, data.releaseError || "");
    rows.replaceChildren(...data.surfaces.map(surfaceRow));
    paintFoot();
  }

  async function load(fresh) {
    if (loading) return;
    loading = true;
    refresh.disabled = true;
    if (!last) setText(foot, "Checking every surface");
    try {
      const data = await api(`/api/admin/releases${fresh ? "?fresh=1" : ""}`);
      if (alive) paint(data);
    } catch (err) {
      if (alive) setText(foot, `Could not check: ${err.message}`);
    } finally {
      loading = false;
      refresh.disabled = false;
    }
  }

  refresh.addEventListener("click", () => load(true));
  load(false);
  tick = setInterval(paintFoot, 30_000);
  return { el, destroy() { alive = false; clearInterval(tick); } };
}
