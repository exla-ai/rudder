import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import "./board-source.mjs";

const { startBoardDaemon } = await import("../src/board/daemon.ts");
const { requestBoardBootstrap } = await import("../src/board/host-access.ts");
const {
  antigravityUserAgent,
  claudeKeychainService,
  classifyCommand,
  localDay,
  parseClaudeLog,
  parseAntigravityQuota,
  parseAntigravityResets,
  parseAntigravityToken,
  parseClaudeQuota,
  parseClaudeResets,
  parseCodexLog,
  parseCodexQuota,
  parseCodexResets,
  parsePsOutput,
  parseVmStat,
  priceFor,
  projectFor,
  rangeSince,
  scanTokenUsage,
} = await import("../src/usage.ts");

async function tmpdir(t, name) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), `rudder-usage-${name}-`));
  t.after(() => fsp.rm(root, { recursive: true, force: true }).catch(() => {}));
  return root;
}

function iso(daysAgo, hour = 12) {
  const d = new Date();
  d.setDate(d.getDate() - daysAgo);
  d.setHours(hour, 0, 0, 0);
  return d.toISOString();
}

function claudeLine({ ts, id, requestId, model, cwd, session, input, output, cw, cr }) {
  return JSON.stringify({
    type: "assistant",
    timestamp: ts,
    cwd,
    requestId,
    sessionId: session,
    message: {
      id,
      model,
      usage: {
        input_tokens: input,
        output_tokens: output,
        cache_creation_input_tokens: cw,
        cache_read_input_tokens: cr,
      },
    },
  });
}

test("pricing covers every family the CLIs launch and refuses to price the unknown", () => {
  assert.deepEqual(priceFor("claude-fable-5-2"), { input: 8, output: 40, cacheWrite: 10, cacheRead: 0.2 });
  assert.equal(priceFor("claude-fable-5-1").input, 10);
  assert.equal(priceFor("claude-opus-5-5").output, 20);
  assert.equal(priceFor("claude-opus-4-1-20250805").input, 15);
  assert.equal(priceFor("claude-sonnet-5").input, 2);
  assert.equal(priceFor("claude-haiku-4-5-20251001").output, 5);
  assert.equal(priceFor("gpt-5.6-sol").input, 10);
  assert.equal(priceFor("gpt-6-astra").output, 30);
  assert.equal(priceFor("mystery-model"), null, "unknown models cost nothing rather than a made-up rate");
});

test("a streamed Claude message that appears several times is counted once, with its final usage", async (t) => {
  const dir = await tmpdir(t, "claude-dedupe");
  const file = path.join(dir, "session.jsonl");
  const ts = iso(1);
  const base = { ts, id: "msg_1", requestId: "req_1", model: "claude-sonnet-5", cwd: "/repo", session: "s1" };
  await fsp.writeFile(
    file,
    [
      claudeLine({ ...base, input: 10, output: 5, cw: 0, cr: 0 }),
      claudeLine({ ...base, input: 10, output: 40, cw: 100, cr: 200 }),
      claudeLine({ ...base, id: "msg_2", requestId: "req_2", input: 1, output: 1, cw: 0, cr: 0 }),
      JSON.stringify({ type: "user", timestamp: ts, message: { role: "user" } }),
      "not json at all",
    ].join("\n"),
  );
  const events = await parseClaudeLog(file);
  assert.equal(events.length, 2);
  assert.deepEqual(
    { input: events[0].input, output: events[0].output, cw: events[0].cacheWrite, cr: events[0].cacheRead },
    { input: 10, output: 40, cw: 100, cr: 200 },
    "the last occurrence wins",
  );
  assert.equal(events[0].sessionId, "s1");
  assert.equal(events[0].cwd, "/repo");
});

test("Codex cumulative token counters are turned into per-response deltas", async (t) => {
  const dir = await tmpdir(t, "codex-deltas");
  const file = path.join(dir, "rollout.jsonl");
  const t0 = iso(1, 9);
  const t1 = iso(1, 10);
  const t2 = iso(1, 11);
  const count = (ts, input, cached, output) =>
    JSON.stringify({
      type: "event_msg",
      timestamp: ts,
      payload: {
        type: "token_count",
        info: {
          total_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output },
        },
      },
    });
  await fsp.writeFile(
    file,
    [
      JSON.stringify({ type: "session_meta", payload: { cwd: "/repo", id: "codex-1", timestamp: t0 } }),
      JSON.stringify({ type: "turn_context", timestamp: t0, payload: { model: "gpt-5.6-sol" } }),
      count(t0, 1000, 800, 50),
      count(t1, 1600, 1300, 120),
      // Counter reset (compaction / resumed thread): count the new total from zero.
      count(t2, 300, 0, 10),
    ].join("\n"),
  );
  const events = await parseCodexLog(file);
  assert.equal(events.length, 3);
  assert.deepEqual(
    events.map((e) => [e.input, e.cacheRead, e.output]),
    [
      [200, 800, 50],
      [100, 500, 70],
      [300, 0, 10],
    ],
  );
  assert.ok(events.every((e) => e.model === "gpt-5.6-sol" && e.sessionId === "codex-1" && e.cwd === "/repo"));
});

test("the scan buckets by local day, prices at list rates, and maps cwd onto registered projects", async (t) => {
  const root = await tmpdir(t, "scan");
  const home = process.env.RUDDER_HOME;
  process.env.RUDDER_HOME = path.join(root, "rudder-home");
  t.after(() => {
    if (home === undefined) delete process.env.RUDDER_HOME;
    else process.env.RUDDER_HOME = home;
  });
  const claudeRoot = path.join(root, "claude-projects", "-repo");
  const codexRoot = path.join(root, "codex-sessions", "2026", "09", "09");
  await fsp.mkdir(claudeRoot, { recursive: true });
  await fsp.mkdir(codexRoot, { recursive: true });

  const recent = iso(0, 8);
  const older = iso(3, 8);
  const ancient = iso(20, 8);
  await fsp.writeFile(
    path.join(claudeRoot, "a.jsonl"),
    [
      claudeLine({ ts: recent, id: "m1", requestId: "r1", model: "claude-opus-5", cwd: "/repo", session: "s-a", input: 1_000_000, output: 0, cw: 0, cr: 0 }),
      claudeLine({ ts: older, id: "m2", requestId: "r2", model: "claude-opus-5", cwd: "/repo/sub", session: "s-a", input: 0, output: 0, cw: 0, cr: 1_000_000 }),
      claudeLine({ ts: ancient, id: "m3", requestId: "r3", model: "claude-opus-5", cwd: "/repo", session: "s-old", input: 5_000_000, output: 0, cw: 0, cr: 0 }),
    ].join("\n"),
  );
  await fsp.writeFile(
    path.join(codexRoot, "rollout.jsonl"),
    [
      JSON.stringify({ type: "session_meta", payload: { cwd: "/elsewhere/thing", id: "c-1", timestamp: recent } }),
      JSON.stringify({ type: "turn_context", timestamp: recent, payload: { model: "gpt-5.6-sol" } }),
      JSON.stringify({
        type: "event_msg",
        timestamp: recent,
        payload: { type: "token_count", info: { total_token_usage: { input_tokens: 1_000_000, cached_input_tokens: 0, output_tokens: 0 } } },
      }),
    ].join("\n"),
  );

  const scan = () => scanTokenUsage({
    range: "7d",
    claudeProjectsRoot: path.join(root, "claude-projects"),
    codexSessionsRoot: path.join(root, "codex-sessions"),
    projects: [{ slug: "repo", name: "Repo", repoRoot: "/repo" }],
  });
  const report = await scan();

  assert.equal(report.range, "7d");
  assert.equal(report.days.length, 7, "one bucket per day in range, including empty ones");
  assert.equal(report.days[report.days.length - 1].day, localDay(new Date()));
  // 1M Opus 5 input = $5; 1M Opus 5 cache read = $0.50; 1M gpt input = $10. The
  // 20-day-old message is outside the range and must not count.
  assert.ok(Math.abs(report.providers.claude.cost - 5.5) < 1e-9, `claude cost ${report.providers.claude.cost}`);
  assert.ok(Math.abs(report.providers.codex.cost - 10) < 1e-9, `codex cost ${report.providers.codex.cost}`);
  assert.ok(Math.abs(report.total.cacheSavings - 4.5) < 1e-9, "cache read saved (5 − 0.5) per M");
  assert.equal(report.total.calls, 3);

  const today = report.days.find((d) => d.day === localDay(recent));
  assert.ok(today && Math.abs(today.claude.cost - 5) < 1e-9, "today's bucket has today's message only");

  assert.equal(report.models.length, 2);
  assert.equal(report.models[0].model, "gpt-5.6-sol", "sorted by cost");
  assert.equal(report.models[1].model, "claude-opus-5");
  assert.equal(report.models[1].sessions, 1);

  const repo = report.projects.find((p) => p.slug === "repo");
  assert.ok(repo, "cwd under the repo root maps to the registered project");
  assert.ok(Math.abs(repo.totals.cost - 5.5) < 1e-9);
  assert.equal(repo.sessions.length, 1);
  assert.equal(repo.sessions[0].id, "s-a");
  const other = report.projects.find((p) => p.slug === null);
  assert.equal(other.name, "thing", "unregistered cwd falls back to its basename");

  // Later scans read on from where the last one stopped: a half-written line
  // waits, a repeated message replaces its first copy, and Codex's running
  // total carries on.
  const log = path.join(claudeRoot, "a.jsonl");
  const again = claudeLine({ ts: recent, id: "m4", requestId: "r4", model: "claude-opus-5", cwd: "/repo", session: "s-a", input: 1_000_000, output: 0, cw: 0, cr: 0 });
  await fsp.appendFile(log, `\n${again}\n${again.slice(0, 40)}`);
  assert.equal((await scan()).total.calls, 4);
  await fsp.appendFile(log, `${again.slice(40).replace('1000000', '2000000')}\n`);
  await fsp.appendFile(path.join(codexRoot, "rollout.jsonl"), `\n${JSON.stringify({
    type: "event_msg",
    timestamp: recent,
    payload: { type: "token_count", info: { total_token_usage: { input_tokens: 1_500_000, cached_input_tokens: 0, output_tokens: 0 } } },
  })}\n`);
  const grown = await scan();
  assert.equal(grown.total.calls, 5);
  assert.ok(Math.abs(grown.providers.claude.cost - 15.5) < 1e-9, `claude cost ${grown.providers.claude.cost}`);
  assert.ok(Math.abs(grown.providers.codex.cost - 15) < 1e-9, `codex cost ${grown.providers.codex.cost}`);
});

test("rangeSince starts at local midnight N-1 days back so a 7d range holds seven calendar days", () => {
  const now = new Date("2026-09-09T15:30:00");
  const since = rangeSince("7d", now);
  assert.equal(localDay(since), "2026-09-03");
  assert.equal(since.getHours(), 0);
  assert.equal(localDay(rangeSince("30d", now)), "2026-08-11");
});

// Claude Code names its macOS keychain entry after CLAUDE_CONFIG_DIR when that
// is set (claude 2.1.328): each added account's sign-in is its own entry.
test("each Claude account's keychain entry is named the way Claude Code names it", () => {
  assert.equal(claudeKeychainService(null), "Claude Code-credentials");
  assert.equal(claudeKeychainService("/Users/me/.rudder/accounts/claude/mi6x2k3a"), "Claude Code-credentials-56282c6c");
});

test("Claude quota meters come from the OAuth usage body and the plan from the profile tier", () => {
  const usage = {
    five_hour: { utilization: 14.0, resets_at: "2026-09-10T02:30:00+00:00" },
    seven_day: { utilization: 17.4, resets_at: "2026-09-13T23:00:00+00:00" },
    seven_day_opus: null,
    extra_usage: { is_enabled: false, utilization: 0 },
  };
  const profile = { account: { email: "me@example.com" }, organization: { rate_limit_tier: "default_claude_max_20x" } };
  const quota = parseClaudeQuota(usage, profile, "max");
  assert.equal(quota.email, "me@example.com");
  assert.equal(quota.plan, "Max 20x");
  assert.deepEqual(
    quota.windows.map((w) => [w.label, w.percent]),
    [
      ["Session (5h)", 14],
      ["Weekly", 17],
    ],
  );
  assert.equal(quota.error, null);

  const bare = parseClaudeQuota({}, null, "pro");
  assert.equal(bare.plan, "Pro");
  assert.match(bare.error, /does not expose limits/);
});

test("Claude's weekly per-model limit (usage.limits[]) supplements the blended seven_day figure, and a locked window reports blocked", () => {
  const usage = {
    five_hour: { utilization: 7, resets_at: "2026-09-11T21:10:00+00:00" },
    seven_day: { utilization: 25, resets_at: "2026-09-12T22:00:00+00:00" },
    seven_day_opus: null,
    seven_day_sonnet: null,
    limits: [
      { kind: "session", group: "session", percent: 7, resets_at: "2026-09-11T21:10:00+00:00", scope: null, is_active: false },
      { kind: "weekly_all", group: "weekly", percent: 25, resets_at: "2026-09-12T22:00:00+00:00", scope: null, is_active: false },
      {
        kind: "weekly_scoped",
        group: "weekly",
        percent: 41,
        resets_at: "2026-09-12T22:00:00+00:00",
        scope: { model: { id: null, display_name: "Fable" } },
        is_active: true,
      },
    ],
  };
  const profile = { account: { email: "me@example.com" }, organization: { rate_limit_tier: "default_claude_max_20x" } };
  const quota = parseClaudeQuota(usage, profile, "max");
  assert.deepEqual(
    quota.windows.map((w) => [w.label, w.percent]),
    [
      ["Session (5h)", 7],
      ["Weekly", 25],
      ["Weekly · Fable", 41],
    ],
    "the currently-active model's scoped weekly limit is surfaced alongside the blended one",
  );
  assert.equal(quota.blocked, null);

  const locked = parseClaudeQuota(
    { five_hour: { utilization: 100, resets_at: null, locked_reason: "usage_limit_reached" } },
    profile,
    "max",
  );
  assert.equal(locked.blocked, "blocked: usage limit reached");
});

test("Codex quota meters label windows by length and include the extra per-model limits", () => {
  const body = {
    email: "me@example.com",
    plan_type: "pro",
    rate_limit: {
      primary_window: { used_percent: 9, limit_window_seconds: 604800, reset_at: 1789586739 },
      secondary_window: null,
    },
    additional_rate_limits: [
      {
        limit_name: "GPT-5.3-Codex-Spark",
        rate_limit: {
          primary_window: { used_percent: 0, limit_window_seconds: 18000, reset_at: 1789009709 },
          secondary_window: { used_percent: 3, limit_window_seconds: 604800, reset_at: 1789596509 },
        },
      },
    ],
  };
  const quota = parseCodexQuota(body);
  assert.equal(quota.email, "me@example.com");
  assert.equal(quota.plan, "Pro");
  assert.deepEqual(
    quota.windows.map((w) => [w.label, w.percent]),
    [
      ["Weekly", 9],
      ["GPT-5.3-Codex-Spark · Session (5h)", 0],
      ["GPT-5.3-Codex-Spark · Weekly", 3],
    ],
  );
  assert.equal(quota.windows[0].resetsAt, new Date(1789586739 * 1000).toISOString());
});

test("Codex plan labels come from OpenAI's own plan_type enum, exact-matched so 'prolite' isn't swallowed by a 'pro' substring check", () => {
  assert.equal(parseCodexQuota({ plan_type: "pro" }).plan, "Pro");
  assert.equal(parseCodexQuota({ plan_type: "prolite" }).plan, "Pro Lite");
  assert.equal(parseCodexQuota({ plan_type: "plus" }).plan, "Plus");
  assert.equal(parseCodexQuota({ plan_type: "self_serve_business_prolite" }).plan, "Self Serve Business Prolite");
  assert.equal(parseCodexQuota({}).plan, null);
});

test("Codex resets keep only the available ones, the soonest to expire first", () => {
  const resets = parseCodexResets({
    available_count: 2,
    credits: [
      { id: "later", reset_type: "codex_rate_limits", status: "available", title: "Full reset", expires_at: "2026-12-26T06:20:09Z" },
      { id: "used", reset_type: "codex_rate_limits", status: "redeemed", title: "Full reset", expires_at: "2026-12-01T00:00:00Z" },
      { id: "sooner", reset_type: "codex_rate_limits", status: "available", title: "Full reset", expires_at: "2026-12-12T22:46:46Z" },
      { id: "forever", status: "available", title: "", expires_at: null },
    ],
  });
  assert.deepEqual(resets.map((r) => [r.id, r.title, r.expiresAt]), [
    ["sooner", "Full reset", "2026-12-12T22:46:46.000Z"],
    ["later", "Full reset", "2026-12-26T06:20:09.000Z"],
    ["forever", "Usage reset", null],
  ]);
  assert.deepEqual(parseCodexResets({}), []);
});

test("Claude limit resets list grants with resets left, and say why one must wait", () => {
  const state = {
    eligible: true,
    at_limit: false,
    grants: [
      { id: "launch-fable", label: "Fable reset", type: "full", resets_left: 1, ends_at: "2027-03-09T07:59:00Z", usable_now: true, clears: ["seven_day_overage_included"] },
      { id: "five", label: "5-hour reset", type: "five_hour", resets_left: 2, ends_at: "2027-01-01T00:00:00Z", usable_now: false, use_requires_limit: true, clears: ["five_hour"] },
      { id: "gone", label: "Used", type: "weekly", resets_left: 0, usable_now: true },
    ],
  };
  assert.deepEqual(parseClaudeResets(state).map((r) => [r.id, r.count, r.unavailable, r.refills]), [
    ["five", 2, "Usable once you reach a Claude limit.", "Refills your Claude 5-hour limit now."],
    ["launch-fable", 1, null, "Refills your Claude weekly Fable limit now."],
  ]);
  // The grant Claude uses next comes first.
  assert.deepEqual(parseClaudeResets({ ...state, next_grant_id: "launch-fable" }).map((r) => r.id), ["launch-fable", "five"]);
  assert.deepEqual(parseClaudeResets({ ...state, eligible: false }), []);
  assert.deepEqual(parseClaudeResets(null), []);
});

test("Antigravity banked resets name the pools they refill and say why one cannot be used yet", () => {
  const summary = {
    groups: [
      { displayName: "Gemini Models", buckets: [{ bucketId: "gemini-5h" }, { bucketId: "gemini-weekly" }] },
      { displayName: "Claude and GPT models", buckets: [{ bucketId: "3p-5h" }] },
    ],
    bankedResets: [
      { resetId: "later", displayLabel: "Gemini reset", expireTime: "2027-01-02T00:00:00Z", claimable: true, remainingCount: 2, bucketIds: ["gemini-5h", "gemini-weekly"] },
      { resetId: "early", displayLabel: "Gemini reset", expireTime: "2026-12-20T00:00:00Z", remainingCount: 1, bucketIds: ["gemini-weekly"],
        ineligibleReason: "QUOTA_SUMMARY_BANKED_RESET_INELIGIBLE_REASON_USAGE_BELOW_THRESHOLD" },
      { resetId: "spent", displayLabel: "Gemini reset", claimable: true, remainingCount: 0, bucketIds: ["gemini-5h"] },
    ],
  };
  const resets = parseAntigravityResets(summary);
  assert.deepEqual(resets.map((r) => [r.id, r.count, r.unavailable]), [
    ["early", 1, "Usable once less than 20% of this pool is left."],
    ["later", 2, null],
  ]);
  assert.match(resets[1].refills, /^Refills your Gemini usage to full now\./);
  assert.deepEqual(parseAntigravityQuota(summary, {}).resets.map((r) => r.id), ["early", "later"]);
  assert.deepEqual(parseAntigravityResets({ groups: [] }), []);
});

test("a Codex account that has hit its rate limit reports why, without hiding the meters", () => {
  const body = {
    plan_type: "plus",
    rate_limit: { allowed: false, limit_reached: true, primary_window: { used_percent: 100, limit_window_seconds: 604800, reset_at: 1789586739 } },
    rate_limit_reached_type: { type: "workspace_owner_credits_depleted" },
  };
  const quota = parseCodexQuota(body);
  assert.equal(quota.blocked, "blocked: workspace owner's credits are depleted");
  assert.equal(quota.windows.length, 1, "the meter is still reported alongside the block reason");

  const clear = parseCodexQuota({ plan_type: "plus", rate_limit: { allowed: true, limit_reached: false } });
  assert.equal(clear.blocked, null);
});

// agy 1.5.15's retrieveUserQuotaSummary answer for a Google AI Pro account
// (2026-11-23), whose agy `/usage` read 87.87% and 87.07% left for Gemini.
const ANTIGRAVITY_SUMMARY = {
  groups: [
    {
      displayName: "Gemini Models",
      description: "Models within this group: Gemini 4 Neon, Gemini 4 Hydrogen, Orchestrator (Neon), Gemini 3.8 Flash",
      buckets: [
        { bucketId: "gemini-weekly", displayName: "Weekly Limit Remaining", window: "weekly", resetTime: "2026-11-29T22:45:25Z", remainingFraction: 0.87866485 },
        { bucketId: "gemini-5h", displayName: "Five Hour Limit Remaining", window: "5h", resetTime: "2026-11-23T13:45:25Z", remainingFraction: 0.8706959 },
      ],
    },
    {
      displayName: "Claude and GPT models",
      buckets: [
        { bucketId: "3p-weekly", displayName: "Weekly Limit Remaining", window: "weekly", resetTime: "2026-11-30T09:22:06Z", remainingFraction: 1 },
        { bucketId: "3p-5h", displayName: "Five Hour Limit Remaining", window: "5h", resetTime: "2026-11-23T14:22:06Z", remainingFraction: 1 },
      ],
    },
    {
      displayName: "Gemini 4 Argon",
      buckets: [{ bucketId: "gemini-argon-wtu-weekly", displayName: "Gemini 4 Argon Weekly Limit", window: "weekly", resetTime: "2026-11-30T09:22:06Z", remainingFraction: 0 }],
    },
  ],
};

test("Antigravity's quota summary becomes one meter per model pool and window, used = 1 - remaining fraction", () => {
  const quota = parseAntigravityQuota(ANTIGRAVITY_SUMMARY, { currentTier: { name: "Antigravity" }, paidTier: { id: "g1-pro-tier", name: "Google AI Pro" } });
  assert.equal(quota.plan, "Google AI Pro");
  assert.equal(quota.error, null);
  assert.equal(quota.blocked, null, "Argon at 0 remaining does not block the primary Gemini pool");
  assert.deepEqual(quota.windows, [
    { label: "Gemini · Weekly", percent: 12, resetsAt: "2026-11-29T22:45:25Z" },
    { label: "Gemini · Session (5h)", percent: 13, resetsAt: "2026-11-23T13:45:25Z" },
    // A full bucket's reset time only rolls with the clock: none, as agy shows.
    { label: "Claude and GPT · Weekly", percent: 0, resetsAt: null },
    { label: "Claude and GPT · Session (5h)", percent: 0, resetsAt: null },
    { label: "Gemini 4 Argon · Weekly", percent: 100, resetsAt: "2026-11-30T09:22:06Z" },
  ]);
  assert.equal(parseAntigravityQuota(ANTIGRAVITY_SUMMARY, { currentTier: { name: "Antigravity" } }).plan, "Antigravity");
  assert.equal(
    parseAntigravityQuota({ groups: [{ displayName: "Gemini Models", buckets: [{ bucketId: "gemini-5h", window: "5h", remainingFraction: 0, resetTime: "2026-11-23T13:45:25Z" }] }] }, {}).blocked,
    "Gemini models used up",
    "a depleted primary Gemini bucket marks the account blocked and names the pool",
  );

  // A bucket with no fraction is named, not dropped; disabled ones are skipped.
  const partial = parseAntigravityQuota({ groups: [{ displayName: "Gemini Models", buckets: [
    { bucketId: "gemini-weekly", window: "weekly", resetTime: "2026-11-29T22:45:25Z" },
    { bucketId: "gemini-5h", window: "5h", remainingFraction: 0.5, disabled: true },
  ] }] }, {});
  assert.deepEqual(partial.windows, []);
  assert.equal(partial.error, "Antigravity did not say how much is left of Gemini · Weekly");
  assert.equal(parseAntigravityQuota({}, {}).error, "Antigravity sent no quota for this account");
});

test("sidebar bindingWindow picks the primary Gemini pool on Antigravity, not Argon at 100%", async () => {
  const src = await fsp.readFile(new URL("../cloud/app/agent-stats.js", import.meta.url), "utf8");
  const fnMatch = /export function bindingWindow\([\s\S]*?\n\}/.exec(src);
  assert.ok(fnMatch, "bindingWindow exported from agent-stats.js");
  const bindingWindow = new Function(`${fnMatch[0].replace(/^export /, "")}; return bindingWindow;`)();
  const quota = parseAntigravityQuota(ANTIGRAVITY_SUMMARY, { paidTier: { name: "Google AI Pro" } });
  const top = bindingWindow({ provider: "antigravity", ...quota });
  assert.deepEqual(top, { label: "Gemini · Session (5h)", percent: 13, resetsAt: "2026-11-23T13:45:25Z" });
  // Every pool is reported; a spent one says when it works again.
  assert.deepEqual(quota.pools, [
    { name: "Gemini", spent: false, resetsAt: null },
    { name: "Claude and GPT", spent: false, resetsAt: null },
    { name: "Gemini 4 Argon", spent: true, resetsAt: "2026-11-30T09:22:06Z" },
  ]);
  // Both Gemini windows spent: it works again at the later reset.
  const spent = { provider: "antigravity", windows: [
    { label: "Gemini · Weekly", percent: 100, resetsAt: "2026-11-30T20:17:35Z" },
    { label: "Gemini · Session (5h)", percent: 100, resetsAt: "2026-11-24T01:17:35Z" },
  ] };
  assert.equal(bindingWindow(spent).label, "Gemini · Weekly");
  assert.equal(bindingWindow({ ...spent, windows: [...spent.windows].reverse() }).label, "Gemini · Weekly");
});

test("agy's stored sign-in and User-Agent are read the way agy writes and sends them", () => {
  const raw = JSON.stringify({ token: { access_token: "ya29.x", token_type: "Bearer", refresh_token: "1//r", expiry: "2026-11-23T09:39:26.86518533Z", expires_in: 3599 }, auth_method: "consumer", id_token_email: "me@example.com" });
  assert.deepEqual(parseAntigravityToken(raw), { accessToken: "ya29.x", expiresAt: Date.parse("2026-11-23T09:39:26.865Z"), authMethod: "consumer", email: "me@example.com", hasRefreshToken: true });
  assert.throws(() => parseAntigravityToken(JSON.stringify({ token: {}, auth_method: "consumer" })), /no access token/);
  assert.throws(() => parseAntigravityToken(JSON.stringify({ token: { access_token: "a" }, auth_method: "consumer" })), /no expiry/);
  // agy 1.5.15 on a Linux home sends the same, plus a build number.
  assert.equal(antigravityUserAgent("1.5.15", "consumer", "linux", "x64"), "antigravity/cli/1.5.15 (aidev_client; os_type=linux; arch=amd64; auth_method=consumer)");
  assert.equal(antigravityUserAgent("1.5.15", "consumer", "darwin", "arm64"), "antigravity/cli/1.5.15 (aidev_client; os_type=darwin; arch=arm64; auth_method=consumer)");
});

test("ps output is reduced to agent processes, classified and sorted by cpu", () => {
  const text = [
    "  101   1  0.0  1000 01:00 /sbin/launchd",
    "  202 101 12.5 400000 02:30 /Users/x/.local/share/claude/versions/2.1.267 --settings /tmp/s.json",
    "  303 101  3.0 200000 00:10 node /opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js resume abc",
    "  404 202 40.0  90000 00:05 /Users/x/code/rudder/dist/native/rudder-native",
    "  505 101  0.5  50000 00:01 /Users/x/.opencode/bin/opencode",
    "  606 101  1.0  70000 00:01 /Applications/Safari.app/Contents/MacOS/Safari",
  ].join("\n");
  const rows = parsePsOutput(text);
  assert.deepEqual(
    rows.map((r) => [r.pid, r.kind, r.cpu]),
    [
      [404, "rudder", 40],
      [202, "claude", 12.5],
      [303, "codex", 3],
      [505, "opencode", 0.5],
    ],
  );
  assert.equal(rows[1].rss, 400000 * 1024, "rss is reported in KB by ps");
  assert.equal(classifyCommand("/usr/bin/vim"), "other");
  // The executable decides, never the argv: a Claude worker launched by rudder
  // carries rudder paths in its arguments and was filed under rudder.
  assert.equal(classifyCommand("claude --permission-mode bypassPermissions --settings /Users/x/.rudder/signals/run-claude.json"), "claude");
  assert.equal(classifyCommand("node /Users/x/.local/lib/node_modules/@exla/rudder/dist/index.js --cwd /Users/x/code/claude"), "rudder");
  assert.equal(classifyCommand("/Users/x/code/rudder/dist/native/rudder-native"), "rudder");
  assert.equal(classifyCommand("/Applications/Safari.app/Contents/MacOS/Safari https://rudder.exla.ai"), "other");
});

test("vm_stat pages that macOS can reclaim count as available memory", () => {
  const text = [
    "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
    "Pages free:                               10000.",
    "Pages active:                            500000.",
    "Pages inactive:                          200000.",
    "Pages speculative:                        30000.",
    "Pages throttled:                              0.",
    "Pages wired down:                        300000.",
    "Pages purgeable:                          20000.",
  ].join("\n");
  assert.equal(parseVmStat(text), (10000 + 200000 + 30000 + 20000) * 16384);
  assert.equal(parseVmStat("garbage"), null);
});

test("the board serves a neutral usage shell and authenticates every usage api", async (t) => {
  const root = await tmpdir(t, "daemon");
  const repo = path.join(root, "repo");
  const home = path.join(root, "home");
  await fsp.mkdir(repo, { recursive: true });
  await fsp.mkdir(home, { recursive: true });
  const saved = { RUDDER_HOME: process.env.RUDDER_HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, CODEX_HOME: process.env.CODEX_HOME };
  process.env.RUDDER_HOME = home;
  // Point both CLIs' homes at empty dirs so the scan is instant and hermetic.
  process.env.CLAUDE_CONFIG_DIR = path.join(root, "claude");
  process.env.CODEX_HOME = path.join(root, "codex");
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  const daemon = await startBoardDaemon({ port: 0, repoRoot: repo });
  t.after(() => daemon.close());

  const shell = await (await fetch(`${daemon.url}/usage`)).text();
  assert.doesNotMatch(shell, /__RUDDER_|rudder-board-ticket|Bearer/);
  assert.match(shell, /<title>rudder<\/title>/);
  assert.equal((await fetch(`${daemon.url}/api/usage/tokens?range=7d`)).status, 401);
  const bootstrap = new URL(await requestBoardBootstrap(repo, "usage"));
  const exchanged = await fetch(`${daemon.url}/api/board/session`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ instance_id: daemon.instanceId, ticket: bootstrap.hash.split("=")[1] }) });
  assert.equal(exchanged.status, 200);
  const headers = { Authorization: `Bearer ${(await exchanged.json()).token}` };

  const tokens = await (await fetch(`${daemon.url}/api/usage/tokens?range=7d`, { headers })).json();
  assert.equal(tokens.range, "7d");
  assert.equal(tokens.days.length, 7);
  assert.equal(tokens.total.cost, 0);
  assert.equal(tokens.scannedFiles, 0);

  const bogus = await (await fetch(`${daemon.url}/api/usage/tokens?range=1y`, { headers })).json();
  assert.equal(bogus.range, "30d", "unknown ranges fall back to the default");

  const machine = await (await fetch(`${daemon.url}/api/usage/machine`, { headers })).json();
  assert.ok(machine.totalMem > 0);
  assert.ok(Array.isArray(machine.processes));
  assert.ok(machine.byKind.rudder.count >= 0);
});

test("a project registered at a parent directory does not swallow the repos beneath it", () => {
  const projects = [
    { slug: "code", name: "code", repoRoot: "/u/code" },
    { slug: "rudder", name: "rudder", repoRoot: "/u/code/rudder" },
  ];
  const roots = { "/u/code/rudder": "/u/code/rudder", "/u/code/rudder/native": "/u/code/rudder", "/u/code/libra": "/u/code/libra", "/u/code/libra/x": "/u/code/libra", "/u/code": null, "/u/scratch": null };
  const repoRootOf = (cwd) => roots[cwd] ?? null;
  assert.equal(projectFor("/u/code/rudder/native", projects, repoRootOf).slug, "rudder");
  const libra = projectFor("/u/code/libra/x", projects, repoRootOf);
  assert.deepEqual(libra, { key: "/u/code/libra", name: "libra", slug: null }, "an unregistered repo is its own workspace");
  assert.equal(projectFor("/u/code", projects, repoRootOf).slug, "code", "the parent itself still maps to its project");
  assert.deepEqual(projectFor("/u/scratch", projects, repoRootOf), { key: "/u/scratch", name: "scratch", slug: null });
  assert.equal(
    projectFor("/u/code/rudder/.rudder-workspaces/agent-1/native", projects, (p) => p).slug,
    "rudder",
    "a worker workspace (its own jj checkout) counts for the repo that owns it",
  );
  assert.deepEqual(
    projectFor("/u/code/libra/.rudder-workspaces/w1", projects, (p) => p),
    { key: "/u/code/libra", name: "libra", slug: null },
  );
});
