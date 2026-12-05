import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cloudAuthPath } from "./state.js";
import type { CloudAuthState } from "./types.js";
import { readJson } from "./util.js";

export interface NotifyCliOptions {
  title: string;
  body?: string;
  subtitle?: string;
  level?: "info" | "success" | "warning" | "urgent";
  url?: string;
}

function resolveRudderHomeDir(): string {
  const envHome = process.env.RUDDER_HOME?.trim();
  if (envHome && envHome !== "1") {
    return envHome;
  }
  return path.join(os.homedir(), ".rudder");
}

export function parseNotifyArgv(rawArgs: string[]): NotifyCliOptions {
  const positional: string[] = [];
  let subtitle: string | undefined;
  let url: string | undefined;
  let level: "info" | "success" | "warning" | "urgent" = "info";

  for (let i = 0; i < rawArgs.length; i += 1) {
    const arg = rawArgs[i] ?? "";
    if (arg === "--urgent" || arg === "-u") {
      level = "urgent";
    } else if (arg === "--level" && rawArgs[i + 1]) {
      const next = rawArgs[++i]!.toLowerCase();
      if (next === "info" || next === "success" || next === "warning" || next === "urgent") {
        level = next;
      }
    } else if (arg.startsWith("--level=")) {
      const next = arg.slice("--level=".length).toLowerCase();
      if (next === "info" || next === "success" || next === "warning" || next === "urgent") {
        level = next;
      }
    } else if (arg === "--subtitle" && rawArgs[i + 1]) {
      subtitle = rawArgs[++i];
    } else if (arg.startsWith("--subtitle=")) {
      subtitle = arg.slice("--subtitle=".length);
    } else if (arg === "--url" && rawArgs[i + 1]) {
      url = rawArgs[++i];
    } else if (arg.startsWith("--url=")) {
      url = arg.slice("--url=".length);
    } else if (arg === "--help" || arg === "-h") {
      throw new Error('Usage: rudder notify "<title>" ["<body>"] [--urgent] [--level info|success|warning|urgent] [--url <url>]');
    } else {
      positional.push(arg);
    }
  }

  const title = (positional[0] || "").trim();
  const body = positional.slice(1).join(" ").trim() || undefined;
  if (!title) {
    throw new Error('Usage: rudder notify "<title>" ["<body>"] [--urgent] [--level info|success|warning|urgent] [--url <url>]');
  }
  return { title, body, subtitle, level, url };
}

export async function runNotifyCli(rawArgs: string[]): Promise<void> {
  const opts = parseNotifyArgv(rawArgs);
  const auth = await readJson<CloudAuthState>(cloudAuthPath()).catch(() => null);

  // 1. Direct Cloud API send when signed in via `rudder login`.
  if (auth?.token && auth?.cloudUrl) {
    const endpoint = `${auth.cloudUrl.replace(/\/+$/, "")}/api/app/notifications/send`;
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${auth.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        title: opts.title,
        body: opts.body || "",
        subtitle: opts.subtitle || "",
        level: opts.level || "info",
        url: opts.url || "",
        source: "cli",
      }),
    }).catch(() => null);
    if (res?.ok) {
      console.log(`Sent "${opts.title}" to your Rudder devices.`);
      return;
    }
  }

  // 2. Local Rudder home outbox (`~/.rudder/notifications/events.jsonl`),
  //    relayed to Rudder Cloud by the home supervisor.
  const notificationsDir = path.join(resolveRudderHomeDir(), "notifications");
  fs.mkdirSync(notificationsDir, { recursive: true });
  const event = {
    id: `ntf_${randomUUID().slice(0, 12)}`,
    ts: Date.now(),
    title: opts.title,
    body: opts.body || "",
    subtitle: opts.subtitle || "",
    level: opts.level || "info",
    url: opts.url || "",
    source: "cli",
  };
  fs.appendFileSync(path.join(notificationsDir, "events.jsonl"), `${JSON.stringify(event)}\n`, "utf8");
  console.log(`Queued "${opts.title}" for cross-device delivery.`);
}
