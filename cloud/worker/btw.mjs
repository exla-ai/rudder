// Quick `/btw` side questions in a side panel, answered without interrupting
// or mutating the running agent's session or workspace.

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stripAnsi } from "./logins.mjs";
import { ensureAntigravityTrust } from "./slash-commands.mjs";
import { recentConversation, userTask } from "./transcripts.mjs";

const QUESTION_MAX = 8_000;
const HISTORY_TURNS_MAX = 8;
const HISTORY_ITEM_MAX = 2_000;
const HISTORY_TOTAL_MAX = 6_000;
const CONTEXT_MESSAGES_MAX = 6;
const CONTEXT_ITEM_MAX = 1_500;
const CONTEXT_TOTAL_MAX = 6_000;
const GOAL_MAX = 1_500;
const BTW_TIMEOUT_MS = 90_000;
const VALID_MODEL = /^[A-Za-z0-9._:/[\]-]{1,120}$/;
const BACKENDS = ["claude", "codex", "antigravity", "opencode"];

const SYSTEM_INSTRUCTIONS =
  "You are answering a quick `/btw` side question for the developer while their main coding agent continues working. " +
  "Be concise, accurate, and practical. Format in GitHub-flavored Markdown and cite workspace file paths where relevant. " +
  "Do NOT modify any files or git/jj state.";

function clipText(value, max) {
  const text = String(value ?? "").trim();
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

function normalizeQuestion(question) {
  if (typeof question !== "string" || !question.trim()) {
    throw new Error("question is required");
  }
  const trimmed = question.trim();
  if (trimmed.length > QUESTION_MAX) {
    throw new Error(`question must be at most ${QUESTION_MAX} characters`);
  }
  return trimmed;
}

function normalizeHistory(history) {
  if (history === undefined || history === null) {
    return [];
  }
  if (!Array.isArray(history)) {
    throw new Error("history must be an array");
  }
  const items = [];
  for (const entry of history) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error("history entries must be objects");
    }
    if (entry.role !== "user" && entry.role !== "assistant") {
      throw new Error("history entries must have role 'user' or 'assistant'");
    }
    if (typeof entry.text !== "string") {
      throw new Error("history entries must include text");
    }
    const text = clipText(entry.text, HISTORY_ITEM_MAX);
    if (text) {
      items.push({ role: entry.role, text });
    }
  }
  const recent = items.slice(-HISTORY_TURNS_MAX);
  const kept = [];
  let chars = 0;
  for (let i = recent.length - 1; i >= 0; i -= 1) {
    const item = recent[i];
    if (chars + item.text.length > HISTORY_TOTAL_MAX && kept.length > 0) {
      break;
    }
    kept.unshift(item);
    chars += item.text.length;
  }
  return kept;
}

function readMainChatContext({ record, repoDir, home }) {
  const goal = clipText(userTask(record?.task || ""), GOAL_MAX);
  let messages = [];
  if (repoDir && record?.id && home) {
    try {
      const recent = recentConversation(repoDir, record.id, { home });
      messages = Array.isArray(recent?.messages) ? recent.messages : [];
    } catch {
      messages = [];
    }
  }
  if (!messages.length && Array.isArray(record?.turns)) {
    messages = record.turns
      .map((turn) => ({ role: "user", text: userTask(turn?.prompt || "") }))
      .filter((turn) => turn.text);
  }
  const relevant = messages
    .filter((m) => (m?.role === "user" || m?.role === "assistant") && typeof m.text === "string" && m.text.trim())
    .slice(-CONTEXT_MESSAGES_MAX)
    .map((m) => ({
      role: m.role === "user" ? "Developer" : "Main agent",
      text: clipText(m.text, CONTEXT_ITEM_MAX),
    }));

  const parts = [];
  if (goal) {
    parts.push(`Task / goal:\n${goal}`);
  }
  if (relevant.length) {
    const lines = relevant.map((m) => `${m.role}: ${m.text}`);
    parts.push(`Recent main chat:\n${lines.join("\n\n")}`);
  }
  return clipText(parts.join("\n\n"), CONTEXT_TOTAL_MAX);
}

/** Builds the grounded prompt sent to the one-shot `/btw` CLI invocation. */
export function buildBtwPrompt({ record, repoDir, home, question, history }) {
  const cleanQuestion = normalizeQuestion(question);
  const cleanHistory = normalizeHistory(history);
  const sections = [SYSTEM_INSTRUCTIONS];
  const mainContext = readMainChatContext({ record, repoDir, home });
  if (mainContext) {
    sections.push(`## Main Agent Context (Read-Only Reference)\n${mainContext}`);
  }
  if (cleanHistory.length) {
    const turns = cleanHistory
      .map((item) => `${item.role === "user" ? "Developer" : "Assistant"}: ${item.text}`)
      .join("\n\n");
    sections.push(`## Prior /btw Side-Panel Conversation\n${turns}`);
  }
  sections.push(`## Developer Side Question\n${cleanQuestion}`);
  return sections.join("\n\n");
}

function isExecutableFile(file) {
  try {
    return fs.statSync(file).isFile() && (fs.accessSync(file, fs.constants.X_OK), true);
  } catch {
    return false;
  }
}

/**
 * Wraps `[bin, ...args]` through `<cwd>.fork/enter` on Linux when present and
 * executable so read-only lookups see the agent's overlay workspace.
 */
export function wrapForkEnter(bin, args, cwd, platform = process.platform) {
  if (platform === "linux" && typeof cwd === "string" && cwd.trim()) {
    const normalized = cwd.length > 1 ? cwd.replace(/\/+$/, "") : cwd;
    const enter = `${normalized}.fork/enter`;
    if (isExecutableFile(enter)) {
      return { program: enter, args: [bin, ...args] };
    }
  }
  return { program: bin, args };
}

function resolveBinary(name, env) {
  if (name.includes("/")) {
    return isExecutableFile(name) ? name : null;
  }
  for (const dir of String(env.PATH || process.env.PATH || "").split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

function validModel(model) {
  const trimmed = typeof model === "string" ? model.trim() : "";
  return trimmed && trimmed !== "auto" && VALID_MODEL.test(trimmed) ? trimmed : null;
}

function readCodexVisibleSlugs(env, home) {
  const codexHome = env?.CODEX_HOME?.trim() || path.join(home || os.homedir(), ".codex");
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(codexHome, "models_cache.json"), "utf8"));
    return (parsed?.models ?? [])
      .filter((m) => typeof m?.slug === "string" && m.slug && m.slug !== "codex-auto-review" && m.visibility !== "hide")
      .map((m) => m.slug);
  } catch {
    return [];
  }
}

function parseVersionNums(text) {
  const m = /(\d+(?:[.-]\d+)*)/.exec(text);
  return m ? m[1].split(/[.-]/).map((n) => Number.parseInt(n, 10) || 0) : [];
}

function compareVersionsDesc(a, b) {
  const va = parseVersionNums(a);
  const vb = parseVersionNums(b);
  const len = Math.max(va.length, vb.length);
  for (let i = 0; i < len; i += 1) {
    const diff = (vb[i] ?? 0) - (va[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return a.localeCompare(b);
}

/**
 * Selects the cheapest, fastest model variant matching the backend and family
 * currently running (e.g. Haiku for Claude, Hydrogen Low for Gemini on
 * Antigravity, Luna for Codex, and Flash/Lite/Free within the active OpenCode
 * provider).
 */
export function cheapestBtwModel(backend, runningModel = null, { harnesses = null, env = process.env, home = os.homedir() } = {}) {
  const raw = validModel(runningModel);
  const harnessRow = Array.isArray(harnesses) ? harnesses.find((h) => h?.id === backend) : null;
  const listed = Array.isArray(harnessRow?.models)
    ? harnessRow.models.filter((m) => !m?.alias && validModel(m?.value)).map((m) => m.value)
    : [];

  if (backend === "claude") {
    if (raw && !raw.startsWith("claude-") && !["opus", "fable", "sonnet", "haiku", "opusplan", "default"].includes(raw.toLowerCase())) {
      if (raw.toLowerCase() === "morph/kimi") return "morph/deepseek";
      return raw;
    }
    const listedHaiku = listed.find((id) => /^claude-haiku-\d/i.test(id) && !id.includes("["));
    return listedHaiku || "haiku";
  }

  if (backend === "antigravity") {
    const lower = (raw || "").toLowerCase();
    if (lower.startsWith("claude-")) {
      const pickClaude = listed.find((id) => /^claude-.*haiku.*-low$/i.test(id))
        || listed.find((id) => /^claude-.*haiku/i.test(id))
        || listed.find((id) => /^claude-.*sonnet.*-low$/i.test(id))
        || listed.find((id) => /^claude-.*sonnet/i.test(id))
        || listed.find((id) => /^claude-.*-low$/i.test(id));
      if (pickClaude) return pickClaude;
      const ver = /^claude-(?:opus|fable|sonnet|haiku)-(\d+(?:-\d+)*)/i.exec(raw)?.[1];
      if (lower.includes("haiku")) return ver ? `claude-haiku-${ver}-low` : raw;
      return ver ? `claude-sonnet-${ver}-low` : "claude-sonnet-5-5-low";
    }
    if (lower.startsWith("gpt-") || /^o\d/.test(lower)) {
      const pickGpt = listed.find((id) => /^gpt-.*(?:luna|nano|mini).*-low$/i.test(id))
        || listed.find((id) => /^gpt-.*(?:luna|nano|mini)/i.test(id))
        || listed.find((id) => /^gpt-.*-low$/i.test(id));
      if (pickGpt) return pickGpt;
    }
    const major = /^gemini-(\d+(?:\.\d+)?)-/i.exec(raw || "")?.[1] || null;
    if (listed.length) {
      const pickGemini = (major && listed.find((id) => id.toLowerCase() === `gemini-${major}-hydrogen-low`))
        || listed.find((id) => /^gemini-.*-hydrogen-low$/i.test(id))
        || listed.find((id) => /^gemini-.*-hydrogen\b/i.test(id))
        || listed.find((id) => /^gemini-.*flash-lite/i.test(id))
        || listed.find((id) => /^gemini-.*flash.*-low$/i.test(id))
        || listed.find((id) => /^gemini-.*flash/i.test(id));
      if (pickGemini) return pickGemini;
    }
    const gemTier = /^gemini-(\d+(?:\.\d+)?)-(?:neon|carbon|hydrogen)\b/i.exec(raw || "");
    if (gemTier) return `gemini-${gemTier[1]}-hydrogen-low`;
    const gemLegacy = /^gemini-(\d+(?:\.\d+)?)-(?:pro|flash)\b/i.exec(raw || "");
    if (gemLegacy && Number.parseFloat(gemLegacy[1]) < 4) return `gemini-${gemLegacy[1]}-flash-lite`;
    return "gemini-4-hydrogen-low";
  }

  if (backend === "codex") {
    const slugs = listed.length ? listed : readCodexVisibleSlugs(env, home);
    if (slugs.length) {
      const codexTier = (slug) => {
        const s = slug.toLowerCase();
        if (/(?:^|-)luna(?:-|$)|(?:^|-)nano(?:-|$)/.test(s)) return 0;
        if (/(?:^|-)mini(?:-|$)/.test(s)) return 1;
        if (/(?:^|-)spark(?:-|$)|(?:^|-)terra(?:-|$)/.test(s)) return 2;
        if (/(?:^|-)sol(?:-|$)/.test(s)) return 3;
        return 4;
      };
      const sorted = [...slugs].sort((a, b) => codexTier(a) - codexTier(b) || compareVersionsDesc(a, b));
      return sorted[0];
    }
    const lower = (raw || "").toLowerCase();
    if (/^gpt-5\.6\b/.test(lower)) return "gpt-5.6-luna";
    if (/^o\d/.test(lower)) return "o4-mini";
    if (/^gpt-4/.test(lower)) return "gpt-4.1-mini";
    return "gpt-6-luna";
  }

  if (backend === "opencode") {
    const provider = raw && raw.includes("/") ? raw.slice(0, raw.indexOf("/")) : "opencode";
    const pool = listed.filter((id) => id.startsWith(`${provider}/`));
    if (pool.length) {
      const openTier = (id) => {
        const s = id.slice(provider.length + 1).toLowerCase();
        if (/haiku|hydrogen|luna|flash-lite|nano/.test(s)) return 0;
        if (s.endsWith("-free") && /flash|lightning|lite|mini|small|fast/.test(s)) return 0;
        if (/flash|lightning|lite|mini|small|fast/.test(s)) return 1;
        if (s.endsWith("-free")) return 2;
        if (/sonnet|terra|carbon/.test(s)) return 3;
        return 4;
      };
      const sorted = [...pool].sort((a, b) => openTier(a) - openTier(b) || compareVersionsDesc(a, b));
      return sorted[0];
    }
    if (provider === "anthropic") return "anthropic/claude-haiku-4-5";
    if (provider === "google" || provider === "gemini") return `${provider}/gemini-2.5-flash-lite`;
    if (provider === "openai") return "openai/gpt-4.1-mini";
    return raw;
  }

  return raw;
}

function buildBackendInvocation(backend, { prompt, model, cwd, env }) {
  const childEnv = { ...env };
  delete childEnv.CLAUDECODE;
  delete childEnv.RUDDER_AGY_HOOK;
  delete childEnv.RUDDER_AGY_MCP;

  if (backend === "antigravity") {
    const bin = resolveBinary(childEnv.RUDDER_AGY_BIN?.trim() || "agy", childEnv);
    if (!bin) return null;
    try {
      ensureAntigravityTrust(cwd, childEnv);
    } catch {
      // proceed if settings cannot be written
    }
    const chosen = validModel(model);
    const args = [
      "--dangerously-skip-permissions",
      "--disable-slash-commands",
      ...(chosen ? ["--model", chosen] : []),
      "-p",
      prompt,
    ];
    return { ...wrapForkEnter(bin, args, cwd), env: childEnv };
  }

  if (backend === "claude") {
    const bin = resolveBinary(childEnv.RUDDER_CLAUDE_BIN?.trim() || "claude", childEnv);
    if (!bin) return null;
    const chosen = validModel(model);
    const args = [
      "-p",
      "--no-session-persistence",
      "--tools",
      "Read,Grep,Glob",
      ...(chosen ? ["--model", chosen] : []),
      "--",
      prompt,
    ];
    return { ...wrapForkEnter(bin, args, cwd), env: childEnv };
  }

  if (backend === "codex") {
    const bin = resolveBinary(childEnv.RUDDER_CODEX_BIN?.trim() || "codex", childEnv);
    if (!bin) return null;
    const chosen = validModel(model);
    const args = [
      "exec",
      "--ephemeral",
      "--skip-git-repo-check",
      "-s",
      "read-only",
      "-c",
      'model_reasoning_effort="low"',
      ...(chosen ? ["-m", chosen] : []),
      prompt,
    ];
    return { ...wrapForkEnter(bin, args, cwd), env: childEnv };
  }

  if (backend === "opencode") {
    const bin = resolveBinary(childEnv.RUDDER_OPENCODE_BIN?.trim() || "opencode", childEnv);
    if (!bin) return null;
    const chosen = validModel(model);
    const args = [
      "run",
      ...(chosen && chosen.includes("/") ? ["-m", chosen] : []),
      prompt,
    ];
    return { ...wrapForkEnter(bin, args, cwd), env: childEnv };
  }

  return null;
}

function killProcessTree(child) {
  if (!child?.pid) return;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      // already exited
    }
  }
}

function runOneShot({ program, args, cwd, env, timeoutMs, signal }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error("request aborted"));
      return;
    }
    let child;
    try {
      child = spawn(program, args, {
        cwd,
        env,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      resolve({ code: -1, stdout: "", stderr: error instanceof Error ? error.message : String(error), timedOut: false });
      return;
    }
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      killProcessTree(child);
      child.stdout?.destroy();
      child.stderr?.destroy();
      reject(signal.reason instanceof Error ? signal.reason : new Error("request aborted"));
    };

    const timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      settled = true;
      cleanup();
      killProcessTree(child);
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve({ code: -1, stdout, stderr: stderr || `side question timed out after ${Math.round(timeoutMs / 1000)}s`, timedOut: true });
    }, timeoutMs);
    timer.unref?.();

    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ code: -1, stdout, stderr: error.message, timedOut: false });
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ code: code ?? -1, stdout, stderr, timedOut });
    });
  });
}

function resolveCwd(record, repoDir) {
  const preferred = record?.workspace?.path || repoDir || os.tmpdir();
  if (preferred && fs.existsSync(preferred)) {
    return preferred;
  }
  if (repoDir && fs.existsSync(repoDir)) {
    return repoDir;
  }
  return os.tmpdir();
}

/**
 * Answers a `/btw` side question in `record`'s workspace without touching the
 * live agent session or modifying files.
 */
export async function askBtw({
  record = null,
  home = os.homedir(),
  repoDir = null,
  question,
  history = [],
  harnesses = null,
  signal = undefined,
  env = process.env,
  envFor = null,
  timeoutMs = BTW_TIMEOUT_MS,
}) {
  const startedAt = Date.now();
  const cleanQuestion = normalizeQuestion(question);
  const cleanHistory = normalizeHistory(history);
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error("request aborted");
  }

  const preferredBackend = BACKENDS.includes(record?.backend) ? record.backend : "claude";
  const prompt = buildBtwPrompt({
    record,
    repoDir,
    home,
    question: cleanQuestion,
    history: cleanHistory,
  });

  const fake = env.RUDDER_FAKE_BTW_OUTPUT ?? process.env.RUDDER_FAKE_BTW_OUTPUT;
  if (typeof fake === "string" && fake !== "") {
    const chosenModel = cheapestBtwModel(preferredBackend, record?.model || null, { harnesses, env, home });
    return {
      answer: stripAnsi(fake).trim(),
      backend: preferredBackend,
      model: chosenModel,
      durationMs: Math.max(0, Date.now() - startedAt),
    };
  }

  const cwd = resolveCwd(record, repoDir);
  const candidates = [preferredBackend, ...BACKENDS.filter((item) => item !== preferredBackend)];
  const errors = [];

  for (const backend of candidates) {
    const backendEnv = typeof envFor === "function"
      ? envFor(backend, backend === preferredBackend ? (record?.account ?? "main") : "main")
      : env;
    const sourceModel = backend === preferredBackend ? (record?.model || null) : null;
    const model = cheapestBtwModel(backend, sourceModel, { harnesses, env: backendEnv, home });
    const invocation = buildBackendInvocation(backend, { prompt, model, cwd, env: backendEnv });
    if (!invocation) {
      continue;
    }
    const deadlineLeft = timeoutMs - (Date.now() - startedAt);
    if (deadlineLeft <= 0) {
      throw new Error(`side question timed out after ${Math.round(timeoutMs / 1000)}s`);
    }
    const result = await runOneShot({
      ...invocation,
      cwd,
      timeoutMs: deadlineLeft,
      signal,
    });
    const answer = stripAnsi(result.stdout || "").trim();
    if (result.code === 0 && answer) {
      return {
        answer,
        backend,
        model,
        durationMs: Math.max(0, Date.now() - startedAt),
      };
    }
    if (result.timedOut) {
      throw new Error(`side question timed out after ${Math.round(timeoutMs / 1000)}s`);
    }
    const detail = stripAnsi(result.stderr || result.stdout || "").trim().split("\n")[0];
    errors.push(`${backend}: ${detail || `exited ${result.code}`}`);
  }

  throw new Error(
    errors.length
      ? `Could not answer side question (${errors[0]})`
      : "No agent CLI is available on this machine to answer /btw questions.",
  );
}
