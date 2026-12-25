// The Rudder browser: one Chrome per home that every agent harness drives
// through the rudder_browser MCP server, and that the user watches and takes
// over in its live view.
//
// - Chrome runs headless on a profile kept on the volume, so sign-ins last
//   across restarts. It starts when an agent or a viewer first needs it and
//   stops after IDLE_MS with neither attached.
// - Agents: one Playwright MCP server (streamable HTTP on MCP_PORT) reaches
//   Claude Code, Codex, Antigravity and OpenCode through the MCP hub
//   (mcp-hub.mjs builtins). Each agent session gets its own isolated context,
//   a clean window, seeded with the profile's cookies (storage-state.json),
//   so agents never share a tab and see the sites the user signed in to.
// - Live view (VIEW_PORT, served on the tailnet): every tab, agents'
//   included, as a screencast the user can click and type into. Tabs opened
//   there belong to the profile, so a sign-in there reaches every agent's
//   next session.
// - Chrome's own DevTools port stays private: CDP_PORT is a loopback proxy
//   that starts Chrome on first use and counts who is attached.

import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import net from "node:net";
import { spawn } from "node:child_process";
import WebSocket, { WebSocketServer } from "ws";
import { runTailnetCommand } from "./tailscale-previews.mjs";
import { writeFileAtomic } from "./utils.mjs";

export const BROWSER_SERVER = "rudder_browser";
export const CDP_PORT = 47392;
export const VIEW_PORT = 47393;
export const MCP_PORT = 47394;
// Chrome stops after this long with no agent session or viewer attached.
const IDLE_MS = 10 * 60_000;
// Playwright MCP closes an agent's window after this long without a tool call.
const SESSION_IDLE_MS = 15 * 60_000;
const COOKIE_SYNC_MS = 30_000;
const START_MS = 20_000;
const MCP_RESTART_MS = 5_000;
const OUTPUT_MAX_BYTES = 512 * 1024 * 1024;
// Frames of the live view sent but not yet known to have arrived.
const FRAMES_ON_THE_WAY = 2;
const WINDOW = { width: 1280, height: 860 };

export const BROWSER_INSTRUCTIONS = [
  "A real Chrome on this Rudder machine, shared by every agent. Each session gets its own clean window with the user's sign-ins.",
  "Use it to check web pages and apps you build or change, including servers on this machine's localhost: open the page, click through the change and look at a screenshot before you call UI work done.",
  "The user can watch and take over in the Rudder app under Previews, Agent browser.",
].join(" ");

/** Chrome from the image's one Playwright Chromium build. */
export function chromeExecutable(browsersDir) {
  let names;
  try {
    names = fs.readdirSync(browsersDir);
  } catch (error) {
    if (error.code === "ENOENT") throw new Error(`No Chrome for the Rudder browser: ${browsersDir} is missing`);
    throw error;
  }
  const builds = names.filter((name) => /^chromium-\d+$/.test(name));
  if (builds.length !== 1) throw new Error(`${browsersDir} must hold one chromium-<build>, not ${builds.length}`);
  return path.join(browsersDir, builds[0], "chrome-linux64", "chrome");
}

/** The default profile's cookies as a Playwright storage state. Partitioned cookies stay in Chrome. */
export function storageState(cookies) {
  return {
    cookies: cookies.filter((c) => !c.partitionKey).map((c) => ({
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path,
      expires: c.session ? -1 : c.expires,
      httpOnly: c.httpOnly,
      secure: c.secure,
      sameSite: c.sameSite ?? "Lax",
    })),
    origins: [],
  };
}

/** Whether a Tailscale-User-Login header names a user of this tailnet: a domain, or one login for a personal tailnet. */
export function tailnetMember(login, tailnetName) {
  if (!login || !tailnetName) return false;
  return tailnetName.includes("@") ? login === tailnetName : login.endsWith(`@${tailnetName}`);
}

// One CDP connection: call() waits for the answer, send() does not
// (headless Chrome holds input for a tab until it is the active one).
async function cdpConnect(port) {
  const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(5_000) });
  if (!res.ok) throw new Error(`Chrome answered ${res.status} for its version`);
  const { webSocketDebuggerUrl } = await res.json();
  const ws = new WebSocket(webSocketDebuggerUrl, { perMessageDeflate: false, maxPayload: 256 * 1024 * 1024 });
  await new Promise((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });
  let next = 1;
  const pending = new Map();
  const listeners = new Set();
  ws.on("message", (raw) => {
    const msg = JSON.parse(String(raw));
    if (msg.id) {
      const call = pending.get(msg.id);
      if (!call) return;
      pending.delete(msg.id);
      if (msg.error) call.reject(new Error(msg.error.message));
      else call.resolve(msg.result ?? {});
    } else {
      for (const listener of listeners) listener(msg);
    }
  });
  ws.on("close", () => {
    for (const call of pending.values()) call.reject(new Error("Chrome closed the connection"));
    pending.clear();
  });
  ws.on("error", () => {});
  const write = (method, params, sessionId) => {
    const id = next++;
    ws.send(JSON.stringify({ id, method, params: params ?? {}, ...(sessionId ? { sessionId } : {}) }));
    return id;
  };
  return {
    call: (method, params, sessionId) => new Promise((resolve, reject) => {
      if (ws.readyState !== WebSocket.OPEN) return reject(new Error("Chrome closed the connection"));
      pending.set(write(method, params, sessionId), { resolve, reject });
    }),
    send: (method, params, sessionId) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      pending.set(write(method, params, sessionId), { resolve: () => {}, reject: () => {} });
    },
    onEvent: (listener) => listeners.add(listener),
    onClose: (listener) => ws.on("close", listener),
    close: () => ws.close(),
  };
}

function isChromeFor(pid, profile) {
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").includes(`--user-data-dir=${profile}`);
  } catch {
    return false;
  }
}

// A Chrome left on this profile by an earlier supervisor holds its lock.
async function stopLeftover(profile, log) {
  let lock;
  try {
    lock = fs.readlinkSync(path.join(profile, "SingletonLock"));
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  const pid = Number(/-(\d+)$/.exec(lock)?.[1]);
  if (!pid || !isChromeFor(pid, profile)) return;
  log(`browser: stopping the Chrome an earlier supervisor left (pid ${pid})`);
  process.kill(pid, "SIGTERM");
  for (let i = 0; i < 50 && isChromeFor(pid, profile); i++) await new Promise((r) => setTimeout(r, 100));
  if (isChromeFor(pid, profile)) process.kill(pid, "SIGKILL");
}

function tail(file, lines = 3) {
  try {
    return fs.readFileSync(file, "utf8").trim().split("\n").slice(-lines).join(" ").slice(0, 400);
  } catch {
    return "";
  }
}

export function createBrowser({ dir, browsersDir, workerDir, home, log, onChange = () => {} }) {
  const profile = path.join(dir, "profile");
  const stateFile = path.join(dir, "storage-state.json");
  const outputDir = path.join(dir, "output");
  const chromeLog = path.join(dir, "chrome.log");
  let chrome = null; // { child, port, ready, cookies }
  let attached = 0; // agent sessions' CDP connections through the proxy
  let viewers = 0;
  let lastActive = Date.now();
  let viewUrl = null;
  let tailnetName = null;
  let mcp = null;
  let stopped = false;
  const servers = [];
  const timers = [];

  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!fs.existsSync(stateFile)) writeFileAtomic(stateFile, `${JSON.stringify(storageState([]))}\n`);

  async function syncCookies(current) {
    if (!current.cookies) return;
    const { cookies } = await current.cookies.call("Storage.getCookies");
    const text = `${JSON.stringify(storageState(cookies))}\n`;
    if (text !== current.lastState) {
      writeFileAtomic(stateFile, text);
      current.lastState = text;
    }
  }

  function ensureChrome() {
    if (chrome) return chrome.ready;
    const current = { child: null, port: 0, cookies: null, lastState: null, ready: null };
    current.ready = (async () => {
      const exe = chromeExecutable(browsersDir);
      fs.mkdirSync(profile, { recursive: true, mode: 0o700 });
      await stopLeftover(profile, log);
      const portFile = path.join(profile, "DevToolsActivePort");
      fs.rmSync(portFile, { force: true });
      const fd = fs.openSync(chromeLog, "w", 0o600);
      const child = spawn(exe, [
        "--headless=new",
        "--remote-debugging-port=0",
        "--remote-debugging-address=127.0.0.1",
        `--user-data-dir=${profile}`,
        "--no-first-run",
        "--no-default-browser-check",
        `--window-size=${WINDOW.width},${WINDOW.height}`,
        "--password-store=basic",
        "--disable-blink-features=AutomationControlled",
        "about:blank",
      ], { stdio: ["ignore", fd, fd], env: { HOME: home, PATH: process.env.PATH ?? "/usr/bin:/bin" } });
      fs.closeSync(fd);
      current.child = child;
      let exited = null;
      child.on("error", (error) => { exited = error.message; });
      child.on("exit", (code, signal) => {
        exited = `exited (${signal || code})`;
        current.cookies?.close();
        if (chrome === current) {
          chrome = null;
          log(`browser: Chrome ${exited}`);
        }
      });
      const deadline = Date.now() + START_MS;
      for (;;) {
        if (exited) throw new Error(`Chrome ${exited}: ${tail(chromeLog)}`);
        if (Date.now() > deadline) throw new Error(`Chrome did not open its DevTools port in ${START_MS / 1000}s: ${tail(chromeLog)}`);
        const text = fs.existsSync(portFile) ? fs.readFileSync(portFile, "utf8") : "";
        const port = Number(text.split("\n")[0]);
        if (port) {
          current.port = port;
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      current.cookies = await cdpConnect(current.port);
      lastActive = Date.now();
      log(`browser: Chrome started (pid ${child.pid})`);
      return current;
    })();
    chrome = current;
    current.ready.catch((error) => {
      if (chrome === current) chrome = null;
      current.child?.kill("SIGKILL");
      log(`browser: ${error.message}`);
    });
    return current.ready;
  }

  async function stopChrome(why) {
    const current = chrome;
    if (!current) return;
    chrome = null;
    await syncCookies(current).catch(() => {});
    current.cookies?.close();
    current.child?.kill("SIGTERM");
    log(`browser: Chrome stopped (${why})`);
  }

  const touch = () => { lastActive = Date.now(); };

  // ---- the DevTools proxy (CDP_PORT): Playwright MCP connects here ----
  function startCdpProxy() {
    const refuse = (error) => `The Rudder browser could not start: ${error.message}\n`;
    const server = http.createServer((req, res) => {
      ensureChrome().then(async (current) => {
        const upstream = await fetch(`http://127.0.0.1:${current.port}${req.url}`, { method: req.method, signal: AbortSignal.timeout(10_000) });
        const body = (await upstream.text()).replaceAll(`127.0.0.1:${current.port}`, `127.0.0.1:${CDP_PORT}`);
        res.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") || "application/json" });
        res.end(body);
      }).catch((error) => {
        res.writeHead(503, { "content-type": "text/plain; charset=utf-8" });
        res.end(refuse(error));
      });
    });
    server.on("upgrade", (req, socket, head) => {
      socket.on("error", () => {});
      ensureChrome().then((current) => {
        const upstream = net.connect(current.port, "127.0.0.1");
        attached++;
        touch();
        let counted = true;
        const done = () => {
          if (!counted) return;
          counted = false;
          attached--;
          touch();
          socket.destroy();
          upstream.destroy();
        };
        upstream.on("error", done);
        upstream.on("close", done);
        socket.on("close", done);
        upstream.on("connect", () => {
          const lines = [`${req.method} ${req.url} HTTP/1.1`];
          for (let i = 0; i < req.rawHeaders.length; i += 2) {
            const key = req.rawHeaders[i];
            lines.push(`${key}: ${key.toLowerCase() === "host" ? `127.0.0.1:${current.port}` : req.rawHeaders[i + 1]}`);
          }
          upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
          if (head.length) upstream.write(head);
          socket.pipe(upstream).pipe(socket);
        });
      }, (error) => {
        socket.end(`HTTP/1.1 503 Service Unavailable\r\ncontent-type: text/plain\r\nconnection: close\r\n\r\n${refuse(error)}`);
      });
    });
    return server;
  }

  // ---- the agents' MCP server (MCP_PORT), one for every harness ----
  function startMcp() {
    if (stopped) return;
    const cli = path.join(workerDir, "node_modules", "@playwright", "mcp", "cli.js");
    const fd = fs.openSync(path.join(dir, "mcp.log"), "a", 0o600);
    const child = spawn(process.execPath, [
      cli,
      "--host", "127.0.0.1",
      "--port", String(MCP_PORT),
      "--cdp-endpoint", `http://127.0.0.1:${CDP_PORT}`,
      "--isolated",
      "--storage-state", stateFile,
      "--viewport-size", `${WINDOW.width}x${WINDOW.height}`,
      "--idle-timeout", String(SESSION_IDLE_MS),
      "--output-dir", outputDir,
      "--output-max-size", String(OUTPUT_MAX_BYTES),
      "--file-paths", "absolute",
      "--allow-unrestricted-file-access",
    ], { stdio: ["ignore", fd, fd], cwd: dir, env: { HOME: home, PATH: process.env.PATH ?? "/usr/bin:/bin" } });
    fs.closeSync(fd);
    mcp = child;
    child.on("error", (error) => log(`browser: Playwright MCP did not start: ${error.message}`));
    child.on("exit", (code, signal) => {
      if (mcp === child) mcp = null;
      if (stopped) return;
      log(`browser: Playwright MCP exited (${signal || code}); restarting: ${tail(path.join(dir, "mcp.log"))}`);
      timers.push(setTimeout(startMcp, MCP_RESTART_MS));
    });
  }

  // ---- the live view (VIEW_PORT): screencast out, mouse and keys in ----
  async function viewer(socket) {
    viewers++;
    touch();
    let cdp = null;
    let closed = false;
    socket.on("close", () => {
      closed = true;
      viewers--;
      touch();
      cdp?.close();
      // The user may have just signed in somewhere: agents' next sessions get it.
      if (chrome?.cookies) syncCookies(chrome).catch(() => {});
    });
    const current = await ensureChrome();
    if (closed) return;
    cdp = await cdpConnect(current.port);
    if (closed) return void cdp.close();
    const tabs = new Map();
    let target = null;
    let session = null;
    let frame = { w: WINDOW.width, h: WINDOW.height };
    const { defaultBrowserContextId: own } = await cdp.call("Target.getBrowserContexts");
    const out = (msg) => socket.readyState === WebSocket.OPEN && socket.send(JSON.stringify(msg));
    // Only the newest frame waits for a viewer whose link is slower than the
    // page repaints. Each frame is followed by a numbered ping; a pong means
    // that frame and all before it arrived (a client may answer several pings
    // with one pong, or send one nobody asked for).
    let newest = null;
    let sent = 0;
    let arrived = 0;
    const sendFrame = () => {
      if (!newest || sent - arrived >= FRAMES_ON_THE_WAY || socket.readyState !== WebSocket.OPEN) return;
      out(newest);
      newest = null;
      socket.ping(String(++sent));
    };
    socket.on("pong", (payload) => {
      const upTo = Number(payload);
      if (!(upTo > arrived && upTo <= sent)) return;
      arrived = upTo;
      sendFrame();
    });
    const sendTabs = () => out({
      t: "tabs",
      current: target,
      tabs: [...tabs.values()].map((info) => ({ id: info.targetId, title: info.title || info.url, url: info.url, agent: info.browserContextId !== own })),
    });
    const attach = async (targetId) => {
      if (session) {
        const old = session;
        session = null;
        await cdp.call("Target.detachFromTarget", { sessionId: old }).catch(() => {});
      }
      target = targetId;
      newest = null;
      ({ sessionId: session } = await cdp.call("Target.attachToTarget", { targetId, flatten: true }));
      await cdp.call("Page.enable", {}, session);
      await cdp.call("Page.startScreencast", { format: "jpeg", quality: 65, maxWidth: 1600, maxHeight: 1200 }, session);
      sendTabs();
    };
    cdp.onEvent((ev) => {
      const p = ev.params ?? {};
      if (ev.method === "Page.screencastFrame" && ev.sessionId === session) {
        frame = { w: p.metadata.deviceWidth, h: p.metadata.deviceHeight };
        cdp.send("Page.screencastFrameAck", { sessionId: p.sessionId }, ev.sessionId);
        newest = { t: "frame", data: p.data, ...frame };
        sendFrame();
      } else if (ev.method === "Target.targetCreated" || ev.method === "Target.targetInfoChanged") {
        const info = p.targetInfo;
        if (info.type !== "page") return;
        const fresh = !tabs.has(info.targetId);
        tabs.set(info.targetId, info);
        // Follow a tab as it opens: an agent's new window shows at once.
        if (fresh && ev.method === "Target.targetCreated" && target !== null) attach(info.targetId).catch(() => {});
        else sendTabs();
      } else if (ev.method === "Target.targetDestroyed") {
        if (!tabs.delete(p.targetId)) return;
        if (p.targetId === target) {
          target = null;
          session = null;
          const last = [...tabs.keys()].pop();
          if (last) return void attach(last).catch(() => {});
        }
        sendTabs();
      }
    });
    const front = () => cdp.call("Target.activateTarget", { targetId: target }).catch(() => {});
    const onInput = async (m) => {
      const s = session;
      if (s && (m.t === "text" || m.t === "wheel" || (m.t === "mouse" && m.type === "mousePressed") || (m.t === "key" && m.type === "down"))) await front();
      if (m.t === "mouse" && s) {
        cdp.send("Input.dispatchMouseEvent", { type: m.type, x: m.x, y: m.y, button: m.button ?? "none", buttons: m.buttons ?? 0, clickCount: m.clickCount ?? 0, modifiers: m.modifiers ?? 0 }, s);
      } else if (m.t === "wheel" && s) {
        cdp.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: m.x, y: m.y, deltaX: m.dx, deltaY: m.dy, modifiers: m.modifiers ?? 0 }, s);
      } else if (m.t === "key" && s) {
        const mods = m.modifiers ?? 0;
        const base = { key: m.key, code: m.code ?? "", windowsVirtualKeyCode: m.keyCode ?? 0, nativeVirtualKeyCode: m.keyCode ?? 0, modifiers: mods };
        if (m.type === "up") return void cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...base }, s);
        const text = m.key === "Enter" ? "\r" : m.key.length === 1 && !(mods & 6) ? m.key : "";
        cdp.send("Input.dispatchKeyEvent", text ? { type: "keyDown", text, unmodifiedText: text, ...base } : { type: "rawKeyDown", ...base }, s);
      } else if (m.t === "text" && s) {
        cdp.send("Input.insertText", { text: m.text }, s);
      } else if (m.t === "nav" && s) {
        let url = String(m.url).trim();
        if (!url.includes("://") && !url.startsWith("about:")) url = `https://${url}`;
        await cdp.call("Page.navigate", { url }, s);
      } else if ((m.t === "back" || m.t === "forward") && s) {
        await cdp.call("Runtime.evaluate", { expression: `history.${m.t}()` }, s);
      } else if (m.t === "reload" && s) {
        await cdp.call("Page.reload", {}, s);
      } else if (m.t === "switch") {
        await attach(m.id);
        await front();
      } else if (m.t === "newtab") {
        await cdp.call("Target.createTarget", { url: "about:blank" });
      }
    };
    cdp.onClose(() => socket.close());
    socket.on("message", (raw) => {
      let msg;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      onInput(msg).catch((error) => out({ t: "error", message: error.message }));
    });
    for (const info of (await cdp.call("Target.getTargets")).targetInfos) {
      if (info.type === "page") tabs.set(info.targetId, info);
    }
    await cdp.call("Target.setDiscoverTargets", { discover: true });
    if (!tabs.size) await cdp.call("Target.createTarget", { url: "about:blank" });
    for (let i = 0; !tabs.size && i < 50; i++) await new Promise((r) => setTimeout(r, 50));
    await attach([...tabs.keys()][0]);
  }

  function startView() {
    const page = Buffer.from(VIEW_PAGE);
    const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
    // tailscale serve sets Tailscale-User-Login from the caller's real
    // identity and replaces any value the client sends. Requests without one
    // (tagged devices, direct local access) or from another tailnet get 403.
    const allowed = (req) => tailnetMember(req.headers["tailscale-user-login"], tailnetName);
    const server = http.createServer((req, res) => {
      if (!allowed(req)) {
        res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
        return void res.end("Only users of this machine's tailnet can open the Rudder browser.\n");
      }
      if (req.url !== "/" && req.url !== "/index.html") {
        res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
        return void res.end("not found\n");
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-length": page.length, "cache-control": "no-store" });
      res.end(page);
    });
    server.on("upgrade", (req, socket, head) => {
      const host = req.headers.host ?? "";
      if (req.url !== "/ws" || !allowed(req) || ![`https://${host}`, `http://${host}`].includes(req.headers.origin)) {
        socket.end("HTTP/1.1 403 Forbidden\r\nconnection: close\r\n\r\n");
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        viewer(ws).catch((error) => {
          log(`browser: live view: ${error.message}`);
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: "error", message: error.message }));
          ws.close();
        });
      });
    });
    return server;
  }

  function listen(server, port, what) {
    return new Promise((resolve, reject) => {
      server.once("error", (error) => reject(new Error(`${what} cannot listen on 127.0.0.1:${port}: ${error.message}`)));
      server.listen(port, "127.0.0.1", () => resolve());
    });
  }

  async function start() {
    const cdpServer = startCdpProxy();
    const viewServer = startView();
    await listen(cdpServer, CDP_PORT, "the browser's DevTools proxy");
    await listen(viewServer, VIEW_PORT, "the browser's live view");
    servers.push(cdpServer, viewServer);
    startMcp();
    timers.push(setInterval(() => {
      if (!chrome?.cookies) return;
      syncCookies(chrome).catch((error) => log(`browser: cookies: ${error.message}`));
      if (attached === 0 && viewers === 0 && Date.now() - lastActive >= IDLE_MS) void stopChrome("idle");
    }, COOKIE_SYNC_MS));
  }

  /** Serve the live view on the tailnet once this machine is on it (tailscale.snapshot()). */
  async function publish(tailnet, { socket }) {
    const url = tailnet?.online && tailnet.dnsName && tailnet.tailnetName ? `https://${tailnet.dnsName}:${VIEW_PORT}/` : null;
    tailnetName = url ? tailnet.tailnetName : null;
    if (url === viewUrl) return;
    if (url) {
      const served = await runTailnetCommand(["serve", "--bg", "--yes", `--https=${VIEW_PORT}`, `http://127.0.0.1:${VIEW_PORT}`], { socket, timeoutMs: 30_000 });
      if (served.code !== 0) throw new Error(`tailscale serve for the browser's live view: ${(served.stderr || served.stdout).trim()}`);
    }
    viewUrl = url;
    onChange();
  }

  /** The live view as a project preview entry, once it is on the tailnet. */
  function previewEntry() {
    return viewUrl ? { port: VIEW_PORT, label: "Agent browser", url: viewUrl, https: true, access: "tailnet" } : null;
  }

  async function stop() {
    stopped = true;
    for (const timer of timers) clearTimeout(timer);
    mcp?.kill("SIGTERM");
    await stopChrome("supervisor stopping");
    await Promise.all(servers.map((server) => new Promise((resolve) => server.close(() => resolve()))));
  }

  const mcpServer = { url: `http://127.0.0.1:${MCP_PORT}/mcp`, headers: {}, instructions: BROWSER_INSTRUCTIONS };
  return { start, stop, publish, previewEntry, mcpServer, ensureChrome, status: () => ({ running: Boolean(chrome), attached, viewers, viewUrl }) };
}

const VIEW_PAGE = String.raw`<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Rudder browser</title>
<style>
:root { --bg:#f4f4f2; --panel:#ffffff; --ink:#1d1d1b; --muted:#6b6b66; --line:#d9d9d4; }
@media (prefers-color-scheme: dark) { :root { --bg:#161615; --panel:#22221f; --ink:#ecece8; --muted:#9a9a93; --line:#3a3a36; } }
* { box-sizing:border-box; }
body { margin:0; background:var(--bg); color:var(--ink); font:14px/1.4 system-ui, sans-serif; }
header { display:flex; gap:6px; align-items:center; padding:8px 12px; background:var(--panel); border-bottom:1px solid var(--line); flex-wrap:wrap; }
button, select, input { font:inherit; color:var(--ink); background:var(--bg); border:1px solid var(--line); border-radius:6px; padding:5px 9px; }
button { cursor:pointer; }
#url { flex:1 1 240px; min-width:0; }
#tabs { max-width:260px; }
#dot { width:9px; height:9px; border-radius:50%; background:#c0392b; flex:none; }
#dot.on { background:#27ae60; }
main { display:flex; justify-content:center; padding:12px; }
#screen { display:block; max-width:100%; max-height:calc(100vh - 80px); width:auto; height:auto; border:1px solid var(--line); background:#fff; touch-action:none; user-select:none; -webkit-user-select:none; }
#kbd { position:fixed; left:-1000px; top:0; width:10px; height:10px; opacity:0; }
#note { color:var(--muted); font-size:12px; padding:0 12px; text-align:center; }
</style></head><body>
<header>
  <span id="dot" title="Connection"></span>
  <button id="back" title="Back">&larr;</button>
  <button id="fwd" title="Forward">&rarr;</button>
  <button id="reload" title="Reload">&#x21bb;</button>
  <input id="url" placeholder="Type a URL and press Enter" autocomplete="off" autocapitalize="off" spellcheck="false">
  <select id="tabs" title="Tabs"></select>
  <button id="newtab" title="New tab">+</button>
  <button id="type" title="Open the keyboard">Keyboard</button>
</header>
<p id="note">Starting the browser…</p>
<main><img id="screen" alt="Browser screen" draggable="false"></main>
<textarea id="kbd" autocomplete="off" autocapitalize="off" spellcheck="false"></textarea>
<script>
const $ = (id) => document.getElementById(id);
const img = $("screen"), kbd = $("kbd"), dot = $("dot"), note = $("note");
let ws, dev = { w: 1280, h: 860 }, tabs = [], current = null;
const send = (m) => ws && ws.readyState === 1 && ws.send(JSON.stringify(m));

function connect() {
  ws = new WebSocket((location.protocol === "https:" ? "wss://" : "ws://") + location.host + "/ws");
  ws.onopen = () => dot.classList.add("on");
  ws.onclose = () => { dot.classList.remove("on"); setTimeout(connect, 1500); };
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.t === "frame") { dev = { w: m.w, h: m.h }; img.src = "data:image/jpeg;base64," + m.data; }
    else if (m.t === "tabs") { tabs = m.tabs; current = m.current; renderTabs(); }
    else if (m.t === "error") note.textContent = m.message;
  };
}
function renderTabs() {
  const sel = $("tabs");
  sel.textContent = "";
  for (const t of tabs) {
    const o = document.createElement("option");
    o.value = t.id;
    o.textContent = ((t.agent ? "Agent: " : "") + (t.title || "New tab")).slice(0, 48);
    o.selected = t.id === current;
    sel.appendChild(o);
  }
  const cur = tabs.find((t) => t.id === current);
  const agents = tabs.filter((t) => t.agent).length;
  note.textContent = agents ? agents + (agents === 1 ? " agent tab open. " : " agent tabs open. ") + "Pick one above to watch or take over." : "No agent is using the browser right now. Sign-ins you make here reach agents' next sessions.";
  if (cur && document.activeElement !== $("url")) $("url").value = cur.url === "about:blank" ? "" : cur.url;
}
$("tabs").onchange = (e) => send({ t: "switch", id: e.target.value });
$("newtab").onclick = () => send({ t: "newtab" });
$("back").onclick = () => send({ t: "back" });
$("fwd").onclick = () => send({ t: "forward" });
$("reload").onclick = () => send({ t: "reload" });
$("url").onkeydown = (e) => { if (e.key === "Enter") { send({ t: "nav", url: e.target.value }); kbd.focus({ preventScroll: true }); } };
$("type").onclick = () => kbd.focus({ preventScroll: true });

// The browser is Linux Chrome: Mac Command acts as Control there.
const mods = (e) => (e.altKey ? 1 : 0) | ((e.ctrlKey || e.metaKey) ? 2 : 0) | (e.shiftKey ? 8 : 0);
function pos(e) {
  const r = img.getBoundingClientRect();
  return { x: (e.clientX - r.left) * dev.w / r.width, y: (e.clientY - r.top) * dev.h / r.height };
}
const BTN = ["left", "middle", "right"];
let last = { t: 0, x: 0, y: 0, n: 0 }, moveQueued = null;
img.addEventListener("pointerdown", (e) => {
  e.preventDefault();
  img.setPointerCapture(e.pointerId);
  if (!matchMedia("(pointer: coarse)").matches) kbd.focus({ preventScroll: true });
  const p = pos(e), now = performance.now();
  last.n = (now - last.t < 400 && Math.abs(p.x - last.x) < 5 && Math.abs(p.y - last.y) < 5) ? Math.min(last.n + 1, 3) : 1;
  last = { t: now, x: p.x, y: p.y, n: last.n };
  send({ t: "mouse", type: "mousePressed", ...p, button: BTN[e.button] || "left", buttons: e.buttons, clickCount: last.n, modifiers: mods(e) });
});
img.addEventListener("pointerup", (e) => {
  e.preventDefault();
  send({ t: "mouse", type: "mouseReleased", ...pos(e), button: BTN[e.button] || "left", buttons: e.buttons, clickCount: last.n, modifiers: mods(e) });
});
img.addEventListener("pointermove", (e) => {
  const first = !moveQueued;
  moveQueued = e;
  if (first) requestAnimationFrame(() => {
    const ev = moveQueued;
    moveQueued = null;
    send({ t: "mouse", type: "mouseMoved", ...pos(ev), button: ev.buttons & 1 ? "left" : "none", buttons: ev.buttons, modifiers: mods(ev) });
  });
});
img.addEventListener("wheel", (e) => { e.preventDefault(); send({ t: "wheel", ...pos(e), dx: e.deltaX, dy: e.deltaY, modifiers: mods(e) }); }, { passive: false });
img.addEventListener("contextmenu", (e) => e.preventDefault());

// Keys go through a hidden textarea so phones get a keyboard and paste works.
const skip = (e) => e.isComposing || e.key === "Unidentified" || e.key === "Process" || ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "v");
kbd.addEventListener("keydown", (e) => {
  if (skip(e)) return;
  e.preventDefault();
  send({ t: "key", type: "down", key: e.key, code: e.code, keyCode: e.keyCode, modifiers: mods(e) });
});
kbd.addEventListener("keyup", (e) => {
  if (skip(e)) return;
  send({ t: "key", type: "up", key: e.key, code: e.code, keyCode: e.keyCode, modifiers: mods(e) });
});
kbd.addEventListener("input", () => { if (kbd.value) { send({ t: "text", text: kbd.value }); kbd.value = ""; } });
kbd.addEventListener("paste", (e) => { e.preventDefault(); const s = e.clipboardData.getData("text"); if (s) send({ t: "text", text: s }); });
connect();
</script></body></html>
`;
