import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { RunRecord, SpecContract, VerificationResult } from "./types.js";
import { currentBranch, currentCommit, runHasChanges, workspaceStatus } from "./git.js";
import { pathExists, readJson, writeJson } from "./util.js";
import { agentContextPath, specPath, verifierPath } from "./state.js";
import { PROPAGATION_RULES } from "./surfaces.js";
import {
  classifyPromptMode,
  DEFAULT_SHIP_SUCCESS,
  deriveGoal,
  deriveSuccess,
  extractSuccess,
  formatGoalPrompt,
  type PromptMode,
} from "./goal.js";

export { classifyPromptMode, type PromptMode };

export type RepoAutonomySummary = {
  tier1AutoShip: boolean;
  summary: string;
  deployTarget: string | null;
  tier3HardGates: string[];
  highRiskPaths: string[];
  hasDetails: boolean;
};

const POLICY_SUMMARY_MAX = 240;

function readStringList(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

function readDeployTarget(value: unknown): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const obj = value as Record<string, unknown>;
  const raw =
    typeof obj.url === "string" && obj.url.trim()
      ? obj.url
      : typeof obj.healthUrl === "string" && obj.healthUrl.trim()
        ? obj.healthUrl
        : "";
  const clean = raw.replace(/\s+/g, " ").trim();
  return clean || null;
}

function clipPolicyText(value: string): string {
  const clean = value.replace(/\s+/g, " ").trim();
  if (clean.length <= POLICY_SUMMARY_MAX) {
    return clean;
  }
  return `${clean.slice(0, POLICY_SUMMARY_MAX - 1).trimEnd()}…`;
}

/**
 * Load optional `<repoRoot>/.rudder/policy.json` into a compact autonomy summary.
 * Matches the schema in cloud/worker/autonomy-policy.mjs. Returns null when the
 * file does not exist; throws on unreadable or invalid JSON.
 * Mirrors `load_repo_autonomy_summary` in native/src/tasks.rs.
 */
export function loadRepoAutonomySummary(repoRoot: string): RepoAutonomySummary | null {
  if (!repoRoot) {
    return null;
  }
  const policyPath = path.join(repoRoot, ".rudder", "policy.json");
  let raw: string;
  try {
    raw = fs.readFileSync(policyPath, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return null;
    }
    throw error;
  }
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${policyPath} must be a JSON object`);
  }
  if (parsed.tier1AutoShip !== undefined && typeof parsed.tier1AutoShip !== "boolean") {
    throw new Error(`${policyPath}: tier1AutoShip must be a boolean`);
  }
  const tier1AutoShip = parsed.tier1AutoShip === true;
  const deployTarget = readDeployTarget(parsed.deployTarget);
  const tier3HardGates = readStringList(parsed.tier3HardGates);
  const highRiskPaths = readStringList(parsed.highRiskPaths);
  const explicitSummary =
    typeof parsed.summary === "string" ? parsed.summary.replace(/\s+/g, " ").trim() : "";
  const hasDetails = Boolean(
    explicitSummary || deployTarget || highRiskPaths.length > 0 || tier3HardGates.length > 0,
  );
  let summary = explicitSummary;
  if (!summary) {
    const parts = [tier1AutoShip ? "Tier-1 auto-ship enabled" : "Tier-1 auto-ship off"];
    if (deployTarget) {
      parts.push(`target: ${deployTarget}`);
    }
    if (highRiskPaths.length > 0) {
      parts.push(`high-risk: ${highRiskPaths.slice(0, 4).join(", ")}`);
    }
    if (tier3HardGates.length > 0) {
      parts.push(`Tier-3 gates: ${tier3HardGates.slice(0, 4).join(", ")}`);
    }
    summary = parts.join("; ");
  }
  return {
    tier1AutoShip,
    summary: clipPolicyText(summary),
    deployTarget,
    tier3HardGates,
    highRiskPaths,
    hasDetails,
  };
}

const INSTRUCTION_FILES = ["AGENTS.md", "CLAUDE.md", "README.md"];
const INSTRUCTION_FILE_LIMIT = 6_000;
const PLANNER_INSTRUCTION_BUDGET = 8_000;

// Prompt-budget truncation must be visible: without the marker, workers
// silently lose every rule past the limit and have no cue to read the file.
function truncateInstructionContent(name: string, content: string, limit = INSTRUCTION_FILE_LIMIT): string {
  if (content.length <= limit) {
    return content;
  }
  const marker = `\n\n[Rudder: ${name} truncated; ${content.length} chars available in the workspace file.]`;
  let end = Math.max(0, limit - marker.length);
  if (end && /[\ud800-\udbff]/.test(content[end - 1] ?? "")) end--;
  return `${content.slice(0, end)}${marker}`;
}

/**
 * Workers get file references: native backends already load applicable rules
 * and can read anything else they need. The tool-less API planner gets bounded
 * AGENTS/CLAUDE text, never a duplicated README or generated task history.
 */
export async function loadInstructionFiles(
  workspace: string,
  repoRoot?: string,
  options: { mode?: "references" | "planning" } = {},
): Promise<Array<{ path: string; content: string }>> {
  const instructionsFiles: Array<{ path: string; content: string }> = [];
  let remaining = PLANNER_INSTRUCTION_BUDGET;
  for (const name of INSTRUCTION_FILES) {
    const filePath = path.join(workspace, name);
    if (!(await pathExists(filePath))) {
      continue;
    }
    const stat = await fsp.stat(filePath);
    const inline = options.mode === "planning" && name !== "README.md" && remaining >= 256;
    const content = inline ? truncateInstructionContent(name, await fsp.readFile(filePath, "utf8"), Math.min(INSTRUCTION_FILE_LIMIT, remaining))
      : `${name === "README.md" ? "Usage reference" : "Repository rules"}; read on demand if not already loaded (${stat.size} bytes).`;
    if (inline) remaining = Math.max(0, remaining - content.length);
    instructionsFiles.push({
      path: name,
      content,
    });
  }
  const contextFile = agentContextPath(repoRoot ?? workspace);
  if (await pathExists(contextFile)) {
    instructionsFiles.push({
      path: "RUDDER.md",
      content: "Generated live coordination; consult when work overlaps or before integration.",
    });
  }
  return instructionsFiles;
}

export async function createSpec(run: RunRecord): Promise<SpecContract> {
  const workspace = run.workspace.path;
  const instructionsFiles = await loadInstructionFiles(workspace, run.repoRoot);

  const task = run.currentPrompt ?? run.task;
  const policy = loadRepoAutonomySummary(run.repoRoot);
  const mode = classifyPromptMode(task, { tier1AutoShip: policy?.tier1AutoShip });
  const explicitSuccess = extractSuccess(task);
  const isAnswer = mode === "Answer" && !explicitSuccess;
  const acceptanceCriteria = isAnswer ? [] : buildAcceptanceCriteria(task);
  const spec: SpecContract = {
    runId: run.id,
    runtimeRole: run.workspace.enabled ? "isolated-worker" : "main-owner",
    task,
    // Answer/read-only prompts skip the Goal/Done-when wrapper so casual questions
    // are not framed as implementation work. Build/Ship tasks lead with objective
    // format (recovering any explicit planner Objective + Done-when).
    goal: isAnswer ? "" : deriveGoal(task),
    success: isAnswer
      ? ""
      : explicitSuccess ??
        (mode === "Ship" ? DEFAULT_SHIP_SUCCESS : deriveSuccess(acceptanceCriteria)),
    createdAt: new Date().toISOString(),
    repo: {
      root: workspace,
      branch: await currentBranch(workspace),
      baseCommit: (await currentCommit(workspace)) || run.baseCommit,
      status: await workspaceStatus(run),
    },
    instructionsFiles,
    acceptanceCriteria,
    suggestedTests: await suggestTests(workspace),
  };
  await writeJson(specPath(run.repoRoot, run.id), spec);
  return spec;
}

// Parallel-work guidance for every implementing agent. Mirrors the Rust
// `parallel_work_rule!` in native/src/tasks.rs; keep the text in parity.
export const PARALLEL_WORK_RULE =
  "Batch independent reads and commands. Use subagents for big independent work; never let two edit the same file.";

// Waiting and reading guidance. Mirrors the Rust `wait_and_read_rule!` in
// native/src/tasks.rs; keep the text in parity (PLAN.md section 20).
export const WAIT_AND_READ_RULE =
  "Skip checks on trivial edits. Reuse or extend one focused integration or end-to-end test of the changed workflow. Do not write unit tests unless the user explicitly asks. Wait directly (Codex write_stdin), never poll. Use rudder-burst for heavy checks and jj in workspaces. Cap long output (`| tail -50`). Read targeted ranges. No CI wait or git archaeology.";

// Second opinions go through a helper agent that reads files itself. Mirrors
// the Rust `helper_rule!` in native/src/tasks.rs; keep the text in parity.
export const HELPER_RULE =
  "For another model's review, call agents_start with file paths, not pasted contents (print CLIs cut at ~200 KB).";

// Where the user reads the agent. Mirrors the Rust `chat_app_rule!` in
// native/src/tasks.rs; keep the text in parity.
export const CHAT_APP_RULE =
  "The user may follow this chat in Rudder's app rather than a terminal: name the app's controls (Edit on a sent message, the model picker, Stop) instead of terminal keys like Esc or Ctrl+C.";

// Policy-aware ownership wording. Mirrors `TIER1_AUTOSHIP_OWNERSHIP` and
// `DEFAULT_OWNERSHIP` in native/src/tasks.rs; keep the text in parity.
export const TIER1_AUTOSHIP_OWNERSHIP =
  "For requested reversible Tier-1 changes, run relevant checks, ship via the repo workflow and verify live without asking again. Honor review-only, local-only and no-deploy instructions.";

export const DEFAULT_OWNERSHIP =
  "Carry explicit ship requests through the repo release workflow and live verification without asking again.";

// Operational discipline: bias to action with clear Tier-3 guardrails, and
// real-output verification with a clean stop. Mirrors `autonomy_rule!` and
// `verify_stop_rule!` in native/src/tasks.rs; keep the text in parity (<400 chars combined).
export const AUTONOMY_RULE =
  "Act on low-risk ambiguity via repo conventions (1-line assumptions); pause only for Tier-3 irreversible actions (external emails/tweets/customer messages, destructive DB/DNS/billing, App Store submission, force-push, quota resets).";

export const VERIFY_STOP_RULE =
  "Verify real runtime output, stop once checks/deploy pass (no extra refactoring), and close with: Status | Changed | Proof | Open blockers (if any).";

export function renderContract(
  spec: SpecContract,
  policy?: RepoAutonomySummary | null,
): string {
  const resolvedPolicy =
    policy === undefined ? loadRepoAutonomySummary(spec.repo.root) : policy;
  const tier1AutoShip = resolvedPolicy?.tier1AutoShip === true;
  const ownership = tier1AutoShip ? TIER1_AUTOSHIP_OWNERSHIP : DEFAULT_OWNERSHIP;
  const mode = classifyPromptMode(spec.task, { tier1AutoShip });
  const instructions = spec.instructionsFiles
    .map((file) => file.path)
    .join(", ");
  const body = [
    spec.runtimeRole === "main-owner"
      ? `Rudder: you own this request in the user's checkout. Preserve unrelated edits. ${ownership}`
      : `Rudder: you work in your own jj workspace. Rudder integrates it at session end. ${ownership}`,
    spec.suggestedTests.length > 0
      ? `Checks if needed: ${spec.suggestedTests.join(", ")}.`
      : "",
    `- ${PARALLEL_WORK_RULE}`,
    `- ${WAIT_AND_READ_RULE}`,
    `- ${HELPER_RULE}`,
    spec.runtimeRole === "main-owner" ? `- ${CHAT_APP_RULE}` : "",
    `- ${AUTONOMY_RULE}`,
    `- ${VERIFY_STOP_RULE}`,
    ...PROPAGATION_RULES.map((rule) => `- ${rule}`),
    resolvedPolicy?.hasDetails ? `Autonomy policy: ${resolvedPolicy.summary}.` : "",
    instructions ? `Repository rules: ${instructions}.` : "",
  ]
    .filter(Boolean)
    .join("\n");
  const explicitSuccess = spec.success?.trim() || extractSuccess(spec.task);
  if (mode === "Answer" && !explicitSuccess) {
    return body;
  }
  const success =
    explicitSuccess ||
    (mode === "Ship" ? DEFAULT_SHIP_SUCCESS : deriveSuccess(spec.acceptanceCriteria));
  // Lead with the goal header so the backend sees the objective and verifiable
  // stopping condition before the body without invoking a slash command.
  return formatGoalPrompt({
    goal: spec.goal || deriveGoal(spec.task),
    success,
    body,
  });
}

/**
 * Judge one pass. `transcriptFrom` is the byte length `output.txt` had when
 * this pass started: the file holds EVERY turn, and scanning all of it meant
 * a first turn's "I didn't run any checks" failed every later check too, so
 * the steerer re-prompted a finished, verified run until its budget ran out
 * (seen on a cloud sail: done in 2.5 minutes, steered for 4.5 more).
 */
export async function verifyRun(
  run: RunRecord,
  options: { transcriptFrom?: number } = {},
): Promise<VerificationResult> {
  // Status already answers whether this pass produced changes. Building a full
  // patch adds work and jj snapshots without contributing verification evidence.
  const changed = await runHasChanges(run);
  const outputPath = path.join(run.repoRoot, ".rudder", "runs", run.id, "output.txt");
  const whole = await fsp.readFile(outputPath).catch(() => Buffer.alloc(0));
  const transcript = whole.subarray(Math.min(options.transcriptFrom ?? 0, whole.length)).toString("utf8");
  const spec = await readJson<SpecContract>(specPath(run.repoRoot, run.id));

  const missing: string[] = [];
  const satisfied: string[] = [];
  if (!changed) {
    if (expectsCodeChanges(run.task)) {
      missing.push("No file changes were detected.");
    } else {
      satisfied.push("No file changes were needed for this prompt.");
    }
  } else {
    satisfied.push("The run produced file changes.");
  }
  // Verify against the node's own contract, not a keyword scan: the old
  // /test|spec|check/ mention-regex passed a transcript that literally said
  // "I did not run the tests". Look for evidence a concrete expected command
  // ran (the spec's success line and suggested tests name them), or real
  // test-runner output, and treat an explicit "couldn't run" as a gap.
  // Verify against the node's own explicit contract, not repo-wide suggestedTests:
  // small copy, CSS or straightforward edits should not be re-steered into running
  // unit tests unless `spec.success` explicitly required a check command.
  const explicitCommands = extractCommands(spec?.success ?? "").filter(
    (cmd, index, all) => cmd && all.indexOf(cmd) === index,
  );
  const knownCommands = [
    ...explicitCommands,
    ...(spec?.suggestedTests ?? []),
  ].filter((cmd, index, all) => cmd && all.indexOf(cmd) === index);
  const ranCommand = knownCommands.find((cmd) => transcript.includes(cmd));
  const testOutputEvidence =
    /\b(\d+\s+(?:passed|passing)|tests?\s+pass(?:ed)?|test result: ok|all checks passed|0 failures|exit code 0)\b/i.test(
      transcript,
    );
  const blockedVerification =
    /\b(could not run|couldn'?t run|unable to run|failed to run)\b/i.test(
      transcript,
    );
  const skippedExplicitCheck =
    explicitCommands.length > 0 &&
    /\b(did not run|didn'?t run|skipp(?:ed|ing) (?:the )?(?:tests?|checks?|verification))\b/i.test(
      transcript,
    );
  if (changed || expectsCodeChanges(run.task)) {
    if (blockedVerification || skippedExplicitCheck) {
      missing.push("The transcript says verification was skipped or could not run.");
    } else if (ranCommand) {
      satisfied.push(`The transcript shows an expected check ran (${ranCommand}).`);
    } else if (testOutputEvidence) {
      satisfied.push("The transcript contains test/check output evidence.");
    } else if (explicitCommands.length > 0) {
      missing.push(
        `No evidence the expected checks ran (looked for: ${explicitCommands.slice(0, 4).join(", ")}).`,
      );
    }
  }

  const successLine = spec?.success?.trim();
  const result: VerificationResult = {
    hasChanges: changed,
    satisfied,
    missing,
    notes: changed
      ? successLine
        ? `Local verifier checked produced changes and execution evidence against the task's own bar: ${successLine}`
        : "Local verifier checked for produced changes and evidence of verification."
      : expectsCodeChanges(run.task)
        ? "Local verifier found no changes. The worker may have only analyzed the task."
        : "Local verifier accepted a no-change response for a non-edit prompt.",
    shouldContinue: missing.some((item) => item.startsWith("No file changes")),
  };
  await writeJson(verifierPath(run.repoRoot, run.id), result);
  return result;
}

/**
 * Concrete runnable commands named by a success/done-when line: backtick-quoted
 * spans plus a bare common-runner invocation ("npm run check", "cargo test",
 * "pytest"). Used to check the transcript for execution evidence.
 */
function extractCommands(text: string): string[] {
  const out: string[] = [];
  for (const match of text.matchAll(/`([^`]+)`/g)) {
    const cmd = match[1].trim();
    if (cmd) {
      out.push(cmd);
    }
  }
  const runner = text.match(
    /\b((?:npm|npx|pnpm|yarn|cargo|pytest|go|make|node)\s+(?:run\s+)?[a-zA-Z0-9_.:-]+)/,
  );
  if (runner) {
    out.push(runner[1].trim());
  }
  return out;
}

function expectsCodeChanges(task: string): boolean {
  return classifyPromptMode(task) !== "Answer";
}

function buildAcceptanceCriteria(task: string): string[] {
  const criteria = ["Address the user's requested task directly.", "Keep the change scoped and reviewable."];
  if (/test|fail|bug|fix/i.test(task)) {
    criteria.push("Run or explain the relevant failing test/check.");
  }
  if (/refactor/i.test(task)) {
    criteria.push("Preserve existing behavior while improving structure.");
  }
  return criteria;
}

export async function suggestTests(workspace: string): Promise<string[]> {
  const suggestions: string[] = [];
  const packageJson = await readJson<{ scripts?: Record<string, string> }>(
    path.join(workspace, "package.json"),
  );
  if (packageJson?.scripts) {
    for (const script of ["test:integration", "test:e2e", "test", "check", "typecheck", "lint"]) {
      if (packageJson.scripts[script]) {
        suggestions.push(`npm run ${script}`);
      }
    }
  }
  if (await pathExists(path.join(workspace, "Cargo.toml"))) {
    suggestions.push("cargo test");
  }
  if (await pathExists(path.join(workspace, "pyproject.toml"))) {
    suggestions.push("pytest");
  }
  if (suggestions.length === 0 && (await pathExists(path.join(workspace, "Makefile")))) {
    suggestions.push("make test");
  }
  return suggestions;
}
