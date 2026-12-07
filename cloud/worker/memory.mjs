// Global shared memory across every agent, task, and harness on this home,
// backed by a local `supermemory-server` daemon.
//
// - Runs `supermemory-server` locally on 127.0.0.1:6767 with data persisted in
//   `<persistHome>/.rudder/supermemory`.
// - Exposes global (`global`) and per-project (`project_<slug>`) namespaces so
//   any agent on any task or harness (Claude, Codex, Antigravity, OpenCode) can
//   search/save shared facts and read sibling agents (`list_agents`, `read_agent`).
// - Automatically indexes settled agent turns/completions in the background so
//   other agents stay up to date without manual ceremony.

import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";

export const MEMORY_SERVER = "rudder_memory";
export const DEFAULT_MEMORY_PORT = 6767;

export const PROVIDER_ENV_KEYS = ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "GROQ_API_KEY"];
const ALLOWED_ENV_KEYS = new Set([...PROVIDER_ENV_KEYS, "OPENAI_BASE_URL", "OPENAI_MODEL", "SUPERMEMORY_EMBEDDING_RAM_LIMIT"]);
const SETTLED_STATUSES = new Set(["done", "review", "waiting"]);
const MIN_SYNC_CHARS = 40;
const HEALTH_TIMEOUT_MS = 2000;
const API_TIMEOUT_MS = 15_000;
const SYNC_DEBOUNCE_MS = 4000;
const RESTART_BACKOFF_MS = [5000, 15_000, 30_000];

export function sanitizeNamespace(raw) {
  const slug = String(raw || "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 64);
  return slug || "global";
}

export function namespaceFor(scope, projectName) {
  if (scope === "global") return "global";
  if (projectName) return `project_${sanitizeNamespace(projectName)}`;
  return "global";
}

export function parseEnvFile(text) {
  const out = {};
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith("\"") && value.endsWith("\"")) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (key && value) out[key] = value;
  }
  return out;
}

function serializeEnvFile(values) {
  const lines = [];
  for (const [key, value] of Object.entries(values)) {
    if (!ALLOWED_ENV_KEYS.has(key) || !value) continue;
    const safe = String(value).replace(/[\r\n]/g, "");
    lines.push(`${key}=${safe}`);
  }
  return lines.length ? `${lines.join("\n")}\n` : "";
}

function writeFileAtomic(file, text, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, text, { mode });
  fs.renameSync(tmp, file);
}

function readText(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

function isExecutable(file) {
  if (!file) return false;
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function findSupermemoryBinary({ dataDir, home, env = process.env }) {
  const candidates = [
    env.SUPERMEMORY_BIN,
    "/usr/local/bin/supermemory-server",
    path.join(dataDir, "bin", "supermemory-server"),
    path.join(home, ".local", "bin", "supermemory-server"),
    "/opt/supermemory/bin/supermemory-server",
  ];
  for (const candidate of candidates) {
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

function configuredProviders(env) {
  return PROVIDER_ENV_KEYS.filter((key) => typeof env[key] === "string" && env[key].trim().length > 0);
}

function clip(text, max) {
  const value = String(text ?? "").trim();
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

export function createMemoryService({
  home,
  dataDir,
  baseEnv = process.env,
  port = Number(process.env.SUPERMEMORY_PORT) || DEFAULT_MEMORY_PORT,
  log = () => {},
  syncDebounceMs = SYNC_DEBOUNCE_MS,
}) {
  const envFile = path.join(dataDir, "env");
  const encEnvFile = path.join(dataDir, "env.enc");
  const apiKeyFile = path.join(dataDir, "api-key");
  const syncStateFile = path.join(dataDir, "rudder-sync-state.json");
  const baseUrl = `http://127.0.0.1:${port}`;

  let child = null;
  let stopped = false;
  let state = "stopped"; // stopped | not_installed | needs_key | starting | ready | error
  let lastError = null;
  let restartAttempts = 0;
  let restartTimer = null;
  let healthTimer = null;
  let syncTimer = null;
  let syncing = false;
  let pendingSnapshots = null;
  let syncCount = 0;
  let lastSyncAt = null;

  function loadStoredEnv() {
    return parseEnvFile(readText(envFile) || "");
  }

  function effectiveEnv() {
    const stored = loadStoredEnv();
    return {
      ...baseEnv,
      ...stored,
      SUPERMEMORY_DATA_DIR: dataDir,
      SUPERMEMORY_HOST: "127.0.0.1",
      SUPERMEMORY_PORT: String(port),
      SUPERMEMORY_NO_OPEN: "1",
      SUPERMEMORY_DISABLE_TELEMETRY: "1",
      SUPERMEMORY_HIDE_API_KEY_IN_LOGS: "1",
    };
  }

  function readApiKey() {
    const token = readText(apiKeyFile)?.trim();
    return token || null;
  }

  async function probeHealth() {
    try {
      const res = await fetch(`${baseUrl}/v3/health`, { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) });
      if (!res.ok) return false;
      const body = await res.json().catch(() => null);
      return body?.status === "ok";
    } catch {
      return false;
    }
  }

  async function api(method, pathname, body) {
    if (state !== "ready") {
      if (await probeHealth()) {
        state = "ready";
        lastError = null;
      } else {
        throw new Error(
          state === "needs_key"
            ? "Shared memory needs a model provider API key (OPENAI_API_KEY, ANTHROPIC_API_KEY, GEMINI_API_KEY, or GROQ_API_KEY). Add one in MCP & Memory settings."
            : state === "not_installed"
              ? "supermemory-server is not installed on this machine."
              : `Shared memory is ${state}${lastError ? `: ${lastError}` : ""}`,
        );
      }
    }
    const token = readApiKey();
    if (!token) throw new Error(`Supermemory API key not found at ${apiKeyFile}`);
    const res = await fetch(`${baseUrl}${pathname}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
    const text = await res.text();
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = text;
    }
    if (!res.ok) {
      const rawErr = parsed && typeof parsed === "object" ? (parsed.error ?? parsed.message ?? parsed) : text;
      const msg = typeof rawErr === "string" ? rawErr : JSON.stringify(rawErr || `HTTP ${res.status}`);
      throw new Error(`Supermemory ${method} ${pathname}: ${String(msg).slice(0, 300)}`);
    }
    return parsed;
  }

  function clearTimers() {
    if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
    if (healthTimer) { clearTimeout(healthTimer); healthTimer = null; }
    if (syncTimer) { clearTimeout(syncTimer); syncTimer = null; }
  }

  function waitUntilReady(attempt = 0) {
    if (stopped || !child) return;
    probeHealth().then((ok) => {
      if (stopped || !child) return;
      if (ok && readApiKey()) {
        state = "ready";
        lastError = null;
        restartAttempts = 0;
        log(`memory: supermemory ready on ${baseUrl}`);
        return;
      }
      if (attempt < 40) {
        healthTimer = setTimeout(() => waitUntilReady(attempt + 1), 500);
        healthTimer.unref?.();
      } else {
        state = "error";
        lastError = "supermemory-server did not become healthy within 20s";
        log(`memory: ${lastError}`);
      }
    }).catch(() => {});
  }

  async function start() {
    stopped = false;
    clearTimers();
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });

    if (await probeHealth() && readApiKey()) {
      state = "ready";
      lastError = null;
      log(`memory: connected to running supermemory on ${baseUrl}`);
      return status();
    }

    const bin = findSupermemoryBinary({ dataDir, home, env: baseEnv });
    if (!bin) {
      state = "not_installed";
      lastError = "supermemory-server binary not found";
      log(`memory: ${lastError}`);
      return status();
    }

    const env = effectiveEnv();
    const providers = configuredProviders(env);
    const hasEncryptedEnv = fs.existsSync(encEnvFile);
    if (!providers.length && !hasEncryptedEnv) {
      state = "needs_key";
      lastError = "Add an OPENAI_API_KEY, ANTHROPIC_API_KEY, GEMINI_API_KEY, or GROQ_API_KEY to enable local Supermemory.";
      log("memory: waiting for model provider API key");
      return status();
    }

    if (child) {
      try { child.kill("SIGTERM"); } catch { /* gone */ }
      child = null;
    }

    state = "starting";
    lastError = null;
    let stderrTail = "";
    const spawned = spawn(bin, [], {
      cwd: dataDir,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    child = spawned;
    const capture = (chunk) => {
      stderrTail = (stderrTail + chunk.toString("utf8")).slice(-2000);
    };
    spawned.stdout.on("data", capture);
    spawned.stderr.on("data", capture);
    spawned.on("error", (error) => {
      if (child !== spawned) return;
      child = null;
      state = "error";
      lastError = error.message;
      log(`memory: failed to start supermemory-server: ${error.message}`);
    });
    spawned.on("exit", (code, signal) => {
      if (child !== spawned) return;
      child = null;
      if (stopped) {
        state = "stopped";
        return;
      }
      const line = stderrTail.split("\n").map((s) => s.trim()).filter(Boolean).slice(-2).join(" | ");
      state = "error";
      lastError = line || `exited (${signal || code})`;
      log(`memory: supermemory-server stopped (${signal || code}): ${lastError}`);
      const delay = RESTART_BACKOFF_MS[Math.min(restartAttempts, RESTART_BACKOFF_MS.length - 1)];
      restartAttempts += 1;
      restartTimer = setTimeout(() => { void start(); }, delay);
      restartTimer.unref?.();
    });
    waitUntilReady(0);
    return status();
  }

  function stop() {
    stopped = true;
    clearTimers();
    if (child) {
      try { child.kill("SIGTERM"); } catch { /* gone */ }
      child = null;
    }
    state = "stopped";
  }

  async function restart() {
    stop();
    await new Promise((resolve) => setTimeout(resolve, 300));
    return start();
  }

  async function setKey({ provider, apiKey, baseUrl: customBaseUrl, model }) {
    const keyName = PROVIDER_ENV_KEYS.includes(provider) ? provider : null;
    if (!keyName) throw new Error(`Provider must be one of: ${PROVIDER_ENV_KEYS.join(", ")}`);
    const trimmed = String(apiKey || "").trim();
    if (!trimmed) throw new Error("API key cannot be empty");
    const current = loadStoredEnv();
    current[keyName] = trimmed;
    if (customBaseUrl !== undefined) {
      if (String(customBaseUrl).trim()) current.OPENAI_BASE_URL = String(customBaseUrl).trim();
      else delete current.OPENAI_BASE_URL;
    }
    if (model !== undefined) {
      if (String(model).trim()) current.OPENAI_MODEL = String(model).trim();
      else delete current.OPENAI_MODEL;
    }
    writeFileAtomic(envFile, serializeEnvFile(current), 0o600);
    return restart();
  }

  async function clearKey({ provider } = {}) {
    const current = loadStoredEnv();
    if (provider && PROVIDER_ENV_KEYS.includes(provider)) {
      delete current[provider];
    } else {
      for (const key of PROVIDER_ENV_KEYS) delete current[key];
      delete current.OPENAI_BASE_URL;
      delete current.OPENAI_MODEL;
    }
    const serialized = serializeEnvFile(current);
    if (serialized) writeFileAtomic(envFile, serialized, 0o600);
    else {
      fs.rmSync(envFile, { force: true });
      fs.rmSync(encEnvFile, { force: true });
    }
    return restart();
  }

  function status() {
    const env = effectiveEnv();
    const bin = findSupermemoryBinary({ dataDir, home, env: baseEnv });
    const encryptedEnv = fs.existsSync(encEnvFile);
    return {
      state,
      url: baseUrl,
      installed: Boolean(bin),
      providers: configuredProviders(env),
      encryptedEnv,
      syncCount,
      lastSyncAt,
      ...(lastError ? { error: lastError } : {}),
    };
  }

  // -------------------------------------------------------------------------
  // Supermemory REST operations
  // -------------------------------------------------------------------------

  async function search({ query, scope = "all", project, limit = 8 }) {
    const q = String(query || "").trim();
    if (!q) throw new Error("query is required");
    const cappedLimit = Math.max(1, Math.min(25, Math.round(Number(limit) || 8)));
    const namespaces = [];
    if (scope === "global") {
      namespaces.push("global");
    } else if (scope === "project") {
      namespaces.push(namespaceFor("project", project));
    } else {
      if (project) namespaces.push(namespaceFor("project", project));
      if (!namespaces.includes("global")) namespaces.push("global");
    }

    const responses = await Promise.all(
      namespaces.map(async (ns) => {
        try {
          const data = await api("POST", `/ns/${encodeURIComponent(ns)}/search`, {
            query: q,
            limit: cappedLimit,
            searchMode: "hybrid",
          });
          const items = Array.isArray(data?.results) ? data.results : Array.isArray(data) ? data : [];
          return items.map((item) => ({ ...item, _namespace: ns }));
        } catch (error) {
          if (namespaces.length === 1) throw error;
          log(`memory: search ${ns} failed: ${error.message}`);
          return [];
        }
      }),
    );

    const seen = new Set();
    const merged = [];
    for (const group of responses) {
      for (const item of group) {
        const key = item.id || item.memory || item.chunk || JSON.stringify(item);
        if (seen.has(key)) continue;
        seen.add(key);
        merged.push(item);
      }
    }
    merged.sort((a, b) => (Number(b.similarity ?? b.score ?? 0) - Number(a.similarity ?? a.score ?? 0)));
    return { namespaces, results: merged.slice(0, cappedLimit) };
  }

  async function save({ content, scope = "project", project, tags, customId, metadata = {} }) {
    const text = String(content || "").trim();
    if (!text) throw new Error("content is required");
    const ns = namespaceFor(scope, project);
    const meta = {
      source: "rudder",
      ...(project ? { project: String(project) } : {}),
      ...(Array.isArray(tags) && tags.length ? { tags: tags.map(String).slice(0, 12).join(",") } : {}),
      updatedAt: new Date().toISOString(),
      ...metadata,
    };
    const payload = {
      content: text,
      metadata: meta,
      ...(customId ? { id: String(customId) } : {}),
    };
    const result = await api("POST", `/ns/${encodeURIComponent(ns)}/document`, payload);
    return { namespace: ns, result };
  }

  async function profile({ scope = "project", project } = {}) {
    const ns = namespaceFor(scope, project);
    const result = await api("POST", `/ns/${encodeURIComponent(ns)}/profile`, {});
    return { namespace: ns, result };
  }

  async function list({ scope = "project", project, limit = 20 } = {}) {
    const ns = namespaceFor(scope, project);
    const capped = Math.max(1, Math.min(50, Math.round(Number(limit) || 20)));
    const result = await api("POST", `/ns/${encodeURIComponent(ns)}/list/documents?limit=${capped}`, {});
    return { namespace: ns, result };
  }

  async function forget({ query, scope = "project", project }) {
    const q = String(query || "").trim();
    if (!q) throw new Error("query is required");
    const ns = namespaceFor(scope, project);
    const result = await api("DELETE", `/ns/${encodeURIComponent(ns)}/memories/semantic`, { query: q, dryRun: false });
    return { namespace: ns, result };
  }

  // -------------------------------------------------------------------------
  // Automatic background sync of settled agent turns/completions
  // -------------------------------------------------------------------------

  function loadSyncState() {
    try {
      const raw = JSON.parse(readText(syncStateFile) || "{}");
      return raw && typeof raw === "object" ? raw : {};
    } catch {
      return {};
    }
  }

  function saveSyncState(map) {
    const entries = Object.entries(map);
    const trimmed = entries.length > 500 ? Object.fromEntries(entries.slice(-500)) : map;
    writeFileAtomic(syncStateFile, `${JSON.stringify(trimmed, null, 2)}\n`, 0o600);
  }

  async function flushObserved() {
    if (syncing || !pendingSnapshots || state !== "ready") return;
    syncing = true;
    const snapshots = pendingSnapshots;
    pendingSnapshots = null;
    try {
      const watermarks = loadSyncState();
      let dirty = false;
      for (const proj of snapshots) {
        if (!proj || proj.coordinator || proj.status === "cloning") continue;
        const projectName = proj.name || proj.workspaceId;
        for (const agent of proj.agents || []) {
          if (!agent?.id || !SETTLED_STATUSES.has(agent.status)) continue;
          const outcome = String(agent.summary || agent.lastMessage || "").trim();
          if (outcome.length < MIN_SYNC_CHARS) continue;
          const digestInput = JSON.stringify({
            id: agent.id,
            status: agent.status,
            title: agent.title || "",
            outcome: outcome.slice(0, 1800),
          });
          const hash = crypto.createHash("sha256").update(digestInput).digest("hex").slice(0, 16);
          const key = `${proj.workspaceId || projectName}/${agent.id}`;
          if (watermarks[key] === hash) continue;

          const body = [
            `Project: ${projectName}`,
            `Agent: ${agent.id} (${agent.backend || "agent"}${agent.model ? ` / ${agent.model}` : ""})`,
            `Task: ${clip(agent.title || agent.task || agent.id, 200)}`,
            `Status: ${agent.status}`,
            `Outcome: ${clip(outcome, 1800)}`,
          ].join("\n");

          try {
            await save({
              content: body,
              scope: "project",
              project: projectName,
              customId: `rudder-agent-${agent.id}`,
              tags: ["agent-outcome", agent.status, agent.backend || "agent"],
              metadata: { agentId: agent.id, taskTitle: clip(agent.title || "", 120), status: agent.status },
            });
            if (agent.status === "done" || agent.status === "review") {
              await save({
                content: `[${projectName}] ${clip(agent.title || agent.id, 140)} (${agent.status}): ${clip(outcome, 600)}`,
                scope: "global",
                customId: `rudder-global-${agent.id}`,
                tags: ["cross-project", projectName, agent.status],
                metadata: { agentId: agent.id, project: projectName, status: agent.status },
              });
            }
            watermarks[key] = hash;
            dirty = true;
            syncCount += 1;
            lastSyncAt = new Date().toISOString();
          } catch (error) {
            log(`memory: auto-sync ${key} failed: ${error.message}`);
          }
        }
      }
      if (dirty) saveSyncState(watermarks);
    } finally {
      syncing = false;
      if (pendingSnapshots) {
        syncTimer = setTimeout(() => { void flushObserved(); }, syncDebounceMs);
        syncTimer.unref?.();
      }
    }
  }

  function observeProjects(projectSnapshots) {
    if (state !== "ready") return;
    pendingSnapshots = projectSnapshots;
    if (syncTimer) return;
    syncTimer = setTimeout(() => {
      syncTimer = null;
      void flushObserved();
    }, syncDebounceMs);
    syncTimer.unref?.();
  }

  async function handle(params) {
    const op = params?.op;
    if (op === "status") return status();
    if (op === "setKey") return setKey(params);
    if (op === "clearKey") return clearKey(params);
    if (op === "restart") return restart();
    if (op === "search") return search(params);
    if (op === "save") return save(params);
    if (op === "profile") return profile(params);
    if (op === "list") return list(params);
    throw new Error(`Unknown memory op: ${op}`);
  }

  return {
    start,
    stop,
    restart,
    status,
    setKey,
    clearKey,
    search,
    save,
    profile,
    list,
    forget,
    observeProjects,
    flushObserved,
    handle,
  };
}

// ---------------------------------------------------------------------------
// Global MCP tools for every agent on every harness:
//   - Shared Supermemory tools (search, save, profile, list, forget)
//   - Read-only sibling agent visibility (list_agents, read_agent)
// ---------------------------------------------------------------------------

export const MEMORY_TOOLS = [
  {
    name: "memory_search",
    description: "Search Rudder's global shared Supermemory across tasks, projects, and harnesses. Defaults to searching both the current project and global memory.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "What to search for (natural language or keywords)." },
        scope: { type: "string", enum: ["all", "project", "global"], description: "Where to search: all (current project + global, default), project, or global." },
        project: { type: "string", description: "Optional project name when searching a specific project's memory." },
        limit: { type: "integer", minimum: 1, maximum: 25, description: "Maximum number of memories to return (default 8)." },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "memory_save",
    description: "Save a durable fact, decision, user preference, or discovery to Rudder's global shared Supermemory so future agents and sibling tasks inherit it.",
    inputSchema: {
      type: "object",
      properties: {
        content: { type: "string", description: "Concise, self-contained fact, decision, preference, or outcome to remember." },
        scope: { type: "string", enum: ["project", "global"], description: "project (default, for repo/task knowledge) or global (user preferences, cross-project facts)." },
        project: { type: "string", description: "Optional project name (defaults to the caller's project)." },
        tags: { type: "array", items: { type: "string" }, description: "Optional short tags." },
      },
      required: ["content"],
      additionalProperties: false,
    },
  },
  {
    name: "memory_profile",
    description: "Get the compiled Supermemory profile (stable facts + recent context) for the current project or global workspace.",
    inputSchema: {
      type: "object",
      properties: {
        scope: { type: "string", enum: ["project", "global"], description: "project (default) or global." },
        project: { type: "string", description: "Optional project name." },
        query: { type: "string", description: "Optional focus query to retrieve relevant memories alongside the profile." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "memory_list",
    description: "List recent documents stored in Rudder's shared Supermemory.",
    inputSchema: {
      type: "object",
      properties: {
        scope: { type: "string", enum: ["project", "global"], description: "project (default) or global." },
        project: { type: "string", description: "Optional project name." },
        limit: { type: "integer", minimum: 1, maximum: 50, description: "Max documents to list (default 20)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "memory_forget",
    description: "Forget outdated or incorrect memories matching a query in Supermemory.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Description of the outdated/incorrect memory to forget." },
        scope: { type: "string", enum: ["project", "global"], description: "project (default) or global." },
        project: { type: "string", description: "Optional project name." },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "list_agents",
    description: "Read-only list of projects and sibling agents on this machine (id, title, status, backend, model, last activity and last message).",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "Only this project (name or id)." },
        include_old: { type: "boolean", description: "Also list agents idle for more than a day." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "read_agent",
    description: "Read-only view of a sibling agent's task, status, pending prompts, and latest conversation messages.",
    inputSchema: {
      type: "object",
      properties: {
        agent: { type: "string", description: "The agent's id, as list_agents shows it." },
        project: { type: "string", description: "Project name or id. Optional when the agent id is unique." },
        messages: { type: "integer", minimum: 1, maximum: 80, description: "How many recent messages (default 20)." },
      },
      required: ["agent"],
      additionalProperties: false,
    },
  },
];

function formatSearchResults(namespaces, results) {
  if (!results.length) return `No memories found in ${namespaces.join(", ")}.`;
  return results.map((item, idx) => {
    const ns = item._namespace || "memory";
    const score = typeof item.similarity === "number" ? ` (${item.similarity.toFixed(2)})`
      : typeof item.score === "number" ? ` (${item.score.toFixed(2)})` : "";
    const body = item.memory || item.chunk || item.content || item.title || JSON.stringify(item);
    return `${idx + 1}. [${ns}${score}] ${String(body).trim()}`;
  }).join("\n\n");
}

function resolveCallerProject(projects, { caller, cwd }) {
  const list = projects().filter((p) => !p.coordinator && p.status !== "cloning");
  if (caller) {
    for (const p of list) {
      if (p.agents().some((a) => a.id === caller)) return p.name;
    }
  }
  if (cwd) {
    const resolved = path.resolve(cwd);
    for (const p of list) {
      if (p.dir && (resolved === p.dir || resolved.startsWith(`${p.dir}${path.sep}`))) {
        return p.name;
      }
    }
  }
  return null;
}

export function createMemoryTools({ memory, coordinatorTools, projects }) {
  return {
    list: () => MEMORY_TOOLS,
    async call(name, args = {}, context = {}) {
      if (name === "list_agents" || name === "read_agent") {
        if (!coordinatorTools) throw new Error("Agent directory is not available.");
        return coordinatorTools.call(name, args, context);
      }
      const project = args.project || resolveCallerProject(projects, context);
      if (name === "memory_search") {
        const { namespaces, results } = await memory.search({
          query: args.query,
          scope: args.scope || "all",
          project,
          limit: args.limit,
        });
        return formatSearchResults(namespaces, results);
      }
      if (name === "memory_save") {
        const { namespace } = await memory.save({
          content: args.content,
          scope: args.scope || "project",
          project,
          tags: args.tags,
          metadata: context.caller ? { agentId: context.caller } : {},
        });
        return `Saved to Supermemory (${namespace}).`;
      }
      if (name === "memory_profile") {
        const { namespace, result } = await memory.profile({
          scope: args.scope || "project",
          project,
          query: args.query,
        });
        return `Profile (${namespace}):\n${JSON.stringify(result, null, 2)}`;
      }
      if (name === "memory_list") {
        const { namespace, result } = await memory.list({
          scope: args.scope || "project",
          project,
          limit: args.limit,
        });
        return `Documents (${namespace}):\n${JSON.stringify(result, null, 2)}`;
      }
      if (name === "memory_forget") {
        const { namespace } = await memory.forget({
          query: args.query,
          scope: args.scope || "project",
          project,
        });
        return `Forgot matching memories in ${namespace}.`;
      }
      throw new Error(`unknown tool: ${name}`);
    },
  };
}

// ---------------------------------------------------------------------------
// Unix socket broker for memory-mcp.mjs (same framing as coordinator.mjs).
// ---------------------------------------------------------------------------

export function startMemoryBroker({ socketPath, tools, log }) {
  fs.rmSync(socketPath, { force: true });
  const server = net.createServer((socket) => {
    const abort = new AbortController();
    let buffer = "";
    let handled = false;
    socket.setEncoding("utf8");
    socket.on("close", () => abort.abort());
    socket.on("error", () => abort.abort());
    socket.on("data", (chunk) => {
      if (handled) return;
      buffer += chunk;
      if (buffer.length > 1_000_000) {
        handled = true;
        socket.destroy();
        return;
      }
      const end = buffer.indexOf("\n");
      if (end < 0) return;
      handled = true;
      const reply = (message) => {
        if (!socket.destroyed) socket.end(`${JSON.stringify(message)}\n`);
      };
      let request;
      try {
        request = JSON.parse(buffer.slice(0, end));
      } catch {
        reply({ ok: false, error: "bad request" });
        return;
      }
      if (request?.op === "tools") {
        reply({ ok: true, tools: tools.list() });
        return;
      }
      if (request?.op !== "call") {
        reply({ ok: false, error: "unknown op" });
        return;
      }
      tools.call(String(request.name || ""), request.arguments ?? {}, {
        signal: abort.signal,
        caller: typeof request.caller === "string" ? request.caller : null,
        cwd: typeof request.cwd === "string" ? request.cwd : null,
      })
        .then((text) => reply({ ok: true, text: String(text) }))
        .catch((error) => reply({ ok: false, error: error?.message || String(error) }));
    });
  });
  server.on("error", (error) => log(`memory broker: ${error.message}`));
  server.listen(socketPath, () => {
    try { fs.chmodSync(socketPath, 0o600); } catch { /* gone */ }
  });
  return server;
}
