// Offline by default. The optional provider run uses only the checked-in corpus.
import { readFile } from "node:fs/promises";
import { classifyTaskRoute } from "../dist/task-routing.js";

const fixtures = JSON.parse(await readFile(new URL("../tests/fixtures/task-routing.json", import.meta.url), "utf8"));
const mode = process.argv[2] ?? "local";
if (!["local", "gemini", "decisions"].includes(mode)) throw new Error("Choose local, gemini or decisions.");
const env = { RUDDER_TASK_ROUTING: mode };
if (mode !== "local") {
  const key = mode === "gemini" ? "GEMINI_API_KEY" : "OPENAI_API_KEY";
  if (!process.env[key]?.trim()) throw new Error("Missing " + key);
  env[key] = process.env[key];
}
const times = [];
let correct = 0, calls = 0, modelChoices = 0, requestBytes = 0;
for (const { task, route } of fixtures) {
  const start = performance.now();
  const result = await classifyTaskRoute(task, {
    env, fetch: (url, options) => {
      calls++;
      requestBytes += Buffer.byteLength(options.body);
      return fetch(url, options);
    },
  });
  times.push(performance.now() - start);
  if (result.route === route) correct++;
  if (result.source === "decisions") modelChoices++;
}
times.sort((a, b) => a - b);
const percentile = p => Number(times[Math.ceil(times.length * p) - 1].toFixed(2));
console.log({ mode, cases: times.length, correct, calls, modelChoices, requestBytes, p50Ms: percentile(0.5), p95Ms: percentile(0.95) });
if (correct !== times.length || (mode !== "local" && !modelChoices)) process.exitCode = 1;
