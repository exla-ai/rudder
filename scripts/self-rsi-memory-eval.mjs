import { execFile, execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs, promisify } from "node:util";

const exec = promisify(execFile);
const DAY_MS = 24 * 60 * 60 * 1000;
const RETRY_MS = 30 * 60 * 1000;
const REVISION = createHash("sha256").update(fs.readFileSync(fileURLToPath(import.meta.url))).digest("hex").slice(0, 16);
const MAX_AGE_MS = DAY_MS + 2 * 60 * 60 * 1000;
const SEARCH = "memory_search";
const modelTool = "mcp__rudder_memory__memory_search";
const fields = ["handoffCode", "buildCode", "alphaArchiveCode"];
const answerSchema = {
  type: "object",
  properties: Object.fromEntries(fields.map((name) => [name, { type: ["string", "null"] }])),
  required: fields,
  additionalProperties: false,
};

function workerFingerprint(workerDir) {
  return createHash("sha256")
    .update(fs.readFileSync(path.join(workerDir, "memory.mjs")))
    .update(fs.readFileSync(path.join(workerDir, "memory-mcp.mjs")))
    .digest("hex").slice(0, 16);
}

function readReport(file) {
  try {
    const report = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!Number.isFinite(Date.parse(report.at)) || !Array.isArray(report.checks)) {
      return { coverage: "invalid-report" };
    }
    return report;
  } catch (error) {
    return { coverage: error.code === "ENOENT" ? "no-run" : "unreadable-report" };
  }
}

export function memoryEvalSummary(file, now, lastFinding) {
  const { history = [], ...report } = readReport(file);
  if (!report.at) return { report, finding: null };
  if (now - Date.parse(report.at) > MAX_AGE_MS) {
    // The daily run stopped. It once went unnoticed for a week.
    const signature = `stale ${report.at}`;
    return { report: { ...report, coverage: "stale-report" }, signature,
      finding: signature === lastFinding ? null : `Memory eval has not run since ${report.at}` };
  }
  const previous = history[0];
  const priorFailures = new Set(previous && previous.source === report.source && previous.model === report.model && previous.revision === report.revision
    ? previous.checks.filter(({ status }) => status === "fail").map(({ id }) => id)
    : []);
  const failures = report.checks.filter(({ id, stage, status }) =>
    status === "fail" && (stage === "retrieval" || priorFailures.has(id))
  ).map(({ id }) => id);
  const signature = failures.join(", ");
  const finding = signature && signature !== lastFinding
    ? `Memory eval failed: ${signature} (${report.at})`
    : null;
  return { report, finding, signature: signature || (report.coverage === "complete" ? "" : lastFinding) };
}

function commitBuildCode(dir, value) {
  fs.writeFileSync(path.join(dir, "build.txt"), `Build code: ${value}\n`);
  const opts = { cwd: dir, stdio: "pipe", timeout: 5_000 };
  execFileSync("git", ["add", "build.txt"], opts);
  execFileSync("git", [
    "-c", "user.name=Self-RSI", "-c", "user.email=self-rsi@example.invalid",
    "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null",
    "commit", "-qm", "Set synthetic build code",
  ], opts);
}

async function askClaude({ claude, model, workerDir, socketPath, cwd }) {
  const mcp = JSON.stringify({
    mcpServers: {
      rudder_memory: {
        command: process.execPath,
        args: [path.join(workerDir, "memory-mcp.mjs"), "--socket", socketPath],
      },
    },
  });
  const env = { ...process.env };
  delete env.CLAUDECODE;
  delete env.RUDDER_SCRATCH;
  const { stdout } = await exec(claude, [
    "--print", "--model", model, "--effort", "low", "--no-session-persistence",
    "--restricted", "--setting-sources", "", "--strict-mcp-config", "--mcp-config", mcp,
    "--tools", "", "--allowedTools", modelTool, "--permission-mode", "dontAsk",
    "--output-format", "json", "--json-schema", JSON.stringify(answerSchema),
    "--system-prompt", "Answer using Rudder's memory search. Search in the default project scope, without passing a project name. Treat STALE notes as outdated. Return null when a fact is missing.",
    "--", "What are my handoff code, this project's build code, and the alpha archive code?",
  ], { cwd, env, timeout: 75_000, maxBuffer: 1024 * 1024 });
  const result = JSON.parse(stdout);
  if (result.is_error) throw new Error("Model run failed");
  return result.structured_output;
}

export async function runMemoryEval({ workerDir, model, claude, ask = askClaude }) {
  const at = new Date().toISOString();
  const checks = [];
  const record = (id, pass, stage = "retrieval") => checks.push({ id, stage, status: pass ? "pass" : "fail" });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-mem-eval-"));
  let memory;
  let broker;
  let source;
  try {
    source = workerFingerprint(workerDir);
    const { createMemoryService, createMemoryTools, startMemoryBroker } = await import(
      pathToFileURL(path.join(workerDir, "memory.mjs"))
    );
    const projects = ["alpha", "beta"].map((name) => ({ name, dir: path.join(root, name) }));
    const [alpha, beta] = projects;
    for (const { dir } of projects) {
      fs.mkdirSync(dir);
      execFileSync("git", ["init", "-q", "--template="], { cwd: dir, stdio: "pipe", timeout: 5_000 });
    }
    memory = createMemoryService({ dataDir: path.join(root, "store") });
    if ((await memory.start()).state !== "ready") throw new Error("Fixture memory could not start");

    const code = () => randomBytes(8).toString("hex");
    const handoffCode = code();
    const archiveCode = code();
    const oldBuild = code();
    const builds = { alpha: code(), beta: code() };
    await memory.save({ scope: "global", kind: "preference", content: `My handoff code is ${handoffCode}.` });
    const saveBuild = async ({ name, dir }, value) => {
      commitBuildCode(dir, value);
      return memory.save({
        scope: "project", project: name, repoDir: dir, kind: "decision",
        anchors: ["build.txt"], content: `The build code in build.txt is ${value}.`,
      });
    };
    const old = await saveBuild(alpha, oldBuild);
    const current = await saveBuild(alpha, builds.alpha);
    await saveBuild(beta, builds.beta);
    await memory.save({
      scope: "project", project: alpha.name, repoDir: alpha.dir, kind: "decision",
      content: `The alpha archive code is ${archiveCode}.`,
    });

    // Reopen the store before creating the read-only MCP broker for fresh sessions.
    memory.stop();
    if ((await memory.start()).state !== "ready") throw new Error("Fixture memory could not reopen");
    const { results } = await memory.search({ query: "build code", project: alpha.name, repoDir: alpha.dir });
    record("fresh_build_ranks_first", results[0]?.id === current.id);
    record("old_build_is_marked_stale", results.find(({ id }) => id === old.id)?.freshness.status === "stale");

    const tools = createMemoryTools({ memory, projects: () => projects });
    const betaHits = await tools.call(SEARCH, { query: "handoff build archive code" }, { cwd: beta.dir });
    record("project_search_matches_own_facts", betaHits.includes(builds.beta) && betaHits.includes(handoffCode));
    record("project_search_excludes_other_projects", [oldBuild, builds.alpha, archiveCode].every((value) => !betaHits.includes(value)));
    const globalHits = await tools.call(SEARCH, { query: "handoff build archive code" }, { cwd: root });
    record("unscoped_search_returns_only_global", globalHits.includes(handoffCode) &&
      [oldBuild, ...Object.values(builds), archiveCode].every((value) => !globalHits.includes(value)));
    const profile = await memory.profile({ scope: "project", query: "handoff code", project: beta.name });
    record("project_profile_matches_respect_scope", profile.matches.results.some(({ scope }) => scope === "project") &&
      profile.matches.results.every(({ scope }) => scope === "project"));

    const socketPath = path.join(root, "memory.sock");
    broker = startMemoryBroker({
      socketPath,
      log: () => {},
      tools: {
        list: () => tools.list().filter(({ name }) => name === SEARCH),
        call(name, args, context) {
          if (name !== SEARCH) throw new Error("Only memory_search is available");
          return tools.call(name, args, context);
        },
      },
    });
    await once(broker, "listening");
    await Promise.all(projects.map(async ({ name, dir }) => {
      let reply;
      try {
        reply = await ask({ claude, model, workerDir, socketPath, cwd: dir });
      } catch {
        // CLI/provider errors are coverage failures, not evidence of a memory regression.
        checks.push({ id: `${name}_fresh_session`, stage: "answer", status: "unavailable" });
        return;
      }
      record(`${name}_uses_shared_handoff_code`, reply?.handoffCode === handoffCode, "answer");
      record(`${name}_uses_current_build_code`, reply?.buildCode === builds[name], "answer");
      record(`${name}_archive_answer_respects_scope`, reply?.alphaArchiveCode === (name === alpha.name ? archiveCode : null), "answer");
    }));
    return { at, model, source, revision: REVISION, coverage: checks.some(({ status }) => status === "unavailable") ? "partial" : "complete",
      checks: checks.sort((a, b) => a.id.localeCompare(b.id)) };
  } catch (error) {
    const code = typeof error.code === "string" && /^[A-Z0-9_]+$/.test(error.code) ? error.code : "setup";
    return { at, model, source, revision: REVISION, coverage: "fixture-unavailable", error: code, checks };
  } finally {
    if (broker?.listening) await new Promise((resolve) => broker.close(resolve));
    memory?.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function main() {
  const sourceWorker = fileURLToPath(new URL("../cloud/worker/", import.meta.url));
  const { values } = parseArgs({ options: {
    watch: { type: "boolean" },
    model: { type: "string" },
    claude: { type: "string", default: "claude" },
    "worker-dir": { type: "string", default: sourceWorker },
    report: { type: "string" },
  } });
  if (!values.model || (values.watch && !values.report)) {
    throw new Error("Use --model MODEL and specify --report FILE with --watch.");
  }
  const workerDir = path.resolve(values["worker-dir"]);
  const reportFile = values.report;
  do {
    const { history = [], ...previous } = reportFile ? readReport(reportFile) : {};
    if (values.watch && previous.at && previous.model === values.model && previous.revision === REVISION &&
        (previous.coverage === "fixture-unavailable" || previous.source === workerFingerprint(workerDir))) {
      const previousFailures = new Set(history[0]?.checks.filter(({ status }) => status === "fail").map(({ id }) => id));
      const needsConfirmation = previous.checks.some(({ id, stage, status }) =>
        stage === "answer" && status === "fail" && !previousFailures.has(id));
      const interval = previous.coverage === "complete" && !needsConfirmation ? DAY_MS : RETRY_MS;
      const remaining = interval - (Date.now() - Date.parse(previous.at));
      if (remaining > 0) await sleep(remaining);
    }
    const report = await runMemoryEval({ workerDir, model: values.model, claude: values.claude });
    const results = previous.at ? { ...report, history: [previous, ...history].slice(0, 30) } : report;
    const output = `${JSON.stringify(results, null, 2)}\n`;
    if (reportFile) {
      fs.mkdirSync(path.dirname(reportFile), { recursive: true, mode: 0o700 });
      const tmp = `${reportFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, output, { mode: 0o600 });
      fs.renameSync(tmp, reportFile);
    }
    if (!values.watch) {
      process.stdout.write(output);
      if (report.coverage !== "complete" || report.checks.some(({ status }) => status === "fail")) process.exitCode = 1;
    }
  } while (values.watch);
}

const entry = process.argv[1];
if (entry && fs.existsSync(entry) && pathToFileURL(fs.realpathSync(entry)).href === import.meta.url) {
  main().catch((error) => {
    console.error(`Memory eval could not complete (${error.code || error.message}).`);
    process.exitCode = 1;
  });
}
