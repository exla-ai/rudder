#!/usr/bin/env node
// Render the App Store gallery with the current cloud UI, demo projects
// and a voice preview modeled on ios/App/VoiceView.swift.
//   npm --prefix cloud ci && npm --prefix cloud run build
//   PLAYWRIGHT=/path/to/playwright CHROMIUM=/path/to/chrome node ios/scripts/render-screenshots.mjs
//
// PLAYWRIGHT and CHROMIUM default to "playwright" and Playwright's bundled
// Chromium, matching scripts/phone-qa.mjs.
import { spawn } from "node:child_process";
import fs from "node:fs";
import { once } from "node:events";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const OUT_ROOT = path.join(ROOT, "ios/appstore/screenshots");
const HELM_SVG = fs.readFileSync(path.join(ROOT, "site/favicon.svg"), "utf8");
const PORT = Number(process.env.PORT || 4399);
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version;
const BASE = `http://127.0.0.1:${PORT}`;

const DEVICES = [
  { set: "APP_IPHONE_67", kind: "iphone", cardW: 1320, cardH: 2868, vpW: 440, vpH: 956, dpr: 3 },
  { set: "APP_IPHONE_61", kind: "iphone", cardW: 1206, cardH: 2622, vpW: 402, vpH: 874, dpr: 3 },
  { set: "APP_IPAD_PRO_3GEN_129", kind: "ipad", cardW: 2064, cardH: 2752, vpW: 1032, vpH: 1376, dpr: 2 },
];

// Only the first image carries a headline. Let the app fill every other frame.
const SHOTS = [
  ["overview", "01-overview.jpg"],
  ["voice", "02-voice.jpg"],
  ["question", "03-needs-you.jpg"],
  ["changes", "04-changes.jpg"],
  ["plan", "05-plans.jpg"],
  ["harnesses", "06-models.jpg"],
];

async function prepareFonts(fontDir) {
  fs.mkdirSync(fontDir, { recursive: true });
  const res = await fetch(
    "https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500;600&display=swap",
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
    .replaceAll("viraat@example.com", "alex@example.com")
    .replaceAll("viraat.personal@example.com", "alex@example.com")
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
  "# Retry failed payments",
  "",
  "## When a payment fails",
  "1. Log the invoice and error.",
  "2. Retry after 5, 15 and 60 minutes.",
  "3. Stop if the bank declines the card.",
  "",
  "## Prevent double charges",
  "Reuse the same payment ID. Test duplicate events and timeouts.",
].join("\\n");

const projects = [
  {
    workspaceId: "wsp_rudder", name: "rudder", repo: "exla-ai/rudder", ref: "main", status: "running", failureReason: null,
    dashboard: "running", clients: 1, lastActivityAt: iso(T0 - 1 * MIN),
    warm: { status: "ready", key: "11eec25736c0", commit: "11eec25736c07beeba277325b1be8424e6926d6a", layers: 3, maxLayers: 8, builtAt: iso(T0 - 14 * MIN), forkCount: 5 },
    agents: [
      agent({
        id: "run_q1", title: "Digest", task: "Build a morning digest",
        status: "waiting", backend: "claude", model: "opus", effort: "high", phase: "question",
        needsYou: true, reason: "question",
        asks: [{
          id: "ask_q1", kind: "question", tool: "AskUserQuestion",
          input: {
            questions: [{
              header: "Morning digest",
              question: "What should I include in your morning digest?",
              multiSelect: true,
              options: [
                { label: "Questions", description: "Decisions that need your input." },
                { label: "Completed work", description: "Changes ready for review." },
                { label: "In progress", description: "Tasks still running overnight." },
              ],
            }],
          },
        }],
        workspaceMode: { kind: "overlay-fork", snapshotKey: "11eec25736c0", layers: 3 },
        updatedAt: T0 - 2 * MIN,
        lastMessage: "What should I include in your morning digest?",
      }),
      agent({
        id: "run_a1", title: "Speed up search", task: "Add sliding-window rate limits per API key and IP",
        status: "working", backend: "claude", model: "opus", effort: "high", mode: "main",
        workspaceMode: { kind: "overlay-fork", snapshotKey: "11eec25736c0", layers: 3 },
        updatedAt: T0 - 1 * MIN,
        lastMessage: "Testing instant search across 10,000 chats.",
      }),
      agent({
        id: "run_a2", title: "Test keyboard shortcuts", task: "Stabilize the e2e chord tests",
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
        id: "run_a7", title: "Live previews", task: "Map listening ports on the cloud machine to HTTPS links",
        status: "working", backend: "codex", model: "gpt-6.1-sol", nodeId: "n1", planId: "plan_1",
        updatedAt: T0 - 2 * MIN,
        lastMessage: "Two agents are checking previews on mobile and desktop.",
      }),
      agent({
        id: "run_a3", title: "Startup", task: "Expose dev servers over tailnet https",
        status: "review", needsYou: false, reason: "review", backend: "claude", model: "sonnet", nodeId: "n2", planId: "plan_1",
        workspaceMode: { kind: "overlay-fork", snapshotKey: "de4609ec9c06", layers: 2 },
        updatedAt: T0 - 14 * MIN,
        lastMessage: "Workers now wait for the connection. All checks passed.",
      }),
      agent({
        id: "run_ag1", title: "Shrink app downloads", task: "Split CodeMirror and markdown chunks",
        status: "done", backend: "antigravity", model: "gemini-3.1-pro",
        updatedAt: T0 - 45 * MIN,
        lastMessage: "The initial download is 66% smaller.",
      }),
    ],
    closed: [],
    ports: [],
  },
  {
    workspaceId: "wsp_wager", name: "pay", repo: "exla-ai/pay", ref: "main", status: "running", failureReason: null,
    dashboard: "running", clients: 1, lastActivityAt: iso(T0 - 3 * MIN),
    warm: { status: "ready", key: "5534bd3ca103", commit: "5534bd3ca103fea927302f18943a36734399a0e1", layers: 4, maxLayers: 8, builtAt: iso(T0 - 28 * MIN), forkCount: 4 },
    agents: [
      agent({
        id: "run_p1", title: "Retries", task: "Retry failed payments safely",
        status: "waiting", backend: "claude", model: "opus", effort: "high", phase: "plan",
        needsYou: true, reason: "plan",
        asks: [{ id: "ask_p1", kind: "plan", tool: "ExitPlanMode", input: { plan: PLAN_MD } }],
        updatedAt: T0 - 3 * MIN,
        lastMessage: "The payment retry plan is ready for review.",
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
    ports: [],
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
  const txHook = "if (!transcripts.has(run) && SUBAGENT_DEMO.has(run))";
  if (!src.includes(txHook)) throw new Error("dev-mock.mjs transcript hook changed");
  src = src.replace(txHook, `if (!transcripts.has(run) && run === "run_q1") {
    const t0 = a.createdAt;
    transcripts.set(run, [
      { id: "q_u1", role: "user", ts: t0, text: "Give me a morning recap of my agents." },
      { id: "q_a1", role: "assistant", ts: t0 + 12000, text: "I’ll link each update to its chat." },
    ]);
  }
  if (!transcripts.has(run) && run === "run_a3") {
    transcripts.set(run, [
      { id: "d_u1", role: "user", ts: a.createdAt, text: "Give workers more time to start on a cold machine." },
      { id: "d_a1", role: "assistant", ts: a.createdAt + 12000, text: "I raised the timeout from 5 to 30 seconds and added a test for slow starts. All checks passed." },
    ]);
  }
  if (!transcripts.has(run) && run === "run_p1") {
    const t0 = a.createdAt;
    transcripts.set(run, [
      { id: "p_u1", role: "user", ts: t0, text: "How should we retry payments?" },
      { id: "p_t1", role: "tool", ts: t0 + 5000, text: "", tool: { name: "Read", input: "src/db/schema.sql", output: "CREATE TABLE webhook_endpoints (id TEXT PRIMARY KEY, url TEXT NOT NULL, secret TEXT NOT NULL);", isError: false } },
      { id: "p_t2", role: "tool", ts: t0 + 9000, text: "", tool: { name: "Read", input: "src/webhooks/deliver.ts", output: "export async function deliverEvent(endpoint: Endpoint, payload: string) {", isError: false } },
    ]);
  }
  ` + txHook);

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
  const orbSize = 220;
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
.top-row { display: flex; align-items: center; justify-content: flex-end; padding: 8px 20px 0; }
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
  background: radial-gradient(circle at 35% 30%, #ffffff59, transparent 90px), conic-gradient(from 64deg, #4a7ad9, #5cc7db, #4a7ad9);
  box-shadow: 0 14px 48px rgba(64, 150, 235, 0.45), inset 0 2px 22px rgba(255,255,255,0.42);
}
.status { margin-top: 28px; font-size: ${isIpad ? "16px" : "15px"}; font-weight: 500; letter-spacing: 0.01em; color: rgba(255,255,255,0.62); }
.captions { margin-top: 22px; display: flex; flex-direction: column; gap: 16px; text-align: center; max-width: ${isIpad ? "620px" : "360px"}; }
.cap-user { font-size: ${isIpad ? "18px" : "16px"}; line-height: 1.42; color: rgba(255,255,255,0.56); }
.cap-assistant { font-size: ${isIpad ? "24px" : "20px"}; font-weight: 500; line-height: 1.38; letter-spacing: -0.015em; color: #ffffff; }
.footer { padding: 0 28px ${isIpad ? "28px" : "30px"}; text-align: center; font-size: 13px; color: rgba(255,255,255,0.42); }
.home-ind { width: 134px; height: 5px; border-radius: 999px; background: rgba(255,255,255,0.34); margin: 0 auto 9px; }
</style>
</head>
<body>
  ${statusBarHtml(dev.kind, true)}
  <div class="top-row">
    <div class="close-btn">
      <svg width="16" height="16" viewBox="0 0 16 16" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M3.5 3.5l9 9M12.5 3.5l-9 9"/></svg>
    </div>
  </div>
  <div class="center">
    <div class="orb-wrap"><div class="orb-glow"></div><div class="orb-core"></div></div>
    <div class="status">Rudder</div>
    <div class="captions">
      <div class="cap-user">What needs my attention?</div>
      <div class="cap-assistant">Claude has a question about your morning digest. The billing plan is ready for review.</div>
    </div>
  </div>
  <div class="footer">Ask what your agents are doing, or tell one what to do next.</div>
  <div class="home-ind"></div>
</body>
</html>`;
}

function cardHtml(dev, key, png, fonts) {
  const ipad = dev.kind === "ipad";
  const device = ipad ? "iPad" : "phone";
  const screen = `<img width="${dev.cardW}" height="${dev.cardH}" src="data:image/png;base64,${png}">`;
  if (key !== "overview") return `<!doctype html><style>body{margin:0}</style>${screen}`;
  return `<!doctype html>
<style>
${fonts}
body { margin:0; height:100vh; overflow:hidden; text-align:center; color:#fcfdff;
  background:radial-gradient(ellipse 84% 64% at 50% 75%, #829bff, #3d5ae2 62%, #152961 100%); }
header { display:flex; align-items:center; justify-content:center; gap:.75vw;
  margin-top:3.6vh; font:600 ${ipad ? 2.55 : 3.8}vw Inter; letter-spacing:-.05em; }
header svg { width:1.27em; height:1.27em; }
h1 { margin:2.2vh 0 ${ipad ? 3.7 : 6.9}vh; font:700 ${ipad ? 6.4 : 10}vw/1.03 Inter; letter-spacing:-.065em; }
main { margin:auto; width:${ipad ? 92 : 93}vw; overflow:hidden; background:black;
  border:1.32vw solid #101119; border-radius:${ipad ? 4 : 12}vw;
  box-shadow:0 0 0 .24vw #9aa5bd, 0 2vw 7vw #07113a66; }
img { display:block; width:100%; height:auto; }
</style>
<header>${HELM_SVG}Rudder</header>
<h1>Run coding agents<br>from your ${device}.</h1>
<main>${screen}</main>`;
}

async function captureDeviceScreens(browser, dev, rawDir, inlinedFontsCss) {
  const outDir = path.join(rawDir, dev.set);
  fs.mkdirSync(outDir, { recursive: true });
  const isIphone = dev.kind === "iphone";
  const topInset = isIphone ? 54 : 28;
  const botInset = isIphone ? 24 : 15;

  const context = await browser.newContext({
    viewport: { width: dev.vpW, height: dev.vpH },
    deviceScaleFactor: dev.dpr,
    isMobile: isIphone,
    hasTouch: true,
    colorScheme: "light",
    serviceWorkers: "block",
  });

  await context.addInitScript(({ topInset, botInset, sbHtml, version }) => {
    window.RUDDER_NATIVE = Object.freeze({
      token: "rdr_simulator",
      platform: "ios",
      version,
      attachments: "1",
      picker: "1",
      login: "1",
      voice: "1",
      digest: "1",
    });
    localStorage.setItem("rudder.token", JSON.stringify("rdr_simulator"));
    localStorage.setItem("rudder.projectArtifactsOpen.wsp_rudder", "false");
    document.addEventListener("DOMContentLoaded", () => {
      const link = document.createElement("link");
      link.rel = "stylesheet";
      link.href = "/__fonts/local-fonts.css";
      document.head.appendChild(link);

      const style = document.createElement("style");
      style.textContent = `
        body, button, input, textarea, select { font-family: 'Inter', -apple-system, BlinkMacSystemFont, sans-serif !important; -webkit-font-smoothing: antialiased; }
        code, pre, .mono, .cm-content, .ask-pre { font-family: 'JetBrains Mono', ui-monospace, monospace !important; }
        .shell, .app-shell { padding-top: ${topInset}px !important; padding-bottom: ${botInset}px !important; }
        .side-sheet { --sat: ${topInset}px; --sab: ${botInset}px; }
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
  }, { topInset, botInset, version: VERSION, sbHtml: statusBarHtml(dev.kind, false) });

  const page = await context.newPage();
  page.setDefaultTimeout(5500);
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error));
  const dismissOverlays = async () => {
    const skip = page.locator(".tr-skip");
    if (await skip.isVisible()) await skip.click();
    const setup = page.locator("button[aria-label='Close setup']");
    if (await setup.isVisible()) await setup.click();
  };

  await page.goto(`${BASE}/app/p/wsp_rudder`, { waitUntil: "networkidle" });
  await page.waitForTimeout(1200);
  await dismissOverlays();
  await page.getByText("Speed up search", { exact: true }).last().waitFor();
  await page.screenshot({ path: path.join(outDir, "overview.png") });

  await page.goto(`${BASE}/app/p/wsp_rudder/a/run_q1`, { waitUntil: "networkidle" });
  await page.waitForTimeout(1200);
  await dismissOverlays();
  await page.evaluate(() => {
    const boxes = document.querySelectorAll(".ask-card input[type=checkbox]");
    boxes[0].click();
    boxes[1].click();
    const scroller = document.querySelector(".messages, .chat-scroll");
    if (scroller) scroller.scrollTop = scroller.scrollHeight;
  });
  await page.waitForTimeout(400);
  await page.locator(".ask-card input:checked").first().waitFor({ state: "attached" });
  await page.screenshot({ path: path.join(outDir, "question.png") });

  await page.goto(`${BASE}/app/p/wsp_wager/a/run_p1`, { waitUntil: "networkidle" });
  await page.waitForTimeout(1400);
  await dismissOverlays();
  await page.evaluate(() => {
    const scroller = document.querySelector(".messages, .chat-scroll");
    if (scroller) scroller.scrollTop = scroller.scrollHeight;
  });
  await page.waitForTimeout(400);
  await page.getByRole("button", { name: "Read the full plan" }).waitFor();
  await page.screenshot({ path: path.join(outDir, "plan.png") });

  await page.goto(`${BASE}/app/p/wsp_rudder`, { waitUntil: "networkidle" });
  await page.waitForTimeout(1200);
  await dismissOverlays();
  await page.locator(".model-chip:not(.effort-chip,.uf-chip):visible").last().click({ timeout: 4000 });
  await page.getByText("Model for new agents", { exact: true }).waitFor();
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(outDir, "harnesses.png") });

  // Short lines keep the whole patch readable on the smallest display.
  await page.route("**/api/app/diff?**", async (route) => {
    const response = await route.fetch();
    const data = await response.json();
    const [worker, test] = data.files;
    worker.path = "src/start.ts";
    test.path = "tests/start.ts";
    const code = [
      "async function start() {",
      "  const limit = 5000;",
      "  await connect(limit);",
      "  const limit = 30_000;",
      "  await connect(limit);",
      "  log('Worker online');",
      "}",
    ];
    const hunk = worker.hunks[0];
    hunk.header = "@@ -41,4 +41,5 @@";
    hunk.context = "";
    hunk.oldCount = 4;
    hunk.newCount = 5;
    hunk.lines.forEach((line, i) => { line.text = code[i]; });
    test.hunks[0].lines[0].text = "await boot({ delay: 6000 });";
    test.hunks[0].lines[1].text = "assert(worker.online);";
    await route.fulfill({ response, json: data });
  });
  await page.goto(`${BASE}/app/p/wsp_rudder/a/run_a3`, { waitUntil: "networkidle" });
  await page.locator(".df-toggle").last().evaluate((button) => button.click());
  await page.getByText("src/start.ts", { exact: true }).first().waitFor();
  await page.locator(".df-add-cmt[aria-label='Comment on line 42']").last().evaluate((button) => button.click());
  await page.locator(".df-cmt-ta").fill("Can we make the timeout configurable for slower machines?");
  await page.locator(".df-cmt-editor [data-act=save]").click();
  await page.locator(".df-review-send").waitFor();
  const panel = await page.locator(".df-head").boundingBox();
  if (!panel || panel.y < topInset) throw new Error("Status bar covers the Changes header");
  await page.mouse.move(0, 0);
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(outDir, "changes.png") });

  const voicePage = await context.newPage();
  await voicePage.setContent(voiceScreenHtml(dev, inlinedFontsCss), { waitUntil: "load" });
  await voicePage.waitForTimeout(400);
  await voicePage.screenshot({ path: path.join(outDir, "voice.png") });
  await voicePage.close();

  await context.close();
  if (pageErrors.length) throw new AggregateError(pageErrors, dev.set);
}

async function main() {
  const { chromium } = await import(process.env.PLAYWRIGHT || "playwright");
  // Keep the fixture next to app/ so dev-mock imports the built cloud modules.
  const workDir = fs.mkdtempSync(path.join(ROOT, "cloud/.store-"));
  const fontDir = path.join(workDir, "fonts");
  const rawDir = path.join(workDir, "raw");
  const mockPath = path.join(workDir, "store-mock.mjs");

  let mock, browser;
  try {
    const inlinedFontsCss = await prepareFonts(fontDir);
    buildStoreMock(mockPath, fontDir);
    mock = spawn(process.execPath, [mockPath], {
      env: { PORT: String(PORT), MOCK_HOST: "127.0.0.1", PATH: process.env.PATH },
      stdio: ["ignore", "pipe", "inherit"],
    });
    await Promise.race([
      once(mock.stdout, "data"),
      once(mock, "exit").then(([code]) => { throw new Error(`Screenshot server exited (${code})`); }),
    ]);

    browser = await chromium.launch({
      executablePath: process.env.CHROMIUM || undefined,
      args: ["--no-sandbox", "--font-render-hinting=none"],
    });

    await Promise.all(DEVICES.map(async (dev) => {
      await captureDeviceScreens(browser, dev, rawDir, inlinedFontsCss);
      const destDir = path.join(workDir, "gallery", dev.set);
      fs.mkdirSync(destDir, { recursive: true });
      const cardContext = await browser.newContext({ viewport: { width: dev.cardW, height: dev.cardH }, deviceScaleFactor: 1 });
      const cardPage = await cardContext.newPage();
      for (const [key, file] of SHOTS) {
        const rawPng = fs.readFileSync(path.join(rawDir, dev.set, `${key}.png`)).toString("base64");
        await cardPage.setContent(cardHtml(dev, key, rawPng, inlinedFontsCss), { waitUntil: "load" });
        await cardPage.evaluate(() => document.fonts.ready);
        await cardPage.screenshot({ path: path.join(destDir, file), type: "jpeg", quality: 95 });
        console.log(`${dev.set}/${file}`);
      }
      await cardContext.close();
    }));

    // Publish only after all three sets have rendered.
    for (const { set } of DEVICES) {
      const dir = path.join(OUT_ROOT, set);
      fs.mkdirSync(dir, { recursive: true });
      for (const old of fs.readdirSync(dir)) {
        if (/\.(png|jpe?g)$/i.test(old)) fs.unlinkSync(path.join(dir, old));
      }
      fs.cpSync(path.join(workDir, "gallery", set), dir, { recursive: true });
    }
  } finally {
    await browser?.close();
    if (mock) mock.kill("SIGTERM");
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
