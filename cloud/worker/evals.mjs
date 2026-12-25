// Custom Evals engine for Rudder:
// - Tier 1 (deterministic, 0ms, free): rules on normalized tool calls & turns.
// - Tier 2 (optional, sampled LLM-as-judge): reuses `btw.mjs` cheapest model to
//   grade semantics (e.g. whether web_search results actually answered the query
//   and the agent grounded its reply in them).
// - Runs passively in the background from `home.mjs` without blocking agents.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { readTrackedTranscript, transcriptUnchanged } from "./transcripts.mjs";
import { askBtw } from "./btw.mjs";
import { clip, writeFileAtomic } from "./utils.mjs";

const MAX_RESULTS = 1500;
const MAX_JUDGE_QUEUE = 8;
const OBSERVE_DEBOUNCE_MS = 5000;
const TRACE_SCAN_INTERVAL_MS = 5 * 60_000;
const EVAL_TRANSCRIPT_LIMIT = 30;
const TRACE_TRANSCRIPT_LIMIT = 128;

export function trimEvalWatermarks(watermarks) {
  const byRun = new Map();
  for (const [key, time] of Object.entries(watermarks)) {
    const run = key.split("/", 2).join("/");
    const entries = byRun.get(run) ?? [];
    entries.push([key, time]);
    byRun.set(run, entries);
  }
  // Keep enough keys for both tool and turn checks in each run's window.
  const retained = [...byRun.values()].flatMap((entries) => entries.slice(-2 * EVAL_TRANSCRIPT_LIMIT));
  return Object.fromEntries(retained);
}

export const BUILTIN_EVALS = [
  {
    id: "web_search_worked",
    name: "Web search actually worked",
    description: "Checks that web search calls return real, non-blocked results with citations, and optionally grades whether the agent grounded its reply in them.",
    builtin: true,
    enabled: true,
    trigger: "tool_call",
    match: {
      tools: ["WebSearch", "web_search", "search_web", "google_search", "mcp__*__web_search", "mcp__*__search_web"],
    },
    rules: [
      { kind: "not_error", label: "Tool did not error" },
      { kind: "min_output_chars", value: 120, label: "Non-empty result (>=120 chars)" },
      {
        kind: "not_regex",
        // Results quote pages about CAPTCHAs, rate limits and access errors.
        // Only a line-start block or error notice means the search itself failed.
        pattern: String.raw`^[ \t]*(?:error:[ \t]+)?(?:${[
          String.raw`captcha(?=[ \t]*(?:$|[:!.\-]|(?:challenge[ \t]+)?(?:required|verification|blocked|failed|error|detected)\b))`,
          String.raw`(?:please[ \t]+)?verify you are human\b`,
          String.raw`access denied(?=[ \t]*(?:$|[.!:,;\-]|by\b|to\b|for\b|please\b))`,
          String.raw`403 forbidden(?=[ \t]*(?:$|[.!:,;\-]))`,
          String.raw`429 too many(?:[ \t]+requests?)?(?=[ \t]*(?:$|[.!:,;\-]))`,
          String.raw`rate[ -]limit(?:ed|[ \t]+(?:exceeded|reached))(?=[ \t]*(?:$|[.!:,;\-]|please\b|try\b|wait\b|retry\b))`,
          String.raw`no results found(?=[ \t]*(?:$|[.!:,;\-]|for\b))`,
        ].join("|")})`,
        flags: "im",
        label: "Not blocked by CAPTCHA / 403 / rate limit",
      },
      { kind: "regex", pattern: "https?://[^\\s)]+", label: "Contains citation URL" },
    ],
    judge: {
      enabled: true,
      sampleRate: 0.35,
      includeNextAssistantTurn: true,
      rubric: "Check two things: (1) Did the web search return relevant, factual information for the query? (2) Did the agent's next reply actually ground itself in those results rather than ignoring them or guessing?",
    },
  },
  {
    id: "no_silent_tool_failure",
    name: "No silent tool failures",
    description: "Catches tool calls that reported success (isError=false) while their output shows HTTP 5xx, auth expiry, or permission errors.",
    builtin: true,
    enabled: true,
    trigger: "tool_call",
    match: { tools: ["*"] },
    rules: [
      {
        kind: "not_regex",
        // Command output can be source code, search results, or documentation.
        // Match diagnostics where the tool actually reports a failure.
        pattern: String.raw`^[ \t]*(?:${[
          String.raw`(?:HTTP(?:/\d(?:\.\d)?)?[ \t]+)?(?:401[ \t]+Unauthorized|403[ \t]+Forbidden)`,
          String.raw`HTTP(?:/\d(?:\.\d)?)?[ \t]+5\d\d`,
          String.raw`(?:Error:[ \t]+(?:connect[ \t]+)?)?ECONNREFUSED`,
          // Not a walk into what the kernel keeps from every user (/proc/<pid>/,
          // lost+found), non-fatal `ls:` directory listing permissions, or
          // `rsync: [receiver] mkstemp ...` temp-file permission diagnostics.
          String.raw`(?!(?:[^\r\n]*(?:/proc/\d+/|lost\+found)|(?:(?:/usr)?/bin/)?ls:[ \t]+|(?:(?:/usr)?/bin/)?rsync:[ \t]+(?:\[[^\]]+\][ \t]+)?mkstemp\b))(?:[\w./-]+:[ \t]+[^\r\n]*:[ \t]+)?permission denied`,
          String.raw`(?:error:[ \t]+)?token expired`,
          String.raw`curl:[ \t]+\(\d+\)[ \t]+The requested URL returned error:[ \t]+(?:401|403|5\d\d)`,
        ].join("|")})\b`,
        flags: "im",
        label: "No hidden HTTP 5xx / auth / permission failure",
      },
    ],
    judge: { enabled: false, sampleRate: 0, includeNextAssistantTurn: false, rubric: "" },
  },
  {
    id: "verified_before_claiming_done",
    name: "Verified after edits",
    description: "When an agent edits files and claims tests/build passed, verifies a passing command actually ran after the last edit.",
    builtin: true,
    enabled: true,
    trigger: "turn_end",
    match: { tools: ["*"] },
    rules: [{ kind: "command_after_edit", label: "Passing command ran after last file edit" }],
    judge: { enabled: false, sampleRate: 0, includeNextAssistantTurn: false, rubric: "" },
  },
];

function globToRegex(pattern) {
  const escaped = String(pattern || "").replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`, "i");
}

export function matchesToolName(toolName, patterns) {
  if (!toolName) return false;
  if (!Array.isArray(patterns) || !patterns.length) return true;
  return patterns.some((p) => p === "*" || globToRegex(p).test(toolName));
}

export function evaluateRule(rule, ctx) {
  const output = String(ctx.output || "");
  if (rule.kind === "not_error") {
    return ctx.isError ? { pass: false, reason: "Tool call returned isError=true" } : { pass: true };
  }
  if (rule.kind === "min_output_chars") {
    const min = Number(rule.value) || 1;
    return output.length >= min
      ? { pass: true }
      : { pass: false, reason: `Output too short (${output.length} < ${min} chars)` };
  }
  if (rule.kind === "regex") {
    try {
      const re = new RegExp(String(rule.pattern || ""), String(rule.flags || ""));
      return re.test(output)
        ? { pass: true }
        : { pass: false, reason: `Output did not match required pattern (${rule.label || rule.pattern})` };
    } catch {
      return { pass: true };
    }
  }
  if (rule.kind === "not_regex") {
    try {
      const re = new RegExp(String(rule.pattern || ""), String(rule.flags || ""));
      const m = re.exec(output);
      return m
        ? { pass: false, reason: `Matched failure pattern "${m[0]}" (${rule.label || rule.pattern})` }
        : { pass: true };
    } catch {
      return { pass: true };
    }
  }
  if (rule.kind === "command_after_edit") {
    const claimed = /\b(?:tests?\s+pass(?:ed)?|all\s+tests?\s+pass|build\s+succeeded|verified\s+clean|0\s+errors)\b/i.test(ctx.assistantText || "");
    if (!claimed || !ctx.hadEdit) return { pass: true };
    return ctx.commandAfterEdit
      ? { pass: true }
      : { pass: false, reason: "Agent claimed verification/tests passed without a passing command after its last edit" };
  }
  return { pass: true };
}

export function runTier1Rules(spec, ctx) {
  for (const rule of spec.rules || []) {
    const res = evaluateRule(rule, ctx);
    if (!res.pass) {
      return { pass: false, score: 0, stage: "rule", failedRule: rule.label || rule.kind, reason: res.reason };
    }
  }
  return { pass: true, score: 1, stage: "rule", failedRule: null, reason: "All deterministic rules passed" };
}

// Programs whose output is what they read: a file's lines, a listing or a count.
const SHELL_READERS = new Set(["cat", "head", "tail", "cut", "grep", "egrep", "fgrep", "rg", "ls", "wc", "sort", "uniq", "nl", "tac", "tr", "column", "jq", "stat", "file"]);

/** Whether a Bash command, as its transcript shows it (one line, clipped with
 * "…"), runs only programs that print what they read, as Read does. A clipped
 * command, a substitution or a here-document can run anything, so it does not
 * count. Neither does `echo x` or `cd x y`: joined lines read as their
 * arguments. */
export function shellOnlyReads(command) {
  if (/\$\(|`|<\(|>\(|<<|…$/.test(command)) return false;
  const segments = [[]];
  let word = null;
  let quote = null;
  let redirect = false;
  const endWord = () => {
    if (word === null) return;
    if (!redirect) segments.at(-1).push(word);
    // `> file` and `2>&1` name no program: an operator alone takes the next word.
    redirect = redirect && /[<>&]$/.test(word);
    word = null;
  };
  for (let i = 0; i < command.length; i += 1) {
    const c = command[i];
    if (quote) {
      if (c === quote) quote = null;
      else word += c === "\\" && quote === '"' ? command[++i] ?? "" : c;
    } else if (c === "'" || c === '"') {
      quote = c;
      word ??= "";
    } else if (c === "\\") {
      word = (word ?? "") + (command[++i] ?? "");
    } else if (c === ">" || c === "<") {
      if (word !== null && !/^\d+$/.test(word)) endWord();
      word = (word ?? "") + c;
      while (/[<>&\d-]/.test(command[i + 1] ?? "")) word += command[++i];
      redirect = true;
    } else if (c === "|" || c === ";" || c === "&" || c === "\n") {
      endWord();
      redirect = false;
      segments.push([]);
    } else if (/\s/.test(c)) {
      endWord();
    } else {
      word = (word ?? "") + c;
    }
  }
  if (quote) return false;
  endWord();
  // Leading `NAME=value` words set variables; the next word is the program.
  const programs = segments.map((words) => {
    const at = words.findIndex((w) => !/^[A-Za-z_]\w*=/.test(w));
    return at === -1 ? [] : words.slice(at);
  });
  return programs.some((words) => words.length) && programs.every((words) => {
    if (!words.length) return true;
    const name = words[0].replace(/^\/(?:usr\/)?bin\//, "");
    if (name === "cd") return words.length <= 2;
    if (name === "sed") return words.includes("-n") && !words.some((w) => /^-[a-zA-Z]*i|^--in-place/.test(w));
    return SHELL_READERS.has(name);
  });
}

export function evaluateToolCall(spec, ctx) {
  if (!matchesToolName(ctx.toolName, spec.match?.tools)) return null;
  const silentFailure = spec.id === "no_silent_tool_failure";
  // Explicit errors are already visible, and file reads return file contents,
  // whether by Read or by a Bash command that only reads. Only Claude's Bash
  // input is the whole command: Codex code mode shows a script's first one.
  if (silentFailure && (ctx.isError || /^(?:read|read_file|readfile|view_file|viewfile)$/i.test(ctx.toolName) ||
    (ctx.toolName === "Bash" && shellOnlyReads(String(ctx.input ?? ""))))) return null;

  const result = runTier1Rules(spec, ctx);
  // Omit routine short successes from the stats. A complete diagnostic such
  // as "403 Forbidden" can also be short, so check the rules first.
  if (silentFailure && result.pass && ctx.output.length < 20) return null;
  return result;
}

export function parseJudgeJson(text) {
  const raw = String(text || "").trim();
  const match = raw.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    const obj = JSON.parse(match[0]);
    if (typeof obj.pass !== "boolean") return null;
    const score = typeof obj.score === "number" ? Math.max(0, Math.min(1, obj.score)) : (obj.pass ? 1 : 0);
    return {
      pass: obj.pass,
      score,
      reason: String(obj.reason || (obj.pass ? "Judge passed" : "Judge failed")).slice(0, 300),
    };
  } catch {
    return null;
  }
}

export function createEvalsManager({
  dataDir,
  home,
  projects,
  env = process.env,
  log = () => {},
  onAlert = null,
  traceEnabled = null,
  onTrace = null,
  onTraceScan = null,
}) {
  const specsFile = path.join(dataDir, "specs.json");
  const resultsFile = path.join(dataDir, "results.jsonl");
  const watermarksFile = path.join(dataDir, "watermarks.json");

  let observeTimer = null;
  let pendingSnapshots = null;
  let observing = false;
  let nextTraceScan = 0;
  // The chats the last scan graded, each with what its transcript read
  // depended on: a chat is read again once any of that changes. Holds only
  // the chats of that scan, under the specs it graded with.
  let graded = new Map(); // "workspaceId/runId" -> { dir, status, deps }
  let gradedSpecs = null;
  let judgeRunning = false;
  const judgeQueue = [];

  function loadSpecs() {
    let custom = [];
    try {
      const parsed = JSON.parse(fs.readFileSync(specsFile, "utf8"));
      if (Array.isArray(parsed?.specs)) custom = parsed.specs;
    } catch {
      custom = [];
    }
    const byId = new Map();
    for (const b of BUILTIN_EVALS) byId.set(b.id, structuredClone(b));
    for (const c of custom) {
      if (!c || typeof c !== "object" || !c.id) continue;
      const base = byId.get(c.id);
      byId.set(c.id, base ? { ...base, ...c, builtin: true } : { ...c, builtin: false });
    }
    return [...byId.values()];
  }

  function saveSpecs(specs) {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    writeFileAtomic(specsFile, `${JSON.stringify({ version: 1, specs }, null, 2)}\n`, 0o600);
  }

  function loadWatermarks() {
    try {
      const parsed = JSON.parse(fs.readFileSync(watermarksFile, "utf8"));
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }

  function saveWatermarks(map) {
    writeFileAtomic(watermarksFile, `${JSON.stringify(trimEvalWatermarks(map), null, 2)}\n`, 0o600);
  }

  function readResults(limit = 200) {
    let text = "";
    try {
      text = fs.readFileSync(resultsFile, "utf8");
    } catch {
      return [];
    }
    const lines = text.split("\n").filter(Boolean);
    const out = [];
    for (let i = Math.max(0, lines.length - limit); i < lines.length; i += 1) {
      try {
        out.push(JSON.parse(lines[i]));
      } catch { /* skip */ }
    }
    return out.reverse();
  }

  // Rows get their time as they are written: the self-RSI monitor reads only
  // rows newer than the last one it saw, and a judge can write during a scan.
  function appendResults(entries) {
    if (!entries.length) return;
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const rows = readResults(MAX_RESULTS).reverse();
    const first = rows.length;
    const ts = Date.now();
    for (const entry of entries) rows.push({ ...entry, ts });
    writeFileAtomic(resultsFile, `${rows.slice(-MAX_RESULTS).map((r) => JSON.stringify(r)).join("\n")}\n`, 0o600);

    // Emit rolling drop alert if pass rate over last 10 runs of this eval falls below 80%.
    if (!onAlert) return;
    for (let i = first; i < rows.length; i += 1) {
      const entry = rows[i];
      if (entry.pass) continue;
      const recent = rows.slice(Math.max(0, i + 1 - MAX_RESULTS), i + 1).filter((r) => r.evalId === entry.evalId).slice(-10);
      if (recent.length >= 5) {
        const passed = recent.filter((r) => r.pass).length;
        const rate = passed / recent.length;
        if (rate < 0.8) {
          onAlert({
            evalId: entry.evalId,
            passRate: Math.round(rate * 100),
            window: recent.length,
            reason: entry.reason,
            project: entry.project,
            runId: entry.runId,
          });
        }
      }
    }
  }

  async function drainJudgeQueue() {
    if (judgeRunning || !judgeQueue.length) return;
    judgeRunning = true;
    try {
      while (judgeQueue.length) {
        const job = judgeQueue.shift();
        const started = Date.now();
        try {
          const prompt = [
            "You are a strict, concise eval judge. Grade the tool call / agent turn below against the rubric.",
            `Rubric: ${job.spec.judge.rubric}`,
            job.input ? `Tool input:\n${clip(job.input, 600)}` : "",
            job.output ? `Tool output:\n${clip(job.output, 1400)}` : "",
            job.assistantText ? `Agent reply:\n${clip(job.assistantText, 1200)}` : "",
            'Respond with ONLY a single JSON object: {"pass": true|false, "score": 0.0-1.0, "reason": "one short sentence"}',
          ].filter(Boolean).join("\n\n");

          const res = await askBtw(job.projectDir, job.runId, {
            question: prompt,
            history: [],
            env,
            home,
          });
          const verdict = parseJudgeJson(res?.answer);
          if (verdict) {
            appendResults([{
              ...job.baseEntry,
              id: `evr_${crypto.randomBytes(4).toString("hex")}`,
              pass: verdict.pass,
              score: verdict.score,
              stage: "judge",
              failedRule: verdict.pass ? null : "llm_judge",
              reason: verdict.reason,
              judgeMs: Date.now() - started,
            }]);
          }
        } catch (error) {
          log(`evals: judge ${job.spec.id} failed: ${error.message}`);
        }
      }
    } finally {
      judgeRunning = false;
    }
  }

  async function scanSnapshots() {
    if (observing || !pendingSnapshots) return;
    observing = true;
    const snapshots = pendingSnapshots;
    pendingSnapshots = null;
    const traceDue = onTrace && Date.now() >= nextTraceScan;
    const scanTrace = traceDue && traceEnabled?.();
    if (traceDue) nextTraceScan = Date.now() + TRACE_SCAN_INTERVAL_MS;
    const results = [];
    try {
      const specs = loadSpecs().filter((s) => s.enabled);
      if (!specs.length && !scanTrace) return;
      const toolSpecs = specs.filter((s) => s.trigger === "tool_call");
      const turnSpecs = specs.filter((s) => s.trigger === "turn_end");
      const watermarks = loadWatermarks();
      let wmDirty = false;
      const specsKey = JSON.stringify(specs);
      const known = specsKey === gradedSpecs ? graded : new Map();
      const read = new Map();

      for (const snap of snapshots) {
        if (!snap || snap.status === "cloning" || (snap.coordinator && !scanTrace)) continue;
        const project = projects().find((p) => p.workspaceId === snap.workspaceId);
        if (!project?.dir) continue;

        const agents = snap.agents || [];
        const limit = scanTrace ? agents.length : Math.min(agents.length, 12);
        for (let index = 0; index < limit; index += 1) {
          const agent = agents[index];
          if (!agent?.id) continue;
          await setImmediate();
          const chat = `${snap.workspaceId}/${agent.id}`;
          const last = known.get(chat);
          if (!scanTrace && last && last.dir === project.dir && last.status === agent.status && transcriptUnchanged(last.deps)) {
            read.set(chat, last);
            continue;
          }
          let transcript;
          let deps;
          try {
            ({ transcript, deps } = readTrackedTranscript(project.dir, agent.id, { limit: scanTrace ? TRACE_TRANSCRIPT_LIMIT : EVAL_TRANSCRIPT_LIMIT, home }));
          } catch {
            // A run can close or change while its project snapshot is in flight.
            if (scanTrace) onTrace({ snapshot: snap, agent, messages: null });
            continue;
          }
          if (scanTrace) onTrace({
            snapshot: snap, agent, messages: transcript.messages, earlier: Boolean(transcript.earlier), projectDir: project.dir,
          });
          if (snap.coordinator || index >= 12) continue;
          read.set(chat, { dir: project.dir, status: agent.status, deps });
          if (!transcript.messages?.length) continue;
          // Trace scans run less often and need a wider window. Grading older
          // messages would replay evals whose watermarks have already expired.
          const messages = transcript.messages.slice(-EVAL_TRANSCRIPT_LIMIT);

          for (let i = 0; i < messages.length; i += 1) {
            const msg = messages[i];
            if (msg.role !== "tool" || !msg.tool?.name) continue;
            // The transcript can expose a call before its result. Leave it for the next scan.
            if (msg.tool.output == null) continue;
            const wmKey = `${snap.workspaceId}/${agent.id}/${msg.id || i}`;
            if (watermarks[wmKey]) continue;

            const output = typeof msg.tool.output === "string" ? msg.tool.output : JSON.stringify(msg.tool.output);
            const input = typeof msg.tool.input === "string" ? msg.tool.input : JSON.stringify(msg.tool.input || "");
            const nextAssistant = messages.slice(i + 1).find((m) => m.role === "assistant" && String(m.text || "").trim());

            for (const spec of toolSpecs) {
              const tier1 = evaluateToolCall(spec, {
                toolName: msg.tool.name,
                isError: Boolean(msg.tool.isError),
                output,
                input,
                assistantText: nextAssistant?.text || "",
              });
              if (!tier1) continue;
              const baseEntry = {
                evalId: spec.id,
                evalName: spec.name,
                workspaceId: snap.workspaceId,
                project: snap.name,
                runId: agent.id,
                messageId: msg.id || String(i),
                toolName: msg.tool.name,
                backend: agent.backend || "unknown",
                model: agent.model || null,
                snippet: { input: clip(input, 200), output: clip(output, 260) },
              };

              if (!tier1.pass) {
                results.push({ ...baseEntry, id: `evr_${crypto.randomBytes(4).toString("hex")}`, ...tier1, judgeMs: 0 });
              } else if (spec.judge?.enabled && Math.random() <= (Number(spec.judge.sampleRate) || 0) && judgeQueue.length < MAX_JUDGE_QUEUE) {
                if (!spec.judge.includeNextAssistantTurn || nextAssistant) {
                  judgeQueue.push({
                    spec,
                    projectDir: project.dir,
                    runId: agent.id,
                    input,
                    output,
                    assistantText: nextAssistant?.text || "",
                    baseEntry,
                  });
                } else {
                  results.push({ ...baseEntry, id: `evr_${crypto.randomBytes(4).toString("hex")}`, ...tier1, judgeMs: 0 });
                }
              } else {
                results.push({ ...baseEntry, id: `evr_${crypto.randomBytes(4).toString("hex")}`, ...tier1, judgeMs: 0 });
              }
            }

            watermarks[wmKey] = Date.now();
            wmDirty = true;
          }

          // Turn-end checks (e.g. verified_before_claiming_done)
          if (turnSpecs.length && (agent.status === "done" || agent.status === "review" || agent.status === "waiting")) {
            const lastAssistant = messages.findLast((m) => m.role === "assistant" && String(m.text || "").trim());
            if (lastAssistant) {
              const turnKey = `${snap.workspaceId}/${agent.id}/turn/${lastAssistant.id || lastAssistant.ts || ""}`;
              if (!watermarks[turnKey]) {
                let lastEditIdx = -1;
                let lastPassCmdIdx = -1;
                messages.forEach((m, idx) => {
                  if (m.role !== "tool") return;
                  const n = String(m.tool?.name || "");
                  if (/^(?:edit|write|replace|multi_replace)/i.test(n)) lastEditIdx = idx;
                  if (/^(?:bash|run_command|exec|shell)/i.test(n) && !m.tool?.isError) lastPassCmdIdx = idx;
                });
                for (const spec of turnSpecs) {
                  const tier1 = runTier1Rules(spec, {
                    assistantText: lastAssistant.text,
                    hadEdit: lastEditIdx >= 0,
                    commandAfterEdit: lastPassCmdIdx > lastEditIdx,
                  });
                  if (!tier1.pass) {
                    results.push({
                      id: `evr_${crypto.randomBytes(4).toString("hex")}`,
                      evalId: spec.id,
                      evalName: spec.name,
                      workspaceId: snap.workspaceId,
                      project: snap.name,
                      runId: agent.id,
                      messageId: lastAssistant.id || "",
                      toolName: "turn_end",
                      backend: agent.backend || "unknown",
                      model: agent.model || null,
                      snippet: { input: "", output: clip(lastAssistant.text, 260) },
                      ...tier1,
                      judgeMs: 0,
                    });
                  }
                }
                watermarks[turnKey] = Date.now();
                wmDirty = true;
              }
            }
          }
        }
      }

      if (scanTrace) {
        onTraceScan?.();
      }
      appendResults(results);
      if (wmDirty) saveWatermarks(watermarks);
      graded = read;
      gradedSpecs = specsKey;
      if (judgeQueue.length) void drainJudgeQueue();
    } catch (error) {
      log(`evals: scan failed: ${error.message}`);
    } finally {
      observing = false;
      if (pendingSnapshots) armScan();
    }
  }

  function armScan() {
    if (observeTimer) return;
    observeTimer = setTimeout(() => {
      observeTimer = null;
      void scanSnapshots();
    }, OBSERVE_DEBOUNCE_MS);
    observeTimer.unref?.();
  }

  function observeProjects(projectSnapshots) {
    pendingSnapshots = projectSnapshots;
    armScan();
  }

  function summary() {
    const specs = loadSpecs();
    const results = readResults(400);
    const statsByEval = {};
    for (const s of specs) statsByEval[s.id] = { total: 0, passed: 0, failed: 0, passRate: null };
    for (const r of results) {
      const st = statsByEval[r.evalId] ?? (statsByEval[r.evalId] = { total: 0, passed: 0, failed: 0, passRate: null });
      st.total += 1;
      if (r.pass) st.passed += 1;
      else st.failed += 1;
    }
    for (const st of Object.values(statsByEval)) {
      st.passRate = st.total ? Math.round((st.passed / st.total) * 100) : null;
    }
    return {
      specs: specs.map((s) => ({ ...s, stats: statsByEval[s.id] })),
      results: results.slice(0, 80),
      judgeQueueSize: judgeQueue.length,
    };
  }

  async function handle(params = {}) {
    const op = String(params.op || "summary");
    if (op === "summary") return summary();
    if (op === "save") {
      const raw = params.spec;
      if (!raw || typeof raw !== "object") throw new Error("spec is required");
      const id = String(raw.id || "").trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "_").slice(0, 64)
        || `eval_${crypto.randomBytes(3).toString("hex")}`;
      const specs = loadSpecs();
      const idx = specs.findIndex((s) => s.id === id);
      const next = {
        id,
        name: String(raw.name || id).trim().slice(0, 100),
        description: String(raw.description || "").trim().slice(0, 300),
        builtin: idx >= 0 ? Boolean(specs[idx].builtin) : false,
        enabled: raw.enabled !== false,
        trigger: raw.trigger === "turn_end" ? "turn_end" : "tool_call",
        match: { tools: Array.isArray(raw.match?.tools) && raw.match.tools.length ? raw.match.tools.map(String) : ["*"] },
        rules: Array.isArray(raw.rules) ? raw.rules : [],
        judge: {
          enabled: Boolean(raw.judge?.enabled),
          sampleRate: Math.max(0, Math.min(1, Number(raw.judge?.sampleRate ?? 0.35))),
          includeNextAssistantTurn: raw.judge?.includeNextAssistantTurn !== false,
          rubric: String(raw.judge?.rubric || "").slice(0, 1000),
        },
      };
      if (idx >= 0) specs[idx] = next;
      else specs.push(next);
      saveSpecs(specs);
      return summary();
    }
    if (op === "toggle") {
      const specs = loadSpecs();
      const hit = specs.find((s) => s.id === params.id);
      if (!hit) throw new Error("Eval not found");
      hit.enabled = Boolean(params.enabled);
      if (params.sampleRate !== undefined && hit.judge) {
        hit.judge.sampleRate = Math.max(0, Math.min(1, Number(params.sampleRate) || 0));
      }
      if (params.judgeEnabled !== undefined && hit.judge) {
        hit.judge.enabled = Boolean(params.judgeEnabled);
      }
      saveSpecs(specs);
      return summary();
    }
    if (op === "delete") {
      const specs = loadSpecs().filter((s) => s.id !== params.id || s.builtin);
      saveSpecs(specs);
      return summary();
    }
    throw new Error(`Unknown evals op: ${op}`);
  }

  return { observeProjects, summary, handle };
}
