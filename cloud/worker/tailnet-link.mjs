#!/usr/bin/env node
// Share a local port as a private tailnet link, and check it works.
//
//   tailnet-link PORT [PATH]   serve localhost:PORT on https://<this machine>.ts.net:PORT,
//                              fetch it through the tailnet, print the URL
//   tailnet-link off PORT      stop serving PORT
//   tailnet-link list          show what is being served
//
// Tailnet only (tailscale serve, never funnel). Cloud homes run tailscaled in
// userspace mode with its socket at /tmp/tailscaled.sock, so plain curl cannot
// resolve or reach the machine's own ts.net name; the check goes through
// `tailscale nc` and verifies the real certificate.

import fs from "node:fs";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { fetchOverTailnet, runTailnetCommand, tailnetStatus } from "./tailscale-previews.mjs";

const USAGE = `Share a local port as a private tailnet HTTPS link, and check it works.

  tailnet-link PORT [PATH]   serve 127.0.0.1:PORT on https://<this machine>.ts.net:PORT,
                             fetch it through the tailnet, print the URL
  tailnet-link off PORT      stop serving PORT
  tailnet-link list          show what is being served`;

export function resolveTailnetSocket(env = process.env, exists = fs.existsSync) {
  if (env.RUDDER_TAILSCALE_SOCKET) return env.RUDDER_TAILSCALE_SOCKET;
  return exists("/tmp/tailscaled.sock") ? "/tmp/tailscaled.sock" : undefined;
}

function parsePort(value) {
  if (!/^\d+$/.test(String(value))) return null;
  const port = Number(value);
  return Number.isInteger(port) && port >= 1 && port <= 65535 && port !== 41641 ? port : null;
}

function probeTcp(host, port, timeoutMs = 2000) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host, port });
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    sock.once("connect", () => finish(true));
    sock.once("error", () => finish(false));
  });
}

async function localOrigin(port, checkTcp = probeTcp) {
  for (const [host, origin] of [["127.0.0.1", `http://127.0.0.1:${port}`], ["::1", `http://[::1]:${port}`]]) {
    if (await checkTcp(host, port)) return origin;
  }
  return null;
}

const HTTPS_DISABLED = /https.*(not enabled|disabled|admin console|enable https)/i;
const NO_HANDLER = /handler does not exist/i;

export async function runTailnetLink(argv, {
  env = process.env,
  exists = fs.existsSync,
  command = runTailnetCommand,
  fetchTailnet = fetchOverTailnet,
  checkTcp = probeTcp,
  stdout = (text) => process.stdout.write(text),
  stderr = (text) => process.stderr.write(text),
} = {}) {
  const fail = (message) => {
    stderr(`tailnet-link: ${message}\n`);
    return 1;
  };
  if (!argv.length || argv[0] === "-h" || argv[0] === "--help") {
    stdout(`${USAGE}\n`);
    return 0;
  }
  const socket = resolveTailnetSocket(env, exists);
  const ts = (args, timeoutMs = 30_000) => command(args, { socket, timeoutMs });

  if (argv[0] === "list") {
    const out = await ts(["serve", "status"]);
    stdout(out.stdout || out.stderr);
    return out.code === 0 ? 0 : 1;
  }

  if (argv[0] === "off") {
    if (argv.length !== 2) return fail("usage: tailnet-link off PORT");
    const port = parsePort(argv[1]);
    if (!port) return fail(`bad port ${JSON.stringify(argv[1])}`);
    const secure = await ts(["serve", `--https=${port}`, "off"]);
    const plain = await ts(["serve", `--http=${port}`, "off"]);
    const secureOk = secure.code === 0 || NO_HANDLER.test(secure.stderr);
    const plainOk = plain.code === 0 || NO_HANDLER.test(plain.stderr);
    if (!secureOk || !plainOk) {
      return fail((!secureOk ? secure.stderr : plain.stderr).trim() || `could not stop serving ${port}`);
    }
    stderr(`stopped serving ${port}\n`);
    return 0;
  }

  const port = parsePort(argv[0]);
  if (!port) return fail(`bad port ${JSON.stringify(argv[0])}`);
  let urlPath = argv[1] ?? "/";
  if (!urlPath.startsWith("/")) urlPath = `/${urlPath}`;

  const origin = await localOrigin(port, checkTcp);
  if (!origin) return fail(`nothing is listening on localhost:${port}; start the server first`);

  const statusOut = await ts(["status", "--json"], 10_000);
  if (statusOut.code !== 0) return fail(`tailscaled is not reachable: ${statusOut.stderr.trim()}`);
  let parsedStatus;
  try { parsedStatus = JSON.parse(statusOut.stdout); }
  catch { return fail("tailscale status returned invalid JSON"); }
  const seen = tailnetStatus(parsedStatus);
  if (!seen.online || !seen.dnsName) {
    return fail("this machine is not online on Tailscale; connect Tailscale in Rudder Settings first");
  }

  let scheme = "https";
  let serveOut = await ts(["serve", "--bg", "--yes", `--https=${port}`, origin]);
  if (serveOut.code !== 0 && HTTPS_DISABLED.test(`${serveOut.stderr}\n${serveOut.stdout}`)) {
    const fallback = await ts(["serve", "--bg", "--yes", `--http=${port}`, origin]);
    if (fallback.code === 0) {
      scheme = "http";
      serveOut = fallback;
    }
  }
  if (serveOut.code !== 0) {
    return fail(`tailscale serve failed: ${(serveOut.stderr || serveOut.stdout).trim()}`);
  }

  const url = `${scheme}://${seen.dnsName}:${port}${urlPath}`;
  let response;
  try {
    response = await fetchTailnet(url, { socket, method: "GET", timeoutMs: 30_000 });
  } catch (error) {
    return fail(`served, but fetching ${url} over the tailnet failed: ${error.message}`);
  }
  if (!response.statusCode || response.statusCode >= 500) {
    return fail(`served, but ${url} answered ${JSON.stringify(response.statusLine)} over the tailnet`);
  }
  stderr(`checked over the tailnet: ${response.statusLine}\n`);
  stdout(`${url}\n`);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  const code = await runTailnetLink(process.argv.slice(2));
  process.exit(code);
}
