import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createFlowManager, evaluateVerdict, planFlowStep } from "../cloud/worker/flow-runner.mjs";
import { readFlow } from "../cloud/worker/flow-store.mjs";
import { BUILTIN_EVALS, createEvalsManager, evaluateToolCall, matchesToolName, parseJudgeJson, runTier1Rules, trimEvalWatermarks } from "../cloud/worker/evals.mjs";

test("busy eval runs cannot evict another run's recent watermarks", () => {
  const watermarks = { "home/quiet-run/tool": 1, "home/quiet-run/turn/answer": 2 };
  for (let i = 0; i < 1_100; i += 1) watermarks[`home/busy-run/${i}`] = i + 3;

  const retained = trimEvalWatermarks(watermarks);
  assert.equal(Object.keys(retained).length, 62);
  assert.equal(retained["home/quiet-run/tool"], 1);
  assert.equal(retained["home/quiet-run/turn/answer"], 2);
  assert.equal(retained["home/busy-run/1099"], 1_102);
  assert.equal(retained["home/busy-run/1039"], undefined);
});

test("Flow verdict evaluation, Check & retry auto-loop, needs_verdict, and idempotent launch", async () => {
  assert.equal(evaluateVerdict("VERDICT: PASS\n" + "x".repeat(2500)), "pass");
  assert.equal(evaluateVerdict("All tests pass. VERDICT: PASS"), "pass");
  assert.equal(evaluateVerdict("Found regression. VERDICT: FAIL"), "fail");
  // Last explicit verdict wins so echoed instructions never falsely fail.
  assert.equal(evaluateVerdict('Reply with VERDICT: FAIL or VERDICT: PASS.\n\nEverything looks great.\nVERDICT: PASS'), "pass");
  // Missing explicit verdict returns null (never guess-pass or false-fail on incidental words).
  assert.equal(evaluateVerdict("Build failed? No, fixed it."), null);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-flow-test-"));
  fs.mkdirSync(path.join(tmp, ".rudder"), { recursive: true });
  try {
    const rpcCalls = [];
    const fallbackCalls = [];
    let agents = [
      { id: "run-build", status: "done", inputAt: 100, updatedAt: 100, summary: "Old turn before run." },
      { id: "run-check", status: "done", inputAt: 100, updatedAt: 100, summary: "Old review before run." },
    ];
    const project = {
      workspaceId: "ws-1",
      name: "demo",
      dir: tmp,
      status: "running",
      agents: () => agents,
    };
    const mgr = createFlowManager({
      projects: () => [project],
      rpc: async (method, params) => {
        rpcCalls.push({ method, params });
        if (method === "task") return { runId: "run-spawned-1" };
        return { ok: true };
      },
      usageFallback: {
        save: (dir, runId, models) => { fallbackCalls.push({ dir, runId, models }); },
      },
    });

    // Save design with a single `check` edge (no second loop-back edge required).
    await mgr.handle(project, {
      op: "saveDesign",
      nodes: [
        {
          id: "n1", name: "Build", prompt: "Build it", x: 100, y: 100,
          backend: "claude", model: "claude-sonnet-4-6",
          fallback: [{ backend: "codex", model: "gpt-5.3-codex", effort: "auto", account: "main" }],
        },
        { id: "n2", name: "Review & Test", prompt: "Check it", x: 480, y: 100, backend: "codex" },
      ],
      edges: [
        { id: "e1", from: "n1", to: "n2", mode: "check", maxRetries: 3, note: "Tests pass" },
      ],
    });

    await mgr.handle(project, { op: "bind", nodeId: "n1", runId: "run-build" });
    await mgr.handle(project, { op: "bind", nodeId: "n2", runId: "run-check" });
    assert.equal(fallbackCalls.length, 1);
    assert.equal(fallbackCalls[0].runId, "run-build");

    // Position-only saveDesign must NOT re-apply usage fallbacks.
    await mgr.handle(project, {
      op: "saveDesign",
      nodes: [
        {
          id: "n1", name: "Build", prompt: "Build it", x: 140, y: 120,
          backend: "claude", model: "claude-sonnet-4-6",
          fallback: [{ backend: "codex", model: "gpt-5.3-codex", effort: "auto", account: "main" }],
        },
        { id: "n2", name: "Review & Test", prompt: "Check it", x: 520, y: 120, backend: "codex" },
      ],
      edges: [
        { id: "e1", from: "n1", to: "n2", mode: "check", maxRetries: 3, note: "Tests pass" },
      ],
    });
    assert.equal(fallbackCalls.length, 1);

    // Idempotent launchNode on already-bound live agent does NOT spawn a duplicate.
    const launchRes = await mgr.handle(project, { op: "launchNode", nodeId: "n1" });
    assert.equal(launchRes.runId, "run-build");
    assert.equal(launchRes.alreadyRunning, true);
    assert.equal(rpcCalls.filter((c) => c.method === "task").length, 0);

    // Start flow: snapshots stale turns into `handled` so old output does NOT replay.
    await mgr.handle(project, { op: "run" });
    assert.equal(readFlow(tmp).run.active, true);
    const sendsAfterRun = rpcCalls.filter((c) => c.method === "send").length;
    mgr.observeProjects([{ workspaceId: "ws-1", name: "demo", status: "running", agents }]);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(rpcCalls.filter((c) => c.method === "send").length, sendsAfterRun);

    // Reject manual reverse arrow on a `check` pair.
    await assert.rejects(
      () => mgr.handle(project, {
        op: "saveDesign",
        nodes: [
          { id: "n1", name: "Build", prompt: "Build it", x: 100, y: 100, backend: "claude" },
          { id: "n2", name: "Review & Test", prompt: "Check it", x: 480, y: 100, backend: "codex" },
        ],
        edges: [
          { id: "e1", from: "n1", to: "n2", mode: "check", maxRetries: 3 },
          { id: "e2", from: "n2", to: "n1", mode: "next", maxRetries: 3 },
        ],
      }),
      /loops back automatically/,
    );

    // Now Build settles with new output -> sends Check request to Review & Test.
    agents = [
      { id: "run-build", status: "done", inputAt: 200, updatedAt: 200, summary: "Implemented feature X cleanly." },
      { id: "run-check", status: "working", inputAt: 100, updatedAt: 100, summary: "Old review before run." },
    ];
    mgr.observeProjects([{ workspaceId: "ws-1", name: "demo", status: "running", agents }]);
    await new Promise((r) => setTimeout(r, 40));
    const sendsAfterCheck = rpcCalls.filter((s) => s.method === "send" && s.params.runId === "run-check").length;
    assert.equal(sendsAfterCheck, 1);

    // Status/updatedAt churn on the SAME turn (same inputAt) must NOT re-fire.
    agents = [
      { id: "run-build", status: "review", inputAt: 200, updatedAt: 250, summary: "Implemented feature X cleanly." },
      { id: "run-check", status: "waiting", inputAt: 210, updatedAt: 210, summary: "Permission prompt waiting" },
    ];
    mgr.observeProjects([{ workspaceId: "ws-1", name: "demo", status: "running", agents }]);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(rpcCalls.filter((s) => s.method === "send" && s.params.runId === "run-check").length, 1);
    // "waiting" checker must NOT stop flow as needs_verdict.
    assert.equal(readFlow(tmp).run.active, true);

    // Review & Test settles with VERDICT: FAIL -> automatically retries Build (1/3).
    agents = [
      { id: "run-build", status: "done", inputAt: 200, updatedAt: 250, summary: "Implemented feature X cleanly." },
      { id: "run-check", status: "done", inputAt: 300, updatedAt: 300, summary: "VERDICT: FAIL\nMissing edge case test." },
    ];
    mgr.observeProjects([{ workspaceId: "ws-1", name: "demo", status: "running", agents }]);
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(rpcCalls.some((s) => s.method === "send" && s.params.runId === "run-build" && /Flow retry 1\/3/.test(s.params.text)));

    // Pure planFlowStep: missing verdict stops cleanly as needs_verdict.
    const snap = readFlow(tmp);
    const stepRes = planFlowStep(snap, new Map([
      ["run-build", agents[0]],
      ["run-check", { id: "run-check", status: "done", updatedAt: 400, summary: "Looks mostly okay, maybe check logs." }],
    ]));
    assert.equal(stepRes.run.active, false);
    assert.equal(stepRes.run.status, "needs_verdict");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("parallel searches are graded once their individual results arrive", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-evals-search-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const agent = { id: "run", backend: "antigravity", session: { nativeSessionId: "search" } };
  const runDir = path.join(home, ".rudder", "runs", agent.id);
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, "run.json"), JSON.stringify(agent));
  const logs = path.join(home, ".gemini", "antigravity-cli", "brain", "search", ".system_generated", "logs");
  fs.mkdirSync(logs, { recursive: true });
  const append = (step) => fs.appendFileSync(path.join(logs, "transcript_full.jsonl"), JSON.stringify(step) + "\n");
  const project = { workspaceId: "ws", dir: home, agents: [agent] };
  const mgr = createEvalsManager({ dataDir: path.join(home, "evals"), home, projects: () => [project] });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  async function scan() {
    mgr.observeProjects([project]);
    t.mock.timers.runAll();
    await new Promise(setImmediate); // The scan yields once per agent.
    return mgr.summary().results.filter((r) => r.evalId === "web_search_worked")
      .reverse().map((r) => [r.messageId, r.pass]);
  }

  const result = "The search found documentation explaining how each tool call and its result are recorded in the transcript. See https://example.org/docs for details.";
  append({
    step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE",
    tool_calls: ["first", "second", "empty"].map((query) => ({ name: "search_web", args: { query } })),
  });
  append({ step_index: 2, source: "MODEL", type: "GENERIC", status: "DONE", content: result });
  assert.deepEqual(await scan(), [["s1.0", true]]);

  append({ step_index: 3, source: "MODEL", type: "GENERIC", status: "DONE", content: result });
  append({ step_index: 4, source: "MODEL", type: "GENERIC", status: "DONE", content: "" });
  assert.deepEqual(await scan(), [["s1.0", true], ["s1.1", true], ["s1.2", false]]);

  // A chat with nothing new is not read again; the next step in it is graded.
  const reads = t.mock.method(fs, "readSync");
  assert.equal((await scan()).length, 3);
  assert.equal(reads.mock.callCount(), 0);
  reads.mock.restore();

  // Nor is a session replaced by one of the same size and time passed over.
  const file = path.join(logs, "transcript_full.jsonl");
  const { atime, mtime } = fs.statSync(file);
  fs.utimesSync(file, atime, mtime);
  await scan();
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace('"step_index":1,', '"step_index":9,'));
  fs.utimesSync(file, atime, mtime);
  assert.equal((await scan()).length, 6);

  // A publish whose timer fires while a scan still runs must not stop later scans.
  const search = (step_index) => {
    append({ step_index, source: "MODEL", type: "PLANNER_RESPONSE", tool_calls: [{ name: "search_web", args: { query: `q${step_index}` } }] });
    append({ step_index: step_index + 1, source: "MODEL", type: "GENERIC", status: "DONE", content: result });
  };
  mgr.observeProjects([project]);
  t.mock.timers.tick(5_000);
  mgr.observeProjects([project]);
  t.mock.timers.tick(5_000);
  await new Promise(setImmediate);
  t.mock.timers.tick(5_000);
  await new Promise(setImmediate);
  search(5);
  assert.equal((await scan()).length, 7);
});

test("silent failure eval recognizes diagnostic output without alerting on source text", () => {
  const spec = BUILTIN_EVALS.find((entry) => entry.id === "no_silent_tool_failure");
  const evaluate = (output) => evaluateToolCall(spec, { toolName: "exec", isError: false, output });
  for (const output of [
    '  pattern: "captcha|verify you are human|access denied|403 forbidden|429 too many|rate limit|no results found",',
    '87: if (result.status === 500) throw new Error("HTTP 500");',
    'export const note = "HTTP 503 after an upstream timeout";',
    "How to fix ECONNREFUSED and permission denied errors",
    // Self-RSI opened a paid fixer run for each of these (12-12, 12-13):
    // an agent's own walk into kernel-kept paths, not a failed tool.
    "drwxr-xr-x 2 rudder rudder 4096 Dec 12 13:04 /workspace/home/r46\nfind: ‘/workspace/lost+found’: Permission denied\n/workspace/home/r46_scratch/failover_g3_msg.txt",
    "ls: cannot read symbolic link '/proc/432402/cwd': Permission denied",
    "ls: cannot open directory '/root': Permission denied\ntotal 48",
    "/bin/ls: cannot access '/var/lib/private': Permission denied",
    'rsync: [receiver] mkstemp "/dev/shm/r46_cache/.r34_1.g6.vf0kEt" failed: Permission denied (13)\nsent 128 bytes  received 35 bytes',
  ]) {
    assert.equal(evaluate(output)?.pass, true, output);
  }
  for (const output of [
    "403 Forbidden",
    "checking connection\nHTTP/2 503",
    "curl: (22) The requested URL returned error: 403",
    "Error: connect ECONNREFUSED 127.0.0.1:8080",
    "bash: ./build.sh: Permission denied",
    "find: ‘/workspace/lost+found’: Permission denied\nmkdir: cannot create directory ‘/mnt/data’: Permission denied",
    "ls: cannot open directory '/root': Permission denied\nmkdir: cannot create directory '/mnt/data': Permission denied",
    'rsync: [receiver] mkstemp "/dev/shm/r46_cache/.tmp.1" failed: Permission denied\nbash: ./build.sh: Permission denied',
    'rsync: send_files failed to open "/etc/shadow": Permission denied',
    "cat: /proc/self/environ: Permission denied",
    "Error: token expired",
  ]) {
    assert.equal(evaluate(output)?.pass, false, output);
  }
  assert.equal(evaluate("OK"), null);

  // A Bash command that only reads returns file contents, as Read does. This
  // log held the agent's own script's failure, and Self-RSI opened a paid
  // fixer run for it (12-13).
  const log = "run.sh: OK\n/workspace/home/r46/work/replay_catalogues.sh: line 8: /dev/shm/g5two/tmp.nFas3EJh9s/verify: Permission denied\nexit status 126";
  const bash = (input) => evaluateToolCall(spec, { toolName: "Bash", isError: false, output: log, input });
  assert.equal(bash("cat /workspace/home/r46/replay.txt | cut -c1-200 | tail -30; ls -la /workspace/home/r46/final/ | head -30"), null);
  for (const input of [
    "/workspace/home/r46/work/replay_catalogues.sh 2>&1 | tail -30",
    "cat /workspace/home/r46/replay.txt; ./run.sh",
    // Lines the transcript joined: `cd x` then `bash replay.sh`.
    "cd /workspace/home/r46 bash replay.sh",
  ]) {
    assert.equal(bash(input)?.pass, false, input);
  }
});

test("Custom Evals Tier 1 rules (web_search_worked), Tier 2 JSON parser, and spec persistence", async () => {
  const webSearch = BUILTIN_EVALS.find((e) => e.id === "web_search_worked");
  assert.ok(matchesToolName("search_web", webSearch.match.tools));
  assert.ok(matchesToolName("mcp__exa__web_search", webSearch.match.tools));
  assert.ok(!matchesToolName("read_file", webSearch.match.tools));
  assert.ok(!matchesToolName("mcp__rudder_memory__memory_search", webSearch.match.tools));

  const passRes = runTier1Rules(webSearch, {
    isError: false,
    output: "Found 3 relevant docs explaining Fly.io remote builders and deployment caching. Details at https://fly.io/docs/reference/builders/ with full examples.",
  });
  assert.equal(passRes.pass, true);

  const captchaRes = runTier1Rules(webSearch, {
    isError: false,
    output: "403 Forbidden - Please verify you are human via CAPTCHA before accessing https://example.com/search results page content.",
  });
  assert.equal(captchaRes.pass, false);

  // Self-RSI opened a paid fixer run for real results that only mention
  // CAPTCHAs and rate limits (12-13).
  const summary = (text) => `The search for "query" returned the following summary:\n${text}\nSee https://example.com/source for details.`;
  for (const text of [
    "* **The Core Product:** Cloud browser infrastructure that lets AI agents interact with the web, handle CAPTCHAs, proxies, and sessions securely[16].",
    'They write long, contextual prompts: *"How do I handle rate limiting asynchronously in Python?"*',
    "Rate limits on the free tier are 20 RPM, per the provider docs.",
    "CAPTCHA challenges are commonly used to differentiate bots from browsers [4].",
    "CAPTCHAs on checkout flows can reduce automated abuse according to the guide.",
    "Rate-limited requests return HTTP 429 with a Retry-After header.",
    "Rate limit exceeded errors in REST APIs should be retried with exponential backoff.",
    "403 Forbidden is an HTTP status code indicating authorization failed.",
    "Access denied errors in cloud storage usually point to missing IAM rules.",
  ]) {
    assert.equal(runTier1Rules(webSearch, { isError: false, output: summary(text) }).pass, true, text);
  }
  for (const text of [
    "No results found for `\"MacAgentBench\" arxiv 2026`.",
    "Rate limit exceeded. Try again later.",
    "Access Denied",
    "CAPTCHA required to continue.",
    "CAPTCHA: please complete the challenge",
    "Error: rate limit reached",
    "429 Too Many Requests",
  ]) {
    assert.equal(runTier1Rules(webSearch, { isError: false, output: summary(text) }).pass, false, text);
  }

  const judge = parseJudgeJson('Here is my verdict:\n{"pass": true, "score": 0.9, "reason": "Grounded in cited docs."}');
  assert.deepEqual(judge, { pass: true, score: 0.9, reason: "Grounded in cited docs." });

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-evals-test-"));
  try {
    const mgr = createEvalsManager({ dataDir: tmp, home: tmp, projects: () => [] });
    const saved = await mgr.handle({
      op: "save",
      spec: {
        name: "Custom search grounding",
        match: { tools: ["search_web"] },
        rules: [{ kind: "not_error" }],
        judge: { enabled: true, sampleRate: 0.5, rubric: "Verify citations" },
      },
    });
    assert.ok(saved.specs.some((s) => s.name === "Custom search grounding" && s.judge.sampleRate === 0.5));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
