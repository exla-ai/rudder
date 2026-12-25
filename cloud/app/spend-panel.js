// Settings > Usage & Spend: shadcn-inspired spend, subscription ROI, account
// quota, and API-equivalent token dashboard across Claude, Codex, Gemini, and OpenCode.
import { h, icon, setText } from "/app/render.js";
import { api, ls, toMs } from "/app/core.js";
import { harnessLogo } from "/app/harness-logos.js";
import { formatTokens } from "/app/agent-stats.js";

const OVERRIDE_KEY = "rudder.planPriceOverrides";
const RANGES = [["7d", "7 days"], ["30d", "30 days"], ["90d", "90 days"]];
const HARNESS_LABEL = { claude: "Claude Code", codex: "Codex", antigravity: "Gemini Antigravity", opencode: "OpenCode" };
const HARNESS_COLOR = { claude: "#d97757", codex: "#10a37f", antigravity: "#4285f4", opencode: "#8b5cf6" };

function fmtUsd(n, { cents = n < 100 && n > 0 } = {}) {
  const val = Number(n) || 0;
  if (val === 0) return "$0";
  if (val < 0.01) return "<$0.01";
  return val.toLocaleString(undefined, {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: cents ? 2 : 0,
    maximumFractionDigits: cents ? 2 : 0,
  });
}

function getPriceOverrides() {
  return ls.get(OVERRIDE_KEY, {}) || {};
}

function setPriceOverride(key, usd) {
  const cur = { ...getPriceOverrides() };
  if (usd == null || Number.isNaN(usd)) delete cur[key];
  else cur[key] = Math.max(0, Math.round(usd));
  ls.set(OVERRIDE_KEY, cur);
}

function effectiveMonthlyUsd(acct, overrides) {
  const key = `${acct.provider}:${acct.account}`;
  if (Object.prototype.hasOwnProperty.call(overrides, key)) return Number(overrides[key]) || 0;
  return Number(acct.monthlyUsd) || 0;
}

function resetCountdown(iso) {
  const at = toMs(iso);
  if (!at) return "";
  const mins = Math.round((at - Date.now()) / 60_000);
  if (mins <= 0) return "Resets now";
  if (mins < 60) return `Resets ${mins}m`;
  if (mins < 24 * 60) return `Resets ${Math.floor(mins / 60)}h ${mins % 60}m`;
  return `Resets ${new Date(at).toLocaleDateString(undefined, { weekday: "short", hour: "numeric" })}`;
}

export function SpendDashboardCard() {
  const root = h(`<div class="sp-wrap">
    <div class="sp-toolbar">
      <div class="sp-subhead">Subscriptions paying vs. API-equivalent token value across every model and account</div>
      <div class="sp-controls">
        <div class="sp-ranges" role="tablist" aria-label="Time range"></div>
        <button type="button" class="icon-btn sp-refresh" aria-label="Refresh usage and spend" title="Refresh">${icon("refresh") || "↻"}</button>
      </div>
    </div>
    <div class="sp-body"><div class="card sp-loading">Loading token &amp; subscription telemetry…</div></div>
  </div>`);

  const rangesEl = root.querySelector(".sp-ranges");
  const refreshBtn = root.querySelector(".sp-refresh");
  const bodyEl = root.querySelector(".sp-body");

  let range = "30d";
  let report = null;
  let error = null;
  let loading = 0; // counts up per load: an answer to an earlier one is dropped
  let destroyed = false;

  for (const [id, label] of RANGES) {
    const b = h(`<button type="button" role="tab" class="sp-rtab"></button>`);
    b.dataset.range = id;
    setText(b, label);
    b.addEventListener("click", () => {
      if (range === id) return;
      range = id;
      report = null; // Another range's numbers must not stand under this tab.
      paintTabs();
      void load(false);
    });
    rangesEl.appendChild(b);
  }

  function paintTabs() {
    for (const b of rangesEl.children) {
      const on = b.dataset.range === range;
      b.setAttribute("aria-selected", String(on));
      b.classList.toggle("on", on);
    }
  }

  refreshBtn.addEventListener("click", () => {
    if (!refreshBtn.classList.contains("spinning")) void load(true);
  });

  async function load(force = false) {
    if (destroyed) return;
    const mine = ++loading;
    refreshBtn.classList.add("spinning");
    if (!report) {
      bodyEl.replaceChildren(h(`<div class="card sp-loading">Scanning session logs across Claude, Codex, Gemini, and OpenCode…</div>`));
    }
    try {
      const next = await api(`/api/app/spend?range=${encodeURIComponent(range)}${force ? "&refresh=1" : ""}`);
      if (mine !== loading) return;
      report = next;
      error = null;
    } catch (err) {
      if (mine !== loading) return;
      error = err.status === 503
        ? "Your cloud machine is currently asleep. Spend & token analytics appear as soon as it wakes."
        : (err.message || "Could not load spend report.");
    } finally {
      if (mine === loading) {
        refreshBtn.classList.remove("spinning");
        if (!destroyed) paint();
      }
    }
  }

  function paint() {
    if (error && !report) {
      const box = h(`<div class="card sp-empty"></div>`);
      setText(box, error);
      bodyEl.replaceChildren(box);
      return;
    }
    if (!report) return;

    const overrides = getPriceOverrides();
    const accounts = report.accounts || [];
    const monthlySubs = accounts.reduce((s, a) => s + effectiveMonthlyUsd(a, overrides), 0);
    const apiCost = report.total?.cost || 0;
    const cacheSaved = report.total?.cacheSavings || 0;
    const allTokens = (report.total?.input || 0) + (report.total?.output || 0) + (report.total?.cacheWrite || 0) + (report.total?.cacheRead || 0);
    const scaleDays = range === "7d" ? 7 / 30 : range === "90d" ? 3 : 1;
    const periodSubCost = monthlySubs * scaleDays;
    const netSavings = apiCost - periodSubCost;
    const roiMultiple = periodSubCost > 0 && apiCost > 0 ? (apiCost / periodSubCost) : null;

    // 1. Shadcn 4-Card Bento KPI Grid
    const kpis = h(`<div class="sp-kpis">
      <div class="card sp-kpi">
        <div class="sp-kpi-top"><span>Subscriptions Paying</span><span class="sp-pill">${accounts.length} ${accounts.length === 1 ? "account" : "accounts"}</span></div>
        <div class="sp-kpi-val mono">${fmtUsd(monthlySubs)}<span class="sp-kpi-unit">/mo</span></div>
        <div class="sp-kpi-sub">${periodSubCost > 0 ? `${fmtUsd(periodSubCost)} prorated over ${range}` : "Click any plan badge below to set price"}</div>
      </div>
      <div class="card sp-kpi">
        <div class="sp-kpi-top"><span>API-Equivalent Value</span><span class="sp-pill sp-pill--pos" ${roiMultiple && roiMultiple >= 1 ? "" : "hidden"}>${roiMultiple ? `${roiMultiple.toFixed(1)}x plan value` : ""}</span></div>
        <div class="sp-kpi-val mono">${fmtUsd(apiCost, { cents: apiCost < 100 })}</div>
        <div class="sp-kpi-sub">${netSavings > 5 ? `Approx. ${fmtUsd(netSavings)} saved vs raw API billing` : `Plus ${fmtUsd(cacheSaved)} saved by prompt caching`}</div>
      </div>
      <div class="card sp-kpi">
        <div class="sp-kpi-top"><span>Total Tokens (${range})</span><span class="sp-pill">${(report.total?.calls || 0).toLocaleString()} turns</span></div>
        <div class="sp-kpi-val mono">${formatTokens(allTokens)}</div>
        <div class="sp-kpi-sub">${formatTokens(report.total?.input || 0)} in · ${formatTokens(report.total?.cacheRead || 0)} cache · ${formatTokens(report.total?.output || 0)} out</div>
      </div>
      <div class="card sp-kpi">
        <div class="sp-kpi-top"><span>Cache Efficiency</span><span class="sp-pill">${allTokens > 0 ? `${Math.round(((report.total?.cacheRead || 0) / allTokens) * 100)}% hit` : "0%"}</span></div>
        <div class="sp-kpi-val mono">${fmtUsd(cacheSaved, { cents: cacheSaved < 100 })}</div>
        <div class="sp-kpi-sub">Prompt-cache read savings across ${report.models?.length || 0} models</div>
      </div>
    </div>`);

    // 2. Daily Stacked Spend Chart Card
    const chartCard = renderDailyChart(report.days || []);

    // 3. Accounts & Subscriptions Grid
    const acctCard = h(`<div class="card sp-section">
      <div class="sp-sec-head">
        <div>
          <h3>Accounts &amp; Subscriptions</h3>
          <p>Monthly plan cost, API-equivalent work delivered per account, and live 5-hour / weekly rate windows</p>
        </div>
      </div>
      <div class="sp-acct-grid"></div>
    </div>`);
    const acctGrid = acctCard.querySelector(".sp-acct-grid");
    if (!accounts.length) {
      acctGrid.appendChild(h(`<div class="sp-muted">No signed-in agent accounts detected yet.</div>`));
    } else {
      for (const acct of accounts) {
        acctGrid.appendChild(renderAccountTile(acct, overrides, () => paint()));
      }
    }

    // 4. Models Breakdown Table
    const modelCard = renderModelsCard(report.models || [], apiCost);

    const foot = h(`<div class="sp-footnote"></div>`);
    setText(foot, report.pricingNote || "");

    // A harness whose usage could not be read is missing from every number below.
    const missing = (report.unread || []).map(({ provider, error: why }) => {
      const note = h(`<div class="card sp-unread" role="alert"></div>`);
      setText(note, `${HARNESS_LABEL[provider]} usage could not be read, so these numbers leave it out. ${why}`);
      return note;
    });

    bodyEl.replaceChildren(...missing, kpis, chartCard, acctCard, modelCard, foot);
  }

  function renderDailyChart(days) {
    const card = h(`<div class="card sp-section">
      <div class="sp-sec-head">
        <div>
          <h3>Daily API-Equivalent Spend</h3>
          <p class="sp-hover-readout">Hover or tap any bar to inspect daily harness breakdown</p>
        </div>
        <div class="sp-legend">
          <span><i style="background:${HARNESS_COLOR.claude}"></i>Claude</span>
          <span><i style="background:${HARNESS_COLOR.codex}"></i>Codex</span>
          <span><i style="background:${HARNESS_COLOR.antigravity}"></i>Gemini</span>
          <span><i style="background:${HARNESS_COLOR.opencode}"></i>OpenCode</span>
        </div>
      </div>
      <div class="sp-bars" role="img" aria-label="Daily API-equivalent spend chart"></div>
    </div>`);
    const readout = card.querySelector(".sp-hover-readout");
    const barsEl = card.querySelector(".sp-bars");
    const maxCost = Math.max(0.01, ...days.map((d) => d.cost || 0));
    const defaultText = "Hover or tap any bar to inspect daily harness breakdown";

    for (const d of days) {
      const col = h(`<button type="button" class="sp-bar-col"><span class="sp-bar-stack"></span><span class="sp-bar-day mono"></span></button>`);
      const stack = col.querySelector(".sp-bar-stack");
      for (const hid of ["claude", "codex", "antigravity", "opencode"]) {
        const c = d[hid]?.cost || 0;
        if (c <= 0) continue;
        const seg = document.createElement("i");
        seg.style.height = `${Math.max(3, Math.round((c / maxCost) * 100))}%`;
        seg.style.background = HARNESS_COLOR[hid];
        stack.appendChild(seg);
      }
      if (!stack.children.length) {
        const zero = document.createElement("i");
        zero.className = "sp-bar-zero";
        stack.appendChild(zero);
      }
      const shortDay = d.day.slice(5);
      setText(col.querySelector(".sp-bar-day"), days.length <= 14 ? shortDay : (Number(d.day.slice(8)) % 5 === 1 ? shortDay : ""));
      const parts = ["claude", "codex", "antigravity", "opencode"]
        .filter((k) => (d[k]?.cost || 0) > 0)
        .map((k) => `${HARNESS_LABEL[k].split(" ")[0]} ${fmtUsd(d[k].cost, { cents: true })}`);
      const summary = `${d.day}: ${fmtUsd(d.cost || 0, { cents: true })} (${formatTokens(d.tokens || 0)} tok)${parts.length ? ` · ${parts.join(" · ")}` : ""}`;
      col.title = summary;
      col.addEventListener("pointerenter", () => setText(readout, summary));
      col.addEventListener("focus", () => setText(readout, summary));
      col.addEventListener("click", () => setText(readout, summary));
      barsEl.appendChild(col);
    }
    barsEl.addEventListener("pointerleave", () => setText(readout, defaultText));
    return card;
  }

  function renderAccountTile(acct, overrides, onChange) {
    const monthly = effectiveMonthlyUsd(acct, overrides);
    const apiVal = acct.totals?.cost || 0;
    const tok = (acct.totals?.input || 0) + (acct.totals?.output || 0) + (acct.totals?.cacheWrite || 0) + (acct.totals?.cacheRead || 0);
    const tile = h(`<div class="sp-acct">
      <div class="sp-acct-head">
        <span class="sp-acct-logo"></span>
        <div class="sp-acct-id">
          <div class="sp-acct-title"></div>
          <div class="sp-acct-email"></div>
        </div>
        <button type="button" class="sp-plan-btn mono" title="Click to adjust monthly subscription cost"></button>
      </div>
      <div class="sp-acct-metrics">
        <div><span class="sp-m-k">API equiv</span><b class="mono">${fmtUsd(apiVal, { cents: apiVal < 100 })}</b></div>
        <div><span class="sp-m-k">Tokens</span><b class="mono">${formatTokens(tok)}</b></div>
        <div><span class="sp-m-k">Sessions</span><b class="mono">${acct.sessions || 0}</b></div>
      </div>
      <div class="sp-acct-wins"></div>
    </div>`);

    tile.querySelector(".sp-acct-logo").innerHTML = harnessLogo(acct.provider);
    setText(tile.querySelector(".sp-acct-title"), HARNESS_LABEL[acct.provider] || acct.provider);
    setText(tile.querySelector(".sp-acct-email"), acct.email || acct.account);
    const planLabel = acct.plan ? `${acct.plan} · ${fmtUsd(monthly)}/mo` : `${fmtUsd(monthly)}/mo`;
    const planBtn = tile.querySelector(".sp-plan-btn");
    setText(planBtn, planLabel);
    planBtn.addEventListener("click", () => {
      const input = window.prompt(`Monthly subscription cost (USD) for ${HARNESS_LABEL[acct.provider] || acct.provider} (${acct.email || acct.account}):`, String(monthly));
      if (input === null) return;
      const trimmed = input.trim();
      setPriceOverride(`${acct.provider}:${acct.account}`, trimmed === "" ? null : Number(trimmed));
      onChange();
    });

    const winsEl = tile.querySelector(".sp-acct-wins");
    if (acct.blocked) {
      const b = h(`<div class="sp-acct-limit"></div>`);
      setText(b, acct.blocked);
      winsEl.appendChild(b);
    }
    for (const w of (acct.windows || []).slice(0, 3)) {
      const pct = Math.min(100, Math.max(0, Number(w.percent) || 0));
      const row = h(`<div class="sp-win">
        <div class="sp-win-top"><span></span><span class="mono"></span></div>
        <div class="sp-win-bar"><i style="width:${pct}%"></i></div>
      </div>`);
      row.classList.toggle("hot", pct >= 90);
      row.classList.toggle("warm", pct >= 70 && pct < 90);
      const reset = resetCountdown(w.resetsAt);
      setText(row.querySelector(".sp-win-top span:first-child"), w.label);
      setText(row.querySelector(".sp-win-top span:last-child"), [ `${pct}%`, reset ].filter(Boolean).join(" · "));
      winsEl.appendChild(row);
    }
    return tile;
  }

  function renderModelsCard(models, totalCost) {
    const card = h(`<div class="card sp-section">
      <div class="sp-sec-head">
        <div>
          <h3>Spend by Model</h3>
          <p>Token breakdown and approximate API cost per model</p>
        </div>
      </div>
      <div class="sp-models"></div>
    </div>`);
    const listEl = card.querySelector(".sp-models");
    if (!models.length) {
      listEl.appendChild(h(`<div class="sp-muted">No model token turns recorded in this window.</div>`));
      return card;
    }
    const topCost = Math.max(0.001, models[0]?.totals?.cost || 0.001);
    for (const m of models.slice(0, 14)) {
      const c = m.totals?.cost || 0;
      const share = totalCost > 0 ? Math.round((c / totalCost) * 100) : 0;
      const width = Math.max(2, Math.round((c / topCost) * 100));
      const row = h(`<div class="sp-mrow">
        <span class="sp-mlogo"></span>
        <div class="sp-mmain">
          <div class="sp-mtop">
            <span class="sp-mname mono"></span>
            <span class="sp-mcost mono"></span>
          </div>
          <div class="sp-mbar"><i style="width:${width}%;background:${HARNESS_COLOR[m.provider] || "var(--accent)"}"></i></div>
          <div class="sp-msub"></div>
        </div>
      </div>`);
      row.querySelector(".sp-mlogo").innerHTML = harnessLogo(m.provider);
      setText(row.querySelector(".sp-mname"), m.model);
      setText(row.querySelector(".sp-mcost"), `${fmtUsd(c, { cents: true })}${share > 0 ? ` (${share}%)` : ""}`);
      setText(
        row.querySelector(".sp-msub"),
        `${formatTokens(m.totals.input)} in · ${formatTokens(m.totals.cacheRead)} cache · ${formatTokens(m.totals.output)} out · ${m.totals.calls.toLocaleString()} turns`
      );
      listEl.appendChild(row);
    }
    return card;
  }

  paintTabs();
  void load(false);
  return {
    el: root,
    refresh: () => void load(true),
    destroy() { destroyed = true; },
  };
}
