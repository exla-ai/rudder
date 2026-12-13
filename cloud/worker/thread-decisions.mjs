import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const REQUEST_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const WEEK = 7 * 24 * 60 * 60 * 1000;
const FIVE_MINUTES = 5 * 60 * 1000;
const MAX_TIE_BREAK_CANDIDATES = 5;
const DEFAULT_TIE_BREAK_TIMEOUT_MS = 5000;

const OTHER_WORDS = new Set(
  "about again agent another also because build can change check code could continue does doing done fix from have help here into issue just keep make more need next only please project same should some still task that the their them then there these they thing this those thread through update use using want what when where which while will with work would your".split(" "),
);

const SHORT_REPLY_EXACT = new Set([
  "y", "yes", "yeah", "yep", "yup", "ya", "ok", "okay", "k", "kk", "sure",
  "no", "nope", "nah", "n", "lgtm", "approved", "approve", "confirmed", "confirm",
  "agreed", "agree", "thanks", "thank you", "thx", "great", "perfect", "cool",
  "nice", "good", "fine", "done", "ready", "proceed", "continue", "resume",
  "retry", "cancel", "stop", "abort", "skip", "wait", "nevermind", "never mind",
  "go ahead", "go for it", "do it", "please do", "sounds good", "looks good",
  "that works", "works for me", "keep going", "try again", "check again",
  "run again", "test again", "hold on", "not yet", "yes please", "no thanks",
  "both", "neither", "either", "all", "none", "first", "second", "third",
  "first one", "second one", "third one", "the first one", "the second one",
]);

const FOLLOWUP_MARKERS = new Set([
  "yes", "yeah", "yep", "yup", "ok", "okay", "sure", "no", "nope", "nah",
  "it", "this", "that", "them", "those", "again", "retry", "continue",
  "proceed", "ahead", "option", "choice", "one", "both", "either", "neither",
  "first", "second", "third", "lgtm", "approved", "approve", "cancel", "stop",
  "skip", "wait", "still", "status", "done", "ready", "working",
]);

const FOLLOWUP_FILLERS = new Set([
  ...FOLLOWUP_MARKERS,
  "good", "looks", "sounds", "works", "please", "thanks", "run", "try",
  "do", "go", "let", "lets", "now", "already", "and", "the", "for",
]);

function tokens(text) {
  return (String(text ?? "").normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}+#.-]*/gu) ?? [])
    .map((word) => word.replace(/[.-]+$/u, ""))
    .filter((word) => word.length >= 3 && !OTHER_WORDS.has(word) && !/^\d+$/u.test(word));
}

function keywords(text) {
  return new Set(tokens(text));
}

function bigrams(words) {
  const result = new Set();
  for (let i = 0; i + 1 < words.length; i += 1) {
    result.add(`${words[i]} ${words[i + 1]}`);
  }
  return result;
}

function normalizePath(raw) {
  if (typeof raw !== "string") return "";
  let value = raw.trim().replace(/\\/g, "/");
  while (value.startsWith("./")) value = value.slice(2);
  if (!value || value.startsWith("../") || value.includes("/../") || value === "..") return "";
  return value;
}

function normalizeDir(raw) {
  const value = normalizePath(raw);
  if (!value) return "";
  const dir = value.endsWith("/") ? value : `${value}/`;
  const parts = dir.split("/").filter(Boolean);
  if (parts.length === 0 || parts.every((part) => /^\d+$/u.test(part))) return "";
  return `${parts.join("/")}/`;
}

function dirDepth(dir) {
  return dir.split("/").filter(Boolean).length;
}

function parentDirs(filePath) {
  const parts = filePath.split("/").filter(Boolean);
  const dirs = [];
  for (let i = parts.length - 1; i >= 1; i -= 1) {
    dirs.push(`${parts.slice(0, i).join("/")}/`);
  }
  return dirs;
}

function pathsIn(text) {
  // A project-relative path is a stronger clue than a common basename.
  const out = new Set();
  const matches = String(text ?? "").match(/(?<![\w/])(?:\.\/)?(?:[\w.-]+\/)+[\w.-]+\.[\w]+\b/g) ?? [];
  for (const raw of matches) {
    const clean = normalizePath(raw);
    if (clean) out.add(clean);
  }
  return out;
}

function dirsIn(text, extractedPaths = new Set()) {
  const out = new Set();
  for (const file of extractedPaths) {
    for (const dir of parentDirs(file)) out.add(dir);
  }
  const matches = String(text ?? "").match(/(?<![\w/:])(?:\.\/)?(?:[\w.-]+\/)+/g) ?? [];
  for (const raw of matches) {
    const clean = normalizeDir(raw);
    if (!clean) continue;
    out.add(clean);
    const parts = clean.split("/").filter(Boolean);
    for (let i = parts.length - 1; i >= 1; i -= 1) {
      out.add(`${parts.slice(0, i).join("/")}/`);
    }
  }
  return out;
}

function bareDirsIn(text) {
  const out = new Set();
  const matches = String(text ?? "").match(/(?<![\w/:.])(?:\.\/)?[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*(?![\w./])/g) ?? [];
  for (const raw of matches) {
    const clean = normalizeDir(raw);
    if (clean && dirDepth(clean) >= 2) out.add(clean);
  }
  return out;
}

function threadTouchedPaths(thread) {
  const files = new Set();
  const dirs = new Set();
  const sources = [
    ...(Array.isArray(thread?.touchedFiles) ? thread.touchedFiles : []),
    ...(Array.isArray(thread?.ledger?.touchedFiles) ? thread.ledger.touchedFiles : []),
  ];
  for (const entry of sources) {
    if (typeof entry !== "string") continue;
    if (entry.trim().endsWith("/")) {
      const dir = normalizeDir(entry);
      if (dir) {
        dirs.add(dir);
        const parts = dir.split("/").filter(Boolean);
        for (let i = parts.length - 1; i >= 1; i -= 1) {
          dirs.add(`${parts.slice(0, i).join("/")}/`);
        }
      }
      continue;
    }
    const clean = normalizePath(entry);
    if (!clean) continue;
    files.add(clean);
    for (const dir of parentDirs(clean)) dirs.add(dir);
  }
  return { files, dirs };
}

function threadActivity(thread) {
  return Math.max(
    Number.isFinite(thread?.updatedAt) ? thread.updatedAt : 0,
    Number.isFinite(thread?.lastMessageAt) ? thread.lastMessageAt : 0,
    Number.isFinite(thread?.inputAt) ? thread.inputAt : 0,
    Number.isFinite(thread?.createdAt) ? thread.createdAt : 0,
  );
}

function hasTimestamp(thread) {
  return [thread?.updatedAt, thread?.lastMessageAt, thread?.inputAt, thread?.createdAt]
    .some((value) => Number.isFinite(value) && value > 0);
}

function isFreshThread(thread, now) {
  if (thread?.active === true) return true;
  if (hasTimestamp(thread)) return threadActivity(thread) >= now - WEEK;
  return thread?.hasOpenAsk === true;
}

function ledgerCompletedText(thread) {
  return Array.isArray(thread?.ledger?.completedTasks)
    ? thread.ledger.completedTasks.filter((item) => typeof item === "string").join("\n")
    : "";
}

function stripPathTokens(text) {
  return String(text ?? "")
    .replace(/(?<![\w/])(?:\.\/)?(?:[\w.-]+\/)+[\w.-]+\.[\w]+\b/g, " ")
    .replace(/(?<![\w/:])(?:\.\/)?(?:[\w.-]+\/)+/g, " ")
    .replace(/(?<![\w/:.])(?:\.\/)?[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*(?![\w./])/g, " ");
}

function scoreThread(query, queryBigrams, nonPathQuery, nonPathBigrams, mentionedPaths, mentionedDirs, thread) {
  const titleWords = tokens(thread.title ?? "");
  const goalWords = tokens(thread.ledger?.goal ?? "");
  const taskWords = tokens(thread.task ?? "");
  const completedText = ledgerCompletedText(thread);
  const completedWords = tokens(completedText);

  const title = new Set(titleWords);
  const goal = new Set(goalWords);
  const task = new Set(taskWords);
  const completed = new Set(completedWords);
  const reply = keywords(thread.lastMessage ?? "");

  const titleBg = bigrams(titleWords);
  const goalBg = bigrams(goalWords);
  const taskBg = bigrams(taskWords);
  const completedBg = bigrams(completedWords);

  const { files: ledgerFiles, dirs: ledgerDirs } = threadTouchedPaths(thread);
  const topicText = `${thread.title ?? ""}\n${thread.task ?? ""}\n${thread.ledger?.goal ?? ""}\n${completedText}`;
  const topicContextPaths = pathsIn(topicText);
  const replyPaths = pathsIn(thread.lastMessage ?? "");
  const topicContextDirs = dirsIn(topicText, topicContextPaths);
  const ownedDirs = new Set([...ledgerDirs, ...topicContextDirs]);

  let score = 0;
  let exactPathMatches = 0;
  const matchedFiles = [];
  for (const file of mentionedPaths) {
    if (ledgerFiles.has(file)) {
      score += 8;
      exactPathMatches += 1;
      matchedFiles.push(file);
    } else if (topicContextPaths.has(file) || replyPaths.has(file)) {
      score += 6;
      exactPathMatches += 1;
      matchedFiles.push(file);
    }
  }

  let deepDirMatches = 0;
  const sortedMentionedDirs = [...mentionedDirs].sort((a, b) => dirDepth(b) - dirDepth(a));
  const matchedDirs = [];
  for (const dir of sortedMentionedDirs) {
    if (matchedFiles.some((file) => file.startsWith(dir))) continue;
    if (matchedDirs.some((deeper) => deeper.startsWith(dir))) continue;
    if (ownedDirs.has(dir)) {
      const depth = dirDepth(dir);
      if (depth >= 2) {
        score += 4;
        deepDirMatches += 1;
      } else {
        score += 1;
      }
      matchedDirs.push(dir);
    }
  }

  // Avoid double-counting path segments already credited by exact path or directory matches.
  const activeQuery = (exactPathMatches > 0 || matchedDirs.length > 0) ? nonPathQuery : query;
  const activeBigrams = (exactPathMatches > 0 || matchedDirs.length > 0) ? nonPathBigrams : queryBigrams;

  let topicMatches = 0;
  for (const word of activeQuery) {
    if (title.has(word) || goal.has(word)) {
      score += 3;
      topicMatches += 1;
    } else if (task.has(word) || completed.has(word)) {
      score += 2;
      topicMatches += 1;
    } else if (reply.has(word)) {
      score += 1;
    }
  }

  let bigramMatches = 0;
  for (const bg of activeBigrams) {
    if (titleBg.has(bg) || goalBg.has(bg)) {
      score += 3;
      bigramMatches += 1;
    } else if (taskBg.has(bg) || completedBg.has(bg)) {
      score += 2;
      bigramMatches += 1;
    }
  }

  const hasTopic = topicMatches >= 3
    || (topicMatches === 2 && score >= 6)
    || (bigramMatches >= 1 && score >= 6)
    || (deepDirMatches >= 1 && score >= 6);
  return exactPathMatches > 0 || hasTopic ? score : 0;
}

function isShortFollowUp(message, query, mentionedPaths, mentionedDirs) {
  const trimmed = message.trim();
  if (!trimmed || trimmed.length > 80) return false;
  if (mentionedPaths.size > 0 || mentionedDirs.size > 0) return false;
  const normalized = trimmed
    .normalize("NFKC")
    .toLowerCase()
    .replace(/^[\s"'`([{-]+|[\s"'`)\]}.,!?;:]+$/gu, "")
    .replace(/\s+/g, " ");
  if (!normalized) return false;
  const rawWords = normalized.split(" ").filter(Boolean);
  if (rawWords.length === 0 || rawWords.length > 6) return false;
  if (SHORT_REPLY_EXACT.has(normalized)) return true;
  if (/^(?:option\s+)?[a-d1-9]$/i.test(normalized)) return true;

  const cleanedWords = rawWords.map((word) => word.replace(/[^a-z0-9]/g, "")).filter(Boolean);
  const hasMarker = cleanedWords.some((word) => FOLLOWUP_MARKERS.has(word));
  if (!hasMarker) return false;
  const domainKeywords = [...query].filter((word) => !FOLLOWUP_FILLERS.has(word));
  return domainKeywords.length <= 1;
}

function isShortOpenAskReply(message, query, mentionedPaths, mentionedDirs) {
  if (isShortFollowUp(message, query, mentionedPaths, mentionedDirs)) return true;
  const trimmed = message.trim();
  if (!trimmed || trimmed.length > 48) return false;
  if (mentionedPaths.size > 0 || mentionedDirs.size > 0) return false;
  const rawWords = trimmed.split(/\s+/).filter(Boolean);
  return rawWords.length >= 1 && rawWords.length <= 2 && query.size <= 2;
}

function findActiveCollision(mentionedPaths, mentionedDirs, threads) {
  if (mentionedPaths.size === 0 && mentionedDirs.size === 0) return null;
  const sortedMentionedDirs = [...mentionedDirs].sort((a, b) => dirDepth(b) - dirDepth(a));
  const candidates = [];

  for (const thread of threads) {
    if (thread?.active !== true || thread?.routeReady === false) continue;
    const { files: ledgerFiles, dirs: ledgerDirs } = threadTouchedPaths(thread);
    const topicText = `${thread.title ?? ""}\n${thread.task ?? ""}\n${thread.ledger?.goal ?? ""}\n${ledgerCompletedText(thread)}`;
    const contextFiles = pathsIn(topicText);
    const contextDirs = dirsIn(topicText, contextFiles);
    const ownerFiles = new Set([...ledgerFiles, ...contextFiles]);
    const ownerDirs = new Set([...ledgerDirs, ...contextDirs]);

    let overlapScore = 0;
    let exactMatches = 0;
    const overlappingPaths = [];
    const matchedFiles = [];

    for (const file of mentionedPaths) {
      if (ownerFiles.has(file)) {
        overlapScore += 6;
        exactMatches += 1;
        matchedFiles.push(file);
        overlappingPaths.push(file);
      }
    }

    const matchedDirs = [];
    for (const dir of sortedMentionedDirs) {
      if (matchedFiles.some((file) => file.startsWith(dir))) continue;
      if (matchedDirs.some((deeper) => deeper.startsWith(dir))) continue;
      if (ownerDirs.has(dir)) {
        overlapScore += dirDepth(dir) >= 2 ? 4 : 2;
        matchedDirs.push(dir);
        overlappingPaths.push(dir);
      }
    }

    if (overlapScore >= 4) {
      candidates.push({
        owner: thread,
        overlapScore,
        exactMatches,
        overlappingPaths,
        activity: threadActivity(thread),
      });
    }
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => (
    b.overlapScore - a.overlapScore
    || b.exactMatches - a.exactMatches
    || b.activity - a.activity
  ));
  return candidates[0];
}

function evaluateThreadDecision({ text, mode, threads, now = Date.now() }) {
  const rawText = typeof text === "string" ? text : "";
  const list = Array.isArray(threads) ? threads : [];

  if (/^[$/]/.test(rawText)) {
    return { decision: { kind: "new", reason: "command" }, ambiguousCandidates: [] };
  }

  // Attachment upload paths carry no conversational intent.
  const message = rawText.split(/(?:^|\n\n)Attached files:\n/u, 1)[0];
  const sample = message.slice(0, 4000);
  const queryWords = tokens(sample);
  const query = new Set(queryWords);
  const queryBigrams = bigrams(queryWords);
  const nonPathWords = tokens(stripPathTokens(sample));
  const nonPathQuery = new Set(nonPathWords);
  const nonPathBigrams = bigrams(nonPathWords);
  const mentionedPaths = pathsIn(sample);
  const mentionedDirs = dirsIn(sample, mentionedPaths);
  const matchingDirs = new Set([...mentionedDirs, ...bareDirsIn(sample)]);

  if (mode === "new") {
    const collision = findActiveCollision(mentionedPaths, matchingDirs, list);
    const decision = collision
      ? {
        kind: "new",
        reason: "explicit_new",
        collisionWarning: {
          run: collision.owner.id,
          title: collision.owner.title,
          overlappingPaths: collision.overlappingPaths,
        },
      }
      : { kind: "new", reason: "explicit_new" };
    return { decision, ambiguousCandidates: [] };
  }

  const freshThreads = list.filter((thread) => isFreshThread(thread, now));
  const matches = freshThreads
    .map((thread) => ({
      thread,
      score: scoreThread(query, queryBigrams, nonPathQuery, nonPathBigrams, mentionedPaths, matchingDirs, thread),
    }))
    .filter(({ score }) => score >= 6)
    .sort((a, b) => b.score - a.score);

  const [best, next] = matches;
  let decision = null;
  let ambiguousCandidates = [];

  if (best) {
    if (next && best.score - next.score < 3) {
      decision = { kind: "new", reason: "ambiguous" };
      ambiguousCandidates = matches.filter((item) => best.score - item.score < 3);
    } else if (best.thread.routeReady === false) {
      decision = { kind: "new", reason: "blocked" };
    } else {
      return {
        decision: { kind: "continue", reason: "matched", run: best.thread.id, title: best.thread.title },
        ambiguousCandidates: [],
      };
    }
  } else {
    // Open ask and single recent thread routing for short replies.
    const openAskThreads = freshThreads.filter((thread) => thread?.hasOpenAsk === true);
    if (openAskThreads.length === 1 && isShortOpenAskReply(message, query, mentionedPaths, mentionedDirs)) {
      const target = openAskThreads[0];
      if (target.routeReady === false) {
        decision = { kind: "new", reason: "blocked" };
      } else {
        return {
          decision: { kind: "continue", reason: "open_ask", run: target.id, title: target.title },
          ambiguousCandidates: [],
        };
      }
    } else if (openAskThreads.length > 1 && isShortOpenAskReply(message, query, mentionedPaths, mentionedDirs)) {
      decision = { kind: "new", reason: "ambiguous" };
      ambiguousCandidates = openAskThreads.map((thread) => ({ thread, score: 0 }));
    } else if (openAskThreads.length === 0 && isShortFollowUp(message, query, mentionedPaths, mentionedDirs)) {
      const recentThreads = freshThreads.filter((thread) => hasTimestamp(thread) && threadActivity(thread) >= now - FIVE_MINUTES);
      if (recentThreads.length === 1) {
        const target = recentThreads[0];
        if (target.routeReady === false) {
          decision = { kind: "new", reason: "blocked" };
        } else {
          return {
            decision: { kind: "continue", reason: "recent_followup", run: target.id, title: target.title },
            ambiguousCandidates: [],
          };
        }
      } else {
        decision = { kind: "new", reason: "no_match" };
      }
    } else {
      decision = { kind: "new", reason: "no_match" };
    }
  }

  // File-ownership collision guard when deterministic routing would spawn a new chat.
  if (decision.kind === "new") {
    const collision = findActiveCollision(mentionedPaths, matchingDirs, list);
    if (collision) {
      return {
        decision: {
          kind: "continue",
          reason: "collision_avoided",
          run: collision.owner.id,
          title: collision.owner.title,
          collision: {
            run: collision.owner.id,
            overlappingPaths: collision.overlappingPaths,
          },
        },
        ambiguousCandidates: [],
      };
    }
  }

  return { decision, ambiguousCandidates };
}

export function decideThread({ text, mode, threads, now = Date.now() }) {
  return evaluateThreadDecision({ text, mode, threads, now }).decision;
}

export async function decideThreadAsync({
  text,
  mode,
  threads,
  now = Date.now(),
  semanticTieBreak = null,
  tieBreakTimeoutMs = DEFAULT_TIE_BREAK_TIMEOUT_MS,
}) {
  const { decision, ambiguousCandidates } = evaluateThreadDecision({ text, mode, threads, now });
  if (
    decision.kind !== "new"
    || decision.reason !== "ambiguous"
    || typeof semanticTieBreak !== "function"
    || ambiguousCandidates.length === 0
  ) {
    return decision;
  }

  const bounded = ambiguousCandidates.slice(0, MAX_TIE_BREAK_CANDIDATES);
  const candidates = bounded.map(({ thread, score }) => ({
    id: thread.id,
    title: thread.title ?? "",
    task: typeof thread.task === "string" ? thread.task.slice(0, 400) : "",
    lastMessage: typeof thread.lastMessage === "string" ? thread.lastMessage.slice(0, 400) : "",
    touchedFiles: [...threadTouchedPaths(thread).files].slice(0, 20),
    ledger: thread.ledger ?? null,
    routeReady: thread.routeReady !== false,
    active: thread.active === true,
    hasOpenAsk: thread.hasOpenAsk === true,
    score,
  }));

  const timeoutMs = Number.isFinite(Number(tieBreakTimeoutMs)) && Number(tieBreakTimeoutMs) > 0
    ? Number(tieBreakTimeoutMs)
    : DEFAULT_TIE_BREAK_TIMEOUT_MS;

  let timer;
  let selection;
  try {
    selection = await Promise.race([
      Promise.resolve().then(() => semanticTieBreak({
        text: String(text ?? "").slice(0, 4000),
        candidates,
      })),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("semantic tie-break timed out")), timeoutMs);
      }),
    ]);
  } catch {
    return decision;
  } finally {
    clearTimeout(timer);
  }

  if (!selection) return decision;
  if (typeof selection === "object" && selection.kind === "new") return decision;

  const chosenId = typeof selection === "string"
    ? selection
    : (typeof selection === "object"
      ? (selection.run ?? selection.id ?? selection.threadId ?? null)
      : null);

  if (typeof chosenId !== "string" || !chosenId) return decision;
  const chosen = bounded.find(({ thread }) => thread.id === chosenId);
  if (!chosen) return decision;
  if (chosen.thread.routeReady === false) return { kind: "new", reason: "blocked" };

  return {
    kind: "continue",
    reason: "semantic_tiebreak",
    run: chosen.thread.id,
    title: chosen.thread.title,
  };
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
