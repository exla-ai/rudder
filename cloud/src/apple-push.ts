import { createPrivateKey, sign, type KeyObject } from "node:crypto";
import { connect, type ClientHttp2Session } from "node:http2";
import type Database from "better-sqlite3";
import type { NotificationItem } from "./notify-plane.js";
import type { ControlTelemetry } from "./telemetry.js";

const APNS = "https://api.push.apple.com";
const TIMEOUT_MS = 10_000;

type Config = { key: KeyObject; keyId: string; teamId: string; topic: string };
type Device = { token: string; registered_at: number; sound: number };
export type PushRegistration = {
  token: string;
  needs: boolean;
  done: boolean;
  plane: boolean;
  sound: boolean;
};

export function parsePushRegistration(value: unknown): PushRegistration | null {
  if (!value || typeof value !== "object") return null;
  const { token, preferences } = value as Record<string, unknown>;
  if (!preferences || typeof preferences !== "object") return null;
  const { needs, done, plane, sound } = preferences as Record<string, unknown>;
  if (typeof token !== "string" || !/^(?:[0-9a-f]{2}){16,128}$/.test(token) ||
      typeof needs !== "boolean" || typeof done !== "boolean" ||
      typeof plane !== "boolean" || typeof sound !== "boolean") return null;
  return { token, needs, done, plane, sound };
}

function authorization(config: Config, now: number): string {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const data = `${encode({ alg: "ES256", kid: config.keyId })}.${encode({ iss: config.teamId, iat: Math.floor(now / 1000) })}`;
  return `bearer ${data}.${sign("sha256", Buffer.from(data), { key: config.key, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
}

function deliver(session: ClientHttp2Session, auth: string, config: Config, device: Device, item: NotificationItem): Promise<number> {
  const data = JSON.stringify({
    aps: {
      alert: { title: item.title, subtitle: item.subtitle ?? undefined },
      sound: device.sound ? "default" : undefined,
      "thread-id": item.source.startsWith("agent-") ? "rudder.agents" : "rudder.monitors",
      // Reply and Talk buttons, on the iPhone and on the Apple Watch
      // (ios/App/DigestReminder.swift, ios/Watch/WatchNotifications.swift).
      category: item.source.startsWith("agent-") ? "rudder.agent.needs" : undefined,
    },
    notificationId: item.id,
    path: item.url?.startsWith("/app/") ? item.url : "/app",
  });
  return new Promise((resolve, reject) => {
    const request = session.request({
      ":method": "POST",
      ":path": `/3/device/${device.token}`,
      authorization: auth,
      "apns-topic": config.topic,
      "apns-push-type": "alert",
      "apns-priority": "10",
      "apns-collapse-id": item.id,
      "apns-expiration": String(Math.floor(Date.now() / 1000) + 300),
    });
    let status = 0;
    request.on("response", (headers) => { status = Number(headers[":status"]); });
    request.on("data", () => {});
    request.on("end", () => status ? resolve(status) : reject(new Error("APNs response had no status")));
    request.on("error", reject);
    request.setTimeout(TIMEOUT_MS, () => request.destroy(new Error("APNs request timed out")));
    request.end(data);
  });
}

export class ApplePush {
  readonly #config: Config | null;
  readonly #register: Database.Statement;
  readonly #devices: Database.Statement;
  readonly #remove: Database.Statement;
  readonly #removeSession: Database.Statement;
  readonly #removeAccount: Database.Statement;
  #auth: { value: string; at: number } | null = null;
  #session: ClientHttp2Session | null = null;

  constructor(
    database: Database.Database,
    env: NodeJS.ProcessEnv,
    private readonly record: ControlTelemetry["recordNotification"],
  ) {
    const { RUDDER_APNS_KEY_ID: keyId, RUDDER_APNS_TEAM_ID: teamId, RUDDER_APNS_KEY_P8: pem, APPLE_APP_BUNDLE_ID: topic } = env;
    if ((keyId || teamId || pem) && !(keyId && teamId && pem && topic)) {
      throw new Error("Apple Push requires RUDDER_APNS_KEY_ID, RUDDER_APNS_TEAM_ID, RUDDER_APNS_KEY_P8 and APPLE_APP_BUNDLE_ID");
    }
    this.#config = keyId && teamId && pem && topic ? { keyId, teamId, key: createPrivateKey(pem), topic } : null;

    database.exec(`
      create table if not exists rudder_apple_push_devices (
        token text primary key,
        account_id text not null,
        session_hash text not null,
        registered_at integer not null,
        needs integer not null,
        done integer not null,
        plane integer not null,
        sound integer not null
      );
      create index if not exists rudder_apple_push_account on rudder_apple_push_devices(account_id);
      create index if not exists rudder_apple_push_session on rudder_apple_push_devices(session_hash);
    `);
    this.#register = database.prepare(`
      insert into rudder_apple_push_devices (token, account_id, session_hash, registered_at, needs, done, plane, sound)
      select @token, account_id, token_hash, @at, @needs, @done, @plane, @sound
      from rudder_tokens where token_hash = @session
      on conflict(token) do update set account_id = excluded.account_id, session_hash = excluded.session_hash,
        registered_at = excluded.registered_at, needs = excluded.needs, done = excluded.done,
        plane = excluded.plane, sound = excluded.sound
    `);
    this.#devices = database.prepare(`
      select d.token, d.registered_at, d.sound from rudder_apple_push_devices d
      join rudder_tokens t on t.token_hash = d.session_hash and t.account_id = d.account_id
      where d.account_id = ? and case ? when 'agent-attention' then d.needs when 'agent-reply' then d.done else d.plane end = 1
    `);
    this.#remove = database.prepare("delete from rudder_apple_push_devices where token = ? and registered_at = ?");
    this.#removeSession = database.prepare("delete from rudder_apple_push_devices where session_hash = ?");
    this.#removeAccount = database.prepare("delete from rudder_apple_push_devices where account_id = ?");
  }

  get enabled(): boolean { return this.#config !== null; }

  register(session: string, device: PushRegistration): boolean {
    return this.#register.run({
      token: device.token, session, at: Date.now(), needs: Number(device.needs),
      done: Number(device.done), plane: Number(device.plane), sound: Number(device.sound),
    }).changes > 0;
  }

  removeSession(session: string): void { this.#removeSession.run(session); }
  removeAccount(accountId: string): void { this.#removeAccount.run(accountId); }

  async send(accountId: string, item: NotificationItem): Promise<void> {
    const config = this.#config;
    if (!config) {
      this.record("push_unconfigured", item.source);
      return;
    }
    const devices = this.#devices.all(accountId, item.source) as Device[];
    if (!devices.length) {
      this.record("push_no_eligible_device", item.source);
      return;
    }

    const now = Date.now();
    if (!this.#auth || now - this.#auth.at >= 40 * 60_000) {
      this.#auth = { value: authorization(config, now), at: now };
    }
    if (!this.#session || this.#session.closed || this.#session.destroyed) {
      const session = connect(APNS);
      session.setTimeout(TIMEOUT_MS, () => session.close());
      session.on("error", (error) => console.warn("APNs connection failed:", error.message));
      this.#session = session;
    }
    const session = this.#session;
    const auth = this.#auth.value;
    await Promise.all(devices.map(async (device) => {
      this.record("push_attempted", item.source);
      const status = await deliver(session, auth, config, device, item).catch((error) => {
        this.record("push_transport_failed", item.source);
        throw error;
      });
      if (status === 200) {
        this.record("push_provider_accepted", item.source);
      } else if (status === 410) {
        this.record("push_token_expired", item.source);
        this.#remove.run(device.token, device.registered_at);
      } else {
        this.record("push_provider_rejected", item.source);
        console.warn(`APNs rejected notification ${item.id} (HTTP ${status})`);
      }
    }));
  }
}
