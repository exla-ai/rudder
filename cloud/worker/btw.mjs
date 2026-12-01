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
    return {
      answer: stripAnsi(fake).trim(),
      backend: preferredBackend,
      model: record?.model || null,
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
    const model = backend === preferredBackend ? (record?.model || null) : null;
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
