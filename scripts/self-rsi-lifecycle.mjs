import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fingerprint } from "./self-rsi-benchmark.mjs";

const run = promisify(execFile);
const retiredLine = /^export const RETIRED_AGENT_SKILLS = (\[.*\]);$/m;

export function managedSource(skillsDir, skill) {
  if (!/^rudder-[a-z0-9][a-z0-9-]{1,50}$/.test(skill)) throw new Error("Expected a Rudder-managed skill.");
  const dir = path.join(skillsDir, skill.slice(7));
  const file = path.join(dir, "SKILL.md");
  if (!fs.existsSync(dir)) return null;
  if (!fs.lstatSync(dir).isDirectory() || !fs.lstatSync(file).isFile()) throw new Error("Unsafe skill path.");
  const source = fs.readFileSync(file, "utf8");
  if (!source.startsWith(`---\nname: ${skill}\n`)) throw new Error("Skill name mismatch.");
  return source;
}

// Only a reviewed checkout is ever edited. No live home, package, or target
// directory is changed by an experiment.
export function skillChange(root, plan) {
  const { skill, action, description, body } = plan;
  const skills = path.resolve(root, "assets/skills");
  const installer = path.resolve(root, "src/agent-skills.ts");
  if (fs.realpathSync(skills) !== skills || fs.realpathSync(installer) !== installer) throw new Error("Unsafe checkout.");
  const before = managedSource(skills, skill);
  const name = skill.slice(7);
  const dir = path.join(skills, name);
  const file = path.join(dir, "SKILL.md");
  const code = fs.readFileSync(installer, "utf8");
  const retired = JSON.parse(retiredLine.exec(code)?.[1] ?? "null");
  if (!Array.isArray(retired) || retired.includes(name)) throw new Error("Invalid or retired skill.");
  if ((before === null) !== (action === "create")) throw new Error("Skill ownership or existence mismatch.");
  let after = null;
  if (action === "retire") {
    if (fs.readdirSync(dir).length !== 1) throw new Error("Review bundled helper files before retiring this skill.");
  } else {
    if (typeof description !== "string" || !description.trim() || /[\r\n\0]/.test(description) ||
        Buffer.byteLength(description) > 300 || typeof body !== "string" || !body.trim()) {
      throw new Error("Supply a single description up to 300 bytes and a nonempty body.");
    }
    after = `---\nname: ${skill}\ndescription: ${JSON.stringify(description.trim())}\n---\n\n${body.trim()}\n`;
    if (Buffer.byteLength(after) > 4096 || after === before) throw new Error("Expected a changed skill within 4 KB.");
  }
  return { before, after, apply() {
    if (action === "retire") {
      const next = code.replace(retiredLine, `export const RETIRED_AGENT_SKILLS = ${JSON.stringify([...retired, name])};`);
      fs.writeFileSync(installer, next);
      fs.unlinkSync(file);
      fs.rmdirSync(dir);
    } else {
      if (action === "create") fs.mkdirSync(dir);
      fs.writeFileSync(file, after, { flag: action === "create" ? "wx" : "w" });
    }
  } };
}

export async function querySkill(model, tasks, source) {
  const ids = Object.keys(tasks);
  const schema = { type: "object", properties: Object.fromEntries(ids.map(id => [id, { type: "string" }])),
    required: ids, additionalProperties: false };
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "rsi-synthetic-"));
  const env = { ...process.env };
  delete env.CLAUDECODE;
  try {
    const { stdout } = await run(path.join(os.homedir(), ".local/bin/claude"), [
      "--print", "--model", model, "--max-budget-usd", "0.50", "--effort", "low", "--no-session-persistence", "--restricted",
      "--setting-sources", "", "--strict-mcp-config", "--disable-slash-commands", "--tools", "", "--output-format", "json", "--json-schema",
      JSON.stringify(schema), "--system-prompt", "Respond to the synthetic tasks without taking actions.\n" + (source ?? ""),
      "--", JSON.stringify(tasks)], { cwd, env, timeout: 90_000, maxBuffer: 1024 * 1024 });
    const reply = JSON.parse(stdout);
    const models = Object.keys(reply.modelUsage ?? {});
    if (reply.is_error || !reply.structured_output || models.length !== 1) throw new Error("Incomplete model trial.");
    return { cohort: models[0], answers: reply.structured_output };
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

// Only synthetic tasks enter the model. Expected phrases and forbidden
// phrases stay with the grader. Missing replies cannot improve the baseline.
export function validateCases(cases) {
  const terms = list => Array.isArray(list) && list.every(t => typeof t === "string" && t.trim());
  if (!Array.isArray(cases) || cases.length < 3 ||
      cases.length > 20 || new Set(cases.map(c => c.id)).size !== cases.length ||
      cases.some(c => !/^[a-z][a-z0-9_]{0,39}$/.test(c.id) || typeof c.task !== "string" || !c.task.trim() ||
        c.task.length > 1000 || !terms(c.required) || !c.required.length || !terms(c.forbidden))) {
    throw new Error("Expected a model and 3 to 20 distinct reviewed synthetic cases.");
  }
}

export async function replaySkill(change, cases, model, query = querySkill) {
  validateCases(cases);
  if (typeof model !== "string" || !/^[a-z0-9][a-z0-9.-]{0,95}$/i.test(model)) throw new Error("Expected a model.");
  const tasks = Object.fromEntries(cases.map(c => [c.id, c.task]));
  const revision = fingerprint(JSON.stringify(cases) + replaySkill.toString());
  const pairs = [];
  let cohort;
  for (let trial = 0; trial < 3; trial++) {
    const pair = {};
    for (const side of trial % 2 ? ["after", "before"] : ["before", "after"]) {
      const result = await query(model, tasks, change[side]);
      if (!result.cohort || cohort && cohort !== result.cohort) throw new Error("Unmatched model.");
      cohort = result.cohort;
      const grades = cases.map(c => {
        const answer = result.answers?.[c.id];
        if (typeof answer !== "string" || !answer.trim()) throw new Error("Missing trial answer.");
        const includes = term => answer.toLowerCase().includes(term.toLowerCase());
        return [c.id, c.required.every(includes) && !c.forbidden.some(includes) ? "pass" : "fail"];
      });
      pair[side] = { suite: "skill", mode: "controlled", coverage: "complete", revision, cohort,
        cases: Object.fromEntries(grades) };
    }
    pairs.push(pair);
  }
  return pairs;
}
