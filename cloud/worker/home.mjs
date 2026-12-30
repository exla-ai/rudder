#!/usr/bin/env node
// Rudder home machine supervisor.
//
// One long-lived machine per account holds every repo under ~/code (cloned from
// GitHub, which stays the source of truth) and runs one Rudder dashboard per
// repo. This process:
//   1. writes the vault (credentials, config) and persists agent state on the
//      volume so conversations survive a stop/start,
//   2. joins the user's tailnet once they connect Tailscale from the app
//      (tailscale-login.mjs) and publishes any dev server an agent starts as
//      an HTTPS preview,
//   3. keeps one control socket to the control plane: the repo list comes down,
//      project state goes up, and the phone app's requests arrive as RPCs,
//   4. bridges each repo's dashboard PTY to its workspace channel, so
//      `rudder cloud` in that repo on a laptop attaches to it.

import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { WebSocket } from "ws";
import pty from "node-pty";
import { writeTerminalColors } from "./theme.mjs";

import { backgroundCommand, lastAssistantText, userTask, transcriptFile, recentConversation, transcriptImage, transcriptDetail, transcriptEtag, transcriptPoll } from "./transcripts.mjs";
import { searchChats } from "./transcript-search.mjs";
import { loadWorkspaceDiff } from "./diff.mjs";
import { handoffPrompt, handoffRefusal, workChanges } from "./handoff.mjs";
import { createUsageFallback } from "./usage-fallback.mjs";
import { createModelReconnect, opencodeConfigs, recentRuns, serverAnswers, WAIT_MS as MODEL_RECONNECT_WAIT_MS } from "./model-reconnect.mjs";
import { activeUsageLimit, antigravityAllPoolsLimit, antigravityError, antigravityModelPools, antigravityProbeArgs, antigravityUsageLimit, applyAccountChecks, claudeProbeArgs, claudeUsageLimit, claudeUsageLimitText, codexProbeArgs, codexUsageLimit, jsonEvents, liftedAccount, opencodeProbeArgs, quotaDetail, routingQuotaCheckFresh } from "./account-usage.mjs";
import { listSubagents } from "./subagents.mjs";
import { agentProcesses, watchOutsideAgents } from "./outside-agents.mjs";
import { readAsks, reviewPermission, askDecision, isAskId, codexAsks, codexAskSteps, codexTypedAnswer, antigravityAsks, antigravityAskSteps, createCodexAnswerQueue } from "./asks.mjs";
import { holdsRestart, phoneStatus, pidAlive, statusFields } from "./agent-status.mjs";
import { sanitizeHomeHookConfigs } from "./hook-paths.mjs";
import { createLoginRunner, stripAnsi } from "./logins.mjs";
import { collectDigestRuns } from "./digest.mjs";
import { readProjectPlan } from "./plan.mjs";
import { readClosedChats } from "./closed-chats.mjs";
import { createListenerWatch, discoverProjectPreviewProcesses, ignoredPreviewProcess, probeTailnetUrl, runTailnetCommand } from "./tailscale-previews.mjs";
import { createTailscale } from "./tailscale-login.mjs";
import { createTerminalTransport } from "./terminal-transport.mjs";
import { createMachineShell } from "./machine-shell.mjs";
import { createProjectControl } from "./project-control.mjs";
import { RUN_WATCH_MS, createRunWatch, runSignature } from "./run-watch.mjs";
import { queueSteer, readSteerReceipt, waitRunWorking, waitSteerReceipt, withdrawSteer } from "./steer-inbox.mjs";
import { createOutcomeAdvisor } from "./outcome-decisions.mjs";
import { advisedTask, readyModels, recommendTask } from "./task-advice.mjs";
import { decideThreadAsync, isGeneralChat, rememberThreadDecision } from "./thread-decisions.mjs";
import { cleanupPaths, cleanupSummary, createCleanupJob, readProcesses } from "./cleanup.mjs";
import { createComputePriority } from "./compute-priority.mjs";
import { startHomeTelemetry } from "./telemetry.mjs";
import { startBurstBroker } from "./burst-broker.mjs";
import { startCacheProxy } from "./cache-proxy.mjs";
import { BUCK2_CACHE_HOST, removeBuck2CacheConfig, startBuck2Cache } from "./buck2-cache.mjs";
import { agentWorkspaceMode, createMachineStatsCollector, projectWarmBadge } from "./cache-stats.mjs";
import { ensureCodexTrust } from "./codex-trust.mjs";
import { createMcpHub } from "./mcp-hub.mjs";
import { BROWSER_SERVER, createBrowser } from "./browser.mjs";
import { createWrapped, planMonthlyUsd } from "./wrapped.mjs";
import { artifactsRpc } from "./artifacts.mjs";
import { askBtw } from "./btw.mjs";
import { createSlashCommands } from "./slash-commands.mjs";
import { createVibeprintHosts } from "./vibeprint-host.mjs";
import { createHostUpdates, hostInfo, offeredHomeUpdate, readHostUpdateFailure, takeHomeUpdateRequest, writeHomeUpdateStatus } from "./home-host.mjs";
import { createCoordinatorTools, startCoordinatorBroker, writeCoordinatorFiles } from "./coordinator.mjs";
import { createMonitorManager } from "./monitors.mjs";
import { keptMessage } from "./kept-monitors.mjs";
import { createContextAccess } from "./context-decisions.mjs";
import { createMemoryService, createMemoryTools, MEMORY_SERVER, startMemoryBroker } from "./memory.mjs";
import { createFlowManager } from "./flow-runner.mjs";
import { loadAutonomyPolicy, formatPolicyPrompt } from "./autonomy-policy.mjs";
import { evaluateCompletionGate, extractTurnCommandReceipts, inspectWorkspaceDefault, resetCompletionGate } from "./completion-gate.mjs";
import { readWorkLedger, updateWorkLedger, formatLedgerBrief } from "./work-ledger.mjs";
import { createDurableDeliveryQueue } from "./delivery-queue.mjs";
import { collectFleetMetrics } from "./fleet-metrics.mjs";
import { createEvalsManager } from "./evals.mjs";
import { createSelfRsiActions, RSI_RECEIPT } from "./self-rsi-actions.mjs";
import { createSelfRsiObserver } from "./self-rsi-observer.mjs";
import { sleep, toMillis, writeFileAtomic } from "./utils.mjs";

// Rudder's own build, which the home loads its shared modules from: the
// image's /opt/rudder/dist (RUDDER_DIST in the worker Dockerfile), or a
// checkout's dist/ in tests.
const rudderDist = (process.env.RUDDER_DIST || "").trim();
if (!rudderDist) {
  throw new Error("RUDDER_DIST is not set: it names the Rudder dist/ directory the home loads (the worker image sets /opt/rudder/dist)");
}
const fromDist = (file) => pathToFileURL(path.join(rudderDist, file)).href;
const codexAnswerQueue = createCodexAnswerQueue({ changed: scheduleStateSoon });
const { decide, decisionText } = await import(fromDist("decisions.js"));
const { workflowQuestion, deterministicTaskRoute } = await import(fromDist("task-routing.js"));
const { redactTaskSummarySecrets } = await import(fromDist("task-summary.js"));
const { modelName } = await import(fromDist("models.js"));
// Several Claude Code and Codex accounts, each a config dir (src/accounts.ts).
// Paths resolve from the agents' env: RUDDER_HOME here is a flag.
const accounts = await import(fromDist("accounts.js"));
const { writeJson } = await import(fromDist("util.js"));
// The shared tool cache's and warm snapshots' pruners, for the hourly cleanup run.
const toolCache = await import(fromDist("tool-cache.js"));
// Each project's dashboard is rudder-native, started here with the env `rudder`
// would give it. Not `rudder` itself: that left a ~70 MB Node process above
// every dashboard for a board daemon nothing on a home reads (one bound its
// port, the rest failed to), and added ~200 ms to each start.
const { nativeDashboardEnv } = await import(fromDist("native-dashboard-env.js"));
const nativeDashboard = (await import(fromDist("native-binary.js"))).resolveNativeBinaryPath();
if (!nativeDashboard) throw new Error(`rudder-native is not in ${rudderDist}/native: the home cannot start dashboards`);
const { ensureAgentSkills } = await import(fromDist("agent-skills.js"));
const { consolidateAgentInstructions } = await import(fromDist("agent-instructions.js"));

let projectFiles;
async function fileService() {
  if (!projectFiles) {
    const { HomeProjectFiles } = await import(fromDist("project-files/home.js"));
    projectFiles ??= new HomeProjectFiles();
  }
  return projectFiles;
}

// The Files hub: instructions and skills shared by Claude and Codex, and each
// project's guide files (src/project-files/agent-setup.ts).
let agentSetup;
async function agentSetupService() {
  if (!agentSetup) {
    const { AgentSetup } = await import(fromDist("project-files/agent-setup.js"));
    agentSetup ??= new AgentSetup({ projectDirs: () => [...projects.values()].map((p) => p.dir) });
  }
  return agentSetup;
}

const cloudUrl = (process.env.RUDDER_CLOUD_URL || "").trim().replace(/\/$/, "");
const homeId = (process.env.RUDDER_WORKSPACE_ID || "").trim();
const workerToken = (process.env.RUDDER_WORKER_TOKEN || "").trim();
delete process.env.RUDDER_WORKER_TOKEN;
const flyMachineId = (process.env.FLY_MACHINE_ID || "").trim();

// Overridable so the boot can be tested off a real machine.
const VOLUME = process.env.RUDDER_HOME_VOLUME || "/workspace";
const CODE_DIR = path.join(VOLUME, "code");

// Every path ever trusted here, re-applied on each call: the vault carries the
// laptop's ~/.claude.json and rewriting it (boot, and every vault refresh) used
// to drop this machine's trust entries, so a resumed agent sat on Claude's
// "Do you trust this folder?" dialog with nobody to answer it.
const trustedPaths = new Set();

// CLIs the image does not carry (AWS, SSM plugin) install here, on the volume.
const TOOLS_DIR = path.join(VOLUME, "tools");
const TOOLS_BIN = path.join(TOOLS_DIR, "bin");
// Where `rudder-burst` reaches this supervisor for build pool leases.
const BURST_SOCKET = process.env.RUDDER_BURST_SOCKET || path.join(os.tmpdir(), "rudder-burst.sock");
// Where the "All agents" chat's MCP server reaches this supervisor (coordinator.mjs).
const COORDINATOR_SOCKET = path.join(os.tmpdir(), "rudder-all-agents.sock");
// Where the global `rudder_memory` MCP server reaches this supervisor (memory.mjs).
const MEMORY_SOCKET = process.env.RUDDER_MEMORY_SOCKET || path.join(os.tmpdir(), "rudder-memory.sock");
const PERSIST_HOME = path.join(VOLUME, "home");
const HOME = os.homedir() || process.env.HOME || "/home/rudder";
// "Update now" (Alt+r in a dashboard here): status.json and request, home-host.mjs.
const HOME_UPDATE_DIR = path.join(HOME, ".rudder", "home-update");
const TS_SOCKET = process.env.RUDDER_TAILSCALE_SOCKET || path.join(os.tmpdir(), "tailscaled.sock");
// This home's tailnet name, which agents' Vite servers answer to (native pty_terminal.rs).
const TAILNET_NAME_FILE = path.join(PERSIST_HOME, ".rudder", "tailnet-name");
const TS_HOSTNAME = (process.env.RUDDER_TAILSCALE_HOSTNAME || "rudder-home").trim();
// 1.5s: a prompt an agent is blocked on should reach the phone quickly.
const STATE_INTERVAL_MS = 1500;
// How long a send to an idle agent waits for its row to turn Working before
// it answers (steer). A resumed agent that starts its process first takes
// the longest.
const TURN_START_WAIT_MS = 2000;
// How long a returning project's dashboard waits for its boot fetch: 7 times the
// slowest seen on a real home, and short enough that a message held for it
// still answers within Cloud's 20 s.
const FETCH_WAIT_MS = 10_000;
// The run records the app is waiting on, published the moment they change
// (run-watch.mjs).
const runWatch = createRunWatch(() => void publishState().catch((error) => log(`state: ${error.message}`)));
// When usage runs out (usage-fallback.mjs): the models each chat carries on
// with, and the switch, with the app open or not.
const USAGE_FALLBACK_MS = 4000;
const usageFallback = createUsageFallback({
  readRun: (repoDir, runId) => readRunJson(path.join(repoDir, ".rudder", "runs", runId, "run.json")),
  settled: (record) => !["working", "starting"].includes(phoneStatus(record)),
  rollout: (record) => transcriptFile(record, HOME),
  refusal: (to) => handoffRefusal(credentials, to.backend, to.account, harnessLabel(to.backend), to.model) ?? "",
  name: (backend, model) => nameModel(backend, model),
  switchModel: (project, runId, to, message) => observeUsageSwitch(project, "agentModel", {
    runId, ...to, prompt: message,
  }, message ? "usage_fallback" : "usage_restore", switchChatModel),
  moveHarness: (project, runId, to, message) => observeUsageSwitch(project, "agentHarness", {
    runId, ...to, instructions: message, midTask: true, usageFallback: true,
  }, "usage_fallback", moveChatHarness),
  log,
});

// Self-healing durable queue for user sends and model switches (delivery-queue.mjs).
const deliveryQueue = createDurableDeliveryQueue({
  deliverRaw: async (project, payload) => {
    const sent = await deliver(project, payload);
    return sent.code === "agent_exited" ? await signedOutChat(project, payload.taskId) ?? sent : sent;
  },
  triggerUsageFallback: async (project, taskId) => {
    if (!taskId) return { switched: false };
    const before = readRunJson(path.join(project.dir, ".rudder", "runs", taskId, "run.json"));
    await usageFallback.check([project]);
    const after = readRunJson(path.join(project.dir, ".rudder", "runs", taskId, "run.json"));
    const switched = Boolean(
      before && after && (
        before.backend !== after.backend
        || before.model !== after.model
        || before.account !== after.account
        || after.pendingModelSwitch
      ),
    );
    return { switched, taskId };
  },
  waitTurnSettled: async (project, taskId) => {
    if (!taskId) return;
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline) {
      const record = readRunJson(path.join(project.dir, ".rudder", "runs", taskId, "run.json"));
      if (!record || !["working", "starting"].includes(phoneStatus(record))) return;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  },
  storeDir: path.join(PERSIST_HOME, ".rudder", "delivery-queue"),
  log,
});

// When an OpenCode chat's model server could not be reached (model-reconnect.mjs):
// once it answers again, the chat is told to carry on.
const MODEL_RECONNECT_MS = 15_000;
const modelReconnect = createModelReconnect({
  runs: (project) => recentRuns(project.dir, MODEL_RECONNECT_WAIT_MS, readRunJson),
  settled: (record) => !["working", "starting"].includes(phoneStatus(record)),
  configs: (project) => opencodeConfigs(process.env.XDG_CONFIG_HOME?.trim() || path.join(HOME, ".config"), project.dir),
  probe: serverAnswers,
  send: (project, runId, text) => deliveryQueue.send(project, { kind: "steer", taskId: runId, instruction: text }),
  now: Date.now,
  log,
});

const prevAgentStatus = new Map(); // `${workspaceId}:${runId}` -> status
const completionGateInFlight = new Set(); // `${workspaceId}:${runId}`
const activeTurnContext = new Map(); // `${workspaceId}:${runId}` -> { text, startedAt, baseline }

function captureTurnBaseline(project, runId, text, startedAt = Date.now()) {
  const key = `${project.workspaceId}:${runId}`;
  const record = /^[A-Za-z0-9._-]+$/.test(runId)
    ? readRunJson(path.join(project.dir, ".rudder", "runs", runId, "run.json"))
    : null;
  const workspaceDir = record?.workspace?.path || project.dir;
  activeTurnContext.set(key, {
    text: typeof text === "string" && text.trim() ? text.trim() : null,
    startedAt,
    // The tree hash as the turn began, or null when it can't be told: the
    // agent already has the message, and an edit it made before the inspection
    // read the file must not count as there from the start.
    baseline: inspectWorkspaceDefault(workspaceDir, { listCommitted: false }).then((ws) => (ws.lastEditAt >= startedAt ? null : ws.treeHash), () => null),
  });
}

function latestUserPromptForRun(record, turnCtx) {
  if (turnCtx?.text) return turnCtx.text;
  if (Array.isArray(record?.turns) && record.turns.length) {
    for (let i = record.turns.length - 1; i >= 0; i -= 1) {
      const t = record.turns[i];
      if (t?.source === "user" && typeof t.prompt === "string" && t.prompt.trim()) {
        return userTask(t.prompt);
      }
    }
  }
  return userTask(record?.task) || "";
}

function safeAutonomyPolicy(repoDir) {
  try {
    return loadAutonomyPolicy(repoDir);
  } catch (error) {
    log(`autonomy-policy ${repoDir}: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

function safeReadLedger(repoDir, runId) {
  try {
    return readWorkLedger(repoDir, runId);
  } catch (error) {
    log(`work-ledger ${runId}: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

function observeCompletionTransition(project, agent) {
  const key = `${project.workspaceId}:${agent.id}`;
  const prev = prevAgentStatus.get(key);
  prevAgentStatus.set(key, agent.status);
  outcomeAdvisor.observe(project.workspaceId, prev, agent, () => {
    const record = readRunJson(path.join(project.dir, ".rudder", "runs", agent.id, "run.json"));
    if (record?.visibility !== "private") return record?.taskSummary;
  });
  if (prev && prev !== "working" && agent.status === "working" && !activeTurnContext.has(key)) {
    captureTurnBaseline(project, agent.id, null);
  }
  if (prev !== "working" || !["done", "review"].includes(agent.status)) return;
  if (agent.asks?.length || agent.attention || agent.conflict) return;
  if (completionGateInFlight.has(key)) return;
  completionGateInFlight.add(key);
  const turnCtx = activeTurnContext.get(key) || null;
  activeTurnContext.delete(key);
  void (async () => {
    try {
      const record = readRunJson(path.join(project.dir, ".rudder", "runs", agent.id, "run.json"));
      if (!record || record.parentRunId) return;
      const latestPrompt = latestUserPromptForRun(record, turnCtx) || agent.title || "";
      const existing = safeReadLedger(project.dir, agent.id);
      updateWorkLedger(project.dir, agent.id, {
        goal: userTask(record.task) || agent.title,
        turns: (existing?.turns || 0) + 1,
      });
      const policy = safeAutonomyPolicy(project.dir);
      if (!policy?.configured) return;
      // Never re-trigger completion gate on its own previous continuation prompt.
      if (latestPrompt.startsWith("Completion gate requires verification before stopping")) return;
      const workspaceDir = record.workspace?.path || project.dir;
      const commandReceipts = policy.checkCommands.length
        ? extractTurnCommandReceipts(recentConversation(project.dir, agent.id, { home: HOME }).messages, turnCtx?.startedAt)
        : [];
      const gate = await evaluateCompletionGate({
        repoDir: project.dir,
        workspaceDir,
        runId: agent.id,
        task: latestPrompt,
        policy,
        commandReceipts,
        baselineTreeHash: turnCtx ? await turnCtx.baseline : null,
        // A newly scheduled agent can finish before a baseline was observed.
        workspaceChanged: record.workspace?.enabled ? record.workspace.hasChanges : null,
      });
      // An answer or untouched turn says nothing about past verification.
      // A fresh check replaces earlier gaps, including on a successful retry.
      if (gate.reason === "verified" || gate.missing.length) {
        updateWorkLedger(project.dir, agent.id, {
          mode: gate.mode,
          verificationGaps: gate.missing,
          touchedFiles: gate.verified.touchedFiles,
          ...(gate.verified.headCommit ? { commits: [gate.verified.headCommit] } : {}),
          ...(gate.verified.health ? {
            liveVersion: gate.verified.health.ok ? gate.verified.health.version : null,
          } : {}),
        });
      }
      // A message sent during the inspection has started the next turn, which
      // gets its own gate: this one must not steer it.
      if (gate.action === "continue" && gate.prompt && project.term && prevAgentStatus.get(key) !== "working") {
        log(`completion-gate ${agent.id}: continuing (${gate.missing.join("; ")})`);
        await deliveryQueue.send(project, {
          kind: "steer",
          taskId: agent.id,
          instruction: gate.prompt,
          requestId: randomUUID(),
        });
      } else if (gate.action === "escalate_blocker") {
        log(`completion-gate ${agent.id}: circuit breaker tripped (${gate.missing.join("; ")})`);
      }
    } catch (error) {
      log(`completion-gate ${agent.id}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      completionGateInFlight.delete(key);
    }
  })();
}

// Set by configureGitCredentials, which runs during boot: declared up here so
// boot never reaches it uninitialized (2.16.5 crashed on exactly that).
let githubCredentials = null;
// The JJ_CONFIG for agents of the dashboards one project list starts (bootDashboardEnv).
let bootJjConfig = null;
const PORT_SCAN_INTERVAL_MS = 5000;
const LISTENER_CHECK_MS = 250;
// Each scan also checks every live preview: tests that keep opening servers must
// not make it run back to back.
const EXTRA_SCAN_GAP_MS = 1000;
let portScans = 0; // running now
let portsScannedAt = -Infinity; // when the last one ended
const OUTSIDE_AGENTS_MS = 3000;
// All module state lives up here, above the boot sequence below: boot calls
// into functions that read it, and a `let` declared further down is not
// initialized yet when they do (a ReferenceError that kills the machine).
let credentials = null;
let credentialsRunning = false;
let credentialsAgain = false;
let credentialsRevision = 0;
const MISSING_CLI_RETRY_MS = 60_000;
const MISSING_CLI_WINDOW_MS = 10 * 60_000;
let missingCliRetry = null;
let missingCliSince = null;
let vaultRefreshedAt = 0;
// The vault as last applied, as JSON: a re-sent repo list re-checks the logins
// only when it brought different secrets.
let appliedVaultJson = null;
// What Cloud would move this machine to, and how a dashboard's "update now" went.
let homeUpdate = { current: null, target: null, state: "current", error: null };
let homeUpdateRequestedAt = 0;
// The last update the host set aside (its readHostUpdateFailure key): shown on
// the dashboards once, and reported to Cloud once per control connection.
let hostFailureShown = null;
let hostFailureReported = null;
// An external host's updates: an idle one is taken back if an agent starts
// working (a message from the phone, a background task's result) before the
// host restarts this machine, and Cloud tries again once it is quiet.
const hostUpdates = createHostUpdates({
  volume: VOLUME,
  busyAgents: () => agentsHoldingRestart(),
  withdrawn: (tokenHash, why) => {
    log(`update: taken back before the host applied it; ${why}`);
    sendControl({ type: "update-withdrawn", tokenHash });
  },
});
const lastMessageCache = new Map(); // runId -> { mtime, text }
const previewErrors = new Map(); // runId -> the last preview error logged
let privatePreviews;
async function privatePreviewService() {
  if (!privatePreviews) {
    const [{ HomePrivatePreviews }, { PrivatePreviewDirectory }] = await Promise.all([
      import(fromDist("private-access/home.js")), import(fromDist("private-access/previews.js")),
    ]);
    privatePreviews ??= new HomePrivatePreviews(homeId, new PrivatePreviewDirectory({
      timeoutMs: 15_000,
      allowPrivateHttp: true,
      execute: async (args, signal) => {
        signal.throwIfAborted();
        return runTailnetCommand(args, { socket: TS_SOCKET, timeoutMs: 15_000 });
      },
      probe: (url, timeoutMs) => probeTailnetUrl(url, { socket: TS_SOCKET, timeoutMs }),
      processMatches: async (item) => {
        if (new URL(item.origin).hostname === BUCK2_CACHE_HOST) return false;
        if (!(await privatePreviews.processMatches(item))) return false;
        try {
          const comm = fs.readFileSync(`/proc/${item.pid}/comm`, "utf8").trim();
          const cmdline = fs.readFileSync(`/proc/${item.pid}/cmdline`, "utf8").split("\0").filter(Boolean);
          if (ignoredPreviewProcess({ pid: item.pid, comm, cmdline }, { rudderDist })) return false;
        } catch { return false; }
        return true;
      },
      ownedPorts: readPreviewPorts(),
      onOwnedPorts: writePreviewPorts,
    }), undefined, undefined, (nonFabricProjects) => discoverProjectPreviewProcesses(
      nonFabricProjects.map((entry) => projects.get(entry.workspaceId) ?? entry),
      { rudderDist, ignoreHosts: [BUCK2_CACHE_HOST] },
    ));
  }
  return privatePreviews;
}

if (!homeId || !cloudUrl || !workerToken) {
  console.error("home supervisor: RUDDER_WORKSPACE_ID, RUDDER_CLOUD_URL and RUDDER_WORKER_TOKEN are required");
  process.exit(2);
}

log(`home ${homeId} starting`);
fs.mkdirSync(CODE_DIR, { recursive: true });
persistHomeDirs();
linkCodeDir();

const vault = await fetchVaultSecrets();
const deferredRepoFiles = [];
if (vault) {
  writeVaultFiles(vault.files, deferredRepoFiles);
  configureGitCredentials(vault);
}
pointAgentsAtInstructions();
acceptClaudeDialogs([]);

// Tailscale, connected and disconnected from the app (tailscale-login.mjs).
const tailscale = createTailscale({
  socket: TS_SOCKET,
  stateDir: path.join(PERSIST_HOME, ".tailscale"),
  hostname: TS_HOSTNAME,
  log,
  onChange: () => {
    const { dnsName } = tailscale.snapshot();
    if (dnsName) writeFileAtomic(TAILNET_NAME_FILE, dnsName);
    lastStateJson = "";
    scheduleStateSoon();
  },
});

const baseChildEnv = buildChildEnv(vault?.env ?? {});
const outcomeAdvisor = createOutcomeAdvisor({
  env: baseChildEnv, decide, decisionText, changed: scheduleStateSoon, log,
  visibleRuns: (workspaceId) => contextAccess.visibleRuns(workspaceId),
});
const accountAvailabilityFile = path.join(PERSIST_HOME, ".rudder", "account-availability.json");
baseChildEnv.RUDDER_ACCOUNT_AVAILABILITY = accountAvailabilityFile;
// The Rudder browser (browser.mjs): one Chrome every harness's agents drive
// through the rudder_browser MCP server, shown to the user as the Agent
// browser preview. The image installs its Chrome in /opt/rudder-browsers.
const agentBrowser = createBrowser({
  dir: path.join(PERSIST_HOME, ".rudder", "browser"),
  browsersDir: "/opt/rudder-browsers",
  workerDir: path.dirname(fileURLToPath(import.meta.url)),
  home: HOME,
  log,
  onChange: () => {
    lastStateJson = "";
    scheduleStateSoon();
  },
});
agentBrowser.start().catch((error) => log(`browser: ${error.message}`));
// MCP servers set up once for every harness (mcp-hub.mjs): the local hub that
// signs remote servers in, and the registry written into each harness's config.
const mcpHub = createMcpHub({
  home: HOME,
  stateDir: path.join(PERSIST_HOME, ".rudder", "mcp"),
  baseEnv: baseChildEnv,
  accountsOf: async (backend, env) => (await accounts.listAccounts(env))[backend].map(({ id }) => accounts.accountEnv(backend, id, env)),
  builtins: {
    [MEMORY_SERVER]: {
      command: process.execPath,
      args: [fileURLToPath(new URL("./memory-mcp.mjs", import.meta.url)), "--socket", MEMORY_SOCKET],
      env: {},
    },
    [BROWSER_SERVER]: agentBrowser.mcpServer,
  },
  log,
});
mcpHub.start();
mcpHub.apply().catch((error) => log(`mcp: ${error.message}`));
// Keep the Cloud credential in the local proxy. Buck2 uses an account-local
// REAPI endpoint and the proxy's authenticated S3 backend.
let cacheProxy = null;
let buck2Cache = null;
if (process.env.RUDDER_REMOTE_CACHE !== "0") {
  cacheProxy = startCacheProxy({
    cloudUrl,
    homeId,
    workerToken,
    statsFile: path.join(PERSIST_HOME, ".rudder", "remote-cache-stats.json"),
    log,
  });
  const info = await cacheProxy.ready;
  buck2Cache = await startBuck2Cache({
    home: HOME, cacheDir: path.join(PERSIST_HOME, ".cache", "rudder", "buck2"),
    proxy: info, log,
  });
  baseChildEnv.RUDDER_REMOTE_CACHE_URL = info.url;
  baseChildEnv.RUDDER_REMOTE_CACHE_TOKEN = info.token;
  baseChildEnv.RUDDER_BUCK2_CACHE_ADDRESS = buck2Cache.address;
  log(`remote cache proxy listening on ${info.url}, Buck2 gRPC on ${buck2Cache.address}`);
} else {
  await removeBuck2CacheConfig(HOME);
}
// Settings > Your Wrapped: the year, read from the agents' logs (wrapped.mjs).
const wrapped = createWrapped({ homeDir: HOME, codeDir: CODE_DIR, log });
const machineStats = createMachineStatsCollector({
  home: HOME,
  env: baseChildEnv,
  sccacheStatsFile: path.join(PERSIST_HOME, ".rudder", "sccache-stats.json"),
  log,
});
// Rudder's own skills (rudder-burst and the rest) for every agent on this
// home, from this image: once per start, where `rudder` did it per dashboard.
await ensureAgentSkills(baseChildEnv);
const accountQuotaChecks = new Map();
const lastQuotaChecks = new Map();

// An account that began on the phone or the web never ran `rudder onboard`, so
// nothing has said what new agents start on and no dashboard starts. Its first
// agent sign-in says it; the dashboards that could not start come up then.
// The config is the agents' (~/.rudder): RUDDER_HOME in this process is a flag.
async function adoptFirstBackend(provider) {
  if (!(await accounts.adoptFirstBackend(provider, baseChildEnv))) return;
  log(`new agents start on ${provider}`);
  for (const project of projects.values()) {
    if (project.status === "failed" && !project.term && fs.existsSync(path.join(project.dir, ".git"))) {
      project.restarts = [];
      project.spawnDashboard();
    }
  }
}

// Claude Code, Codex, OpenCode and Antigravity sign-ins started from the phone (cloud/worker/logins.mjs).
const logins = createLoginRunner({
  spawnPty: pty.spawn,
  env: baseChildEnv,
  dir: path.join(os.tmpdir(), "rudder-logins"),
  cwd: HOME,
  log,
  onChange: (provider, session) => {
    lastStateJson = "";
    scheduleStateSoon();
    const fresh = `${provider}:${session.account}`;
    if (session.status === "done") {
      freshAccounts.delete(fresh);
      // A new sign-in can change what its CLI lists (agy lists models only
      // when signed in): the next request reads the lists again.
      models = null;
      void credentialsAfterLogin(provider, session.account).catch((error) => log(`credential check: ${error.message}`));
      void adoptFirstBackend(provider).catch((error) => log(`default agent: ${error.message}`));
    } else if (session.endedAt && freshAccounts.delete(fresh)) {
      // An added account that never signed in is not an account.
      void accounts.removeAccount(provider, session.account, baseChildEnv)
        .catch((error) => log(`account ${fresh}: ${error.message}`));
    }
  },
  // agy stays open after it signs in; its model list says when it has.
  signedIn: async (provider, accountEnv) => provider === "antigravity" && (await antigravityStatus({ ...baseChildEnv, ...accountEnv })).loggedIn,
});

// "<provider>:<id>" of accounts made for a sign-in still running: removed
// again unless it finishes.
const freshAccounts = new Set();

/** @type {Map<string, Project>} */
const projects = new Map();
// The "/" menu of each agent's CLI for the app's chat (slash-commands.mjs).
const slashCommands = createSlashCommands({
  // Each agent's list is built on its own sign-in, as the agent runs.
  envFor: (backend, account) => loginEnv(backend, account),
  log,
  projectDirs: () => [...projects.values()].filter((p) => p.status !== "cloning").map((p) => p.dir),
  file: path.join(PERSIST_HOME, ".rudder", "slash-commands.json"),
});
// Each project's vibeprint canvas, beside its agents (vibeprint-host.mjs).
const vibeprint = createVibeprintHosts({ stateRoot: path.join(PERSIST_HOME, ".rudder", "vibeprint"), embedOrigin: cloudUrl, env: () => baseChildEnv, log });
let controlSocket = null;
let controlEverConnected = false;
// Replaced by startHomeTelemetry's hooks once the SDK loads (or kept: off).
let telemetry = { recordReconnect() {}, recordCleanupRun() {}, async shutdown() {} };
let lastStateJson = "";
let publishedProjects = new Set();
let stateSoonTimer;
let ports = []; // [{ port, pid, label, workspaceId|null }]
function selfRsiEnabled() {
  return fs.existsSync(path.join(HOME, ".rudder", "self-rsi", "state.json"));
}
const selfRsiActions = createSelfRsiActions({
  home: HOME, projectDir: (workspaceId) => projects.get(workspaceId)?.dir, enabled: selfRsiEnabled, log,
});
let projectsReady = false;
// How kept monitors (kept-monitors.mjs) reach the chat they belong to.
const keptProject = (workspaceId) => {
  const project = projects.get(workspaceId);
  if (!project || project.coordinator) throw new Error("Its project is not on this machine.");
  return project;
};
const keptRecord = (project, runId) => readRunJson(path.join(project.dir, ".rudder", "runs", runId, "run.json"));
const keptChats = {
  command({ workspaceId, runId, callId }) {
    const project = keptProject(workspaceId);
    const record = keptRecord(project, runId);
    if (!record) throw new Error("Open the chat first, then keep it going.");
    const found = backgroundCommand(project.dir, runId, { id: callId, home: HOME });
    return { ...found, cwd: found.cwd ?? record.workspace?.path ?? project.dir, dir: project.dir };
  },
  // The user pressed the button, so this one is theirs.
  async told(monitor) {
    const sent = await deliveryQueue.send(keptProject(monitor.keep.workspaceId), {
      kind: "steer", taskId: monitor.runId, instruction: keptMessage(monitor.name), from: "user",
    });
    if (!sent.ok) throw Object.assign(new Error(sent.error), { code: sent.code });
  },
  async wake(monitor, text, requestId) {
    const project = keptProject(monitor.keep.workspaceId);
    if (!keptRecord(project, monitor.runId)) {
      // Closed: it opens where it was, then gets the work (native agent_life.rs
      // keeps a closed chat for as long as it has a kept monitor).
      if (!readClosedChats(project.dir).some((closed) => closed.id === monitor.runId)) {
        return { ok: false, error: "The chat it works for was deleted." };
      }
      await steer(project, { kind: "reopen", taskId: monitor.runId, instruction: "reopen" });
    }
    const receipt = readSteerReceipt(project.dir, requestId);
    const sent = receipt
      ? { ok: receipt.status === "delivered", error: receipt.error }
      : await deliveryQueue.send(project, { kind: "steer", taskId: monitor.runId, instruction: text, requestId, from: "kept-monitor" });
    if (sent.status === "queued") return { ok: false, pending: true, error: "The chat has not answered yet." };
    return { ok: sent.ok, error: sent.error };
  },
  chat(monitor) {
    const project = projects.get(monitor.keep.workspaceId);
    const record = project && keptRecord(project, monitor.runId);
    if (!record) return "gone";
    // Its turn ended, whatever else (a dev server) it left running.
    if (record.lifecyclePhase === "idle" && !record.attention) return "idle";
    const status = phoneStatus(record, { dashboardRunning: project.dashboardRunning });
    return status === "starting" ? "working" : ["working", "waiting"].includes(status) ? status : "idle";
  },
};
const monitors = createMonitorManager({
  keptChats,
  routinesReady: () => projectsReady,
  homeDir: HOME,
  rudderDir: path.join(HOME, ".rudder"),
  routineProject(workspaceId) {
    const project = projects.get(workspaceId);
    if (!project || project.coordinator) return null;
    return {
      dir: project.dir,
      ready: project.dashboardRunning,
      starting: project.status === "starting" || project.status === "cloning",
      busy(runId) {
        const record = readRunJson(path.join(project.dir, ".rudder", "runs", runId, "run.json"));
        return !!record && (["working", "waiting"].includes(phoneStatus(record)) || !!record.attention);
      },
    };
  },
  env: baseChildEnv,
  isConnected: () => Boolean(controlSocket && controlSocket.readyState === WebSocket.OPEN),
  onNotification: (event) => {
    if (!controlSocket || controlSocket.readyState !== WebSocket.OPEN) return false;
    sendControl({ type: "notification_event", event });
    return true;
  },
  log,
});

const projectControl = createProjectControl({
  refresh: refreshVaultRepoFiles,
  reconcile(repos) {
    reconcileProjects(repos);
    projectsReady = true;
    lastStateJson = "";
  },
  handleRpc,
});
connectControl();
monitors.start();
void tailscale.boot().then(() => scanPorts()).catch((error) => log(`tailscale: ${error.message}`));
void checkCredentials();
void ensureRustToolchain().then(() => ensureGoToolchain());
void ensureAwsTooling().then(() => checkCredentials());
setInterval(() => void checkCredentials(), 30 * 60 * 1000);
setInterval(() => void publishState().catch((error) => log(`state: ${error.message}`)), STATE_INTERVAL_MS);
setInterval(() => selfRsiActions.pollReceipts(), 5000).unref();
setInterval(() => void usageFallback.check([...projects.values()].filter((project) => project.status === "running" && project.term)), USAGE_FALLBACK_MS);
setInterval(() => void modelReconnect.check([...projects.values()].filter((project) => project.status === "running" && project.term)), MODEL_RECONNECT_MS);
setInterval(() => {
  try {
    runWatch.check();
  } catch (error) {
    log(`state: ${error.message}`);
  }
}, RUN_WATCH_MS);
setInterval(() => void scanPorts().catch((error) => log(`ports: ${error.message}`)), PORT_SCAN_INTERVAL_MS);
// A server that just started listening gets its preview now, not at the next
// scan. One already running may have looked before it started, so wait it out.
const serverStarted = createListenerWatch();
let serverWaiting = false;
const listenerWatch = setInterval(() => {
  try {
    if (serverStarted()) serverWaiting = true;
  } catch (error) {
    clearInterval(listenerWatch);
    log(`ports: new servers now wait for the regular scan: ${error.message}`);
  }
  if (!serverWaiting || portScans > 0 || performance.now() - portsScannedAt < EXTRA_SCAN_GAP_MS) return;
  serverWaiting = false;
  void scanPorts().catch((error) => log(`ports: ${error.message}`));
}, LISTENER_CHECK_MS);
// Reviews and second opinions agents launch from their shells (codex exec,
// agy -p, claude -p), for the subagent tray.
setInterval(() => {
  try {
    watchOutsideAgents({ home: HOME, agents: agentProcesses(CODE_DIR), processes: readProcesses("/proc") });
  } catch (error) {
    log(`outside agents: ${error.message}`);
  }
}, OUTSIDE_AGENTS_MS);
setInterval(reportHeartbeat, 30_000);
setHomeUpdate({ current: hostInfo(process.env).image, target: null, state: "current", error: null });
setInterval(checkHomeUpdateRequest, 1000);
setInterval(checkHostUpdateFailure, 5000);
setInterval(() => hostUpdates.check(), 1000);
reportHeartbeat();
// Metrics for the observability stack (observability/metrics.md); off unless
// RUDDER_OTEL_ENDPOINT is set. Paths come from the child env because
// RUDDER_HOME here is the home-machine flag, not a state directory.
const cleanupEnv = { ...baseChildEnv, RUDDER_HOME_VOLUME: VOLUME };
void startHomeTelemetry({
  homeId,
  paths: cleanupPaths(cleanupEnv),
  controlConnected: () => controlSocket !== null,
  projectCount: () => projects.size,
  log,
}).then((started) => { telemetry = started; }).catch((error) => log(`telemetry: ${error.message}`));
// Hourly (and when memory runs short), a small model puts agents idle for
// hours to sleep and stops processes they left behind (cloud/worker/cleanup.mjs).
createCleanupJob({
  env: cleanupEnv,
  log,
  onRun: (run) => telemetry.recordCleanupRun(run),
  toolCacheRoot: toolCache.toolCacheRoot(cleanupEnv),
  dist: rudderDist,
  tailnet: (args) => runTailnetCommand(args, { socket: TS_SOCKET, timeoutMs: 15_000 }),
  ownedLinks: readPreviewPorts,
}).start();
// Solvers and long builds agents start yield the CPU to agents and terminals.
createComputePriority({ log }).start();
// Build pool leases for `rudder-burst`; the control plane answers 404 until
// the pool is enabled there.
startBurstBroker({ socketPath: BURST_SOCKET, cloudUrl, homeId, workerToken, log });
// The "All agents" chat's tools: every project's agents, through the same RPCs the app uses.
const coordinatorTools = createCoordinatorTools({ projects: () => [...projects.values()], rpc: handleRpc, home: HOME });
startCoordinatorBroker({
  socketPath: COORDINATOR_SOCKET,
  tools: coordinatorTools,
  log,
});
// Native Git-grounded shared memory + read-only sibling agent visibility for every agent on this home.
const memoryService = createMemoryService({
  dataDir: path.join(PERSIST_HOME, ".rudder", "memory"),
  repoDirForProject: (projectName) => {
    for (const p of projects.values()) {
      if (p.name === projectName || p.workspaceId === projectName) return p.dir;
    }
    return null;
  },
  claudeProjectsDir: path.join(HOME, ".claude", "projects"),
  redact: redactTaskSummarySecrets,
  log,
});
void memoryService.start().catch((error) => log(`memory: ${error.message}`));
const contextAccess = createContextAccess((packet) => {
  if (controlSocket?.readyState !== WebSocket.OPEN) throw new Error("Connect to Cloud to check chat visibility.");
  controlSocket.send(JSON.stringify(packet));
});
startMemoryBroker({
  socketPath: MEMORY_SOCKET,
  tools: createMemoryTools({
    memory: memoryService, discoverTools: mcpHub.discoverTools, coordinatorTools, projects: () => [...projects.values()],
    visibleRuns: contextAccess.visibleRuns, decide, redact: decisionText,
    getApiKey: () => baseChildEnv.RUDDER_DECISION_ASSIST === "1" && baseChildEnv.GEMINI_API_KEY?.trim(),
  }),
  log,
});
// Per-project Agent Flow runner and passive Custom Evals engine.
const flowManager = createFlowManager({
  projects: () => [...projects.values()],
  rpc: handleRpc,
  usageFallback,
  log,
});
const rsiObserver = createSelfRsiObserver({
  home: HOME, log,
  readRecord: (dir, id) => readRunJson(path.join(dir, ".rudder", "runs", id, "run.json")),
});
const evalsManager = createEvalsManager({
  dataDir: path.join(PERSIST_HOME, ".rudder", "evals"),
  home: HOME,
  projects: () => [...projects.values()],
  env: baseChildEnv,
  traceEnabled: selfRsiEnabled,
  onTrace: rsiObserver.observeTrace,
  onTraceScan: rsiObserver.finishScan,
  log,
});

for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => {
    log(`received ${signal}; stopping dashboards`);
    logins.dispose();
    tailscale.dispose();
    vibeprint.stopAll();
    monitors.stop();
    memoryService.stop();
    void agentBrowser.stop().catch((error) => log(`browser: ${error.message}`));
    void (buck2Cache?.close() ?? Promise.resolve()).finally(() => cacheProxy?.close());
    for (const project of projects.values()) {
      project.stop();
    }
    // Dashboards persist Paused rows on SIGTERM; give them a moment (Fly waits
    // 10s), then send the state once more so the app reads Paused, not the
    // Working it last heard, while the machine is down.
    setTimeout(() => {
      lastStateJson = "";
      void publishState()
        .catch((error) => log(`state: ${error.message}`))
        .finally(() => setTimeout(() => process.exit(0), 300).unref());
    }, 4000).unref();
    setTimeout(() => process.exit(0), 6000).unref();
  });
}

// ---------------------------------------------------------------------------
// Projects: one per repo, each a dashboard PTY bridged to its own channel.
// ---------------------------------------------------------------------------

class Project {
  constructor(descriptor) {
    this.descriptor = descriptor;
    this.workspaceId = descriptor.workspaceId;
    this.name = descriptor.name;
    this.dir = path.join(CODE_DIR, descriptor.name);
    this.status = "starting";
    this.error = null;
    this.term = null;
    this.ws = null;
    this.stopped = false;
    this.fetch = null;
    // Settles when start() has: the dashboard is up, or the project failed.
    this.started = null;
    this.restarts = [];
    this.io = createTerminalTransport({
      writeInput: (text) => this.term?.write(text),
      pauseOutput: () => this.term?.pause(),
      resumeOutput: () => this.term?.resume(),
      requestRepaint: () => this.repaint(),
      onError: (_error, socket) => { try { socket.terminate(); } catch { /* closed */ } },
    });
    this.cols = 120;
    this.rows = 32;
  }

  async start() {
    try {
      await this.ensureClone();
    } catch (error) {
      this.status = "failed";
      const reason = firstLine(error.message);
      this.error = !githubCredentials && /could not read Username|Authentication failed|Repository not found/i.test(reason)
        ? "can't clone: the cloud vault has no GitHub token. Run `rudder cloud` in this repo on your laptop to add one."
        : this.local ? `couldn't create the project: ${reason}` : `git clone failed: ${reason}`;
      log(`${this.name}: ${this.error}`);
      return;
    }
    if (this.stopped) return;
    writeDeferredRepoFiles(this.name, this.dir);
    if (this.coordinator) {
      writeCoordinatorFiles(this.dir, {
        node: process.execPath,
        mcpScript: fileURLToPath(new URL("./coordinator-mcp.mjs", import.meta.url)),
        socketPath: COORDINATOR_SOCKET,
      });
    }
    acceptClaudeDialogs([this.dir]);
    this.connect();
    this.spawnDashboard(bootDashboardEnv);
  }

  // A local project (`local:<name>`, made from the app without GitHub): a
  // fresh git repo with one empty commit for jj and the dashboard to stand on.
  get local() {
    return String(this.descriptor.remote || "").startsWith("local:");
  }

  // The hidden local project behind the app's "All agents" chat (coordinator.mjs).
  get coordinator() {
    return this.descriptor.coordinator === true;
  }

  async ensureClone() {
    if (fs.existsSync(path.join(this.dir, ".git"))) {
      if (!this.local) await this.fetchRemotes();
      return;
    }
    if (this.local) {
      log(`${this.name}: new local project`);
      fs.mkdirSync(this.dir, { recursive: true });
      await run(`git -C ${q(this.dir)} init -q -b main`);
      shSoft(`git -C ${q(this.dir)} config user.email >/dev/null 2>&1 || git -C ${q(this.dir)} config user.email "rudder-cloud@local"`);
      shSoft(`git -C ${q(this.dir)} config user.name >/dev/null 2>&1 || git -C ${q(this.dir)} config user.name "Rudder Cloud"`);
      await run(`git -C ${q(this.dir)} commit -q --allow-empty -m "New project"`);
      return;
    }
    this.status = "cloning";
    const ref = this.descriptor.ref ? `--branch ${q(this.descriptor.ref)} ` : "";
    log(`${this.name}: cloning ${this.descriptor.remote}`);
    await run(`git clone ${ref}${q(this.descriptor.remote)} ${q(this.dir)}`);
    shSoft(`git -C ${q(this.dir)} config user.email >/dev/null 2>&1 || git -C ${q(this.dir)} config user.email "rudder-cloud@local"`);
    shSoft(`git -C ${q(this.dir)} config user.name >/dev/null 2>&1 || git -C ${q(this.dir)} config user.name "Rudder Cloud"`);
  }

  // Refresh the remote refs before the dashboard starts, so its first new agents
  // start from the current branch. Every project fetches at once, and a slow or
  // dead remote holds back only its own dashboard, for FETCH_WAIT_MS. The fetch
  // then carries on beside the dashboard, as one an agent runs does.
  fetchRemotes() {
    return new Promise((resolve) => {
      // Its own process group, so stop() also ends git's ssh or https helper.
      const child = spawn("git", ["-C", this.dir, "fetch", "--all", "-q"], { stdio: ["ignore", "inherit", "inherit"], detached: true });
      this.fetch = child;
      const timer = setTimeout(() => {
        log(`${this.name}: git fetch still running after ${FETCH_WAIT_MS / 1000}s; starting with the refs already here`);
        resolve();
      }, FETCH_WAIT_MS);
      const done = (failure) => {
        clearTimeout(timer);
        this.fetch = null;
        if (failure && !this.stopped) log(`${this.name}: git fetch failed (${failure})`);
        resolve();
      };
      child.on("error", (error) => done(error.message));
      child.on("exit", (code, signal) => done(signal || (code ? `exit ${code}` : null)));
    });
  }

  spawnDashboard(dashboardEnv = nativeDashboardEnv) {
    if (this.stopped) {
      return;
    }
    // A repo cloned since the last vault write has no Codex trust entry yet.
    ensureCodexTrust({ configPath: path.join(HOME, ".codex", "config.toml"), codeDir: CODE_DIR, log });
    const env = {
      ...baseChildEnv,
      RUDDER_WORKSPACE_ID: this.workspaceId,
      RUDDER_REPO_NAME: this.name,
      RUDDER_CLOUD_RUNTIME: "home",
      // No GitHub behind a local project: merges stay on the machine.
      ...(this.local ? { RUDDER_CLOUD_WORKER: "0" } : {}),
      // The All agents chat starts with its own framing (native all_agents_task_prompt).
      ...(this.coordinator ? { RUDDER_ALL_AGENTS: "1" } : {}),
    };
    this.term = pty.spawn(nativeDashboard, [], {
      name: "xterm-256color", cols: this.cols, rows: this.rows, cwd: this.dir, env: dashboardEnv(env),
    });
    this.status = "running";
    this.error = null;
    const term = this.term;
    // The dashboard's last words, for the log and the app when it dies.
    let tail = "";
    term.onData((data) => {
      tail = (tail + data).slice(-4000);
      if (this.term === term && !this.stopped) this.io.writeOutput(data);
    });
    term.onExit(({ exitCode, signal }) => {
      if (this.term !== term) {
        return;
      }
      this.term = null;
      if (this.stopped) {
        this.status = "stopped";
        return;
      }
      // The dashboard is what hosts this repo's agents, so it comes back. A
      // dashboard that keeps dying is reported instead of restarted forever.
      const now = Date.now();
      this.restarts = this.restarts.filter((at) => now - at < 60_000).concat(now);
      const said = stripAnsi(tail).split("\n").map((line) => line.trim()).filter(Boolean).at(-1)?.slice(0, 300);
      if (this.restarts.length > 5) {
        this.status = "failed";
        this.error = `dashboard keeps exiting (last code ${exitCode ?? signal})${said ? `: ${said}` : ""}`;
        log(`${this.name}: ${this.error}`);
        return;
      }
      log(`${this.name}: dashboard exited (${exitCode ?? signal})${said ? `: ${said}` : ""}; restarting`);
      this.status = "starting";
      setTimeout(() => this.spawnDashboard(), 2000).unref();
    });
  }

  connect() {
    if (this.stopped) {
      return;
    }
    const url = `${cloudUrl.replace(/^http/, "ws")}/api/rudder/workspace/${encodeURIComponent(this.workspaceId)}/worker`;
    const socket = new WebSocket(url, {
      headers: { authorization: `Bearer ${workerToken}` },
      handshakeTimeout: 10_000,
    });
    socket.binaryType = "nodebuffer";
    this.ws = socket;
    let openedAt = null;
    socket.on("open", () => {
      openedAt = performance.now();
      if (this.stopped || this.ws !== socket) {
        socket.close();
        return;
      }
      watchRelayLink(socket, this.name);
      try { socket._socket?.setNoDelay?.(true); } catch { /* ignore */ }
      socket.send(JSON.stringify({ type: "hello", cols: this.cols, rows: this.rows, sessionKind: "workspace", sessionId: this.workspaceId, watch: true }));
      this.io.attach(socket);
      // The relay starts a fresh replay buffer for this socket: begin it with
      // a whole picture, so the next laptop to attach sees one.
      this.repaint();
    });
    socket.on("message", (data, isBinary) => {
      if (!this.io.isCurrent(socket)) return;
      if (isBinary && Buffer.isBuffer(data)) {
        this.io.writeInput(socket, data);
        return;
      }
      let payload;
      try {
        payload = JSON.parse(Buffer.isBuffer(data) ? data.toString("utf8") : String(data));
      } catch {
        return;
      }
      // Cloud says when the last viewer leaves and the first one comes. A
      // viewer's own resize or repaint is proof of one too.
      if (payload?.type === "watched") {
        this.io.setWatched(payload.watched !== false);
      } else if (payload?.type === "resize" || payload?.type === "repaint") {
        this.io.setWatched(true);
      }
      if (payload?.type === "resize" && Number.isFinite(payload.cols) && Number.isFinite(payload.rows)) {
        this.cols = clamp(Math.floor(payload.cols), 20, 500);
        this.rows = clamp(Math.floor(payload.rows), 5, 200);
        try { this.term?.resize(this.cols, this.rows); } catch { /* ignore */ }
      } else if (payload?.type === "probe") {
        this.io.sendControl({ type: "probe-reply", id: payload.id ?? null });
      } else if (payload?.type === "repaint") {
        this.repaint();
      } else if (payload?.type === "theme") {
        // Where the dashboards read it (~/.rudder): RUDDER_HOME here is a flag.
        try { writeTerminalColors(payload, path.join(HOME, ".rudder", "terminal-colors.json")); } catch (error) { log(`theme: ${error.message}`); }
      }
      // "signal" (Ctrl+C from a detaching laptop) is deliberately ignored: the
      // dashboard here outlives any one terminal attached to it.
    });
    const retry = () => {
      if (this.ws !== socket) return;
      this.io.detach(socket);
      this.ws = null;
      if (!this.stopped) {
        setTimeout(() => this.connect(), relayRetryMs(openedAt, 2000)).unref();
      }
    };
    socket.on("close", retry);
    socket.on("error", () => {
      try { socket.terminate(); } catch { /* ignore */ }
    });
  }

  // A laptop came back and wants every cell again. SIGWINCH makes the
  // dashboard redraw the whole screen without changing its size (a same-size
  // resize never reaches it: the kernel drops it).
  repaint() {
    signalRepaint(this.term?.pid);
  }

  stop() {
    this.stopped = true;
    this.io.dispose();
    if (this.fetch?.pid) process.kill(-this.fetch.pid, "SIGTERM");
    // The whole process group: the dashboard (rudder-native) pauses its live
    // agents on SIGTERM, which turns into resumable rows after a restart.
    try {
      if (this.term?.pid) process.kill(-this.term.pid, "SIGTERM");
    } catch {
      try { this.term?.kill("SIGTERM"); } catch { /* ignore */ }
    }
    try { this.ws?.close(1000, "closed"); } catch { /* ignore */ }
  }

  get dashboardRunning() {
    // Only a running dashboard hosts agents: while it is down (restarting,
    // stopped by SIGTERM, failed) no row is working, whatever run.json says.
    return this.status === "running" && !!this.term && !this.stopped;
  }

  agents(summarize = agentSummary) {
    return readAgents(this.dir, { dashboardRunning: this.dashboardRunning }, summarize);
  }
}

// A link to Cloud can die inside the proxy without a close ever reaching the
// home: the socket stays "open" here while Cloud has no worker, so laptops sit
// on "Reconnecting" for good (19 of 23 links on home-53c2, 2026-11-13, dead
// for up to 47 hours). Ping every 15 s; a link that has answered nothing for
// 45 s is dropped, and its close handler reconnects it.
const RELAY_PING_MS = 15_000;
const RELAY_SILENCE_MS = 45_000;
// A link that held for a minute and then dropped is tried again at once: Cloud
// is most likely there. One that fails or keeps dropping waits its usual time.
const RELAY_STEADY_MS = 60_000;
const RELAY_RETRY_NOW_MS = 250;

function relayRetryMs(openedAt, usualMs) {
  return openedAt !== null && performance.now() - openedAt >= RELAY_STEADY_MS ? RELAY_RETRY_NOW_MS : usualMs;
}

function watchRelayLink(socket, label) {
  let heard = Date.now();
  const seen = () => { heard = Date.now(); };
  socket.on("pong", seen);
  socket.on("ping", seen);
  socket.on("message", seen);
  const timer = setInterval(() => {
    if (socket.readyState !== WebSocket.OPEN) {
      clearInterval(timer);
      return;
    }
    if (Date.now() - heard > RELAY_SILENCE_MS) {
      clearInterval(timer);
      log(`${label}: no answer from Cloud in ${Math.round((Date.now() - heard) / 1000)}s; reconnecting`);
      try { socket.terminate(); } catch { /* ignore */ }
      return;
    }
    try { socket.ping(); } catch { /* ignore */ }
  }, RELAY_PING_MS);
  timer.unref?.();
  socket.once("close", () => clearInterval(timer));
}

// The dashboard is the PTY's session leader; its process group is the
// rudder launcher and rudder-native (agents run in PTYs of their own).
function signalRepaint(pid) {
  if (!pid) {
    return;
  }
  try {
    process.kill(-pid, "SIGWINCH");
  } catch {
    try { process.kill(pid, "SIGWINCH"); } catch { /* ignore */ }
  }
}

// nativeDashboardEnv runs `jj config path --user` for each dashboard, about 20 ms
// with the home blocked. The answer is the same for every dashboard a project
// list starts, so the first one asks and the rest reuse it. A dashboard that
// restarts later asks again and sees config files added since.
function bootDashboardEnv(env) {
  if (env.JJ_CONFIG) return nativeDashboardEnv(env);
  if (!bootJjConfig) {
    const first = nativeDashboardEnv(env);
    bootJjConfig = JSON.parse(first.RUDDER_AGENT_TOOL_ENV).JJ_CONFIG;
    return first;
  }
  // Only the agents get it: the dashboard's own environment stays without one.
  const { JJ_CONFIG: _agentsOnly, ...rest } = nativeDashboardEnv({ ...env, JJ_CONFIG: bootJjConfig });
  return rest;
}

function startProject(project) {
  project.started = project.start();
  // Requests wait on `started`, which would count as handling its error. This
  // branch has no handler, so a start that throws still stops the home.
  void project.started.then();
}

function reconcileProjects(descriptors) {
  bootJjConfig = null;
  const wanted = new Map(descriptors.map((descriptor) => [descriptor.workspaceId, descriptor]));
  for (const [id, project] of projects) {
    if (!wanted.has(id)) {
      log(`${project.name}: removed`);
      project.stop();
      projectFiles?.close(project.dir);
      projects.delete(id);
    }
  }
  for (const descriptor of descriptors) {
    if (!descriptor?.workspaceId || !descriptor.name || !descriptor.remote) {
      continue;
    }
    if (projects.has(descriptor.workspaceId)) {
      const existing = projects.get(descriptor.workspaceId);
      // A project that failed to clone gets another try when the list arrives again.
      if (existing.status === "failed" && !existing.term) {
        existing.status = "starting";
        startProject(existing);
      }
      continue;
    }
    const project = new Project(descriptor);
    projects.set(descriptor.workspaceId, project);
    startProject(project);
  }
  vibeprint.resume([...projects.values()]);
}

// ---------------------------------------------------------------------------
// Control socket + RPCs.
// ---------------------------------------------------------------------------

function connectControl() {
  const url = `${cloudUrl.replace(/^http/, "ws")}/api/rudder/home/${encodeURIComponent(homeId)}/control`;
  const socket = new WebSocket(url, { headers: { authorization: `Bearer ${workerToken}` }, handshakeTimeout: 10_000 });
  let openedAt = null;
  socket.on("open", () => {
    openedAt = performance.now();
    watchRelayLink(socket, "control");
    if (controlEverConnected) telemetry.recordReconnect();
    controlEverConnected = true;
    controlSocket = socket;
    publishedProjects.clear();
    lastStateJson = "";
    hostFailureReported = null;
    log("control connected");
    monitors.flushEvents();
    void publishState().catch((error) => log(`state: ${error.message}`));
  });
  socket.on("message", (data) => {
    if (socket !== controlSocket) return;
    let message;
    try {
      message = JSON.parse(Buffer.isBuffer(data) ? data.toString("utf8") : String(data));
    } catch {
      return;
    }
    if (message?.type === "repos" && Array.isArray(message.repos)) {
      // The list is re-sent whenever a laptop runs `rudder cloud`, which may
      // have just put a repo's .env files in the vault: pick those up first.
      void projectControl.update(message.repos).catch((error) => log(`project list: ${error.message}`));
      return;
    }
    if (message?.type === "context-access") {
      contextAccess.receive(message);
      return;
    }
    if (message?.type === "update-available") {
      setHomeUpdate(offeredHomeUpdate(homeUpdate, message));
      return;
    }
    if (message?.type === "update-now-result") {
      if (message.ok !== true) {
        log(`update: Cloud refused: ${message.error || "no reason given"}`);
        setHomeUpdate({ ...homeUpdate, state: "failed", error: String(message.error || "the update could not start") });
      }
      return;
    }
    if (message?.type === "shell-input") {
      machineShell.input(message.data);
      return;
    }
    if (message?.type === "shell-hold") {
      machineShell.hold(message.on === true);
      return;
    }
    if (message?.type === "shell-unwatched") {
      machineShell.unwatched();
      return;
    }
    if (message?.type === "shell-resize") {
      try { machineShell.resize(message); } catch { /* a size it cannot take changes nothing */ }
      return;
    }
    if (message?.type === "rpc" && typeof message.id === "string") {
      void projectControl.rpc(message.method, message.params ?? {})
        .then((result) => sendControl({ type: "rpc-result", id: message.id, result: result ?? null }, socket))
        .catch((error) => sendControl({ type: "rpc-result", id: message.id, error: error?.message || String(error) }, socket));
    }
  });
  socket.on("pong", (data) => {
    if (socket === controlSocket) machineShell.pong(String(data));
  });
  const retry = (code) => {
    if (controlSocket === socket) {
      controlSocket = null;
      machineShell.linkDown();
    }
    if (code === 4410 || code === 1008) {
      log(`control closed (${code}); not reconnecting`);
      return;
    }
    setTimeout(connectControl, relayRetryMs(openedAt, 3000)).unref();
  };
  socket.on("close", (code) => retry(code));
  socket.on("error", () => {
    try { socket.terminate(); } catch { /* ignore */ }
  });
}

function setHomeUpdate(next) {
  homeUpdate = next;
  try {
    writeHomeUpdateStatus(HOME_UPDATE_DIR, homeUpdate);
  } catch (error) {
    log(`update status: ${error.message}`);
  }
}

// A dashboard asked to update now: Cloud picks the image and restarts this
// machine the same way an idle update does. Its dashboards stop agents
// cleanly first, and the new ones reopen each where it was.
function checkHomeUpdateRequest() {
  if (takeHomeUpdateRequest(HOME_UPDATE_DIR)) {
    if (homeUpdate.state !== "available" && homeUpdate.state !== "failed") {
      return;
    }
    if (!controlSocket || controlSocket.readyState !== WebSocket.OPEN) {
      setHomeUpdate({ ...homeUpdate, state: "failed", error: "Rudder Cloud is not connected; try again in a moment" });
      return;
    }
    log(`update: a dashboard asked for ${homeUpdate.target}`);
    homeUpdateRequestedAt = Date.now();
    sendControl({ type: "update-now" });
    setHomeUpdate({ ...homeUpdate, state: "requested", error: null });
    return;
  }
  // Cloud took it but the machine never restarted: say so instead of waiting forever.
  if (homeUpdate.state === "requested" && Date.now() - homeUpdateRequestedAt > 5 * 60_000) {
    setHomeUpdate({ ...homeUpdate, state: "failed", error: "the update did not start; try again" });
  }
}

// The host set an update aside (cloud/host/rudder-home-apply-update): show why
// on the dashboards, and tell Cloud so it drops that update's token and the
// next press or idle update can go at once. Sent again after a reconnect;
// Cloud ignores a report about a token it is no longer waiting on.
function checkHostUpdateFailure() {
  if (process.env.RUDDER_HOST_KIND !== "external") {
    return;
  }
  const failure = readHostUpdateFailure(VOLUME);
  if (!failure) {
    return;
  }
  if (failure.key !== hostFailureShown) {
    hostFailureShown = failure.key;
    log(`update: the host could not apply ${failure.image ?? "the update"}: ${failure.reason}`);
    setHomeUpdate({ ...homeUpdate, target: failure.image ?? homeUpdate.target, state: "failed", error: failure.reason });
  }
  if (failure.key !== hostFailureReported && controlSocket?.readyState === WebSocket.OPEN) {
    hostFailureReported = failure.key;
    sendControl({ type: "update-failed", tokenHash: failure.tokenHash, reason: failure.reason });
  }
}

// Agents a restart now would cut off (agent-status.mjs holdsRestart). Checked
// every second while an idle update waits on the host, so it reads only what
// that rule reads: no previews, which read transcripts.
function agentsHoldingRestart() {
  let busy = 0;
  for (const project of projects.values()) {
    if (project.status !== "cloning") busy += project.agents(restartFields).filter(holdsRestart).length;
  }
  return busy;
}

function restartFields(record, options) {
  return {
    id: record.id,
    status: phoneStatus(record, options),
    attention: record.attention ?? null,
    asks: agentAsks(record),
    updatedAt: toMillis(record.updatedAt) ?? toMillis(record.createdAt),
  };
}

// The app's Terminal (machine-shell.mjs): a shell with what agents here get.
const machineShell = createMachineShell({ spawn: pty.spawn, cwd: HOME, env: baseChildEnv, send: (message) => sendControl(message), ping: (data) => controlSocket.ping(data) });

function sendControl(message, socket = controlSocket) {
  if (socket === controlSocket && controlSocket?.readyState === WebSocket.OPEN) {
    controlSocket.send(JSON.stringify(message));
    return true;
  }
  return false;
}

// The chat page a transcript request names: its newest messages, or the page
// before or from a cursor (transcripts.mjs readTranscript).
function transcriptPage(params) {
  return {
    limit: Number(params.limit) || 300,
    home: HOME,
    before: typeof params.before === "string" ? params.before : null,
    after: typeof params.after === "string" ? params.after : null,
  };
}

function handleRpc(method, params) {
  return selfRsiActions.observeRpc(method, params, () => dispatchRpc(method, params));
}

function observeUsageSwitch(project, method, params, source, dispatch) {
  return selfRsiActions.observeRpc(method, { workspaceId: project.workspaceId, ...params },
    () => dispatch(project, params), source);
}

async function dispatchRpc(method, params) {
  if (method === "shell-open") {
    return machineShell.open(params);
  }
  if (method === "close") {
    const project = projects.get(params.workspaceId);
    if (project) {
      project.stop();
      vibeprint.stop(params.workspaceId);
      projectFiles?.close(project.dir);
      projects.delete(params.workspaceId);
      if (params.removeClone) {
        if (project.fetch) await once(project.fetch, "exit");
        fs.rmSync(project.dir, { recursive: true, force: true });
      }
    }
    return { ok: true };
  }
  if (method === "update") {
    // Only an external host has a path unit watching for this (home-host.mjs).
    // The file holds the next worker token; it is never logged.
    if (process.env.RUDDER_HOST_KIND !== "external") {
      throw new Error("update: this home is not on an external host");
    }
    // Cloud's idle update goes by the last state it got; this machine's own
    // agents are the latest word. A user's Update now restarts them anyway.
    const whenIdle = params.whenIdle === true;
    hostUpdates.request({ image: params.image, workerToken: params.workerToken, whenIdle });
    log(`update: ${params.image} requested${whenIdle ? " while idle" : ""}; the host applies it`);
    return { ok: true };
  }
  if (method === "repos") {
    return await listGithubRepos();
  }
  if (method === "monitors") {
    return await monitors.handleMonitorRpc(params.action, params);
  }
  if (method === "fleetMetrics") {
    return collectFleetMetrics({ homeDir: HOME, codeDir: CODE_DIR });
  }
  if (method === "models") {
    return await listModels(params);
  }
  if (method === "usage") {
    // Plan usage for the app's sidebar: the providers' own meters for this
    // machine's Claude, Codex and Antigravity sign-ins (src/usage.ts caches them).
    const { fetchQuota } = await import(fromDist("usage.js"));
    const report = await fetchQuota({ force: params.refresh === true, env: baseChildEnv });
    const agyQuota = report.accounts.find((account) => account.provider === "antigravity");
    if (agyQuota && !agyQuota.error) syncAntigravityQuota(agyQuota);
    return report;
  }
  if (method === "usageReset") {
    // Use one of an account's usage resets now (src/usage.ts redeemUsageReset).
    // The sign-in checks run again so "At limit" clears wherever it shows.
    const { fetchQuota, redeemUsageReset } = await import(fromDist("usage.js"));
    const result = await redeemUsageReset({ provider: params.provider, account: params.account, resetId: params.resetId, env: baseChildEnv });
    log(`usage reset ${params.provider}:${params.account}: ${result.ok ? "used" : "not used"}`);
    if (result.ok && accounts.isAccountBackend(params.provider)) await liftUsageLimits(params.provider);
    if (result.ok) void checkCredentials();
    const report = await fetchQuota({ env: baseChildEnv });
    const agyQuota = report.accounts.find((account) => account.provider === "antigravity");
    if (agyQuota && !agyQuota.error) syncAntigravityQuota(agyQuota);
    return { ...result, report };
  }
  if (method === "spend") {
    const { fetchQuota } = await import(fromDist("usage.js"));
    const { spendReport } = await import("./spend-usage.mjs");
    const quotaReport = await fetchQuota({ force: params.refresh === true, env: baseChildEnv }).catch(() => null);
    const openProjects = [...projects.values()]
      .filter((project) => project.status !== "cloning" && !project.coordinator)
      .map((project) => ({ dir: project.dir, name: project.name }));
    return await spendReport({
      range: String(params.range || "30d"),
      homeDir: HOME,
      projects: openProjects,
      credentials,
      quotaReport,
    }, log);
  }
  if (method === "wrapped") {
    // Settings > Your Wrapped (cloud/app/wrapped.js): the year in the
    // viewer's time zone, built from this machine's agent logs in the background.
    const result = await wrapped.get({
      year: Number(params.year),
      tz: String(params.tz || ""),
      refresh: params.refresh === true,
      plans: planMonthlyUsd(credentials),
    });
    if (result.state !== "ready") return result;
    const models = result.profile.models.map((m) => ({ ...m, modelName: nameModel(m.harness, m.model) }));
    return { ...result, profile: { ...result.profile, models } };
  }
  if (method === "machineStats") {
    const list = [...projects.values()]
      .filter((project) => project.status !== "cloning" && !project.coordinator)
      .map((project) => ({
        workspaceId: project.workspaceId,
        name: project.name,
        repo: project.descriptor.repo,
        dir: project.dir,
        agents: project.agents(),
      }));
    const stats = await machineStats.collect({
      projects: list,
      remoteCache: cacheProxy?.snapshot() ?? null,
      refresh: params.refresh === true,
    });
    return { ...stats, cleanup: cleanupSummary(cleanupPaths(cleanupEnv)) };
  }
  if (method === "pruneCaches") {
    const list = [...projects.values()]
      .filter((project) => project.status !== "cloning" && !project.coordinator)
      .map((project) => ({ workspaceId: project.workspaceId, name: project.name, dir: project.dir }));
    return await machineStats.prune({ projects: list, env: baseChildEnv, distDir: rudderDist });
  }
  if (method === "createRepo") {
    const created = await createGithubRepo(params);
    void refreshGithubRepos();
    return created;
  }
  if (method === "adopt") {
    // Before the project lookup below: a laptop moving agents may have just
    // opened this repo, so its project can still be cloning.
    return await adoptMovedAgents(params);
  }
  if (method === "deleteRuns") {
    // A laptop deleting agents it moved here (or a delete queued while this
    // machine was asleep): its dashboard deletes them like dd, which also
    // takes them off the phone. Queued, so a dashboard still starting gets it.
    const target = await waitForClone(String(params.workspaceId || ""), 8 * 60_000);
    const runIds = (Array.isArray(params.runIds) ? params.runIds : []).filter((id) => /^[A-Za-z0-9._-]+$/.test(String(id)));
    for (const runId of runIds) {
      queueSteer(target.dir, { kind: "delete", taskId: runId, instruction: "delete" });
    }
    return { queued: runIds.length };
  }
  if (method === "runs") {
    // Which of these runs exist here: the laptop drops its rows for the rest.
    // Unknown (not "gone") while the project is not open, or still cloning.
    const target = projects.get(params.workspaceId);
    if (!target || target.status === "cloning" || !fs.existsSync(path.join(target.dir, ".git"))) {
      return { known: false };
    }
    const runIds = (Array.isArray(params.runIds) ? params.runIds : []).filter((id) => /^[A-Za-z0-9._-]+$/.test(String(id)));
    const existing = runIds.filter((id) => fs.existsSync(path.join(target.dir, ".rudder", "runs", id, "run.json")));
    return { known: true, existing };
  }
  if (method === "digest") {
    // The morning digest: what each open project's agents did in the window.
    const until = Number(params.until) || Date.now();
    const since = Number(params.since) || until - 24 * 3600_000;
    const list = [];
    for (const project of projects.values()) {
      // The "All agents" chat reports on the others; it is not a project's work.
      if (project.status === "cloning" || project.coordinator) {
        continue;
      }
      list.push({
        workspaceId: project.workspaceId,
        name: project.name,
        repo: project.descriptor.repo,
        runs: collectDigestRuns(project.dir, { since, until }).map(withModelName),
      });
    }
    return { since, until, projects: list };
  }
  if (method === "loginStart") {
    // `account`: "main", an account to sign in again, or "new" for another
    // Claude Code or Codex account (src/accounts.ts).
    const provider = String(params.provider || "");
    let account = String(params.account || "");
    if (account === "new") {
      if (!accounts.isAccountBackend(provider)) {
        throw new Error(`${harnessLabel(provider)} has one account per machine`);
      }
      account = (await accounts.createAccount(provider, baseChildEnv)).id;
      freshAccounts.add(`${provider}:${account}`);
    }
    try {
      return await logins.start(provider, { device: params.device === true, account, accountEnv: loginEnv(provider, account) });
    } catch (error) {
      if (freshAccounts.delete(`${provider}:${account}`)) {
        await accounts.removeAccount(provider, account, baseChildEnv);
      }
      throw error;
    }
  }
  if (method === "agentAccount") {
    return await changeAccount(String(params.provider || ""), String(params.account || ""), String(params.action || ""));
  }
  if (method === "recheckCredentials") {
    await checkCredentials();
    return { ok: true, checkedAt: credentials?.checkedAt ?? null };
  }
  if (method === "loginFinish") {
    return await logins.finish(String(params.provider || ""), String(params.id || ""), {
      callback: typeof params.callback === "string" ? params.callback : undefined,
      code: typeof params.code === "string" ? params.code : undefined,
    });
  }
  if (method === "loginCancel") {
    return logins.cancel(String(params.provider || ""), String(params.id || "")) ?? { ok: true };
  }
  if (method === "agentSetup") {
    return (await agentSetupService()).handle(params.request);
  }
  // The app's Tailscale step: Connect answers with the sign-in link.
  if (method === "tailscaleConnect") {
    const started = await tailscale.connect();
    if (tailscale.snapshot().online) await scanPorts();
    return started;
  }
  if (method === "tailscaleDisconnect") {
    const stopped = await tailscale.disconnect();
    await scanPorts();
    return stopped;
  }
  // The app's Search everything: messages in every chat on this machine (transcript-search.mjs).
  if (method === "searchChats") {
    const open = [...projects.values()].filter((p) => p.status !== "cloning").map((p) => ({ workspaceId: p.workspaceId, dir: p.dir }));
    return await searchChats(open, { home: HOME, query: String(params.query || "") });
  }
  if (method === "btw") {
    const targetProject = projects.get(String(params.workspaceId ?? params.workspace ?? ""));
    if (!targetProject) {
      throw new Error("that project is not open on the home machine");
    }
    const runId = String(params.runId ?? params.run ?? "").trim();
    let record = null;
    if (runId) {
      if (!/^[A-Za-z0-9._-]+$/.test(runId) || runId.startsWith(".")) {
        throw new Error("unknown agent");
      }
      record = readRunJson(path.join(targetProject.dir, ".rudder", "runs", runId, "run.json"));
      if (!record) {
        throw new Error("that agent is not on the home machine");
      }
    }
    hostUpdates.beforeRequest();
    return await askBtw({
      record,
      home: HOME,
      repoDir: targetProject.dir,
      question: params.question,
      history: params.history,
      harnesses: models?.value?.harnesses ?? null,
      env: baseChildEnv,
      envFor: (backend, account) => loginEnv(backend, account),
    });
  }
  // MCP servers are machine-wide, so the request names no project.
  if (method === "mcp") {
    return await mcpHub.handle(params);
  }
  if (method === "memory") {
    return await memoryService.handle(params);
  }
  if (method === "evals") {
    return await evalsManager.handle(params);
  }
  const project = projects.get(params.workspaceId);
  if (!project) {
    throw Object.assign(new Error("that project is not open on the home machine"), { code: "project_unavailable" });
  }
  if (method === "projectFileScopes") {
    return (await fileService()).scopes(project.dir);
  }
  if (method === "projectFiles") {
    return (await fileService()).dispatch(project.dir, params.request);
  }
  if (method === "fileRef" || method === "fileRefSave") {
    // A file a chat message names, opened beside the chat and saved from it:
    // in the agent's workspace, the checkout or the home user's own folders
    // (src/project-files/file-refs.ts).
    const policy = { home: HOME, roots: [HOME, VOLUME, os.tmpdir()] };
    return method === "fileRef"
      ? (await fileService()).fileRef(project.dir, params.request, policy)
      : (await fileService()).fileRefSave(project.dir, params.request, policy);
  }
  if (method === "vibeprint") {
    return await vibeprint.handle(project, params);
  }
  if (method === "flow") {
    return await flowManager.handle(project, params);
  }
  if (method === "projectGuide") {
    return (await agentSetupService()).projectGuide(project.dir);
  }
  if (method === "artifacts") {
    // What the project's agents published for the user to look at (artifacts.mjs).
    return artifactsRpc(project.dir, params, { home: os.homedir() });
  }
  if (method === "agentNotes") {
    // One agent's notes, in its run folder, which only the user writes (src/project-files/agent-notes.ts).
    const { agentNotes } = await import(fromDist("project-files/agent-notes.js"));
    return await agentNotes(project.dir, String(params.runId || ""), params.request);
  }
  if (method === "transcript") {
    // The app's chat poll (transcripts.mjs transcriptPoll). `etag` is the one
    // the app has: when nothing changed the answer is just that, a 304.
    if (params.receiptOnly === true) {
      // Subscribe to the receipt's rename, including in projects with no
      // previous chat. Return before the control socket's 20 s RPC deadline.
      const requestId = params.pending[0];
      const receipt = await waitSteerReceipt(project.dir, requestId, 8_000);
      if (!receipt) return { receipts: [] };
      if (receipt.status === "delivered" && receipt.run) await publishLaunch(project, receipt.run);
      const { status, error, code, run } = receipt;
      return { receipts: [{ requestId, status, error, code, run }] };
    }
    const receipts = [];
    for (const requestId of Array.isArray(params.pending) ? params.pending.slice(0, 40) : []) {
      const receipt = readSteerReceipt(project.dir, requestId);
      if (receipt) receipts.push({ requestId, status: receipt.status, error: receipt.error, code: receipt.code, run: receipt.run });
    }
    const poll = transcriptPoll(project.dir, String(params.runId || ""), transcriptPage(params));
    const etag = transcriptEtag(poll.etag, receipts);
    if (params.etag === etag) return { notModified: true, etag };
    return { ...poll.body, receipts, etag };
  }
  if (method === "transcriptImage") {
    return transcriptImage(project.dir, String(params.runId || ""), { home: HOME, image: String(params.image || "") });
  }
  if (method === "transcriptDetail") {
    // A tool's output, a subagent's work or a compaction's summary, opened in the chat.
    return transcriptDetail(project.dir, String(params.runId || ""), { ...transcriptPage(params), id: String(params.id || "") });
  }
  if (method === "slashCommands") {
    return await slashCommands.forRun(project.dir, String(params.runId || ""));
  }
  if (method === "subagents") {
    // The chat's subagent tray, and the activity of the one it has open.
    return listSubagents(project.dir, String(params.runId || ""), { home: HOME, open: params.open ? String(params.open) : null });
  }
  if (method === "diff") {
    // Structured unified/split diff and revision scopes for the Changes panel (diff.mjs).
    return await loadWorkspaceDiff(project.dir, {
      runId: String(params.runId || ""),
      scope: String(params.scope || ""),
      etag: params.etag ? String(params.etag) : null,
      env: baseChildEnv,
    });
  }
  // The reads above answer at once. What follows acts through the dashboard,
  // so it waits while the project's boot fetch is still running.
  if (project.status === "starting") await project.started;
  if (method === "send") {
    const runId = String(params.runId || "");
    const text = String(params.text || "");
    // An open Codex question holds the agent: the message is its answer
    // (asks.mjs codexTypedAnswer), and the app drops the sent bubble.
    const record = /^[A-Za-z0-9._-]+$/.test(runId) ? readRunJson(path.join(project.dir, ".rudder", "runs", runId, "run.json")) : null;
    const interrupt = params.interrupt === true;
    const asks = record && (record.backend === "codex" || record.backend === "antigravity" || interrupt) ? agentAsks(record) : [];
    const canInterrupt = record?.executionProfile === "native" || record?.executionProfile === "claude-sdk";
    if (interrupt && (!canInterrupt || asks.length)) {
      throw Object.assign(new Error(asks.length ? "Answer the agent's open prompt before interrupting." : "Interrupt and send requires a live interactive terminal."), {
        code: asks.length ? "interrupt_prompt_open" : "interrupt_terminal_required",
      });
    }
    const question = (record?.backend === "codex" || record?.backend === "antigravity") ? asks.find((ask) => ask.kind === "question") : null;
    if (question) {
      return { ...answerPaneAsk(project, runId, record.backend, question, codexTypedAnswer(question, text)), answered: true };
    }
    await refreshRoutingQuota(record);
    let kind = "steer";
    const command = record?.backend === "opencode" && /^\/([^\s/]+)$/.exec(text.trim());
    if (command && command[1] !== "compact" && command[1] !== "summarize") {
      const { commands } = await slashCommands.forRun(project.dir, runId);
      if (commands.some((item) => item.name === command[1] && item.prompt)) kind = "opencode-prompt";
    }
    if (interrupt) kind = kind === "opencode-prompt" ? "interrupt-opencode-prompt" : "interrupt-send";
    if (kind === "steer" && !command) {
      const restore = usageFallback.crossHarnessRestore(project.dir, runId);
      if (restore) {
        try {
          const moved = await observeUsageSwitch(project, "agentHarness", {
            runId,
            backend: restore.to.backend,
            model: restore.to.model,
            effort: restore.to.effort || "auto",
            account: restore.to.account || "main",
            instructions: `The user just sent this new message after your 5-hour usage window reset:\n\n${text}`,
          }, "usage_restore", moveChatHarness);
          // Moved: only now is the preference spent and "Switched back" true.
          restore.done();
          lastStateJson = "";
          void publishState().catch((error) => log(`state: ${error.message}`));
          return moved;
        } catch (error) {
          log(`usage fallback cross-harness restore ${runId}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    // A message the dashboard refused is an answer about the message, not a
    // failed call: the app keeps it on its bubble, with the receipt's `code`
    // (menu_open, permission_prompt, ...) saying what it waited on.
    const startedAt = Date.now();
    const sent = await deliveryQueue.send(project, { kind, taskId: runId, instruction: text, requestId: params.requestId, from: "user" });
    if (sent.status === "failed") return { ok: false, status: "refused", error: sent.error, code: sent.code };
    // A new request: a used-up model it ran out on before may carry on again,
    // and the completion gate starts fresh for this user turn.
    usageFallback.userSent(project.dir, runId);
    captureTurnBaseline(project, runId, text, startedAt);
    try { resetCompletionGate(project.dir, runId); } catch {}
    return sent;
  }
  if (method === "withdraw") {
    // A queued message the app gave up on (its Retry or Remove).
    return await withdrawSteer(project.dir, String(params.requestId || ""));
  }
  if (method === "recommendTask") {
    const apiKey = baseChildEnv.GEMINI_API_KEY;
    if (!apiKey?.trim()) throw new Error("Set GEMINI_API_KEY on this machine to request recommendations.");
    return recommendTask({
      apiKey, text: params.text, decide, redact: decisionText, workflowQuestion, deterministicTaskRoute,
      models: readyModels((await listModels()).harnesses, credentials),
    });
  }
  const advised = (method === "threadMessage" || method === "task") && params.launch
    ? advisedTask(params, readyModels((await listModels()).harnesses, credentials)) : null;
  if (method === "threadMessage") {
    const decision = await rememberThreadDecision(project.dir, params, () => decideThreadAsync({
      apiKey: baseChildEnv.GEMINI_API_KEY,
      decide, redact: decisionText,
      text: params.text,
      mode: params.mode,
      // Explicit new threads only need existing agents for path collisions.
      get threads() { return project.agents(threadRoutingContext).filter((agent) => !agent.pending); },
    }));
    const runId = decision.run;
    const send = () => deliveryQueue.send(project, {
      kind: advised?.kind ?? (runId ? "routed-steer" : decision.reason === "general" ? "general" : "task"),
      taskId: runId ?? "conductor",
      instruction: advised?.instruction ?? params.text,
      requestId: params.requestId,
      from: "user",
    });
    const startedAt = Date.now();
    const sent = runId
      ? await selfRsiActions.observeRpc("send", { ...params, runId }, send, "thread_router")
      : await send();
    if (sent.status === "failed") return { ...sent, status: "refused", decision };
    if (runId && sent.status === "delivered") {
      usageFallback.userSent(project.dir, runId);
      captureTurnBaseline(project, runId, params.text, startedAt);
      try { resetCompletionGate(project.dir, runId); } catch {}
    }
    return { ...sent, ...(runId && { run: runId }), decision };
  }
  if (method === "task") {
    return await steer(project, { kind: advised?.kind ?? "task", taskId: "conductor", instruction: advised?.instruction ?? String(params.text || ""), requestId: params.requestId });
  }
  if (method === "keys") {
    return await steer(project, { kind: "keys", taskId: String(params.runId || ""), instruction: String(params.keys || "") });
  }
  if (method === "agentModel") {
    const targetRunId = String(params.runId || "");
    // The user's own pick replaces the model usage fallback would go back to,
    // once the switch is taken: a refused one leaves that preference alone.
    const switched = await switchChatModel(project, { runId: targetRunId, model: params.model, effort: params.effort, account: String(params.account || ""), prompt: String(params.prompt || "") });
    usageFallback.clearPreferred(project.dir, targetRunId);
    return switched;
  }
  if (method === "agentHarness") {
    const targetRunId = String(params.runId || "");
    const moved = await moveChatHarness(project, { ...params, runId: targetRunId, account: String(params.account || "") });
    usageFallback.clearPreferred(project.dir, targetRunId);
    return moved;
  }
  if (method === "agentFallback") {
    // The models one chat carries on with when its usage runs out (usage-fallback.mjs).
    const summary = usageFallback.save(project.dir, String(params.runId || ""), params.models);
    lastStateJson = "";
    await publishState().catch((error) => log(`state: ${error.message}`));
    return { ok: true, fallback: summary };
  }
  if (method === "agentRename") {
    // Name an agent (native deliver_rename_request): the instruction is the name.
    return await steer(project, { kind: "rename", taskId: String(params.runId || ""), instruction: String(params.title || "") });
  }
  if (method === "branchAgent") {
    // A selected model launches directly in the copied session. Ordinary
    // branches inherit the source's model and may compact the copy first.
    const runId = String(params.runId || "");
    const text = String(params.text || "").trim();
    const compact = params.compact === true;
    let head = compact ? "branch compact" : "branch";
    if (params.model) {
      const record = /^[A-Za-z0-9._-]+$/.test(runId) ? readRunJson(path.join(project.dir, ".rudder", "runs", runId, "run.json")) : null;
      if (!record) throw new Error(`no agent ${runId} in this project`);
      const backend = record.backend ?? "claude";
      const { model, effort, account } = params;
      const refusal = handoffRefusal(credentials, backend, account, harnessLabel(backend), model);
      if (refusal) throw new Error(refusal);
      head = JSON.stringify({ model, effort, account, compact });
    }
    return await steer(project, { kind: "branch", taskId: runId, requestId: params.requestId, instruction: text ? `${head}\n${text}` : head });
  }
  if (method === "agentEdit") {
    // Edit a prompt in the chat (native chat_edit.rs): the conversation goes
    // back to just before it and the new text runs in its place. `latest` is
    // the chat's latest prompt as shown; a newer one makes the edit refused.
    const entry = String(params.entry || "");
    const latest = String(params.latest || "");
    if (![entry, latest].every((id) => /^[A-Za-z0-9_-]{1,128}$/.test(id))) {
      throw new Error("not a message id");
    }
    return await steer(project, { kind: "edit", taskId: String(params.runId || ""), instruction: `${entry} ${latest}\n${String(params.text || "")}` });
  }
  if (method === "previewRegister") {
    const service = await privatePreviewService();
    const result = await service.register(project, params.request);
    await scanPorts();
    return result;
  }
  if (method === "previews") {
    await scanPorts();
    return (await privatePreviewService()).snapshot(project.workspaceId);
  }
  if (method === "dismissPicker") {
    // The owner rechecks the exact picker revision at delivery. Never pass
    // arbitrary text or keys through this operation.
    return steer(project, { kind: "dismiss-picker", taskId: params.runId, instruction: params.pickerId });
  }
  if (method === "inputState") {
    const { readOwnedInputState } = await import(fromDist("terminal-screen.js"));
    return readOwnedInputState(project.dir, String(params.runId || ""));
  }
  if (method === "screen") {
    const { projectEngineAuthority } = await import(fromDist("engine-authority.js"));
    if (projectEngineAuthority(project.dir) === "fabric") {
      const { readOwnedScreen } = await import(fromDist("terminal-screen.js"));
      const runId = String(params.runId || "");
      const frame = await readOwnedScreen(project.dir, runId);
      return frame.type === "terminal-history"
        ? { ...readScreen(project, runId, false), type: "terminal-history", owner: frame.owner }
        : frame;
    }
    return readScreen(project, String(params.runId || ""));
  }
  if (method === "upload") {
    return await receiveUpload(project, params);
  }
  if (method === "reviewPermission") {
    const { runId, askId } = params;
    if (!/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(runId) || !isAskId(askId)) throw new Error("Unknown prompt");
    const record = readRunJson(path.join(project.dir, ".rudder", "runs", runId, "run.json"));
    if (record?.id !== runId || record.backend !== "claude") throw new Error("Choose a Claude permission request");
    return reviewPermission(asksDir(runId), askId, {
      env: loginEnv("claude", record.account ?? accounts.MAIN_ACCOUNT),
      redact: redactTaskSummarySecrets,
      goal: String(record.taskSummary || ""),
    });
  }
  if (method === "answer") {
    return await answerAsk(project, params);
  }
  if (method === "sync") {
    // `rudder cloud sync`: the same checkout sync the laptop runs, in this clone.
    if (project.status === "cloning" || !fs.existsSync(path.join(project.dir, ".git"))) {
      throw new Error("still cloning");
    }
    return await syncProject(project, params);
  }
  if (method === "pull") {
    // `rudder cloud pull`: one agent's work comes back to a laptop.
    if (project.status === "cloning" || !fs.existsSync(path.join(project.dir, ".git"))) {
      throw new Error("still cloning");
    }
    return await pullRun(project, params);
  }
  if (method === "action") {
    const kinds = { merge: "merge", stop: "cancel", delete: "delete", reopen: "reopen", pin: "pin", unpin: "pin", approve: "approve" };
    const kind = Object.hasOwn(kinds, params.action) ? kinds[params.action] : null;
    if (!kind) {
      throw new Error("unknown action");
    }
    // Approve names a plan, not a run: the web's Approve button on a plan
    // waiting for its go-ahead (empty = the one plan waiting).
    const taskId = kind === "approve" ? String(params.planId || "") : String(params.runId || "");
    // A pin says which way it goes: `pin` or `unpin` (native deliver_pin_request).
    return await steer(project, { kind, taskId, instruction: kind === "pin" ? params.action : kind });
  }
  throw new Error(`unknown method ${method}`);
}

// A photo or file sent from the phone. The control plane holds the bytes and
// this machine fetches them with its worker token. They land in the repo's
// git-excluded .rudder/uploads, and the message carries the path.
async function receiveUpload(project, params) {
  const uploadPath = String(params.uploadPath || "");
  if (!/^\/api\/rudder\/home\/[^/]+\/uploads\/[^/]+$/.test(uploadPath)) {
    throw new Error("bad upload path");
  }
  if (!fs.existsSync(path.join(project.dir, ".git"))) {
    throw new Error("the project is still cloning; try again in a moment");
  }
  const response = await fetch(`${cloudUrl}${uploadPath}`, { headers: { authorization: `Bearer ${workerToken}` } });
  if (!response.ok) {
    throw new Error(`could not fetch the file (HTTP ${response.status})`);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  const dir = path.join(project.dir, ".rudder", "uploads");
  fs.mkdirSync(dir, { recursive: true });
  const name = uploadName(params.name);
  const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-");
  let file = path.join(dir, `${stamp}-${name}`);
  for (let n = 2; fs.existsSync(file); n += 1) {
    file = path.join(dir, `${stamp}-${n}-${name}`);
  }
  fs.writeFileSync(file, bytes);
  log(`${project.name}: saved an upload from the phone (${bytes.length} bytes)`);
  return { path: file, name, size: bytes.length };
}

// The control plane already cleaned the name; this keeps the file inside
// .rudder/uploads whatever arrives.
function uploadName(raw) {
  const cleaned = String(raw || "").split(/[\\/]/).pop().replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+/, "").slice(0, 100);
  return cleaned || "file";
}

// `rudder cloud sync` in this clone. Work the laptop sent (a bundle waiting on
// the control plane, see src/checkout-sync.ts) is taken first, and this side's
// own unpushed work is bundled and uploaded for the laptop to take.
const SYNC_PATH_RE = /^\/api\/rudder\/home\/[^/]+\/syncs\/[^/]+$/;
async function syncProject(project, params) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-sync-"));
  try {
    const env = { ...baseChildEnv };
    const incoming = params.incoming && typeof params.incoming === "object" ? params.incoming : null;
    if (incoming) {
      if (!SYNC_PATH_RE.test(String(incoming.path || ""))) {
        throw new Error("bad sync path");
      }
      const response = await fetch(`${cloudUrl}${incoming.path}`, { headers: { authorization: `Bearer ${workerToken}` } });
      if (!response.ok) {
        throw new Error(`could not fetch the laptop's work (HTTP ${response.status})`);
      }
      const file = path.join(dir, "in.bundle");
      fs.writeFileSync(file, Buffer.from(await response.arrayBuffer()));
      Object.assign(env, { RUDDER_SYNC_IN: file, RUDDER_SYNC_IN_HEAD: String(incoming.head || ""), RUDDER_SYNC_FROM: "laptop" });
    }
    const uploadPath = String(params.uploadPath || "");
    const out = path.join(dir, "out.bundle");
    if (SYNC_PATH_RE.test(uploadPath)) {
      env.RUDDER_SYNC_OUT = out;
    }
    const result = await captureAll("rudder", ["__sync-checkout"], { env, cwd: project.dir, timeoutMs: 110_000 });
    const line = result.stdout.trim().split("\n").reverse().find((entry) => entry.trim().startsWith("{")) || "";
    let report;
    try {
      report = JSON.parse(line);
    } catch {
      throw new Error(firstLine(result.stderr || result.stdout) || `sync exited ${result.code}`);
    }
    if (report.work?.sent && fs.existsSync(out)) {
      const response = await fetch(`${cloudUrl}${uploadPath}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${workerToken}`, "content-type": "application/octet-stream" },
        body: fs.readFileSync(out),
      });
      if (!response.ok) {
        report.work.sent.error = `upload failed (HTTP ${response.status})`;
      }
    }
    return report;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// `rudder cloud pull <run>` on a laptop: bundle one agent's jj change (its
// working copy included, minus what GitHub has) for that laptop to continue.
// `rudder __pull-export` (src/cloud-pull.ts) builds it in this clone; the bytes
// go up to the control plane with the worker token, like sync's.
async function pullRun(project, params) {
  const runId = String(params.runId || "");
  if (!/^[A-Za-z0-9._-]+$/.test(runId) || runId.startsWith(".")) {
    throw new Error("bad run id");
  }
  const uploadPath = String(params.uploadPath || "");
  if (!SYNC_PATH_RE.test(uploadPath)) {
    throw new Error("bad upload path");
  }
  if (!fs.existsSync(path.join(project.dir, ".rudder", "runs", runId, "run.json"))) {
    throw new Error("that agent is not on the home machine");
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-pull-"));
  try {
    const out = path.join(dir, "pull.bundle");
    const result = await captureAll("rudder", ["__pull-export", "--repo", project.dir, "--run", runId, out], {
      env: { ...baseChildEnv },
      cwd: project.dir,
      timeoutMs: 110_000,
    });
    const line = result.stdout.trim().split("\n").reverse().find((entry) => entry.trim().startsWith("{"));
    if (result.code !== 0 || !line || !fs.existsSync(out)) {
      throw new Error(firstLine(result.stderr || result.stdout) || "rudder __pull-export failed");
    }
    const exported = JSON.parse(line);
    const response = await fetch(`${cloudUrl}${uploadPath}`, {
      method: "PUT",
      headers: { authorization: `Bearer ${workerToken}`, "content-type": "application/octet-stream" },
      body: fs.readFileSync(out),
    });
    if (!response.ok) {
      throw new Error(`upload failed (HTTP ${response.status})`);
    }
    log(`${project.name}: bundled ${runId} for a laptop`);
    return exported;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// A laptop moving its agents here (`rudder cloud move`, H in its dashboard).
// The bundle carries each agent's jj change and conversation; `rudder
// __adopt-moved` stages them in this repo's clone (src/move-home.ts), and the
// repo's dashboard resumes each one when its "adopt" request reaches the steer
// inbox. Requests are queued rather than awaited, so a dashboard that is still
// starting picks them up on its first poll.
async function adoptMovedAgents(params) {
  const project = await waitForClone(String(params.workspaceId || ""), 8 * 60_000);
  const bundlePath = String(params.bundlePath || "");
  if (!/^\/api\/rudder\/home\/[^/]+\/moves\/[^/]+\/bundle$/.test(bundlePath)) {
    throw new Error("bad bundle path");
  }
  const response = await fetch(`${cloudUrl}${bundlePath}`, { headers: { authorization: `Bearer ${workerToken}` } });
  if (!response.ok) {
    throw new Error(`could not fetch the moved agents (HTTP ${response.status})`);
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-move-"));
  try {
    const archive = path.join(dir, "move.tgz");
    fs.writeFileSync(archive, Buffer.from(await response.arrayBuffer()));
    const result = await captureAll("rudder", ["__adopt-moved", "--repo", project.dir, archive], {
      env: { ...baseChildEnv },
      cwd: project.dir,
      timeoutMs: 5 * 60_000,
    });
    const line = result.stdout.trim().split("\n").reverse().find((entry) => entry.trim().startsWith("{"));
    if (result.code !== 0 || !line) {
      throw new Error(firstLine(result.stderr || result.stdout) || "rudder __adopt-moved failed");
    }
    const adopted = JSON.parse(line);
    const agents = Array.isArray(adopted.adopted) ? adopted.adopted : [];
    acceptClaudeDialogs(agents.map((agent) => agent.workspacePath).filter(Boolean));
    // Every adopted run, retried ones included: the dashboard resumes a run at
    // most once, and a retry is exactly when the first resume may not have run.
    for (const agent of agents) {
      queueSteer(project.dir, { kind: "adopt", taskId: agent.runId, instruction: "adopt" });
    }
    lastStateJson = "";
    log(`${project.name}: adopted ${agents.length} moved agent(s)${adopted.failed?.length ? `, ${adopted.failed.length} failed` : ""}`);
    return adopted;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function waitForClone(workspaceId, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const project = projects.get(workspaceId);
    if (project?.status === "failed" && !project.term) {
      throw new Error(project.error || "the project failed to start on the home machine");
    }
    if (project && project.status !== "cloning" && fs.existsSync(path.join(project.dir, ".git"))) {
      return project;
    }
    if (Date.now() > deadline) {
      throw new Error(project ? `the clone is still ${project.status}` : "that project is not open on the home machine");
    }
    await sleep(1000);
  }
}

// Resolve on "close", after the output streams end: callers parse stdout,
// and "exit" can fire before the last chunk arrives.
function captureAll(command, args, { env, cwd, timeoutMs }) {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let child;
    try {
      child = spawn(command, args, { env, cwd, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      resolve({ code: -1, stdout: "", stderr: error.message });
      return;
    }
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      // A descendant can inherit these pipes after the CLI exits. Keep the
      // capture deadline bounded even when those descriptors never close.
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({ code: -1, stdout, stderr: stderr || "command output exceeded its deadline" });
    }, timeoutMs);
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", (error) => { clearTimeout(timer); resolve({ code: -1, stdout, stderr: error.message }); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code: code ?? -1, stdout, stderr }); });
  });
}

// `/model` on the phone: the list `rudder __models` builds (the models.dev
// catalog and each CLI's own list: Claude Code's /model list and Codex's
// model cache), plus the current choice. Discovery spawns the CLIs, so it
// runs ahead of the picker: at start, every MODELS_REFRESH_MS, and within
// MODELS_CHECK_MS of a CLI update (a new claude or codex binary, or a new
// model list in Codex's cache). The RPC answers from the last run; a request
// that comes after such an update waits for the new list. A failed run is not
// served around: the next request runs discovery again and returns that run's
// result or its error.
const MODELS_REFRESH_MS = 10 * 60_000;
const MODELS_CHECK_MS = 60_000;
let models = null; // { value } or { error } from the last finished run, with { stamp, at }
let modelsRun = null;
function refreshModels() {
  modelsRun ??= (async () => {
    const at = Date.now();
    let stamp = null;
    try {
      stamp = modelSourcesStamp();
      models = { value: await discoverModels(), stamp, at };
    } catch (error) {
      models = { error, stamp, at };
      log(`models: ${error.message}`);
    }
  })().finally(() => { modelsRun = null; });
  return modelsRun;
}
async function listModels({ refresh = false } = {}) {
  if (refresh || !models || models.error || models.stamp !== modelSourcesStamp()) {
    await refreshModels();
  }
  if (models.error) {
    throw models.error;
  }
  return models.value;
}
async function keepModelsFresh() {
  if (modelsRun || (models && Date.now() - models.at < MODELS_REFRESH_MS && models.stamp === modelSourcesStamp())) {
    return;
  }
  await refreshModels();
}
// What the CLIs' model lists come from, as one string: the claude, codex,
// opencode and agy binaries, the model list in Codex's cache, and the
// providers OpenCode is signed in to with its model cache. agy's sign-in
// (its list needs one) is caught when it finishes (createLoginRunner onChange).
function modelSourcesStamp() {
  const codexHome = baseChildEnv.CODEX_HOME?.trim() || path.join(HOME, ".codex");
  const opencodeConfig = baseChildEnv.XDG_CONFIG_HOME?.trim() || path.join(HOME, ".config");
  const opencodeData = baseChildEnv.XDG_DATA_HOME?.trim() || path.join(HOME, ".local", "share");
  const opencodeCache = baseChildEnv.XDG_CACHE_HOME?.trim() || path.join(HOME, ".cache");
  return [
    modelCliStamp(baseChildEnv.RUDDER_CLAUDE_BIN?.trim() || "claude"),
    modelCliStamp(baseChildEnv.RUDDER_CODEX_BIN?.trim() || "codex"),
    codexModelCacheStamp(path.join(codexHome, "models_cache.json")),
    modelCliStamp(baseChildEnv.RUDDER_OPENCODE_BIN?.trim() || "opencode"),
    fileStamp(path.join(opencodeConfig, "opencode", "opencode.json")),
    fileStamp(path.join(opencodeConfig, "opencode", "opencode.jsonc")),
    ...(baseChildEnv.OPENCODE_CONFIG?.trim() ? [fileStamp(baseChildEnv.OPENCODE_CONFIG.trim())] : []),
    fileStamp(path.join(opencodeData, "opencode", "auth.json")),
    fileStamp(path.join(opencodeCache, "opencode", "models.json")),
    modelCliStamp(baseChildEnv.RUDDER_AGY_BIN?.trim() || "agy"),
  ].join("\n");
}
function fileStamp(file) {
  try {
    const stat = fs.statSync(file);
    return `${file}:${stat.mtimeMs}:${stat.size}`;
  } catch (error) {
    if (error.code === "ENOENT") return `${file}:-`;
    throw error;
  }
}
function modelCliStamp(name) {
  const candidates = name.includes("/") ? [name] : String(baseChildEnv.PATH || "").split(path.delimiter).filter(Boolean).map((dir) => path.join(dir, name));
  for (const candidate of candidates) {
    let real;
    try {
      real = fs.realpathSync(candidate);
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    const stat = fs.statSync(real);
    return `${real}:${stat.mtimeMs}:${stat.size}`;
  }
  return `${name}:-`;
}
// Codex rewrites its cache each time it checks for models (every few minutes
// while agents run), mostly with the same list: the stamp is the part the
// picker shows, read once per write.
let codexCacheStamp = null; // { key, value }
function codexModelCacheStamp(file) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch (error) {
    if (error.code === "ENOENT") return `${file}:-`;
    throw error;
  }
  const key = `${file}:${stat.mtimeMs}:${stat.size}`;
  if (codexCacheStamp?.key !== key) {
    let cache;
    try {
      cache = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (error) {
      // Caught mid-write: this read's stamp stands until the next one.
      if (error instanceof SyntaxError) return key;
      throw error;
    }
    const rows = (cache.models ?? []).map((m) => [m.slug, m.display_name, m.description, m.visibility, m.supported_reasoning_levels?.map((level) => level.effort)]);
    codexCacheStamp = { key, value: `${file}:${JSON.stringify(rows)}` };
  }
  return codexCacheStamp.value;
}
async function discoverModels() {
  const result = await captureAll("rudder", ["__models"], { env: { ...baseChildEnv }, cwd: HOME, timeoutMs: 30_000 });
  const line = result.stdout.trim().split("\n").reverse().find((entry) => entry.trim().startsWith("{"));
  if (result.code !== 0 || !line) {
    throw new Error(firstLine(result.stderr || result.stdout) || "could not list models");
  }
  return JSON.parse(line);
}
void refreshModels();
setInterval(() => keepModelsFresh().catch((error) => log(`models: ${error.message}`)), MODELS_CHECK_MS);

// Every model the app shows comes named from here, by the pickers' rules
// (src/models.ts modelName): agents, plan nodes and digest runs carry
// `modelName` next to the id, and the app never names one itself. Until the
// first list arrives, an id reads by its shape alone. An agent started
// without a model reads as what its harness runs then (src/models.ts
// HarnessModels.default), and null when the harness does not say.
function nameModel(backend, model) {
  return modelName(models?.value?.harnesses ?? [], backend, model ?? null);
}
// A harness in words: "Claude"; one the list lacks reads as its id.
function harnessLabel(backend) {
  return (models?.value?.harnesses ?? []).find((harness) => harness.id === backend)?.label ?? backend;
}
// A harness and model in words: "Claude · Opus 5.5".
function modelWords(backend, model) {
  return [harnessLabel(backend), nameModel(backend, model)].filter(Boolean).join(" · ");
}

// One chat's model, effort and account (native deliver_model_request). A
// switch to an account the last check found signed out is refused here.
// `prompt`, when given, is the reopened session's first message.
async function switchChatModel(project, { runId, model, effort, account, prompt = "" }) {
  const record = /^[A-Za-z0-9._-]+$/.test(runId) ? readRunJson(path.join(project.dir, ".rudder", "runs", runId, "run.json")) : null;
  if (!record) {
    throw Object.assign(new Error(`no agent ${runId} in this project`), { code: "not_found" });
  }
  const backend = record.backend ?? "claude";
  const refusal = handoffRefusal(credentials, backend, account, harnessLabel(backend), String(model || ""));
  if (refusal) {
    throw Object.assign(new Error(refusal), { code: "routing_refused" });
  }
  const spec = `${model} ${effort} ${account}`;
  const sent = await deliveryQueue.send(project, { kind: "model", taskId: runId, instruction: prompt ? `${spec}\n${prompt}` : spec });
  if (sent.status === "failed") {
    throw Object.assign(new Error(sent.error), { code: sent.code });
  }
  return sent;
}

// Move one chat to another harness (native deliver_harness_request): the
// new harness starts on a handoff built here from the old conversation
// (handoff.mjs). The instruction is `<harness> <model> <effort>`, then it.
// A harness this machine is not signed in to is refused here as well as
// in the app, so an old app or a stale screen can't start a broken agent.
async function moveChatHarness(project, params) {
  const refusal = handoffRefusal(credentials, params.backend, params.account, harnessLabel(params.backend), String(params.model || ""));
  if (refusal) {
    throw Object.assign(new Error(refusal), { code: "routing_refused" });
  }
  return await steer(project, { kind: "harness", taskId: params.runId, instruction: await harnessHandoff(project, params.runId, params) });
}
// `<harness> <model> <effort>`, then the handoff the new harness starts on.
async function harnessHandoff(project, runId, { backend, model, effort, account, instructions, midTask, usageFallback: isUsageFallback }) {
  const recent = recentConversation(project.dir, runId, { home: HOME });
  const { record } = recent;
  const cwd = record.workspace?.path || project.dir;
  const policy = safeAutonomyPolicy(project.dir);
  const ledger = safeReadLedger(project.dir, runId);
  const ledgerBrief = ledger && (ledger.goal || ledger.commits?.length || ledger.touchedFiles?.length || ledger.liveUrl)
    ? formatLedgerBrief(ledger)
    : undefined;
  const working = phoneStatus(record) === "working";
  const handoff = handoffPrompt({
    ...recent,
    goal: userTask(record.task),
    changes: await workChanges({ projectDir: project.dir, record, messages: recent.messages, cwd, home: HOME }),
    cwd,
    from: modelWords(recent.backend, record.model ?? null),
    to: modelWords(backend, model),
    instructions,
    working,
    midTask: midTask === true || isUsageFallback === true || working,
    usageFallback: isUsageFallback === true,
    ledger: ledgerBrief,
    policySummary: policy?.configured ? formatPolicyPrompt(policy) : undefined,
  });
  return `${backend} ${model} ${effort} ${account}\n${handoff}`;
}
function withModelName(row) {
  return { ...row, modelName: nameModel(row.backend, row.model) };
}
function planWithModelNames(plan) {
  return plan && { ...plan, nodes: plan.nodes.map(withModelName) };
}

// "Add project" on the phone: the repos this GitHub login can open (its own,
// collaborations and its orgs'), newest first, plus where a new one can go.
// Fetching them takes GitHub about a second, so the list is ready before the
// dialog asks: fetched at start, every REPOS_REFRESH_MS, when a GitHub token
// arrives and after a repo is created here. A served list is at most one
// interval old; a repo made elsewhere since then still opens by typing its
// owner/name. A failed fetch is not served around: the next request fetches
// again and returns that result or its error.
const REPOS_REFRESH_MS = 5 * 60_000;
const REPOS_SHOWN = 300;
let githubRepos = null; // { value } or { error } from the last finished fetch
let githubReposRun = null;
function refreshGithubRepos() {
  githubReposRun ??= fetchGithubRepos().then(
    (value) => { githubRepos = { value }; },
    (error) => { githubRepos = { error }; log(`repos: ${error.message}`); },
  ).finally(() => { githubReposRun = null; });
  return githubReposRun;
}
async function listGithubRepos() {
  if (!githubRepos || githubRepos.error) {
    await refreshGithubRepos();
  }
  if (githubRepos.error) {
    throw githubRepos.error;
  }
  const open = new Set(Array.from(projects.values()).map((project) => project.descriptor.repo.toLowerCase()));
  const { owners, repos } = githubRepos.value;
  return { owners, repos: repos.map((repo) => ({ ...repo, open: open.has(String(repo.repo).toLowerCase()) })) };
}
// The shown repos are the newest REPOS_SHOWN, so only those pages are fetched,
// all at once (gh --paginate walks every page one after another).
async function fetchGithubRepos() {
  const env = { ...baseChildEnv };
  const page = (n) => capture("gh", ["api", `user/repos?per_page=100&page=${n}&sort=updated&affiliation=owner,collaborator,organization_member`,
    "--jq", ".[] | {repo: .full_name, description: .description, private: .private, updatedAt: .pushed_at, archived: .archived}"], { env, timeoutMs: 30_000 });
  const [user, orgs, ...pages] = await Promise.all([
    capture("gh", ["api", "user", "--jq", ".login"], { env, timeoutMs: 20_000 }),
    capture("gh", ["api", "user/orgs", "--jq", ".[].login"], { env, timeoutMs: 20_000 }),
    ...Array.from({ length: REPOS_SHOWN / 100 }, (_, i) => page(i + 1)),
  ]);
  if (user.code !== 0) {
    throw new Error(githubCredentials ? `GitHub said: ${firstLine(user.stderr)}` : "the cloud vault has no GitHub token; run `rudder cloud` in a repo on your laptop to add one");
  }
  for (const result of [orgs, ...pages]) {
    if (result.code !== 0) {
      throw new Error(`GitHub said: ${firstLine(result.stderr || result.stdout)}`);
    }
  }
  const repos = pages.flatMap((result) => result.stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line)))
    .filter((repo) => !repo.archived);
  const owners = [user.stdout.trim(), ...orgs.stdout.split("\n").map((line) => line.trim()).filter(Boolean)];
  return { owners, repos };
}
// Without a GitHub login there is nothing to fetch ahead; a request still
// fetches and returns the reason.
if (githubCredentials) {
  void refreshGithubRepos();
}
setInterval(() => {
  if (githubCredentials) {
    void refreshGithubRepos();
  }
}, REPOS_REFRESH_MS);

async function createGithubRepo(params) {
  const owner = String(params.owner || "").trim();
  const name = String(params.name || "").trim();
  if (!/^[A-Za-z0-9-]{1,39}$/.test(owner) || !/^[A-Za-z0-9._-]{1,100}$/.test(name)) {
    throw new Error("use a plain repository name (letters, digits, . _ -)");
  }
  const args = ["repo", "create", `${owner}/${name}`, params.private === false ? "--public" : "--private", "--add-readme"];
  const description = String(params.description || "").trim().slice(0, 300);
  if (description) {
    args.push("--description", description);
  }
  const result = await capture("gh", args, { env: { ...baseChildEnv }, timeoutMs: 60_000 });
  if (result.code !== 0) {
    throw new Error(firstLine(result.stderr || result.stdout) || "GitHub refused to create the repository");
  }
  return { repo: `${owner}/${name}` };
}

// The phone's terminal view: mark the agent as watched (the dashboard mirrors
// its visible screen to screen.txt for ~20s after each touch) and return the
// latest mirror.
function readScreen(project, runId, watchLive = true) {
  if (!/^[A-Za-z0-9._-]+$/.test(runId)) {
    throw new Error("agent not found");
  }
  const dir = path.join(project.dir, ".rudder", "runs", runId);
  if (!fs.existsSync(dir)) {
    throw new Error("agent not found");
  }
  const watch = path.join(dir, "screen.watch");
  if (watchLive) {
    fs.writeFileSync(watch, "");
    const now = new Date();
    fs.utimesSync(watch, now, now);
  }
  try {
    const file = path.join(dir, "screen.txt");
    return { text: fs.readFileSync(file, "utf8"), updatedAt: fs.statSync(file).mtimeMs };
  } catch {
    return { text: null, updatedAt: null };
  }
}

// Requests go through the dashboard's own steer inbox (.rudder/steer), the same
// channel the web board uses: the dashboard is the single writer of its agents,
// so the phone never touches a PTY or run.json directly. The receipt says
// whether it was delivered.
async function steer(project, request) {
  const sent = await deliver(project, request);
  if (sent.status === "failed") {
    throw Object.assign(new Error(sent.error), { code: sent.code });
  }
  return sent;
}

// One request and the dashboard's answer: delivered, failed with its reason,
// or queued with the id its receipt will carry. `requestId` is the app's id
// for a message or new task it may send again: the same id is queued once
// (steer-inbox.mjs queueSteer) and every send of it gets the one answer.
// An agent that quits as it starts is often one whose account's sign-in was
// revoked: ask that account, and answer with that instead of "it stopped".
async function signedOutChat(project, runId) {
  const record = readRunJson(path.join(project.dir, ".rudder", "runs", runId, "run.json"));
  const check = { claude: checkClaude, codex: checkCodex }[record?.backend];
  if (!check) return null;
  const id = record.account || accounts.MAIN_ACCOUNT;
  const previous = credentials?.[record.backend]?.find((row) => row.id === id);
  const result = await check(accounts.accountEnv(record.backend, id, baseChildEnv), id, previous);
  if (result.ok || result.signedIn !== false) return null;
  if (previous && credentials[record.backend].includes(previous)) {
    credentials[record.backend] = credentials[record.backend].map((row) => (row === previous ? { ...result, id, default: row.default } : row));
    await publishAccountAvailability();
  }
  const label = harnessLabel(record.backend);
  return { ok: false, status: "failed", code: "signed_out", error: `${label} is signed out on your machine${result.account ? ` (${result.account})` : ""}` };
}

async function deliver(project, { kind, taskId, instruction, requestId: asked, from }) {
  if (!instruction.trim()) {
    throw Object.assign(new Error("message is empty"), { code: "bad_request" });
  }
  if (!project.term) {
    throw Object.assign(new Error(`the ${project.name} dashboard is ${project.status}${project.error ? `: ${project.error}` : ""}`), { code: "dashboard_unavailable" });
  }
  // Someone is using this machine's agents: an idle update the host has not
  // applied yet waits until it is quiet again.
  hostUpdates.beforeRequest();
  // A message to an idle agent starts a turn, which its row shows only once
  // the agent takes it. A local slash command starts none.
  const startsTurn = ((kind === "steer" || kind === "routed-steer") && !instruction.trim().startsWith("/"))
    || kind === "opencode-prompt"
    || kind === "interrupt-send"
    || kind === "interrupt-opencode-prompt";
  const record = startsTurn && typeof taskId === "string" && /^[A-Za-z0-9._-]+$/.test(taskId) ? readRunJson(path.join(project.dir, ".rudder", "runs", taskId, "run.json")) : null;
  const idle = !!record && record.status !== "running";
  const requestId = queueSteer(project.dir, { kind, taskId, instruction, requestId: asked, from });
  const receipt = await waitSteerReceipt(project.dir, requestId, 12_000);
  if (receipt?.status === "delivered") {
    if (idle) {
      runWatch.sent(path.join(project.dir, ".rudder", "runs", taskId, "run.json"));
    }
    // The channel already tracks this receipt and the transcript. Let its
    // composer finish now. The next publish arms runWatch for an idle turn.
    if (receipt.run && (kind === "task" || kind === "advised-task" || kind === "branch" || kind === "general")) {
      await publishLaunch(project, receipt.run);
    } else if (kind === "routed-steer") {
      scheduleStateSoon();
    } else {
      await publishDeliveryState(project, taskId, idle);
    }
    return {
      ok: true,
      status: "delivered",
      ...(receipt.run && { run: receipt.run }),
      [RSI_RECEIPT]: { requestId, evidence: receipt.evidence },
    };
  }
  if (receipt?.status === "failed") {
    return { ok: false, status: "failed", error: receipt.error || "the dashboard could not deliver it", code: receipt.code };
  }
  return { ok: true, status: "queued", requestId };
}

// Read the row only after the dashboard's receipt, even on a retry. Never
// replay a cached row over a later rename or delete. Snapshots and launches
// read and send synchronously on the same socket, in the order observed.
async function publishLaunch(project, runId) {
  if (projects.get(project.workspaceId) !== project || controlSocket?.readyState !== WebSocket.OPEN) return;
  // Invalidate even if the next full snapshot is byte-identical to the
  // previous one (a chat launched then deleted between snapshots).
  lastStateJson = "";
  if (!publishedProjects.has(project)) {
    await publishState();
    return;
  }
  scheduleStateSoon();
  if (typeof runId !== "string" || !/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(runId)) return;
  const record = readRunJson(path.join(project.dir, ".rudder", "runs", runId, "run.json"));
  if (record?.id !== runId) return;
  const agent = agentSummary(record, { dashboardRunning: project.dashboardRunning }, project.dir);
  if (!project.coordinator) observeCompletionTransition(project, agent);
  sendControl({ type: "launch", workspaceId: project.workspaceId, agent });
}

async function publishDeliveryState(project, taskId, idle) {
  // The answer waits for the row to turn Working (about 200 ms after the
  // receipt), so the state the app reads on it already shows the turn.
  // Published with the receipt alone, Working showed 3.3 s after a send on
  // Gemini 4 Neon follow-ups, or never on a short turn.
  if (idle) {
    await waitRunWorking(project.dir, taskId, TURN_START_WAIT_MS);
  }
  // The state goes out before the answer, on the same socket, so Cloud's
  // copy already shows the change (a closed agent gone, a new name) when
  // the app refreshes on the answer. Waiting for the next publish brought
  // a closed agent's row back for seconds.
  lastStateJson = "";
  await publishState().catch((error) => log(`state: ${error.message}`));
}

// ---------------------------------------------------------------------------
// State: what the phone app shows.
// ---------------------------------------------------------------------------

async function publishState() {
  clearTimeout(stateSoonTimer);
  stateSoonTimer = undefined;
  if (controlSocket?.readyState !== WebSocket.OPEN) {
    return;
  }
  const list = [];
  const watched = new Map();
  for (const project of projects.values()) {
    const agents = project.status === "cloning" ? [] : project.agents();
    for (const agent of agents) {
      const file = path.join(project.dir, ".rudder", "runs", agent.id, "run.json");
      if (runWatch.wants(file, agent.status)) {
        // As this state read it: a change after the read is caught.
        watched.set(file, runSignature(runJsonCache.get(file)));
      }
      if (!project.coordinator) observeCompletionTransition(project, agent);
    }
    list.push({
      workspaceId: project.workspaceId,
      name: project.name,
      repo: project.descriptor.repo,
      path: project.dir,
      dashboard: project.status,
      error: project.error,
      // Serving the All agents tools: Cloud refuses the chat on a home without them.
      ...(project.coordinator ? { coordinator: true } : {}),
      agents,
      // Chats closed in the last day, for the app's Show closed and Reopen.
      closed: project.status === "cloning" ? [] : readClosedChats(project.dir).map((chat) => ({ ...chat, modelName: nameModel(chat.backend, chat.model) })),
      plan: project.status === "cloning" ? null : planWithModelNames(readProjectPlan(project.dir)),
      flow: project.status === "cloning" || project.coordinator ? null : flowManager.meta(project.dir),
      warm: project.status === "cloning" || project.coordinator ? null : projectWarmBadge(project.dir),
      // The engine-proven role, PID token and attempt travel with every URL.
      // Control-plane authorization binds these to this authenticated Home.
      previews: privatePreviews?.snapshot(project.workspaceId) ?? [],
      ports: [
        ...(privatePreviews?.snapshot(project.workspaceId) ?? []).map(({ port, url, id }) => ({
          port,
          label: privatePreviews?.labelFor(project.workspaceId, port) || "Project preview",
          url,
          https: url.startsWith("https:"),
          access: "tailnet",
          previewId: id,
        })),
        // Every project's agents share the one browser: watch it from any of them.
        ...(project.coordinator ? [] : [agentBrowser.previewEntry()].filter(Boolean)),
      ],
    });
  }
  runWatch.watch(watched);
  memoryService.observeProjects(list);
  flowManager.observeProjects(list);
  evalsManager.observeProjects(list);
  const httpsState = ports.length ? ports.every((entry) => entry.url.startsWith("https:")) : null;
  const state = { type: "state", projects: list, tailnet: { ...tailscale.snapshot(), https: httpsState }, credentials, logins: logins.snapshot(),
    host: { ...hostInfo(process.env), taskRecommendations: !!baseChildEnv.GEMINI_API_KEY?.trim(), threadRouting: baseChildEnv.GEMINI_API_KEY?.trim() ? "auto" : "local" },
  };
  const json = JSON.stringify(state);
  if (json === lastStateJson) {
    return;
  }
  controlSocket.send(json);
  lastStateJson = json;
  publishedProjects = new Set(projects.values());
}

function scheduleStateSoon() {
  stateSoonTimer ??= setTimeout(() => void publishState().catch((error) => log(`state: ${error.message}`)), 150).unref();
}

function readAgents(repoDir, options = {}, summarize = agentSummary) {
  const runsDir = path.join(repoDir, ".rudder", "runs");
  let entries = [];
  try {
    entries = fs.readdirSync(runsDir);
  } catch {
    return [];
  }
  const agents = [];
  for (const id of entries) {
    const record = readRunJson(path.join(runsDir, id, "run.json"));
    if (!record) {
      continue;
    }
    if (!record || typeof record !== "object" || record.id !== id) {
      continue;
    }
    const agent = summarize(record, options, repoDir);
    if (agent) agents.push(agent);
  }
  // A task typed a moment ago has no run record until its workspace is named;
  // dashboards before 3.9.6 list those here so the phone shows them at once.
  // Newer ones launch at once and never write the file, so an old entry is a
  // leftover, never a task still starting.
  try {
    const pending = JSON.parse(fs.readFileSync(path.join(repoDir, ".rudder", "pending-tasks.json"), "utf8"));
    for (const task of Array.isArray(pending?.tasks) ? pending.tasks : []) {
      if (!task || typeof task.id !== "string" || typeof task.task !== "string") {
        continue;
      }
      const at = toMillis(task.queuedAt) ?? Date.now();
      if (Date.now() - at > 60_000) {
        continue;
      }
      agents.push({
        id: task.id,
        title: userTask(task.task).slice(0, 200),
        task: userTask(task.task).slice(0, 2000),
        status: "starting",
        pending: true,
        createdAt: at,
        updatedAt: at,
        lastMessage: null,
      });
    }
  } catch {
    // no tasks waiting
  }
  agents.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  const recent = agents.slice(0, 60);
  // Keep the channel destination reachable even in a very busy project.
  if (agents.length > 60 && (summarize === agentSummary || summarize === threadRoutingContext)) {
    recent.push(...agents.slice(60).filter((agent) => isGeneralChat(agent) || agent.active));
  }
  return recent;
}


// State is published every STATE_INTERVAL_MS. Parse a run record again only
// when its file changed: re-reading every record of every project each time
// kept this process busy all day.
const runJsonCache = new Map(); // path -> { mtimeMs, size, record }

function readRunJson(file) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    runJsonCache.delete(file);
    return null;
  }
  const cached = runJsonCache.get(file);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.record;
  }
  let record = null;
  try {
    record = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    // mid-write: try again next time
    return null;
  }
  runJsonCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, record });
  return record;
}

// Sorting and the 60-row cutoff only need metadata. Read the expensive
// asks and ledger only if the router needs them. No transcript reads.
function threadRoutingContext(record, options, repoDir) {
  if (record.parentRunId || !["execute", "main", "one-off"].includes(record.mode)) return null;
  const status = statusFields(record, options);
  const active = record.status === "running" && status.status === "working"
    && Number.isInteger(record.process?.pid) && record.process.pid > 0;
  const completed = record.status === "completed" && (status.status === "done" || status.status === "review");
  let ledger, hasOpenAsk;
  return {
    id: record.id,
    title: agentTitle(record),
    task: userTask(record.task).slice(0, 2000),
    active,
    createdAt: toMillis(record.createdAt),
    updatedAt: toMillis(record.updatedAt) ?? toMillis(record.createdAt),
    inputAt: toMillis(record.lastUserInputAt),
    get ledger() {
      if (ledger === undefined) ledger = safeReadLedger(repoDir, record.id);
      return ledger;
    },
    get hasOpenAsk() { return hasOpenAsk ??= agentAsks(record).length > 0; },
    get routeReady() {
      const account = credentials?.[record.backend ?? "claude"]?.find((entry) => entry.id === (record.account ?? "main"));
      return options.dashboardRunning && (active || completed)
        && !!record.session?.nativeSessionId && !record.pendingModelSwitch
        && !status.attention && !status.conflict && !this.hasOpenAsk
        && !record.codexPlanMenu && !record.codexGoalMenu && !record.codexRateLimitMenu
        && !record.compactingSince && !activeUsageLimit(account);
    },
  };
}

function agentTitle(record) {
  return (record.taskSummary || userTask(record.task) || record.id || "").toString().slice(0, 200);
}

function agentPreview(record) {
  let lastMessage = null;
  let lastMessageAt = null;
  let remoteUrl = null;
  try {
    const cached = lastMessageCache.get(record.id);
    const text = lastAssistantText(record, { home: HOME, cache: cached });
    if (text) {
      lastMessageCache.set(record.id, text.cacheEntry);
      lastMessage = text.text;
      lastMessageAt = text.at;
      remoteUrl = text.remoteUrl ?? null;
    }
  } catch (error) {
    // A preview is not worth failing the agent list over; say why once.
    const message = error instanceof Error ? error.message : String(error);
    if (previewErrors.get(record.id) !== message) {
      previewErrors.set(record.id, message);
      log(`preview ${record.id}: ${message}`);
    }
  }
  return { lastMessage, lastMessageAt, remoteUrl };
}

function agentSummary(record, options, repoDir) {
  const updatedAt = toMillis(record.updatedAt) ?? toMillis(record.createdAt);
  const backend = record.backend ?? "claude";
  // The dashboard persists a validated <model> <effort|auto> <account> spec.
  // Publish the next model separately from the model running this turn.
  let pendingModel = null;
  if (record.pendingModelSwitch) {
    const parsed = typeof record.pendingModelSwitch === "string" && /^(\S+)\s+(\S+)\s+(\S+)$/.exec(record.pendingModelSwitch.trim());
    if (parsed) {
      const [, model, effort, account] = parsed;
      pendingModel = { model, modelName: nameModel(backend, model), effort: effort.toLowerCase() === "auto" ? null : effort.toLowerCase(), account };
    } else log("state: invalid pending model on an agent record");
  }
  let { lastMessage, lastMessageAt, remoteUrl } = agentPreview(record);
  if (record.backend === "antigravity") {
    const pid = record.process?.pid;
    const url = record.antigravityRemoteControl?.url;
    const route = typeof url === "string" && /^https:\/\/antigravity\.google\.com\/r\/[A-Za-z0-9_-]{1,128}\?p=c%2F([a-f0-9-]{1,64})$/i.exec(url);
    const conversationLink = route && route[1] === record.session?.nativeSessionId;
    if (options.dashboardRunning && Number.isInteger(pid) && pid > 0 && pidAlive(pid)
        && (url === "https://antigravity.google.com" || conversationLink)) {
      remoteUrl = url;
    }
  }
  return {
    id: record.id,
    title: agentTitle(record),
    task: userTask(record.task).slice(0, 2000),
    // status, phase, attention, conflict, notInTrunk, pr (agent-status.mjs);
    // the control plane derives needsYou + reason from these and the asks.
    ...statusFields(record, options),
    backend,
    model: record.model ?? null,
    modelName: nameModel(backend, record.model),
    pendingModel,
    // null: the agent decides (the dashboard's "auto").
    effort: record.effort ?? null,
    // The sign-in it runs on (src/accounts.ts); a run.json without one ran on
    // the CLI's own dir.
    account: record.account ?? "main",
    mode: record.mode ?? null,
    canInterruptAndSend: (record.executionProfile === "native" || record.executionProfile === "claude-sdk") && Number.isInteger(record.process?.pid),
    // Pinned in the app or the dashboard: kept by the day-old cleanup.
    ...(record.pinned === true ? { pinned: true } : {}),
    createdAt: toMillis(record.createdAt),
    updatedAt,
    // The newest message typed or sent into its chat: All agents tells a
    // finished reply from one not yet started by it (coordinator.mjs).
    inputAt: toMillis(record.lastUserInputAt),
    lastMessage,
    lastMessageAt,
    summary: typeof record.doneSummary === "string" ? record.doneSummary.slice(0, 2000) : null,
    nodeId: record.nodeId ?? null,
    planId: record.planId ?? null,
    // The agent that started this one as its helper (native helpers.rs).
    parentRunId: record.parentRunId ?? null,
    workspaceMode: agentWorkspaceMode(record.workspace?.path),
    remoteUrl,
    asks: agentAsks(record),
    ...((record.backend === "codex" || record.backend === "antigravity") && { answerSubmission: codexAnswerQueue.status(repoDir, record.id) }),
    // What it carries on with when its usage runs out, and the last switch (usage-fallback.mjs).
    fallback: usageFallback.summary(repoDir, record.id),
  };
}

// ---------------------------------------------------------------------------
// Prompts the phone answers (permission_hook.mjs, written by the dashboard into
// the run's Claude settings). Each pending prompt is <signals>/<run>.asks/<id>.json,
// held open by a hook process; the phone's answer becomes <id>.answer.json,
// which the hook prints as Claude's decision.
// ---------------------------------------------------------------------------
function asksDir(runId) {
  return path.join(HOME, ".rudder", "signals", `${runId}.asks`);
}

// Codex and Antigravity have no PreToolUse answer hook for questions: they are read from the transcript.
function agentAsks(record) {
  if (!/^[A-Za-z0-9._-]+$/.test(String(record.id))) {
    return [];
  }
  if (record.backend === "codex") return codexAsks(record, transcriptFile(record, HOME));
  if (record.backend === "antigravity") return antigravityAsks(record, transcriptFile(record, HOME));
  return readAsks(asksDir(record.id));
}

// Each write waits for its receipt before the next one can enter the inbox.
function answerPaneAsk(project, runId, backend, ask, answer) {
  const steps = backend === "antigravity" ? antigravityAskSteps(ask, answer) : codexAskSteps(ask, answer);
  const dashboard = project.term;
  if (!dashboard) throw new Error(`the ${project.name} dashboard is ${project.status}`);
  const runFile = path.join(project.dir, ".rudder", "runs", runId, "run.json");
  const pid = readRunJson(runFile)?.process?.pid;
  const isCurrent = () => !project.stopped && project.term === dashboard && Number.isInteger(pid) && pid > 0 &&
    readRunJson(runFile)?.process?.pid === pid && pidAlive(pid);
  return codexAnswerQueue.submit(project, runId, ask.id, steps, isCurrent);
}

async function answerAsk(project, params) {
  const runId = String(params.runId || "");
  const askId = String(params.askId || "");
  if (!/^[A-Za-z0-9._-]+$/.test(runId) || !isAskId(askId)) {
    throw new Error("unknown prompt");
  }
  const record = readRunJson(path.join(project.dir, ".rudder", "runs", runId, "run.json"));
  if (record?.backend === "codex" || record?.backend === "antigravity") {
    const ask = agentAsks(record).find((candidate) => candidate.id === askId);
    if (!ask) {
      throw new Error("that prompt was already answered");
    }
    return answerPaneAsk(project, runId, record.backend, ask, params.answer);
  }
  const dir = asksDir(runId);
  let request;
  try {
    request = JSON.parse(fs.readFileSync(path.join(dir, `${askId}.json`), "utf8"));
  } catch {
    throw new Error("that prompt was already answered");
  }
  const decision = askDecision(request, params.answer);
  if (decision.keys) {
    // The hook withdraws the request when the plan's result lands.
    return await steer(project, { kind: "keys", taskId: runId, instruction: decision.keys });
  }
  const file = path.join(dir, `${askId}.answer.json`);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, decision.output);
  fs.renameSync(tmp, file);
  scheduleStateSoon();
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Explicit current-owner preview registrations become private tailnet previews.
// ---------------------------------------------------------------------------

// The app's tailnet status (signed in, online, DNS name) is read again this
// often; sign-in and sign-out read it themselves. Previews read Tailscale only
// when their ports change, or once a minute (private-access/previews.ts).
const TAILNET_STATUS_MS = 60_000;
let tailnetReadAt = 0;

async function scanPorts() {
  portScans += 1;
  try {
    await readPorts();
  } finally {
    portScans -= 1;
    portsScannedAt = performance.now();
  }
}

async function readPorts() {
  const before = tailscale.snapshot();
  const pendingJoin = before.backendState === "Starting" || before.backendState === "NeedsMachineAuth";
  if (pendingJoin || Date.now() - tailnetReadAt >= TAILNET_STATUS_MS) {
    tailnetReadAt = Date.now();
    await tailscale.refresh();
  }
  await agentBrowser.publish(tailscale.snapshot(), { socket: TS_SOCKET }).catch((error) => log(`browser: ${error.message}`));
  const service = await privatePreviewService();
  // Concurrent discovery callers await the same fresh reconciliation, including
  // exact-current native custody checks around each asynchronous readiness probe.
  await service.reconcile([...projects.values()].filter(project => project.status !== "cloning" && !project.coordinator));
  const nextPorts = [...projects.values()].flatMap(project => service.snapshot(project.workspaceId));
  if (JSON.stringify(nextPorts.map((p) => [p.id, p.url])) !== JSON.stringify(ports.map((p) => [p.id, p.url]))) {
    ports = nextPorts;
    lastStateJson = "";
    scheduleStateSoon();
  } else {
    ports = nextPorts;
  }
}

// ---------------------------------------------------------------------------
// Credentials: can this machine act as the user, as the same accounts? A login
// file existing proves nothing (an expired Claude login still has one), so each
// tool makes one tiny real request, and reports which account it is.
// ---------------------------------------------------------------------------


// Claude accounts' models whose own weekly limit is spent while the account
// still has allowance ("Weekly · Fable" at 100%): "claude:<id>" -> [{ model,
// resetsAt }]. New work on such a model goes to an account that still has it
// (native config.rs usage_account_route). Read from each account's usage
// every few minutes while there is a second account to go to.
const modelLimits = new Map();
const MODEL_LIMITS_CHECK_MS = 3 * 60 * 1000;

async function refreshModelLimits() {
  const rows = credentials?.claude ?? [];
  if (rows.length < 2) return;
  let changed = false;
  await Promise.all(rows.filter((row) => row.ok || row.signedIn).map(async ({ id }) => {
    const quota = await readAccountQuota("claude", id, loginEnv("claude", id));
    if (quota.error) return;
    const key = `claude:${id}`;
    const next = quota.modelLimits ?? [];
    if (JSON.stringify(modelLimits.get(key) ?? []) === JSON.stringify(next)) return;
    modelLimits.set(key, next);
    changed = true;
    log(`account ${id}: spent model limits: ${next.map((limit) => limit.model).join(", ") || "none"}`);
  }));
  if (changed) await publishAccountAvailability();
}
setInterval(() => void refreshModelLimits().catch((error) => log(`model limits: ${error.code || error.name}`)), MODEL_LIMITS_CHECK_MS).unref();

// A stored Claude or Codex usage limit is trusted until its reset time, so a
// limit that lifts early (a usage reset, a refill) would keep refusing work on
// an account with room. Each limited account's own quota read (no model call)
// clears it: every few minutes for new chats native starts from the snapshot,
// before an app send on a limited account, and after a reset is used here.
const USAGE_LIFT_CHECK_MS = 3 * 60 * 1000;

async function liftUsageLimits(backend) {
  const limited = (credentials?.[backend] ?? []).filter((row) => activeUsageLimit(row));
  const lifted = (await Promise.all(limited.map(async (row) => {
    const quota = await readAccountQuota(backend, row.id, loginEnv(backend, row.id));
    const next = liftedAccount(row, quota);
    return next ? { row, next } : null;
  }))).filter((entry) => entry && credentials?.[backend]?.includes(entry.row));
  // A login, removal or credential check may have replaced a row meanwhile.
  if (!lifted.length) return;
  credentials[backend] = credentials[backend].map((row) => lifted.find((entry) => entry.row === row)?.next ?? row);
  for (const { row } of lifted) log(`account ${backend} ${row.id}: usage limit lifted before its reset`);
  await publishAccountAvailability();
}
setInterval(() => void Promise.all(["claude", "codex"].map(liftUsageLimits)).catch((error) => log(`usage limits: ${error.code || error.name}`)), USAGE_LIFT_CHECK_MS).unref();

async function publishAccountAvailability() {
  const rows = (backend) => (credentials?.[backend] ?? []).map(({ id, ok, signedIn, usageLimit }) => ({
    id, ok, signedIn, usageLimit, modelLimits: modelLimits.get(`${backend}:${id}`) ?? [],
  }));
  await writeJson(accountAvailabilityFile, { claude: rows("claude"), codex: rows("codex") }, { mode: 0o600 });
  lastStateJson = "";
  scheduleStateSoon();
}

function readAccountQuota(backend, id, env) {
  const key = `${backend}:${id}`;
  let pending = accountQuotaChecks.get(key);
  if (!pending) {
    const account = { backend, id, default: false, dir: accounts.accountDir(backend, id, baseChildEnv) };
    pending = import(fromDist("usage.js")).then(({ fetchAccountQuota }) => fetchAccountQuota(account, env, 2500))
      .finally(() => {
        if (accountQuotaChecks.get(key) === pending) accountQuotaChecks.delete(key);
      });
    accountQuotaChecks.set(key, pending);
  }
  return pending;
}

async function usageStatus(backend, id, env, limit, previous) {
  if (limit.resetsAt !== null) return limit;
  const confirmed = activeUsageLimit(previous);
  if (confirmed?.resetsAt != null) return confirmed;
  const quota = await readAccountQuota(backend, id, env);
  return activeUsageLimit(quota) ?? limit;
}

function antigravityListedModels(fallback = []) {
  const cached = (models?.value?.harnesses ?? []).find((harness) => harness.id === "antigravity")?.models.map((row) => row.value) ?? [];
  if (cached.length) return cached;
  if (fallback.length) return fallback;
  return (credentials?.antigravity?.[0]?.modelPools ?? []).flatMap((pool) => pool.models ?? []);
}

// Keep credentials.antigravity[0] in sync with fresh quota reports (from the
// sidebar's /usage poll or after an agent error) instead of waiting 30 minutes
// for the next credential probe.
function syncAntigravityQuota(quota) {
  const row = credentials?.antigravity?.[0];
  if (!row || (!row.ok && !row.signedIn) || !quota || quota.error) return;
  const listed = antigravityListedModels();
  const modelPools = antigravityModelPools(quota, listed);
  if (!modelPools) return;
  const allPoolsLimit = antigravityAllPoolsLimit(modelPools);
  const plan = quota.plan ?? row.plan ?? null;
  let next = { ...row, plan, modelPools };
  if (allPoolsLimit) {
    next = { ...next, ok: false, signedIn: true, usageLimit: allPoolsLimit, detail: quotaDetail(allPoolsLimit) };
  } else if (row.usageLimit) {
    // A pool has room again after a previous account-wide usage limit.
    const { usageLimit: _, ...rest } = next;
    next = { ...rest, ok: true, detail: null };
  }
  if (JSON.stringify(next) === JSON.stringify(row)) return;
  credentials = { ...credentials, antigravity: [next] };
  lastStateJson = "";
  scheduleStateSoon();
}

async function refreshRoutingQuota(record) {
  if (record?.backend === "antigravity") {
    if (record.attention !== "error") return;
    const row = credentials?.antigravity?.[0];
    if (!row || (!row.ok && !row.signedIn)) return;
    const key = `antigravity:${accounts.MAIN_ACCOUNT}`;
    const last = lastQuotaChecks.get(key);
    if (last?.account === row) {
      if (routingQuotaCheckFresh(last.at, record)) return await last.pending;
      if (last.inFlight) {
        await last.pending;
        return await refreshRoutingQuota(record);
      }
    }
    const entry = { at: Date.now(), account: row, inFlight: true, pending: null };
    entry.pending = (async () => {
      const { fetchAntigravityQuota } = await import(fromDist("usage.js"));
      const quota = await fetchAntigravityQuota(baseChildEnv, { force: true, timeoutMs: 5000 });
      if (quota && !quota.error) syncAntigravityQuota(quota);
    })().catch((error) => log(`account usage check failed for antigravity: ${error.code || error.name}`))
      .finally(() => { entry.inFlight = false; });
    lastQuotaChecks.set(key, entry);
    await entry.pending;
    return;
  }
  if (!accounts.isAccountBackend(record?.backend)) return;
  const backend = record.backend;
  const own = credentials?.[backend]?.find((entry) => entry.id === (record.account ?? accounts.MAIN_ACCOUNT));
  // Native routing refuses or moves this send by the stored limits: correct any
  // that lifted early first, on every account it could move to.
  if (activeUsageLimit(own)) await liftUsageLimits(backend);
  // Claude's StopFailure already indicates a failure. Codex does not save
  // terminal provider errors in its rollout, so check its allowance on the
  // next send when alternatives exist.
  if (record.attention !== "error" && (backend !== "codex" || (credentials?.codex?.length ?? 0) < 2)) return;
  const id = record.account ?? accounts.MAIN_ACCOUNT;
  const row = credentials?.[backend]?.find((entry) => entry.id === id);
  if (!row || (!row.ok && !row.signedIn) || activeUsageLimit(row)) return;
  // A single lookup serves all affected chats and concurrent sends. An
  // outage or a generic rate limit never becomes an account quota decision.
  const key = `${backend}:${id}`;
  const last = lastQuotaChecks.get(key);
  if (last?.account === row) {
    if (routingQuotaCheckFresh(last.at, record)) return await last.pending;
    if (last.inFlight) {
      await last.pending;
      return await refreshRoutingQuota(record);
    }
  }
  const entry = { at: Date.now(), account: row, inFlight: true, pending: null };
  entry.pending = (async () => {
    const env = loginEnv(backend, id);
    const quota = await readAccountQuota(backend, id, env);
    const usageLimit = !quota.error && activeUsageLimit(quota);
    // A login or removal may have changed the slot during the lookup.
    if (!usageLimit || !credentials?.[backend]?.includes(row)) return;
    credentials[backend] = credentials[backend].map((account) => account === row
      ? { ...account, ok: false, signedIn: true, usageLimit, detail: quotaDetail(usageLimit) }
      : account);
    await publishAccountAvailability();
  })().catch((error) => log(`account usage check failed for ${backend} ${id}: ${error.code || error.name}`))
    .finally(() => { entry.inFlight = false; });
  lastQuotaChecks.set(key, entry);
  await entry.pending;
}

async function checkCredentials() {
  if (credentialsRunning) {
    // A login just finished mid-check: look again once this one is done, or
    // the app keeps showing the old answer for half an hour.
    credentialsAgain = true;
    return;
  }
  credentialsRunning = true;
  credentialsAgain = false;
  // This check replaces a pending retry, so there is never more than one.
  clearTimeout(missingCliRetry);
  const revision = credentialsRevision;
  try {
    const env = { ...baseChildEnv };
    const all = await accounts.listAccounts(env);
    // Each agent harness is a list of accounts, main first: Claude Code and
    // Codex can hold several (src/accounts.ts), OpenCode and Antigravity one.
    const each = (backend, check) => Promise.all(all[backend].map(async ({ id }) => {
      const previous = credentials?.[backend]?.find((row) => row.id === id);
      const accountEnv = accounts.accountEnv(backend, id, env);
      return { id, previous, result: await check(accountEnv, id, previous) };
    }));
    const only = async (check) => [{ id: accounts.MAIN_ACCOUNT, default: true, ...(await check(env)) }];
    const [github, checkedClaude, checkedCodex, opencode, antigravity, aws] = await Promise.all([checkGithub(env), each("claude", checkClaude), each("codex", checkCodex), only(checkOpencode), only(checkAntigravity), checkAws(env)]);
    // A probe can finish before another provider, while the live quota state
    // or the chosen default changes. Publish against the current registry.
    const configured = await accounts.listAccounts(env);
    if (revision !== credentialsRevision) {
      credentialsAgain = true;
      return;
    }
    const claude = applyAccountChecks(configured.claude, credentials?.claude ?? [], checkedClaude);
    const codex = applyAccountChecks(configured.codex, credentials?.codex ?? [], checkedCodex);
    credentials = { github, claude, codex, opencode, antigravity, aws, checkedAt: new Date().toISOString() };
    // A CLI missing at boot is usually mid-update (entrypoint.sh), not absent:
    // look again each minute instead of reporting a broken login for 30. After
    // ten minutes it is not installed, and the 30-minute check is enough: every
    // check makes real model requests on each account.
    const cliMissing = [github, ...claude, ...codex, ...opencode, ...antigravity, aws].some((check) => /ENOENT/.test(check.detail || ""));
    missingCliSince = cliMissing ? missingCliSince ?? Date.now() : null;
    if (cliMissing && Date.now() - missingCliSince < MISSING_CLI_WINDOW_MS) {
      missingCliRetry = setTimeout(() => void checkCredentials(), MISSING_CLI_RETRY_MS).unref();
    }
    await publishAccountAvailability();
    void refreshModelLimits().catch((error) => log(`model limits: ${error.code || error.name}`));
    const who = (list) => list.map((check) => (check.ok ? check.account || "yes" : "no")).join(",");
    log(`credentials: github=${github.ok ? github.account : "no"} claude=${who(claude)} codex=${who(codex)} opencode=${who(opencode)} antigravity=${who(antigravity)}`);
    // A harness signed in while nothing has chosen what new agents start on
    // decides it, as its sign-in would have (OpenCode's free models are no sign-in).
    const signedIn = [["claude", claude], ["codex", codex], ["antigravity", antigravity]].find(([, list]) => list.some((check) => check.ok))?.[0];
    if (signedIn) void adoptFirstBackend(signedIn).catch((error) => log(`default agent: ${error.message}`));
  } catch (error) {
    log(`credential check: ${error.message}`);
  } finally {
    credentialsRunning = false;
    if (credentialsAgain) {
      void checkCredentials();
    }
  }
}

// A sign-in from the phone just finished: say so at once (from the CLI's own
// status, which needs no model call), then run the full check, which proves
// the login works with one real request.
async function credentialsAfterLogin(provider, account) {
  const env = loginEnv(provider, account);
  const quick = provider === "claude"
    ? await claudeStatus(env)
    : provider === "opencode"
      ? opencodeStatus(env)
      : provider === "antigravity"
        ? await antigravityStatus(env)
        : await codexStatus(env);
  credentialsRevision += 1;
  if (quick.loggedIn) {
    const list = credentials?.[provider] ?? [];
    const entry = { id: account, default: list.find((row) => row.id === account)?.default ?? false, ok: true, account: quick.account, plan: quick.plan, loginExpiresAt: quick.loginExpiresAt, detail: null, checking: true };
    credentials = {
      ...(credentials ?? {}),
      [provider]: list.some((row) => row.id === account) ? list.map((row) => (row.id === account ? entry : row)) : [...list, entry],
      checkedAt: new Date().toISOString(),
    };
    lastQuotaChecks.delete(`${provider}:${account}`);
    accountQuotaChecks.delete(`${provider}:${account}`);
    await publishAccountAvailability();
  }
  await checkCredentials();
}

// The env a sign-in or a check of one account runs with: Claude Code's and
// Codex's accounts each have their own config dir, the others only main.
function loginEnv(provider, account) {
  if (accounts.isAccountBackend(provider)) {
    return accounts.accountEnv(provider, account, baseChildEnv);
  }
  if (account !== accounts.MAIN_ACCOUNT) {
    throw new Error(`${harnessLabel(provider)} has one account per machine`);
  }
  return { ...baseChildEnv };
}

// Settings' account menu: make an account the one new agents start on, sign
// one out, or remove an added one (signed out first: on macOS the CLI's
// keychain item outlives its dir). Account changes publish their known result
// immediately; re-running every provider's live model probe here made a local
// settings action wait on unrelated network calls.
async function changeAccount(provider, account, action) {
  const multipleAccounts = accounts.isAccountBackend(provider);
  if (!multipleAccounts && !(provider === "antigravity" && account === accounts.MAIN_ACCOUNT && action === "signOut")) {
    throw new Error(`${harnessLabel(provider)} has one account per machine`);
  }
  credentials ??= {};
  if (action === "default") {
    await accounts.setDefaultAccount(provider, account, baseChildEnv);
    credentialsRevision += 1;
    const configured = await accounts.listAccounts(baseChildEnv);
    credentials[provider] = configured[provider].map(({ id, default: isDefault }) => ({
      ...(credentials?.[provider]?.find((row) => row.id === id) ?? { id }),
      id,
      default: isDefault,
    }));
  } else if (action === "signOut" || action === "remove") {
    if (!multipleAccounts && action === "remove") {
      throw new Error(`${harnessLabel(provider)} has one account per machine and cannot be removed.`);
    }
    if (action === "remove" && account === accounts.MAIN_ACCOUNT) {
      throw new Error(`The main ${harnessLabel(provider)} account can be signed out, not removed.`);
    }
    await signOut(provider, loginEnv(provider, account));
    lastQuotaChecks.delete(`${provider}:${account}`);
    accountQuotaChecks.delete(`${provider}:${account}`);
    if (action === "remove") {
      await accounts.removeAccount(provider, account, baseChildEnv);
    }
    credentialsRevision += 1;
    if (multipleAccounts) {
      const configured = await accounts.listAccounts(baseChildEnv);
      const previous = credentials?.[provider] ?? [];
      credentials[provider] = configured[provider].map(({ id, default: isDefault }) => {
        if (id === account && action === "signOut") {
          const old = previous.find((row) => row.id === id);
          return { id, default: isDefault, account: old?.account ?? null, plan: old?.plan ?? null, ok: false, signedIn: false, detail: "not signed in" };
        }
        return { ...(previous.find((row) => row.id === id) ?? { id }), id, default: isDefault };
      });
    } else {
      const old = credentials?.[provider]?.find((row) => row.id === account);
      credentials[provider] = [{ id: account, default: true, account: old?.account ?? null, plan: old?.plan ?? null, ok: false, signedIn: false, detail: "not signed in" }];
    }
  } else {
    throw new Error(`unknown account action ${action}`);
  }
  await publishAccountAvailability();
  return { ok: true, credentials };
}

const SIGN_OUT = {
  claude: ["claude", ["auth", "logout"]],
  codex: ["codex", ["logout"]],
};
async function signOut(provider, env) {
  if (provider === "antigravity") {
    await signOutAntigravity(env);
    const status = await antigravityStatus(env, 10_000);
    if (status.loggedIn === null) throw new Error(`Could not verify Antigravity sign-out: ${status.detail}`);
    if (status.loggedIn !== false) {
      throw new Error("Antigravity still has an active login after /logout.");
    }
    return;
  }
  const command = SIGN_OUT[provider];
  if (!command) throw new Error(`${harnessLabel(provider)} does not support signing out from Rudder yet`);
  const result = await capture(command[0], command[1], { env, cwd: HOME, timeoutMs: 30_000 });
  if (result.code !== 0) {
    throw new Error(`${command[0]} ${command[1].join(" ")} failed: ${firstLine(result.stderr || result.stdout) || `exit ${result.code}`}`);
  }
}

// agy 1.5 accepts /logout only from its prompt. Print mode rejects it and
// --prompt-interactive sends it as a model request instead of a slash command.
async function signOutAntigravity(env) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-agy-logout-"));
  let term;
  let timeout;
  try {
    term = pty.spawn("agy", [], { name: "xterm-256color", cols: 160, rows: 35, cwd, env: { ...env, TERM: "xterm-256color" } });
    await new Promise((resolve, reject) => {
      let output = "";
      let step = "prompt";
      timeout = setTimeout(() => reject(new Error("Timed out waiting for Antigravity to sign out.")), 30_000);
      term.onExit(({ exitCode }) => {
        if (exitCode === 0) resolve();
        else reject(new Error(`Antigravity exited with code ${exitCode} during sign-out.`));
      });
      term.onData((chunk) => {
        output = (output + stripAnsi(chunk)).slice(-8192);
        if (/Select login method/.test(output)) {
          resolve();
        } else if (/Choose your color scheme|Terms of Service & Data Use/.test(output)) {
          reject(new Error("Finish Antigravity’s first-run setup in the machine terminal, then sign out."));
        } else if (step === "prompt" && />\s*Yes, I trust this folder/.test(output) && /No, exit/.test(output)) {
          output = "";
          term.write("\r"); // Only this fresh, empty directory is being trusted.
        } else if (step === "prompt" && output.includes("? for shortcuts")) {
          step = "command";
          output = "";
          term.write("/logout");
        } else if (step === "command" && /\/logout\s+Log out\b/i.test(output)) {
          step = "submitted";
          term.write("\r");
        }
      });
    });
  } finally {
    clearTimeout(timeout);
    term?.kill();
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

async function claudeStatus(env) {
  const status = await capture("claude", ["auth", "status", "--json"], { env, timeoutMs: 20_000 });
  let parsed;
  try {
    parsed = JSON.parse(status.stdout);
  } catch {
    return { loggedIn: null, account: null, plan: null, detail: status.code === -1 ? firstLine(status.stderr) : "Claude returned an invalid sign-in status" };
  }
  if (typeof parsed?.loggedIn !== "boolean") {
    return { loggedIn: null, account: null, plan: null, detail: "Claude returned an invalid sign-in status" };
  }
  const loginExpiresAt = typeof parsed.loginExpiresAt === "string" ? parsed.loginExpiresAt : null;
  return { loggedIn: parsed.loggedIn, account: parsed.email || null, plan: claudePlan(parsed), loginExpiresAt, detail: parsed.loggedIn ? null : "not logged in" };
}

async function codexStatus(env) {
  const status = await capture("codex", ["login", "status"], { env, timeoutMs: 20_000 });
  const { account, plan } = codexAccount(env);
  if (status.code === 0) return { loggedIn: true, account, plan, detail: null };
  const text = `${status.stdout}
${status.stderr}`;
  if (/not logged in|not signed in/i.test(text)) {
    return { loggedIn: false, account, plan, detail: "not logged in" };
  }
  return { loggedIn: null, account, plan, detail: status.code === -1 ? firstLine(status.stderr) : "Codex could not verify its sign-in" };
}

// OpenCode runs on the providers it holds credentials for (its auth.json,
// which `opencode providers login` writes; only the provider names are read
// here) and on OpenCode Zen's free models with none. The phone signs its
// OpenAI provider in with ChatGPT (logins.mjs).
const OPENCODE_PROVIDER_NAMES = { openai: "ChatGPT", anthropic: "Anthropic", openrouter: "OpenRouter", "github-copilot": "GitHub Copilot", opencode: "OpenCode Zen", google: "Google" };

function opencodeStatus(env) {
  const file = path.join(env.XDG_DATA_HOME || path.join(HOME, ".local", "share"), "opencode", "auth.json");
  let providers = [];
  try {
    providers = Object.keys(JSON.parse(fs.readFileSync(file, "utf8")) ?? {});
  } catch (error) {
    if (error?.code !== "ENOENT") {
      throw error;
    }
  }
  const names = providers.map((id) => OPENCODE_PROVIDER_NAMES[id] ?? id);
  return { loggedIn: providers.includes("openai"), account: names.length ? names.join(", ") : "Free models only", plan: null };
}

// One real request on OpenCode's default model proves it works, signed in
// or on the free models.
async function checkOpencode(env) {
  const { account } = opencodeStatus(env);
  const probe = await capture("opencode", opencodeProbeArgs(), { env, cwd: os.tmpdir(), timeoutMs: 120_000 });
  const events = probe.stdout.split("\n").flatMap((line) => {
    try {
      return [JSON.parse(line)];
    } catch {
      return [];
    }
  });
  if (probe.code === 0 && events.some((event) => event.type === "text" && /\bOK\b/.test(event.part?.text ?? ""))) {
    return { ok: true, account, plan: null, detail: null };
  }
  const error = events.find((event) => event.type === "error")?.error;
  const text = String(error?.data?.message ?? error?.name ?? "") || `${probe.stdout}\n${probe.stderr}`;
  let defaultModel = "";
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(env.XDG_CONFIG_HOME?.trim() || path.join(HOME, ".config"), "opencode", "opencode.json"), "utf8"));
    if (typeof cfg?.model === "string" && cfg.model.trim()) defaultModel = `${cfg.model.trim()}: `;
  } catch {}
  const expired = /refresh token|401|unauthorized|log ?in again|expired/i.test(text);
  const detail = expired
    ? `${defaultModel}login expired`
    : `${defaultModel}${firstLine(text) || `exit ${probe.code}`}`;
  return { ok: false, signedIn: !expired, account, plan: null, detail };
}

// agy explicitly asks for sign-in when its model list needs a Google account.
// The same run logs who it is signed in as (agy 1.5's applyAuthResult line),
// so its own log names the Google account. agy shows its plan tier only on
// the interactive banner, so the plan stays unknown.
async function antigravityStatus(env, timeoutMs = 20_000) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-agy-status-"));
  try {
    const logFile = path.join(dir, "cli.log");
    const result = await capture("agy", ["--log-file", logFile, "models"], { env, timeoutMs });
    const text = `${result.stdout}\n${result.stderr}`;
    const signedOut = /please sign in to view available models/i.test(text);
    const loggedIn = signedOut ? false : result.code === 0 ? true : null;
    const detail = signedOut ? "not logged in" : loggedIn ? null : firstLine(text) || `exit ${result.code}`;
    const account = loggedIn ? /applyAuthResult: email=([^,\s]+)/.exec(fs.readFileSync(logFile, "utf8"))?.[1] ?? null : null;
    const listed = loggedIn
      ? result.stdout.split("\n").map((line) => line.split("\t")[0].trim()).filter((id) => /^[a-z0-9][a-z0-9._-]*$/i.test(id))
      : [];
    return { loggedIn, account, plan: null, detail, models: listed };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
// "max", "pro", ... for a subscription; "API" for a Console login.
function claudePlan(status) {
  if (typeof status.subscriptionType === "string" && status.subscriptionType) {
    return status.subscriptionType;
  }
  return status.authMethod && status.authMethod !== "claude.ai" ? "API" : null;
}

// Which AWS principal the vault's ~/.aws resolves to (default profile).
async function checkAws(env) {
  if (!fs.existsSync(path.join(HOME, ".aws", "credentials")) && !fs.existsSync(path.join(HOME, ".aws", "config"))) {
    return { ok: false, account: null, detail: "no ~/.aws in the vault" };
  }
  const result = await capture("aws", ["sts", "get-caller-identity", "--query", "Arn", "--output", "text"], { env, timeoutMs: 30_000 });
  return result.code === 0 && result.stdout.trim().startsWith("arn:")
    ? { ok: true, account: result.stdout.trim(), detail: null }
    : { ok: false, account: null, detail: firstLine(result.stderr || result.stdout) || `exit ${result.code}` };
}

async function checkGithub(env) {
  if (!env.GH_TOKEN && !env.GITHUB_TOKEN) {
    return { ok: false, account: null, detail: "no GitHub token in the vault" };
  }
  const result = await capture("gh", ["api", "user", "--jq", ".login"], { env, timeoutMs: 20_000 });
  return result.code === 0 && result.stdout.trim()
    ? { ok: true, account: result.stdout.trim(), detail: null }
    : { ok: false, account: null, detail: firstLine(result.stderr || result.stdout) || "GitHub rejected the token" };
}

function unknownSignIn(previous, detail) {
  return {
    account: previous?.account ?? null,
    plan: previous?.plan ?? null,
    loginExpiresAt: previous?.loginExpiresAt ?? null,
    ok: false,
    signedIn: !!(previous?.ok || previous?.signedIn),
    detail,
  };
}

async function checkClaude(env, id, previous) {
  const { loggedIn, account, plan, loginExpiresAt, detail } = await claudeStatus(env);
  const identity = { account, plan, loginExpiresAt };
  if (loggedIn === null) return unknownSignIn(previous, detail);
  if (!loggedIn) return { ...identity, ok: false, signedIn: false, detail };

  const known = activeUsageLimit(previous);
  if (known?.resetsAt != null && account === previous.account) {
    return { ...identity, ok: false, signedIn: true, usageLimit: known, detail: quotaDetail(known) };
  }
  // Stream JSON carries the subscription cap and exact reset separately from
  // the turn result, warnings and generic API rate limits.
  const probe = await capture("claude", claudeProbeArgs(), { env, cwd: os.tmpdir(), timeoutMs: 90_000 });
  const events = jsonEvents(probe.stdout);
  const result = events.findLast((event) => event?.type === "result");
  if (probe.code === 0 && result?.subtype === "success" && result.is_error === false) {
    return { ...identity, ok: true, detail: null };
  }
  const reported = Array.isArray(result?.errors) ? result.errors : [result?.result];
  const usage = claudeUsageLimit(events) ?? reported.map(claudeUsageLimitText).find(Boolean);
  if (usage) {
    const usageLimit = await usageStatus("claude", id, env, usage, previous);
    return { ...identity, ok: false, signedIn: true, usageLimit, detail: quotaDetail(usageLimit) };
  }
  const errors = reported.filter(Boolean).join("\n") || probe.stderr.split("\n").filter((line) => !/^Warning: this sign-in ends /i.test(line)).join("\n");
  const expired = /login expired|sign-in.*time limit|please run \/login|invalid.*(token|api key)|not logged in|authentication error|authentication_error/i.test(errors);
  return { ...identity, ok: false, signedIn: !expired, detail: expired ? "login expired" : probe.code === -1 ? firstLine(probe.stderr) : "Claude could not complete the sign-in check" };
}

async function checkCodex(env, id, previous) {
  const status = await codexStatus(env);
  const identity = { account: status.account, plan: status.plan };
  if (status.loggedIn === null) return unknownSignIn(previous, status.detail);
  if (!status.loggedIn) return { ...identity, ok: false, signedIn: false, detail: status.detail };

  const known = activeUsageLimit(previous);
  if (known?.resetsAt != null && identity.account === previous.account) {
    return { ...identity, ok: false, signedIn: true, usageLimit: known, detail: quotaDetail(known) };
  }
  const probe = await capture("codex", codexProbeArgs(), { env, cwd: os.tmpdir(), timeoutMs: 120_000 });
  const events = jsonEvents(probe.stdout);
  if (probe.code === 0 && events.some((event) => event?.type === "turn.completed")) {
    return { ...identity, ok: true, detail: null };
  }
  const usage = codexUsageLimit(events);
  if (usage) {
    const usageLimit = await usageStatus("codex", id, env, usage, previous);
    return { ...identity, ok: false, signedIn: true, usageLimit, detail: quotaDetail(usageLimit) };
  }
  const error = events.findLast((event) => event?.type === "turn.failed")?.error?.message;
  const expired = /refresh token.*(?:revoked|expired|already used)|(?:status|http) (?:code )?401|401 unauthorized|log ?in again|not logged in|authentication failed/i.test(error || probe.stderr);
  return { ...identity, ok: false, signedIn: !expired, detail: expired ? "login expired" : probe.code === -1 ? firstLine(probe.stderr) : "Codex could not complete the sign-in check" };
}

// Signed in (antigravityStatus), then one real request proves it works.
async function checkAntigravity(env) {
  const previous = credentials?.antigravity?.[0];
  const status = await antigravityStatus(env);
  if (status.loggedIn === null) {
    return unknownSignIn(previous, status.detail);
  }
  if (!status.loggedIn) {
    return { ok: false, signedIn: false, account: null, plan: null, detail: status.detail };
  }
  // Each model pool has its own allowance: one spent pool stops its models
  // only (the app's picker refuses those), not the account.
  const quota = await import(fromDist("usage.js")).then(({ fetchAntigravityQuota }) => fetchAntigravityQuota(env, { force: true, timeoutMs: 10_000 }));
  const identity = { account: status.account, plan: quota?.plan ?? previous?.plan ?? null };
  // Each pool carries the ids of the models that draw on it, for the picker.
  // Fall back to status.models (from `agy models` above) when the global model
  // cache has not loaded yet (at boot or right after sign-in).
  const listed = antigravityListedModels(status.models);
  const modelPools = antigravityModelPools(quota, listed);
  const pools = modelPools ? { modelPools } : {};
  const allPoolsLimit = antigravityAllPoolsLimit(modelPools);
  if (allPoolsLimit) {
    return { ...identity, ...pools, ok: false, signedIn: true, usageLimit: allPoolsLimit, detail: quotaDetail(allPoolsLimit) };
  }
  const roomLeft = modelPools?.some((pool) => !pool.spent) === true;
  if (status.loggedIn === true && modelPools && roomLeft) {
    return { ...identity, ...pools, ok: true, detail: null };
  }
  // A spent quota stays spent until the reset agy gave: no probe before it.
  const known = activeUsageLimit(previous);
  if (known?.resetsAt != null && status.account === previous.account && !roomLeft) {
    return { ...identity, ...pools, ok: false, signedIn: true, usageLimit: known, detail: quotaDetail(known) };
  }
  // Probe a model from a pool that still has room so a spent Gemini pool does
  // not fail the probe when another pool (Claude/GPT) can still run.
  const probeModel = modelPools?.find((pool) => pool.name === "Gemini" && !pool.spent)?.models[0]
    ?? modelPools?.find((pool) => !pool.spent)?.models[0]
    ?? null;
  const probeArgs = probeModel ? ["--model", probeModel, ...antigravityProbeArgs()] : antigravityProbeArgs();
  const probe = await capture("agy", probeArgs, { env, cwd: os.tmpdir(), timeoutMs: 120_000 });
  if (probe.code === 0 && /\bOK\b/.test(probe.stdout)) {
    return { ...identity, ...pools, ok: true, detail: null };
  }
  const text = `${probe.stdout}\n${probe.stderr}`;
  const error = antigravityError(text);
  const usageLimit = antigravityUsageLimit(error);
  if (usageLimit) {
    // The probe ran on a spent pool; another pool still has room.
    if (roomLeft) {
      return { ...identity, ...pools, ok: true, detail: null };
    }
    return { ...identity, ...pools, ok: false, signedIn: true, usageLimit, detail: quotaDetail(usageLimit) };
  }
  const expired = /please sign in|unauthenticated|\b401\b|(?:token|login|session)(?: has)? expired/i.test(text);
  const detail = expired ? "login expired" : error?.message || firstLine(text) || `exit ${probe.code}`;
  return { ...identity, ...pools, ok: false, signedIn: !expired, detail };
}

// The email and ChatGPT plan ("plus", "pro") from Codex's id token; an API
// key login has neither. `env` names the account's dir (CODEX_HOME).
function codexAccount(env) {
  try {
    const auth = JSON.parse(fs.readFileSync(path.join(env.CODEX_HOME?.trim() || path.join(HOME, ".codex"), "auth.json"), "utf8"));
    const payload = String(auth?.tokens?.id_token || "").split(".")[1];
    if (!payload) {
      return { account: null, plan: auth?.OPENAI_API_KEY ? "API" : null };
    }
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return { account: claims.email || null, plan: claims["https://api.openai.com/auth"]?.chatgpt_plan_type || null };
  } catch {
    return { account: null, plan: null };
  }
}

function capture(command, args, { env, cwd, timeoutMs }) {
  return captureAll(command, args, { env, cwd, timeoutMs });
}

// ---------------------------------------------------------------------------
// Toolchains: Rust is not in the worker image (it would double its size), so
// the home machine installs it once onto the persistent volume, in the
// background, and every later boot finds it there.
// ---------------------------------------------------------------------------

async function ensureRustToolchain() {
  if (process.env.RUDDER_HOME_TOOLCHAINS === "0") {
    return;
  }
  if (fs.existsSync(path.join(HOME, ".cargo", "bin", "cargo"))) {
    return;
  }
  log("installing the Rust toolchain onto the volume (first boot)");
  const result = await capture("sh", ["-c", "curl -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal --no-modify-path"], {
    env: { ...process.env, HOME },
    cwd: HOME,
    timeoutMs: 15 * 60 * 1000,
  });
  log(result.code === 0 ? "Rust toolchain installed" : `Rust toolchain install failed: ${firstLine(result.stderr || result.stdout)}`);
}

// Go, the same way: a release tarball onto the volume, linked into TOOLS_BIN.
// ~/go (modules, `go install` binaries) is persisted by persistHomeDirs.
async function ensureGoToolchain() {
  if (process.env.RUDDER_HOME_TOOLCHAINS === "0") {
    return;
  }
  if (fs.existsSync(path.join(TOOLS_BIN, "go"))) {
    return;
  }
  log("installing Go onto the volume (first boot)");
  fs.mkdirSync(TOOLS_BIN, { recursive: true });
  const arch = process.arch === "arm64" ? "arm64" : "amd64";
  const result = await capture("sh", ["-c", `set -e
    version=$(curl -fsSL "https://go.dev/VERSION?m=text" | head -1)
    case "$version" in go1.*) ;; *) echo "unexpected Go version: $version" >&2; exit 1 ;; esac
    dir=$(mktemp -d)
    curl -fsSL "https://go.dev/dl/$version.linux-${arch}.tar.gz" -o "$dir/go.tgz"
    rm -rf "${TOOLS_DIR}/go"
    tar -xzf "$dir/go.tgz" -C "${TOOLS_DIR}"
    rm -rf "$dir"
    ln -sf "${TOOLS_DIR}/go/bin/go" "${TOOLS_BIN}/go"
    ln -sf "${TOOLS_DIR}/go/bin/gofmt" "${TOOLS_BIN}/gofmt"`], {
    env: { ...process.env, HOME },
    cwd: TOOLS_DIR,
    timeoutMs: 10 * 60 * 1000,
  });
  log(result.code === 0 ? "Go installed" : `Go install failed: ${firstLine(result.stderr || result.stdout)}`);
}

// AWS CLI v2 and the Session Manager plugin (SSH over SSM), so agents reach the
// same AWS the laptop does with the credentials from the vault (~/.aws).
async function ensureAwsTooling() {
  if (process.env.RUDDER_HOME_TOOLCHAINS === "0") {
    return;
  }
  fs.mkdirSync(TOOLS_BIN, { recursive: true });
  const env = { ...process.env, HOME, PATH: `${TOOLS_BIN}:${process.env.PATH || ""}` };
  if (!fs.existsSync(path.join(TOOLS_BIN, "aws"))) {
    log("installing the AWS CLI onto the volume");
    // No unzip in the image: python extracts, keeping the executable bits the
    // installer needs.
    const result = await capture("sh", ["-c", `set -e
      dir=$(mktemp -d); cd "$dir"
      curl -fsSL https://awscli.amazonaws.com/awscli-exe-linux-x86_64.zip -o aws.zip
      python3 -c 'import zipfile,os,sys
z=zipfile.ZipFile("aws.zip")
for i in z.infolist():
    p=z.extract(i)
    m=(i.external_attr>>16)&0o777
    if m: os.chmod(p,m)'
      ./aws/install -i "${TOOLS_DIR}/aws-cli" -b "${TOOLS_BIN}" --update
      cd /; rm -rf "$dir"`], { env, cwd: TOOLS_DIR, timeoutMs: 10 * 60 * 1000 });
    log(result.code === 0 ? "AWS CLI installed" : `AWS CLI install failed: ${firstLine(result.stderr || result.stdout)}`);
  }
  if (!fs.existsSync(path.join(TOOLS_BIN, "session-manager-plugin"))) {
    const result = await capture("sh", ["-c", `set -e
      dir=$(mktemp -d); cd "$dir"
      curl -fsSL https://s3.amazonaws.com/session-manager-downloads/plugin/latest/ubuntu_64bit/session-manager-plugin.deb -o ssm.deb
      dpkg-deb -x ssm.deb "${TOOLS_DIR}/ssm"
      ln -sf "${TOOLS_DIR}/ssm/usr/local/sessionmanagerplugin/bin/session-manager-plugin" "${TOOLS_BIN}/session-manager-plugin"
      cd /; rm -rf "$dir"`], { env, cwd: TOOLS_DIR, timeoutMs: 5 * 60 * 1000 });
    log(result.code === 0 ? "Session Manager plugin installed" : `Session Manager plugin install failed: ${firstLine(result.stderr || result.stdout)}`);
  }
  // Deploy CLIs agents reach for (logins: see persistHomeDirs and the vault).
  if (!fs.existsSync(path.join(TOOLS_BIN, "vercel")) || !fs.existsSync(path.join(TOOLS_BIN, "netlify"))) {
    const result = await capture("npm", ["install", "-g", "--prefix", TOOLS_DIR, "vercel", "netlify-cli"], { env, cwd: TOOLS_DIR, timeoutMs: 10 * 60 * 1000 });
    log(result.code === 0 ? "Vercel and Netlify CLIs installed" : `Vercel/Netlify CLI install failed: ${firstLine(result.stderr || result.stdout)}`);
  }
}

// ---------------------------------------------------------------------------
// Tailscale.
// ---------------------------------------------------------------------------

function writePreviewPorts(owned) {
  const file = path.join(PERSIST_HOME, ".tailscale", "rudder-previews.json");
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(owned), { mode: 0o600 });
  fs.renameSync(temporary, file);
}

function readPreviewPorts() {
  try { return JSON.parse(fs.readFileSync(path.join(PERSIST_HOME, ".tailscale", "rudder-previews.json"), "utf8")); }
  catch { return []; }
}

// ---------------------------------------------------------------------------
// Boot helpers.
// ---------------------------------------------------------------------------

// $HOME is on the machine's ephemeral root disk. Conversations (~/.claude,
// ~/.codex, ~/.gemini) and Rudder's own state (~/.rudder) must survive a stop/start, or
// every agent would come back with no memory and nothing to resume.
function persistHomeDirs() {
  fs.mkdirSync(PERSIST_HOME, { recursive: true });
  // .agents: the one instructions file every agent reads, and shared skills.
  // .cargo/.rustup: the Rust toolchain (installed on first boot, see
  // ensureRustToolchain) lives on the volume too, so it survives restarts.
  // com.vercel.cli: the cloud's own `vercel login` (its refresh token rotates,
  // so it cannot be a copy of the laptop's).
  // .cache, .npm and the pnpm store: package and browser caches (Rudder's tool
  // cache, npx, Playwright) filled the 8G root disk, after which writes there
  // failed. The volume has room, and the caches stay warm across restarts.
  for (const name of [".claude", ".codex", ".gemini", ".agents", ".rudder", ".config", ".local/share/opencode", ".local/share/com.vercel.cli", ".cargo", ".rustup", "go", ".cache", ".npm", ".local/share/pnpm/store"]) {
    const live = path.join(HOME, name);
    const stored = path.join(PERSIST_HOME, name);
    fs.mkdirSync(stored, { recursive: true });
    let stat = null;
    try {
      stat = fs.lstatSync(live);
    } catch {
      stat = null;
    }
    if (stat?.isSymbolicLink()) {
      continue;
    }
    if (stat?.isDirectory()) {
      // Whatever the image put there (installers, defaults) joins the stored
      // copy without overwriting what a previous boot saved.
      fs.cpSync(live, stored, { recursive: true, force: false, errorOnExist: false });
      fs.rmSync(live, { recursive: true, force: true });
    }
    fs.mkdirSync(path.dirname(live), { recursive: true });
    fs.symlinkSync(stored, live);
  }
}

function linkCodeDir() {
  const link = path.join(HOME, "code");
  try {
    if (fs.lstatSync(link).isSymbolicLink()) {
      return;
    }
    fs.rmSync(link, { recursive: true, force: true });
  } catch {
    // absent
  }
  fs.symlinkSync(CODE_DIR, link);
}

async function fetchVaultSecrets() {
  const url = `${cloudUrl}/api/rudder/workspace/${encodeURIComponent(homeId)}/secrets`;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      const res = await fetch(url, { headers: { authorization: `Bearer ${workerToken}` } });
      if (res.ok) {
        const data = await res.json();
        const env = data && typeof data.env === "object" && data.env && !Array.isArray(data.env) ? data.env : {};
        const files = Array.isArray(data?.files) ? data.files : [];
        log(`vault: ${Object.keys(env).length} env and ${files.length} file secret(s)`);
        return { env, files };
      }
      log(`vault: HTTP ${res.status}`);
      if (res.status === 401 || res.status === 403 || res.status === 404) {
        break;
      }
    } catch (error) {
      log(`vault: ${error?.message || error}`);
    }
    await sleep(1000 * (attempt + 1));
  }
  log("vault: continuing without secrets");
  return null;
}

// Every agent reads ~/.agents/AGENTS.md (src/agent-instructions.ts): at each
// start, and after vault files, whose text at an agent's own path joins it.
function pointAgentsAtInstructions() {
  try {
    const changed = consolidateAgentInstructions(HOME);
    if (changed.length) log(`instructions: ${changed.join(", ")} now lead to ~/.agents/AGENTS.md`);
  } catch (error) {
    log(`instructions: ${error?.message || error}`);
  }
}

function writeVaultFiles(files, deferred) {
  for (const file of files || []) {
    if (typeof file?.path !== "string" || typeof file?.contentBase64 !== "string" || !file.path.startsWith("~/")) {
      continue;
    }
    const segments = file.path.slice(2).split("/");
    if (segments.some((part) => part === "" || part === "." || part === "..")) {
      continue;
    }
    // Repo-scoped files (~/code/<repo>/.env.local) can only be written once the
    // repo is cloned; writing first would make the clone target non-empty.
    if (segments[0] === "code" && segments.length >= 3) {
      deferred.push({ repo: segments[1], rest: segments.slice(2), file });
      continue;
    }
    const target = path.join(HOME, ...segments);
    if (keepFresherLogin(target, file)) {
      continue;
    }
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      // A vault file takes the place of a link at its path, never the file the
      // link leads to: ~/.claude/CLAUDE.md leads to the one AGENTS.md.
      if (fs.lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) fs.unlinkSync(target);
      fs.writeFileSync(target, Buffer.from(file.contentBase64, "base64"), { mode: file.mode || 0o600 });
    } catch (error) {
      log(`vault file ${file.path}: ${error?.message || error}`);
    }
  }
  // settings.json is rewritten from the vault every boot, so its hooks are
  // fixed every boot too: laptop paths become this home, and hooks whose
  // program is still missing are dropped. Last, so ~/.claude/hooks is on disk.
  sanitizeHomeHookConfigs(HOME, log);
  // The vault's ~/.codex/config.toml is the laptop's and knows nothing of this
  // home's repos; without these entries every Codex resume stops at a trust menu.
  ensureCodexTrust({ configPath: path.join(HOME, ".codex", "config.toml"), codeDir: CODE_DIR, log });
}

// Claude and Codex refresh their OAuth tokens in place, and a refresh can
// invalidate the old refresh token. These files live on the volume, so after the
// first boot the copy here is usually NEWER than the vault's: overwriting it on
// every boot would log the agents out. Keep whichever expires later.
function keepFresherLogin(target, file) {
  const kind = target.endsWith(path.join(".claude", ".credentials.json"))
    ? "claude"
    : target.endsWith(path.join(".codex", "auth.json"))
      ? "codex"
      : null;
  if (!kind || !fs.existsSync(target)) {
    return false;
  }
  try {
    const current = JSON.parse(fs.readFileSync(target, "utf8"));
    const incoming = JSON.parse(Buffer.from(file.contentBase64, "base64").toString("utf8"));
    const freshness = (value) =>
      kind === "claude"
        ? Number(value?.claudeAiOauth?.expiresAt ?? 0)
        : Date.parse(value?.last_refresh ?? "") || 0;
    return freshness(current) >= freshness(incoming);
  } catch {
    return false;
  }
}


async function refreshVaultRepoFiles() {
  if (Date.now() - vaultRefreshedAt < 5000) {
    return;
  }
  vaultRefreshedAt = Date.now();
  const fresh = await fetchVaultSecrets();
  if (!fresh) {
    return;
  }
  const freshJson = JSON.stringify(fresh);
  const vaultChanged = freshJson !== (appliedVaultJson ?? JSON.stringify(vault));
  appliedVaultJson = freshJson;
  deferredRepoFiles.length = 0;
  writeVaultFiles(fresh.files, deferredRepoFiles);
  pointAgentsAtInstructions();
  // The vault's ~/.claude.json and ~/.codex/config.toml are the laptop's:
  // the MCP servers set up in Rudder go back in.
  mcpHub.apply().catch((error) => log(`mcp: ${error.message}`));
  acceptClaudeDialogs([]);
  // A GitHub token added since boot takes effect now; failed clones retry when
  // the repo list is reconciled right after this.
  const githubBefore = `${githubCredentials}:${process.env.GH_TOKEN}`;
  configureGitCredentials(fresh);
  // Same filtering as at boot (no machine credentials reach agents).
  Object.assign(baseChildEnv, buildChildEnv(fresh.env ?? {}));
  // After the env: the fetch runs gh with it.
  if (`${githubCredentials}:${process.env.GH_TOKEN}` !== githubBefore) {
    void refreshGithubRepos();
  }
  // Cloud re-sends the repo list on every control reconnect, resume and project
  // change. Only new secrets (a GitHub token from the phone, logins a laptop
  // synced) can change what the check finds; the 30-minute timer covers expiry.
  if (vaultChanged) {
    void checkCredentials();
  }
  for (const project of projects.values()) {
    if (fs.existsSync(path.join(project.dir, ".git"))) {
      writeDeferredRepoFiles(project.name, project.dir);
    }
  }
}

function writeDeferredRepoFiles(repoName, repoDir) {
  for (const entry of deferredRepoFiles) {
    if (entry.repo !== repoName) {
      continue;
    }
    const target = path.join(repoDir, ...entry.rest);
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, Buffer.from(entry.file.contentBase64, "base64"), { mode: entry.file.mode || 0o600 });
    } catch (error) {
      log(`vault file ${entry.file.path}: ${error?.message || error}`);
    }
  }
}

// A token in the vault wins. A synced ~/.config/gh/hosts.yml usually has NO
// token in it (gh keeps it in the laptop's keychain), so trusting the file made
// every private clone die at git's username prompt.
function configureGitCredentials(secrets) {
  const token = secrets?.env?.GH_TOKEN || secrets?.env?.GITHUB_TOKEN || "";
  if (token) {
    fs.writeFileSync(path.join(HOME, ".git-credentials"), `https://x-access-token:${token}@github.com\n`, { mode: 0o600 });
    shSoft("git config --global --unset-all credential.https://github.com.helper 2>/dev/null; git config --global credential.helper store");
    // For the supervisor's own git/gh calls; agents get it through the vault env.
    process.env.GH_TOKEN = token;
    githubCredentials = "token";
    return;
  }
  const hosts = path.join(HOME, ".config", "gh", "hosts.yml");
  if (fs.existsSync(hosts) && /oauth_token:/.test(fs.readFileSync(hosts, "utf8"))) {
    shSoft("command -v gh >/dev/null 2>&1 && gh auth setup-git 2>/dev/null");
    githubCredentials = "gh";
    return;
  }
  githubCredentials = null;
  log("no GitHub token in the vault; private repos can't be cloned (run `rudder cloud` in a repo on your laptop)");
}


// Nobody is at this machine's keyboard: answer Claude's one-time questions up
// front. Every repo here came from the user's own GitHub; Remote Control is the
// point of the machine.
function acceptClaudeDialogs(paths) {
  for (const projectPath of paths) {
    trustedPaths.add(projectPath);
  }
  const configPath = path.join(HOME, ".claude.json");
  let config = {};
  try {
    config = JSON.parse(fs.readFileSync(configPath, "utf8"));
  } catch {
    config = {};
  }
  config.remoteDialogSeen = true;
  config.hasCompletedOnboarding = true;
  if (!config.projects || typeof config.projects !== "object") {
    config.projects = {};
  }
  for (const projectPath of [CODE_DIR, ...trustedPaths]) {
    config.projects[projectPath] = { ...(config.projects[projectPath] || {}), hasTrustDialogAccepted: true };
  }
  try {
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
  } catch (error) {
    log(`claude config: ${error.message}`);
  }
  // Agents here start in bypass-permissions mode; unanswered, its one-time
  // warning holds every agent of an account that began on the phone or the web.
  const settingsPath = path.join(HOME, ".claude", "settings.json");
  const settings = fs.existsSync(settingsPath) ? JSON.parse(fs.readFileSync(settingsPath, "utf8")) : {};
  if (settings.skipDangerousModePermissionPrompt !== true) {
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify({ ...settings, skipDangerousModePermissionPrompt: true }, null, 2));
  }
}

function buildChildEnv(vaultEnv) {
  const env = {
    ...process.env,
    ...vaultEnv,
    // Rust and Go (installed onto the volume on first boot) for agents
    // building native code, Rudder's own included; ~/.local/bin for
    // `pip install --user` and uv tools, ~/go/bin for `go install`.
    PATH: `${TOOLS_BIN}:${path.join(HOME, ".cargo", "bin")}:${path.join(HOME, "go", "bin")}:${path.join(HOME, ".local", "bin")}:${process.env.PATH || ""}`,
    HOME,
    TERM: "xterm-256color",
    COLORTERM: "truecolor",
    RUDDER_HEADLESS: "0",
    RUDDER_CLOUD_WORKER: "1",
    RUDDER_REMOTE_CONTROL: process.env.RUDDER_REMOTE_CONTROL ?? "1",
    RUDDER_DISABLE_AUTO_UPDATE: "1",
    RUDDER_DISABLE_UPDATE_CHECK: "1",
    RUDDER_DISABLE_ONBOARD_INSTALL: "1",
    RUDDER_BURST_SOCKET: BURST_SOCKET,
    RUDDER_TAILSCALE_SOCKET: TS_SOCKET,
    RUDDER_TAILNET_NAME_FILE: TAILNET_NAME_FILE,
    RUDDER_HOME_UPDATE_DIR: HOME_UPDATE_DIR,
  };
  // Nothing an agent runs should be able to read the machine's own credentials.
  for (const secret of ["RUDDER_WORKER_TOKEN", "RUDDER_SNAPSHOT_URL", "RUDDER_CLOUD_TOKEN", "TS_AUTHKEY", "TS_API_KEY", "RUDDER_HOME", "RUDDER_OTEL_TOKEN", "RUDDER_OTEL_ENDPOINT"]) {
    delete env[secret];
  }
  // Only the supervisor that owns the listeners can publish their addresses.
  delete env.RUDDER_REMOTE_CACHE_URL;
  delete env.RUDDER_REMOTE_CACHE_TOKEN;
  delete env.RUDDER_BUCK2_CACHE_ADDRESS;
  return env;
}

function reportHeartbeat() {
  let activeAgents = 0;
  for (const project of projects.values()) {
    activeAgents += project.agents().filter((agent) => agent.status === "working").length;
  }
  fetch(`${cloudUrl}/api/rudder/workspace/${encodeURIComponent(homeId)}/heartbeat`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${workerToken}` },
    body: JSON.stringify({ state: "running", machineId: flyMachineId || undefined, activeAgents }),
  }).catch(() => undefined);
}

// ---------------------------------------------------------------------------
// Small utilities.
// ---------------------------------------------------------------------------

function run(command) {
  return new Promise((resolve, reject) => {
    const child = spawn("sh", ["-c", command], { stdio: ["ignore", "inherit", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
      process.stderr.write(chunk);
    });
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(stderr.trim() || `exit ${code}`))));
    child.on("error", reject);
  });
}

function shSoft(command) {
  spawnSync("sh", ["-c", command], { stdio: "inherit" });
}

function q(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function firstLine(text) {
  return String(text || "").trim().split("\n").filter(Boolean).pop()?.slice(0, 300) ?? "";
}

function log(message) {
  console.log(`[home] ${message}`);
}
