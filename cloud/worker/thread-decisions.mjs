import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const REQUEST_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const WEEK = 7 * 24 * 60 * 60 * 1000;
const OTHER_WORDS = new Set(
  "about again agent another also because build can change check code could continue does doing done fix from have help here into issue just keep make more need next only please project same should some still task that the their them then there these they thing this those thread through update use using want what when where which while will with work would your".split(" "),
);

function keywords(text) {
  return new Set((text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}+#.-]*/gu) ?? [])
    .map((word) => word.replace(/[.-]+$/u, ""))
    .filter((word) => word.length >= 3 && !OTHER_WORDS.has(word) && !/^\d+$/u.test(word)));
}

function pathsIn(text) {
  // A project-relative path is a stronger clue than a common basename.
  return new Set((text.match(/(?<![\w/])(?:[\w.-]+\/)+[\w.-]+\.[\w]+\b/g) ?? [])
    .filter((file) => !file.startsWith("../")));
}

function scoreThread(query, mentionedPaths, thread) {
  const title = keywords(thread.title ?? "");
  const task = keywords(thread.task ?? "");
  const reply = keywords(thread.lastMessage ?? "");
  const contextPaths = pathsIn(`${thread.title ?? ""}\n${thread.task ?? ""}\n${thread.lastMessage ?? ""}`);
  const paths = [...mentionedPaths].filter((file) => contextPaths.has(file)).length;
  let score = paths * 6;
  let topicMatches = 0;
  for (const word of query) {
    if (title.has(word)) { score += 3; topicMatches++; }
    else if (task.has(word)) { score += 2; topicMatches++; }
    else if (reply.has(word)) score += 1;
  }
  const hasTopic = topicMatches >= 3 || (topicMatches === 2 && score >= 6);
  return paths || hasTopic ? score : 0;
}

export function decideThread({ text, mode, threads, now = Date.now() }) {
  if (/^[$/]/.test(text)) return { kind: "new", reason: "command" };
  if (mode === "new") return { kind: "new", reason: "explicit_new" };

  // Attachment upload paths carry no conversational intent.
  const message = text.split(/(?:^|\n\n)Attached files:\n/u, 1)[0];
  const query = keywords(message.slice(0, 4000));
  const mentionedPaths = pathsIn(message.slice(0, 4000));
  const matches = threads.filter((thread) => {
    const activity = Math.max(thread.lastMessageAt ?? 0, thread.inputAt ?? 0, thread.createdAt ?? 0);
    return activity >= now - WEEK;
  }).map((thread) => ({ thread, score: scoreThread(query, mentionedPaths, thread) }))
    .filter(({ score }) => score >= 6)
    .sort((a, b) => b.score - a.score);

  const [best, next] = matches;
  if (!best) return { kind: "new", reason: "no_match" };
  if (next && best.score - next.score < 3) return { kind: "new", reason: "ambiguous" };
  if (!best.thread.routeReady) return { kind: "new", reason: "blocked" };
  return { kind: "continue", reason: "matched", run: best.thread.id, title: best.thread.title };
}

/** Pin the destination before the inbox write. A retry after an ambiguous
 * connection failure must carry the same destination even after a restart. */
export function rememberThreadDecision(repoDir, { requestId, text, mode }, decide) {
  if (typeof requestId !== "string" || !REQUEST_ID.test(requestId)
      || !["auto", "new"].includes(mode) || typeof text !== "string" || !text.trim()) {
    throw Object.assign(new Error("A thread message requires text, a routing mode, and a request ID."), { code: "bad_request" });
  }
  const digest = createHash("sha256").update(mode).update("\0").update(text).digest("hex");
  const dir = path.join(repoDir, ".rudder", "thread-decisions");
  const file = path.join(dir, `${requestId}.json`);
  function read() {
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    if (saved.digest !== digest) {
      throw Object.assign(new Error("This request ID already belongs to another message."), { code: "bad_request" });
    }
    return saved.decision;
  }
  try {
    return read();
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const decision = decide();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `.${randomUUID()}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify({ digest, decision }), { flag: "wx", mode: 0o600 });
  try {
    fs.linkSync(tmp, file);
    return decision;
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    return read();
  } finally {
    fs.unlinkSync(tmp);
  }
}
