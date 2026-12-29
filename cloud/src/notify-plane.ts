// Cross-device Notification & Monitor System Plane for Rudder Cloud.
//
// Stores per-account notifications in SQLite so `/api/app/state` delivers live
// cross-device alerts to Mac app, iPhone app and open browsers without extra
// polling, exposes zero-setup personal webhooks (`/api/public/notify/<token>`),
// and proxies monitor management RPCs to the user's Rudder home machine.

import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type Database from "better-sqlite3";

export type NotificationLevel = "info" | "success" | "warning" | "urgent";

export type NotificationItem = {
  id: string;
  title: string;
  subtitle: string | null;
  body: string | null;
  level: NotificationLevel;
  url: string | null;
  source: string;
  dedupeKey: string | null;
  createdAt: number;
  readAt: number | null;
};

export type NotificationsSummary = {
  unreadCount: number;
  items: NotificationItem[];
};

export type NotifyPlaneDeps = {
  database: Database.Database;
  baseURL: string;
  sendJson?: (res: ServerResponse, status: number, body: unknown) => void;
  readJsonBody?: (req: IncomingMessage) => Promise<unknown>;
  homeRpc: (accountId: string, method: string, params: Record<string, unknown>) => Promise<unknown>;
  ensureHomeAndRpc?: (accountId: string, method: string, params: Record<string, unknown>) => Promise<unknown>;
  onIngest?: (accountId: string, item: NotificationItem) => void;
  now?: () => number;
};

export class NotifyPlaneError extends Error {
  readonly status: number;
  readonly waking?: boolean;
  readonly needsUpdate?: boolean;
  constructor(status: number, message: string, opts?: { waking?: boolean; needsUpdate?: boolean }) {
    super(message);
    this.name = "NotifyPlaneError";
    this.status = status;
    this.waking = opts?.waking;
    this.needsUpdate = opts?.needsUpdate;
  }
}

type NotificationRow = {
  id: string;
  account_id: string;
  title: string;
  subtitle: string | null;
  body: string | null;
  level: string;
  url: string | null;
  source: string;
  dedupe_key: string | null;
  created_at: number;
  read_at: number | null;
};

type RateBucket = { windowStart: number; count: number };

const PUBLIC_WEBHOOK_PREFIX = "/api/public/notify/";
const MAX_PER_ACCOUNT = 200;
const STATE_ITEMS_LIMIT = 25;
const INBOX_ITEMS_LIMIT = 100;
const DEDUPE_WINDOW_MS = 60_000;
const WEBHOOK_RATE_LIMIT_PER_MIN = 30;
const WEBHOOK_TOKEN_RE = /^[A-Za-z0-9_-]{32,64}$/;
const MONITOR_ACTIONS = new Set(["list", "create", "toggle", "runNow", "delete", "emit", "keep", "seen", "stillNeeded"]);

function defaultSendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) return;
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(JSON.stringify(body));
}

async function readRawBodyBounded(req: IncomingMessage, maxBytes = 16_384): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    total += buf.length;
    if (total > maxBytes) {
      throw new NotifyPlaneError(413, "Payload too large");
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function normalizeLevel(value: unknown): NotificationLevel {
  if (value === "info" || value === "success" || value === "warning" || value === "urgent") {
    return value;
  }
  return "info";
}

function cleanSingleLine(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const cleaned = value.replace(/\s+/g, " ").trim();
  if (!cleaned) return null;
  return cleaned.slice(0, max);
}

function cleanBodyText(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const cleaned = value.replace(/\r\n/g, "\n").trim();
  if (!cleaned) return null;
  return cleaned.slice(0, max);
}

function cleanUrl(value: unknown): string | null {
  const url = cleanSingleLine(value, 1024);
  if (!url) return null;
  if (url.startsWith("/app") || url.startsWith("https://") || url.startsWith("http://")) {
    return url;
  }
  return null;
}

function cleanSource(value: unknown, fallback: string): string {
  const src = cleanSingleLine(value, 32)?.toLowerCase();
  if (!src || !/^[a-z0-9_-]+$/.test(src)) return fallback;
  return src;
}

function newNotificationId(): string {
  return `ntf_${randomBytes(8).toString("hex")}`;
}

function newWebhookToken(): string {
  return randomBytes(32).toString("base64url");
}

function rowToItem(row: NotificationRow): NotificationItem {
  return {
    id: row.id,
    title: row.title,
    subtitle: row.subtitle,
    body: row.body,
    level: normalizeLevel(row.level),
    url: row.url,
    source: row.source,
    dedupeKey: row.dedupe_key,
    createdAt: row.created_at,
    readAt: row.read_at,
  };
}

export class NotifyPlane {
  readonly #db: Database.Database;
  readonly #deps: NotifyPlaneDeps;
  readonly #now: () => number;
  readonly #webhookBuckets = new Map<string, RateBucket>();

  readonly #qInsert: Database.Statement;
  readonly #qFindDedupe: Database.Statement;
  readonly #qUpdateDedupe: Database.Statement;
  readonly #qGetById: Database.Statement;
  readonly #qUnreadCount: Database.Statement;
  readonly #qListRecent: Database.Statement;
  readonly #qPrune: Database.Statement;
  readonly #qMarkOneRead: Database.Statement;
  readonly #qMarkAllRead: Database.Statement;
  readonly #qClearRead: Database.Statement;
  readonly #qClearAll: Database.Statement;
  readonly #qGetWebhookByAccount: Database.Statement;
  readonly #qGetAccountByToken: Database.Statement;
  readonly #qUpsertWebhook: Database.Statement;
  readonly #qDeleteAccountNotifications: Database.Statement;
  readonly #qDeleteAccountWebhook: Database.Statement;

  constructor(deps: NotifyPlaneDeps) {
    this.#deps = deps;
    this.#db = deps.database;
    this.#now = deps.now ?? (() => Date.now());

    this.#db.exec(`
      create table if not exists rudder_notifications (
        id text primary key,
        account_id text not null,
        title text not null,
        subtitle text,
        body text,
        level text not null,
        url text,
        source text not null,
        dedupe_key text,
        created_at integer not null,
        read_at integer
      );
      create index if not exists rudder_notifications_account_created
        on rudder_notifications (account_id, created_at desc);

      create table if not exists rudder_notify_webhooks (
        account_id text primary key,
        token text not null unique,
        created_at integer not null
      );
    `);

    this.#qInsert = this.#db.prepare(`
      insert or replace into rudder_notifications
        (id, account_id, title, subtitle, body, level, url, source, dedupe_key, created_at, read_at)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, null)
    `);
    this.#qFindDedupe = this.#db.prepare(`
      select * from rudder_notifications
      where account_id = ? and dedupe_key = ? and read_at is null and created_at >= ?
      order by created_at desc
      limit 1
    `);
    this.#qUpdateDedupe = this.#db.prepare(`
      update rudder_notifications
      set title = ?, subtitle = ?, body = ?, level = ?, url = ?, source = ?, created_at = ?
      where id = ? and account_id = ?
    `);
    this.#qGetById = this.#db.prepare(`
      select * from rudder_notifications where id = ? and account_id = ?
    `);
    this.#qUnreadCount = this.#db.prepare(`
      select count(*) as n from rudder_notifications where account_id = ? and read_at is null
    `);
    this.#qListRecent = this.#db.prepare(`
      select * from rudder_notifications
      where account_id = ?
      order by created_at desc, rowid desc
      limit ?
    `);
    this.#qPrune = this.#db.prepare(`
      delete from rudder_notifications
      where account_id = ? and id not in (
        select id from rudder_notifications
        where account_id = ?
        order by created_at desc, rowid desc
        limit ?
      )
    `);
    this.#qMarkOneRead = this.#db.prepare(`
      update rudder_notifications
      set read_at = coalesce(read_at, ?)
      where account_id = ? and id = ?
    `);
    this.#qMarkAllRead = this.#db.prepare(`
      update rudder_notifications
      set read_at = ?
      where account_id = ? and read_at is null
    `);
    this.#qClearRead = this.#db.prepare(`
      delete from rudder_notifications where account_id = ? and read_at is not null
    `);
    this.#qClearAll = this.#db.prepare(`
      delete from rudder_notifications where account_id = ?
    `);
    this.#qGetWebhookByAccount = this.#db.prepare(`
      select token from rudder_notify_webhooks where account_id = ?
    `);
    this.#qGetAccountByToken = this.#db.prepare(`
      select account_id from rudder_notify_webhooks where token = ?
    `);
    this.#qUpsertWebhook = this.#db.prepare(`
      insert into rudder_notify_webhooks (account_id, token, created_at)
      values (?, ?, ?)
      on conflict(account_id) do update set token = excluded.token, created_at = excluded.created_at
    `);
    this.#qDeleteAccountNotifications = this.#db.prepare(`
      delete from rudder_notifications where account_id = ?
    `);
    this.#qDeleteAccountWebhook = this.#db.prepare(`
      delete from rudder_notify_webhooks where account_id = ?
    `);
  }

  #sendJson(res: ServerResponse, status: number, body: unknown): void {
    const fn = this.#deps.sendJson ?? defaultSendJson;
    fn(res, status, body);
  }

  async #readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
    if (this.#deps.readJsonBody) {
      const parsed = await this.#deps.readJsonBody(req);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
      return {};
    }
    const raw = await readRawBodyBounded(req);
    if (!raw.trim()) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    throw new NotifyPlaneError(400, "Invalid JSON body");
  }

  #storeNotification(
    accountId: string,
    fields: {
      id?: string | null;
      title: string;
      subtitle: string | null;
      body: string | null;
      level: NotificationLevel;
      url: string | null;
      source: string;
      dedupeKey: string | null;
      createdAt?: number;
    },
  ): NotificationItem {
    const now = fields.createdAt && Number.isFinite(fields.createdAt) ? Math.floor(fields.createdAt) : this.#now();
    const item = this.#db.transaction((): NotificationItem => {
      if (fields.dedupeKey) {
        const existing = this.#qFindDedupe.get(
          accountId,
          fields.dedupeKey,
          now - DEDUPE_WINDOW_MS,
        ) as NotificationRow | undefined;
        if (existing) {
          this.#qUpdateDedupe.run(
            fields.title,
            fields.subtitle,
            fields.body,
            fields.level,
            fields.url ?? existing.url,
            fields.source,
            now,
            existing.id,
            accountId,
          );
          const updated = this.#qGetById.get(existing.id, accountId) as NotificationRow;
          return rowToItem(updated);
        }
      }

      const id = fields.id && /^[A-Za-z0-9_-]{4,80}$/.test(fields.id) ? fields.id : newNotificationId();
      this.#qInsert.run(
        id,
        accountId,
        fields.title,
        fields.subtitle,
        fields.body,
        fields.level,
        fields.url,
        fields.source,
        fields.dedupeKey,
        now,
      );
      this.#qPrune.run(accountId, accountId, MAX_PER_ACCOUNT);
      const inserted = this.#qGetById.get(id, accountId) as NotificationRow;
      return rowToItem(inserted);
    })();

    try {
      this.#deps.onIngest?.(accountId, item);
    } catch {
      // Listener errors never block notification storage.
    }
    return item;
  }

  /** Ingest a notification event emitted from the account's Rudder home machine. */
  ingestFromHome(accountId: string, rawEvent: Record<string, unknown>): NotificationItem | null {
    if (!accountId || !rawEvent || typeof rawEvent !== "object") return null;
    const title = cleanSingleLine(rawEvent.title, 200);
    if (!title) return null;
    const subtitle = cleanSingleLine(rawEvent.subtitle, 200);
    const body = cleanBodyText(rawEvent.body, 2000);
    const level = normalizeLevel(rawEvent.level);
    const url = cleanUrl(rawEvent.url);
    const source = cleanSource(rawEvent.source, "agent");
    const dedupeKey = cleanSingleLine(rawEvent.dedupeKey ?? rawEvent.dedupe_key, 160);
    const ts = typeof rawEvent.ts === "number" && Number.isFinite(rawEvent.ts) ? rawEvent.ts : this.#now();
    const id = typeof rawEvent.id === "string" ? rawEvent.id : null;

    return this.#storeNotification(accountId, {
      id,
      title,
      subtitle,
      body,
      level,
      url,
      source,
      dedupeKey,
      createdAt: ts,
    });
  }

  /** Home snapshots repeat each event until the next heartbeat. Keep its original read state. */
  ingestAgentAlert(accountId: string, event: Record<string, unknown> & { id: string }): void {
    if (this.#qGetById.get(event.id, accountId)) return;
    this.ingestFromHome(accountId, event);
  }

  /** Send a notification directly for an account (user broadcast, test ping, or system alert). */
  sendNotification(
    accountId: string,
    input: {
      title: unknown;
      subtitle?: unknown;
      body?: unknown;
      level?: unknown;
      url?: unknown;
      source?: unknown;
      dedupeKey?: unknown;
    },
  ): NotificationItem {
    const title = cleanSingleLine(input.title, 200);
    if (!title) {
      throw new NotifyPlaneError(400, "Notification title is required");
    }
    return this.#storeNotification(accountId, {
      title,
      subtitle: cleanSingleLine(input.subtitle, 200),
      body: cleanBodyText(input.body, 2000),
      level: normalizeLevel(input.level),
      url: cleanUrl(input.url),
      source: cleanSource(input.source, "user"),
      dedupeKey: cleanSingleLine(input.dedupeKey, 160),
    });
  }

  /** Fast synchronous summary included on `/api/app/state` for zero-extra-poll delivery. */
  summaryForState(accountId: string, limit = STATE_ITEMS_LIMIT): NotificationsSummary {
    const unreadRow = this.#qUnreadCount.get(accountId) as { n: number } | undefined;
    const rows = this.#qListRecent.all(accountId, limit) as NotificationRow[];
    return {
      unreadCount: unreadRow?.n ?? 0,
      items: rows.map(rowToItem),
    };
  }

  /** Get or create the account's 32-byte base64url personal webhook token. */
  getOrCreateWebhookToken(accountId: string): string {
    const existing = this.#qGetWebhookByAccount.get(accountId) as { token: string } | undefined;
    if (existing?.token) return existing.token;
    const token = newWebhookToken();
    this.#qUpsertWebhook.run(accountId, token, this.#now());
    return token;
  }

  rotateWebhookToken(accountId: string): string {
    const token = newWebhookToken();
    this.#qUpsertWebhook.run(accountId, token, this.#now());
    return token;
  }

  webhookUrlForAccount(accountId: string): string {
    const token = this.getOrCreateWebhookToken(accountId);
    return `${this.#deps.baseURL.replace(/\/+$/, "")}${PUBLIC_WEBHOOK_PREFIX}${token}`;
  }

  removeAccount(accountId: string): void {
    this.#db.transaction(() => {
      this.#qDeleteAccountNotifications.run(accountId);
      this.#qDeleteAccountWebhook.run(accountId);
    })();
  }

  #allowWebhookRate(token: string): boolean {
    const now = this.#now();
    if (this.#webhookBuckets.size > 4096) {
      for (const [k, b] of this.#webhookBuckets) {
        if (now - b.windowStart >= 60_000) this.#webhookBuckets.delete(k);
      }
    }
    const existing = this.#webhookBuckets.get(token);
    if (!existing || now - existing.windowStart >= 60_000) {
      this.#webhookBuckets.set(token, { windowStart: now, count: 1 });
      return true;
    }
    if (existing.count >= WEBHOOK_RATE_LIMIT_PER_MIN) {
      return false;
    }
    existing.count += 1;
    return true;
  }

  /**
   * Public webhook endpoint: `POST /api/public/notify/<token>`.
   * Returns `true` when matched so `server.ts` can route before session auth.
   */
  servePublicWebhook(req: IncomingMessage, res: ServerResponse, url: URL): boolean {
    if (!url.pathname.startsWith(PUBLIC_WEBHOOK_PREFIX)) return false;
    const token = url.pathname.slice(PUBLIC_WEBHOOK_PREFIX.length).replace(/\/+$/, "");
    const method = (req.method || "GET").toUpperCase();
    if (method !== "POST") {
      this.#sendJson(res, 405, { error: "Use POST to send a webhook notification" });
      return true;
    }
    if (!WEBHOOK_TOKEN_RE.test(token)) {
      this.#sendJson(res, 404, { error: "Webhook not found" });
      return true;
    }
    const row = this.#qGetAccountByToken.get(token) as { account_id: string } | undefined;
    if (!row) {
      this.#sendJson(res, 404, { error: "Webhook not found" });
      return true;
    }
    if (!this.#allowWebhookRate(token)) {
      this.#sendJson(res, 429, { error: "Rate limit exceeded (max 30 notifications per minute)" });
      return true;
    }

    void this.#consumeWebhookPayload(req, res, url, row.account_id);
    return true;
  }

  async #consumeWebhookPayload(req: IncomingMessage, res: ServerResponse, url: URL, accountId: string): Promise<void> {
    try {
      const raw = await readRawBodyBounded(req, 16_384);
      const contentType = String(req.headers["content-type"] || "").toLowerCase();
      let payload: Record<string, unknown> = {};

      if (raw.trim()) {
        if (contentType.includes("application/json") || raw.trim().startsWith("{")) {
          try {
            const parsed = JSON.parse(raw) as unknown;
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              payload = parsed as Record<string, unknown>;
            } else {
              payload = { body: raw };
            }
          } catch {
            if (contentType.includes("application/json")) {
              this.#sendJson(res, 400, { error: "Invalid JSON payload" });
              return;
            }
            payload = { body: raw };
          }
        } else if (contentType.includes("application/x-www-form-urlencoded")) {
          const form = new URLSearchParams(raw);
          payload = Object.fromEntries(form.entries());
        } else {
          const lines = raw.trim().split(/\r?\n/);
          if (lines.length > 1 && !url.searchParams.get("title")) {
            payload = { title: lines[0], body: lines.slice(1).join("\n").trim() };
          } else {
            payload = { title: url.searchParams.get("title") || raw.trim(), body: url.searchParams.get("title") ? raw.trim() : undefined };
          }
        }
      }

      const title = cleanSingleLine(payload.title ?? url.searchParams.get("title") ?? payload.message ?? payload.text, 200)
        || (cleanSingleLine(payload.body, 120) ? "Webhook notification" : null);
      if (!title) {
        this.#sendJson(res, 400, { error: "Provide title (or plain text body) for the notification" });
        return;
      }

      const item = this.#storeNotification(accountId, {
        title,
        subtitle: cleanSingleLine(payload.subtitle ?? url.searchParams.get("subtitle"), 200),
        body: cleanBodyText(payload.body ?? url.searchParams.get("body"), 2000),
        level: normalizeLevel(payload.level ?? url.searchParams.get("level")),
        url: cleanUrl(payload.url ?? url.searchParams.get("url")),
        source: "webhook",
        dedupeKey: cleanSingleLine(payload.dedupeKey ?? payload.dedupe_key ?? url.searchParams.get("dedupe_key"), 160),
      });
      this.#sendJson(res, 200, { ok: true, id: item.id });
    } catch (error) {
      if (error instanceof NotifyPlaneError) {
        this.#sendJson(res, error.status, { error: error.message });
        return;
      }
      this.#sendJson(res, 500, { error: "Failed to process webhook notification" });
    }
  }

  /**
   * Authenticated app routes under `/api/app/notifications*` and `/api/app/monitors`.
   * Returns `false` for unrelated paths so `server.ts` can continue routing.
   */
  async handleAppApi(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    accountId: string,
  ): Promise<boolean> {
    const pathname = url.pathname.replace(/\/+$/, "");
    const isNotifications = pathname === "/api/app/notifications" || pathname.startsWith("/api/app/notifications/");
    const isMonitors = pathname === "/api/app/monitors";
    if (!isNotifications && !isMonitors) return false;

    const method = (req.method || "GET").toUpperCase();

    try {
      if (pathname === "/api/app/notifications") {
        if (method !== "GET") {
          this.#sendJson(res, 405, { error: "Method not allowed" });
          return true;
        }
        const summary = this.summaryForState(accountId, INBOX_ITEMS_LIMIT);
        this.#sendJson(res, 200, {
          ...summary,
          webhookUrl: this.webhookUrlForAccount(accountId),
        });
        return true;
      }

      if (pathname === "/api/app/notifications/send") {
        if (method !== "POST") {
          this.#sendJson(res, 405, { error: "Method not allowed" });
          return true;
        }
        const body = await this.#readBody(req);
        const source = body.source === "test" ? "test" : "user";
        const item = this.sendNotification(accountId, {
          title: body.title,
          subtitle: body.subtitle,
          body: body.body,
          level: body.level,
          url: body.url,
          source,
          dedupeKey: body.dedupeKey ?? body.dedupe_key,
        });
        this.#sendJson(res, 200, {
          ok: true,
          item,
          ...this.summaryForState(accountId),
        });
        return true;
      }

      if (pathname === "/api/app/notifications/read") {
        if (method !== "POST") {
          this.#sendJson(res, 405, { error: "Method not allowed" });
          return true;
        }
        const body = await this.#readBody(req);
        const now = this.#now();
        if (body.all === true) {
          this.#qMarkAllRead.run(now, accountId);
        } else if (typeof body.id === "string" && body.id.trim()) {
          this.#qMarkOneRead.run(now, accountId, body.id.trim());
        } else if (Array.isArray(body.ids)) {
          const markMany = this.#db.transaction((ids: unknown[]) => {
            for (const id of ids.slice(0, 200)) {
              if (typeof id === "string" && id.trim()) {
                this.#qMarkOneRead.run(now, accountId, id.trim());
              }
            }
          });
          markMany(body.ids);
        } else {
          throw new NotifyPlaneError(400, "Specify id or all: true");
        }
        this.#sendJson(res, 200, {
          ok: true,
          ...this.summaryForState(accountId),
        });
        return true;
      }

      if (pathname === "/api/app/notifications/clear") {
        if (method !== "POST") {
          this.#sendJson(res, 405, { error: "Method not allowed" });
          return true;
        }
        const body = await this.#readBody(req);
        if (body.readOnly === true) {
          this.#qClearRead.run(accountId);
        } else {
          this.#qClearAll.run(accountId);
        }
        this.#sendJson(res, 200, {
          ok: true,
          ...this.summaryForState(accountId),
        });
        return true;
      }

      if (pathname === "/api/app/notifications/webhook/rotate") {
        if (method !== "POST") {
          this.#sendJson(res, 405, { error: "Method not allowed" });
          return true;
        }
        const token = this.rotateWebhookToken(accountId);
        const webhookUrl = `${this.#deps.baseURL.replace(/\/+$/, "")}${PUBLIC_WEBHOOK_PREFIX}${token}`;
        this.#sendJson(res, 200, { ok: true, webhookUrl });
        return true;
      }

      if (isMonitors) {
        if (method === "GET") {
          try {
            const raw = (await this.#deps.homeRpc(accountId, "monitors", { action: "list" })) as {
              monitors?: unknown[];
              routinesSupported?: boolean;
              keepSupported?: boolean;
              history?: unknown[];
            } | null;
            this.#sendJson(res, 200, {
              routinesSupported: raw?.routinesSupported === true,
              keepSupported: raw?.keepSupported === true,
              monitors: Array.isArray(raw?.monitors) ? raw.monitors : [],
              history: Array.isArray(raw?.history) ? raw.history : [],
              homeOffline: false,
            });
          } catch {
            this.#sendJson(res, 200, {
              monitors: [],
              history: [],
              homeOffline: true,
            });
          }
          return true;
        }

        if (method === "POST") {
          const body = await this.#readBody(req);
          const action = typeof body.action === "string" ? body.action : "";
          if (!MONITOR_ACTIONS.has(action)) {
            throw new NotifyPlaneError(400, "Invalid monitor action");
          }
          const callRpc = this.#deps.ensureHomeAndRpc ?? this.#deps.homeRpc;
          try {
            const result = await callRpc(accountId, "monitors", { ...body, action });
            this.#sendJson(res, 200, result && typeof result === "object" ? result : { ok: true });
          } catch (error) {
            const errObj = error as { status?: number; waking?: boolean; needsUpdate?: boolean; message?: string };
            if (typeof errObj?.status === "number") {
              this.#sendJson(res, errObj.status, {
                error: errObj.message || "Monitor request failed",
                ...(errObj.waking ? { waking: true } : {}),
                ...(errObj.needsUpdate ? { needsUpdate: true } : {}),
              });
              return true;
            }
            const msg = error instanceof Error ? error.message : String(error);
            const isUnknownMethod = /unknown method.*monitors/i.test(msg);
            this.#sendJson(res, isUnknownMethod ? 409 : 400, {
              error: isUnknownMethod ? "Update your Rudder Cloud machine to use background monitors." : msg,
              ...(isUnknownMethod ? { needsUpdate: true } : {}),
            });
          }
          return true;
        }

        this.#sendJson(res, 405, { error: "Method not allowed" });
        return true;
      }

      this.#sendJson(res, 404, { error: "Not found" });
      return true;
    } catch (error) {
      if (error instanceof NotifyPlaneError) {
        this.#sendJson(res, error.status, {
          error: error.message,
          ...(error.waking ? { waking: true } : {}),
          ...(error.needsUpdate ? { needsUpdate: true } : {}),
        });
        return true;
      }
      throw error;
    }
  }
}
