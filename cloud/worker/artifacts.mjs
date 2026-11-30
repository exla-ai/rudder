// A project's artifacts, as its agents publish them (native/src/artifacts.rs
// writes <project>/.rudder/artifacts/<id>/ with meta.json and one content
// file): the list for the app's Artifacts, each with the chat it came from,
// and one artifact's content for the viewer (cloud/src/artifact-routes.ts).

import fs from "node:fs";
import path from "node:path";
import { userTask } from "./transcripts.mjs";

const ID = /^[a-z0-9][a-z0-9-]{0,79}$/;
const RUN = /^[A-Za-z0-9._-]{1,128}$/;
// The only files an artifact holds, by kind (artifacts.rs kind_of).
const FILES = {
  html: ["content.html"],
  markdown: ["content.md"],
  image: ["content.svg", "content.png", "content.jpg", "content.gif", "content.webp"],
  pdf: ["content.pdf"],
};
const MAX_BYTES = 10 * 1024 * 1024;
const MAX_LIST = 200;

const root = (dir) => path.join(dir, ".rudder", "artifacts");

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

/** The chat's title now (it follows a rename), or null once it is deleted. */
function chatOf(dir, runId) {
  if (!RUN.test(runId)) return null;
  for (const folder of ["runs", "closed"]) {
    let record;
    try {
      record = readJson(path.join(dir, ".rudder", folder, runId, "run.json"));
    } catch {
      continue;
    }
    return { title: String(record.taskSummary || userTask(record.task) || runId).slice(0, 200), closed: folder === "closed" };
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
    model: typeof meta.model === "string" ? meta.model : "",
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

/** Newest change first, each with the chat it came from. */
export function listArtifacts(dir) {
  let names;
  try {
    names = fs.readdirSync(root(dir));
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
  const artifacts = [];
  for (const name of names) {
    // Agents leave their own files under .rudder/artifacts too: only a
    // folder with meta.json is one of Rudder's.
    if (!ID.test(name) || !fs.existsSync(path.join(root(dir), name, "meta.json"))) continue;
    const meta = metaOf(dir, name);
    artifacts.push({ ...meta, chat: chatOf(dir, meta.runId) });
  }
  return artifacts.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_LIST);
}

/** One artifact and its content, base64. */
export function readArtifact(dir, id) {
  const meta = metaOf(dir, id);
  const file = path.join(root(dir), id, meta.file);
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error(`artifact ${id} is larger than 10 MB`);
  return { ...meta, chat: chatOf(dir, meta.runId), base64: fs.readFileSync(file).toString("base64") };
}

export function artifactsRpc(dir, params) {
  if (params.op === "list") return { artifacts: listArtifacts(dir) };
  if (params.op === "read") return readArtifact(dir, String(params.id || ""));
  throw new Error("unknown artifacts request");
}
