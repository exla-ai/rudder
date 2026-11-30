#!/usr/bin/env node
// Renders Rudder's framed App Store screenshot sets (APP_IPHONE_67,
// APP_IPHONE_61, APP_IPAD_PRO_3GEN_129) into ios/appstore/screenshots/ from
// the live cloud/app bundle and Rudder's track-sheet card layout.
//
//   PLAYWRIGHT=/path/to/playwright CHROMIUM=/path/to/chrome node ios/scripts/render-screenshots.mjs
//
// PLAYWRIGHT and CHROMIUM default to "playwright" and Playwright's bundled
// Chromium, matching scripts/phone-qa.mjs.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const OUT_ROOT = path.join(ROOT, "ios/appstore/screenshots");
const HELM_SVG = fs.readFileSync(path.join(ROOT, "site/favicon.svg"), "utf8");
const PORT = Number(process.env.PORT || 4399);
const BASE = `http://127.0.0.1:${PORT}`;

const DEVICES = [
  { set: "APP_IPHONE_67", kind: "iphone", cardW: 1320, cardH: 2868, vpW: 440, vpH: 956, dpr: 3 },
  { set: "APP_IPHONE_61", kind: "iphone", cardW: 1206, cardH: 2622, vpW: 402, vpH: 874, dpr: 3 },
  { set: "APP_IPAD_PRO_3GEN_129", kind: "ipad", cardW: 2064, cardH: 2752, vpW: 1032, vpH: 1376, dpr: 2 },
];

const SHOTS = [
  {
    file: "01-overview.jpg",
    key: "overview",
    tag: "01 · OVERVIEW",
    line1: "Close the laptop.",
    line2: "Your agents keep going.",
    sub: "Every repo, cloud workspace, and prompt waiting on you.",
    darkScreen: false,
  },
  {
    file: "02-needs-you.jpg",
    key: "question",
    tag: "02 · NEEDS YOU",
    line1: "Answer questions and",
    line2: "unblock work in two taps.",
    sub: "Multiple-choice questions, bash approvals, and live chat.",
    darkScreen: false,
  },
  {
    file: "03-plans.jpg",
    key: "plan",
    tag: "03 · PLAN MODE",
    line1: "Read the full plan",
    line2: "before code is written.",
    sub: "Approve to start building, or send a revision note.",
    darkScreen: false,
  },
  {
    file: "04-harnesses.jpg",
    key: "harnesses",
    tag: "04 · MULTI-HARNESS",
    line1: "Claude Code, Codex,",
    line2: "and Antigravity together.",
    sub: "Pick the harness, model, and reasoning effort per task.",
    darkScreen: false,
  },
  {
    file: "05-workspace.jpg",
    key: "workspace",
    tag: "05 · SUBAGENTS & FILES",
    line1: "Follow subagents,",
    line2: "diffs, and workspace files.",
    sub: "Inspect parallel teammates and edit files straight from chat.",
    darkScreen: false,
  },
  {
    file: "06-voice.jpg",
    key: "voice",
    tag: "06 · TALK TO RUDDER",
    line1: "Ask what's running",
    line2: "or steer them out loud.",
    sub: "Hands-free voice mode, even with your screen locked.",
    darkScreen: true,
  },
];

async function prepareFonts(fontDir) {
  fs.mkdirSync(fontDir, { recursive: true });
  const res = await fetch(
    "https://fonts.googleapis.com/css2?family=Archivo:wght@400;500;600;700&family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500;600&display=swap",
    { headers: { "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36" } },
  );
  if (!res.ok) throw new Error(`Failed to fetch Google Fonts CSS: HTTP ${res.status}`);
  let localCss = await res.text();
  let inlinedCss = localCss;
  const urls = [...new Set([...localCss.matchAll(/https:\/\/[^\)]+\.woff2/g)].map((m) => m[0]))];
  for (const url of urls) {
    const name = path.basename(new URL(url).pathname);
    const fontRes = await fetch(url);
    if (!fontRes.ok) throw new Error(`Failed to fetch font ${url}: HTTP ${fontRes.status}`);
    const bytes = Buffer.from(await fontRes.arrayBuffer());
    fs.writeFileSync(path.join(fontDir, name), bytes);
    localCss = localCss.replaceAll(url, `/__fonts/${name}`);
    inlinedCss = inlinedCss.replaceAll(url, `data:font/woff2;base64,${bytes.toString("base64")}`);
  }
  fs.writeFileSync(path.join(fontDir, "local-fonts.css"), localCss);
  return inlinedCss;
}

function buildStoreMock(mockPath, fontDir) {
  let src = fs.readFileSync(path.join(ROOT, "cloud/app/dev-mock.mjs"), "utf8");
  src = src
    .replaceAll('from "../worker/', `from "${ROOT}/cloud/worker/`)
    .replaceAll('from "../scripts/', `from "${ROOT}/cloud/scripts/`)
    .replaceAll('import("../dist/', `import("${ROOT}/cloud/dist/`)
    .replaceAll("viraat@example.com", "alex@exla.ai")
    .replaceAll("viraat.personal@example.com", "alex@exla.ai")
    .replaceAll("viraatdas", "exla-ai")
    .replace("let creds = CREDS.claude();", "let creds = CREDS.both();")
    .replace(
      'win("Gemini 4 Argon · Weekly", 100, 6 * 24 * 60 + 800)',
      'win("Gemini 3.1 Pro · Weekly", 28, 6 * 24 * 60 + 800)',
    );

  const sIdx = src.indexOf("const projects = [");
  const eIdx = src.indexOf("// No project has been moved yet");
  if (sIdx === -1 || eIdx === -1) throw new Error("dev-mock.mjs project markers changed");

  const projectsBlock = `const PLAN_MD = [
  "# Webhook Retry Queue (Node 22 + SQLite WAL)",
  "",
  "## Architecture",
  "- **Queue store**: built-in \`node:sqlite\` in WAL mode with \`next_attempt_at\` index and idempotency key per event.",
  "- **Backoff schedule**: exponential jitter (\`5s\`, \`30s\`, \`5m\`, \`1h\`, max 6 attempts) before moving to \`dead_letter\`.",
  "- **Worker loop**: lease-based batch claim (\`UPDATE ... RETURNING\`) safe across graceful restarts.",
  "",
  "## Implementation steps",
  "1. Add \`src/webhooks/store.ts\` schema and lease queries",
  "2. Wire HMAC signature check and retry scheduler in \`src/webhooks/worker.ts\`",
  "3. Verify backoff timing and dead-letter replay in \`tests/webhooks.test.ts\`",
].join("\\n");

const projects = [
  {
    workspaceId: "wsp_rudder", name: "rudder", repo: "exla-ai/rudder", ref: "main", status: "running", failureReason: null,
    dashboard: "running", clients: 1, lastActivityAt: iso(T0 - 1 * MIN),
    warm: { status: "ready", key: "11eec25736c0", commit: "11eec25736c07beeba277325b1be8424e6926d6a", layers: 3, maxLayers: 8, builtAt: iso(T0 - 14 * MIN), forkCount: 5 },
    agents: [
      agent({
        id: "run_q1", title: "Add --format flag to status CLI", task: "Add structured output formats to rudder status",
        status: "waiting", backend: "claude", model: "opus", effort: "high", phase: "question",
        needsYou: true, reason: "question",
        asks: [{
          id: "ask_q1", kind: "question", tool: "AskUserQuestion",
          input: {
            questions: [{
              header: "Output format",
              question: "Which formats should \`rudder status --format\` support?",
              multiSelect: true,
              options: [
                { label: "table (Recommended)", description: "Aligned terminal columns; keep as default when omitted." },
                { label: "json", description: "Single JSON snapshot for scripts and jq pipelines." },
                { label: "jsonl", description: "Newline-delimited stream of live state updates." },
              ],
            }],
          },
        }],
        workspaceMode: { kind: "overlay-fork", snapshotKey: "11eec25736c0", layers: 3 },
        updatedAt: T0 - 2 * MIN,
        lastMessage: "Which formats should \`rudder status --format\` support before I wire the serializer?",
      }),
      agent({
        id: "run_a1", title: "Rate-limit public API endpoints", task: "Add sliding-window rate limits per API key and IP",
        status: "working", backend: "claude", model: "opus", effort: "high", mode: "main",
        workspaceMode: { kind: "overlay-fork", snapshotKey: "11eec25736c0", layers: 3 },
        updatedAt: T0 - 1 * MIN,
        lastMessage: "Keying the sliding window on API key first, falling back to client IP. Running the burst suite.",
      }),
      agent({
        id: "run_a2", title: "Fix flaky Ctrl+W chord test", task: "Stabilize the e2e chord tests",
        status: "waiting", backend: "codex", model: "gpt-6.1-sol", effort: "high", phase: "permission",
        needsYou: true, reason: "permission",
        asks: [{
          id: "ask_b1", kind: "permission", tool: "Bash", suggestions: ["cargo test:*"],
          input: { description: "Run the release chord integration suite", command: "cargo test --release -p rudder-native -- chord" },
        }],
        workspaceMode: { kind: "overlay-fork", snapshotKey: "11eec25736c0", layers: 3 },
        updatedAt: T0 - 4 * MIN,
        lastMessage: "I need permission to run \`cargo test --release\` to verify the chord timing fix.",
      }),
      agent({
        id: "run_a7", title: "Port scanner for preview links", task: "Map listening ports on the cloud machine to HTTPS links",
        status: "working", backend: "codex", model: "gpt-6.1-sol", nodeId: "n1", planId: "plan_1",
        updatedAt: T0 - 2 * MIN,
        lastMessage: "Subagents mapped /proc/net/tcp6 and tailscale serve; joining the two.",
      }),
      agent({
        id: "run_a3", title: "Tailnet HTTPS for previews", task: "Expose dev servers over tailnet https",
        status: "review", needsYou: true, reason: "review", backend: "claude", model: "sonnet", nodeId: "n2", planId: "plan_1",
        workspaceMode: { kind: "overlay-fork", snapshotKey: "de4609ec9c06", layers: 2 },
        updatedAt: T0 - 14 * MIN,
        lastMessage: "Ports 3000 and 5173 are live over HTTPS. Ready to merge into main.",
      }),
      agent({
        id: "run_ag1", title: "Audit bundle size & lazy chunks", task: "Split CodeMirror and markdown chunks",
        status: "done", backend: "antigravity", model: "gemini-3.1-pro",
        updatedAt: T0 - 45 * MIN,
        lastMessage: "Initial shell JS dropped from 184 KB to 61 KB gzipped; all checks pass.",
      }),
    ],
    closed: [],
    ports: [
      { port: 3000, url: "https://rudder-home.tail4c2e1.ts.net:3000", label: "api" },
      { port: 5173, url: "https://rudder-home.tail4c2e1.ts.net:5173", label: "web" },
    ],
  },
  {
    workspaceId: "wsp_wager", name: "billing-api", repo: "exla-ai/billing-api", ref: "main", status: "running", failureReason: null,
    dashboard: "running", clients: 1, lastActivityAt: iso(T0 - 3 * MIN),
    warm: { status: "ready", key: "5534bd3ca103", commit: "5534bd3ca103fea927302f18943a36734399a0e1", layers: 4, maxLayers: 8, builtAt: iso(T0 - 28 * MIN), forkCount: 4 },
    agents: [
      agent({
        id: "run_p1", title: "Webhook retry queue & SQLite store", task: "Design a durable webhook retry queue with exponential backoff in Node 22 + SQLite",
        status: "waiting", backend: "claude", model: "opus", effort: "high", phase: "plan",
        needsYou: true, reason: "plan",
        asks: [{ id: "ask_p1", kind: "plan", tool: "ExitPlanMode", input: { plan: PLAN_MD } }],
        updatedAt: T0 - 3 * MIN,
        lastMessage: "Prepared the implementation plan for the SQLite WAL retry queue. Ready for your review.",
      }),
      agent({
        id: "run_b1", title: "Idempotent Stripe invoice sync", task: "Sync finalized Stripe invoices with subagents",
        status: "working", backend: "claude", model: "opus", effort: "high",
        updatedAt: T0 - 2 * MIN,
        lastMessage: "Running the invoice reconciliation suite (44 of 48 passing).",
      }),
      agent({
        id: "run_b3", title: "Covering index on invoice_events", task: "Speed up customer billing timeline query",
        status: "done", backend: "codex", model: "gpt-6.1-sol",
        updatedAt: T0 - 2 * 60 * MIN,
        lastMessage: "Timeline p95 dropped from 640ms to 38ms with a composite index.",
      }),
    ],
    ports: [{ port: 4000, url: "https://rudder-home.tail4c2e1.ts.net:4000", label: "billing" }],
  },
  {
    workspaceId: "wsp_site", name: "docs-site", repo: "exla-ai/docs-site", ref: "main", status: "running", failureReason: null,
    dashboard: "running", clients: 0, lastActivityAt: iso(T0 - 19 * MIN),
    agents: [
      agent({
        id: "run_d1", title: "Add MCP server setup guide", task: "Document shared MCP config",
        status: "working", backend: "antigravity", model: "gemini-3.1-pro",
        updatedAt: T0 - 5 * MIN,
        lastMessage: "Writing the CLI and phone setup guide for shared MCP servers.",
      }),
      agent({
        id: "run_d2", title: "Search index for slash commands", task: "Index /plan and /goal docs",
        status: "done", backend: "claude", model: "sonnet",
        updatedAt: T0 - 95 * MIN,
        lastMessage: "Indexed 18 commands and verified keyboard navigation.",
      }),
    ],
    ports: [],
  },
];
`;

  src = src.slice(0, sIdx) + projectsBlock + src.slice(eIdx);
  src = src.replace(
    '"gpt-6.1-sol": "Sol 6.1",',
    '"gpt-6.1-sol": "Sol 6.2", "gpt-6.2-sol": "Sol 6.2", "gemini-3.1-pro": "Gemini 3.1 Pro",',
  );

  const modelsStart = src.indexOf('{ id: "claude", label: "Claude"');
  const modelsEnd = src.indexOf('{ id: "opencode", label: "OpenCode"');
  if (modelsStart === -1 || modelsEnd === -1) throw new Error("dev-mock.mjs model markers changed");
  src = src.slice(0, modelsStart) + `{ id: "claude", label: "Claude", account: "Claude Code", models: [
            c("Opus 5.5", "claude-opus-5-5", "Deepest reasoning for architecture and multi-file work"),
            c("Sonnet 5.5", "claude-sonnet-5-5", "Fast, balanced model for daily coding"),
            c("Haiku 5.5", "claude-haiku-5-5", "Instant responses for quick edits and lookups"),
            alias("Opus 5.5", "opus", "Deepest reasoning for architecture and multi-file work"),
            alias("Sonnet 5.5", "sonnet", "Fast, balanced model for daily coding"),
            alias("Haiku 5.5", "haiku", "Instant responses for quick edits and lookups"),
          ] },
          { id: "codex", label: "Codex", account: "ChatGPT", models: [
            c("Astra 6.2", "gpt-6.2-astra", "Most capable Codex model for complex systems work", gpt),
            c("Sol 6.2", "gpt-6.2-sol", "Fast go-to Codex model for everyday engineering", gpt),
            c("Sol 6.1", "gpt-6.1-sol", "Balanced agentic coding model", gpt),
          ] },
          { id: "antigravity", label: "Antigravity", account: "Google AI Pro", models: [
            c("Gemini 3.1 Pro", "gemini-3.1-pro", "Long-context reasoning across repositories", ["low", "medium", "high"]),
            c("Gemini 3.1 Flash", "gemini-3.1-flash", "Fast multimodal coding and UI verification", ["low", "medium", "high"]),
            c("Claude Sonnet 4.6", "claude-sonnet-4-6", "Balanced coding via Antigravity", ["low", "medium", "high"]),
          ] },
          ` + src.slice(modelsEnd);

  const txHook = "if (!transcripts.has(run) && SUBAGENT_DEMO.has(run))";
  src = src.replace(txHook, `if (!transcripts.has(run) && run === "run_q1") {
    const t0 = a.createdAt;
    transcripts.set(run, [
      { id: "q_u1", role: "user", ts: t0, text: "Add a \`--format\` flag to \`rudder status\` so CI scripts can parse running workspaces. Ask me which formats to include before writing code." },
      { id: "q_t1", role: "tool", ts: t0 + 4000, text: "", tool: { name: "Read", input: "src/commands/status.ts", output: "export async function statusCommand(opts: StatusOptions) {", isError: false, files: [{ path: "src/commands/status.ts", line: 14, end: 42 }] } },
      { id: "q_t2", role: "tool", ts: t0 + 8000, text: "", tool: { name: "Grep", input: "'--json' in src/commands", output: "src/commands/list.ts:28:  .option('--json', 'Print JSON output')", isError: false } },
      { id: "q_a1", role: "assistant", ts: t0 + 12000, text: "I checked \`src/commands/status.ts\` and how \`list.ts\` handles structured flags. Pick the output formats below and I'll wire the serializer + tests." },
    ]);
  }
  if (!transcripts.has(run) && run === "run_p1") {
    const t0 = a.createdAt;
    transcripts.set(run, [
      { id: "p_u1", role: "user", ts: t0, text: "Design a durable webhook retry queue in Node 22 + SQLite with exponential backoff and dead-letter replay. Present the plan before writing code." },
      { id: "p_t1", role: "tool", ts: t0 + 5000, text: "", tool: { name: "Read", input: "src/db/schema.sql", output: "CREATE TABLE webhook_endpoints (id TEXT PRIMARY KEY, url TEXT NOT NULL, secret TEXT NOT NULL);", isError: false } },
      { id: "p_t2", role: "tool", ts: t0 + 9000, text: "", tool: { name: "Read", input: "src/webhooks/deliver.ts", output: "export async function deliverEvent(endpoint: Endpoint, payload: string) {", isError: false } },
    ]);
  }
  ` + txHook);

  src = src
    .replaceAll("I'll send one subagent to map how markets resolve and another to check the payout math, and write the settlement job meanwhile.", "I'll send one subagent to trace the Stripe webhook flow and another to verify tax rounding, and write the reconciliation job meanwhile.")
    .replaceAll("marks the market resolved", "marks the invoice finalized")
    .replaceAll("Oracles call it", "Webhooks call it")
    .replaceAll("Resolution never reaches bets.", "Webhook events arrive before line items commit.")
    .replaceAll("resolveMarket", "syncInvoice")
    .replaceAll("src/markets/resolve.ts", "src/invoices/sync.ts")
    .replaceAll("src/jobs/poll-oracles.ts", "src/jobs/stripe-webhooks.ts")
    .replaceAll("market.resolved", "invoice.finalized")
    .replaceAll("bets stay open after a market resolves", "line items wait on webhook confirmation")
    .replaceAll("A bet's `status` is `open | won | lost | void`; settlement only needs to flip it and credit `stakeCents` times the odds", "Each invoice transitions `draft -> open -> paid`; the worker reconciles line items idempotently")
    .replaceAll("src/bets/model.ts", "src/invoices/model.ts")
    .replaceAll("src/bets/payout.ts", "src/invoices/totals.ts")
    .replaceAll("src/bets/payout.test.ts", "src/invoices/totals.test.ts")
    .replaceAll("src/bets/settle.test.ts", "src/invoices/sync.test.ts")
    .replaceAll("src/bets", "src/invoices")
    .replaceAll("src/jobs/settle.ts", "src/jobs/reconcile.ts")
    .replaceAll("Map market resolution flow", "Trace invoice webhook flow")
    .replaceAll("Review payout rounding", "Verify tax & currency rounding")
    .replaceAll("Backfill settled bets", "Backfill finalized invoices")
    .replaceAll('name: "backfill"', 'name: "invoice-backfill"')
    .replaceAll('from: "backfill"', 'from: "invoice-backfill"')
    .replaceAll('from: "payout-review"', 'from: "tax-rounding"')
    .replaceAll("Payout rounding fixed, not committed", "Currency rounding verified · 14 tests pass")
    .replaceAll("Settlement rounding is in: payouts round down to whole cents. Nothing is committed.", "Sub-cent tax rounding now matches Stripe's integer minor-unit rules in `src/invoices/totals.ts`; all 14 unit tests pass.")
    .replaceAll('from: "tray-polish"', 'from: "webhook-replay"')
    .replace(
      /The subagent tray now shows the word[\s\S]*?`cloud\/app\/subagent-tray\.css`\./,
      "Added idempotency-key deduplication in `src/webhooks/dedupe.ts` so retried `invoice.finalized` deliveries never double-credit an account.\\n\\n**Checks:** `npx vitest run src/webhooks` passes (18 of 18 tests).",
    )
    .replaceAll('name: "settle-tests"', 'name: "invoice-tests"')
    .replaceAll('name: "payout-docs"', 'name: "api-docs"')
    .replaceAll('name: "odds-feed"', 'name: "webhook-audit"');

  src = src.replace(
    'if (p === "/app" || p.startsWith("/app/")) return serveStatic(req, res, url);',
    `if (p.startsWith("/__fonts/")) {
    const f = path.join(${JSON.stringify(fontDir)}, path.basename(p));
    if (fs.existsSync(f)) {
      res.writeHead(200, { "Content-Type": f.endsWith(".css") ? "text/css" : "font/woff2", "Access-Control-Allow-Origin": "*" });
      return res.end(fs.readFileSync(f));
    }
  }
  if (p === "/app" || p.startsWith("/app/")) return serveStatic(req, res, url);`,
  );

  fs.writeFileSync(mockPath, src);
}

function statusBarHtml(kind, dark) {
  const fg = dark ? "#ffffff" : "#141413";
  const muted = dark ? "rgba(255,255,255,0.35)" : "rgba(20,20,19,0.28)";
  const bg = dark ? "#000000" : "#f9f7f2";
  if (kind === "ipad") {
    return `<div class="ios-sb ios-sb--ipad" style="background:${bg};color:${fg}">
      <div class="ios-sb-l"><span>9:41 AM</span><span style="opacity:0.55;margin-left:8px">Tue Nov 30</span></div>
      <div class="ios-sb-r">
        <svg width="16" height="12" viewBox="0 0 16 12" fill="${fg}"><rect x="0.5" y="8" width="2.4" height="3.5" rx="0.7"/><rect x="4.3" y="5.8" width="2.4" height="5.7" rx="0.7"/><rect x="8.1" y="3.3" width="2.4" height="8.2" rx="0.7"/><rect x="11.9" y="0.8" width="2.4" height="10.7" rx="0.7"/></svg>
        <svg width="15" height="11" viewBox="0 0 16 12" fill="${fg}"><path d="M8 9.6a1.5 1.5 0 1 1 0 3 1.5 1.5 0 0 1 0-3zm-3.6-2.1a5.3 5.3 0 0 1 7.2 0l-1.2 1.2a3.6 3.6 0 0 0-4.8 0L4.4 7.5zm-2.6-2.6a9 9 0 0 1 12.4 0l-1.2 1.2a7.3 7.3 0 0 0-10 0L1.8 4.9z"/></svg>
        <span style="font-size:12px;font-weight:600">100%</span>
        <svg width="25" height="12" viewBox="0 0 25 12" fill="none"><rect x="0.75" y="1" width="21" height="10" rx="2.8" stroke="${muted}" stroke-width="1.2"/><rect x="2.3" y="2.5" width="18" height="7" rx="1.5" fill="${fg}"/><path d="M23 4.2v3.6a1.6 1.6 0 0 0 0-3.6z" fill="${muted}"/></svg>
      </div>
    </div>`;
  }
  return `<div class="ios-sb ios-sb--iphone" style="background:${bg};color:${fg}">
    <div class="ios-sb-time">9:41</div>
    <div class="ios-island"></div>
    <div class="ios-sb-r">
      <svg width="17" height="12" viewBox="0 0 17 12" fill="${fg}"><rect x="0.5" y="8" width="2.6" height="3.6" rx="0.8"/><rect x="4.5" y="5.8" width="2.6" height="5.8" rx="0.8"/><rect x="8.5" y="3.3" width="2.6" height="8.3" rx="0.8"/><rect x="12.5" y="0.8" width="2.6" height="10.8" rx="0.8"/></svg>
      <svg width="16" height="12" viewBox="0 0 16 12" fill="${fg}"><path d="M8 9.4a1.5 1.5 0 1 1 0 3 1.5 1.5 0 0 1 0-3zm-3.7-2.2a5.4 5.4 0 0 1 7.4 0l-1.3 1.3a3.6 3.6 0 0 0-4.8 0L4.3 7.2zm-2.7-2.7a9.2 9.2 0 0 1 12.8 0l-1.3 1.3a7.4 7.4 0 0 0-10.2 0L1.6 4.5z"/></svg>
      <svg width="26" height="12" viewBox="0 0 26 12" fill="none"><rect x="0.75" y="0.9" width="22" height="10.2" rx="3" stroke="${muted}" stroke-width="1.2"/><rect x="2.4" y="2.5" width="18.7" height="7" rx="1.6" fill="${fg}"/><path d="M24 4.2v3.6a1.7 1.7 0 0 0 0-3.6z" fill="${muted}"/></svg>
    </div>
  </div>`;
}

function voiceScreenHtml(dev, inlinedFontsCss) {
  const isIpad = dev.kind === "ipad";
  const orbSize = isIpad ? 260 : 210;
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
${inlinedFontsCss}
* { box-sizing: border-box; margin: 0; padding: 0; }
html, body {
  width: 100%; height: 100%;
  background: #000000; color: #ffffff;
  font-family: 'Inter', -apple-system, sans-serif;
  -webkit-font-smoothing: antialiased;
  overflow: hidden; display: flex; flex-direction: column;
}
.ios-sb { display: flex; align-items: center; justify-content: space-between; width: 100%; flex: none; z-index: 20; }
.ios-sb--iphone { height: 54px; padding: 14px 26px 0 30px; position: relative; }
.ios-sb--ipad { height: 28px; padding: 4px 20px 0; font-size: 12px; font-weight: 600; }
.ios-sb-time { font-size: 16px; font-weight: 600; letter-spacing: -0.02em; }
.ios-island {
  position: absolute; left: 50%; top: 11px; transform: translateX(-50%);
  width: 108px; height: 31px; border-radius: 999px;
  background: #0b0c0f; border: 1px solid rgba(255,255,255,0.08);
}
.ios-sb-r { display: flex; align-items: center; gap: 6px; }
.top-row { display: flex; align-items: center; justify-content: space-between; padding: ${isIpad ? "18px 28px 0" : "10px 22px 0"}; }
.voice-pill {
  display: inline-flex; align-items: center; gap: 8px; padding: 7px 13px; border-radius: 999px;
  background: rgba(255,255,255,0.08); border: 1px solid rgba(255,255,255,0.10);
  font-size: 13px; font-weight: 500; color: rgba(255,255,255,0.78);
}
.voice-dot { width: 7px; height: 7px; border-radius: 50%; background: #42c6d6; box-shadow: 0 0 0 3px rgba(66,198,214,0.22); }
.close-btn {
  width: 42px; height: 42px; border-radius: 50%; background: rgba(255,255,255,0.12);
  display: flex; align-items: center; justify-content: center; color: rgba(255,255,255,0.88);
}
.center { flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center; padding: 0 ${isIpad ? "96px" : "28px"}; }
.orb-wrap { position: relative; width: ${orbSize}px; height: ${orbSize}px; display: flex; align-items: center; justify-content: center; }
.orb-glow {
  position: absolute; inset: -34%; border-radius: 50%;
  background: radial-gradient(circle, rgba(72, 162, 242, 0.52) 0%, rgba(44, 188, 208, 0.22) 42%, rgba(0,0,0,0) 72%);
  filter: blur(18px);
}
.orb-core {
  position: relative; width: 76%; height: 76%; border-radius: 50%; overflow: hidden;
  background: radial-gradient(circle at 32% 26%, #9be7f2 0%, #52b8d9 34%, #3c6ed4 72%, #24479e 100%);
  box-shadow: 0 14px 48px rgba(64, 150, 235, 0.45), inset 0 2px 22px rgba(255,255,255,0.42);
}
.status { margin-top: 28px; font-size: ${isIpad ? "16px" : "15px"}; font-weight: 500; letter-spacing: 0.01em; color: rgba(255,255,255,0.62); }
.captions { margin-top: 22px; display: flex; flex-direction: column; gap: 16px; text-align: center; max-width: ${isIpad ? "620px" : "360px"}; }
.cap-user { font-size: ${isIpad ? "18px" : "16px"}; line-height: 1.42; color: rgba(255,255,255,0.56); }
.cap-assistant { font-size: ${isIpad ? "24px" : "20px"}; font-weight: 500; line-height: 1.38; letter-spacing: -0.015em; color: #ffffff; }
.chips { margin-top: 28px; display: flex; flex-wrap: wrap; justify-content: center; gap: 8px; }
.chip {
  padding: 6px 12px; border-radius: 999px; background: rgba(255,255,255,0.07);
  border: 1px solid rgba(255,255,255,0.11); font-family: 'JetBrains Mono', monospace;
  font-size: 12px; color: rgba(255,255,255,0.72);
}
.footer { padding: 0 28px ${isIpad ? "28px" : "30px"}; text-align: center; font-size: 13px; color: rgba(255,255,255,0.42); }
.home-ind { width: 134px; height: 5px; border-radius: 999px; background: rgba(255,255,255,0.34); margin: 0 auto 9px; }
</style>
</head>
<body>
  ${statusBarHtml(dev.kind, true)}
  <div class="top-row">
    <div class="voice-pill"><span class="voice-dot"></span>Talk to Rudder · Live</div>
    <div class="close-btn">
      <svg width="16" height="16" viewBox="0 0 16 16" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M3.5 3.5l9 9M12.5 3.5l-9 9"/></svg>
    </div>
  </div>
  <div class="center">
    <div class="orb-wrap"><div class="orb-glow"></div><div class="orb-core"></div></div>
    <div class="status">Rudder · Speaking</div>
    <div class="captions">
      <div class="cap-user">“How are my agents doing, and is anything waiting on me?”</div>
      <div class="cap-assistant">“Claude finished the HTTPS preview links on rudder and is ready to merge. On billing-api, Opus has a retry queue plan ready. Say approve to start building.”</div>
    </div>
    <div class="chips">
      <span class="chip">rudder · 2 working</span>
      <span class="chip">billing-api · plan ready</span>
    </div>
  </div>
  <div class="footer">Ask what your agents are doing, or tell one what to do next.</div>
  <div class="home-ind"></div>
</body>
</html>`;
}

function cardHtml(dev, shot, screenB64, inlinedFontsCss) {
  const isIpad = dev.kind === "ipad";
  const W = dev.cardW;
  const H = dev.cardH;
  const padX = isIpad ? 128 : Math.round(W * 0.078);
  const padTop = isIpad ? 76 : Math.round(H * 0.030);
  const headFont = isIpad ? 92 : Math.round(W * 0.066);
  const subFont = isIpad ? 33 : Math.round(W * 0.0255);
  const headerBottom = isIpad ? 500 : Math.round(H * 0.214);
  const bottomMargin = isIpad ? 62 : Math.round(H * 0.022);
  const availH = H - headerBottom - bottomMargin;
  const bezelPad = isIpad ? 22 : Math.round(W * 0.015);
  const screenH = availH - bezelPad * 2;
  const screenW = Math.round(screenH * (dev.vpW / dev.vpH));
  const bezelW = screenW + bezelPad * 2;
  const bezelH = screenH + bezelPad * 2;
  const outerRadius = isIpad ? 54 : Math.round(screenW * 0.128);
  const innerRadius = outerRadius - bezelPad + 2;

  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
${inlinedFontsCss}
* { box-sizing: border-box; margin: 0; padding: 0; }
html, body {
  width: ${W}px; height: ${H}px; overflow: hidden;
  background: #fcfcfc; color: #181c22;
  font-family: 'Archivo', sans-serif; -webkit-font-smoothing: antialiased; position: relative;
}
.ruled-bg {
  position: absolute; inset: 0;
  background-image: linear-gradient(to bottom, #e5e9ef 1px, transparent 1px);
  background-size: 100% ${isIpad ? 44 : 38}px;
  -webkit-mask-image: linear-gradient(to bottom, rgba(0,0,0,0.65) 0%, rgba(0,0,0,0.35) 16%, rgba(0,0,0,0) 34%);
  mask-image: linear-gradient(to bottom, rgba(0,0,0,0.65) 0%, rgba(0,0,0,0.35) 16%, rgba(0,0,0,0) 34%);
  pointer-events: none;
}
.stage-glow {
  position: absolute; left: 50%; top: 58%; width: 86%; height: 62%;
  transform: translate(-50%, -50%);
  background: radial-gradient(closest-side, rgba(12, 106, 114, 0.075), rgba(12, 106, 114, 0));
  pointer-events: none;
}
.header { position: relative; z-index: 2; padding: ${padTop}px ${padX}px 0; }
.meta-bar {
  display: flex; align-items: center; justify-content: space-between;
  padding-bottom: ${isIpad ? 20 : 18}px; border-bottom: 2px solid #1e232a; margin-bottom: ${isIpad ? 34 : 32}px;
}
.brand {
  display: inline-flex; align-items: center; gap: ${isIpad ? 14 : 12}px;
  font-family: 'Archivo', sans-serif; font-weight: 600;
  font-size: ${isIpad ? 30 : Math.round(W * 0.0235)}px; letter-spacing: -0.02em; color: #181c22;
}
.brand svg { width: ${isIpad ? 38 : Math.round(W * 0.030)}px; height: ${isIpad ? 38 : Math.round(W * 0.030)}px; display: block; }
.eyebrow {
  font-family: 'JetBrains Mono', monospace; font-weight: 500;
  font-size: ${isIpad ? 24 : Math.round(W * 0.019)}px; letter-spacing: 0.06em; color: #0c6a72;
}
h1 { font-family: 'Archivo', sans-serif; font-weight: 600; font-size: ${headFont}px; line-height: 1.04; letter-spacing: -0.034em; color: #171b21; }
h1 .accent { color: #0c6a72; display: block; }
.sub {
  margin-top: ${isIpad ? 18 : 16}px; font-family: 'Inter', sans-serif; font-weight: 450;
  font-size: ${subFont}px; line-height: 1.35; letter-spacing: -0.012em; color: #4f5765;
}
.device-stage { position: absolute; left: 50%; top: ${headerBottom}px; transform: translateX(-50%); width: ${bezelW}px; height: ${bezelH}px; z-index: 3; }
.bezel {
  width: 100%; height: 100%; padding: ${bezelPad}px; border-radius: ${outerRadius}px;
  background: linear-gradient(160deg, #272b33 0%, #15181d 42%, #0e1014 100%);
  box-shadow:
    0 2px 4px rgba(15, 20, 28, 0.08),
    0 36px 84px -20px rgba(15, 20, 28, 0.34),
    inset 0 0 0 2px rgba(255, 255, 255, 0.18),
    inset 0 0 0 4px #0b0d10;
  position: relative;
}
.screen {
  width: 100%; height: 100%; border-radius: ${innerRadius}px; overflow: hidden;
  background: ${shot.darkScreen ? "#000000" : "#f9f7f2"}; box-shadow: inset 0 0 0 1px rgba(0,0,0,0.12);
}
.screen img { width: 100%; height: 100%; object-fit: cover; display: block; }
</style>
</head>
<body>
  <div class="ruled-bg"></div>
  <div class="stage-glow"></div>
  <header class="header">
    <div class="meta-bar">
      <span class="brand">${HELM_SVG}<span>Rudder</span></span>
      <span class="eyebrow">${shot.tag}</span>
    </div>
    <h1>${shot.line1}<span class="accent">${shot.line2}</span></h1>
    <p class="sub">${shot.sub}</p>
  </header>
  <div class="device-stage">
    <div class="bezel">
      <div class="screen"><img src="data:image/png;base64,${screenB64}" alt="" /></div>
    </div>
  </div>
</body>
</html>`;
}

async function captureDeviceScreens(browser, dev, rawDir, inlinedFontsCss) {
  const outDir = path.join(rawDir, dev.set);
  fs.mkdirSync(outDir, { recursive: true });
  const isIphone = dev.kind === "iphone";
  const topInset = isIphone ? 54 : 28;
  const botInset = isIphone ? 20 : 12;

  const context = await browser.newContext({
    viewport: { width: dev.vpW, height: dev.vpH },
    deviceScaleFactor: dev.dpr,
    isMobile: isIphone,
    hasTouch: true,
    colorScheme: "light",
    serviceWorkers: "block",
  });

  await context.addInitScript(({ topInset, botInset, sbHtml }) => {
    window.RUDDER_NATIVE = Object.freeze({
      token: "rdr_simulator",
      platform: "ios",
      version: "5.1.14",
      attachments: "1",
      picker: "1",
      login: "1",
      voice: "1",
      digest: "1",
    });
    try {
      localStorage.setItem("rudder.token", JSON.stringify("rdr_simulator"));
      localStorage.setItem("rudder.tour.done", "1");
      localStorage.setItem("rudder.setup.dismissed", "1");
    } catch {}
    document.addEventListener("DOMContentLoaded", () => {
      const link = document.createElement("link");
      link.rel = "stylesheet";
      link.href = "/__fonts/local-fonts.css";
      document.head.appendChild(link);

      const style = document.createElement("style");
      style.textContent = `
        :root { --safe-top: ${topInset}px !important; --safe-bottom: ${botInset}px !important; }
        body, button, input, textarea, select { font-family: 'Inter', -apple-system, BlinkMacSystemFont, sans-serif !important; -webkit-font-smoothing: antialiased; }
        code, pre, .mono, .cm-content, .ask-pre { font-family: 'JetBrains Mono', ui-monospace, monospace !important; }
        .shell, .app-shell { padding-top: ${topInset}px !important; }
        .ios-sb { position: fixed; top: 0; left: 0; right: 0; z-index: 99999; display: flex; align-items: center; justify-content: space-between; pointer-events: none; }
        .ios-sb--iphone { height: 54px; padding: 14px 26px 0 30px; }
        .ios-sb--ipad { height: 28px; padding: 4px 20px 0; font-size: 12px; font-weight: 600; border-bottom: 1px solid rgba(0,0,0,0.05); }
        .ios-sb-time { font-size: 16px; font-weight: 600; letter-spacing: -0.02em; }
        .ios-island { position: absolute; left: 50%; top: 11px; transform: translateX(-50%); width: 108px; height: 31px; border-radius: 999px; background: #000000; }
        .ios-sb-r { display: flex; align-items: center; gap: 6px; }
        .ios-home-ind { position: fixed; bottom: 7px; left: 50%; transform: translateX(-50%); width: 134px; height: 5px; border-radius: 999px; background: rgba(20, 20, 19, 0.24); z-index: 99999; pointer-events: none; }
      `;
      document.head.appendChild(style);
      const sbWrap = document.createElement("div");
      sbWrap.innerHTML = sbHtml;
      document.body.appendChild(sbWrap.firstElementChild);
      const hi = document.createElement("div");
      hi.className = "ios-home-ind";
      document.body.appendChild(hi);
    });
  }, { topInset, botInset, sbHtml: statusBarHtml(dev.kind, false) });

  const page = await context.newPage();
  const dismissOverlays = async () => {
    await page.locator(".tr-skip").click({ timeout: 800 }).catch(() => {});
    await page.locator("button[aria-label='Close setup']").click({ timeout: 500 }).catch(() => {});
  };

  await page.goto(`${BASE}/app`, { waitUntil: "networkidle" });
  await page.waitForTimeout(1200);
  await dismissOverlays();
  await page.screenshot({ path: path.join(outDir, "overview.png") });

  await page.goto(`${BASE}/app/p/wsp_rudder/a/run_q1`, { waitUntil: "networkidle" });
  await page.waitForTimeout(1200);
  await dismissOverlays();
  await page.evaluate(() => {
    const boxes = [...document.querySelectorAll(".ask-card input[type=checkbox]")];
    if (boxes[0]) boxes[0].click();
    if (boxes[1]) boxes[1].click();
    const scroller = document.querySelector(".messages, .chat-scroll");
    if (scroller) scroller.scrollTop = scroller.scrollHeight;
  });
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(outDir, "question.png") });

  await page.goto(`${BASE}/app/p/wsp_wager/a/run_p1`, { waitUntil: "networkidle" });
  await page.waitForTimeout(1400);
  await dismissOverlays();
  await page.evaluate(() => {
    const scroller = document.querySelector(".messages, .chat-scroll");
    if (scroller) scroller.scrollTop = scroller.scrollHeight;
  });
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(outDir, "plan.png") });

  await page.goto(`${BASE}/app/p/wsp_rudder`, { waitUntil: "networkidle" });
  await page.waitForTimeout(1200);
  await dismissOverlays();
  await page.locator(".composer .model-chip:visible, .model-chip:visible").last().click({ timeout: 3000 }).catch(() => {});
  await page.waitForTimeout(1200);
  await page.screenshot({ path: path.join(outDir, "harnesses.png") });

  await page.goto(`${BASE}/app/p/wsp_wager/a/run_b1`, { waitUntil: "networkidle" });
  await page.waitForTimeout(1500);
  await dismissOverlays();
  await page.locator(".sat-btn:visible").first().click({ timeout: 2000 }).catch(() => {});
  await page.waitForTimeout(700);
  await page.screenshot({ path: path.join(outDir, "workspace.png") });

  const voicePage = await context.newPage();
  await voicePage.setContent(voiceScreenHtml(dev, inlinedFontsCss), { waitUntil: "load" });
  await voicePage.waitForTimeout(400);
  await voicePage.screenshot({ path: path.join(outDir, "voice.png") });
  await voicePage.close();

  await context.close();
}

async function waitServer(url, tries = 60) {
  for (let i = 0; i < tries; i += 1) {
    try {
      const r = await fetch(url);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Mock server did not start at ${url}`);
}

async function main() {
  const { chromium } = await import(process.env.PLAYWRIGHT || "playwright");
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-appstore-shots-"));
  const fontDir = path.join(workDir, "fonts");
  const rawDir = path.join(workDir, "raw");
  const mockPath = path.join(workDir, "store-mock.mjs");

  let mock;
  try {
    const inlinedFontsCss = await prepareFonts(fontDir);
    buildStoreMock(mockPath, fontDir);
    mock = spawn(process.execPath, [mockPath], { env: { ...process.env, PORT: String(PORT) }, stdio: ["ignore", "pipe", "pipe"] });
    await waitServer(`${BASE}/app`);

    const browser = await chromium.launch({
      executablePath: process.env.CHROMIUM || undefined,
      args: ["--no-sandbox", "--font-render-hinting=none"],
    });

    for (const dev of DEVICES) {
      await captureDeviceScreens(browser, dev, rawDir, inlinedFontsCss);
      const destDir = path.join(OUT_ROOT, dev.set);
      fs.mkdirSync(destDir, { recursive: true });
      for (const old of fs.readdirSync(destDir)) {
        if (/\.(png|jpe?g)$/i.test(old)) fs.unlinkSync(path.join(destDir, old));
      }
      const cardContext = await browser.newContext({ viewport: { width: dev.cardW, height: dev.cardH }, deviceScaleFactor: 1 });
      const cardPage = await cardContext.newPage();
      for (const shot of SHOTS) {
        const rawPng = fs.readFileSync(path.join(rawDir, dev.set, `${shot.key}.png`)).toString("base64");
        await cardPage.setContent(cardHtml(dev, shot, rawPng, inlinedFontsCss), { waitUntil: "load" });
        await cardPage.waitForTimeout(150);
        await cardPage.screenshot({ path: path.join(destDir, shot.file), type: "jpeg", quality: 95 });
        console.log(`${dev.set}/${shot.file}`);
      }
      await cardContext.close();
    }
    await browser.close();
  } finally {
    if (mock) mock.kill("SIGTERM");
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
