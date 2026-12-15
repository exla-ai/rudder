// Settings > Fleet autonomy, for Rudder's own admins: live delivery reliability,
// context health, autonomy coverage, and Self-RSI ROI from GET /api/admin/fleet-health.
import { h, icon, setText } from "/app/render.js";
import { SelfRsiCard } from "/app/self-rsi.js";
import { api, rel } from "/app/core.js";

const pct = (v) => (typeof v === "number" && Number.isFinite(v) ? `${Math.round(v * 100)}%` : "n/a");
const kb = (b) => `${Math.round((Number(b) || 0) / 1024)} KB`;

function metricRow({ ic, name, where, note, value, status }) {
  const row = h(`<div class="rl-row" role="listitem">
    <span class="rl-ic">${ic}</span>
    <span class="rl-main"><span class="rl-name"></span><span class="rl-where"></span><span class="rl-note" hidden></span></span>
    <span class="rl-side"><span class="rl-ver"></span><span class="rl-st"><i aria-hidden="true"></i><span></span></span></span>
  </div>`);
  setText(row.querySelector(".rl-name"), name);
  setText(row.querySelector(".rl-where"), where);
  if (note) {
    const el = row.querySelector(".rl-note");
    el.hidden = false;
    el.classList.toggle("rl-note-error", status === "error");
    setText(el, note);
  }
  setText(row.querySelector(".rl-ver"), value);
  const st = row.querySelector(".rl-st");
  const cls = status === "live" ? "rl-live" : status === "behind" ? "rl-behind" : "rl-error";
  const label = status === "live" ? "Healthy" : status === "behind" ? "Watch" : "Action";
  st.classList.add(cls);
  setText(st.querySelector("span"), label);
  return row;
}

export function FleetHealthCard() {
  const el = h(`<div class="card rl">
    <div class="rl-head">
      <span class="rl-release"><span class="rl-title">Fleet autonomy</span><span class="rl-sub"></span></span>
      <button type="button" class="icon-btn rl-refresh" aria-label="Refresh fleet health" title="Refresh fleet health">${icon("refresh")}</button>
    </div>
    <div class="rl-rows" role="list"></div>
    <p class="rl-foot" role="status"></p>
  </div>`);
  const sub = el.querySelector(".rl-sub");
  const rows = el.querySelector(".rl-rows");
  const foot = el.querySelector(".rl-foot");
  const refresh = el.querySelector(".rl-refresh");
  // Both sections share one home RPC, including manual refreshes.
  const rsi = SelfRsiCard(load);
  let alive = true;
  let loading = false;
  let last = null;
  let tick = 0;

  const paintFoot = () => { if (last) setText(foot, `Checked ${rel(last.checkedAt)}`); };

  function paint(data) {
    last = data;
    const m = data.metrics;
    rsi.paint(m?.selfRsi, data.error);
    if (!m) {
      setText(sub, data.error || "No home metrics yet");
      rows.replaceChildren();
      paintFoot();
      return;
    }
    setText(sub, `${Math.round((m.windowHours || 168) / 24)}d window`);
    const d = m.delivery || {};
    const c = m.contextHealth || {};
    const a = m.autonomy || {};
    const r = m.selfRsi || {};
    const sk = m.skills || {};
    const skt = sk.totals || {};

    const steerRate = d.steerSuccessRate;
    const switchRate = d.modelSwitchSuccessRate;
    const deliveryStatus = (steerRate != null && steerRate < 0.9) || (switchRate != null && switchRate < 0.85)
      ? "error"
      : (steerRate != null && steerRate < 0.97) || (switchRate != null && switchRate < 0.95)
        ? "behind"
        : "live";
    const topErr = (d.topSteerErrors || []).slice(0, 2).map((e) => `${e.error} (${e.count})`).join(", ");

    const oversized = c.oversizedFiles || [];
    const contextStatus = oversized.length > 0 || (c.zombieRuns || 0) > 2
      ? "behind"
      : "live";
    const oversizedNote = oversized.length
      ? `Oversized: ${oversized.slice(0, 3).map((f) => `${f.project}/${f.file} (${kb(f.bytes)})`).join(", ")}`
      : null;

    const autoStatus = (a.stuckRuns || 0) > 0 ? "behind" : "live";
    const rsiStatus = (r.stuckFixers || 0) > 0 ? "behind" : "live";

    const skillAlerts = (skt.brokenSymlinks || 0) + (skt.oversized || 0) + (skt.driftedDuplicates || 0) + (skt.unused || 0) + (skt.highTaxHarnesses || 0);
    const skillStatus = (skt.brokenSymlinks || 0) > 0 ? "error" : skillAlerts > 0 ? "behind" : "live";
    const skillNotes = [];
    if (sk.brokenSymlinks?.length) skillNotes.push(`Broken: ${sk.brokenSymlinks.slice(0, 2).map((s) => `${s.scope}:${s.name}`).join(", ")}`);
    if (sk.highTaxHarnesses?.length) skillNotes.push(`High tax: ${sk.highTaxHarnesses.map((h) => `${h.harness} (${h.count} skills, ${kb(h.descriptionBytes)})`).join(", ")}`);
    if (sk.driftedDuplicates?.length) skillNotes.push(`Drifted: ${sk.driftedDuplicates.slice(0, 2).map((s) => s.name).join(", ")}`);
    if (sk.unusedSkills?.length) skillNotes.push(`Unused 14d+: ${sk.unusedSkills.slice(0, 3).map((s) => s.name).join(", ")}`);
    const skillTaxKb = ((skt.maxHarnessPromptTaxBytes || 0) / 1024).toFixed(1);

    rows.replaceChildren(
      metricRow({
        ic: icon("terminal"),
        name: "Control plane delivery",
        where: `Steers ${d.steerDelivered || 0}/${d.steerTotal || 0} · Switches ${(d.modelSwitchTotal || 0) - (d.modelSwitchFailed || 0)}/${d.modelSwitchTotal || 0}`,
        note: topErr ? `Top errors: ${topErr}` : null,
        value: pct(steerRate),
        status: deliveryStatus,
      }),
      metricRow({
        ic: icon("server"),
        name: "Context & workspaces",
        where: `${oversized.length} oversized docs · ${c.staleWorkspaces || 0}/${c.totalWorkspaces || 0} stale workspaces · ${c.zombieRuns || 0} zombies`,
        note: oversizedNote,
        value: `${oversized.length} alerts`,
        status: contextStatus,
      }),
      metricRow({
        ic: icon("globe"),
        name: "Autonomy & Self-RSI",
        where: `${a.autoShipProjects || 0}/${a.activeProjects || 0} auto-ship repos · ${r.fixerRunsInWindow || 0} RSI fixers · ${r.batchedEvalCandidates || 0} batched evals`,
        note: (a.stuckRuns || 0) > 0 || (r.stuckFixers || 0) > 0
          ? `${a.stuckRuns || 0} stuck run(s), ${r.stuckFixers || 0} stuck RSI fixer(s)`
          : null,
        value: `${a.autoShipProjects || 0} auto-ship`,
        status: autoStatus === "behind" || rsiStatus === "behind" ? "behind" : "live",
      }),
      metricRow({
        ic: icon("file"),
        name: "Skill inventory",
        where: `${skt.uniqueSkills || 0} skills · ${skt.usedInWindow || 0} used (${skt.invocationsInWindow || 0} calls) · ${skillTaxKb} KB of descriptions at most`,
        note: skillNotes.length ? skillNotes.join(" · ") : (sk.observationReady === false ? `Observing skill usage for ${sk.observationDays} of 14 days before reviewing inactivity.` : null),
        value: skillAlerts ? `${skillAlerts} alerts` : `${skt.usedInWindow || 0} active`,
        status: skillStatus,
      }),
    );
    paintFoot();
  }

  async function load() {
    if (loading) return;
    loading = true;
    rsi.refresh.disabled = refresh.disabled = true;
    if (!last) setText(foot, "Reading fleet metrics");
    try {
      const data = await api("/api/admin/fleet-health");
      if (alive) paint(data);
    } catch (err) {
      if (!alive) return;
      last = null;
      setText(foot, `Could not read fleet metrics. ${err.message}`);
      rsi.paint(null, err.message);
    } finally {
      loading = false;
      rsi.refresh.disabled = refresh.disabled = false;
    }
  }

  refresh.addEventListener("click", () => load());
  load();
  tick = setInterval(paintFoot, 30_000);
  return { el, rsi: rsi.el, destroy() { alive = false; clearInterval(tick); } };
}
