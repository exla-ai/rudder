// When an OpenCode chat's turn fails because its model's server could not be
// reached (a model on this machine or behind a tunnel that went down, such as
// one on a Colab VM), the machine checks that server every few seconds and,
// once it answers, tells the chat to carry on, so the user does not have to
// send the message again.
//
// Only providers that set `options.baseURL` in the OpenCode config are
// checked: `<baseURL>/models` is probed, and any HTTP answer means the server
// is back. A failure older than WAIT_MS is left alone, and each failed turn
// gets at most one carry-on message.

import fs from "node:fs";
import path from "node:path";

export const WAIT_MS = 30 * 60_000;
const PROBE_MS = 5000;
const MAX_HANDLED = 1000;
// How OpenCode reports a model server it could not reach (the AI SDK's
// APICallError: "Cannot connect to API: Unable to connect. Is the computer
// able to access the url?").
const UNREACHABLE = /cannot connect to api|unable to connect|econnrefused|connection refused/i;

/** `{ key, provider, since }` for a turn that failed on an unreachable model, or null. */
export function unreachableFailure(record) {
  if (record?.backend !== "opencode" || record.attention !== "error") return null;
  const detail = typeof record.attentionDetail === "string" ? record.attentionDetail : "";
  if (!UNREACHABLE.test(detail)) return null;
  const model = typeof record.model === "string" ? record.model : "";
  const slash = model.indexOf("/");
  if (slash <= 0) return null;
  const since = Number(record.lastUserInputAt ?? record.updatedAt) || 0;
  return { key: `${model}@${since}`, provider: model.slice(0, slash), since };
}

/** The provider's baseURL from OpenCode configs, later ones winning, or null. */
export function providerBaseUrl(configs, provider) {
  let url = null;
  for (const config of configs) {
    const value = config?.provider?.[provider]?.options?.baseURL;
    if (typeof value === "string" && value.trim()) url = value.trim().replace(/\/+$/, "");
  }
  return url;
}

/** The global OpenCode config and the project's own, the ones that exist. */
export function opencodeConfigs(configHome, projectDir) {
  const configs = [];
  for (const file of [path.join(configHome, "opencode", "opencode.json"), path.join(projectDir, "opencode.json")]) {
    let text;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    configs.push(JSON.parse(text));
  }
  return configs;
}

/** The project's runs whose run.json changed within `withinMs`, as `{ runId, record }`. */
export function recentRuns(repoDir, withinMs, readRun, now = Date.now()) {
  const dir = path.join(repoDir, ".rudder", "runs");
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const runs = [];
  for (const runId of names) {
    const file = path.join(dir, runId, "run.json");
    let stat;
    try {
      stat = fs.statSync(file);
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    if (stat.mtimeMs < now - withinMs) continue;
    const record = readRun(file);
    if (record) runs.push({ runId, record });
  }
  return runs;
}

/** Whether anything answers HTTP at `<baseUrl>/models`. */
export async function serverAnswers(baseUrl) {
  try {
    await fetch(`${baseUrl}/models`, { signal: AbortSignal.timeout(PROBE_MS) });
    return true;
  } catch {
    return false;
  }
}

export function carryOnMessage() {
  return "The model's server could not be reached, so the last request stopped. It answers again now: continue the last request from where it stopped.";
}

/**
 *   runs(project)                  recent runs, `{ runId, record }`
 *   settled(record)                whether its row has ended its turn
 *   configs(project)               OpenCode configs, lowest precedence first
 *   probe(baseUrl)                 whether the model's server answers
 *   send(project, runId, text)     a message into the chat
 *   now()
 *   log(message)
 */
export function createModelReconnect(deps) {
  const handled = new Set();
  let checking = false;

  function remember(id) {
    handled.add(id);
    if (handled.size > MAX_HANDLED) handled.delete(handled.values().next().value);
  }

  async function checkProject(project, probed) {
    let configs = null;
    for (const { runId, record } of deps.runs(project)) {
      const failure = unreachableFailure(record);
      if (!failure) continue;
      const id = `${project.dir}|${runId}|${failure.key}`;
      if (handled.has(id) || deps.now() - failure.since > WAIT_MS || !deps.settled(record)) continue;
      configs ??= deps.configs(project);
      const url = providerBaseUrl(configs, failure.provider);
      if (!url) {
        remember(id);
        deps.log(`model reconnect ${runId}: ${failure.provider} has no baseURL in the OpenCode config, nothing to wait for`);
        continue;
      }
      if (!probed.has(url)) probed.set(url, await deps.probe(url));
      if (!probed.get(url)) continue;
      // Stored first: a send that takes a while is not started twice.
      remember(id);
      try {
        const sent = await deps.send(project, runId, carryOnMessage());
        deps.log(`model reconnect ${runId}: ${url} answers again, told the chat to continue (${sent?.status ?? "sent"})`);
      } catch (error) {
        deps.log(`model reconnect ${runId}: could not tell the chat to continue: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  /** One pass over the open projects. Overlapping calls skip. */
  async function check(projects) {
    if (checking) return;
    checking = true;
    const probed = new Map(); // baseURL -> answered, once per pass
    try {
      for (const project of projects) {
        try {
          await checkProject(project, probed);
        } catch (error) {
          deps.log(`model reconnect in ${project.name}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    } finally {
      checking = false;
    }
  }

  return { check };
}
