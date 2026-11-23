// A project's artifacts: what its agents explicitly published
// (native/src/artifacts.rs writes <project>/.rudder/artifacts/<id>/ with
// meta.json and one content file), plus user-facing files its Antigravity and
// Codex sessions saved in their own output folders (~/.gemini/antigravity-cli/brain/<id>/
// and ~/.codex/generated_images/<id>/).

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { userTask } from "./transcripts.mjs";

const ID = /^[a-z0-9][a-z0-9-]{0,79}$/;
const RUN = /^[A-Za-z0-9._-]{1,128}$/;
const SESSION = /^[A-Za-z0-9-]{1,128}$/;
// The only files an artifact holds, by kind (artifacts.rs kind_of).
const FILES = {
  html: ["content.html"],
  markdown: ["content.md"],
  image: ["content.svg", "content.png", "content.jpg", "content.gif", "content.webp"],
  pdf: ["content.pdf"],
  archive: ["content.zip"],
};
const EXT_TO_SLOT = {
  ".html": { kind: "html", file: "content.html" },
  ".htm": { kind: "html", file: "content.html" },
  ".md": { kind: "markdown", file: "content.md" },
  ".markdown": { kind: "markdown", file: "content.md" },
  ".svg": { kind: "image", file: "content.svg" },
  ".png": { kind: "image", file: "content.png" },
  ".jpg": { kind: "image", file: "content.jpg" },
  ".jpeg": { kind: "image", file: "content.jpg" },
  ".gif": { kind: "image", file: "content.gif" },
  ".webp": { kind: "image", file: "content.webp" },
  ".pdf": { kind: "pdf", file: "content.pdf" },
  ".zip": { kind: "archive", file: "content.zip" },
};
const MAX_BYTES = 10 * 1024 * 1024;
const MAX_LIST = 200;

const root = (dir) => path.join(dir, ".rudder", "artifacts");

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

/** Every run record in `.rudder/runs` and `.rudder/closed` for this project. */
function projectRuns(dir) {
  const runs = new Map();
  for (const folder of ["runs", "closed"]) {
    const base = path.join(dir, ".rudder", folder);
    let ids;
    try {
      ids = fs.readdirSync(base);
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      throw error;
    }
    for (const runId of ids) {
      if (!RUN.test(runId) || runs.has(runId)) continue;
      try {
        const record = readJson(path.join(base, runId, "run.json"));
        const title = String(record.taskSummary || userTask(record.task) || runId).slice(0, 200);
        runs.set(runId, { record, chat: { title, closed: folder === "closed" } });
      } catch {
        continue;
      }
    }
  }
  return runs;
}

/** The chat's title now (it follows a rename), or null once it is deleted. */
function chatOf(dir, runId, runs = null) {
  if (!RUN.test(runId)) return null;
  if (runs?.has(runId)) return runs.get(runId).chat;
  for (const folder of ["runs", "closed"]) {
    try {
      const record = readJson(path.join(dir, ".rudder", folder, runId, "run.json"));
      return { title: String(record.taskSummary || userTask(record.task) || runId).slice(0, 200), closed: folder === "closed" };
    } catch {
      continue;
    }
  }
  return null;
}

/** meta.json as the app may see it; throws on one artifacts.rs did not write. */
function checked(meta, id) {
  const text = (value, max) => typeof value === "string" && value.length > 0 && value.length <= max;
  if (meta?.id !== id || !text(meta.title, 200) || !FILES[meta.kind]?.includes(meta.file)
    || !RUN.test(String(meta.runId)) || !text(meta.backend, 40)
    || !Number.isInteger(meta.createdAt) || !Number.isInteger(meta.updatedAt) || !Number.isInteger(meta.revision)) {
    throw new Error(`artifact ${id} has an invalid meta.json`);
  }
  return {
    id,
    title: meta.title,
    description: text(meta.description, 600) ? meta.description : null,
    kind: meta.kind,
    file: meta.file,
    runId: meta.runId,
    backend: meta.backend,
    model: typeof meta.model === "string" ? meta.model.slice(0, 120) : "",
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
    revision: meta.revision,
  };
}

function metaOf(dir, id) {
  if (!ID.test(id)) throw new Error("no such artifact in this project");
  let meta;
  try {
    meta = readJson(path.join(root(dir), id, "meta.json"));
  } catch (error) {
    if (error?.code === "ENOENT") throw new Error("no such artifact in this project");
    throw error;
  }
  return checked(meta, id);
}

function sessionIdsOf(record) {
  const s = record?.session;
  const prev = Array.isArray(s?.previousSessionIds) ? [...s.previousSessionIds].reverse() : [];
  return [...new Set([s?.nativeSessionId, ...prev].filter((id) => typeof id === "string" && SESSION.test(id)))];
}

function harnessId(key, stem) {
  const hash = crypto.createHash("sha256").update(key).digest("hex").slice(0, 12);
  const slug = stem.toLowerCase().replace(/_\d{10,16}$/, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 56);
  return slug ? `h-${hash}-${slug}` : `h-${hash}`;
}

function markdownHeading(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(512);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    const first = buf.subarray(0, n).toString("utf8").split(/\r?\n/).find((l) => /^#\s+\S/.test(l));
    return first ? first.replace(/^#\s+/, "").trim().slice(0, 200) : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
  }
}

function cleanTitle(filePath, name, kind) {
  if (kind === "markdown") {
    const heading = markdownHeading(filePath);
    if (heading) return heading;
  }
  const stem = name.slice(0, name.length - path.extname(name).length).replace(/_\d{10,16}$/, "");
  const spaced = stem.replace(/[_-]+/g, " ").trim();
  if (!spaced) return name.slice(0, 200);
  return (spaced[0].toUpperCase() + spaced.slice(1)).slice(0, 200);
}

function agySummary(folder, name) {
  for (const metaName of [`${name}.metadata.json`, `${name.slice(0, name.length - path.extname(name).length)}.metadata.json`]) {
    try {
      const meta = readJson(path.join(folder, metaName));
      const summary = typeof meta?.summary === "string" ? meta.summary.replace(/\s+/g, " ").trim() : "";
      if (summary) return summary.slice(0, 600);
    } catch {
      continue;
    }
  }
  return null;
}

/** Artifacts saved in Antigravity brain folders and Codex generated_images folders for this project's runs. */
function harnessArtifacts(runs, home) {
  if (!home) return new Map();
  const found = new Map(); // id -> { meta, filePath }
  const seenFiles = new Set();
  for (const [runId, { record, chat }] of runs) {
    const backend = String(record?.backend || "");
    if (backend !== "antigravity" && backend !== "codex") continue;
    const model = typeof record?.model === "string" ? record.model.slice(0, 120) : "";
    for (const sessionId of sessionIdsOf(record)) {
      const folder = backend === "antigravity"
        ? path.join(home, ".gemini", "antigravity-cli", "brain", sessionId)
        : path.join(home, ".codex", "generated_images", sessionId);
      let entries;
      try {
        entries = fs.readdirSync(folder, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (entry.name.startsWith(".") || !entry.isFile()) continue;
        const ext = path.extname(entry.name).toLowerCase();
        const slot = EXT_TO_SLOT[ext];
        if (!slot) continue;
        const filePath = path.join(folder, entry.name);
        if (seenFiles.has(filePath)) continue;
        let stat;
        try {
          stat = fs.statSync(filePath);
        } catch {
          continue;
        }
        if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_BYTES) continue;
        seenFiles.add(filePath);
        const stem = entry.name.slice(0, entry.name.length - ext.length);
        const id = harnessId(`${backend}:${sessionId}/${entry.name}`, stem);
        const updatedAt = Math.max(0, Math.floor(stat.mtimeMs));
        const createdAt = Math.max(0, Math.floor(stat.birthtimeMs || stat.mtimeMs));
        found.set(id, {
          filePath,
          meta: {
            id,
            title: cleanTitle(filePath, entry.name, slot.kind),
            description: backend === "antigravity" ? agySummary(folder, entry.name) : null,
            kind: slot.kind,
            file: slot.file,
            runId,
            backend,
            model,
            createdAt,
            updatedAt,
            revision: Math.max(1, updatedAt),
            chat,
          },
        });
      }
    }
  }
  return found;
}

/** Newest change first, each with the chat it came from. */
export function listArtifacts(dir, { home = null } = {}) {
  const runs = projectRuns(dir);
  const artifacts = [];
  let names = [];
  try {
    names = fs.readdirSync(root(dir));
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  for (const name of names) {
    // Agents leave their own files under .rudder/artifacts too: only a
    // folder with meta.json is one of Rudder's.
    if (!ID.test(name) || !fs.existsSync(path.join(root(dir), name, "meta.json"))) continue;
    const meta = metaOf(dir, name);
    artifacts.push({ ...meta, chat: chatOf(dir, meta.runId, runs) });
  }
  for (const { meta } of harnessArtifacts(runs, home).values()) {
    artifacts.push(meta);
  }
  return artifacts.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_LIST);
}

/** One artifact and its content, base64. */
export function readArtifact(dir, id, { home = null } = {}) {
  if (!ID.test(id)) throw new Error("no such artifact in this project");
  if (fs.existsSync(path.join(root(dir), id, "meta.json"))) {
    const meta = metaOf(dir, id);
    const file = path.join(root(dir), id, meta.file);
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error(`artifact ${id} is larger than 10 MB`);
    return { ...meta, chat: chatOf(dir, meta.runId), base64: fs.readFileSync(file).toString("base64") };
  }
  const hit = harnessArtifacts(projectRuns(dir), home).get(id);
  if (!hit) throw new Error("no such artifact in this project");
  const stat = fs.statSync(hit.filePath);
  if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error(`artifact ${id} is larger than 10 MB`);
  return { ...hit.meta, base64: fs.readFileSync(hit.filePath).toString("base64") };
}

export function artifactsRpc(dir, params, options = {}) {
  if (params.op === "list") return { artifacts: listArtifacts(dir, options) };
  if (params.op === "read") return readArtifact(dir, String(params.id || ""), options);
  throw new Error("unknown artifacts request");
}
