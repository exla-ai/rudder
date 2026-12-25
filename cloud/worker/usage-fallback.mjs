// When a chat runs out of usage, it carries on with the next model the user
// lined up for it ("When usage runs out", beside the chat's model control:
// cloud/app/usage-fallback.js). The machine keeps the lists and does the
// switching, so it happens with the app closed too.
//
// One file per project, <repo>/.rudder/usage-fallback.json, `{ <runId>: entry }`:
//   models   up to MAX_MODELS `{ backend, model, effort, account }`, in order.
//   handled  the failure already acted on: each one is acted on once.
//   tried    the models this chain of switches has run on ("<backend>/<model>"),
//            so it never comes back to one that already ran out. Cleared once
//            a turn ends without running out, and when the user sends the
//            chat a message (a new request starts a new chain).
//   last     the latest switch, for the chat's notice: `{ from, to, at, error? }`
//            (`to` null when no model was left).
//   preferred   the model the chat ran on before its first switch: it goes
//            back there once that model's usage resets.
//   unrestored  a model a switch back failed on ("<backend>/<model>"): not
//            tried again until the user sends the chat a message.
//
// A used-up turn is what Rudder already sees for each harness: the row's
// failed turn (`attention: "error"`) whose reason reads as a used-up quota
// (Claude's StopFailure `rate_limit`, Antigravity's "Individual quota
// reached", OpenCode's session.error), or Codex's turn that ended on
// `usage_limit_exceeded` in its rollout, which reports no failed turn.
//
// The next model of the same harness reopens the conversation on it with the
// carry-on message as its first prompt (native deliver_model_request); one of
// another harness moves the chat there (the app's own move, handoff.mjs) with
// the message as the handoff's instructions.

import fs from "node:fs";
import path from "node:path";

export const MAX_MODELS = 3;
const BACKENDS = new Set(["claude", "codex", "opencode", "antigravity"]);
const EFFORTS = new Set(["auto", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"]);
const MODEL = /^[A-Za-z0-9._:/[\]-]{1,120}$/;
const ACCOUNT = /^[a-z0-9]{1,32}$/;
const RUN_ID = /^[A-Za-z0-9._-]{1,200}$/;
// The words a used-up allowance is reported in, as the app reads a failed
// turn (cloud/app/app.js QUOTA).
const USAGE_OUT = /quota|usage limit|limit reached|rate.?limit|resource.?exhausted|out of credits|insufficient credits/i;
// How much of a Codex rollout's end is read for its last turn.
const ROLLOUT_TAIL = 256 * 1024;

const modelKey = (m) => {
  const acct = m?.account && m.account !== "main" ? `@${m.account}` : "";
  return `${m.backend}/${m.model}${acct}`;
};

/** The list as sent, checked; throws what is wrong with it. */
export function checkModels(models) {
  if (!Array.isArray(models)) throw new Error("models must be a list");
  if (models.length > MAX_MODELS) throw new Error(`at most ${MAX_MODELS} models`);
  const seen = new Set();
  return models.map((m, i) => {
    const at = `model ${i + 1}`;
    if (!m || typeof m !== "object") throw new Error(`${at} must be an object`);
    if (!BACKENDS.has(m.backend)) throw new Error(`${at}: unknown harness ${String(m.backend)}`);
    if (typeof m.model !== "string" || !MODEL.test(m.model)) throw new Error(`${at}: a model id is required`);
    if (!EFFORTS.has(m.effort)) throw new Error(`${at}: effort must be auto, low, medium, high, xhigh, max, ultra or persistent`);
    if (typeof m.account !== "string" || !ACCOUNT.test(m.account)) throw new Error(`${at}: account must be main or an account id`);
    const key = modelKey(m);
    if (seen.has(key)) throw new Error(`${at}: ${m.model} is already in the list`);
    seen.add(key);
    return { backend: m.backend, model: m.model, effort: m.effort, account: m.account };
  });
}

/**
 * The end of a Codex turn that ran out, from its rollout's text: the last
 * turn's `task_complete` carrying `usage_limit_exceeded`, with no turn
 * started after it. `{ key, detail }` or null.
 */
export function codexUsageStop(text) {
  const lines = String(text || "").split("\n");
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (line.includes('"type":"task_started"') || line.includes('"type":"user_message"')) return null;
    if (!line.includes('"type":"task_complete"')) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      return null;
    }
    const payload = entry?.payload;
    const error = payload?.error;
    if (error?.codex_error_info !== "usage_limit_exceeded") return null;
    return { key: `codex:${payload.turn_id ?? entry.timestamp ?? i}`, detail: String(error.message || "Codex usage limit reached").slice(0, 300) };
  }
  return null;
}

/** Whether a row's turn ended because its usage ran out: `{ key, detail }` or null. */
export function usageFailure(record, codexStop = null) {
  const detail = typeof record?.attentionDetail === "string" ? record.attentionDetail : "";
  if (record?.attention === "error" && USAGE_OUT.test(detail)) {
    return { key: `${modelKey(record)}@${record.lastUserInputAt ?? record.updatedAt ?? ""}`, detail: detail.slice(0, 300) };
  }
  return record?.backend === "codex" ? codexStop : null;
}

/**
 * What to do for one chat now. `failure` is usageFailure's answer, `settled`
 * whether its row has ended its turn, `refusal(model)` why the machine could
 * not run that model now ("" when it can). Returns one of
 *   { kind: "none" }
 *   { kind: "save", entry }               a chain ended well: tried cleared
 *   { kind: "restore", entry, to }        5h / pool usage reset on higher-priority same-harness model
 *   { kind: "exhausted", entry, skipped } no model left to carry on with
 *   { kind: "switch", entry, to, skipped }
 * where `entry` is the chat's entry as it should be stored after it, and
 * `skipped` the list's models the machine refused, with why.
 */
export function nextStep(entry, record, failure, settled, refusal) {
  if (!entry?.models?.length) return { kind: "none" };
  const currentModel = {
    backend: record.backend,
    model: record.model,
    effort: record.effort || "auto",
    account: record.account || "main",
  };
  const current = modelKey(currentModel);
  if (!failure) {
    if (!settled) return { kind: "none" };
    // A configured list applies when usage runs out. A healthy chat only
    // switches back while recovering from a usage limit that moved it off
    // its preferred model. A switch the dashboard still holds for the next turn
    // is not sent again; one that could not be applied is no longer held.
    const priorityTargets = entry.preferred && !record.pendingModelSwitch ? [entry.preferred, ...entry.models] : [];
    for (const target of priorityTargets) {
      const targetKey = modelKey(target);
      if (targetKey === current) break;
      // A switch back that failed waits for the user's next message.
      if (targetKey === entry.unrestored) continue;
      if (target.backend === record.backend && !refusal(target)) {
        const clearedPreferred = entry.preferred && modelKey(entry.preferred) === targetKey ? null : entry.preferred ?? null;
        return {
          kind: "restore",
          to: target,
          entry: { ...entry, tried: [], ...(clearedPreferred ? { preferred: clearedPreferred } : { preferred: undefined }) },
        };
      }
    }
    // `handled` stays: a row that still shows the old failure for a moment
    // must not set it off again.
    if (entry.tried?.length) return { kind: "save", entry: { ...entry, tried: [] } };
    return { kind: "none" };
  }
  if (failure.key === entry.handled) return { kind: "none" };
  const preferred = entry.preferred ?? currentModel;
  const tried = new Set([...(entry.tried ?? []), current]);
  const skipped = [];
  const candidates = [
    ...(entry.preferred && modelKey(entry.preferred) !== current ? [entry.preferred] : []),
    ...entry.models,
  ];
  for (const candidate of candidates) {
    const key = modelKey(candidate);
    if (tried.has(key)) continue;
    const why = refusal(candidate);
    if (why) {
      skipped.push({ model: candidate, why });
      tried.add(key);
      continue;
    }
    tried.add(key);
    const backToPreferred = modelKey(preferred) === key;
    return {
      kind: "switch",
      to: candidate,
      skipped,
      entry: {
        ...entry,
        handled: failure.key,
        tried: [...tried],
        ...(backToPreferred ? { preferred: undefined } : { preferred }),
      },
    };
  }
  return { kind: "exhausted", skipped, entry: { ...entry, handled: failure.key, tried: [...tried], preferred } };
}

/** The carry-on message the next model starts on. */
export function carryOnMessage(fromName) {
  return `Usage ran out on ${fromName}. Continue the last request from where it stopped.`;
}

function readTail(file, bytes) {
  const fd = fs.openSync(file, "r");
  try {
    const size = fs.fstatSync(fd).size;
    const length = Math.min(size, bytes);
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, size - length);
    const text = buffer.toString("utf8");
    // A cut first line is not a whole entry.
    return length < size ? text.slice(text.indexOf("\n") + 1) : text;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * The machine's side: the lists, the check and the switch.
 *   readRun(repoDir, runId)        the chat's run.json, or null
 *   settled(record)                whether its row has ended its turn
 *   rollout(record)                a Codex chat's rollout file, or null
 *   refusal(model)                 why the machine can't run it now, or ""
 *   name(backend, model)           a model in words ("Opus 5.5")
 *   switchModel(project, runId, to, message)  same harness, message first
 *   moveHarness(project, runId, to, message)  another harness
 *   log(message)
 */
export function createUsageFallback(deps) {
  const cache = new Map(); // file -> { mtimeMs, size, all }
  const busy = new Set(); // `${dir}|${runId}` being switched
  let checking = false;

  const fileOf = (repoDir) => path.join(repoDir, ".rudder", "usage-fallback.json");

  function readAll(repoDir) {
    const file = fileOf(repoDir);
    let stat;
    try {
      stat = fs.statSync(file);
    } catch (error) {
      if (error.code === "ENOENT") return {};
      throw error;
    }
    const known = cache.get(file);
    if (known && known.mtimeMs === stat.mtimeMs && known.size === stat.size) return known.all;
    const all = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!all || typeof all !== "object" || Array.isArray(all)) throw new Error(`${file} is not a JSON object`);
    cache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, all });
    return all;
  }

  function writeAll(repoDir, all) {
    const file = fileOf(repoDir);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(all, null, 2)}\n`);
    fs.renameSync(tmp, file);
    cache.delete(file);
  }

  function update(repoDir, runId, entry) {
    const all = { ...readAll(repoDir) };
    if (entry) all[runId] = entry;
    else delete all[runId];
    writeAll(repoDir, all);
  }

  /** The chat's list and last switch as its agent row carries them, or null. */
  function summary(repoDir, runId) {
    const entry = readAll(repoDir)[runId];
    if (!entry?.models?.length && !entry?.last) return null;
    return {
      models: (entry.models ?? []).map((m) => ({ ...m, name: deps.name(m.backend, m.model) })),
      preferred: entry.preferred ? { ...entry.preferred, name: deps.name(entry.preferred.backend, entry.preferred.model) } : null,
      last: entry.last ?? null,
    };
  }

  /** Set a chat's list; an empty one turns it off. Returns the new summary. */
  function save(repoDir, runId, models) {
    if (!RUN_ID.test(String(runId))) throw new Error("a chat id is required");
    if (!deps.readRun(repoDir, runId)) throw new Error(`no agent ${runId} in this project`);
    const list = checkModels(models);
    const entry = readAll(repoDir)[runId];
    // A new list starts a new chain; the last switch stays for the notice.
    update(repoDir, runId, list.length || entry?.last ? { models: list, handled: entry?.handled ?? null, tried: [], ...(entry?.preferred ? { preferred: entry.preferred } : {}), last: entry?.last ?? null } : null);
    return summary(repoDir, runId);
  }

  /** Clear `preferred` when the user manually picks a new model or harness. */
  function clearPreferred(repoDir, runId) {
    const entry = readAll(repoDir)[runId];
    if (entry?.preferred) {
      const next = { ...entry };
      delete next.preferred;
      update(repoDir, runId, next);
    }
  }

  /**
   * If a cross-harness preferred model's 5-hour window has reset: `to`, the
   * model the next user turn moves back to, and `done()`, to call once the
   * chat has moved. Until then the preference stays, so a move that fails
   * leaves it to try again.
   */
  function crossHarnessRestore(repoDir, runId) {
    const entry = readAll(repoDir)[runId];
    if (!entry?.preferred) return null;
    const record = deps.readRun(repoDir, runId);
    if (!record || record.backend === entry.preferred.backend) return null;
    if (deps.refusal(entry.preferred)) return null;
    const to = entry.preferred;
    const from = deps.name(record.backend, record.model) || record.model || record.backend;
    const toName = deps.name(to.backend, to.model) || to.model;
    const done = () => {
      const next = { ...entry, tried: [], last: { from, to: toName, at: Date.now(), restored: true } };
      delete next.preferred;
      update(repoDir, runId, next);
    };
    return { to, done };
  }

  function failureOf(record) {
    let codexStop = null;
    if (record.backend === "codex" && record.attention !== "error") {
      const file = deps.rollout(record);
      if (file) codexStop = codexUsageStop(readTail(file, ROLLOUT_TAIL));
    }
    return usageFailure(record, codexStop);
  }

  function labelWithAccount(m, baseName) {
    const label = baseName || m.model || m.backend;
    return m.account && m.account !== "main" ? `${label} (${m.account})` : label;
  }

  async function act(project, runId, entry, record, step, failure) {
    const fromBase = deps.name(record.backend, record.model) || record.model || record.backend;
    const from = labelWithAccount(record, fromBase);
    if (step.kind === "restore") {
      const to = labelWithAccount(step.to, deps.name(step.to.backend, step.to.model));
      try {
        await deps.switchModel(project, runId, step.to, "");
      } catch (error) {
        // The chat is still on the model it was on, so its entry stays as it
        // was, preferred model included, and says nothing of a switch back.
        update(project.dir, runId, { ...entry, unrestored: modelKey(step.to) });
        const said = error instanceof Error ? error.message : String(error);
        deps.log(`usage fallback ${runId}: could not restore ${to}: ${said}`);
        return;
      }
      update(project.dir, runId, { ...step.entry, last: { from, to, at: Date.now(), restored: true } });
      deps.log(`usage fallback ${runId}: usage reset, restored prioritized model ${to}`);
      return;
    }
    for (const { model, why } of step.skipped) {
      deps.log(`usage fallback ${runId}: skipped ${modelKey(model)}: ${why}`);
    }
    if (step.kind === "exhausted") {
      const refused = step.skipped.map(({ model, why }) => `${labelWithAccount(model, deps.name(model.backend, model.model))}: ${why}`).join(" ");
      update(project.dir, runId, { ...step.entry, last: { from, to: null, at: Date.now(), detail: failure.detail, ...(refused ? { error: refused.slice(0, 300) } : {}) } });
      deps.log(`usage fallback ${runId}: usage ran out on ${from}, no model left to continue with`);
      return;
    }
    const to = labelWithAccount(step.to, deps.name(step.to.backend, step.to.model));
    // Stored first: a switch that takes a while is not started twice.
    update(project.dir, runId, { ...step.entry, last: { from, to, at: Date.now(), detail: failure.detail } });
    const message = carryOnMessage(from);
    try {
      if (step.to.backend === record.backend) await deps.switchModel(project, runId, step.to, message);
      else await deps.moveHarness(project, runId, step.to, message);
      deps.log(`usage fallback ${runId}: usage ran out on ${from}, continued with ${to}`);
    } catch (error) {
      const said = error instanceof Error ? error.message : String(error);
      update(project.dir, runId, { ...step.entry, last: { from, to, at: Date.now(), detail: failure.detail, error: said.slice(0, 300) } });
      deps.log(`usage fallback ${runId}: could not continue with ${to}: ${said}`);
    }
  }

  async function checkProject(project) {
    const all = readAll(project.dir);
    for (const [runId, entry] of Object.entries(all)) {
      const id = `${project.dir}|${runId}`;
      if (!entry?.models?.length || busy.has(id)) continue;
      const record = deps.readRun(project.dir, runId);
      if (!record) continue;
      const failure = failureOf(record);
      const step = nextStep(entry, record, failure, deps.settled(record), deps.refusal);
      if (step.kind === "none") continue;
      if (step.kind === "save") {
        update(project.dir, runId, step.entry);
        continue;
      }
      busy.add(id);
      try {
        await act(project, runId, entry, record, step, failure);
      } finally {
        busy.delete(id);
      }
    }
  }

  /** The user sent the chat a message: the next failure starts a new chain. */
  function userSent(repoDir, runId) {
    const entry = readAll(repoDir)[runId];
    if (entry?.tried?.length || entry?.unrestored) update(repoDir, runId, { ...entry, tried: [], unrestored: undefined });
  }

  /** One pass over the open projects' lists. Overlapping calls skip. */
  async function check(projects) {
    if (checking) return;
    checking = true;
    try {
      for (const project of projects) {
        try {
          await checkProject(project);
        } catch (error) {
          deps.log(`usage fallback in ${project.name}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    } finally {
      checking = false;
    }
  }

  return { check, save, summary, userSent, clearPreferred, crossHarnessRestore };
}
