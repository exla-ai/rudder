// ---------------------------------------------------------------------------
// The launch-goal convention. Every agent Rudder spawns is prompted with a clear
// OBJECTIVE plus an explicit verifiable SUCCESS / stopping condition. Do not
// launch a process with a leading `/goal` slash command or a literal `Goal:`
// header: Claude Code can parse goal-looking launch text as a goal condition and
// reject a long worker brief. Runtime user-typed `/goal` forwarding is handled elsewhere.
// Launch prompts lead with:
//
//   Objective: <objective>
//   Done when: <success condition>
//
//   <full task details / context>
//
// This module is the single canonical formatter (formatGoalPrompt) plus the
// derived-default helpers used wherever a worker prompt is built.
// ---------------------------------------------------------------------------

// Used when the planner/caller did not supply an explicit success condition.
export const DEFAULT_SUCCESS = "the task is implemented and works as asked";
export const DEFAULT_SHIP_SUCCESS = "the change is verified, shipped, and confirmed live";

export type PromptMode = "Answer" | "Build" | "Ship";

// Keep the launch goal lines under the backend's slash-command limit too, because
// legacy prompts can still be recovered from `/goal` and because users can forward
// `/goal` manually. Mirrors `MAX_GOAL_LINE_CHARS` / `cap_goal_line` in native/src/tasks.rs.
export const MAX_GOAL_LINE_CHARS = 3000;

const EDIT_TARGETS = new Set([
  "edit", "edits", "change", "changes", "modify", "modifications", "write", "touch",
]);
const EDIT_QUALIFIERS = new Set(["any", "code", "file", "files"]);
const SHIP_NEGATION_TARGETS = new Set([
  "ship", "shipping", "deploy", "deploying", "redeploy", "redeploying",
  "release", "releasing", "publish", "publishing", "push", "pushing",
]);
const NEGATORS = new Set(["no", "without", "never", "don't", "dont"]);
const GREETING_SINGLE = new Set([
  "hello", "hi", "hey", "yo", "hiya", "sup", "thanks", "thx", "ok", "okay",
  "alright", "sure", "so", "well", "wait", "also", "and", "then", "now",
  "just", "btw", "actually", "hmm", "um", "uh",
]);
const GREETING_MULTI: ReadonlyArray<readonly string[]> = [
  ["good", "morning"], ["good", "afternoon"], ["good", "evening"],
  ["thank", "you"], ["quick", "question"],
];
const POLITE_SINGLE = new Set(["please", "pls", "let's", "lets"]);
const POLITE_MULTI: ReadonlyArray<readonly string[]> = [
  ["i", "need", "you", "to"], ["i", "want", "you", "to"],
  ["i'd", "like", "you", "to"], ["id", "like", "you", "to"],
  ["go", "ahead", "and"],
  ["i", "need", "to"], ["i", "want", "to"],
  ["we", "need", "to"], ["we", "should"],
  ["can", "you"], ["could", "you"], ["would", "you"], ["will", "you"],
  ["can", "u"], ["could", "u"], ["would", "u"],
  ["can", "we"], ["could", "we"], ["would", "we"],
  ["help", "me"], ["try", "to"],
];
const POST_POLITE_FILLERS = new Set(["just", "now", "also"]);
const QUESTION_LEADS = new Set([
  "why", "how", "what", "what's", "whats", "when", "where", "who", "who's", "whos",
  "which", "is", "isn't", "isnt", "are", "aren't", "arent", "was", "wasn't", "wasnt",
  "were", "weren't", "werent", "did", "didn't", "didnt", "does", "doesn't", "doesnt",
  "has", "hasn't", "hasnt", "have", "haven't", "havent", "had", "hadn't", "hadnt",
  "am", "any", "status",
]);
const DO_QUESTION_SUBJECTS = new Set([
  "you", "u", "we", "i", "they", "it", "this", "that", "these", "those",
]);
const READ_ONLY_VERBS = new Set([
  "answer", "audit", "check", "compare", "confirm", "describe", "diagnose",
  "explain", "find", "grep", "inspect", "investigate", "list", "look", "read",
  "report", "review", "search", "show", "summarize", "tell", "trace", "verify",
]);
const NOUN_MARKERS = new Set([
  "the", "a", "an", "this", "that", "these", "those", "my", "our", "your",
  "its", "their", "his", "her", "each", "every", "any", "some", "of", "about",
  "during", "after", "before", "since", "latest", "last", "current", "existing",
  "previous",
]);
const SHIP_VERBS = new Set([
  "ship", "deploy", "redeploy", "release", "publish", "rollout", "push",
]);
const BUILD_VERBS = new Set([
  "add", "build", "change", "clean", "cleanup", "commit", "configure", "convert",
  "create", "debug", "delete", "disable", "document", "edit", "enable", "extract",
  "fix", "implement", "improve", "install", "integrate", "make", "merge", "migrate",
  "modify", "move", "optimize", "patch", "port", "refactor", "remove", "rename",
  "repair", "replace", "resolve", "revert", "rewrite", "scaffold", "setup",
  "simplify", "split", "support", "switch", "update", "upgrade", "wire", "write",
]);
const SHIP_PHRASES: ReadonlyArray<readonly string[]> = [
  ["cut", "a", "release"], ["do", "a", "release"], ["make", "a", "release"],
  ["do", "a", "deploy"], ["run", "a", "deploy"],
  ["roll", "out"], ["cut", "release"], ["push", "live"],
];
const BUILD_PHRASES: ReadonlyArray<readonly string[]> = [
  ["make", "a", "change"], ["do", "a", "refactor"],
  ["set", "up"], ["clean", "up"], ["wire", "up"], ["hook", "up"],
  ["rip", "out"], ["swap", "out"], ["turn", "on"], ["turn", "off"],
  ["make", "changes"],
];

/**
 * Deterministic prompt-intent classifier, mirrored 1:1 in native/src/tasks.rs
 * (`classify_prompt_mode`).
 * - Answer: greetings, status checks, questions, or read-only/no-edit requests.
 * - Ship: asks to ship/deploy/release/publish, OR tier1AutoShip is enabled on a
 *   code-change task (unless shipping is explicitly forbidden).
 * - Build: implementation/fix/refactor task without auto-ship.
 */
export function classifyPromptMode(
  task: string,
  options?: { tier1AutoShip?: boolean },
): PromptMode {
  const cleaned = stripGoalBoilerplate(task).replace(/\u2019/g, "'").trim().toLowerCase();
  if (!cleaned) {
    return "Answer";
  }
  const allTokens = tokenize(cleaned);
  if (allTokens.length === 0 || hasReadOnlyGuard(allTokens)) {
    return "Answer";
  }
  const shipForbidden = hasNoShipGuard(allTokens);
  let hasBuild = false;
  let hasShip = false;
  for (const clause of splitClauses(cleaned)) {
    const result = classifyClause(clause.text, clause.endsWithQuestion, shipForbidden);
    if (result.hasShip) hasShip = true;
    if (result.hasBuild) hasBuild = true;
  }
  if (!shipForbidden && hasShip) {
    return "Ship";
  }
  if (hasBuild) {
    return options?.tier1AutoShip && !shipForbidden ? "Ship" : "Build";
  }
  return "Answer";
}

function stripGoalBoilerplate(task: string): string {
  const lines = task.trimStart().split(/\r?\n/);
  if (lines.length === 0) return "";
  const first = lines[0].trim();
  const isGoal = /^\/goal(?:\s+|$)/i.test(first) || /^(?:objective|goal):/i.test(first);
  if (!isGoal) return task;
  const heading = first.replace(/^\/goal(?:\s+|$)/i, "").replace(/^(?:objective|goal):/i, "").trim();
  const rest = lines.slice(1);
  if (rest.length > 0 && /^done when:/i.test(rest[0].trim())) {
    rest.shift();
  }
  return [heading, ...rest].filter((line) => line.trim().length > 0).join("\n");
}

function tokenize(text: string): string[] {
  const out: string[] = [];
  let start = -1;
  for (let i = 0; i <= text.length; i += 1) {
    const code = i < text.length ? text.charCodeAt(i) : 0;
    const isWord =
      (code >= 97 && code <= 122) ||
      (code >= 48 && code <= 57) ||
      code === 95 ||
      code === 39;
    if (isWord) {
      if (start < 0) start = i;
    } else if (start >= 0) {
      const token = text.slice(start, i).replace(/^'+|'+$/g, "");
      if (token) out.push(token);
      start = -1;
    }
  }
  return out;
}

function matchesAt(tokens: readonly string[], index: number, phrase: readonly string[]): boolean {
  if (index + phrase.length > tokens.length) return false;
  for (let j = 0; j < phrase.length; j += 1) {
    if (tokens[index + j] !== phrase[j]) return false;
  }
  return true;
}

function hasNegatedTarget(
  tokens: readonly string[],
  qualifiers: ReadonlySet<string>,
  targets: ReadonlySet<string>,
): boolean {
  for (let i = 0; i < tokens.length; i += 1) {
    let next = -1;
    if (NEGATORS.has(tokens[i])) {
      next = i + 1;
    } else if (tokens[i] === "do" && tokens[i + 1] === "not") {
      next = i + 2;
    }
    if (next < 0 || next >= tokens.length) continue;
    if (qualifiers.has(tokens[next])) {
      next += 1;
    }
    if (next < tokens.length && targets.has(tokens[next])) {
      return true;
    }
  }
  return false;
}

function hasReadOnlyGuard(tokens: readonly string[]): boolean {
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i] === "readonly") return true;
    if (tokens[i] === "read" && tokens[i + 1] === "only") return true;
  }
  return hasNegatedTarget(tokens, EDIT_QUALIFIERS, EDIT_TARGETS);
}

function hasNoShipGuard(tokens: readonly string[]): boolean {
  return hasNegatedTarget(tokens, new Set(["auto"]), SHIP_NEGATION_TARGETS);
}

function splitClauses(text: string): Array<{ text: string; endsWithQuestion: boolean }> {
  const clauses: Array<{ text: string; endsWithQuestion: boolean }> = [];
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const isSentenceDot = ch === "." && (i + 1 === text.length || /\s/.test(text[i + 1]));
    if (ch === "\n" || ch === "\r" || ch === "?" || ch === "!" || ch === ";" || isSentenceDot) {
      const part = text.slice(start, i).trim();
      if (part) clauses.push({ text: part, endsWithQuestion: ch === "?" });
      start = i + 1;
    }
  }
  const tail = text.slice(start).trim();
  if (tail) clauses.push({ text: tail, endsWithQuestion: false });
  return clauses;
}

function classifyClause(
  clause: string,
  endsWithQuestion: boolean,
  shipForbidden: boolean,
): { hasBuild: boolean; hasShip: boolean } {
  let tokens = tokenize(clause);
  let idx = 0;
  // Strip leading greetings and conversational fillers.
  while (idx < tokens.length) {
    const multi = GREETING_MULTI.find((phrase) => matchesAt(tokens, idx, phrase));
    if (multi) {
      idx += multi.length;
      continue;
    }
    if (GREETING_SINGLE.has(tokens[idx])) {
      idx += 1;
      continue;
    }
    break;
  }
  // Strip polite request prefixes ("can you", "please", etc.).
  let hadPolitePrefix = false;
  while (idx < tokens.length) {
    const multi = POLITE_MULTI.find((phrase) => matchesAt(tokens, idx, phrase));
    if (multi) {
      idx += multi.length;
      hadPolitePrefix = true;
      while (idx < tokens.length && POST_POLITE_FILLERS.has(tokens[idx])) idx += 1;
      continue;
    }
    if (POLITE_SINGLE.has(tokens[idx])) {
      idx += 1;
      hadPolitePrefix = true;
      while (idx < tokens.length && POST_POLITE_FILLERS.has(tokens[idx])) idx += 1;
      continue;
    }
    break;
  }
  tokens = tokens.slice(idx);
  if (tokens.length === 0) {
    return { hasBuild: false, hasShip: false };
  }
  if (!hadPolitePrefix) {
    if (QUESTION_LEADS.has(tokens[0])) {
      return { hasBuild: false, hasShip: false };
    }
    if (tokens[0] === "do" && (endsWithQuestion || DO_QUESTION_SUBJECTS.has(tokens[1] ?? ""))) {
      return { hasBuild: false, hasShip: false };
    }
  }
  if (READ_ONLY_VERBS.has(tokens[0])) {
    // Only inspect coordinated sub-clauses after "and" / "then" (e.g. "check logs and fix the bug").
    let hasBuild = false;
    let hasShip = false;
    let segStart = -1;
    const checkSegment = (seg: string[]) => {
      let s = 0;
      while (s < seg.length && (POST_POLITE_FILLERS.has(seg[s]) || POLITE_SINGLE.has(seg[s]))) {
        s += 1;
      }
      const trimmed = seg.slice(s);
      if (trimmed.length === 0 || READ_ONLY_VERBS.has(trimmed[0]) || QUESTION_LEADS.has(trimmed[0])) {
        return;
      }
      const hit = scanActionTokens(trimmed, shipForbidden);
      if (hit.hasBuild) hasBuild = true;
      if (hit.hasShip) hasShip = true;
    };
    for (let i = 1; i < tokens.length; i += 1) {
      if (tokens[i] === "and" || tokens[i] === "then") {
        if (segStart >= 0) checkSegment(tokens.slice(segStart, i));
        segStart = i + 1;
      }
    }
    if (segStart >= 0) checkSegment(tokens.slice(segStart));
    return { hasBuild, hasShip };
  }
  return scanActionTokens(tokens, shipForbidden);
}

function scanActionTokens(
  tokens: readonly string[],
  shipForbidden: boolean,
): { hasBuild: boolean; hasShip: boolean } {
  let hasBuild = false;
  let hasShip = false;
  for (let i = 0; i < tokens.length; i += 1) {
    if (!shipForbidden && SHIP_PHRASES.some((phrase) => matchesAt(tokens, i, phrase))) {
      hasShip = true;
    }
    if (BUILD_PHRASES.some((phrase) => matchesAt(tokens, i, phrase))) {
      hasBuild = true;
    }
    const afterNounMarker = i > 0 && NOUN_MARKERS.has(tokens[i - 1]);
    if (!afterNounMarker) {
      if (!shipForbidden && SHIP_VERBS.has(tokens[i])) {
        hasShip = true;
      } else if (BUILD_VERBS.has(tokens[i])) {
        hasBuild = true;
      }
    }
  }
  return { hasBuild, hasShip };
}

export function capGoalLine(text: string): string {
  const chars = [...text];
  if (chars.length <= MAX_GOAL_LINE_CHARS) {
    return text;
  }
  return `${chars.slice(0, MAX_GOAL_LINE_CHARS - 1).join("").replace(/\s+$/, "")}…`;
}

export function normalizeGoalLine(value: string, fallback: string): string {
  return capGoalLine(oneLine(value) || oneLine(fallback) || "complete the task");
}

/**
 * Build a launch prompt in objective format. Leads with `Objective: <objective>`, then a
 * `Done when:` success line, then the full task body. Objective and success are
 * collapsed to a single line each and capped under the backend's 4000-char goal
 * limit. The full detail stays in the body.
 */
export function formatGoalPrompt(input: { goal: string; success: string; body: string }): string {
  const goal = normalizeGoalLine(input.goal, input.body || "complete the task");
  const success = normalizeGoalLine(input.success, DEFAULT_SUCCESS);
  const body = input.body.trim();
  const header = `Objective: ${goal}\nDone when: ${success}`;
  return body ? `${header}\n\n${body}` : header;
}

/**
 * Derive a one-line objective from a task statement when none is given: the
 * first non-empty line, trimmed for prompt budget. If the task is already in
 * goal format (a prior wrap), recover the real objective from the goal line.
 */
export function deriveGoal(task: string): string {
  const lines = task.split(/\r?\n/).map((line) => line.trim());
  const goalLine = lines.find((line) => /^\/goal(?:\s+|$)/.test(line));
  if (goalLine) {
    return oneLine(goalLine.replace(/^\/goal(?:\s+|$)/, "")).slice(0, 200) || "complete the task";
  }
  const plainGoalLine = lines.find((line) => /^(?:goal|objective):/i.test(line));
  if (plainGoalLine) {
    return oneLine(plainGoalLine.replace(/^(?:goal|objective):/i, "")).slice(0, 200) || "complete the task";
  }
  const first = lines.find((line) => line.length > 0);
  return oneLine(first ?? task).slice(0, 200) || "complete the task";
}

/**
 * Recover the success / done-when condition from a task that is already in
 * goal format (leads with `Objective: ...`, legacy `Goal: ...`, or legacy
 * `/goal ...`, then `Done when: ...`).
 * Returns undefined when no `Done when:` line is present.
 */
export function extractSuccess(task: string): string | undefined {
  const line = task
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .find((entry) => /^done when:/i.test(entry));
  if (!line) {
    return undefined;
  }
  const value = oneLine(line.replace(/^done when:/i, ""));
  return value || undefined;
}

/**
 * Derive a success condition. Prefer caller-supplied criteria (e.g. the
 * acceptance criteria); otherwise fall back to the default stopping condition.
 */
export function deriveSuccess(criteria?: string[]): string {
  const joined = (criteria ?? [])
    .map((item) => item.trim())
    .filter(Boolean)
    .join("; ");
  return joined ? oneLine(joined) : DEFAULT_SUCCESS;
}

function oneLine(value: string): string {
  return value.split(/\s+/).filter(Boolean).join(" ").trim();
}
