// What Your Wrapped says: the slides, from the year's profile
// (cloud/worker/wrapped.mjs). No DOM here, so it runs under node:test too.
//
// Rudder's own user base is small, so comparisons come from published
// research instead of other people's chats. Every benchmark below was read
// at its source (2026-12-14) and shows its source line on screen. A benchmark
// only appears when the viewer's own number makes the comparison true as
// stated: nothing is claimed that the data does not support.

export const SOURCES = {
  claudeCost: "Anthropic, Claude Code docs: Manage costs",
  agentsPulse: "Stack Overflow pulse survey, April 2026, about 1,100 developers",
  concurrency: "Jellyfish, Measuring AI Agent Concurrency, March 2026, Claude Code users over 30 days",
  officeHours: "Claes et al., ICSE 2018, commit times in 86 projects",
  actions: "Anthropic research, June 2026",
  octoverse: "GitHub Octoverse, October 2026",
  soSurvey: "Stack Overflow Developer Survey 2026, 10,926 daily AI users",
  metr: "METR, November 2026",
};

export const HARNESS = {
  claude: { label: "Claude Code", color: "#e07a55", instrument: "the lead" },
  codex: { label: "Codex", color: "#14b886", instrument: "the arpeggio" },
  antigravity: { label: "Antigravity", color: "#5b8def", instrument: "the bells" },
  opencode: { label: "OpenCode", color: "#9b7bff", instrument: "the pluck" },
};
const HARNESS_ORDER = ["claude", "codex", "antigravity", "opencode"];

/* Words for numbers ---------------------------------------------------- */

export const int = (n) => Math.round(Number(n) || 0).toLocaleString("en-US");

export function compact(n) {
  const v = Number(n) || 0;
  if (v >= 1e9) return `${(v / 1e9).toFixed(v >= 1e10 ? 0 : 1)}B`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(v >= 1e7 ? 0 : 1)}M`;
  if (v >= 1e4) return `${Math.round(v / 1e3)}K`;
  return int(v);
}

export function usd(n) {
  const v = Number(n) || 0;
  return v.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: v < 100 ? 2 : 0, minimumFractionDigits: v < 100 ? 2 : 0 });
}

export function hourWords(h) {
  const n = ((h % 24) + 24) % 24;
  if (n === 0) return "midnight";
  if (n === 12) return "noon";
  return `${n % 12} ${n < 12 ? "AM" : "PM"}`;
}

/** "2026-12-11" as "Dec 11", read as the calendar day it already is. */
export function dayWords(day, { weekday = false } = {}) {
  if (!day) return "";
  const d = new Date(`${day}T12:00:00Z`);
  return d.toLocaleDateString("en-US", { timeZone: "UTC", month: "short", day: "numeric", ...(weekday ? { weekday: "long" } : {}) });
}

export function durationWords(minutes) {
  const m = Math.round(Number(minutes) || 0);
  if (m < 60) return `${m} minute${m === 1 ? "" : "s"}`;
  const h = Math.floor(m / 60);
  const rest = m % 60;
  if (h < 48) return rest >= 10 ? `${h} hours ${rest} minutes` : `${h} hour${h === 1 ? "" : "s"}`;
  return `${Math.round(h / 24 * 10) / 10} days`;
}

/** "31 h", "12.6 days": a duration that fits beside a bar. */
export function shortDuration(minutes) {
  const m = Math.round(Number(minutes) || 0);
  if (m < 60) return `${m} min`;
  if (m < 48 * 60) return `${Math.round(m / 60)} h`;
  return `${Math.round(m / 144) / 10} days`;
}

const pct = (part, whole) => (whole > 0 ? Math.round((part / whole) * 100) : 0);
const plural = (n, one, many = `${one}s`) => `${int(n)} ${n === 1 ? one : many}`;

/** "gpt-6.1-sol" as "GPT-6.1 Sol" when the home gave no name. */
export function modelWords(m) {
  if (m.modelName) return m.modelName;
  return String(m.model || "")
    .replace(/^claude-/, "Claude ")
    .replace(/^gpt-/i, "GPT-")
    .replace(/^gemini-/, "Gemini ")
    .replace(/-(\d+)-(\d+)\b/, " $1.$2")
    .replace(/-(xhigh|high|medium|low)$/, "")
    .replace(/-/g, " ")
    .replace(/\b([a-z])/g, (c) => c.toUpperCase())
    .replace(/^Gpt /, "GPT-");
}

/* The parts of a year -------------------------------------------------- */

function span(hours, from, to) {
  let n = 0;
  for (let i = from; i !== to; i = (i + 1) % 24) n += hours[i];
  const total = hours.reduce((a, b) => a + b, 0);
  return total > 0 ? n / total : 0;
}

/** Harness shares of the year's model calls, biggest first. */
export function lineup(p) {
  const total = HARNESS_ORDER.reduce((n, k) => n + (p.harness[k]?.calls || 0), 0);
  return HARNESS_ORDER
    .map((k) => ({ id: k, ...HARNESS[k], calls: p.harness[k]?.calls || 0, sessions: p.harness[k]?.sessions || 0, share: total ? (p.harness[k]?.calls || 0) / total : 0 }))
    .filter((x) => x.calls > 0)
    .sort((a, b) => b.calls - a.calls);
}

const ARCHETYPE_WHY = {
  time: {
    Midnight: (p) => `${Math.round(span(p.hours, 22, 5) * 100)}% of your work happened between 10 PM and 5 AM.`,
    Sunrise: (p) => `${Math.round(span(p.hours, 5, 11) * 100)}% of your work happened between 5 and 11 AM.`,
    "Around-the-Clock": () => "No part of your day was much busier than the rest.",
    Weekend: (p) => `${Math.round(p.weekendShare * 100)}% of your work landed on weekends.`,
    Daylight: (p) => `${Math.round(span(p.hours, 11, 17) * 100)}% of your work happened between 11 AM and 5 PM.`,
    Twilight: (p) => `${Math.round(span(p.hours, 17, 22) * 100)}% of your work happened between 5 and 10 PM.`,
  },
  style: {
    Conductor: (p) => `You kept ${p.avgParallel} agents working at once on average, and ${p.peakParallel.count} at your peak.`,
    Polyglot: (p) => {
      const l = lineup(p);
      return `No one agent did it all: ${l[1]?.label} took ${pct(l[1]?.share * 1000, 1000)}% of the work.`;
    },
    Architect: (p) => `Your prompts ran long: ${int(p.totals.words / Math.max(1, p.totals.prompts))} words on average.`,
    Marathoner: (p) => `Your longest session kept going for ${durationWords(p.longestSession.minutes)}, never idle for more than ten minutes.`,
    Sprinter: (p) => `Short and fast: ${int(p.totals.words / Math.max(1, p.totals.prompts))} words a prompt, ${int(p.totals.prompts)} times.`,
    Builder: (p) => `Steady work across ${plural(p.totals.activeDays, "day")}.`,
  },
};

const ARCHETYPE_LINE = {
  Conductor: "You don't write code with an agent. You run an orchestra of them.",
  Polyglot: "You pick the agent for the job, and you switch without ceremony.",
  Architect: "You write the spec first. Your agents get a plan, not a hunch.",
  Marathoner: "When something matters, you stay with it until it's done.",
  Sprinter: "Tight loops, quick calls, and you keep moving.",
  Builder: "You show up, you ship, and you do it again.",
};

/**
 * Your Rudder twin. Rudder is small, so the twin is not another user: it is
 * the published group of developers you match, picked as the smallest one,
 * with every other group you share listed under it.
 */
export function twin(p) {
  const traits = [];
  const peak = p.peakParallel?.count || 0;
  if (peak >= 3 && p.avgParallel >= 1.5) {
    traits.push({ share: 16, who: "the 16% who run several agents that work together", of: "of developers run several agents that work together", source: SOURCES.agentsPulse });
  } else if (peak >= 2) {
    traits.push({ share: 17, who: "the 17% who run several agents, each with its own job", of: "of developers run several agents, each with its own job", source: SOURCES.agentsPulse });
  } else {
    traits.push({ share: 69, who: "the 69% who run a single agent", of: "of developers run a single agent", source: SOURCES.agentsPulse });
  }
  const office = span(p.hours, 10, 18);
  if (office < 0.5) {
    traits.push({ share: 33, who: "the third of engineers who don't keep office hours", of: "of engineers don't keep office hours", source: SOURCES.officeHours });
  } else {
    traits.push({ share: 67, who: "the two thirds of engineers who mostly work 10 to 6", of: "of engineers mostly work 10 to 6", source: SOURCES.officeHours });
  }
  const perDay = p.totals.activeDays ? p.totals.presentHours / p.totals.activeDays : 0;
  if (perDay >= 4) {
    traits.push({ share: 31, who: "the 31% of daily AI users who spend four or more hours a day with it", of: "of daily AI users spend four or more hours a day with it", source: SOURCES.soSurvey });
  }
  traits.sort((a, b) => a.share - b.share);
  return { headline: `The ${traits[0].share}%`, lead: traits[0], also: traits.slice(1) };
}

/* How you compare ------------------------------------------------------ */

// Anthropic publishes two points of Claude Code's daily spend: about $13 per
// developer per active day on average, and 90% under $30. No log-normal hits
// both exactly; the one through the 90% line whose mean comes closest
// (sigma = z90, mean $13.20) estimates where a daily spend falls. Only the
// spend row is an estimate, and it says so on screen.
const Z90 = 1.2816;
const SPEND_SIGMA = Z90;
const SPEND_MU = Math.log(30) - Z90 * Z90;

/** The standard normal CDF (Abramowitz and Stegun 7.1.26, error under 1e-7). */
function normalCdf(z) {
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const erf = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return z >= 0 ? (1 + erf) / 2 : (1 - erf) / 2;
}

/** The estimated share of Claude Code developers who spend less a day. */
export function spendBelow(perDay) {
  return perDay > 0 ? normalCdf((Math.log(perDay) - SPEND_MU) / SPEND_SIGMA) : 0;
}

// Published splits, each summing to 100: [label, share of people].
const PEAK_SPLIT = [["1 or 2", 84], ["3", 11.4], ["4 or more", 4.7]];
const HOURS_SPLIT = [["under 1 h", 19.7], ["1 to 2 h", 25.3], ["2 to 4 h", 24.1], ["4 h or more", 30.9]];

/** The share of people at or above the bucket you are in, rounded. */
const topOf = (split, i) => Math.round(split.slice(i).reduce((n, [, s]) => n + s, 0));
const segments = (split, i) => split.map(([label, share], k) => ({ label, share: share / 100, you: k === i }));
const times = (you, avg) => `${(you / avg).toFixed(1)}× the average`;

/**
 * Where the year sits in published research: one row per measure the
 * profile has, each with its split of people, the bucket you are in and, when
 * the source gives one, the average. `top` is the share of people at or above
 * you, set only when you are in the top half.
 */
export function standing(p) {
  const t = p.totals;
  const rows = [];
  const peak = p.peakParallel?.count || 0;
  if (peak >= 1) {
    const i = peak >= 4 ? 2 : peak === 3 ? 1 : 0;
    const top = i > 0 ? topOf(PEAK_SPLIT, i) : null;
    rows.push({
      id: "peak",
      label: "Agents at once",
      short: "agents at once",
      you: `${int(peak)} at your peak`,
      top,
      hero: "of Claude Code users run this many agents at once.",
      segments: segments(PEAK_SPLIT, i),
      note: i === 2 ? "Only 4.7% of Claude Code users had four or more agents running at once in a month."
        : i === 1 ? "Only 16% of Claude Code users had three or more running at once in a month."
          : "Most Claude Code users, 84%, peak at one or two agents at once.",
      source: SOURCES.concurrency,
    });
  }
  const hours = t.activeDays ? t.presentHours / t.activeDays : 0;
  if (hours > 0) {
    const i = hours >= 4 ? 3 : hours >= 2 ? 2 : hours >= 1 ? 1 : 0;
    const top = i === 3 ? topOf(HOURS_SPLIT, i) : null;
    rows.push({
      id: "hours",
      label: "Hours a day with agents",
      short: "hours a day",
      you: `${hours.toFixed(1)} h a day`,
      top,
      hero: "of daily AI users spend this long a day with it.",
      segments: segments(HOURS_SPLIT, i),
      note: i === 3 ? "31% of daily AI users spend four or more hours a day with it." : "55% of daily AI users spend two hours or more a day with it.",
      source: SOURCES.soSurvey,
    });
  }
  const spend = t.activeDays && t.cost > 0 ? t.cost / t.activeDays : 0;
  if (spend > 0) {
    const below = spendBelow(spend);
    const top = below >= 0.5 ? Math.max(1, Math.round((1 - below) * 100)) : null;
    rows.push({
      id: "spend",
      label: "Spend a day at API prices",
      short: "daily spend",
      you: spend >= 14.3 ? `${usd(spend)} · ${times(spend, 13)}` : `${usd(spend)} a day`,
      top,
      estimate: true,
      hero: "of Claude Code developers spend this much a day, by our estimate.",
      segments: segments([["under $30", 90], ["$30 or more", 10]], spend >= 30 ? 1 : 0),
      marker: below,
      note: "Anthropic: $13 a day on average, and 90% under $30. Your spot between them is our estimate from those two figures.",
      source: SOURCES.claudeCost,
    });
  }
  const perPrompt = t.prompts ? t.toolCalls / t.prompts : 0;
  if (perPrompt > 0) {
    const scale = Math.max(perPrompt, 12) * 1.15;
    rows.push({
      id: "tools",
      label: "Tool calls a prompt",
      you: perPrompt >= 11 ? `${perPrompt.toFixed(1)} · ${times(perPrompt, 10)}` : perPrompt.toFixed(1),
      top: null,
      fill: perPrompt / scale,
      ticks: [{ at: 10 / scale, label: "average 10" }, { at: 12 / scale, label: "experts 12" }],
      note: "Anthropic measured about 10 tool calls per prompt on average, and 12 for experts.",
      source: SOURCES.actions,
    });
  }
  const ranked = rows.filter((r) => r.top != null).sort((a, b) => a.top - b.top);
  return { rows, best: ranked[0] || null, ranked };
}

/** "Top 5%" and its measure, for the slides and the summary card. */
export const topWords = (row) => `Top ${row.top}%${row.estimate ? " (est.)" : ""}`;

/* The slides ----------------------------------------------------------- */

/**
 * @param {object} p the profile
 * @param {{ joinedAt?: string|number|null }} opts
 * @returns {{ slides: object[], card: object, music: object }}
 */
export function buildStory(p, { joinedAt = null } = {}) {
  const t = p.totals;
  const band = lineup(p);
  const st = standing(p);
  const row = (id) => st.rows.find((r) => r.id === id);
  const chip = (id) => (row(id)?.top != null ? [topWords(row(id))] : []);
  const slides = [];
  const add = (s) => slides.push({ energy: 1, bars: 4, ...s });
  const yearStartsLate = p.firstDay && p.firstDay > `${p.year}-01-31`;
  const joined = joinedAt ? new Date(Number.isFinite(Number(joinedAt)) ? Number(joinedAt) : joinedAt) : null;

  add({
    id: "intro",
    theme: "dusk",
    kicker: "Rudder Wrapped",
    title: String(p.year),
    lines: ["Your year with your agents."],
    sub: yearStartsLate ? `Counted from ${dayWords(p.firstDay)}, the oldest log on your cloud machine.` : joined ? `With Rudder since ${joined.toLocaleDateString("en-US", { month: "long", year: "numeric" })}.` : "",
  });

  if (p.firstPrompt) {
    const f = p.firstPrompt;
    add({
      id: "first",
      theme: "ink",
      kicker: "Where it started",
      quote: f.text,
      lines: [[dayWords(f.day, { weekday: true }), HARNESS[f.harness]?.label, f.project].filter(Boolean).join(" · ")],
      sub: "Your first prompt of the year.",
    });
  }

  add({
    id: "days",
    theme: "forest",
    kicker: "Showing up",
    value: t.activeDays,
    unit: t.activeDays === 1 ? "day with your agents" : "days with your agents",
    lines: [p.streak > 1 ? `Your longest streak: ${p.streak} days in a row.` : ""],
    viz: { type: "calendar", year: p.year, days: p.days.map((d) => [d.day, d.prompts + d.calls / 20]) },
  });

  const avgWords = t.prompts ? t.words / t.prompts : 0;
  const top = p.words?.[0];
  add({
    id: "words",
    theme: "ember",
    energy: 2,
    kicker: "In your words",
    value: t.prompts,
    unit: "prompts",
    lines: [
      `${int(t.words)} words typed, about ${int(t.words / 250)} pages.`,
      [t.questions ? plural(t.questions, "question") : "", t.please ? `${int(t.please)} pleases` : "", t.thanks ? `${int(t.thanks)} thank-yous` : ""].filter(Boolean).join(" · "),
    ],
    viz: top ? { type: "words", label: "Your word of the year", words: p.words.slice(0, 5) } : null,
    sub: avgWords ? `${Math.round(avgWords)} words a prompt on average.` : "",
  });

  if (band.length) {
    const m = p.models?.[0];
    add({
      id: "lineup",
      theme: "studio",
      energy: 2,
      bars: 6,
      kicker: "The band",
      title: band.length === 1 ? `${band[0].label}, all year` : `${band.length} agents, one crew`,
      viz: { type: "tracks", tracks: band.map((b) => ({ id: b.id, label: b.label, color: b.color, share: b.share, sessions: b.sessions, instrument: b.instrument })) },
      lines: [m ? `Your #1 model: ${modelWords(m)}, ${int(m.calls)} calls.` : ""],
      sub: "Each agent you used plays its own part in this song.",
    });
  }

  const peak = p.peakParallel?.count || 0;
  if (peak >= 1) {
    add({
      id: "peak",
      theme: "electric",
      energy: 2,
      bars: 6,
      kicker: "At your peak",
      guess: { question: "How many agents did you have working at once, at your busiest?", options: guessOptions(peak), answer: peak },
      value: peak,
      unit: peak === 1 ? "agent at once" : "agents at once",
      lines: [
        `${dayWords(p.peakParallel.day, { weekday: true })}, around ${hourWords(p.peakParallel.hour)}.`,
        p.avgParallel >= 1.2 ? `Whenever you worked, ${p.avgParallel.toFixed(1)} agents were busy on average.` : "",
      ],
      chips: chip("peak"),
      viz: { type: "lanes", count: Math.min(peak, 64) },
      source: peak >= 3 ? { text: row("peak").note, from: SOURCES.concurrency }
        : peak >= 2 ? { text: "Most developers, 69%, run a single agent.", from: SOURCES.agentsPulse } : null,
    });
  }

  if (t.agentHours > 0) {
    const ratio = t.presentHours ? t.agentHours / t.presentHours : 0;
    const perDay = t.activeDays ? t.presentHours / t.activeDays : 0;
    add({
      id: "hours",
      theme: "violet",
      energy: 2,
      kicker: "The multiplier",
      value: t.agentHours,
      unit: "agent-hours",
      lines: [
        `You were there for ${plural(t.presentHours, "hour")} of it.`,
        ratio >= 1.2 ? `Every hour you worked, your agents put in ${ratio.toFixed(1)}.` : "",
      ],
      chips: chip("hours"),
      source: perDay >= 4 ? { text: `You averaged ${perDay.toFixed(1)} hours a day. 31% of daily AI users spend four or more.`, from: SOURCES.soSurvey } : null,
    });
  }

  const office = span(p.hours, 10, 18);
  add({
    id: "clock",
    theme: office < 0.5 ? "midnight" : "sunrise",
    energy: 2,
    kicker: "Your hours",
    title: hourWords(p.peakHour),
    caption: "was your busiest hour.",
    viz: { type: "clock", hours: p.hours, peak: p.peakHour },
    lines: [`${100 - Math.round(office * 100)}% of your work happened outside 10 AM to 6 PM.`],
    source: office < 0.5 ? { text: "Two thirds of engineers mostly work 10 to 6.", from: SOURCES.officeHours } : null,
  });

  const records = [];
  if (p.longestSession?.minutes >= 30) {
    records.push({ label: "Longest session", value: durationWords(p.longestSession.minutes), detail: [p.longestSession.project, HARNESS[p.longestSession.harness]?.label, dayWords(p.longestSession.day)].filter(Boolean).join(" · ") });
  }
  if (p.biggestDay) {
    records.push({ label: "Biggest day", value: dayWords(p.biggestDay.day, { weekday: true }), detail: `${plural(p.biggestDay.prompts, "prompt")} · ${plural(p.biggestDay.sessions, "chat")} · ${compact(p.biggestDay.tokens)} tokens` });
  }
  if (records.length) {
    add({ id: "records", theme: "gold", energy: 3, kicker: "Records", viz: { type: "records", records } });
  }

  if (t.toolCalls > 0) {
    const perPrompt = t.prompts ? t.toolCalls / t.prompts : 0;
    const tools = t.tools || {};
    add({
      id: "work",
      theme: "steel",
      energy: 2,
      kicker: "What your agents did",
      value: t.toolCalls,
      unit: "tool calls",
      viz: {
        type: "tally",
        rows: [
          ["Shell commands", tools.shell || 0],
          ["File edits", tools.edit || 0],
          ["Files read and searched", tools.read || 0],
          ["Agents they started", tools.agent || 0],
          ["Web searches and fetches", tools.web || 0],
        ].filter(([, n]) => n > 0),
      },
      chips: perPrompt >= 11 ? [times(perPrompt, 10)] : [],
      lines: [t.linesWritten ? `${int(t.linesWritten)} lines written into files.` : ""],
      source: perPrompt >= 12
        ? { text: `${Math.round(perPrompt)} tool calls per prompt. Anthropic measured about 10 on average, and 12 for experts.`, from: SOURCES.actions }
        : perPrompt > 0 ? { text: `${perPrompt.toFixed(1)} tool calls per prompt. Anthropic measured about 10 on average.`, from: SOURCES.actions } : null,
    });
  }

  if (p.git?.commits > 0) {
    const share = pct(p.git.coAuthored, p.git.commits);
    add({
      id: "shipped",
      theme: "forest",
      energy: 2,
      kicker: "Shipped",
      value: p.git.commits,
      unit: p.git.commits === 1 ? "commit" : "commits",
      lines: [`Across ${plural(p.git.repos, "repo")}.`, share ? `${share}% of them name an AI co-author.` : ""],
      source: share >= 40 ? { text: "More than 40% of pull requests on GitHub now start from an agent's first draft.", from: SOURCES.octoverse } : null,
    });
  }

  if (p.projects?.length) {
    add({
      id: "projects",
      theme: "ink",
      energy: 2,
      kicker: "Where the time went",
      title: p.projects[0].name,
      caption: `${durationWords(p.projects[0].minutes)} of agent time.`,
      viz: { type: "bars", rows: p.projects.slice(0, 5).map((x) => ({ label: x.name, value: x.minutes, text: shortDuration(x.minutes) })) },
      lines: [p.projectCount > 5 ? `${p.projectCount} projects in all.` : ""],
    });
  }

  if (t.cost > 0) {
    const perDay = t.activeDays ? t.cost / t.activeDays : 0;
    const monthly = p.plans?.monthlyUsd || 0;
    const months = p.firstDay && p.lastDay ? Math.max(1, (Date.parse(p.lastDay) - Date.parse(p.firstDay)) / (30.44 * 86_400_000)) : 1;
    const paid = monthly * months;
    const lines = [`${compact(t.tokens.total)} tokens. ${usd(perDay)} per active day.`];
    if (paid > 0) lines.push(`Your plans cost about ${usd(monthly)} a month, so roughly ${usd(paid)} over these months: ${(t.cost / paid).toFixed(1)} times what you paid.`);
    add({
      id: "spend",
      theme: "gold",
      energy: 3,
      kicker: paid > 0 ? "The bill you didn't get" : "At API prices",
      value: t.cost,
      money: true,
      unit: "of tokens at API list prices",
      chips: [...chip("spend"), ...(perDay >= 14.3 ? [times(perDay, 13)] : [])],
      lines,
      source: perDay > 30
        ? { text: "Anthropic says Claude Code averages about $13 per developer per active day, and 90% of users stay under $30.", from: SOURCES.claudeCost }
        : { text: "Anthropic says Claude Code averages about $13 per developer per active day.", from: SOURCES.claudeCost },
    });
  }

  if (st.rows.length) {
    add({
      id: "standing",
      theme: "aurora",
      energy: 3,
      bars: 8,
      kicker: "How you compare",
      title: st.best ? topWords(st.best) : "Next to everyone",
      caption: st.best ? st.best.hero : "Your year next to published research on developers.",
      viz: { type: "standing", rows: st.rows },
      sub: "Compared with published research on developers, never with anyone's chats.",
    });
  }

  const a = p.archetype;
  add({
    id: "archetype",
    theme: "dusk",
    energy: 3,
    bars: 6,
    kicker: "This year, you were",
    title: a.name,
    lines: [ARCHETYPE_LINE[a.style] || ""],
    why: [ARCHETYPE_WHY.time[a.time]?.(p), ARCHETYPE_WHY.style[a.style]?.(p)].filter(Boolean),
  });

  const tw = twin(p);
  add({
    id: "twin",
    theme: "electric",
    energy: 2,
    bars: 6,
    kicker: "Your Rudder twin",
    title: tw.headline,
    caption: `You work like ${tw.lead.who}.`,
    viz: { type: "twin", groups: [tw.lead, ...tw.also] },
    sub: "Rudder is still small, so your twin comes from published research on how developers work, not from anyone's chats.",
  });

  const card = {
    year: p.year,
    archetype: a.name,
    twin: tw.lead.who,
    ranks: st.ranked.slice(0, 2).map((r) => ({ top: topWords(r), what: r.short })),
    stats: [
      ["Days", int(t.activeDays)],
      ["Prompts", int(t.prompts)],
      ["Most at once", int(peak)],
      ["Agent-hours", int(t.agentHours)],
      ["Tool calls", compact(t.toolCalls)],
      ["At API prices", usd(t.cost)],
    ],
    lineup: band.map((b) => ({ label: b.label, color: b.color, share: b.share })),
    word: top?.word || "",
  };
  add({ id: "summary", theme: "studio", energy: 3, bars: 8, kicker: "Your year, mixed down", title: "That's a wrap.", card });

  const sections = songForm(slides);
  return {
    slides: slides.map((s, i) => ({ ...s, section: sections[i], lines: (s.lines || []).filter(Boolean) })),
    card,
    music: {
      hours: p.hours,
      harnessShare: Object.fromEntries(band.map((b) => [b.id, b.share])),
      intensity: p.fingerprint?.[10] ?? 0.5,
      night: a.time === "Midnight" || a.time === "Twilight",
    },
  };
}

// The part of the song (wrapped-music.js SECTIONS) under each slide: a quiet
// intro, verses while the year is set out, a build into each big reveal, a
// groove through the work, a breakdown before the last chorus.
const SECTION_OF = {
  intro: "intro",
  first: "verse",
  days: "verse",
  words: "verse2",
  lineup: "verse2",
  peak: "verse2",
  hours: "verse2",
  clock: "lift",
  records: "drop",
  work: "groove",
  shipped: "groove",
  projects: "groove",
  spend: "lift",
  standing: "drop",
  archetype: "drop",
  twin: "break",
  summary: "finale",
};

/** Each slide's section. A build only plays when a chorus follows it; otherwise the part before it carries on. */
export function songForm(slides) {
  const sections = slides.map((s) => {
    if (!SECTION_OF[s.id]) throw new Error(`No Wrapped music section for slide ${s.id}`);
    return SECTION_OF[s.id];
  });
  for (let i = 1; i < sections.length; i += 1) {
    if (sections[i] === "lift" && sections[i + 1] !== "drop" && sections[i + 1] !== "finale") sections[i] = sections[i - 1];
  }
  return sections;
}

/** Three choices for the peak guess, the answer among them, in order. */
export function guessOptions(peak) {
  if (peak <= 2) return [1, 2, 3];
  const low = Math.max(1, Math.round(peak * 0.35));
  const high = Math.round(peak * 2.2) + 1;
  return [...new Set([low, peak, high])].sort((x, y) => x - y);
}
