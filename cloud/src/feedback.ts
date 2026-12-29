import { createHash, createHmac, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { GetObjectCommand, PutObjectCommand, type S3Client } from "@aws-sdk/client-s3";

export interface FeedbackReportContext {
  accountId: string;
  email: string | null;
  platform: string;
  privateTerms: string[];
}

export interface FeedbackRoutesDeps {
  s3: S3Client;
  bucket: string;
  baseURL: string;
  hmacSecret: string;
  githubToken?: string;
  githubRepo?: string;
  githubApiBase?: string;
  anthropicApiKey?: string;
  fetchImpl?: typeof fetch;
  readJsonBody: (req: IncomingMessage) => Promise<unknown>;
  sendJson: (res: ServerResponse, status: number, payload: unknown) => void;
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_PNG_BYTES = 1_500_000;
const ASSET_RE = /^\/api\/public\/feedback-assets\/([0-9a-f]{48})\.png$/;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Only publish literal router segments. A new screen may contain identifiers
// even when its path looks like ordinary words.
const feedbackRouteShapes = [
  "/app", "/app/all", "/app/all/new", "/app/approve", "/app/digest", "/app/files",
  "/app/machine", "/app/monitors", "/app/monitors/:id", "/app/pair", "/app/settings", "/app/team",
  "/app/p/:project", "/app/p/:project/a/:agent", "/app/p/:project/a/:agent/thread/:thread",
  "/app/p/:project/thread/:thread", "/app/p/:project/artifacts/:artifact", "/app/p/:project/flow",
  "/app/all/:project/:agent", "/app/team/:member/:project/:agent", "/app/team/:member",
  "/app/join/:token", "/app/link/slack/:code", "/app/digest/:id",
  "/app/projects/:project", "/app/projects/:project/agents/:agent", "/app/artifacts/:id",
].map((shape) => ({ shape, segments: shape.split("/") }));

export function sanitizeRouteShape(route: string): string {
  const parts = route.trim().split(/[?#]/, 1)[0].replace(/\/+$/, "").split("/");
  const match = feedbackRouteShapes.find(({ segments }) =>
    segments.length === parts.length && segments.every((segment, i) =>
      segment.startsWith(":") ? parts[i].length > 0 : segment === parts[i]),
  );
  return match?.shape ?? "/app/:unknown";
}

/**
 * Deterministic privacy scrubber for public GitHub issues. Strips emails,
 * tokens/keys, workspace/home/machine/volume identifiers, user home paths,
 * tailnet hosts, IPs, query strings, and caller-known account/repo names.
 */
export function scrubFeedbackText(raw: string, privateTerms: string[] = []): string {
  let out = String(raw || "").slice(0, 6000);
  if (!out) return "";

  // Normalize links before replacing known account terms inside their segments.
  out = out.replace(/(?<![\w/])\/app[/?#][^\s"`]*/g, sanitizeRouteShape);
  out = out.replace(/https?:\/\/([^\s/"'`?#)]+)([^\s"`]*)/gi, (_url, host: string, rest: string) => {
    const cleanHost = host.toLowerCase();
    if (cleanHost !== "rudder.exla.ai" && !cleanHost.endsWith(".rudder.exla.ai")) return "<external-url>";
    const pathname = rest.split(/[?#]/, 1)[0];
    const path = /^\/app(?:\/|$)/.test(pathname) ? sanitizeRouteShape(pathname) : pathname;
    return `https://${cleanHost}${path}`;
  });

  const sortedTerms = [...new Set(
    privateTerms
      .map((term) => String(term || "").trim())
      .filter((term) => term.length >= 3 && !/^(app|web|mac|ios|main|home|rudder|claude|codex|opencode|antigravity|sjc|iad|fra|lhr)$/i.test(term)),
  )].sort((a, b) => b.length - a.length);

  for (const term of sortedTerms) {
    out = out.replace(new RegExp(escapeRegExp(term), "gi"), "<redacted>");
  }

  out = out
    // Emails
    .replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, "<email>")
    // Common secret & token shapes
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{16,}|sk-[A-Za-z0-9_-]{14,}|rdr[a-z]?_[A-Za-z0-9_-]{12,}|AKIA[0-9A-Z]{16}|EAA[A-Za-z0-9]{16,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g, "<secret>")
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "<jwt>")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer <secret>")
    // Fly machine / volume / Rudder internal ids
    .replace(/\b((?:bound to|claimed by) machine:?\s*)[0-9a-f]{10,20}\b/gi, "$1<machine-id>")
    .replace(/\bvol_[0-9a-z]{10,32}\b/gi, "<volume-id>")
    .replace(/\bhome-\d{3,10}\b/gi, "<home-id>")
    // Tailscale & IP addresses
    .replace(/\b[a-z0-9-]+\.[a-z0-9-]+\.ts\.net(?::\d+)?\b/gi, "<tailnet-host>")
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, "<ip>")
    // File system paths with usernames or repo names
    .replace(/\/Users\/[^/\s"'`]+/g, "/Users/<user>")
    .replace(/\/home\/[^/\s"'`]+/g, "/home/<user>")
    .replace(/\/workspace\/code\/[^/\s"'`]+/g, "/workspace/code/<repo>")
    // Long hex/base64 blobs (28+ hex chars)
    .replace(/\b[0-9a-f]{28,}\b/gi, "<id>");

  return out.trim();
}

export function computeErrorFingerprint(kind: string, scrubbedError: string): string {
  const head = scrubbedError
    .split(/\r?\n/)[0]
    .toLowerCase()
    .replace(/\s+(?:for|in|at|on)\s+<[a-z-]+>.*$/g, "")
    .replace(/<[a-z-]+>/g, "<>")
    .replace(/\d+/g, "#")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160);
  return createHash("sha256").update(`${kind}|${head}`).digest("hex").slice(0, 12);
}

function decodePngDataUrl(input: unknown): Buffer | null {
  if (typeof input !== "string" || !input) return null;
  const match = /^data:image\/png;base64,([A-Za-z0-9+/=\s]+)$/.exec(input.trim());
  if (!match) return null;
  const buf = Buffer.from(match[1], "base64");
  if (buf.length < 64 || buf.length > MAX_PNG_BYTES) return null;
  if (!buf.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) return null;
  return buf;
}

async function llmPolishAnonymizedReport(
  params: {
    kind: "feedback" | "auto-error";
    scrubbedMessage: string;
    scrubbedError: string;
    routeShape: string;
    userScreenshot?: Buffer | null;
  },
  apiKey: string,
  fetchImpl: typeof fetch,
  privateTerms: string[],
): Promise<{ title: string; summary: string; allowUserScreenshot: boolean } | null> {
  if (!apiKey) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3800);
  try {
    const content: Record<string, unknown>[] = [];
    if (params.userScreenshot) {
      content.push({
        type: "image",
        source: {
          type: "base64",
          media_type: "image/png",
          data: params.userScreenshot.toString("base64"),
        },
      });
    }
    content.push({
      type: "text",
      text: JSON.stringify({
        kind: params.kind,
        route: params.routeShape,
        userNote: params.scrubbedMessage,
        errorText: params.scrubbedError,
      }),
    });
    const res = await fetchImpl("https://api.anthropic.com/v1/messages", {
      method: "POST",
      signal: controller.signal,
      headers: {
        "content-type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: "claude-haiku-4-5-20251001",
        max_tokens: 360,
        system:
          "You scrub Rudder product feedback and UI error reports before they are posted as public GitHub issues. Remove every personal name, email, username, repo/company name, domain, secret, or private prompt fragment while keeping exact Rudder UI terms and technical error details intact. If an image is attached, set allowUserScreenshot=false if it contains any unredacted email, real name, private repo name, secret, or private customer message; otherwise true. Respond ONLY with raw JSON: {\"title\":\"concise <= 72 char issue title\",\"summary\":\"1-3 plain sentences with no em dashes\",\"allowUserScreenshot\":boolean}.",
        messages: [{ role: "user", content }],
      }),
    });
    if (!res.ok) return null;
    const data = await res.json() as { content?: { type?: string; text?: string }[] };
    const text = data.content?.find((b) => b.type === "text")?.text?.trim() || "";
    const jsonMatch = /\{[\s\S]*\}/.exec(text);
    if (!jsonMatch) return null;
    const parsed = JSON.parse(jsonMatch[0]) as { title?: unknown; summary?: unknown; allowUserScreenshot?: unknown };
    const title = scrubFeedbackText(String(parsed.title || ""), privateTerms).replace(/\u2014/g, "-").slice(0, 80);
    const summary = scrubFeedbackText(String(parsed.summary || ""), privateTerms).replace(/\u2014/g, "-").slice(0, 1200);
    if (!title) return null;
    return {
      title,
      summary: summary || title,
      allowUserScreenshot: parsed.allowUserScreenshot === true,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export class FeedbackRoutes {
  private readonly deps: FeedbackRoutesDeps;
  private readonly seenAutoFingerprints = new Map<string, { at: number; issueNumber: number; issueUrl: string }>();
  private readonly accountTimestamps = new Map<string, number[]>();
  private openIssuesCache: { at: number; byFp: Map<string, { number: number; html_url: string }> } = {
    at: 0,
    byFp: new Map(),
  };

  constructor(deps: FeedbackRoutesDeps) {
    this.deps = deps;
  }

  serveAsset(req: IncomingMessage, res: ServerResponse, url: URL): boolean {
    const match = ASSET_RE.exec(url.pathname);
    if (!match) return false;
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405);
      res.end();
      return true;
    }
    const assetId = match[1];
    void this.streamAsset(req, res, assetId);
    return true;
  }

  private async streamAsset(req: IncomingMessage, res: ServerResponse, assetId: string): Promise<void> {
    if (!this.deps.bucket) {
      res.writeHead(404);
      res.end();
      return;
    }
    try {
      const out = await this.deps.s3.send(new GetObjectCommand({
        Bucket: this.deps.bucket,
        Key: `feedback-assets/${assetId}.png`,
      }));
      const bytes = out.Body ? Buffer.from(await out.Body.transformToByteArray()) : Buffer.alloc(0);
      if (!bytes.length) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, {
        "Content-Type": "image/png",
        "Content-Length": String(bytes.length),
        "Cache-Control": "public, max-age=31536000, immutable",
        "Content-Security-Policy": "default-src 'none'",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(req.method === "HEAD" ? undefined : bytes);
    } catch {
      if (!res.headersSent) res.writeHead(404);
      res.end();
    }
  }

  async handle(req: IncomingMessage, res: ServerResponse, url: URL, ctx: FeedbackReportContext): Promise<boolean> {
    if (url.pathname !== "/api/app/feedback") return false;
    if (req.method !== "POST") {
      this.deps.sendJson(res, 405, { error: "method not allowed" });
      return true;
    }

    // Per-account rate limit: max 10 reports per hour.
    const now = Date.now();
    const recent = (this.accountTimestamps.get(ctx.accountId) || []).filter((ts) => now - ts < 3_600_000);
    if (recent.length >= 10) {
      this.deps.sendJson(res, 429, { error: "Too many reports sent recently. Please try again in a bit." });
      return true;
    }

    const body = (await this.deps.readJsonBody(req)) as Record<string, unknown> | null;
    const rawKind = String(body?.kind || "feedback");
    const kind: "feedback" | "auto-error" = rawKind === "auto-error" ? "auto-error" : "feedback";
    const rawMessage = typeof body?.message === "string" ? body.message.trim() : "";
    const rawError = typeof body?.errorText === "string" ? body.errorText.trim() : "";
    const routeShape = sanitizeRouteShape(typeof body?.route === "string" ? body.route : "/app");
    const appVersion = scrubFeedbackText(typeof body?.appVersion === "string" ? body.appVersion.slice(0, 40) : "web", []);
    const screenshotKind = body?.screenshotKind;
    const pngBytes = decodePngDataUrl(body?.screenshot);
    // Only layout snapshots omit all DOM text. Never publish an unclassified image.
    if (pngBytes && screenshotKind !== "layout" && screenshotKind !== "user") {
      this.deps.sendJson(res, 400, { error: "Reload Rudder or remove the screenshot before sending feedback." });
      return true;
    }

    if (!rawMessage && !rawError) {
      this.deps.sendJson(res, 400, { error: "Describe the feedback or error to report." });
      return true;
    }

    const terms = [...ctx.privateTerms];
    if (ctx.email) {
      terms.push(ctx.email);
      const local = ctx.email.split("@")[0];
      if (local && local.length >= 3) terms.push(local);
    }

    const scrubbedMessage = scrubFeedbackText(rawMessage, terms);
    const scrubbedError = scrubFeedbackText(rawError, terms);
    const fingerprint = kind === "auto-error"
      ? computeErrorFingerprint(String(body?.errorKind || "ui_error"), scrubbedError || scrubbedMessage)
      : null;

    if (fingerprint) {
      const mem = this.seenAutoFingerprints.get(fingerprint);
      if (mem && now - mem.at < 24 * 3_600_000) {
        this.deps.sendJson(res, 200, {
          ok: true,
          deduplicated: true,
          issueNumber: mem.issueNumber,
          issueUrl: mem.issueUrl,
        });
        return true;
      }
      const existingOpen = await this.findExistingOpenAutoIssue(fingerprint);
      if (existingOpen) {
        this.seenAutoFingerprints.set(fingerprint, {
          at: now,
          issueNumber: existingOpen.number,
          issueUrl: existingOpen.html_url,
        });
        this.deps.sendJson(res, 200, {
          ok: true,
          deduplicated: true,
          issueNumber: existingOpen.number,
          issueUrl: existingOpen.html_url,
        });
        return true;
      }
    }

    const fetchImpl = this.deps.fetchImpl || fetch;
    const polished = await llmPolishAnonymizedReport(
      {
        kind,
        scrubbedMessage,
        scrubbedError,
        routeShape,
        userScreenshot: screenshotKind === "user" ? pngBytes : null,
      },
      this.deps.anthropicApiKey || "",
      fetchImpl,
      terms,
    );

    const canEmbedPng = Boolean(
      pngBytes
      && this.deps.bucket
      && (screenshotKind === "layout" || polished?.allowUserScreenshot === true),
    );
    let screenshotUrl: string | null = null;
    if (canEmbedPng && pngBytes) {
      const assetId = randomBytes(24).toString("hex");
      try {
        await this.deps.s3.send(new PutObjectCommand({
          Bucket: this.deps.bucket,
          Key: `feedback-assets/${assetId}.png`,
          Body: pngBytes,
          ContentType: "image/png",
        }));
        screenshotUrl = `${this.deps.baseURL.replace(/\/+$/, "")}/api/public/feedback-assets/${assetId}.png`;
      } catch {
        screenshotUrl = null;
      }
    }

    const fallbackHeadline = (scrubbedMessage || scrubbedError).split(/\r?\n/)[0].slice(0, 72);
    const prefix = kind === "auto-error" ? "[Auto UI Error]" : "[Feedback]";
    const issueTitle = `${prefix} ${polished?.title || fallbackHeadline || "App report"}`.slice(0, 120);
    const anonReporter = createHmac("sha256", this.deps.hmacSecret || "rudder-anon")
      .update(ctx.accountId)
      .digest("hex")
      .slice(0, 10);

    const lines: string[] = [];
    if (polished?.summary) {
      lines.push(polished.summary, "");
    }
    if (scrubbedMessage) {
      lines.push("### User note (anonymized)", "", scrubbedMessage, "");
    }
    if (scrubbedError) {
      lines.push("### Error detail (anonymized)", "", "```text", scrubbedError, "```", "");
    }
    if (screenshotUrl) {
      lines.push("### Anonymized UI snapshot", "", `![Anonymized UI snapshot](${screenshotUrl})`, "");
    } else if (pngBytes && screenshotKind === "user" && !canEmbedPng) {
      lines.push("_Attached screenshot omitted from public issue because automated privacy review detected potentially unredacted text._", "");
    }
    const diagLines = Array.isArray(body?.diagnostics)
      ? body.diagnostics
        .filter((d): d is string => typeof d === "string" && d.trim().length > 0)
        .slice(-25)
        .map((d) => scrubFeedbackText(d.slice(0, 160), []))
      : [];
    lines.push(
      "### Context",
      "",
      `- **Source:** ${kind === "auto-error" ? "Automatic UI error reporter" : "In-app Report feedback"}`,
      `- **Route:** \`${routeShape}\``,
      `- **Platform:** \`${scrubFeedbackText(ctx.platform || "browser", [])}\` (\`${appVersion}\`)`,
      `- **Reporter hash:** \`anon-${anonReporter}\``,
      `- **Reported UTC:** \`${new Date(now).toISOString()}\``,
    );
    if (diagLines.length > 0) {
      lines.push("", "<details><summary>UI & thread diagnostics</summary>", "", "```text", ...diagLines, "```", "</details>");
    }
    if (fingerprint) {
      lines.push("", `<!-- rudder-error-fp:${fingerprint} -->`);
    }

    const issue = await this.createGithubIssue(issueTitle, lines.join("\n"), kind);
    recent.push(now);
    this.accountTimestamps.set(ctx.accountId, recent);
    if (fingerprint && issue.number > 0) {
      this.seenAutoFingerprints.set(fingerprint, {
        at: now,
        issueNumber: issue.number,
        issueUrl: issue.html_url,
      });
      this.openIssuesCache.byFp.set(fingerprint, issue);
    }

    this.deps.sendJson(res, 200, {
      ok: true,
      deduplicated: false,
      issueNumber: issue.number,
      issueUrl: issue.html_url,
      screenshotUrl,
    });
    return true;
  }

  private async findExistingOpenAutoIssue(fingerprint: string): Promise<{ number: number; html_url: string } | null> {
    const token = (this.deps.githubToken || "").trim();
    if (!token) return null;
    const now = Date.now();
    if (now - this.openIssuesCache.at < 60_000) {
      return this.openIssuesCache.byFp.get(fingerprint) ?? null;
    }
    const repo = (this.deps.githubRepo || "exla-ai/rudder").trim();
    const apiBase = (this.deps.githubApiBase || "https://api.github.com").replace(/\/+$/, "");
    const fetchImpl = this.deps.fetchImpl || fetch;
    try {
      const res = await fetchImpl(`${apiBase}/repos/${repo}/issues?state=open&per_page=50`, {
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${token}`,
          "User-Agent": "rudder-cloud-feedback",
          "X-GitHub-Api-Version": "2022-11-28",
        },
      });
      if (!res.ok) return null;
      const items = (await res.json()) as { number?: number; html_url?: string; body?: string; pull_request?: unknown }[];
      const map = new Map<string, { number: number; html_url: string }>();
      for (const item of items) {
        if (item.pull_request || typeof item.number !== "number" || typeof item.html_url !== "string") continue;
        const m = /rudder-error-fp:([0-9a-f]{12})/.exec(String(item.body || ""));
        if (m) map.set(m[1], { number: item.number, html_url: item.html_url });
      }
      this.openIssuesCache = { at: now, byFp: map };
      return map.get(fingerprint) ?? null;
    } catch {
      return null;
    }
  }

  private async createGithubIssue(
    title: string,
    body: string,
    kind: "feedback" | "auto-error",
  ): Promise<{ number: number; html_url: string }> {
    const token = (this.deps.githubToken || "").trim();
    if (!token) {
      throw Object.assign(new Error("Feedback reporting is not configured on this server yet."), { status: 503 });
    }
    const repo = (this.deps.githubRepo || "exla-ai/rudder").trim();
    const apiBase = (this.deps.githubApiBase || "https://api.github.com").replace(/\/+$/, "");
    const fetchImpl = this.deps.fetchImpl || fetch;
    const labels = kind === "auto-error" ? ["bug"] : ["enhancement"];

    const postIssue = async (withLabels: boolean) => fetchImpl(`${apiBase}/repos/${repo}/issues`, {
      method: "POST",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "User-Agent": "rudder-cloud-feedback",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      body: JSON.stringify(withLabels ? { title, body, labels } : { title, body }),
    });

    let res = await postIssue(true);
    if (res.status === 403 || res.status === 422) {
      res = await postIssue(false);
    }
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw Object.assign(new Error(`Could not create GitHub issue (${res.status}): ${detail.slice(0, 140)}`), { status: 502 });
    }
    const created = (await res.json()) as { number?: number; html_url?: string };
    return {
      number: Number(created.number || 0),
      html_url: String(created.html_url || `https://github.com/${repo}/issues`),
    };
  }
}
