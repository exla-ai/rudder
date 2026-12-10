// Capture the native iPhone app through the encrypted Offstage QA workflow.
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { fingerprint, writeBenchmark } from "./self-rsi-benchmark.mjs";

const { values } = parseArgs({ options: {
  shots: { type: "string" }, report: { type: "string" }, ref: { type: "string" }, watch: { type: "boolean" },
} });
if (!values.shots || !values.report || !/^(main|v\d+\.\d+\.\d+)$/.test(values.ref ?? "")) {
  throw new Error("Usage: self-rsi-iphone.mjs --shots DIRECTORY --report FILE --ref main [--watch]");
}
const directory = path.dirname(fileURLToPath(import.meta.url));
const steps = fs.readFileSync(path.join(directory, "../ios/UITests/panels.json"), "utf8");
const cases = JSON.parse(steps).filter(({ shot }) => shot).map(({ shot }) => shot);
const revision = fingerprint(steps + fs.readFileSync(path.join(directory, "../ios/UITests/ClickThrough.swift"), "utf8"));
const INTERVAL = 24 * 60 * 60_000;

function workflowToken() {
  const credential = execFileSync("git", ["credential", "fill"], {
    encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    input: "protocol=https\nhost=github.com\npath=exla-ai/rudder.git\n\n",
    stdio: ["pipe", "pipe", "ignore"],
  });
  const token = credential.split("\n").find((line) => line.startsWith("password="))?.slice("password=".length);
  if (!token) throw new Error("GitHub release credential unavailable");
  return token;
}

async function cloudImage() {
  const response = await fetch("https://rudder.exla.ai/health", { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error("Cloud health unavailable");
  const { workerImage } = await response.json();
  if (typeof workerImage !== "string") throw new Error("Cloud build missing");
  return workerImage;
}

async function run() {
  const at = new Date().toISOString();
  const stamp = at.replace(/[:.]/g, "-");
  const root = path.resolve(values.shots);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const staging = fs.mkdtempSync(path.join(root, ".capture-"));
  const report = { at, revision, coverage: "unavailable", checks: [], shots: [] };
  try {
    const image = await cloudImage();
    const child = spawn("bash", [path.join(directory, "ios-qa.sh"), staging, values.ref, "panels"], {
      stdio: ["ignore", "ignore", "ignore"],
      env: { ...process.env, GH_TOKEN: workflowToken(), GIT_TERMINAL_PROMPT: "0" },
    });
    const [exit] = await once(child, "close");
    const screenshots = path.join(staging, "shots");
    if (!fs.existsSync(screenshots)) return report;
    const filenames = fs.readdirSync(screenshots).filter((file) => /^\d+-[a-z-]+\.png$/.test(file));
    const sameBuild = await cloudImage() === image;
    const destination = path.join(root, stamp);
    fs.mkdirSync(destination, { mode: 0o700 });
    report.model = fs.readFileSync(path.join(staging, "device"), "utf8").trim().replace(/[^a-zA-Z0-9._-]/g, "-");
    const runnerRevision = fs.readFileSync(path.join(staging, "revision"), "utf8").trim();
    const capturedRecipe = fs.readFileSync(path.join(staging, "recipe"), "utf8").trim();
    report.source = fingerprint(runnerRevision + "\0" + image);
    report.coverage = exit === 0 && sameBuild && capturedRecipe === revision && filenames.length === cases.length
      ? "complete"
      : "partial";
    const diagnostic = path.join(screenshots, "diagnostic.png");
    if (fs.existsSync(diagnostic)) fs.renameSync(diagnostic, path.join(destination, "diagnostic.png"));
    report.checks = cases.map((id) => {
      const file = filenames.find((name) => name.endsWith(`-${id}.png`));
      if (file) {
        fs.renameSync(path.join(screenshots, file), path.join(destination, file));
        report.shots.push(path.join(stamp, file));
      }
      return { id, status: report.coverage === "complete" && file ? "pass" : "unavailable" };
    });
  } catch {
    report.coverage = "unavailable";
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
    const batches = fs.readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^\d{4}-\d{2}-\d{2}T[0-9-]+Z$/.test(entry.name))
      .map(({ name }) => name).sort().slice(0, -7);
    for (const name of batches) fs.rmSync(path.join(root, name), { recursive: true });
    writeBenchmark(values.report, report);
  }
  return report;
}

process.umask(0o077);
let previous;
do {
  const started = Date.now();
  const report = await run();
  if (report.coverage !== "complete" && report.coverage !== previous) {
    console.log(`Self-RSI iPhone alert: ${report.coverage} (${report.shots.length}/${cases.length} shots)`);
  }
  previous = report.coverage;
  if (values.watch) await sleep(Math.max(0, INTERVAL - (Date.now() - started)));
  else {
    console.log(`Self-RSI iPhone: ${report.coverage}, ${report.shots.length} screenshots`);
    process.exitCode = report.coverage === "complete" ? 0 : 1;
  }
} while (values.watch);
