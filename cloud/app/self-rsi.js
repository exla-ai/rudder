// Settings > Self-RSI. FleetHealthCard owns the single admin-only home request.
import { h, icon, setText } from "/app/render.js";

const num = (v) => Number.isFinite(v) ? v.toLocaleString(undefined, { maximumFractionDigits: 1 }) : "n/a";
const usd = (v) => Number.isFinite(v) ? v.toLocaleString(undefined, { style: "currency", currency: "USD", maximumFractionDigits: 4 }) : "n/a";
const elapsed = (ms) => !Number.isFinite(ms) ? "n/a" : ms < 1000 ? `${num(ms)} ms`
  : ms < 60_000 ? `${num(ms / 1000)} s` : ms < 3_600_000 ? `${num(ms / 60_000)} min` : `${num(ms / 3_600_000)} h`;
const stamp = (v) => new Date(v).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const label = (v) => v.replace(/[_.-]/g, " ").replace(/^./, (c) => c.toUpperCase());
const resolved = (o) => o.success + o.failure;
const success = (o) => resolved(o) ? `${num(o.success / resolved(o) * 100)}%` : "n/a";
const title = (c) => [label(c.kind), c.skill, c.workflow].filter(Boolean).join(" · ");

function node(tag, text, cls) {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  setText(el, text);
  return el;
}

function facts(entries) {
  const list = node("dl", "", "rsi-facts");
  for (const [key, value] of entries) list.append(node("dt", key), node("dd", value));
  return list;
}

function row(name, summary, status, ...body) {
  const el = h(`<details class="rsi-row">
    <summary><span><strong></strong><small></small></span><span class="rsi-status"></span></summary>
  </details>`);
  setText(el.querySelector("strong"), name);
  setText(el.querySelector("small"), summary);
  const badge = el.querySelector(".rsi-status");
  setText(badge, label(status));
  badge.dataset.status = status;
  el.append(...body);
  return el;
}

function trend(days) {
  const graph = h(`<div class="rsi-trend">
    <strong>Days with activity <small>UTC</small></strong>
    <div class="rsi-bars" role="group" aria-label="Runs by day"></div>
    <div class="rsi-range"><span></span><span></span></div>
    <div class="rsi-readout" role="status"></div>
  </div>`);
  const bars = graph.querySelector(".rsi-bars");
  const readout = graph.querySelector(".rsi-readout");
  const max = Math.max(...days.map((d) => d.runs));
  for (const d of days) {
    const col = h('<button type="button"></button>');
    const summary = `${d.day} · ${d.success} succeeded · ${d.failure} failed · ${d.unknown} unknown · ${usd(d.costPerSuccessUsd)} per success`;
    col.setAttribute("aria-label", summary);
    col.tabIndex = -1;
    for (const field of ["success", "failure", "unknown"]) {
      const part = node("i", "", "rsi-" + field);
      part.style.height = `${100 * d[field] / max}%`;
      col.append(part);
    }
    const select = () => {
      const previous = bars.querySelector(".selected");
      if (previous) { previous.classList.remove("selected"); previous.tabIndex = -1; }
      col.classList.add("selected");
      col.tabIndex = 0;
      setText(readout, summary);
    };
    for (const event of ["pointerenter", "focus", "click"]) col.addEventListener(event, select);
    bars.append(col);
    if (d === days.at(-1)) select();
  }
  bars.addEventListener("keydown", (event) => {
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      const next = event.key === "ArrowLeft" ? event.target.previousElementSibling : event.target.nextElementSibling;
      next?.focus();
    }
  });
  setText(graph.querySelector(".rsi-range span"), days[0].day);
  if (days.length > 1) setText(graph.querySelector(".rsi-range span:last-child"), days.at(-1).day);
  return graph;
}

function overview({ outcomes: o, coverage: c, trend: days }) {
  const body = node("div");
  const cards = node("div", "", "rsi-kpis");
  for (const [caption, value] of [
    ["Success rate", success(o)], ["Cost per success", usd(o.costPerSuccessUsd)],
    ["Median time", elapsed(o.medianDurationMs)], ["Median tokens", num(o.medianTokens)],
  ]) {
    const pair = node("div");
    pair.append(node("small", caption), node("b", value));
    cards.append(pair);
  }
  const counts = node("div", "", "rsi-key");
  for (const [key, text] of [["success", "succeeded"], ["failure", "failed"], ["unknown", "unknown"]]) {
    const item = node("span", `${num(o[key])} ${text}`);
    item.prepend(node("i", "", "rsi-" + key));
    counts.append(item);
  }
  body.append(cards, counts);
  if (days.some((d) => d.runs)) body.append(trend(days));
  else body.append(node("p", "Daily outcomes will appear after the first observed run."));
  const method = h('<details class="rsi-method"><summary>How we measure outcomes</summary></details>');
  method.append(
    node("p", "Success requires a merge or verified delivery. If delivery is required, a merge alone is insufficient. The rate excludes unknown outcomes. We track up to 500 runs. Cost per success divides all spend on resolved runs by successes and requires complete pricing. Medians use successful runs with measurements."),
    facts([
      ["Runs with known costs", `${num(o.measuredCosts)} of ${num(resolved(o))} resolved`],
      ["Time", "Creation to last activity"], ["Tokens", "Input and output"],
      ["Latest scan", stamp(c.at)], ["Traces", `${num(c.traces)} from ${num(c.agents)} agents`],
      ["Unavailable", num(c.unavailable)], ["Excluded", num(c.excluded)], ["Gaps in history", num(c.truncated)],
    ]),
  );
  body.append(method);
  return body;
}

function discoveries({ candidates }) {
  const body = node("div");
  if (!candidates.length) return node("p", "No recurring issues found in this window.");
  body.append(node("p", "Scores weigh recent runs, impact and effort. Confidence rises with the number of complete traces."));
  for (const c of candidates) {
    body.append(row(title(c), `${c.runs} runs · ${num(c.score)} points · ${c.confidence} confidence`, c.status,
      node("p", c.intervention),
      facts([["Priority tier", num(c.tier)], ["Occurrences", num(c.count)], ["Projects", num(c.projects)],
        ["Models", num(c.models)], ["Last seen", stamp(c.lastSeenAt)], ["Candidate", c.id]])));
  }
  return body;
}

function experiments({ experiments, candidates }, deployed = false) {
  const rows = deployed ? experiments.filter((e) => e.deployedAt && e.commit) : experiments;
  if (!rows.length) return node("p", deployed ? "No deployments recorded for these experiments." : "No experiments recorded yet.");
  const body = node("div");
  body.append(node("p", deployed ? "Deployed changes and their follow-up checks." : "Controlled comparisons use the same cases and graders for both versions."));
  for (const e of rows) {
    const candidate = candidates.find((c) => c.id === e.candidateId);
    const name = candidate ? title(candidate) : e.skill || label(e.action);
    const pass = e.metric === "passRate";
    const value = (v) => Number.isFinite(v) ? num(v) + (pass ? "%" : " B") : "n/a";
    const change = Number.isFinite(e.improvementPct)
      ? `${e.improvementPct > 0 ? "+" : ""}${num(e.improvementPct)}${pass ? " pp" : "%"}` : "n/a";
    const summary = deployed ? `${stamp(e.deployedAt)} · ${e.commit.slice(0, 8)}` : `${label(e.suite)} · ${stamp(e.at)}`;
    const entry = row(name, summary, e.status,
      node("p", label(e.reason)),
      facts([
        ["Action", label(e.action)], ["Suite", label(e.suite)],
        ...(e.metric ? [["Trials", num(e.trials)],
        ["Checks passed", `${num(e.passedBefore)} → ${num(e.passedAfter)} of ${num(e.total)}`],
        [pass ? "Pass rate" : "Context size", `${value(e.before)} → ${value(e.after)}`],
        [pass ? "Change" : "Reduction", change]] : []),
        ["Experiment", e.id],
        ...(deployed ? [["Commit", e.commit]] : []),
      ]));
    if (deployed) {
      if (e.observed) {
        entry.append(node("p", "Observed outcomes for similar runs before and after deployment. This comparison cannot prove the change caused the difference."),
          compareOutcomes("Before", e.observed.before, "After", e.observed.after));
      } else {
        entry.append(node("p", "Waiting for comparable runs after deployment."));
      }
    }
    body.append(entry);
  }
  return body;
}

function compareOutcomes(leftLabel, left, rightLabel, right) {
  const table = h(`<table><thead><tr><th scope="col">Observed</th><th scope="col"></th><th scope="col"></th></tr></thead><tbody></tbody></table>`);
  setText(table.tHead.rows[0].cells[1], leftLabel);
  setText(table.tHead.rows[0].cells[2], rightLabel);
  for (const [name, format] of [
    ["Runs", (o) => num(o.runs)], ["Resolved", (o) => num(resolved(o))], ["Success", success],
    ["Cost per success", (o) => usd(o.costPerSuccessUsd)], ["Median time", (o) => elapsed(o.medianDurationMs)],
    ["Median tokens", (o) => num(o.medianTokens)],
  ]) {
    const tr = table.tBodies[0].insertRow();
    const heading = node("th", name);
    heading.scope = "row";
    tr.append(heading, node("td", format(left)), node("td", format(right)));
  }
  return table;
}

function skills({ skills }) {
  if (!skills.length) return node("p", "No skills observed yet.");
  const body = node("div");
  const search = h('<input class="input" type="search" aria-label="Filter skills" placeholder="Filter skills by name">');
  const list = node("div", "", "rsi-list");
  const empty = node("p", "No skills match this search.");
  body.append(node("p", "Compare runs using this version with runs that skipped the skill on the same project, workflow, harness and model. Other factors can affect outcomes."), search, list, empty);
  for (const s of skills) {
    const el = row(s.name, `${num(s.invocations)} calls · ${num(s.errors)} tool errors · ${num(s.missed)} potential misses`, s.origin,
      node("p", s.recommendation), compareOutcomes("With skill", s.withSkill, "Without", s.withoutSkill),
      facts([["Description", `${num(s.descriptionBytes)} B`], ["Instructions", `${num(s.bodyBytes)} B`], ["Content hash", s.hash ?? "Multiple versions"]]));
    el.dataset.name = s.name.toLowerCase();
    list.append(el);
  }
  empty.hidden = true;
  search.addEventListener("input", () => {
    const term = search.value.trim().toLowerCase();
    for (const el of list.children) el.hidden = !el.dataset.name.includes(term);
    empty.hidden = !!list.querySelector(":scope > :not([hidden])");
  });
  return body;
}

function benchmarks({ benchmarks }) {
  if (!benchmarks.length) return node("p", "No benchmark results recorded yet.");
  const body = node("div");
  for (const b of benchmarks) {
    const entry = node("div", "", "rsi-suite");
    const text = node("div");
    text.append(node("strong", label(b.suite)), node("small", `${label(b.mode)} · ${stamp(b.at)}`));
    entry.append(text, node("strong", b.total > 0 ? `${num(b.passed)} / ${num(b.total)} passed · ${label(b.coverage)}` : label(b.coverage)));
    if (b.total > 0 && Number.isFinite(b.passed)) {
      const meter = node("progress");
      meter.max = b.total;
      meter.value = b.passed;
      meter.setAttribute("aria-label", b.suite);
      entry.append(meter);
    }
    if (Number.isFinite(b.previousPassed)) {
      entry.append(node("small", `Previous version passed ${num(b.previousPassed)} of ${num(b.total)} · ${num(b.improved)} improved · ${num(b.regressed)} regressed`, b.regressed ? "rsi-regressed" : ""));
    }
    body.append(entry);
  }
  return body;
}

function autonomy({ autonomy: a, at }) {
  const body = node("div");
  const flag = (v) => v == null ? "Unknown" : v ? "Enabled" : "Disabled";
  body.append(node("p", "Only one fixer can run at a time. The daily investigation limit excludes emergencies and new GitHub issue alerts."),
    facts([["Automatic fixes", flag(a.autoFix)], ["Release approval", flag(a.releaseApproved)],
      ["Discretionary investigations today", `${num(a.dispatchesToday)} of ${num(a.dailyDispatchLimit)}`],
      ["Replays today", `${num(a.replaysToday)} of ${num(a.dailyReplayLimit)}`],
      ["Cooldown", a.cooldownUntil > at ? `Until ${stamp(a.cooldownUntil)}` : "Inactive"],
      ["Promotion", a.suspended ? "Suspended" : "Open for evaluation"]]));
  return body;
}

const views = { Overview: overview, Discoveries: discoveries, Experiments: experiments, Skills: skills,
  Benchmarks: benchmarks, Improvements: (data) => experiments(data, true), Autonomy: autonomy };

let panelId = 0;

export function SelfRsiCard(load) {
  const el = h(`<div class="card rsi">
    <div class="rsi-head">
      <strong></strong><small></small>
      <button type="button" class="icon-btn" aria-label="Refresh Self-RSI" title="Refresh Self-RSI">${icon("refresh")}</button>
    </div>
    <div class="rsi-controls" hidden>
      <div role="tablist" aria-label="Self-RSI"></div>
      <select aria-label="Self-RSI view"></select>
    </div>
    <div class="rsi-body" role="tabpanel" tabindex="0" aria-label="Self-RSI metrics"></div>
    <p class="rsi-message" role="status">Reading outcomes</p>
  </div>`);
  const refresh = el.querySelector("button");
  const controls = el.querySelector(".rsi-controls");
  const tabs = el.querySelector('[role="tablist"]');
  const select = el.querySelector("select");
  const body = el.querySelector(".rsi-body");
  body.id = "rsi-view-" + ++panelId;
  const message = el.querySelector(".rsi-message");
  const names = Object.keys(views);
  let active = "Overview";
  let report;

  function show(name) {
    active = name;
    for (const button of tabs.children) {
      const selected = button.textContent === name;
      button.setAttribute("aria-selected", String(selected));
      button.tabIndex = selected ? 0 : -1;
    }
    select.value = name;
    body.setAttribute("aria-label", name);
    body.replaceChildren(views[name](report));
    body.scrollTop = 0;
  }

  for (const name of names) {
    const button = h('<button type="button" role="tab"></button>');
    setText(button, name);
    button.setAttribute("aria-controls", body.id);
    button.addEventListener("click", () => show(name));
    tabs.append(button);
    select.append(node("option", name));
  }
  tabs.addEventListener("keydown", (e) => {
    const idx = names.indexOf(active);
    const next = { ArrowLeft: idx - 1, ArrowRight: idx + 1, Home: 0, End: names.length - 1 }[e.key];
    if (next == null) return;
    e.preventDefault();
    const button = tabs.children[(next + names.length) % names.length];
    button.click();
    button.focus();
  });
  select.addEventListener("change", () => show(select.value));
  refresh.addEventListener("click", load);

  function paint(data, error) {
    report = data;
    const ready = !!data?.outcomes;
    controls.hidden = body.hidden = !ready;
    message.hidden = ready;
    setText(el.querySelector("strong"), ready ? `${num(data.outcomes.runs)} runs · ${data.windowDays}d` : "Task outcomes");
    setText(el.querySelector("small"), ready ? stamp(data.at) : "");
    if (!ready) {
      body.replaceChildren();
      setText(message, error || "No Self-RSI report from this home.");
      return;
    }
    show(active);
  }
  return { el, paint, refresh };
}
