import http from "node:http";
import https from "node:https";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { Duplex } from "node:stream";
import tls from "node:tls";

/** Resolve a listener's cwd to one managed project, independent of list order. */
export function projectForPreviewPath(cwd, projects) {
  return previewPathMatcher(projects)(cwd);
}

// The projects' folders are worked out once here, not for each process a scan
// looks at. Both sides are resolved paths, so a prefix says what is inside.
function previewPathMatcher(projects) {
  const known = [];
  for (const project of projects) {
    if (typeof project?.dir !== "string" || !path.isAbsolute(project.dir) || project.dir.includes("\0")
      || typeof project.workspaceId !== "string" || !project.workspaceId.trim()) continue;
    const root = path.resolve(project.dir);
    // Older workspaces lived beside the repo. Match the WHOLE group component:
    // <slug(basename)>-<10 hex>/<run>/..., never a broad `<project name>-` prefix.
    // Validate the hash shape rather than recomputing it: native and TS hashes
    // differ, and an existing workspace can retain a pre-move absolute path.
    const slug = path.basename(root).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "repo";
    const nativeSlug = slug.replace(/-+$/g, "") || "repo";
    const containers = [".rudder-workspaces", ".rudder-worktrees"].map((directory) => path.join(path.dirname(root), directory));
    known.push({ workspaceId: project.workspaceId, root, prefix: root === "/" ? root : `${root}/`, slug, nativeSlug, containers });
  }
  return (cwd) => {
    if (typeof cwd !== "string" || !path.isAbsolute(cwd) || cwd.includes("\0")) return null;
    const target = path.resolve(cwd);
    let longestRoot = -1;
    let owners = new Set();
    const candidate = (root, workspaceId) => {
      if (root.length < longestRoot) return;
      if (root.length > longestRoot) {
        longestRoot = root.length;
        owners = new Set();
      }
      owners.add(workspaceId);
    };
    for (const { workspaceId, root, prefix, slug, nativeSlug, containers } of known) {
      // Current workspaces are inside the repo, under either directory spelling.
      if (target === root || target.startsWith(prefix)) candidate(root, workspaceId);
      for (const container of containers) {
        if (!target.startsWith(`${container}/`)) continue;
        const components = target.slice(container.length + 1).split("/");
        if (components.length < 2) continue; // The group alone is not a workspace.
        const group = /^(.*)-([a-f0-9]{10})$/.exec(components[0]);
        if (!group || (group[1] !== slug && group[1] !== nativeSlug)) continue;
        candidate(path.join(container, components[0]), workspaceId);
      }
    }
    return owners.size === 1 ? owners.values().next().value : null;
  };
}

export function runTailnetCommand(args, { socket, timeoutMs = 10_000 } = {}) {
  return new Promise((resolve) => {
    execFile("tailscale", [...(socket ? ["--socket", socket] : []), ...args], {
      timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024, encoding: "utf8",
    }, (error, stdout, stderr) => resolve({
      code: error ? (typeof error.code === "number" ? error.code : -1) : 0,
      stdout: stdout || "",
      // An execFile error's message includes argv, which can contain an auth
      // key. Never return it to a log or the control plane.
      stderr: stderr || (error ? String(error.code || "command failed") : ""),
    }));
  });
}

const validPort = (value) => Number.isInteger(value) && value >= 1024 && value <= 65535 && value !== 41641;

export function tailnetStatus(value, fallbackHostname = "rudder-home") {
  const self = value?.Self;
  const dnsName = typeof self?.DNSName === "string" ? self.DNSName.replace(/\.$/, "").toLowerCase() : "";
  const online = value?.BackendState === "Running" && self?.Online === true;
  return {
    hostname: typeof self?.HostName === "string" ? self.HostName : fallbackHostname,
    dnsName: /^[a-z0-9-]+\.[a-z0-9.-]+\.ts\.net$/.test(dnsName) ? dnsName : null,
    online,
    error: online ? null : `Tailscale ${typeof value?.BackendState === "string" ? value.BackendState : "status unavailable"}`,
  };
}

// Only advertise HTTP listeners belonging to a known project, reachable over
// loopback. Do not turn a database or a listener in an unrelated cwd into a URL.
export function previewOrigin(entry) {
  if (!validPort(entry?.port) || typeof entry?.workspaceId !== "string" || !entry.workspaceId) return null;
  const address = String(entry.address || "").toUpperCase();
  if (entry.family === 6) {
    if (address === "00000000000000000000000000000000" || address === "00000000000000000000000001000000") {
      return `http://[::1]:${entry.port}`;
    }
    return null;
  }
  if (address === "00000000") return `http://127.0.0.1:${entry.port}`;
  if (/^[0-9A-F]{8}$/.test(address) && address.endsWith("7F")) {
    const host = address.match(/../g).reverse().map((byte) => parseInt(byte, 16)).join(".");
    return `http://${host}:${entry.port}`;
  }
  return null;
}

export function probePreview(origin, timeoutMs = 1500) {
  return new Promise((resolve) => {
    let request;
    let settled = false;
    const finish = (ready) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      request?.destroy();
      resolve(ready);
    };
    // Bound total probe time, independently of partial-header/socket activity.
    const timer = setTimeout(() => finish(false), Math.max(1, timeoutMs));
    try {
      const target = new URL(origin);
      if (!["http:", "https:"].includes(target.protocol) || target.username || target.password) return finish(false);
      request = (target.protocol === "https:" ? https : http).request(target, { method: "HEAD" }, (response) => {
        response.destroy();
        finish(response.statusCode !== 502); // 401/404/405 are still a real HTTP server.
      });
      request.on("error", () => finish(false));
      request.end();
    } catch {
      finish(false);
    }
  });
}

/** Dial a tailnet URL through `tailscale nc`, verifying TLS for https: even in userspace mode. */
export function fetchOverTailnet(url, { socket, method = "HEAD", timeoutMs = 10_000, spawnProcess = spawn } = {}) {
  return new Promise((resolve, reject) => {
    let target;
    try { target = new URL(url); } catch (error) { reject(error); return; }
    if (!["http:", "https:"].includes(target.protocol) || target.username || target.password) {
      reject(new Error(`unsupported tailnet URL: ${url}`));
      return;
    }
    const port = Number(target.port || (target.protocol === "https:" ? 443 : 80));
    const args = [...(socket ? ["--socket", socket] : []), "nc", target.hostname, String(port)];
    const child = spawnProcess("tailscale", args, { stdio: ["pipe", "pipe", "pipe"] });
    let stderr = "";
    child.stderr?.on("data", (chunk) => { stderr = (stderr + chunk).slice(-2000); });
    const duplex = new Duplex({
      read() {},
      write(chunk, encoding, callback) { child.stdin.write(chunk, encoding, callback); },
      final(callback) { child.stdin.end(callback); },
      destroy(error, callback) {
        try { child.kill("SIGKILL"); } catch { /* exited */ }
        callback(error);
      },
    });
    child.stdout.on("data", (chunk) => duplex.push(chunk));
    child.stdout.on("end", () => duplex.push(null));
    child.on("error", (error) => duplex.destroy(error));
    let stream = duplex;
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stream.destroy();
      duplex.destroy();
      try { child.kill("SIGKILL"); } catch { /* exited */ }
      if (error) reject(error);
      else resolve(value);
    };
    const timer = setTimeout(() => finish(new Error(`timed out after ${timeoutMs}ms`)), Math.max(1, timeoutMs));
    const send = () => {
      const requestPath = `${target.pathname || "/"}${target.search || ""}`;
      stream.write(`${method} ${requestPath} HTTP/1.1\r\nHost: ${target.host}\r\nUser-Agent: rudder-tailnet\r\nConnection: close\r\n\r\n`);
    };
    if (target.protocol === "https:") {
      const tlsSocket = tls.connect({ socket: duplex, servername: target.hostname }, send);
      tlsSocket.once("error", (error) => finish(error));
      stream = tlsSocket;
    } else {
      duplex.once("error", (error) => finish(error));
      send();
    }
    let head = "";
    stream.on("data", (chunk) => {
      head += Buffer.from(chunk).toString("latin1");
      const lineEnd = head.indexOf("\r\n");
      if (lineEnd < 0 && head.length < 4096) return;
      const statusLine = (lineEnd >= 0 ? head.slice(0, lineEnd) : head).trim();
      const match = /^HTTP\/1\.[01]\s+(\d{3})\b/.exec(statusLine);
      finish(null, { statusLine, statusCode: match ? Number(match[1]) : 0 });
    });
    stream.once("end", () => finish(new Error(stderr.trim() || "connection closed before HTTP status")));
  });
}

export async function probeTailnetUrl(url, { socket, timeoutMs = 5000, spawnProcess = spawn } = {}) {
  let target;
  try { target = new URL(url); } catch { return false; }
  if (socket && /^[a-z0-9-]+\.[a-z0-9.-]+\.ts\.net$/i.test(target.hostname)) {
    try {
      const { statusCode } = await fetchOverTailnet(url, { socket, method: "HEAD", timeoutMs, spawnProcess });
      return statusCode >= 100 && statusCode !== 502;
    } catch {
      return false;
    }
  }
  return probePreview(url, timeoutMs);
}

const INFRA_COMMS = new Set([
  "tailscaled", "tailscale", "rudder-native", "rudder",
  "claude", "codex", "agy", "antigravity", "opencode",
  "sccache", "bazel-remote", "hallpass", "sshd", "init", "tini",
]);

export function ignoredPreviewProcess(info, { selfPid = process.pid, rudderDist = "" } = {}) {
  if (!info || info.pid <= 1 || info.pid === selfPid) return true;
  if (INFRA_COMMS.has(info.comm)) return true;
  const cmdline = Array.isArray(info.cmdline) ? info.cmdline : [];
  const first = path.basename(cmdline[0] || "");
  const second = path.basename(cmdline[1] || "");
  if (INFRA_COMMS.has(first) || /^(rudder|rudder\.js|sccache|bazel-remote)$/.test(second)) return true;
  const joined = cmdline.join(" ");
  return /\/opt\/rudder(-worker)?\//.test(joined)
    || /\/claude\/versions\/|\/antigravity-cli\//.test(joined)
    || Boolean(rudderDist && joined.includes(rudderDist));
}

const HARNESS_COMMS = new Set(["claude", "codex", "opencode", "agy", "antigravity"]);
const SHELL_COMMS = new Set(["bash", "sh", "dash", "zsh", "fish"]);

function procParent(procRoot, pid) {
  let stat;
  try { stat = fs.readFileSync(path.join(procRoot, String(pid), "stat"), "utf8"); } catch { return null; }
  const open = stat.indexOf("(");
  const close = stat.lastIndexOf(")");
  if (open < 0 || close < open) return null;
  const ppid = Number(stat.slice(close + 2).trim().split(/\s+/)[1]);
  return { comm: stat.slice(open + 1, close), ppid: Number.isInteger(ppid) ? ppid : 0 };
}

/** A process a coding agent started for itself, such as an MCP server: the
 * process right below the agent is not a shell. A server an agent runs with
 * its shell tool (a dev server) sits below a shell the agent started, and one
 * left running in the background is reparented away from the agent. */
export function startedByAgentForItself(pid, procRoot = "/proc") {
  let below = null;
  let current = pid;
  for (let depth = 0; depth < 64 && current > 1; depth += 1) {
    const info = procParent(procRoot, current);
    if (!info) return false;
    if (HARNESS_COMMS.has(info.comm)) return below !== null && !SHELL_COMMS.has(below.comm);
    below = info;
    current = info.ppid;
  }
  return false;
}

export function previewPortLabel(comm, cmdline = []) {
  const args = cmdline.slice(1).map((arg) => path.basename(arg));
  const interesting = args.find((arg) => /^(next|vite|astro|remix|nuxt|webpack|parcel|esbuild|serve|http-server|uvicorn|gunicorn|flask|fastapi|rails|django|manage\.py|storybook|wrangler)$/.test(arg));
  if (interesting) {
    const index = args.indexOf(interesting);
    const sub = args[index + 1];
    return [interesting, sub && !sub.startsWith("-") ? sub : null].filter(Boolean).join(" ").slice(0, 40);
  }
  return String(comm || "Preview").slice(0, 40) || "Preview";
}

function workspaceRootForPreviewPath(cwd, projectDir) {
  const root = path.resolve(projectDir);
  const target = path.resolve(cwd);
  const rel = path.relative(root, target);
  if (rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))) return root;
  for (const directory of [".rudder-workspaces", ".rudder-worktrees"]) {
    const container = path.join(path.dirname(root), directory);
    const sub = path.relative(container, target);
    if (sub && sub !== ".." && !sub.startsWith(`..${path.sep}`) && !path.isAbsolute(sub)) {
      return path.join(container, sub.split(path.sep)[0]);
    }
  }
  return root;
}

/** The sockets listening on this machine, by inode. Linux lists them before
 * every other TCP socket, so this reads the start of each table and stops:
 * cheap enough to run several times a second, unlike a discovery. */
export function listeningSockets(procRoot = "/proc") {
  const inodes = new Set();
  const chunk = Buffer.alloc(16 * 1024);
  for (const file of ["net/tcp", "net/tcp6"]) {
    if (!fs.existsSync(path.join(procRoot, file))) continue; // no IPv6 here
    const fd = fs.openSync(path.join(procRoot, file), "r");
    try {
      let rest = "";
      let header = true;
      for (let more = true; more;) {
        const read = fs.readSync(fd, chunk);
        const lines = (rest + chunk.toString("latin1", 0, read)).split("\n");
        rest = lines.pop();
        more = read > 0;
        for (const line of lines) {
          if (header) { header = false; continue; }
          const cols = line.trim().split(/\s+/);
          if (cols[3] !== "0A") { more = false; break; }
          inodes.add(cols[9]);
        }
      }
    } finally {
      fs.closeSync(fd);
    }
  }
  return inodes;
}

/** Says when a server has started listening: true once for each socket that is
 * there on two calls in a row, so the servers a test run opens and closes at
 * once do not count. */
export function createListenerWatch(read = listeningSockets) {
  let known = read();
  let fresh = new Set();
  return () => {
    const now = read();
    const stayed = [...fresh].filter((inode) => now.has(inode));
    fresh = new Set([...now].filter((inode) => !known.has(inode) && !fresh.has(inode)));
    known = new Set([...now].filter((inode) => !fresh.has(inode)));
    return stayed.length > 0;
  };
}

/** Discover HTTP candidate listeners inside managed projects from /proc. */
export function discoverProjectPreviewProcesses(projects, {
  procRoot = "/proc",
  selfPid = process.pid,
  uid = typeof process.getuid === "function" ? process.getuid() : null,
  rudderDist = "",
  ignoreHosts = [],
} = {}) {
  const eligible = [...projects].filter((p) => p && typeof p.dir === "string" && typeof p.workspaceId === "string" && !p.coordinator);
  if (!eligible.length) return [];
  const ignoredHostSet = new Set(ignoreHosts.map((h) => String(h).toLowerCase()));
  const byInode = new Map();
  for (const [file, family] of [["net/tcp", 4], ["net/tcp6", 6]]) {
    let text = "";
    try { text = fs.readFileSync(path.join(procRoot, file), "utf8"); } catch { continue; }
    for (const line of text.split("\n").slice(1)) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 10 || cols[3] !== "0A" || cols[9] === "0") continue;
      const [address, portHex] = cols[1].split(":");
      const port = parseInt(portHex, 16);
      const rawOrigin = previewOrigin({ port, workspaceId: "_", address, family });
      if (!rawOrigin) continue;
      const parsed = new URL(rawOrigin);
      if (ignoredHostSet.has(parsed.hostname.toLowerCase())) continue;
      if (!byInode.has(cols[9])) byInode.set(cols[9], { port, family, origin: parsed.href });
    }
  }
  if (!byInode.size) return [];
  const projectAt = previewPathMatcher(eligible);
  const projectById = new Map(eligible.map((p) => [p.workspaceId, p]));
  let pids = [];
  try { pids = fs.readdirSync(procRoot).filter((name) => /^\d+$/.test(name)); } catch { return []; }
  const out = [];
  for (const name of pids) {
    const pid = Number(name);
    if (pid <= 1 || pid === selfPid) continue;
    const pidDir = path.join(procRoot, name);
    if (uid !== null) {
      try { if (fs.statSync(pidDir).uid !== uid) continue; } catch { continue; }
    }
    let cwd;
    try { cwd = fs.readlinkSync(path.join(pidDir, "cwd")); } catch { continue; }
    const workspaceId = projectAt(cwd);
    if (!workspaceId) continue;
    let comm = "";
    let cmdline = [];
    let stat = "";
    try {
      comm = fs.readFileSync(path.join(pidDir, "comm"), "utf8").trim();
      cmdline = fs.readFileSync(path.join(pidDir, "cmdline"), "utf8").split("\0").filter(Boolean);
      stat = fs.readFileSync(path.join(pidDir, "stat"), "utf8");
    } catch { continue; }
    if (ignoredPreviewProcess({ pid, comm, cmdline }, { selfPid, rudderDist })) continue;
    const end = stat.lastIndexOf(")");
    const fields = end > 0 ? stat.slice(end + 2).trim().split(/\s+/) : [];
    const processStart = fields[19];
    if (!processStart || !/^\d+$/.test(processStart) || fields[0] === "Z" || fields[0] === "X") continue;
    let fds = [];
    try { fds = fs.readdirSync(path.join(pidDir, "fd")).slice(0, 4096); } catch { continue; }
    const perPort = new Map();
    for (const fd of fds) {
      let target = "";
      try { target = fs.readlinkSync(path.join(pidDir, "fd", fd)); } catch { continue; }
      const match = /^socket:\[(\d+)\]$/.exec(target);
      const sock = match ? byInode.get(match[1]) : undefined;
      if (!sock) continue;
      // Prefer IPv4 loopback when one dual-stack process holds both v4 and v6 sockets.
      const prev = perPort.get(sock.port);
      if (!prev || (prev.family === 6 && sock.family === 4)) perPort.set(sock.port, sock);
    }
    if (!perPort.size) continue;
    if (startedByAgentForItself(pid, procRoot)) continue;
    const project = projectById.get(workspaceId);
    const workspacePath = workspaceRootForPreviewPath(cwd, project.dir);
    const label = previewPortLabel(comm, cmdline);
    for (const sock of perPort.values()) {
      out.push({ workspaceId, workspacePath, pid, processStart, port: sock.port, origin: sock.origin, protocol: "http", label });
    }
  }
  return out.sort((a, b) => a.port - b.port || a.pid - b.pid);
}

/** Owns only the discovered project's ports on Rudder's dedicated tailscaled.
 * Commands are serialized and bounded by the caller; no Funnel/public route is
 * ever configured. A URL exists only after HTTP responds and Serve succeeds. */
export function createTailnetPreviews({ execute, hostname = "rudder-home", probe = probePreview, onChange = () => {},
  ownedPorts = [], onOwnedPorts = () => {}, now = Date.now }) {
  const state = { hostname, dnsName: null, online: false, https: null, error: null };
  const ports = new Map();
  let queue = Promise.resolve();
  let desired = new Map();
  const owned = new Set(Array.isArray(ownedPorts) ? ownedPorts.filter(validPort) : []);
  let httpsRetryAt = 0;

  function snapshot() {
    return Array.from(ports.values())
      .filter((entry) => state.online && state.dnsName && entry.host === state.dnsName
        && entry.url && desired.get(entry.port)?.identity === entry.identity)
      .map(({ port, workspaceId, url, https, label }) => ({ port, workspaceId, url, https, label }));
  }

  async function command(args) {
    try { return await execute(args); }
    catch (error) { return { code: -1, stdout: "", stderr: error.message }; }
  }

  const serveRemoved = (result) => result.code === 0 || /handler does not exist/i.test(result.stderr || "");

  async function remove(entry) {
    if (ports.delete(entry.port)) onChange();
    // A command may time out after applying its config. Remove both private
    // modes rather than leave an old proxy pointing at a reused local port.
    const secure = await command(["serve", `--https=${entry.port}`, "off"]);
    const plain = await command(["serve", `--http=${entry.port}`, "off"]);
    if (serveRemoved(secure) && serveRemoved(plain) && owned.delete(entry.port)) onOwnedPorts([...owned]);
  }

  async function update() {
    const before = JSON.stringify({ state, previews: snapshot() });
    const result = await command(["status", "--json"]);
    let status = null;
    if (result.code === 0) {
      try { status = JSON.parse(result.stdout); } catch { /* unavailable is offline */ }
    }
    const wasOnline = state.online;
    Object.assign(state, tailnetStatus(status, hostname));
    if (!state.online || !state.dnsName) {
      if (state.online && !state.dnsName) state.error = "Tailscale has no tailnet DNS name for previews";
      if (before !== JSON.stringify({ state, previews: snapshot() })) onChange();
      return;
    }
    if (!wasOnline) {
      httpsRetryAt = 0;
      for (const entry of ports.values()) entry.retryAt = 0;
    }

    // This ownership journal survives supervisor restarts; unrelated Serve
    // configuration is never swept just because its port was not discovered.
    for (const port of owned) {
      if (!desired.has(port) && !ports.has(port)) await remove({ port });
    }

    for (const entry of Array.from(ports.values())) {
      if (desired.get(entry.port)?.identity !== entry.identity || entry.host !== state.dnsName) await remove(entry);
    }
    for (const item of desired.values()) {
      let entry = ports.get(item.port);
      const needsProbe = !entry || entry.probeAt <= now();
      if (needsProbe) {
        if (!(await probe(item.origin))) {
          if (entry || owned.has(item.port)) await remove(entry || { port: item.port });
          continue;
        }
        if (entry) entry.probeAt = now() + 5000;
      }
      if (entry && entry.retryAt > now()) continue;
      entry ??= { ...item, host: state.dnsName, url: null, protocol: null, https: false, retryAt: 0, probeAt: now() + 5000 };
      ports.set(item.port, entry);
      if (!owned.has(item.port)) {
        onOwnedPorts([...owned, item.port]); // Persist before applying Serve.
        owned.add(item.port);
      }
      // Retry HTTPS periodically: a tailnet admin may enable certificates
      // after boot. A single refused port must not disable HTTPS forever.
      if (entry.protocol === "http") await command(["serve", `--http=${entry.port}`, "off"]);
      const attemptHTTPS = now() >= httpsRetryAt;
      const secure = attemptHTTPS
        ? await command(["serve", "--bg", `--https=${entry.port}`, item.origin]) : { code: -1 };
      if (secure.code === 0) {
        Object.assign(entry, { protocol: "https", https: true, url: `https://${state.dnsName}:${item.port}/`, retryAt: Infinity });
        state.https = true;
        state.error = null;
      } else {
        // One certificate-consent timeout is enough for this scan. Other
        // listeners can get their private HTTP route without waiting 10s each.
        if (attemptHTTPS) httpsRetryAt = now() + 60_000;
        const plain = await command(["serve", "--bg", `--http=${entry.port}`, item.origin]);
        if (plain.code === 0) {
          Object.assign(entry, { protocol: "http", https: false, url: `http://${state.dnsName}:${item.port}/`, retryAt: now() + 60_000 });
          state.https = false;
          state.error = "HTTPS previews unavailable; using private tailnet HTTP";
        } else {
          Object.assign(entry, { protocol: null, url: null, retryAt: now() + 10_000 });
          state.error = "Tailscale Serve is unavailable for previews";
        }
      }
      // Do not withhold a ready link while slower listeners are still probed.
      onChange();
    }
    if (before !== JSON.stringify({ state, previews: snapshot() })) onChange();
  }

  return {
    state,
    snapshot,
    reconcile(entries) {
      desired = new Map(entries.flatMap((entry) => {
        const origin = previewOrigin(entry);
        return origin ? [[entry.port, { ...entry, origin, identity: `${entry.workspaceId}:${entry.pid}:${origin}` }]] : [];
      }));
      const next = queue.then(update, update);
      queue = next.catch(() => {});
      return next;
    },
    offline(message) {
      state.online = false;
      state.error = message;
      onChange();
    },
  };
}
