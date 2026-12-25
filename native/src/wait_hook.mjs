#!/usr/bin/env node
// Claude `PreToolUse` hook for Bash: refuses a long fixed sleep in the
// foreground (`sleep 590; tail log`). Such a call holds the turn for its whole
// length even when the awaited work ends in the first second, and the user's
// messages wait behind it. One machine's November and December transcripts had
// 1,398 of these, 154 hours, a third of all time spent waiting on tools.
// A condition loop ends when the work does, and in the background it frees the
// chat, so the refusal says how to write one.
//
// Usage: node wait-hook.mjs   (the hook's JSON arrives on stdin)
import { readFileSync } from "node:fs";

const LONGEST_SECONDS = 60;
const UNIT = { "": 1, s: 1, m: 60, h: 3600, d: 86400 };

const { tool_input: input } = JSON.parse(readFileSync(0, "utf8"));
// What the shell itself runs: a sleep inside a heredoc or a quoted string is
// file content or another shell's business.
const shell = input.command
  .replace(/<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2(?=\n|$)/g, "")
  .replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, "''");
const loops = /(?:^|[\s;&|(])(?:until|while|for)\s/.test(shell);
const sleeps = [...shell.matchAll(/(?:^|[;&|\n({]|\b(?:then|do|else)\s)\s*sleep\s+(\d+(?:\.\d+)?)([smhd]?)(?=[\s;&|)]|$)/g)]
  .map(([, amount, unit]) => Number(amount) * UNIT[unit]);
const longest = Math.max(0, ...sleeps);

if (!input.run_in_background && !loops && longest >= LONGEST_SECONDS) {
  console.log(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: `Rudder: a foreground sleep of ${longest}s holds this chat even if the work ends sooner, and messages to you wait behind it. Wait for the condition with run_in_background: true, for example \`until grep -q DONE run.log; do sleep 5; done; tail -5 run.log\`. You are told the moment it ends; meanwhile do other work or end your turn. If nothing else can happen until then, run the same loop in the foreground.`,
    },
  }));
}
