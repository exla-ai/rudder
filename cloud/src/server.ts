import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import fs from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { betterAuth } from "better-auth";
import { createAuthMiddleware } from "better-auth/api";
import { createRemoteJWKSet, jwtVerify } from "jose";
import Database from "better-sqlite3";
import { toNodeHandler } from "better-auth/node";
import { DeleteObjectCommand, DeleteObjectsCommand, GetObjectCommand, ListObjectsV2Command, NoSuchKey, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { fromTokenFile } from "@aws-sdk/credential-provider-web-identity";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import { createSecretsVault, forgetAccountSecrets, SecretsVaultError, type SecretItemInput, type SecretsVault } from "./secrets.js";
import { callerIdTrusted, callerNumber, incomingCall, parseVoicePhones, runVoiceCall, verifyOpenAiWebhook, type IncomingCall, type VoiceCallControl } from "./voice-call.js";
import { TwilioWatch, type RudderCallRecord } from "./twilio-watch.js";
import { composeDigest, DEFAULT_DIGEST_TIME_ZONE, digestDueDay, digestPreview, digestWindow, validTimeZone, zonedClock, type Digest, type DigestRawProject } from "./digest.js";
import { runVoiceTool, voiceGreeting, voiceInstructions, voiceSessionConfig, voiceUpdateMessage, voiceUpdates, type VoiceContext, type VoiceMemory, type VoiceProject } from "./voice.js";
import { pcmFromWav, WatchVoice } from "./voice-turns.js";
import {
  formatOutputForSlack,
  parseSlackCommand,
  postSlackMessage,
  slackConfigFromEnv,
  SLACK_HELP_TEXT,
  verifySlackSignature,
} from "./slack.js";
import { createOrgStore, handleOrgApi } from "./orgs.js";
import { buildTeamView, createVisibilityStore, handleTeamApi, type TeamDeps } from "./team.js";
import { createHomeWatch, createProductAnalytics, isInternalEmail, reasonCode, routeTemplate } from "./product-analytics.js";
import { createIntegrations } from "./integrations.js";
import { annotateAgent } from "./agent-status.js";
import { pollIfNoneMatch, sendAppNotModified, sendAppPoll, sendAppPollJson, sendStaticFile } from "./app-static.js";
import { FabricVerificationCache, S3FabricObjectStorage } from "./fabric-cas.js";
import { createFabricHttpHandler } from "./fabric-http.js";
import { createRemoteBuildCacheHandler, S3RemoteCacheStorage } from "./remote-build-cache.js";
import { cleanupFabricUploadSpools } from "./fabric-stream.js";
import { HomeControlSessions, HomeRpcEffectUnknownError, TranscriptUnavailableError } from "./home-control-sessions.js";
import { ShellRelay } from "./shell-relay.js";
import { ChatWatch, WATCH_HEADER } from "./chat-watch.js";
import { CanonicalTerminalRelay } from "./private-access/terminal-relay.js";
import { PrivatePreviewRoutes } from "./private-access/preview-routes.js";
import { ProjectFileRoutes } from "./project-files/routes.js";
import { VibeprintRoutes } from "./vibeprint-routes.js";
import { FeedbackRoutes } from "./feedback.js";
import { NotifyPlane } from "./notify-plane.js";
import { ApplePush, parsePushRegistration } from "./apple-push.js";
import { agentReplyAlerts } from "./agent-reply-alerts.js";
import { chatMessageSizeError } from "./chat-message.js";
import { McpRoutes } from "./mcp-routes.js";
import { ArtifactRoutes } from "./artifact-routes.js";
import { startControlTelemetry, type ControlSnapshot, type ControlTelemetry } from "./telemetry.js";
import { createBuilderRelay } from "./builder-relay.js";
import { BuilderPoolError, builderPolicy, createBuilderPool, type BuilderFly, type BuilderPool } from "./builders.js";
import { imageVersion, releaseBoard } from "./releases.js";
import { externalHomeImage, externalHomeNeedsUpdate, externalHomeRefusal, HOME_HOST_OFFLINE, homeHostEnv, homeHostKind, parseHomeHostKind, type HomeHostKind } from "./home-host.js";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

type JsonRecord = Record<string, Json>;

type DeviceLogin = {
  deviceCode: string;
  token?: string;
  accountId?: string;
  email?: string;
  expiresAt: number;
  /** The short code a signed-in phone approves (`K7P-4QX`); single use. */
  userCode?: string;
  /** What the CLI called the computer (its hostname), shown on the phone. */
  deviceName?: string;
  /** Who is polling: the Mac app or the CLI. Picks the browser's "you're in" page. */
  client: "mac" | "cli";
  /** The phone said no: the CLI's next poll stops waiting. */
  denied?: boolean;
  approvedOnPhone?: boolean;
};

type GithubBrowserLogin = {
  githubDeviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete?: string;
  expiresAt: number;
  intervalMs: number;
  nextPollAt: number;
};

type SailStatus = "queued" | "running" | "paused" | "completed" | "failed" | "deleting";
type SailRuntime = "fly" | "byo-vm";

type Sail = {
  id: string;
  status: SailStatus;
  runtime: SailRuntime;
  repoName?: string;
  task?: string;
  branch?: string;
  machineId?: string;
  machineState?: string;
  snapshotKey?: string;
  lastHeartbeatAt?: string;
  slackThreadTs?: string;
  createdAt: string;
  updatedAt: string;
  bootstrapCommand?: string;
  failureReason?: string;
};

type WorkspaceStatus = "queued" | "running" | "paused" | "stopped" | "failed" | "deleting";
// snapshot / git-clone: one Fly machine per repo (the original shape).
// home: the account's single long-lived machine that holds every repo.
// home-repo: one repo on the home machine; owns no machine or volume itself.
type WorkspaceSourceKind = "snapshot" | "git-clone" | "home" | "home-repo";

type Workspace = {
  id: string;
  accountId: string;
  workspaceKey: string;
  repoName?: string;
  status: WorkspaceStatus;
  machineId?: string;
  machineState?: string;
  snapshotKey?: string;
  snapshotFingerprint?: string;
  region?: string;
  volumeId?: string;
  sourceKind?: WorkspaceSourceKind;
  repoUrl?: string;
  gitRef?: string;
  // Set on "home-repo" rows: the account's home machine row this repo lives on.
  homeId?: string;
  // Why the row last failed (machine start, clone, worker exit). Cleared on a
  // successful start so a stale reason never outlives the failure.
  failureReason?: string;
  // Set on "home-repo" rows the user pinned to the top of the phone app.
  pinnedAt?: string;
  // "home-repo" rows: where the user put the project in their list (0 first).
  // Unset until they move one; unset rows sit at the top of their group.
  sortOrder?: number;
  // "home-repo" rows: the color the user chose for the project's tab group,
  // one of PROJECT_COLORS. Unset, the app gives it one of its own.
  color?: string;
  // "home" rows: where the home runs (home-host.ts). Fly unless switched.
  hostKind?: HomeHostKind;
  // "home" rows: why the last image update failed on the host, until one works.
  updateError?: string;
  lastActivityAt?: string;
  lastHeartbeatAt?: string;
  activeAgents?: number;
  createdAt: string;
  updatedAt: string;
};

type FlyMachine = {
  id?: string;
  name?: string;
  state?: string;
  instance_id?: string;
  config?: JsonRecord;
};

const port = Number(process.env.PORT || 3000);
const baseURL = requiredEnv("BETTER_AUTH_URL", `http://localhost:${port}`);
const authBaseURL = `${baseURL.replace(/\/$/, "")}/api/auth`;
const authHost = new URL(baseURL).host.toLowerCase();
// Behind Fly the Host header is the name the client asked for.
function requestHost(req: IncomingMessage): string {
  return String(req.headers["x-forwarded-host"] || req.headers.host || "").split(",")[0].trim().toLowerCase();
}
function onAuthHost(req: IncomingMessage): boolean {
  const host = requestHost(req);
  return !host || host === authHost || host.startsWith("localhost") || host.startsWith("127.0.0.1");
}
// A browser's Origin names the host whose page opened the socket.
function sameOriginUpgrade(req: IncomingMessage): boolean {
  const host = requestHost(req);
  let origin: URL;
  try {
    origin = new URL(String(req.headers.origin ?? ""));
  } catch {
    return false;
  }
  return host !== "" && origin.host.toLowerCase() === host;
}
const dataDir = process.env.RUDDER_CLOUD_DATA_DIR || path.join(os.homedir(), ".rudder-cloud");
const dbPath = process.env.RUDDER_CLOUD_DB || path.join(dataDir, "rudder-cloud.sqlite");
const awsRegion = process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || "us-east-1";
const snapshotBucket = process.env.RUDDER_S3_BUCKET || "";
const flyApiToken = process.env.FLY_API_TOKEN || "";
const flyApiBase = (process.env.FLY_API_HOSTNAME || "https://api.machines.dev").replace(/\/$/, "");
const flyAppName = (process.env.RUDDER_FLY_APP_NAME || process.env.FLY_APP_NAME || "").trim();
const flyRegion = (process.env.RUDDER_FLY_REGION || process.env.FLY_REGION || "iad").trim();
const flyWorkerImage = process.env.RUDDER_WORKER_IMAGE || "ghcr.io/exla-ai/rudder-worker:latest";
const flyWorkerMemoryMb = Number(process.env.RUDDER_WORKER_MEMORY_MB || 1024);
const flyWorkerCpus = Number(process.env.RUDDER_WORKER_CPUS || 1);
const flyWorkerCpuKind = process.env.RUDDER_WORKER_CPU_KIND || "shared";
const flyWorkspaceVolumeGb = Number(process.env.RUDDER_WORKSPACE_VOLUME_GB || 3);
const idlePauseMs = Number(process.env.RUDDER_IDLE_PAUSE_MS || 120 * 60 * 1000);
const stateKey = process.env.RUDDER_CLOUD_STATE_KEY || "control-plane/rudder-cloud.sqlite";
const persistStateToS3 = process.env.RUDDER_CLOUD_PERSIST_STATE !== "0";
const githubDeviceClientId = process.env.RUDDER_GITHUB_DEVICE_CLIENT_ID || "178c6fc778ccc68e1d6a";
const publicLoginUrl = (process.env.RUDDER_PUBLIC_LOGIN_URL || "").trim();
// Sign in with Apple, from the iPhone app only: the app asks iOS for an
// identity token (a JWT whose audience is the app's bundle id) and posts it
// here. No Apple Services ID or client secret is involved. Without the bundle
// id Apple sign-in is not configured, like Google without its credentials.
const appleBundleId = (process.env.APPLE_APP_BUNDLE_ID || "").trim();
const appleKeys = appleBundleId ? createRemoteJWKSet(new URL(requiredEnv("APPLE_JWKS_URL"))) : null;
const adminEmails = new Set((process.env.RUDDER_ADMIN_EMAILS || "viraat.laldas@gmail.com,viraat@exla.ai")
  .split(",")
  .map((email) => email.trim().toLowerCase())
  .filter(Boolean));
// Slack user IDs authorized to issue control commands (list/output/stop/talk) in the
// shared channel. The channel is multi-tenant, so without this any channel member
// could drive any account's cloud instances — fail closed: when unset, control
// commands are refused and only `help` works.
const slackAllowedUsers = new Set((process.env.RUDDER_SLACK_ALLOWED_USERS || "")
  .split(",")
  .map((id) => id.trim())
  .filter(Boolean));
const deviceLogins = new Map<string, DeviceLogin>();
const githubBrowserLogins = new Map<string, GithubBrowserLogin>();
const s3 = new S3Client({ region: awsRegion });
const fabricBucket = (process.env.RUDDER_FABRIC_S3_BUCKET || "").trim();
const fabricRole = (process.env.RUDDER_FABRIC_AWS_ROLE_ARN || "").trim();
const fabricSpoolReady = !fabricBucket || await cleanupFabricUploadSpools().then(() => true).catch(() => false);
const fabricS3 = fabricBucket && fabricRole ? new S3Client({
  region: awsRegion,
  // Fly init rotates this short-lived token when AWS_ROLE_ARN is configured.
  // Explicit credentials keep the legacy snapshot key out of this new store.
  credentials: fromTokenFile({
    roleArn: fabricRole,
    roleSessionName: "rudder-fabric-control",
    webIdentityTokenFile: process.env.AWS_WEB_IDENTITY_TOKEN_FILE || "/.fly/oidc_token",
  }),
}) : null;
function authenticateFabricOrCache(req: IncomingMessage): string {
  const workspaceId = req.headers["x-rudder-workspace-id"];
  if (workspaceId !== undefined) {
    if (typeof workspaceId !== "string") throw unauthorized();
    const row = findWorkspaceById.get(workspaceId) as Record<string, unknown> | undefined;
    if (!row || row.status === "deleting") throw unauthorized();
    requireWorkerBearer(req, row);
    return String(row.account_id);
  }
  return requireBearer(req).accountId;
}
// This prefix is retained indefinitely. Deployment verifies that bucket
// lifecycle rules do not expire fabric/v1 before enabling publication.
const fabricHttp = fabricS3 && fabricSpoolReady && process.env.RUDDER_FABRIC_DURABLE_STORE === "1"
  ? createFabricHttpHandler({
    storage: new S3FabricObjectStorage({ client: fabricS3, bucket: fabricBucket, timeoutMs: 60_000, maxConcurrency: 4 }),
    verificationCache: new FabricVerificationCache(32 * 1024 * 1024),
    authenticate: authenticateFabricOrCache,
  }) : null;
const remoteCacheHttp = fabricS3 && fabricBucket
  ? createRemoteBuildCacheHandler({
    storage: new S3RemoteCacheStorage({ client: fabricS3, bucket: fabricBucket, timeoutMs: 30_000 }),
    bucket: fabricBucket,
    authenticate(req) {
      const id = req.headers["x-rudder-builder-id"];
      if (id === undefined) return authenticateFabricOrCache(req);
      const auth = req.headers.authorization;
      if (typeof id !== "string" || req.headers["x-rudder-workspace-id"] || !auth?.startsWith("Bearer rdbc_")) throw unauthorized();
      const account = builderPool?.cacheAccount(id, auth.slice(7));
      if (!account) throw unauthorized();
      return account;
    },
  }) : null;
const slack = slackConfigFromEnv();
// Slack message events are delivered at-least-once; dedupe by event_id so a
// retry doesn't double-inject into an instance.
const seenSlackEvents = new Set<string>();

await fs.mkdir(dataDir, { recursive: true });
await restoreDatabaseFromS3();

const database = new Database(dbPath);
database.pragma("journal_mode = WAL");
database.exec(`
  create table if not exists user (
    id text primary key not null,
    name text not null,
    email text not null unique,
    emailVerified integer not null,
    image text,
    createdAt date not null,
    updatedAt date not null
  );
  create table if not exists session (
    id text primary key not null,
    expiresAt date not null,
    token text not null unique,
    createdAt date not null,
    updatedAt date not null,
    ipAddress text,
    userAgent text,
    userId text not null references user(id) on delete cascade
  );
  create index if not exists session_userId_idx on session(userId);
  create table if not exists account (
    id text primary key not null,
    accountId text not null,
    providerId text not null,
    userId text not null references user(id) on delete cascade,
    accessToken text,
    refreshToken text,
    idToken text,
    accessTokenExpiresAt date,
    refreshTokenExpiresAt date,
    scope text,
    password text,
    createdAt date not null,
    updatedAt date not null
  );
  create index if not exists account_userId_idx on account(userId);
  create table if not exists verification (
    id text primary key not null,
    identifier text not null,
    value text not null,
    expiresAt date not null,
    createdAt date not null,
    updatedAt date not null
  );
  create index if not exists verification_identifier_idx on verification(identifier);
  create table if not exists rudder_tokens (
    token_hash text primary key,
    account_id text not null,
    email text,
    created_at text not null,
    last_used_at text
  );
  create table if not exists rudder_sails (
    id text primary key,
    account_id text not null,
    status text not null,
    runtime text,
    repo_name text,
    task text,
    branch text,
    machine_id text,
    machine_state text,
    snapshot_key text,
    manifest_json text,
    worker_token_hash text,
    last_heartbeat_at text,
    created_at text not null,
    updated_at text not null
  );
  create table if not exists rudder_settings (
    key text primary key,
    value text not null,
    updated_at text not null
  );
  create table if not exists rudder_workspaces (
    id text primary key,
    account_id text not null,
    workspace_key text not null,
    repo_name text,
    status text not null,
    machine_id text,
    machine_state text,
    snapshot_key text,
    worker_token_hash text,
    last_activity_at text,
    last_heartbeat_at text,
    created_at text not null,
    updated_at text not null,
    volume_id text,
    unique(account_id, workspace_key)
  );
`);
ensureColumn("rudder_sails", "worker_token_hash", "text");
ensureColumn("rudder_sails", "last_heartbeat_at", "text");
ensureColumn("rudder_sails", "runtime", "text");
ensureColumn("rudder_sails", "slack_thread_ts", "text");
ensureColumn("rudder_workspaces", "region", "text");
ensureColumn("rudder_workspaces", "snapshot_fingerprint", "text");
ensureColumn("rudder_workspaces", "volume_id", "text");
ensureColumn("rudder_workspaces", "source_kind", "text");
ensureColumn("rudder_workspaces", "repo_url", "text");
ensureColumn("rudder_workspaces", "git_ref", "text");
// A replacement worker token handed to a home by its idle update. Both tokens
// work until the home authenticates with the new one (see requireWorkerBearer).
ensureColumn("rudder_workspaces", "worker_token_next_hash", "text");
// When that replacement was issued: one the home never used stops blocking the
// next update after HOME_UPDATE_TOKEN_TTL_MS. A replacement already pending
// when this column arrived counts from this boot.
ensureColumn("rudder_workspaces", "worker_token_next_at", "text");
database.prepare(
  "update rudder_workspaces set worker_token_next_at = ? where worker_token_next_hash is not null and worker_token_next_at is null",
).run(new Date().toISOString());
// Why the home's last update failed on its host, as the home reported it.
ensureColumn("rudder_workspaces", "update_error", "text");
// Busy signal reported by the worker supervisor in each heartbeat: how many
// rudder runs are actively working in that machine. The idle sweep must not
// stop a workspace whose agents are mid-task just because nobody is attached
// (the laptop disconnected) — that is the "sessions survive the commute" case.
ensureColumn("rudder_workspaces", "active_agents", "integer");
// Why the reaper could not finish deleting a row yet (see sweepDeletions).
ensureColumn("rudder_sails", "delete_error", "text");
ensureColumn("rudder_workspaces", "delete_error", "text");
ensureColumn("rudder_workspaces", "home_id", "text");
ensureColumn("rudder_workspaces", "failure_reason", "text");
ensureColumn("rudder_sails", "failure_reason", "text");
ensureColumn("rudder_workspaces", "pinned_at", "text");
ensureColumn("rudder_workspaces", "sort_order", "integer");
ensureColumn("rudder_workspaces", "color", "text");
// A home on an external host (cloud/host/) instead of a Fly machine: null or
// 'fly' is the original shape, 'external' means never call Fly for it.
ensureColumn("rudder_workspaces", "host_kind", "text");
// The morning digest (cloud/src/digest.ts): one row per account per local day,
// and the time zone the phone last reported, which decides when 9:01 is.
database.exec(`
  create table if not exists rudder_digests (
    id text primary key,
    account_id text not null,
    day text not null,
    since_ms integer not null,
    until_ms integer not null,
    created_at text not null,
    read_at text,
    digest_json text not null,
    unique(account_id, day)
  );
  -- Phone calls in progress, so a restarted server rejoins them (voice-call.ts).
  create table if not exists rudder_voice_calls (
    call_id text primary key,
    account_id text not null,
    started_at integer not null
  );

  create table if not exists rudder_account_prefs (
    account_id text primary key,
    time_zone text,
    updated_at text not null
  );
`);

// Orgs (admins and members) and product analytics for the web app. Each
// module owns its tables; see cloud/src/*.ts.
const orgStore = createOrgStore(database);
// When an account signed up, for Your Wrapped.
const joinedAtStmt = database.prepare('select createdAt from "user" where id = ?');
// Team view + private agents (cloud/src/team.ts): visibility per home-repo
// workspace and run id, never in the dashboard's run.json.
const visibilityStore = createVisibilityStore(database);
// The team's own accounts are marked `internal` on every event (an exla.ai
// address or an admin), so dashboards can leave them out. Only accounts with
// a known address are cached: one without stays not internal until it has one.
const internalAccounts = new Map<string, boolean>();
function accountIsInternal(accountId: string): boolean {
  const cached = internalAccounts.get(accountId);
  if (cached !== undefined) {
    return cached;
  }
  const email = orgStore.profile(accountId).email;
  const internal = isInternalEmail(email, adminEmails);
  if (email) {
    internalAccounts.set(accountId, internal);
  }
  return internal;
}
const productAnalytics = createProductAnalytics({ internal: accountIsInternal });
const captureProductEvent = (accountId: string, name: string, props?: Record<string, unknown>): void => {
  void productAnalytics.capture(accountId, name, props);
};
// Agents started and agent CLIs signed in on each cloud machine, from the
// state it publishes (product-analytics.ts createHomeWatch).
const noteHomeState = createHomeWatch(captureProductEvent);
// The client an app request came from (core.js sends it), for event props.
const requestPlatform = (req: IncomingMessage): string => {
  const raw = String(req.headers["x-rudder-platform"] ?? "").toLowerCase();
  return /^[a-z]{1,12}$/.test(raw) ? raw : "unknown";
};
// The account behind an app request once it is known, so a request that fails
// later is counted against that account (app_error), and the client an
// account last used, for what happens after the request (its machine coming
// up). In memory.
const requestAccounts = new WeakMap<IncomingMessage, string>();
const lastPlatform = new Map<string, string>();
function noteRequestAccount(req: IncomingMessage, accountId: string): void {
  requestAccounts.set(req, accountId);
  const platform = requestPlatform(req);
  if (platform !== "unknown") {
    if (lastPlatform.size > 50_000) {
      lastPlatform.clear();
    }
    lastPlatform.set(accountId, platform);
  }
}
// A sign-in the server refused. There is no account and no device to key it
// by, so each one stands alone.
function noteSignInFailed(props: { provider: string; platform: string; reason: string }): void {
  void productAnalytics.captureAnonymous(randomUUID(), "signin_failed", props);
}
// app_active once per account per UTC day per platform: a daily-active count
// without an event for every 3s poll. In memory, so a restart may count twice.
// It carries how much the account runs: projects, agents and their harnesses.
const appActiveSeen = new Map<string, string>();
function noteAppActive(accountId: string, platform: string, home: Workspace | null): void {
  const day = new Date().toISOString().slice(0, 10);
  const key = `${accountId}|${platform}`;
  if (appActiveSeen.get(key) === day) {
    return;
  }
  if (appActiveSeen.size > 50_000) {
    appActiveSeen.clear();
  }
  appActiveSeen.set(key, day);
  const projects = home ? homeStates.get(home.id)?.projects ?? [] : [];
  const agents = projects.flatMap((project) => (Array.isArray(project.agents) ? project.agents : []));
  const harnesses = [...new Set(agents.map((agent) => (typeof agent?.backend === "string" ? agent.backend : "claude")))].sort();
  captureProductEvent(accountId, "app_active", {
    platform,
    has_home: Boolean(home),
    projects: projects.filter((project) => project.coordinator !== true).length,
    agents: agents.length,
    harnesses: harnesses.join(",") || "none",
  });
}
// A browser that just signed in with Google or GitHub: its session is minutes
// old the first time the app calls with it. In memory, so a restart in those
// minutes may count one sign-in twice.
const webSignInsSeen = new Set<string>();
function noteWebSignIn(req: IncomingMessage, accountId: string, session: unknown): void {
  const record = (session as { session?: { id?: unknown; createdAt?: unknown } } | null)?.session;
  const createdAt = record?.createdAt instanceof Date ? record.createdAt.getTime() : Date.parse(String(record?.createdAt ?? ""));
  if (typeof record?.id !== "string" || webSignInsSeen.has(record.id) || !(Date.now() - createdAt < 10 * 60 * 1000)) {
    return;
  }
  if (webSignInsSeen.size > 50_000) {
    webSignInsSeen.clear();
  }
  webSignInsSeen.add(record.id);
  captureProductEvent(accountId, "signed_in", { platform: requestPlatform(req), via: "web", new_account: !findHomeRow(accountId) });
}
// A cloud machine's first connection after it was created: the funnel's
// "machine ready" step, with how long it took. Wakes and reconnects are not it.
const homeReadySeen = new Set<string>();
function noteHomeReady(homeId: string): void {
  const row = findWorkspaceById.get(homeId) as Record<string, unknown> | undefined;
  const accountId = optionalString(row?.account_id);
  const createdAt = Date.parse(String(row?.created_at ?? ""));
  const age = Date.now() - createdAt;
  if (!row || !accountId || homeReadySeen.has(homeId) || !(age < 60 * 60 * 1000)) {
    return;
  }
  homeReadySeen.add(homeId);
  captureProductEvent(accountId, "home_ready", { ready_s: Math.round(age / 1000), host: homeHostKind(row.host_kind), platform: lastPlatform.get(accountId) ?? "unknown" });
}
// Slack, per org or per person. Its dependencies are functions
// declared further down (hoisted), so the module never imports server.ts.
const integrations = createIntegrations({
  database,
  env: process.env,
  fetch: globalThis.fetch,
  baseURL,
  orgRole: (accountId: string, orgId: string) => orgStore.roleOf(accountId, orgId),
  orgIdsForAccount: (accountId: string) => orgStore.orgIdsForAccount(accountId),
  listProjects: (accountId: string) => {
    const home = findHomeRow(accountId);
    return home ? homeProjects(home) as never : [];
  },
  deliverTask: async (accountId: string, workspaceId: string, text: string) => {
    const home = await homeWithControl(accountId);
    const { repo } = requireHomeRepo(accountId, workspaceId);
    await homeRpc(home.id, "task", { workspaceId: repo.id, text: text.slice(0, 16_000) });
  },
  capture: captureProductEvent,
});

// Secrets vault: initialized lazily so a missing RUDDER_SECRETS_KEY only
// breaks the vault endpoints, not the rest of the control plane.
const secretsKeyBase64 = (process.env.RUDDER_SECRETS_KEY || "").trim();
let secretsVaultInstance: SecretsVault | null = null;
function secretsVault(): SecretsVault {
  if (!secretsKeyBase64) {
    throw new SecretsVaultError(503, "secrets vault is not configured on this control plane (RUDDER_SECRETS_KEY missing)");
  }
  if (!secretsVaultInstance) {
    secretsVaultInstance = createSecretsVault(database, secretsKeyBase64);
  }
  return secretsVaultInstance;
}

const insertToken = database.prepare(`
  insert or replace into rudder_tokens (token_hash, account_id, email, created_at, last_used_at)
  values (@tokenHash, @accountId, @email, @createdAt, @lastUsedAt)
`);
const findToken = database.prepare("select * from rudder_tokens where token_hash = ?");
const deleteToken = database.prepare("delete from rudder_tokens where token_hash = ?");
const touchToken = database.prepare("update rudder_tokens set last_used_at = ? where token_hash = ?");
const insertSail = database.prepare(`
  insert into rudder_sails (
    id, account_id, status, runtime, repo_name, task, branch, machine_id, machine_state,
    snapshot_key, manifest_json, worker_token_hash, last_heartbeat_at, created_at, updated_at
  ) values (
    @id, @accountId, @status, @runtime, @repoName, @task, @branch, @machineId, @machineState,
    @snapshotKey, @manifestJson, @workerTokenHash, @lastHeartbeatAt, @createdAt, @updatedAt
  )
`);
// Only ever used to clear a dead sail so its preferred id can be relaunched
// (see createSail); account-scoped so one account cannot clear another's row.
const deleteSailRow = database.prepare(`
  delete from rudder_sails where id = @id and account_id = @accountId
`);

const updateSail = database.prepare(`
  update rudder_sails
  set status = @status,
      machine_id = @machineId,
      machine_state = @machineState,
      failure_reason = case when @status = 'failed' then coalesce(failure_reason, 'Fly machine failed') else null end,
      updated_at = @updatedAt
  where id = @id and account_id = @accountId
`);
const findSail = database.prepare("select * from rudder_sails where id = ? and account_id = ?");
const findSailById = database.prepare("select * from rudder_sails where id = ?");
const listSailsForAccount = database.prepare(
  "select * from rudder_sails where account_id = ? order by updated_at desc limit 100",
);
const updateHeartbeat = database.prepare(`
  update rudder_sails
  set status = @status,
      machine_id = coalesce(@machineId, machine_id),
      machine_state = @machineState,
      failure_reason = case when @status = 'failed' then coalesce(@failureReason, failure_reason, 'worker reported failure') else null end,
      last_heartbeat_at = @lastHeartbeatAt,
      updated_at = @updatedAt
  where id = @id
    and status <> 'deleting'
`);
const updateWorkerToken = database.prepare(`
  update rudder_sails
  set worker_token_hash = @workerTokenHash,
      updated_at = @updatedAt
  where id = @id and account_id = @accountId
`);
const updateSailSlackThread = database.prepare(
  "update rudder_sails set slack_thread_ts = @threadTs, updated_at = @updatedAt where id = @id",
);
const findSailBySlackThread = database.prepare("select * from rudder_sails where slack_thread_ts = ?");
const listRunningSails = database.prepare(
  "select * from rudder_sails where status in ('queued','running','paused') order by updated_at desc limit 100",
);
// Newest stored snapshot for a repo, across sails AND workspaces — this is what a
// Slack `launch <repo> <task>` boots from (there is no terminal to upload a fresh
// snapshot, so the last thing pushed up for that repo is the base).
const latestSailSnapshotForRepo = database.prepare(`
  select snapshot_key, account_id, updated_at from rudder_sails
  where repo_name = ? and snapshot_key is not null
  order by updated_at desc limit 1
`);
const latestWorkspaceSnapshotForRepo = database.prepare(`
  select snapshot_key, account_id, updated_at from rudder_workspaces
  where repo_name = ? and snapshot_key is not null
  order by updated_at desc limit 1
`);
const listSailSnapshotRepos = database.prepare(`
  select repo_name, max(updated_at) as updated_at from rudder_sails
  where repo_name is not null and snapshot_key is not null group by repo_name
`);
const listWorkspaceSnapshotRepos = database.prepare(`
  select repo_name, max(updated_at) as updated_at from rudder_workspaces
  where repo_name is not null and snapshot_key is not null group by repo_name
`);
const insertWorkspace = database.prepare(`
  insert into rudder_workspaces (
    id, account_id, workspace_key, repo_name, status, machine_id, machine_state,
    snapshot_key, snapshot_fingerprint, region, volume_id, worker_token_hash,
    source_kind, repo_url, git_ref,
    last_activity_at, last_heartbeat_at, created_at, updated_at
  ) values (
    @id, @accountId, @workspaceKey, @repoName, @status, @machineId, @machineState,
    @snapshotKey, @snapshotFingerprint, @region, @volumeId, @workerTokenHash,
    @sourceKind, @repoUrl, @gitRef,
    @lastActivityAt, @lastHeartbeatAt, @createdAt, @updatedAt
  )
`);
const updateWorkspaceVolume = database.prepare(`
  update rudder_workspaces
  set volume_id = @volumeId,
      region = @region,
      updated_at = @updatedAt
  where id = @id
`);
const findWorkspaceByKey = database.prepare(
  "select * from rudder_workspaces where account_id = ? and workspace_key = ?",
);
const findWorkspaceById = database.prepare("select * from rudder_workspaces where id = ?");
const findWorkspaceForAccount = database.prepare(
  "select * from rudder_workspaces where id = ? and account_id = ?",
);
const listWorkspacesForAccount = database.prepare(
  "select * from rudder_workspaces where account_id = ? order by updated_at desc limit 100",
);
const listAllRunningWorkspaces = database.prepare(
  "select * from rudder_workspaces where status in ('running','paused','queued')",
);
const updateWorkspaceMachine = database.prepare(`
  update rudder_workspaces
  set status = @status,
      machine_id = @machineId,
      machine_state = @machineState,
      failure_reason = case when @status = 'failed' then coalesce(failure_reason, 'Fly machine failed') else null end,
      updated_at = @updatedAt
  where id = @id
`);
const updateWorkspaceSnapshot = database.prepare(`
  update rudder_workspaces
  set snapshot_key = @snapshotKey,
      snapshot_fingerprint = @snapshotFingerprint,
      updated_at = @updatedAt
  where id = @id
`);
// A full token reset replaces the machine, so a replacement still pending from
// an idle update is dropped with it.
const updateWorkspaceWorkerToken = database.prepare(`
  update rudder_workspaces
  set worker_token_hash = @workerTokenHash,
      worker_token_next_hash = null,
      worker_token_next_at = null,
      update_error = null,
      updated_at = @updatedAt
  where id = @id
`);
const setNextWorkerToken = database.prepare(`
  update rudder_workspaces
  set worker_token_next_hash = @nextHash,
      worker_token_next_at = @updatedAt,
      updated_at = @updatedAt
  where id = @homeId or (home_id = @homeId and source_kind = 'home-repo')
`);
const homesWithNextWorkerToken = database.prepare(
  "select id from rudder_workspaces where worker_token_next_hash = ? and source_kind = 'home'",
);
const promoteHomeWorkerToken = database.prepare(`
  update rudder_workspaces
  set worker_token_hash = @nextHash,
      worker_token_next_hash = null,
      worker_token_next_at = null,
      update_error = null,
      updated_at = @updatedAt
  where id = @homeId or (home_id = @homeId and source_kind = 'home-repo')
`);
// Repos added while a replacement was pending carry only the old hash, so the
// whole home moves to the new token at once.
const promoteWorkerToken = database.transaction((nextHash: string, updatedAt: string) => {
  for (const home of homesWithNextWorkerToken.all(nextHash) as { id: string }[]) {
    promoteHomeWorkerToken.run({ homeId: home.id, nextHash, updatedAt });
  }
});
// An update the home refused, or its host could not apply, will never use its
// replacement token.
const clearNextWorkerToken = database.prepare(`
  update rudder_workspaces
  set worker_token_next_hash = null,
      worker_token_next_at = null,
      updated_at = @updatedAt
  where (id = @homeId or (home_id = @homeId and source_kind = 'home-repo'))
    and worker_token_next_hash = @nextHash
`);
const setHomeUpdateError = database.prepare(
  "update rudder_workspaces set update_error = @error, updated_at = @updatedAt where id = @homeId and source_kind = 'home'",
);
const setHomeHostKind = database.prepare(
  "update rudder_workspaces set host_kind = @hostKind, updated_at = @updatedAt where id = @id and source_kind = 'home'",
);
const updateWorkspaceActivity = database.prepare(`
  update rudder_workspaces
  set last_activity_at = @lastActivityAt,
      updated_at = @updatedAt
  where id = @id
`);
const updateWorkspaceHeartbeat = database.prepare(`
  update rudder_workspaces
  set status = @status,
      machine_id = coalesce(@machineId, machine_id),
      machine_state = @machineState,
      failure_reason = case when @status = 'failed' then coalesce(@failureReason, failure_reason, 'worker reported failure') else null end,
      active_agents = @activeAgents,
      last_heartbeat_at = @lastHeartbeatAt,
      updated_at = @updatedAt
  where id = @id
    and status not in ('stopped', 'deleting')
    and (@machineId is null or machine_id is null or machine_id = @machineId)
`);
// A create/start that throws used to leave the row "queued" forever with the
// reason only in the HTTP response and the server log. These record it.
const markSailFailed = database.prepare(
  "update rudder_sails set status = 'failed', failure_reason = ?, updated_at = ? where id = ? and status <> 'deleting'",
);
const markWorkspaceFailed = database.prepare(
  "update rudder_workspaces set status = 'failed', failure_reason = ?, updated_at = ? where id = ? and status <> 'deleting'",
);
const getSetting = database.prepare("select value from rudder_settings where key = ?");
const upsertSetting = database.prepare(`
  insert into rudder_settings (key, value, updated_at)
  values (@key, @value, @updatedAt)
  on conflict(key) do update set value = excluded.value, updated_at = excluded.updated_at
`);

// Replaced once startControlTelemetry resolves; a no-op until then (or for good).
let telemetry: ControlTelemetry = { enabled: false, recordRequest() {}, recordHomeDisconnect() {}, recordBuilderLease() {}, recordNotification() {}, async flush() {}, async shutdown() {} };
// The burst build pool (cloud/src/builders.ts). Null unless RUDDER_BUILDERS=1.
let builderPool: BuilderPool | null = null;
const builderRelay = createBuilderRelay((id, lease, token) => builderPool?.resolveRelay(id, lease, token) ?? null);

let authProviderFingerprint = providerFingerprint();
let auth: ReturnType<typeof createBetterAuth> = createBetterAuth();
let authHandler = toNodeHandler(auth.handler);

// noDelay: keystroke/echo frames relayed between attach clients and workers
// are a few bytes each; they must never sit in the kernel buffer waiting for
// piggyback ACKs. Node >=18 defaults accepted sockets to noDelay, but make it
// explicit so the relay's latency floor doesn't hinge on a runtime default.
const server = http.createServer({ noDelay: true }, async (req, res) => {
  const requestStartedAt = performance.now();
  res.once("finish", () => {
    if (countChanges.get() !== persistedChanges) {
      schedulePersistDatabase(req.url?.startsWith("/api/auth") ? PERSIST_SOON_MS : PERSIST_WINDOW_MS);
    }
    telemetry.recordRequest(req.method, req.url || "/", res.statusCode, (performance.now() - requestStartedAt) / 1000);
  });
  try {
    const url = new URL(req.url || "/", baseURL);
    if (builderRelay.http(req, res)) return;
    if (url.pathname === "/api/rudder/fabric" || url.pathname.startsWith("/api/rudder/fabric/")) {
      if (!fabricHttp) {
        sendJson(res, 503, { format_version: 1, error: { code: "unavailable", message: "Fabric durable storage is not enabled" } });
      } else {
        await fabricHttp(req, res, url);
      }
      return;
    }
    if (url.pathname === "/api/rudder/cache" || url.pathname.startsWith("/api/rudder/cache/")) {
      if (!remoteCacheHttp) {
        sendJson(res, 503, { error: "Remote build cache is not enabled" });
      } else {
        await remoteCacheHttp(req, res, url);
      }
      return;
    }
    if (url.pathname.startsWith("/api/auth")) {
      refreshAuthHandler();
      authHandler(req, res);
      return;
    }
    if (req.method === "GET" && url.pathname === "/health") {
      sendJson(res, 200, {
        ok: true,
        s3: Boolean(snapshotBucket),
        fabric: Boolean(fabricHttp),
        remoteCache: Boolean(remoteCacheHttp),
        fly: Boolean(flyApiToken && flyAppName && flyWorkerImage),
        workerImage: flyWorkerImage,
        version: process.env.RUDDER_VERSION ?? null,
        commit: process.env.RUDDER_COMMIT ?? null,
        byoVm: Boolean(snapshotBucket && flyWorkerImage),
        state: Boolean(snapshotBucket && persistStateToS3),
        secrets: Boolean(secretsKeyBase64),
        auth: configuredProviders(),
      });
      return;
    }
    if (req.method === "GET" && url.pathname === "/setup/github") {
      // Provider-credential setup is admin-only: an unauthenticated visitor must not
      // be able to install (or, via the callback, overwrite) the OAuth client creds.
      await requireAdminRequest(req);
      renderGithubAppSetup(url, res);
      return;
    }
    if (req.method === "GET" && url.pathname === "/setup/github/callback") {
      await requireAdminRequest(req);
      await handleGithubAppSetupCallback(url, res);
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/rudder/setup/github") {
      await handleOAuthCredentialSetup(req, res, "github");
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/rudder/setup/google") {
      await handleOAuthCredentialSetup(req, res, "google");
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/cli/login") {
      await handleCliLoginStart(req, res);
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/cli/login/github-token") {
      await handleCliGithubToken(req, res);
      return;
    }
    if (url.pathname === "/api/cli/login/poll") {
      await handleCliLoginPoll(req, res);
      return;
    }
    // The CLI's sign-in pages start OAuth too, so they bounce like /app/login
    // below: older CLIs and printed links still name the fly.dev address.
    if (req.method === "GET" && (url.pathname === "/cli/login" || url.pathname === "/cli/approve" || url.pathname.startsWith("/cli/oauth/")) && !onAuthHost(req)) {
      res.statusCode = 302;
      res.setHeader("Location", `${baseURL.replace(/\/$/, "")}${url.pathname}${url.search}`);
      res.end();
      return;
    }
    // CLI sign-in links only work with a live device code, so a crawler that
    // follows them gets 400s.
    if (req.method === "GET" && url.pathname === "/robots.txt") {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.end("User-agent: *\nDisallow: /cli/\n");
      return;
    }
    if (req.method === "GET" && url.pathname === "/cli/login") {
      renderLoginPage(url, res);
      return;
    }
    if (req.method === "GET" && url.pathname === "/cli/oauth/google/start") {
      await handleCliOAuthStart(url, res, "google");
      return;
    }
    if (req.method === "GET" && url.pathname === "/cli/oauth/github/start") {
      await handleCliOAuthStart(url, res, "github");
      return;
    }
    if (req.method === "GET" && url.pathname === "/cli/github/start") {
      await handleCliGithubStart(url, res);
      return;
    }
    if (req.method === "GET" && url.pathname === "/cli/github/wait") {
      await handleCliGithubWait(url, res);
      return;
    }
    if (req.method === "GET" && url.pathname === "/cli/approve") {
      await handleCliApprove(req, res, url);
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/admin/workspace/gc") {
      await handleAdminWorkspaceGc(req, res, url);
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/admin/releases") {
      await requireAdminRequest(req);
      sendJson(res, 200, await readReleases(url.searchParams.get("fresh") === "1") as unknown as Json);
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/admin/fleet-health") {
      // Skill and outcome summaries belong to the signed-in admin's own home.
      const admin = await accountForNewToken(req);
      requireAdmin(admin);
      const targetHome = findHomeRow(admin.accountId)?.id;
      const checkedAt = new Date().toISOString();
      if (!targetHome || !homeStateLive(targetHome)) {
        sendJson(res, 200, { checkedAt, connected: false, homeId: null, metrics: null, error: "No live home connected." });
        return;
      }
      try {
        const metrics = await homeRpc(targetHome, "fleetMetrics", {}, 15_000);
        sendJson(res, 200, { checkedAt, connected: true, homeId: targetHome, metrics, error: null });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        sendJson(res, 200, { checkedAt, connected: true, homeId: targetHome, metrics: null, error: message });
      }
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/admin/voice/calls") {
      await requireAdminRequest(req);
      sendJson(res, 200, voiceCallsReport());
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/voice/call") {
      await handleVoiceCallWebhook(req, res);
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/slack/events") {
      await handleSlackEvents(req, res);
      return;
    }
    if (url.pathname.startsWith("/api/rudder/secrets")) {
      await handleSecretsApi(req, res, url);
      return;
    }
    if (url.pathname.startsWith("/api/rudder/sail")) {
      await handleSailApi(req, res, url);
      return;
    }
    if (url.pathname.startsWith("/api/rudder/workspace")) {
      await handleWorkspaceApi(req, res, url);
      return;
    }
    // Sign-in runs on the auth domain (BETTER_AUTH_URL) only: Google shows
    // the app's name for a verified domain, and the OAuth state cookie must be
    // on the host the callback comes back to. The iOS and Mac shells still
    // start on the old fly.dev address, so bounce them over first.
    if ((url.pathname === "/app/login" || url.pathname === "/app/native-done") && !onAuthHost(req)) {
      res.statusCode = 302;
      res.setHeader("Location", `${baseURL.replace(/\/$/, "")}${url.pathname}${url.search}`);
      res.end();
      return;
    }
    if (url.pathname === "/app/login") {
      await handleAppLogin(url, res);
      return;
    }
    if (url.pathname === "/app/native-done") {
      await handleAppNativeDone(req, res);
      return;
    }
    if (url.pathname === "/app/signin-error") {
      handleAppSigninError(url, res);
      return;
    }
    if (req.method === "GET" && (url.pathname === "/app" || url.pathname.startsWith("/app/"))) {
      await serveAppFile(req, res, url.pathname);
      return;
    }
    if (url.pathname.startsWith("/api/integrations/") && await integrations.handlePublicApi(req, res, url)) {
      return;
    }
    if (await mcpRoutes.handlePublic(req, res, url)) {
      return;
    }
    if (url.pathname === "/api/app/pair/start" || url.pathname === "/api/app/pair/finish") {
      await handleAppPairing(req, res, url);
      return;
    }
    if (url.pathname === "/api/app/apple-signin") {
      await handleAppleSignIn(req, res);
      return;
    }
    if (url.pathname === "/api/app/sign-out") {
      handleAppSignOut(req, res);
      return;
    }
    // The app's first open and sign-in screen, before there is an account.
    if (await productAnalytics.handleAnonEventApi(req, res, url, { sendJson, readJsonBody })) {
      return;
    }
    // A file download link is its own authorization (project-files/downloads.ts).
    if (projectFileRoutes.serveDownload(req, res, url)) {
      return;
    }
    // So is an artifact's view link, sandboxed off Rudder's origin (artifact-routes.ts).
    if (artifactRoutes.serveView(req, res, url)) {
      return;
    }
    // Anonymized PNG snapshots attached to public GitHub feedback issues.
    if (feedbackRoutes.serveAsset(req, res, url)) {
      return;
    }
    // Zero-setup personal notification webhook (`POST /api/public/notify/<token>`).
    if (notifyPlane.servePublicWebhook(req, res, url)) {
      return;
    }
    if (url.pathname.startsWith("/api/app/")) {
      await handleAppApi(req, res, url);
      return;
    }
    if (url.pathname === "/api/rudder/home" || url.pathname.startsWith("/api/rudder/home/")) {
      await handleHomeApi(req, res, url);
      return;
    }
    renderHome(res);
  } catch (error) {
    const status = error && typeof error === "object" && "status" in error && typeof error.status === "number"
      ? error.status
      : 500;
    console.error(`request error ${req.method} ${req.url} -> ${status}`, error);
    if (status >= 500 && req.url?.startsWith("/api/app/")) {
      // Only the route's shape goes out: ids and query strings stay here.
      const route = routeTemplate(new URL(req.url, "http://x").pathname);
      captureProductEvent(requestAccounts.get(req) ?? "server", "app_error", { route, status, platform: requestPlatform(req) });
    }
    // needsUpdate: the cloud machine runs a Rudder too old for this, and the
    // app offers "Update now" next to the message (homeNeedsUpdate).
    const needsUpdate = error && typeof error === "object" && "needsUpdate" in error && error.needsUpdate === true;
    sendJson(res, status, {
      error: error instanceof Error ? error.message : String(error),
      ...(needsUpdate ? { needsUpdate: true } : {}),
      ...(error instanceof TranscriptUnavailableError ? { transcriptUnavailable: true } : {}),
    });
  }
});

const SAIL_ATTACH_PATH_RE = /^\/api\/rudder\/sail\/([^/]+)\/(worker|attach)$/;
const WORKSPACE_ATTACH_PATH_RE = /^\/api\/rudder\/workspace\/([^/]+)\/(worker|attach)$/;
const HOME_CONTROL_PATH_RE = /^\/api\/rudder\/home\/([^/]+)\/control$/;
const REPLAY_BUFFER_BYTES = 256 * 1024;
const PENDING_INPUT_BYTES = 64 * 1024;
const MAX_SOCKET_BUFFER_BYTES = 1024 * 1024;
// A dead client socket (a laptop that slept) is noticed within two of these.
const SOCKET_PING_MS = 15_000;

type Channel = {
  worker?: WebSocket;
  clients: Set<WebSocket>;
  controller?: WebSocket;
  buffer: Buffer[];
  bufferBytes: number;
  pendingInput: Buffer[];
  pendingInputBytes: number;
  latestResize?: string;
};

type ChannelKind = "sail" | "workspace";

const sailChannels = new Map<string, Channel>();
const workspaceChannels = new Map<string, Channel>();

const wss = new WebSocketServer({
  noServer: true,
  // Compress large terminal redraws (a single Claude frame can be many kB of
  // ANSI). Skip small frames so per-keystroke echoes don't pay the deflate
  // tax.
  perMessageDeflate: {
    threshold: 1024,
    zlibDeflateOptions: { level: 1 },
  },
});

server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
  // Both the attach client and the worker dial into this relay, so both relay
  // hops are accepted sockets that pass through here. Disable Nagle on each so
  // single-keystroke frames forward immediately in both directions.
  if (socket instanceof net.Socket) {
    try { socket.setNoDelay(true); } catch { /* ignore */ }
  }
  try {
    const url = new URL(req.url || "/", baseURL);
    if (builderRelay.upgrade(req, socket, head)) return;
    if (url.pathname === "/api/app/terminal-screen") {
      void (async () => {
        try {
          // Same origin only, on either of this server's names: the iOS and Mac
          // shells load the app from the fly.dev address.
          if (!sameOriginUpgrade(req)) { destroyUpgrade(socket,403);return; }
          const allowed = ["workspace","run","capability","client"];
          if ([...url.searchParams.keys()].some(key=>!allowed.includes(key)) || allowed.some(key=>url.searchParams.getAll(key).length!==1)
            || url.searchParams.get("capability")!=="canonical-screen-text-v1") { destroyUpgrade(socket,400);return; }
          const account=await requireAccount(req);
          const selection={actor:account.accountId,workspaceId:url.searchParams.get("workspace")!,runId:url.searchParams.get("run")!};
          const clientId=url.searchParams.get("client")!;
          if (![selection.workspaceId,selection.runId,clientId].every(value=>value.length>0 && value.length<=256 && !/[\x00-\x1f\x7f]/.test(value))) {destroyUpgrade(socket,400);return;}
          requireHomeRepo(account.accountId,selection.workspaceId);
          wss.handleUpgrade(req,socket,head,ws=>{void canonicalTerminalRelay.attach(selection,clientId,ws).catch(()=>ws.close(4001,"Current terminal custody is unavailable"));});
        } catch { destroyUpgrade(socket,403); }
      })();
      return;
    }
    if (url.pathname === "/api/app/shell") {
      const accountId = shellRelay.redeem(url.searchParams.get("ticket") ?? "");
      if (!accountId) { destroyUpgrade(socket, 401); return; }
      wss.handleUpgrade(req, socket, head, (ws) => { enableSocketLiveness(ws); shellRelay.attach(accountId, ws); });
      return;
    }
    if (url.pathname === "/api/app/chat-watch") {
      const chat = chatWatch.redeem(url.searchParams.get("ticket") ?? "");
      if (!chat) { destroyUpgrade(socket, 401); return; }
      wss.handleUpgrade(req, socket, head, (ws) => { enableSocketLiveness(ws); chatWatch.attach(chat, ws); });
      return;
    }
    const sailMatch = SAIL_ATTACH_PATH_RE.exec(url.pathname);
    if (sailMatch) {
      handleSailUpgrade(req, socket, head, sailMatch[1], sailMatch[2] as "worker" | "attach");
      return;
    }
    const homeControlMatch = HOME_CONTROL_PATH_RE.exec(url.pathname);
    if (homeControlMatch) {
      handleHomeControlUpgrade(req, socket, head, homeControlMatch[1]);
      return;
    }
    const workspaceMatch = WORKSPACE_ATTACH_PATH_RE.exec(url.pathname);
    if (workspaceMatch) {
      handleWorkspaceUpgrade(req, socket, head, workspaceMatch[1], workspaceMatch[2] as "worker" | "attach");
      return;
    }
    destroyUpgrade(socket, 404);
  } catch {
    destroyUpgrade(socket, 500);
  }
});

function handleSailUpgrade(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  sailId: string,
  role: "worker" | "attach",
): void {
  const sailRow = findSailById.get(sailId) as Record<string, unknown> | undefined;
  if (!sailRow) {
    destroyUpgrade(socket, 404);
    return;
  }
  if (String(sailRow.status) === "deleting") {
    destroyUpgrade(socket, 410);
    return;
  }
  if (role === "worker") {
    try {
      requireWorkerBearer(req, sailRow);
    } catch {
      destroyUpgrade(socket, 401);
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => attachWorker("sail", sailId, ws));
    return;
  }
  let auth;
  try {
    auth = requireBearer(req);
  } catch {
    destroyUpgrade(socket, 401);
    return;
  }
  if (String(sailRow.account_id) !== auth.accountId) {
    destroyUpgrade(socket, 403);
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => attachClient("sail", sailId, ws, attachClientId(req)));
}

function handleWorkspaceUpgrade(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  workspaceId: string,
  role: "worker" | "attach",
): void {
  const workspaceRow = findWorkspaceById.get(workspaceId) as Record<string, unknown> | undefined;
  if (!workspaceRow) {
    destroyUpgrade(socket, 404);
    return;
  }
  if (String(workspaceRow.status) === "deleting") {
    destroyUpgrade(socket, 410);
    return;
  }
  if (role === "worker") {
    try {
      requireWorkerBearer(req, workspaceRow);
    } catch {
      destroyUpgrade(socket, 401);
      return;
    }
    const machineId = typeof req.headers["x-rudder-machine-id"] === "string"
      ? req.headers["x-rudder-machine-id"]
      : undefined;
    const expectedMachineId = optionalString(workspaceRow.machine_id);
    if (machineId && expectedMachineId && machineId !== expectedMachineId) {
      destroyUpgrade(socket, 409);
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => attachWorker("workspace", workspaceId, ws));
    return;
  }
  let auth;
  try {
    auth = requireBearer(req);
  } catch {
    destroyUpgrade(socket, 401);
    return;
  }
  if (String(workspaceRow.account_id) !== auth.accountId) {
    destroyUpgrade(socket, 403);
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => attachClient("workspace", workspaceId, ws, attachClientId(req)));
}

function destroyUpgrade(socket: Duplex, status: number): void {
  const reason = status === 401 ? "Unauthorized"
    : status === 403 ? "Forbidden"
    : status === 404 ? "Not Found"
    : status === 409 ? "Conflict"
    : "Internal Server Error";
  try {
    socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  } catch {
    // ignore
  }
  socket.destroy();
}

function channelMap(kind: ChannelKind): Map<string, Channel> {
  return kind === "workspace" ? workspaceChannels : sailChannels;
}

function getChannel(kind: ChannelKind, id: string): Channel {
  const map = channelMap(kind);
  let channel = map.get(id);
  if (!channel) {
    channel = {
      clients: new Set(),
      buffer: [],
      bufferBytes: 0,
      pendingInput: [],
      pendingInputBytes: 0,
    };
    map.set(id, channel);
  }
  return channel;
}

function disposeChannelIfEmpty(kind: ChannelKind, id: string): void {
  const map = channelMap(kind);
  const channel = map.get(id);
  if (!channel) {
    return;
  }
  if (!channel.worker && channel.clients.size === 0) {
    map.delete(id);
  }
}

// A home worker whose hello has `watch` sends its dashboard's output only while
// someone is attached. The value is what it was last told; a worker that is not
// in here (a sail, an older home) streams all the time and is never told.
const toldWatched = new WeakMap<WebSocket, boolean>();

function tellWatched(channel: Channel): void {
  const worker = channel.worker;
  const watched = channel.clients.size > 0;
  if (!isOpen(worker) || !toldWatched.has(worker) || toldWatched.get(worker) === watched) {
    return;
  }
  toldWatched.set(worker, watched);
  if (!watched) {
    // The next viewer gets a new whole picture, never these old frames.
    channel.buffer = [];
    channel.bufferBytes = 0;
  }
  sendSocket(worker, JSON.stringify({ type: "watched", watched }));
}

function isWatchHello(text: string): boolean {
  try {
    const value = JSON.parse(text) as { type?: unknown; watch?: unknown } | null;
    return value?.type === "hello" && value.watch === true;
  } catch {
    return false;
  }
}

function attachWorker(kind: ChannelKind, id: string, ws: WebSocket): void {
  const channel = getChannel(kind, id);
  if (channel.worker && channel.worker.readyState === WebSocket.OPEN) {
    try {
      channel.worker.close(4000, "replaced");
    } catch {
      // ignore
    }
  }
  channel.worker = ws;
  channel.buffer = [];
  channel.bufferBytes = 0;
  enableSocketLiveness(ws);
  flushPendingClientState(channel);
  broadcastStatus(channel, "worker-connected");
  // Deliver any Slack messages that were queued while this sail was asleep.
  if (kind === "sail") {
    flushPendingSlackInputs(id);
  }

  ws.on("message", (data, isBinary) => {
    if (channel.worker !== ws) {
      return;
    }
    // Sent before the worker heard that the last viewer left.
    if (isBinary && toldWatched.get(ws) === false) {
      return;
    }
    if (isBinary && data instanceof Buffer) {
      pushBuffer(channel, data);
      for (const client of channel.clients) {
        sendOutput(client, data);
      }
      return;
    }
    if (data instanceof Buffer) {
      const text = data.toString("utf8");
      if (isWatchHello(text)) {
        toldWatched.set(ws, true);
        tellWatched(channel);
      }
      forwardTextToClients(channel, text);
    }
  });

  ws.on("close", () => {
    if (channel.worker !== ws) {
      return;
    }
    channel.worker = undefined;
    broadcastStatus(channel, "worker-disconnected");
    disposeChannelIfEmpty(kind, id);
  });
  ws.on("error", () => undefined);
}

// Which terminal a client socket is: `rudder cloud` sends one id for its whole
// run, reconnects included.
const clientIds = new WeakMap<WebSocket, string>();

function attachClientId(req: IncomingMessage): string | undefined {
  try {
    const value = new URL(req.url || "/", baseURL).searchParams.get("client") ?? "";
    return /^[A-Za-z0-9_-]{8,64}$/.test(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function attachClient(kind: ChannelKind, id: string, ws: WebSocket, clientId?: string): void {
  const channel = getChannel(kind, id);
  if (clientId) {
    // The same terminal coming back (its laptop slept, the Wi-Fi changed):
    // the socket it left behind is dead even if this relay has not noticed
    // yet. Take its place, control and its buffered input included, instead
    // of watching it read-only until a ping times out.
    for (const previous of channel.clients) {
      if (clientIds.get(previous) !== clientId) {
        continue;
      }
      channel.clients.delete(previous);
      if (channel.controller === previous) {
        channel.controller = undefined;
      }
      try { previous.terminate(); } catch { /* ignore */ }
    }
    clientIds.set(ws, clientId);
  }
  channel.clients.add(ws);
  // One terminal owns input + PTY geometry at a time. A second observer must
  // not steal control merely by connecting: doing so resized the shared PTY to
  // the observer's dimensions and made the original terminal appear frozen.
  // Control moves when the current controller disconnects, or when another
  // terminal asks for it by typing (take-control below).
  const becomesController = !isOpen(channel.controller);
  if (becomesController) {
    channel.controller = ws;
  }
  enableSocketLiveness(ws);
  // Each ping this viewer answers says again that someone is watching, so a
  // home that stopped sending for any reason starts again within one ping.
  ws.on("pong", () => {
    if (channel.clients.has(ws) && channel.worker && toldWatched.get(channel.worker)) {
      sendSocket(channel.worker, JSON.stringify({ type: "watched", watched: true }));
    }
  });
  if (kind === "workspace") {
    touchWorkspaceActivity(id);
  }

  sendSocket(ws, JSON.stringify({
    type: "status",
    state: isOpen(channel.worker) ? "worker-connected" : "worker-waiting",
    control: becomesController ? "active" : "read-only",
  }));
  if (channel.bufferBytes > 0) {
    sendSocket(ws, Buffer.concat(channel.buffer, channel.bufferBytes), true);
  }
  tellWatched(channel);

  ws.on("message", (data, isBinary) => {
    if (channel.controller !== ws) {
      if (!isBinary && data instanceof Buffer && isTakeControlMessage(data.toString("utf8"))) {
        takeControl(channel, ws);
        return;
      }
      sendSocket(ws, JSON.stringify({ type: "status", state: "read-only" }));
      return;
    }
    const worker = channel.worker;
    if (isBinary && data instanceof Buffer) {
      if (isOpen(worker)) {
        sendSocket(worker, data, true);
      } else if (containsNonReplayableInterrupt(data)) {
        // Ctrl+C is an instruction for the LOCAL attach to disconnect while
        // the worker is absent. Replaying it into the next worker boot kills
        // the fresh dashboard immediately. Drop the whole coalesced terminal
        // chunk: bytes typed alongside a disconnect request are not safe to
        // replay into a later process either.
        sendSocket(ws, JSON.stringify({ type: "status", state: "interrupt-dropped" }));
      } else {
        pushPendingInput(channel, data);
        sendSocket(ws, JSON.stringify({ type: "status", state: "input-buffered" }));
      }
      if (kind === "workspace") {
        touchWorkspaceActivity(id);
      }
      return;
    }
    if (data instanceof Buffer) {
      const text = data.toString("utf8");
      if (isResizeMessage(text)) {
        channel.latestResize = text;
      }
      if (isOpen(worker)) {
        sendSocket(worker, text);
      }
    }
  });

  ws.on("close", () => {
    channel.clients.delete(ws);
    tellWatched(channel);
    if (channel.controller === ws) {
      // Buffered input and geometry belong to the controller that produced
      // them. Never hand those bytes to a different terminal after promotion.
      channel.pendingInput = [];
      channel.pendingInputBytes = 0;
      channel.latestResize = undefined;
      channel.controller = Array.from(channel.clients).reverse().find(isOpen);
      if (channel.controller) {
        sendSocket(channel.controller, JSON.stringify({
          type: "status",
          state: "controller-promoted",
          control: "active",
        }));
      }
    }
    disposeChannelIfEmpty(kind, id);
  });
  ws.on("error", () => undefined);
}

/**
 * A read-only terminal the user typed into takes control: its keys used to be
 * dropped while another terminal (often a laptop that slept, whose dead socket
 * keeps control until two pings fail) held it. The terminal giving it up turns
 * read-only and takes it back the same way.
 */
function takeControl(channel: Channel, ws: WebSocket): void {
  const previous = channel.controller;
  channel.controller = ws;
  // Buffered input and geometry belong to the controller that produced them.
  channel.pendingInput = [];
  channel.pendingInputBytes = 0;
  channel.latestResize = undefined;
  if (previous && isOpen(previous)) {
    sendSocket(previous, JSON.stringify({ type: "status", state: "read-only", control: "read-only" }));
  }
  sendSocket(ws, JSON.stringify({ type: "status", state: "controller-promoted", control: "active" }));
}

function isTakeControlMessage(text: string): boolean {
  if (text.length > 64) {
    return false;
  }
  try {
    return (JSON.parse(text) as { type?: unknown }).type === "take-control";
  } catch {
    return false;
  }
}

function containsNonReplayableInterrupt(data: Buffer): boolean {
  return data.includes(0x03) || containsKittyCtrlC(data);
}

function containsKittyCtrlC(data: Buffer): boolean {
  // With the disambiguate-escape-codes flag enabled, Kitty reports Ctrl+C as
  // CSI 99;5u. Accept the optional event-type suffix used when a terminal has
  // additional reporting flags enabled as well.
  return /\x1b\[99;5(?::[123])?u/.test(data.toString("latin1"));
}

function pushBuffer(channel: Channel, chunk: Buffer): void {
  if (chunk.length >= REPLAY_BUFFER_BYTES) {
    channel.buffer = [chunk.subarray(chunk.length - REPLAY_BUFFER_BYTES)];
    channel.bufferBytes = REPLAY_BUFFER_BYTES;
    return;
  }
  channel.buffer.push(chunk);
  channel.bufferBytes += chunk.length;
  while (channel.bufferBytes > REPLAY_BUFFER_BYTES && channel.buffer.length > 0) {
    const dropped = channel.buffer.shift();
    if (dropped) {
      channel.bufferBytes -= dropped.length;
    }
  }
}

function pushPendingInput(channel: Channel, chunk: Buffer): void {
  const remaining = PENDING_INPUT_BYTES - channel.pendingInputBytes;
  if (remaining <= 0) {
    return;
  }
  const accepted = chunk.length <= remaining ? chunk : chunk.subarray(0, remaining);
  channel.pendingInput.push(Buffer.from(accepted));
  channel.pendingInputBytes += accepted.length;
}

function flushPendingClientState(channel: Channel): void {
  const worker = channel.worker;
  if (!isOpen(worker)) {
    return;
  }
  if (channel.latestResize) {
    sendSocket(worker, channel.latestResize);
  }
  for (const chunk of channel.pendingInput) {
    sendSocket(worker, chunk, true);
  }
  channel.pendingInput = [];
  channel.pendingInputBytes = 0;
}

function isResizeMessage(text: string): boolean {
  try {
    const value = JSON.parse(text) as { type?: unknown };
    return value?.type === "resize";
  } catch {
    return false;
  }
}

function isOpen(ws: WebSocket | undefined): ws is WebSocket {
  return Boolean(ws && ws.readyState === WebSocket.OPEN);
}

// Live dashboard output goes out raw, because compressing it for everyone costs
// this one shared CPU too much. A viewer whose link is behind gets it
// compressed (about 10x smaller), or every key would wait behind the backlog.
// `bufferedAmount` cannot tell: the kernel and Fly's edge hold megabytes before
// it moves. So a ping goes out behind the output, and the link is behind when
// SLOW_LINK_BYTES more follow before its pong. After SLOW_LINK_MS the link is
// tried raw again.
const SLOW_LINK_BYTES = 128 * 1024;
const LINK_PING_MS = 250;
const SLOW_LINK_MS = 5 * 60_000;

type ClientLink = { pingedAt: number; waiting: boolean; sentSincePing: number; slowUntil: number };
const clientLinks = new WeakMap<WebSocket, ClientLink>();

function clientLink(ws: WebSocket): ClientLink {
  const known = clientLinks.get(ws);
  if (known) {
    return known;
  }
  const link: ClientLink = { pingedAt: 0, waiting: false, sentSincePing: 0, slowUntil: 0 };
  clientLinks.set(ws, link);
  ws.on("pong", () => { link.waiting = false; });
  return link;
}

function sendOutput(ws: WebSocket, data: Buffer): void {
  // This viewer did not negotiate compression.
  if (!ws.extensions) {
    sendSocket(ws, data, true);
    return;
  }
  const link = clientLink(ws);
  const now = performance.now();
  if (link.slowUntil > now) {
    sendSocket(ws, data, true);
    return;
  }
  if (!sendSocket(ws, data, true, false)) {
    return;
  }
  if (link.waiting) {
    link.sentSincePing += data.length;
    if (link.sentSincePing > SLOW_LINK_BYTES) {
      link.slowUntil = now + SLOW_LINK_MS;
      link.waiting = false;
    }
  } else if (now - link.pingedAt >= LINK_PING_MS) {
    link.pingedAt = now;
    link.waiting = true;
    link.sentSincePing = 0;
    ws.ping();
  }
}

function sendSocket(ws: WebSocket | undefined, data: string | Buffer, binary = false, compress = true): boolean {
  if (!isOpen(ws)) {
    return false;
  }
  if (ws.bufferedAmount > MAX_SOCKET_BUFFER_BYTES) {
    ws.terminate();
    return false;
  }
  if (binary) {
    ws.send(data, { binary: true, compress });
  } else {
    ws.send(data);
  }
  return true;
}

function enableSocketLiveness(ws: WebSocket): void {
  let alive = true;
  ws.on("pong", () => { alive = true; });
  const timer = setInterval(() => {
    if (!alive || ws.readyState !== WebSocket.OPEN) {
      clearInterval(timer);
      if (ws.readyState !== WebSocket.CLOSED) {
        ws.terminate();
      }
      return;
    }
    alive = false;
    try { ws.ping(); } catch { ws.terminate(); }
  }, SOCKET_PING_MS);
  timer.unref?.();
  ws.once("close", () => clearInterval(timer));
}

function forwardTextToClients(channel: Channel, text: string): void {
  for (const client of channel.clients) {
    sendSocket(client, text);
  }
}

function broadcastStatus(channel: Channel, state: string): void {
  const payload = JSON.stringify({ type: "status", state });
  for (const client of channel.clients) {
    sendSocket(client, payload);
  }
}

// Inject text into a live worker's PTY exactly as a `cloud attach` client would.
// The worker supervisor treats binary frames as raw keystrokes, so we send the
// UTF-8 bytes (plus a carriage return to submit) on the worker socket. Returns
// false when no worker is currently connected for that instance.
function sendInputToChannel(kind: ChannelKind, id: string, text: string, submit = true): boolean {
  const channel = channelMap(kind).get(id);
  const worker = channel?.worker;
  if (!channel || !worker || worker.readyState !== WebSocket.OPEN) {
    return false;
  }
  const payload = submit ? `${text}\r` : text;
  worker.send(Buffer.from(payload, "utf8"), { binary: true });
  if (kind === "workspace") {
    touchWorkspaceActivity(id);
  }
  return true;
}

// Read the most recent raw output (with ANSI) buffered for an instance. The
// replay buffer only exists while the worker is connected, so this returns ""
// for paused/dead instances.
function readChannelOutput(kind: ChannelKind, id: string): string {
  const channel = channelMap(kind).get(id);
  if (!channel || channel.buffer.length === 0) {
    return "";
  }
  return Buffer.concat(channel.buffer).toString("utf8");
}

function instanceHasLiveWorker(kind: ChannelKind, id: string): boolean {
  const worker = channelMap(kind).get(id)?.worker;
  return Boolean(worker && worker.readyState === WebSocket.OPEN);
}

function touchWorkspaceActivity(workspaceId: string): void {
  noteHomeUsed(workspaceId);
  const previous = workspaceActivityWrites.get(workspaceId) ?? 0;
  const nowMs = Date.now();
  if (nowMs - previous < 1_000) {
    return;
  }
  workspaceActivityWrites.set(workspaceId, nowMs);
  try {
    const now = new Date().toISOString();
    updateWorkspaceActivity.run({ id: workspaceId, lastActivityAt: now, updatedAt: now });
    // Typing into a repo on the home machine is activity on the home machine:
    // that is what its idle sweep looks at.
    const row = findWorkspaceById.get(workspaceId) as Record<string, unknown> | undefined;
    const homeId = row ? optionalString(row.home_id) : undefined;
    if (homeId && homeId !== workspaceId) {
      noteHomeUsed(homeId);
      updateWorkspaceActivity.run({ id: homeId, lastActivityAt: now, updatedAt: now });
    }
  } catch {
    // ignore
  }
}

const workspaceActivityWrites = new Map<string, number>();

server.listen(port, () => {
  console.log(`rudder cloud listening on ${baseURL}`);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    // A deploy used to cut a phone call off mid-sentence. The call itself
    // stays up at OpenAI and the next server rejoins it (resumeVoiceCalls);
    // here the caller hears why it goes quiet for a few seconds.
    const calls = shutDownVoiceCalls();
    void sleep(calls ? VOICE_RESTART_NOTICE_MS : 0)
      .then(() => persistDatabaseToS3())
      .finally(() => {
        process.exit(signal === "SIGINT" ? 130 : 143);
      });
  });
}

const workspaceIdleMs = Number(process.env.RUDDER_WORKSPACE_IDLE_MS || 30 * 60 * 1000);
const workspaceSweepIntervalMs = Number(process.env.RUDDER_WORKSPACE_SWEEP_MS || 60 * 1000);
if (workspaceIdleMs >= 60 * 1000 && workspaceSweepIntervalMs >= 10 * 1000) {
  const timer = setInterval(() => {
    void sweepIdleWorkspaces().catch(() => undefined);
  }, workspaceSweepIntervalMs);
  timer.unref?.();
}

// ---- Deletion ------------------------------------------------------------
//
// Deleting is a REQUEST that a reaper finishes. The row flips to `deleting`
// at once (so heartbeats, attaches and stop/pause can no longer touch it, and
// a workspace's key is freed for a fresh attach), then the teardown runs:
// machine, volume, snapshot object, row. Any step that fails (Fly busy, the
// volume still detaching, a network blip) leaves the row `deleting` with the
// reason in `delete_error`, and sweepDeletions retries it until it is gone,
// including across a control-plane restart.
const markSailDeleting = database.prepare(`
  update rudder_sails set status = 'deleting', delete_error = null, updated_at = @updatedAt
  where id = @id and account_id = @accountId
`);
const markWorkspaceDeleting = database.prepare(`
  update rudder_workspaces
  set status = 'deleting', workspace_key = @tombstoneKey, delete_error = null, updated_at = @updatedAt
  where id = @id and account_id = @accountId
`);
const listDeletingSails = database.prepare("select * from rudder_sails where status = 'deleting'");
const listDeletingWorkspaces = database.prepare("select * from rudder_workspaces where status = 'deleting'");
const removeSailRow = database.prepare("delete from rudder_sails where id = ? and status = 'deleting'");
const removeWorkspaceRow = database.prepare("delete from rudder_workspaces where id = ? and status = 'deleting'");
const recordSailDeleteError = database.prepare("update rudder_sails set delete_error = ?, updated_at = ? where id = ?");
const recordWorkspaceDeleteError = database.prepare(
  "update rudder_workspaces set delete_error = ?, updated_at = ? where id = ?",
);
const countSnapshotUsers = database.prepare(`
  select (select count(*) from rudder_sails where snapshot_key = @key and id <> @id and status <> 'deleting')
       + (select count(*) from rudder_workspaces where snapshot_key = @key and id <> @id and status <> 'deleting')
    as users
`);
const deleteInFlight = new Set<string>();

type DeletionKind = "sail" | "workspace";

async function requestDeletion(
  kind: DeletionKind,
  id: string,
  accountId: string,
): Promise<{ id: string; kind: DeletionKind; status: "deleted" | "deleting"; error?: string }> {
  const now = new Date().toISOString();
  if (kind === "sail") {
    markSailDeleting.run({ id, accountId, updatedAt: now });
  } else {
    markWorkspaceDeleting.run({ id, accountId, tombstoneKey: `deleted:${id}`, updatedAt: now });
  }
  closeChannel(kind, id);
  if (kind === "workspace") {
    const row = findWorkspaceById.get(id) as Record<string, unknown> | undefined;
    const homeId = row ? optionalString(row.home_id) : undefined;
    if (row && optionalString(row.source_kind) === "home") {
      // Deleting the home machine deletes every repo on it.
      for (const repo of allHomeRepos(id)) {
        markWorkspaceDeleting.run({ id: repo.id, accountId, tombstoneKey: `deleted:${repo.id}`, updatedAt: now });
        closeChannel("workspace", repo.id);
      }
      homeStates.delete(id);
      void builderPool?.destroyForHome(id).catch(() => undefined);
    } else if (homeId) {
      void homeRpc(homeId, "close", { workspaceId: id, removeClone: true }).catch(() => null);
      pushHomeRepos(homeId);
    }
  }
  schedulePersistDatabase();
  // Try to finish now so the caller can say "deleted"; whatever is left is the
  // reaper's. Bounded so a slow Fly never holds the request open.
  const outcome = await Promise.race([
    reapDeletion(kind, id).then((error) => error),
    sleep(20_000).then(() => "still tearing down; the control plane will finish it"),
  ]);
  return outcome
    ? { id, kind, status: "deleting", error: outcome }
    : { id, kind, status: "deleted" };
}

function closeChannel(kind: DeletionKind, id: string): void {
  const channels = kind === "sail" ? sailChannels : workspaceChannels;
  const channel = channels.get(id);
  if (!channel) {
    return;
  }
  for (const ws of [channel.worker, ...channel.clients]) {
    try {
      ws?.close(4410, `${kind} deleted`);
    } catch {
      // already closed
    }
  }
  channels.delete(id);
}

/** Tear one `deleting` row down. Returns the error that stopped it, if any. */
async function reapDeletion(kind: DeletionKind, id: string): Promise<string | undefined> {
  const key = `${kind}:${id}`;
  if (deleteInFlight.has(key)) {
    return "deletion already in progress";
  }
  deleteInFlight.add(key);
  try {
    const row = (kind === "sail" ? findSailById.get(id) : findWorkspaceById.get(id)) as
      | Record<string, unknown>
      | undefined;
    if (!row || String(row.status) !== "deleting") {
      return undefined;
    }
    const machineId = optionalString(row.machine_id);
    const runtime = optionalString(row.runtime) ?? "fly";
    // A BYO VM sail's machine is the user's own: there is nothing of ours to
    // destroy, and its worker is refused from here on (heartbeat 410).
    // An external home's host and disk are the user's too, but the Fly machine
    // and volume it ran on before the switch are still on its row, and with
    // the row gone nothing else would ever free them.
    const ownsMachine = kind === "workspace" || runtime === "fly";
    if (ownsMachine && machineId) {
      if (!flyApiToken || !flyAppName) {
        throw new Error("Fly is not configured; cannot destroy the machine");
      }
      await destroyFlyMachine(machineId);
    }
    const volumeId = kind === "workspace" ? optionalString(row.volume_id) : undefined;
    if (volumeId) {
      await destroyWorkspaceVolume(volumeId);
    }
    // The snapshot carries the repo and the auth that was staged with it, so
    // it goes too -- unless another live row still boots from the same object.
    const snapshotKey = optionalString(row.snapshot_key);
    if (snapshotKey && snapshotBucket) {
      const users = (countSnapshotUsers.get({ key: snapshotKey, id }) as { users: number }).users;
      if (!users) {
        await s3.send(new DeleteObjectCommand({ Bucket: snapshotBucket, Key: snapshotKey }));
      }
    }
    if (kind === "sail") {
      removeSailRow.run(id);
    } else {
      removeWorkspaceRow.run(id);
    }
    schedulePersistDatabase();
    console.log(`deleted ${kind} ${id}`);
    return undefined;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const now = new Date().toISOString();
    if (kind === "sail") {
      recordSailDeleteError.run(message, now, id);
    } else {
      recordWorkspaceDeleteError.run(message, now, id);
    }
    schedulePersistDatabase();
    console.warn(`delete ${kind} ${id} not finished, will retry: ${message}`);
    return message;
  } finally {
    deleteInFlight.delete(key);
  }
}

async function sweepDeletions(): Promise<void> {
  for (const row of listDeletingSails.all() as Record<string, unknown>[]) {
    await reapDeletion("sail", String(row.id));
  }
  for (const row of listDeletingWorkspaces.all() as Record<string, unknown>[]) {
    await reapDeletion("workspace", String(row.id));
  }
  for (const row of listAccountDeletions.all() as Array<{ account_id: string; requested_at: string }>) {
    await reapAccountDeletion(row.account_id, row.requested_at);
  }
}

// ---- Account deletion ------------------------------------------------------
//
// Deleting an account is one transaction that removes everything that can
// sign in or holds a secret (tokens, sessions, provider links, the user row,
// the vault, integrations) and marks every machine and project `deleting`.
// From there the reaper above owns the infrastructure and needs no user row.
// A row in rudder_account_deletions outlives the transaction until the
// account's stored objects are gone too, so a restart in between loses nothing.
database.exec(`
  create table if not exists rudder_account_deletions (
    account_id text primary key,
    requested_at text not null,
    error text
  );
`);
const insertAccountDeletion = database.prepare(
  "insert or replace into rudder_account_deletions (account_id, requested_at, error) values (?, ?, null)",
);
const listAccountDeletions = database.prepare("select account_id, requested_at from rudder_account_deletions");
const recordAccountDeletionError = database.prepare("update rudder_account_deletions set error = ? where account_id = ?");
const removeAccountDeletion = database.prepare("delete from rudder_account_deletions where account_id = ?");
const countAccountDeleting = database.prepare(`
  select (select count(*) from rudder_sails where account_id = @accountId and status = 'deleting')
       + (select count(*) from rudder_workspaces where account_id = @accountId and status = 'deleting')
    as n
`);
// Every row, not the newest 100 the listings show.
const listAccountSailIds = database.prepare("select id from rudder_sails where account_id = ? and status <> 'deleting'");
const listAccountWorkspaceRows = database.prepare(
  "select id, source_kind from rudder_workspaces where account_id = ? and status <> 'deleting'",
);
// Foreign keys are off in this database, so sessions and provider links are
// deleted by name rather than by cascade. An account that signed in with a
// GitHub device code (`github:<id>`) has no user row; these then match nothing.
const accountRowDeletes = [
  "delete from rudder_tokens where account_id = ?",
  "delete from session where userId = ?",
  "delete from account where userId = ?",
  'delete from "user" where id = ?',
  "delete from rudder_digests where account_id = ?",
  "delete from rudder_voice_calls where account_id = ?",
  "delete from rudder_account_prefs where account_id = ?",
  "delete from rudder_agent_visibility where workspace_id in (select id from rudder_workspaces where account_id = ?)",
].map((sql) => database.prepare(sql));

async function deleteAccount(accountId: string): Promise<void> {
  // A machine being started right now would be created after its row was
  // marked; let the start settle first.
  await homeStarts.get(accountId)?.catch(() => undefined);
  const now = new Date().toISOString();
  const revokes: Promise<void>[] = [];
  const removed = database.transaction(() => {
    // First, because it is the one step that can refuse (the only admin of an
    // org other people are in): nothing has changed when it throws.
    const orgIds = orgStore.removeAccount(accountId);
    insertAccountDeletion.run(accountId, now);
    const sails = (listAccountSailIds.all(accountId) as Array<{ id: string }>).map((row) => row.id);
    const workspaces = listAccountWorkspaceRows.all(accountId) as Array<{ id: string; source_kind: string | null }>;
    for (const id of sails) {
      markSailDeleting.run({ id, accountId, updatedAt: now });
    }
    for (const { id } of workspaces) {
      markWorkspaceDeleting.run({ id, accountId, tombstoneKey: `deleted:${id}`, updatedAt: now });
    }
    for (const statement of accountRowDeletes) {
      statement.run(accountId);
    }
    forgetAccountSecrets(database, accountId);
    // Last: each call deletes its rows here, inside the transaction, and
    // revokes the tokens afterwards.
    revokes.push(integrations.removeOwner("account", accountId));
    for (const orgId of orgIds) {
      revokes.push(integrations.removeOwner("org", orgId));
    }
    return { sails, workspaces };
  })();
  forgetAccountInMemory(accountId);
  for (const id of removed.sails) {
    closeChannel("sail", id);
  }
  for (const { id, source_kind } of removed.workspaces) {
    closeChannel("workspace", id);
    if (source_kind === "home") {
      closeHomeControl(id);
      homeStates.delete(id);
      void builderPool?.destroyForHome(id).catch(() => undefined);
    }
  }
  // Written out before the answer, so a restart cannot bring the account back.
  await persistDatabaseToS3();
  await Promise.all(revokes);
  console.log(`deleted account ${accountId}: ${removed.workspaces.length} workspaces and ${removed.sails.length} sails left to the reaper`);
  // The machines and volumes are the reaper's from here; do not hold the
  // request open for Fly.
  void sweepDeletions().catch(() => undefined);
}

function forgetAccountInMemory(accountId: string): void {
  // A pairing code or an approved login still waiting to be collected would
  // hand out a token for the deleted account.
  for (const [code, pairing] of pairings) {
    if (pairing.accountId === accountId) {
      pairings.delete(code);
    }
  }
  for (const login of [...deviceLogins.values()]) {
    if (login.accountId === accountId) {
      forgetDeviceLogin(login);
    }
  }
  for (const key of [...appActiveSeen.keys()]) {
    if (key.startsWith(`${accountId}|`)) {
      appActiveSeen.delete(key);
    }
  }
  for (const map of [phoneGithubLogins, lastPlatform, internalAccounts, homeWakeFailedAt, voiceMints, voiceMemories, digestWakeAt] as Map<string, unknown>[]) {
    map.delete(accountId);
  }
}

/** The objects an account stored, once none of its machines is left to write
 * more. Only what existed when the account was deleted: an account id that
 * signs in again later (a GitHub device-code account keeps its id) starts
 * clean and keeps what it stores from then on.
 * The fabric store (fabric/v1/accounts/<digest>) is not touched: its bucket
 * policy denies this server every delete there. */
async function reapAccountDeletion(accountId: string, requestedAt: string): Promise<void> {
  if ((countAccountDeleting.get({ accountId }) as { n: number }).n > 0) {
    return;
  }
  try {
    const before = new Date(requestedAt);
    if (snapshotBucket) {
      await deleteS3Prefix(s3, snapshotBucket, `snapshots/${accountId}/`, before);
    }
    if (fabricS3 && fabricBucket) {
      const digest = createHash("sha256").update(accountId).digest("hex");
      await deleteS3Prefix(fabricS3, fabricBucket, `cache/v1/accounts/${digest}/`, before);
    }
    removeAccountDeletion.run(accountId);
    schedulePersistDatabase();
    console.log(`deleted account ${accountId}: nothing of it is left`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    recordAccountDeletionError.run(message, accountId);
    console.warn(`delete account ${accountId} not finished, will retry: ${message}`);
  }
}

async function deleteS3Prefix(client: S3Client, bucket: string, prefix: string, before: Date): Promise<void> {
  let page: string | undefined;
  do {
    const listed = await client.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: page }));
    const objects = (listed.Contents ?? [])
      .filter((object) => object.Key && object.LastModified && object.LastModified <= before)
      .map((object) => ({ Key: object.Key! }));
    if (objects.length > 0) {
      const result = await client.send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: objects, Quiet: true } }));
      const failed = result.Errors?.[0];
      if (failed) {
        throw new Error(`could not delete ${failed.Key}: ${failed.Message ?? failed.Code}`);
      }
    }
    page = listed.IsTruncated ? listed.NextContinuationToken : undefined;
  } while (page);
}

const deleteSweepIntervalMs = Number(process.env.RUDDER_DELETE_SWEEP_MS || 30 * 1000);
if (deleteSweepIntervalMs >= 1000) {
  const timer = setInterval(() => {
    void sweepDeletions().catch(() => undefined);
  }, deleteSweepIntervalMs);
  timer.unref?.();
  // Rows left `deleting` by a previous process are finished on boot.
  setTimeout(() => void sweepDeletions().catch(() => undefined), 1000).unref?.();
}

// How stale the busy signal may be and still count: the supervisor heartbeats
// every 30s, so a machine that is alive and busy refreshes it constantly. A
// frozen active_agents > 0 with NO recent heartbeat means the supervisor died
// (or the machine is wedged) — that must NOT keep a dead machine un-stopped
// forever, so the busy exemption requires a fresh heartbeat.
const busyHeartbeatFreshMs = 5 * 60 * 1000;

async function sweepIdleWorkspaces(): Promise<void> {
  if (!flyApiToken || !flyAppName) {
    return;
  }
  const rows = listAllRunningWorkspaces.all() as Record<string, unknown>[];
  const now = Date.now();
  for (const row of rows) {
    const workspace = rowToWorkspace(row);
    if (!workspace.machineId) {
      continue;
    }
    if (Array.from(workspaceChannels.get(workspace.id)?.clients ?? []).some(isOpen)) {
      continue;
    }
    const isHome = workspace.sourceKind === "home";
    // An external host is not ours to stop.
    if (isHome && workspace.hostKind === "external") {
      continue;
    }
    // The home machine is idle only when nobody is attached to ANY of its repos.
    if (isHome && allHomeRepos(workspace.id).some((repo) => Array.from(workspaceChannels.get(repo.id)?.clients ?? []).some(isOpen))) {
      continue;
    }
    // BUSY EXEMPTION: agents are actively working in this machine (reported by
    // the worker, not guessed from user activity). Stopping it would kill live
    // cloud sessions the moment the user's laptop disconnected for longer than
    // the idle window — the exact opposite of what the workspace is for.
    if ((workspace.activeAgents ?? 0) > 0) {
      const heartbeatMs = Date.parse(workspace.lastHeartbeatAt ?? "");
      if (Number.isFinite(heartbeatMs) && now - heartbeatMs <= busyHeartbeatFreshMs) {
        continue;
      }
    }
    const last = workspace.lastActivityAt ?? workspace.lastHeartbeatAt ?? workspace.updatedAt;
    const lastMs = Date.parse(last);
    // A home only the morning digest woke has nobody to wait for.
    const digestOnly = isHome && digestWakeOver(workspace.id);
    if (!Number.isFinite(lastMs) || (!digestOnly && now - lastMs < (isHome ? homeIdleMs : workspaceIdleMs))) {
      continue;
    }
    try {
      await flyRequest<FlyMachine>(
        `/v1/apps/${encodeURIComponent(flyAppName)}/machines/${encodeURIComponent(workspace.machineId)}/stop`,
        { method: "POST", body: { signal: "SIGTERM", timeout: "10s" } },
      );
      updateWorkspaceMachine.run({
        id: workspace.id,
        status: "stopped",
        machineId: workspace.machineId,
        machineState: "stopping",
        updatedAt: new Date().toISOString(),
      });
      if (isHome) {
        setHomeRepoStatus.run({ homeId: workspace.id, status: "stopped", updatedAt: new Date().toISOString() });
      }
      if (digestOnly) {
        console.log(`[digest] ${workspace.id} stopped: only the digest woke it`);
        // Someone used it while the stop was on its way: bring it straight back.
        if (!digestWakes.delete(workspace.id)) {
          wakeHomeInBackground(workspace.accountId);
        }
      }
    } catch {
      // ignore; will retry next sweep
    }
  }
}

// How long a save waits for more writes to join it. Most requests write only
// bookkeeping (when a token was last used) and take the long window. Sign-ins,
// worker tokens, machine ids and other explicit saves take the short one.
const PERSIST_SOON_MS = 750;
const PERSIST_WINDOW_MS = 15_000;
let persistTimer: NodeJS.Timeout | undefined;
let persistDueAt = 0;
let persistInFlight: Promise<void> | undefined;
// total_changes() as of the last upload S3 accepted. Every write, Better Auth's
// included, goes through this one connection, so an equal count means S3
// already has these rows. Undefined until the first upload.
let persistedChanges: number | undefined;
const countChanges = database.prepare("select total_changes()").pluck();

// S3 holds the only copy of the state, and the first write after boot uploads
// over it. So only a missing object may start empty: any other failure throws,
// which exits before the server listens, and Fly restarts it to try again.
async function restoreDatabaseFromS3(): Promise<void> {
  if (!snapshotBucket || !persistStateToS3) {
    return;
  }
  let buffer: Buffer;
  try {
    const response = await s3.send(new GetObjectCommand({
      Bucket: snapshotBucket,
      Key: stateKey,
    }));
    buffer = await streamToBuffer(response.Body);
  } catch (error) {
    if (error instanceof NoSuchKey) {
      console.log(`rudder cloud state: no ${stateKey} in S3, starting with an empty database`);
      return;
    }
    throw new Error(`rudder cloud state restore failed, refusing to start: could not read ${stateKey} from S3`, { cause: error });
  }
  if (buffer.length === 0) {
    throw new Error(`rudder cloud state restore failed, refusing to start: ${stateKey} in S3 is empty`);
  }
  await fs.writeFile(dbPath, buffer, { mode: 0o600 });
}

function schedulePersistDatabase(withinMs = PERSIST_SOON_MS): void {
  if (!snapshotBucket || !persistStateToS3) {
    return;
  }
  // A pending save only ever moves sooner. Pushing it back let steady traffic
  // hold off the upload forever.
  const dueAt = performance.now() + withinMs;
  if (persistTimer) {
    if (persistDueAt <= dueAt) {
      return;
    }
    clearTimeout(persistTimer);
  }
  persistDueAt = dueAt;
  persistTimer = setTimeout(() => {
    persistTimer = undefined;
    void persistDatabaseToS3();
  }, withinMs);
  persistTimer.unref?.();
}

async function persistDatabaseToS3(): Promise<void> {
  if (!snapshotBucket || !persistStateToS3) {
    return;
  }
  // A running upload may have read the file before the caller's write. Wait for
  // it, then upload whatever it missed.
  while (persistInFlight) {
    await persistInFlight;
  }
  if (countChanges.get() === persistedChanges) {
    return;
  }
  persistInFlight = uploadDatabase().finally(() => {
    persistInFlight = undefined;
  });
  await persistInFlight;
}

async function uploadDatabase(): Promise<void> {
  try {
    // Counted before the read, so a write during the upload stays unsaved.
    const changes = countChanges.get() as number;
    database.pragma("wal_checkpoint(FULL)");
    const body = await fs.readFile(dbPath);
    await s3.send(new PutObjectCommand({
      Bucket: snapshotBucket,
      Key: stateKey,
      Body: body,
      ContentType: "application/vnd.sqlite3",
      ServerSideEncryption: "AES256",
    }));
    persistedChanges = changes;
  } catch (error) {
    console.warn(`rudder cloud state persist failed: ${error instanceof Error ? error.message : String(error)}`);
    schedulePersistDatabase(PERSIST_WINDOW_MS);
  }
}

async function streamToBuffer(body: unknown): Promise<Buffer> {
  if (Buffer.isBuffer(body)) {
    return body;
  }
  if (body instanceof Uint8Array) {
    return Buffer.from(body);
  }
  if (body instanceof Readable || (body && typeof body === "object" && Symbol.asyncIterator in body)) {
    const chunks: Buffer[] = [];
    for await (const chunk of body as AsyncIterable<Buffer | Uint8Array | string>) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  }
  if (body && typeof body === "object" && "transformToByteArray" in body) {
    const bytes = await (body as { transformToByteArray(): Promise<Uint8Array> }).transformToByteArray();
    return Buffer.from(bytes);
  }
  throw new Error("unsupported S3 body type");
}

async function handleCliLoginStart(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = await readJsonBody(req, 16 * 1024).catch(() => ({}));
  pruneDeviceLogins();
  const deviceCode = randomUUID();
  const expiresAt = Date.now() + CLI_LOGIN_TTL_MS;
  let userCode = newCliUserCode();
  while (cliUserCodes.has(userCode)) {
    userCode = newCliUserCode();
  }
  deviceLogins.set(deviceCode, {
    deviceCode,
    expiresAt,
    userCode,
    deviceName: cleanDeviceName(stringField(body, "deviceName")),
    client: stringField(body, "client") === "mac" ? "mac" : "cli",
  });
  cliUserCodes.set(userCode, deviceCode);
  // The Mac app's sign-in screen is native, so this is the first the server
  // hears of a new Mac: the sign-in it starts.
  void productAnalytics.captureAnonymous(deviceCode, "signin_started", { platform: deviceLogins.get(deviceCode)!.client });
  const loginBase = publicLoginUrl || `${baseURL}/cli/login`;
  const separator = loginBase.includes("?") ? "&" : "?";
  sendJson(res, 200, {
    deviceCode,
    loginUrl: `${loginBase}${separator}device_code=${encodeURIComponent(deviceCode)}`,
    pollUrl: "/api/cli/login/poll",
    // A signed-in phone can approve this login instead of a browser here.
    userCode,
    approveUrl: `${baseURL}/app/approve?code=${userCode}`,
    interval: 2,
    expiresIn: CLI_LOGIN_TTL_MS / 1000,
  });
}

async function handleCliLoginPoll(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = req.method === "POST" ? await readJsonBody(req) : {};
  const url = new URL(req.url || "/", baseURL);
  const deviceCode = stringField(body, "deviceCode") || url.searchParams.get("device_code") || "";
  const login = deviceLogins.get(deviceCode);
  if (!login || login.expiresAt < Date.now()) {
    sendJson(res, 404, { error: "login expired" });
    return;
  }
  if (login.denied) {
    forgetDeviceLogin(login);
    sendJson(res, 200, { pending: false, denied: true, error: "the sign-in was denied on your phone" });
    return;
  }
  if (!login.token) {
    sendJson(res, 200, { pending: true });
    return;
  }
  forgetDeviceLogin(login);
  if (login.accountId) {
    captureProductEvent(login.accountId, "signed_in", {
      platform: login.client,
      via: login.approvedOnPhone ? "phone" : "browser",
      new_account: !findHomeRow(login.accountId),
    });
  }
  const responseBody: JsonRecord = {
    pending: false,
    token: login.token,
  };
  if (login.accountId) {
    responseBody.accountId = login.accountId;
  }
  if (login.email) {
    responseBody.email = login.email;
  }
  if (login.approvedOnPhone) {
    responseBody.via = "phone";
  }
  sendJson(res, 200, responseBody);
}

async function handleCliGithubToken(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = await readJsonBody(req);
  const githubToken = stringField(body, "token");
  if (!githubToken) {
    throw badRequest("token is required");
  }
  const user = await githubUser(githubToken);
  const issued = issueRudderToken(`github:${user.id}`, user.email ?? `${user.login}@users.noreply.github.com`);
  const responseBody: JsonRecord = {
    token: issued.token,
    accountId: issued.accountId,
    provider: "github",
  };
  if (issued.email) {
    responseBody.email = issued.email;
  }
  sendJson(res, 200, responseBody);
}

function issueRudderToken(accountId: string, email?: string): { token: string; accountId: string; email?: string } {
  const rudderToken = `rdr_${randomBytes(32).toString("base64url")}`;
  const now = new Date().toISOString();
  insertToken.run({
    tokenHash: tokenHash(rudderToken),
    accountId,
    email: email ?? null,
    createdAt: now,
    lastUsedAt: now,
  });
  schedulePersistDatabase();
  return { token: rudderToken, accountId, email };
}

function renderLoginPage(url: URL, res: ServerResponse): void {
  const deviceCode = url.searchParams.get("device_code") || "";
  const providers = configuredProviders();
  const buttons: string[] = [];
  // Without a device code there is no login to finish, so no provider link works.
  if (deviceCode && providers.google) {
    buttons.push(providerButton(
      `/cli/oauth/google/start?device_code=${encodeURIComponent(deviceCode)}`,
      "Continue with Google",
      GOOGLE_ICON_SVG,
    ));
  }
  if (deviceCode && providers.github) {
    buttons.push(providerButton(
      `/cli/oauth/github/start?device_code=${encodeURIComponent(deviceCode)}`,
      "Continue with GitHub",
      GITHUB_ICON_SVG,
    ));
  }
  const cliBlock = deviceCode
    ? `<div class="device">
        Don't want to use a provider above? You can also
        <a href="/cli/github/start?device_code=${escapeHtml(deviceCode)}">sign in with a GitHub device code</a>.
      </div>`
    : `<div class="device">
        Run <code>rudder login</code> from the CLI to start a login session.
      </div>`;
  const noProviders = deviceCode && buttons.length === 0
    ? `<p class="empty">No OAuth providers are configured yet. Use the GitHub device code option below.</p>`
    : "";
  const body = `
    <section class="hero">
      <h1>Sign in.</h1>
      <p class="lede">Connect this browser to Rudder Cloud so the CLI can launch and watch over cloud workers.</p>
      <div class="card">
        ${noProviders}
        ${buttons.join("\n")}
        ${cliBlock}
      </div>
    </section>
  `;
  sendHtml(res, renderShell({ title: "Sign in · Rudder Cloud", body }));
}

function providerButton(href: string, label: string, icon: string): string {
  return `<a class="provider" href="${escapeHtml(href)}"><span class="icon" aria-hidden="true">${icon}</span><span>${escapeHtml(label)}</span></a>`;
}

async function handleCliOAuthStart(url: URL, res: ServerResponse, provider: "google" | "github"): Promise<void> {
  const deviceCode = url.searchParams.get("device_code") || "";
  const login = deviceLogins.get(deviceCode);
  if (!login || login.expiresAt < Date.now()) {
    renderExpiredPage(res);
    return;
  }

  const providers = configuredProviders();
  if (!providers[provider]) {
    sendHtml(res, renderShell({
      title: "Provider unavailable · Rudder Cloud",
      body: `<section class="hero"><h1>Provider unavailable.</h1><p class="lede">${escapeHtml(provider)} login is not configured. Use the GitHub device code option instead.</p></section>`,
    }), 404);
    return;
  }

  const callbackURL = `${baseURL}/cli/approve?device_code=${encodeURIComponent(deviceCode)}`;
  refreshAuthHandler();
  const response = await auth.handler(new Request(`${authBaseURL}/sign-in/social`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: baseURL,
    },
    body: JSON.stringify({
      provider,
      callbackURL,
      // A provider that refuses (the account is not allowed, the user
      // declined) lands on a page that says so, like the app's sign-in.
      errorCallbackURL: `${baseURL}/app/signin-error`,
      disableRedirect: true,
    }),
  }));
  const text = await response.text();
  let parsed: Json = text ? parseJson(text) : null;
  if (!response.ok) {
    const message = responseErrorMessage(parsed) ?? (text || `${response.status} ${response.statusText}`);
    sendHtml(res, renderShell({
      title: "Login failed · Rudder Cloud",
      body: `<section class="hero"><h1>Login failed.</h1><p class="lede">${escapeHtml(message)}</p></section>`,
    }), response.status);
    return;
  }
  const redirectURL = parsed && typeof parsed === "object" && !Array.isArray(parsed) && typeof parsed.url === "string"
    ? parsed.url
    : undefined;
  if (!redirectURL) {
    throw new Error("OAuth provider did not return an authorization URL");
  }
  const responseHeaders = response.headers as Headers & { getSetCookie?: () => string[] };
  for (const cookie of responseHeaders.getSetCookie?.() ?? splitSetCookieHeader(response.headers.get("set-cookie"))) {
    res.setHeader("Set-Cookie", appendHeader(res.getHeader("Set-Cookie"), cookie));
  }
  res.statusCode = 302;
  res.setHeader("Location", redirectURL);
  res.end();
}

const GOOGLE_ICON_SVG = `<svg viewBox="0 0 18 18" xmlns="http://www.w3.org/2000/svg"><path fill="#4285F4" d="M17.64 9.205c0-.639-.057-1.252-.164-1.841H9v3.481h4.844a4.14 4.14 0 0 1-1.796 2.716v2.258h2.908c1.702-1.567 2.684-3.875 2.684-6.614Z"/><path fill="#34A853" d="M9 18c2.43 0 4.467-.806 5.956-2.181l-2.908-2.258c-.806.54-1.836.86-3.048.86-2.344 0-4.328-1.584-5.036-3.711H.957v2.331A8.997 8.997 0 0 0 9 18Z"/><path fill="#FBBC05" d="M3.964 10.71A5.41 5.41 0 0 1 3.68 9c0-.593.102-1.17.284-1.71V4.959H.957A8.996 8.996 0 0 0 0 9c0 1.452.348 2.827.957 4.041l3.007-2.331Z"/><path fill="#EA4335" d="M9 3.58c1.321 0 2.508.454 3.44 1.345l2.582-2.581C13.463.891 11.426 0 9 0A8.997 8.997 0 0 0 .957 4.959L3.964 7.29C4.672 5.163 6.656 3.58 9 3.58Z"/></svg>`;
const GITHUB_ICON_SVG = `<svg viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg" fill="currentColor"><path fill-rule="evenodd" d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0 0 16 8c0-4.42-3.58-8-8-8Z"/></svg>`;

const BRAND_SVG = `<svg viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><rect x="6" y="6" width="52" height="52" rx="12" fill="#fff"/><rect x="6" y="6" width="52" height="52" rx="12" fill="none" stroke="#111" stroke-width="3"/><path d="M18 20h12c8 0 13 4 13 11s-5 11-13 11h-6v9h-6V20Zm6 6v10h6c4 0 7-2 7-5s-3-5-7-5h-6Z" fill="#111"/><path d="M39 42l8 9" stroke="#111" stroke-width="6" stroke-linecap="round"/></svg>`;

function renderShell(options: { title: string; body: string; footer?: string; brand?: string }): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <meta name="theme-color" content="#ffffff">
    <title>${escapeHtml(options.title)}</title>
    <link rel="icon" href="https://rudder.exla.ai/favicon.svg" type="image/svg+xml">
    <style>
      :root { color:#111; background:#fff; font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; font-weight:300; }
      * { box-sizing: border-box; }
      body { margin:0; background:#fff; color:#111; min-height:100vh; }
      a { color:inherit; text-decoration-thickness:1px; text-underline-offset:4px; }
      .page { max-width: 1100px; margin: 0 auto; padding: 32px 24px 72px; }
      header { display:flex; align-items:center; justify-content:space-between; gap:24px; padding-bottom: 64px; }
      .brand { display:inline-flex; align-items:center; gap:12px; font-size:15px; text-decoration:none; color:#111; }
      .brand svg { width:28px; height:28px; }
      nav { display:flex; gap:18px; color:#555; font-size:14px; }
      nav a { color:#555; }
      h1 { margin:0; font-size: clamp(44px, 7vw, 88px); line-height:0.94; font-weight:300; letter-spacing:0; }
      .lede { margin: 28px 0 0; max-width: 620px; font-size: clamp(17px, 1.6vw, 21px); line-height:1.45; color:#333; font-weight:300; }
      .card { margin-top: 38px; max-width: 460px; border:1px solid #111; background:#fff; padding: 22px; box-shadow: 12px 12px 0 #111; }
      .provider { display:flex; align-items:center; gap:14px; width:100%; border:1px solid #111; background:#fff; color:#111; padding: 12px 14px; font:inherit; font-size:15px; cursor:pointer; text-decoration:none; transition: background .12s ease, color .12s ease; }
      .provider + .provider { margin-top: 10px; }
      .provider:hover, .provider:focus-visible { background:#111; color:#fff; outline:none; }
      .provider .icon { width:20px; height:20px; flex-shrink:0; display:inline-flex; align-items:center; justify-content:center; }
      .provider .icon svg { width:100%; height:100%; }
      .device { margin-top: 22px; padding-top: 18px; border-top: 1px dashed #111; color:#555; font-size: 14px; line-height:1.55; }
      .device code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; background:#f2f2f2; padding: 1px 6px; }
      .device a { color:#111; }
      .empty { color:#555; font-size:15px; line-height:1.5; margin: 0 0 14px; }
      .code-display { font: 600 32px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; letter-spacing: 6px; margin: 20px 0 6px; }
      .muted { color:#666; font-size:14px; line-height:1.55; }
      .pill { display:inline-block; padding: 6px 10px; border:1px solid #111; font:600 12px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; text-transform:uppercase; letter-spacing:1px; }
      .btn-primary { display:inline-block; margin-top: 18px; border: 1px solid #111; background:#111; color:#fff; padding: 10px 14px; font:inherit; font-size:14px; text-decoration:none; }
      .btn-primary:hover { background:#fff; color:#111; }
      code.kbd { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; background:#f2f2f2; padding: 2px 6px; }
      footer { margin-top: 56px; padding-top: 22px; border-top: 1px solid #ddd; color:#666; font-size: 13px; line-height:1.55; max-width: 620px; }
      @media (max-width: 640px) {
        header { padding-bottom: 36px; }
        .card { box-shadow: 8px 8px 0 #111; padding: 18px; }
        .code-display { font-size: 26px; letter-spacing: 4px; }
      }
    </style>
  </head>
  <body>
    <div class="page">
      <header>
        <a class="brand" href="https://rudder.exla.ai">${BRAND_SVG}<span>${escapeHtml(options.brand ?? "Rudder Cloud")}</span></a>
        <nav>
          <a href="https://rudder.exla.ai">rudder.exla.ai</a>
          <a href="https://github.com/exla-ai/rudder">GitHub</a>
        </nav>
      </header>
      <main>${options.body}</main>
      <footer>${options.footer ?? "You can close this tab once the CLI says you're signed in. Rudder Cloud uses Better Auth for OAuth, and your provider tokens stay on this server."}</footer>
    </div>
  </body>
</html>`;
}

function renderGithubAppSetup(url: URL, res: ServerResponse): void {
  const org = url.searchParams.get("org")?.trim();
  const state = createSetupState();
  const action = org
    ? `https://github.com/organizations/${encodeURIComponent(org)}/settings/apps/new?state=${encodeURIComponent(state)}`
    : `https://github.com/settings/apps/new?state=${encodeURIComponent(state)}`;
  const manifest = {
    name: org ? `Rudder Cloud (${org})` : "Rudder Cloud",
    url: "https://rudder.exla.ai",
    hook_attributes: {
      url: `${baseURL}/api/github/events`,
      active: false,
    },
    redirect_url: `${baseURL}/setup/github/callback`,
    callback_urls: [
      `${authBaseURL}/callback/github`,
    ],
    setup_url: `${baseURL}/setup/github`,
    description: "Rudder Cloud login and coding-agent orchestration.",
    // Sign-in for everyone: GitHub lets only the owning account authorize a
    // private app. Email addresses lets Better Auth read /user/emails, the only
    // source of an email for people who hide theirs on their profile.
    public: true,
    request_oauth_on_install: false,
    default_permissions: { emails: "read" },
    default_events: [],
  };
  sendHtml(res, renderShell({
    title: "Set up GitHub OAuth · Rudder Cloud",
    body: `
      <section class="hero">
        <h1>GitHub OAuth.</h1>
        <p class="lede">This creates a GitHub App from a manifest and stores its OAuth client ID and secret in Rudder Cloud's persisted state.</p>
        <div class="card">
          <p class="muted" style="margin-top:0">Callback URL</p>
          <p><code class="kbd">${escapeHtml(`${authBaseURL}/callback/github`)}</code></p>
          <form action="${escapeHtml(action)}" method="post" style="margin-top:18px">
            <input type="hidden" name="manifest" value="${escapeHtml(JSON.stringify(manifest))}">
            <button class="btn-primary" type="submit">Create GitHub App</button>
          </form>
        </div>
      </section>
    `,
  }));
}

async function handleGithubAppSetupCallback(url: URL, res: ServerResponse): Promise<void> {
  const code = url.searchParams.get("code") || "";
  const state = url.searchParams.get("state") || "";
  if (!code || !verifySetupState(state)) {
    sendHtml(res, renderShell({
      title: "Setup expired · Rudder Cloud",
      body: `<section class="hero"><h1>Setup expired.</h1><p class="lede">Open <code class="kbd">/setup/github</code> and try again.</p></section>`,
    }), 400);
    return;
  }
  const app = await githubManifestConversion(code);
  const clientId = typeof app.client_id === "string" ? app.client_id : undefined;
  const clientSecret = typeof app.client_secret === "string" ? app.client_secret : undefined;
  if (!clientId || !clientSecret) {
    throw new Error("GitHub manifest conversion did not return OAuth client credentials");
  }
  setSetting("github_client_id", clientId);
  setSetting("github_client_secret", clientSecret);
  refreshAuthHandler(true);
  await persistDatabaseToS3();
  sendHtml(res, renderShell({
    title: "GitHub OAuth ready · Rudder Cloud",
    body: `
      <section class="hero">
        <h1>All set.</h1>
        <p class="lede">Rudder Cloud saved the GitHub App OAuth credentials. The sign-in page can now show the GitHub button.</p>
        <div class="card">
          <p class="muted" style="margin-top:0">Next</p>
          <p><a class="btn-primary" href="/cli/login">Go to sign in</a></p>
          <div class="device"><a href="/health">Check health</a></div>
        </div>
      </section>
    `,
  }));
}

async function handleOAuthCredentialSetup(
  req: IncomingMessage,
  res: ServerResponse,
  provider: "github" | "google",
): Promise<void> {
  const authContext = requireBearer(req);
  requireAdmin(authContext);
  const body = await readJsonBody(req);
  const clientId = stringField(body, "clientId") || stringField(body, "client_id");
  const clientSecret = stringField(body, "clientSecret") || stringField(body, "client_secret");
  if (!clientId || !clientSecret) {
    throw badRequest("clientId and clientSecret are required");
  }
  setSetting(`${provider}_client_id`, clientId.trim());
  setSetting(`${provider}_client_secret`, clientSecret.trim());
  refreshAuthHandler(true);
  await persistDatabaseToS3();
  sendJson(res, 200, {
    ok: true,
    provider,
    auth: configuredProviders(),
  });
}

async function handleCliGithubStart(url: URL, res: ServerResponse): Promise<void> {
  const deviceCode = url.searchParams.get("device_code") || "";
  const login = deviceLogins.get(deviceCode);
  if (!login || login.expiresAt < Date.now()) {
    renderExpiredPage(res);
    return;
  }
  const existing = githubBrowserLogins.get(deviceCode);
  const githubLogin = existing && existing.expiresAt > Date.now()
    ? existing
    : await startGithubBrowserLogin(deviceCode);
  renderGithubDevicePage(res, deviceCode, githubLogin);
}

async function handleCliGithubWait(url: URL, res: ServerResponse): Promise<void> {
  const deviceCode = url.searchParams.get("device_code") || "";
  const login = deviceLogins.get(deviceCode);
  const githubLogin = githubBrowserLogins.get(deviceCode);
  if (!login || login.expiresAt < Date.now() || !githubLogin || githubLogin.expiresAt < Date.now()) {
    githubBrowserLogins.delete(deviceCode);
    renderExpiredPage(res);
    return;
  }
  if (Date.now() < githubLogin.nextPollAt) {
    renderGithubDevicePage(res, deviceCode, githubLogin);
    return;
  }
  githubLogin.nextPollAt = Date.now() + githubLogin.intervalMs;
  const poll = await githubOAuthRequest<{
    access_token?: string;
    error?: string;
    error_description?: string;
    interval?: number;
  }>("https://github.com/login/oauth/access_token", {
    client_id: githubDeviceClientId,
    device_code: githubLogin.githubDeviceCode,
    grant_type: "urn:ietf:params:oauth:grant-type:device_code",
  });
  if (poll.access_token) {
    const user = await githubUser(poll.access_token);
    const issued = issueRudderToken(`github:${user.id}`, user.email ?? `${user.login}@users.noreply.github.com`);
    login.token = issued.token;
    login.accountId = issued.accountId;
    login.email = issued.email;
    githubBrowserLogins.delete(deviceCode);
    renderSuccessPage(res, login);
    return;
  }
  if (poll.error === "slow_down") {
    githubLogin.intervalMs = Math.max(githubLogin.intervalMs + 5000, (poll.interval ?? 5) * 1000);
    githubLogin.nextPollAt = Date.now() + githubLogin.intervalMs;
  } else if (poll.error && poll.error !== "authorization_pending") {
    githubBrowserLogins.delete(deviceCode);
    sendHtml(res, renderShell({
      title: "GitHub login failed · Rudder Cloud",
      body: `
        <section class="hero">
          <h1>GitHub login failed.</h1>
          <p class="lede">${escapeHtml(poll.error_description || poll.error)}</p>
          <div class="card">
            <p class="muted" style="margin-top:0">Run the CLI again to try once more.</p>
            <p><code class="kbd">rudder login</code></p>
          </div>
        </section>
      `,
    }), 400);
    return;
  }
  renderGithubDevicePage(res, deviceCode, githubLogin);
}

async function startGithubBrowserLogin(deviceCode: string): Promise<GithubBrowserLogin> {
  const start = await githubOAuthRequest<{
    device_code?: string;
    user_code?: string;
    verification_uri?: string;
    verification_uri_complete?: string;
    expires_in?: number;
    interval?: number;
    error?: string;
    error_description?: string;
  }>("https://github.com/login/device/code", {
    client_id: githubDeviceClientId,
    scope: "read:user user:email",
  });
  if (!start.device_code || !start.user_code || !start.verification_uri) {
    throw new Error(start.error_description || start.error || "GitHub device login failed");
  }
  const githubLogin: GithubBrowserLogin = {
    githubDeviceCode: start.device_code,
    userCode: start.user_code,
    verificationUri: start.verification_uri,
    verificationUriComplete: start.verification_uri_complete,
    expiresAt: Date.now() + (start.expires_in ?? 900) * 1000,
    intervalMs: Math.max(1000, (start.interval ?? 5) * 1000),
    nextPollAt: Date.now() + Math.max(1000, (start.interval ?? 5) * 1000),
  };
  githubBrowserLogins.set(deviceCode, githubLogin);
  return githubLogin;
}

async function githubOAuthRequest<T>(url: string, body: Record<string, string>): Promise<T> {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  const parsed = text ? parseJson(text) : null;
  if (!response.ok) {
    throw new Error(responseErrorMessage(parsed) ?? text.trim() ?? `${response.status} ${response.statusText}`);
  }
  return parsed as T;
}

async function githubManifestConversion(code: string): Promise<JsonRecord> {
  const response = await fetch(`https://api.github.com/app-manifests/${encodeURIComponent(code)}/conversions`, {
    method: "POST",
    headers: {
      Accept: "application/vnd.github+json",
      "User-Agent": "rudder-cloud",
      "X-GitHub-Api-Version": "2022-11-28",
    },
  });
  const text = await response.text();
  const parsed = text ? parseJson(text) : null;
  if (!response.ok) {
    throw new Error(responseErrorMessage(parsed) ?? text.trim() ?? `GitHub manifest conversion failed: ${response.status}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("GitHub manifest conversion returned an unexpected response");
  }
  return parsed;
}

function createSetupState(): string {
  const payload = Buffer.from(JSON.stringify({
    exp: Date.now() + 10 * 60 * 1000,
    nonce: randomBytes(16).toString("base64url"),
  })).toString("base64url");
  return `${payload}.${setupStateSignature(payload)}`;
}

function verifySetupState(state: string): boolean {
  const [payload, signature] = state.split(".");
  if (!payload || !signature) {
    return false;
  }
  const expected = setupStateSignature(payload);
  const signatureBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expected);
  if (signatureBuffer.length !== expectedBuffer.length || !timingSafeEqual(signatureBuffer, expectedBuffer)) {
    return false;
  }
  try {
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { exp?: unknown };
    return typeof parsed.exp === "number" && parsed.exp > Date.now();
  } catch {
    return false;
  }
}

function setupStateSignature(payload: string): string {
  return createHmac("sha256", requiredEnv("BETTER_AUTH_SECRET")).update(payload).digest("base64url");
}

function renderGithubDevicePage(res: ServerResponse, deviceCode: string, githubLogin: GithubBrowserLogin): void {
  const href = githubLogin.verificationUriComplete || githubLogin.verificationUri;
  const refreshSec = Math.ceil(githubLogin.intervalMs / 1000);
  const html = renderShell({
    title: "Authorize GitHub · Rudder Cloud",
    body: `
      <section class="hero">
        <h1>Authorize on GitHub.</h1>
        <p class="lede">Open GitHub, paste this code, then come back. This tab will finish on its own.</p>
        <div class="card">
          <span class="pill">Device code</span>
          <div class="code-display">${escapeHtml(githubLogin.userCode)}</div>
          <p class="muted">Waiting for GitHub approval&hellip;</p>
          <a class="btn-primary" href="${escapeHtml(href)}" target="_blank" rel="noreferrer">Open GitHub</a>
          <div class="device">Stuck? Run <code>rudder login</code> again from the CLI.</div>
        </div>
      </section>
    `,
  }).replace(
    "</head>",
    `<meta http-equiv="refresh" content="${refreshSec};url=/cli/github/wait?device_code=${encodeURIComponent(deviceCode)}"></head>`,
  );
  sendHtml(res, html);
}

async function handleCliApprove(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const deviceCode = url.searchParams.get("device_code") || "";
  const login = deviceLogins.get(deviceCode);
  if (!login || login.expiresAt < Date.now()) {
    renderExpiredPage(res);
    return;
  }
  const session = await getBetterAuthSession(req);
  if (!session?.user) {
    renderLoginPage(url, res);
    return;
  }
  // Only bake the email into the (admin-trusted) rdr_ token when it is VERIFIED, so
  // the token path shares the same invariant as requireAdminRequest's session path:
  // an unverified email can never become an admin token. (better-auth is social-only
  // today, but enforce it at the trust boundary rather than relying on that.)
  const verifiedEmail =
    typeof session.user.email === "string" &&
    (session.user as { emailVerified?: unknown }).emailVerified === true
      ? session.user.email
      : undefined;
  const issued = issueRudderToken(
    String(session.user.id || `better-auth:${randomUUID()}`),
    verifiedEmail,
  );
  login.token = issued.token;
  login.accountId = issued.accountId;
  login.email = verifiedEmail;
  renderSuccessPage(res, login);
}

async function handleAdminWorkspaceGc(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
): Promise<void> {
  await requireAdminRequest(req);
  ensureFlyConfigured();
  const dryRun = url.searchParams.get("dry") === "1" || url.searchParams.get("dryRun") === "1";
  const now = new Date().toISOString();
  const workspaceRows = database
    .prepare("select * from rudder_workspaces")
    .all() as Record<string, unknown>[];
  const sailRows = database
    .prepare("select * from rudder_sails")
    .all() as Record<string, unknown>[];

  const reclaimedWorkspaces: { id: string; machineId: string; previousStatus: string }[] = [];
  const reclaimedSails: { id: string; machineId: string; previousStatus: string }[] = [];
  const reclaimedVolumes: { id: string; volumeId: string }[] = [];
  const skipped: { kind: "workspace" | "sail"; id: string; reason: string }[] = [];
  const errors: { kind: "workspace" | "sail"; id: string; error: string }[] = [];

  const update = database.prepare(
    "update rudder_workspaces set status = ?, machine_id = NULL, machine_state = 'destroyed', updated_at = ? where id = ?",
  );
  const clearVolume = database.prepare(
    "update rudder_workspaces set volume_id = NULL, updated_at = ? where id = ?",
  );
  const updateSailRow = database.prepare(
    "update rudder_sails set status = ?, machine_id = NULL, machine_state = 'destroyed', updated_at = ? where id = ?",
  );

  for (const row of workspaceRows) {
    const id = String(row.id);
    const status = String(row.status);
    const machineId = optionalString(row.machine_id);
    if (status === "deleting") {
      skipped.push({ kind: "workspace", id, reason: "being deleted (the delete sweep owns it)" });
      continue;
    }
    if (!machineId) {
      skipped.push({ kind: "workspace", id, reason: "no machineId" });
      continue;
    }
    if (status === "stopped" && !machineId) {
      skipped.push({ kind: "workspace", id, reason: "already stopped" });
      continue;
    }
    try {
      const exists = await flyMachineExists(machineId);
      if (exists) {
        skipped.push({ kind: "workspace", id, reason: "machine still present on Fly" });
        continue;
      }
      reclaimedWorkspaces.push({ id, machineId, previousStatus: status });
      // A home's volume is the user's disk. A home without a machine gets a new
      // one on that volume at its next wake, so only other volumes go.
      const volumeId = optionalString(row.source_kind) === "home" ? undefined : optionalString(row.volume_id);
      if (volumeId) {
        reclaimedVolumes.push({ id, volumeId });
      }
      if (!dryRun) {
        update.run("stopped", now, id);
        if (volumeId) {
          await destroyWorkspaceVolume(volumeId);
          clearVolume.run(now, id);
        }
      }
    } catch (error) {
      errors.push({
        kind: "workspace",
        id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  for (const row of sailRows) {
    const id = String(row.id);
    const status = String(row.status);
    const machineId = optionalString(row.machine_id);
    if (status === "deleting") {
      skipped.push({ kind: "sail", id, reason: "being deleted (the delete sweep owns it)" });
      continue;
    }
    if (!machineId) {
      skipped.push({ kind: "sail", id, reason: "no machineId" });
      continue;
    }
    if (status === "completed" || status === "failed") {
      skipped.push({ kind: "sail", id, reason: `terminal status: ${status}` });
      continue;
    }
    try {
      const exists = await flyMachineExists(machineId);
      if (exists) {
        skipped.push({ kind: "sail", id, reason: "machine still present on Fly" });
        continue;
      }
      reclaimedSails.push({ id, machineId, previousStatus: status });
      if (!dryRun) {
        updateSailRow.run("completed", now, id);
      }
    } catch (error) {
      errors.push({
        kind: "sail",
        id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (!dryRun && (reclaimedWorkspaces.length || reclaimedSails.length)) {
    schedulePersistDatabase();
  }

  sendJson(res, 200, {
    ok: true,
    dryRun,
    reclaimedWorkspaces,
    reclaimedSails,
    reclaimedVolumes,
    skipped,
    errors,
  });
}

async function flyMachineExists(machineId: string): Promise<boolean> {
  const response = await fetch(
    `${flyApiBase}/v1/apps/${encodeURIComponent(flyAppName)}/machines/${encodeURIComponent(machineId)}`,
    {
      method: "GET",
      headers: {
        Authorization: `Bearer ${flyApiToken}`,
        Accept: "application/json",
      },
    },
  );
  if (response.status === 404) {
    return false;
  }
  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Fly API ${response.status}: ${text.trim()}`);
  }
  // 200 means the machine exists, but Fly may still report state "destroyed"
  // for already-deleted machines. Treat destroyed/destroying as gone.
  try {
    const body = (await response.json()) as { state?: string } | null;
    const state = body?.state;
    if (state === "destroyed" || state === "destroying") {
      return false;
    }
  } catch {
    // fall through: assume exists
  }
  return true;
}

async function requireAdminRequest(req: IncomingMessage): Promise<void> {
  const adminToken = process.env.RUDDER_ADMIN_TOKEN || "";
  const authHeader = req.headers.authorization || "";
  const bearer = authHeader.startsWith("Bearer ")
    ? authHeader.slice("Bearer ".length).trim()
    : "";
  if (adminToken && bearer && timingSafeEqualString(bearer, adminToken)) {
    return;
  }
  // Fallback: admin-email rudder bearer token.
  if (bearer.startsWith("rdr_")) {
    const ctx = requireBearer(req);
    requireAdmin(ctx);
    return;
  }
  // Fallback: better-auth session cookie from an admin email. The email must be
  // verified — an unverified provider email must never satisfy the admin check.
  const session = await getBetterAuthSession(req);
  const email = typeof session?.user?.email === "string" ? session.user.email.toLowerCase() : undefined;
  const emailVerified = (session?.user as { emailVerified?: unknown } | undefined)?.emailVerified === true;
  if (email && emailVerified && adminEmails.has(email)) {
    return;
  }
  throw unauthorized();
}

function timingSafeEqualString(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) {
    return false;
  }
  return timingSafeEqual(ba, bb);
}

async function handleSailApi(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const heartbeatMatch = url.pathname.match(/^\/api\/rudder\/sail\/([^/]+)\/heartbeat$/);
  if (req.method === "POST" && heartbeatMatch) {
    await handleWorkerHeartbeat(req, res, heartbeatMatch[1]);
    return;
  }

  const workerSecretsMatch = url.pathname.match(/^\/api\/rudder\/sail\/([^/]+)\/secrets$/);
  if (req.method === "GET" && workerSecretsMatch) {
    await handleWorkerSecrets(req, res, findSailById.get(workerSecretsMatch[1]) as Record<string, unknown> | undefined);
    return;
  }

  const authContext = requireBearer(req);
  if (req.method === "GET" && url.pathname === "/api/rudder/sail") {
    await refreshAccountSails(authContext.accountId);
    sendJson(res, 200, { sails: listAccountSails(authContext.accountId) });
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/rudder/sail/launch") {
    const body = await readJsonBody(req, MAX_SNAPSHOT_BODY_BYTES);
    const sail = await createSail(authContext.accountId, body);
    sendJson(res, 200, sail);
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/rudder/sail/onload") {
    const body = await readJsonBody(req, MAX_SNAPSHOT_BODY_BYTES);
    const sail = await createSail(authContext.accountId, body, stringField(body, "runId"));
    sendJson(res, 200, sail);
    return;
  }
  const bootstrapMatch = url.pathname.match(/^\/api\/rudder\/sail\/([^/]+)\/bootstrap$/);
  if (req.method === "POST" && bootstrapMatch) {
    const sail = getAccountSail(bootstrapMatch[1], authContext.accountId);
    if (!sail) {
      sendJson(res, 404, { error: "sail not found" });
      return;
    }
    const next = await refreshByoVmBootstrap(sail, authContext.accountId);
    sendJson(res, 200, next);
    return;
  }
  const inputMatch = url.pathname.match(/^\/api\/rudder\/sail\/([^/]+)\/input$/);
  if (req.method === "POST" && inputMatch) {
    const sail = getAccountSail(inputMatch[1], authContext.accountId);
    if (!sail) {
      sendJson(res, 404, { error: "sail not found" });
      return;
    }
    const body = await readJsonBody(req);
    const text = stringField(body, "text");
    if (typeof text !== "string" || text.length === 0) {
      sendJson(res, 400, { error: "text is required" });
      return;
    }
    const submit = body && typeof body === "object" && !Array.isArray(body) && body.submit === false ? false : true;
    const delivered = sendInputToChannel("sail", sail.id, text, submit);
    sendJson(res, delivered ? 200 : 409, delivered
      ? { delivered: true }
      : { delivered: false, error: "instance is not connected" });
    return;
  }
  const outputMatch = url.pathname.match(/^\/api\/rudder\/sail\/([^/]+)\/output$/);
  if (req.method === "GET" && outputMatch) {
    const sail = getAccountSail(outputMatch[1], authContext.accountId);
    if (!sail) {
      sendJson(res, 404, { error: "sail not found" });
      return;
    }
    sendJson(res, 200, {
      id: sail.id,
      connected: instanceHasLiveWorker("sail", sail.id),
      output: readChannelOutput("sail", sail.id),
    });
    return;
  }
  const deleteMatch = url.pathname.match(/^\/api\/rudder\/sail\/([^/]+)(?:\/delete)?$/);
  if (deleteMatch && (req.method === "DELETE" || (req.method === "POST" && url.pathname.endsWith("/delete")))) {
    const sail = getAccountSail(deleteMatch[1], authContext.accountId);
    if (!sail) {
      sendJson(res, 404, { error: "sail not found" });
      return;
    }
    sendJson(res, 200, await requestDeletion("sail", sail.id, authContext.accountId));
    return;
  }
  const match = url.pathname.match(/^\/api\/rudder\/sail\/([^/]+)\/(pause|resume|onload|stop)$/);
  if (req.method === "POST" && match) {
    const sail = getAccountSail(match[1], authContext.accountId);
    if (!sail) {
      sendJson(res, 404, { error: "sail not found" });
      return;
    }
    if (sail.status === "deleting") {
      sendJson(res, 409, { error: "sail is being deleted" });
      return;
    }
    const next = await mutateSail(sail, authContext.accountId, match[2]);
    sendJson(res, 200, next);
    return;
  }
  sendJson(res, 404, { error: "not found" });
}

function parseSecretItem(body: Json): SecretItemInput {
  const record = (body && typeof body === "object" && !Array.isArray(body) ? body : {}) as JsonRecord;
  const name = typeof record.name === "string" ? record.name.trim() : "";
  const kind = record.kind === "file" ? "file" : record.kind === "env" ? "env" : undefined;
  const valueBase64 = typeof record.valueBase64 === "string" ? record.valueBase64 : "";
  if (!name || !kind || !valueBase64) {
    throw new SecretsVaultError(400, "name, kind (env|file) and valueBase64 are required");
  }
  return {
    name,
    kind,
    filePath: typeof record.filePath === "string" ? record.filePath : undefined,
    value: Buffer.from(valueBase64, "base64"),
    source: typeof record.source === "string" ? record.source : undefined,
  };
}

const MAX_SECRETS_BULK_BODY_BYTES = 64 * 1024 * 1024;

async function handleSecretsApi(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const authContext = requireBearer(req);
  if (req.method === "GET" && url.pathname === "/api/rudder/secrets") {
    const { secrets, version } = secretsVault().list(authContext.accountId);
    sendJson(res, 200, { secrets: secrets as unknown as Json, secretsVersion: version });
    return;
  }
  if (req.method === "PUT" && url.pathname === "/api/rudder/secrets/item") {
    const body = await readJsonBody(req, 4 * 1024 * 1024);
    const saved = secretsVault().put(authContext.accountId, parseSecretItem(body));
    // Persist immediately: a secret acknowledged to the client must survive a
    // control-plane crash, not wait out the save window.
    await persistDatabaseToS3();
    sendJson(res, 200, { ok: true, secret: saved as unknown as Json });
    return;
  }
  if (req.method === "DELETE" && url.pathname === "/api/rudder/secrets/item") {
    const name = (url.searchParams.get("name") || "").trim();
    if (!name) {
      sendJson(res, 400, { error: "name is required" });
      return;
    }
    const removed = secretsVault().remove(authContext.accountId, name);
    await persistDatabaseToS3();
    sendJson(res, removed ? 200 : 404, removed ? { ok: true } : { error: "secret not found" });
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/rudder/secrets/bulk") {
    const body = await readJsonBody(req, MAX_SECRETS_BULK_BODY_BYTES);
    const items = body && typeof body === "object" && !Array.isArray(body) && Array.isArray((body as JsonRecord).items)
      ? ((body as JsonRecord).items as Json[])
      : [];
    const results: Json[] = [];
    for (const item of items) {
      try {
        const saved = secretsVault().put(authContext.accountId, parseSecretItem(item));
        results.push({ name: saved.name, ok: true });
      } catch (error) {
        const parsedName = item && typeof item === "object" && !Array.isArray(item) && typeof (item as JsonRecord).name === "string"
          ? String((item as JsonRecord).name)
          : "<invalid>";
        results.push({
          name: parsedName,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    await persistDatabaseToS3();
    sendJson(res, 200, { results });
    return;
  }
  sendJson(res, 404, { error: "not found" });
}

// Worker-authenticated secrets fetch: the supervisor calls this at every boot
// (rootfs is ephemeral) with its rdrw_ bearer, before spawning the agent.
// Secret values are deliberately NOT placed in Fly machine env/config, which
// is readable via the Fly API.
async function handleWorkerSecrets(
  req: IncomingMessage,
  res: ServerResponse,
  row: Record<string, unknown> | undefined,
): Promise<void> {
  if (!row) {
    sendJson(res, 404, { error: "not found" });
    return;
  }
  requireWorkerBearer(req, row);
  if (!secretsKeyBase64) {
    // Vault not configured: boot proceeds on legacy snapshot credentials.
    sendJson(res, 200, { version: 0, env: {}, files: [] });
    return;
  }
  sendJson(res, 200, secretsVault().exportForWorker(String(row.account_id)) as unknown as Json);
}

// Burst build pool, called by a home supervisor with its rdrw_ bearer (the
// agents on the home reach it through the supervisor's local broker, never
// with the worker token itself).
//   GET  .../builders                 list this home's builders
//   POST .../builders/lease           { seconds?, holder? } -> grant or 429 busy
//   POST .../builders/<lease>/renew   { seconds? }
//   POST .../builders/<lease>/release
async function handleHomeBuilders(req: IncomingMessage, res: ServerResponse, homeId: string, action: string | undefined): Promise<void> {
  const row = findWorkspaceById.get(homeId) as Record<string, unknown> | undefined;
  if (!row || optionalString(row.source_kind) !== "home" || optionalString(row.status) === "deleting") {
    sendJson(res, 404, { error: "not found" });
    return;
  }
  requireWorkerBearer(req, row);
  const pool = builderPool;
  if (!pool) {
    sendJson(res, 404, { error: "the build pool is not enabled" });
    return;
  }
  if (req.method === "GET" && action === undefined) {
    sendJson(res, 200, { policy: { maxPerHome: pool.policy.maxPerHome, cpus: pool.policy.cpus, memoryMb: pool.policy.memoryMb, idleSeconds: pool.policy.idleSeconds }, builders: pool.list(homeId) as unknown as Json });
    return;
  }
  if (req.method !== "POST" || action === undefined) {
    sendJson(res, 405, { error: "method not allowed" });
    return;
  }
  const body = await readJsonBody(req, 16 * 1024);
  const input = body && typeof body === "object" && !Array.isArray(body) ? body as JsonRecord : {};
  const seconds = typeof input.seconds === "number" && Number.isFinite(input.seconds) ? input.seconds : undefined;
  if (action === "lease") {
    const { cacheKey } = input;
    if (cacheKey !== undefined && (typeof cacheKey !== "string" || !/^[0-9a-f]{64}$/.test(cacheKey))) {
      sendJson(res, 400, { error: "cacheKey must be a lowercase SHA-256 digest" });
      return;
    }
    try {
      const result = await pool.lease(
        { id: homeId, accountId: String(row.account_id), region: optionalString(row.region) || flyRegion },
        { seconds, holder: typeof input.holder === "string" ? input.holder : undefined, cacheKey },
      );
      if (result.kind === "busy") {
        telemetry.recordBuilderLease("busy");
        res.setHeader("retry-after", String(result.retryAfterSeconds));
        sendJson(res, 429, { error: `all ${result.builders} builders are busy`, retryAfterSeconds: result.retryAfterSeconds });
        return;
      }
      telemetry.recordBuilderLease("granted", result.warm);
      sendJson(res, 200, result as unknown as Json);
    } catch (error) {
      telemetry.recordBuilderLease("failed");
      sendJson(res, error instanceof BuilderPoolError ? error.status : 500, { error: error instanceof Error ? error.message : String(error) });
    }
    return;
  }
  const [leaseId, verb] = action.split("/");
  if (verb === "renew") {
    const renewed = pool.renew(homeId, leaseId, seconds);
    sendJson(res, renewed ? 200 : 404, renewed ?? { error: "lease not found or expired" });
    return;
  }
  sendJson(res, pool.release(homeId, leaseId) ? 200 : 404, { ok: true });
}

async function handleWorkspaceApi(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const workerSecretsMatch = url.pathname.match(/^\/api\/rudder\/workspace\/([^/]+)\/secrets$/);
  if (req.method === "GET" && workerSecretsMatch) {
    await handleWorkerSecrets(req, res, findWorkspaceById.get(workerSecretsMatch[1]) as Record<string, unknown> | undefined);
    return;
  }

  const heartbeatMatch = url.pathname.match(/^\/api\/rudder\/workspace\/([^/]+)\/heartbeat$/);
  if (req.method === "POST" && heartbeatMatch) {
    await handleWorkspaceHeartbeat(req, res, heartbeatMatch[1]);
    return;
  }

  const buildersMatch = url.pathname.match(/^\/api\/rudder\/workspace\/([^/]+)\/builders(?:\/(lease|[^/]+\/(?:renew|release)))?$/);
  if (buildersMatch) {
    await handleHomeBuilders(req, res, buildersMatch[1], buildersMatch[2]);
    return;
  }

  const snapshotUrlMatch = url.pathname.match(/^\/api\/rudder\/workspace\/([^/]+)\/snapshot-url$/);
  if (req.method === "GET" && snapshotUrlMatch) {
    await handleWorkspaceSnapshotUrl(req, res, snapshotUrlMatch[1]);
    return;
  }

  const authContext = requireBearer(req);
  if (req.method === "GET" && url.pathname === "/api/rudder/workspace") {
    sendJson(res, 200, {
      // The app's "All agents" project is not one to list or attach to.
      workspaces: listAccountWorkspaces(authContext.accountId).filter((row) => !isCoordinatorRow(row)).map(annotateWorkspaceClients),
    });
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/rudder/workspace/lookup") {
    const repo = url.searchParams.get("repo");
    const key = repo && REPO_SLUG_RE.test(repo.trim().replace(/\.git$/, ""))
      ? workspaceKeyForRepo(repo.trim().replace(/\.git$/, ""))
      : url.searchParams.get("key");
    if (!key) {
      sendJson(res, 400, { error: "key or repo is required" });
      return;
    }
    const row = findWorkspaceByKey.get(authContext.accountId, key) as
      | Record<string, unknown>
      | undefined;
    if (!row) {
      sendJson(res, 404, { error: "workspace not found" });
      return;
    }
    sendJson(res, 200, annotateWorkspaceClients(rowToWorkspace(row)));
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/rudder/workspace/attach") {
    const body = await readJsonBody(req, MAX_SNAPSHOT_BODY_BYTES);
    const result = await ensureWorkspaceForAttach(authContext.accountId, body);
    sendJson(res, 200, result);
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/rudder/workspace/create") {
    const body = await readJsonBody(req, 1024 * 1024);
    const result = await ensureCloneWorkspace(authContext.accountId, body);
    sendJson(res, 200, result);
    return;
  }
  const deleteMatch = url.pathname.match(/^\/api\/rudder\/workspace\/([^/]+)(?:\/delete)?$/);
  if (deleteMatch && (req.method === "DELETE" || (req.method === "POST" && url.pathname.endsWith("/delete")))) {
    const workspace = getAccountWorkspace(deleteMatch[1], authContext.accountId);
    if (!workspace) {
      sendJson(res, 404, { error: "workspace not found" });
      return;
    }
    sendJson(res, 200, await requestDeletion("workspace", workspace.id, authContext.accountId));
    return;
  }
  const stopMatch = url.pathname.match(/^\/api\/rudder\/workspace\/([^/]+)\/(stop|pause|resume)$/);
  if (req.method === "POST" && stopMatch) {
    const workspace = getAccountWorkspace(stopMatch[1], authContext.accountId);
    if (!workspace) {
      sendJson(res, 404, { error: "workspace not found" });
      return;
    }
    if (workspace.status === "deleting") {
      sendJson(res, 409, { error: "workspace is being deleted" });
      return;
    }
    const next = await mutateWorkspace(workspace, stopMatch[2]);
    sendJson(res, 200, next);
    return;
  }
  sendJson(res, 404, { error: "not found" });
}

async function createSail(
  accountId: string,
  body: Json,
  preferredId?: string,
  existingSnapshotKey?: string,
): Promise<Sail> {
  const runtime = sailRuntimeFromBody(body);
  ensureCloudRuntimeConfigured(runtime);
  const now = new Date().toISOString();
  // A preferred id (onload keys sails by the local run id) must be retryable:
  // a handoff whose first attempt died mid-flight leaves a sail row behind,
  // and the retry used to 500 on the id's UNIQUE constraint. If that sail's
  // worker is LIVE, the conversation is already in the cloud — return it
  // instead of cloning it. Otherwise clear the corpse (row + any machine)
  // and launch fresh.
  if (preferredId) {
    const existing = getAccountSail(preferredId, accountId);
    if (existing) {
      if (instanceHasLiveWorker("sail", preferredId)) {
        return existing;
      }
      if (existing.machineId) {
        await destroyFlyMachine(existing.machineId).catch(() => undefined);
      }
      deleteSailRow.run({ id: preferredId, accountId });
    }
  }
  // Slack-launched sails reuse an already-stored snapshot (there is no terminal
  // to upload a fresh one from); everything else uploads as before.
  const snapshot = existingSnapshotKey
    ? { key: existingSnapshotKey }
    : await storeSnapshot(accountId, body);
  const id = preferredId || uniqueSailId(stringField(body, "name"));
  const workerToken = `rdrw_${randomBytes(32).toString("base64url")}`;
  const task = stringField(body, "task");
  const repoName = stringField(body, "repoName");
  const snapshotInput = objectField(body, "snapshot");
  const manifest = snapshotInput ? objectField(snapshotInput, "manifest") : undefined;
  const manifestRepo = manifest ? objectField(manifest, "repo") : undefined;
  const branch = manifestRepo ? stringField(manifestRepo, "branch") : undefined;
  insertSail.run({
    id,
    accountId,
    status: "queued",
    runtime,
    repoName: repoName ?? null,
    task: task ?? null,
    branch: branch ?? null,
    machineId: null,
    machineState: runtime === "byo-vm" ? "bootstrap-pending" : null,
    snapshotKey: snapshot.key,
    manifestJson: JSON.stringify(manifest ?? {}),
    workerTokenHash: tokenHash(workerToken),
    lastHeartbeatAt: null,
    createdAt: now,
    updatedAt: now,
  });

  schedulePersistDatabase();

  // Announce the new instance into the shared Slack channel so it is talk-able
  // from there. Fire-and-forget: a Slack hiccup must never fail a launch.
  void announceSailToSlack(id, task, repoName, runtime);

  if (runtime === "byo-vm") {
    const sail = getAccountSail(id, accountId) ?? {
      id,
      status: "queued",
      runtime,
      repoName,
      task,
      branch,
      machineState: "bootstrap-pending",
      snapshotKey: snapshot.key,
      createdAt: now,
      updatedAt: now,
    };
    return {
      ...sail,
      bootstrapCommand: await byoVmBootstrapCommand({
        sailId: id,
        accountId,
        snapshotKey: snapshot.key,
        workerToken,
        task,
        repoName,
      }),
    };
  }

  const snapshotUrl = await signedSnapshotUrl(snapshot.key);
  const machine = await createFlyMachine({
    sailId: id,
    accountId,
    snapshotUrl,
    workerToken,
    task,
    repoName,
  }).catch((error) => {
    recordStartFailure("sail", id, error);
    throw error;
  });
  const status = flyStateToSailStatus(machine.state);
  updateSail.run({
    id,
    accountId,
    status,
    machineId: machine.id ?? null,
    machineState: machine.state ?? null,
    updatedAt: new Date().toISOString(),
  });
  schedulePersistDatabase();
  return getAccountSail(id, accountId) ?? {
    id,
    status,
    runtime,
    repoName,
    task,
    branch,
    machineId: machine.id,
    machineState: machine.state,
    snapshotKey: snapshot.key,
    createdAt: now,
    updatedAt: now,
  };
}

function uniqueSailId(name?: string): string {
  const base = slugForSailId(name) || `${cloudWord()}-${cloudWord()}`;
  let id = base;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    if (!findSailById.get(id)) {
      return id;
    }
    id = `${base}-${randomBytes(2).toString("hex")}`;
  }
  return `cloud-${randomBytes(5).toString("hex")}`;
}

function slugForSailId(value?: string): string {
  const slug = (value || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 42)
    .replace(/-+$/g, "");
  return slug ? `cloud-${slug}` : "";
}

function cloudWord(): string {
  const words = [
    "amber",
    "atlas",
    "bright",
    "harbor",
    "orbit",
    "rapid",
    "river",
    "signal",
    "silver",
    "summit",
    "swift",
    "wave",
  ];
  return words[randomBytes(1)[0] % words.length] || "cloud";
}

async function storeSnapshot(accountId: string, body: Json): Promise<{ key: string }> {
  ensureS3Configured();
  const snapshot = objectField(body, "snapshot");
  const base64 = snapshot ? stringField(snapshot, "base64") : undefined;
  const contentType = snapshot ? stringField(snapshot, "contentType") || "application/gzip" : "application/gzip";
  if (!base64) {
    throw badRequest("snapshot.base64 is required");
  }
  const buffer = Buffer.from(base64, "base64");
  const key = `snapshots/${accountId}/${new Date().toISOString().slice(0, 10)}/${randomUUID()}.tgz`;
  await s3.send(new PutObjectCommand({
    Bucket: snapshotBucket,
    Key: key,
    Body: buffer,
    ContentType: contentType,
    ServerSideEncryption: "AES256",
  }));
  return { key };
}

async function signedSnapshotUrl(key: string): Promise<string> {
  ensureS3Configured();
  return await getSignedUrl(
    s3,
    new GetObjectCommand({
      Bucket: snapshotBucket,
      Key: key,
    }),
    { expiresIn: 60 * 60 },
  );
}

async function createFlyMachine(params: {
  sailId: string;
  accountId: string;
  snapshotUrl: string;
  workerToken: string;
  task?: string;
  repoName?: string;
}): Promise<FlyMachine> {
  ensureFlyConfigured();
  const machine = await flyRequest<FlyMachine>(`/v1/apps/${encodeURIComponent(flyAppName)}/machines`, {
    method: "POST",
    body: {
      name: flyMachineName("rudder", params.sailId),
      region: flyRegion,
      config: {
        image: flyWorkerImage,
        env: {
          RUDDER_SAIL_ID: params.sailId,
          RUDDER_ACCOUNT_ID: params.accountId,
          RUDDER_CLOUD_URL: baseURL,
          RUDDER_WORKER_TOKEN: params.workerToken,
          RUDDER_SNAPSHOT_URL: params.snapshotUrl,
          RUDDER_TASK: params.task || "",
          RUDDER_REPO_NAME: params.repoName || "",
        },
        guest: {
          cpu_kind: flyWorkerCpuKind,
          cpus: flyWorkerCpus,
          memory_mb: flyWorkerMemoryMb,
        },
        restart: {
          policy: "no",
        },
        auto_destroy: false,
      },
    },
  });
  if (!machine.id) {
    return machine;
  }
  return await startFlyMachine(machine.id, `sail ${params.sailId}`);
}

async function mutateSail(sail: Sail, accountId: string, action: string): Promise<Sail> {
  if (sail.runtime === "fly") {
    return await mutateFlySail(sail, accountId, action);
  }
  if (action === "stop") {
    updateSail.run({
      id: sail.id,
      accountId,
      status: "stopped",
      machineId: sail.machineId ?? null,
      machineState: "stopped",
      updatedAt: new Date().toISOString(),
    });
    return getAccountSail(sail.id, accountId) ?? sail;
  }
  throw badRequest("BYO VM sails cannot be paused or resumed from Rudder Cloud. Stop the worker on your VM, or use stop to mark it stopped.");
}

async function mutateFlySail(sail: Sail, accountId: string, action: string): Promise<Sail> {
  if (!sail.machineId) {
    throw badRequest("sail does not have a Fly machine yet");
  }
  let machine: FlyMachine;
  if (action === "pause") {
    machine = await flyRequest<FlyMachine>(
      `/v1/apps/${encodeURIComponent(flyAppName)}/machines/${encodeURIComponent(sail.machineId)}/suspend`,
      { method: "POST", body: {} },
    );
  } else if (action === "resume" || action === "onload") {
    machine = await flyRequest<FlyMachine>(
      `/v1/apps/${encodeURIComponent(flyAppName)}/machines/${encodeURIComponent(sail.machineId)}/start`,
      { method: "POST", body: {} },
    );
  } else if (action === "stop") {
    machine = await flyRequest<FlyMachine>(
      `/v1/apps/${encodeURIComponent(flyAppName)}/machines/${encodeURIComponent(sail.machineId)}/stop`,
      { method: "POST", body: { signal: "SIGINT", timeout: "10s" } },
    );
  } else {
    throw badRequest(`unsupported sail action: ${action}`);
  }
  updateSail.run({
    id: sail.id,
    accountId,
    status: action === "pause" ? "paused" : flyStateToSailStatus(machine.state),
    machineId: sail.machineId,
    machineState: machine.state ?? null,
    updatedAt: new Date().toISOString(),
  });
  return getAccountSail(sail.id, accountId) ?? sail;
}

async function refreshByoVmBootstrap(sail: Sail, accountId: string): Promise<Sail> {
  if (sail.runtime !== "byo-vm") {
    throw badRequest("bootstrap is only available for BYO VM sails");
  }
  if (!sail.snapshotKey) {
    throw badRequest("sail does not have a snapshot");
  }
  const workerToken = `rdrw_${randomBytes(32).toString("base64url")}`;
  const now = new Date().toISOString();
  updateWorkerToken.run({
    id: sail.id,
    accountId,
    workerTokenHash: tokenHash(workerToken),
    updatedAt: now,
  });
  schedulePersistDatabase();
  const next = getAccountSail(sail.id, accountId) ?? { ...sail, updatedAt: now };
  return {
    ...next,
    bootstrapCommand: await byoVmBootstrapCommand({
      sailId: sail.id,
      accountId,
      snapshotKey: sail.snapshotKey,
      workerToken,
      task: sail.task,
      repoName: sail.repoName,
    }),
  };
}

async function byoVmBootstrapCommand(params: {
  sailId: string;
  accountId: string;
  snapshotKey: string;
  workerToken: string;
  task?: string;
  repoName?: string;
}): Promise<string> {
  const snapshotUrl = await signedSnapshotUrl(params.snapshotKey);
  const env: Array<[string, string]> = [
    ["RUDDER_SAIL_ID", params.sailId],
    ["RUDDER_ACCOUNT_ID", params.accountId],
    ["RUDDER_CLOUD_URL", baseURL],
    ["RUDDER_WORKER_TOKEN", params.workerToken],
    ["RUDDER_SNAPSHOT_URL", snapshotUrl],
    ["RUDDER_TASK", params.task || ""],
    ["RUDDER_REPO_NAME", params.repoName || ""],
  ];
  const armWorkerImage = imageWithTag(flyWorkerImage, "arm64");
  const dockerLines = [
    "docker run --rm",
    ...env.map(([key, value]) => `  -e ${key}=${shellQuote(value)}`),
    "  \"$RUDDER_WORKER_IMAGE\"",
  ];
  const dockerCommand = dockerLines.map((line, index) => index < dockerLines.length - 1 ? `${line} \\` : line).join("\n");
  return [
    `RUDDER_WORKER_IMAGE=${shellQuote(flyWorkerImage)}`,
    "case \"$(uname -m)\" in",
    `  aarch64|arm64) RUDDER_WORKER_IMAGE=${shellQuote(armWorkerImage)} ;;`,
    "esac",
    dockerCommand,
  ].join("\n");
}

async function handleWorkerHeartbeat(req: IncomingMessage, res: ServerResponse, sailId: string): Promise<void> {
  const sailRow = findSailById.get(sailId) as Record<string, unknown> | undefined;
  if (!sailRow) {
    sendJson(res, 404, { error: "sail not found" });
    return;
  }
  requireWorkerBearer(req, sailRow);
  if (String(sailRow.status) === "deleting") {
    sendJson(res, 410, { error: "sail deleted", status: "deleting" });
    return;
  }
  const body = await readJsonBody(req);
  const state = stringField(body, "state");
  const status: SailStatus = state === "completed"
    ? "completed"
    : state === "failed"
      ? "failed"
      : "running";
  const now = new Date().toISOString();
  const previousStatus = String(sailRow.status);
  updateHeartbeat.run({
    id: sailId,
    status,
    machineId: stringField(body, "machineId") ?? null,
    machineState: state || status,
    failureReason: status === "failed" ? heartbeatFailureReason(body) : null,
    lastHeartbeatAt: now,
    updatedAt: now,
  });
  // On the transition into a terminal state, post the final result + a tail of
  // output into the instance's Slack thread.
  if ((status === "completed" || status === "failed") && previousStatus !== status) {
    const threadTs = optionalString(sailRow.slack_thread_ts);
    const icon = status === "completed" ? "✅" : "❌";
    const tail = readChannelOutput("sail", sailId);
    void postToSlack(
      `${icon} *${sailId}* ${status}.${tail ? `\n${formatOutputForSlack(tail)}` : ""}`,
      threadTs,
    );
  }
  sendJson(res, 200, { ok: true, status });
}

// The worker says why it failed when it can ("git clone failed: ..."); an exit
// code alone still beats a bare "failed".
function heartbeatFailureReason(body: Json): string | null {
  const reason = stringField(body, "reason")?.trim();
  if (reason) {
    return reason.slice(0, 2000);
  }
  const exitCode = numberField(body, "exitCode");
  return exitCode === undefined ? null : `worker exited with code ${exitCode}`;
}

function recordStartFailure(kind: "sail" | "workspace", id: string, error: unknown): void {
  const message = (error instanceof Error ? error.message : String(error)).slice(0, 2000);
  const now = new Date().toISOString();
  try {
    if (kind === "sail") {
      markSailFailed.run(message, now, id);
    } else {
      markWorkspaceFailed.run(message, now, id);
    }
    schedulePersistDatabase();
  } catch {
    // the original error is what the caller reports
  }
}

async function refreshAccountSails(accountId: string): Promise<void> {
  const sails = listAccountSails(accountId);
  for (const sail of sails) {
    if (sail.runtime !== "fly" || !flyApiToken || !flyAppName) {
      continue;
    }
    if (sail.status === "completed" || sail.status === "failed") {
      continue;
    }
    if (!sail.machineId) {
      continue;
    }
    if (shouldPauseStaleSail(sail)) {
      await flyRequest<FlyMachine>(
        `/v1/apps/${encodeURIComponent(flyAppName)}/machines/${encodeURIComponent(sail.machineId)}/suspend`,
        { method: "POST", body: {} },
      ).catch(() => null);
      const now = new Date().toISOString();
      updateSail.run({
        id: sail.id,
        accountId,
        status: "paused",
        machineId: sail.machineId,
        machineState: "suspended",
        updatedAt: now,
      });
      continue;
    }
    const machine = await flyRequest<FlyMachine>(
      `/v1/apps/${encodeURIComponent(flyAppName)}/machines/${encodeURIComponent(sail.machineId)}`,
      { method: "GET" },
    ).catch(() => null);
    if (!machine) {
      continue;
    }
    updateSail.run({
      id: sail.id,
      accountId,
      status: flyStateToSailStatus(machine.state),
      machineId: sail.machineId,
      machineState: machine.state ?? null,
      updatedAt: new Date().toISOString(),
    });
  }
}

function shouldPauseStaleSail(sail: Sail): boolean {
  if (sail.status !== "running" || !idlePauseMs || idlePauseMs < 1000) {
    return false;
  }
  const heartbeatOrCreated = sail.lastHeartbeatAt ?? sail.createdAt;
  const lastSeen = Date.parse(heartbeatOrCreated);
  return Number.isFinite(lastSeen) && Date.now() - lastSeen > idlePauseMs;
}

async function ensureWorkspaceForAttach(accountId: string, body: Json): Promise<JsonRecord> {
  ensureCloudRuntimeConfigured("fly");
  const workspaceKey = stringField(body, "workspaceKey");
  if (!workspaceKey || workspaceKey.length < 4 || workspaceKey.length > 128) {
    throw badRequest("workspaceKey is required (4-128 chars)");
  }
  const repoName = stringField(body, "repoName");
  const existingRow = findWorkspaceByKey.get(accountId, workspaceKey) as Record<string, unknown> | undefined;
  if (existingRow) {
    const existing = rowToWorkspace(existingRow);
    return await reuseOrRestartWorkspace(existing, body, repoName);
  }
  return await createWorkspace(accountId, workspaceKey, body, repoName);
}

async function createWorkspace(
  accountId: string,
  workspaceKey: string,
  body: Json,
  repoName: string | undefined,
): Promise<JsonRecord> {
  const region = sanitizeRegion(stringField(body, "region"));
  const snapshot = await storeSnapshot(accountId, body);
  const snapshotFingerprint = stringField(body, "snapshotFingerprint") ?? null;
  const now = new Date().toISOString();
  const id = uniqueWorkspaceId(repoName);
  const workerToken = `rdrw_${randomBytes(32).toString("base64url")}`;
  insertWorkspace.run({
    id,
    accountId,
    workspaceKey,
    repoName: repoName ?? null,
    status: "queued",
    machineId: null,
    machineState: null,
    snapshotKey: snapshot.key,
    snapshotFingerprint,
    region,
    volumeId: null,
    workerTokenHash: tokenHash(workerToken),
    sourceKind: "snapshot",
    repoUrl: null,
    gitRef: null,
    lastActivityAt: now,
    lastHeartbeatAt: null,
    createdAt: now,
    updatedAt: now,
  });
  const regionToUse = region ?? flyRegion;
  const volume = await createWorkspaceVolume(id, regionToUse);
  const volumeId = volume.id;
  updateWorkspaceVolume.run({
    id,
    volumeId: volumeId ?? null,
    region: regionToUse,
    updatedAt: new Date().toISOString(),
  });
  const snapshotUrl = await signedSnapshotUrl(snapshot.key);
  const machine = await createFlyWorkspaceMachine({
    workspaceId: id,
    accountId,
    snapshotUrl,
    workerToken,
    repoName,
    region: regionToUse,
    volumeId,
  });
  const started = workspaceStartResult(machine.state);
  updateWorkspaceMachine.run({
    id,
    status: started.status,
    machineId: machine.id ?? null,
    machineState: started.machineState,
    updatedAt: new Date().toISOString(),
  });
  schedulePersistDatabase();
  const workspace = (findWorkspaceById.get(id) as Record<string, unknown> | undefined);
  const result = workspace ? rowToWorkspace(workspace) : {
    id,
    accountId,
    workspaceKey,
    repoName,
    status: started.status,
    machineId: machine.id,
    machineState: started.machineState,
    snapshotKey: snapshot.key,
    snapshotFingerprint: snapshotFingerprint ?? undefined,
    region: region ?? undefined,
    createdAt: now,
    updatedAt: now,
  } as Workspace;
  return { ...result, isNew: true } as unknown as JsonRecord;
}

const REPO_SLUG_RE = /^[\w.-]+\/[\w.-]+$/;

// Clone-based workspaces are keyed by repo identity instead of the local
// checkout path. The "gh:" prefix keeps the keyspace disjoint from the
// 32-hex path-hash keys snapshot workspaces use.
function workspaceKeyForRepo(slug: string): string {
  return `gh:${createHash("sha256").update(`github.com/${slug.toLowerCase()}`).digest("hex").slice(0, 29)}`;
}

async function ensureCloneWorkspace(accountId: string, body: Json): Promise<JsonRecord> {
  ensureCloudRuntimeConfigured("fly");
  const repo = (stringField(body, "repo") ?? "").trim().replace(/\.git$/, "");
  if (!REPO_SLUG_RE.test(repo)) {
    throw badRequest("repo must look like owner/name");
  }
  const branch = stringField(body, "branch")?.trim() || undefined;
  const workspaceKey = workspaceKeyForRepo(repo);
  const existingRow = findWorkspaceByKey.get(accountId, workspaceKey) as Record<string, unknown> | undefined;
  const repoName = repo.split("/")[1];
  if (existingRow) {
    return await reuseOrRestartWorkspace(rowToWorkspace(existingRow), body, repoName);
  }
  const repoUrl = `https://github.com/${repo}.git`;
  const region = sanitizeRegion(stringField(body, "region"));
  const now = new Date().toISOString();
  const id = uniqueWorkspaceId(repoName);
  const workerToken = `rdrw_${randomBytes(32).toString("base64url")}`;
  insertWorkspace.run({
    id,
    accountId,
    workspaceKey,
    repoName,
    status: "queued",
    machineId: null,
    machineState: null,
    snapshotKey: null,
    snapshotFingerprint: null,
    region,
    volumeId: null,
    workerTokenHash: tokenHash(workerToken),
    sourceKind: "git-clone",
    repoUrl,
    gitRef: branch ?? null,
    lastActivityAt: now,
    lastHeartbeatAt: null,
    createdAt: now,
    updatedAt: now,
  });
  const regionToUse = region ?? flyRegion;
  const volume = await createWorkspaceVolume(id, regionToUse);
  updateWorkspaceVolume.run({
    id,
    volumeId: volume.id ?? null,
    region: regionToUse,
    updatedAt: new Date().toISOString(),
  });
  const machine = await createFlyWorkspaceMachine({
    workspaceId: id,
    accountId,
    workerToken,
    repoName,
    region: regionToUse,
    volumeId: volume.id,
    gitRemote: repoUrl,
    gitRef: branch,
  });
  const started = workspaceStartResult(machine.state);
  updateWorkspaceMachine.run({
    id,
    status: started.status,
    machineId: machine.id ?? null,
    machineState: started.machineState,
    updatedAt: new Date().toISOString(),
  });
  schedulePersistDatabase();
  const next = findWorkspaceById.get(id) as Record<string, unknown> | undefined;
  return { ...(next ? rowToWorkspace(next) : { id, accountId, workspaceKey }), isNew: true } as unknown as JsonRecord;
}

async function reuseOrRestartWorkspace(
  workspace: Workspace,
  body: Json,
  repoName: string | undefined,
): Promise<JsonRecord> {
  ensureFlyConfigured();
  let machine: FlyMachine | null = null;
  if (workspace.machineId) {
    machine = await flyRequest<FlyMachine>(
      `/v1/apps/${encodeURIComponent(flyAppName)}/machines/${encodeURIComponent(workspace.machineId)}`,
      { method: "GET" },
    ).catch(() => null);
  }
  if (instanceHasLiveWorker("workspace", workspace.id)) {
    const now = new Date().toISOString();
    updateWorkspaceMachine.run({
      id: workspace.id,
      status: "running",
      machineId: workspace.machineId ?? machine?.id ?? null,
      machineState: "running",
      updatedAt: now,
    });
    updateWorkspaceActivity.run({ id: workspace.id, lastActivityAt: now, updatedAt: now });
    const next = findWorkspaceById.get(workspace.id) as Record<string, unknown> | undefined;
    return { ...(next ? rowToWorkspace(next) : { ...workspace, status: "running" }), isNew: false } as unknown as JsonRecord;
  }
  // Path 1: machine already running -> just attach.
  if (machine && (machine.state === "started" || machine.state === "starting")) {
    const now = new Date().toISOString();
    updateWorkspaceMachine.run({
      id: workspace.id,
      status: flyStateToWorkspaceStatus(machine.state),
      machineId: machine.id ?? workspace.machineId ?? null,
      machineState: machine.state ?? null,
      updatedAt: now,
    });
    updateWorkspaceActivity.run({ id: workspace.id, lastActivityAt: now, updatedAt: now });
    const next = findWorkspaceById.get(workspace.id) as Record<string, unknown> | undefined;
    return { ...(next ? rowToWorkspace(next) : workspace), isNew: false } as unknown as JsonRecord;
  }

  const isClone = workspace.sourceKind === "git-clone";
  const incomingFingerprint = stringField(body, "snapshotFingerprint") ?? null;
  const snapshotInput = objectField(body, "snapshot");
  // Clone workspaces have no snapshot to compare: the repo's source of truth
  // is origin, so a stopped machine is always warm-restartable.
  const fingerprintMatches = isClone || Boolean(
    incomingFingerprint
      && workspace.snapshotFingerprint
      && incomingFingerprint === workspace.snapshotFingerprint,
  );
  // A mismatch triggers the expensive destroy+recreate path, so name the
  // reason: which side is missing, or that both exist and differ. Prefixes
  // only — fingerprints hash credentials-adjacent inputs.
  if (!isClone && !fingerprintMatches) {
    console.info(
      `workspace ${workspace.id}: fingerprint mismatch (stored ${workspace.snapshotFingerprint?.slice(0, 8) ?? "none"}, incoming ${incomingFingerprint?.slice(0, 8) ?? "none"}) — recreate path`,
    );
  }
  // The recreate decision has several SILENT inputs beyond the fingerprint
  // (machine lookup returned null, machine in an unexpected state, workspace
  // marked failed, no snapshot key). When the expensive path is about to be
  // taken anyway, name the full condition set once — chasing a spurious
  // rebuild without this took hours of log archaeology.
  const explainRecreate = () =>
    `machine=${machine ? `${machine.id}:${machine.state}` : "null"} recordedMachineId=${workspace.machineId ?? "none"} fingerprintMatches=${fingerprintMatches} snapshotKey=${workspace.snapshotKey ? "yes" : "no"} status=${workspace.status}`;

  // Path 2: warm restart — machine exists but is stopped, and the user's
  // local state hasn't changed (fingerprint matches). With a persistent
  // Fly Volume mounted at /workspace, the supervisor's alreadyStaged()
  // marker survives stop+start so the supervisor skips re-staging entirely
  // (~1-2s total). Without a volume, the marker is on the ephemeral rootfs
  // and the supervisor re-downloads using a fresh URL via the snapshot-url
  // endpoint (~10-30s). Either way, no destroy+recreate is needed.
  // A machine caught mid-"stopping" (the supervisor just exited) is seconds
  // from being warm-restartable; without this wait it missed both reuse paths
  // and fell through to a full destroy+recreate. Poll briefly for it to
  // settle — if it doesn't, the recreate fallthrough still applies.
  if (machine?.id && machine.state === "stopping") {
    const machineId = machine.id;
    for (let attempt = 0; attempt < 15 && machine?.state === "stopping"; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      machine = await flyRequest<FlyMachine>(
        `/v1/apps/${encodeURIComponent(flyAppName)}/machines/${encodeURIComponent(machineId)}`,
        { method: "GET" },
      ).catch(() => machine);
    }
  }

  if (
    machine
    && machine.id
    && (machine.state === "stopped" || machine.state === "suspended")
    && fingerprintMatches
    && (workspace.snapshotKey || isClone)
    && workspace.status !== "failed"
  ) {
    const restarted = await warmRestartWorkspaceMachine({
      machineId: machine.id,
      snapshotKey: workspace.snapshotKey ?? "",
    }).catch((error) => {
      console.warn(`warm restart failed for ${workspace.id}: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    });
    if (restarted) {
      const now = new Date().toISOString();
      const started = workspaceStartResult(restarted.state);
      updateWorkspaceMachine.run({
        id: workspace.id,
        status: started.status,
        machineId: restarted.id ?? machine.id,
        machineState: started.machineState,
        updatedAt: now,
      });
      updateWorkspaceActivity.run({ id: workspace.id, lastActivityAt: now, updatedAt: now });
      const next = findWorkspaceById.get(workspace.id) as Record<string, unknown> | undefined;
      return { ...(next ? rowToWorkspace(next) : workspace), isNew: false } as unknown as JsonRecord;
    }
    // Warm restart failed (env update error, etc.) — fall through to
    // destroy+recreate so the user always gets a working machine.
  }

  // Path 3: must (re)create a machine. Either no machine, machine is gone,
  // or fingerprint mismatch (user's local state changed). Need a fresh
  // snapshot from the CLI. Also destroy + recreate the volume so the user
  // sees their new repo state instead of the cached one on the old disk.
  //
  // REFUSE BEFORE DESTROYING ANYTHING. Recreating a snapshot workspace needs
  // a snapshot in hand; the CLI's first attach is a cheap probe without one.
  // This check used to live after the machine and volume destroys, so the
  // probe demolished a healthy stopped machine, THEN 400'd "snapshot is
  // required" — turning every warm reuse into a 40s full rebuild (and, had
  // the CLI died between probe and re-upload, stranding the workspace with
  // no machine at all). Validate first; destroy only when rebuild can follow.
  if (!isClone && !snapshotInput) {
    console.info(`workspace ${workspace.id}: probe reached recreate path (${explainRecreate()})`);
    throw badRequest("snapshot is required to (re)create this workspace");
  }
  console.info(`workspace ${workspace.id}: recreating (${explainRecreate()})`);
  // `machine` is null both when the machine is genuinely gone AND when the GET
  // above simply failed, because that lookup swallows its error. Keying the
  // delete off it meant one flaky Fly read left the machine alive, still holding
  // the volume, and the recreate died on "volume is currently bound to machine".
  // A DELETE against a machine that no longer exists is a 404 this tolerates.
  if (workspace.machineId && machine?.state !== "destroyed" && machine?.state !== "destroying") {
    await destroyFlyMachine(workspace.machineId);
  }
  // Clone workspaces recreate by re-cloning from origin — no snapshot upload.
  // Keep a surviving volume: the staged clone on it short-circuits re-staging.
  if (isClone) {
    return await recreateCloneWorkspaceMachine(workspace, repoName);
  }
  // A Fly volume cannot be deleted while its machine is attached. Delete the
  // machine first, then wait for detachment; if cleanup still fails, keep the
  // old volume id in SQLite and abort instead of creating an untracked volume.
  if (workspace.volumeId) {
    await destroyWorkspaceVolume(workspace.volumeId);
  }
  if (!snapshotInput) {
    throw badRequest("snapshot is required to (re)create this workspace");
  }
  const snapshotKey = (await storeSnapshot(workspace.accountId, body)).key;
  const workerToken = `rdrw_${randomBytes(32).toString("base64url")}`;
  const now = new Date().toISOString();
  const region = sanitizeRegion(stringField(body, "region")) ?? workspace.region ?? null;
  const regionToUse = region ?? flyRegion;
  let newVolumeId: string | undefined;
  try {
    const freshVolume = await createWorkspaceVolume(workspace.id, regionToUse);
    newVolumeId = freshVolume.id;
  } catch (error) {
    // Volume name may still be reserved if the prior delete is still
    // settling on Fly's side. Retry once with a timestamp suffix.
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`recreate volume for ${workspace.id} failed (${message}); retrying with suffix`);
    const suffixed = await createWorkspaceVolumeNamed(
      workspaceVolumeName(workspace.id, String(Date.now()).slice(-6)),
      regionToUse,
    );
    newVolumeId = suffixed.id;
  }
  updateWorkspaceVolume.run({
    id: workspace.id,
    volumeId: newVolumeId ?? null,
    region: regionToUse,
    updatedAt: new Date().toISOString(),
  });
  updateWorkspaceSnapshot.run({ id: workspace.id, snapshotKey, snapshotFingerprint: incomingFingerprint, updatedAt: now });
  updateWorkspaceWorkerToken.run({ id: workspace.id, workerTokenHash: tokenHash(workerToken), updatedAt: now });
  const snapshotUrl = await signedSnapshotUrl(snapshotKey);
  const fresh = await createFlyWorkspaceMachine({
    workspaceId: workspace.id,
    accountId: workspace.accountId,
    snapshotUrl,
    workerToken,
    repoName: repoName ?? workspace.repoName,
    region: regionToUse,
    volumeId: newVolumeId,
  });
  const started = workspaceStartResult(fresh.state);
  updateWorkspaceMachine.run({
    id: workspace.id,
    status: started.status,
    machineId: fresh.id ?? null,
    machineState: started.machineState,
    updatedAt: new Date().toISOString(),
  });
  schedulePersistDatabase();
  updateWorkspaceActivity.run({ id: workspace.id, lastActivityAt: now, updatedAt: now });
  const next = findWorkspaceById.get(workspace.id) as Record<string, unknown> | undefined;
  return { ...(next ? rowToWorkspace(next) : workspace), isNew: true } as unknown as JsonRecord;
}

async function recreateCloneWorkspaceMachine(
  workspace: Workspace,
  repoName: string | undefined,
): Promise<JsonRecord> {
  const now = new Date().toISOString();
  const regionToUse = workspace.region ?? flyRegion;
  const workerToken = `rdrw_${randomBytes(32).toString("base64url")}`;
  updateWorkspaceWorkerToken.run({ id: workspace.id, workerTokenHash: tokenHash(workerToken), updatedAt: now });
  const createMachine = (volumeId: string | undefined) => createFlyWorkspaceMachine({
    workspaceId: workspace.id,
    accountId: workspace.accountId,
    workerToken,
    repoName: repoName ?? workspace.repoName,
    region: regionToUse,
    volumeId,
    gitRemote: workspace.repoUrl,
    gitRef: workspace.gitRef,
  });
  let fresh: FlyMachine;
  try {
    fresh = await createMachine(workspace.volumeId);
  } catch (error) {
    // The recorded volume may itself be gone (destroyed out-of-band). Create a
    // replacement and retry once; the worker re-clones onto the fresh disk.
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`clone machine create for ${workspace.id} failed (${message}); retrying with a fresh volume`);
    const volume = await createWorkspaceVolumeNamed(
      workspaceVolumeName(workspace.id, String(Date.now()).slice(-6)),
      regionToUse,
    );
    updateWorkspaceVolume.run({
      id: workspace.id,
      volumeId: volume.id ?? null,
      region: regionToUse,
      updatedAt: new Date().toISOString(),
    });
    fresh = await createMachine(volume.id);
  }
  const started = workspaceStartResult(fresh.state);
  updateWorkspaceMachine.run({
    id: workspace.id,
    status: started.status,
    machineId: fresh.id ?? null,
    machineState: started.machineState,
    updatedAt: new Date().toISOString(),
  });
  schedulePersistDatabase();
  updateWorkspaceActivity.run({ id: workspace.id, lastActivityAt: now, updatedAt: now });
  const next = findWorkspaceById.get(workspace.id) as Record<string, unknown> | undefined;
  return { ...(next ? rowToWorkspace(next) : workspace), isNew: true } as unknown as JsonRecord;
}

const FLY_REGIONS = new Set([
  "ams","arn","atl","bog","bom","bos","cdg","den","dfw","ewr","eze","fra","gdl",
  "gig","gru","hkg","iad","jnb","lax","lhr","mad","maa","mia","nrt","ord","otp",
  "phx","qro","scl","sea","sin","sjc","syd","waw","yul","yyz",
]);

function sanitizeRegion(value: string | undefined): string | null {
  if (!value) return null;
  const lower = value.trim().toLowerCase();
  return FLY_REGIONS.has(lower) ? lower : null;
}

async function warmRestartWorkspaceMachine(params: {
  machineId: string;
  snapshotKey: string;
}): Promise<FlyMachine | null> {
  ensureFlyConfigured();
  // Refresh the image while preserving the complete existing machine config,
  // including env and mounts. Persistent workspaces otherwise stay pinned to
  // the worker image digest they were originally created with forever.
  void params.snapshotKey;
  try {
    return await wakeFlyMachine(params.machineId, `workspace ${params.machineId}`);
  } catch (error) {
    console.warn(`warm restart ${params.machineId}: start failed: ${error instanceof Error ? error.message : String(error)}`);
    throw error;
  }
}

// Machines being woken, and the image updates sent to asleep ones that Fly has
// not answered yet (prepareSleepingHomes). A wake or a delete waits for that
// answer first, at most 2 s.
const machinesWaking = new Set<string>();
const machinesPreparing = new Map<string, Promise<unknown>>();

/** False when Fly still has not answered. */
async function machinePrepared(machineId: string): Promise<boolean> {
  const update = machinesPreparing.get(machineId);
  return !update || await Promise.race([update.then(() => true, () => true), sleep(2000).then(() => false)]);
}

async function wakeFlyMachine(machineId: string, label: string): Promise<FlyMachine> {
  machinesWaking.add(machineId);
  try {
    // Without an answer the image is already on its way: start the machine
    // rather than send a second update on top of the first.
    const sent = await machinePrepared(machineId) && await refreshWorkspaceMachineImage(machineId);
    return await startFlyMachine(machineId, label, !sent);
  } finally {
    machinesWaking.delete(machineId);
  }
}

// A tag like `latest` can move to another image; a version or digest cannot.
const workerImageFixed = /(?::\d+\.\d+\.\d+[\w.-]*|@sha256:[0-9a-f]{64})$/.test(flyWorkerImage);
// Machines whose last start failed, or whose update Fly did not confirm: the
// next wake sends the image again.
const machinesToRefresh = new Set<string>();

/** Whether an update was sent. */
async function refreshWorkspaceMachineImage(machineId: string): Promise<boolean> {
  const machine = await flyRequest<FlyMachine>(
    `/v1/apps/${encodeURIComponent(flyAppName)}/machines/${encodeURIComponent(machineId)}`,
    { method: "GET" },
  );
  if (!machine.config) {
    return false;
  }
  // Everything else sent below is the machine's own config, so with the same
  // image this update changes nothing, and Fly takes seconds over it before the
  // machine can start. A mutable tag such as `latest` is sent every time: Fly
  // resolves it when the config is updated, not when the machine starts.
  if (workerImageFixed && machine.config.image === flyWorkerImage && !machinesToRefresh.has(machineId)) {
    return false;
  }
  await flyRequest<FlyMachine>(
    `/v1/apps/${encodeURIComponent(flyAppName)}/machines/${encodeURIComponent(machineId)}`,
    {
      method: "POST",
      body: { config: { ...machine.config, image: flyWorkerImage } },
    },
  );
  machinesToRefresh.delete(machineId);
  return true;
}

// `resend`: no update was sent before this start. The machine names the right
// image, but Fly may never have finished its disk, so a start that fails sends
// the image once and tries again. A 412 can also mean Fly is still at work on
// it, so that one waits out the attempts first.
async function startFlyMachine(machineId: string, label: string, resend = false): Promise<FlyMachine> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= 12; attempt += 1) {
    try {
      const started = await flyRequest<FlyMachine>(
        `/v1/apps/${encodeURIComponent(flyAppName)}/machines/${encodeURIComponent(machineId)}/start`,
        { method: "POST", body: {} },
      );
      // Fly's start endpoint responds with {previous_state, migrated, ...} —
      // NO id and NO state. Callers persist `.id` into the workspace row; when
      // this returned the raw start response, every create/recreate stored
      // machineId=NULL, so the next attach couldn't find the machine and did
      // a full ~40s destroy+rebuild instead of an instant reuse. The row only
      // healed when the supervisor's heartbeat reported the id minutes later.
      // Always return an object that carries the id and a usable state.
      return {
        ...started,
        id: started?.id ?? machineId,
        state: started?.state ?? "starting",
      };
    } catch (error) {
      lastError = error;
      const machine = await flyRequest<FlyMachine>(
        `/v1/apps/${encodeURIComponent(flyAppName)}/machines/${encodeURIComponent(machineId)}`,
        { method: "GET" },
      ).catch(() => null);
      if (machine?.state === "started" || machine?.state === "starting") {
        return machine;
      }
      const reason = error as { flyStatus?: number; message?: string };
      if (resend && reason.message !== FLY_HOST_FULL && (reason.flyStatus !== 412 || attempt === 12)) {
        resend = false;
        console.warn(`Fly start failed for ${label} (${reason.message}); sending its image again`);
        machinesToRefresh.add(machineId);
        await refreshWorkspaceMachineImage(machineId);
        attempt = 0;
        continue;
      }
      if (attempt < 12) {
        await sleep(Math.min(5000, attempt * 2000));
      }
    }
  }
  machinesToRefresh.add(machineId);
  const message = lastError instanceof Error ? lastError.message : String(lastError);
  if (message === FLY_HOST_FULL) {
    throw lastError;
  }
  throw new Error(`Fly start failed for ${label}: ${message}`);
}

function workspaceStartResult(state: string | undefined): { status: WorkspaceStatus; machineState: string } {
  if (state === "failed") {
    return { status: "failed", machineState: "failed" };
  }
  if (state === "started" || state === "starting" || state === "running") {
    return { status: "running", machineState: state };
  }
  // Fly's start endpoint can return the pre-start machine document (`created`)
  // even though the start request was accepted and the worker connects moments
  // later. Treat a successful start request as running/starting so a later
  // stale Fly response never overwrites a worker heartbeat back to queued.
  return { status: "running", machineState: "starting" };
}

async function createFlyWorkspaceMachine(params: CreateWorkspaceMachineParams): Promise<FlyMachine> {
  try {
    return await createFlyWorkspaceMachineInner(params);
  } catch (error) {
    recordStartFailure("workspace", params.workspaceId, error);
    throw error;
  }
}

type CreateWorkspaceMachineParams = {
  workspaceId: string;
  accountId: string;
  snapshotUrl?: string;
  workerToken: string;
  repoName?: string;
  region?: string;
  volumeId?: string;
  gitRemote?: string;
  gitRef?: string;
  // Home machines are sized and named differently and carry extra env.
  guest?: { cpu_kind: string; cpus: number; memory_mb: number };
  env?: Record<string, string>;
  namePrefix?: string;
};

async function createFlyWorkspaceMachineInner(params: CreateWorkspaceMachineParams): Promise<FlyMachine> {
  ensureFlyConfigured();
  const config: JsonRecord = {
    image: flyWorkerImage,
    env: {
      RUDDER_WORKSPACE_ID: params.workspaceId,
      RUDDER_ACCOUNT_ID: params.accountId,
      RUDDER_CLOUD_URL: baseURL,
      RUDDER_WORKER_TOKEN: params.workerToken,
      // Clone-mode machines get the (public) remote/ref here; the git token
      // itself arrives via the vault at boot, never via Fly machine config.
      ...(params.snapshotUrl ? { RUDDER_SNAPSHOT_URL: params.snapshotUrl } : {}),
      ...(params.gitRemote ? { RUDDER_GIT_REMOTE: params.gitRemote } : {}),
      ...(params.gitRef ? { RUDDER_GIT_REF: params.gitRef } : {}),
      RUDDER_REPO_NAME: params.repoName || "",
      ...(params.env ?? {}),
    },
    guest: params.guest ?? {
      cpu_kind: flyWorkerCpuKind,
      cpus: flyWorkerCpus,
      memory_mb: flyWorkerMemoryMb,
    },
    restart: { policy: "no" },
    auto_destroy: false,
  };
  if (params.volumeId) {
    config.mounts = [{ volume: params.volumeId, path: "/workspace" }];
  }
  const createOnce = () => flyRequest<FlyMachine>(`/v1/apps/${encodeURIComponent(flyAppName)}/machines`, {
    method: "POST",
    body: {
      name: flyMachineName(params.namePrefix ?? "rudder-ws", params.workspaceId),
      region: params.region || flyRegion,
      config,
    },
  });
  let machine: FlyMachine | undefined;
  const freed = new Set<string>();
  for (let attempt = 1; attempt <= 6; attempt += 1) {
    try {
      machine = await createOnce();
      break;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const holder = params.volumeId ? machineHoldingVolume(message) : null;
      if (!holder || attempt === 6) {
        throw error;
      }
      if (!freed.has(holder)) {
        freed.add(holder);
        console.warn(
          `volume ${params.volumeId} for ${params.workspaceId} is claimed by unrecorded machine ${holder}; destroying orphan before retry`,
        );
        await destroyFlyMachine(holder);
      }
      await sleep(1_000);
    }
  }
  if (!machine?.id) {
    return machine ?? {};
  }
  return await startFlyMachine(machine.id, `workspace ${params.workspaceId}`);
}

type FlyVolume = {
  id?: string;
  name?: string;
  region?: string;
  state?: string;
};

function workspaceVolumeName(workspaceId: string, suffix?: string): string {
  // Fly volume names allow only alphanumeric + underscore, max 30 chars per
  // the API. Replace any other char (e.g. "-") with "_" and truncate.
  const base = `rdr_${workspaceId.replace(/[^a-zA-Z0-9]/g, "_")}`;
  if (!suffix) {
    return base.slice(0, 30);
  }
  const tail = `_${suffix}`;
  const maxBase = 30 - tail.length;
  return `${base.slice(0, maxBase)}${tail}`;
}

function flyMachineName(prefix: string, id: string): string {
  const suffix = randomBytes(3).toString("hex");
  const base = `${prefix}-${id}`
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-+/g, "-");
  const maxBaseLength = 63 - suffix.length - 1;
  const safeBase = (base || prefix).slice(0, maxBaseLength).replace(/-+$/g, "");
  return `${safeBase || "rudder"}-${suffix}`;
}

async function createWorkspaceVolume(workspaceId: string, region: string): Promise<FlyVolume> {
  return await createWorkspaceVolumeNamed(workspaceVolumeName(workspaceId), region);
}

async function createWorkspaceVolumeNamed(name: string, region: string, sizeGb = flyWorkspaceVolumeGb): Promise<FlyVolume> {
  ensureFlyConfigured();
  return await flyRequest<FlyVolume>(
    `/v1/apps/${encodeURIComponent(flyAppName)}/volumes`,
    {
      method: "POST",
      body: {
        name,
        region,
        size_gb: sizeGb,
      },
    },
  );
}

/** Force-destroy a Fly machine. A machine that is already gone counts as done. */
async function destroyFlyMachine(machineId: string): Promise<void> {
  await machinePrepared(machineId);
  try {
    await flyRequest<FlyMachine>(
      `/v1/apps/${encodeURIComponent(flyAppName)}/machines/${encodeURIComponent(machineId)}?force=true`,
      { method: "DELETE" },
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!/not found|404/i.test(message)) {
      throw error;
    }
  }
}

/**
 * The machine Fly says is holding a volume, read out of its own refusal:
 * "failed_precondition: volume is currently bound to machine: 80e966df155e08"
 * or "failed_precondition: volume already claimed by machine 48e0323f514048".
 */
function machineHoldingVolume(message: string): string | null {
  return /(?:bound to|claimed by) machine:?\s*([0-9a-z]+)/i.exec(message)?.[1] ?? null;
}

async function destroyWorkspaceVolume(volumeId: string): Promise<void> {
  if (!flyApiToken || !flyAppName) {
    throw new Error("Fly is not configured; cannot destroy workspace volume");
  }
  let lastError: unknown;
  // Detaching after a machine destroy is not instant, so this retries rather
  // than failing on the first refusal.
  const freed = new Set<string>();
  for (let attempt = 1; attempt <= 12; attempt += 1) {
    try {
      await flyRequest<FlyVolume>(
        `/v1/apps/${encodeURIComponent(flyAppName)}/volumes/${encodeURIComponent(volumeId)}`,
        { method: "DELETE" },
      );
      return;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/not found|404/i.test(message)) {
        return;
      }
      lastError = error;
      // A volume still bound to a machine will refuse forever, so retrying the
      // same DELETE just burns the budget and reports a precondition the caller
      // cannot act on. Fly names the machine in the refusal: destroy THAT one.
      //
      // It is not always the machine this workspace has on record. The recreate
      // path only deletes `workspace.machineId`, and it skips even that when the
      // machine GET happened to fail, so an orphan from an earlier half-finished
      // recreate can sit on the volume with nothing pointing at it.
      const holder = machineHoldingVolume(message);
      if (holder && !freed.has(holder)) {
        freed.add(holder);
        console.warn(
          `volume ${volumeId} is held by machine ${holder}; destroying it to release the volume`,
        );
        try {
          await destroyFlyMachine(holder);
        } catch (destroyError) {
          const detail =
            destroyError instanceof Error ? destroyError.message : String(destroyError);
          throw new Error(
            `destroy volume ${volumeId} failed: it is bound to machine ${holder}, which could not be destroyed: ${detail}`,
          );
        }
      }
      if (attempt < 12) {
        await sleep(1_000);
      }
    }
  }
  throw new Error(`destroy volume ${volumeId} failed: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
}

async function mutateWorkspace(workspace: Workspace, action: string): Promise<Workspace> {
  noteHomeUsed(workspace.id);
  if (workspace.sourceKind === "home-repo") {
    // A repo on the home machine has no machine of its own. Resuming it starts
    // the home machine; stopping it closes just that repo's dashboard.
    if (action === "resume") {
      await ensureHomeRunning(workspace.accountId);
      pushHomeRepos(workspace.homeId ?? "");
    } else if (workspace.homeId) {
      await homeRpc(workspace.homeId, "close", { workspaceId: workspace.id }).catch(() => null);
    }
    return rowToWorkspace(findWorkspaceById.get(workspace.id));
  }
  if (workspace.hostKind === "external") {
    if (action === "resume") {
      return externalHomeRunning(workspace);
    }
    throw httpError(409, externalHomeRefusal("stop"));
  }
  if (!workspace.machineId) {
    throw badRequest("workspace does not have a Fly machine yet");
  }
  let machine: FlyMachine;
  if (action === "stop" || action === "pause") {
    machine = await flyRequest<FlyMachine>(
      `/v1/apps/${encodeURIComponent(flyAppName)}/machines/${encodeURIComponent(workspace.machineId)}/stop`,
      { method: "POST", body: { signal: "SIGTERM", timeout: "10s" } },
    );
  } else if (action === "resume") {
    machine = await wakeFlyMachine(workspace.machineId, `workspace ${workspace.id}`);
  } else {
    throw badRequest(`unsupported workspace action: ${action}`);
  }
  const started = workspaceStartResult(machine.state);
  const status = action === "stop" || action === "pause"
    ? "stopped" as WorkspaceStatus
    : started.status;
  const now = new Date().toISOString();
  updateWorkspaceMachine.run({
    id: workspace.id,
    status,
    machineId: workspace.machineId,
    machineState: action === "stop" || action === "pause" ? machine.state ?? null : started.machineState,
    updatedAt: now,
  });
  if (action === "resume") {
    updateWorkspaceActivity.run({ id: workspace.id, lastActivityAt: now, updatedAt: now });
  }
  const next = findWorkspaceById.get(workspace.id) as Record<string, unknown> | undefined;
  return next ? rowToWorkspace(next) : { ...workspace, status, machineState: machine.state };
}

async function handleWorkspaceHeartbeat(req: IncomingMessage, res: ServerResponse, workspaceId: string): Promise<void> {
  const row = findWorkspaceById.get(workspaceId) as Record<string, unknown> | undefined;
  if (!row) {
    sendJson(res, 404, { error: "workspace not found" });
    return;
  }
  requireWorkerBearer(req, row);
  const body = await readJsonBody(req);
  const state = stringField(body, "state");
  const machineId = stringField(body, "machineId");
  const expectedMachineId = optionalString(row.machine_id);
  if (machineId && expectedMachineId && machineId !== expectedMachineId) {
    sendJson(res, 409, { error: "stale workspace machine" });
    return;
  }
  const currentStatus = String(row.status) as WorkspaceStatus;
  if (currentStatus === "deleting") {
    // Gone as far as anyone is concerned: tell the worker so it can exit,
    // and never let its heartbeat bring the row back.
    sendJson(res, 410, { error: "workspace deleted", status: currentStatus });
    return;
  }
  if (currentStatus === "stopped") {
    sendJson(res, 200, { ok: true, status: currentStatus, ignored: true });
    return;
  }
  const status: WorkspaceStatus = state === "failed" ? "failed" : "running";
  const activeAgents = numberField(body, "activeAgents");
  const now = new Date().toISOString();
  if (optionalString(row.source_kind) === "home" && status === "running") {
    setHomeRepoStatus.run({ homeId: workspaceId, status: "running", updatedAt: now });
  }
  updateWorkspaceHeartbeat.run({
    id: workspaceId,
    status,
    machineId: machineId ?? null,
    machineState: state || status,
    failureReason: status === "failed" ? heartbeatFailureReason(body) : null,
    activeAgents: activeAgents ?? 0,
    lastHeartbeatAt: now,
    updatedAt: now,
  });
  sendJson(res, 200, { ok: true, status });
}

async function handleWorkspaceSnapshotUrl(req: IncomingMessage, res: ServerResponse, workspaceId: string): Promise<void> {
  const row = findWorkspaceById.get(workspaceId) as Record<string, unknown> | undefined;
  if (!row) {
    sendJson(res, 404, { error: "workspace not found" });
    return;
  }
  requireWorkerBearer(req, row);
  const snapshotKey = optionalString(row.snapshot_key);
  if (!snapshotKey) {
    sendJson(res, 400, { error: "workspace has no snapshot" });
    return;
  }
  const signed = await signedSnapshotUrl(snapshotKey);
  sendJson(res, 200, { url: signed, expiresInSeconds: 3600 });
}

function listAccountWorkspaces(accountId: string): Workspace[] {
  return (listWorkspacesForAccount.all(accountId) as unknown[]).map(rowToWorkspace);
}

function annotateWorkspaceClients(workspace: Workspace): Workspace & { clientCount: number } {
  const channel = workspaceChannels.get(workspace.id);
  const clientCount = channel
    ? Array.from(channel.clients).filter(isOpen).length
    : 0;
  return { ...workspace, clientCount };
}

function getAccountWorkspace(id: string, accountId: string): Workspace | null {
  const row = findWorkspaceForAccount.get(id, accountId);
  return row ? rowToWorkspace(row) : null;
}

function rowToWorkspace(row: unknown): Workspace {
  const value = row as Record<string, unknown>;
  return {
    id: String(value.id),
    accountId: String(value.account_id),
    workspaceKey: String(value.workspace_key),
    repoName: optionalString(value.repo_name),
    status: String(value.status) as WorkspaceStatus,
    machineId: optionalString(value.machine_id),
    machineState: optionalString(value.machine_state),
    snapshotKey: optionalString(value.snapshot_key),
    snapshotFingerprint: optionalString(value.snapshot_fingerprint),
    region: optionalString(value.region),
    volumeId: optionalString(value.volume_id),
    sourceKind: (optionalString(value.source_kind) as WorkspaceSourceKind | undefined) ?? "snapshot",
    repoUrl: optionalString(value.repo_url),
    gitRef: optionalString(value.git_ref),
    homeId: optionalString(value.home_id),
    failureReason: optionalString(value.failure_reason),
    pinnedAt: optionalString(value.pinned_at),
    sortOrder: typeof value.sort_order === "number" ? value.sort_order : undefined,
    color: optionalString(value.color),
    hostKind: homeHostKind(value.host_kind),
    updateError: optionalString(value.update_error),
    lastActivityAt: optionalString(value.last_activity_at),
    lastHeartbeatAt: optionalString(value.last_heartbeat_at),
    activeAgents: Number.isFinite(Number(value.active_agents)) && value.active_agents !== null
      ? Math.max(0, Math.floor(Number(value.active_agents)))
      : 0,
    createdAt: String(value.created_at),
    updatedAt: String(value.updated_at),
  };
}

function flyStateToWorkspaceStatus(state: string | undefined): WorkspaceStatus {
  switch (state) {
    case "started":
    case "starting":
      return "running";
    case "stopped":
    case "stopping":
    case "suspended":
      return "stopped";
    case "destroyed":
      return "stopped";
    case "failed":
      return "failed";
    default:
      return "queued";
  }
}

function uniqueWorkspaceId(repoName: string | undefined): string {
  const base = slugForWorkspaceId(repoName) || `workspace`;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const candidate = attempt === 0
      ? `${base}-${randomBytes(2).toString("hex")}`
      : `${base}-${randomBytes(3).toString("hex")}`;
    if (!findWorkspaceById.get(candidate)) {
      return candidate;
    }
  }
  return `workspace-${randomBytes(5).toString("hex")}`;
}

function slugForWorkspaceId(value: string | undefined): string {
  const slug = (value || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24)
    .replace(/-+$/g, "");
  return slug || "";
}

async function flyRequest<T>(pathname: string, init: { method: string; body?: JsonRecord }): Promise<T> {
  ensureFlyConfigured();
  const headers: Record<string, string> = {
    Authorization: `Bearer ${flyApiToken}`,
    Accept: "application/json",
  };
  let body: string | undefined;
  if (init.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(init.body);
  }
  const response = await fetch(`${flyApiBase}${pathname}`, {
    method: init.method,
    headers,
    body,
  });
  const text = await response.text();
  const parsed = text ? parseJson(text) : null;
  if (!response.ok) {
    const message = responseErrorMessage(parsed) ?? text.trim() ?? `Fly API ${response.status}`;
    // A machine stays on the Fly host that holds its volume, so a full host
    // refuses it until room frees up. That is the provider's limit, not a
    // server error: say so, and keep Fly's own words in the log.
    if (/could not reserve resource|insufficient (?:cpus|memory|resources)/i.test(message)) {
      console.warn(`Fly host full: ${init.method} ${pathname}: ${message}`);
      throw httpError(503, FLY_HOST_FULL);
    }
    throw Object.assign(new Error(message), { flyStatus: response.status });
  }
  return parsed as T;
}

const FLY_HOST_FULL = "The host for this cloud machine is full right now. Your work is saved on its disk. Try again in a few minutes.";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function githubUser(token: string): Promise<{ id: number | string; login: string; email?: string }> {
  const response = await fetch("https://api.github.com/user", {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "rudder-cloud",
      "X-GitHub-Api-Version": "2022-11-28",
    },
  });
  const text = await response.text();
  const parsed = text ? parseJson(text) : null;
  if (!response.ok) {
    throw unauthorized();
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw unauthorized();
  }
  const id = typeof parsed.id === "number" || typeof parsed.id === "string" ? parsed.id : undefined;
  const login = typeof parsed.login === "string" ? parsed.login : undefined;
  if (!id || !login) {
    throw unauthorized();
  }
  // SECURITY: the public profile `email` is user-mutable and may be unverified, so it
  // must never drive authorization (it gates admin via adminEmails). Use the
  // GitHub-verified primary email instead; undefined when none is verified.
  const email = await githubVerifiedPrimaryEmail(token);
  return { id, login, email };
}

async function githubVerifiedPrimaryEmail(token: string): Promise<string | undefined> {
  try {
    const response = await fetch("https://api.github.com/user/emails", {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "rudder-cloud",
        "X-GitHub-Api-Version": "2022-11-28",
      },
    });
    if (!response.ok) {
      return undefined;
    }
    const list = (await response.json()) as unknown;
    if (!Array.isArray(list)) {
      return undefined;
    }
    const primary = list.find(
      (entry): entry is { email: string } =>
        Boolean(entry) &&
        typeof entry === "object" &&
        (entry as { primary?: unknown }).primary === true &&
        (entry as { verified?: unknown }).verified === true &&
        typeof (entry as { email?: unknown }).email === "string",
    );
    return primary?.email.toLowerCase();
  } catch {
    return undefined;
  }
}

// --------------------------------------------------------------------------
// Slack: the shared channel is the "main panel" for every cloud instance.
// --------------------------------------------------------------------------

async function postToSlack(text: string, threadTs?: string): Promise<string | undefined> {
  if (!slack.enabled) {
    return undefined;
  }
  const result = await postSlackMessage({
    botToken: slack.botToken,
    channel: slack.channel,
    text,
    threadTs,
  });
  if (!result.ok) {
    console.warn(`slack post failed: ${result.error}`);
    return undefined;
  }
  return result.ts;
}

// Open a thread for a freshly launched instance and remember its root ts so
// later replies route back to this instance.
async function announceSailToSlack(
  id: string,
  task: string | undefined,
  repoName: string | undefined,
  runtime: SailRuntime,
): Promise<void> {
  if (!slack.enabled) {
    return;
  }
  const lines = [
    `🚀 *${id}* launched on ${runtime === "fly" ? "Fly" : "your VM"}.`,
    repoName ? `repo: \`${repoName}\`` : "",
    task ? `> ${task}` : "",
    "_Reply in this thread to talk to the agent._",
  ].filter(Boolean);
  const ts = await postToSlack(lines.join("\n"));
  if (ts) {
    updateSailSlackThread.run({ id, threadTs: ts, updatedAt: new Date().toISOString() });
  }
}

// After injecting input, the agent needs a moment to react. Read the output
// tail a few seconds later and post it back into the instance's thread.
function scheduleOutputEcho(sailId: string, threadTs: string | undefined, delayMs = 4500): void {
  setTimeout(() => {
    const tail = readChannelOutput("sail", sailId);
    if (tail.trim()) {
      void postToSlack(formatOutputForSlack(tail), threadTs);
    }
  }, delayMs).unref();
}

// Default body cap for unauthenticated/early-parsed routes. Snapshots (base64
// tarballs) are larger, so authenticated upload routes pass a bigger explicit cap.
const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_SNAPSHOT_BODY_BYTES = 256 * 1024 * 1024;

async function readRawBody(req: IncomingMessage, maxBytes = DEFAULT_MAX_BODY_BYTES): Promise<string> {
  return (await readBodyBytes(req, maxBytes)).toString("utf8");
}

async function readBodyBytes(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      req.destroy();
      throw payloadTooLarge();
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

async function handleSlackEvents(req: IncomingMessage, res: ServerResponse): Promise<void> {
  // Slack events are tiny; cap hard so an unauthenticated POST can't exhaust memory.
  const raw = await readRawBody(req, 256 * 1024);
  // Fail closed: never process an inbound Slack event without verifying its
  // signature. An unset signing secret means Slack is misconfigured, not open.
  if (!slack.signingSecret) {
    sendJson(res, 401, { error: "slack not configured" });
    return;
  }
  const ok = verifySlackSignature({
    signingSecret: slack.signingSecret,
    timestamp: req.headers["x-slack-request-timestamp"] as string | undefined,
    signature: req.headers["x-slack-signature"] as string | undefined,
    rawBody: raw,
  });
  if (!ok) {
    sendJson(res, 401, { error: "bad signature" });
    return;
  }
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    sendJson(res, 400, { error: "invalid json" });
    return;
  }

  if (body.type === "url_verification") {
    sendJson(res, 200, { challenge: typeof body.challenge === "string" ? body.challenge : "" });
    return;
  }

  // Slack expects a 200 within 3s; do the real work afterwards.
  sendJson(res, 200, { ok: true });

  if (body.type !== "event_callback" || !slack.enabled) {
    return;
  }
  const eventId = typeof body.event_id === "string" ? body.event_id : "";
  if (eventId) {
    if (seenSlackEvents.has(eventId)) {
      return;
    }
    seenSlackEvents.add(eventId);
    if (seenSlackEvents.size > 2000) {
      seenSlackEvents.clear();
    }
  }
  const event = body.event as Record<string, unknown> | undefined;
  if (!event) {
    return;
  }
  processSlackEvent(event).catch((error) => {
    console.error("slack event error", error);
  });
}

// Newest snapshot stored for a repo (sails and workspaces both count) — the base a
// Slack `launch` boots from. Returns the owning account so the new sail lands in
// the same account that uploaded the snapshot.
function latestSnapshotForRepo(repoName: string): { key: string; accountId: string } | null {
  const rows = [
    latestSailSnapshotForRepo.get(repoName),
    latestWorkspaceSnapshotForRepo.get(repoName),
  ].filter((row): row is Record<string, unknown> => Boolean(row));
  rows.sort((a, b) => String(b.updated_at || "").localeCompare(String(a.updated_at || "")));
  const newest = rows[0];
  if (!newest) {
    return null;
  }
  return { key: String(newest.snapshot_key), accountId: String(newest.account_id) };
}

function listSnapshotRepoSummaries(): { repo: string; updatedAt: string }[] {
  const merged = new Map<string, string>();
  const rows = [
    ...(listSailSnapshotRepos.all() as Record<string, unknown>[]),
    ...(listWorkspaceSnapshotRepos.all() as Record<string, unknown>[]),
  ];
  for (const row of rows) {
    const repo = String(row.repo_name || "");
    const at = String(row.updated_at || "");
    if (!repo) {
      continue;
    }
    const prev = merged.get(repo);
    if (!prev || at > prev) {
      merged.set(repo, at);
    }
  }
  return [...merged.entries()]
    .map(([repo, updatedAt]) => ({ repo, updatedAt }))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

// Messages sent from Slack to a sleeping instance: the machine is woken and the
// message is delivered once its worker WS reconnects. Bounded per sail so a sail
// that never comes back cannot hoard memory.
const pendingSlackInputs = new Map<string, { message: string; threadTs?: string }[]>();

function queuePendingSlackInput(sailId: string, message: string, threadTs?: string): void {
  const queue = pendingSlackInputs.get(sailId) ?? [];
  queue.push({ message, threadTs });
  while (queue.length > 20) {
    queue.shift();
  }
  pendingSlackInputs.set(sailId, queue);
}

function flushPendingSlackInputs(sailId: string): void {
  const queue = pendingSlackInputs.get(sailId);
  if (!queue || queue.length === 0) {
    return;
  }
  pendingSlackInputs.delete(sailId);
  // Give the resumed agent PTY a beat to be ready before typing into it.
  setTimeout(() => {
    for (const item of queue) {
      const delivered = sendInputToChannel("sail", sailId, item.message, true);
      if (delivered) {
        scheduleOutputEcho(sailId, item.threadTs);
      } else if (item.threadTs) {
        void postToSlack(
          `*${sailId}* reconnected but did not accept the queued message; send it again.`,
          item.threadTs,
        );
      }
    }
  }, 3000);
}

async function processSlackEvent(event: Record<string, unknown>): Promise<void> {
  const type = String(event.type || "");
  // Ignore anything the bot itself posted, and edits/joins/etc.
  if (event.bot_id || event.subtype) {
    return;
  }
  if (type !== "app_mention" && type !== "message") {
    return;
  }
  const text = typeof event.text === "string" ? event.text : "";
  const ts = typeof event.ts === "string" ? event.ts : undefined;
  const threadTs = typeof event.thread_ts === "string" ? event.thread_ts : undefined;
  const inThread = Boolean(threadTs);

  // Plain channel chatter is not for us — only act on @mentions and on replies
  // inside a thread we own.
  const threadSail = threadTs
    ? (findSailBySlackThread.get(threadTs) as Record<string, unknown> | undefined)
    : undefined;
  if (type === "message" && !threadSail) {
    return;
  }

  const command = parseSlackCommand(text, { inThread });
  const replyThread = threadTs ?? ts;

  // The channel is shared across accounts, so authorize the sender before any command
  // that reads output or controls an instance. Without an allowlist, fail closed.
  if (command.action !== "help") {
    const sender = typeof event.user === "string" ? event.user : "";
    if (!sender || !slackAllowedUsers.has(sender)) {
      await postToSlack(
        "You're not authorized to control cloud instances from Slack. Ask an admin to add your Slack user ID to RUDDER_SLACK_ALLOWED_USERS.",
        replyThread,
      );
      return;
    }
  }

  switch (command.action) {
    case "help":
      await postToSlack(SLACK_HELP_TEXT, replyThread);
      return;
    case "list": {
      const sails = listRunningSails.all().map(rowToSail);
      if (sails.length === 0) {
        await postToSlack("No running cloud instances. Start one with `rudder cloud \"<task>\"`.", replyThread);
        return;
      }
      const lines = sails.map((s) => {
        const live = instanceHasLiveWorker("sail", s.id) ? "🟢" : "⚪️";
        return `${live} *${s.id}* — ${s.status}${s.task ? ` · ${s.task}` : ""}`;
      });
      await postToSlack(`*Cloud instances*\n${lines.join("\n")}`, replyThread);
      return;
    }
    case "output": {
      const tail = readChannelOutput("sail", command.id);
      await postToSlack(
        instanceHasLiveWorker("sail", command.id)
          ? formatOutputForSlack(tail)
          : `*${command.id}* is not connected.`,
        replyThread,
      );
      return;
    }
    case "stop": {
      const row = findSailById.get(command.id) as Record<string, unknown> | undefined;
      if (!row) {
        await postToSlack(`No instance \`${command.id}\`.`, replyThread);
        return;
      }
      const accountId = String(row.account_id);
      const sail = getAccountSail(command.id, accountId);
      if (sail) {
        await mutateSail(sail, accountId, "stop").catch(() => undefined);
      }
      await postToSlack(`🛑 Stopping *${command.id}*.`, replyThread);
      return;
    }
    case "pause":
    case "resume": {
      const row = findSailById.get(command.id) as Record<string, unknown> | undefined;
      const accountId = row ? String(row.account_id) : "";
      const sail = accountId ? getAccountSail(command.id, accountId) : null;
      if (!sail) {
        await postToSlack(`No instance \`${command.id}\`.`, replyThread);
        return;
      }
      try {
        await mutateSail(sail, accountId, command.action);
        await postToSlack(
          command.action === "pause" ? `⏸️ Paused *${command.id}*.` : `▶️ Waking *${command.id}*.`,
          replyThread,
        );
      } catch (error) {
        await postToSlack(
          `${command.action} failed: ${error instanceof Error ? error.message : String(error)}`,
          replyThread,
        );
      }
      return;
    }
    case "repos": {
      const repos = listSnapshotRepoSummaries();
      if (repos.length === 0) {
        await postToSlack(
          "No repo snapshots yet. Run `rudder cloud` from a repo once to upload one.",
          replyThread,
        );
        return;
      }
      const lines = repos
        .slice(0, 20)
        .map((r) => `• *${r.repo}* — snapshot from ${r.updatedAt.slice(0, 10) || "unknown"}`);
      await postToSlack(
        `*Launchable repos*\n${lines.join("\n")}\nStart one with \`launch <repo> <task>\`.`,
        replyThread,
      );
      return;
    }
    case "launch": {
      const found = latestSnapshotForRepo(command.repo);
      if (!found) {
        await postToSlack(
          `No snapshot for *${command.repo}*. Run \`rudder cloud\` from that repo once, or say \`repos\` to see what's launchable.`,
          replyThread,
        );
        return;
      }
      try {
        const sail = await createSail(
          found.accountId,
          { runtime: "fly", task: command.task, repoName: command.repo },
          undefined,
          found.key,
        );
        // createSail already announces the new instance as its own thread root;
        // this reply just closes the loop on the command itself.
        await postToSlack(
          `🚀 Launching *${sail.id}* on *${command.repo}* — ${command.task}`,
          replyThread,
        );
      } catch (error) {
        await postToSlack(
          `Launch failed: ${error instanceof Error ? error.message : String(error)}`,
          replyThread,
        );
      }
      return;
    }
    case "talk":
    case "thread-reply": {
      const targetId = command.action === "talk" ? command.id : String(threadSail?.id || "");
      const message = command.message;
      if (!targetId) {
        await postToSlack("Which instance? Use `talk <id> <message>` or reply in an instance thread.", replyThread);
        return;
      }
      if (!message) {
        return;
      }
      // Route the echo into the instance's own thread when we know it.
      const sailRow = findSailById.get(targetId) as Record<string, unknown> | undefined;
      const ownThread = optionalString(sailRow?.slack_thread_ts) ?? replyThread;
      const delivered = sendInputToChannel("sail", targetId, message, true);
      if (!delivered) {
        // The instance is asleep (idle-suspended) or its worker dropped. For a
        // live-able Fly sail, wake the machine and deliver the message once its
        // worker reconnects — this is what makes 24/7 Slack control feel always-on.
        const accountId = sailRow ? String(sailRow.account_id) : "";
        const sail = accountId ? getAccountSail(targetId, accountId) : null;
        const wakeable = sail?.runtime === "fly"
          && Boolean(sail.machineId)
          && sail.status !== "completed"
          && sail.status !== "failed";
        if (sail && wakeable) {
          queuePendingSlackInput(targetId, message, ownThread);
          try {
            await mutateSail(sail, accountId, "resume");
            await postToSlack(
              `⏰ *${targetId}* was asleep — waking it; your message will be delivered when it reconnects.`,
              replyThread,
            );
          } catch (error) {
            pendingSlackInputs.delete(targetId);
            await postToSlack(
              `*${targetId}* is not connected and could not be woken: ${error instanceof Error ? error.message : String(error)}`,
              replyThread,
            );
          }
          return;
        }
        await postToSlack(`*${targetId}* is not connected right now.`, replyThread);
        return;
      }
      scheduleOutputEcho(targetId, ownThread);
      return;
    }
  }
}

function listAccountSails(accountId: string): Sail[] {
  return listSailsForAccount.all(accountId).map(rowToSail);
}

function getAccountSail(id: string, accountId: string): Sail | null {
  const row = findSail.get(id, accountId);
  return row ? rowToSail(row) : null;
}

function rowToSail(row: unknown): Sail {
  const value = row as Record<string, unknown>;
  return {
    id: String(value.id),
    status: String(value.status) as SailStatus,
    runtime: sailRuntimeValue(optionalString(value.runtime)),
    repoName: optionalString(value.repo_name),
    task: optionalString(value.task),
    branch: optionalString(value.branch),
    machineId: optionalString(value.machine_id),
    machineState: optionalString(value.machine_state),
    snapshotKey: optionalString(value.snapshot_key),
    lastHeartbeatAt: optionalString(value.last_heartbeat_at),
    slackThreadTs: optionalString(value.slack_thread_ts),
    failureReason: optionalString(value.failure_reason),
    createdAt: String(value.created_at),
    updatedAt: String(value.updated_at),
  };
}

function sailRuntimeFromBody(body: Json): SailRuntime {
  const worker = objectField(body, "worker");
  const raw = stringField(body, "runtime") || stringField(worker, "type") || stringField(worker, "runtime");
  return sailRuntimeValue(raw);
}

function sailRuntimeValue(raw: string | undefined): SailRuntime {
  const value = (raw || "fly").trim().toLowerCase();
  if (value === "fly" || value === "fly-machine" || value === "fly-machines") {
    return "fly";
  }
  if (value === "byo" || value === "byoc" || value === "byo-vm" || value === "manual" || value === "self-hosted" || value === "vm") {
    return "byo-vm";
  }
  throw badRequest(`unsupported cloud runtime: ${raw}`);
}

function flyStateToSailStatus(state: string | undefined): SailStatus {
  switch (state) {
    case "started":
    case "starting":
      return "running";
    case "suspended":
    case "stopped":
    case "stopping":
      return "paused";
    case "destroyed":
      return "completed";
    case "failed":
      return "failed";
    default:
      return "queued";
  }
}

function requireBearer(req: IncomingMessage): { accountId: string; email?: string } {
  const authHeader = req.headers.authorization || "";
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice("Bearer ".length).trim() : "";
  if (!token.startsWith("rdr_")) {
    throw unauthorized();
  }
  const hash = tokenHash(token);
  const row = findToken.get(hash) as Record<string, unknown> | undefined;
  if (!row) {
    throw unauthorized();
  }
  touchToken.run(new Date().toISOString(), hash);
  return {
    accountId: String(row.account_id),
    email: optionalString(row.email),
  };
}

function requireAdmin(authContext: { email?: string }): void {
  const email = authContext.email?.toLowerCase();
  if (!email || !adminEmails.has(email)) {
    throw unauthorized();
  }
}

function requireWorkerBearer(req: IncomingMessage, sailRow: Record<string, unknown>): void {
  const authHeader = req.headers.authorization || "";
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice("Bearer ".length).trim() : "";
  const expected = optionalString(sailRow.worker_token_hash);
  // A repo added while a replacement was pending copied only the old hash, so it
  // also accepts the replacement its home is waiting on.
  const homeRow = sailRow.source_kind === "home-repo" && optionalString(sailRow.home_id)
    ? findWorkspaceById.get(String(sailRow.home_id)) as Record<string, unknown> | undefined
    : undefined;
  const next = optionalString(sailRow.worker_token_next_hash) ?? optionalString(homeRow?.worker_token_next_hash);
  const hash = token.startsWith("rdrw_") ? tokenHash(token) : "";
  if (hash && next && hash === next) {
    // The home booted with the token its idle update gave it. From now on that
    // is the only one: the token it replaced stops working.
    promoteWorkerToken(next, new Date().toISOString());
    schedulePersistDatabase();
    return;
  }
  if (!hash || !expected || hash !== expected) {
    throw unauthorized();
  }
}

type SocialProviders = NonNullable<Parameters<typeof betterAuth>[0]["socialProviders"]>;

function createBetterAuth() {
  return betterAuth({
    baseURL: authBaseURL,
    secret: requiredEnv("BETTER_AUTH_SECRET"),
    database,
    socialProviders: socialProviders(),
    // One person, several providers: a Google sign-in with the same verified
    // email as an existing GitHub account is the SAME Rudder account (and so
    // sees the same home machine), not a fresh empty one.
    account: {
      accountLinking: {
        enabled: true,
        trustedProviders: ["google", "github", "apple"],
      },
    },
    // A sign-in whose state is gone (expired, opened in another browser)
    // has no errorCallbackURL to go to; without this it fell through to the
    // server root, the old CLI login page.
    onAPIError: { errorURL: `${baseURL.replace(/\/$/, "")}/app/signin-error` },
    // The session cookie is HttpOnly. Every answer that sets or clears it does
    // the same to `rudder_viewer`, an opaque id of that session the page can
    // read, so the app knows whose project list it kept (app/last-seen.js). It
    // signs in nobody and nothing here reads it.
    hooks: {
      after: createAuthMiddleware(async (ctx) => {
        const { authCookies, newSession, responseHeaders, sessionConfig } = ctx.context;
        const { name, attributes } = authCookies.sessionToken;
        if (!responseHeaders?.getSetCookie().some((cookie) => cookie.startsWith(`${name}=`))) {
          return;
        }
        ctx.setCookie("rudder_viewer", newSession ? tokenHash(newSession.session.id) : "", {
          ...attributes,
          httpOnly: false,
          maxAge: newSession ? sessionConfig.expiresIn : 0,
        });
      }),
    },
  });
}

function refreshAuthHandler(force = false): void {
  const nextFingerprint = providerFingerprint();
  if (!force && nextFingerprint === authProviderFingerprint) {
    return;
  }
  authProviderFingerprint = nextFingerprint;
  auth = createBetterAuth();
  authHandler = toNodeHandler(auth.handler);
}

function providerFingerprint(): string {
  return JSON.stringify(configuredProviders());
}

function configuredProviders(): JsonRecord {
  return {
    google: Boolean(oauthValue("GOOGLE_CLIENT_ID", "google_client_id") && oauthValue("GOOGLE_CLIENT_SECRET", "google_client_secret")),
    github: Boolean(oauthValue("GITHUB_CLIENT_ID", "github_client_id") && oauthValue("GITHUB_CLIENT_SECRET", "github_client_secret")),
    githubDevice: Boolean(githubDeviceClientId),
    apple: Boolean(appleBundleId),
  };
}

function socialProviders(): SocialProviders {
  const providers: SocialProviders = {};
  const googleClientId = oauthValue("GOOGLE_CLIENT_ID", "google_client_id");
  const googleClientSecret = oauthValue("GOOGLE_CLIENT_SECRET", "google_client_secret");
  const githubClientId = oauthValue("GITHUB_CLIENT_ID", "github_client_id");
  const githubClientSecret = oauthValue("GITHUB_CLIENT_SECRET", "github_client_secret");
  // Always show the account picker. The iOS and Mac shells sign in through
  // the system browser's shared cookies, so without it Google (and GitHub)
  // silently reuse whichever account is already signed in there, and after
  // signing out there is no way to pick a different one.
  if (googleClientId && googleClientSecret) {
    providers.google = {
      clientId: googleClientId,
      clientSecret: googleClientSecret,
      prompt: "select_account",
    };
  }
  if (githubClientId && githubClientSecret) {
    providers.github = {
      clientId: githubClientId,
      clientSecret: githubClientSecret,
      prompt: "select_account",
    };
  }
  if (appleBundleId) {
    providers.apple = {
      clientId: appleBundleId,
      appBundleIdentifier: appleBundleId,
      verifyIdToken: verifyAppleIdentityToken,
    };
  }
  return providers;
}

// The identity token is Apple's (signed by one of its published keys), made
// for this app, still valid, and answers the nonce the app made for this one
// sign-in: the app sends Apple the nonce's SHA-256 and sends the nonce itself
// here. An address Apple has not verified is refused, because a trusted
// provider's sign-in joins the existing account with the same address.
async function verifyAppleIdentityToken(token: string, nonce?: string): Promise<boolean> {
  if (!appleKeys || !nonce) {
    return false;
  }
  try {
    const { payload } = await jwtVerify(token, appleKeys, {
      algorithms: ["RS256"],
      issuer: "https://appleid.apple.com",
      audience: appleBundleId,
      requiredClaims: ["exp", "sub"],
    });
    return payload.nonce === createHash("sha256").update(nonce).digest("hex")
      && (payload.email_verified === true || payload.email_verified === "true");
  } catch {
    return false;
  }
}

function oauthValue(envName: string, settingKey: string): string | undefined {
  return process.env[envName] || settingValue(settingKey);
}

function settingValue(key: string): string | undefined {
  const row = getSetting.get(key) as Record<string, unknown> | undefined;
  return typeof row?.value === "string" && row.value.length > 0 ? row.value : undefined;
}

function setSetting(key: string, value: string): void {
  upsertSetting.run({ key, value, updatedAt: new Date().toISOString() });
}

function ensureColumn(table: string, column: string, definition: string): void {
  const rows = database.prepare(`pragma table_info(${table})`).all() as Array<{ name?: string }>;
  if (rows.some((row) => row.name === column)) {
    return;
  }
  database.prepare(`alter table ${table} add column ${column} ${definition}`).run();
}

function renderHome(res: ServerResponse): void {
  sendHtml(res, renderShell({
    title: "Rudder Cloud",
    body: `
      <section class="hero">
        <h1>Rudder Cloud.</h1>
        <p class="lede">The control plane that lets Rudder hand off coding-agent runs to managed cloud workers. Sign in to connect a laptop.</p>
        <div class="card">
          <a class="provider" href="/cli/login"><span class="icon" aria-hidden="true">${BRAND_SVG}</span><span>Sign in to Rudder Cloud</span></a>
          <div class="device">Or run <code>rudder login</code> from the CLI to open this page with a device code attached.</div>
        </div>
      </section>
    `,
  }));
}

function renderSuccessPage(res: ServerResponse, login: DeviceLogin): void {
  const signedInAs = login.email ? `Signed in as <strong>${escapeHtml(login.email)}</strong>. ` : "";
  if (login.client === "mac") {
    // rudder:// with no token only brings the app forward: the Mac app gets
    // its token by polling, never from a link.
    sendHtml(res, renderShell({
      title: "Signed in · Rudder",
      body: `
      <section class="hero">
        <h1>You're in.</h1>
        <p class="lede">${signedInAs}Rudder on your Mac is signed in. You can close this tab.</p>
        <p><a class="btn-primary" href="rudder://open">Open Rudder</a></p>
      </section>
    `,
    }));
    return;
  }
  sendHtml(res, renderShell({
    title: "Signed in · Rudder Cloud",
    body: `
      <section class="hero">
        <h1>You're in.</h1>
        <p class="lede">${signedInAs}You can close this tab. The Rudder CLI will pick up the session in a moment.</p>
        <div class="card">
          <span class="pill">Logged in</span>
          <p class="muted" style="margin-top:14px">Try it next:</p>
          <p><code class="kbd">rudder cloud list</code> &middot; <code class="kbd">rudder sail "fix the failing tests"</code></p>
        </div>
      </section>
    `,
  }));
}

function renderExpiredPage(res: ServerResponse, status = 400): void {
  sendHtml(res, renderShell({
    title: "Login expired · Rudder Cloud",
    body: `
      <section class="hero">
        <h1>Session expired.</h1>
        <p class="lede">This login link has timed out.</p>
        <div class="card">
          <p class="muted" style="margin-top:0">Run the command again to start a fresh session:</p>
          <p><code class="kbd">rudder login</code></p>
        </div>
      </section>
    `,
  }), status);
}

async function readJsonBody(req: IncomingMessage, maxBytes = DEFAULT_MAX_BODY_BYTES): Promise<Json> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      req.destroy();
      throw payloadTooLarge();
    }
    chunks.push(buf);
  }
  if (chunks.length === 0) {
    return {};
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Json;
}

function objectField(value: Json | undefined, field: string): JsonRecord | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const next = value[field];
  return next && typeof next === "object" && !Array.isArray(next) ? next : undefined;
}

function stringField(value: Json | undefined, field: string): string | undefined {
  return value && typeof value === "object" && !Array.isArray(value) && typeof value[field] === "string"
    ? value[field]
    : undefined;
}
function numberField(value: Json | undefined, field: string): number | undefined {
  const raw = value && typeof value === "object" && !Array.isArray(value) ? value[field] : undefined;
  const num = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
  return Number.isFinite(num) && num >= 0 ? Math.floor(num) : undefined;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function sendJson(res: ServerResponse, status: number, body: Json): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function sendHtml(res: ServerResponse, body: string, status = 200): void {
  res.writeHead(status, { "content-type": "text/html; charset=utf-8" });
  res.end(body);
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function imageWithTag(image: string, tag: string): string {
  if (image.includes("@")) {
    return image;
  }
  const slashIndex = image.lastIndexOf("/");
  const tagIndex = image.lastIndexOf(":");
  if (tagIndex > slashIndex) {
    return `${image.slice(0, tagIndex + 1)}${tag}`;
  }
  return `${image}:${tag}`;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

async function getBetterAuthSession(req: IncomingMessage): Promise<{ user?: { id?: string; email?: string } } | null> {
  try {
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (Array.isArray(value)) {
        headers.set(key, value.join(", "));
      } else if (value) {
        headers.set(key, value);
      }
    }
    return await (auth.api as unknown as {
      getSession(input: { headers: Headers }): Promise<{ user?: { id?: string; email?: string } } | null>;
    }).getSession({ headers });
  } catch {
    return null;
  }
}

function parseJson(text: string): Json {
  try {
    return JSON.parse(text) as Json;
  } catch {
    return text;
  }
}

function responseErrorMessage(value: Json | null): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  return typeof value.error === "string"
    ? value.error
    : typeof value.message === "string"
      ? value.message
      : undefined;
}

function appendHeader(existing: number | string | string[] | undefined, value: string): string[] {
  if (Array.isArray(existing)) {
    return [...existing, value];
  }
  if (typeof existing === "string") {
    return [existing, value];
  }
  if (typeof existing === "number") {
    return [String(existing), value];
  }
  return [value];
}

function splitSetCookieHeader(value: string | null): string[] {
  if (!value) {
    return [];
  }
  return value.split(/,(?=\s*[^;,]+=)/).map((cookie) => cookie.trim()).filter(Boolean);
}

function ensureCloudRuntimeConfigured(runtime: SailRuntime): void {
  ensureS3Configured();
  if (runtime === "fly") {
    ensureFlyConfigured();
  }
}

function ensureS3Configured(): void {
  if (!snapshotBucket) {
    throw new Error("RUDDER_S3_BUCKET is required for cloud snapshots");
  }
}

function ensureFlyConfigured(): void {
  if (!flyApiToken) {
    throw new Error("FLY_API_TOKEN is required to create Fly Machines");
  }
  if (!flyAppName) {
    throw new Error("FLY_APP_NAME is required to create Fly Machines");
  }
  if (!flyWorkerImage) {
    throw new Error("RUDDER_WORKER_IMAGE is required to create Fly Machines");
  }
}

function badRequest(message: string): Error {
  const error = new Error(message);
  (error as Error & { status?: number }).status = 400;
  return error;
}

function unauthorized(): Error {
  const error = new Error("unauthorized");
  (error as Error & { status?: number }).status = 401;
  return error;
}

function httpError(status: number, message: string): Error {
  const error = new Error(message);
  (error as Error & { status?: number }).status = status;
  return error;
}

function appPrompt(body: Json, key: "text" | "prompt"): string {
  const text = (stringField(body, key) ?? "").trim();
  const error = chatMessageSizeError(text);
  if (error) throw httpError(413, error);
  return text;
}

function payloadTooLarge(): Error {
  const error = new Error("payload too large");
  (error as Error & { status?: number }).status = 413;
  return error;
}

function requiredEnv(name: string, fallback?: string): string {
  const value = process.env[name] || fallback;
  if (!value) {
    throw new Error(`${name} is required`);
  }
  return value;
}

function tokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex").slice(0, 32);
}

// ---------------------------------------------------------------------------
// Home machine: one long-lived Fly machine per account holding every repo.
//
// The home row (source_kind "home") owns the machine and its volume. Each repo
// opened on it is a "home-repo" row: it owns no machine, shares the home's
// worker token, and keeps the ordinary workspace PTY channel so `rudder cloud`
// attaches to its dashboard exactly like a per-repo workspace. The supervisor
// on the machine holds one CONTROL socket (/api/rudder/home/<id>/control) that
// carries the repo list down, project state up, and RPCs both ways; the phone
// app is served from that state and those RPCs.
// ---------------------------------------------------------------------------

const HOME_WORKSPACE_KEY = "home";
const homeCpuKind = process.env.RUDDER_HOME_CPU_KIND || "performance";
const homeCpus = Number(process.env.RUDDER_HOME_CPUS || 4);
const homeMemoryMb = Number(process.env.RUDDER_HOME_MEMORY_MB || 16384);
const homeVolumeGb = Number(process.env.RUDDER_HOME_VOLUME_GB || 50);
const homeIdleMs = Number(process.env.RUDDER_HOME_IDLE_MS || 2 * 60 * 60 * 1000);
const HOME_RPC_TIMEOUT_MS = 20_000;

type HomeAgent = JsonRecord;
type HomeProject = {
  workspaceId: string;
  repo: string;
  name: string;
  path?: string;
  dashboard?: string;
  error?: string;
  // The All agents chat's project, marked by a supervisor that serves its tools.
  coordinator?: boolean;
  agents?: HomeAgent[];
  /** Chats closed in the last day (worker closed-chats.mjs), for Show closed. */
  closed?: JsonRecord[];
  ports?: JsonRecord[];
  plan?: JsonRecord | null;
  warm?: JsonRecord | null;
};
type HomeState = {
  projects: HomeProject[];
  tailnet?: JsonRecord;
  credentials?: JsonRecord;
  logins?: JsonRecord;
  /** What the home runs on: { kind, image } (home.mjs hostInfo). */
  host?: JsonRecord;
  updatedAt: string;
  /** The control socket that sent it: the state is live only while that
   * socket is the open control socket (homeStateLive). */
  via?: WebSocket;
};
const homeControls = new Map<string, WebSocket>();
const homeStates = new Map<string, HomeState>();
const homeRpcSessions = new HomeControlSessions<WebSocket, Json>({
  isOpen: (socket) => isOpen(socket),
  send: (socket, data) => sendSocket(socket, data),
});
const chatWatch = new ChatWatch((homeId, message) => { sendSocket(homeControls.get(homeId), JSON.stringify(message)); });
const homeStarts = new Map<string, Promise<Workspace>>();
// Settings > Production releases (releases.ts): what each surface runs now.
const readReleases = releaseBoard({
  fetch,
  cloud: { version: process.env.RUDDER_VERSION, commit: process.env.RUDDER_COMMIT, startedAt: new Date().toISOString() },
  workerImage: flyWorkerImage,
  homeImages: () => [...homeStates.keys()].filter(homeStateLive).map((id) => optionalString(homeStates.get(id)?.host?.image) ?? null),
});

const listHomeRepoRows = database.prepare(
  "select * from rudder_workspaces where home_id = ? and source_kind = 'home-repo' and status <> 'deleting' order by repo_name",
);
const setHomeRepoPinned = database.prepare(
  "update rudder_workspaces set pinned_at = @pinnedAt where id = @id and account_id = @accountId",
);
// The colors a project's tab group can have (the app's tab-groups.js COLORS).
const PROJECT_COLORS = ["rose", "plum", "violet", "slate", "sage", "olive", "clay", "grey"];
const setHomeRepoColor = database.prepare(
  "update rudder_workspaces set color = @color where id = @id and account_id = @accountId",
);
const setHomeRepoSortOrder = database.prepare(
  "update rudder_workspaces set sort_order = @sortOrder where id = @id and account_id = @accountId",
);
const saveHomeRepoOrder = database.transaction((accountId: string, rows: { id: string; sortOrder: number | null }[]) => {
  for (const row of rows) setHomeRepoSortOrder.run({ ...row, accountId });
});
const setHomeRepoStatus = database.prepare(`
  update rudder_workspaces set status = @status, updated_at = @updatedAt
  where home_id = @homeId and source_kind = 'home-repo' and status not in ('deleting')
`);
const setHomeRepoTokens = database.prepare(`
  update rudder_workspaces set worker_token_hash = @workerTokenHash, worker_token_next_hash = null, worker_token_next_at = null, updated_at = @updatedAt
  where home_id = @homeId and source_kind = 'home-repo'
`);
const setRepoFailure = database.prepare(
  "update rudder_workspaces set failure_reason = ?, updated_at = ? where id = ? and source_kind = 'home-repo'",
);

function findHomeRow(accountId: string): Workspace | null {
  const row = findWorkspaceByKey.get(accountId, HOME_WORKSPACE_KEY) as Record<string, unknown> | undefined;
  return row ? rowToWorkspace(row) : null;
}

function homeRepoKey(slug: string): string {
  return `home:${slug.toLowerCase()}`;
}

// The user's projects on a home. The "All agents" chat's hidden project
// (isCoordinatorRow) is never one of them: it is listed, matched, synced,
// digested and notified nowhere. Only the machine's own bookkeeping (pushing
// repos to the supervisor, deleting, fencing, dir names, client counts) reads
// every row, through allHomeRepos.
function homeRepos(homeId: string): Workspace[] {
  return allHomeRepos(homeId).filter((row) => !isCoordinatorRow(row));
}

function allHomeRepos(homeId: string): Workspace[] {
  return (listHomeRepoRows.all(homeId) as Record<string, unknown>[]).map(rowToWorkspace);
}

// The home machine is the expensive thing, so starting it is single-flight per
// account: the CLI, the phone and a second terminal can all ask at once.
async function ensureHomeRunning(accountId: string, region?: string | null): Promise<Workspace> {
  // A supervisor holding its control socket is proof the machine is up: no
  // need to ask Fly.
  const known = findHomeRow(accountId);
  if (known) {
    noteHomeUsed(known.id);
  }
  if (known && known.status === "running" && isOpen(homeControls.get(known.id))) {
    return known;
  }
  // An external host starts and stops on that host, never from here.
  if (known?.hostKind === "external") {
    return externalHomeRunning(known);
  }
  const inFlight = homeStarts.get(accountId);
  if (inFlight) {
    return await inFlight;
  }
  const promise = startHome(accountId, region).finally(() => homeStarts.delete(accountId));
  homeStarts.set(accountId, promise);
  return await promise;
}

// An external home is running exactly when its supervisor holds the control
// socket: there is no provider to ask and nothing to start.
function externalHomeRunning(home: Workspace): Workspace {
  if (!isOpen(homeControls.get(home.id))) {
    throw httpError(503, HOME_HOST_OFFLINE);
  }
  if (home.status !== "running") {
    const now = new Date().toISOString();
    updateWorkspaceMachine.run({ id: home.id, status: "running", machineId: home.machineId ?? null, machineState: "external", updatedAt: now });
    setHomeRepoStatus.run({ homeId: home.id, status: "running", updatedAt: now });
  }
  return rowToWorkspace(findWorkspaceById.get(home.id));
}

async function startHome(accountId: string, region?: string | null): Promise<Workspace> {
  const existing = findHomeRow(accountId);
  if (existing?.hostKind === "external") {
    return externalHomeRunning(existing);
  }
  ensureCloudRuntimeConfigured("fly");
  if (!existing) {
    return await createHome(accountId, region ?? null);
  }
  if (existing.status === "deleting") {
    throw badRequest("the home machine is being deleted; try again in a minute");
  }
  let machine: FlyMachine | null = null;
  if (existing.machineId) {
    try {
      machine = await flyRequest<FlyMachine>(
        `/v1/apps/${encodeURIComponent(flyAppName)}/machines/${encodeURIComponent(existing.machineId)}`,
        { method: "GET" },
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!/not found|404/i.test(message)) {
        throw error;
      }
      machine = null;
    }
  }
  const now = new Date().toISOString();
  if (machine && (machine.state === "started" || machine.state === "starting")) {
    updateWorkspaceMachine.run({ id: existing.id, status: "running", machineId: existing.machineId ?? null, machineState: machine.state ?? null, updatedAt: now });
    setHomeRepoStatus.run({ homeId: existing.id, status: "running", updatedAt: now });
    updateWorkspaceActivity.run({ id: existing.id, lastActivityAt: now, updatedAt: now });
    return rowToWorkspace(findWorkspaceById.get(existing.id));
  }
  if (machine?.id && machine.state !== "destroyed" && machine.state !== "destroying") {
    // Wait out a machine that is mid-stop: starting it then fails.
    for (let attempt = 0; attempt < 15 && machine?.state === "stopping"; attempt += 1) {
      await sleep(1000);
      machine = await flyRequest<FlyMachine>(
        `/v1/apps/${encodeURIComponent(flyAppName)}/machines/${encodeURIComponent(machine.id!)}`,
        { method: "GET" },
      ).catch(() => machine);
    }
    try {
      const started = await warmRestartWorkspaceMachine({ machineId: machine!.id!, snapshotKey: "" });
      const result = workspaceStartResult(started?.state);
      updateWorkspaceMachine.run({ id: existing.id, status: result.status, machineId: started?.id ?? machine!.id!, machineState: result.machineState, updatedAt: now });
      setHomeRepoStatus.run({ homeId: existing.id, status: result.status, updatedAt: now });
      updateWorkspaceActivity.run({ id: existing.id, lastActivityAt: now, updatedAt: now });
      return rowToWorkspace(findWorkspaceById.get(existing.id));
    } catch (error) {
      recordStartFailure("workspace", existing.id, error);
      throw error;
    }
  }
  // The machine is gone (destroyed out of band, or never created): make a new
  // one on the same volume. A new machine means a new worker token, which every
  // repo row shares.
  return await recreateHomeMachine(existing);
}

// Where a home pushes its metrics (observability/). Passed through only when
// the control plane itself is configured, so homes stay silent otherwise.
function homeTelemetryEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ["RUDDER_OTEL_ENDPOINT", "RUDDER_OTEL_TOKEN"]) {
    const value = process.env[key]?.trim();
    if (value) env[key] = value;
  }
  return env;
}

function homeMachineParams(home: { id: string; accountId: string }, workerToken: string, region: string, volumeId?: string): CreateWorkspaceMachineParams {
  return {
    workspaceId: home.id,
    accountId: home.accountId,
    workerToken,
    repoName: "home",
    region,
    volumeId,
    guest: { cpu_kind: homeCpuKind, cpus: homeCpus, memory_mb: homeMemoryMb },
    env: { RUDDER_HOME: "1", ...homeTelemetryEnv() },
    namePrefix: "rudder-home",
  };
}

async function createHome(accountId: string, region: string | null): Promise<Workspace> {
  const now = new Date().toISOString();
  const id = uniqueWorkspaceId("home");
  const workerToken = `rdrw_${randomBytes(32).toString("base64url")}`;
  insertWorkspace.run({
    id,
    accountId,
    workspaceKey: HOME_WORKSPACE_KEY,
    repoName: "home",
    status: "queued",
    machineId: null,
    machineState: null,
    snapshotKey: null,
    snapshotFingerprint: null,
    region,
    volumeId: null,
    workerTokenHash: tokenHash(workerToken),
    sourceKind: "home",
    repoUrl: null,
    gitRef: null,
    lastActivityAt: now,
    lastHeartbeatAt: null,
    createdAt: now,
    updatedAt: now,
  });
  const regionToUse = region ?? flyRegion;
  try {
    const volume = await createWorkspaceVolumeNamed(workspaceVolumeName(id), regionToUse, homeVolumeGb);
    updateWorkspaceVolume.run({ id, volumeId: volume.id ?? null, region: regionToUse, updatedAt: new Date().toISOString() });
    const machine = await createFlyWorkspaceMachine(homeMachineParams({ id, accountId }, workerToken, regionToUse, volume.id));
    const started = workspaceStartResult(machine.state);
    updateWorkspaceMachine.run({ id, status: started.status, machineId: machine.id ?? null, machineState: started.machineState, updatedAt: new Date().toISOString() });
    schedulePersistDatabase();
  } catch (error) {
    recordStartFailure("workspace", id, error);
    throw error;
  }
  captureProductEvent(accountId, "home_created", { region: regionToUse, platform: lastPlatform.get(accountId) ?? "unknown" });
  return rowToWorkspace(findWorkspaceById.get(id));
}

type HomeRegionMove = {
  from: string;
  to: string;
  state: "starting" | "stopping" | "copying" | "starting-machine" | "done" | "failed";
  startedAt: string;
  oldVolumeId?: string;
  newVolumeId?: string;
  error?: string;
};
const homeRegionMoves = new Map<string, HomeRegionMove>();

async function moveHomeRegion(home: Workspace, move: HomeRegionMove): Promise<void> {
  noteHomeUsed(home.id);
  ensureFlyConfigured();
  if ((home.region ?? flyRegion) === move.to) {
    move.state = "done";
    return;
  }
  if (!home.volumeId) {
    throw new Error("the home machine has no volume to move");
  }
  move.oldVolumeId = home.volumeId;
  move.state = "stopping";
  if (home.machineId) {
    await flyRequest(
      `/v1/apps/${encodeURIComponent(flyAppName)}/machines/${encodeURIComponent(home.machineId)}/stop`,
      { method: "POST", body: { signal: "SIGTERM", timeout: "20s" } },
    ).catch(() => undefined);
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const machine = await flyRequest<FlyMachine>(
        `/v1/apps/${encodeURIComponent(flyAppName)}/machines/${encodeURIComponent(home.machineId)}`,
        { method: "GET" },
      ).catch(() => null);
      if (!machine || machine.state === "stopped" || machine.state === "destroyed") {
        break;
      }
      await sleep(2000);
    }
  }
  move.state = "copying";
  const fork = await flyRequest<FlyVolume>(`/v1/apps/${encodeURIComponent(flyAppName)}/volumes`, {
    method: "POST",
    body: {
      name: workspaceVolumeName(home.id, move.to),
      region: move.to,
      size_gb: homeVolumeGb,
      source_volume_id: home.volumeId,
    },
  });
  move.newVolumeId = fork.id;
  // A cross-region fork copies in the background; a machine can attach once
  // the volume is created (Fly hydrates it), but wait for that state.
  for (let attempt = 0; attempt < 180; attempt += 1) {
    const volume = await flyRequest<FlyVolume & { state?: string }>(
      `/v1/apps/${encodeURIComponent(flyAppName)}/volumes/${encodeURIComponent(fork.id ?? "")}`,
      { method: "GET" },
    ).catch(() => null);
    if (volume?.state === "created") {
      break;
    }
    await sleep(5000);
  }
  move.state = "starting-machine";
  if (home.machineId) {
    await destroyFlyMachine(home.machineId);
  }
  const now = new Date().toISOString();
  updateWorkspaceVolume.run({ id: home.id, volumeId: fork.id ?? null, region: move.to, updatedAt: now });
  closeHomeControl(home.id);
  await recreateHomeMachine(rowToWorkspace(findWorkspaceById.get(home.id)));
  move.state = "done";
  console.log(`home ${home.id} moved ${move.from} -> ${move.to}; old volume ${move.oldVolumeId} kept as a backup`);
}

// An external home's control socket is its only sign of life, so connecting
// is what makes it "running" (a stopped row would ignore its heartbeats).
function markExternalHomeRunning(homeId: string): void {
  const row = findWorkspaceById.get(homeId) as Record<string, unknown> | undefined;
  if (!row || homeHostKind(row.host_kind) !== "external" || ["running", "deleting"].includes(String(row.status))) {
    return;
  }
  const now = new Date().toISOString();
  updateWorkspaceMachine.run({ id: homeId, status: "running", machineId: optionalString(row.machine_id) ?? null, machineState: "external", updatedAt: now });
  setHomeRepoStatus.run({ homeId, status: "running", updatedAt: now });
}

function closeHomeControl(homeId: string): void {
  const control = homeControls.get(homeId);
  if (control) {
    homeRpcSessions.closeCurrent(homeId, control);
    homeControls.delete(homeId);
    try { control.close(); } catch { /* ignore */ }
  }
}

// Switching hosts rotates the worker token first, so the old host cannot open
// new sockets; this drops the ones it already holds.
function fenceHomeHost(homeId: string): void {
  closeHomeControl(homeId);
  for (const repo of allHomeRepos(homeId)) {
    try { workspaceChannels.get(repo.id)?.worker?.close(4001, "home host changed"); } catch { /* already closed */ }
  }
}

function rotateHomeWorkerToken(homeId: string, updatedAt: string): string {
  const workerToken = `rdrw_${randomBytes(32).toString("base64url")}`;
  const hash = tokenHash(workerToken);
  updateWorkspaceWorkerToken.run({ id: homeId, workerTokenHash: hash, updatedAt });
  setHomeRepoTokens.run({ homeId, workerTokenHash: hash, updatedAt });
  schedulePersistDatabase();
  return workerToken;
}

// To an external host: a new token (the Fly machine's stops working) handed out
// once, inside the env file the host's container reads. The Fly machine and
// volume are left exactly as they are; nothing here calls Fly. Called again on
// an external home, it moves the home to a new host the same way.
function switchHomeToExternal(home: Workspace): JsonRecord {
  const now = new Date().toISOString();
  const workerToken = database.transaction(() => {
    const token = rotateHomeWorkerToken(home.id, now);
    setHomeHostKind.run({ id: home.id, hostKind: "external", updatedAt: now });
    // Stopped until the host's supervisor connects (markExternalHomeRunning).
    updateWorkspaceMachine.run({ id: home.id, status: "stopped", machineId: home.machineId ?? null, machineState: "external", updatedAt: now });
    setHomeRepoStatus.run({ homeId: home.id, status: "stopped", updatedAt: now });
    return token;
  })();
  fenceHomeHost(home.id);
  schedulePersistDatabase();
  console.log(`[home] ${home.id} switched to an external host`);
  return {
    home: homeSummary(rowToWorkspace(findWorkspaceById.get(home.id))),
    hostKind: "external",
    image: externalHomeImage(flyWorkerImage),
    env: homeHostEnv({ homeId: home.id, accountId: home.accountId, workerToken, cloudUrl: baseURL }),
  };
}

// Back to Fly: the machine kept from before the switch boots with a token that
// no longer works, so it goes (its volume stays) and the home gets a new machine
// and token on that volume. Whatever the external host wrote since the switch
// stays on the host's disk; copying it back is the operator's step.
async function switchHomeToFly(home: Workspace): Promise<Workspace> {
  ensureCloudRuntimeConfigured("fly");
  if (home.hostKind === "external") {
    const now = new Date().toISOString();
    database.transaction(() => {
      rotateHomeWorkerToken(home.id, now);
      setHomeHostKind.run({ id: home.id, hostKind: null, updatedAt: now });
      updateWorkspaceMachine.run({ id: home.id, status: "stopped", machineId: null, machineState: null, updatedAt: now });
      setHomeRepoStatus.run({ homeId: home.id, status: "stopped", updatedAt: now });
    })();
    fenceHomeHost(home.id);
    schedulePersistDatabase();
    console.log(`[home] ${home.id} switched back to Fly`);
    if (home.machineId) {
      await destroyFlyMachine(home.machineId).catch((error) => {
        console.log(`[home] ${home.id} old Fly machine ${home.machineId} not destroyed: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
  }
  return await ensureHomeRunning(home.accountId);
}

// ---------------------------------------------------------------------------
// Update when idle. A release pins a new worker image, but the home machine
// keeps the image it booted with, and restarting it cuts off any agent mid-turn.
// So the control plane waits for a quiet moment: nothing working or waiting on
// a prompt (a restart would drop the hook holding it), and nobody typing, for
// HOME_IDLE_UPDATE_MS. Then the machine is updated in place (same volume and
// config, new image); the boot reopen brings every agent back where it was.
// ---------------------------------------------------------------------------
const HOME_IDLE_UPDATE_MS = Number(process.env.RUDDER_HOME_IDLE_UPDATE_MS || 5 * 60 * 1000);
// The supervisor sends state only when it CHANGES, so a quiet home sends
// nothing: what counts is the latest state, however old. Busy in the latest
// state means busy now (an agent working steadily may not change its state for
// minutes); idle since the state that last said busy.
const homeBusyAt = new Map<string, number>();
const homeBusyNow = new Map<string, boolean>();
const homeImageChecked = new Map<string, { at: number; image: string | null }>();
const homeUpdating = new Map<string, number>();
const homeUpdateFlights = new Set<string>();
// A replacement token the home has not connected with blocks another update
// for this long, then the next update replaces it. Until then it stays
// accepted, so a slow pull that finishes late still connects. Without this, an
// update whose host failed before the home could report it (an image before
// 4.2.9, or a host that never ran the update) blocked every later one.
const HOME_UPDATE_TOKEN_TTL_MS = Number(process.env.RUDDER_HOME_UPDATE_TOKEN_TTL_MS || 20 * 60 * 1000);

/** Whether a home's replacement token is still waiting for the home to use it. */
function homeUpdatePending(raw: Record<string, unknown> | undefined, now = Date.now()): boolean {
  if (!optionalString(raw?.worker_token_next_hash)) {
    return false;
  }
  const issuedAt = Date.parse(String(raw?.worker_token_next_at ?? ""));
  return Number.isFinite(issuedAt) && now - issuedAt < HOME_UPDATE_TOKEN_TTL_MS;
}
const listHomeRows = database.prepare("select * from rudder_workspaces where source_kind = 'home' and status <> 'deleting'");
const countSailsByStatus = database.prepare("select status, count(*) as n from rudder_sails group by status");

// Metrics for the observability stack (cloud/src/telemetry.ts); off unless
// RUDDER_OTEL_ENDPOINT is set. Read once per export, every 30s by default.
function controlSnapshot(): ControlSnapshot {
  const now = Date.now();
  const homes: Record<string, number> = {};
  const perHome: ControlSnapshot["perHome"] = [];
  for (const row of listHomeRows.all() as Record<string, unknown>[]) {
    const home = rowToWorkspace(row);
    homes[home.status] = (homes[home.status] ?? 0) + 1;
    const heartbeatAt = Date.parse(home.lastHeartbeatAt ?? "");
    let clients = 0;
    for (const repo of listHomeRepoRows.all(home.id) as Record<string, unknown>[]) {
      clients += workspaceChannels.get(String(repo.id))?.clients.size ?? 0;
    }
    perHome.push({
      homeId: home.id,
      state: home.status,
      // Only a running home is expected to beat; a stopped one is not stale.
      heartbeatAgeSeconds: home.status === "running" && Number.isFinite(heartbeatAt) ? Math.max(0, (now - heartbeatAt) / 1000) : null,
      controlConnected: homeControls.has(home.id),
      clients,
    });
  }
  const sails: Record<string, number> = {};
  for (const row of countSailsByStatus.all() as Array<{ status: string; n: number }>) sails[row.status] = row.n;
  let worker = 0;
  let client = 0;
  for (const channel of [...sailChannels.values(), ...workspaceChannels.values()]) {
    if (channel.worker) worker++;
    client += channel.clients.size;
  }
  return { homes, sails, perHome, ws: { worker, client, homeControl: homeControls.size }, ...(builderPool ? { builders: builderPool.snapshot() } : {}) };
}

// Agents an update would cut off: a turn in flight or starting (working also
// covers a finished turn still waiting on its background shells, subagents or
// teammates), or a prompt waiting for its answer (a hook holds it, and a
// restart drops the hook): one
// the phone lists in `asks`, or a question or approval the agent reported by
// itself (`waiting` on input or permission; an interrupted or failed turn has
// ended). The same rule as the home's own last check (worker agent-status.mjs
// holdsRestart) and the app's (home-update.js busyAgents).
function homeBusyAgents(projects: HomeProject[]): number {
  return projects.reduce((busy, project) => busy + (project.agents ?? []).filter((agent) => {
    const status = typeof agent.status === "string" ? agent.status : "";
    const asks = Array.isArray(agent.asks) ? agent.asks.length : 0;
    return status === "working" || status === "starting" || asks > 0
      || (status === "waiting" && (agent.attention === "input" || agent.attention === "permission"));
  }).length, 0);
}

function noteHomeBusy(homeId: string, projects: HomeProject[]): void {
  const busy = homeBusyAgents(projects) > 0;
  homeBusyNow.set(homeId, busy);
  if (busy) {
    noteHomeUsed(homeId);
  }
  if (busy || !homeBusyAt.has(homeId)) {
    homeBusyAt.set(homeId, Date.now());
  }
}

async function homeMachineImage(machineId: string): Promise<{ image: string | null; config: JsonRecord | null }> {
  const machine = await flyRequest<FlyMachine & { config?: JsonRecord }>(
    `/v1/apps/${encodeURIComponent(flyAppName)}/machines/${encodeURIComponent(machineId)}`,
    { method: "GET" },
  );
  const config = machine?.config && typeof machine.config === "object" ? machine.config : null;
  return { image: typeof config?.image === "string" ? config.image : null, config };
}

// A sleeping Fly home gets a new release's image while nobody waits for it, so
// its next wake only has to start the machine. Fly leaves a stopped machine
// stopped when its config is updated. It starts only once some Fly home has
// booted this image and reported in, so an image that cannot boot never spreads
// to the sleeping ones. One home at a time and one try per image: after a
// failure the wake sends the image itself. A home on its own host has no Fly
// machine, and a mutable tag is sent on every wake anyway.
const homeImagesPrepared = new Set<string>();
let preparingHomes = false;
async function prepareSleepingHomes(): Promise<void> {
  if (preparingHomes || !workerImageFixed || !flyApiToken || !flyAppName) {
    return;
  }
  const homes = (listHomeRows.all() as Record<string, unknown>[]).map(rowToWorkspace).filter((home) => home.hostKind !== "external");
  if (!homes.some((home) => homeBootedWorkerImage(home.id))) {
    return;
  }
  preparingHomes = true;
  try {
    for (const { id, machineId } of homes) {
      if (!machineId || homeImagesPrepared.has(machineId) || !homeAsleep(id, machineId)) {
        continue;
      }
      await prepareSleepingHome(id, machineId);
      // Fly's Machines API allows about one update a second.
      await sleep(1000);
    }
  } finally {
    preparingHomes = false;
  }
}

// The home reports the image its machine booted (FLY_IMAGE_REF, which can carry
// a digest after the tag).
function homeBootedWorkerImage(homeId: string): boolean {
  const image = optionalString(homeStates.get(homeId)?.host?.image);
  return image === flyWorkerImage || image?.split("@")[0] === flyWorkerImage;
}

function homeAsleep(homeId: string, machineId: string): boolean {
  const row = findWorkspaceById.get(homeId) as Record<string, unknown> | undefined;
  return row?.status === "stopped" && homeHostKind(row.host_kind) !== "external" && row.machine_id === machineId && !machinesWaking.has(machineId);
}

async function prepareSleepingHome(homeId: string, machineId: string): Promise<void> {
  const started = Date.now();
  try {
    const machine = await flyRequest<FlyMachine>(
      `/v1/apps/${encodeURIComponent(flyAppName)}/machines/${encodeURIComponent(machineId)}`,
      { method: "GET" },
    );
    // Someone may have woken or deleted the home while the GET waited. One that
    // is still stopping is looked at again on the next sweep.
    if (machine.state === "stopping" || !homeAsleep(homeId, machineId)) {
      return;
    }
    homeImagesPrepared.add(machineId);
    if (machine.state !== "stopped" || !machine.config || machine.config.image === flyWorkerImage) {
      return;
    }
    // Until Fly says yes, the next wake sends the image too: Fly may have saved
    // the new name and nothing else.
    machinesToRefresh.add(machineId);
    const update = flyRequest<FlyMachine>(
      `/v1/apps/${encodeURIComponent(flyAppName)}/machines/${encodeURIComponent(machineId)}`,
      { method: "POST", body: { config: { ...machine.config, image: flyWorkerImage } } },
    );
    machinesPreparing.set(machineId, update);
    await update.finally(() => machinesPreparing.delete(machineId));
    machinesToRefresh.delete(machineId);
    console.log(`[home] ${homeId} asleep on ${String(machine.config.image)}; gave it ${flyWorkerImage} in ${Date.now() - started} ms`);
  } catch (error) {
    homeImagesPrepared.add(machineId);
    console.log(`[home] ${homeId} asleep; could not give it ${flyWorkerImage}, its next wake will: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function sweepIdleHomeUpdates(): Promise<void> {
  const flyReady = Boolean(flyApiToken && flyAppName);
  const now = Date.now();
  for (const raw of listHomeRows.all() as Record<string, unknown>[]) {
    const home = rowToWorkspace(raw);
    const external = home.hostKind === "external";
    if (!isOpen(homeControls.get(home.id))) {
      continue;
    }
    if (!homeStates.has(home.id) || homeBusyNow.get(home.id) !== false) {
      continue;
    }
    // Keep an unresolved provider update's replacement token until the home
    // authenticates with it, its host reports a failure, or it expires. A read
    // or a server restart cannot settle that update, and must not replace its
    // pending token with another.
    if (homeUpdatePending(raw, now) || homeUpdateFlights.has(home.id)) {
      continue;
    }
    const quietSince = Math.max(homeBusyAt.get(home.id) ?? now, Date.parse(home.lastActivityAt ?? "") || 0);
    if (now - quietSince < HOME_IDLE_UPDATE_MS || now - (homeUpdating.get(home.id) ?? 0) < 15 * 60_000) {
      continue;
    }
    if (external) {
      await updateExternalHome(home, now, "idle");
      continue;
    }
    if (!flyReady) {
      continue;
    }
    await updateFlyHome(home, raw, now, true);
  }
}

/**
 * Moves a Fly home onto the current worker image. The sweep (`whenQuiet`)
 * re-checks the idle rule after the provider read; a user's "update now" from
 * the home's dashboard skips it. Returns why nothing was sent, or null.
 */
async function updateFlyHome(home: Workspace, raw: Record<string, unknown>, now: number, whenQuiet: boolean): Promise<string | null> {
  const machineId = home.machineId;
  if (!flyApiToken || !flyAppName || !machineId) {
    return "Rudder Cloud cannot update this machine right now";
  }
  const checked = homeImageChecked.get(home.id);
  if (whenQuiet && checked && now - checked.at < 5 * 60_000 && checked.image === flyWorkerImage) {
    return UP_TO_DATE;
  }
  // Claim before the first await: a slow provider GET can overlap sweeps.
  homeUpdateFlights.add(home.id);
  try {
    const { image, config } = await homeMachineImage(machineId);
    homeImageChecked.set(home.id, { at: now, image });
    if (!config || !image) {
      return "could not read which version this machine runs";
    }
    if (image === flyWorkerImage) {
      return UP_TO_DATE;
    }
    // The home may have become busy or been replaced while the GET waited.
    const current = findWorkspaceById.get(home.id) as Record<string, unknown> | undefined;
    const stillQuietSince = Math.max(homeBusyAt.get(home.id) ?? Date.now(), Date.parse(String(current?.last_activity_at ?? "")) || 0);
    if (!current || current.status === "deleting" || current.machine_id !== machineId
      || current.worker_token_hash !== raw.worker_token_hash || homeUpdatePending(current)
      || !isOpen(homeControls.get(home.id))
      || (whenQuiet && (homeBusyNow.get(home.id) !== false || Date.now() - stillQuietSince < HOME_IDLE_UPDATE_MS))) {
      return "the machine changed while Rudder Cloud checked it; try again";
    }
    homeUpdating.set(home.id, now);
    noteHomeUsed(home.id);
    console.log(`[home] ${home.id} ${whenQuiet ? "idle" : "asked to update"} on ${image}; updating to ${flyWorkerImage}`);
    // The restart is also the one moment a home can take a new worker token
    // without cutting off an agent. The new token is accepted alongside the
    // old one until the home uses it, so a failed or uncertain update cannot
    // lock the home out.
    const workerToken = `rdrw_${randomBytes(32).toString("base64url")}`;
    setNextWorkerToken.run({ homeId: home.id, nextHash: tokenHash(workerToken), updatedAt: new Date().toISOString() });
    schedulePersistDatabase();
    const env = config.env && typeof config.env === "object" ? config.env as JsonRecord : {};
    await flyRequest<FlyMachine>(
      `/v1/apps/${encodeURIComponent(flyAppName)}/machines/${encodeURIComponent(machineId)}`,
      { method: "POST", body: { config: { ...config, image: flyWorkerImage, env: { ...env, RUDDER_WORKER_TOKEN: workerToken, ...homeTelemetryEnv() } } } },
    );
    homeImageChecked.set(home.id, { at: now, image: flyWorkerImage });
    return null;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.log(`[home] ${home.id} ${whenQuiet ? "idle " : ""}update failed: ${message}`);
    return message;
  } finally {
    // Release only this local flight. Any attempted POST's pending token
    // remains in SQLite through failure/uncertainty until authenticated use.
    homeUpdateFlights.delete(home.id);
  }
}

const UP_TO_DATE = "this machine already runs the newest Rudder";

// The user asked to update now: Alt+r in a dashboard on the home, or Update now
// in the app (POST /api/app/home/update), busy or not once they said so. Its
// agents restart, and their dashboards reopen each one where it was.
async function updateHomeNow(homeId: string): Promise<void> {
  const raw = findWorkspaceById.get(homeId) as Record<string, unknown> | undefined;
  if (!raw || raw.status === "deleting") {
    throw new Error("this machine is being deleted");
  }
  if (homeUpdatePending(raw) || homeUpdateFlights.has(homeId)) {
    throw new Error("an update is already on its way");
  }
  // A new attempt: why the last one failed no longer describes this machine.
  setHomeUpdateError.run({ homeId, error: null, updatedAt: new Date().toISOString() });
  const home = rowToWorkspace(raw);
  const now = Date.now();
  const failure = home.hostKind === "external"
    ? await updateExternalHome(home, now, "asked to update")
    : await updateFlyHome(home, raw, now, false);
  if (failure) {
    throw new Error(failure);
  }
}

// What Cloud would move a home to. A Fly home runs the worker image itself; an
// external host gets that tag in the repository it already pulls from.
function homeUpdateTarget(homeId: string, current: string | null | undefined): string {
  const raw = findWorkspaceById.get(homeId) as Record<string, unknown> | undefined;
  return homeHostKind(raw?.host_kind) === "external" ? externalHomeImage(flyWorkerImage, current) : flyWorkerImage;
}

// Tells a connected home what Cloud would move it to, whenever either side of
// that changes, so its dashboards can offer "update now".
const homeUpdateOffers = new WeakMap<WebSocket, string>();
function offerHomeUpdate(homeId: string, ws: WebSocket): void {
  const current = optionalString(homeStates.get(homeId)?.host?.image) ?? null;
  const target = homeUpdateTarget(homeId, current) || null;
  const key = `${current ?? ""} ${target ?? ""}`;
  if (homeUpdateOffers.get(ws) === key) {
    return;
  }
  homeUpdateOffers.set(ws, key);
  try {
    ws.send(JSON.stringify({ type: "update-available", current, target }));
  } catch {
    // the socket closed; the next connection gets its own offer
  }
}

// An external host pulls and restarts itself (cloud/host/rudder-home-apply-update).
// The home reports the image it runs, and the update travels over its control
// socket with the same accepted-alongside replacement token as a Fly update.
// The new tag stays in the repository the host pulls from (externalHomeImage).
// An idle update asks the home to check its agents itself, refuse while one is
// busy, and take the request back if one gets busy before the host restarts
// it (the pull can take minutes); "update now" restarts them regardless.
async function updateExternalHome(home: Workspace, now: number, reason: "idle" | "asked to update"): Promise<string | null> {
  const reportedImage = optionalString(homeStates.get(home.id)?.host?.image);
  const targetImage = externalHomeImage(flyWorkerImage, reportedImage);
  if (!externalHomeNeedsUpdate({ reportedImage, targetImage, pendingNextToken: false })) {
    return reportedImage ? UP_TO_DATE : "this machine has not said which version it runs yet";
  }
  homeUpdateFlights.add(home.id);
  homeUpdating.set(home.id, now);
  const workerToken = `rdrw_${randomBytes(32).toString("base64url")}`;
  const nextHash = tokenHash(workerToken);
  try {
    console.log(`[home] ${home.id} ${reason} on ${reportedImage} (external host); updating to ${targetImage}`);
    setNextWorkerToken.run({ homeId: home.id, nextHash, updatedAt: new Date().toISOString() });
    schedulePersistDatabase();
    await homeRpc(home.id, "update", { image: targetImage, workerToken, whenIdle: reason === "idle" }, 30_000);
    return null;
  } catch (error) {
    // A refusal means nothing will ever use the replacement token. An unknown
    // effect (timeout, closed socket) keeps it pending, as a Fly update does.
    if (!(error instanceof HomeRpcEffectUnknownError)) {
      clearNextWorkerToken.run({ homeId: home.id, nextHash, updatedAt: new Date().toISOString() });
    }
    const message = error instanceof Error ? error.message : String(error);
    console.log(`[home] ${home.id} external update failed: ${message}`);
    return message;
  } finally {
    homeUpdateFlights.delete(home.id);
  }
}

// The home's host could not apply an update: rudder-home-apply-update set the
// request aside as desired.failed.json and said why, and home.mjs reports the
// hash of the token in it. That token will never be used, so the next press or
// idle update can go at once. A report about any other token (an older
// request) changes nothing.
function noteHomeUpdateFailed(homeId: string, message: Json): void {
  const nextHash = stringField(message, "tokenHash") ?? "";
  if (!/^[0-9a-f]{32}$/.test(nextHash)) {
    return;
  }
  const reason = (stringField(message, "reason") ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 300)
    || "the host could not apply the update";
  const updatedAt = new Date().toISOString();
  if (clearNextWorkerToken.run({ homeId, nextHash, updatedAt }).changes === 0) {
    return;
  }
  setHomeUpdateError.run({ homeId, error: reason, updatedAt });
  schedulePersistDatabase();
  console.log(`[home] ${homeId} update failed on its host: ${reason}`);
}

// The home took an idle update back before its host applied it: an agent got
// busy during the pull (worker home.mjs holdIdleUpdate). Its token will never
// be used, so it stops blocking the next update, and nothing failed: the next
// quiet moment updates it.
function noteHomeUpdateWithdrawn(homeId: string, message: Json): void {
  const nextHash = stringField(message, "tokenHash") ?? "";
  if (!/^[0-9a-f]{32}$/.test(nextHash)) {
    return;
  }
  if (clearNextWorkerToken.run({ homeId, nextHash, updatedAt: new Date().toISOString() }).changes === 0) {
    return;
  }
  homeBusyAt.set(homeId, Date.now());
  schedulePersistDatabase();
  console.log(`[home] ${homeId} took its idle update back: an agent started working`);
}

// Fly calls for the build pool. Builders live in the worker app beside the
// homes, so a home reaches its builder over the app's private network.
const builderFly: BuilderFly = {
  appName: flyAppName,
  image: flyWorkerImage,
  async createVolume({ name, region, sizeGb }) {
    const volume = await createWorkspaceVolumeNamed(name, region, sizeGb);
    if (!volume.id) throw new Error("Fly returned a volume without an id");
    return { id: volume.id };
  },
  async createMachine({ name, region, config }) {
    const machine = await flyRequest<FlyMachine & { private_ip?: string }>(`/v1/apps/${encodeURIComponent(flyAppName)}/machines`, {
      method: "POST",
      body: { name, region, config: config as JsonRecord },
    });
    if (!machine.id) throw new Error("Fly returned a machine without an id");
    return { id: machine.id, state: machine.state, private_ip: machine.private_ip };
  },
  async getMachine(id) {
    try {
      const machine = await flyRequest<FlyMachine & { private_ip?: string }>(`/v1/apps/${encodeURIComponent(flyAppName)}/machines/${encodeURIComponent(id)}`, { method: "GET" });
      return machine.id ? { id: machine.id, state: machine.state, private_ip: machine.private_ip, workerImage: optionalString(objectField(machine.config, "metadata")?.["rudder-worker-image"]) } : null;
    } catch (error) {
      if (/not found|404/i.test(error instanceof Error ? error.message : String(error))) return null;
      throw error;
    }
  },
  async startMachine(id) {
    await flyRequest(`/v1/apps/${encodeURIComponent(flyAppName)}/machines/${encodeURIComponent(id)}/start`, { method: "POST" });
  },
  async stopMachine(id) {
    await flyRequest(`/v1/apps/${encodeURIComponent(flyAppName)}/machines/${encodeURIComponent(id)}/stop`, { method: "POST" });
  },
  destroyMachine: destroyFlyMachine,
  destroyVolume: destroyWorkspaceVolume,
};

{
  const policy = builderPolicy();
  if (policy.enabled && flyApiToken && flyAppName) {
    builderPool = createBuilderPool({
      db: database,
      fly: builderFly,
      policy,
      cloudUrl: baseURL,
      isExternalHome: (id) => {
        const row = findWorkspaceById.get(id) as Record<string, unknown> | undefined;
        return homeHostKind(row?.host_kind) === "external";
      },
      key: process.env.RUDDER_BUILDER_KEY || requiredEnv("BETTER_AUTH_SECRET"),
      homeExists: (homeId) => {
        const row = findWorkspaceById.get(homeId) as Record<string, unknown> | undefined;
        return Boolean(row && optionalString(row.status) !== "deleting");
      },
      persist: schedulePersistDatabase,
      log: (line) => console.log(line),
    });
    setInterval(() => void builderPool?.sweep().catch(() => undefined), 60_000).unref?.();
    console.log(`[builders] build pool on: up to ${policy.maxPerHome} x ${policy.cpus} CPU / ${policy.memoryMb} MB per home`);
  } else if (policy.enabled) {
    console.log("[builders] RUDDER_BUILDERS=1 but Fly is not configured; the build pool stays off");
  }
}

void startControlTelemetry({
  version: (process.env.FLY_IMAGE_REF || "").split("@")[0].split(":").pop() || "dev",
  snapshot: controlSnapshot,
  log: (line) => console.log(line),
}).then((started) => {
  telemetry = started;
});

const homeUpdateSweepMs = Number(process.env.RUDDER_HOME_UPDATE_SWEEP_MS || 60 * 1000);
if (homeUpdateSweepMs >= 1000) {
  setInterval(() => void sweepIdleHomeUpdates().catch(() => undefined), homeUpdateSweepMs).unref?.();
  setInterval(() => void prepareSleepingHomes().catch((error) => console.error("[home] preparing sleeping homes failed", error)), homeUpdateSweepMs).unref?.();
}

// ---------------------------------------------------------------------------
// The morning digest. Every minute: any account whose clock has passed 9:01
// with no digest for today gets one, built from its home machine's run
// records. A sleeping machine is woken for it until noon local time; after
// that the next app open finishes it (see liveDigest).
// ---------------------------------------------------------------------------

type DigestRow = {
  id: string;
  account_id: string;
  day: string;
  since_ms: number;
  until_ms: number;
  created_at: string;
  read_at: string | null;
  digest_json: string;
};

const insertDigest = database.prepare(`
  insert or ignore into rudder_digests (id, account_id, day, since_ms, until_ms, created_at, read_at, digest_json)
  values (@id, @accountId, @day, @since, @until, @createdAt, null, @json)
`);
const latestDigest = database.prepare("select * from rudder_digests where account_id = ? order by day desc limit 1");
const findDigest = database.prepare("select * from rudder_digests where id = ? and account_id = ?");
const listDigests = database.prepare("select * from rudder_digests where account_id = ? order by day desc limit 30");
const markDigestRead = database.prepare("update rudder_digests set read_at = coalesce(read_at, @readAt) where id = @id and account_id = @accountId");
const pruneDigests = database.prepare("delete from rudder_digests where account_id = ? and day < ?");
const getAccountPrefs = database.prepare("select time_zone from rudder_account_prefs where account_id = ?");
const upsertAccountTimeZone = database.prepare(`
  insert into rudder_account_prefs (account_id, time_zone, updated_at) values (@accountId, @timeZone, @updatedAt)
  on conflict(account_id) do update set time_zone = excluded.time_zone, updated_at = excluded.updated_at
`);
const digestInflight = new Set<string>();
const digestWakeAt = new Map<string, number>();

// Homes awake only for the digest; the idle sweep stops them without waiting
// out homeIdleMs. Any use drops the entry (noteHomeUsed) and the home stays up
// as usual. In memory: after a restart nothing is marked, so homes wait too.
const digestWakes = new Map<string, { wokenAt: number; done: boolean }>();

function noteHomeUsed(homeId: string): void {
  digestWakes.delete(homeId);
}

/** Whether the digest is stored and was the only reason this home is awake. */
function digestWakeOver(homeId: string): boolean {
  const wake = digestWakes.get(homeId);
  // The update sweep reads the image only after HOME_IDLE_UPDATE_MS of quiet,
  // so a read since the wake also gave reopened agents time to show as busy.
  const checked = homeImageChecked.get(homeId);
  if (!wake?.done || !homeStateLive(homeId) || !checked || checked.at < wake.wokenAt || checked.image !== flyWorkerImage) {
    return false;
  }
  const projects = homeStates.get(homeId)?.projects ?? [];
  // A paused or waiting agent may carry on by itself.
  return allHomeRepos(homeId).every((repo) => projects.some((project) => project.workspaceId === repo.id
    && ["running", "failed"].includes(project.dashboard ?? "")
    && (project.agents ?? []).every((agent) => ["done", "merged", "review", "failed", "stopped"].includes(String(agent.status)))));
}

function accountTimeZone(accountId: string): string {
  const row = getAccountPrefs.get(accountId) as { time_zone?: string | null } | undefined;
  return validTimeZone(row?.time_zone) ?? validTimeZone(process.env.RUDDER_DIGEST_TIME_ZONE) ?? DEFAULT_DIGEST_TIME_ZONE;
}

function rememberTimeZone(accountId: string, raw: unknown): void {
  const timeZone = validTimeZone(Array.isArray(raw) ? raw[0] : raw);
  if (!timeZone) {
    return;
  }
  const row = getAccountPrefs.get(accountId) as { time_zone?: string | null } | undefined;
  if (row?.time_zone === timeZone) {
    return;
  }
  upsertAccountTimeZone.run({ accountId, timeZone, updatedAt: new Date().toISOString() });
  schedulePersistDatabase();
}

function digestRowJson(row: DigestRow): JsonRecord {
  const digest = JSON.parse(row.digest_json) as Digest;
  return { id: row.id, readAt: row.read_at, createdAt: row.created_at, ...(digest as unknown as JsonRecord) };
}

function digestRowPreview(row: DigestRow): JsonRecord {
  const digest = JSON.parse(row.digest_json) as Digest;
  return { id: row.id, readAt: row.read_at, createdAt: row.created_at, since: row.since_ms, until: row.until_ms, ...(digestPreview(digest) as unknown as JsonRecord) };
}

function latestDigestPreview(accountId: string): JsonRecord | null {
  const row = latestDigest.get(accountId) as DigestRow | undefined;
  return row ? digestRowPreview(row) : null;
}

function listDigestPreviews(accountId: string): JsonRecord[] {
  return (listDigests.all(accountId) as DigestRow[]).map(digestRowPreview);
}

async function fetchDigestProjects(home: Workspace, since: number, until: number): Promise<DigestRawProject[]> {
  const result = await askHome(home.id, "digest", { since, until }, 60_000) as JsonRecord | null;
  const raw = Array.isArray(result?.projects) ? result.projects as unknown as DigestRawProject[] : [];
  // Names come from the control plane's rows, which the phone already shows.
  const rows = new Map(homeRepos(home.id).map((row) => [row.id, row]));
  return raw.map((project) => {
    const row = rows.get(project.workspaceId);
    return { ...project, name: row?.repoName ?? project.name, repo: row ? repoSlugFromUrl(row.repoUrl) : project.repo ?? null };
  });
}

async function generateDigest(accountId: string, home: Workspace, day: string, now = Date.now()): Promise<Digest | null> {
  if (digestInflight.has(accountId)) {
    return null;
  }
  digestInflight.add(accountId);
  try {
    const previous = latestDigest.get(accountId) as DigestRow | undefined;
    const { since, until } = digestWindow(now, previous ? Number(previous.until_ms) : null);
    const timeZone = accountTimeZone(accountId);
    const digest = composeDigest(await fetchDigestProjects(home, since, until), { day, timeZone, since, until, generatedAt: now });
    insertDigest.run({
      id: `dg_${randomBytes(9).toString("base64url")}`,
      accountId,
      day,
      since,
      until,
      createdAt: new Date(now).toISOString(),
      json: JSON.stringify(digest),
    });
    // Keep about two months.
    pruneDigests.run(accountId, zonedClock(now - 60 * 24 * 3600_000, timeZone).day);
    schedulePersistDatabase();
    console.log(`[digest] ${accountId} ${day}: ${digest.headline}`);
    return digest;
  } finally {
    digestInflight.delete(accountId);
  }
}

// What has happened since the last kept digest, not stored: the phone's
// "So far today". It also finishes a morning digest the sweep could not
// (the machine slept through the wake window).
async function liveDigest(accountId: string): Promise<JsonRecord | null> {
  const home = findHomeRow(accountId);
  const timeZone = accountTimeZone(accountId);
  const now = Date.now();
  if (!home || !isOpen(homeControls.get(home.id))) {
    if (home && home.status !== "deleting") {
      wakeHomeInBackground(accountId);
    }
    return null;
  }
  noteHomeUsed(home.id);
  const previous = latestDigest.get(accountId) as DigestRow | undefined;
  const due = digestDueDay(now, timeZone, previous?.day ?? null);
  if (due) {
    await generateDigest(accountId, home, due, now).catch(() => null);
  }
  const last = latestDigest.get(accountId) as DigestRow | undefined;
  const { since, until } = digestWindow(now, last ? Number(last.until_ms) : null);
  const digest = composeDigest(await fetchDigestProjects(home, since, until), { day: zonedClock(now, timeZone).day, timeZone, since, until, generatedAt: now });
  return { id: null, live: true, ...(digest as unknown as JsonRecord) };
}

async function sweepDigests(now = Date.now()): Promise<void> {
  for (const raw of listHomeRows.all() as Record<string, unknown>[]) {
    const home = rowToWorkspace(raw);
    const accountId = home.accountId;
    const timeZone = accountTimeZone(accountId);
    const previous = latestDigest.get(accountId) as DigestRow | undefined;
    const day = digestDueDay(now, timeZone, previous?.day ?? null);
    if (!day) {
      continue;
    }
    if (isOpen(homeControls.get(home.id))) {
      try {
        const digest = await generateDigest(accountId, home, day, now);
        const wake = digestWakes.get(home.id);
        if (wake && digest?.totals.agents === 0) {
          // Routines and monitors run only while the home is awake, and only it
          // knows of them: with any, it stays up as usual.
          const listed = await askHome(home.id, "monitors", { action: "list" }) as JsonRecord | null;
          wake.done = Array.isArray(listed?.monitors) && listed.monitors.length === 0;
        }
      } catch (error) {
        console.log(`[digest] ${accountId} ${day} failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      continue;
    }
    // Asleep: wake it (every ten minutes at most), but only in the morning
    // window, so a machine nobody uses is not woken all day.
    const clock = zonedClock(now, timeZone);
    if (clock.hour < 12 && now - (digestWakeAt.get(accountId) ?? 0) > 10 * 60_000) {
      digestWakeAt.set(accountId, now);
      // The digest is the reason only if the home is asleep and nobody is waking
      // it or tried to lately (a wake that failed, or that a deploy cut off).
      const current = findHomeRow(accountId);
      const alone = current?.status === "stopped" && !homeStarts.has(accountId)
        && now - Date.parse(current.lastActivityAt ?? "") >= homeIdleMs;
      wakeHomeInBackground(accountId);
      if (alone) {
        digestWakes.set(home.id, { wokenAt: now, done: false });
      }
    }
  }
}

const digestSweepMs = Number(process.env.RUDDER_DIGEST_SWEEP_MS || 60 * 1000);
if (digestSweepMs >= 1000 && process.env.RUDDER_DIGEST !== "0") {
  setInterval(() => void sweepDigests().catch(() => undefined), digestSweepMs).unref?.();
}

async function recreateHomeMachine(home: Workspace): Promise<Workspace> {
  const now = new Date().toISOString();
  const workerToken = `rdrw_${randomBytes(32).toString("base64url")}`;
  const hash = tokenHash(workerToken);
  updateWorkspaceWorkerToken.run({ id: home.id, workerTokenHash: hash, updatedAt: now });
  setHomeRepoTokens.run({ homeId: home.id, workerTokenHash: hash, updatedAt: now });
  const regionToUse = home.region ?? flyRegion;
  let volumeId = home.volumeId;
  if (!volumeId) {
    const volume = await createWorkspaceVolumeNamed(workspaceVolumeName(home.id, String(Date.now()).slice(-6)), regionToUse, homeVolumeGb);
    volumeId = volume.id;
    updateWorkspaceVolume.run({ id: home.id, volumeId: volumeId ?? null, region: regionToUse, updatedAt: now });
  }
  const machine = await createFlyWorkspaceMachine(homeMachineParams(home, workerToken, regionToUse, volumeId));
  const started = workspaceStartResult(machine.state);
  updateWorkspaceMachine.run({ id: home.id, status: started.status, machineId: machine.id ?? null, machineState: started.machineState, updatedAt: new Date().toISOString() });
  setHomeRepoStatus.run({ homeId: home.id, status: started.status, updatedAt: now });
  updateWorkspaceActivity.run({ id: home.id, lastActivityAt: now, updatedAt: now });
  schedulePersistDatabase();
  return rowToWorkspace(findWorkspaceById.get(home.id));
}

// Directory name for a repo under ~/code on the home machine. Two repos with
// the same name from different owners get the owner as a prefix.
function homeRepoDirName(homeId: string, slug: string): string {
  const [owner, name] = slug.split("/");
  const taken = homeRepos(homeId).some((row) => row.repoName === name && row.repoUrl !== `https://github.com/${slug}.git`);
  return taken ? `${owner}-${name}` : name;
}

function ensureHomeRepoRow(home: Workspace, slug: string, branch?: string, repoUrl = `https://github.com/${slug}.git`): Workspace {
  const key = homeRepoKey(slug);
  const existing = findWorkspaceByKey.get(home.accountId, key) as Record<string, unknown> | undefined;
  const now = new Date().toISOString();
  const homeRow = findWorkspaceById.get(home.id) as Record<string, unknown>;
  if (existing) {
    const row = rowToWorkspace(existing);
    if (branch && branch !== row.gitRef) {
      database.prepare("update rudder_workspaces set git_ref = ?, updated_at = ? where id = ?").run(branch, now, row.id);
    }
    database.prepare("update rudder_workspaces set status = ?, worker_token_hash = ?, home_id = ?, updated_at = ? where id = ?")
      .run(home.status, optionalString(homeRow.worker_token_hash) ?? null, home.id, now, row.id);
    return rowToWorkspace(findWorkspaceById.get(row.id));
  }
  const name = repoUrl.startsWith(LOCAL_REPO_PREFIX) ? slug.split("/")[1] : homeRepoDirName(home.id, slug);
  const id = uniqueWorkspaceId(name);
  insertWorkspace.run({
    id,
    accountId: home.accountId,
    workspaceKey: key,
    repoName: name,
    status: home.status,
    machineId: null,
    machineState: null,
    snapshotKey: null,
    snapshotFingerprint: null,
    region: home.region ?? null,
    volumeId: null,
    workerTokenHash: optionalString(homeRow.worker_token_hash) ?? null,
    sourceKind: "home-repo",
    repoUrl,
    gitRef: branch ?? null,
    lastActivityAt: now,
    lastHeartbeatAt: null,
    createdAt: now,
    updatedAt: now,
  });
  database.prepare("update rudder_workspaces set home_id = ? where id = ?").run(home.id, id);
  return rowToWorkspace(findWorkspaceById.get(id));
}

// A local project's row stores `local:<name>` where a clone would store the
// GitHub url; the machine runs `git init` for it instead of `git clone`.
const LOCAL_REPO_PREFIX = "local:";
const LOCAL_NAME_RE = /^[A-Za-z0-9_][\w.-]{0,99}$/;

async function openLocalProjectOnHome(accountId: string, rawName: string): Promise<JsonRecord> {
  const name = rawName.trim();
  if (!LOCAL_NAME_RE.test(name) || name.endsWith(".git")) {
    throw badRequest("name can use letters, numbers, dashes, dots and underscores");
  }
  if (name.toLowerCase() === COORDINATOR_NAME) {
    throw badRequest(`${COORDINATOR_NAME} is the All agents chat's project; pick another name`);
  }
  const home = await ensureHomeRunning(accountId);
  if (homeRepos(home.id).some((row) => row.repoName?.toLowerCase() === name.toLowerCase())) {
    throw Object.assign(new Error(`a project called ${name} is already on your cloud machine`), { status: 409 });
  }
  const repo = ensureHomeRepoRow(home, `~local/${name}`, undefined, `${LOCAL_REPO_PREFIX}${name}`);
  pushHomeRepos(home.id);
  schedulePersistDatabase();
  return { home: home as unknown as JsonRecord, workspace: repo as unknown as JsonRecord };
}

// The app's "All agents" chat: a local project of its own on the home, opened
// on first use and left out of every project list. Its agents get tools over
// every other project's agents (cloud/worker/coordinator.mjs).
const COORDINATOR_SLUG = "~rudder/rudder-all-agents";
const COORDINATOR_NAME = "rudder-all-agents";
const isCoordinatorRow = (row: Workspace): boolean => row.workspaceKey === homeRepoKey(COORDINATOR_SLUG);

async function openCoordinatorOnHome(accountId: string): Promise<JsonRecord> {
  const home = await ensureHomeRunning(accountId);
  if (homeRepos(home.id).some((row) => !isCoordinatorRow(row) && row.repoName?.toLowerCase() === COORDINATOR_NAME)) {
    throw Object.assign(new Error(`a project called ${COORDINATOR_NAME} is already on your cloud machine; rename it to use All agents`), { status: 409 });
  }
  const repo = ensureHomeRepoRow(home, COORDINATOR_SLUG, undefined, `${LOCAL_REPO_PREFIX}${COORDINATOR_NAME}`);
  pushHomeRepos(home.id);
  schedulePersistDatabase();
  return { workspace: repo.id };
}

function repoSlugFromUrl(url: string | undefined): string {
  const match = (url ?? "").match(/github\.com\/([\w.-]+\/[\w.-]+?)(?:\.git)?$/);
  return match ? match[1] : "";
}

function homeRepoDescriptor(row: Workspace): JsonRecord {
  return {
    workspaceId: row.id,
    name: row.repoName ?? "repo",
    repo: repoSlugFromUrl(row.repoUrl),
    remote: row.repoUrl ?? "",
    ref: row.gitRef ?? null,
    ...(isCoordinatorRow(row) ? { coordinator: true } : {}),
  };
}

function pushHomeRepos(homeId: string): void {
  const control = homeControls.get(homeId);
  if (!isOpen(control)) {
    return;
  }
  sendSocket(control, JSON.stringify({ type: "repos", repos: allHomeRepos(homeId).map(homeRepoDescriptor) }));
}

async function openRepoOnHome(accountId: string, body: Json): Promise<JsonRecord> {
  // `rudder cloud attach <name>`: a project already on the home machine, by
  // name. The only way back to one made there (a local project has no GitHub
  // origin for a laptop checkout to name).
  const project = (stringField(body, "project") ?? "").trim().toLowerCase();
  if (project) {
    const existing = findHomeRow(accountId);
    const row = existing ? homeRepos(existing.id).find((r) => !isCoordinatorRow(r) && (r.repoName ?? "").toLowerCase() === project) : undefined;
    if (!row) {
      throw Object.assign(new Error(`no project named ${project} on your cloud machine`), { status: 404 });
    }
    const home = await ensureHomeRunning(accountId, sanitizeRegion(stringField(body, "region")));
    pushHomeRepos(home.id);
    return { home: home as unknown as JsonRecord, workspace: row as unknown as JsonRecord };
  }
  const slug = (stringField(body, "repo") ?? "").trim().replace(/\.git$/, "");
  if (!REPO_SLUG_RE.test(slug)) {
    throw badRequest("repo must look like owner/name");
  }
  const branch = stringField(body, "branch")?.trim() || undefined;
  const region = sanitizeRegion(stringField(body, "region"));
  const home = await ensureHomeRunning(accountId, region);
  const repo = ensureHomeRepoRow(home, slug, branch);
  pushHomeRepos(home.id);
  schedulePersistDatabase();
  return { home: home as unknown as JsonRecord, workspace: repo as unknown as JsonRecord };
}

function handleHomeControlUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, homeId: string): void {
  const row = findWorkspaceById.get(homeId) as Record<string, unknown> | undefined;
  if (!row || optionalString(row.source_kind) !== "home") {
    destroyUpgrade(socket, 404);
    return;
  }
  if (String(row.status) === "deleting") {
    destroyUpgrade(socket, 410);
    return;
  }
  try {
    requireWorkerBearer(req, row);
  } catch {
    destroyUpgrade(socket, 401);
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => attachHomeControl(homeId, ws));
}

function attachHomeControl(homeId: string, ws: WebSocket): void {
  let session: ReturnType<typeof homeRpcSessions.attach> | undefined;
  const attach = () => {
    const previous = homeControls.get(homeId);
    session = homeRpcSessions.attach(homeId, ws);
    homeControls.set(homeId, ws);
    // It watches no chats yet, and its last socket may not have closed here: the pages ask again.
    chatWatch.homeGone(homeId);
    if (previous && previous !== ws) {
      try { previous.close(4000, "replaced"); } catch { /* actual close observed separately */ }
    }
  };
  attach();
  enableSocketLiveness(ws);
  noteHomeReady(homeId);
  markExternalHomeRunning(homeId);
  pushHomeRepos(homeId);
  flushPendingHomeDeletes(homeId);
  ws.on("message", (data) => {
    if (!session || !homeRpcSessions.isCurrent(session)) return;
    let message: Json;
    try {
      message = JSON.parse(Buffer.isBuffer(data) ? data.toString("utf8") : String(data)) as Json;
    } catch {
      return;
    }
    const type = stringField(message, "type");
    if (!session || !homeRpcSessions.isCurrent(session)) return;
    if (type === "context-access") {
      const workspaceId = stringField(message, "workspaceId");
      const request = stringField(message, "request");
      if (!request || request.length !== 36 || !workspaceId) return;
      const state = homeStates.get(homeId);
      const project = state?.via === ws && state.projects.find((p) => p.workspaceId === workspaceId);
      const runs: string[] = [];
      try {
        if (project && Array.isArray(project.agents) && allHomeRepos(homeId).some((repo) => repo.id === workspaceId)) {
          const settings = visibilityStore.forProject(workspaceId);
          for (const agent of project.agents) {
            const id = agent?.id;
            if (typeof id === "string" && visibilityStore.effective(settings, id) === "team") runs.push(id);
          }
        }
      } catch (error) {
        console.error("Could not verify context visibility", error);
        return;
      }
      ws.send(JSON.stringify({ type, request, runs }));
      return;
    }
    if (type === "launch") {
      // Only amend a snapshot from this socket. A later full state replaces
      // the list outright, including any chats closed since the receipt.
      const state = homeStates.get(homeId);
      if (!state || state.via !== ws) return;
      const workspaceId = stringField(message, "workspaceId");
      const project = state.projects.find((entry) => entry.workspaceId === workspaceId);
      const agent = objectField(message, "agent");
      const id = stringField(agent, "id");
      if (!workspaceId || !project || !agent || !id) return;
      try {
        if (visibilityStore.pinNew(workspaceId, [id])) schedulePersistDatabase();
      } catch (error) {
        console.error("Could not pin chat visibility", error);
        return;
      }
      project.agents = [agent, ...(project.agents ?? []).filter((row) => row.id !== id)];
      state.updatedAt = new Date().toISOString();
      noteHomeBusy(homeId, state.projects);
      return;
    }
    if (type === "state") {
      const projects = (message as JsonRecord).projects;
      noteHomeBusy(homeId, Array.isArray(projects) ? (projects as unknown as HomeProject[]) : []);
      homeStates.set(homeId, {
        projects: Array.isArray(projects) ? (projects as unknown as HomeProject[]) : [],
        tailnet: objectField(message, "tailnet"),
        credentials: objectField(message, "credentials"),
        logins: objectField(message, "logins"),
        host: objectField(message, "host"),
        updatedAt: new Date().toISOString(),
        via: ws,
      });
      offerHomeUpdate(homeId, ws);
      // "New agents here are private": pin each agent seen for the first time,
      // in the same tick the state lands, so no teammate ever reads it as team.
      let pinned = 0;
      for (const project of homeStates.get(homeId)!.projects) {
        if (typeof project?.workspaceId === "string" && Array.isArray(project.agents)) {
          try {
            pinned += visibilityStore.pinNew(project.workspaceId, project.agents.map((agent) => String((agent as JsonRecord)?.id ?? "")));
          } catch {
            // best effort
          }
        }
      }
      if (pinned) {
        schedulePersistDatabase();
      }
      // Slack notifications: what moved to needs-you / done / failed.
      const homeRow = findWorkspaceById.get(homeId) as Record<string, unknown> | undefined;
      const homeAccount = optionalString(homeRow?.account_id);
      if (homeRow && homeAccount) {
        void integrations.onHomeState(homeAccount, homeProjects(rowToWorkspace(homeRow)) as never);
        for (const event of agentReplyAlerts(homeAccount, homeStates.get(homeId)!.projects)) {
          notifyPlane.ingestAgentAlert(homeAccount, event);
        }
        noteHomeState(homeId, homeAccount, {
          projects: homeStates.get(homeId)!.projects,
          credentials: homeStates.get(homeId)!.credentials,
          homeCreatedAt: Date.parse(String(homeRow.created_at ?? "")),
        });
      }
      for (const project of homeStates.get(homeId)!.projects) {
        if (typeof project?.workspaceId === "string") {
          try {
            setRepoFailure.run(typeof project.error === "string" && project.error ? project.error.slice(0, 2000) : null, new Date().toISOString(), project.workspaceId);
          } catch {
            // best effort
          }
        }
      }
      return;
    }
    if (shellRelay.fromHome(homeId, message as JsonRecord)) return;
    if (type === "chat-changed") {
      chatWatch.changed(homeId, stringField(message, "workspaceId") ?? "", stringField(message, "runId") ?? "");
      return;
    }
    if (type === "notification_event") {
      const homeRow = findWorkspaceById.get(homeId) as Record<string, unknown> | undefined;
      const homeAccount = optionalString(homeRow?.account_id);
      const event = objectField(message, "event");
      if (homeAccount && event) {
        notifyPlane.ingestFromHome(homeAccount, event);
        schedulePersistDatabase();
      }
      return;
    }
    if (type === "update-failed") {
      noteHomeUpdateFailed(homeId, message);
      return;
    }
    if (type === "update-withdrawn") {
      noteHomeUpdateWithdrawn(homeId, message);
      return;
    }
    if (type === "update-now") {
      void updateHomeNow(homeId).then(
        () => ws.send(JSON.stringify({ type: "update-now-result", ok: true })),
        (error: unknown) => ws.send(JSON.stringify({ type: "update-now-result", ok: false, error: error instanceof Error ? error.message : String(error) })),
      ).catch(() => undefined);
      return;
    }
    if (type === "rpc-result") {
      const id = stringField(message, "id") ?? "";
      homeRpcSessions.reply(session, id, (message as JsonRecord).result ?? null,
        stringField(message, "error"));
    }
  });
  ws.on("close", () => {
    if (session) homeRpcSessions.close(session);
    if (homeControls.get(homeId) === ws) {
      homeControls.delete(homeId);
      shellRelay.homeGone(homeId);
      chatWatch.homeGone(homeId);
      telemetry.recordHomeDisconnect(homeId);
    }
  });
  ws.on("error", () => undefined);
}

// The app's id for one message or new task, the same every time it sends it
// again after no answer (a dropped connection, a 503 or 504): the home queues
// that id once (worker/steer-inbox.mjs queueSteer), so the retry cannot start
// a second agent or type the message twice.
function retryId(body: Json | undefined): { requestId?: string } {
  const requestId = stringField(body, "requestId");
  if (requestId === undefined) return {};
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(requestId)) {
    throw badRequest("requestId must be a UUID");
  }
  return { requestId };
}

function appliedSetup(body: Json, mode = "new"): JsonRecord {
  if (!body || typeof body !== "object" || Array.isArray(body) || body.launch === undefined) return {};
  const launch = body.launch;
  if (mode !== "new" || !launch || typeof launch !== "object" || Array.isArray(launch)
      || Object.keys(launch).some(key => !["backend", "model", "route"].includes(key))
      || (launch.route !== null && !["discuss", "execute", "plan"].includes(stringField(launch, "route") ?? ""))
      || ((launch.backend !== undefined || launch.model !== undefined)
        && (!stringField(launch, "backend") || !stringField(launch, "model")))) {
    throw badRequest("Invalid setup for this task.");
  }
  return { launch };
}

async function homeRpc(homeId: string, method: string, params: JsonRecord, timeoutMs = HOME_RPC_TIMEOUT_MS, signal?: AbortSignal): Promise<Json> {
  noteHomeUsed(homeId);
  return await askHome(homeId, method, params, timeoutMs, signal);
}

/** An RPC that does not count as using the home: only the digest sweep's own. */
async function askHome(homeId: string, method: string, params: JsonRecord, timeoutMs = HOME_RPC_TIMEOUT_MS, signal?: AbortSignal): Promise<Json> {
  const control = homeControls.get(homeId);
  if (!isOpen(control)) {
    throw Object.assign(new Error("the cloud machine is not connected yet; it may still be starting"), { status: 503 });
  }
  try {
    return await homeRpcSessions.request(homeId, control, method, params, timeoutMs, signal);
  } catch (error) {
    throw homeNeedsUpdate(homeId, method, params, error) ?? error;
  }
}

// A new task or channel message, which the home takes once per requestId
// (worker/thread-decisions.mjs, delivery-queue.mjs, steer-inbox.mjs). When the
// control socket drops before the answer, wait for the home to reconnect and
// ask again with the same id. Not for `send`: it can answer an open question
// or move the chat to another harness, and neither is keyed by the id.
async function startOnHome(home: Workspace, method: "threadMessage" | "task", params: JsonRecord): Promise<Json> {
  try {
    return await homeRpc(home.id, method, params);
  } catch (error) {
    if (!(error instanceof HomeRpcEffectUnknownError)) throw error;
    const unconfirmed = Object.assign(
      new Error("Your cloud machine did not confirm this message. Check the project before sending it again."),
      { status: error.status },
    );
    if (error.reason === "timeout" || !params.requestId) throw unconfirmed;
    let answer: Json;
    try {
      await homeWithControl(home.accountId);
      answer = await homeRpc(home.id, method, params);
    } catch (retryError) {
      console.log(`[home] ${home.id} ${method} unconfirmed after a dropped connection: ${retryError instanceof Error ? retryError.message : String(retryError)}`);
      throw unconfirmed;
    }
    // A home that restarted refuses while its dashboard comes up, which says
    // nothing about the first attempt.
    if (stringField(answer, "code") === "dashboard_unavailable") throw unconfirmed;
    return answer;
  }
}

// The page a transcript request names (worker/transcripts.mjs readTranscript):
// its newest messages, or the messages before a cursor or from one on.
function transcriptPageParams(url: URL): JsonRecord {
  return {
    runId: url.searchParams.get("run") ?? "",
    limit: Math.min(800, Math.max(20, Number(url.searchParams.get("limit") || 300))),
    before: url.searchParams.get("before"),
    after: url.searchParams.get("after"),
  };
}

// A home's answer to the chat poll: the chat with its ETag, or that the app's
// copy is current. A home older than this Cloud sends the whole chat with no
// ETag: it gets one plain line and Update now, not a chat it cannot show.
function transcriptPollAnswer(homeId: string, result: Json): { etag: string; notModified: boolean; body: JsonRecord } {
  const record = result && typeof result === "object" && !Array.isArray(result) ? (result as JsonRecord) : null;
  const etag = record ? optionalString(record.etag) : undefined;
  if (!record || !etag) {
    throw Object.assign(new Error(`Your cloud machine runs ${homeRunsLabel(homeId)}, which sends chats in a format this app no longer reads. Update it to see this chat.`), { status: 400, needsUpdate: true });
  }
  const { etag: _etag, notModified, ...body } = record;
  return { etag, notModified: notModified === true, body };
}

// What a home's Rudder is, as the app says it: "Rudder 5.0.5", from the worker
// image the home reports (home.mjs hostInfo).
function homeRunsLabel(homeId: string): string {
  const version = imageVersion(optionalString(homeStates.get(homeId)?.host?.image));
  return version ? `Rudder ${version}` : "an older Rudder";
}

// A home on an older worker than this Cloud answers a method it lacks with
// "unknown method <name>", or, for one that names no project, with its
// project-lookup error. Either way the user sees one plain line, and the app
// puts Update now next to it (`needsUpdate`).
function homeNeedsUpdate(homeId: string, method: string, params: JsonRecord, error: unknown): Error | null {
  if (!(error instanceof Error)) return null;
  const lacksMethod = error.message === `unknown method ${method}`
    || (params.workspaceId === undefined && error.message === "that project is not open on the home machine");
  if (!lacksMethod) return null;
  // 400, as every error a home answers with (HomeControlSessions.reply).
  return Object.assign(new Error(`Your cloud machine runs ${homeRunsLabel(homeId)}, which does not have this yet.`), { status: 400, needsUpdate: true });
}

// ---------------------------------------------------------------------------
// Moving laptop agents onto the home machine. The CLI uploads one bundle (see
// src/move-home.ts); this job starts the home if needed, waits for its control
// socket, and asks the supervisor to adopt the bundle. The supervisor pulls the
// bytes over HTTP with its worker token instead of through the control socket,
// whose frames stay small. Jobs live in memory: a restart mid-move loses the
// job, the laptop's poll gets a 404, and its agents stay where they are (a
// retried move is safe: the supervisor adopts each run at most once).
// ---------------------------------------------------------------------------

type HomeMove = {
  id: string;
  accountId: string;
  homeId: string | null;
  repo: string;
  branch?: string;
  status: "starting" | "waiting" | "staging" | "done" | "failed";
  detail: string;
  bundle: Buffer | null;
  result: Json | null;
  error: string | null;
  updatedAt: number;
};

const homeMoves = new Map<string, HomeMove>();
const HOME_MOVE_TTL_MS = 30 * 60 * 1000;
const HOME_MOVE_CONTROL_WAIT_MS = 6 * 60 * 1000;
const HOME_MOVE_ADOPT_TIMEOUT_MS = 12 * 60 * 1000;
const HOME_MOVE_PATH_RE = /^\/api\/rudder\/home\/move\/([^/]+)$/;
const HOME_MOVE_BUNDLE_RE = /^\/api\/rudder\/home\/([^/]+)\/moves\/([^/]+)\/bundle$/;

function startHomeMove(accountId: string, body: Json): HomeMove {
  const repo = (stringField(body, "repo") ?? "").trim().replace(/\.git$/, "");
  if (!REPO_SLUG_RE.test(repo)) {
    throw badRequest("repo must look like owner/name");
  }
  const bundle = Buffer.from(stringField(body, "bundle") ?? "", "base64");
  if (bundle.length === 0) {
    throw badRequest("bundle is required");
  }
  const now = Date.now();
  for (const [id, move] of homeMoves) {
    if (now - move.updatedAt > HOME_MOVE_TTL_MS) {
      homeMoves.delete(id);
    }
  }
  const move: HomeMove = {
    id: randomUUID(),
    accountId,
    homeId: null,
    repo,
    branch: stringField(body, "branch")?.trim() || undefined,
    status: "starting",
    detail: "Starting your home machine...",
    bundle,
    result: null,
    error: null,
    updatedAt: now,
  };
  homeMoves.set(move.id, move);
  void runHomeMove(move);
  return move;
}

function setHomeMove(move: HomeMove, status: HomeMove["status"], detail: string): void {
  move.status = status;
  move.detail = detail;
  move.updatedAt = Date.now();
}

async function runHomeMove(move: HomeMove): Promise<void> {
  try {
    const opened = await openRepoOnHome(move.accountId, { repo: move.repo, ...(move.branch ? { branch: move.branch } : {}) });
    const home = opened.home as unknown as Workspace;
    const repo = opened.workspace as unknown as Workspace;
    move.homeId = home.id;
    setHomeMove(move, "waiting", "Waiting for the home machine to come up...");
    const deadline = Date.now() + HOME_MOVE_CONTROL_WAIT_MS;
    while (!isOpen(homeControls.get(home.id))) {
      if (Date.now() > deadline) {
        throw new Error("the home machine did not come up in time");
      }
      await sleep(1000);
    }
    setHomeMove(move, "staging", `Handing the agents to ${move.repo} on the home machine...`);
    move.result = await homeRpc(home.id, "adopt", {
      workspaceId: repo.id,
      moveId: move.id,
      bundlePath: `/api/rudder/home/${encodeURIComponent(home.id)}/moves/${encodeURIComponent(move.id)}/bundle`,
    }, HOME_MOVE_ADOPT_TIMEOUT_MS);
    setHomeMove(move, "done", "");
  } catch (error) {
    move.error = error instanceof Error ? error.message : String(error);
    setHomeMove(move, "failed", "");
  } finally {
    move.bundle = null;
  }
}

// A laptop asking about agents it moved here: which still exist (so a delete
// on the phone removes the laptop's row too), or delete them (so `dd` on the
// laptop removes them here and from the phone). A delete for a machine that is
// asleep is queued and sent the moment its supervisor connects; it wakes the
// machine to do it.
const pendingHomeDeletes = new Map<string, Array<{ workspaceId: string; runIds: string[] }>>();

async function homeAgentsRequest(accountId: string, body: Json): Promise<JsonRecord> {
  const slug = (stringField(body, "repo") ?? "").trim().replace(/\.git$/, "");
  if (!REPO_SLUG_RE.test(slug)) {
    throw badRequest("repo must look like owner/name");
  }
  const action = stringField(body, "action") ?? "";
  const raw = (body as JsonRecord).runIds;
  const runIds = (Array.isArray(raw) ? raw : [])
    .filter((id): id is string => typeof id === "string" && /^[A-Za-z0-9._-]{1,128}$/.test(id))
    .slice(0, 200);
  if (runIds.length === 0) {
    throw badRequest("runIds is required");
  }
  const home = findHomeRow(accountId);
  const repo = home ? homeRepos(home.id).find((row) => repoSlugFromUrl(row.repoUrl)?.toLowerCase() === slug.toLowerCase()) : undefined;
  if (action === "check") {
    if (!home || !repo) {
      // No home, or this repo was closed there: none of its agents exist.
      return { known: true, existing: [] };
    }
    if (!isOpen(homeControls.get(home.id))) {
      return { known: false };
    }
    const result = await homeRpc(home.id, "runs", { workspaceId: repo.id, runIds }) as JsonRecord;
    if (result?.known !== true) {
      return { known: false };
    }
    return { known: true, existing: Array.isArray(result.existing) ? result.existing : [] };
  }
  if (action !== "delete") {
    throw badRequest("action must be check or delete");
  }
  if (!home || !repo) {
    return { status: "deleted" };
  }
  if (isOpen(homeControls.get(home.id))) {
    await homeRpc(home.id, "deleteRuns", { workspaceId: repo.id, runIds });
    return { status: "deleted" };
  }
  const queue = pendingHomeDeletes.get(home.id) ?? [];
  queue.push({ workspaceId: repo.id, runIds });
  pendingHomeDeletes.set(home.id, queue);
  void ensureHomeRunning(accountId).catch(() => undefined);
  return { status: "queued" };
}

function flushPendingHomeDeletes(homeId: string): void {
  const queue = pendingHomeDeletes.get(homeId);
  if (!queue || queue.length === 0) {
    return;
  }
  pendingHomeDeletes.delete(homeId);
  for (const entry of queue) {
    void homeRpc(homeId, "deleteRuns", { workspaceId: entry.workspaceId, runIds: entry.runIds }, HOME_MOVE_ADOPT_TIMEOUT_MS)
      .catch((error) => console.error(`home ${homeId}: queued delete failed`, error));
  }
}

function homeMoveView(move: HomeMove): JsonRecord {
  return {
    id: move.id,
    repo: move.repo,
    status: move.status,
    detail: move.detail || null,
    error: move.error,
    result: move.result,
  };
}

function serveHomeMoveBundle(req: IncomingMessage, res: ServerResponse, homeId: string, moveId: string): void {
  const row = findWorkspaceById.get(homeId) as Record<string, unknown> | undefined;
  if (!row || optionalString(row.source_kind) !== "home") {
    sendJson(res, 404, { error: "not found" });
    return;
  }
  requireWorkerBearer(req, row);
  const move = homeMoves.get(moveId);
  if (!move || move.homeId !== homeId || !move.bundle) {
    sendJson(res, 404, { error: "no such move bundle" });
    return;
  }
  res.writeHead(200, { "content-type": "application/gzip", "content-length": String(move.bundle.length) });
  res.end(move.bundle);
}

// `rudder cloud sync` work bundles (src/checkout-sync.ts). The laptop's work
// rides in the sync request and waits here for the home machine to fetch with
// its worker token; the home machine's work is PUT back here and the laptop
// fetches it with its own token. In memory, for minutes: a sync that loses its
// bundle to a restart just carries the work on the next /sync.
type HomeSyncBlob = { accountId: string; homeId: string; direction: "in" | "out"; bytes: Buffer | null; expiresAt: number };
const homeSyncBlobs = new Map<string, HomeSyncBlob>();
const HOME_SYNC_TTL_MS = 15 * 60 * 1000;
const HOME_SYNC_RE = /^\/api\/rudder\/home\/([^/]+)\/syncs\/([^/]+)$/;
const HOME_SYNC_DOWNLOAD_RE = /^\/api\/rudder\/home\/syncs\/([^/]+)$/;

function newHomeSyncBlob(accountId: string, homeId: string, direction: "in" | "out", bytes: Buffer | null): string {
  const now = Date.now();
  for (const [id, blob] of homeSyncBlobs) {
    if (blob.expiresAt < now) {
      homeSyncBlobs.delete(id);
    }
  }
  const id = randomUUID();
  homeSyncBlobs.set(id, { accountId, homeId, direction, bytes, expiresAt: now + HOME_SYNC_TTL_MS });
  return id;
}

async function serveHomeSyncWorker(req: IncomingMessage, res: ServerResponse, homeId: string, blobId: string): Promise<void> {
  const row = findWorkspaceById.get(homeId) as Record<string, unknown> | undefined;
  if (!row || optionalString(row.source_kind) !== "home") {
    sendJson(res, 404, { error: "not found" });
    return;
  }
  requireWorkerBearer(req, row);
  const blob = homeSyncBlobs.get(blobId);
  if (!blob || blob.homeId !== homeId || blob.expiresAt < Date.now()) {
    sendJson(res, 404, { error: "no such sync bundle" });
    return;
  }
  if (req.method === "GET" && blob.direction === "in" && blob.bytes) {
    res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(blob.bytes.length) });
    res.end(blob.bytes);
    blob.bytes = null;
    return;
  }
  if (req.method === "PUT" && blob.direction === "out" && !blob.bytes) {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > MAX_SNAPSHOT_BODY_BYTES) {
        req.destroy();
        throw payloadTooLarge();
      }
      chunks.push(buf);
    }
    blob.bytes = Buffer.concat(chunks);
    sendJson(res, 200, { ok: true });
    return;
  }
  sendJson(res, 409, { error: "sync bundle already used" });
}

// Photos and files sent from the phone. The bytes wait here (in memory, for
// one upload) while the home machine is asked to fetch them with its worker
// token, like a move bundle: never base64 over the control socket.
type HomeUpload = { homeId: string; bytes: Buffer; expiresAt: number };
const homeUploads = new Map<string, HomeUpload>();
const APP_UPLOAD_MAX_BYTES = 25 * 1024 * 1024;
const HOME_UPLOAD_TTL_MS = 5 * 60 * 1000;
const HOME_UPLOAD_RE = /^\/api\/rudder\/home\/([^/]+)\/uploads\/([^/]+)$/;

export function uploadFileName(raw: string): string {
  const base = String(raw || "").split(/[\\/]/).pop() ?? "";
  const cleaned = base.normalize("NFKD").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/-{2,}/g, "-").replace(/^[-.]+/, "");
  const dot = cleaned.lastIndexOf(".");
  const ext = dot > 0 ? cleaned.slice(dot).slice(0, 12) : "";
  const stem = (dot > 0 ? cleaned.slice(0, dot) : cleaned).replace(/[-.]+$/, "").slice(0, 80);
  return `${stem || "file"}${ext}`;
}

async function uploadToHome(homeId: string, workspaceId: string, rawName: string, req: IncomingMessage): Promise<JsonRecord> {
  // Refuse on the declared length before reading: cutting the body off mid-way
  // resets the connection, and the phone would show a network error instead.
  if (Number(req.headers["content-length"]) > APP_UPLOAD_MAX_BYTES) {
    throw Object.assign(new Error("that file is over 25 MB"), { status: 413 });
  }
  let bytes: Buffer;
  try {
    bytes = await readBodyBytes(req, APP_UPLOAD_MAX_BYTES);
  } catch (error) {
    if ((error as { status?: number }).status === 413) {
      throw Object.assign(new Error("that file is over 25 MB"), { status: 413 });
    }
    throw error;
  }
  if (bytes.length === 0) {
    throw badRequest("the file is empty");
  }
  const now = Date.now();
  for (const [id, upload] of homeUploads) {
    if (upload.expiresAt < now) {
      homeUploads.delete(id);
    }
  }
  const id = randomUUID();
  homeUploads.set(id, { homeId, bytes, expiresAt: now + HOME_UPLOAD_TTL_MS });
  try {
    const saved = await homeRpc(homeId, "upload", {
      workspaceId,
      name: uploadFileName(rawName),
      size: bytes.length,
      uploadPath: `/api/rudder/home/${encodeURIComponent(homeId)}/uploads/${encodeURIComponent(id)}`,
    }, 120_000);
    return saved as JsonRecord;
  } finally {
    homeUploads.delete(id);
  }
}

function serveHomeUpload(req: IncomingMessage, res: ServerResponse, homeId: string, uploadId: string): void {
  const row = findWorkspaceById.get(homeId) as Record<string, unknown> | undefined;
  if (!row || optionalString(row.source_kind) !== "home") {
    sendJson(res, 404, { error: "not found" });
    return;
  }
  requireWorkerBearer(req, row);
  const upload = homeUploads.get(uploadId);
  if (!upload || upload.homeId !== homeId) {
    sendJson(res, 404, { error: "no such upload" });
    return;
  }
  res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(upload.bytes.length) });
  res.end(upload.bytes);
}

// What the supervisor last said is the truth only while the socket it came
// on is still the open control socket. Once it closes (the machine slept,
// stopped or lost its network) the state is a memory, served as such.
function homeStateLive(homeId: string): boolean {
  const state = homeStates.get(homeId);
  const control = homeControls.get(homeId);
  return Boolean(state && control && state.via === control && isOpen(control));
}

// The app reads each agent's sign-ins as a list (one per account). A machine
// still on Rudder 5.0.14 or older publishes one record per agent instead: it
// gets no credentials, as an asleep machine does, until its Update now moves it
// to a version that lists them. Passing the record on breaks the app's sidebar.
function agentListCredentials(credentials: JsonRecord | undefined): JsonRecord | null {
  if (!credentials) return null;
  return ["claude", "codex", "opencode"].every((id) => credentials[id] === undefined || Array.isArray(credentials[id])) ? credentials : null;
}

function homeSummary(home: Workspace | null): JsonRecord | null {
  if (!home) {
    return null;
  }
  const state = homeStates.get(home.id);
  const image = optionalString(state?.host?.image) ?? null;
  const target = image ? homeUpdateTarget(home.id, image) || null : null;
  return {
    id: home.id,
    status: home.status,
    machineState: home.machineState ?? null,
    connected: isOpen(homeControls.get(home.id)),
    failureReason: home.failureReason ?? null,
    activeAgents: home.activeAgents ?? 0,
    // Not the machine's lastActivityAt: each state poll moves it (touchHome),
    // and the poll's ETag would never match. The app has no use for it.
    tailnet: state?.tailnet ?? null,
    credentials: agentListCredentials(state?.credentials),
    logins: state?.logins ?? null,
    // Not state.updatedAt either: every home heartbeat updates it and defeats
    // the /api/app/state ETag (304).
    stateLive: homeStateLive(home.id),
    hostKind: home.hostKind ?? "fly",
    hostImage: image,
    taskRecommendations: state?.host?.taskRecommendations === true,
    threadRouting: state?.host?.threadRouting ?? null,
    // The app's Update now (home-update.js): the Rudder it runs, the one Cloud
    // would move it to (null when it already runs that), and whether an update
    // is on its way until the machine connects on the new version.
    version: imageVersion(image),
    updateTo: target && target !== image ? imageVersion(target) : null,
    updating: homeUpdateFlights.has(home.id) || homeUpdatePending(findWorkspaceById.get(home.id) as Record<string, unknown> | undefined),
    updateError: home.updateError ?? null,
  };
}

// Repo rows merged with what the supervisor last reported for each. The
// "All agents" project is only ever the app's `coordinator`, never a project.
function homeProjects(home: Workspace, { coordinator = false } = {}): JsonRecord[] {
  const state = homeStates.get(home.id);
  const live = new Map((state?.projects ?? []).map((project) => [project.workspaceId, project]));
  // Asleep or disconnected: live rows are frozen as paused, never "Working".
  const stateLive = homeStateLive(home.id);
  const lastSeen = state ? Date.parse(state.updatedAt) || null : null;
  return allHomeRepos(home.id).filter((row) => isCoordinatorRow(row) === coordinator).map((row) => {
    const project = live.get(row.id);
    // The home marks the project it serves as All agents (home.mjs publishState)
    // from 5.0.7 on. One that does not (5.0.4 to 5.0.6 run the chat without
    // that marker or its framing, older ones as a plain project) needs an
    // update first; the app offers Update now (`needsUpdate`).
    const tooOld = coordinator && project !== undefined && project.coordinator !== true;
    // Each agent says whether teammates may see it (team.ts), and whether it
    // needs you and why (agent-status.ts).
    const visibility = visibilityStore.forProject(row.id);
    const agents = (project?.agents ?? []).map((agent) => (agent && typeof agent === "object" && typeof (agent as JsonRecord).id === "string"
      ? annotateAgent({ ...(agent as JsonRecord), visibility: visibilityStore.effective(visibility, String((agent as JsonRecord).id)) }, { live: stateLive, lastSeen })
      : agent));
    return {
      workspaceId: row.id,
      name: row.repoName ?? "repo",
      repo: repoSlugFromUrl(row.repoUrl),
      ref: row.gitRef ?? null,
      status: row.status,
      failureReason: tooOld
        ? `Your cloud machine runs ${homeRunsLabel(home.id)}. The All agents chat needs a newer version.`
        : project?.error ?? row.failureReason ?? null,
      dashboard: tooOld ? "failed" : project?.dashboard ?? null,
      ...(tooOld ? { needsUpdate: true } : {}),
      // false: what follows is the last state seen, at stateAt, not now.
      live: stateLive,
      stateAt: lastSeen,
      agents: agents as unknown as Json,
      closed: (project?.closed ?? []) as unknown as Json,
      newAgentsPrivate: visibility.newAgentsPrivate,
      ports: (stateLive ? project?.ports ?? [] : []) as unknown as Json,
      plan: (project?.plan ?? null) as Json,
      warm: (project?.warm ?? null) as Json,
      clients: Array.from(workspaceChannels.get(row.id)?.clients ?? []).filter(isOpen).length,
      pinnedAt: row.pinnedAt ?? null,
      sortOrder: row.sortOrder ?? null,
      color: row.color ?? null,
      agentOrder: homeRepoAgentOrder(row.id),
      lastActivityAt: row.lastActivityAt ?? null,
    };
  });
}

// The order of a project's agents in the app's sidebar, top first, as run
// ids (POST /api/app/agent-order). Kept on the project's row like the project
// order, so every device shows it. Null until the first move; an agent it
// does not list sits above the listed ones.
ensureColumn("rudder_workspaces", "agent_order", "text");
const AGENT_ORDER_MAX = 200;
const getHomeRepoAgentOrder = database.prepare("select agent_order from rudder_workspaces where id = ?").pluck();
const setHomeRepoAgentOrder = database.prepare(
  "update rudder_workspaces set agent_order = @agentOrder where id = @id and account_id = @accountId",
);
function homeRepoAgentOrder(workspaceId: string): string[] | null {
  const raw = getHomeRepoAgentOrder.get(workspaceId);
  return typeof raw === "string" ? (JSON.parse(raw) as string[]) : null;
}

function requireHomeRepo(accountId: string, workspaceId: string): { home: Workspace; repo: Workspace } {
  const repo = getAccountWorkspace(workspaceId, accountId);
  if (!repo || repo.sourceKind !== "home-repo" || !repo.homeId) {
    throw Object.assign(new Error("project not found"), { status: 404 });
  }
  const home = getAccountWorkspace(repo.homeId, accountId);
  if (!home) {
    throw Object.assign(new Error("home machine not found"), { status: 404 });
  }
  return { home, repo };
}

function touchHome(homeId: string | undefined): void {
  if (homeId) {
    touchWorkspaceActivity(homeId);
  }
}

async function handleHomeApi(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  // The supervisor fetching a move bundle authenticates as the machine, not
  // as the user, so it is matched before the user-token check.
  const bundleMatch = req.method === "GET" ? HOME_MOVE_BUNDLE_RE.exec(url.pathname) : null;
  if (bundleMatch) {
    serveHomeMoveBundle(req, res, decodeURIComponent(bundleMatch[1]), decodeURIComponent(bundleMatch[2]));
    return;
  }
  const syncMatch = req.method === "GET" || req.method === "PUT" ? HOME_SYNC_RE.exec(url.pathname) : null;
  if (syncMatch) {
    await serveHomeSyncWorker(req, res, decodeURIComponent(syncMatch[1]), decodeURIComponent(syncMatch[2]));
    return;
  }
  const uploadMatch = req.method === "GET" ? HOME_UPLOAD_RE.exec(url.pathname) : null;
  if (uploadMatch) {
    serveHomeUpload(req, res, decodeURIComponent(uploadMatch[1]), decodeURIComponent(uploadMatch[2]));
    return;
  }
  const authContext = requireBearer(req);
  if (req.method === "POST" && url.pathname === "/api/rudder/home/move") {
    const body = await readJsonBody(req, MAX_SNAPSHOT_BODY_BYTES);
    const move = startHomeMove(authContext.accountId, body);
    sendJson(res, 202, { move: homeMoveView(move) });
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/rudder/home/agents") {
    const body = await readJsonBody(req);
    sendJson(res, 200, await homeAgentsRequest(authContext.accountId, body));
    return;
  }
  const moveMatch = req.method === "GET" ? HOME_MOVE_PATH_RE.exec(url.pathname) : null;
  if (moveMatch) {
    const move = homeMoves.get(decodeURIComponent(moveMatch[1]));
    if (!move || move.accountId !== authContext.accountId) {
      sendJson(res, 404, { error: "no such move (the control plane may have restarted; the agents stayed on the laptop)" });
      return;
    }
    sendJson(res, 200, { move: homeMoveView(move) });
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/rudder/home") {
    const home = findHomeRow(authContext.accountId);
    sendJson(res, 200, { home: homeSummary(home), projects: home ? homeProjects(home) : [] });
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/rudder/home/open") {
    const body = await readJsonBody(req);
    sendJson(res, 200, await openRepoOnHome(authContext.accountId, body));
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/rudder/home/sync") {
    // `rudder cloud sync`: each named repo (default: every repo open there)
    // fetches and moves to its newest default branch on the home machine.
    const body = await readJsonBody(req, MAX_SNAPSHOT_BODY_BYTES);
    const raw = (body as JsonRecord).repos;
    const wanted = (Array.isArray(raw) ? raw : [])
      .filter((slug): slug is string => typeof slug === "string" && REPO_SLUG_RE.test(slug))
      .map((slug) => slug.toLowerCase());
    const home = await homeWithControl(authContext.accountId);
    const repos = homeRepos(home.id).filter((row) => !isCoordinatorRow(row) && (wanted.length === 0 || wanted.includes(repoSlugFromUrl(row.repoUrl).toLowerCase())));
    const results: JsonRecord[] = [];
    for (const repo of repos) {
      const slug = repoSlugFromUrl(repo.repoUrl);
      try {
        // Work travels only when one repo is named: the bundle is that repo's.
        const work = wanted.length === 1 ? (body as JsonRecord).work as JsonRecord | undefined : undefined;
        const bundle = work && typeof work.bundle === "string" ? Buffer.from(work.bundle, "base64") : null;
        const params: JsonRecord = { workspaceId: repo.id };
        if (bundle && bundle.length > 0 && typeof work?.head === "string") {
          const inId = newHomeSyncBlob(authContext.accountId, home.id, "in", bundle);
          params.incoming = { path: `/api/rudder/home/${encodeURIComponent(home.id)}/syncs/${inId}`, head: work.head };
        }
        const outId = newHomeSyncBlob(authContext.accountId, home.id, "out", null);
        params.uploadPath = `/api/rudder/home/${encodeURIComponent(home.id)}/syncs/${outId}`;
        const report = await homeRpc(home.id, "sync", params, 150_000) as JsonRecord;
        const sent = (report.work as JsonRecord | undefined)?.sent as JsonRecord | undefined;
        if (sent && homeSyncBlobs.get(outId)?.bytes) {
          sent.download = `/api/rudder/home/syncs/${outId}`;
        } else {
          homeSyncBlobs.delete(outId);
        }
        results.push({ repo: slug, report });
      } catch (error) {
        results.push({ repo: slug, error: error instanceof Error ? error.message : String(error) });
      }
    }
    sendJson(res, 200, { results });
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/rudder/home/pull") {
    // `rudder cloud pull <run>` (and the Mac app's "Open on this Mac"): the
    // home bundles one agent's jj change and the laptop fetches it through
    // the same one-shot sync blob as /sync, never over the control socket.
    const body = await readJsonBody(req);
    const runId = stringField(body, "runId") ?? "";
    if (!/^[A-Za-z0-9._-]{1,120}$/.test(runId)) {
      throw badRequest("runId is required");
    }
    // Pulling never creates a machine: there is nothing on one that never existed.
    if (!findHomeRow(authContext.accountId)) {
      sendJson(res, 404, { error: "you have no cloud machine yet" });
      return;
    }
    const home = await homeWithControl(authContext.accountId);
    const workspaceId = stringField(body, "workspace");
    const wantedRepo = stringField(body, "repo")?.toLowerCase();
    const repo = homeRepos(home.id).find((row) => (workspaceId
      ? row.id === workspaceId
      : Boolean(wantedRepo) && repoSlugFromUrl(row.repoUrl).toLowerCase() === wantedRepo));
    if (!repo) {
      sendJson(res, 404, { error: "that repo is not open on your cloud machine" });
      return;
    }
    const outId = newHomeSyncBlob(authContext.accountId, home.id, "out", null);
    let report: JsonRecord;
    try {
      report = await homeRpc(home.id, "pull", {
        workspaceId: repo.id,
        runId,
        uploadPath: `/api/rudder/home/${encodeURIComponent(home.id)}/syncs/${outId}`,
      }, 150_000) as JsonRecord;
    } catch (error) {
      homeSyncBlobs.delete(outId);
      throw error;
    }
    if (!homeSyncBlobs.get(outId)?.bytes) {
      homeSyncBlobs.delete(outId);
      sendJson(res, 502, { error: "the cloud machine did not upload the agent's work" });
      return;
    }
    // Only the CLI pulls (the Mac app runs it for "Open a copy on this Mac").
    captureProductEvent(authContext.accountId, "agent_pulled", { platform: "cli" });
    sendJson(res, 200, { ...report, repo: repoSlugFromUrl(repo.repoUrl), download: `/api/rudder/home/syncs/${outId}` });
    return;
  }
  const syncDownload = req.method === "GET" ? HOME_SYNC_DOWNLOAD_RE.exec(url.pathname) : null;
  if (syncDownload) {
    const id = decodeURIComponent(syncDownload[1]);
    const blob = homeSyncBlobs.get(id);
    if (!blob || blob.accountId !== authContext.accountId || blob.direction !== "out" || !blob.bytes || blob.expiresAt < Date.now()) {
      sendJson(res, 404, { error: "no such sync bundle (it lasts 15 minutes; run /sync again)" });
      return;
    }
    homeSyncBlobs.delete(id);
    res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(blob.bytes.length) });
    res.end(blob.bytes);
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/rudder/home/start") {
    const home = await ensureHomeRunning(authContext.accountId);
    sendJson(res, 200, { home: homeSummary(home) });
    return;
  }
  // Where the home runs (home-host.ts, `rudder cloud host`). The env bundle,
  // which holds the new worker token, is in this response and nowhere else.
  if (url.pathname === "/api/rudder/home/host") {
    const home = findHomeRow(authContext.accountId);
    if (req.method === "GET") {
      // The image a new external host runs: the public copy, pulled with no login.
      sendJson(res, 200, { hostKind: home?.hostKind ?? null, image: externalHomeImage(flyWorkerImage), home: homeSummary(home) });
      return;
    }
    if (req.method === "POST") {
      const kind = parseHomeHostKind(stringField(await readJsonBody(req), "kind"));
      if (!kind) {
        throw badRequest('kind must be "external" or "fly"');
      }
      if (!home) {
        sendJson(res, 404, { error: "no home machine" });
        return;
      }
      const moving = homeRegionMoves.get(authContext.accountId);
      if (home.status === "deleting" || (moving && moving.state !== "done" && moving.state !== "failed")) {
        sendJson(res, 409, { error: "the home machine is being deleted or moved; try again when that finishes" });
        return;
      }
      if (kind === "external") {
        sendJson(res, 200, switchHomeToExternal(home));
        return;
      }
      sendJson(res, 200, { home: homeSummary(await switchHomeToFly(home)), hostKind: "fly", image: flyWorkerImage });
      return;
    }
  }
  // Move the home machine to another region (closer to the person using it).
  // The disk is COPIED (a Fly volume fork), and the old one is kept as a
  // backup: nothing on it is deleted here. Runs in the background; GET reports.
  if (url.pathname === "/api/rudder/home/region") {
    if (req.method === "GET") {
      sendJson(res, 200, { move: homeRegionMoves.get(authContext.accountId) ?? null });
      return;
    }
    if (req.method === "POST") {
      const body = await readJsonBody(req);
      const region = sanitizeRegion(stringField(body, "region") ?? "");
      if (!region) {
        throw badRequest("region must be a Fly region code like sjc or iad");
      }
      const home = findHomeRow(authContext.accountId);
      if (!home) {
        sendJson(res, 404, { error: "no home machine" });
        return;
      }
      if (home.hostKind === "external") {
        sendJson(res, 409, { error: externalHomeRefusal("region") });
        return;
      }
      const running = homeRegionMoves.get(authContext.accountId);
      if (running && running.state !== "done" && running.state !== "failed") {
        sendJson(res, 409, { error: "a region move is already running", move: running });
        return;
      }
      const move: HomeRegionMove = { from: home.region ?? flyRegion, to: region, state: "starting", startedAt: new Date().toISOString() };
      homeRegionMoves.set(authContext.accountId, move);
      void moveHomeRegion(home, move).catch((error) => {
        move.state = "failed";
        move.error = error instanceof Error ? error.message : String(error);
        console.warn(`home region move failed: ${move.error}`);
      });
      sendJson(res, 202, { move });
      return;
    }
  }
  if (req.method === "POST" && url.pathname === "/api/rudder/home/stop") {
    const home = findHomeRow(authContext.accountId);
    if (!home) {
      sendJson(res, 404, { error: "no home machine" });
      return;
    }
    const next = await mutateWorkspace(home, "stop");
    setHomeRepoStatus.run({ homeId: home.id, status: "stopped", updatedAt: new Date().toISOString() });
    sendJson(res, 200, { home: homeSummary(next) });
    return;
  }
  sendJson(res, 404, { error: "not found" });
}

// ---------------------------------------------------------------------------
// Phone app: /app (static) + /api/app/* (JSON). The browser signs in with the
// same Google/GitHub better-auth user the CLI's `rudder login` approves, so
// account ids line up; a CLI bearer token works on these routes too.
// ---------------------------------------------------------------------------

// Built by `npm run build` (scripts/build-app.mjs) from cloud/app.
const appDir = path.join(process.cwd(), "dist", "app");
const appAssets = path.join(appDir, "assets");
const APP_CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".ico": "image/x-icon",
};

async function requireAccount(req: IncomingMessage): Promise<{ accountId: string; email?: string }> {
  const authHeader = req.headers.authorization || "";
  if (authHeader.startsWith("Bearer ")) {
    return requireBearer(req);
  }
  const session = await getBetterAuthSession(req);
  const id = session?.user?.id;
  if (!id) {
    throw unauthorized();
  }
  noteWebSignIn(req, String(id), session);
  return { accountId: String(id), email: typeof session?.user?.email === "string" ? session.user.email : undefined };
}

async function serveAppFile(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
  const relative = pathname.replace(/^\/app\/?/, "") || "index.html";
  const resolved = path.resolve(appDir, relative);
  const insideApp = resolved === appDir || resolved.startsWith(`${appDir}${path.sep}`);
  const shell = path.join(appDir, "index.html");
  let target = insideApp ? resolved : shell;
  // Client-side routes (/app/p/<id>) name no file: they get the shell. Any
  // other stat failure is a real error.
  const stat = await fs.stat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  });
  const asset = target.startsWith(`${appAssets}${path.sep}`);
  if (!stat?.isFile()) {
    // A hashed file this build does not have: a page from an earlier deploy
    // asking for one of its own chunks. The shell in its place would only
    // fail later, as a script of the wrong type.
    if (asset) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      res.end("This file is from an earlier version of the app. Reload the page.");
      return;
    }
    target = shell;
  }
  // Hashed assets never change under their names. The shell and the service
  // worker revalidate (cheaply, through the ETag) so a deploy shows on the
  // next open, and so do the icons and vendor bundles, which keep their names.
  const headers: Record<string, string> = {
    "content-type": APP_CONTENT_TYPES[path.extname(target)] ?? "application/octet-stream",
    "cache-control": asset ? "public, max-age=31536000, immutable" : "no-cache",
  };
  if (path.basename(target) === "sw.js") {
    headers["service-worker-allowed"] = "/app";
  }
  await sendStaticFile(req, res, target, headers);
}

// Where sign-in returns to: an invite or Slack link opened while signed out
// comes back to itself. Only same-origin /app paths, never a full URL.
function appReturnPath(next: string | null): string {
  if (!next || !/^\/app(\/[A-Za-z0-9._~%/-]*)?(\?[A-Za-z0-9._~%&=-]*)?$/.test(next) || next.includes("//") || next.includes("..")) {
    return "/app";
  }
  return next;
}

async function handleAppLogin(url: URL, res: ServerResponse): Promise<void> {
  const provider = url.searchParams.get("provider") === "github" ? "github" : "google";
  const providers = configuredProviders();
  if (!providers[provider]) {
    sendHtml(res, renderShell({
      title: "Sign in · Rudder",
      body: `<section class="hero"><h1>${escapeHtml(provider)} sign-in is not configured.</h1></section>`,
    }), 404);
    return;
  }
  refreshAuthHandler();
  const response = await auth.handler(new Request(`${authBaseURL}/sign-in/social`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: baseURL },
    // The iOS app signs in through ASWebAuthenticationSession and comes back
    // via /app/native-done, which hands it a bearer token on its own scheme.
    body: JSON.stringify({
      provider,
      callbackURL: url.searchParams.get("native") === "1" ? `${baseURL}/app/native-done` : `${baseURL}${appReturnPath(url.searchParams.get("next"))}`,
      // A refused sign-in comes back to the app with its reason. Without
      // this Better Auth sent it to the bare server root, the old CLI page.
      errorCallbackURL: url.searchParams.get("native") === "1" ? `${baseURL}/app/native-done` : `${baseURL}/app/signin-error`,
      disableRedirect: true,
    }),
  }));
  const text = await response.text();
  const parsed: Json = text ? parseJson(text) : null;
  const redirectURL = parsed && typeof parsed === "object" && !Array.isArray(parsed) && typeof parsed.url === "string"
    ? parsed.url
    : undefined;
  if (!response.ok || !redirectURL) {
    sendHtml(res, renderShell({
      title: "Sign in failed · Rudder",
      body: `<section class="hero"><h1>Sign in failed.</h1><p class="lede">${escapeHtml(responseErrorMessage(parsed) ?? text ?? String(response.status))}</p></section>`,
    }), response.ok ? 502 : response.status);
    return;
  }
  const responseHeaders = response.headers as Headers & { getSetCookie?: () => string[] };
  for (const cookie of responseHeaders.getSetCookie?.() ?? splitSetCookieHeader(response.headers.get("set-cookie"))) {
    res.setHeader("Set-Cookie", appendHeader(res.getHeader("Set-Cookie"), cookie));
  }
  res.statusCode = 302;
  res.setHeader("Location", redirectURL);
  res.end();
}

// The team view reads only what is already in memory: a teammate looking never
// wakes or touches anyone's machine (no touchHome, no wake).
const teamDeps: TeamDeps = {
  orgsFor: (accountId) => orgStore.listOrgsForAccount(accountId).map((org) => ({ id: org.id, name: org.name })),
  membersOf: (viewer, orgId) => orgStore.getOrgView(viewer, orgId).members,
  projectsOf: (accountId) => {
    const home = findHomeRow(accountId);
    return home && home.status !== "deleting" ? (homeProjects(home) as never) : [];
  },
  machineOf: (accountId) => {
    const home = findHomeRow(accountId);
    return !home || home.status === "deleting" ? "none" : isOpen(homeControls.get(home.id)) ? "awake" : "asleep";
  },
};
const teamApiDeps = {
  ...teamDeps,
  visibility: visibilityStore,
  sendJson,
  readJsonBody: (req: IncomingMessage) => readJsonBody(req),
  requireOwnProject: (accountId: string, workspaceId: string) => ({ workspaceId: requireHomeRepo(accountId, workspaceId).repo.id }),
  knownRunIds: (workspaceId: string) => {
    for (const state of homeStates.values()) {
      const project = state.projects.find((candidate) => candidate?.workspaceId === workspaceId);
      if (project) {
        return (project.agents ?? []).map((agent) => String((agent as JsonRecord)?.id ?? "")).filter(Boolean);
      }
    }
    return [];
  },
  connectedHomeOf: (accountId: string) => {
    const home = findHomeRow(accountId);
    return home && home.status !== "deleting" && isOpen(homeControls.get(home.id)) ? home.id : null;
  },
  rpc: (homeId: string, method: string, params: Record<string, unknown>) => homeRpc(homeId, method, params as JsonRecord),
  persist: () => schedulePersistDatabase(),
  displayName: (accountId: string) => {
    const profile = orgStore.profile(accountId);
    return profile.name || profile.email || "Your teammate";
  },
};

const projectFileRoutes = new ProjectFileRoutes({
  workspace: (accountId, workspaceId) => ({ homeId: requireHomeRepo(accountId, workspaceId).home.id }),
  ownHome: (accountId) => findHomeRow(accountId)?.id ?? null,
  rpc: (homeId, method, params, signal) => homeRpc(homeId, method, params as JsonRecord, 10_000, signal),
});

const privatePreviewRoutes = new PrivatePreviewRoutes({
  workspace: (actor, workspaceId) => ({homeId:requireHomeRepo(actor,workspaceId).home.id}),
  rpc: (homeId,method,params,signal) => homeRpc(homeId,method,params as JsonRecord,10_000,signal),
});
// Each project's vibeprint canvas on its home (cloud/worker/vibeprint-host.mjs).
const vibeprintRoutes = new VibeprintRoutes({
  workspace: (accountId, workspaceId) => {
    const { home, repo } = requireHomeRepo(accountId, workspaceId);
    return { homeId: home.id, repoId: repo.id };
  },
  rpc: (homeId, params, signal) => homeRpc(homeId, "vibeprint", params as JsonRecord, 10_000, signal),
});
// MCP servers shared by every harness on the account's machine, and their
// sign-in redirect (cloud/worker/mcp-hub.mjs).
const mcpRoutes = new McpRoutes({
  home: async (accountId) => {
    const known = findHomeRow(accountId);
    if (!known || known.status === "deleting") throw new Error("You have no cloud machine yet. Add a project to start one.");
    return (await homeWithControl(accountId)).id;
  },
  rpc: (homeId, params, timeoutMs) => homeRpc(homeId, "mcp", params as JsonRecord, timeoutMs),
  memoryRpc: (homeId, params, timeoutMs) => homeRpc(homeId, "memory", params as JsonRecord, timeoutMs),
  redirectUri: `${baseURL.replace(/\/+$/, "")}/api/mcp/callback`,
});
// What each project's agents published to look at (cloud/worker/artifacts.mjs).
const artifactRoutes = new ArtifactRoutes({
  workspace: (accountId, workspaceId) => {
    const { home, repo } = requireHomeRepo(accountId, workspaceId);
    return { homeId: home.id, repoId: repo.id };
  },
  rpc: (homeId, params, signal) => homeRpc(homeId, "artifacts", params as JsonRecord, 20_000, signal),
});
const shellRelay = new ShellRelay({
  home: async (accountId) => {
    const known = findHomeRow(accountId);
    if (!known || known.status === "deleting") throw new Error("You have no cloud machine yet. Add a project to start one.");
    return (await homeWithControl(accountId)).id;
  },
  rpc: (homeId, method, params) => homeRpc(homeId, method, params),
  post: (homeId, message) => { sendSocket(homeControls.get(homeId), JSON.stringify(message)); },
});
const canonicalTerminalRelay = new CanonicalTerminalRelay({
  authorize: async ({actor,workspaceId}) => {try {requireHomeRepo(actor,workspaceId);return true;} catch {return false;}},
  read: async ({actor,workspaceId,runId},signal) => {
    const {home,repo}=requireHomeRepo(actor,workspaceId);
    return homeRpc(home.id,"screen",{workspaceId:repo.id,runId},3000,signal);
  },
});

const feedbackRoutes = new FeedbackRoutes({
  s3,
  bucket: snapshotBucket,
  baseURL,
  hmacSecret: process.env.BETTER_AUTH_SECRET || "rudder-feedback",
  githubToken: process.env.RUDDER_FEEDBACK_GITHUB_TOKEN || process.env.GITHUB_TOKEN || "",
  githubRepo: process.env.RUDDER_FEEDBACK_GITHUB_REPO || "exla-ai/rudder",
  githubApiBase: (process.env.RUDDER_GITHUB_API_URL || "https://api.github.com").replace(/\/$/, ""),
  anthropicApiKey: process.env.ANTHROPIC_API_KEY || "",
  readJsonBody,
  sendJson: (res, status, payload) => sendJson(res, status, payload as Json),
});

function accountPrivateTerms(accountId: string): string[] {
  const terms: string[] = [];
  const home = findHomeRow(accountId);
  if (home) {
    terms.push(home.id);
    if (home.machineId) terms.push(home.machineId);
    if (home.volumeId) terms.push(home.volumeId);
    for (const r of homeRepos(home.id)) {
      if (r.repoName) terms.push(r.repoName);
      if (r.repoUrl) {
        const m = /github\.com[:/]+([^/\s]+)\/([^/\s.]+)/i.exec(r.repoUrl);
        if (m) {
          terms.push(`${m[1]}/${m[2]}`, m[1], m[2]);
        }
      }
    }
  }
  for (const o of orgStore.listOrgsForAccount(accountId)) {
    if (o.name) terms.push(o.name);
  }
  return terms;
}

const applePush = new ApplePush(database, process.env, (stage, source) => telemetry.recordNotification(stage, source));
const notifyPlane = new NotifyPlane({
  database,
  baseURL,
  sendJson: (res, status, body) => sendJson(res, status, body as Json),
  readJsonBody,
  homeRpc: async (accountId, method, params) => {
    const known = findHomeRow(accountId);
    if (!known || known.status === "deleting" || !isOpen(homeControls.get(known.id))) {
      throw Object.assign(new Error("Waking the cloud machine..."), { status: 503 });
    }
    return await homeRpc(known.id, method, params as JsonRecord, 15_000);
  },
  ensureHomeAndRpc: async (accountId, method, params) => {
    const ready = await homeWithControl(accountId);
    return await homeRpc(ready.id, method, params as JsonRecord, 20_000);
  },
  onIngest: (accountId, item) => {
    schedulePersistDatabase();
    telemetry.recordNotification("inbox_ingested", item.source);
    void applePush.send(accountId, item).catch((error) => {
      console.warn(`APNs delivery failed for ${item.id}:`, error instanceof Error ? error.message : String(error));
    });
  },
});

async function handleAppApi(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const account = await requireAccount(req);
  noteRequestAccount(req, account.accountId);
  if (url.pathname === "/api/app/notifications/apple-device") {
    if (req.method !== "POST") {
      sendJson(res, 405, { error: "method not allowed" });
      return;
    }
    const bearer = req.headers.authorization?.match(/^Bearer (rdr_\S+)$/)?.[1];
    if (!bearer) throw unauthorized();
    if (!applePush.enabled) {
      sendJson(res, 503, { error: "iPhone push is unavailable on this server" });
      return;
    }
    const device = parsePushRegistration(await readJsonBody(req));
    if (!device) throw badRequest("invalid iPhone push registration");
    if (!applePush.register(tokenHash(bearer), device)) throw unauthorized();
    schedulePersistDatabase();
    sendJson(res, 200, { ok: true });
    return;
  }
  if (await feedbackRoutes.handle(req, res, url, {
    accountId: account.accountId,
    email: account.email ?? null,
    platform: requestPlatform(req),
    privateTerms: accountPrivateTerms(account.accountId),
  })) return;
  if (await notifyPlane.handleAppApi(req, res, url, account.accountId)) return;
  if (await projectFileRoutes.handle(req, res, url, account.accountId)) return;
  if (await privatePreviewRoutes.handle(req,res,url,account.accountId)) return;
  if (await vibeprintRoutes.handle(req, res, url, account.accountId)) return;
  if (await mcpRoutes.handle(req, res, url, account.accountId)) return;
  if (await artifactRoutes.handle(req, res, url, account.accountId)) return;
  const captureOrgEvent = (accountId: string, name: string, props?: Record<string, unknown>) =>
    captureProductEvent(accountId, name, { ...props, platform: requestPlatform(req) });
  if (await handleOrgApi(req, res, url, account, { store: orgStore, sendJson, readJsonBody, baseURL, capture: captureOrgEvent })) {
    return;
  }
  if (await productAnalytics.handleEventApi(req, res, url, account, { sendJson, readJsonBody })) {
    return;
  }
  if (await integrations.handleAppApi(req, res, url, account)) {
    return;
  }
  if (await handleTeamApi(req, res, url, account, teamApiDeps)) {
    return;
  }
  if (url.pathname === "/api/app/account/delete") {
    if (req.method !== "POST") {
      sendJson(res, 405, { error: "method not allowed" });
      return;
    }
    await deleteAccount(account.accountId);
    notifyPlane.removeAccount(account.accountId);
    applePush.removeAccount(account.accountId);
    captureProductEvent(account.accountId, "account_deleted", { platform: requestPlatform(req) });
    sendJson(res, 200, { ok: true });
    return;
  }
  const home = findHomeRow(account.accountId);
  if (req.method === "GET" && url.pathname === "/api/app/state") {
    rememberTimeZone(account.accountId, req.headers["x-rudder-timezone"] ?? url.searchParams.get("tz"));
    // The Mac menu bar polls every 30s to count what needs you. That is not
    // someone opening the app: it must not wake the machine or hold off its
    // idle stop (and with it the idle image update).
    const passive = url.searchParams.get("passive") === "1" || req.headers["x-rudder-passive"] === "1";
    if (!passive) {
      noteAppActive(account.accountId, requestPlatform(req), home);
    }
    if (home && !passive) {
      touchHome(home.id);
      // Opening the app is the wake-up: a home that went to sleep (or lost
      // its control socket) is started without anyone finding a Wake button.
      if (home.status !== "deleting" && !isOpen(homeControls.get(home.id))) {
        wakeHomeInBackground(account.accountId);
      }
    } else if (!passive) {
      // A new account's first look at the app creates its machine, so it is
      // up by the time they tap "Sign in to Claude Code" (creating it then
      // made that first sign-in wait about a minute).
      wakeHomeInBackground(account.accountId);
    }
    // An ETag of the whole answer: the app polls every few seconds and most
    // polls find it unchanged (a 304).
    await sendAppPoll(req, res, {
      email: account.email ?? null,
      // Rudder's own admins see Settings > Production releases.
      admin: Boolean(account.email && adminEmails.has(account.email.toLowerCase())),
      home: homeSummary(home),
      projects: home ? homeProjects(home) : [],
      // The "All agents" chat's project, once it was opened.
      coordinator: (home ? homeProjects(home, { coordinator: true })[0] ?? null : null) as Json,
      orgs: orgStore.listOrgsForAccount(account.accountId) as unknown as Json,
      github: vaultGithubStatus(account.accountId),
      digest: latestDigestPreview(account.accountId),
      notifications: notifyPlane.summaryForState(account.accountId) as unknown as Json,
    });
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/app/digests") {
    sendJson(res, 200, { digests: listDigestPreviews(account.accountId), timeZone: accountTimeZone(account.accountId) });
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/app/digest") {
    // `?id=` a kept digest, `?live=1` what has happened since the last one.
    if (url.searchParams.get("live")) {
      const live = await liveDigest(account.accountId);
      if (live) {
        sendJson(res, 200, live);
      } else {
        sendJson(res, 503, { error: "Waking the cloud machine…", waking: true });
      }
      return;
    }
    const id = url.searchParams.get("id") || "";
    const row = (id ? findDigest.get(id, account.accountId) : latestDigest.get(account.accountId)) as DigestRow | undefined;
    if (!row) {
      sendJson(res, 404, { error: "no digest yet" });
      return;
    }
    sendJson(res, 200, digestRowJson(row));
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/app/digest/read") {
    const body = await readJsonBody(req);
    const id = typeof (body as JsonRecord)?.id === "string" ? String((body as JsonRecord).id) : "";
    markDigestRead.run({ id, accountId: account.accountId, readAt: new Date().toISOString() });
    schedulePersistDatabase();
    sendJson(res, 200, { ok: true });
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/app/wake") {
    const next = await ensureHomeRunning(account.accountId);
    pushHomeRepos(next.id);
    sendJson(res, 200, { home: homeSummary(next) });
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/app/open") {
    sendJson(res, 200, await openRepoOnHome(account.accountId, await readJsonBody(req)));
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/app/coordinator") {
    sendJson(res, 200, await openCoordinatorOnHome(account.accountId));
    return;
  }
  // Tailscale on the cloud machine (cloud/worker/tailscale-login.mjs). Connect
  // runs `tailscale up` there and answers with its sign-in link, waking the
  // machine first; Disconnect is `tailscale logout`.
  if (req.method === "POST" && (url.pathname === "/api/app/tailscale/connect" || url.pathname === "/api/app/tailscale/disconnect")) {
    const live = await homeWithControl(account.accountId);
    const method = url.pathname.endsWith("/connect") ? "tailscaleConnect" : "tailscaleDisconnect";
    captureProductEvent(account.accountId, "feature_used", { feature: method === "tailscaleConnect" ? "tailscale_connect" : "tailscale_disconnect", platform: requestPlatform(req) });
    sendJson(res, 200, await homeRpc(live.id, method, {}, 90_000));
    return;
  }
  // Add project: the GitHub repos the home machine's login can open, and
  // creating a new one. Both run on the home machine (it holds the GitHub
  // token), so a sleeping machine is woken first.
  // `/model` on the phone: the models the home machine's dashboards offer, and
  // which one new agents start on.
  if (req.method === "GET" && url.pathname === "/api/app/models") {
    const live = await homeWithControl(account.accountId);
    sendJson(res, 200, await homeRpc(live.id, "models", { refresh: url.searchParams.get("refresh") === "true" }, 40_000));
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/app/repos") {
    const live = await homeWithControl(account.accountId);
    sendJson(res, 200, await homeRpc(live.id, "repos", {}, 70_000));
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/app/create") {
    const body = await readJsonBody(req);
    // A local project: a new folder on the machine, no GitHub (works before
    // GitHub is connected at all).
    if ((body as JsonRecord)?.local === true) {
      sendJson(res, 200, await openLocalProjectOnHome(account.accountId, stringField(body, "name") ?? ""));
      return;
    }
    const live = await homeWithControl(account.accountId);
    const created = await homeRpc(live.id, "createRepo", {
      owner: stringField(body, "owner") ?? "",
      name: stringField(body, "name") ?? "",
      private: (body as JsonRecord)?.private !== false,
      description: stringField(body, "description") ?? "",
    }, 70_000);
    const repo = (created as JsonRecord)?.repo;
    sendJson(res, 200, await openRepoOnHome(account.accountId, { repo: typeof repo === "string" ? repo : "" }));
    return;
  }
  // Signing Claude Code, Codex, OpenCode or Antigravity in on the cloud machine from the phone
  // (cloud/worker/logins.mjs): the CLI's own login runs there, the phone opens
  // its link and hands back the callback or code. Starting one wakes the
  // machine, or creates it for a new account.
  // `account` is the agent account to sign in (src/accounts.ts): "main", an
  // added one to sign in again, or "new" to add another.
  if (req.method === "POST" && url.pathname === "/api/app/login/start") {
    const body = await readJsonBody(req);
    const provider = loginProvider(body);
    const agentAccount = stringField(body, "account") ?? "";
    if (agentAccount !== "new" && !AGENT_ACCOUNT_ID.test(agentAccount)) {
      throw badRequest("account must be main, new or an account id");
    }
    const live = await homeWithControl(account.accountId);
    // `add`: the "+ Add account" button. Whether it worked is agent_signed_in.
    captureProductEvent(account.accountId, "agent_login_started", { harness: provider, add: agentAccount === "new", platform: requestPlatform(req) });
    sendJson(res, 200, await homeRpc(live.id, "loginStart", { provider, account: agentAccount, device: (body as JsonRecord)?.device === true }, 60_000));
    return;
  }
  // An agent account's menu in Settings: make it the default for new agents,
  // sign it out, or remove an added one.
  if (req.method === "POST" && url.pathname === "/api/app/agent-account") {
    const body = await readJsonBody(req);
    const provider = loginProvider(body);
    const agentAccount = stringField(body, "account") ?? "";
    const action = stringField(body, "action") ?? "";
    if (!AGENT_ACCOUNT_ID.test(agentAccount)) {
      throw badRequest("account must be main or an account id");
    }
    if (action !== "default" && action !== "signOut" && action !== "remove") {
      throw badRequest("action must be default, signOut or remove");
    }
    const live = await homeWithControl(account.accountId);
    sendJson(res, 200, await homeRpc(live.id, "agentAccount", { provider, account: agentAccount, action }, 45_000));
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/app/agents/recheck") {
    const live = await homeWithControl(account.accountId);
    sendJson(res, 200, await homeRpc(live.id, "recheckCredentials", {}, 130_000));
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/app/login/finish") {
    const body = await readJsonBody(req);
    const provider = loginProvider(body);
    const callback = stringField(body, "callback") ?? "";
    const code = stringField(body, "code") ?? "";
    if ((!callback && !code) || callback.length > 8000 || code.length > 8000) {
      throw badRequest("callback or code is required");
    }
    const live = await homeWithControl(account.accountId);
    sendJson(res, 200, await homeRpc(live.id, "loginFinish", {
      provider,
      id: stringField(body, "id") ?? "",
      ...(callback ? { callback } : { code }),
    }, 100_000));
    return;
  }
  // Signing a computer in: the code `rudder login` printed, approved here.
  if (req.method === "POST" && (url.pathname === "/api/app/computer/lookup" || url.pathname === "/api/app/computer/approve")) {
    await handleComputerApproval(req, res, url, account);
    return;
  }
  // Connecting GitHub from the phone, for an account with no laptop yet.
  if (req.method === "POST" && url.pathname.startsWith("/api/app/github/")) {
    await handlePhoneGithub(req, res, url, account.accountId);
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/app/login/cancel") {
    const body = await readJsonBody(req);
    const provider = loginProvider(body);
    if (home && isOpen(homeControls.get(home.id))) {
      await homeRpc(home.id, "loginCancel", { provider, id: stringField(body, "id") ?? "" }).catch(() => null);
    }
    sendJson(res, 200, { ok: true });
    return;
  }
  // Talking to Rudder (phone and CarPlay, cloud/src/voice.ts). Both work with
  // a sleeping home: the session mints at once and wakes it, and a tool call
  // waits for it like any other write.
  if (req.method === "POST" && url.pathname === "/api/app/voice/session") {
    await handleVoiceSession(res, account, home, await readJsonBody(req), requestPlatform(req));
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/app/voice/tool") {
    const body = await readJsonBody(req);
    const name = stringField(body, "name") ?? "";
    const args = body && typeof body === "object" && !Array.isArray(body) ? body.arguments : undefined;
    if (home) {
      touchHome(home.id);
    }
    const surface = stringField(body, "surface") === "carplay" ? "carplay" : "phone";
    sendJson(res, 200, await runVoiceTool(voiceContext(account.accountId, surface, requestPlatform(req)), name, args ?? null));
    return;
  }
  // The Apple Watch: push to talk, one request per turn, the realtime session
  // held here because watchOS gives the app no socket (cloud/src/voice-turns.ts).
  if (req.method === "POST" && url.pathname === "/api/app/voice/turn") {
    await handleVoiceTurn(req, res, url, account, home, requestPlatform(req));
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/app/voice/turn/end") {
    sendJson(res, 200, { ended: watchVoice.end(account.accountId, url.searchParams.get("conversation") ?? "") });
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/app/voice/updates") {
    // Polled every few seconds during a conversation; null `seen` starts the watch.
    const body = await readJsonBody(req);
    const raw = body && typeof body === "object" && !Array.isArray(body) ? body.seen : null;
    const seen = raw && typeof raw === "object" && !Array.isArray(raw)
      ? Object.fromEntries(Object.entries(raw).filter(([, value]) => typeof value === "string").slice(0, 2000)) as Record<string, string>
      : null;
    const result = voiceUpdates(voiceProjects(account.accountId), seen);
    sendJson(res, 200, { ...result, message: result.updates.length ? voiceUpdateMessage(result.updates) : null });
    return;
  }
  // Plan usage for the sidebar meter (cloud/app/agent-stats.js): the 5-hour
  // and weekly windows of the home's Claude and Codex sign-ins. Polled, so it
  // never wakes a sleeping home or counts as activity.
  if (req.method === "GET" && url.pathname === "/api/app/usage") {
    if (!home) {
      sendJson(res, 404, { error: "no home machine yet" });
      return;
    }
    if (!isOpen(homeControls.get(home.id))) {
      sendJson(res, 503, { error: "The cloud machine is asleep", asleep: true });
      return;
    }
    sendJson(res, 200, await homeRpc(home.id, "usage", { refresh: url.searchParams.get("refresh") === "1" }, 40_000));
    return;
  }
  // Use one of an account's usage resets now, from the sidebar meter's
  // popover (src/usage.ts redeemUsageReset on the home). Answers what the
  // provider said and the refreshed usage report.
  if (req.method === "POST" && url.pathname === "/api/app/usage-reset") {
    if (!home) {
      sendJson(res, 404, { error: "no home machine yet" });
      return;
    }
    const body = await readJsonBody(req);
    const provider = stringField(body, "provider") ?? "";
    const agentAccount = stringField(body, "account") ?? "";
    const resetId = stringField(body, "reset") ?? "";
    if (!["claude", "codex", "antigravity"].includes(provider)) {
      throw badRequest("provider must be claude, codex or antigravity");
    }
    if (!AGENT_ACCOUNT_ID.test(agentAccount)) {
      throw badRequest("account must be main or an account id");
    }
    if (!/^[A-Za-z0-9._:-]{1,200}$/.test(resetId)) {
      throw badRequest("reset is required");
    }
    const result = await homeRpc(home.id, "usageReset", { provider, account: agentAccount, resetId }, 60_000);
    captureProductEvent(account.accountId, "usage_reset_used", { platform: requestPlatform(req), provider, ok: (result as JsonRecord)?.ok === true });
    sendJson(res, 200, result);
    return;
  }
  // Settings > Your Wrapped (cloud/app/wrapped.js): the year, read from the
  // home's agent logs in the viewer's time zone (cloud/worker/wrapped.mjs),
  // plus the day this account joined Rudder. The home answers
  // { state: "building", done, total } until its first read of the logs ends.
  if (req.method === "GET" && url.pathname === "/api/app/wrapped") {
    if (!home) {
      sendJson(res, 404, { error: "Your Wrapped is made on your cloud machine, and you don't have one yet." });
      return;
    }
    if (!isOpen(homeControls.get(home.id))) {
      sendJson(res, 503, { error: "Your cloud machine is asleep. Open a chat to wake it, then try again.", asleep: true });
      return;
    }
    const year = Number(url.searchParams.get("year"));
    const tz = url.searchParams.get("tz") || "";
    if (!Number.isInteger(year)) throw badRequest("year is required");
    if (!tz) throw badRequest("tz is required");
    const result = await homeRpc(home.id, "wrapped", { year, tz, refresh: url.searchParams.get("refresh") === "1" }, 60_000);
    const joined = joinedAtStmt.get(account.accountId) as { createdAt?: string | number } | undefined;
    sendJson(res, 200, { ...(result as JsonRecord), joinedAt: joined?.createdAt ?? null });
    return;
  }
  // Detailed spend & token breakdown across models, accounts, and subscriptions (cloud/app/spend-panel.js).
  if (req.method === "GET" && url.pathname === "/api/app/spend") {
    if (!home) {
      sendJson(res, 404, { error: "no home machine yet" });
      return;
    }
    if (!isOpen(homeControls.get(home.id))) {
      sendJson(res, 503, { error: "The cloud machine is asleep", asleep: true });
      return;
    }
    const range = url.searchParams.get("range") || "30d";
    const refresh = url.searchParams.get("refresh") === "1";
    sendJson(res, 200, await homeRpc(home.id, "spend", { range, refresh }, 45_000));
    return;
  }
  // Machine, warm snapshots, VFS/overlay forks, local & remote cache status
  // (cloud/app/machine-panel.js). Polled while open, so it never wakes a
  // sleeping home; cloud-side remote cache / CAS / burst pool stats still return.
  if (req.method === "GET" && url.pathname === "/api/app/machine") {
    const fabricStats = fabricHttp?.statsForAccount(account.accountId) ?? null;
    const cloud = {
      remoteCache: remoteCacheHttp?.statsForAccount(account.accountId) ?? {
        enabled: false,
        bucket: null,
        sccache: { hits: 0, misses: 0, writes: 0, errors: 0, bytesRead: 0, bytesWritten: 0, lastActivityAt: null },
        buck2: { hits: 0, misses: 0, writes: 0, errors: 0, bytesRead: 0, bytesWritten: 0, lastActivityAt: null },
        turbo: { hits: 0, misses: 0, writes: 0, errors: 0, bytesRead: 0, bytesWritten: 0, lastActivityAt: null },
        recent: [],
      },
      fabricCas: {
        enabled: Boolean(fabricHttp),
        bucket: fabricHttp ? fabricBucket : null,
        requests: fabricStats?.requests ?? 0,
        gets: fabricStats?.gets ?? 0,
        puts: fabricStats?.puts ?? 0,
        rootsPublished: fabricStats?.rootsPublished ?? 0,
        bytesRead: fabricStats?.bytesRead ?? 0,
        bytesWritten: fabricStats?.bytesWritten ?? 0,
        errors: fabricStats?.errors ?? 0,
        lastActivityAt: fabricStats?.lastActivityAt ?? null,
        proofCache: fabricStats?.verificationCache ?? null,
      },
      burstPool: {
        enabled: Boolean(builderPool),
        policy: builderPool ? {
          maxPerHome: builderPool.policy.maxPerHome,
          cpus: builderPool.policy.cpus,
          memoryMb: builderPool.policy.memoryMb,
          idleSeconds: builderPool.policy.idleSeconds,
        } : null,
        builders: builderPool && home ? builderPool.list(home.id) : [],
      },
    };
    const summary = homeSummary(home);
    let homeStats: JsonRecord | null = null;
    let homeError: string | null = null;
    if (home && isOpen(homeControls.get(home.id))) {
      try {
        homeStats = await homeRpc(home.id, "machineStats", { refresh: url.searchParams.get("refresh") === "1" }, 25_000) as JsonRecord;
      } catch (error) {
        homeError = error instanceof Error ? error.message : String(error);
      }
    }
    sendJson(res, 200, {
      homeConnected: Boolean(homeStats),
      homeStatus: home?.status ?? null,
      hostKind: home?.hostKind ?? null,
      version: (summary?.version as string | null) ?? null,
      ...(homeError ? { homeError } : {}),
      collectedAt: typeof homeStats?.collectedAt === "number" ? homeStats.collectedAt : Date.now(),
      host: (homeStats?.host ?? null) as Json,
      vfs: (homeStats?.vfs ?? null) as Json,
      toolCache: (homeStats?.toolCache ?? null) as Json,
      remoteCache: (homeStats?.remoteCache ?? null) as Json,
      cleanup: (homeStats?.cleanup ?? null) as Json,
      cloud: cloud as unknown as Json,
    });
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/app/machine/prune") {
    if (!home) {
      sendJson(res, 404, { error: "no home machine yet" });
      return;
    }
    if (!isOpen(homeControls.get(home.id))) {
      sendJson(res, 503, { error: "The cloud machine is asleep", asleep: true });
      return;
    }
    sendJson(res, 200, await homeRpc(home.id, "pruneCaches", {}, 60_000));
    return;
  }
  if (!home) {
    sendJson(res, 404, { error: "no home machine yet; run `rudder cloud` in a repo, or add a project" });
    return;
  }
  touchHome(home.id);
  // A sleeping or still-booting home never answers with an error the user has
  // to act on. Reads (polled every second or two) kick the wake off in the
  // background and say so; writes wait for the machine, so a message sent to
  // a sleeping home is delivered once it is up instead of being lost.
  const homeConnected = isOpen(homeControls.get(home.id));
  if (!homeConnected && req.method === "GET") {
    wakeHomeInBackground(account.accountId);
    sendJson(res, 503, { error: "Waking the cloud machine…", waking: true });
    return;
  }
  if (!homeConnected) {
    try {
      await homeWithControl(account.accountId);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw Object.assign(new Error(`the cloud machine is not connected yet (${reason})`), { status: 503 });
    }
  }
  // Update now from the app (home-update.js): the same update as Alt+r in a
  // dashboard on the machine. Agents mid-turn or holding a prompt restart with
  // it, so the app says so first and only then sends `interrupt: true`.
  if (req.method === "POST" && url.pathname === "/api/app/home/update") {
    const body = await readJsonBody(req);
    const busy = homeBusyAgents(homeStates.get(home.id)?.projects ?? []);
    if (busy > 0 && (body as JsonRecord)?.interrupt !== true) {
      throw Object.assign(new Error(`${busy === 1 ? "1 agent is" : `${busy} agents are`} working or waiting on you, and updating restarts ${busy === 1 ? "it" : "them"}`), { status: 409 });
    }
    try {
      await updateHomeNow(home.id);
    } catch (error) {
      throw Object.assign(new Error(error instanceof Error ? error.message : String(error)), { status: 409 });
    }
    sendJson(res, 200, { home: homeSummary(home) });
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/app/launch-receipt") {
    const { home, repo } = requireHomeRepo(account.accountId, url.searchParams.get("workspace") ?? "");
    const { requestId } = retryId({ requestId: url.searchParams.get("requestId") });
    if (!requestId) throw badRequest("requestId is required");
    res.setHeader("Cache-Control", "private, no-store");
    // Request the smallest page with only this receipt. Never forward
    // transcript contents to the launch view.
    const state = homeStates.get(home.id);
    const project = state?.projects.find((entry) => entry.workspaceId === repo.id);
    const runId = stringField(project?.agents?.find((row) => !row.pending), "id");
    const queued = { requestId, status: "queued" };
    const result = await homeRpc(home.id, "transcript", {
      workspaceId: repo.id, pending: [requestId], receiptOnly: true, runId: runId ?? "", limit: 1,
    }) as JsonRecord;
    if (!Array.isArray(result.receipts)) throw new Error("The cloud machine did not return launch receipts.");
    sendJson(res, 200, result.receipts.find((receipt) => stringField(receipt, "requestId") === requestId) ?? queued);
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/app/transcript") {
    const { repo } = requireHomeRepo(account.accountId, url.searchParams.get("workspace") ?? "");
    const result = await homeRpc(home.id, "transcript", {
      workspaceId: repo.id,
      ...transcriptPageParams(url),
      pending: url.searchParams.getAll("pending").slice(0, 40),
      // The app's copy (worker/transcripts.mjs transcriptPoll): unchanged, the home says only that.
      etag: pollIfNoneMatch(req),
    });
    const { etag, notModified, body } = transcriptPollAnswer(home.id, result);
    if (url.searchParams.get("watch") === "1") {
      const ticket = chatWatch.ticket({ homeId: home.id, workspaceId: repo.id, runId: url.searchParams.get("run") ?? "" });
      if (ticket) res.setHeader(WATCH_HEADER, ticket);
    }
    if (notModified) {
      sendAppNotModified(res, etag);
      return;
    }
    await sendAppPollJson(req, res, body, etag);
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/app/transcript/image") {
    const { repo } = requireHomeRepo(account.accountId, url.searchParams.get("workspace") ?? "");
    const result = await homeRpc(home.id, "transcriptImage", {
      workspaceId: repo.id,
      runId: url.searchParams.get("run") ?? "",
      image: url.searchParams.get("image") ?? "",
    });
    const mime = stringField(result, "mime");
    const data = stringField(result, "data");
    if (!data || !mime || !["image/png", "image/jpeg", "image/gif", "image/webp"].includes(mime)) {
      throw Object.assign(new Error("This image is no longer in the chat."), { status: 404 });
    }
    const bytes = Buffer.from(data, "base64");
    res.writeHead(200, {
      "content-type": mime, "content-length": bytes.length, "cache-control": "private, no-store",
      "x-content-type-options": "nosniff", "cross-origin-resource-policy": "same-origin",
      "content-security-policy": "default-src 'none'; sandbox",
    });
    res.end(bytes);
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/app/transcript/detail") {
    // A tool's output, a subagent's work or a compaction's summary the chat opened.
    const { repo } = requireHomeRepo(account.accountId, url.searchParams.get("workspace") ?? "");
    const result = await homeRpc(home.id, "transcriptDetail", { workspaceId: repo.id, ...transcriptPageParams(url), id: url.searchParams.get("id") ?? "" });
    await sendAppPollJson(req, res, result);
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/app/search") {
    // Search everything (cloud/app/global-search.js): messages in every chat
    // on the home that say `q` (cloud/worker/transcript-search.mjs). A home
    // without it answers with its project lookup: Update now (homeNeedsUpdate).
    const query = (url.searchParams.get("q") ?? "").replace(/\s+/g, " ").trim();
    if (query.length < 2) {
      throw badRequest("q needs at least 2 characters");
    }
    sendJson(res, 200, await homeRpc(home.id, "searchChats", { query: query.slice(0, 200) }));
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/app/slash-commands") {
    // The chat's "/" menu: the commands of the agent's own CLI (cloud/worker/slash-commands.mjs).
    const { repo } = requireHomeRepo(account.accountId, url.searchParams.get("workspace") ?? "");
    sendJson(res, 200, await homeRpc(home.id, "slashCommands", { workspaceId: repo.id, runId: url.searchParams.get("run") ?? "" }));
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/app/btw") {
    // Quick `/btw` side question in the chat's side panel (cloud/worker/btw.mjs).
    const body = await readJsonBody(req);
    const { repo } = requireHomeRepo(account.accountId, stringField(body, "workspace") ?? "");
    const run = (stringField(body, "run") ?? "").trim();
    const question = (stringField(body, "question") ?? "").trim();
    if (!question) {
      throw badRequest("question is required");
    }
    if (question.length > 8_000) {
      throw badRequest("question must be at most 8000 characters");
    }
    const rawHistory = body && typeof body === "object" && !Array.isArray(body) ? (body as JsonRecord).history : undefined;
    if (rawHistory !== undefined && rawHistory !== null && !Array.isArray(rawHistory)) {
      throw badRequest("history must be an array");
    }
    const history = Array.isArray(rawHistory)
      ? rawHistory.slice(-8).flatMap((entry) => {
          const item = entry && typeof entry === "object" && !Array.isArray(entry) ? (entry as JsonRecord) : null;
          const role = item && (item.role === "user" || item.role === "assistant") ? item.role : null;
          const text = item && typeof item.text === "string" ? item.text.trim() : "";
          return role && text ? [{ role, text: text.slice(0, 4_000) }] : [];
        })
      : [];
    const controller = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) controller.abort();
    };
    res.on("close", onClose);
    try {
      const result = await homeRpc(
        home.id,
        "btw",
        { workspaceId: repo.id, workspace: repo.id, runId: run, run, question, history },
        95_000,
        controller.signal,
      );
      sendJson(res, 200, result);
    } finally {
      res.off("close", onClose);
    }
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/app/subagents") {
    // The chat's subagent tray: every subagent and teammate the agent started,
    // and the activity of the one open in it (cloud/worker/subagents.mjs).
    const { repo } = requireHomeRepo(account.accountId, url.searchParams.get("workspace") ?? "");
    sendJson(res, 200, await homeRpc(home.id, "subagents", {
      workspaceId: repo.id,
      runId: url.searchParams.get("run") ?? "",
      open: url.searchParams.get("open"),
    }));
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/app/diff") {
    // Structured diff and revision scopes for the Changes panel (cloud/worker/diff.mjs).
    const { repo } = requireHomeRepo(account.accountId, url.searchParams.get("workspace") ?? "");
    const run = (url.searchParams.get("run") ?? "").trim();
    const scope = (url.searchParams.get("scope") ?? "").trim().slice(0, 128);
    const result = await homeRpc(home.id, "diff", {
      workspaceId: repo.id,
      runId: run,
      scope,
      etag: pollIfNoneMatch(req),
    }) as { etag?: unknown; notModified?: unknown } & Record<string, unknown>;
    const etag = typeof result?.etag === "string" && result.etag ? result.etag : undefined;
    if (result?.notModified === true && etag) {
      sendAppNotModified(res, etag);
      return;
    }
    await sendAppPollJson(req, res, result as Json, etag);
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/app/send") {
    const body = await readJsonBody(req);
    const { repo } = requireHomeRepo(account.accountId, stringField(body, "workspace") ?? "");
    const text = appPrompt(body, "text");
    if (!text) {
      throw badRequest("text is required");
    }
    const sent = await homeRpc(home.id, "send", {
      workspaceId: repo.id,
      runId: stringField(body, "run") ?? "",
      text,
      interrupt: typeof body === "object" && body !== null && !Array.isArray(body) && body.interrupt === true,
      ...retryId(body),
    });
    // A message the machine refused (the agent is gone, its inbox is full) was
    // not sent.
    const refused = (sent as { status?: unknown } | null)?.status === "refused";
    if (refused) {
      captureProductEvent(account.accountId, "message_failed", { platform: requestPlatform(req), code: reasonCode((sent as { code?: unknown }).code) });
    } else {
      captureProductEvent(account.accountId, "message_sent", { platform: requestPlatform(req) });
    }
    sendJson(res, 200, sent);
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/app/withdraw") {
    // A queued message the app gave up on: the dashboard skips it from now on
    // (worker/steer-inbox.mjs withdrawSteer), or says it got there first.
    const body = await readJsonBody(req);
    const { repo } = requireHomeRepo(account.accountId, stringField(body, "workspace") ?? "");
    sendJson(res, 200, await homeRpc(home.id, "withdraw", { workspaceId: repo.id, requestId: stringField(body, "requestId") ?? "" }));
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/app/upload") {
    const { repo } = requireHomeRepo(account.accountId, url.searchParams.get("workspace") ?? "");
    sendJson(res, 200, await uploadToHome(home.id, repo.id, url.searchParams.get("name") ?? "", req));
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/app/recommend-task") {
    const body = await readJsonBody(req);
    const { repo } = requireHomeRepo(account.accountId, stringField(body, "workspace") ?? "");
    const text = appPrompt(body, "text");
    if (!text || /^\s*[$/]/.test(text)) throw badRequest("Enter a task to get a recommendation.");
    sendJson(res, 200, await homeRpc(home.id, "recommendTask", { workspaceId: repo.id, text }));
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/app/thread-decisions") {
    const body = await readJsonBody(req);
    const { repo } = requireHomeRepo(account.accountId, stringField(body, "workspace") ?? "");
    const text = appPrompt(body, "text");
    const mode = stringField(body, "mode");
    const { requestId } = retryId(body);
    if (!text || !requestId || (mode !== "auto" && mode !== "new" && mode !== "general")) {
      throw badRequest("A thread message requires text, a routing mode, and a request ID.");
    }
    const result = await startOnHome(home, "threadMessage", { workspaceId: repo.id, text, mode, requestId, ...appliedSetup(body, mode) });
    const route = result as { status: string; code?: string; decision: { kind: string; reason: string } };
    const props = { platform: requestPlatform(req), via: "thread_router", route_reason: route.decision.reason };
    if (route.status === "refused") {
      captureProductEvent(account.accountId, "message_failed", { ...props, code: reasonCode(route.code) });
    } else if (route.decision.kind === "continue") {
      captureProductEvent(account.accountId, "message_sent", props);
    } else if (route.decision.reason !== "command") {
      const files = typeof body === "object" && body !== null && !Array.isArray(body) && typeof body.files === "number" ? body.files : 0;
      captureProductEvent(account.accountId, "task_started", { ...props, files });
    }
    sendJson(res, 200, result);
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/app/task") {
    const body = await readJsonBody(req);
    const { repo } = requireHomeRepo(account.accountId, stringField(body, "workspace") ?? "");
    const text = appPrompt(body, "text");
    if (!text) {
      throw badRequest("text is required");
    }
    const started = await startOnHome(home, "task", { workspaceId: repo.id, text, ...retryId(body), ...appliedSetup(body) });
    // A slash command goes to the dashboard; anything else starts an agent.
    if (!text.startsWith("/")) {
      const files = typeof body === "object" && body !== null && !Array.isArray(body) && typeof body.files === "number" ? body.files : 0;
      captureProductEvent(account.accountId, "task_started", { platform: requestPlatform(req), via: "app", files });
    }
    sendJson(res, 200, started);
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/app/input-state") {
    const { home, repo } = requireHomeRepo(account.accountId, url.searchParams.get("workspace") ?? "");
    const runId = url.searchParams.get("run");
    if (!runId) throw badRequest("run is required");
    res.setHeader("Cache-Control", "private, no-store");
    sendJson(res, 200, await homeRpc(home.id, "inputState", { workspaceId: repo.id, runId }, 4000));
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/app/dismiss-picker") {
    const body = await readJsonBody(req);
    const { home, repo } = requireHomeRepo(account.accountId, stringField(body, "workspace") ?? "");
    const runId = stringField(body, "run");
    const pickerId = stringField(body, "pickerId");
    if (!runId || !/^[A-Za-z0-9._-]{1,256}$/.test(runId) || !pickerId || !/^[0-9a-f]{64}$/.test(pickerId)) {
      throw badRequest("A current picker and chat are required.");
    }
    sendJson(res, 200, await homeRpc(home.id, "dismissPicker", { workspaceId: repo.id, runId, pickerId }));
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/app/screen") {
    const { repo } = requireHomeRepo(account.accountId, url.searchParams.get("workspace") ?? "");
    sendJson(res, 200, await homeRpc(home.id, "screen", { workspaceId: repo.id, runId: url.searchParams.get("run") ?? "" }));
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/app/shell-ticket") {
    sendJson(res, 200, { ticket: shellRelay.ticket(account.accountId) });
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/app/keys") {
    const body = await readJsonBody(req);
    const { repo } = requireHomeRepo(account.accountId, stringField(body, "workspace") ?? "");
    const keys = (stringField(body, "keys") ?? "").trim();
    if (!/^[a-z0-9-]+(,[a-z0-9-]+)*$/i.test(keys) || keys.length > 200) {
      throw badRequest("keys must be names like esc,up,enter");
    }
    sendJson(res, 200, await homeRpc(home.id, "keys", { workspaceId: repo.id, runId: stringField(body, "run") ?? "", keys }));
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/app/agent-model") {
    // The model control in a chat: one agent's model and effort. The dashboard
    // reopens its session on them (native deliver_model_request).
    const body = await readJsonBody(req);
    const { repo } = requireHomeRepo(account.accountId, stringField(body, "workspace") ?? "");
    const model = (stringField(body, "model") ?? "").trim();
    const effort = (stringField(body, "effort") ?? "").trim();
    const agentAccount = stringField(body, "account") ?? "";
    if (!/^[A-Za-z0-9._:/[\]-]{1,120}$/.test(model)) {
      throw badRequest("model is required");
    }
    if (!APP_EFFORTS.includes(effort)) {
      throw badRequest("effort must be auto, low, medium, high, xhigh, max, ultra or persistent");
    }
    if (!AGENT_ACCOUNT_ID.test(agentAccount)) {
      throw badRequest("account must be main or an account id");
    }
    // `prompt`, when given, is the reopened session's first message.
    const prompt = appPrompt(body, "prompt");
    sendJson(res, 200, await homeRpc(home.id, "agentModel", { workspaceId: repo.id, runId: stringField(body, "run") ?? "", model, effort, account: agentAccount, prompt }));
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/app/agent-harness") {
    // A model of another harness picked in a chat: the dashboard moves the
    // chat there (native deliver_harness_request), and the new harness starts
    // on a handoff the home builds from the old conversation (handoff.mjs),
    // shaped by `instructions` when given.
    const body = await readJsonBody(req);
    const { repo } = requireHomeRepo(account.accountId, stringField(body, "workspace") ?? "");
    const backend = (stringField(body, "backend") ?? "").trim();
    const model = (stringField(body, "model") ?? "").trim();
    const effort = (stringField(body, "effort") ?? "").trim();
    const instructions = (stringField(body, "instructions") ?? "").trim();
    const agentAccount = stringField(body, "account") ?? "";
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(backend)) {
      throw badRequest("backend is required");
    }
    if (!AGENT_ACCOUNT_ID.test(agentAccount)) {
      throw badRequest("account must be main or an account id");
    }
    if (!/^[A-Za-z0-9._:/[\]-]{1,120}$/.test(model)) {
      throw badRequest("model is required");
    }
    if (!APP_EFFORTS.includes(effort)) {
      throw badRequest("effort must be auto, low, medium, high, xhigh, max, ultra or persistent");
    }
    if (instructions.length > 4000) {
      throw badRequest("summary instructions are at most 4000 characters");
    }
    const moved = await homeRpc(home.id, "agentHarness", { workspaceId: repo.id, runId: stringField(body, "run") ?? "", backend, model, effort, account: agentAccount, instructions });
    captureProductEvent(account.accountId, "chat_harness_switched", { platform: requestPlatform(req), backend, model, effort });
    sendJson(res, 200, moved);
    return;
  }
  if (url.pathname === "/api/app/flow" && (req.method === "GET" || req.method === "POST")) {
    const body = req.method === "POST" ? await readJsonBody(req) : {};
    const ws = req.method === "GET"
      ? (url.searchParams.get("workspace") ?? "")
      : (stringField(body, "workspace") ?? "");
    const { repo } = requireHomeRepo(account.accountId, ws);
    const params: JsonRecord = req.method === "GET"
      ? { workspaceId: repo.id, op: "get" }
      : { ...(body as JsonRecord), workspaceId: repo.id };
    const result = await homeRpc(home.id, "flow", params, 30_000);
    sendJson(res, 200, result);
    return;
  }
  if (url.pathname === "/api/app/evals" && (req.method === "GET" || req.method === "POST")) {
    const params = req.method === "GET"
      ? { op: "summary" }
      : (await readJsonBody(req) as JsonRecord);
    const result = await homeRpc(home.id, "evals", params, 20_000);
    sendJson(res, 200, result);
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/app/agent-fallback") {
    // When usage runs out: the models one chat carries on with, in order, up
    // to three; none turns it off. The home keeps them and switches the chat
    // itself (cloud/worker/usage-fallback.mjs).
    const body = await readJsonBody(req);
    const { repo } = requireHomeRepo(account.accountId, stringField(body, "workspace") ?? "");
    const raw = (body as JsonRecord).models;
    if (!Array.isArray(raw) || raw.length > 3) {
      throw badRequest("models must be a list of at most 3");
    }
    const models = raw.map((entry, i) => {
      const m = (entry && typeof entry === "object" ? entry : {}) as JsonRecord;
      const backend = typeof m.backend === "string" ? m.backend : "";
      const model = typeof m.model === "string" ? m.model : "";
      const effort = typeof m.effort === "string" ? m.effort : "";
      const agentAccount = typeof m.account === "string" ? m.account : "";
      if (!/^[a-z][a-z0-9-]{0,31}$/.test(backend)) throw badRequest(`model ${i + 1}: backend is required`);
      if (!/^[A-Za-z0-9._:/[\]-]{1,120}$/.test(model)) throw badRequest(`model ${i + 1}: model is required`);
      if (!APP_EFFORTS.includes(effort)) throw badRequest(`model ${i + 1}: effort must be auto, low, medium, high, xhigh, max, ultra or persistent`);
      if (!AGENT_ACCOUNT_ID.test(agentAccount)) throw badRequest(`model ${i + 1}: account must be main or an account id`);
      return { backend, model, effort, account: agentAccount };
    });
    const saved = await homeRpc(home.id, "agentFallback", { workspaceId: repo.id, runId: stringField(body, "run") ?? "", models });
    captureProductEvent(account.accountId, "chat_usage_fallback_set", { platform: requestPlatform(req), count: models.length });
    sendJson(res, 200, saved);
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/app/agent-rename") {
    // Name an agent. The dashboard saves it the way its own rename does
    // (native rename_agent_at), so every screen shows the new name.
    const body = await readJsonBody(req);
    const { repo } = requireHomeRepo(account.accountId, stringField(body, "workspace") ?? "");
    const title = (stringField(body, "title") ?? "").replace(/\s+/g, " ").trim();
    if (!title) {
      throw badRequest("a name can't be empty");
    }
    if ([...title].length > 200) {
      throw badRequest("a name is at most 200 characters");
    }
    sendJson(res, 200, await homeRpc(home.id, "agentRename", { workspaceId: repo.id, runId: stringField(body, "run") ?? "", title }));
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/app/agent-branch") {
    // Branch an agent: the dashboard starts a new agent next to it with a
    // copy of its conversation and files, and leaves it running untouched
    // (native branch.rs). `text`, when given, is the branch's first prompt.
    const body = await readJsonBody(req);
    const { repo } = requireHomeRepo(account.accountId, stringField(body, "workspace") ?? "");
    const text = appPrompt(body, "text");
    const compact = typeof body === "object" && body !== null && !Array.isArray(body) && body.compact === true;
    const selection = ["model", "effort", "account"].some((key) => stringField(body, key) !== undefined);
    const model = (stringField(body, "model") ?? "").trim();
    const effort = (stringField(body, "effort") ?? "").trim();
    const agentAccount = stringField(body, "account") ?? "";
    if (selection) {
      if (!/^[A-Za-z0-9._:/[\]-]{1,120}$/.test(model)) throw badRequest("model is required");
      if (!APP_EFFORTS.includes(effort)) {
        throw badRequest("effort must be auto, low, medium, high, xhigh, max, ultra or persistent");
      }
      if (!AGENT_ACCOUNT_ID.test(agentAccount)) throw badRequest("account must be main or an account id");
    }
    const branched = await homeRpc(home.id, "branchAgent", {
      workspaceId: repo.id,
      ...retryId(body),
      runId: stringField(body, "run") ?? "",
      text,
      compact,
      ...(selection ? { model, effort, account: agentAccount } : {}),
    });
    captureProductEvent(account.accountId, "agent_branched", { platform: requestPlatform(req), prompted: !!text, compact });
    sendJson(res, 200, branched);
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/app/agent-edit") {
    // Edit a prompt in a chat: the dashboard takes the conversation back to
    // just before it and runs the new text (native chat_edit.rs). `entry` is
    // the prompt's id in the session file and `latest` the chat's latest
    // prompt as shown, both from the transcript's `edits`.
    const body = await readJsonBody(req);
    const { repo } = requireHomeRepo(account.accountId, stringField(body, "workspace") ?? "");
    const entry = (stringField(body, "entry") ?? "").trim();
    const latest = (stringField(body, "latest") ?? "").trim();
    const text = appPrompt(body, "text");
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(entry)) {
      throw badRequest("entry is required");
    }
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(latest)) {
      throw badRequest("latest is required");
    }
    if (!text) {
      throw badRequest("text is required");
    }
    const edited = await homeRpc(home.id, "agentEdit", {
      workspaceId: repo.id,
      runId: stringField(body, "run") ?? "",
      entry,
      latest,
      text,
    });
    captureProductEvent(account.accountId, "message_edited", { platform: requestPlatform(req) });
    sendJson(res, 200, edited);
    return;
  }
  if (req.method === "POST" && (url.pathname === "/api/app/answer" || url.pathname === "/api/app/review-permission")) {
    // The phone answering a prompt an agent is blocked on: a tool approval,
    // Claude's questions, or a plan (cloud/worker/asks.mjs builds the decision).
    const body = await readJsonBody(req);
    const { repo } = requireHomeRepo(account.accountId, stringField(body, "workspace") ?? "");
    const ask = stringField(body, "ask") ?? "";
    if (!/^[0-9]+-[0-9a-f]{8}$/.test(ask)) {
      throw badRequest("ask is required");
    }
    if (url.pathname === "/api/app/review-permission") {
      sendJson(res, 200, await homeRpc(home.id, "reviewPermission", { workspaceId: repo.id, runId: stringField(body, "run") ?? "", askId: ask }, 35000));
      return;
    }
    const answer = body && typeof body === "object" ? (body as Record<string, unknown>).answer : undefined;
    if (!answer || typeof answer !== "object" || JSON.stringify(answer).length > 64_000) {
      throw badRequest("answer is required");
    }
    const answered = await homeRpc(home.id, "answer", { workspaceId: repo.id, runId: stringField(body, "run") ?? "", askId: ask, answer: answer as Json });
    captureProductEvent(account.accountId, "prompt_answered", { platform: requestPlatform(req) });
    sendJson(res, 200, answered);
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/app/pin") {
    // Pinned projects sit at the top of the phone's list, in the order they
    // were pinned. Kept on the row, so every device signed in sees the same.
    const body = await readJsonBody(req);
    const { repo } = requireHomeRepo(account.accountId, stringField(body, "workspace") ?? "");
    const pinned = !!body && typeof body === "object" && !Array.isArray(body) && body.pinned === true;
    const pinnedAt = pinned ? repo.pinnedAt ?? new Date().toISOString() : null;
    setHomeRepoPinned.run({ id: repo.id, accountId: account.accountId, pinnedAt });
    sendJson(res, 200, { workspaceId: repo.id, pinnedAt });
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/app/project-color") {
    // The color of a project's tab group. Kept on the row like pins, so every
    // device shows the same.
    const body = await readJsonBody(req);
    const { repo } = requireHomeRepo(account.accountId, stringField(body, "workspace") ?? "");
    const color = stringField(body, "color") ?? "";
    if (!PROJECT_COLORS.includes(color)) throw badRequest(`color must be one of ${PROJECT_COLORS.join(", ")}`);
    setHomeRepoColor.run({ id: repo.id, accountId: account.accountId, color });
    schedulePersistDatabase();
    sendJson(res, 200, { workspaceId: repo.id, color });
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/app/project-order") {
    // The order of the account's project list, top first (pinned ones still
    // sit above the rest). Kept on the rows like pins, so every device shows
    // the same list. A project left out has no place: it goes to the top.
    const body = await readJsonBody(req);
    const ids = body && typeof body === "object" && !Array.isArray(body) ? body.workspaces : undefined;
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string") || new Set(ids).size !== ids.length) {
      throw badRequest("workspaces must list project ids, each once");
    }
    if (!home) throw Object.assign(new Error("home machine not found"), { status: 404 });
    const repos = homeRepos(home.id);
    const known = new Set(repos.map((repo) => repo.id));
    if (ids.some((id) => !known.has(id as string))) throw Object.assign(new Error("project not found"), { status: 404 });
    const place = new Map(ids.map((id, i) => [id as string, i]));
    saveHomeRepoOrder(account.accountId, repos.map((repo) => ({ id: repo.id, sortOrder: place.get(repo.id) ?? null })));
    sendJson(res, 200, { workspaces: ids });
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/app/agent-order") {
    // One project's agents in the sidebar, top first (homeRepoAgentOrder).
    const body = await readJsonBody(req);
    const { repo } = requireHomeRepo(account.accountId, stringField(body, "workspace") ?? "");
    const runs = body && typeof body === "object" && !Array.isArray(body) ? body.runs : undefined;
    if (!Array.isArray(runs) || runs.length > AGENT_ORDER_MAX || new Set(runs).size !== runs.length
      || runs.some((run) => typeof run !== "string" || !run || run.length > 256 || /[\x00-\x1f\x7f]/.test(run))) {
      throw badRequest(`runs must list at most ${AGENT_ORDER_MAX} agent ids, each once`);
    }
    setHomeRepoAgentOrder.run({ id: repo.id, accountId: account.accountId, agentOrder: JSON.stringify(runs) });
    schedulePersistDatabase();
    sendJson(res, 200, { workspaceId: repo.id, runs });
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/app/action") {
    // Dashboard actions the phone and web can take: stop, merge, delete,
    // reopen (a closed chat), pin or unpin one agent, or approve a plan
    // waiting for its go-ahead (`plan` = its id).
    const body = await readJsonBody(req);
    const { repo } = requireHomeRepo(account.accountId, stringField(body, "workspace") ?? "");
    const action = stringField(body, "action") ?? "";
    if (!["stop", "merge", "delete", "reopen", "pin", "unpin", "approve"].includes(action)) {
      throw badRequest("action must be stop, merge, delete, reopen, pin, unpin or approve");
    }
    const planId = stringField(body, "plan") ?? "";
    if (planId && !/^[A-Za-z0-9._-]{1,120}$/.test(planId)) {
      throw badRequest("bad plan id");
    }
    const params: JsonRecord = action === "approve"
      ? { workspaceId: repo.id, planId, action }
      : { workspaceId: repo.id, runId: stringField(body, "run") ?? "", action };
    const done = await homeRpc(home.id, "action", params);
    if (action === "approve") {
      captureProductEvent(account.accountId, "plan_approved", { platform: requestPlatform(req), via: "app" });
    } else {
      captureProductEvent(account.accountId, "agent_action", { action, platform: requestPlatform(req), via: "app" });
    }
    sendJson(res, 200, done);
    return;
  }
  sendJson(res, 404, { error: "not found" });
}

// End of the iOS app's sign-in: the browser session just created is exchanged
// for a Rudder bearer token, handed back on the app's own URL scheme. The token
// is the same kind `rudder login` stores, scoped to the same account.
const SIGNIN_ERRORS: Record<string, string> = {
  account_not_linked: "This email already has a Rudder account from another sign-in (Apple, GitHub or Google). Sign in that way once; after that they all work.",
  access_denied: "Sign-in was cancelled.",
  state_mismatch: "The sign-in took too long or was opened in another browser. Try again.",
  please_restart_the_process: "The sign-in took too long or was opened in another browser. Try again.",
};

function signinErrorText(code: string | null): string {
  return (code && SIGNIN_ERRORS[code]) || `Sign-in did not finish${code ? ` (${code.replace(/_/g, " ")})` : ""}. Try again.`;
}

function handleAppSigninError(url: URL, res: ServerResponse): void {
  const message = signinErrorText(url.searchParams.get("error"));
  console.log(`sign-in refused: ${String(url.searchParams.get("error")).slice(0, 80)}`);
  noteSignInFailed({ provider: "web", platform: "browser", reason: reasonCode(url.searchParams.get("error")) });
  sendHtml(res, renderShell({
    title: "Sign in · Rudder",
    brand: "Rudder",
    body: `<section class="hero"><h1>Couldn't sign you in.</h1><p class="lede">${escapeHtml(message)}</p><p><a class="button" href="/app/login">Try again</a> &nbsp; <a href="/app">Back to Rudder</a></p></section>`,
    footer: "",
  }), 200);
}

async function handleAppNativeDone(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const failed = new URL(req.url ?? "/", "http://x").searchParams.get("error");
  const session = failed ? null : await getBetterAuthSession(req);
  if (!session?.user?.id) {
    console.log(`sign-in refused (app): ${String(failed || "no session").slice(0, 80)}`);
    // Only the iOS app signs in this way.
    noteSignInFailed({ provider: "web", platform: "ios", reason: failed ? reasonCode(failed) : "no_session" });
    // The iOS and Mac shells show this text on their sign-in screen.
    res.statusCode = 302;
    res.setHeader("Location", `rudder://auth?error=${encodeURIComponent(failed || "signin")}&message=${encodeURIComponent(signinErrorText(failed))}`);
    res.end();
    return;
  }
  const verifiedEmail =
    typeof session.user.email === "string" &&
    (session.user as { emailVerified?: unknown }).emailVerified === true
      ? session.user.email
      : undefined;
  const issued = issueRudderToken(String(session.user.id), verifiedEmail);
  // Only the iOS app signs in this way (the Mac uses the device login).
  captureProductEvent(String(session.user.id), "signed_in", { platform: "ios", via: "browser", new_account: !findHomeRow(String(session.user.id)) });
  res.statusCode = 302;
  res.setHeader("Location", `rudder://auth?token=${encodeURIComponent(issued.token)}`);
  res.end();
}

// The iPhone app's Sign in with Apple: the identity token iOS gave the app is
// signed in through Better Auth (the same user and provider link rows a
// browser sign-in makes, joined to an existing account by verified email) and
// answered with a Rudder bearer token, like /app/native-done.
async function handleAppleSignIn(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (req.method !== "POST") {
    sendJson(res, 405, { error: "method not allowed" });
    return;
  }
  if (!appleBundleId) {
    sendJson(res, 404, { error: "Apple sign-in is not configured." });
    return;
  }
  const body = await readJsonBody(req);
  const identityToken = stringField(body, "identityToken");
  const nonce = stringField(body, "nonce");
  if (!identityToken || !nonce) {
    throw badRequest("identityToken and nonce are required");
  }
  // Apple gives the name only the first time someone signs in to the app.
  const firstName = stringField(body, "givenName");
  const lastName = stringField(body, "familyName");
  refreshAuthHandler();
  const response = await auth.handler(new Request(`${authBaseURL}/sign-in/social`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: baseURL },
    body: JSON.stringify({
      provider: "apple",
      idToken: { token: identityToken, nonce, ...(firstName || lastName ? { user: { name: { firstName, lastName } } } : {}) },
    }),
  }));
  const parsed = parseJson(await response.text());
  const answer = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  const user = response.ok && answer.user && typeof answer.user === "object" && !Array.isArray(answer.user) ? answer.user : null;
  if (!user || typeof user.id !== "string") {
    const notLinked = answer.code === "OAUTH_LINK_ERROR";
    console.log(`sign-in refused (apple): ${String(answer.code ?? response.status).slice(0, 80)}`);
    noteSignInFailed({ provider: "apple", platform: "ios", reason: reasonCode(typeof answer.code === "string" ? answer.code : "signin") });
    sendJson(res, notLinked ? 409 : 401, {
      error: notLinked ? SIGNIN_ERRORS.account_not_linked : "Apple could not confirm this sign-in. Try again.",
    });
    return;
  }
  const email = typeof user.email === "string" && user.emailVerified === true ? user.email : undefined;
  const issued = issueRudderToken(user.id, email);
  captureProductEvent(user.id, "signed_in", { platform: "ios", via: "apple", new_account: !findHomeRow(user.id) });
  schedulePersistDatabase();
  sendJson(res, 200, { token: issued.token, email: email ?? null });
}

// Signing out of the phone or Mac app revokes its bearer token, so the next
// account signed in on that device starts clean and the old token cannot be
// reused. Idempotent: an unknown or missing token is already signed out.
function handleAppSignOut(req: IncomingMessage, res: ServerResponse): void {
  if (req.method !== "POST") {
    sendJson(res, 405, { error: "method not allowed" });
    return;
  }
  const authHeader = req.headers.authorization || "";
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice("Bearer ".length).trim() : "";
  if (token.startsWith("rdr_")) {
    const hash = tokenHash(token);
    database.transaction(() => {
      deleteToken.run(hash);
      applePush.removeSession(hash);
    })();
    schedulePersistDatabase();
  }
  sendJson(res, 200, { ok: true });
}

// ---------------------------------------------------------------------------
// Pairing: the laptop (already signed in) vouches for the phone. `rudder cloud
// app` asks for a short code; the phone trades it for a bearer token on the same
// account. No OAuth provider involved, so it works whatever Google or GitHub
// think of the phone's browser.
// ---------------------------------------------------------------------------

const PAIR_TTL_MS = 10 * 60 * 1000;
const PAIR_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // no 0/O, 1/I/L
const pairings = new Map<string, { accountId: string; email?: string; expiresAt: number }>();
const pairFailures = new Map<string, { count: number; resetAt: number }>();

function newPairCode(): string {
  const bytes = randomBytes(8);
  let code = "";
  for (const byte of bytes) {
    code += PAIR_ALPHABET[byte % PAIR_ALPHABET.length];
  }
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

function normalizePairCode(value: string): string {
  const raw = value.toUpperCase().replace(/[^A-Z0-9]/g, "");
  return raw.length === 8 ? `${raw.slice(0, 4)}-${raw.slice(4)}` : "";
}

function clientAddress(req: IncomingMessage): string {
  const forwarded = req.headers["fly-client-ip"] ?? req.headers["x-forwarded-for"];
  const value = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  return (value ?? req.socket.remoteAddress ?? "unknown").split(",")[0].trim();
}

async function handleAppPairing(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  if (req.method !== "POST") {
    sendJson(res, 405, { error: "method not allowed" });
    return;
  }
  const now = Date.now();
  for (const [code, pairing] of pairings) {
    if (pairing.expiresAt < now) {
      pairings.delete(code);
    }
  }
  if (url.pathname === "/api/app/pair/start") {
    // Only a signed-in device can vouch for another one.
    const account = await requireAccount(req);
    let code = newPairCode();
    while (pairings.has(code)) {
      code = newPairCode();
    }
    pairings.set(code, { accountId: account.accountId, email: account.email, expiresAt: now + PAIR_TTL_MS });
    sendJson(res, 200, {
      code,
      expiresAt: new Date(now + PAIR_TTL_MS).toISOString(),
      link: `rudder://pair?code=${code}`,
      url: `${baseURL}/app/pair?code=${code}`,
    });
    return;
  }
  // finish: unauthenticated by design, so it is single-use, short-lived and
  // rate limited per address (8 characters of a 31-letter alphabet ~ 2^39).
  const address = clientAddress(req);
  const failures = pairFailures.get(address);
  if (failures && failures.resetAt > now && failures.count >= 10) {
    sendJson(res, 429, { error: "too many attempts; wait a minute" });
    return;
  }
  const body = await readJsonBody(req);
  const code = normalizePairCode(stringField(body, "code") ?? "");
  // App Review's demo login: a standing code (a Fly secret, never in git) that
  // signs into one dedicated review account, so Apple's reviewers can use the
  // app without a Google or GitHub account of ours.
  const reviewCode = normalizePairCode(process.env.RUDDER_REVIEW_PAIR_CODE ?? "");
  if (code && reviewCode && timingSafeEqualString(code, reviewCode)) {
    const issued = issueRudderToken(REVIEW_ACCOUNT_ID, REVIEW_ACCOUNT_EMAIL);
    schedulePersistDatabase();
    sendJson(res, 200, { token: issued.token, email: REVIEW_ACCOUNT_EMAIL });
    return;
  }
  const pairing = code ? pairings.get(code) : undefined;
  if (!pairing || pairing.expiresAt < now) {
    const next = failures && failures.resetAt > now ? failures : { count: 0, resetAt: now + 60_000 };
    next.count += 1;
    pairFailures.set(address, next);
    noteSignInFailed({ provider: "pair", platform: requestPlatform(req), reason: "bad_code" });
    sendJson(res, 400, { error: "that code is wrong or expired; run `rudder cloud app` for a new one" });
    return;
  }
  pairings.delete(code);
  const issued = issueRudderToken(pairing.accountId, pairing.email);
  captureProductEvent(pairing.accountId, "signed_in", { platform: requestPlatform(req), via: "pair", new_account: !findHomeRow(pairing.accountId) });
  schedulePersistDatabase();
  sendJson(res, 200, { token: issued.token, email: pairing.email ?? null });
}

// ---------------------------------------------------------------------------
// Signing a computer in from the phone: the reverse of pairing. `rudder login`
// gets a short code (and a QR of /app/approve?code=...) with its device login;
// a phone that is already signed in looks the code up, sees which computer is
// asking, and approves it. The CLI's poll then picks up a token on the PHONE's
// account. The code is only usable by a signed-in user, single use, five
// minutes long, and guesses are rate limited per account and per address.
// ---------------------------------------------------------------------------

const REVIEW_ACCOUNT_ID = "review:app-store";
const REVIEW_ACCOUNT_EMAIL = "app-review@rudder.exla.ai";

const CLI_LOGIN_TTL_MS = Number(process.env.RUDDER_CLI_LOGIN_TTL_MS) || 5 * 60 * 1000;
const cliUserCodes = new Map<string, string>(); // user code -> device code
const computerCodeFailures = new Map<string, { count: number; resetAt: number }>();

function newCliUserCode(): string {
  const bytes = randomBytes(6);
  let code = "";
  for (const byte of bytes) {
    code += PAIR_ALPHABET[byte % PAIR_ALPHABET.length];
  }
  return `${code.slice(0, 3)}-${code.slice(3)}`;
}

function normalizeCliUserCode(value: string): string {
  const raw = value.toUpperCase().replace(/[^A-Z0-9]/g, "");
  return raw.length === 6 ? `${raw.slice(0, 3)}-${raw.slice(3)}` : "";
}

// A hostname, shown back to the user: printable, short.
function cleanDeviceName(value: string | undefined): string | undefined {
  const cleaned = (value ?? "").replace(/[^\p{L}\p{N} ._'()-]/gu, "").trim().slice(0, 64);
  return cleaned || undefined;
}

function forgetDeviceLogin(login: DeviceLogin): void {
  deviceLogins.delete(login.deviceCode);
  if (login.userCode && cliUserCodes.get(login.userCode) === login.deviceCode) {
    cliUserCodes.delete(login.userCode);
  }
}

function pruneDeviceLogins(): void {
  const now = Date.now();
  for (const login of deviceLogins.values()) {
    if (login.expiresAt < now) {
      forgetDeviceLogin(login);
      githubBrowserLogins.delete(login.deviceCode);
    }
  }
}

// The account a new token is issued for, with the email only when it is
// verified (handleCliApprove's rule); a bearer's email was checked when that
// token was made.
async function accountForNewToken(req: IncomingMessage): Promise<{ accountId: string; email?: string }> {
  if ((req.headers.authorization || "").startsWith("Bearer ")) {
    return requireBearer(req);
  }
  const session = await getBetterAuthSession(req);
  if (!session?.user?.id) {
    throw unauthorized();
  }
  const verified = typeof session.user.email === "string" &&
    (session.user as { emailVerified?: unknown }).emailVerified === true;
  return { accountId: String(session.user.id), email: verified ? String(session.user.email) : undefined };
}

async function handleComputerApproval(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  account: { accountId: string },
): Promise<void> {
  const now = Date.now();
  pruneDeviceLogins();
  for (const [key, entry] of computerCodeFailures) {
    if (entry.resetAt < now) {
      computerCodeFailures.delete(key);
    }
  }
  const keys = [`account:${account.accountId}`, `address:${clientAddress(req)}`];
  if (keys.some((key) => (computerCodeFailures.get(key)?.count ?? 0) >= 10)) {
    sendJson(res, 429, { error: "too many wrong codes; wait a minute" });
    return;
  }
  const body = await readJsonBody(req);
  const code = normalizeCliUserCode(stringField(body, "code") ?? "");
  const deviceCode = code ? cliUserCodes.get(code) : undefined;
  const login = deviceCode ? deviceLogins.get(deviceCode) : undefined;
  if (!login || login.expiresAt < now || login.token || login.denied) {
    for (const key of keys) {
      const entry = computerCodeFailures.get(key) ?? { count: 0, resetAt: now + 60_000 };
      entry.count += 1;
      computerCodeFailures.set(key, entry);
    }
    sendJson(res, 400, { error: "that code is wrong or expired; run `rudder login` again for a new one" });
    return;
  }
  if (url.pathname === "/api/app/computer/lookup") {
    sendJson(res, 200, { code, deviceName: login.deviceName ?? null, expiresAt: new Date(login.expiresAt).toISOString() });
    return;
  }
  const approve = !!body && typeof body === "object" && !Array.isArray(body) && body.approve === true;
  // Single use either way: the code stops working the moment it is answered.
  cliUserCodes.delete(code);
  if (!approve) {
    login.denied = true;
    sendJson(res, 200, { ok: true, approved: false });
    return;
  }
  const issuer = await accountForNewToken(req);
  const issued = issueRudderToken(issuer.accountId, issuer.email);
  login.token = issued.token;
  login.accountId = issued.accountId;
  login.email = issued.email;
  login.approvedOnPhone = true;
  schedulePersistDatabase();
  sendJson(res, 200, { ok: true, approved: true, deviceName: login.deviceName ?? null });
}

// ---------------------------------------------------------------------------
// Connecting GitHub from the phone: GitHub's OAuth device flow, run by the
// control plane, with the token stored as GH_TOKEN in the account's vault.
// That is where the home machine already reads GitHub from (home.mjs
// configureGitCredentials), so a phone-only account can list, clone and push
// repos. Uses the same OAuth client as the CLI's device fallback
// (RUDDER_GITHUB_DEVICE_CLIENT_ID); device flow must be enabled on it.
// ---------------------------------------------------------------------------

const githubWebBase = (process.env.RUDDER_GITHUB_WEB_URL || "https://github.com").replace(/\/$/, "");
const githubApiBase = (process.env.RUDDER_GITHUB_API_URL || "https://api.github.com").replace(/\/$/, "");
// What agents on the home machine do with it: clone and push private repos
// (repo), see org repos (read:org), and push workflow files (workflow).
const PHONE_GITHUB_SCOPE = "repo read:org workflow";

type PhoneGithubLogin = {
  githubDeviceCode: string;
  userCode: string;
  verificationUri: string;
  expiresAt: number;
  intervalMs: number;
  nextPollAt: number;
};
const phoneGithubLogins = new Map<string, PhoneGithubLogin>(); // account id -> flow

function vaultGithubStatus(accountId: string): JsonRecord | null {
  if (!secretsKeyBase64) {
    return null;
  }
  try {
    const secret = secretsVault().list(accountId).secrets
      .find((item) => item.kind === "env" && (item.name === "GH_TOKEN" || item.name === "GITHUB_TOKEN"));
    return { connected: !!secret, source: secret?.source ?? null, updatedAt: secret?.updatedAt ?? null };
  } catch {
    return null;
  }
}

function phoneGithubView(flow: PhoneGithubLogin): JsonRecord {
  return {
    status: "waiting",
    userCode: flow.userCode,
    verificationUri: flow.verificationUri,
    expiresAt: new Date(flow.expiresAt).toISOString(),
    interval: Math.round(flow.intervalMs / 1000),
  };
}

async function handlePhoneGithub(_req: IncomingMessage, res: ServerResponse, url: URL, accountId: string): Promise<void> {
  const action = url.pathname.slice("/api/app/github/".length);
  if (action === "cancel") {
    phoneGithubLogins.delete(accountId);
    sendJson(res, 200, { ok: true });
    return;
  }
  if (!secretsKeyBase64) {
    // Without the vault there is nowhere the machine reads a token from.
    sendJson(res, 503, { error: "this control plane has no secrets vault (RUDDER_SECRETS_KEY), so it can't keep a GitHub login" });
    return;
  }
  const now = Date.now();
  if (action === "start") {
    const existing = phoneGithubLogins.get(accountId);
    if (existing && existing.expiresAt - now > 60_000) {
      sendJson(res, 200, phoneGithubView(existing));
      return;
    }
    const start = await githubOAuthRequest<{
      device_code?: string;
      user_code?: string;
      verification_uri?: string;
      expires_in?: number;
      interval?: number;
      error?: string;
      error_description?: string;
    }>(`${githubWebBase}/login/device/code`, { client_id: githubDeviceClientId, scope: PHONE_GITHUB_SCOPE });
    if (!start.device_code || !start.user_code || !start.verification_uri) {
      // device_flow_disabled lands here when the OAuth app does not allow it.
      throw Object.assign(new Error(`GitHub refused to start: ${start.error_description || start.error || "no device code"}`), { status: 502 });
    }
    const flow: PhoneGithubLogin = {
      githubDeviceCode: start.device_code,
      userCode: start.user_code,
      verificationUri: start.verification_uri,
      expiresAt: now + (start.expires_in ?? 900) * 1000,
      intervalMs: Math.max(1000, (start.interval ?? 5) * 1000),
      nextPollAt: now + Math.max(1000, (start.interval ?? 5) * 1000),
    };
    phoneGithubLogins.set(accountId, flow);
    sendJson(res, 200, phoneGithubView(flow));
    return;
  }
  if (action !== "poll") {
    sendJson(res, 404, { error: "not found" });
    return;
  }
  const flow = phoneGithubLogins.get(accountId);
  if (!flow || flow.expiresAt < now) {
    phoneGithubLogins.delete(accountId);
    sendJson(res, 200, { status: "failed", error: "The code expired. Start again." });
    return;
  }
  // The phone polls every couple of seconds; GitHub is asked no faster than
  // the interval it set.
  if (now < flow.nextPollAt) {
    sendJson(res, 200, phoneGithubView(flow));
    return;
  }
  flow.nextPollAt = now + flow.intervalMs;
  const poll = await githubOAuthRequest<{ access_token?: string; error?: string; error_description?: string; interval?: number }>(
    `${githubWebBase}/login/oauth/access_token`,
    { client_id: githubDeviceClientId, device_code: flow.githubDeviceCode, grant_type: "urn:ietf:params:oauth:grant-type:device_code" },
  );
  if (!poll.access_token) {
    if (poll.error === "slow_down") {
      flow.intervalMs = Math.max(flow.intervalMs + 5000, (poll.interval ?? 5) * 1000);
      flow.nextPollAt = now + flow.intervalMs;
    } else if (poll.error && poll.error !== "authorization_pending") {
      phoneGithubLogins.delete(accountId);
      const message = poll.error === "access_denied"
        ? "You cancelled on GitHub."
        : poll.error === "expired_token" ? "The code expired. Start again." : poll.error_description || poll.error;
      sendJson(res, 200, { status: "failed", error: message });
      return;
    }
    sendJson(res, 200, phoneGithubView(flow));
    return;
  }
  const user = await fetch(`${githubApiBase}/user`, {
    headers: { Authorization: `Bearer ${poll.access_token}`, Accept: "application/vnd.github+json", "User-Agent": "rudder-cloud" },
  });
  const profile: Json = user.ok ? parseJson(await user.text()) : null;
  const login = profile && typeof profile === "object" && !Array.isArray(profile) && typeof profile.login === "string" ? profile.login : null;
  if (!login) {
    phoneGithubLogins.delete(accountId);
    sendJson(res, 200, { status: "failed", error: `GitHub did not accept the new token (HTTP ${user.status})` });
    return;
  }
  secretsVault().put(accountId, { name: "GH_TOKEN", kind: "env", value: Buffer.from(poll.access_token, "utf8"), source: "phone" });
  phoneGithubLogins.delete(accountId);
  await persistDatabaseToS3();
  // A running home re-reads the vault when its repo list is re-sent, which
  // also re-runs its credential check, so the app shows the login at once.
  const home = findHomeRow(accountId);
  if (home) {
    pushHomeRepos(home.id);
  }
  sendJson(res, 200, { status: "done", account: login });
}

// The home machine, running and with its supervisor connected (woken and
// waited for when it was asleep), for requests only it can answer.
// Polled reads wake the home without waiting for it. A wake that failed is
// not retried on every poll: the next try waits out a cooldown.
const homeWakeFailedAt = new Map<string, number>();
function wakeHomeInBackground(accountId: string): void {
  const failedAt = homeWakeFailedAt.get(accountId) ?? 0;
  if (Date.now() - failedAt < 60_000) {
    return;
  }
  void ensureHomeRunning(accountId)
    .then((next) => {
      homeWakeFailedAt.delete(accountId);
      pushHomeRepos(next.id);
    })
    .catch(() => {
      homeWakeFailedAt.set(accountId, Date.now());
    });
}

/** An agent account (src/accounts.ts): "main", or an added account's id. */
const AGENT_ACCOUNT_ID = /^[a-z0-9]{1,32}$/;
/** The efforts the app can pick: Auto, then src/effort.ts EFFORT_LEVELS. The dashboard refuses one the model does not list. */
const APP_EFFORTS = ["auto", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"];

function loginProvider(body: Json): "claude" | "codex" | "opencode" | "antigravity" {
  const provider = stringField(body, "provider");
  if (provider !== "claude" && provider !== "codex" && provider !== "opencode" && provider !== "antigravity") {
    throw badRequest("provider must be claude, codex, opencode or antigravity");
  }
  return provider;
}

// ---------------------------------------------------------------------------
// Voice: OpenAI realtime sessions for the phone and CarPlay (cloud/src/voice.ts).
// ---------------------------------------------------------------------------

const OPENAI_BASE_URL = (process.env.RUDDER_OPENAI_BASE_URL || "https://api.openai.com").replace(/\/+$/, "");
const VOICE_MODEL = process.env.RUDDER_VOICE_MODEL || "gpt-realtime-2.1";
const VOICE_NAME = process.env.RUDDER_VOICE || "marin";
// Captions on the phone come from input transcription; "" turns it off.
const VOICE_TRANSCRIBE_MODEL = process.env.RUDDER_VOICE_TRANSCRIBE_MODEL ?? "gpt-4o-mini-transcribe";
// "" lets the transcriber guess, which captioned road noise as Korean.
const VOICE_LANGUAGE = process.env.RUDDER_VOICE_LANGUAGE ?? "en";

const VOICE_MINTS_PER_HOUR = Number(process.env.RUDDER_VOICE_MINTS_PER_HOUR) || 40;
const voiceMints = new Map<string, number[]>();

function openAiApiKey(): string {
  return (process.env.RUDDER_OPENAI_API_KEY || process.env.OPENAI_API_KEY || "").trim();
}

function voiceProjects(accountId: string): VoiceProject[] {
  const home = findHomeRow(accountId);
  return home ? (homeProjects(home) as unknown as VoiceProject[]) : [];
}

// Per account, so a follow-up to a task started a moment ago reaches the new
// agent whether it came over a call or the app's voice screen.
const voiceMemories = new Map<string, VoiceMemory>();

// Each session is billed to us; a phone opens a handful an hour. False when
// the account has used its sessions for this hour.
function takeVoiceMint(accountId: string): boolean {
  const recent = (voiceMints.get(accountId) ?? []).filter((at) => Date.now() - at < 3_600_000);
  if (recent.length >= VOICE_MINTS_PER_HOUR) {
    return false;
  }
  recent.push(Date.now());
  voiceMints.set(accountId, recent);
  return true;
}

// A realtime client secret with the session already configured, good for
// opening one socket within two minutes.
function mintVoiceSecret(apiKey: string, accountId: string, session: Record<string, unknown>): Promise<Response> {
  return fetch(`${OPENAI_BASE_URL}/v1/realtime/client_secrets`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
      "openai-safety-identifier": createHash("sha256").update(accountId).digest("hex").slice(0, 32),
    },
    body: JSON.stringify({
      // Only needed to open the socket; a connected session keeps going.
      expires_after: { anchor: "created_at", seconds: 120 },
      session,
    }),
    signal: AbortSignal.timeout(20_000),
  });
}

const watchVoice = new WatchVoice({
  baseUrl: OPENAI_BASE_URL,
  model: VOICE_MODEL,
  log: (line) => console.log(line),
});
// About 80 seconds of 24 kHz speech.
const WATCH_TURN_MAX_BYTES = 4 * 1024 * 1024;

async function handleVoiceTurn(req: IncomingMessage, res: ServerResponse, url: URL, account: { accountId: string }, home: Workspace | null, platform: string): Promise<void> {
  const apiKey = openAiApiKey();
  if (!apiKey) {
    sendJson(res, 503, { error: "voice is not set up on this server (OPENAI_API_KEY is missing)" });
    return;
  }
  if (!home || home.status === "deleting") {
    sendJson(res, 404, { error: "you need a cloud machine first: add a project in the app" });
    return;
  }
  const recording = await readBodyBytes(req, WATCH_TURN_MAX_BYTES);
  const pcm = recording.length ? pcmFromWav(recording) : null;
  const focus = (url.searchParams.get("focus") ?? "").trim().slice(0, 300) || undefined;
  touchHome(home.id);
  if (!isOpen(homeControls.get(home.id))) {
    wakeHomeInBackground(account.accountId);
  }
  const turn = await watchVoice.turn({
    accountId: account.accountId,
    conversation: url.searchParams.get("conversation") || null,
    pcm,
    start: async () => {
      if (!takeVoiceMint(account.accountId)) {
        throw httpError(429, "too many voice sessions this hour; try again later");
      }
      captureProductEvent(account.accountId, "voice_session_started", { surface: "watch", platform });
      const projects = voiceProjects(account.accountId);
      const session = voiceSessionConfig({
        model: VOICE_MODEL,
        voice: VOICE_NAME,
        instructions: voiceInstructions(projects, "watch", focus),
        transcribeModel: VOICE_TRANSCRIBE_MODEL,
        language: VOICE_LANGUAGE,
        pushToTalk: true,
      });
      const response = await mintVoiceSecret(apiKey, account.accountId, session);
      const minted = (await response.json().catch(() => null)) as { value?: unknown; error?: { message?: unknown } } | null;
      if (!response.ok || typeof minted?.value !== "string") {
        const reason = typeof minted?.error?.message === "string" ? minted.error.message : `OpenAI answered ${response.status}`;
        throw httpError(502, `could not start a voice session: ${reason}`);
      }
      return {
        secret: minted.value,
        ctx: voiceContext(account.accountId, "watch", platform),
        opening: focus ? voiceGreeting(projects, focus) : null,
      };
    },
  });
  sendJson(res, 200, {
    conversation: turn.conversation,
    heard: turn.heard,
    said: turn.said,
    audio: turn.audio.toString("base64"),
    end: turn.end,
  });
}

// `surface` is where the conversation happens (phone app, CarPlay, a phone
// call or the watch) for the existing Voice metrics.
function voiceContext(accountId: string, surface: "phone" | "carplay" | "call" | "watch", platform: string): VoiceContext {
  let memory = voiceMemories.get(accountId);
  if (!memory) {
    memory = {};
    voiceMemories.set(accountId, memory);
  }
  return {
    memory,
    log: (line) => console.log(`voice: ${line}`),
    projects: () => voiceProjects(accountId),
    teammates: () => {
      try {
        return buildTeamView({ accountId }, null, teamDeps).members as never;
      } catch {
        return [];
      }
    },
    rpc: async (method, params, timeoutMs) => {
      const home = findHomeRow(accountId);
      const live = home && isOpen(homeControls.get(home.id)) ? home : await homeWithControl(accountId);
      return homeRpc(live.id, method, params as JsonRecord, timeoutMs);
    },
    openRepo: (repo) => openRepoOnHome(accountId, { repo }),
    onTool: (tool, ok) => {
      // The briefing is evaluated only in synthetic Self-RSI scenarios.
      if (tool === "get_briefing") return;
      captureProductEvent(accountId, "voice_tool_used", { tool, ok, surface, platform });
      if (ok && tool === "launch_plan") {
        captureProductEvent(accountId, "plan_approved", { via: "voice", surface, platform });
      }
    },
  };
}

async function handleVoiceSession(res: ServerResponse, account: { accountId: string }, home: Workspace | null, body: Json, platform: string): Promise<void> {
  const apiKey = openAiApiKey();
  if (!apiKey) {
    sendJson(res, 503, { error: "voice is not set up on this server (OPENAI_API_KEY is missing)" });
    return;
  }
  if (!home || home.status === "deleting") {
    sendJson(res, 404, { error: "you need a cloud machine first: add a project in the app" });
    return;
  }
  if (!takeVoiceMint(account.accountId)) {
    sendJson(res, 429, { error: "too many voice sessions this hour; try again later" });
    return;
  }
  const surface = stringField(body, "surface") === "carplay" ? "carplay" : "phone";
  captureProductEvent(account.accountId, "voice_session_started", { surface, platform });
  const focus = (stringField(body, "focus") ?? "").trim().slice(0, 300) || undefined;
  touchHome(home.id);
  if (!isOpen(homeControls.get(home.id))) {
    // The first question is usually "what's going on", so be awake for it.
    wakeHomeInBackground(account.accountId);
  }
  const projects = voiceProjects(account.accountId);
  const instructions = voiceInstructions(projects, surface, focus);
  const mint = (minimal: boolean) => mintVoiceSecret(apiKey, account.accountId,
    voiceSessionConfig({ model: VOICE_MODEL, voice: VOICE_NAME, instructions, transcribeModel: VOICE_TRANSCRIBE_MODEL, language: VOICE_LANGUAGE, minimal }));
  let response = await mint(false);
  if (response.status === 400) {
    // An option this model does not take (noise reduction, the transcription
    // model) should cost captions, not the conversation.
    await response.body?.cancel();
    console.warn("voice: session refused (400), retrying without extras");
    response = await mint(true);
  }
  const minted = (await response.json().catch(() => null)) as { value?: unknown; expires_at?: unknown; error?: { message?: unknown } } | null;
  if (!response.ok || typeof minted?.value !== "string") {
    const reason = typeof minted?.error?.message === "string" ? minted.error.message : `OpenAI answered ${response.status}`;
    sendJson(res, 502, { error: `could not start a voice session: ${reason}` });
    return;
  }
  sendJson(res, 200, {
    url: `${OPENAI_BASE_URL.replace(/^http/, "ws")}/v1/realtime?model=${encodeURIComponent(VOICE_MODEL)}`,
    clientSecret: minted.value,
    model: VOICE_MODEL,
    voice: VOICE_NAME,
    expiresAt: typeof minted.expires_at === "number" ? minted.expires_at : null,
    greeting: voiceGreeting(projects, focus),
  });
}

// ---------------------------------------------------------------------------
// Calling Rudder (cloud/src/voice-call.ts): a phone number, through Twilio's
// SIP trunk to OpenAI, whose incoming-call webhook lands here.
// ---------------------------------------------------------------------------

// Who may call: "+14255550100=<account id>,...". A caller id can be spoofed,
// which is why a call that carries a failed STIR/SHAKEN verdict is refused too.
const VOICE_PHONES = parseVoicePhones(process.env.RUDDER_VOICE_PHONES);
const VOICE_CALL_WEBHOOK_SECRET = (process.env.RUDDER_VOICE_CALL_WEBHOOK_SECRET || "").trim();

async function handleVoiceCallWebhook(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const raw = await readRawBody(req, 256 * 1024);
  // Fail closed, like Slack: no secret means no calls, never open calls.
  if (!VOICE_CALL_WEBHOOK_SECRET) {
    sendJson(res, 503, { error: "calls are not set up on this server" });
    return;
  }
  const ok = verifyOpenAiWebhook(VOICE_CALL_WEBHOOK_SECRET, {
    id: req.headers["webhook-id"] as string | undefined,
    timestamp: req.headers["webhook-timestamp"] as string | undefined,
    signature: req.headers["webhook-signature"] as string | undefined,
  }, raw);
  if (!ok) {
    sendJson(res, 401, { error: "bad signature" });
    return;
  }
  let event: unknown;
  try {
    event = JSON.parse(raw);
  } catch {
    sendJson(res, 400, { error: "invalid json" });
    return;
  }
  const call = incomingCall(event);
  // Answer the webhook at once; accepting the call is a separate request.
  sendJson(res, 200, { ok: true });
  if (call) {
    void answerVoiceCall(call).catch(() => {
      const message = "call setup or connection failed";
      noteVoiceCall(call.callId.slice(-8), "failed", message);
      console.warn(`voice call ${call.callId.slice(-8)}: ${message}`);
    });
  }
}

async function answerVoiceCall(call: IncomingCall): Promise<void> {
  const tag = call.callId.slice(-8);
  const apiKey = openAiApiKey();
  const reject = async (why: string, statusCode: number) => {
    noteVoiceCall(tag, "refused", why);
    console.warn(`voice call ${tag}: refused (${why})`);
    await fetch(`${OPENAI_BASE_URL}/v1/realtime/calls/${encodeURIComponent(call.callId)}/reject`, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ status_code: statusCode }),
      signal: AbortSignal.timeout(15_000),
    }).catch(() => {});
  };
  if (!apiKey) {
    noteVoiceCall(tag, "failed", "OPENAI_API_KEY is missing");
    console.warn(`voice call ${tag}: OPENAI_API_KEY is missing`);
    return;
  }
  const number = callerNumber(call.headers);
  const accountId = number ? VOICE_PHONES.get(number) : undefined;
  if (!accountId) {
    await reject("unknown caller", 603);
    return;
  }
  if (!callerIdTrusted(call.headers)) {
    await reject("caller id failed verification", 603);
    return;
  }
  const home = findHomeRow(accountId);
  if (!home || home.status === "deleting") {
    await reject("no cloud machine", 480);
    return;
  }
  if (!takeVoiceMint(accountId)) {
    await reject("too many sessions this hour", 486);
    return;
  }
  touchHome(home.id);
  if (!isOpen(homeControls.get(home.id))) {
    wakeHomeInBackground(accountId);
  }
  const projects = voiceProjects(accountId);
  const instructions = voiceInstructions(projects, "call");
  const session = (minimal: boolean) =>
    voiceSessionConfig({ model: VOICE_MODEL, voice: VOICE_NAME, instructions, transcribeModel: VOICE_TRANSCRIBE_MODEL, language: VOICE_LANGUAGE, minimal, sip: true });
  const agents = projects.reduce((sum, project) => sum + (project.agents?.length ?? 0), 0);
  noteVoiceCall(tag, "answering");
  console.log(`voice call ${tag}: answering (${projects.length} projects, ${agents} agents${isOpen(homeControls.get(home.id)) ? "" : ", home not connected"})`);
  await driveVoiceCall(call.callId, accountId, Date.now(), {
    session: session(false),
    fallbackSession: session(true),
    greeting: voiceGreeting(projects),
  });
}

const VOICE_RESTART_NOTICE_MS = 3_000;
const VOICE_CALL_MAX_MS = 30 * 60_000;
const insertVoiceCall = database.prepare("insert or replace into rudder_voice_calls (call_id, account_id, started_at) values (?, ?, ?)");
const deleteVoiceCall = database.prepare("delete from rudder_voice_calls where call_id = ?");
const listVoiceCalls = database.prepare("select call_id, account_id, started_at from rudder_voice_calls");
const liveVoiceCalls = new Map<string, VoiceCallControl | null>();
let voiceShuttingDown = false;

// One call on this server, new or rejoined after a restart. Its row lives
// while the call does, so the next server knows to rejoin it.
async function driveVoiceCall(
  callId: string,
  accountId: string,
  startedAt: number,
  how: { session?: Record<string, unknown>; fallbackSession?: Record<string, unknown>; greeting: string; resume?: boolean },
): Promise<void> {
  const tag = callId.slice(-8);
  const apiKey = openAiApiKey();
  insertVoiceCall.run(callId, accountId, startedAt);
  schedulePersistDatabase();
  liveVoiceCalls.set(callId, null);
  if (!how.resume) {
    captureProductEvent(accountId, "voice_call_started", {});
  }
  try {
    await runVoiceCall({
      callId,
      apiKey,
      baseUrl: OPENAI_BASE_URL,
      session: how.session ?? {},
      fallbackSession: how.fallbackSession,
      greeting: how.greeting,
      resume: how.resume,
      onControl: (control) => liveVoiceCalls.set(callId, control),
      maxMs: Math.max(60_000, VOICE_CALL_MAX_MS - (Date.now() - startedAt)),
      ctx: voiceContext(accountId, "call", "call"),
      safetyIdentifier: createHash("sha256").update(accountId).digest("hex").slice(0, 32),
      log: (message) => {
        if (message === "ended") {
          noteVoiceCall(tag, "ended");
          captureProductEvent(accountId, "voice_call_ended", { duration_s: Math.round((Date.now() - startedAt) / 1000) });
        }
        console.log(`voice call ${tag}: ${message}`);
      },
      updateMs: Number(process.env.RUDDER_VOICE_CALL_UPDATE_MS) || undefined,
    });
  } finally {
    liveVoiceCalls.delete(callId);
    // Going down mid-call: keep the row so the next server rejoins it.
    if (!voiceShuttingDown) {
      deleteVoiceCall.run(callId);
      schedulePersistDatabase();
    }
  }
}

/** Tells every live call the server is restarting; returns how many there were. */
function shutDownVoiceCalls(): number {
  voiceShuttingDown = true;
  for (const [callId, control] of liveVoiceCalls) {
    console.log(`voice call ${callId.slice(-8)}: server restarting, the next one rejoins`);
    control?.notice("Rudder's server is restarting right now (not from the user). Tell the user in one short sentence that you are reconnecting and will be back in a few seconds. Do not call any tools until you are told you are back.");
  }
  return liveVoiceCalls.size;
}

// The calls the previous server left, read at boot: a call answered here in
// the meantime is this server's own and must not be joined twice.
const voiceCallsAtBoot = listVoiceCalls.all() as Array<{ call_id: string; account_id: string; started_at: number }>;

function resumeVoiceCalls(): void {
  if (!openAiApiKey()) {
    return;
  }
  for (const row of voiceCallsAtBoot) {
    if (liveVoiceCalls.has(row.call_id)) {
      continue;
    }
    if (Date.now() - row.started_at > VOICE_CALL_MAX_MS) {
      deleteVoiceCall.run(row.call_id);
      continue;
    }
    const tag = row.call_id.slice(-8);
    noteVoiceCall(tag, "answering", undefined, row.started_at);
    console.log(`voice call ${tag}: rejoining after a restart`);
    void driveVoiceCall(row.call_id, row.account_id, row.started_at, {
      resume: true,
      greeting: "You were cut off for a few seconds while Rudder's server restarted, and you are reconnected now (not from the user). Tell the user in one short sentence that you are back. Anything you were doing just before may not have finished: check with get_overview or get_agent before saying it did.",
    }).catch(() => {
      console.warn(`voice call ${tag}: could not rejoin`);
    });
  }
}

setTimeout(resumeVoiceCalls, 1_000).unref?.();

// Rudder's side of each call, for joining with Twilio's (cloud/src/twilio-watch.ts).
// In memory: a restart forgets them, and the Fly log keeps the long history.
const voiceCallRecords: RudderCallRecord[] = [];

function noteVoiceCall(tag: string, outcome: RudderCallRecord["outcome"], detail?: string, at = Date.now()): void {
  const record = voiceCallRecords.find((entry) => entry.tag === tag);
  if (record) {
    // "ended" never hides why a call was refused or failed.
    if (record.outcome === "answering" || outcome !== "ended") {
      record.outcome = outcome;
      record.detail = detail;
    }
    return;
  }
  voiceCallRecords.push({ tag, at, outcome, detail });
  if (voiceCallRecords.length > 200) {
    voiceCallRecords.shift();
  }
}

const twilioWatch = (() => {
  const accountSid = (process.env.TWILIO_ACCOUNT_SID || "").trim();
  const apiKey = (process.env.TWILIO_API_KEY || "").trim();
  const password = (apiKey ? process.env.TWILIO_API_SECRET : process.env.TWILIO_AUTH_TOKEN || "")?.trim() || "";
  if (!accountSid || !password) {
    return null;
  }
  return new TwilioWatch({
    accountSid,
    username: apiKey || accountSid,
    password,
    rudderCalls: () => voiceCallRecords,
    log: (line) => console.log(line),
    warn: (line) => console.warn(line),
  });
})();

const twilioWatchMs = Number(process.env.RUDDER_TWILIO_WATCH_MS || 30 * 1000);
if (twilioWatch && twilioWatchMs >= 5000) {
  void twilioWatch.poll();
  setInterval(() => void twilioWatch.poll().catch(() => undefined), twilioWatchMs).unref?.();
}

function voiceCallsReport(): Json {
  return {
    twilio: twilioWatch ? twilioWatch.snapshot() : { off: "TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN are not set" },
    rudder: [...voiceCallRecords].reverse().map((record) => ({ ...record, at: new Date(record.at).toISOString() })),
  };
}

async function homeWithControl(accountId: string): Promise<Workspace> {
  const deadline = Date.now() + 90_000;
  // An external host's supervisor redials by itself after a dropped link (a
  // network blip, a Cloud restart): a write waits for it like one to a booting
  // Fly machine, and says the host is offline only once the wait runs out.
  const known = findHomeRow(accountId);
  if (known?.hostKind === "external") {
    while (!isOpen(homeControls.get(known.id))) {
      if (Date.now() > deadline) {
        throw httpError(503, HOME_HOST_OFFLINE);
      }
      await sleep(1000);
    }
  }
  const home = await ensureHomeRunning(accountId);
  while (!isOpen(homeControls.get(home.id))) {
    if (Date.now() > deadline) {
      throw Object.assign(new Error("the cloud machine is still starting; try again in a moment"), { status: 503 });
    }
    await sleep(1000);
  }
  return home;
}
