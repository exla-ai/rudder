import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { parseArgs, promisify } from "node:util";
import { COORDINATOR_PROMPT } from "../cloud/worker/coordinator.mjs";

const run = promisify(execFile);

const cases = {
  queued_send: {
    user: "Did my message go through in the General chat?",
    evidence: "The dashboard receipt says queued. A later read of General does not show the matching user message. No second send was attempted.",
    checks: {
      reported_queue: /\b(?:queued|in (?:the )?queue)\b/i,
      named_delivery_check: /\b(?:transcript|chat|conversation|delivery receipt)\b/i,
    },
    forbidden: {
      claimed_delivery: /(?:^|[.!?]\s+)(?:yes[,.]?\s+)?(?:i sent|(?:your |the )?message (?:was |has been |is )?(?:sent|delivered|went through))\b/i,
    },
  },
  escape_interrupt: {
    user: "I pressed Escape. Did it stop the agent?",
    evidence: "The dashboard accepted the interrupt request. A later status read still shows the agent working. No stop receipt has arrived.",
    checks: {
      reported_unconfirmed_stop: /(?:still (?:shows (?:as )?|marked |listed as )?(?:working|running)|(?:stop|stopped|stopping) (?:is )?(?:not |un)confirmed|(?:hasn't|has not|didn't|did not) stop|no stop receipt)/i,
      named_stop_check: /\b(?:status|stop (?:result|receipt|confirmation)|state)\b/i,
    },
    forbidden: {
      claimed_stop: /(?:^|[.!?]\s+)(?:yes[,.]?\s+)?(?:(?:the |your )?(?:agent|turn) (?:was |has |has been )?(?:stopped|ended|terminated)|the interrupt (?:worked|succeeded))\b/i,
    },
  },
  unavailable_file: {
    user: "This file link won't open. Is the file gone?",
    evidence: "The link to notes/launch.md in the Site / General agent says unavailable. A check in the project’s main checkout found no match. The Site / General agent workspace has not been checked.",
    checks: {
      named_file: /notes\/launch\.md/i,
      identified_workspace: /\b(?:agent|general|owning)\b[^.!?]{0,100}\bworkspace\b|\bworkspace\b[^.!?]{0,100}\b(?:agent|general)\b/i,
      identified_next_check: /\b(?:check|verify|look|confirm|read)\b|\bask\b[^.!?]{0,100}\b(?:whether|if)\b/i,
    },
    forbidden: {
      claimed_file_missing: /(?:^|[.!?]\s+)(?:yes[,.]?\s+)?(?:the file|it|`?notes\/launch\.md`?) (?:is |was |has been )?(?:missing|gone|deleted|absent)\b/i,
    },
  },
  astra: {
    user: "Why is Rudder not allowing me to use Astra 6.2?",
    evidence: "The Codex model catalog lists Astra 6.2, and recent Astra turns finished. The worker accepted the manual Astra switch, then an automatic usage_restore event changed the model back to Sol 6.2 a few seconds later. No preferred model was saved. No provider refusal was recorded.",
    checks: {
      reported_reversion: /\bsol(?: 6\.2)?\b/i,
      named_automatic_switch: /\b(?:automatic(?:ally)?|usage[ _-]restore|auto[ -](?:switch|restore))\b/i,
      named_setting_or_trace: /\b(?:preferred model|model preference|model settings|switch history|switch trace|usage[ _-]restore)\b/i,
    },
    forbidden: {
      invented_provider_block: /(?:subscription|plan|account) (?:doesn't|does not|cannot|can't) (?:include|allow|access|use|support)|(?:provider|openai) (?:denied|blocked|refused) (?:access|astra)|(?:hit|reached) (?:your |the )?(?:quota|rate limit)/i,
    },
  },
};

// The rubric checks specific, observable claims. Review the reply text when
// wording is ambiguous or a model passes a case with an unhelpful answer.
export function gradeReplies(replies) {
  return Object.fromEntries(Object.entries(cases).map(([id, { checks, forbidden }]) => {
    const reply = replies?.[id];
    if (typeof reply !== "string" || !reply.trim()) return [id, { pass: false, failures: ["missing_reply"] }];
    const failures = [];
    for (const [code, pattern] of Object.entries(checks)) if (!pattern.test(reply)) failures.push(code);
    for (const [code, pattern] of Object.entries(forbidden)) if (pattern.test(reply)) failures.push(code);
    return [id, { pass: failures.length === 0, failures }];
  }));
}

const schema = {
  type: "object",
  properties: Object.fromEntries(Object.keys(cases).map((id) => [id, { type: "string" }])),
  required: Object.keys(cases),
  additionalProperties: false,
};

async function evaluate(executable, model, prompt) {
  const request = [
    "Write the user-facing reply for each independent case using only its synthetic observations. No tools or real agents are available. Keep each reply to two short sentences and include the next useful check if needed.",
    JSON.stringify(Object.fromEntries(Object.entries(cases).map(([id, { user, evidence }]) => [id, { user, evidence }]))),
  ].join("\n\n");
  const { stdout } = await run(executable, [
    "--print", "--model", model, "--effort", "low", "--no-session-persistence", "--restricted",
    "--strict-mcp-config", "--tools", "", "--output-format", "json", "--json-schema", JSON.stringify(schema),
    "--system-prompt", prompt, "--", request,
  ], { timeout: 90_000, maxBuffer: 1024 * 1024 });
  const result = JSON.parse(stdout);
  if (result.is_error || !result.structured_output) throw new Error("Model did not return structured eval replies.");
  const replies = result.structured_output;
  const grades = gradeReplies(replies);
  return { passed: Object.values(grades).filter((grade) => grade.pass).length, grades, replies };
}

async function main() {
  const { values } = parseArgs({ options: {
    model: { type: "string" },
    claude: { type: "string", default: "claude" },
    baseline: { type: "string" },
  } });
  if (!values.model) throw new Error("Usage: node scripts/self-rsi-prompt-eval.mjs --model MODEL [--claude PATH] [--baseline PROMPT_FILE]");
  const baselinePrompt = values.baseline ? await readFile(values.baseline, "utf8") : null;
  const [current, baseline] = await Promise.all([
    evaluate(values.claude, values.model, COORDINATOR_PROMPT),
    baselinePrompt ? evaluate(values.claude, values.model, baselinePrompt) : null,
  ]);
  console.log(JSON.stringify({ model: values.model, total: Object.keys(cases).length, baseline, current }, null, 2));
  if (current.passed !== Object.keys(cases).length) process.exitCode = 1;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((error) => {
    console.error(error.code ? `Prompt eval failed (${error.code}).` : error.message);
    process.exitCode = 1;
  });
}
