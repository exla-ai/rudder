import { createHash } from "node:crypto";
import { redactTaskSummarySecrets } from "./task-summary.js";

export type Question = { instructions: string; criteria: Record<string, string> };
type Answers = Record<string, Readonly<{ choice: string; confidence: number }>>;
type Request = {
  provider?: "gemini" | "openai";
  apiKey: string;
  input: object | string;
  questions: Record<string, Question>;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
};

const cache = new WeakMap<typeof fetch, Map<string, { expires: number; result: Promise<Answers> }>>();
const malformed = () => new Error("malformed-response");

async function readAnswers(response: Response, questions: Request["questions"], openai: boolean): Promise<Answers> {
  if (!response.ok || !response.body) throw new Error(response.status === 429 ? "rate-limit" : "unavailable");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > 32768) throw malformed();
      chunks.push(part.value);
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
  const answers = JSON.parse(Buffer.concat(chunks).toString("utf8"))?.answers;
  if (!answers || typeof answers !== "object" || Array.isArray(answers) !== openai
      || Object.keys(answers).length !== Object.keys(questions).length) throw malformed();
  const validated: Answers = Object.create(null);
  for (const key of Object.keys(answers)) {
    const answer = answers[key];
    const name = openai ? answer?.name : key;
    if (typeof name !== "string" || !Object.hasOwn(questions, name) || Object.hasOwn(validated, name)
        || answer?.type !== "choice" || typeof answer.choice !== "string"
        || !Object.hasOwn(questions[name].criteria, answer.choice) || !Number.isFinite(answer.confidence)
        || answer.confidence < 0 || answer.confidence > 1) throw malformed();
    validated[name] = Object.freeze({ choice: answer.choice, confidence: answer.confidence });
  }
  return Object.freeze(validated);
}

// One bounded round trip for related choices. Cache only validated answers and
// scoped digests in memory. Never persist prompts, account identifiers or keys.
export async function decide({ apiKey, provider = "gemini", input, questions, timeoutMs = 3500, fetchImpl = fetch }: Request): Promise<Answers> {
  if (!apiKey?.trim()) throw new Error("no-api-key");
  const entries = Object.entries(questions);
  if (!entries.length || entries.length > 8 || entries.some(([, q]) => Object.keys(q.criteria).length > 64)) throw new Error("invalid-questions");
  const openai = provider === "openai";
  const body = JSON.stringify({
    model: openai ? "gpt-6-luna" : "gemini-decision-2",
    input: typeof input === "string" ? input : JSON.stringify(input),
    questions: openai ? entries.map(([name, q]) => ({
      type: "choice", name, instructions: q.instructions,
      choices: Object.entries(q.criteria).map(([value, description]) => ({ value, description })),
    })) : Object.fromEntries(entries.map(([name, q]) => [name, { ...q, type: "choice" }])),
  });
  if (Buffer.byteLength(body) > 65536) throw new Error("input-too-large");
  const deadline = Math.max(1, Math.min(timeoutMs, 5000));
  const hash = createHash("sha256").update(apiKey).update("\0" + deadline + "\0").update(body).digest("hex");
  const requests = cache.get(fetchImpl) ?? new Map<string, { expires: number; result: Promise<Answers> }>();
  cache.set(fetchImpl, requests);
  const now = Date.now();
  for (const [key, entry] of requests) if (entry.expires <= now) requests.delete(key);
  const existing = requests.get(hash);
  if (existing) return existing.result;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  async function request() {
    try {
      return await Promise.race([
        Promise.resolve().then(() => fetchImpl(openai ? "https://api.openai.com/v1/decisions" : "https://generativelanguage.googleapis.com/v1beta/decisions", {
          method: "POST", body, signal: controller.signal,
          headers: { "content-type": "application/json", [openai ? "Authorization" : "x-goog-api-key"]: openai ? "Bearer " + apiKey : apiKey },
        })).then(response => readAnswers(response, questions, openai)),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("deadline")), deadline); }),
      ]);
    } catch (error) {
      if (error instanceof SyntaxError) throw malformed();
      if (error instanceof Error && ["deadline", "rate-limit", "malformed-response"].includes(error.message)) throw error;
      throw new Error("unavailable");
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }
  const result = request();
  if (requests.size >= 128) requests.delete(requests.keys().next().value!);
  requests.set(hash, { result, expires: now + 30000 });
  try {
    return await result;
  } catch (error) {
    if (requests.get(hash)?.result === result) requests.delete(hash);
    throw error;
  }
}

// Redaction must not pull content from beyond the existing routing window.
// Drop a cut token so a partial credential cannot evade the shared redactor.
export function decisionText(text: string, limit = 4000) {
  const sample = text.length > limit ? text.slice(0, limit).replace(/\S+$/u, "") : text;
  return redactTaskSummarySecrets(sample
    .replace(/-----BEGIN [^\n]*PRIVATE KEY-----[\s\S]*/giu, "[redacted]")
    .replace(/\b(?:\w*(?:api[_-]?key|password|secret|token)|authorization)["']?\s*[:=][^\n]*/giu, "[redacted]")
    .replace(/\bbearer\s+\S+|(?<!\S)\S+@\S+|https?:\/\/\S+/giu, "[redacted]"))
    .slice(0, limit);
}

