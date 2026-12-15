// Run only the reviewed synthetic cases. The caller copies selected modules
// into a disposable Linux namespace without network, subprocesses or secrets.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createTrajectoryTracker } from "./worker/rsi-trajectory.mjs";
import { runRegressionCases } from "./self-rsi-regressions.mjs";
import { liftedAccount } from "./worker/account-usage.mjs";
import { extractSkillUsages } from "./worker/skill-telemetry.mjs";

const now = Date.UTC(2026, 0, 1);
const report = await runRegressionCases("./worker", new Date(now).toISOString());
const blocked = { ok: false, usageLimit: { resetsAt: now + 300_000 } };
const lifted = liftedAccount(blocked, {}, now);
const check = (id, pass) => { report.cases[id] = pass ? "pass" : "fail"; };
check("quota_refill_reopens_account", lifted?.ok && !lifted.usageLimit);
check("inconclusive_probe_keeps_block", liftedAccount(blocked, { error: true }, now) === null);
check("spent_quota_keeps_block", liftedAccount(blocked, blocked, now) === null);
const skill = tool => extractSkillUsages([{ role: "tool", tool, ts: now }], { now });
check("skill_tool_detected", skill({ name: "Skill", input: "rudder-burst" })[0]?.skill === "rudder-burst");
check("skill_read_detected", skill({ name: "Read", input: { path: "/skills/rudder-burst/SKILL.md" } })[0]?.skill === "rudder-burst");
check("regular_read_ignored", skill({ name: "Read", input: { path: "/docs/SKILL.md" } }).length === 0);
check("shell_skill_detected", skill({ name: "exec_command", input: { cmd: "cat /skills/rudder-burst/SKILL.md" } })[0]?.skill === "rudder-burst");
check("skill_mentions_ignored", skill({ name: "Bash", input: "echo /skills/rudder-burst/SKILL.md" }).length === 0);

// Inputs here are transcript-shaped data. Nothing in a fixture is executed.
const tracker = createTrajectoryTracker({ home: os.homedir() });
const trace = {
  snapshot: { workspaceId: "fixture" }, agent: { id: "synthetic", backend: "codex", status: "failed" },
  messages: [
    ["npm run build", "missing dependency"],
    ["npm run build", ""],
    ["npm ci", "unauthorized"],
    ["npm test", "command not found"],
    ...Array(3).fill(["cat /synthetic-private/file", ""]),
    ...Array(4).fill(["gh run view 42", ""]),
  ].map(([cmd, output], i) => ({ role: "tool", ts: now - 1000 + i,
    tool: { name: "exec_command", input: { cmd }, output, isError: Boolean(output) } })),
};
tracker.observe(trace, now);
tracker.observe(trace, now);
tracker.observe({ ...trace, agent: { id: "self-rsi-request-synthetic" } }, now);
tracker.finish(now);
const record = fs.readFileSync(path.join(os.homedir(), ".rudder/self-rsi/trajectories.json"), "utf8");
const { runs } = JSON.parse(record);
check("no_private_paths", !record.includes("synthetic-private"));
check("no_recursive_fixers", runs.length === 1);
for (const kind of ["build_failure", "auth_failure", "missing_dependency", "repeated_read", "command_retry", "excessive_polling", "missed_skill"]) {
  check("once_" + kind, runs[0]?.signals.find(s => s.kind === kind)?.count === 1);
}
process.stdout.write(JSON.stringify(report));
