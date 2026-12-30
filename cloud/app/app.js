// Rudder phone app. Plain ES modules, no build step.
import {
  icon, toolIcon, h, setText, reconcile, animateReorder, renderMarkdown, renderQuestion, renderTyped, loadMarkdown, onMarkdownReady,
  markdownReady, markdownPreview, renderMarkdownExcerpt, copyText, escapeHtml,
} from "/app/render.js";

import {
  app, NATIVE, PLATFORM, postNative, openExternal, ls, coarse, fitTextarea, toMs, rel, ApiError, api, livePoll, checkQuiet, watchWorkerInstall, toast, confirmDialog, track, showError, openSheet,
  noteAppOpened, noteSignInViewed, noteSignInClicked, noteSignedIn, noteScreenInVisit, watchVisits, accountUsageLabel,
} from "/app/core.js";
import {
  agentStatus, answeredAsks, backgroundLabel, canMergeChanges, failedTurn, isFinished,
  agentGroup, needsYou, pendingAsks, statusOf,
} from "./agent-status.js";
import { inputBlocked, inputNotice, inputNoteHtml, watchInput } from "./input-block.js";
import { PlanView, planOf } from "/app/plan.js";
import { AgentStats, PlanUsage } from "/app/agent-stats.js";
import { ContextMeter } from "/app/context-meter.js";
import { noticeParts } from "/app/notice-text.js";
import { GoalChip } from "/app/goal-chip.js";
import { filesButton, followFiles, syncEditor, openAgentEditor } from "/app/files-panel.js";
import { diffButton, diffOpen, followDiff, openDiffGuide, openDiffPanel, toggleDiffPanel } from "/app/diff-panel.js";
import { canvasButton, followCanvas } from "/app/canvas-panel.js";
import { followPreview, openPreviewPanel, previewButton, previewOpen, togglePreviewPanel } from "/app/preview-panel.js";
import { classifyFleet } from "./all-agents-state.js";
import { bindNeedsDeckShortcuts, openNeedsDeck, triagePill, permissionReview } from "/app/needs-deck.js";
import { FilesHubScreen } from "/app/files-hub.js";
import { ArtifactScreen, ArtifactsFolder, ArtifactsSection, onArtifactsChange } from "/app/artifacts.js";
import { NOTES_ICON, followNotes, notesButton, openNotes } from "/app/notes.js";
import { btwButton, followBtw, openBtw } from "/app/btw-panel.js";
import { followTerminal, setTerminal, terminalOpen } from "/app/terminal-panel.js";
import { followShell, setShell, shellOpen } from "/app/shell-panel.js";
import { followFileLink, mountFileRefs } from "/app/file-link.js";
import { sideHasFocus, sideOccupant, wirePaneDividers } from "/app/side-panel.js";
import { mountCommandPalette, openPicker } from "/app/command-palette.js";
import { chatFind, mountChatFindKey } from "/app/chat-find.js";
import { mountGlobalSearch, openGlobalSearch } from "/app/global-search.js";
import { isChatRoute, Tabs } from "/app/tabs.js";
import { agentModelLabel, openModelPicker, modelChip, mountChatModelControl } from "/app/model-picker.js";
import { mountPromptSuggestion } from "/app/prompt-suggest.js";
import { mountSlashMenu } from "/app/slash-menu.js";
import { chatEdit } from "/app/chat-edit.js";
import { mountQuoteReply, paintQuote } from "/app/quote-reply.js";
import { duration, paintSubagent } from "/app/subagents.js";
import { paintToolFiles, paintToolOutput, toolFilesSig } from "/app/tool-files.js";
import { toolImages } from "/app/tool-images.js";
import { COMPACTING_HTML, compactHasDetail, compactHtml, paintCompacting, paintCompaction } from "/app/compaction.js";
import { mountSubagentTray } from "/app/subagent-tray.js";
import { mountRunningStrip } from "/app/running-strip.js";
import { applyAgentEdits, branchAgent, closeAgent, editInPlace, isMenuKey, isRenaming, pinAgent, renameAgent, rowMenu, showAgentMenu } from "/app/agent-menu.js";
import { taskRecommendation } from "/app/task-recommendation.js";
import { beginLaunch, dismissLaunch, launchedRun } from "/app/launch.js";
import { chatMessageSizeError } from "/app/chat-message.js";
import { awaitsReceipt, decodePending, encodePending, isCommand, leavesRecord, seenIdsOf, sendAttempts, sentAfter, settlePending, unanswered, withAttachments } from "/app/pending.js";
import { SettingsScreen, JoinScreen, SlackLinkScreen, rememberPendingLink, takePendingLink } from "/app/org.js";
import { openTour, tourDue } from "/app/tutorial.js";
import { canOpenOnMac, openCopyOnMac, MAC_ICON } from "/app/mac-local.js";
import { TeamScreen, loadTeamFor, teamAgent, teamPath, hasTeam, memberName, firstName } from "/app/team.js";
import { ALL_PATH, allAgentPath, AllAgentsScreen, MissionControlDeck, allAgentsButton, coordinatorTool } from "/app/all-agents.js";
import { TailscaleRow } from "/app/tailscale-step.js";
import { MachineScreen, WarmChip } from "/app/machine-panel.js";
import { openMcpPanel } from "/app/mcp-panel.js";
import { autoReportUiError, feedbackButton, openFeedbackModal, recordUiDiag } from "/app/feedback.js";
import { createBuildCheck } from "/app/build-check.js";
import { forgetLastSeen, lastSeen, lastSeenLabel, seeing } from "/app/last-seen.js";
import { unsavedFileEdits } from "/app/file-view.js";
import { openMonitorCenter } from "/app/monitor-center.js";
import { MONITORS_PATH, MonitorsScreen, monitorPath, monitorsButton, openMonitorForm } from "/app/monitors-page.js";
import { watchMonitors } from "/app/monitors-state.js";
import { FlowScreen } from "/app/flow-screen.js";
import { ModeSwitcher, SlackChannelScreen, activeSlackThread, configureThreads, closeSlackThread, isSlackMode, openSlackThread, startConversationThread, threadsButton, updateSlackThread } from "/app/slack-mode.js";
import { feel, triggerHaptic } from "/app/feel.js";
import { agentNotificationId, clearAgentNotification, dispatchAgentEvents, refreshNotificationStatus, syncActiveNeedNotifications, syncSystemNotifications } from "/app/notifications.js";

function dayLabel(ms) {
  const d = new Date(ms), now = new Date();
  const start = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((start(now) - start(d)) / 86400000);
  if (diff === 0) return "Today";
  if (diff === 1) return "Yesterday";
  return d.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
}

/* ------------------------------------------------------------------ */
/* Store                                                               */
/* ------------------------------------------------------------------ */

const store = {
  state: null,
  // The project list this browser last saw (last-seen.js), only until the first
  // state arrives and only drawn by the home screen: never a source of status.
  lastSeen: null,
  stateError: null,
  signedOut: false,
  transcripts: new Map(),   // `${ws}|${run}` -> transcript
  earlier: new Map(),       // `${ws}|${run}` -> {conversation,pin,cursor,messages,edits,loading}: pages loaded above it
  pending: new Map(),       // `${ws}|${run}` -> [{id,text,ts,state}]
  expanded: new Set(),      // tool message keys
  showMore: new Set(),
  // `${ws}|${run}|${id}` -> {detail, message} | {detail, loading} | {detail, error}: a
  // message whole (a tool's output, a subagent's work, a compaction's
  // summary), fetched when it opens. The chat poll sends each one's `detail`
  // token in its place (worker/transcripts.mjs transcriptPoll).
  details: new Map(),
  drafts: ls.get("rudder.drafts", {}),
  badge: -1,
};

const PENDING_STORAGE_KEY = "rudder.pendingSends";
let pendingHome = null;
let savedPending = null;
let pendingStorageWarned = false;

function pendingStorageError() {
  if (!pendingStorageWarned) toast("This tab could not save outgoing messages. Check that browser storage is available.", { error: true });
  pendingStorageWarned = true;
}

function restorePending(home) {
  if (home === pendingHome) return;
  pendingHome = home;
  store.pending = new Map();
  savedPending = null;
  if (!home) return;
  try {
    savedPending = sessionStorage.getItem(PENDING_STORAGE_KEY);
    store.pending = decodePending(home, savedPending);
  } catch {
    pendingStorageError();
  }
}

function savePending(pending = store.pending) {
  if (!pendingHome || pending !== store.pending) return false;
  const next = encodePending(pendingHome, pending);
  if (savedPending === next) return true;
  try {
    if (next === null) sessionStorage.removeItem(PENDING_STORAGE_KEY);
    else sessionStorage.setItem(PENDING_STORAGE_KEY, next);
    savedPending = next;
    pendingStorageWarned = false;
    return true;
  } catch {
    pendingStorageError();
    return false;
  }
}

// A channel send can be routed to any chat in its project. Preserve the
// transcript baselines before the request, then follow the chosen chat's
// receipt and transcript through the ordinary pending-message controls.
function prepareThreadSend(ws) {
  const pending = store.pending;
  const before = new Map();
  for (const a of findProject(ws)?.agents || []) {
    const messages = store.transcripts.get(agentKey(ws, a.id))?.messages;
    const lastActivity = Math.max(toMs(a.lastMessageAt) ?? -Infinity, toMs(a.inputAt) ?? -Infinity);
    before.set(a.id, { messages, lastActivity });
  }
  return ({ run, requestId, text, files, queued }) => {
    if (pending !== store.pending || !pendingHome) return;
    const key = agentKey(ws, run);
    const list = pending.get(key) || [];
    if (list.some((item) => item.requestId === requestId)) return;
    const baseline = before.get(run);
    const lastSeen = sentAfter(baseline?.messages);
    const after = Math.max(lastSeen, baseline?.lastActivity ?? -Infinity);
    pending.set(key, [...list, {
      id: `pending-${requestId}`, requestId, text, ts: Date.now(),
      files: files.map(({ name, path, url }) => ({ name, path, url })),
      state: queued ? "queued" : "sent", after,
      seenIds: baseline?.messages && lastSeen === after ? seenIdsOf(baseline.messages) : undefined,
    }]);
    savePending(pending);
  };
}

// A chat closed while open (AgentScreen paintClosedChat).
const CLOSED_STATUS = { label: "Closed", cls: "s-idle" };
// A finished turn shorter than this shows no "Worked for" line.
const SHORT_TURN_MS = 5000;
// A compaction marker this soon after the running card left settles in from it.
const COMPACT_FRESH_MS = 15_000;
// A message from another agent longer than this shows its first lines and Show more.
const PEER_LONG_CHARS = 320;
const PEER_LONG_LINES = 5;
// Threads mode reads the same labels and "needs you" as every other screen (slack-mode.js).
configureThreads({
  statusLabel: (a) => agentStatus(a)?.label || a?.status || "Idle",
  needsYou,
  isUnread: (ws, run) => threadUnread(ws, run),
  select: selectSlackThread,
  expand: expandSlackThread,
  dismiss: dismissSlackThread,
  prepareSend: prepareThreadSend,
  canOpenBeside: () => !!desktop && SPLIT_MQ.matches,
  // The thread open in the panel goes beside this one; with none, pick one.
  openBeside: (ws, run) => {
    const open = activeSlackThread();
    if (open && (open.ws !== ws || open.run !== run)) desktop.openBeside(open, { ws, run });
    else pickBeside({ ws, run });
  },
});
const backendLabel = (a) => agentModelLabel(a);

// The "All agents" chat's hidden project (all-agents.js) is found too, never listed.
function findProject(ws) {
  const coordinator = store.state?.coordinator;
  return store.state?.projects?.find((p) => p.workspaceId === ws) || (coordinator?.workspaceId === ws ? coordinator : null);
}
function findAgent(ws, run) { return findProject(ws)?.agents?.find((a) => a.id === run) || null; }
function needsList() {
  return classifyFleet(store.state).needs;
}

// The feature modules (org.js, model-picker.js, plan.js, ...)
// reach the router and store through `app`.
Object.assign(app, {
  findProject, waitForAgent, finishLaunch, currentScreen: () => screen.el,
  store, navigate: (...a) => navigate(...a), goBack: (...a) => goBack(...a), refreshState: () => refreshState(), refreshAfterLaunch,
  updateScreen: () => updateScreen(), onSignedOut: () => handleSignedOut(), signOut: () => signOut(), deleteAccount: () => deleteAccount(),
  openComputerSignIn: (c) => openComputerSignIn(c), openGithubConnect: () => openGithubConnect(),
  githubState: (st) => githubState(st), machineLabel: (hm) => machineLabel(hm), isDesktop: () => isDesktop(),
  // team.js: a teammate's agent reads with the same labels as your own.
  teamStatus: agentStatus,
  backendLabel: (a) => backendLabel(a),
  // org.js: Settings lists the same Claude Code / Codex rows as the home screen.
  accountsCard: () => AccountsCard(),
  // tailscale-step.js: Tailscale's sign-in page, the way agent sign-ins open theirs.
  openSignInPage: (url) => openSignInPage(url),
  openFeedback: (opts) => openFeedbackModal(opts),
  autoReportError: (opts) => autoReportUiError(opts),
  openNotifications: () => openMonitorCenter({ store, navigate, tab: "inbox" }),
  // The Monitors page, or its form: "new" for any kind, "routine" for a scheduled task.
  openMonitors(form) {
    const workspaceId = parseRoute(location.pathname).ws;
    if (form) openMonitorForm({ store, kind: form === "routine" ? "routine" : "http", workspaceId });
    else navigate(MONITORS_PATH);
  },
});

// When an agent you are not looking at newly needs you (the same rows as the
// Needs you list) or finishes its turn, its rows get an unread dot until its
// chat is opened. The Mac shell posts a notification for one that needs you;
// the web app and the phone say both in a toast with Open. The first state is
// the baseline.
let seenAgents = null;
const unreadAgents = new Set();
const agentKey = (ws, run) => `${ws}|${run}`;
const isUnread = (ws, run) => unreadAgents.has(agentKey(ws, run));
// Device-local read positions for Threads. Only timestamps and IDs persist.
// Baseline on first visit, then include replies received while the app was shut.
let channelHome;
let readThrough = {};
const newReplies = new Set();
const threadUnread = (ws, run) => isUnread(ws, run) || newReplies.has(agentKey(ws, run));
const threadReplyAt = (a) => {
  const at = toMs(a?.lastMessageAt);
  return a?.lastMessage && at >= (toMs(a.createdAt) || 0) ? at : 0;
};
function syncThreadReads() {
  const home = store.state?.home?.id;
  if (!home) return;
  const storageKey = `rudder.threadReads.${home}`;
  if (home !== channelHome) {
    channelHome = home;
    readThrough = ls.get(storageKey, {});
    newReplies.clear();
  }
  const next = {};
  const first = !Object.keys(readThrough).length;
  for (const p of store.state.projects || []) {
    for (const a of p.agents || []) {
      const key = agentKey(p.workspaceId, a.id);
      const at = threadReplyAt(a);
      const last = readThrough[key] || 0;
      next[key] = first || chatInView(key) ? Math.max(at, last) : last;
      if (at > next[key]) newReplies.add(key);
      else newReplies.delete(key);
    }
  }
  if (Object.keys(next).length && JSON.stringify(next) !== JSON.stringify(readThrough)) {
    readThrough = next;
    ls.set(storageKey, next);
  }
}
// The agent screens mounted now (AgentScreen): a chat in view is read as it changes.
const mountedChats = new Set();
function chatInView(key) {
  if (document.hidden) return false;
  const side = sideOccupant()?.el;
  const sheet = side?.classList.contains("side-sheet") ? side : null;
  return [...mountedChats].some(({ key: chatKey, el }) => chatKey === key && el.isConnected
    && (!sheet || sheet.contains(el)) && el.getClientRects().length > 0);
}
function markRead(key) {
  const sep = key.indexOf("|");
  if (sep > 0) clearAgentNotification(key.slice(0, sep), key.slice(sep + 1));
  const readReply = newReplies.delete(key);
  if (readReply) {
    readThrough[key] = threadReplyAt(findAgent(key.slice(0, sep), key.slice(sep + 1)));
    ls.set(`rudder.threadReads.${channelHome}`, readThrough);
  }
  if (unreadAgents.delete(key) || readReply) queueMicrotask(updateScreen);
}
// What a row waits on, as its preview: the question or request, else the
// agent's last words, else the task as it was typed.
function askPreview(ask) {
  const input = ask?.input && typeof ask.input === "object" ? ask.input : null;
  if (!input) return null;
  if (Array.isArray(input.questions)) {
    const text = input.questions.map((q) => q?.question).filter((q) => typeof q === "string" && q).join(" ");
    return text ? { text, plain: true } : null;
  }
  if (ask.kind === "plan" && typeof input.plan === "string") return { text: input.plan, plain: false };
  const what = [input.command, input.file_path, input.path, input.url].find((v) => typeof v === "string" && v);
  return what ? { text: `${ask.tool}: ${what}`, plain: true } : null;
}
function rowPreview(a) {
  const ask = askPreview(pendingAsks(a)[0]);
  if (ask) return ask;
  const said = (a.lastMessage || a.summary || "").trim();
  return said ? { text: said, plain: false } : { text: (a.task || "").trim(), plain: true };
}
// Called with each new state's Needs you rows (refreshState).
function notifyNewNeeds(needs) {
  const needing = new Set(needs.map(({ p, a }) => agentKey(p.workspaceId, a.id)));
  syncActiveNeedNotifications(new Set(needs.map(({ p, a }) => agentNotificationId(p.workspaceId, a.id))));
  const seen = new Map();
  const events = [];
  for (const p of store.state?.projects || []) {
    for (const a of p.agents || []) {
      if (a.pending) continue;
      const key = agentKey(p.workspaceId, a.id);
      const complete = isFinished(a) || canMergeChanges(a);
      const now = {
        needs: needing.has(key) ? pendingAsks(a)[0]?.id || a.reason || a.status : null,
        replyAt: complete && a.lastMessageAt >= (a.inputAt || 0) ? a.lastMessageAt : null,
      };
      const was = seenAgents?.get(key);
      seen.set(key, { ...now, replyAt: now.replyAt || was?.replyAt || null });
      if (!seenAgents) continue;
      const replied = now.replyAt && was && now.replyAt > (was.replyAt || 0);
      const kind = now.needs && now.needs !== was?.needs ? "needs" : replied ? "done" : null;
      if (!kind || chatInView(key)) continue;
      unreadAgents.add(key);
      events.push({ kind, p, a });
    }
  }
  seenAgents = seen;
  if (!events.length) return;
  dispatchAgentEvents(events, { markdownPreview, rowPreview, agentStatus, agentPath, chatInView, agentKey, navigate });
}

let stateInflight = null;
let launchRefresh = null;

// A poll that started before the launch receipt can only see the old
// project. Share one fresh read across launches that finish during it.
function refreshAfterLaunch() {
  if (!stateInflight) return refreshState();
  launchRefresh ??= stateInflight.then(() => {
    launchRefresh = null;
    return refreshState();
  });
  return launchRefresh;
}

// A receipt may beat the server's project snapshot. Reconcile on the next
// ordinary state update instead of starting a second poll loop per launch.
const launchWaiters = new Set();
function waitForAgent(ws, run) {
  const ready = () => {
    const row = findAgent(ws, run);
    return !!row && !row.pending;
  };
  void refreshAfterLaunch();
  if (ready()) return true;
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      launchWaiters.delete(check);
      resolve(ready());
    };
    const check = () => { if (ready()) finish(); };
    const timer = setTimeout(finish, 15_000);
    launchWaiters.add(check);
  });
}

async function finishLaunch({ ws, run, thread, title, reply, open, focus, selection }) {
  const key = agentKey(ws, run);
  const draftKey = `msg:${key}`;
  if (reply) {
    const draft = [store.drafts[draftKey], reply].filter(Boolean).join("\n\n");
    store.drafts[draftKey] = draft;
    ls.set("rudder.drafts", store.drafts);
    // It may already be open in another pane when its receipt arrives.
    for (const chat of mountedChats) {
      if (chat.key !== key) continue;
      const input = chat.el._composerDrop.textarea;
      input.value = draft;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }
  }
  if (title.trim()) void renameAgent({ ws, run, find: () => findAgent(ws, run), title, repaint: updateScreen });
  if (!open) {
    toast(findAgent(ws, run) ? "Conversation started" : "Conversation started. Waiting for the project to update.");
    return;
  }
  if (thread) {
    selectSlackThread(ws, run);
    const opening = threadRouteJob;
    await opening;
    const active = activeSlackThread();
    if (threadRouteJob !== opening || active?.ws !== ws || active.run !== run) return;
  } else navigate(agentPath(ws, run));
  if (!focus) return;
  const chat = [...mountedChats].find((c) => c.key === key && c.el.isConnected);
  const input = chat?.el._composerDrop.textarea;
  if (!input || document.querySelector("dialog[open]")) return;
  if (document.activeElement !== document.body && !document.activeElement?.matches(".sl-th-back")) return;
  input.focus({ preventScroll: true });
  input.setSelectionRange(...selection);
}

// The state the server last sent and its ETag: a poll that finds it unchanged
// is a 304, and then the timed poll (`poll`) leaves the screen as it is. A
// refresh after something the person did repaints either way.
let stateTag = { state: null, etag: null };
// The last read ended because the connection went silent (core.js livePoll): the next poll goes at once.
let stateQuiet = false;
async function refreshState({ poll = false } = {}) {
  if (store.signedOut && !NATIVE) return;
  if (stateInflight) return stateInflight;
  stateInflight = (async () => {
    let changed = true;
    stateQuiet = false;
    const keep = seeing();
    try {
      const { data, etag } = await livePoll("/api/app/state", { etag: stateTag.state && stateTag.state === store.state ? stateTag.etag : null });
      changed = !poll || !!data || !!store.stateError || store.signedOut;
      if (data) {
        store.state = data;
        watchMonitors();
        stateTag = { state: data, etag };
        // Renames and pins made here until the dashboard publishes them (agent-menu.js).
        applyAgentEdits(store.state);
        for (const check of launchWaiters) check();
      }
      store.lastSeen = null;
      keep(store.state, hasTeam(store.state));
      restorePending(store.state?.home?.id ?? null);
      store.stateError = null;
      store.signedOut = false;
      noteSignedIn();
      // An invite or Slack link opened while signed out reopens once signed in.
      if (!store.pendingChecked) {
        store.pendingChecked = true;
        const pending = takePendingLink();
        if (pending && pending !== location.pathname) setTimeout(() => navigate(pending), 0);
      }
      const needs = needsList();
      const sysUnread = Number(store.state?.notifications?.unreadCount || 0);
      const count = needs.length + sysUnread;
      if (count !== store.badge) { store.badge = count; postNative({ type: "badge", count }); }
      syncThreadReads();
      notifyNewNeeds(needs);
      syncSystemNotifications(store.state?.notifications, { navigate });
      // First open on this device: the tour, once, when the app opens on the
      // home screen (tutorial.js). A later poll never pops it up mid-session.
      if (!store.tourChecked) {
        store.tourChecked = true;
        if (tourDue() && parseRoute(location.pathname).name === "home") openTour();
      }
    } catch (err) {
      stateQuiet = !!err.quiet;
      if (err.status !== 401 && !err.untold) {
        if (!store.stateError || store.stateError !== err.message) toast(err.message, { error: true });
        store.stateError = err.message;
      }
    } finally {
      stateInflight = null;
      if (stateQuiet) pollState();
      if (changed) updateScreen();
    }
  })();
  return stateInflight;
}

let nativeSignInRequested = false;
function handleSignedOut() {
  const was = store.signedOut;
  store.signedOut = true;
  store.lastSeen = null;
  forgetLastSeen();
  restorePending(null);
  if (NATIVE && !nativeSignInRequested) { nativeSignInRequested = true; postNative({ type: "signIn" }); }
  if (!was) mountScreen();
}

/* ------------------------------------------------------------------ */
/* Toasts + dialogs                                                    */
/* ------------------------------------------------------------------ */

async function openProjectRepo(repo, dlg) {
  try {
    const res = await api("/api/app/open", { method: "POST", body: { repo } });
    if (res?.home && store.state) store.state.home = res.home;
    dlg?.close();
    toast(`Opening ${repo}`);
    await refreshState();
    const ws = res?.workspace?.workspaceId || res?.workspace?.id;
    if (ws) navigate(projectPath(ws));
  } catch (err) { if (err.status !== 401) toast(err.message, { error: true }); }
}

// Add project: open one of your GitHub repos, or create a new one under your
// account or any org you belong to. The two are separate tabs because the
// owner filter for browsing and the owner a new repo goes under are separate
// choices.
// A project with no GitHub repo behind it: a new folder on the cloud machine
// (git init, no remote). Agents work in it the same way; merges stay on the
// machine instead of opening pull requests.
function openLocalProject() {
  const dlg = h(`<dialog class="sheet add-sheet" aria-label="New project"><div class="dialog">
    <div class="sheet-grab"></div>
    <div class="add-head"><h3>New project</h3><button type="button" class="icon-btn" data-act="close" aria-label="Close">${icon("x")}</button></div>
    <form class="add-pane create-pane" novalidate>
      <label class="field-label" for="local-name">Project name</label>
      <input id="local-name" class="input" name="name" placeholder="my-new-app" autocapitalize="off" autocorrect="off" spellcheck="false" enterkeyhint="go" maxlength="100">
      <div class="name-hint" aria-live="polite"></div>
      <button type="submit" class="btn accent block create-btn" disabled>Create project</button>
      <div class="create-note">A new folder on your cloud machine, ready for agents. <button type="button" class="link gh-link">Connect GitHub</button> to open your repos instead.</div>
    </form>
  </div></dialog>`);
  const form = dlg.querySelector("form");
  const nameIn = form.querySelector("input");
  const hint = form.querySelector(".name-hint");
  const btn = form.querySelector(".create-btn");
  const clean = (raw) => raw.trim().replace(/[^A-Za-z0-9._-]+/g, "-").replace(/-{2,}/g, "-").replace(/^[-.]+|-+$/g, "");
  const taken = (name) => (store.state?.projects || []).some((p) => (p.name || "").toLowerCase() === name.toLowerCase());
  function sync() {
    const name = clean(nameIn.value);
    hint.className = "name-hint";
    if (!nameIn.value.trim()) hint.textContent = "Letters, numbers, dashes, dots and underscores.";
    else if (!name || name === "." || name === "..") { hint.classList.add("err"); hint.textContent = "Try letters and numbers."; }
    else if (taken(name)) { hint.classList.add("err"); hint.textContent = `You already have a project called ${name}.`; }
    else hint.textContent = name === nameIn.value.trim() ? `Creates ~/code/${name}` : `Creates it as ~/code/${name}`;
    btn.disabled = !name || name === "." || name === ".." || taken(name);
  }
  nameIn.addEventListener("input", sync);
  form.querySelector(".gh-link").addEventListener("click", () => { dlg.close(); openGithubConnect(); });
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const name = clean(nameIn.value);
    if (btn.disabled || !name) return;
    btn.disabled = true;
    btn.classList.add("busy");
    setText(btn, `Creating ${name}…`);
    try {
      const res = await api("/api/app/create", { method: "POST", body: { local: true, name } });
      dlg.close();
      toast(`Created ${name}`);
      await refreshState();
      const ws = res?.workspace?.workspaceId || res?.workspace?.id;
      if (ws) navigate(projectPath(ws));
    } catch (err) {
      if (err.status !== 401) toast(err.message, { error: true });
      btn.classList.remove("busy");
      setText(btn, "Create project");
      sync();
    }
  });
  dlg.addEventListener("click", (e) => {
    if (e.target === dlg || e.target.closest('[data-act="close"]')) dlg.close();
  });
  dlg.addEventListener("close", () => dlg.remove());
  document.body.appendChild(dlg);
  dlg.showModal();
  sync();
  if (!coarse) nameIn.focus();
}

function openAddProject() {
  // No GitHub yet: a new project is just a folder on the cloud machine.
  if (store.state?.github?.connected === false && githubState(store.state).kind !== "ok") { openLocalProject(); return; }
  const dlg = h(`<dialog class="sheet add-sheet" aria-label="Add project"><div class="dialog">
    <div class="sheet-grab"></div>
    <div class="add-head"><h3>Add project</h3><button type="button" class="icon-btn" data-act="close" aria-label="Close">${icon("x")}</button></div>
    <div class="seg modes" role="tablist" aria-label="Add project">
      <button type="button" role="tab" data-mode="open" aria-selected="true">${icon("folder")}<span>Open a repo</span></button>
      <button type="button" role="tab" data-mode="create" aria-selected="false">${icon("plus")}<span>New repo</span></button>
    </div>
    <div class="add-pane open-pane">
      <label class="search-wrap">${icon("search")}<input class="input repo-search" type="search" placeholder="Search, or paste owner/name" aria-label="Search repositories"
        autocapitalize="off" autocorrect="off" spellcheck="false"></label>
      <div class="owner-chips" role="tablist" aria-label="Show repos from"></div>
      <div class="repo-list" role="list"><div class="repo-note">Loading your GitHub repos…</div></div>
    </div>
    <form class="add-pane create-pane" hidden novalidate>
      <div class="field-label" id="owner-label">Create under</div>
      <div class="owner-list" role="radiogroup" aria-labelledby="owner-label"><div class="repo-note">Loading your GitHub accounts…</div></div>
      <label class="field-label" for="new-repo-name">Repository name</label>
      <input id="new-repo-name" class="input" name="name" placeholder="my-new-app" autocapitalize="off" autocorrect="off" spellcheck="false" enterkeyhint="go" maxlength="100">
      <div class="name-hint" aria-live="polite"></div>
      <label class="field-label" for="new-repo-desc">Description <span class="opt">optional</span></label>
      <input id="new-repo-desc" class="input" name="description" placeholder="What it's for" maxlength="300">
      <div class="field-label" id="vis-label">Visibility</div>
      <div class="seg vis" role="radiogroup" aria-labelledby="vis-label">
        <button type="button" role="radio" data-vis="private" aria-checked="true"><span>Private</span><small>Only people you add</small></button>
        <button type="button" role="radio" data-vis="public" aria-checked="false"><span>Public</span><small>Anyone can see it</small></button>
      </div>
      <button type="submit" class="btn accent block create-btn" disabled>Create repository</button>
      <div class="create-note">GitHub creates it with a README, then it opens on your cloud machine, ready for agents.</div>
    </form>
  </div></dialog>`);
  const search = dlg.querySelector(".repo-search");
  const listEl = dlg.querySelector(".repo-list");
  const chipsEl = dlg.querySelector(".owner-chips");
  const form = dlg.querySelector(".create-pane");
  const ownerList = dlg.querySelector(".owner-list");
  const nameIn = form.querySelector('[name="name"]');
  const descIn = form.querySelector('[name="description"]');
  const hint = form.querySelector(".name-hint");
  const createBtn = form.querySelector(".create-btn");
  let repos = [];
  let owners = []; // [{ login, kind: "user" | "org" }]
  let loaded = false;
  let filter = ls.get("rudder.addFilter") || "";
  let target = ls.get("rudder.newOwner") || "";
  let visibility = "private";
  let mode = "open";
  const ownerOf = (repo) => repo.split("/")[0];
  const avatar = (login, size) => {
    const img = document.createElement("img");
    img.src = `https://github.com/${encodeURIComponent(login)}.png?size=${size}`;
    img.alt = ""; img.loading = "lazy";
    img.addEventListener("error", () => { img.style.visibility = "hidden"; });
    return img;
  };

  function setMode(next) {
    mode = next;
    for (const b of dlg.querySelectorAll(".modes button")) b.setAttribute("aria-selected", String(b.dataset.mode === mode));
    dlg.querySelector(".open-pane").hidden = mode !== "open";
    form.hidden = mode !== "create";
    if (mode === "create" && !coarse) nameIn.focus();
    if (mode === "open" && !coarse) search.focus();
  }

  // Open a repo
  function renderChips() {
    chipsEl.hidden = owners.length < 2;
    chipsEl.replaceChildren(...[{ login: "" }, ...owners].map((o) => {
      const b = h(`<button type="button" role="tab" class="owner-chip"></button>`);
      b.setAttribute("aria-selected", String(o.login === filter));
      if (o.login) b.appendChild(avatar(o.login, 48));
      const label = document.createElement("span");
      label.textContent = o.login || "All";
      b.appendChild(label);
      b.addEventListener("click", () => { filter = o.login; ls.set("rudder.addFilter", filter); renderChips(); render(); });
      return b;
    }));
  }
  function render() {
    const q = search.value.trim().toLowerCase().replace(/^https?:\/\/github\.com\//, "").replace(/\.git$/, "");
    const shown = repos
      .filter((r) => !filter || ownerOf(r.repo).toLowerCase() === filter.toLowerCase())
      .filter((r) => !q || r.repo.toLowerCase().includes(q) || (r.description || "").toLowerCase().includes(q))
      .slice(0, 60);
    listEl.replaceChildren();
    const typed = /^[\w.-]+\/[\w.-]+$/.test(q) && !repos.some((r) => r.repo.toLowerCase() === q);
    if (typed) {
      const b = h(`<button type="button" class="repo-row" role="listitem"><span class="r-av"></span><span class="r-text"><span class="rn"></span><span class="rd">Open this repo</span></span><span class="r-go">Open</span></button>`);
      b.querySelector(".r-av").appendChild(avatar(ownerOf(q), 48));
      b.querySelector(".rn").textContent = q;
      b.addEventListener("click", () => openProjectRepo(q, dlg));
      listEl.appendChild(b);
    }
    for (const r of shown) {
      const b = h(`<button type="button" class="repo-row" role="listitem"><span class="r-av"></span><span class="r-text"><span class="rn"><span class="ro"></span><span class="rr"></span></span><span class="rd"></span></span><span class="r-go"></span></button>`);
      b.querySelector(".r-av").appendChild(avatar(ownerOf(r.repo), 48));
      b.querySelector(".ro").textContent = `${ownerOf(r.repo)}/`;
      b.querySelector(".rr").textContent = r.repo.slice(ownerOf(r.repo).length + 1);
      b.querySelector(".rd").textContent = [r.private ? "Private" : "Public", r.updatedAt ? rel(toMs(r.updatedAt)) : null, r.description].filter(Boolean).join(" · ");
      const go = b.querySelector(".r-go");
      go.textContent = r.open ? "Added" : "Open";
      go.classList.toggle("added", !!r.open);
      b.setAttribute("aria-label", `${r.repo}${r.open ? ", already on your cloud machine" : ""}. Open`);
      b.addEventListener("click", () => openProjectRepo(r.repo, dlg));
      listEl.appendChild(b);
    }
    if (!typed && !shown.length) {
      const note = h(`<div class="repo-note"></div>`);
      note.textContent = !loaded ? "Loading your GitHub repos…" : repos.length ? "No matching repos." : "No repos yet. Create one in New repo.";
      listEl.appendChild(note);
    }
  }

  // New repo
  function renderOwners() {
    if (!owners.length) return;
    if (!owners.some((o) => o.login === target)) target = owners[0].login;
    ownerList.replaceChildren(...owners.map((o) => {
      const b = h(`<button type="button" role="radio" class="owner-opt"><span class="o-av"></span><span class="o-text"><span class="o-name"></span><span class="o-kind"></span></span><span class="o-radio">${icon("check")}</span></button>`);
      b.querySelector(".o-av").appendChild(avatar(o.login, 72));
      b.querySelector(".o-name").textContent = o.login;
      b.querySelector(".o-kind").textContent = o.kind === "user" ? "Your account" : "Organization";
      b.setAttribute("aria-checked", String(o.login === target));
      b.addEventListener("click", () => { target = o.login; ls.set("rudder.newOwner", target); renderOwners(); syncCreate(); });
      return b;
    }));
  }
  const cleanName = (raw) => raw.trim().replace(/[^A-Za-z0-9._-]+/g, "-").replace(/-{2,}/g, "-").replace(/^[-.]+|-+$/g, "");
  function syncCreate() {
    const raw = nameIn.value;
    const name = cleanName(raw);
    const full = target && name ? `${target}/${name}` : "";
    const exists = full && repos.find((r) => r.repo.toLowerCase() === full.toLowerCase());
    hint.className = "name-hint";
    hint.replaceChildren();
    if (!raw.trim()) {
      hint.textContent = "Letters, numbers, dashes, dots and underscores.";
    } else if (!name || name === "." || name === "..") {
      hint.classList.add("err");
      hint.textContent = "That name has nothing GitHub can use. Try letters and numbers.";
    } else if (exists) {
      hint.classList.add("err");
      hint.append(`${exists.repo} already exists. `);
      const open = h(`<button type="button" class="link">Open it</button>`);
      open.addEventListener("click", () => openProjectRepo(exists.repo, dlg));
      hint.appendChild(open);
    } else {
      hint.append(name === raw.trim() ? "Creates " : "Creates it as ");
      const b = document.createElement("b");
      b.textContent = full || name;
      hint.appendChild(b);
    }
    createBtn.disabled = !full || !!exists || !loaded;
    setText(createBtn, full && !exists ? `Create ${full}` : "Create repository");
  }
  for (const b of form.querySelectorAll(".vis button")) {
    b.addEventListener("click", () => {
      visibility = b.dataset.vis;
      for (const x of form.querySelectorAll(".vis button")) x.setAttribute("aria-checked", String(x.dataset.vis === visibility));
    });
  }
  nameIn.addEventListener("input", syncCreate);
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const name = cleanName(nameIn.value);
    if (createBtn.disabled || !target || !name) return;
    const full = `${target}/${name}`;
    createBtn.disabled = true;
    createBtn.classList.add("busy");
    setText(createBtn, `Creating ${full}…`);
    try {
      const res = await api("/api/app/create", { method: "POST", body: { owner: target, name, private: visibility === "private", description: descIn.value.trim() } });
      dlg.close();
      toast(`Created ${full}`);
      await refreshState();
      const ws = res?.workspace?.workspaceId || res?.workspace?.id;
      if (ws) navigate(projectPath(ws));
    } catch (err) {
      if (err.status !== 401) toast(err.message, { error: true });
      createBtn.classList.remove("busy");
      syncCreate();
    }
  });

  for (const b of dlg.querySelectorAll(".modes button")) b.addEventListener("click", () => setMode(b.dataset.mode));
  search.addEventListener("input", render);
  dlg.addEventListener("click", (e) => {
    if (e.target === dlg || e.target.closest('[data-act="close"]')) dlg.close();
  });
  dlg.addEventListener("close", () => dlg.remove());
  document.body.appendChild(dlg);
  dlg.showModal();
  syncCreate();
  api("/api/app/repos").then((data) => {
    repos = data?.repos || [];
    // The first owner is the signed-in account, the rest its orgs.
    owners = (data?.owners || []).map((o, i) => (typeof o === "string" ? { login: o, kind: i === 0 ? "user" : "org" } : o)).filter((o) => o?.login);
    loaded = true;
    if (filter && !owners.some((o) => o.login === filter)) filter = "";
    renderChips(); render(); renderOwners(); syncCreate();
  }).catch((err) => {
    const msg = err.status === 401 ? "Signed out." : err.message;
    for (const box of [listEl, ownerList]) {
      box.replaceChildren(h(`<div class="repo-note err"></div>`));
      box.firstChild.textContent = msg;
    }
  });
}

// Settings is a screen (/app/settings) so the Slack OAuth round trip can
// land back on it.
function openSettings() { navigate("/app/settings"); }
function openSettingsTab() {
  if (desktop?.openSettingsTab) { desktop.openSettingsTab(); return; }
  navigate("/app/settings");
}
function openMachine() { navigate("/app/machine"); }
app.openMachine = openMachine;
app.openMcp = openMcpPanel;

// Everything this app keeps in localStorage belongs to the signed-in account
// (its org scope, last screen, drafts, the tour seen), so a different account
// signed in next on this device starts clean instead of on the old one's.
function forgetAccount() {
  forgetLastSeen();
  restorePending(null);
  try {
    sessionStorage.removeItem(PENDING_STORAGE_KEY);
  } catch { pendingStorageError(); }
  try {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith("rudder.")) localStorage.removeItem(key);
    }
  } catch { /* private mode */ }
}

async function signOut() {
  const token = ls.get("rudder.token");
  forgetAccount();
  // The shell revokes its own token and clears the web view's data.
  if (NATIVE) { postNative({ type: "signOut" }); return; }
  const done = [fetch("/api/auth/sign-out", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: "{}" })];
  // A paired browser holds a bearer token too: revoke it.
  if (token) done.push(fetch("/api/app/sign-out", { method: "POST", headers: { Authorization: `Bearer ${token}` } }));
  await Promise.allSettled(done);
  location.reload();
}

// Deleting the account leaves nothing on the server to sign out of, so it
// ends the way signing out does: this device forgets the account and shows
// the sign-in screen.
async function deleteAccount() {
  const ok = await confirmDialog({
    title: "Delete your account?",
    body: "This deletes your Rudder account and everything in it: your cloud machine and all that is on it, your projects' clones, your agents and their conversations, your secrets and your connected services. This cannot be undone.",
    confirm: "Delete account",
    danger: true,
  });
  if (!ok) return;
  try {
    await api("/api/app/account/delete", { method: "POST" });
  } catch (err) {
    // The only admin of an org other people are in: the server says which.
    showError(err);
    return;
  }
  forgetAccount();
  if (NATIVE) { postNative({ type: "signOut" }); return; }
  location.reload();
}

/* ------------------------------------------------------------------ */
/* Router                                                              */
/* ------------------------------------------------------------------ */

function parseRoute(path) {
  const parts = path.replace(/\/+$/, "").split("/").filter(Boolean); // ["app","p",ws,"a",run]
  if (parts[0] !== "app") return { name: "home", path: "/app" };
  if (parts[1] === "digest") return { name: "digest", id: parts[2] ? decodeURIComponent(parts[2]) : null, path };
  if (parts[1] === "settings") return { name: "settings", path: "/app/settings" };
  if (parts[1] === "machine") return { name: "machine", path: "/app/machine" };
  if (parts[1] === "files") return { name: "files", path: "/app/files" };
  if (parts[1] === "monitors") {
    const id = parts[2] ? decodeURIComponent(parts[2]) : null;
    return { name: "monitors", id, path: monitorPath(id) };
  }
  if (parts[1] === "team" && parts[2] && parts[3] && parts[4]) {
    // A teammate's agent, read only. Not `ws`: the sidebar and plan column
    // follow `ws`, and this project is not yours.
    const [member, tws, run] = parts.slice(2, 5).map(decodeURIComponent);
    return { name: "team-agent", member, tws, run, path: `/app/team/${[member, tws, run].map(encodeURIComponent).join("/")}` };
  }
  if (parts[1] === "team") return { name: "team", path: `/app/team${location.search}` };
  // "All agents": /app/all (the newest chat), /app/all/new, /app/all/<ws>/<run>.
  if (parts[1] === "all" && parts[2] && parts[3]) {
    const ws = decodeURIComponent(parts[2]);
    const run = decodeURIComponent(parts[3]);
    return { name: "all-agent", ws, run, path: allAgentPath(ws, run) };
  }
  if (parts[1] === "all") return { name: "all", fresh: parts[2] === "new", path: parts[2] ? `${ALL_PATH}/new` : ALL_PATH };
  if (parts[1] === "join" && parts[2]) return { name: "join", token: decodeURIComponent(parts[2]), path, needsAccount: true };
  if (parts[1] === "link" && parts[2] === "slack" && parts[3]) return { name: "slack-link", code: decodeURIComponent(parts[3]), path, needsAccount: true };
  if (parts[1] === "p" && parts[2]) {
    const ws = decodeURIComponent(parts[2]);
    if (parts[3] === "a" && parts[4]) {
      const run = decodeURIComponent(parts[4]);
      if (parts[5] === "thread" && parts[6]) return { name: "agent", ws, run, path: agentPath(ws, run), thread: decodeURIComponent(parts[6]) };
      return { name: "agent", ws, run, path: agentPath(ws, run) };
    }
    if (parts[3] === "thread" && parts[4]) return { name: "project", ws, path: projectPath(ws), thread: decodeURIComponent(parts[4]) };
    if (parts[3] === "artifacts" && parts[4]) return { name: "artifact", ws, id: decodeURIComponent(parts[4]), path };
    if (parts[3] === "flow") return { name: "flow", ws, path };
    return { name: "project", ws, path };
  }
  return { name: "home", path: "/app" };
}
const projectPath = (ws) => `/app/p/${encodeURIComponent(ws)}`;
const flowPath = (ws) => `${projectPath(ws)}/flow`;
const transcriptPath = (ws, run) => `/api/app/transcript?workspace=${encodeURIComponent(ws)}&run=${encodeURIComponent(run)}&limit=300`;
const agentPath = (ws, run) => `${projectPath(ws)}/a/${encodeURIComponent(run)}`;
const threadPath = (path, run) => `${path}/thread/${encodeURIComponent(run)}`;
const digestPath = (id) => (id ? `/app/digest/${encodeURIComponent(id)}` : "/app/digest");

function routeRank(r) {
  if (!r || r.name === "home") return 0;
  if (r.name === "agent" || r.name === "all-agent" || r.name === "team-agent" || r.name === "artifact" || r.name === "flow") return 2;
  return 1;
}

// The Mac app keeps no page history: it has tabs and a sidebar instead of
// Back, and one history shared by every tab sent Back to another tab's page.
// Each screen replaces the last, so a back link goes to its fallback.
const KEEP_HISTORY = PLATFORM !== "mac";
let depth = history.state?.depth || 0;
const phoneHistory = () => KEEP_HISTORY && !DESKTOP_MQ.matches;

function pushPage(path) {
  const home = depth === 0 ? location.pathname === "/app" : history.state?.home;
  const threadBase = path.startsWith(location.pathname + "/thread/") ? location.pathname : null;
  history.pushState({ depth: ++depth, home, threadBase }, "", path);
}

function navigate(path, { replace = false, revealSidebar = false, dir = null } = {}) {
  if (path === location.pathname && !replace) return;
  const prevRoute = parseRoute(location.pathname);
  const nextRoute = parseRoute(path);
  if (!replace && isChatRoute(nextRoute) && nextRoute.path === prevRoute.path && nextRoute.thread === prevRoute.thread) return;
  const resolvedDir = dir || (replace ? "fade" : (routeRank(nextRoute) < routeRank(prevRoute) ? "back" : "forward"));
  if (phoneHistory()) {
    if (path === "/app") {
      if (depth > 0 && history.state?.home) return history.go(-depth);
      depth = 0;
      replace = true;
    }
    // A remembered thread can open straight from Home. Keep the channel
    // underneath it so the header button and an edge swipe go the same way.
    if (nextRoute.thread) {
      if (prevRoute.thread && prevRoute.path === nextRoute.path) replace = true;
      else if (location.pathname === nextRoute.path) replace = false;
      else if (!replace) pushPage(nextRoute.path);
    }
    // Expanding a thread shows the same conversation in a different layout.
    if (prevRoute.thread && nextRoute.name === "agent" && !nextRoute.thread &&
        prevRoute.ws === nextRoute.ws && prevRoute.thread === nextRoute.run) replace = true;
  }
  if (replace || !KEEP_HISTORY) history.replaceState({ ...history.state, depth }, "", path);
  else pushPage(path);
  mountScreen(resolvedDir, { revealSidebar, reuseChat: !replace });
}

function selectSlackThread(ws, run) {
  const route = parseRoute(location.pathname);
  const path = route.ws === ws && route.name === "agent" ? agentPath(ws, route.run) : projectPath(ws);
  navigate(threadPath(path, run));
}

// Give the panel and the full conversation the same transition name only
// for this navigation. The browser captures both bounds before animating.
// Pick the chat (a thread, in Threads) to open beside `t`: the desktop
// shell's split shows the two side by side. Its own project's come first.
function pickBeside(t) {
  if (!desktop) return;
  const projects = sortProjects(store.state?.projects || []);
  const own = projects.filter((p) => p.workspaceId === t.ws);
  const rows = [...own, ...projects.filter((p) => p.workspaceId !== t.ws)].flatMap((p) => (p.agents || [])
    .filter((a) => !a.pending && !(p.workspaceId === t.ws && a.id === t.run))
    .sort((x, y) => (y.updatedAt || 0) - (x.updatedAt || 0))
    .map((a) => {
      const st = agentStatus(a);
      return {
        label: a.title || a.task || "Untitled agent", detail: `${p.name || p.repo} · ${st.label}`,
        icon: `<span class="dot ${st.cls}${st.live ? " live" : ""}"></span>`, keywords: [p.name || p.repo || ""],
        run: () => desktop?.openBeside(t, { ws: p.workspaceId, run: a.id }),
      };
    }));
  const what = isSlackMode() ? "thread" : "chat";
  openPicker(rows, { label: `Open a ${what} side by side`, placeholder: `Search for a ${what} to open side by side` });
}

function expandSlackThread(ws, run, source, reader, editor = false) {
  const origin = location.pathname;
  const position = reader?.readingPosition();
  const open = () => {
    if (origin !== location.pathname || !source.isConnected) return;
    triggerHaptic("snap");
    navigate(agentPath(ws, run), { dir: "none" });
    if (position) screen.restoreReadingPosition(position);
    if (editor) openAgentEditor(ws, run, findAgent);
    return screen.el;
  };
  if (REDUCED_MOTION_MQ.matches || !document.startViewTransition) return open();
  source.classList.add("thread-expanding");
  let target;
  const transition = document.startViewTransition(() => {
    source.classList.remove("thread-expanding");
    target = open();
    target?.classList.add("thread-expanding");
  });
  transition.finished.then(() => target?.classList.remove("thread-expanding"));
}

// `replace`: the thread gave its column to another panel, and its channel
// keeps it for next time. Otherwise it was closed, and the channel forgets it.
function dismissSlackThread({ replace = false, ws, run } = {}) {
  const route = parseRoute(location.pathname);
  if (!route.thread || (run && (route.ws !== ws || route.thread !== run))) return;
  if (!replace) rememberThread(route.ws, null);
  // Closing a phone thread must consume its entry. Pushing the channel
  // here makes the next Back reopen the thread that was just closed.
  if (phoneHistory() && history.state?.threadBase === route.path) return history.back();
  navigate(route.path, { replace: replace || phoneHistory(), dir: "back" });
}

let threadRouteJob = Promise.resolve();
function syncThreadRoute() {
  const path = location.pathname;
  const route = store.signedOut ? null : parseRoute(path);
  if (!route?.thread) {
    if (closeSlackThread()) updateScreen();
    return;
  }
  // The side column may ask another panel to confirm unsaved work before
  // opening. Keep later clicks and history changes in navigation order.
  threadRouteJob = threadRouteJob.then(async () => {
    const isSelected = () => !store.signedOut && location.pathname === path;
    if (!isSelected()) return;
    const { ws, thread: run } = route;
    const opened = await openSlackThread({
      ws, run, buildAgentScreen: AgentScreen, findProject, findAgent, branchAgent, navigate, agentPath, updateScreen, isSelected,
    });
    if (opened) rememberThread(ws, run);
    else if (isSelected()) {
      if (!findAgent(ws, run)) rememberThread(ws, null);
      dismissSlackThread({ replace: true, ws, run });
    }
  }).catch(showError);
}

// Detect iOS Safari / WKWebView native left-edge swipe-back so popstate skips
// our slide-out transition instead of double-animating. Tapping the top-left
// Back button triggers no horizontal drag or touchcancel, so it still animates.
let edgeTouch = null;
let lastEdgeSwipeAt = 0;
window.addEventListener("touchstart", (e) => {
  const t = e.touches?.[0];
  edgeTouch = t && t.clientX <= 28 ? { x: t.clientX, y: t.clientY } : null;
}, { passive: true });
window.addEventListener("touchmove", (e) => {
  if (!edgeTouch) return;
  const t = e.touches?.[0];
  if (!t) return;
  const dx = t.clientX - edgeTouch.x;
  const dy = Math.abs(t.clientY - edgeTouch.y);
  if (dx > 18 && dx > dy) { lastEdgeSwipeAt = Date.now(); edgeTouch = null; }
}, { passive: true });
window.addEventListener("touchcancel", () => {
  if (edgeTouch) { lastEdgeSwipeAt = Date.now(); edgeTouch = null; }
}, { passive: true });
window.addEventListener("touchend", () => { edgeTouch = null; }, { passive: true });

window.addEventListener("popstate", (e) => {
  const d = e.state?.depth ?? 0;
  const dir = d < depth ? "back" : "forward";
  depth = d;
  // Back from a thread to the page under it closes the thread (a swipe on a
  // phone): its channel forgets it, as with the close button.
  const was = parseRoute(shownPath);
  const now = parseRoute(location.pathname);
  if (was.thread && !now.thread && was.path === now.path && activeSlackThread()) rememberThread(was.ws, null);
  const nativeSwipe = dir === "back" && (Date.now() - lastEdgeSwipeAt < 1100);
  lastEdgeSwipeAt = 0;
  mountScreen(nativeSwipe ? "none" : dir, { revealSidebar: true, reuseChat: true });
});
function goBack(fallback) {
  // A button labelled Back to projects/channels always returns to Home.
  if (phoneHistory() && fallback === "/app" && ["project", "digest", "all", "all-agent"].includes(parseRoute(location.pathname).name)) {
    navigate("/app", { replace: true, dir: "back" });
  } else if (depth > 0) history.back();
  else navigate(fallback, { replace: true, dir: "back" });
}

document.addEventListener("click", (e) => {
  const a = e.target.closest("a");
  if (!a) return;
  if (a.hasAttribute("data-link")) {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    if (a.matches(".ds-pn, .ds-agent, .row.agent, .card.project") && a.pathname !== location.pathname) triggerHaptic("selection");
    navigate(a.getAttribute("href"));
    return;
  }
  const href = a.getAttribute("href") || "";
  const external = a.target === "_blank" || /^https?:/i.test(href) && new URL(href, location.href).origin !== location.origin;
  if (external && NATIVE) { e.preventDefault(); openExternal(a.href); }
  else if (external && a.target !== "_blank") { a.target = "_blank"; a.rel = "noopener noreferrer"; }
});

// Your own chat whose row the mouse rests on or presses is read then, so it is
// there when the click opens it. The chat takes that read over and asks only
// whether anything changed since (AgentScreen showRested). Not from a sleeping
// machine, which a read would wake.
const REST_MS = 65;
const RESTED_MS = 10_000;
const RESTED_WAIT_MS = 1000;
let rested = null; // the last one: { key, at, stop, read: a promise of { t, etag }, null when it failed }
let restingOn = null;
let restTimer = null;
function readChatOf(row) {
  const route = parseRoute(row.pathname);
  if (route.name !== "agent" || !store.state?.home?.connected) return;
  const key = `${route.ws}|${route.run}`;
  if (store.transcripts.has(key) || (rested?.key === key && Date.now() - rested.at < RESTED_MS)) return;
  rested?.stop.abort();
  const stop = new AbortController();
  rested = { key, at: Date.now(), stop, read: livePoll(transcriptPath(route.ws, route.run), { signal: stop.signal }).then(({ data, etag }) => ({ t: data, etag }), () => null) };
}
function takeRested(key) {
  if (rested?.key !== key || Date.now() - rested.at >= RESTED_MS) return null;
  const taken = rested;
  rested = null;
  return taken;
}
document.addEventListener("pointerover", (e) => {
  const row = e.pointerType === "mouse" && e.target instanceof Element ? e.target.closest("a[data-link]") : null;
  if (row === restingOn) return;
  restingOn = row;
  clearTimeout(restTimer);
  if (row) restTimer = setTimeout(readChatOf, REST_MS, row);
});
document.addEventListener("pointerdown", (e) => {
  if (restingOn && e.pointerType === "mouse" && e.button === 0) readChatOf(restingOn);
}, true);
// Window-wide file drag-and-drop: dropping files anywhere on the window (the
// conversation, empty space, or a split pane) attaches them to that pane's
// composer, while non-file drags (such as sidebar project reordering) stay untouched.
const PROJECT_DRAG = "application/x-rudder-project";
const dragCarriesFiles = (e) => [...(e.dataTransfer?.types || [])].includes("Files");
let activeDropScreen = null;
let dropOverlayEl = null;

function setActiveDropScreen(next) {
  if (activeDropScreen === next) return;
  if (dropOverlayEl) dropOverlayEl.remove();
  activeDropScreen?.classList.remove("file-drop-active");
  activeDropScreen = next;
  if (!next) return;
  next.classList.add("file-drop-active");
  dropOverlayEl ??= h(`<div class="file-drop-overlay" aria-hidden="true"><div class="file-drop-badge">${icon("clip")}<span>Drop files to attach</span></div></div>`);
  next.appendChild(dropOverlayEl);
}

function resolveDropScreen(target) {
  if (store.signedOut || document.querySelector("dialog[open]")) return null;
  const el = target instanceof Element ? target : null;
  const direct = el?.closest(".screen:not(.tab-off)");
  if (direct?._composerDrop?.canAcceptDrop()) return direct;
  const pane = el?.closest(".dsk-pane:not([hidden])");
  const paneScreen = pane?.querySelector(".screen:not(.tab-off)");
  if (paneScreen?._composerDrop?.canAcceptDrop()) return paneScreen;
  const focused = document.querySelector(".dsk-pane.focused:not([hidden]) .screen:not(.tab-off)");
  if (focused?._composerDrop?.canAcceptDrop()) return focused;
  const any = document.querySelector(".screen:not(.tab-off)");
  return any?._composerDrop?.canAcceptDrop() ? any : null;
}

document.addEventListener("dragenter", (e) => {
  if (e.defaultPrevented || !dragCarriesFiles(e)) return;
  e.preventDefault();
  setActiveDropScreen(resolveDropScreen(e.target));
});
document.addEventListener("dragover", (e) => {
  if (e.defaultPrevented) return;
  const types = [...(e.dataTransfer?.types || [])];
  if (types.includes("Files")) {
    e.preventDefault();
    const targetScreen = resolveDropScreen(e.target);
    setActiveDropScreen(targetScreen);
    e.dataTransfer.dropEffect = targetScreen ? "copy" : "none";
    return;
  }
  if (types.includes(PROJECT_DRAG)) {
    e.preventDefault();
    e.dataTransfer.dropEffect = "none";
  }
});
document.addEventListener("dragleave", (e) => {
  if (!activeDropScreen) return;
  if (!e.relatedTarget || !document.documentElement.contains(e.relatedTarget)) setActiveDropScreen(null);
});
document.addEventListener("drop", (e) => {
  if (e.defaultPrevented) return;
  const types = [...(e.dataTransfer?.types || [])];
  if (types.includes("Files")) {
    e.preventDefault();
    const targetScreen = resolveDropScreen(e.target);
    setActiveDropScreen(null);
    if (targetScreen) targetScreen._composerDrop.acceptDrop(e.dataTransfer);
    return;
  }
  if (types.includes(PROJECT_DRAG)) {
    e.preventDefault();
    e.dataTransfer.dropEffect = "none";
  }
});
window.addEventListener("dragend", () => setActiveDropScreen(null));
window.addEventListener("blur", () => setActiveDropScreen(null));

/* ------------------------------------------------------------------ */
/* Screen mounting                                                     */
/* ------------------------------------------------------------------ */

const viewEl = document.getElementById("view");
let screen = null;

// Desktop (a wide browser, the Mac app, an iPad): a sidebar of projects and
// agents, the screen in the middle, and the project's plan beside it once
// there is room for a third column. Phones, and an iPad in Split View or
// Slide Over, keep the stacked screens.
const DESKTOP_MQ = matchMedia("(min-width: 1024px), (min-width: 768px) and (pointer: coarse)");
const PLAN_COLUMN_MQ = matchMedia("(min-width: 1024px)");
// Room for two agents side by side next to the sidebar.
const SPLIT_MQ = matchMedia("(min-width: 1100px)");
let desktop = null;
app.onScopeChange = () => desktop?.update();
// The model pickers' "+" adds an agent account (model-picker.js).
app.openAgentSignIn = openAgentSignIn;
const isDesktop = () => !!desktop;
// An iPad in portrait has the sidebar but no room for the plan beside the
// screen, so the project screen keeps the plan as a section, as on a phone.
const hasPlanColumn = () => isDesktop() && PLAN_COLUMN_MQ.matches;
// Full-page screens (no sidebar), on desktop too.
const FULL_PAGE = new Set(["join", "slack-link"]);

// Chat and Threads each keep their place. The conversation on screen comes
// along: a chat opens as its thread in its channel, and a thread as its chat
// (on a computer, in the tab that has it, or a tab of its own). With none on
// screen, a project opens as its channel with the thread last open there,
// and on a computer each mode comes back where it was left (tabs.js).
function handleSlackModeSwitch(on) {
  const r = parseRoute(location.pathname);
  if (on) {
    let path = null;
    if (r.name === "agent") path = threadPath(projectPath(r.ws), r.thread || r.run);
    else if (r.name === "project") path = channelPath(r.ws);
    else if (isDesktop()) {
      const first = sortProjects(store.state?.projects || [])[0];
      path = desktop.threadsPath() || (r.name === "home" && first ? channelPath(first.workspaceId) : null);
    }
    if (isDesktop()) desktop.toThreads(path || location.pathname);
    else if (path) navigate(path, { replace: true, dir: "fade" });
    else mountScreen("fade");
  } else {
    const run = r.thread || (r.name === "agent" ? r.run : null);
    const path = run ? agentPath(r.ws, run) : null;
    if (isDesktop()) desktop.toChat(path);
    else if (path && path !== location.pathname) navigate(path, { replace: true, dir: "fade" });
    else mountScreen("fade");
  }
}

// Threads: each channel opens on the thread last open in it, until that
// thread is closed. This device's, per project.
const CHANNEL_THREADS = "rudder.channelThreads"; // { [ws]: run }
function rememberThread(ws, run) {
  const all = { ...(ls.get(CHANNEL_THREADS) || {}) };
  if (run) all[ws] = run;
  else delete all[ws];
  ls.set(CHANNEL_THREADS, all);
}
function channelPath(ws) {
  const run = ls.get(CHANNEL_THREADS)?.[ws];
  return run && findAgent(ws, run) ? threadPath(projectPath(ws), run) : projectPath(ws);
}

function buildScreen(route, paneOpts = {}) {
  if (route.name === "project") {
    if (isSlackMode()) {
      return SlackChannelScreen({
        ws: route.ws,
        findProject,
        findAgent,
        createComposer,
        uploadAttachment,
        withAttachments,
        modelChip,
        openModelPicker,
        refreshState,
        refreshButton,
        canvasButton,
        filesButton,
        diffButton,
        previewButton,
        feedbackButton,
        flowPath,
        navigate,
        goBack,
        showAgentMenu,
        branchAgent,
        deleteAgent,
        pinAgent,
        updateScreen,
        rel,
        topbarScrollShadow,
        pullToRefresh,
        sendAttempts,
        coarse,
      });
    }
    return ProjectScreen(route.ws);
  }
  if (route.name === "flow") return FlowScreen({ ws: route.ws, store, navigate, projectPath, agentPath, goBack });
  if (route.name === "agent") return AgentScreen(route.ws, route.run, paneOpts);
  if (route.name === "artifact") {
    return ArtifactScreen({ ws: route.ws, id: route.id, back: projectPath(route.ws), goBack, openChat: (run) => navigate(agentPath(route.ws, run)) });
  }
  if (route.name === "digest") return DigestScreen(route.id);
  if (route.name === "settings") return SettingsScreen();
  if (route.name === "machine") return MachineScreen({ navigate, store, onOpenProject: (ws) => navigate(projectPath(ws)) });
  if (route.name === "files") return FilesHubScreen({ projects: () => store.state?.projects || [] });
  if (route.name === "monitors") return MonitorsScreen({ store, navigate, goBack, id: route.id });
  if (route.name === "team") return TeamScreen();
  if (route.name === "team-agent") return AgentScreen(route.tws, route.run, { member: route.member });
  if (route.name === "all") return AllAgentsScreen({ fresh: route.fresh, store, createComposer, navigate, goBack, refreshState });
  if (route.name === "all-agent") return AgentScreen(route.ws, route.run, { allAgents: true });
  if (route.name === "join") return JoinScreen(route.token);
  if (route.name === "slack-link") return SlackLinkScreen(route.code);
  return HomeScreen();
}

// Which screens people open, once for each time the app moves to one (not for
// a redraw of the same screen, which a window resize causes). With the
// platform every event carries, this says how the phone, the browser and the
// Mac app are each used. Nothing is counted until the account's state has
// loaded: before that the app does not know it is signed in.
let screenViewed = null;
// The chat counted by agent_panel_opened, so a redraw does not count it again.
let agentPanelCounted = null;
function noteScreenViewed(route) {
  if (!store.state) return false;
  watchVisits();
  const key = `${route.name}|${route.path}`;
  if (screenViewed === key) return false;
  screenViewed = key;
  agentPanelCounted = null;
  noteScreenInVisit();
  track("screen_viewed", { screen: route.name });
  recordUiDiag("route", { screen: route.name });
  return true;
}

const REDUCED_MOTION_MQ = matchMedia("(prefers-reduced-motion: reduce)");
const NAV_CLASSES = [
  "nav-layer", "nav-leaving", "nav-top", "nav-under", "nav-active",
  "nav-enter-forward", "nav-leave-forward",
  "nav-enter-back", "nav-leave-back",
  "nav-enter-fade", "nav-leave-fade",
];
const SCROLL_RESTORE_SKIP = new Set(["agent", "all-agent", "team-agent"]);
const mobileScrollMemory = new Map();
let currentMobilePath = null;
let currentMobileThread = null;
let activeNavTransition = null;

function finishNavTransition() {
  const active = activeNavTransition;
  if (!active) return;
  activeNavTransition = null;
  active.finish();
}

function saveMobileScroll() {
  if (!currentMobilePath || !screen?.el) return;
  const scroller = screen.el.querySelector(".scroller");
  if (!scroller) return;
  mobileScrollMemory.set(currentMobilePath, scroller.scrollTop);
  if (mobileScrollMemory.size > 30) {
    const oldest = mobileScrollMemory.keys().next().value;
    if (oldest !== undefined) mobileScrollMemory.delete(oldest);
  }
}

function restoreMobileScroll(route, screenEl) {
  if (!route || SCROLL_RESTORE_SKIP.has(route.name)) return;
  const saved = mobileScrollMemory.get(route.path);
  if (!saved) return;
  const scroller = screenEl?.querySelector(".scroller");
  if (scroller) scroller.scrollTop = saved;
}

// The page last mounted, thread included (popstate compares the next one).
let shownPath = location.pathname;
function mountScreen(dir = "none", { revealSidebar = false, reuseChat = false } = {}) {
  dismissLaunch();
  shownPath = location.pathname;
  let route = null;
  if (!store.signedOut) {
    route = parseRoute(location.pathname);
    if (reuseChat && desktop?.focusChat(route, () => mountScreen(dir, { revealSidebar }))) return;
    if (!route.needsAccount) ls.set("rudder.lastRoute", { path: route.thread ? location.pathname : route.path, at: Date.now() });
    noteScreenViewed(route);
  }
  const wantDesktop = DESKTOP_MQ.matches && !!route && !FULL_PAGE.has(route.name);
  document.body.classList.toggle("desktop", wantDesktop);
  if (!wantDesktop && desktop) {
    desktop.destroy(); desktop = null; screen = null;
    viewEl.textContent = "";
  }
  if (wantDesktop) {
    finishNavTransition();
    currentMobilePath = null;
    currentMobileThread = null;
    if (!desktop) {
      screen?.destroy?.();
      viewEl.textContent = "";
      desktop = DesktopShell();
      viewEl.appendChild(desktop.el);
    }
    // Its panes keep their screens while they show the same page.
    screen = desktop.show(route);
    screen.update?.();
  } else if (route && screen && route.path === currentMobilePath && route.thread !== currentMobileThread) {
    currentMobileThread = route.thread;
    screen.update?.();
  } else {
    finishNavTransition();
    saveMobileScroll();
    const prevEl = screen?.el && screen.el.parentElement === viewEl ? screen.el : null;
    screen?.destroy?.();
    screen = store.signedOut ? SignInScreen() : buildScreen(route);
    currentMobilePath = route?.path || null;
    currentMobileThread = route?.thread;
    const nextEl = screen.el;
    const mode = dir === "forward" || dir === "back" || dir === "fade" ? dir : "none";
    const animate = !!prevEl && mode !== "none" && !REDUCED_MOTION_MQ.matches;

    if (!animate) {
      viewEl.textContent = "";
      viewEl.appendChild(nextEl);
      screen.update?.();
      if (dir === "back") restoreMobileScroll(route, nextEl);
    } else {
      viewEl.classList.add("nav-animating");
      prevEl.setAttribute("aria-hidden", "true");
      if (mode === "forward") {
        prevEl.classList.add("nav-layer", "nav-leaving", "nav-under", "nav-leave-forward");
        nextEl.classList.add("nav-layer", "nav-top", "nav-enter-forward");
        viewEl.appendChild(nextEl);
      } else if (mode === "back") {
        prevEl.classList.add("nav-layer", "nav-leaving", "nav-top", "nav-leave-back");
        nextEl.classList.add("nav-layer", "nav-under", "nav-enter-back");
        viewEl.insertBefore(nextEl, prevEl);
      } else {
        prevEl.classList.add("nav-layer", "nav-leaving", "nav-under", "nav-leave-fade");
        nextEl.classList.add("nav-layer", "nav-top", "nav-enter-fade");
        viewEl.appendChild(nextEl);
      }
      screen.update?.();
      if (mode === "back") restoreMobileScroll(route, nextEl);

      let done = false;
      let rafId = 0;
      let timer = 0;
      const onEnd = (e) => {
        if (e.target !== nextEl) return;
        if (e.propertyName !== "transform" && e.propertyName !== "opacity") return;
        finish();
      };
      const finish = () => {
        if (done) return;
        done = true;
        if (rafId) cancelAnimationFrame(rafId);
        if (timer) clearTimeout(timer);
        nextEl.removeEventListener("transitionend", onEnd);
        prevEl.remove();
        nextEl.classList.remove(...NAV_CLASSES);
        viewEl.classList.remove("nav-animating");
        if (activeNavTransition?.finish === finish) activeNavTransition = null;
      };
      activeNavTransition = { finish };
      nextEl.addEventListener("transitionend", onEnd);
      timer = setTimeout(finish, mode === "fade" ? 280 : 400);
      // Commit frame 0 at the starting offset before activating the GPU slide.
      void nextEl.offsetWidth;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        if (done) return;
        prevEl.classList.add("nav-active");
        nextEl.classList.add("nav-active");
      });
    }
  }
  desktop?.update(route, { revealSidebar });
  followFiles(route, findAgent);
  followDiff(route, findAgent, screen?.diff?.hooks);
  followPreview(route, findAgent, screen?.preview?.hooks);
  followCanvas(route, findAgent);
  followNotes(route, findAgent);
  followBtw(route, findAgent);
  followTerminal(route, findAgent);
  followShell();
  followFileLink(route);
  setActiveDropScreen(null);
  syncThreadRoute();
}
function updateScreen() {
  if (store.signedOut && !(screen?.isSignIn)) return mountScreen("fade");
  if (!store.signedOut && screen?.isSignIn) return mountScreen("fade");
  if (!store.signedOut) noteScreenViewed(parseRoute(location.pathname));
  screen?.update?.();
  desktop?.update(parseRoute(location.pathname));
  updateSlackThread();
}
DESKTOP_MQ.addEventListener?.("change", () => mountScreen());
PLAN_COLUMN_MQ.addEventListener?.("change", () => updateScreen());
SPLIT_MQ.addEventListener?.("change", () => mountScreen());

function DesktopShell() {
  const el = h(`<div class="dsk">
    <nav class="dsk-side" aria-label="Projects and agents">
      <div class="ds-top"><a class="brand ds-brand" href="/app" data-link><img src="/app/icon.svg" alt=""><span>Rudder</span></a><button type="button" class="ds-side-btn ds-hide" aria-label="Hide sidebar">${icon("sidebar")}</button></div>
      <div class="ds-scroll">
        <div class="ds-sec ds-needs" hidden><button type="button" class="ds-h ds-htog" aria-expanded="true"><span class="ds-hl">${icon("chevron")}<span>Needs you</span></span><span class="ds-c"></span></button><div class="ds-list ds-needs-list"></div></div>
        <div class="ds-sec ds-psec"><div class="ds-h"><span>Projects</span><button type="button" class="ds-add" aria-label="Add project" title="Add project">${icon("plus")}</button></div><div class="ds-projects"></div><div class="ds-insert" hidden></div><span id="ds-move-hint" hidden></span></div>
      </div>
      <div class="ds-foot">
        <a class="ds-link ds-team" href="/app/team" data-link hidden>${icon("users")}<span>Team</span></a>
        <a class="ds-link ds-settings" href="/app/settings" data-link><span class="avatar"></span><span class="ds-who"><span class="ds-email"></span><span class="ds-org"></span></span>${icon("settings")}</a>
      </div>
    </nav>
    <div class="dsk-main">
      <div class="dsk-pane p0"></div>
      <div class="pane-div" hidden aria-hidden="true"></div>
      <div class="dsk-pane p1" hidden></div>
      <div class="split-drop" hidden>
        <div class="sd-zone z0" data-pane="0"><span class="sd-label"></span></div>
        <div class="sd-zone z1" data-pane="1"><span class="sd-label">${icon("split")}<span>Open side by side</span></span></div>
      </div>
    </div>
    <aside class="dsk-plan" hidden aria-label="Plan"></aside>
    <aside class="dsk-files" hidden aria-label="Files"></aside>
    <div class="ds-grip" aria-hidden="true"></div>
    <button type="button" class="ds-side-btn ds-show" aria-label="Show sidebar">${icon("sidebar")}</button>
  </div>`);
  const main = el.querySelector(".dsk-main");
  const planCol = el.querySelector(".dsk-plan");
  // View mode switcher (Agents | Slack), right above "All agents" in the sidebar.
  const modeSwitch = ModeSwitcher({ variant: "ds", onChange: handleSlackModeSwitch });
  // One chat with every agent (all-agents.js), at the top of the sidebar.
  const allBtn = allAgentsButton({ variant: "ds" });
  const monBtn = monitorsButton({ variant: "ds" });
  const sideTriage = triagePill({ store, navigate, variant: "ds" });
  el.querySelector(".ds-top").after(modeSwitch.el, allBtn.el, monBtn.el, sideTriage);
  // Plan usage of the machine's Claude and Codex sign-ins (agent-stats.js).
  const planUsage = PlanUsage();
  el.querySelector(".ds-foot").prepend(planUsage.el);
  const projectsEl = el.querySelector(".ds-projects");
  rowMenu(projectsEl, ".ds-prow", (row, at) => projectMenu(row.closest(".ds-proj").dataset.key, at, row.querySelector(".ds-pn")));
  const needsSec = el.querySelector(".ds-needs");
  const needsEl = el.querySelector(".ds-needs-list");
  // "Needs you" folds away like a project; the count stays in its header.
  const needsToggle = el.querySelector(".ds-htog");
  let needsOpen = ls.get("rudder.needsOpen", true);
  needsToggle.addEventListener("click", () => { needsOpen = !needsOpen; ls.set("rudder.needsOpen", needsOpen); update(); });
  el.querySelector(".ds-add").addEventListener("click", () => openAddProject());
  const openSet = new Set(ls.get("rudder.sideOpen", []));
  const saveOpen = () => ls.set("rudder.sideOpen", [...openSet]);
  let openedFor;
  // Each project's Artifacts folder (artifacts.js), under its agents. A
  // list landing repaints the shell, which names artifact tabs from it.
  const folders = new Map();
  const stopArtifacts = onArtifactsChange(() => update());
  let planView = null;
  let route = null;
  const life = new AbortController();

  // The sidebar's edge drags to resize it; past half its narrowest width it
  // hides. Dragging from the window's left edge, the show button or Ctrl+Cmd+S
  // brings it back. Width and hidden state belong to this viewer.
  // 240 keeps the longest status line ("Paused · last seen 23h ago") whole.
  const SIDE_MIN = 240, SIDE_MAX = 440;
  const nav = el.querySelector(".dsk-side");
  const grip = el.querySelector(".ds-grip");
  const hideBtn = el.querySelector(".ds-hide");
  const showBtn = el.querySelector(".ds-show");
  let sideWidth = ls.get("rudder.sideWidth"); // null: the layout's own width
  let sideClosed = ls.get("rudder.sideClosed") === true;
  const paintSide = () => {
    if (sideWidth) document.body.style.setProperty("--side-w", `${sideWidth}px`);
    else document.body.style.removeProperty("--side-w");
    document.body.classList.toggle("side-closed", sideClosed);
  };
  const saveSide = () => { ls.set("rudder.sideWidth", sideWidth); ls.set("rudder.sideClosed", sideClosed); };
  let sideTimer = 0;
  const setSideClosed = (closed) => {
    sideClosed = closed;
    el.classList.add("side-toggling");
    clearTimeout(sideTimer);
    sideTimer = setTimeout(() => el.classList.remove("side-toggling"), 220);
    paintSide();
    saveSide();
  };
  const isMac = /Mac/.test(navigator.platform);
  const shortcut = isMac ? " (Cmd+S)" : " (Ctrl+S)";
  const alt = isMac ? "Option" : "Alt";
  hideBtn.title = `Hide sidebar${shortcut}`;
  showBtn.title = `Show sidebar${shortcut}`;
  hideBtn.addEventListener("click", () => { feel("tap"); setSideClosed(true); showBtn.focus(); });
  showBtn.addEventListener("click", () => { feel("tap"); setSideClosed(false); hideBtn.focus(); });
  document.addEventListener("keydown", (e) => {
    if (e.defaultPrevented || e.altKey || e.shiftKey || e.key.toLowerCase() !== "s") return;
    const mod = isMac ? e.metaKey : (e.ctrlKey && !e.metaKey);
    if (!mod) return;
    if (e.target?.closest?.(".cm-editor")) return;
    e.preventDefault();
    feel("tap");
    setSideClosed(!sideClosed);
  }, { signal: life.signal });
  // Two agents side by side: drag one from the sidebar onto the right of
  // the main area, or use "Open beside" in its menu. At most two panes;
  // the URL follows the focused one. Remembered per viewer until closed.
  const panes = [...main.querySelectorAll(".dsk-pane")].map((paneEl) => ({ el: paneEl, route: null, screen: null }));
  // Tabs (tabs.js), each with its own page and split, above the main area.
  // A tab left keeps its screens: parking takes them off the panes.
  const tabs = Tabs({
    main, navigate, parseRoute, projectPath, findAgent, findProject, agentStatus, chosenColor, setColor: setProjectColor, threads: isSlackMode,
    cycleChannel(dir) {
      if (!isSlackMode()) return false;
      const channels = projRows();
      if (!channels.length) return true;
      const at = channels.findIndex((row) => row.dataset.key === route?.ws);
      const next = at < 0 ? channels.at(dir > 0 ? 0 : -1) : channels[(at + dir + channels.length) % channels.length];
      if (next !== channels[at]) {
        triggerHaptic("selection");
        navigate(channelPath(next.dataset.key));
        next.querySelector(".ds-pn").scrollIntoView({ block: "nearest" });
      }
      return true;
    },
    canSplit: () => SPLIT_MQ.matches,
    park: () => panes.map((p) => {
      const kept = p.screen ? { route: p.route, screen: p.screen, threads: p.slackMode } : null;
      p.route = null; p.screen = null;
      return kept;
    }),
    loadSplit: (s) => { split = s; },
  });
  const topUtil = h(`<div class="dsk-top-util"></div>`);
  topUtil.appendChild(feedbackButton());
  main.before(topUtil, tabs.el);
  const divider = main.querySelector(".pane-div");
  const dropEl = main.querySelector(".split-drop");
  const zones = [...dropEl.querySelectorAll(".sd-zone")];
  let split = tabs.split(); // { panes: [{ ws, run }, { ws, run }], ratio } or null
  let splitShown = false;
  let focused = 0;
  const saveSplit = () => tabs.saveSplit(split);
  const agentOf = (r) => (r?.name === "agent" ? { ws: r.ws, run: r.run } : null);
  const sameAgent = (x, y) => !!x && !!y && x.ws === y.ws && x.run === y.run;
  const shownAgents = () => (splitShown ? split.panes : [agentOf(route)]);
  const paintSplit = () => {
    main.classList.toggle("split", splitShown);
    panes[1].el.hidden = !splitShown;
    divider.hidden = !splitShown;
    if (split) main.style.setProperty("--split", String(split.ratio));
    panes.forEach((p, i) => p.el.classList.toggle("focused", splitShown && i === focused));
  };
  function show(r) {
    const here = agentOf(r);
    splitShown = !!split && !!here && SPLIT_MQ.matches;
    if (splitShown) {
      const at = split.panes.findIndex((t) => sameAgent(t, here));
      if (at >= 0) focused = at;
      else { split.panes[focused] = here; saveSplit(); }
    } else focused = 0;
    const want = splitShown ? split.panes.map((t) => parseRoute(agentPath(t.ws, t.run))) : [r, null];
    want[focused] = r;
    panes.forEach((p, i) => {
      const w = want[i];
      const mode = isSlackMode();
      if (p.screen && p.route?.path === w?.path && p.slackMode === mode) {
        p.route = w;
        return;
      }
      p.screen?.destroy?.();
      p.screen?.el.remove();
      p.route = w;
      p.slackMode = mode;
      const revived = w ? tabs.revive(i, w.path, mode) : null;
      p.screen = w ? revived || buildScreen(w, i === 1 ? { onClose: closeSide } : {}) : null;
      if (p.screen && p.screen.el.parentElement !== p.el) p.el.appendChild(p.screen.el);
      if (revived) { revived.update?.(); revived.wake?.(); }
    });
    paintSplit();
    return panes[focused].screen;
  }
  // The focused pane is the page: its URL, its title, the sidebar's highlight.
  function takeFocus(i) {
    dismissLaunch();
    focused = i;
    const r = panes[i].route;
    const path = r.thread ? threadPath(r.path, r.thread) : r.path;
    history.replaceState({ depth }, "", path);
    shownPath = path;
    ls.set("rudder.lastRoute", { path, at: Date.now() });
    screen = panes[i].screen;
    paintSplit();
    screen.update?.();
    update(r);
    followFiles(r, findAgent);
    followDiff(r, findAgent, screen?.diff?.hooks);
    followCanvas(r, findAgent);
    followNotes(r, findAgent);
    followBtw(r, findAgent);
    followTerminal(r, findAgent);
    followShell();
    followFileLink(r);
    syncThreadRoute();
  }
  const onPaneEvent = (e) => {
    const i = panes.findIndex((p) => p.el.contains(e.target));
    if (splitShown && i >= 0 && i !== focused) {
      if (e.type === "pointerdown" && e.button === 0) triggerHaptic("selection");
      takeFocus(i);
    }
  };
  main.addEventListener("pointerdown", onPaneEvent, true);
  main.addEventListener("focusin", onPaneEvent);
  function closeSide() {
    split = null; saveSplit();
    splitShown = false;
    panes[1].screen?.destroy?.();
    panes[1].screen?.el.remove();
    panes[1].route = null; panes[1].screen = null;
    takeFocus(0);
  }
  // Pane `i` shows agent `t`: the right one opens beside the agent on screen.
  function openIn(i, t) {
    const at = shownAgents().findIndex((x) => sameAgent(x, t));
    if (at >= 0) { if (splitShown && at !== focused) takeFocus(at); return; }
    if (splitShown) split.panes[i] = t;
    else if (i === 1) split = { panes: [agentOf(route), t], ratio: split?.ratio ?? 0.5 };
    saveSplit();
    navigate(agentPath(t.ws, t.run));
  }
  wirePaneDividers(main, () => split, saveSplit, life.signal);
  // An agent row dragged out of the sidebar (moving agents, below): the main
  // area shows where it can open.
  const hideDrop = () => { dropEl.hidden = true; for (const z of zones) z.classList.remove("over"); };
  const showDrop = () => {
    if (!dropEl.hidden) return;
    const beside = !!agentOf(route);
    zones[1].hidden = !beside;
    setText(zones[0].querySelector(".sd-label"), beside ? "Open here" : "Open");
    setText(zones[1].querySelector(".sd-label span"), splitShown ? "Open here" : "Open side by side");
    dropEl.hidden = false;
  };

  // Reordering projects: drag a project's row (a line shows where it lands),
  // or Alt+Up / Alt+Down on it. Pinned and other projects each keep to their
  // own group. The order is the account's, so every device shows it.
  const projSec = el.querySelector(".ds-psec");
  const insertEl = el.querySelector(".ds-insert");
  setText(el.querySelector("#ds-move-hint"), `Drag to move, or ${alt}+Up and Down`);
  const projRows = () => [...projectsEl.querySelectorAll(":scope > .ds-proj")];
  const groupRows = (ws) => {
    const pinned = projRows().find((r) => r.dataset.key === ws)?.classList.contains("pinned");
    return projRows().filter((r) => r.classList.contains("pinned") === pinned);
  };
  let dragWs = null, dropAt = null;
  const endProjectDrag = () => {
    insertEl.hidden = true;
    projRows().find((r) => r.dataset.key === dragWs)?.classList.remove("dragging");
    dragWs = null; dropAt = null;
  };
  projectsEl.addEventListener("dragstart", (e) => {
    const row = e.target instanceof Element ? e.target.closest(".ds-prow") : null;
    if (!row) return;
    const pEl = row.closest(".ds-proj");
    dragWs = pEl.dataset.key;
    // Only this drag's own type: no link to drop into another app or tab.
    e.dataTransfer.clearData();
    e.dataTransfer.setData(PROJECT_DRAG, dragWs);
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setDragImage(row, 24, row.offsetHeight / 2);
    pEl.classList.add("dragging");
  });
  projSec.addEventListener("dragover", (e) => {
    if (!dragWs || ![...e.dataTransfer.types].includes(PROJECT_DRAG)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    // Before the first row of its group whose name is below the pointer.
    const rows = groupRows(dragWs);
    const i = rows.findIndex((r) => { const b = r.querySelector(".ds-prow").getBoundingClientRect(); return e.clientY < b.top + b.height / 2; });
    const next = i < 0 ? rows.length : i;
    if (dropAt !== null && dropAt !== next) triggerHaptic("snap");
    dropAt = next;
    const y = dropAt < rows.length ? rows[dropAt].getBoundingClientRect().top : rows[rows.length - 1].getBoundingClientRect().bottom;
    insertEl.style.top = `${y - projSec.getBoundingClientRect().top}px`;
    insertEl.hidden = false;
  });
  projSec.addEventListener("dragleave", (e) => {
    const b = projSec.getBoundingClientRect();
    if (e.clientX < b.left || e.clientX >= b.right || e.clientY < b.top || e.clientY >= b.bottom) { insertEl.hidden = true; dropAt = null; }
  });
  projSec.addEventListener("drop", (e) => {
    if (!dragWs || dropAt === null || ![...e.dataTransfer.types].includes(PROJECT_DRAG)) return;
    e.preventDefault();
    const ws = dragWs;
    const from = groupRows(ws).findIndex((r) => r.dataset.key === ws);
    const to = dropAt > from ? dropAt - 1 : dropAt;
    endProjectDrag();
    const m = moveProject(ws, to);
    if (m && m.at !== m.from) announce(moveSaid(m, m.at < m.from));
  });
  document.addEventListener("dragend", endProjectDrag, { signal: life.signal });
  projectsEl.addEventListener("keydown", (e) => {
    if (!e.altKey || e.metaKey || e.ctrlKey || e.shiftKey || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
    const row = e.target instanceof Element ? e.target.closest(".ds-prow") : null;
    if (!row) return;
    e.preventDefault();
    const ws = row.closest(".ds-proj").dataset.key;
    const up = e.key === "ArrowUp";
    const from = groupRows(ws).findIndex((r) => r.dataset.key === ws);
    const m = moveProject(ws, from + (up ? -1 : 1));
    if (m && m.at !== m.from) triggerHaptic("snap");
    // The repaint moved the row, which drops focus: put it back.
    e.target.focus();
    if (m) announce(moveSaid(m, up));
  });

  // Moving an agent within its project: drag its row (on a touch screen,
  // press and hold it first, so a swipe still scrolls), Alt+Up / Alt+Down on
  // it, or Move up / Move down in its menu. The lifted row follows the
  // pointer, the others make room, and it settles into the gap. It keeps to
  // its own project: let go anywhere else in the sidebar, or press Esc, and
  // it goes back. Held and let go without moving, it opens its menu. Any row,
  // "Needs you" too, dropped on the main area opens there (beside the agent
  // on screen when there is room).
  const HOLD_MS = 350, SETTLE_MS = 180, EDGE = 48;
  const scroller = el.querySelector(".ds-scroll");
  let drag = null; // the pressed row, then the lifted one
  let droppedAt = 0;
  const movable = (p) => sideAgents(p).filter((a) => !a.pending);
  // Puts agent `run` before agent `before` (null: last) and saves the list.
  const moveAgent = (ws, run, before) => {
    const p = findProject(ws);
    const list = p ? movable(p) : [];
    const from = list.findIndex((a) => a.id === run);
    if (from < 0) return null;
    const [a] = list.splice(from, 1);
    const at = before === null ? list.length : list.findIndex((x) => x.id === before);
    if (at < 0) return null;
    const crossed = list[at > from ? at - 1 : at];
    if (at !== from && !!a.pinned !== !!crossed.pinned) return null;
    list.splice(at, 0, a);
    if (at !== from) setAgentOrder(ws, list.map((x) => x.id));
    return { name: a.title || "Agent", project: p.name || p.repo || "its project", from, at, count: list.length };
  };
  // One place up (dir -1) or down (1), said aloud as a screen reader would not notice it.
  const nudgeAgent = (ws, run, dir) => {
    const p = findProject(ws);
    const rows = p ? movable(p) : [];
    const from = rows.findIndex((a) => a.id === run);
    if (from < 0) return;
    const to = from + dir;
    if (to < 0 || to >= rows.length || !!rows[from].pinned !== !!rows[to].pinned) {
      announce(`${rows[from].title || "Agent"} is already ${dir < 0 ? "first" : "last"} in ${p.name || p.repo || "its project"}`);
      return;
    }
    const m = moveAgent(ws, run, dir < 0 ? rows[to].id : rows[to + 1]?.id ?? null);
    if (!m) return;
    triggerHaptic("snap");
    announce(`${m.name} moved to ${m.at + 1} of ${m.count} in ${m.project}`);
  };
  projectsEl.addEventListener("keydown", (e) => {
    if (!e.altKey || e.metaKey || e.ctrlKey || e.shiftKey || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
    const row = rowOf(e.target);
    if (!row?.matches(".ds-agent") || !row._target || row._target.a.pending) return;
    e.preventDefault();
    nudgeAgent(row.dataset.ws, row.dataset.run, e.key === "ArrowUp" ? -1 : 1);
    // The repaint moved the row, which drops focus: put it back.
    row.focus();
  });

  const endPress = () => { clearTimeout(drag.timer); drag.stop.abort(); drag = null; };
  nav.addEventListener("pointerdown", (e) => {
    if (drag || !e.isPrimary || e.button !== 0) return;
    const row = rowOf(e.target);
    if (!row?.matches(".ds-agent") || !row._target || row._target.a.pending || row.classList.contains("renaming") || e.target.closest("button")) return;
    const sortable = !!row.closest(".ds-agents");
    // A "Needs you" row can only go to the main area, which needs room for two.
    if (!sortable && !SPLIT_MQ.matches) return;
    const hold = e.pointerType !== "mouse";
    const stop = new AbortController();
    drag = { row, sortable, hold, id: e.pointerId, x0: e.clientX, y0: e.clientY, x: e.clientX, y: e.clientY, stop, lifted: false, moved: false };
    drag.timer = hold ? setTimeout(lift, HOLD_MS) : 0;
    addEventListener("pointermove", onDragMove, { signal: stop.signal });
    addEventListener("pointerup", onDragUp, { signal: stop.signal });
    addEventListener("pointercancel", (ev) => { if (ev.pointerId === drag.id) { if (drag.lifted) settle("back"); else endPress(); } }, { signal: stop.signal });
    addEventListener("blur", () => { if (drag.lifted) settle("back"); else endPress(); }, { signal: stop.signal });
    addEventListener("keydown", (ev) => {
      if (ev.key !== "Escape") return;
      if (!drag.lifted) { endPress(); return; }
      ev.preventDefault();
      ev.stopPropagation();
      settle("back");
    }, { capture: true, signal: stop.signal });
  }, { signal: life.signal });
  // Once a row is lifted, a finger moves it instead of scrolling the sidebar.
  nav.addEventListener("touchmove", (e) => { if (drag?.lifted) e.preventDefault(); }, { passive: false, signal: life.signal });
  // A long press opens a menu on some phones; a held row has its own.
  nav.addEventListener("contextmenu", (e) => { if (drag?.hold) { e.preventDefault(); e.stopPropagation(); } }, { capture: true, signal: life.signal });
  // The click that ends a drag must not open what it ends on.
  el.addEventListener("click", (e) => { if (Date.now() - droppedAt < 400) { e.preventDefault(); e.stopPropagation(); } }, { capture: true, signal: life.signal });

  function onDragMove(e) {
    if (e.pointerId !== drag.id) return;
    drag.x = e.clientX; drag.y = e.clientY;
    const far = Math.hypot(drag.x - drag.x0, drag.y - drag.y0) > (drag.hold ? 10 : 4);
    if (!drag.lifted) {
      if (!far) return;
      // A finger that moves before the hold is up is scrolling.
      if (drag.hold) { endPress(); return; }
      lift();
    }
    if (far) drag.moved = true;
    follow();
  }
  function onDragUp(e) {
    if (e.pointerId !== drag.id) return;
    if (!drag.lifted) { endPress(); return; }
    droppedAt = Date.now();
    if (drag.hold && !drag.moved) { settle("menu"); return; }
    // Let go over another project: say why it went back.
    const own = drag.row.closest(".ds-proj");
    const onProject = document.elementFromPoint(e.clientX, e.clientY)?.closest(".ds-proj");
    if (drag.over === "away" && drag.sortable && onProject && onProject !== own) toast("An agent stays in its own project");
    settle(drag.over);
  }
  function lift() {
    clearTimeout(drag.timer);
    const { row } = drag;
    const r = row.getBoundingClientRect();
    const ghost = row.cloneNode(true);
    for (const attr of ["href", "aria-current", "aria-describedby", "title"]) ghost.removeAttribute(attr);
    ghost.setAttribute("aria-hidden", "true");
    ghost.classList.add("ds-lift");
    ghost.style.width = `${r.width}px`;
    ghost.style.height = `${r.height}px`;
    document.body.appendChild(ghost);
    const gap = h(`<div class="ds-gap" aria-hidden="true"></div>`);
    gap.style.height = `${r.height}px`;
    row.before(gap);
    row.classList.add("ds-held");
    Object.assign(drag, { lifted: true, ghost, gap, list: row.parentElement, dx: drag.x0 - r.left, dy: drag.y0 - r.top, h: r.height, over: "away", zone: null });
    drag.list.classList.add("sorting");
    document.body.classList.add("ds-moving");
    follow();
    drag.raf = requestAnimationFrame(autoScroll);
  }
  // The lifted row under the pointer, and where it would land: in its own
  // project (anywhere over it, header and disclosure included), on a
  // pane of the main area, or nowhere.
  function follow() {
    const d = drag;
    d.ghost.style.transform = `translate3d(${d.x - d.dx}px, ${d.y - d.dy}px, 0)`;
    let over = "away", zone = null;
    if (d.x >= nav.getBoundingClientRect().right) {
      if (SPLIT_MQ.matches) {
        showDrop();
        zone = zones.find((z) => {
          const b = z.getBoundingClientRect();
          return !z.hidden && d.x >= b.left && d.x < b.right && d.y >= b.top && d.y < b.bottom;
        }) || null;
        if (zone) over = "zone";
      }
    } else {
      hideDrop();
      const b = d.list.closest(".ds-proj")?.getBoundingClientRect();
      if (d.sortable && b && d.y >= b.top && d.y < b.bottom) over = "list";
    }
    for (const z of zones) z.classList.toggle("over", z === zone);
    if (zone && zone !== d.zone) triggerHaptic("snap");
    d.over = over; d.zone = zone;
    d.ghost.classList.toggle("refused", over === "away");
    placeGap(over !== "list");
  }
  // The gap goes to the slot nearest the lifted row's middle, or back where
  // it was (`home`). The rows it passes slide out of its way.
  function placeGap(home) {
    const { list, gap, row } = drag;
    let before = null;
    if (home) {
      before = row.nextElementSibling === gap ? gap.nextElementSibling : row.nextElementSibling;
    } else {
      const mid = drag.y - drag.dy + drag.h / 2 - list.getBoundingClientRect().top;
      const pinned = !!row._target.a.pinned;
      // Laid out without the lifted row: the gap before a row at `top` would
      // have its middle at top + h/2, and after it at top + ht + h/2.
      let top = 0;
      for (const c of list.children) {
        if (c === row || c === gap) continue;
        const ht = c.offsetHeight + 1;
        // A starting agent (no id yet) keeps the top.
        if (c.dataset.run) {
          const candidatePinned = !!c._target.a.pinned;
          if ((pinned && !candidatePinned) || (pinned === candidatePinned && mid < top + (ht + drag.h) / 2)) {
            before = c;
            break;
          }
        }
        top += ht;
      }
    }
    const now = gap.nextElementSibling === row ? row.nextElementSibling : gap.nextElementSibling;
    if (now === before) return;
    if (!home) triggerHaptic("snap");
    const others = [...list.children].filter((c) => c !== gap && c !== row);
    const was = others.map((c) => c.offsetTop);
    list.insertBefore(gap, before);
    const slid = others.filter((c, i) => {
      const dy = was[i] - c.offsetTop;
      if (dy) { c.style.transition = "none"; c.style.transform = `translateY(${dy}px)`; }
      return dy !== 0;
    });
    void list.offsetHeight;
    for (const c of slid) { c.style.transition = ""; c.style.transform = ""; }
  }
  // Near the top or bottom edge, the sidebar scrolls under the lifted row.
  function autoScroll() {
    const d = drag;
    if (!d?.lifted || d.settling) return;
    const b = scroller.getBoundingClientRect();
    let v = 0;
    if (d.x >= b.left && d.x < b.right) {
      if (d.y < b.top + EDGE) v = -Math.min(EDGE, b.top + EDGE - d.y);
      else if (d.y > b.bottom - EDGE) v = Math.min(EDGE, d.y - (b.bottom - EDGE));
    }
    if (v) {
      const was = scroller.scrollTop;
      scroller.scrollTop = was + Math.round(v / 3);
      if (scroller.scrollTop !== was) follow();
    }
    d.raf = requestAnimationFrame(autoScroll);
  }
  // Lets go: "list" moves it to the gap, "zone" opens it on that pane, and
  // anything else puts it back ("menu" then opens its menu).
  function settle(how) {
    const d = drag;
    if (d.settling) return;
    d.settling = true;
    cancelAnimationFrame(d.raf);
    d.stop.abort();
    hideDrop();
    const t = { ws: d.row.dataset.ws, run: d.row.dataset.run };
    if (how !== "list") placeGap(true);
    let next = d.gap.nextElementSibling;
    while (next && (next === d.row || !next.dataset.run)) next = next.nextElementSibling;
    const before = next ? next.dataset.run : null;
    d.ghost.classList.add("settling");
    if (how === "zone") {
      d.ghost.classList.add("gone");
      openIn(Number(d.zone.dataset.pane), t);
    } else {
      const g = d.gap.getBoundingClientRect();
      d.ghost.style.transform = `translate3d(${g.left}px, ${g.top}px, 0)`;
    }
    setTimeout(() => {
      d.ghost.remove();
      d.gap.remove();
      d.row.classList.remove("ds-held");
      d.list.classList.remove("sorting");
      for (const c of d.list.children) { c.style.transition = ""; c.style.transform = ""; }
      document.body.classList.remove("ds-moving");
      drag = null;
      if (how === "list") {
        const m = moveAgent(t.ws, t.run, before);
        if (m && m.at !== m.from) announce(`${m.name} moved to ${m.at + 1} of ${m.count} in ${m.project}`);
      }
      // The list held still while the row was up: catch it up.
      update();
      if (how === "menu" && d.row.isConnected) agentMenu(d.row, { anchor: d.row });
    }, SETTLE_MS);
  }

  grip.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    grip.setPointerCapture(e.pointerId);
    const left = el.getBoundingClientRect().left;
    // An open edge stays where it was grabbed, not under the grip's middle; a
    // hidden one comes out under the pointer.
    const offset = sideClosed ? 0 : nav.getBoundingClientRect().width - (e.clientX - left);
    const startWidth = sideWidth;
    const drag = new AbortController();
    el.classList.add("resizing");
    grip.addEventListener("pointermove", (ev) => {
      const x = ev.clientX - left + offset;
      const closed = x < SIDE_MIN / 2;
      if (closed !== sideClosed) triggerHaptic("snap");
      sideClosed = closed;
      if (!sideClosed) sideWidth = Math.round(Math.min(SIDE_MAX, window.innerWidth * 0.45, Math.max(SIDE_MIN, x)));
      paintSide();
    }, { signal: drag.signal });
    grip.addEventListener("lostpointercapture", () => {
      drag.abort();
      el.classList.remove("resizing");
      // Dragged shut: it opens again at the width it had.
      if (sideClosed) sideWidth = startWidth;
      paintSide(); saveSide();
    }, { signal: drag.signal });
  });
  paintSide();

  const DOT_GRID = `<span class="dot dot-grid" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i></span>`;
  const sideStatusDetail = (ag, st) => {
    const asks = pendingAsks(ag);
    if (asks.length) {
      const q = asks[0];
      const inp = q.input && typeof q.input === "object" ? q.input : {};
      if (q.kind === "question") {
        const qText = inp.questions?.[0]?.question;
        return qText ? `Ask: ${String(qText).replace(/\s+/g, " ").trim()}` : st.label;
      }
      if (q.kind === "plan") return "Plan ready to approve";
      if (q.tool && q.tool !== "Tool") return `Allow ${q.tool}?`;
    }
    if (ag?.status === "working" && ag.background) return backgroundLabel(ag.background);
    if (ag?.status === "working") {
      const m = ag.modelName || ag.model;
      return m ? `${st.label} · ${m}` : st.label;
    }
    if (ag?.pr?.number) return `PR #${ag.pr.number} · ${st.label}`;
    return st.label;
  };
  const stepHint = `${alt}+[ and ${alt}+] step through agents`;
  const sideAgent = (x) => {
    // The status line: in "Needs you" the project name gives way before the status does.
    const a = h(`<a class="ds-agent" data-link draggable="false">${DOT_GRID}<span class="ds-at"><span class="ds-top-line"><span class="ds-an"></span><span class="ds-time"></span></span><span class="ds-as"><span class="ds-ap"></span><span class="ds-sep" aria-hidden="true">·</span><span class="ds-sl"></span></span></span><span class="ds-apin" hidden aria-hidden="true">${icon("pin")}</span></a>`);
    a.title = stepHint;
    return a;
  };
  // Keep an open conversation in the list when reading it clears its dot.
  const expandedProjects = new Set();
  function sidebarRows(p) {
    const all = orderAgents(p, p.agents || []);
    const current = all.filter((a) => groupOf(p, a) !== "inactive" || (route?.ws === p.workspaceId && route.run === a.id));
    const visible = current.filter((a, i) => i < 12 || a.pinned || threadUnread(p.workspaceId, a.id)
      || (route?.ws === p.workspaceId && route.run === a.id));
    const hidden = all.length - visible.length;
    const expanded = hidden > 0 && expandedProjects.has(p.workspaceId);
    return { agents: expanded ? all : visible, hidden, expanded, overflow: current.length > visible.length };
  }
  const sideAgents = (p) => sidebarRows(p).agents;

  // Alt+[ and Alt+] step to the previous and next agent in the sidebar's
  // project lists (folded projects included), wrapping at the ends, as the
  // dashboard does. From any page and from the composer too. It matches
  // e.code: on a Mac, Option+[ arrives in e.key as a typed quote.
  function stepAgent(dir) {
    // In the split, the focused pane steps; the other pane's agent is skipped.
    const other = splitShown ? split.panes[1 - focused] : null;
    const steps = sortProjects(store.state?.projects || []).flatMap((p) => sideAgents(p)
      .filter((a) => !a.pending).map((a) => ({ ws: p.workspaceId, run: a.id })))
      .filter((t) => !sameAgent(t, other));
    if (!steps.length) return;
    const here = agentOf(route);
    const at = steps.findIndex((t) => sameAgent(t, here));
    // Off an agent page: ] opens the first agent, [ the last.
    const next = at < 0 ? steps[dir > 0 ? 0 : steps.length - 1] : steps[(at + dir + steps.length) % steps.length];
    if (sameAgent(next, here)) return;
    const typing = !!document.activeElement?.closest(".composer");
    triggerHaptic("selection");
    navigate(agentPath(next.ws, next.run), { revealSidebar: true });
    // Keep typing where you were: in the new agent's composer.
    if (typing) screen?.el.querySelector(".composer textarea")?.focus();
  }
  document.addEventListener("keydown", (e) => {
    if (!e.altKey || e.metaKey || e.ctrlKey || e.shiftKey || (e.code !== "BracketLeft" && e.code !== "BracketRight")) return;
    if (document.querySelector("dialog[open]")) return;
    e.preventDefault();
    stepAgent(e.code === "BracketRight" ? 1 : -1);
  }, { signal: life.signal, capture: true });
  const paintAgent = (a, { p, a: ag, showProject }) => {
    const st = agentStatus(ag);
    // A row being renamed keeps saying so through every refresh (renameRow).
    a.className = `ds-agent ${st.cls}${isRenaming(a.querySelector(".ds-an")) ? " renaming" : ""}`;
    a.classList.toggle("unread", threadUnread(p.workspaceId, ag.id));
    const dot = a.querySelector(".dot");
    dot.classList.toggle("live", !!st.live);
    dot.classList.toggle("waiting", ag?.status === "working" && !!ag.background);
    if (ag.pending) a.removeAttribute("href"); else a.href = agentPath(p.workspaceId, ag.id);
    const target = { ws: p.workspaceId, run: ag.id };
    a.dataset.ws = target.ws; a.dataset.run = ag.pending ? "" : target.run;
    // A project's own rows move (moving agents, above); "Needs you" keeps its order.
    if (showProject || ag.pending) a.removeAttribute("aria-describedby"); else a.setAttribute("aria-describedby", "ds-move-hint");
    a._target = { p, a: ag };
    const name = a.querySelector(".ds-an");
    if (!isRenaming(name)) setText(name, ag.title || ag.task || "Untitled agent");
    const ago = ag.updatedAt ? rel(ag.updatedAt) : "";
    setText(a.querySelector(".ds-time"), ag.status === "working" && !ag.background ? "" : (ago === "now" ? "" : ago));
    a.querySelector(".ds-apin").hidden = !ag.pinned;
    const ap = a.querySelector(".ds-ap");
    setText(ap, showProject ? p.name : "");
    ap.hidden = !showProject;
    a.querySelector(".ds-sep").hidden = !showProject;
    setText(a.querySelector(".ds-sl"), sideStatusDetail(ag, st));
    const here = route?.name === "agent" && route.ws === p.workspaceId && route.run === ag.id;
    a.classList.toggle("on", here);
    if (here) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current");
    a.setAttribute("aria-label", `${ag.title || "Agent"}, ${st.label}${ag.pinned ? ", pinned" : ""}${showProject ? `, ${p.name}` : ""}`);
  };

  // An agent row's menu: right click, or the context-menu key or Shift+F10
  // on a focused row, in the sidebar and in the project's list. A double
  // click on a sidebar title renames it in place.
  const rowOf = (node) => (node instanceof Element && !node.closest("input") ? node.closest(".ds-agent, .row.agent") : null);
  const renameRow = (row) => {
    const { p, a } = row._target;
    const ws = p.workspaceId, run = a.id;
    const find = () => findAgent(ws, run);
    const node = row.querySelector(".ds-an, .a-title");
    const draggable = row.draggable;
    row.draggable = false;
    row.classList.add("renaming");
    editInPlace(node, {
      value: find()?.title || a.title || "",
      label: "Agent name",
      onSave: (text) => renameAgent({ ws, run, find, title: text, repaint: updateScreen }),
      onEnd: (byKey) => { row.draggable = draggable; row.classList.remove("renaming"); if (byKey) row.focus({ preventScroll: true }); },
    });
  };
  // Closing the agent on screen leaves its page: the other pane's agent, or the project.
  const leaveClosed = (t) => {
    if (!shownAgents().some((x) => sameAgent(x, t))) return;
    const other = splitShown ? split.panes.find((x) => !sameAgent(x, t)) : null;
    if (splitShown) closeSide();
    navigate(other ? agentPath(other.ws, other.run) : projectPath(t.ws), { replace: true });
  };
  const agentMenu = (row, at) => {
    const { p, a } = row._target;
    const t = { ws: p.workspaceId, run: a.id };
    const find = () => findAgent(t.ws, t.run);
    const pinned = !!(find() || a).pinned;
    // In its project's sidebar list it moves up and down too.
    const proj = row.closest(".ds-agents") ? findProject(t.ws) : null;
    const rows = proj ? movable(proj) : [];
    const place = rows.findIndex((x) => x.id === t.run);
    const nudge = (dir) => { nudgeAgent(t.ws, t.run, dir); row.focus(); };
    showAgentMenu({
      ...at,
      label: a.title || "Agent",
      returnFocus: row,
      items: [
        { label: "Rename", icon: "edit", run: () => renameRow(row) },
        { label: pinned ? "Unpin" : "Pin", icon: "pin", run: () => pinAgent({ ws: t.ws, run: t.run, find, pinned: !pinned, repaint: updateScreen }) },
        { label: "Branch", icon: "branch", run: () => branchAgent({ ws: t.ws, run: t.run, title: (find() || a).title, backend: (find() || a).backend }) },
        { label: "Notes", icon: "file", run: () => { navigate(agentPath(t.ws, t.run)); void openNotes({ ...t, findAgent }); } },
        { label: "Open beside", icon: "split", disabled: !SPLIT_MQ.matches || !agentOf(route) || shownAgents().some((x) => sameAgent(x, t)), run: () => { triggerHaptic("snap"); openIn(1, t); } },
        ...(place < 0 ? [] : [
          "divider",
          { label: "Move up", icon: "up", disabled: place === 0 || !!rows[place - 1].pinned !== pinned, run: () => nudge(-1) },
          { label: "Move down", icon: "down", disabled: place === rows.length - 1 || !!rows[place + 1].pinned !== pinned, run: () => nudge(1) },
        ]),
        "divider",
        { label: "Close", icon: "trash", danger: true, run: () => deleteAgent(t.ws, find() || a, { after: () => leaveClosed(t) }) },
      ],
    });
  };
  // The context-menu key also fires a contextmenu event; the key opened the
  // menu already. A right click always presses a button first.
  let keyMenu = false;
  el.addEventListener("contextmenu", (e) => {
    const row = rowOf(e.target);
    if (!row?._target || row._target.a.pending) return;
    e.preventDefault();
    if (keyMenu) { keyMenu = false; return; }
    agentMenu(row, { x: e.clientX, y: e.clientY });
  }, { signal: life.signal });
  el.addEventListener("keydown", (e) => {
    const row = isMenuKey(e) ? rowOf(e.target) : null;
    if (!row?._target || row._target.a.pending) return;
    e.preventDefault();
    keyMenu = true;
    agentMenu(row, { anchor: row });
  }, { signal: life.signal });
  el.addEventListener("pointerdown", () => { keyMenu = false; }, { capture: true, signal: life.signal });
  el.addEventListener("mousedown", (e) => {
    // A double click on a title renames it instead of selecting the words.
    if (e.detail > 1 && rowOf(e.target)?.matches(".ds-agent") && e.target.closest(".ds-an")) e.preventDefault();
  }, { signal: life.signal });
  el.addEventListener("dblclick", (e) => {
    const row = rowOf(e.target);
    if (!row?.matches(".ds-agent") || !row._target || row._target.a.pending || !e.target.closest(".ds-an")) return;
    e.preventDefault();
    renameRow(row);
  }, { signal: life.signal });

  function update(r, { revealSidebar = false } = {}) {
    if (r) route = r;
    const s = store.state;
    tabs.update(route?.thread ? { ...route, path: threadPath(route.path, route.thread) } : route);
    planUsage.update(s);
    sideTriage.update?.(s);
    setText(el.querySelector(".avatar"), (s?.email || "?").slice(0, 1));
    setText(el.querySelector(".ds-email"), s?.email || "Settings");
    const orgId = ls.get("rudder.org") || "";
    const org = (s?.orgs || []).find((o) => o.id === orgId);
    setText(el.querySelector(".ds-org"), org ? org.name : "Personal");
    el.querySelector(".ds-settings").classList.toggle("on", route?.name === "settings");
    allBtn.paint(s, route?.name === "all" || route?.name === "all-agent");
    monBtn.on(route?.name === "monitors");
    el.querySelector(".ds-team").hidden = !hasTeam(s);
    el.querySelector(".ds-team").classList.toggle("on", route?.name === "team" || route?.name === "team-agent");

    const needs = needsList();
    const needsRows = needs.slice(0, 8);
    if (revealSidebar && !needsOpen && route?.name === "agent"
      && needsRows.some(({ p, a }) => p.workspaceId === route.ws && a.id === route.run)) {
      needsOpen = true;
      ls.set("rudder.needsOpen", true);
    }
    needsSec.hidden = !needs.length;
    setText(needsSec.querySelector(".ds-c"), needs.length ? String(needs.length) : "");
    needsToggle.setAttribute("aria-expanded", String(needsOpen));
    needsEl.hidden = !needsOpen;
    if (needsEl !== drag?.list) reconcile(needsEl, needsRows, (x) => `${x.p.workspaceId}|${x.a.id}`, sideAgent, (a, x) => paintAgent(a, { ...x, showProject: true }));

    const projects = sortProjects(s?.projects || []);
    // Arriving on a project or one of its agents opens that project once.
    // Every refresh repaints too, so opening it on each paint would undo the
    // chevron for the project on screen.
    if (route?.path !== openedFor) {
      openedFor = route?.path;
      if (route?.ws && !openSet.has(route.ws)) { openSet.add(route.ws); saveOpen(); }
    }
    // reconcile keeps unkeyed children, so the "Loading…" placeholder goes by hand.
    if (projects.length) projectsEl.querySelector(":scope > .ds-none")?.remove();
    reconcile(projectsEl, projects, (p) => p.workspaceId,
      () => h(`<div class="ds-proj"><div class="ds-prow" draggable="true"><button type="button" class="ds-tw" aria-expanded="false">${icon("chevron")}</button><a class="ds-pn" data-link aria-describedby="ds-move-hint"><span class="ds-pcol" aria-hidden="true"></span><span class="ds-pname"></span><span class="ds-pc"></span></a><button type="button" class="ds-pin" aria-pressed="false">${icon("pin")}</button></div><div class="ds-agents" role="list"></div></div>`),
      (pEl, p) => {
        const ws = p.workspaceId;
        const open = openSet.has(ws);
        const tw = pEl.querySelector(".ds-tw");
        tw.setAttribute("aria-expanded", String(open));
        tw.setAttribute("aria-label", `${open ? "Collapse" : "Expand"} ${p.name}`);
        tw.onclick = () => { if (openSet.has(ws)) openSet.delete(ws); else openSet.add(ws); saveOpen(); update(); };
        // Pinned projects sit first, as on the home screen; the pin shows on hover, and always once pinned.
        const pinned = !!pinnedAt(p);
        pEl.classList.toggle("pinned", pinned);
        const pin = pEl.querySelector(".ds-pin");
        pin.setAttribute("aria-pressed", String(pinned));
        pin.setAttribute("aria-label", pinned ? `Unpin ${p.name || "project"}` : `Pin ${p.name || "project"} to the top`);
        pin.title = pinned ? "Unpin" : "Pin to the top";
        pin.onclick = () => setPinned(ws, !pEl.classList.contains("pinned"));
        const link = pEl.querySelector(".ds-pn");
        link.href = isSlackMode() ? channelPath(ws) : projectPath(ws);
        setText(pEl.querySelector(".ds-pname"), p.name || p.repo);
        // The project's color, as on its tab group.
        pEl.querySelector(".ds-pcol").dataset.color = tabs.colorOf(ws);
        const n = (p.agents || []).filter(needsYou).length;
        const live = (p.agents || []).filter((a) => a.status === "working" || a.status === "starting").length;
        const pc = pEl.querySelector(".ds-pc");
        const unread = isSlackMode() ? (p.agents || []).filter((a) => threadUnread(ws, a.id)).length : 0;
        link.classList.toggle("has-unread", unread > 0);
        setText(pc, String(unread || n || live || ""));
        pc.className = `ds-pc ${unread ? "s-accent" : n ? "s-needs" : live ? "s-working" : ""}`;
        pc.title = unread ? `${unread} unread` : n ? `${n} ${n === 1 ? "needs" : "need"} you` : live ? `${live} working` : "";
        pc.setAttribute("aria-label", pc.title);
        const onProject = route?.name === "project" && route.ws === ws;
        pEl.classList.toggle("on", onProject);
        if (onProject) link.setAttribute("aria-current", "page"); else link.removeAttribute("aria-current");
        const list = pEl.querySelector(".ds-agents");
        list.dataset.pinAgents = ws;
        let folder = folders.get(ws);
        if (!folder) { folder = ArtifactsFolder(ws); folders.set(ws, folder); pEl.insertBefore(folder.el, list); }
        folder.update({ shown: open, route });
        // An agent being moved holds its list still until it is let go.
        if (list === drag?.list) return;
        list.hidden = !open;
        if (!open) { list.replaceChildren(); pEl.querySelector(".ds-more")?.remove(); return; }
        const { agents, hidden, expanded, overflow } = sidebarRows(p);
        if (!hidden) expandedProjects.delete(ws);
        if (agents.length) list.querySelector(":scope > .ds-none")?.remove();
        reconcile(list, agents, (a) => a.id, sideAgent, (a, ag) => paintAgent(a, { p, a: ag }));
        let moreEl = pEl.querySelector(".ds-more");
        if (hidden > 0) {
          if (!moreEl) {
            moreEl = h(`<button type="button" class="ds-more"></button>`);
            moreEl.onclick = () => {
              if (expandedProjects.has(ws)) expandedProjects.delete(ws);
              else expandedProjects.add(ws);
              update();
            };
            pEl.appendChild(moreEl);
          }
          moreEl.setAttribute("aria-expanded", String(expanded));
          setText(moreEl, overflow
            ? (expanded ? "Show less" : `Show ${hidden} more`)
            : (expanded ? "Hide inactive" : `Inactive (${hidden})`));
        } else moreEl?.remove();
        if (!agents.length && !hidden) list.replaceChildren(h(`<div class="ds-none">No agents yet</div>`));
      });
    if (!projects.length) projectsEl.replaceChildren(h(`<div class="ds-none">${s ? "No projects yet" : "Loading…"}</div>`));
    for (const [ws, folder] of folders) {
      if (!projects.some((p) => p.workspaceId === ws)) { folder.destroy(); folders.delete(ws); }
    }

    // The plan beside the screen, for the project on screen.
    const p = route?.ws ? findProject(route.ws) : null;
    if (splitShown) panes[1 - focused].screen?.update?.();
    // Two agents side by side take the room the plan column would.
    // An artifact gets the room too.
    const showPlan = hasPlanColumn() && !!planOf(p) && !splitShown && route?.name !== "artifact";
    planCol.hidden = !showPlan;
    el.classList.toggle("with-plan", showPlan);
    if (!showPlan) { if (planView) { planView.el.remove(); planView = null; } return; }
    if (!planView || planView.ws !== p.workspaceId) {
      planView?.el.remove();
      planView = PlanView({ ws: p.workspaceId, hrefFor: (run) => agentPath(p.workspaceId, run), variant: "panel" });
      planView.ws = p.workspaceId;
      planCol.replaceChildren(planView.el);
    }
    planView.update(p);
    for (const n of planCol.querySelectorAll(".pv-node")) n.classList.toggle("on", !!route?.run && n.getAttribute("href") === agentPath(p.workspaceId, route.run));
  }
  return {
    el, update,
    show,
    focusChat: tabs.focusChat,
    openSettingsTab: tabs.openSettingsTab,
    toThreads: tabs.toThreads,
    toChat: tabs.toChat,
    threadsPath: tabs.threadsPath,
    // Threads `first` and `second` side by side, the second focused.
    openBeside(first, second) {
      triggerHaptic("snap");
      split = { panes: [first, second], ratio: split?.ratio ?? 0.5 };
      saveSplit();
      navigate(agentPath(second.ws, second.run));
    },
    destroy() {
      life.abort();
      // A row lifted as the layout changes: its stand-in lives on the body.
      if (drag) { clearTimeout(drag.timer); drag.stop.abort(); drag.ghost?.remove(); drag = null; }
      planUsage.destroy();
      modeSwitch.destroy();
      for (const folder of folders.values()) folder.destroy();
      stopArtifacts();
      tabs.destroy();
      for (const p of panes) p.screen?.destroy?.();
      el.remove();
      document.body.classList.remove("desktop", "side-closed", "ds-moving");
      document.body.style.removeProperty("--side-w");
    },
  };
}

/* Shared pieces ------------------------------------------------------ */

function topbarScrollShadow(scroller, bar) {
  scroller.addEventListener("scroll", () => bar.classList.toggle("scrolled", scroller.scrollTop > 2), { passive: true });
}

function pullToRefresh(scroller, onRefresh) {
  const ptr = scroller.querySelector(".ptr");
  if (!ptr || !coarse) return;
  let startY = null, dist = 0, busy = false;
  scroller.addEventListener("touchstart", (e) => {
    if (busy || scroller.scrollTop > 0) { startY = null; return; }
    startY = e.touches[0].clientY; dist = 0;
  }, { passive: true });
  scroller.addEventListener("touchmove", (e) => {
    if (startY == null) return;
    dist = Math.max(0, e.touches[0].clientY - startY);
    if (scroller.scrollTop > 0) dist = 0;
    ptr.style.transition = "none";
    ptr.style.height = `${Math.min(dist * 0.45, 64)}px`;
    ptr.classList.toggle("armed", dist * 0.45 > 52);
  }, { passive: true });
  scroller.addEventListener("touchend", async () => {
    if (startY == null) return;
    startY = null;
    ptr.style.transition = "";
    if (dist * 0.45 > 52) {
      busy = true;
      ptr.classList.remove("armed"); ptr.classList.add("loading");
      ptr.style.height = "44px";
      try { await onRefresh(); } finally {
        busy = false; ptr.classList.remove("loading"); ptr.style.height = "0px";
      }
    } else ptr.style.height = "0px";
  });
}

function refreshButton(onRefresh) {
  const b = h(`<button type="button" class="icon-btn" aria-label="Refresh">${icon("refresh")}</button>`);
  b.addEventListener("click", async () => {
    b.classList.add("spinning");
    const t0 = Date.now();
    try { await onRefresh(); } finally {
      setTimeout(() => b.classList.remove("spinning"), Math.max(0, 500 - (Date.now() - t0)));
    }
  });
  return b;
}

// Photos and files from the phone. Each one is uploaded to the project on the
// cloud machine (<repo>/.rudder/uploads, git-excluded) and the message carries
// the saved paths (pending.js withAttachments), which the agent opens like any
// file. The transcript gives them back as a message's `attachments`.
const ATTACH_MAX_BYTES = 25 * 1024 * 1024;
// The iOS shell before 1.0.1 has no camera permission string, and picking
// "Take Photo" there crashes the app: offer files only until it updates.
const ATTACH_DOCS_ONLY = !!NATIVE && !NATIVE.attachments;
const IOS = NATIVE?.platform === "ios" || /iP(hone|ad|od)/.test(navigator.userAgent)
  || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const attachPreviews = new Map(); // saved path -> object URL of the image picked on this device

// The clip opens a menu: Photos, Camera, Files, each going straight to its
// picker. The iOS shell from 1.0.2 presents its own (RUDDER_NATIVE.picker),
// because WebKit's file input puts a second menu (Photo Library, Take Photo,
// Choose Files) in front of anything that accepts images. Elsewhere a file
// input stands in; on iOS "application/octet-stream" is what makes WebKit skip
// that menu for Files and still let every file type be picked.
const ATTACH_SOURCES = [
  { kind: "photos", icon: "image", label: "Photos", accept: "image/*" },
  { kind: "camera", icon: "camera", label: "Camera", accept: "image/*", capture: "environment" },
  { kind: "files", icon: "folder", label: "Files", accept: IOS ? "application/octet-stream" : "" },
];
const nativePicks = new Map(); // pick id -> resolve
window.rudderPicked = (res) => {
  const done = nativePicks.get(res?.id);
  if (!done) return;
  nativePicks.delete(res.id);
  done(res);
};
function pickNative(kind) {
  const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  return new Promise((resolve) => {
    nativePicks.set(id, resolve);
    postNative({ type: "pick", kind, id });
  });
}
function base64File({ name, type, data }) {
  const bytes = Uint8Array.fromBase64 ? Uint8Array.fromBase64(data) : Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
  return new File([bytes], name || "file", { type: type || "application/octet-stream" });
}

// The menu lives in the composer so it rides up with the keyboard. A tap
// anywhere outside closes it (a scrim would be clipped to the composer, whose
// backdrop filter contains fixed children).
function openAttachMenu(anchor, pick) {
  const menu = h(`<div class="menu attach-menu" role="menu" aria-label="Attach"></div>`);
  const close = () => {
    menu.remove();
    anchor.setAttribute("aria-expanded", "false");
    document.removeEventListener("pointerdown", outside, true);
    document.removeEventListener("keydown", onKey, true);
  };
  const outside = (e) => { if (!menu.contains(e.target) && !anchor.contains(e.target)) close(); };
  const onKey = (e) => { if (e.key === "Escape") { close(); anchor.focus(); } };
  for (const src of ATTACH_SOURCES) {
    // A Mac or desktop browser has no camera to point: the file dialog it opens is Photos again.
    if (src.kind === "camera" && !coarse) continue;
    const locked = ATTACH_DOCS_ONLY && src.kind !== "files";
    const b = h(`<button type="button" role="menuitem" data-kind="${src.kind}"><span class="att-m-ic">${icon(src.icon)}</span><span class="m-label"><span></span>${locked ? "<small>Update the app</small>" : ""}</span></button>`);
    b.querySelector(".m-label > span").textContent = src.label;
    b.disabled = locked;
    b.addEventListener("click", () => { close(); pick(src); });
    menu.appendChild(b);
  }
  // In the paperclip's own form, so it opens above the paperclip wherever the form sits.
  anchor.closest("form").appendChild(menu);
  anchor.setAttribute("aria-expanded", "true");
  document.addEventListener("pointerdown", outside, true);
  document.addEventListener("keydown", onKey, true);
  if (!coarse) menu.querySelector("button:not([disabled])")?.focus();
  return close;
}

const attachmentName = (p) => String(p).split("/").pop().replace(/^\d{8}-\d{6}-(?:\d+-)?/, "");
const isImageName = (name) => /\.(png|jpe?g|gif|webp|heic|heif|avif|bmp)$/i.test(name);

// Chips under a message: a thumbnail when this device still has the image,
// otherwise the file's name.
function paintAttachments(box, files) {
  const sig = files.map((f) => `${f.path || f.name}|${f.url || ""}`).join(";");
  if (box.dataset.sig === sig) return;
  box.dataset.sig = sig;
  box.hidden = !files.length;
  box.replaceChildren(...files.map((f) => {
    const name = f.name || attachmentName(f.path);
    const url = f.url || (f.path && attachPreviews.get(f.path));
    const chip = h(`<span class="att${url ? " has-img" : ""}" title=""></span>`);
    chip.title = name;
    if (url) {
      const img = document.createElement("img");
      img.src = url; img.alt = name; img.loading = "lazy";
      chip.appendChild(img);
    } else {
      chip.innerHTML = `${icon(f.image ? "image" : "file")}<span class="att-name"></span>`;
      chip.querySelector(".att-name").textContent = name;
    }
    return chip;
  }));
}

// The images pasted into a user's message (worker/transcripts.mjs): a chip
// each, with the picture when this device sent it. The agents keep them in
// their sessions or under .rudder/uploads, which no route serves.
function pastedImages(m) {
  return (m.images || []).map((image) => ({ path: image.path || undefined, name: "Image", image: true }));
}

// "Running for 12s" on a call that is still running (worker/transcripts.mjs
// markRunning). One timer keeps every such line current each second while
// any shows, also when a poll finds the chat unchanged and paints nothing.
let runTimer = null;
function runningFor(since) {
  const el = document.createElement("span");
  el.dataset.runSince = String(since);
  el.textContent = `Running for ${duration(Date.now() - since)}`;
  runTimer ??= setInterval(() => {
    const shown = document.querySelectorAll("[data-run-since]");
    if (!shown.length) { clearInterval(runTimer); runTimer = null; return; }
    for (const line of shown) {
      if (line.closest(".screen.is-interrupting")) continue;
      line.textContent = `Running for ${duration(Date.now() - Number(line.dataset.runSince))}`;
    }
  }, 1000);
  return el;
}

// A small note in the chat that is nobody's words (worker/transcripts.mjs
// noticeMessage): what the agent's CLI said, a stopped turn, an error.
const NOTICE_HTML = `<div class="notice" role="note"><span class="n-icon" hidden></span><span class="n-text"></span></div>`;

function paintNotice(node, m) {
  node.classList.toggle("n-error", m.level === "error");
  node.classList.toggle("n-warning", m.level === "warning");
  const ic = m.stopped ? "stop" : m.level === "info" ? "" : "alert";
  const box = node.querySelector(".n-icon");
  if (box.dataset.ic !== ic) { box.innerHTML = ic ? icon(ic) : ""; box.dataset.ic = ic; }
  box.hidden = !ic;
  const text = node.querySelector(".n-text");
  if (text.dataset.said === m.text) return;
  text.dataset.said = m.text;
  text.replaceChildren(...noticeParts(m.text).map((part) => {
    if (typeof part === "string") return part;
    const link = document.createElement("a");
    link.href = part.href; link.target = "_blank"; link.rel = "noopener noreferrer"; link.textContent = part.label;
    return link;
  }));
}

async function uploadAttachment(ws, file) {
  if (file.size > ATTACH_MAX_BYTES) throw new ApiError(`${file.name || "That file"} is over 25 MB`, 413);
  const res = await api(`/api/app/upload?workspace=${encodeURIComponent(ws)}&name=${encodeURIComponent(file.name || "file")}`, { method: "POST", raw: file });
  if (!res?.path) throw new ApiError("The cloud machine did not save the file", 502);
  if (/^image\//.test(file.type)) attachPreviews.set(res.path, URL.createObjectURL(file));
  return res.path;
}

// `onResize(grew)`: the text box got `grew` pixels taller (negative: shorter),
// called while the page is still laid out with the taller box (fitTextarea).
function createComposer({ placeholder, draftKey, onSubmit, hint, attachments = false, onResize }) {
  const el = h(`<div class="composer"><div class="att-tray" hidden></div><form autocomplete="off">
      ${attachments ? `<button type="button" class="attach" aria-label="Attach photos or files" aria-haspopup="menu" aria-expanded="false" title="Attach">${icon("clip")}</button><input type="file" class="file-in" multiple hidden>` : ""}
      <textarea rows="1" enterkeyhint="${coarse ? "enter" : "send"}" aria-label="${escapeHtml(placeholder)}" placeholder="${escapeHtml(placeholder)}"></textarea>
      <button type="submit" class="send" aria-label="Send" disabled>${icon("send")}</button>
    </form><p class="c-size-error" role="status"></p>${hint ? `<div class="c-hint">${escapeHtml(hint)}</div>` : ""}</div>`);
  const form = el.querySelector("form");
  form.classList.toggle("with-attach", attachments);
  const ta = el.querySelector("textarea");
  const btn = el.querySelector(".send");
  const tray = el.querySelector(".att-tray");
  const sizeStatus = el.querySelector(".c-size-error");
  sizeStatus.id = `message-size-${crypto.randomUUID()}`;
  ta.setAttribute("aria-describedby", sizeStatus.id);
  let files = []; // [{ file, name, url }]
  ta.value = store.drafts[draftKey] || "";
  // Sizes the box to its text, or to `text` shown in its place (prompt-suggest.js).
  let sizedFor = null;
  let sizedWidth = 0;
  const fit = (text = null) => {
    sizedFor = text;
    const value = ta.value;
    if (text !== null) ta.value = text;
    fitTextarea(ta, onResize);
    if (text !== null) ta.value = value;
    sizedWidth = ta.clientWidth;
  };
  // The text wraps again when the box's width changes: the window or pane
  // resizes, Stop shows beside it while the agent works, or the chat is shown
  // after being sized while hidden or not yet on the page.
  new ResizeObserver(() => {
    if (ta.clientWidth && ta.clientWidth !== sizedWidth) fit(sizedFor);
  }).observe(ta);
  const grow = () => {
    fit();
    const text = ta.value.trim();
    const sizeError = chatMessageSizeError(text);
    if (sizeStatus.textContent !== (sizeError || "")) {
      sizeStatus.textContent = sizeError || "";
      if (sizeError) ta.setAttribute("aria-invalid", "true");
      else ta.removeAttribute("aria-invalid");
    }
    btn.disabled = busy || Boolean(sizeError) || (!text && !files.length);
    el.toggleAttribute("data-send-ready", !btn.disabled);
  };
  const paintTray = () => {
    tray.hidden = !files.length;
    tray.replaceChildren(...files.map((f, i) => {
      const chip = h(`<span class="att tray${f.url ? " has-img" : ""}"><button type="button" class="att-x" aria-label="Remove">${icon("x")}</button></span>`);
      if (f.url) {
        const img = document.createElement("img");
        img.src = f.url; img.alt = f.name;
        chip.prepend(img);
      } else {
        const label = h(`<span class="att-label">${icon("file")}<span class="att-name"></span></span>`);
        label.querySelector(".att-name").textContent = f.name;
        chip.prepend(label);
      }
      chip.querySelector(".att-x").setAttribute("aria-label", `Remove ${f.name}`);
      chip.querySelector(".att-x").addEventListener("click", () => {
        files.splice(i, 1);
        paintTray(); grow();
      });
      return chip;
    }));
  };
  if (attachments) {
    const input = el.querySelector(".file-in");
    const attachBtn = el.querySelector(".attach");
    const addFiles = (list) => {
      for (const file of list) {
        if (file.size > ATTACH_MAX_BYTES) { toast(`${file.name} is over 25 MB`, { error: true }); continue; }
        const name = file.name || "file";
        files.push({ file, name, url: /^image\//.test(file.type) ? URL.createObjectURL(file) : null });
      }
      paintTray(); grow();
    };
    // Runs inside the tap that chose the source: the browser only opens a
    // file input from a user gesture.
    const pick = async (src) => {
      if (NATIVE?.picker) {
        const res = await pickNative(src.kind);
        for (const why of res.skipped || []) toast(why, { error: true });
        addFiles((res.files || []).map(base64File));
        return;
      }
      input.accept = src.accept;
      if (src.capture) input.setAttribute("capture", src.capture); else input.removeAttribute("capture");
      input.click();
    };
    let closeMenu = null;
    attachBtn.addEventListener("click", () => {
      if (closeMenu && attachBtn.getAttribute("aria-expanded") === "true") { closeMenu(); return; }
      // A desktop file dialog already covers photos and files alike.
      if (!coarse && !NATIVE) { pick(ATTACH_SOURCES.find((s) => s.kind === "files")); return; }
      closeMenu = openAttachMenu(attachBtn, pick);
    });
    input.addEventListener("change", () => {
      addFiles([...(input.files || [])]);
      input.value = "";
      ta.focus();
    });
    // A pasted screenshot or a file copied in Finder attaches like a picked one.
    el.addEventListener("paste", (e) => {
      const pasted = [...e.clipboardData.files];
      if (!pasted.length) return;
      // A table or styled text copied from another app often carries a
      // picture of itself as well: the text is what was meant.
      if (e.clipboardData.getData("text/plain") && pasted.every((f) => /^image\//.test(f.type))) return;
      e.preventDefault();
      addFiles(pasted);
    });
    // Dropped files (from the composer itself or window-wide drop on the screen).
    var acceptDrop = (dataTransfer) => {
      if (!dataTransfer) return;
      const dropped = [...(dataTransfer.items || [])].filter((i) => i.kind === "file")
        .map((i) => ({ file: i.getAsFile(), folder: !!i.webkitGetAsEntry?.()?.isDirectory }))
        .filter((d) => d.file || d.folder);
      if (!dropped.length && dataTransfer.files?.length) {
        addFiles([...dataTransfer.files]);
        ta.focus();
        return;
      }
      if (dropped.some((d) => d.folder)) toast("Folders can't be attached. Drop the files inside instead.", { error: true });
      addFiles(dropped.filter((d) => !d.folder && d.file).map((d) => d.file));
      ta.focus();
    };
  }
  const restore = (text = "", restoredFiles = []) => {
    ta.value = text || "";
    for (const f of restoredFiles || []) {
      const name = f.name || (f.path ? f.path.split("/").pop() : f.file?.name) || "file";
      const url = f.url || (f.path ? attachPreviews.get(f.path) || null : null) || (f.file && /^image\//.test(f.file.type) ? URL.createObjectURL(f.file) : null);
      files.push({ file: f.file || null, path: f.path || null, name, url });
    }
    paintTray();
    saveDraft();
    ta.dispatchEvent(new Event("input", { bubbles: true }));
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
  };
  const saveDraft = () => {
    if (ta.value) store.drafts[draftKey] = ta.value; else delete store.drafts[draftKey];
    ls.set("rudder.drafts", store.drafts);
  };
  let busy = false;
  const submit = async (interrupt = false) => {
    const draft = ta.value;
    const text = draft.trim();
    if ((!text && !files.length) || busy || chatMessageSizeError(text)) return;
    busy = true; grow();
    const picked = files.slice();
    const ok = await onSubmit(text, picked, interrupt);
    busy = false;
    if (ok !== false) {
      if (ta.value === draft && (el.isConnected || store.drafts[draftKey] === draft)) {
        ta.value = "";
        ta.dispatchEvent(new Event("input", { bubbles: true }));
      }
      files = files.filter((file) => !picked.includes(file));
      paintTray();
    }
    grow();
  };
  ta.addEventListener("input", () => { grow(); saveDraft(); });
  ta.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || e.isComposing) return;
    const interruptSend = e.shiftKey && (e.metaKey || e.ctrlKey)
      ? form.querySelector(".interrupt-send:not([hidden])") : null;
    if (interruptSend && !btn.disabled) {
      e.preventDefault();
      form.requestSubmit(interruptSend);
      return;
    }
    if (e.metaKey || e.ctrlKey || (!coarse && !e.shiftKey)) { e.preventDefault(); submit(); }
  });
  form.addEventListener("submit", (e) => { e.preventDefault(); submit(e.submitter?.classList.contains("interrupt-send")); });
  requestAnimationFrame(grow);
  return {
    el,
    textarea: ta,
    fit,
    restore,
    canAcceptDrop: () => Boolean(attachments && !el.hidden && el.isConnected),
    acceptDrop: (dt) => { if (attachments && typeof acceptDrop === "function") acceptDrop(dt); },
  };
}

function agentRow({ showProject = false } = {}) {
  return (item) => {
    const el = h(`<a class="row agent tap" data-link>
      <span class="a-dot"><span class="dot dot-grid" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i></span></span>
      <div class="a-body">
        <div class="a-top"><span class="a-title"></span><span class="pin-indicator" hidden aria-hidden="true">${icon("pin")}</span><span class="a-time"></span></div>
        <div class="a-meta"><span class="status-text"></span><span class="chip c-lock" hidden>${icon("lock")}<span>Private</span></span><span class="chip c-proj"></span><span class="chip c-model"></span><span class="chip mono c-phase"></span></div>
        <div class="a-msg"></div>
      </div></a>`);
    el._showProject = showProject;
    enableSwipeDelete(el);
    return el;
  };
}

// Swipe a row left to close its agent (the same delete as dd on the
// dashboard, which takes it off every screen). Past the threshold the red edge
// says Close; letting go there asks first, anywhere else snaps back.
const SWIPE_DELETE_PX = 90;
function enableSwipeDelete(el) {
  let x0 = 0, y0 = 0, dx = 0, tracking = false, swiping = false;
  el.addEventListener("touchstart", (e) => {
    if (e.touches.length !== 1 || !el._target || el._target.a.pending) return;
    x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; dx = 0; tracking = true; swiping = false;
  }, { passive: true });
  el.addEventListener("touchmove", (e) => {
    if (!tracking) return;
    const mx = e.touches[0].clientX - x0, my = e.touches[0].clientY - y0;
    if (!swiping) {
      if (Math.abs(mx) < 10 && Math.abs(my) < 10) return;
      if (Math.abs(my) > Math.abs(mx) || mx > 0) { tracking = false; return; }
      swiping = true; el.classList.add("swiping");
    }
    const wasArmed = dx <= -SWIPE_DELETE_PX;
    dx = Math.max(-150, Math.min(0, mx));
    if (!wasArmed && dx <= -SWIPE_DELETE_PX) triggerHaptic("snap");
    el.style.transform = `translateX(${dx}px)`;
    el.classList.toggle("swipe-armed", dx <= -SWIPE_DELETE_PX);
  }, { passive: true });
  const end = () => {
    tracking = false;
    if (!swiping) return;
    swiping = false;
    const armed = dx <= -SWIPE_DELETE_PX;
    el._justSwiped = true;
    setTimeout(() => { el._justSwiped = false; }, 400);
    el.classList.remove("swiping", "swipe-armed");
    el.style.transform = "";
    if (armed && el._target) deleteAgent(el._target.p.workspaceId, el._target.a);
  };
  el.addEventListener("touchend", end);
  el.addEventListener("touchcancel", end);
  // The touch that swiped must not also open the agent.
  el.addEventListener("click", (e) => {
    if (el._justSwiped || el._target?.a.pending) { e.preventDefault(); e.stopPropagation(); }
  }, true);
}

async function deleteAgent(ws, a, { after } = {}) {
  const live = a.status === "working" || a.status === "waiting";
  // "Close" everywhere (both menus, the swipe): the dashboard's dd, which
  // keeps a closed chat for a day (native close_agent_now).
  const ok = await confirmDialog({
    title: "Close this agent?",
    body: `"${a.title || "This agent"}" ${live ? "stops and is" : "is"} closed and leaves every screen. It's kept a day under Show closed, below the project's agents, where you can reopen it with its conversation and workspace.`,
    confirm: "Close",
    danger: true,
  });
  if (!ok) return false;
  // Off its screen and out of every list now; the dashboard's teardown is not waited on.
  after?.();
  return closeAgent({ ws, run: a.id, title: a.title, project: () => findProject(ws), repaint: updateScreen });
}

function updateAgentRow(el, { p, a }) {
  const st = agentStatus(a);
  el._target = { p, a };
  if (a.pending) el.removeAttribute("href"); else el.href = agentPath(p.workspaceId, a.id);
  el.className = `row agent tap ${st.cls}`;
  el.classList.toggle("unread", threadUnread(p.workspaceId, a.id));
  const rowDot = el.querySelector(".dot");
  rowDot.classList.toggle("live", !!st.live);
  rowDot.classList.toggle("waiting", a?.status === "working" && !!a.background);
  const titleEl = el.querySelector(".a-title");
  if (!isRenaming(titleEl)) setText(titleEl, a.title || a.task || "Untitled agent");
  setText(el.querySelector(".a-time"), rel(a.updatedAt));
  el.querySelector(".pin-indicator").hidden = !a.pinned;
  setText(el.querySelector(".status-text"), st.label);
  const proj = el.querySelector(".c-proj");
  proj.hidden = !el._showProject; setText(proj, p.name);
  const model = el.querySelector(".c-model");
  setText(model, backendLabel(a)); model.hidden = el._showProject || !backendLabel(a);
  const phase = el.querySelector(".c-phase");
  const parent = a.parentRunId && (p.agents || []).find((x) => x.id === a.parentRunId);
  const phaseText = a.parentRunId ? `Helper of ${parent?.title || a.parentRunId}`
    : a.nodeId || "";
  setText(phase, phaseText); phase.hidden = !phaseText || el._showProject;
  const lock = el.querySelector(".c-lock");
  lock.hidden = a.visibility !== "private" || !hasTeam(store.state);
  lock.title = "Only you can see this agent. Teammates see only its status.";
  const preview = rowPreview(a);
  const m = el.querySelector(".a-msg");
  const previewSig = `${markdownReady()}|${preview.plain}|${preview.text}`;
  if (m.dataset.sig !== previewSig) {
    if (preview.plain) setText(m, preview.text.replace(/\s+/g, " "));
    else renderMarkdownExcerpt(m, preview.text);
    m.hidden = !m.textContent.trim();
    m.dataset.sig = previewSig;
  }
  el.setAttribute("aria-label", `${a.title || "Agent"}, ${st.label}, ${p.name}${a.pinned ? ", pinned" : ""}${lock.hidden ? "" : ", private"}`);
}

function machineLabel(home) {
  if (home.status === "running" && !home.connected) return { label: "Connecting", cls: "s-needs", live: true };
  return ({
    running: { label: "Running", cls: "s-done" },
    queued: { label: "Starting", cls: "s-accent", live: true },
    stopped: { label: "Waking", cls: "s-accent", live: true },
    failed: { label: "Failed", cls: "s-failed" },
    deleting: { label: "Deleting", cls: "s-idle" },
  })[home.status] || { label: home.status, cls: "s-idle" };
}

function emptyState({ ic, title, body, action }) {
  const el = h(`<div class="empty"><div class="e-icon">${icon(ic)}</div><h3></h3><p></p></div>`);
  setText(el.querySelector("h3"), title);
  el.querySelector("p").innerHTML = body; // trusted static copy only
  if (action) el.appendChild(action);
  return el;
}

/* ------------------------------------------------------------------ */
/* Agent sign-in: Claude Code and Codex on the cloud machine           */
/* ------------------------------------------------------------------ */

// The CLI's own login runs on the cloud machine (cloud/worker/logins.mjs) and
// the phone opens its page. In the iOS app the page's redirect comes straight
// back to the app (AgentLogin.swift), so there is nothing to copy. Without it,
// Claude shows a code to paste here and Codex a code to type on its page.
// OpenCode signs its OpenAI provider in with ChatGPT's device code, always.
// Antigravity's Google page always shows a code to paste: its redirect is
// Google's own page, never this phone.
const AGENTS = [
  { id: "claude", label: "Claude Code", ic: "spark", account: "Claude" },
  { id: "codex", label: "Codex", ic: "code", account: "ChatGPT" },
  { id: "opencode", label: "OpenCode", ic: "terminal", account: "ChatGPT" },
  { id: "antigravity", label: "Antigravity", ic: "globe", account: "Google" },
];
const DEVICE_ONLY = new Set(["opencode"]);
const CODE_ONLY = new Set(["antigravity"]);
const agentName = (provider) => AGENTS.find((x) => x.id === provider)?.label || provider;
const PLAN_LABEL = { max: "Max", pro: "Pro", plus: "Plus", team: "Team", business: "Business", enterprise: "Enterprise", edu: "Edu", free: "Free", API: "API key" };
const planLabel = (plan) => (plan ? PLAN_LABEL[plan] || plan[0].toUpperCase() + plan.slice(1) : "");
const NATIVE_LOGIN = !!NATIVE?.login;
const LOGIN_BUSY = new Set(["starting", "waiting", "finishing"]);

const authorizeWaiters = new Map();
window.rudderAuthorized = (res) => {
  const done = authorizeWaiters.get(res?.id);
  if (!done) return;
  authorizeWaiters.delete(res.id);
  done(res);
};
// Opens a sign-in page in the iOS app's system sheet (it shares Safari's
// logins). With a callback it resolves with the redirect's query; without one
// it resolves when the sheet closes.
function authorizeNative(id, url, callback = null) {
  return new Promise((resolve) => {
    authorizeWaiters.set(id, resolve);
    postNative({ type: "authorize", id, url, ...(callback ? { port: callback.port, path: callback.path } : {}) });
  });
}
function openSignInPage(url) {
  if (NATIVE_LOGIN) void authorizeNative(`page-${Date.now().toString(36)}`, url);
  else openExternal(url);
}

// Claude Code and Codex can hold several accounts on the machine, each its own
// sign-in (src/accounts.ts); OpenCode and Antigravity one. The machine checks
// each: `home.credentials[provider]` is a list, "main" (the CLI's own) first.
const MULTI_ACCOUNT = new Set(["claude", "codex"]);
const SIGN_OUT_SUPPORTED = new Set(["claude", "codex", "antigravity"]);
const MAIN = "main";
/** A harness's accounts as last checked; before the first check, its main one, unchecked. */
const agentAccounts = (home, provider) => home?.credentials?.[provider] ?? [{ id: MAIN, default: true }];

// What a row says about one account's login on the machine.
function accountLoginState(home, provider, account) {
  const login = home?.logins?.[provider];
  if (login && LOGIN_BUSY.has(login.status) && login.account === account.id) {
    return { kind: "busy", pill: "Signing in", cls: "s-accent", sub: login.status === "finishing" ? "Finishing on the machine…" : "Waiting for you to approve" };
  }
  if (account.ok || account.signedIn) {
    const usage = accountUsageLabel(account);
    const bits = [account.account, planLabel(account.plan), usage].filter(Boolean);
    if (!usage && !account.ok && !account.usageLimit) {
      return { kind: "error", pill: "Signed in", cls: "s-done", sub: [...bits, account.detail].filter(Boolean).join(" · "), err: true };
    }
    if (usage) return { kind: "ok", pill: "Signed in", cls: "s-done", sub: bits.join(" · ") };
    const expiration = Date.parse(account.loginExpiresAt);
    const until = expiration - Date.now();
    const expiring = until > 0 && until <= 10 * 86_400_000;
    if (expiring) {
      const date = new Intl.DateTimeFormat("en", { month: "short", day: "numeric", timeZone: "UTC" }).format(expiration);
      bits.push(`Sign-in ends by ${date}`);
      return { kind: "ok", pill: "Signed in", cls: "s-done", sub: bits.join(" · "), expiring, endsBy: date };
    }
    return { kind: "ok", pill: "Signed in", cls: "s-done", sub: bits.join(" · ") || "Signed in" };
  }
  if (account.ok === false) {
    const detail = account.detail || "";
    const who = account.account ? `${account.account}: ` : "";
    if (/expired/i.test(detail)) return { kind: "out", sub: `${who}Login expired. Sign in again.`, err: true, expired: true };
    if (/not logged in|not signed in/i.test(detail)) return { kind: "out", sub: "Not signed in" };
    return { kind: "out", sub: detail, err: true };
  }
  if (!home?.connected) return { kind: "out", sub: "Not checked yet" };
  return { kind: "checking", sub: "Checking…" };
}

// One harness at a glance: signing in while any of its sign-ins runs, else
// how the account new agents start on stands.
function agentLoginState(home, provider) {
  const login = home?.logins?.[provider];
  const list = agentAccounts(home, provider);
  const busy = login && LOGIN_BUSY.has(login.status) && list.find((a) => a.id === login.account);
  return accountLoginState(home, provider, busy || list.find((a) => a.default) || list[0]);
}

// Agents can't run at all, or a login that worked has expired: worth putting
// above the projects. One agent never signed in is not a problem.
function agentLoginTrouble(home) {
  if (!home?.credentials || home.status !== "running") return false;
  const states = AGENTS.flatMap((x) => agentAccounts(home, x.id).map((a) => accountLoginState(home, x.id, a)));
  return !states.some((st) => st.kind === "ok" || st.kind === "busy") || states.some((st) => st.expired);
}

// "Max plan", "Pro plan"; an API key login is just that.
const planText = (plan) => (!plan ? "" : plan === "API" ? planLabel(plan) : `${planLabel(plan)} plan`);

// What an account's row says: who it is, its state (an s-* colour), the plan
// while signed in, and a note for a usage limit, an ending sign-in or an
// error. `action` is the button on the row: "in" signs it in, "out" signs it out.
function accountView(home, agent, account) {
  const st = accountLoginState(home, agent.id, account);
  const signedIn = !!(account.ok || account.signedIn);
  const view = {
    kind: st.kind, signedIn, name: account.account || `${agent.account} account`,
    state: "", cls: "s-idle", plan: "", note: "", noteCls: "", action: null, actionLabel: "",
  };
  if (st.kind === "busy") {
    // A sign-in left half done (the app closed mid-way) can be started over
    // from here; the machine drops the old one.
    Object.assign(view, { state: "Signing in", cls: "s-accent", note: st.sub, action: "in", actionLabel: "Sign in" });
  } else if (st.kind === "ok" || st.kind === "error") {
    const usage = accountUsageLabel(account);
    Object.assign(view, { state: "Signed in", cls: "s-done", plan: planText(account.plan) });
    if (st.kind === "error") {
      Object.assign(view, { cls: "s-failed", note: account.detail || "The last sign-in check failed.", noteCls: "err", action: "recheck", actionLabel: "Check again" });
    } else if (usage) {
      Object.assign(view, { cls: "s-needs", note: usage, noteCls: "warn" });
    } else if (st.endsBy) {
      Object.assign(view, { cls: "s-needs", note: `Sign-in ends by ${st.endsBy}`, noteCls: "warn" });
    }
    if (st.expiring) Object.assign(view, { action: "in", actionLabel: agent.id === "opencode" ? "Connect ChatGPT" : "Sign in again" });
    else if (st.kind !== "error" && SIGN_OUT_SUPPORTED.has(agent.id)) Object.assign(view, { action: "out", actionLabel: "Sign out" });
  } else if (st.kind === "out") {
    const signInLabel = agent.id === "opencode" ? "Connect ChatGPT" : "Sign in";
    const signInAgainLabel = agent.id === "opencode" ? "Connect ChatGPT" : "Sign in again";
    if (st.expired) Object.assign(view, { state: "Sign-in expired", cls: "s-failed", action: "in", actionLabel: signInAgainLabel });
    else if (!home?.connected) Object.assign(view, { state: "Not checked yet" });
    else Object.assign(view, { state: "Signed out", action: "in", actionLabel: signInLabel });
    if (st.err && !st.expired) Object.assign(view, { note: st.sub, noteCls: "err" });
  } else {
    view.state = "Checking";
  }
  return view;
}

/**
 * Each agent's accounts on the cloud machine, grouped under the agent: who
 * each one is, its state and plan, and Sign in or Sign out right on the row.
 * Claude Code and Codex can hold several; their group says which one new
 * agents start on and can add another. Less common actions sit in "...".
 */
function AccountsCard() {
  const el = h(`<div class="card accounts agent-accounts"></div>`);
  let shape = "";
  let groups = [];
  const current = (agent, id) => agentAccounts(store.state?.home, agent.id).find((a) => a.id === id);

  function accountRow(agent, account) {
    const row = h(`<div class="aa" role="listitem">
      <div class="aa-who"><span class="aa-name"></span><span class="pill s-accent aa-def" hidden>Default</span></div>
      <div class="aa-state"><span class="dot"></span><span class="aa-st"></span><span class="aa-plan"></span></div>
      <div class="aa-note" hidden></div>
      <div class="aa-acts">
        <button type="button" class="btn small aa-btn" hidden></button>
        <button type="button" class="icon-btn aa-more" aria-haspopup="menu" hidden>${icon("more")}</button>
      </div>
    </div>`);
    const btn = row.querySelector(".aa-btn");
    btn.addEventListener("click", () => {
      const now = current(agent, account.id);
      if (!now) return;
      if (btn.dataset.act === "out") void confirmSignOut(agent, now);
      else if (btn.dataset.act === "recheck") void recheckAgentCredentials(btn);
      else openAgentSignIn(agent.id, account.id);
    });
    const more = row.querySelector(".aa-more");
    more.addEventListener("click", () => openAccountMenu(agent, account.id, more));
    return { el: row, id: account.id };
  }

  function agentGroup(agent, list) {
    const group = h(`<div class="ag" role="group">
      <div class="ag-head"><span class="m-icon" aria-hidden="true">${icon(agent.ic)}</span>
        <div class="ag-names"><div class="ag-name"></div><div class="ag-sub" hidden>New agents start on the default account</div></div></div>
      <div class="ag-list" role="list"></div>
    </div>`);
    group.setAttribute("aria-label", agent.label);
    setText(group.querySelector(".ag-name"), agent.label);
    const rows = list.map((account) => accountRow(agent, account));
    group.querySelector(".ag-list").replaceChildren(...rows.map((row) => row.el));
    let add = null;
    if (MULTI_ACCOUNT.has(agent.id)) {
      add = h(`<button type="button" class="ag-add">${icon("plus")}<span>Add another account</span></button>`);
      add.setAttribute("aria-label", `Add another ${agent.label} account`);
      add.addEventListener("click", () => openAgentSignIn(agent.id, "new"));
      group.appendChild(add);
    }
    return { el: group, agent, rows, add };
  }

  function update(home) {
    // Rows are rebuilt only when accounts come or go, so focus stays put.
    const next = AGENTS.map((agent) => `${agent.id}:${agentAccounts(home, agent.id).map((a) => a.id).join(",")}`).join(" ");
    if (next !== shape) {
      shape = next;
      groups = AGENTS.map((agent) => agentGroup(agent, agentAccounts(home, agent.id)));
      el.replaceChildren(...groups.map((group) => group.el));
    }
    for (const { el: group, agent, rows, add } of groups) {
      const list = agentAccounts(home, agent.id);
      group.querySelector(".ag-sub").hidden = list.length < 2;
      // Another account makes sense once there is one; until then the row's Sign in.
      if (add) add.hidden = !list.some((a) => a.ok || a.signedIn);
      for (const { el: row, id } of rows) {
        const account = list.find((a) => a.id === id);
        const v = accountView(home, agent, account);
        row.classList.toggle("signed-out", !v.signedIn && v.kind !== "busy");
        const name = row.querySelector(".aa-name");
        if (name.textContent !== v.name) {
          // A long email wraps before its @, not mid-word.
          const at = v.name.indexOf("@");
          if (at > 0) name.replaceChildren(v.name.slice(0, at), document.createElement("wbr"), v.name.slice(at));
          else setText(name, v.name);
        }
        row.querySelector(".aa-def").hidden = !(list.length > 1 && account.default);
        const state = row.querySelector(".aa-state");
        state.className = `aa-state ${v.cls}`;
        state.querySelector(".dot").classList.toggle("live", v.kind === "busy");
        setText(state.querySelector(".aa-st"), v.state);
        setText(state.querySelector(".aa-plan"), v.plan ? `· ${v.plan}` : "");
        const note = row.querySelector(".aa-note");
        note.hidden = !v.note;
        note.className = `aa-note ${v.noteCls}`;
        setText(note, v.note);
        const btn = row.querySelector(".aa-btn");
        btn.hidden = !v.action;
        btn.dataset.act = v.action || "";
        btn.classList.toggle("accent", v.action === "in");
        setText(btn, v.actionLabel);
        btn.setAttribute("aria-label", `${v.actionLabel} ${v.name}`);
        const more = row.querySelector(".aa-more");
        more.hidden = v.kind === "busy" || v.kind === "checking" || accountMenuItems(agent, list, account, v).length === 0;
        more.setAttribute("aria-label", `More for ${v.name}`);
      }
    }
  }
  return { el, update };
}

async function recheckAgentCredentials(btn = null) {
  if (btn) {
    btn.disabled = true;
    setText(btn, "Checking...");
  }
  try {
    await api("/api/app/agents/recheck", { method: "POST", body: {} });
    await refreshState();
    toast("Agent accounts checked");
  } catch (err) {
    showError(err);
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function changeAgentAccount(agent, id, action, done) {
  try {
    await api("/api/app/agent-account", { method: "POST", body: { provider: agent.id, account: id, action } });
    toast(done);
    await refreshState();
    return true;
  } catch (err) {
    showError(err);
    return false;
  }
}

async function confirmSignOut(agent, account) {
  const who = account.account || `this ${agent.label} account`;
  const ok = await confirmDialog({
    title: `Sign ${who} out?`,
    body: `Agents on this account stop working until it is signed in again.`,
    confirm: "Sign out", danger: true,
  });
  return ok && changeAgentAccount(agent, account.id, "signOut", `${account.account || agent.label} is signed out`);
}

// An account row's "...": the actions the row's own button leaves out. Make
// it the default for new agents, sign it in again, switch Antigravity to
// another Google account (agy signs in only when signed out), sign out when
// the row's button is Sign in again, or remove an added one.
function accountMenuItems(agent, list, account, view) {
  const who = account.account || `this ${agent.label} account`;
  const items = [];
  if (MULTI_ACCOUNT.has(agent.id) && list.length > 1 && !account.default) {
    items.push({ label: "Make default", icon: "check", run: () => changeAgentAccount(agent, account.id, "default", `New ${agent.label} agents start on ${who}`) });
  }
  if (view.action !== "recheck") {
    items.push({ label: "Check again", icon: "refresh", run: () => void recheckAgentCredentials() });
  }
  if (view.signedIn && view.action !== "in" && agent.id !== "antigravity" && !accountUsageLabel(account)) {
    items.push({ label: agent.id === "opencode" ? "Connect ChatGPT" : "Sign in again", icon: "refresh", run: () => openAgentSignIn(agent.id, account.id) });
  }
  if (view.signedIn && agent.id === "antigravity") {
    items.push({ label: "Use another Google account", icon: "refresh", run: async () => {
      const ok = await confirmDialog({
        title: "Use another Google account?",
        body: `Antigravity signs ${who} out, then you sign in with the account you want. Antigravity agents stop working until you do.`,
        confirm: "Switch account",
      });
      if (ok && await changeAgentAccount(agent, account.id, "signOut", `${account.account || agent.label} is signed out`)) {
        openAgentSignIn(agent.id, account.id);
      }
    } });
  }
  if (view.signedIn && view.action !== "out" && SIGN_OUT_SUPPORTED.has(agent.id)) {
    if (items.length) items.push("divider");
    items.push({ label: "Sign out", icon: "power", danger: true, run: () => void confirmSignOut(agent, account) });
  }
  if (account.id !== MAIN) {
    if (items.length) items.push("divider");
    items.push({ label: "Remove", icon: "trash", danger: true, run: async () => {
      const ok = await confirmDialog({
        title: `Remove ${who}?`,
        body: `It is signed out and removed from your cloud machine. Chats on it switch to another account before they continue.`,
        confirm: "Remove", danger: true,
      });
      if (ok) void changeAgentAccount(agent, account.id, "remove", `${who} is removed`);
    } });
  }
  return items;
}

function openAccountMenu(agent, id, anchor) {
  const home = store.state?.home;
  const list = agentAccounts(home, agent.id);
  const account = list.find((a) => a.id === id);
  if (!account) return;
  const items = accountMenuItems(agent, list, account, accountView(home, agent, account));
  showAgentMenu({ anchor, label: `${account.account || agent.label} account`, items, returnFocus: anchor });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// One sign-in, start to finish, in a sheet. `account` is the one to sign in:
// "main", an added one's id, or "new" to add another (Claude Code, Codex).
function openAgentSignIn(provider, account) {
  const name = agentName(provider);
  const heading = account === "new" ? `Add a ${name} account` : `Sign in to ${name}`;
  const antigravity = provider === "antigravity";
  const dlg = h(`<dialog class="sheet login-sheet${antigravity ? " antigravity-login" : ""}" aria-label="${escapeHtml(heading)}"><div class="dialog">
    <div class="sheet-grab"></div>
    <div class="add-head"><h3${antigravity ? ' tabindex="-1" autofocus' : ""}></h3><button type="button" class="icon-btn" data-act="close" aria-label="Close">${icon("x")}</button></div>
    <div class="ls-body" aria-live="polite"></div>
  </div></dialog>`);
  setText(dlg.querySelector("h3"), heading);
  const body = dlg.querySelector(".ls-body");
  let session = null;
  let closed = false;
  let ended = false;

  const busy = (title, detail = "") => {
    body.replaceChildren(h(`<div class="ls-wait"><span class="spin" aria-hidden="true"></span><div><div class="ls-title"></div><div class="ls-note"></div></div></div>`));
    setText(body.querySelector(".ls-title"), title);
    setText(body.querySelector(".ls-note"), detail);
  };
  const failed = (message, { retry = true } = {}) => {
    body.replaceChildren(h(`<div class="ls-msg err"></div>`));
    setText(body.firstChild, message);
    const actions = h(`<div class="ls-actions"></div>`);
    if (retry) {
      const again = h(`<button type="button" class="btn block accent">Try again</button>`);
      again.addEventListener("click", () => void begin());
      actions.appendChild(again);
    }
    // In the iOS app the page normally hands its answer straight back; if
    // that did not work, the code routes still do.
    if (NATIVE_LOGIN && !DEVICE_ONLY.has(provider) && !CODE_ONLY.has(provider)) {
      const alt = h(`<button type="button" class="btn block ls-alt"></button>`);
      setText(alt, provider === "claude" ? "Use a code instead" : "Use a device code instead");
      alt.addEventListener("click", () => void begin(provider === "claude" ? "code" : "device"));
      actions.appendChild(alt);
    }
    body.appendChild(actions);
  };
  const succeeded = async () => {
    ended = true;
    const note = account === "new"
      ? `Pick it for a chat in the model picker, or make it the default for new agents in Settings.`
      : `Agents on your cloud machine can use this ${AGENTS.find((x) => x.id === provider)?.account || ""} account.`;
    body.replaceChildren(h(`<div class="ls-done"><div class="ls-check">${icon("check")}</div><div class="ls-title">Signed in</div>
      <div class="ls-note"></div></div>`));
    setText(body.querySelector(".ls-note"), note);
    toast(`${name} is signed in`);
    await refreshState();
    setTimeout(() => { if (!closed) dlg.close(); }, 1600);
  };
  const settle = (out) => {
    if (closed) return;
    if (out?.status === "done") void succeeded();
    else failed(out?.error || "The sign-in did not finish.");
  };

  // The machine may be asleep, or not exist yet for a new account: starting
  // the sign-in wakes or creates it, which can outlast one request.
  async function startSession(device) {
    const deadline = Date.now() + 5 * 60_000;
    for (;;) {
      const home = store.state?.home;
      busy(
        "Starting the sign-in on your cloud machine",
        !home ? "Creating your cloud machine first. The first start takes a minute or two."
          : !home.connected ? "Waking your cloud machine first. This can take a minute." : "",
      );
      try {
        return await api("/api/app/login/start", { method: "POST", body: { provider, account, device } });
      } catch (err) {
        if (closed || err.status === 401) throw err;
        // A machine still starting answers 503, or holds the request until
        // the phone gives up on it (status 0). Both mean: ask again.
        if ((err.status !== 503 && err.status !== 0) || Date.now() > deadline) throw err;
        await refreshState();
        await sleep(3000);
        if (closed) throw new Error("closed");
      }
    }
  }

  async function finish(payload) {
    busy("Finishing on your cloud machine", `${name} is checking the sign-in.`);
    try {
      settle(await api("/api/app/login/finish", { method: "POST", body: { provider, id: session.id, ...payload } }));
    } catch (err) {
      if (!closed && err.status !== 401) failed(err.message);
    }
  }

  async function begin(mode = "auto") {
    ended = false;
    const device = DEVICE_ONLY.has(provider) || (provider === "codex" && (mode === "device" || !NATIVE_LOGIN));
    // Claude's paste-a-code page belongs to the same run as its callback, so
    // a run still waiting is reused rather than started over.
    const reuse = mode === "code" && session && session.codeUrl && store.state?.home?.logins?.[provider]?.id === session.id
      && LOGIN_BUSY.has(store.state.home.logins[provider].status);
    if (!reuse) {
      try {
        session = await startSession(device);
      } catch (err) {
        if (!closed && err.status !== 401) failed(err.message);
        return;
      }
    }
    if (closed) return;
    if (session.status === "done") return succeeded();
    if (device) return showDevice();
    if (CODE_ONLY.has(provider)) return showCode();
    if (provider === "claude" && (mode === "code" || !NATIVE_LOGIN || !session.callback)) return showCode();
    busy(`Approve in the ${provider === "claude" ? "Claude" : "OpenAI"} window`, "It closes by itself once you're signed in.");
    const res = await authorizeNative(session.id, session.url, session.callback);
    if (closed) return;
    if (res?.callback) await finish({ callback: res.callback });
    else if (res?.cancelled) failed("The sign-in window closed before it finished.");
    else failed(res?.error || "The sign-in did not finish.");
  }

  function showCode() {
    const codeField = `<input class="input" name="code" placeholder="Paste the code" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" enterkeyhint="go">`;
    body.replaceChildren(h(antigravity ? `<div class="antigravity-steps">
      <div class="antigravity-browser">
        <p>Sign in with Google and copy the code shown in your browser.</p>
        <button type="button" class="btn ls-open"><span>Open sign-in page</span>${icon("external")}</button>
      </div>
      <form class="antigravity-code">
        <label><span>Sign-in code</span>${codeField}</label>
        <button type="submit" class="btn accent" disabled>Connect</button>
      </form>
    </div>` : `<div class="ls-steps">
      <div class="ls-step"><span class="ls-n">1</span><div>Open the sign-in page and tap <b>Authorize</b>.</div></div>
      <button type="button" class="btn block accent ls-open">${icon("external")}<span>Open the sign-in page</span></button>
      <div class="ls-step"><span class="ls-n">2</span><div>Copy the code it shows, then paste it here.</div></div>
      <form class="ls-code">
        <label><span class="sr-only">Sign-in code</span>${codeField}</label>
        <button type="submit" class="btn block primary">Connect</button>
      </form>
    </div>`));
    const form = body.querySelector("form");
    const input = form.elements.code;
    if (antigravity) {
      const submit = form.querySelector("button");
      input.addEventListener("input", () => { submit.disabled = !input.value.trim(); });
    }
    body.querySelector(".ls-open").addEventListener("click", () => {
      openSignInPage(session.codeUrl);
      if (!antigravity) setTimeout(() => input.focus(), 400);
    });
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const code = input.value.trim();
      if (!code) { input.focus(); return; }
      void finish({ code });
    });
  }

  function showDevice() {
    body.replaceChildren(h(`<div class="ls-steps">
      <div class="ls-step"><span class="ls-n">1</span><div>Open the sign-in page and sign in to ChatGPT.</div></div>
      <div class="ls-step"><span class="ls-n">2</span><div>Enter this code there. Tap it to copy.</div></div>
      <button type="button" class="ls-usercode" aria-label="Copy the code"></button>
      <button type="button" class="btn block accent ls-open">${icon("external")}<span>Copy code and open the page</span></button>
      <div class="ls-wait small"><span class="spin" aria-hidden="true"></span><div class="ls-note">Waiting for you to enter the code. It expires in 15 minutes.</div></div>
    </div>`));
    const codeBtn = body.querySelector(".ls-usercode");
    setText(codeBtn, session.userCode || "");
    codeBtn.addEventListener("click", async () => { if (await copyText(session.userCode)) toast("Code copied"); });
    body.querySelector(".ls-open").addEventListener("click", async () => {
      await copyText(session.userCode);
      openSignInPage(session.url);
    });
    // The machine finishes on its own; watch it.
    void (async () => {
      const id = session.id;
      while (!closed && session?.id === id) {
        await sleep(2000);
        if (closed || session?.id !== id) return;
        await refreshState();
        const login = store.state?.home?.logins?.[provider];
        if (!login || login.id !== id || LOGIN_BUSY.has(login.status)) continue;
        if (login.status === "done") return void succeeded();
        if (login.status !== "cancelled") return failed(login.error || "The sign-in did not finish.");
        return;
      }
    })();
  }

  dlg.addEventListener("click", (e) => {
    if (e.target === dlg || e.target.closest("[data-act=close]")) dlg.close();
  });
  dlg.addEventListener("close", () => {
    closed = true;
    dlg.remove();
    // Closing mid-way ends the run on the machine, so a later one starts clean.
    if (session && !ended) {
      void api("/api/app/login/cancel", { method: "POST", body: { provider, id: session.id } }).catch(() => {});
    }
    void refreshState();
  });
  document.body.appendChild(dlg);
  dlg.showModal();
  void begin();
}

/* ------------------------------------------------------------------ */
/* GitHub, computers, first-run setup                                  */
/* ------------------------------------------------------------------ */

// GitHub as the cloud machine will see it: the machine's own check when it
// has one, else whether the vault holds a token (it may be asleep).
function githubState(s) {
  const cred = s?.home?.status === "running" ? s.home.credentials?.github : null;
  if (cred?.ok) return { kind: "ok", sub: cred.account ? `Connected as ${cred.account}` : "Connected" };
  if (cred && cred.ok === false && s?.github?.connected) return { kind: "out", err: true, sub: `GitHub rejected the token (${cred.detail || "not signed in"}). Connect again.` };
  if (s?.github?.connected) return { kind: "ok", sub: "Connected" };
  return { kind: "out", sub: "So the machine can clone and push your repos" };
}

// GitHub's device flow, run by Rudder: the phone shows the code and opens
// github.com/login/device; the token goes to your cloud machine, not here.
function openGithubConnect() {
  const dlg = h(`<dialog class="sheet login-sheet" aria-label="Connect GitHub"><div class="dialog">
    <div class="sheet-grab"></div>
    <div class="add-head"><h3>Connect GitHub</h3><button type="button" class="icon-btn" data-act="close" aria-label="Close">${icon("x")}</button></div>
    <div class="ls-body" aria-live="polite"></div>
  </div></dialog>`);
  const body = dlg.querySelector(".ls-body");
  let closed = false;
  let done = false;
  let flow = null;

  const failed = (message) => {
    body.replaceChildren(h(`<div class="ls-msg err"></div>`));
    setText(body.firstChild, message);
    const again = h(`<div class="ls-actions"><button type="button" class="btn block accent">Try again</button></div>`);
    again.querySelector("button").addEventListener("click", () => void begin());
    body.appendChild(again);
  };

  async function begin() {
    body.replaceChildren(h(`<div class="ls-wait"><span class="spin" aria-hidden="true"></span><div><div class="ls-title">Asking GitHub for a code</div></div></div>`));
    try {
      flow = await api("/api/app/github/start", { method: "POST", body: {} });
    } catch (err) {
      if (!closed && err.status !== 401) failed(err.message);
      return;
    }
    if (closed) return;
    body.replaceChildren(h(`<div class="ls-steps">
      <div class="ls-step"><span class="ls-n">1</span><div>Open GitHub and sign in if it asks.</div></div>
      <div class="ls-step"><span class="ls-n">2</span><div>Enter this code there, then tap <b>Authorize</b>. Tap the code to copy it.</div></div>
      <button type="button" class="ls-usercode" aria-label="Copy the code"></button>
      <button type="button" class="btn block accent ls-open">${icon("external")}<span>Copy code and open GitHub</span></button>
      <div class="ls-wait small"><span class="spin" aria-hidden="true"></span><div class="ls-note">Waiting for GitHub. Agents on your cloud machine will use this login to clone and push.</div></div>
    </div>`));
    const codeBtn = body.querySelector(".ls-usercode");
    setText(codeBtn, flow.userCode);
    codeBtn.addEventListener("click", async () => { if (await copyText(flow.userCode)) toast("Code copied"); });
    body.querySelector(".ls-open").addEventListener("click", async () => {
      await copyText(flow.userCode);
      openSignInPage(flow.verificationUri);
    });
    const mine = flow;
    while (!closed && flow === mine) {
      await sleep(2500);
      if (closed || flow !== mine) return;
      let res;
      try {
        res = await api("/api/app/github/poll", { method: "POST", body: {} });
      } catch (err) {
        if (err.status === 401) return;
        continue; // a dropped poll is retried; GitHub keeps the code
      }
      if (closed || flow !== mine) return;
      if (res.status === "done") {
        done = true;
        body.replaceChildren(h(`<div class="ls-done"><div class="ls-check">${icon("check")}</div><div class="ls-title">GitHub is connected</div><div class="ls-note"></div></div>`));
        setText(body.querySelector(".ls-note"), `Your cloud machine now signs in to GitHub as ${res.account}.`);
        toast("GitHub is connected");
        await refreshState();
        setTimeout(() => { if (!closed) dlg.close(); }, 1600);
        return;
      }
      if (res.status === "failed") return failed(res.error || "GitHub did not finish the sign-in.");
    }
  }

  dlg.addEventListener("click", (e) => {
    if (e.target === dlg || e.target.closest("[data-act=close]")) dlg.close();
  });
  dlg.addEventListener("close", () => {
    closed = true;
    dlg.remove();
    if (flow && !done) void api("/api/app/github/cancel", { method: "POST", body: {} }).catch(() => {});
  });
  document.body.appendChild(dlg);
  dlg.showModal();
  void begin();
}

const COMPUTER_CODE_RE = /^[A-Z0-9]{3}-?[A-Z0-9]{3}$/i;
const formatComputerCode = (value) => {
  const raw = String(value || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 6);
  return raw.length > 3 ? `${raw.slice(0, 3)}-${raw.slice(3)}` : raw;
};

// `rudder login` on a computer shows a code (and a QR of /app/approve); this
// phone, already signed in, says yes or no to that computer.
function openComputerSignIn(prefill = "") {
  const dlg = h(`<dialog class="sheet login-sheet" aria-label="Sign in a computer"><div class="dialog">
    <div class="sheet-grab"></div>
    <div class="add-head"><h3>Sign in a computer</h3><button type="button" class="icon-btn" data-act="close" aria-label="Close">${icon("x")}</button></div>
    <div class="ls-body" aria-live="polite"></div>
  </div></dialog>`);
  const body = dlg.querySelector(".ls-body");
  let closed = false;

  function askCode(value = "", error = "") {
    body.replaceChildren(h(`<div class="ls-steps">
      <div class="ls-step"><span class="ls-n">1</span><div>On the computer, run <code>rudder login</code>.</div></div>
      <div class="ls-step"><span class="ls-n">2</span><div>Enter the code it shows.</div></div>
      <form class="ls-code"><input class="input computer-code" name="code" placeholder="K7P-4QX" maxlength="7" autocomplete="off"
        autocapitalize="characters" autocorrect="off" spellcheck="false" enterkeyhint="go" aria-label="Code from rudder login">
      <div class="ls-msg err" hidden></div>
      <button type="submit" class="btn block primary">Continue</button></form>
    </div>`));
    const input = body.querySelector("input");
    const errEl = body.querySelector(".ls-msg");
    input.value = formatComputerCode(value);
    if (error) { setText(errEl, error); errEl.hidden = false; }
    input.addEventListener("input", () => { input.value = formatComputerCode(input.value); });
    body.querySelector("form").addEventListener("submit", (e) => {
      e.preventDefault();
      if (!COMPUTER_CODE_RE.test(input.value)) { setText(errEl, "The code is 6 letters and numbers, like K7P-4QX."); errEl.hidden = false; input.focus(); return; }
      void lookup(input.value);
    });
    setTimeout(() => { if (!closed && !input.value) input.focus(); }, 300);
  }

  async function lookup(code) {
    body.replaceChildren(h(`<div class="ls-wait"><span class="spin" aria-hidden="true"></span><div><div class="ls-title">Checking the code</div></div></div>`));
    let found;
    try {
      found = await api("/api/app/computer/lookup", { method: "POST", body: { code } });
    } catch (err) {
      if (!closed && err.status !== 401) askCode(code, err.message);
      return;
    }
    if (closed) return;
    const name = found.deviceName || "this computer";
    body.replaceChildren(h(`<div class="ls-steps">
      <div class="ls-title computer-ask"></div>
      <div class="ls-note computer-note"></div>
      <div class="ls-actions">
        <button type="button" class="btn block accent" data-v="1">Approve</button>
        <button type="button" class="btn block danger" data-v="0">Deny</button>
      </div>
    </div>`));
    setText(body.querySelector(".computer-ask"), `Sign in ${name}?`);
    setText(body.querySelector(".computer-note"),
      `Code ${found.code}. It gets your Rudder account${store.state?.email ? ` (${store.state.email})` : ""}: your cloud machine, projects and agents. Only approve a computer you are using right now.`);
    body.querySelectorAll("[data-v]").forEach((b) => b.addEventListener("click", () => void answer(found.code, name, b.dataset.v === "1")));
  }

  async function answer(code, name, approve) {
    body.querySelectorAll("button").forEach((b) => { b.disabled = true; });
    try {
      await api("/api/app/computer/approve", { method: "POST", body: { code, approve } });
    } catch (err) {
      if (!closed && err.status !== 401) askCode("", err.message);
      return;
    }
    if (closed) return;
    if (!approve) {
      body.replaceChildren(h(`<div class="ls-done"><div class="ls-title">Denied</div><div class="ls-note">That computer was not signed in, and the code no longer works.</div></div>`));
      setTimeout(() => { if (!closed) dlg.close(); }, 1600);
      return;
    }
    body.replaceChildren(h(`<div class="ls-done"><div class="ls-check">${icon("check")}</div><div class="ls-title"></div>
      <div class="ls-note">Go back to its terminal. <code>rudder cloud</code> in a repo there opens it on your cloud machine.</div></div>`));
    setText(body.querySelector(".ls-title"), `${name} is signed in`);
    toast(`${name} is signed in`);
  }

  dlg.addEventListener("click", (e) => {
    if (e.target === dlg || e.target.closest("[data-act=close]")) dlg.close();
  });
  dlg.addEventListener("close", () => { closed = true; dlg.remove(); });
  document.body.appendChild(dlg);
  dlg.showModal();
  if (prefill && COMPUTER_CODE_RE.test(prefill)) void lookup(prefill);
  else askCode(prefill);
}

// The QR `rudder login` prints lands on /app/approve?code=...; a signed-out
// phone signs in first, so the code waits here (it lives 5 minutes anyway).
const APPROVE_KEY = "rudder.approveCode";
function takePendingApprove() {
  const pending = ls.get(APPROVE_KEY);
  ls.set(APPROVE_KEY, null);
  return pending && Date.now() - pending.at < 5 * 60_000 ? pending.code : null;
}

const INSTALL_LINE = "npm i -g @exla/rudder && rudder login";
function ComputerCard() {
  const el = h(`<div class="card computer">
    <div class="c-head"><div class="m-icon">${icon("terminal")}</div><div><div class="c-title">Use Rudder on your computer</div>
      <div class="c-sub">Same projects and agents, from a terminal. Install it, then sign in:</div></div></div>
    <button type="button" class="c-cmd" aria-label="Copy the install command"><code></code>${icon("copy")}</button>
    <div class="c-foot"><span><code>rudder login</code> shows a code. Approve it here.</span>
      <button type="button" class="btn small accent c-enter">Enter code</button></div>
  </div>`);
  setText(el.querySelector(".c-cmd code"), INSTALL_LINE);
  el.querySelector(".c-cmd").addEventListener("click", async () => {
    if (await copyText(INSTALL_LINE)) { toast("Copied"); track("install_cli_copied", { from: "home" }); }
  });
  el.querySelector(".c-enter").addEventListener("click", () => openComputerSignIn());
  return { el };
}

// First-run quickstart: sign in to ANY ONE coding agent you use and add a
// project. Everything else (additional harnesses, extra accounts, Tailscale)
// is optional and tucked out of the way so new users never feel forced to
// configure five things before running their first task.
const SETUP_DONE_KEY = "rudder.setupDone";
function friendlyMachineFailure(reason) {
  const raw = String(reason || "").trim();
  if (!raw) return "Your cloud machine hit a snag starting. Click Retry to finish booting.";
  if (/failed_precondition|claimed by machine|bound to machine|fly api|50[0234]|econn|etimedout|socket hang up/i.test(raw)) {
    return "Your cloud machine hit a temporary startup snag. Click Retry to finish booting.";
  }
  return raw;
}

const PRIMARY_SETUP_AGENTS = new Set(["claude", "codex"]);

// OpenCode always reports ok=true ("Free models only") even before the user
// signs in to any account; only count an explicit sign-in for setup/onboarding.
function agentConnected(home, id, state = agentLoginState(home, id)) {
  if (state.kind !== "ok") return false;
  if (id === "opencode") return home?.credentials?.opencode?.signedIn === true;
  return true;
}

function SetupCard({ onDismiss } = {}) {
  const el = h(`<div class="section setup-sec">
    <div class="section-head">
      <div class="setup-head-copy">
        <h2>Get started</h2>
        <span class="pill setup-prog"></span>
      </div>
      <button type="button" class="icon-btn setup-x" aria-label="Dismiss setup">${icon("x")}</button>
    </div>
    <p class="setup-lead"></p>
    <div class="setup-machine-note" hidden></div>
    <div class="card accounts setup" role="list" aria-label="Setup steps">
      <div class="setup-step-label setup-step-1">Step 1 · Connect a coding agent</div>
      <div class="setup-primary"></div>
      <div class="setup-step-label setup-step-2">Step 2 · Add your first project</div>
      <div class="acct setup-proj" role="listitem">
        <div class="m-icon">${icon("folder")}</div>
        <div class="a-body">
          <div class="a-title"><span>Add a project</span></div>
          <div class="a-sub">Clone a GitHub repository or start a fresh folder</div>
        </div>
        <span class="setup-check" hidden>${icon("check")}</span>
        <button type="button" class="btn small a-btn">Add project</button>
      </div>
      <div class="setup-optional-wrap">
        <button type="button" class="setup-opt-toggle" aria-expanded="false">
          <span class="setup-opt-label">More agents &amp; options</span>
          ${icon("chevron")}
        </button>
        <div class="setup-optional" hidden></div>
      </div>
    </div>
  </div>`);
  const progEl = el.querySelector(".setup-prog");
  const leadEl = el.querySelector(".setup-lead");
  const machineNoteEl = el.querySelector(".setup-machine-note");
  const step1Label = el.querySelector(".setup-step-1");
  const step2Label = el.querySelector(".setup-step-2");
  const primaryList = el.querySelector(".setup-primary");
  const optionalList = el.querySelector(".setup-optional");
  const optToggle = el.querySelector(".setup-opt-toggle");
  const optLabel = el.querySelector(".setup-opt-label");
  const projRow = el.querySelector(".setup-proj");
  const projBtn = projRow.querySelector(".a-btn");
  const projCheck = projRow.querySelector(".setup-check");
  let optionalOpen = false;

  el.querySelector(".setup-x").addEventListener("click", () => { ls.set(SETUP_DONE_KEY, true); el.hidden = true; onDismiss?.(); });
  projBtn.addEventListener("click", () => openAddProject());
  optToggle.addEventListener("click", () => {
    optionalOpen = !optionalOpen;
    optToggle.setAttribute("aria-expanded", String(optionalOpen));
    optToggle.classList.toggle("open", optionalOpen);
    optionalList.hidden = !optionalOpen;
  });

  const SUB = {
    claude: "Run on your Claude subscription",
    codex: "Run on your ChatGPT subscription",
    opencode: "Run with OpenCode providers or free models",
    antigravity: "Run on your Google account",
  };
  const rows = new Map();
  for (const agent of AGENTS) {
    const row = h(`<div class="acct" role="listitem">
      <div class="m-icon">${icon(agent.ic)}</div>
      <div class="a-body"><div class="a-title"><span></span></div><div class="a-sub"></div></div>
      <span class="setup-check" hidden>${icon("check")}</span>
      <button type="button" class="btn small accent a-btn">Sign in</button>
    </div>`);
    setText(row.querySelector(".a-title span"), agent.label);
    row.querySelector(".a-btn").addEventListener("click", () => openAgentSignIn(agent.id, MAIN));
    primaryList.appendChild(row);
    rows.set(agent.id, row);
  }
  const tailscale = TailscaleRow({ setup: true });
  optionalList.appendChild(tailscale.el);

  function update(s) {
    if (ls.get(SETUP_DONE_KEY)) { el.hidden = true; return { active: false, anySignedIn: true }; }
    const home = s?.home;
    const hasProject = (s?.projects || []).length > 0;
    const st = Object.fromEntries(AGENTS.map((x) => [x.id, agentLoginState(home, x.id)]));
    const anySignedIn = AGENTS.some((x) => agentConnected(home, x.id, st[x.id]));
    if (anySignedIn && hasProject) {
      ls.set(SETUP_DONE_KEY, true);
      el.hidden = true;
      return { active: false, anySignedIn: true };
    }
    tailscale.update(home);
    // A machine that is up but has not reported its logins yet: wait for it.
    el.hidden = !!home?.connected && !home.credentials;

    const doneCount = (anySignedIn ? 1 : 0) + (hasProject ? 1 : 0);
    setText(progEl, anySignedIn ? "Step 2 of 2" : "Step 1 of 2");
    progEl.className = `pill setup-prog ${doneCount > 0 ? "s-done" : "s-idle"}`;
    leadEl.innerHTML = anySignedIn
      ? "Your agent is connected. Add a project to start your first task."
      : "Sign in to <b>one</b> coding agent to get started. Everything else waits until you need it.";

    if (home && home.status === "queued") {
      machineNoteEl.hidden = false;
      setText(machineNoteEl, "Starting your cloud machine in the background…");
    } else if (home && home.status === "running" && !home.connected) {
      machineNoteEl.hidden = false;
      setText(machineNoteEl, "Connecting to your cloud machine…");
    } else {
      machineNoteEl.hidden = true;
    }

    step1Label.classList.toggle("done", anySignedIn);
    setText(step1Label, anySignedIn ? "Step 1 · Coding agent connected" : "Step 1 · Connect a coding agent");
    step2Label.classList.toggle("upcoming", !anySignedIn && !hasProject);
    setText(step2Label, hasProject ? "Step 2 · Project added" : "Step 2 · Add your first project");

    for (const agent of AGENTS) {
      const id = agent.id;
      const row = rows.get(id);
      const x = st[id];
      const connected = agentConnected(home, id, x);
      const sub = row.querySelector(".a-sub");
      setText(sub, connected || x.kind === "busy" || x.err ? x.sub : SUB[id] || "");
      sub.classList.toggle("err", !!x.err);
      row.classList.toggle("done", connected);
      row.querySelector(".setup-check").hidden = !connected;
      const btn = row.querySelector(".a-btn");
      btn.hidden = connected || x.kind === "checking" || x.kind === "error";
      btn.classList.toggle("accent", !anySignedIn && PRIMARY_SETUP_AGENTS.has(id));
      // Progressive disclosure:
      // - Before any agent is signed in: lead with Claude Code & Codex; tuck
      //   OpenCode and Antigravity under "More coding agents" so the choice is calm.
      // - Once an agent is signed in: keep only signed-in / in-progress agents
      //   in Step 1 and move the rest into Optional.
      const keepPrimary = anySignedIn
        ? (connected || x.kind === "busy")
        : (PRIMARY_SETUP_AGENTS.has(id) || x.kind === "busy" || connected);
      const targetParent = keepPrimary ? primaryList : optionalList;
      if (row.parentElement !== targetParent) {
        if (targetParent === optionalList) optionalList.insertBefore(row, tailscale.el);
        else primaryList.appendChild(row);
      }
    }

    setText(optLabel, anySignedIn
      ? "Optional: more agents & private preview links"
      : "More coding agents (OpenCode, Antigravity) & options");

    projRow.classList.toggle("done", hasProject);
    projRow.classList.toggle("upcoming", !anySignedIn && !hasProject);
    projCheck.hidden = !hasProject;
    projBtn.hidden = hasProject;
    projBtn.classList.toggle("accent", anySignedIn && !hasProject);
    setText(projRow.querySelector(".a-sub"), hasProject
      ? `${s.projects.length} ${s.projects.length === 1 ? "project" : "projects"} added`
      : anySignedIn
        ? "Clone a GitHub repository or start a fresh folder"
        : "Available as soon as you connect an agent above");
    return { active: !el.hidden, anySignedIn };
  }
  return { el, update };
}

/* ------------------------------------------------------------------ */
/* Sign in                                                             */
/* ------------------------------------------------------------------ */

function SignInScreen() {
  const el = h(`<section class="screen"><div class="signin">
    <img class="logo" src="/app/icon.svg" alt="">
    <h1>Rudder</h1>
    <p>Your coding agents run on a cloud machine, around the clock, laptop open or not. Sign in to steer them from anywhere.</p>
    <div class="actions"></div></div></section>`);
  const actions = el.querySelector(".actions");
  // Arrived from the QR `rudder login` printed: say why signing in comes first.
  const waiting = ls.get(APPROVE_KEY);
  if (waiting?.code && Date.now() - waiting.at < 5 * 60_000) {
    const note = h(`<p class="approve-note"></p>`);
    setText(note, `Sign in to approve your computer (code ${waiting.code}).`);
    el.querySelector(".signin p").after(note);
  }
  // A paired device needs no OAuth: `rudder cloud app` on the laptop prints a
  // one-time code that signs this browser in to the same account.
  const pair = h(`<form class="pair" autocomplete="off">
      <label for="pair-code">Code from <code>rudder cloud app</code></label>
      <div class="pair-row"><input id="pair-code" inputmode="text" autocapitalize="characters" spellcheck="false"
        maxlength="9" placeholder="ABCD-EFGH" aria-label="Pairing code"><button class="btn primary" type="submit">Pair</button></div>
      <p class="pair-error" role="alert" hidden></p></form>`);
  pair.addEventListener("submit", (event) => {
    event.preventDefault();
    noteSignInClicked("pair");
    redeemPairCode(pair.querySelector("input").value, pair.querySelector(".pair-error"));
  });
  noteSignInViewed();
  if (NATIVE) {
    const b = h(`<button type="button" class="btn primary block">Sign in</button>`);
    b.addEventListener("click", () => { noteSignInClicked("native"); postNative({ type: "signIn" }); });
    actions.appendChild(b);
  } else {
    const g = h(`<button type="button" class="btn primary block">${icon("google")}<span>Continue with Google</span></button>`);
    // An invite or Slack link comes back after sign-in (?next=, plus the
    // localStorage copy for servers that ignore it).
    const next = parseRoute(location.pathname).needsAccount ? location.pathname : "";
    const loginUrl = (q) => { const u = new URLSearchParams(q); if (next) u.set("next", next); const s = u.toString(); return `/app/login${s ? `?${s}` : ""}`; };
    g.addEventListener("click", () => { noteSignInClicked("google"); location.href = loginUrl({}); });
    const gh = h(`<div class="alt"><button type="button">Use GitHub instead</button></div>`);
    gh.querySelector("button").addEventListener("click", () => { noteSignInClicked("github"); location.href = loginUrl({ provider: "github" }); });
    // Signing in needs only Google or GitHub; a code from `rudder cloud app`
    // is the optional shortcut, so it waits behind a link.
    const have = h(`<div class="alt"><button type="button">Have a code from <code>rudder cloud app</code>?</button></div>`);
    have.querySelector("button").addEventListener("click", () => {
      have.replaceWith(pair);
      pair.querySelector("input").focus();
    });
    actions.append(g, gh, have);
  }
  return { el, isSignIn: true };
}

async function redeemPairCode(code, errorEl) {
  if (errorEl) errorEl.hidden = true;
  try {
    const res = await fetch("/api/app/pair/finish", {
      method: "POST", credentials: "same-origin", cache: "no-store",
      headers: { "Content-Type": "application/json", "X-Rudder-Platform": PLATFORM || "browser" }, body: JSON.stringify({ code }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.token) throw new Error(data.error || "That code didn't work.");
    ls.set("rudder.token", data.token);
    store.signedOut = false;
    history.replaceState({ depth: 0 }, "", "/app");
    await refreshState();
    mountScreen();
    approvePendingComputer();
  } catch (error) {
    if (errorEl) { errorEl.textContent = error.message; errorEl.hidden = false; }
    else toast(error.message);
  }
}

/* ------------------------------------------------------------------ */
/* Home: projects                                                      */
/* ------------------------------------------------------------------ */

function HomeScreen() {
  const el = h(`<section class="screen">
    <header class="topbar home-topbar">
      <div class="brand"><img src="/app/icon.svg" alt=""><span class="brand-name">Rudder</span></div>
      <span class="tb-actions" style="display:flex;align-items:center"></span>
    </header>
    <div class="scroller">
      <div class="ptr">${icon("down")}</div>
      <div class="section projects-sec">
        <div class="section-head"><h2>Projects</h2><span class="count"></span></div>
        <div class="projects-body"><div class="list projects"></div></div>
        <div class="add-slot" style="margin-top:10px"></div>
      </div>
      <div class="section needs-sec" hidden>
        <div class="section-head"><h2>Needs you</h2><span class="count"></span></div>
        <div class="list grouped card needs"></div>
      </div>
      <div class="section machine-slot"></div>
      <div class="section computer-slot"></div>
      <div class="section digest-slot"></div>
    </div></section>`);
  const bar = el.querySelector(".topbar");
  const scroller = el.querySelector(".scroller");
  const acts = el.querySelector(".tb-actions");
  // Talk to Rudder: the iOS shell (RUDDER_NATIVE.voice) runs the voice
  // assistant natively, so the button only exists there.
  if (NATIVE?.voice) {
    const micBtn = h(`<button type="button" class="icon-btn" aria-label="Talk to Rudder"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0"/><path d="M12 18v3"/></svg></button>`);
    micBtn.addEventListener("click", () => postNative({ type: "voice" }));
    acts.appendChild(micBtn);
  }
  acts.appendChild(feedbackButton());
  acts.appendChild(refreshButton(refreshState));
  // Team: what your teammates' agents are doing (team.js), once you have one.
  const teamBtn = h(`<a class="icon-btn" href="/app/team" data-link aria-label="Team" title="Team" hidden>${icon("users")}</a>`);
  acts.appendChild(teamBtn);
  acts.appendChild(h(`<a class="icon-btn" href="/app/files" data-link aria-label="Files" title="Files">${icon("folder")}</a>`));
  const avatarBtn = h(`<button type="button" class="icon-btn" aria-label="Settings"><span class="avatar"></span></button>`);
  avatarBtn.addEventListener("click", openSettings);
  acts.appendChild(avatarBtn);
  // One chat with every agent (all-agents.js), top left next to the name.
  const allBtn = allAgentsButton({ variant: "tb" });
  const homeTriage = triagePill({ store, navigate, variant: "tb" });
  bar.querySelector(".brand").after(allBtn.el, homeTriage);
  topbarScrollShadow(scroller, bar);
  pullToRefresh(scroller, refreshState);

  const machineSlot = el.querySelector(".machine-slot");
  const needsSec = el.querySelector(".needs-sec");
  const needsListEl = el.querySelector(".needs");
  const projectsSec = el.querySelector(".projects-sec");
  const mobileModeSwitch = isDesktop() ? null : ModeSwitcher({ variant: "mobile", onChange: handleSlackModeSwitch });
  if (mobileModeSwitch) scroller.insertBefore(mobileModeSwitch.el, projectsSec);
  const mobileMonitors = isDesktop() ? null : monitorsButton({ variant: "home" });
  if (mobileMonitors) scroller.insertBefore(mobileMonitors.el, projectsSec);
  const projectsEl = el.querySelector(".projects");
  rowMenu(projectsEl, ".card.project", (card, at) => projectMenu(card.dataset.key, at, card));
  const projectsBody = el.querySelector(".projects-body");
  const addSlot = el.querySelector(".add-slot");
  // First run: the three steps lead, above the projects.
  const setup = SetupCard({ onDismiss: () => update() });
  setup.el.hidden = true;
  scroller.insertBefore(setup.el, projectsSec);
  const computerSlot = el.querySelector(".computer-slot");
  computerSlot.appendChild(ComputerCard().el);
  const digestCard = DigestCard();
  el.querySelector(".digest-slot").appendChild(digestCard.el);

  // Machine card (built once)
  const machine = h(`<div class="card machine">
      <div class="m-icon">${icon("server")}</div>
      <div class="m-body"><div class="m-title"><span>Cloud machine</span><span class="pill"><span class="dot"></span><span class="pl"></span></span></div>
      <div class="m-sub"></div></div>
      <button type="button" class="btn small machine-inspect">Cache & Build</button>
      <button type="button" class="btn small machine-report" hidden>Report this</button>
      <button type="button" class="btn small accent wake" hidden>${icon("power")}<span>Wake</span></button>
    </div>`);
  machine.querySelector(".machine-inspect").addEventListener("click", openMachine);
  const machineReportBtn = machine.querySelector(".machine-report");
  machineReportBtn.addEventListener("click", () => {
    openFeedbackModal({ errorText: store.state?.home?.failureReason || "Cloud machine failed to start" });
  });
  const wakeBtn = machine.querySelector(".wake");
  // Who Claude Code and Codex sign in as on the machine, and Sign in buttons.
  const accounts = AccountsCard();
  // Their plan usage (agent-stats.js) under them. The desktop sidebar has its own.
  const usage = isDesktop() ? null : PlanUsage();
  const usageCard = usage ? h(`<div class="card pu-card"></div>`) : null;
  usageCard?.appendChild(usage.el);
  wakeBtn.addEventListener("click", async () => {
    wakeBtn.disabled = true;
    try {
      const res = await api("/api/app/wake", { method: "POST", body: {} });
      if (res?.home && store.state) store.state.home = res.home;
      toast("Waking your cloud machine. This can take up to a minute.");
      update();
    } catch (err) { if (err.status !== 401) toast(err.message, { error: true }); }
    finally { wakeBtn.disabled = false; }
  });

  // Add project: a sheet listing the GitHub repos the home machine can open,
  // plus "New repository".
  const ghost = h(`<button type="button" class="ghost-add">${icon("plus")}<span>Add project</span></button>`);
  ghost.addEventListener("click", () => openAddProject());
  function renderAdd() {
    if (addSlot.firstElementChild !== ghost) addSlot.replaceChildren(ghost);
  }

  let emptyEl = null;
  function update() {
    const s = store.state;
    setText(avatarBtn.querySelector(".avatar"), (s?.email || "?").slice(0, 1));
    allBtn.paint(s, false);
    teamBtn.hidden = !(s ? hasTeam(s) : store.lastSeen?.team);
    if (!s) {
      if (!machineSlot.firstElementChild) {
        machineSlot.innerHTML = `<div class="sk sk-card" style="height:66px;margin-top:6px"></div>`;
        if (!store.lastSeen) projectsEl.innerHTML = `<div class="sk sk-card"></div><div class="sk sk-card"></div><div class="sk sk-card" style="opacity:.6"></div>`;
      }
      if (store.lastSeen) {
        const label = lastSeenLabel(store.lastSeen);
        setText(projectsSec.querySelector(".count"), label);
        projectsEl.classList.add("last-seen");
        reconcile(projectsEl, sortProjects(store.lastSeen.projects), (p) => p.workspaceId, createProjectCard, (card, p) => {
          updateProjectCard(card, p);
          card.setAttribute("aria-label", `${p.name || p.repo || "Project"}, ${label.toLowerCase()}`);
        });
      } else if (store.stateError && !projectsEl.dataset.err) {
        projectsEl.dataset.err = "1";
        projectsEl.replaceChildren(emptyState({ ic: "alert", title: "Can't reach Rudder", body: escapeHtml(store.stateError) }));
      }
      return;
    }
    delete projectsEl.dataset.err;
    projectsEl.classList.remove("last-seen");
    projectsEl.querySelectorAll(".sk, .empty").forEach((n) => n.remove());
    const setupState = setup.update(s);
    const hasAnyAgent = AGENTS.some((x) => agentConnected(s.home, x.id));
    const projects = sortProjects(s.projects || []);
    const inOnboarding = setupState.active && projects.length === 0;
    // Progressive disclosure: hide All agents until at least one coding agent
    // is connected (prevents starting a coordinator with no backend), and keep
    // secondary chrome out of the way while the user completes first-run setup.
    allBtn.el.hidden = !hasAnyAgent && projects.length === 0;
    if (mobileModeSwitch) mobileModeSwitch.el.hidden = inOnboarding;
    if (mobileMonitors) mobileMonitors.el.hidden = inOnboarding;
    projectsSec.hidden = inOnboarding;
    computerSlot.hidden = inOnboarding;
    el.querySelector(".digest-slot").hidden = inOnboarding;
    digestCard.update(s);

    // Machine
    const home = s.home;
    if (home) {
      if (machineSlot.firstElementChild !== machine) machineSlot.replaceChildren(machine, accounts.el, ...(usageCard ? [usageCard] : []));
      accounts.update(home);
      // Avoid duplicating Claude/Codex account rows while Get started is open
      // above or before the cloud machine has connected to check logins.
      accounts.el.hidden = !setup.el.hidden || (!home.connected && !agentLoginTrouble(home));
      if (usageCard) usageCard.hidden = accounts.el.hidden;
      usage?.update(s);
      const ml = machineLabel(home);
      const pill = machine.querySelector(".pill");
      pill.className = `pill ${ml.cls}`;
      pill.querySelector(".dot").classList.toggle("live", !!ml.live);
      setText(pill.querySelector(".pl"), ml.label);
      const sub = machine.querySelector(".m-sub");
      let subText;
      if (home.status === "failed") {
        subText = friendlyMachineFailure(home.failureReason);
        autoReportUiError({ errorKind: "machine_failed", errorText: home.failureReason || "Cloud machine failed to start" });
      }
      else if (home.status === "stopped") subText = "Was asleep to save cost. Waking it now; agents reopen in about a minute.";
      else if (home.status === "queued") subText = "Booting. This can take up to a minute.";
      else if (home.status === "deleting") subText = "Being removed.";
      else {
        const bits = [];
        // Only a tailnet the machine actually joined is worth a word, and the
        // full *.ts.net name is too long for a phone (Settings shows it).
        if (home.tailnet?.online && home.tailnet?.dnsName) bits.push(`on Tailscale as ${home.tailnet.dnsName.split(".")[0]}`);
        bits.push(`${home.activeAgents || 0} active ${home.activeAgents === 1 ? "agent" : "agents"}`);
        // It is not the user's computer: say where it runs and why that matters.
        subText = `Runs in the cloud, so agents keep going with your laptop closed · ${bits.join(" · ")}`;
      }
      // A GitHub login the cloud machine can't use stops agents from cloning or
      // pushing: say so before anyone starts a task. Claude Code and Codex have
      // their own rows below, with a Sign in button.
      const github = home.status === "running" ? home.credentials?.github : null;
      // Never connected at all is a setup step (the Get set up card), not a fault.
      const githubBroken = !!github && github.ok === false && s.github?.connected !== false;
      if (githubBroken) {
        subText = `GitHub can't sign in on this machine (${github.detail || "not logged in"}). Connect it again from Settings.`;
      }
      setText(sub, subText);
      sub.classList.toggle("err", home.status === "failed" || githubBroken);
      const trouble = home.status === "failed" || githubBroken || agentLoginTrouble(home);
      // During first-run onboarding, only show the machine card if there is an
      // actual failure or wake action needed.
      machineSlot.hidden = inOnboarding && !trouble && home.status !== "stopped";
      // Projects lead; the machine card only comes up above them while it is
      // the reason nothing works.
      const anchor = trouble ? projectsSec : computerSlot;
      if (machineSlot.nextElementSibling !== anchor) scroller.insertBefore(machineSlot, anchor);
      machineReportBtn.hidden = home.status !== "failed";
      wakeBtn.hidden = !(home.status === "stopped" || home.status === "failed");
      setText(wakeBtn.querySelector("span"), home.status === "failed" ? "Retry" : "Wake");
    } else {
      machineSlot.hidden = false;
      machineSlot.replaceChildren();
    }

    // Needs you
    homeTriage.update?.(s);
    const needs = needsList();
    needsSec.hidden = needs.length === 0;
    setText(needsSec.querySelector(".count"), needs.length ? String(needs.length) : "");
    reconcile(needsListEl, needs, (x) => `${x.p.workspaceId}|${x.a.id}`, agentRow({ showProject: true }), updateAgentRow);

    setText(projectsSec.querySelector(".count"), projects.length ? String(projects.length) : "");
    reconcile(projectsEl, projects, (p) => p.workspaceId, createProjectCard, updateProjectCard);

    if (!projects.length) {
      const body = "Add a project, then start agents on it from here. They run on your own cloud machine, so they keep going with your phone locked and your laptop closed.";
      if (!emptyEl) emptyEl = emptyState({ ic: "folder", title: home ? "No projects yet" : "Welcome to Rudder", body });
      setText(emptyEl.querySelector("h3"), home ? "No projects yet" : "Welcome to Rudder");
      if (emptyEl.parentNode !== projectsBody) projectsBody.appendChild(emptyEl);
    } else if (emptyEl) { emptyEl.remove(); emptyEl = null; }
    renderAdd();
  }

  const stopMarkdownReady = onMarkdownReady(update);
  return { el, update, destroy: () => { stopMarkdownReady(); usage?.destroy(); mobileModeSwitch?.destroy(); homeTriage.destroy?.(); } };
}

// A pin tapped on this phone wins until the server's state agrees: a poll
// already in flight would otherwise flip the card back for a moment.
const pinOverrides = new Map();
function pinnedAt(p) {
  if (pinOverrides.has(p.workspaceId)) {
    const want = pinOverrides.get(p.workspaceId);
    if (!!p.pinnedAt !== !!want) return want;
    pinOverrides.delete(p.workspaceId);
  }
  return p.pinnedAt || null;
}
async function setPinned(ws, pinned) {
  const p = findProject(ws);
  if (!p) return;
  const repaint = () => {
    const focus = document.activeElement;
    const lists = [...document.querySelectorAll(".ds-projects, .projects")]
      .map((list) => [list, ":scope > [data-key]"]);
    animateReorder(lists, updateScreen);
    if (focus?.isConnected && document.activeElement === document.body) focus.focus({ preventScroll: true });
  };
  pinOverrides.set(ws, pinned ? pinnedAt(p) || new Date().toISOString() : null);
  repaint();
  try {
    const res = await api("/api/app/pin", { method: "POST", body: { workspace: ws, pinned } });
    const cur = findProject(ws);
    if (cur) cur.pinnedAt = res?.pinnedAt ?? null;
  } catch (err) {
    pinOverrides.delete(ws);
    if (err.status !== 401) toast(err.message, { error: true });
    repaint();
    return;
  }
  updateScreen();
}

// Saves a move of one order (the project list, or one project's agents), or
// a project's color. The change shows at once (`show`) and stays until its
// save is through (`saved`, then `drop`). Saves of one key go one at a time,
// and a change made meanwhile saves instead, so quick moves (Alt+Down,
// Alt+Down) can't reach the server out of order. A failed save says so
// (`failed`) and puts the server's state back (`drop`).
const orderSeqs = new Map(); // order key -> its latest move
const orderSaves = new Map(); // order key -> the save in flight
async function saveOrder(key, { show, post, saved, drop, failed }) {
  const mine = (orderSeqs.get(key) || 0) + 1;
  orderSeqs.set(key, mine);
  show();
  updateScreen();
  const prev = orderSaves.get(key);
  const save = (async () => {
    if (prev) await prev;
    if (mine !== orderSeqs.get(key)) return;
    try {
      await post();
      // A poll sent before the save would bring the old order back for a moment.
      await stateInflight;
      if (mine !== orderSeqs.get(key)) return;
      saved();
      drop();
    } catch (err) {
      if (mine !== orderSeqs.get(key)) return;
      drop();
      if (err.status !== 401) toast(`${failed}: ${err.message}`, { error: true });
    }
    updateScreen();
  })();
  orderSaves.set(key, save);
  await save;
  if (orderSaves.get(key) === save) orderSaves.delete(key);
}

// The project list: pinned ones first, then the rest. Each group is in the
// order the account put it (the sidebar's drag, Alt+Up/Down, a card's menu),
// and a project never moved sits at the top of its group: pinned ones in pin
// order, the rest by last activity. Moves save through saveOrder.
let orderOverride = null; // workspace ids in the order last set here
const placeIn = (ids, ws) => { const i = ids.indexOf(ws); return i < 0 ? null : i; };
function sortProjects(list) {
  const placeOf = (p) => (orderOverride ? placeIn(orderOverride, p.workspaceId) : p.sortOrder);
  return list.slice().sort((a, b) => {
    const pa = pinnedAt(a), pb = pinnedAt(b);
    if (!!pa !== !!pb) return pa ? -1 : 1;
    const oa = placeOf(a), ob = placeOf(b);
    if ((oa === null) !== (ob === null)) return oa === null ? -1 : 1;
    if (oa !== ob) return oa - ob;
    if (pa) return pa < pb ? -1 : pa > pb ? 1 : 0;
    return (toMs(b.lastActivityAt) || 0) - (toMs(a.lastActivityAt) || 0);
  });
}
// Moves a project to position `to` of its group and saves the whole list.
function moveProject(ws, to) {
  const all = sortProjects(store.state?.projects || []);
  const p = all.find((x) => x.workspaceId === ws);
  if (!p) return null;
  const pinned = !!pinnedAt(p);
  const group = all.filter((x) => !!pinnedAt(x) === pinned);
  const from = group.indexOf(p);
  const at = Math.max(0, Math.min(group.length - 1, to));
  const out = { name: p.name || p.repo || "Project", pinned, from, at, count: group.length };
  if (at === from) return out;
  group.splice(from, 1);
  group.splice(at, 0, p);
  const rest = all.filter((x) => !!pinnedAt(x) !== pinned);
  setProjectOrder((pinned ? [...group, ...rest] : [...rest, ...group]).map((x) => x.workspaceId));
  return out;
}
function setProjectOrder(ids) {
  return saveOrder("projects", {
    show: () => { orderOverride = ids; },
    post: () => api("/api/app/project-order", { method: "POST", body: { workspaces: ids } }),
    saved: () => { for (const p of store.state?.projects || []) p.sortOrder = placeIn(ids, p.workspaceId); },
    drop: () => { orderOverride = null; },
    failed: "Couldn't move it",
  });
}

// A project's agents in the order the account put them in the sidebar
// (moving agents in DesktopShell), kept on the project like the project
// order, so every device shows it; a phone's project screen keeps it within
// each group. An agent never moved (every agent until its project's first
// move, and each new one after it) sits above the moved ones, newest
// activity first, as before any move. Moves save through saveOrder.
const agentOrderOverrides = new Map(); // workspace id -> run ids set here
const comparePins = (x, y) => Number(!!y.pinned) - Number(!!x.pinned);
function orderAgents(p, list) {
  const order = agentOrderOverrides.get(p.workspaceId) || p.agentOrder || [];
  const place = new Map(order.map((id, i) => [id, i]));
  return list.slice().sort((x, y) => {
    const pins = comparePins(x, y);
    if (pins) return pins;
    const ox = place.get(x.id), oy = place.get(y.id);
    if ((ox === undefined) !== (oy === undefined)) return ox === undefined ? -1 : 1;
    if (ox !== oy) return ox - oy;
    return (y.updatedAt || 0) - (x.updatedAt || 0);
  });
}
function setAgentOrder(ws, runs) {
  return saveOrder(`agents ${ws}`, {
    show: () => { agentOrderOverrides.set(ws, runs); },
    post: () => api("/api/app/agent-order", { method: "POST", body: { workspace: ws, runs } }),
    saved: () => { const p = findProject(ws); if (p) p.agentOrder = runs; },
    drop: () => { agentOrderOverrides.delete(ws); },
    failed: "Couldn't move it",
  });
}

// The color the account chose for a project (its tab group's, tab-groups.js),
// kept on the project like its pin so every device shows it, or null for the
// project's own. A pick shows at once and saves through saveOrder.
const colorOverrides = new Map(); // workspace id -> the color picked here
function chosenColor(ws) {
  return colorOverrides.get(ws) || findProject(ws)?.color || null;
}
function setProjectColor(ws, color) {
  return saveOrder(`color ${ws}`, {
    show: () => { colorOverrides.set(ws, color); },
    post: () => api("/api/app/project-color", { method: "POST", body: { workspace: ws, color } }),
    saved: () => { const p = findProject(ws); if (p) p.color = color; },
    drop: () => { colorOverrides.delete(ws); },
    failed: "Couldn't change the color",
  });
}
// What a screen reader hears after a move, which it would not otherwise notice.
function moveSaid(m, up) {
  const group = m.pinned ? " pinned projects" : "";
  if (m.at === m.from) return `${m.name} is already ${up ? "first" : "last"}${m.pinned ? " of the pinned projects" : ""}`;
  return `${m.name} moved to ${m.at + 1} of ${m.count}${group}`;
}
const liveEl = document.body.appendChild(h(`<div class="sr-only" aria-live="polite"></div>`));
function announce(text) {
  liveEl.textContent = "";
  setTimeout(() => { liveEl.textContent = text; }, 50);
}

// A new chat in a project: its page with the task box ready, which starts the
// agent (ProjectScreen, POST /api/app/task).
function newChat(ws) {
  navigate(projectPath(ws));
  screen?.el.querySelector(".composer textarea")?.focus();
}

// A project's menu, from its sidebar row or home screen card: a right click,
// the menu key, a long press (rowMenu) or the card's More button. `at` places
// it as showAgentMenu does; focus goes back to `returnFocus`.
function projectMenu(ws, at, returnFocus) {
  const all = sortProjects(store.state?.projects || []);
  const p = all.find((x) => x.workspaceId === ws);
  if (!p) return;
  const pinned = !!pinnedAt(p);
  // Pinned projects and the others each keep to their own group.
  const group = all.filter((x) => !!pinnedAt(x) === pinned);
  const place = group.indexOf(p);
  const move = (to) => {
    const m = moveProject(ws, to);
    if (m) announce(moveSaid(m, to < place));
    // The repaint moved the row, which drops focus: put it back.
    if (returnFocus?.isConnected) returnFocus.focus();
  };
  showAgentMenu({
    ...at,
    label: p.name || p.repo || "Project",
    returnFocus,
    items: [
      { label: "New chat", icon: "plus", run: () => newChat(ws) },
      { label: pinned ? "Unpin" : "Pin to the top", icon: "pin", run: () => setPinned(ws, !pinned) },
      ...(group.length < 2 ? [] : [
        "divider",
        { label: "Move up", icon: "up", disabled: place === 0, run: () => move(place - 1) },
        { label: "Move down", icon: "down", disabled: place === group.length - 1, run: () => move(place + 1) },
      ]),
    ],
  });
}

function createProjectCard() {
  const el = h(`<a class="card project tap" data-link>
    <div class="p-top"><span class="p-name"></span><span class="pill p-dash"></span><span class="dot live s-working p-live"></span>
      <button type="button" class="p-pin" aria-pressed="false">${icon("pin")}</button>
      <button type="button" class="p-more" aria-haspopup="menu">${icon("more")}</button></div>
    <div class="p-repo"></div>
    <div class="p-stats">
      <span class="stat st-w s-working"><span class="dot"></span><b></b> working</span>
      <span class="stat st-r s-accent"><span class="dot"></span><b></b> for review</span>
      <span class="stat st-n s-needs"><span class="dot"></span><b></b> need you</span>
      <span class="stat st-d s-done"><span class="dot"></span><b></b> finished</span>
      <span class="stat st-empty" hidden>No agents yet</span>
      <span class="p-time"></span>
    </div>
    <div class="p-err"></div></a>`);
  el.querySelector(".p-pin").addEventListener("click", (e) => {
    // The card is a link; the pin must not open the project.
    e.preventDefault();
    e.stopPropagation();
    setPinned(el.dataset.key, !el.classList.contains("pinned"));
  });
  el.querySelector(".p-more").addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    projectMenu(el.dataset.key, { anchor: e.currentTarget }, e.currentTarget);
  });
  return el;
}
const DASH = {
  starting: { label: "Starting", cls: "s-accent" }, cloning: { label: "Cloning", cls: "s-accent" },
  stopped: { label: "Stopped", cls: "s-idle" }, failed: { label: "Failed", cls: "s-failed" },
};
// A local project is created, not cloned.
const dashOf = (p) => (p.dashboard === "cloning" && !p.repo ? DASH.starting : DASH[p.dashboard]);
const projectSource = (p) => [p.repo || "Local project", p.ref].filter(Boolean).join(" @ ");
function updateProjectCard(el, p) {
  el.href = isSlackMode() ? channelPath(p.workspaceId) : projectPath(p.workspaceId);
  const agents = p.agents || [];
  const w = agents.filter((a) => agentStatus(a).live).length;
  const n = agents.filter(needsYou).length;
  const d = agents.filter(isFinished).length;
  const r = agents.filter(canMergeChanges).length;
  const unread = isSlackMode() ? agents.filter((a) => threadUnread(p.workspaceId, a.id)).length : 0;
  setText(el.querySelector(".p-name"), (p.name || p.repo || "Project") + (unread ? ` · ${unread} unread` : ""));
  setText(el.querySelector(".p-repo"), projectSource(p));
  const anyCount = w + n + r + d > 0;
  for (const [sel, v] of [[".st-w", w], [".st-n", n], [".st-r", r], [".st-d", d]]) {
    const s = el.querySelector(sel);
    setText(s.querySelector("b"), String(v));
    s.classList.toggle("zero", v === 0);
    s.hidden = v === 0;
  }
  const emptyStat = el.querySelector(".st-empty");
  if (emptyStat) emptyStat.hidden = anyCount;
  setText(el.querySelector(".st-n").lastChild, n === 1 ? " needs you" : " need you");
  el.querySelector(".p-live").hidden = w === 0;
  const dash = dashOf(p) || (p.status === "failed" ? DASH.failed : null);
  const dp = el.querySelector(".p-dash");
  dp.hidden = !dash;
  if (dash) { dp.className = `pill p-dash ${dash.cls}`; setText(dp, dash.label); }
  setText(el.querySelector(".p-time"), rel(p.lastActivityAt));
  const pinned = !!pinnedAt(p);
  el.classList.toggle("pinned", pinned);
  const pin = el.querySelector(".p-pin");
  pin.setAttribute("aria-pressed", String(pinned));
  pin.setAttribute("aria-label", pinned ? `Unpin ${p.name || "project"}` : `Pin ${p.name || "project"} to the top`);
  el.querySelector(".p-more").setAttribute("aria-label", `Actions for ${p.name || "project"}`);
  const err = el.querySelector(".p-err");
  setText(err, p.failureReason || ""); err.hidden = !p.failureReason;
  el.setAttribute("aria-label", `${p.name}, ${w} working, ${n} need you, ${d} done`);
}

/* ------------------------------------------------------------------ */
/* Morning digest: what the agents did since the last one, by project  */
/* ------------------------------------------------------------------ */

const clockTime = (ms) => new Date(ms).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
// "Worked for 1m 05s · 2:09 PM": a turn's length and when it ended.
export const turnLine = (durationMs, endedAt) => `Worked for ${duration(durationMs)}${Number.isFinite(endedAt) ? ` · ${clockTime(endedAt)}` : ""}`;
function digestDayLabel(day) {
  // `day` is the account's local YYYY-MM-DD; noon keeps it on the same date here.
  const ms = Date.parse(`${day}T12:00:00`);
  return Number.isFinite(ms) ? dayLabel(ms) : day;
}
function digestSpan(d) {
  if (!d?.since) return "";
  return `${dayLabel(d.since)} ${clockTime(d.since)} to ${dayLabel(d.until) === dayLabel(d.since) ? "" : `${dayLabel(d.until)} `}${clockTime(d.until)}`;
}
const DIGEST_EVENT = {
  started: "Started",
  message: "You asked",
  finished: "Finished",
  merged: "Merged",
  pushed: "Pushed",
  deployed: "Deployed",
  failed: "Failed",
  stopped: "Stopped",
  conflict: "Hit a merge conflict",
  working: "Working",
  updated: "Active",
};
const DIGEST_EVENT_CLS = { finished: "s-done", merged: "s-accent", pushed: "s-accent", deployed: "s-done", failed: "s-failed", conflict: "s-needs", message: "s-idle" };


function digestStats(t) {
  const out = [];
  if (t.finished) out.push(["s-done", t.finished, "finished"]);
  if (t.merged) out.push(["s-accent", t.merged, "merged"]);
  if (t.deployed) out.push(["s-done", t.deployed, "deployed"]);
  if (t.prs) out.push(["s-accent", t.prs, t.prs === 1 ? "PR" : "PRs"]);
  if (t.review) out.push(["s-accent", t.review, "for review"]);
  if (t.needsYou) out.push(["s-needs", t.needsYou, t.needsYou === 1 ? "needs you" : "need you"]);
  if (t.working) out.push(["s-working", t.working, "working"]);
  if (t.failed) out.push(["s-failed", t.failed, "failed"]);
  return out.map(([cls, n, label]) => `<span class="stat ${cls}"><span class="dot"></span><b>${n}</b> ${escapeHtml(label)}</span>`).join("");
}

// First thing on the home screen: the newest digest, or when the first one comes.
function DigestCard() {
  const el = h(`<a class="card digest-card tap" data-link href="/app/digest">
      <div class="d-top"><span class="d-icon">${icon("sun")}</span><span class="d-kicker"></span><span class="dot d-unread s-accent"></span><span class="d-chev">${icon("chevron")}</span></div>
      <div class="d-head"></div>
      <div class="d-sub"></div>
      <div class="p-stats d-stats"></div>
    </a>`);
  function update(s) {
    const d = s?.digest;
    el.hidden = !s?.home && !d;
    if (!d) {
      setText(el.querySelector(".d-kicker"), "Morning digest");
      setText(el.querySelector(".d-head"), "Your first digest arrives at 9:01 AM.");
      setText(el.querySelector(".d-sub"), "Tap to see what your agents have done so far.");
      el.querySelector(".d-stats").innerHTML = "";
      el.querySelector(".d-unread").hidden = true;
      return;
    }
    setText(el.querySelector(".d-kicker"), `Morning digest · ${digestDayLabel(d.day)}`);
    setText(el.querySelector(".d-head"), d.headline);
    const projects = (d.projects || []).join(" · ");
    setText(el.querySelector(".d-sub"), [projects, ...(d.lines || [])].filter(Boolean).join("  ·  "));
    el.querySelector(".d-stats").innerHTML = digestStats(d.totals || {});
    el.querySelector(".d-unread").hidden = !!d.readAt;
    el.setAttribute("aria-label", `Morning digest, ${digestDayLabel(d.day)}: ${d.headline}`);
  }
  return { el, update };
}

// `id`: a kept digest, null for the newest one, "live" for since the last one.
function DigestScreen(id) {
  const el = h(`<section class="screen digest-screen">
    <header class="topbar">
      <a class="icon-btn back" href="/app" aria-label="Back to projects">${icon("back")}</a>
      <div class="titles"><div class="title">Digest</div><div class="subtitle"><span class="span"></span></div></div>
    </header>
    <div class="scroller digest">
      <div class="ptr">${icon("down")}</div>
      <div class="d-days"></div>
      <div class="d-body"></div>
    </div></section>`);
  const bar = el.querySelector(".topbar");
  const scroller = el.querySelector(".scroller");
  const body = el.querySelector(".d-body");
  const daysEl = el.querySelector(".d-days");
  el.querySelector(".back").addEventListener("click", (e) => { e.preventDefault(); goBack("/app"); });
  let destroyed = false;
  let current = null;
  let days = [];
  body.innerHTML = `<div class="sk sk-card" style="height:120px"></div><div class="sk sk-card" style="height:180px"></div><div class="sk sk-card" style="height:180px;opacity:.6"></div>`;

  async function load() {
    try {
      const [list, digest] = await Promise.all([
        api("/api/app/digests").catch(() => ({ digests: [] })),
        id === "live" ? api("/api/app/digest?live=1") : api(id ? `/api/app/digest?id=${encodeURIComponent(id)}` : "/api/app/digest").catch((err) => {
          // No digest kept yet: show what has happened so far instead.
          if (err.status === 404) return api("/api/app/digest?live=1");
          throw err;
        }),
      ]);
      if (destroyed) return;
      days = list?.digests || [];
      current = digest;
      paint();
      if (digest?.id && !digest.readAt) {
        api("/api/app/digest/read", { method: "POST", body: { id: digest.id } }).then(() => {
          if (store.state?.digest?.id === digest.id) { store.state.digest.readAt = new Date().toISOString(); }
        }).catch(() => {});
      }
    } catch (err) {
      if (destroyed || err.status === 401) return;
      if (err.waking) {
        body.replaceChildren(emptyState({ ic: "server", title: "Waking your cloud machine", body: "The digest is read from your agents' records there. This takes about a minute." }));
        setTimeout(() => { if (!destroyed) load(); }, 5000);
        return;
      }
      body.replaceChildren(emptyState({ ic: "alert", title: "Can't load the digest", body: escapeHtml(err.message) }));
    }
  }

  function paintDays() {
    const items = [{ id: "live", label: "So far today" }, ...days.map((d) => ({ id: d.id, label: digestDayLabel(d.day), unread: !d.readAt }))];
    const active = current?.live ? "live" : current?.id;
    reconcile(daysEl, items, (x) => x.id,
      () => h(`<a class="chip d-day tap" data-link></a>`),
      (a, x) => {
        a.href = digestPath(x.id);
        a.classList.toggle("on", x.id === active);
        a.classList.toggle("unread", !!x.unread && x.id !== active);
        setText(a, x.label);
      });
  }

  function paint() {
    const d = current;
    paintDays();
    setText(el.querySelector(".title"), d.live ? "So far today" : `Digest · ${digestDayLabel(d.day)}`);
    setText(el.querySelector(".span"), digestSpan(d));
    const hero = h(`<div class="card d-hero">
        <div class="d-top"><span class="d-icon">${icon("sun")}</span><span class="d-kicker"></span></div>
        <div class="d-head"></div><div class="d-lines"></div><div class="p-stats d-stats"></div></div>`);
    setText(hero.querySelector(".d-kicker"), d.live ? "Since the last digest" : `Delivered ${clockTime(d.generatedAt || d.until)}`);
    setText(hero.querySelector(".d-head"), d.headline);
    hero.querySelector(".d-lines").innerHTML = (d.lines || []).map((l) => `<div>${escapeHtml(l)}</div>`).join("");
    hero.querySelector(".d-stats").innerHTML = digestStats(d.totals || {});
    const parts = [hero];
    const reminder = digestReminderCard();
    if (reminder) parts.push(reminder);
    for (const p of d.projects || []) parts.push(digestProjectSection(p));
    if (!(d.projects || []).length) {
      parts.push(emptyState({ ic: "sun", title: "Nothing ran", body: "No agent did anything in this window. Start a task in a project and it shows up here tomorrow morning." }));
    }
    body.replaceChildren(...parts);
  }

  topbarScrollShadow(scroller, bar);
  pullToRefresh(scroller, load);
  load();
  return { el, update() { if (current) paintDays(); }, destroy() { destroyed = true; } };
}

// The iOS shell can remind at 9:01 (a local notification, DigestReminder.swift).
const REMINDER_KEY = "rudder.digestReminder";
function digestReminderCard() {
  if (!NATIVE?.digest || ls.get(REMINDER_KEY) === "on") return null;
  const denied = ls.get(REMINDER_KEY) === "denied";
  const el = h(`<div class="card machine d-remind">
      <div class="m-icon">${icon("sun")}</div>
      <div class="m-body"><div class="m-title"><span>Get this at 9:01 every morning</span></div>
      <div class="m-sub"></div></div>
      <button type="button" class="btn small accent">Turn on</button></div>`);
  setText(el.querySelector(".m-sub"), denied
    ? "Notifications are off for Rudder. Turn them on in Settings, then tap again."
    : "A notification when your digest is ready.");
  el.querySelector("button").addEventListener("click", () => postNative({ type: "digestReminder", enabled: true }));
  return el;
}
window.rudderDigestReminder = ({ enabled, denied } = {}) => {
  ls.set(REMINDER_KEY, enabled ? "on" : denied ? "denied" : null);
  refreshNotificationStatus(false);
  toast(enabled ? "You'll get your digest at 9:01 every morning" : denied ? "Notifications are off for Rudder in Settings" : "Turned off the 9:01 morning reminder", { error: Boolean(denied) });
  document.querySelector(".d-remind")?.remove();
  if (!enabled) { const card = digestReminderCard(); if (card) document.querySelector(".d-hero")?.after(card); }
};

function digestProjectSection(p) {
  const sec = h(`<div class="section d-proj">
      <a class="section-head d-proj-head tap" data-link><h2></h2><span class="count"></span>${icon("chevron")}</a>
      <div class="d-repo"></div>
      <div class="list grouped card d-runs"></div>
      <details class="d-tl"><summary>Timeline</summary><ol class="d-events"></ol></details>
    </div>`);
  const head = sec.querySelector(".d-proj-head");
  head.href = projectPath(p.workspaceId);
  setText(sec.querySelector("h2"), p.name);
  setText(sec.querySelector(".count"), `${p.totals.agents} ${p.totals.agents === 1 ? "agent" : "agents"}`);
  setText(sec.querySelector(".d-repo"), p.repo || "");
  const runsEl = sec.querySelector(".d-runs");
  for (const r of p.runs || []) runsEl.appendChild(digestRunRow(p, r));
  // Over time: every event in this project, oldest first, a day header when the date turns.
  const ol = sec.querySelector(".d-events");
  let lastDay = null;
  for (const e of p.timeline || []) {
    const day = dayLabel(e.at);
    if (day !== lastDay) { ol.appendChild(h(`<li class="d-ev-day">${escapeHtml(day)}</li>`)); lastDay = day; }
    const li = h(`<li class="d-ev ${DIGEST_EVENT_CLS[e.kind] || "s-working"}"><span class="d-ev-time"></span><span class="dot"></span><a class="d-ev-body" data-link><b></b> <span class="d-ev-title"></span><span class="d-ev-text"></span></a></li>`);
    setText(li.querySelector(".d-ev-time"), clockTime(e.at));
    setText(li.querySelector("b"), DIGEST_EVENT[e.kind] || e.kind);
    setText(li.querySelector(".d-ev-title"), e.title);
    setText(li.querySelector(".d-ev-text"), e.text ? (e.kind === "message" ? `"${e.text}"` : e.text) : "");
    li.querySelector(".d-ev-body").href = agentPath(p.workspaceId, e.runId);
    ol.appendChild(li);
  }
  // A short timeline reads at a glance; a long one waits to be opened.
  if ((p.timeline || []).length <= 8) sec.querySelector(".d-tl").open = true;
  return sec;
}

function digestRunRow(p, r) {
  const st = agentStatus(r);
  const el = h(`<a class="row agent tap d-run ${st.cls}" data-link>
      <span class="a-dot"><span class="dot"></span></span>
      <div class="a-body">
        <div class="a-top"><span class="a-title"></span><span class="a-time"></span></div>
        <div class="a-meta"><span class="status-text"></span><span class="chip c-model"></span></div>
        <div class="a-msg d-did"></div>
        <div class="d-badges"></div>
      </div></a>`);
  el.href = agentPath(p.workspaceId, r.id);
  el.querySelector(".dot").classList.toggle("live", r.status === "working");
  setText(el.querySelector(".a-title"), r.title || r.task || "Untitled agent");
  setText(el.querySelector(".a-time"), r.firstAt === r.lastAt ? clockTime(r.lastAt) : `${clockTime(r.firstAt)} to ${clockTime(r.lastAt)}`);
  setText(el.querySelector(".status-text"), st.label);
  const model = agentModelLabel(r);
  const chip = el.querySelector(".c-model");
  setText(chip, model); chip.hidden = !model;
  const did = el.querySelector(".d-did");
  setText(did, r.summary || r.task || ""); did.hidden = !(r.summary || r.task);
  const badges = [];
  if (r.merged) badges.push(`<span class="chip s-accent">${icon("merge")} ${r.pushed ? "Merged and pushed" : "Merged"}</span>`);
  if (r.pr?.url) badges.push(`<button type="button" class="chip s-accent d-pr" data-url="${escapeHtml(r.pr.url)}">${icon("github")} PR${r.pr.number ? ` #${r.pr.number}` : ""}</button>`);
  if (r.delivery) badges.push(`<span class="chip s-done">${icon("check")} Deployed${r.delivery.target ? ` to ${escapeHtml(r.delivery.target)}` : ""}</span>`);
  const b = el.querySelector(".d-badges");
  b.innerHTML = badges.join("");
  b.hidden = !badges.length;
  b.querySelector(".d-pr")?.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); openExternal(e.currentTarget.dataset.url); });
  return el;
}

/* ------------------------------------------------------------------ */
/* Project: agents                                                     */
/* ------------------------------------------------------------------ */

const GROUPS = [
  { id: "pinned", label: "Pinned" },
  { id: "working", label: "Working" },
  { id: "needs", label: "Needs you" },
  { id: "unread", label: "Unread" },
  { id: "review", label: "Review" },
  { id: "inactive", label: "Inactive" },
];
function groupOf(p, a) {
  return agentGroup(a, threadUnread(p.workspaceId, a.id));
}

// Reopen a closed chat (Show closed, or the chat's own screen): the
// dashboard's reopen_closed_agent, through the home's `reopen` action.
// Resolves whether the home took it.
async function reopenChat(ws, chat) {
  try {
    const res = await api("/api/app/action", { method: "POST", body: { workspace: ws, run: chat.id, action: "reopen" } });
    toast(res?.status === "queued" ? "Reopening. Its dashboard is busy, so it comes back in a moment" : `Reopened "${chat.title}"`);
    return true;
  } catch (err) {
    if (err.status !== 401) toast(`Couldn't reopen "${chat.title}": ${err.message}`, { error: true });
    return false;
  } finally {
    refreshState();
  }
}

// "closed just now", "closed 2h ago": a closed chat is kept a day.
function closedAgo(t) {
  const r = rel(t);
  if (!r) return "";
  if (r === "now") return "closed just now";
  return /^\d+[mhd]$/.test(r) ? `closed ${r} ago` : `closed ${r.toLowerCase()}`;
}

function ProjectScreen(ws) {
  const el = h(`<section class="screen project-screen">
    <header class="topbar">
      <a class="icon-btn back" href="/app" aria-label="Back to projects">${icon("back")}</a>
      <div class="titles"><div class="title"></div><div class="subtitle"><span class="repo"></span></div></div>
    </header>
    <div class="scroller has-composer">
      <div class="ptr">${icon("down")}</div>
      <div class="warm-slot"></div>
      <div class="status-slot"></div>
      <div class="plan-slot"></div>
      <div class="section ports-sec" hidden><div class="section-head"><h2>Previews</h2></div><div class="ports"></div></div>
      <div class="arts-slot"></div>
      <div class="groups"></div>
      <div class="p-empty"></div>
      <div class="section closed-sec" hidden>
        <button type="button" class="btn small closed-toggle" aria-expanded="false"></button>
        <div class="closed-group" hidden>
          <div class="section-head"><h2>Closed</h2><span class="count"></span></div>
          <div class="list grouped card closed-list"></div>
          <p class="hint">A closed chat is kept here for a day with its conversation and workspace.</p>
        </div>
      </div>
    </div></section>`);
  const bar = el.querySelector(".topbar");
  const scroller = el.querySelector(".scroller");
  el.querySelector(".back").addEventListener("click", (e) => { e.preventDefault(); goBack("/app"); });
  // The model new agents start on, in the header too (the task box has its chip).
  const warmChip = WarmChip({ onClick: openMachine });
  // A phone's bar has room for the name and one button: the warm chip sits
  // under the bar there, and Refresh, Canvas and Files are in the More menu.
  const phoneBar = matchMedia("(max-width: 560px)");
  const warmSlot = el.querySelector(".warm-slot");
  const placeWarm = () => { if (phoneBar.matches) warmSlot.appendChild(warmChip.el); else bar.insertBefore(warmChip.el, headModel.el); };
  const headModel = modelChip(ws, { compact: true, onPicked: syncModel });
  headModel.el.classList.add("head-model");
  bar.appendChild(headModel.el);
  placeWarm();
  phoneBar.addEventListener("change", placeWarm);
  const refreshBtn = refreshButton(refreshState);
  const canvasBtn = canvasButton({ ws, findAgent });
  const projDiffTarget = {
    ws,
    run: null,
    findAgent,
    onInsertReview: (text) => composer.restore(composer.textarea.value ? `${composer.textarea.value}\n\n${text}` : text),
  };
  const projPreviewTarget = {
    ws,
    run: null,
    findAgent,
    onQuotePreview: (text) => composer.restore(composer.textarea.value ? `${composer.textarea.value}\n\n${text}` : text),
  };
  const previewBtn = previewButton(projPreviewTarget);
  const diffBtn = diffButton(projDiffTarget);
  const filesBtn = filesButton({ ws, findAgent });
  refreshBtn.classList.add("pb-refresh");
  const flowSvg = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="6" cy="7" r="3"/><circle cx="18" cy="7" r="3"/><circle cx="12" cy="18" r="3"/><path d="M9 7h6M16.5 9.6l-3 5.8M7.5 9.6l3 5.8"/></svg>`;
  const flowBtn = h(`<button type="button" class="icon-btn" aria-label="Agent Flow" title="Agent Flow">${flowSvg}</button>`);
  flowBtn.addEventListener("click", () => navigate(flowPath(ws)));
  const moreBtn = h(`<button type="button" class="icon-btn pb-more" aria-label="Project actions" aria-haspopup="menu">${icon("more")}</button>`);
  moreBtn.addEventListener("click", () => showAgentMenu({
    anchor: moreBtn, label: "Project actions", returnFocus: moreBtn,
    items: [
      { icon: "agents", label: "Agent Flow", run: () => navigate(flowPath(ws)) },
      { icon: "diff", label: "Changes", run: () => diffBtn.click() },
      { icon: "globe", label: "Live preview", run: () => previewBtn.click() },
      { icon: "folder", label: "Files", run: () => filesBtn.click() },
      { icon: "canvas", label: "Canvas", run: () => canvasBtn.click() },
      { icon: "refresh", label: "Refresh", run: () => refreshBtn.click() },
    ],
  }));
  bar.append(refreshBtn, flowBtn, previewBtn, diffBtn, canvasBtn, filesBtn, feedbackButton(), moreBtn);
  topbarScrollShadow(scroller, bar);
  pullToRefresh(scroller, refreshState);

  // A start that got no answer may have gone in: sent again, it is the same request.
  const starts = sendAttempts();
  let launchDraft = {};
  const composer = createComposer({
    placeholder: "Start a new task",
    draftKey: `task:${ws}`,
    hint: coarse ? "" : "Enter to start · Shift+Enter for a new line",
    attachments: true,
    onSubmit: async (text, files = []) => {
      if (/^\/model\s*$/i.test(text) && !files.length) {
        openModelPicker(ws, { onPicked: syncModel });
        return true;
      }
      if (!text) { toast("Say what the agent should do with the files"); return false; }
      const launch = recommendation.launch;
      const pending = /^[$/]/.test(text) ? null : beginLaunch({
        ws, text, files, label: "New chat", thread: false, draft: launchDraft,
        status: files.length ? "Uploading attachments…" : "Preparing workspace…",
      });
      const requestId = starts.id([JSON.stringify(launch), text, ...files.map((f) => `${f.name || f.file?.name}:${f.file?.size || 0}`)].join("\n"));
      try {
        const paths = [];
        for (const [i, f] of files.entries()) {
          if (f.path) { paths.push(f.path); continue; }
          if (files.length) toast(files.length > 1 ? `Uploading ${i + 1} of ${files.length}` : "Uploading");
          paths.push(await uploadAttachment(ws, f.file));
        }
        pending?.progress("Preparing workspace…");
        const res = await api("/api/app/task", { method: "POST", body: { workspace: ws, text: withAttachments(text, paths), requestId, files: files.length, launch } });
        if (pending) {
          const run = await launchedRun(ws, res, () => pending.progress("Waiting for the dashboard…"));
          launchDraft = {};
          void pending.done(run);
        } else {
          toast("Sent to the dashboard");
          if (/^\/model\s/i.test(text)) syncModel();
          void refreshAfterLaunch();
        }
        starts.settle();
        return true;
      } catch (err) {
        starts.settle(err.refused ? undefined : err);
        if (pending) pending.fail(err.message);
        else if (err.status !== 401) toast(err.message, { error: true });
        return false;
      }
    },
  });
  el._composerDrop = composer;
  el.appendChild(composer.el);
  // Above the task box: the model new agents start on.
  const tools = h(`<div class="c-tools"></div>`);
  const taskModel = modelChip(ws, { onPicked: syncModel });
  function syncModel() {
    recommendation.reset();
    taskModel.refresh();
    headModel.refresh();
  }
  tools.appendChild(taskModel.el);
  const recommendation = taskRecommendation(ws, composer, taskModel);
  // "New agents here are private" (team.ts): only once you have a team.
  const privBtn = h(`<button type="button" class="tool-chip priv-chip" hidden aria-pressed="false"></button>`);
  let privOverride = null; // what this device just set, until the state agrees
  const paintPriv = (p) => {
    privBtn.hidden = !p || !hasTeam(store.state);
    if (privBtn.hidden) return;
    if (privOverride !== null && !!p.newAgentsPrivate === privOverride) privOverride = null;
    const on = privOverride ?? !!p.newAgentsPrivate;
    const sig = String(on);
    if (privBtn.dataset.sig === sig) return;
    privBtn.dataset.sig = sig;
    privBtn.innerHTML = `${icon(on ? "lock" : "users")}<span class="priv-long">${on ? "New agents private" : "Team sees new agents"}</span><span class="priv-short">${on ? "Private" : "Team"}</span>`;
    privBtn.classList.toggle("on", on);
    privBtn.setAttribute("aria-pressed", String(on));
    privBtn.title = on ? "New agents in this project are private. Click to let your team see new ones" : "Your team sees new agents in this project. Click to make new ones private";
  };
  privBtn.addEventListener("click", async () => {
    const p = findProject(ws);
    if (!p || privBtn.disabled) return;
    const next = !(privOverride ?? !!p.newAgentsPrivate);
    privBtn.disabled = true;
    try {
      await api("/api/app/visibility", { method: "POST", body: { workspace: ws, newAgentsPrivate: next } });
      privOverride = next;
      paintPriv(p);
      toast(next ? "New agents in this project start private" : "Your team sees new agents in this project");
      refreshState();
    } catch (err) { if (err.status !== 401) toast(err.message, { error: true }); }
    finally { privBtn.disabled = false; }
  });
  tools.appendChild(privBtn);
  composer.el.querySelector("form").before(tools);
  // On a phone (and an iPad in portrait) the plan is a section of this
  // screen; on a wide screen it has a column.
  const planSlot = el.querySelector(".plan-slot");
  const planCard = PlanView({ ws, hrefFor: (run) => agentPath(ws, run), variant: "card" });
  planSlot.appendChild(planCard.el);

  const groupsEl = el.querySelector(".groups");
  groupsEl.dataset.pinAgents = ws;
  const portsSec = el.querySelector(".ports-sec");
  const portsEl = el.querySelector(".ports");
  const emptySlot = el.querySelector(".p-empty");
  const statusSlot = el.querySelector(".status-slot");
  // Show closed: chats closed in the last day, each with Reopen (reopenChat).
  const closedSec = el.querySelector(".closed-sec");
  const closedToggle = el.querySelector(".closed-toggle");
  const closedGroup = el.querySelector(".closed-group");
  const closedList = el.querySelector(".closed-list");
  let showClosed = false;
  const reopening = new Set();
  closedToggle.addEventListener("click", () => { showClosed = !showClosed; update(); });
  async function reopen(chat) {
    reopening.add(chat.id);
    update();
    if (!await reopenChat(ws, chat)) reopening.delete(chat.id);
  }
  function paintClosed(p) {
    const closed = p.closed || [];
    for (const id of reopening) if (!closed.some((c) => c.id === id)) reopening.delete(id);
    if (!closed.length) showClosed = false;
    closedSec.hidden = !closed.length;
    setText(closedToggle, showClosed ? "Hide closed" : `Show closed (${closed.length})`);
    closedToggle.setAttribute("aria-expanded", String(showClosed));
    closedGroup.hidden = !showClosed;
    setText(closedGroup.querySelector(".count"), String(closed.length));
    reconcile(closedList, showClosed ? closed : [], (c) => c.id,
      () => {
        const row = h(`<div class="row closed-row"><div class="r-body"><div class="r-title"></div><div class="r-sub"></div></div><button type="button" class="btn small c-reopen">Reopen</button></div>`);
        row.querySelector(".c-reopen").addEventListener("click", () => reopen(row._chat));
        return row;
      },
      (row, c) => {
        row._chat = c;
        setText(row.querySelector(".r-title"), c.title);
        setText(row.querySelector(".r-sub"), [agentModelLabel(c), closedAgo(c.closedAt)].filter(Boolean).join(" · "));
        const busy = reopening.has(c.id);
        const btn = row.querySelector(".c-reopen");
        btn.disabled = busy;
        setText(btn, busy ? "Reopening" : "Reopen");
      });
  }

  function update() {
    const s = store.state;
    const p = findProject(ws);
    if (!s) {
      const seen = store.lastSeen?.projects.find((x) => x.workspaceId === ws);
      setText(el.querySelector(".title"), seen?.name || seen?.repo || " ");
      if (seen) setText(el.querySelector(".repo"), projectSource(seen));
      if (!groupsEl.firstElementChild && !emptySlot.firstElementChild) {
        emptySlot.innerHTML = `<div class="section"><div class="sk sk-line" style="width:30%"></div></div><div class="sk sk-card" style="height:84px"></div><div class="sk sk-card" style="height:84px"></div><div class="sk sk-card" style="height:84px;opacity:.6"></div>`;
      }
      return;
    }
    if (!p) {
      setText(el.querySelector(".title"), "Project");
      groupsEl.replaceChildren();
      closedSec.hidden = true;
      if (!emptySlot.querySelector(".empty")) {
        const back = h(`<a class="btn" href="/app" data-link>All projects</a>`);
        emptySlot.replaceChildren(emptyState({ ic: "folder", title: "Project not found", body: "It may still be cloning onto your cloud machine, or it was removed." , action: back }));
      }
      composer.el.hidden = true;
      return;
    }
    composer.el.hidden = false;
    paintPriv(p);
    recommendation.update(true);
    warmChip.update(p.warm);
    setText(el.querySelector(".title"), p.name || p.repo);
    setText(el.querySelector(".repo"), projectSource(p));

    // Dashboard status banner
    const dash = dashOf(p);
    if (dash || p.failureReason) {
      let banner = statusSlot.firstElementChild;
      if (!banner) { banner = h(`<div class="card machine"><div class="m-icon">${icon("server")}</div><div class="m-body"><div class="m-title"><span class="pill"><span class="dot"></span><span class="pl"></span></span></div><div class="m-sub"></div></div></div>`); statusSlot.appendChild(banner); }
      const pill = banner.querySelector(".pill");
      const d = dash || DASH.failed;
      pill.className = `pill ${d.cls}`;
      pill.querySelector(".dot").classList.toggle("live", p.dashboard === "starting" || p.dashboard === "cloning");
      setText(pill.querySelector(".pl"), d.label);
      const sub = banner.querySelector(".m-sub");
      setText(sub, p.failureReason || (p.dashboard === "cloning" ? (p.repo ? `Cloning ${p.repo} onto your cloud machine.` : "Creating the project on your cloud machine.") : p.dashboard === "starting" ? "Starting the Rudder dashboard for this project." : "The Rudder dashboard for this project is not running."));
      sub.classList.toggle("err", !!p.failureReason);
    } else statusSlot.replaceChildren();

    planSlot.hidden = hasPlanColumn();
    if (!hasPlanColumn()) planCard.update(p);

    // Ports
    const ports = p.ports || [];
    portsSec.hidden = !ports.length;
    reconcile(portsEl, ports, (x) => x.port,
      () => {
        const a = h(`<a class="port" target="_blank" rel="noopener noreferrer">${icon("globe")}<span class="pt"></span><small></small>${icon("external")}</a>`);
        a.addEventListener("click", (ev) => {
          if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey || ev.button !== 0) return;
          if (!isDesktop()) return;
          ev.preventDefault();
          void openPreviewPanel({ ...projPreviewTarget, port: Number(a.dataset.port) || null });
        });
        return a;
      },
      (a, x) => {
        a.href = x.url;
        a.dataset.port = String(x.port);
        setText(a.querySelector(".pt"), x.label || "Preview");
        setText(a.querySelector("small"), `:${x.port}`);
        a.setAttribute("aria-label", `Open preview ${x.label || ""} on port ${x.port}`);
      });

    // Groups, each in the order the sidebar keeps (orderAgents)
    const byGroup = new Map(GROUPS.map((g) => [g.id, []]));
    for (const a of p.agents || []) byGroup.get(groupOf(p, a)).push(a);
    const groups = GROUPS.map((g) => ({
      ...g,
      rows: orderAgents(p, byGroup.get(g.id)).map((a) => ({ p, a })),
    })).filter((g) => g.rows.length);
    emptySlot.querySelectorAll(".sk").forEach((n) => n.remove());
    reconcile(groupsEl, groups, (g) => g.id,
      (g) => {
        const sec = h(`<div class="section"><div class="list grouped card"></div></div>`);
        if (g.id === "inactive") {
          const toggle = h(`<button type="button" class="btn small" aria-expanded="false"></button>`);
          toggle.onclick = () => {
            toggle.setAttribute("aria-expanded", String(toggle.getAttribute("aria-expanded") !== "true"));
            update();
          };
          sec.prepend(toggle);
        } else {
          sec.prepend(h(`<div class="section-head"><h2></h2><span class="count"></span></div>`));
        }
        return sec;
      },
      (sec, g) => {
        const list = sec.querySelector(".list");
        if (g.id === "inactive") {
          const toggle = sec.firstElementChild;
          list.hidden = toggle.getAttribute("aria-expanded") !== "true";
          setText(toggle, list.hidden ? `Inactive (${g.rows.length})` : "Hide inactive");
        } else {
          setText(sec.querySelector("h2"), g.label);
          setText(sec.querySelector(".count"), String(g.rows.length));
        }
        reconcile(list, list.hidden ? [] : g.rows, (x) => x.a.id, agentRow(), updateAgentRow);
      });
    if (!groups.length) {
      if (!emptySlot.querySelector(".empty")) {
        emptySlot.replaceChildren(emptyState({ ic: "terminal", title: "No agents yet", body: "Describe a task below and Rudder starts an agent on this project." }));
      }
    } else emptySlot.replaceChildren();
    paintClosed(p);
  }
  // What this project's agents published to look at (artifacts.js).
  const artifacts = ArtifactsSection(ws);
  el.querySelector(".arts-slot").replaceWith(artifacts.el);
  const stopMarkdownReady = onMarkdownReady(update);
  return {
    el,
    diff: {
      isOpen: () => diffOpen(),
      toggle: () => { void toggleDiffPanel(projDiffTarget); },
      open: () => { void openDiffPanel(projDiffTarget); },
      guide: () => { void openDiffGuide(projDiffTarget); },
      hooks: { onInsertReview: projDiffTarget.onInsertReview },
    },
    preview: {
      isOpen: () => previewOpen(),
      toggle: () => { void togglePreviewPanel(projPreviewTarget); },
      open: () => { void openPreviewPanel(projPreviewTarget); },
      hooks: { onQuotePreview: projPreviewTarget.onQuotePreview },
    },
    update() { update(); artifacts.update(); previewBtn.update?.(); },
    destroy() { stopMarkdownReady(); artifacts.destroy(); previewBtn.destroy?.(); },
  };
}

/* ------------------------------------------------------------------ */
/* Agent: conversation                                                 */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/* Ask card: answer an agent's permission prompt, question or plan     */
/* ------------------------------------------------------------------ */

const ASK_DIFF_LINES = 40;
const ASK_WRITE_LINES = 20;

// `onAnswer(answer)` resolves true when the answer was delivered. The card
// keeps its own selections, so it is built once per ask and never repainted.
function createAskCard(ask, { ws, run, onAnswer }) {
  const input = ask.input && typeof ask.input === "object" ? ask.input : {};
  const tool = ask.tool || "Tool";
  const kind = ask.kind || "permission";
  const replacingGoal = tool === "replace_goal";
  const rateLimit = tool === "rate_limit";
  const title = replacingGoal ? "Replace goal?" : rateLimit ? "Approaching rate limits" : kind === "question" ? "Question" : kind === "plan" ? "Plan ready for review" : `Allow ${tool}?`;
  const el = h(`<section class="ask-card" role="region" aria-live="polite">
    <div class="ask-head"><span class="ask-icon"></span><span class="ask-title"></span><span class="ask-count"></span></div>
    <div class="ask-body"></div>
    <div class="ask-actions"></div>
    <div class="ask-desc ask-submit-status" hidden></div></section>`);
  el.setAttribute("aria-label", replacingGoal || rateLimit ? title : kind === "question" ? "The agent has a question" : kind === "plan" ? "The agent's plan" : `Permission request: ${tool}`);
  el.querySelector(".ask-icon").innerHTML = icon(kind === "question" ? "inbox" : kind === "plan" ? "task" : toolIcon(tool));
  setText(el.querySelector(".ask-title"), title);
  const body = el.querySelector(".ask-body");
  const actions = el.querySelector(".ask-actions");

  let busy = false;
  const setBusy = (on) => {
    if (busy === on) return;
    busy = on;
    el.classList.toggle("busy", on);
    for (const b of el.querySelectorAll("button, input, textarea")) {
      if (on) { b.dataset.wasDisabled = b.disabled ? "1" : ""; b.disabled = true; }
      else { b.disabled = b.dataset.wasDisabled === "1"; delete b.dataset.wasDisabled; }
    }
  };
  const answer = async (value) => {
    if (busy) return;
    setBusy(true);
    const ok = await onAnswer(value);
    if (!ok && status.hidden) { setBusy(false); refreshValidity(); }
  };
  let refreshValidity = () => {};
  const status = el.querySelector(".ask-submit-status");
  el._setSubmission = (message) => {
    status.hidden = !message;
    setText(status, message);
    if (message) setBusy(true);
  };

  const btn = (label, cls, fn, aria) => {
    const b = h(`<button type="button" class="btn small ${cls}"></button>`);
    b.textContent = label;
    if (aria) b.setAttribute("aria-label", aria);
    b.addEventListener("click", fn);
    return b;
  };
  const pre = (text, cls = "") => {
    const x = h(`<pre class="ask-pre ${cls}"></pre>`);
    x.textContent = text;
    return x;
  };
  const note = (text, cls = "ask-desc") => {
    const x = h(`<div class="${cls}"></div>`);
    x.textContent = text;
    return x;
  };
  // A reason box behind a button ("Deny" -> optional reason, "Revise" -> what to change).
  const reasonFlow = ({ openLabel, openCls, placeholder, sendLabel, required, build }) => {
    const open = btn(openLabel, openCls, () => {
      actions.hidden = true;
      box.hidden = false;
      ta.focus();
    });
    const box = h(`<div class="ask-reason" hidden><textarea rows="3"></textarea><div class="ask-actions"></div></div>`);
    const ta = box.querySelector("textarea");
    ta.placeholder = placeholder;
    ta.setAttribute("aria-label", placeholder);
    const send = btn(sendLabel, openCls === "danger" ? "danger-fill" : "primary", () => answer(build(ta.value.trim())));
    const cancel = btn("Cancel", "", () => { box.hidden = true; actions.hidden = false; open.focus(); });
    const sync = () => { if (!busy) send.disabled = required && !ta.value.trim(); };
    ta.addEventListener("input", sync);
    sync();
    box.querySelector(".ask-actions").append(cancel, send);
    el.appendChild(box);
    return open;
  };

  if (rateLimit) {
    const { question, options: [switchModel, keep, hide] } = input.questions[0];
    body.append(note(input.message));
    const choose = ({ label }, cls) => btn(label, cls, () => answer({ answers: { [question]: label } }));
    actions.append(choose(keep, "accent"), choose(switchModel, ""), choose(hide, ""));
    return el;
  }

  if (replacingGoal) {
    const { question, options: [replace, cancel] } = input.questions[0];
    body.append(note("New objective"), pre(input.objective));
    const choose = (label) => answer({ answers: { [question]: label } });
    actions.append(btn(cancel.label, "", () => choose(cancel.label)), btn(replace.label, "accent", () => choose(replace.label)));
    return el;
  }

  if (kind === "plan") {
    el.classList.add("plan");
    const planText = String(input.plan || "The agent did not include the plan text.");
    const md = h(`<div class="ask-plan md"></div>`);
    renderMarkdown(md, planText);
    md.dataset.sig = `${markdownReady()}`;
    el._repaintMarkdown = () => {
      if (md.dataset.sig === `${markdownReady()}`) return;
      renderMarkdown(md, planText); md.dataset.sig = `${markdownReady()}`;
    };
    body.appendChild(md);
    const revise = reasonFlow({
      openLabel: "Revise…", openCls: "", placeholder: "What should change in the plan?", sendLabel: "Send revision",
      required: true, build: (message) => ({ approve: false, message }),
    });
    // Copy the plan's Markdown as the agent wrote it.
    const copyButton = () => {
      const b = h(`<button type="button" class="btn small ask-expand">${icon("copy")}<span>Copy</span></button>`);
      b.setAttribute("aria-label", "Copy the plan");
      b.addEventListener("click", async () => { if (await copyText(planText)) toast("Plan copied"); });
      return b;
    };
    // The whole plan in a large reader, with the same two answers.
    const expand = h(`<button type="button" class="btn small ask-expand">${icon("expand")}<span>Expand</span></button>`);
    expand.setAttribute("aria-label", "Read the full plan");
    expand.addEventListener("click", () => {
      const sheet = openSheet({ title: "Plan", className: "plan-sheet" });
      sheet.dlg.querySelector(".add-head h3").after(copyButton());
      const full = h(`<div class="plan-read md"></div>`);
      renderMarkdown(full, planText);
      if (!markdownReady()) loadMarkdown().then(() => {
        if (sheet.dlg.open && markdownReady()) renderMarkdown(full, planText);
      });
      const bar = h(`<div class="ask-actions"></div>`);
      bar.append(
        btn("Revise…", "", () => { sheet.close(); revise.click(); }),
        btn("Approve", "accent", () => { sheet.close(); answer({ approve: true }); }, "Approve the plan"),
      );
      sheet.body.append(full, bar);
    });
    el.querySelector(".ask-head").append(copyButton(), expand);
    actions.append(revise, btn("Approve", "accent", () => answer({ approve: true }), "Approve the plan"));
    return el;
  }

  if (kind === "question") {
    el.classList.add("question");
    const questions = Array.isArray(input.questions) ? input.questions : [];
    const safeId = String(ask.id || "ask").replace(/[^a-zA-Z0-9_-]/g, "");
    const states = questions.map((q, i) => {
      const multi = !!q.multiSelect;
      const type = multi ? "checkbox" : "radio";
      const name = `ask-${safeId}-${i}`;
      const field = h(`<fieldset class="ask-q"><legend><span class="ask-q-head"></span><span class="ask-q-text"></span></legend><div class="ask-opts"></div></fieldset>`);
      setText(field.querySelector(".ask-q-head"), q.header || "");
      field.querySelector(".ask-q-head").hidden = !q.header;
      renderQuestion(field.querySelector(".ask-q-text"), q.question);
      const opts = field.querySelector(".ask-opts");
      const options = Array.isArray(q.options) ? q.options : [];
      const otherText = h(`<input type="text" class="ask-other-text" placeholder="Type your answer" enterkeyhint="send">`);
      otherText.setAttribute("aria-label", "Your answer");
      otherText.addEventListener("input", () => refreshValidity());
      body.appendChild(field);
      if (!options.length) {
        opts.appendChild(otherText);
        return { q, value: () => otherText.value.trim() || null };
      }
      const choices = h(`<div class="ask-choices"></div>`);
      opts.append(choices, otherText);
      for (const o of options) {
        const row = h(`<label class="ask-opt"><input type="${type}" name="${name}"><span class="ask-opt-t"><b></b><small></small></span></label>`);
        row.querySelector("input").value = o.label || "";
        setText(row.querySelector("b"), o.label || "");
        const d = row.querySelector("small");
        setText(d, o.description || ""); d.hidden = !o.description;
        choices.appendChild(row);
      }
      const other = h(`<label class="ask-opt ask-opt-other"><input type="${type}" name="${name}" data-other="1"><span class="ask-opt-t"><b>Other…</b></span></label>`);
      otherText.hidden = true;
      choices.appendChild(other);
      // Claude's options can carry a preview (a mockup, a snippet). As in its
      // dialog, the card shows the picked option's, the first one's until then.
      const withPreview = options.filter((o) => typeof o?.preview === "string" && o.preview);
      const previewName = withPreview.length ? note("", "ask-more") : null;
      const previewBox = withPreview.length ? pre("", "mono") : null;
      if (previewBox) field.append(previewName, previewBox);
      const paintPreview = () => {
        if (!previewBox) return;
        const picked = [...field.querySelectorAll("input:checked")].map((x) => x.value);
        const shown = withPreview.find((o) => picked.includes(o.label)) || withPreview[0];
        setText(previewName, `Preview: ${shown.label}`);
        if (previewBox.textContent !== shown.preview) previewBox.textContent = shown.preview;
      };
      paintPreview();
      field.addEventListener("change", () => {
        const otherOn = other.querySelector("input").checked;
        otherText.hidden = !otherOn;
        if (otherOn && document.activeElement !== otherText) otherText.focus();
        paintPreview();
        refreshValidity();
      });
      const value = () => {
        const checked = [...field.querySelectorAll("input:checked")];
        const labels = checked.filter((x) => !x.dataset.other).map((x) => x.value);
        const own = checked.some((x) => x.dataset.other) ? otherText.value.trim() : "";
        if (multi) { const all = own ? [...labels, own] : labels; return all.length ? all : null; }
        return own || labels[0] || null;
      };
      return { q, value };
    });
    const submit = btn("Submit", "accent", () => {
      const answers = {};
      for (const st of states) answers[st.q.question || ""] = st.value();
      answer({ answers });
    }, "Submit answers");
    refreshValidity = () => { if (!busy) submit.disabled = !states.every((st) => st.value() != null); };
    refreshValidity();
    actions.append(submit);
    body.addEventListener("keydown", (e) => {
      if (!e.target.matches(".ask-other-text, .ask-opt input[type=radio]:checked") || e.key !== "Enter" || e.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      if (!e.repeat) submit.click();
    });
    return el;
  }

  // Permission
  if (tool === "Bash") {
    if (input.description) body.appendChild(note(String(input.description)));
    body.appendChild(pre(String(input.command || ""), "mono"));
    if (ask.canReview) body.appendChild(permissionReview(ws, run, ask));
  } else if ((tool === "Edit" || tool === "MultiEdit") && input.file_path) {
    body.appendChild(note(String(input.file_path), "ask-path"));
    const edits = Array.isArray(input.edits) ? input.edits : [{ old_string: input.old_string, new_string: input.new_string }];
    const diff = h(`<pre class="ask-pre ask-diff"></pre>`);
    let shown = 0, extra = 0;
    for (const e of edits) {
      for (const [sign, text] of [["-", e.old_string], ["+", e.new_string]]) {
        for (const line of String(text ?? "").split("\n")) {
          if (shown >= ASK_DIFF_LINES) { extra += 1; continue; }
          const span = document.createElement("span");
          span.className = sign === "-" ? "del" : "add";
          span.textContent = `${sign} ${line}\n`;
          diff.appendChild(span); shown += 1;
        }
      }
    }
    body.appendChild(diff);
    if (extra) body.appendChild(note(`${extra} more lines`, "ask-more"));
  } else if (tool === "Write" && input.file_path) {
    body.appendChild(note(String(input.file_path), "ask-path"));
    const lines = String(input.content ?? "").split("\n");
    body.appendChild(pre(lines.slice(0, ASK_WRITE_LINES).join("\n"), "mono"));
    if (lines.length > ASK_WRITE_LINES) body.appendChild(note(`${lines.length - ASK_WRITE_LINES} more lines`, "ask-more"));
  } else {
    let json = "";
    try { json = JSON.stringify(input, null, 2); } catch { json = String(input); }
    body.appendChild(pre(json.length > 4000 ? `${json.slice(0, 4000)}\n…` : json, "mono"));
  }
  const suggestions = Array.isArray(ask.suggestions) ? ask.suggestions : [];
  actions.append(reasonFlow({
    openLabel: "Deny", openCls: "danger", placeholder: "Tell the agent why, or what to do instead (optional)", sendLabel: "Deny",
    required: false, build: (message) => (message ? { behavior: "deny", message } : { behavior: "deny" }),
  }));
  if (suggestions.length) actions.append(btn("Allow always", "", () => answer({ behavior: "allow", always: true }), `Always allow ${tool}`));
  actions.append(btn("Allow", "accent", () => answer({ behavior: "allow" }), `Allow ${tool}`));
  return el;
}

const OUT_LIMIT = 2400;

function AgentScreen(ws, run, { member = null, onClose = null, onRenameThread = null, onOpenEditor = null, allAgents = false, placeholder = null } = {}) {
  loadMarkdown();
  // `member`: a teammate's agent (team.js), read only. No composer, prompts,
  // terminal or actions, and its transcript comes through the team route.
  const ro = !!member;
  const key = ro ? `team|${member}|${ws}|${run}` : `${ws}|${run}`;
  const agentNow = () => (ro ? teamAgent(member, ws, run)?.agent : findAgent(ws, run)) || null;
  if (agentPanelCounted !== key) {
    agentPanelCounted = key;
    track("agent_panel_opened", { layout: isDesktop() ? "desktop" : "phone" });
  }
  const el = h(`<section class="screen">
    <header class="topbar agent-bar">
      <a class="icon-btn back" aria-label="Back to project">${icon("back")}</a>
      <div class="titles"><div class="title-row"><div class="title"></div><span class="title-project" hidden></span></div>
        <div class="subtitle"><span class="dot"></span><span class="st" role="status"></span><button type="button" class="st-action" hidden></button></div></div>
      <button type="button" class="icon-btn lock-toggle" hidden aria-pressed="false"></button>
      <button type="button" class="icon-btn more" aria-label="Agent actions" aria-haspopup="menu">${icon("more")}</button>
    </header>
    <div class="chat-wrap">
      <div class="scroller has-composer"><div class="chat" role="log" aria-label="Conversation"><div class="earlier-bar" hidden><button type="button" class="load-earlier">Load earlier messages</button><span class="earlier-start">Start of the conversation</span></div><div class="msgs"></div><div class="typing" hidden aria-label="Agent is working"><i></i><i></i><i></i></div></div></div>
      <button type="button" class="new-pill">${icon("down")}<span>New messages</span></button>
    </div></section>`);
  const bar = el.querySelector(".topbar");
  // The title renames the agent in place: click it, or Enter on it.
  // `allAgents`: the "All agents" chat (all-agents.js), always named that.
  const titleEl = el.querySelector(".title");
  if (!ro && !allAgents) {
    titleEl.tabIndex = 0;
    titleEl.setAttribute("role", "button");
    titleEl.title = "Rename";
    const startRename = () => {
      const a = agentNow();
      if (!a || a.pending || isRenaming(titleEl)) return;
      editInPlace(titleEl, {
        value: a.title || "",
        label: "Agent name",
        onSave: (text) => renameAgent({ ws, run, find: agentNow, title: text, repaint: updateScreen }),
        onEnd: (byKey) => { if (byKey) titleEl.focus({ preventScroll: true }); },
      });
    };
    titleEl.addEventListener("click", startRename);
    titleEl.addEventListener("keydown", (e) => {
      if (e.target === titleEl && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); startRename(); }
    });
  }
  // This pane's speed and context line (agent-stats.js), from the transcript.
  const agentStats = AgentStats(el.querySelector(".subtitle"));
  // The standing goal `/goal` set, after the speed (goal-chip.js).
  const goalChip = GoalChip(el.querySelector(".subtitle"));
  const scroller = el.querySelector(".scroller");
  const msgsEl = el.querySelector(".msgs");
  const images = ro ? null : toolImages(ws, run);
  const typing = el.querySelector(".typing");
  const pill = el.querySelector(".new-pill");
  const back = el.querySelector(".back");
  const backTo = ro ? teamPath() : allAgents ? "/app" : projectPath(ws);
  back.href = backTo;
  back.setAttribute("aria-label", ro ? "Back to team" : allAgents ? "Back to projects" : "Back to project");
  back.addEventListener("click", (e) => { e.preventDefault(); goBack(backTo); });
  if (ro) el.querySelector(".more").hidden = true;
  else if (allAgents) {
    // Its project is hidden and holds no work: no files or canvas.
    bar.append(h(`<a class="icon-btn" href="${ALL_PATH}/new" data-link aria-label="New chat" title="New chat">${icon("plus")}</a>`), feedbackButton({ compact: true }));
  } else bar.append(canvasButton({ ws, run, findAgent }), filesButton({ ws, run, findAgent, onOpenEditor }), notesButton({ ws, run, findAgent }), feedbackButton({ compact: true }));
  // Another chat beside this one, on a computer with room for two (desktop.css).
  if (desktop && !ro && !allAgents && !onClose) {
    const besideBtn = h(`<button type="button" class="icon-btn tb-beside" aria-label="Open another chat side by side" title="Open another chat side by side">${icon("split")}</button>`);
    besideBtn.addEventListener("click", () => pickBeside({ ws, run }));
    bar.appendChild(besideBtn);
  }
  // The right of two panes: history belongs to the left one, so it closes instead.
  if (onClose) {
    back.hidden = true;
    const closeBtn = h(`<button type="button" class="icon-btn pane-close" aria-label="Close this pane" title="Close">${icon("x")}</button>`);
    closeBtn.addEventListener("click", onClose);
    bar.appendChild(closeBtn);
  }
  const missionDeck = allAgents && !ro ? MissionControlDeck({ store, navigate, mode: "chat" }) : null;
  if (missionDeck) bar.after(missionDeck.el);
  topbarScrollShadow(scroller, bar);

  const composer = createComposer({
    placeholder: placeholder ?? (allAgents ? "Message all your agents" : "Message the agent"),
    draftKey: `msg:${key}`,
    hint: coarse ? "" : "Enter to send · Shift+Enter for a new line",
    attachments: true,
    onSubmit: async (text, files, interrupt) => {
      find?.close({ restore: false });
      const message = quoteReply?.wrap(text) ?? text;
      const sizeError = chatMessageSizeError(message);
      if (sizeError) { toast(sizeError, { error: true }); return false; }
      // A deep link can show the transcript before the home state arrives.
      if (!pendingHome && !ro && !store.signedOut) await refreshState();
      return send(message, files, null, interrupt);
    },
    onResize: (grew) => followComposer(grew),
  });
  // With the sidebar (DesktopShell), Alt+[ and Alt+] step between agents. The
  // hint says so when the pane has room for it (desktop.css .c-steps).
  if (!coarse && isDesktop() && !placeholder) {
    const alt = /Mac/.test(navigator.platform) ? "Option" : "Alt";
    composer.el.querySelector(".c-hint").append(h(`<span class="c-steps">· ${alt}+[ and ${alt}+] for other agents</span>`));
  }
  if (!ro) el._composerDrop = composer;
  el.querySelector(".chat-wrap").after(composer.el);
  // The model and effort this chat runs on, and switching them (model-picker.js).
  const chatTools = h(`<div class="c-tools"></div>`);
  composer.el.querySelector("form").before(chatTools);
  const chatModel = ro ? null : mountChatModelControl(chatTools, { workspace: ws, run, agent: agentNow });
  // Claude Code's suggested next prompt: dim in the empty box, Tab or the chip fills it (prompt-suggest.js).
  const suggestion = ro ? null : mountPromptSuggestion(composer, { chipSlot: chatTools });
  // Context left and where the backend compacts, at the row's end
  // (context-meter.js). Its Compact now sends /compact like the composer would.
  const contextMeter = ContextMeter(chatTools, { onCompact: () => send("/compact") });
  const threadOpts = !ro && !allAgents ? {
    ws,
    run,
    findProject,
    findAgent,
    branchAgent,
  } : null;
  const startThread = threadOpts
    ? (quote = "", directText = "") => void startConversationThread({ ...threadOpts, quote, directText })
    : null;
  // Edit on any prompt: rewinds the conversation to it, in place (chat-edit.js).
  // Highlight to reply: Reply quotes above the prompt; Thread starts a side thread (quote-reply.js).
  const quoteReply = ro ? null : mountQuoteReply({ chat: msgsEl, scroller, composer, startThread });
  // Cmd/Ctrl+Shift+Enter sends the current draft straight into a new side thread.
  if (startThread) {
    composer.textarea.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && e.shiftKey && (e.metaKey || e.ctrlKey) && !e.isComposing) {
        const raw = composer.textarea.value.trim();
        if (!raw) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        const wrapped = quoteReply?.wrap(raw) ?? raw;
        composer.textarea.value = "";
        composer.textarea.dispatchEvent(new Event("input", { bubbles: true }));
        startThread("", wrapped);
      }
    }, true);
    // Delegated click handler for hover "Reply in thread" pills on messages.
    msgsEl.addEventListener("click", (e) => {
      const btn = e.target.closest(".msg-thread-btn");
      if (!btn) return;
      e.stopPropagation();
      const msgEl = btn.closest(".msg");
      const bodyEl = msgEl?.querySelector(":scope > .md, :scope > .bubble");
      const snippet = (bodyEl?.innerText || "").trim().slice(0, 320);
      feel("thread");
      startThread(snippet);
    });
  }
  // File paths in messages open beside the chat (file-link.js); not in a teammate's agent.
  // So do the files its tool cards name (tool-files.js).
  const fileLinks = !ro;
  const chatMarkdown = { fileRefs: fileLinks };
  if (!ro) mountFileRefs(msgsEl, { ws, run });
  const editAction = chatEdit({ workspace: ws, run, agent: agentNow, readOnly: ro, onSent: (text, files, requestId, messageId) => { showEdit(text, files, requestId, messageId); loadTranscript({ replace: true }); }, onReply: quoteReply && ((text) => quoteReply.reply(text, "you")) });
  // The prompts it goes on, as of the last paint.
  let chatEdits = [];
  // Read only: whose agent this is, where the composer would be.
  const roBar = ro ? h(`<div class="composer ro-bar" role="note"><div class="rb-in"><span class="rb-ic">${icon("eye")}</span><span class="rb-text"><span class="rb-t"></span><span class="rb-s"></span></span></div></div>`) : null;
  if (ro) {
    composer.el.hidden = true;
    composer.el.after(roBar);
  }
  const paintRoBar = () => {
    if (!ro) return;
    const m = teamAgent(member, ws, run)?.member;
    setText(roBar.querySelector(".rb-t"), `${m ? memberName(m) : "A teammate"}'s agent · Read only`);
    setText(roBar.querySelector(".rb-s"), `You can read along. Only ${m ? firstName(m) : "they"} can message it, answer it or change it.`);
  };

  // Closed on another device (or in another tab): the project lists it under
  // Show closed and no longer among its agents. The conversation stays
  // readable, polling stops, and the composer gives way to what happened,
  // with Reopen while the chat is kept. `goneError`: its transcript failed
  // while the state listed it nowhere, so it is not kept any more.
  const canClose = !ro && !allAgents;
  let closedNow = null;
  let goneError = null;
  let reopeningClosed = false;
  const closedBar = canClose ? h(`<div class="composer ro-bar closed-bar" role="status" hidden><div class="rb-in"><span class="rb-ic">${icon("trash")}</span><span class="rb-text"><span class="rb-t"></span><span class="rb-s"></span></span><button type="button" class="btn small cb-reopen">Reopen</button></div></div>`) : null;
  if (closedBar) {
    composer.el.after(closedBar);
    closedBar.querySelector(".cb-reopen").addEventListener("click", async () => {
      if (reopeningClosed || !closedNow?.kept) return;
      reopeningClosed = true;
      paintClosedChat();
      if (!await reopenChat(ws, closedNow.kept)) { reopeningClosed = false; paintClosedChat(); }
    });
  }
  function closedState() {
    const p = canClose ? findProject(ws) : null;
    if (!p?.agents || p.agents.some((a) => a.id === run)) return null;
    const kept = (p.closed || []).find((c) => c.id === run);
    return kept ? { kept } : goneError ? { kept: null } : null;
  }
  function paintClosedChat() {
    if (!closedBar) return;
    const was = !!closedNow;
    closedNow = closedState();
    const closed = !!closedNow;
    if (!closed) { goneError = null; reopeningClosed = false; }
    closedBar.hidden = !closed;
    composer.el.hidden = closed;
    askSlot.hidden = closed;
    el.querySelector(".more").hidden = closed;
    tray?.pause(closed);
    runningStrip.pause(closed);
    if (was && !closed) void loadTranscript({ replace: true });
    if (!closed) return;
    find?.close({ restore: false });
    const kept = closedNow.kept;
    setText(closedBar.querySelector(".rb-t"), "This chat was closed");
    setText(closedBar.querySelector(".rb-s"), kept ? "It's kept a day under Show closed. Reopen it to keep going." : "It's no longer kept, so it can't be reopened.");
    const reopen = closedBar.querySelector(".cb-reopen");
    reopen.hidden = !kept;
    reopen.disabled = reopeningClosed;
    setText(reopen, reopeningClosed ? "Reopening" : "Reopen");
  }
  // A transcript read that failed for a chat the state lists nowhere among
  // its agents: closed, which the chat says in place, with no toast.
  function closedRead(err) {
    const p = canClose ? findProject(ws) : null;
    if (!p?.agents || p.agents.some((a) => a.id === run)) return false;
    goneError = err.message;
    if (!store.transcripts.has(key)) store.transcripts.set(key, { messages: [], error: "This chat was closed, so its conversation can't be shown." });
    void refreshState();
    return true;
  }

  // Your own agent: private hides it from teammates (team.ts). Shown once
  // you are in an org, since before that nobody else could see it anyway.
  const lockBtn = el.querySelector(".lock-toggle");
  const paintLock = () => {
    const a = agentNow();
    // The "All agents" chat is never shown to teammates (server.ts homeProjects).
    const show = !ro && !allAgents && hasTeam(store.state) && !!a && !a.pending;
    lockBtn.hidden = !show;
    if (!show) return;
    const priv = a.visibility === "private";
    const sig = String(priv);
    if (lockBtn.dataset.sig === sig) return;
    lockBtn.dataset.sig = sig;
    lockBtn.innerHTML = icon(priv ? "lock" : "unlock");
    lockBtn.classList.toggle("on", priv);
    lockBtn.setAttribute("aria-pressed", String(priv));
    lockBtn.setAttribute("aria-label", priv ? "Private: only you can see this agent. Share it with your team" : "Your team can see this agent. Make it private");
    lockBtn.title = priv ? "Private. Only you can see it" : "Visible to your team. Click to make it private";
  };
  lockBtn.addEventListener("click", async () => {
    const a = agentNow();
    if (!a || lockBtn.disabled) return;
    const next = a.visibility === "private" ? "team" : "private";
    lockBtn.disabled = true;
    try {
      await api("/api/app/visibility", { method: "POST", body: { workspace: ws, run, visibility: next } });
      a.visibility = next;
      triggerHaptic();
      toast(next === "private" ? "Private. Teammates see only its status" : "Your team can see this agent again");
      paintLock();
      refreshState();
    } catch (err) { if (err.status !== 401) toast(err.message, { error: true }); }
    finally { lockBtn.disabled = false; }
  });

  // Pinned above the composer: the oldest prompt the agent is blocked on.
  const askSlot = h(`<div class="ask-slot"></div>`);
  composer.el.before(askSlot);
  // Above it: every subagent and teammate the agent started (subagent-tray.js),
  // opened by its button left of the message bar.
  const tray = ro ? null : mountSubagentTray({
    workspace: ws,
    run,
    isWorking: () => {
      const st = agentNow()?.status;
      return st === "running" || !!statusOf(st).live;
    },
  });
  // Between them: the commands and background tasks running now (running-strip.js).
  const runningStrip = mountRunningStrip(ro || allAgents ? {} : { workspaceId: ws, runId: run, openMonitor: (id) => navigate(monitorPath(id)) });
  askSlot.before(runningStrip.el);
  if (tray) {
    runningStrip.el.before(tray.el);
    mountFileRefs(tray.el, { ws, run });
    const form = composer.el.querySelector("form");
    const row = h(`<div class="c-row"></div>`);
    form.before(row);
    row.append(tray.button, form);
  }
  let askCard = null;
  let localAnswerSubmission = null;
  let lastAnswerSubmission = null;
  function paintAsk() {
    if (ro) return;
    const agent = agentNow();
    const confirmed = agent?.answerSubmission;
    if (localAnswerSubmission && confirmed?.askId === localAnswerSubmission.askId) localAnswerSubmission = null;
    const submission = localAnswerSubmission || confirmed;
    if (submission?.status === "delivered") {
      answeredAsks.add(submission.askId);
      if (lastAnswerSubmission?.askId === submission.askId && lastAnswerSubmission?.status === "queued") toast("Answer submitted");
    }
    lastAnswerSubmission = submission;
    const asks = pendingAsks(agent);
    const ask = asks[0];
    const tracksSubmission = submission && (!ask || submission.askId === ask.id);
    const message = tracksSubmission && (submission.status === "queued" ? "Answer queued" : submission.error);
    if (!ask) {
      if (message) {
        const id = `answer:${submission.askId}`;
        if (askCard?._askId !== id) {
          askCard?.remove();
          askCard = h(`<div class="ask-card ask-desc" role="status"></div>`);
          askCard._askId = id;
          askSlot.appendChild(askCard);
        }
        setText(askCard, message);
        return;
      }
      if (agent?.backend === "antigravity" && agent.reason === "permission" && !agent.stale) {
        const id = `antigravity-permission:${agent.remoteUrl || ""}`;
        if (askCard?._askId === id) return;
        askCard?.remove();
        askCard = h(`<section class="ask-card" role="region" aria-label="Antigravity permission request"><div class="ask-head"><span class="ask-icon" aria-hidden="true">${icon("lock")}</span><strong class="ask-title">Antigravity needs approval</strong></div><div class="ask-desc"></div><div class="ask-actions"><button type="button" class="btn accent"></button></div></section>`);
        askCard._askId = id;
        const remote = agent.remoteUrl;
        const dashboard = remote === "https://antigravity.google.com";
        setText(askCard.querySelector(".ask-desc"), remote ? "Review the request in Antigravity Remote Control." : "Respond in the Antigravity CLI on the machine running this agent.");
        const review = askCard.querySelector("button");
        setText(review, dashboard ? "Open Antigravity" : remote ? "Review in Antigravity" : "View terminal");
        review.addEventListener("click", () => remote ? openExternal(remote) : setTerm(true));
        askSlot.appendChild(askCard);
      } else if (askCard) {
        askCard.remove();
        askCard = null;
      }
      return;
    }
    if (askCard?._askId !== ask.id) {
      askCard?.remove();
      askCard = createAskCard(ask, { ws, run, onAnswer: (answer) => answerAsk(ask, answer) });
      askCard._askId = ask.id;
      askSlot.appendChild(askCard);
    }
    askCard._repaintMarkdown?.();
    askCard._setSubmission(message || "");
    setText(askCard.querySelector(".ask-count"), asks.length > 1 ? `1 of ${asks.length}` : "");
  }
  // A refused message's "Go to prompt": the card above the composer, brought
  // into view with its first control focused.
  function showAsk() {
    if (!askCard) return;
    askCard.scrollIntoView({ block: "nearest" });
    askCard.classList.remove("flash");
    void askCard.offsetWidth;
    askCard.classList.add("flash");
    askCard.querySelector("button, textarea, input")?.focus({ preventScroll: true });
  }
  async function answerAsk(ask, answer) {
    try {
      const submission = await api("/api/app/answer", { method: "POST", body: { workspace: ws, run, ask: ask.id, answer } });
      if (submission?.askId === ask.id) localAnswerSubmission = submission;
      else answeredAsks.add(ask.id);
      triggerHaptic();
      paint();
      refreshState();
      setTimeout(() => loadTranscript({ replace: true }), 800);
      return true;
    } catch (err) {
      if (err.status !== 401) toast(err.message, { error: true });
      return false;
    }
  }

  // Interrupt: Esc into the agent's terminal, like pressing Esc at the
  // dashboard. The agent stays alive (unlike "Stop agent" in the menu).
  let interruptedAt = 0;
  let plainInterrupt = false;
  const interruptBtn = h(`<button type="button" class="interrupt" aria-label="Interrupt the agent" title="Interrupt" hidden>${icon("stop")}</button>`);
  const interruptSendBtn = h(`<button type="submit" class="interrupt-send" hidden>${icon("stop")}<span>Interrupt &amp; send</span></button>`);
  if (!coarse) {
    interruptSendBtn.title = /Mac/.test(navigator.platform) ? "Interrupt and send (⌘⇧Enter)" : "Interrupt and send (Ctrl+Shift+Enter)";
    interruptSendBtn.setAttribute("aria-keyshortcuts", /Mac/.test(navigator.platform) ? "Meta+Shift+Enter" : "Control+Shift+Enter");
  }
  // Keep Send first in the form's implicit submit order; CSS keeps `.send` at the right edge.
  composer.el.querySelector(".send").before(interruptBtn);
  composer.el.querySelector(".send").after(interruptSendBtn);
  interruptBtn.addEventListener("click", async () => {
    if (interruptBtn.disabled) return;
    interruptBtn.disabled = true;
    interruptedAt = Date.now();
    plainInterrupt = true;
    paint({ hold: true });
    triggerHaptic();
    try {
      await api("/api/app/keys", { method: "POST", body: { workspace: ws, run, keys: "esc" } });
      toast("Interrupted");
      setTimeout(() => { loadTranscript({ replace: true }); refreshState(); }, 600);
    } catch (err) {
      interruptedAt = 0;
      plainInterrupt = false;
      interruptBtn.disabled = false;
      paint({ hold: true });
      if (err.status !== 401) toast(err.message, { error: true });
    } finally {
      if (!interruptedAt) interruptBtn.disabled = false;
    }
  });
  const isRunning = (status) => status === "running" || !!statusOf(status).live;
  // The app's state is polled fast while this agent works or waits on an
  // answer, and for a while after a message goes, until the agent is seen
  // working (pollSoon, noteState).
  let boostUntil = 0;
  let lastSentAt = 0;
  const fastPoll = () => {
    const a = agentNow();
    const tStatus = store.transcripts.get(key)?.status;
    return (!!a && (isRunning(a.status) || pendingAsks(a).length > 0)) || isRunning(tStatus) || Date.now() < boostUntil;
  };
  if (!ro) fastPolls.add(fastPoll);
  if (!ro) pollState();
  // In view, it is read: no unread dot for it (notifyNewNeeds).
  const chatEntry = { key, el };
  if (!ro) mountedChats.add(chatEntry);

  const btwTarget = {
    ws,
    run,
    findAgent,
    onPromote: (text) => composer.restore(composer.textarea.value ? `${composer.textarea.value}\n\n${text}` : text),
  };
  const diffTarget = {
    ws,
    run,
    findAgent,
    onSendReview: (text) => { void send(text); },
    onInsertReview: (text) => composer.restore(composer.textarea.value ? `${composer.textarea.value}\n\n${text}` : text),
  };
  const statusAction = el.querySelector(".st-action");
  statusAction.addEventListener("click", () => {
    const agent = agentNow();
    if (pendingAsks(agent).length) showAsk();
    else if (canMergeChanges(agent) || ["conflict", "not-in-trunk"].includes(agent?.reason)) void openDiffPanel(diffTarget);
    else composer.textarea.focus();
  });
  const previewTarget = {
    ws,
    run,
    findAgent,
    onQuotePreview: (text) => composer.restore(composer.textarea.value ? `${composer.textarea.value}\n\n${text}` : text),
  };
  const agentPreviewBtn = !ro && !allAgents ? previewButton(previewTarget) : null;
  const threadsBtn = threadOpts ? threadsButton(threadOpts) : null;
  if (!ro && !allAgents) {
    bar.querySelector(".cv-toggle")?.before(agentPreviewBtn, diffButton(diffTarget));
    bar.querySelector(".nt-toggle")?.before(threadsBtn, btwButton(btwTarget));
  }

  // `/`: what the agent's own CLI offers there (slash-menu.js).
  if (!ro) mountSlashMenu(composer, {
    workspace: ws,
    run,
    agent: agentNow,
    modelControl: chatModel,
    openTerminal: () => setTerm(true),
    openBtw: (question) => void openBtw(btwTarget, question),
    openDiff: allAgents ? null : () => void openDiffPanel(diffTarget),
    openGuide: allAgents ? null : () => void openDiffGuide(diffTarget),
    openPreview: allAgents ? null : () => void openPreviewPanel(previewTarget),
    openTriage: () => openNeedsDeck({ store, navigate }),
    openBranch: allAgents ? null : (text = "") => branchAgent({ ws, run, title: agentNow()?.title, backend: agentNow()?.backend, initialText: text }),
    openThread: startThread ? (text = "") => startThread("", text) : null,
  });

  // The agent's terminal: the right-hand panel (terminal-panel.js), opened
  // from the Cmd+K palette, the More menu, `/` commands and Ctrl+`.
  const termTarget = { ws, run, findAgent };
  const setTerm = (on) => { void setTerminal(termTarget, on); };

  let atBottom = true;
  let firstPaint = true;
  let lastCount = 0;
  // When the running compaction's card last left (compaction.js).
  let compactEndedAt = 0;
  const isAtBottom = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 72;
  const toBottom = (smooth) => scroller.scrollTo({ top: scroller.scrollHeight, behavior: smooth ? "smooth" : "auto" });
  // The items on screen now and where each one is: a paint puts the first
  // one it keeps back in its place.
  function onScreen() {
    const box = scroller.getBoundingClientRect();
    const seen = [];
    for (const node of msgsEl.children) {
      const r = node.getBoundingClientRect();
      if (r.top >= box.bottom) break;
      if (r.bottom > box.top) seen.push({ node, top: r.top });
    }
    return seen;
  }
  // A new line in the composer raises the bottom of the chat. At the bottom,
  // the conversation rises with it. Scrolling it up by the line did that, but
  // WebKit (the Mac app, iPhone) paints a scroll a frame apart from the layout
  // change it answers (webkit.org/b/261692), so every wrap, Shift+Enter or
  // deleted line bounced the chat. The chat's top margin takes the line
  // instead, in the same layout as the composer, and the scroll stays put.
  // Scrolled up, nothing moves. `lift` is the margin taken, hiding that much
  // of the conversation's start; a shorter composer gives it back. One that
  // grew while you were scrolled up has none to give back, and the scroll
  // takes the line as before.
  const chatEl = el.querySelector(".chat");
  let lift = 0;
  const setLift = (px) => {
    lift = px;
    chatEl.style.marginTop = px ? `${-px}px` : "";
  };
  // Runs while the page is laid out with the taller composer (fitTextarea):
  // the chat can only follow by as much as it overflows.
  function followComposer(grew) {
    if (!atBottom) return;
    const room = scroller.scrollHeight - scroller.clientHeight;
    setLift(Math.max(0, lift + Math.sign(grew) * Math.min(Math.abs(grew), room)));
  }
  scroller.addEventListener("scroll", () => {
    atBottom = isAtBottom();
    if (atBottom) pill.classList.remove("show");
    // Scrolled to the very top: show the start the lift hid.
    if (lift > 0 && scroller.scrollTop <= 0) setLift(0);
  }, { passive: true });
  pill.addEventListener("click", () => { toBottom(true); pill.classList.remove("show"); });
  if (!coarse) {
    pill.title = `Newest message (${/Mac/.test(navigator.platform) ? "Option" : "Alt"}+B)`;
    pill.setAttribute("aria-keyshortcuts", "Alt+B");
  }

  // Alt+V and Alt+B, as on the dashboard. Alt+V puts the start of your own
  // message above the top of the view at the top, so each press goes one
  // exchange further back, question first with its answer below; from the
  // first of yours shown, the page before it loads first. Alt+B
  // goes to the newest and follows it again. Jumps are instant, so a press
  // always starts where the last one landed, and they set atBottom at once,
  // so a paint before the scroll event cannot pull the chat back down.
  const MSG_MARGIN = 10;
  // The newest press: a later one drops an Alt+V still waiting on a page.
  let press = 0;
  function messageAbove() {
    const line = scroller.getBoundingClientRect().top + MSG_MARGIN - 2;
    let found = null;
    for (const node of msgsEl.querySelectorAll(":scope > .msg.user")) {
      if (node.getBoundingClientRect().top >= line) break;
      found = node;
    }
    return found;
  }
  async function previousMessage() {
    const mine = ++press;
    let node = messageAbove();
    if (!node) {
      const e = store.earlier.get(key);
      if (e?.loading) return;
      if (e ? e.cursor : store.transcripts.get(key)?.earlier) {
        await loadEarlier();
        if (destroyed || mine !== press) return;
        node = messageAbove();
      }
    }
    if (node) scroller.scrollTop += node.getBoundingClientRect().top - scroller.getBoundingClientRect().top - MSG_MARGIN;
    else scroller.scrollTop = 0;
    atBottom = isAtBottom();
  }
  function newestMessage() {
    press += 1;
    toBottom(false);
    atBottom = true;
    pill.classList.remove("show");
  }
  // Keep the bottom pinned when the keyboard resizes the viewport, except
  // right after a plain Interrupt so hiding the running strip does not shift the view.
  const resizeObs = new ResizeObserver(() => { if (atBottom && !plainInterrupt) toBottom(false); });
  resizeObs.observe(scroller);

  // Tool & compact-marker expansion (delegated; codeblock .copy-btn is wired in render.js enhance)
  msgsEl.addEventListener("click", async (e) => {
    if (e.target.closest(".copy-btn")) return;
    const compactRow = e.target.closest("button.compact-row, button.cpt-head");
    if (compactRow) {
      const node = compactRow.closest(".compact");
      const k = `${key}|${node.dataset.key}`;
      if (store.expanded.has(k)) store.expanded.delete(k); else store.expanded.add(k);
      paintCompact(node, node._msg);
      return;
    }
    const peerMore = e.target.closest(".peer-more");
    if (peerMore) {
      const node = peerMore.closest(".peer");
      const k = `${key}|${node.dataset.key}`;
      if (store.expanded.has(k)) store.expanded.delete(k); else store.expanded.add(k);
      paintPeer(node, node._msg);
      return;
    }
    const stepsRow = e.target.closest(".steps-row");
    if (stepsRow) {
      const node = stepsRow.closest(".steps");
      const k = `${key}|${node.dataset.key}`;
      if (store.expanded.has(k)) store.expanded.delete(k); else store.expanded.add(k);
      paintSteps(node, node._steps);
      return;
    }
    // A file a tool row names opens (file-link.js); the card stays as it is.
    if (e.target.closest("a.file-ref")) return;
    const row = e.target.closest(".tool-row");
    if (row) {
      const box = row.closest(".tool");
      const k = `${key}|${box.dataset.key}`;
      if (store.expanded.has(k)) store.expanded.delete(k); else store.expanded.add(k);
      // Opening again tries again a detail that failed to load.
      if (store.expanded.has(k) && store.details.get(`${key}|${box._msg?.id}`)?.error) store.details.delete(`${key}|${box._msg.id}`);
      paintTool(box, box._msg);
      return;
    }
    const more = e.target.closest(".show-more");
    if (more) {
      const box = more.closest(".tool");
      const k = `${key}|${box.dataset.key}`;
      if (store.showMore.has(k)) store.showMore.delete(k); else store.showMore.add(k);
      paintTool(box, box._msg);
      return;
    }
    // A message that has not gone through yet (Edit in its footer, or actions under problemOf).
    const editPend = e.target.closest(".edit-pending");
    if (editPend) { void editPending(editPend.closest(".msg").dataset.key); return; }
    const act = e.target.closest(".m-note [data-act]");
    if (act) void onProblem(act.closest(".msg").dataset.key, act.dataset.act);
  });

  // Only check blocked messages in this visible conversation.
  let inputState, checkingItem, stopCheck;
  function resetInput() {
    stopCheck?.();
    stopCheck = checkingItem = null;
    inputState = "checking";
  }
  function recheckInput() {
    if (destroyed || ro) return;
    resetInput();
    paint({ hold: true });
  }
  function checkBlockedInput(pending, agent) {
    if (ro || destroyed) return;
    const item = !pendingAsks(agent).length && pending.findLast(p => p.state === "failed" && inputBlocked(p.code));
    if (!item || !chatInView(key)) return resetInput();
    if (item === checkingItem) return;
    resetInput();
    checkingItem = item;
    stopCheck = watchInput(ws, run, state => {
      inputState = state;
      paint({ hold: true });
    });
  }
  function problemOf(p) {
    if (p.code === "upload_interrupted") {
      const missingFiles = (p.files || []).filter((file) => !file.path).map((file) => file.name);
      return { tone: "err", head: "Upload interrupted", why: `Reattach ${missingFiles.join(", ")} before sending.`, acts: [["edit", "Edit"]] };
    }
    if (p.state === "stuck") {
      return { tone: "warn", head: "Not picked up", why: "The dashboard has not taken this after a minute; it may be busy or restarting.", acts: [["retry", "Retry"], ["edit", "Edit"]] };
    }
    if (p.state === "lost") {
      return isCommand(p.text)
        ? { tone: "warn", head: "No reply from command", why: "Nothing showed up in chat. Check the terminal to see what ran.", acts: [["terminal", "Terminal"], ["retry", "Run again"], ["edit", "Edit"]] }
        : { tone: "warn", head: "Not received", why: "This never appeared in the conversation, so the agent may not have it.", acts: [["retry", "Send again"], ["edit", "Edit"]] };
    }
    if (inputBlocked(p.code)) {
      return { tone: "blocked", input: inputNotice(inputState, pendingAsks(agentNow())[0]) };
    }
    if (p.code === "turn_did_not_stop") {
      return { tone: "err", head: "Turn still running", why: "The current turn did not stop, so your message did not interrupt it.", acts: [["retry", "Retry"], ["edit", "Edit"]] };
    }
    if (p.code === "not_submitted") {
      return { tone: "err", head: "Delivery unconfirmed", why: "Check the conversation before sending again.", acts: [["terminal", "Terminal"], ["retry", "Retry"], ["edit", "Edit"]] };
    }
    if (p.code === "signed_out") {
      return { tone: "err", head: "Not sent", why: `${p.error}. Sign in again, then retry.`, acts: [["signin", "Sign in again"], ["retry", "Retry"], ["edit", "Edit"]] };
    }
    const why = String(p.error || "The dashboard did not take it.").replace(/^not sent:\s*/i, "");
    return { tone: "err", head: "Not sent", why: `${why.charAt(0).toUpperCase()}${why.slice(1)}${/[.!?]$/.test(why) ? "" : "."}`, acts: [["retry", "Retry"], ["edit", "Edit"]] };
  }
  const PROBLEMS = new Set(["failed", "stuck", "lost"]);
  const noteHtml = (n, acting, actingLabel) => n.input ? inputNoteHtml(n.input, acting) : `<div class="m-note">
    <div class="m-head">${icon("alert")}<span>${escapeHtml(n.head)}</span><button type="button" class="m-dismiss" data-act="drop" aria-label="Dismiss" title="Dismiss"${acting ? " disabled" : ""}>${icon("x")}</button></div>
    <p class="m-why">${escapeHtml(n.why)}</p>
    <div class="m-acts">${n.acts.map(([action, label], i) => `<button type="button" class="btn small${i === 0 ? " accent" : " m-sec"}" data-act="${action}"${acting ? " disabled" : ""}>${escapeHtml(i === 0 && acting && actingLabel ? actingLabel : label)}</button>`).join("")}</div>
  </div>`;

  // Take back a message that has not gone through yet and put its text and
  // attachments back into the composer for editing.
  async function editPending(id) {
    const item = (store.pending.get(key) || []).find((x) => x.id === id);
    if (!item || item.acting) return;
    item.acting = true;
    item.canceled = true;
    paint({ hold: true });
    try {
      if (awaitsReceipt(item) || (item.state === "sending" && item.requestId)) {
        const tookBack = await withdraw(item);
        if (!tookBack && item.state !== "waiting") return;
      }
      if (item.state === "waiting") {
        // Pull the queued message back out of the CLI's turn queue and clear its prompt box.
        const backend = agentNow()?.backend;
        const recallKeys = backend === "codex" ? "alt-up,ctrl-u,ctrl-k" : "up,ctrl-u,ctrl-k";
        try {
          await api("/api/app/keys", { method: "POST", body: { workspace: ws, run, keys: recallKeys } });
        } catch {}
      }
      const prevDraft = composer.textarea.value.trim();
      const restoredText = prevDraft && prevDraft !== item.text ? `${item.text}\n${prevDraft}` : item.text;
      composer.restore(restoredText, item.files?.filter((file) => file.path || file.file));
      unlist(item);
    } catch (err) {
      if (err.status !== 401) toast(err.message, { error: true });
    } finally {
      item.acting = false;
      paint({ hold: true });
    }
  }

  async function onProblem(id, action) {
    const item = (store.pending.get(key) || []).find((x) => x.id === id);
    if (!item || item.acting) return;
    if (action === "terminal") {
      if (!inputBlocked(item.code)) return setTerm(true);
      return setTerminal({ ...termTarget, reviewInput: true, onClose: recheckInput }, true);
    }
    if (action === "check") return recheckInput();
    if (action === "ask") return showAsk();
    if (action === "signin") return openAgentSignIn(agentNow().backend, agentNow().account || MAIN);
    if (action !== "edit" && action !== "retry" && action !== "drop") return;
    if (action === "edit") return editPending(id);
    item.acting = true;
    item.actingLabel = action === "retry" ? "Sending…" : null;
    paint();
    try {
      // A queued message goes back first, so it cannot also arrive late.
      if ((item.state === "stuck" || (action === "drop" && item.unanswered)) && !(await withdraw(item))) return;
      if (action === "drop") return unlist(item);
      send(item.text, [], item);
    } catch (err) {
      if (err.status !== 401) toast(err.message, { error: true });
    } finally {
      item.acting = false;
      item.actingLabel = null;
      paint();
    }
  }

  function unlist(item) {
    const list = store.pending.get(key);
    if (!list?.includes(item)) return;
    if (list.length === 1) store.pending.delete(key);
    else store.pending.set(key, list.filter((x) => x !== item));
    savePending();
  }
  // Take back a queued message (worker/steer-inbox.mjs withdrawSteer). True
  // when it was; otherwise the dashboard got there first and its answer is
  // the message's state now.
  async function withdraw(item) {
    const res = await api("/api/app/withdraw", { method: "POST", body: { workspace: ws, requestId: item.requestId } });
    if (res.status === "withdrawn") {
      Object.assign(item, { state: "failed", error: "Taken back before it reached the agent", unanswered: false });
      savePending();
      return true;
    }
    if (res.status === "processing") Object.assign(item, { state: "queued", ts: Date.now() });
    else applyReceipt(item, res);
    savePending();
    if (res.status === "delivered") toast("It reached the agent just now");
    return false;
  }

  // The dashboard's answer to a queued message: in the agent's terminal now,
  // or refused with what it waited on.
  function applyReceipt(item, receipt) {
    item.unanswered = false;
    if (receipt.status === "delivered" && !ranCommand(item)) Object.assign(item, { state: item.interrupt ? "sent" : "waiting", ts: Date.now() });
    if (receipt.status === "failed") Object.assign(item, { state: "failed", error: receipt.error, code: receipt.code });
  }

  // A slash command in the agent's terminal now. One its CLI keeps no record
  // of (pending.js leavesRecord) has nothing more to show, so its bubble goes.
  function ranCommand(item) {
    if (leavesRecord(agentNow()?.backend, item.text)) return false;
    unlist(item);
    toast(`Sent ${item.text.trim().split(/\s/)[0]} to the agent's terminal`);
    return true;
  }

  // An edit takes its message and every turn after it out of the chat
  // (chat-edit.js). Until the agent records the new one, that stands in as
  // sent, or waiting while the dashboard has yet to do the edit, so the chat
  // is not left without it. An edit the dashboard refuses leaves the
  // message as it was (reconcilePending).
  function showEdit(text, paths, requestId, messageId = null) {
    const allMsgs = [...(store.earlier.get(key)?.messages || []), ...(store.transcripts.get(key)?.messages || [])];
    const targetIdx = messageId ? allMsgs.findIndex((m) => m.id === messageId) : -1;
    const beforeMsgs = targetIdx >= 0 ? allMsgs.slice(0, targetIdx) : allMsgs;
    const targetMsg = targetIdx >= 0 ? allMsgs[targetIdx] : null;
    const item = {
      id: `pending-${Date.now()}-${seq++}`,
      text,
      files: paths.map((path) => ({ path })),
      ts: Date.now(),
      state: requestId ? "waiting" : "sent",
      editRequest: requestId,
      editTarget: messageId || null,
      editPreTs: targetMsg?.ts ?? null,
      after: sentAfter(beforeMsgs),
      seenIds: seenIdsOf(beforeMsgs),
    };
    lastSentAt = Date.now();
    store.pending.set(key, [item]);
    savePending();
    paint();
  }

  // Mac app: pull a copy of this agent into the local clone.
  const copyHere = () => {
    const p = findProject(ws);
    const a = agentNow();
    openCopyOnMac({ runId: run, repo: p?.repo || null, title: a?.title || store.transcripts.get(key)?.title || null });
  };

  // Overflow menu
  const moreBtn = el.querySelector(".more");
  let menuEl = null;
  function closeMenu() { menuEl?.remove(); menuEl = null; moreBtn.setAttribute("aria-expanded", "false"); }
  moreBtn.addEventListener("click", () => {
    if (menuEl) return closeMenu();
    const a = agentNow();
    const status = a?.status || store.transcripts.get(key)?.status;
    const canStop = isRunning(status) || status === "waiting";
    const canMerge = !allAgents && canMergeChanges(a);
    menuEl = h(`<div><div class="scrim"></div><div class="menu" role="menu"></div></div>`);
    const menu = menuEl.querySelector(".menu");
    const add = (html, fn) => { const b = h(html); b.addEventListener("click", () => { closeMenu(); fn(); }); menu.appendChild(b); };
    if (onRenameThread && a && !a.pending) add(`<button type="button" role="menuitem">${icon("edit")}<span>Rename thread</span></button>`, onRenameThread);
    // The terminal (on a phone, its only way in; Cmd+K has it too), then the
    // header buttons a narrow bar hides (.agent-bar in agent-stats.css).
    add(`<button type="button" role="menuitem">${icon("terminal")}<span>${terminalOpen(ws, run) ? "Close terminal" : "Open terminal"}</span></button>`, () => setTerm(!terminalOpen(ws, run)));
    // Cmd+F's find, for a phone with no keyboard.
    if (find) add(`<button type="button" role="menuitem">${icon("search")}<span>Find in chat</span></button>`, () => find.open());
    const priv = lockBtn.classList.contains("on");
    const tucked = [
      [bar.querySelector(".pv-toggle"), "Live preview", icon("globe")],
      [bar.querySelector(".df-toggle"), "Changes"],
      [bar.querySelector(".fp-toggle"), bar.querySelector(".ed-toggle") ? "Editor" : "Files"],
      [bar.querySelector(".cv-toggle"), "Canvas"],
      [bar.querySelector(".btw-toggle"), "Side question (/btw)"],
      [bar.querySelector(".nt-toggle"), "Notes"],
      [lockBtn, priv ? "Share with your team" : "Make private", icon(priv ? "unlock" : "lock")],
    ].filter(([b]) => b && !b.hidden && !b.getClientRects().length);
    for (const [b, label, ic] of tucked) add(`<button type="button" role="menuitem">${ic || b.innerHTML}<span>${escapeHtml(label)}</span></button>`, () => b.click());
    menu.appendChild(h("<hr>"));
    if (!allAgents) {
      add(`<button type="button" role="menuitem">${icon("branch")}<span>Branch</span></button>`,
        () => branchAgent({ ws, run, title: a?.title || store.transcripts.get(key)?.title, backend: a?.backend }));
    }
    if (canMerge) add(`<button type="button" role="menuitem">${icon("merge")}<span>Merge into main</span></button>`, () => act("merge"));
    if (a?.remoteUrl) add(`<button type="button" role="menuitem">${icon("external")}<span>${a.backend === "antigravity" ? "Open in Antigravity" : "Open in Claude"}</span></button>`, () => openExternal(a.remoteUrl));
    if (canOpenOnMac() && findProject(ws)?.repo) add(`<button type="button" role="menuitem">${MAC_ICON}<span>Open a copy on this Mac</span></button>`, copyHere);
    add(`<button type="button" role="menuitem">${icon("refresh")}<span>Refresh</span></button>`, () => { loadTranscript({ replace: true }); refreshState(); });
    menu.appendChild(h("<hr>"));
    if (canStop) {
      add(`<button type="button" role="menuitem" class="danger">${icon("stop")}<span>Stop agent</span></button>`, () => act("stop"));
    }
    add(`<button type="button" role="menuitem" class="danger">${icon("trash")}<span>Close</span></button>`,
      () => deleteAgent(ws, a || { id: run, title: store.transcripts.get(key)?.title, status }, { after: onClose || (() => goBack(backTo)) }));
    menuEl.querySelector(".scrim").addEventListener("click", closeMenu);
    el.appendChild(menuEl);
    moreBtn.setAttribute("aria-expanded", "true");
    menu.querySelector("button")?.focus();
  });
  el.addEventListener("keydown", (e) => { if (e.key === "Escape" && menuEl) { closeMenu(); moreBtn.focus(); } });

  async function act(action) {
    const a = agentNow();
    const name = a?.title || "this agent";
    const ok = await confirmDialog(action === "merge"
      ? { title: "Merge this agent's work?", body: `Rudder merges "${name}" into the project's main checkout.`, confirm: "Merge" }
      : { title: "Stop this agent?", body: `"${name}" stops now. Its conversation and workspace are kept: send it a message to start it again.`, confirm: "Stop", danger: true });
    if (!ok) return;
    if (action === "merge" && !canMergeChanges(agentNow())) return toast("These changes are no longer ready to merge.");
    try {
      await api("/api/app/action", { method: "POST", body: { workspace: ws, run, action } });
      toast(action === "merge" ? "Merge started" : "Agent stopped");
      refreshState(); loadTranscript({ replace: true });
    } catch (err) { if (err.status !== 401) toast(err.message, { error: true }); }
  }

  let seq = 0;
  function send(text, files = [], retryOf = null, interrupt = false) {
    if (ro || store.signedOut || !pendingHome) {
      toast("Wait for the chat to connect before sending.", { error: true });
      return false;
    }
    const pending = store.pending;
    const before = pending.get(key);
    if (retryOf && !before?.includes(retryOf)) return false;
    const item = retryOf ? { ...retryOf } : { id: `pending-${Date.now()}-${seq++}`, text, files: files.map((f) => ({ ...f })), interrupt };
    item.canceled = false;
    item.acting = false;
    item.actingLabel = null;
    item.state = item.files?.some((f) => !f.path) ? "uploading" : "sending";
    // Keep the request and transcript baseline for a retry whose answer was lost.
    const requestId = item.unanswered ? item.requestId : crypto.randomUUID();
    if (!item.unanswered) {
      const curMsgs = store.transcripts.get(key)?.messages;
      item.after = sentAfter(curMsgs);
      item.seenIds = seenIdsOf(curMsgs);
      item.usedIds = undefined;
    }
    Object.assign(item, { ts: Date.now(), error: null, code: null, requestId, unanswered: false, busyAt: null });
    const prevPending = (before || []).filter((x) => {
      if (x === retryOf) return false;
      // Supersede a refused message only once its outcome is known.
      if (!retryOf && x.state === "failed" && !x.unanswered && x.text.trim() === item.text.trim()) return false;
      return true;
    });
    pending.set(key, [...prevPending, item]);
    if (!savePending(pending)) {
      if (before) pending.set(key, before); else pending.delete(key);
      return false;
    }
    if (!retryOf) feel("send");
    suggestion?.sent();
    plainInterrupt = false;
    interruptedAt = interrupt ? Date.now() : 0;
    const curBackend = agentNow()?.backend || store.transcripts.get(key)?.backend;
    if (leavesRecord(curBackend, item.text)) lastSentAt = Date.now();
    atBottom = true;
    paint();
    toBottom(true);
    void deliver(item, pending);
    return true;
  }

  async function deliver(item, pending) {
    const stopped = () => item.canceled || pending !== store.pending;
    let requestStarted = false;
    try {
      // Files first, each once: a retry after a failed send reuses the paths.
      for (const f of item.files || []) {
        if (stopped()) { lastSentAt = 0; return; }
        if (!f.path) {
          f.path = await uploadAttachment(ws, f.file);
          if (stopped()) { lastSentAt = 0; return; }
          if (!savePending(pending)) throw new Error("The attachment was uploaded, but this tab could not save its path");
          paint();
        }
      }
      if (stopped()) { lastSentAt = 0; return; }
      item.state = "sending";
      if (!savePending(pending)) throw new Error("This tab could not save the outgoing message");
      paint();
      const wasWorking = isRunning(agentNow()?.status || store.transcripts.get(key)?.status);
      const sendPayload = withAttachments(item.text, (item.files || []).map((f) => f.path));
      requestStarted = true;
      const res = await api("/api/app/send", { method: "POST", body: { workspace: ws, run, text: sendPayload, interrupt: !!item.interrupt, requestId: item.requestId } });
      if (pending !== store.pending) return;
      if (item.canceled) {
        lastSentAt = 0;
        if (res.status === "queued" && (res.requestId || item.requestId)) {
          item.requestId = res.requestId || item.requestId;
          void withdraw(item);
        }
        return;
      }
      if (res.status === "refused") {
        lastSentAt = 0;
        Object.assign(item, { state: "failed", error: res.error, code: res.code });
      } else if (res.status === "delivered" && ranCommand(item)) {
        lastSentAt = 0;
        pollState();
      } else {
        item.state = res.status === "queued" ? "queued" : wasWorking && !item.interrupt ? "waiting" : "sent";
        pollSoon();
      }
      // The id the cloud machine queued it under, which its receipt carries.
      if (res.requestId) item.requestId = res.requestId;
      // The question card tracks a typed answer through the same receipts.
      if (res?.answered) {
        lastSentAt = 0;
        localAnswerSubmission = res;
        unlist(item);
        void refreshState();
      }
      setTimeout(() => loadTranscript({ replace: true }), 1200);
    } catch (err) {
      if (stopped()) return;
      lastSentAt = 0;
      Object.assign(item, { state: "failed", error: err.message, code: null, unanswered: requestStarted && unanswered(err) });
      if (item.unanswered) pollSoon();
    }
    savePending(pending);
    paint();
  }

  let inflight = null;
  let destroyed = false;
  let lastErr = null;
  let waking = false;
  let transcriptNotice = "";
  // The chat as the server last sent it and its ETag: a poll that finds it
  // unchanged is a 304 with no body (worker/transcripts.mjs transcriptPoll).
  let tag = { t: null, etag: null };
  let early = null; // the copy showRested drew, until the chat's own first read
  // The read begun before the click (readChatOf), drawn first when it is there
  // in time: the chat's own read then only asks what changed since.
  async function showRested() {
    const taken = ro || allAgents ? null : takeRested(key);
    if (!taken) return;
    const got = await Promise.race([taken.read, new Promise((done) => setTimeout(done, RESTED_WAIT_MS, null))]);
    if (!got) { taken.stop.abort(); return; }
    if (destroyed || store.transcripts.has(key)) return;
    tag = got;
    early = got.t;
    store.transcripts.set(key, got.t);
    syncEditor(ws, run);
    reconcilePending(got.t);
    paint();
  }
  async function loadTranscript({ replace = false } = {}) {
    if (destroyed || closedNow || (inflight && !replace)) return;
    // A message receipt, edit, or explicit refresh needs a snapshot taken
    // after the action, even if a background read is still pending.
    inflight?.abort();
    const controller = new AbortController();
    inflight = controller;
    // With earlier pages loaded, the newest page starts where they end (its
    // `after` cursor), so messages that scroll out of its last 300 stay shown.
    const pin = store.earlier.get(key)?.pin ?? null;
    let unchanged = false;
    try {
      const page = new URLSearchParams();
      if (pin) page.set("after", pin);
      for (const p of store.pending.get(key) || []) {
        if (awaitsReceipt(p)) page.append("pending", p.requestId);
      }
      // Edits the home answered "queued" (chat-edit.js): their receipts too.
      for (const id of editAction.queued()) page.append("pending", id);
      const query = page.toString();
      const have = store.transcripts.get(key);
      // One edited elsewhere since the early copy is no reset to report.
      const fromEarly = have && have === early;
      early = null;
      const { data: t, etag } = await livePoll(transcriptUrl(query ? `&${query}` : ""), { etag: have && have === tag.t ? tag.etag : null, signal: controller.signal });
      if (controller.signal.aborted) return;
      // Asked for before the first earlier page pinned it: the next poll asks again.
      if ((store.earlier.get(key)?.pin ?? null) !== pin) return;
      const hadNotice = !!transcriptNotice;
      transcriptNotice = "";
      if (!t) {
        // Unchanged. Sent bubbles still settle with time (pending.js).
        lastErr = null;
        waking = false;
        unchanged = !reconcilePending(have) && !hadNotice;
        return;
      }
      tag = { t, etag };
      // An edit started a new conversation: the pages loaded above were the old one's.
      if (pin && t.conversation !== store.earlier.get(key).conversation) store.earlier.delete(key);
      if (!fromEarly && have?.conversation && t.conversation && have.conversation !== t.conversation) {
        const hadEdit = (store.pending.get(key) || []).some((p) => p.editTarget || p.editRequest);
        const prevCount = (have.messages || []).length;
        const nextCount = (t.messages || []).length;
        recordUiDiag("conversation_switch", { prev: prevCount, next: nextCount, expected: hadEdit });
        if (!hadEdit && prevCount >= 4 && nextCount <= 2) {
          autoReportUiError({
            errorKind: "conversation_reset",
            errorText: `Chat switched to a new conversation unexpectedly (had ${prevCount} messages, now ${nextCount})`,
          });
        }
      }
      store.transcripts.set(key, t);
      if (!ro && !allAgents) syncEditor(ws, run);
      lastErr = null;
      waking = false;
      reconcilePending(t);
      editAction.settle(t.receipts);
      const curAgent = agentNow();
      if (!ro && curAgent && ((t.status && t.status !== curAgent.status) || (t.attention ?? null) !== (curAgent.attention ?? null))) {
        void refreshState();
      }
    } catch (err) {
      if (controller.signal.aborted) return;
      // The state poll says so (refreshState), and one toast is enough for the
      // same outage; the chat stays as it is.
      if (err.quiet) { lastErr = err.message; return; }
      // A dropped read says nothing about the agent or pending sends. Keep the
      // cached page and its ETag so the next poll can pick up where it left off.
      transcriptNotice = err.transcriptUnavailable ? err.message
        : err.status === 502 || err.status === 504 ? "Rudder lost the connection while loading messages. Reconnecting…" : "";
      if (transcriptNotice) {
        waking = false;
        return;
      }
      // A sleeping home is being woken by the server: say so in place, no toast.
      // A teammate's sleeping machine is never woken from here; a private (or
      // deleted) agent is a 404. Both say so in place.
      if (ro && (err.status === 503 || err.status === 404)) {
        waking = err.status === 503;
        const prev = store.transcripts.get(key);
        const text = err.status === 404 ? "This agent is private now, or it was deleted." : err.message;
        if (err.status === 404) store.earlier.delete(key);
        store.transcripts.set(key, { ...(prev || {}), messages: err.status === 404 ? [] : prev?.messages || [], error: text, roNotice: text });
        return;
      }
      if (err.waking) {
        waking = true;
        const prev = store.transcripts.get(key);
        store.transcripts.set(key, { ...(prev || { messages: [] }), waking: true });
        return;
      }
      if (closedRead(err)) return;
      if (err.status !== 401 && err.message !== lastErr) { toast(err.message, { error: true }); lastErr = err.message; }
      if (!store.transcripts.has(key)) store.transcripts.set(key, { messages: [], error: err.message });
    } finally {
      if (inflight === controller) {
        inflight = null;
        if (!destroyed && !unchanged) paint();
      }
    }
  }

  function reconcilePending(t) {
    const prev = store.pending.get(key);
    if (!t || !prev?.length) return false;
    const states = prev.map((item) => item.state);
    for (const receipt of t.receipts || []) {
      const list = store.pending.get(key) || [];
      const item = list.find((p) => awaitsReceipt(p) && p.requestId === receipt.requestId);
      if (item) applyReceipt(item, receipt);
      // chat-edit.js says why the edit failed; its message is as it was.
      if (receipt.status === "failed") {
        const edit = list.find((p) => p.editRequest === receipt.requestId);
        if (edit) unlist(edit);
      }
    }
    const next = settlePending(store.pending.get(key) || [], t.messages, Date.now(), isRunning(agentNow()?.status || t.status) || Boolean(t.compacting));
    if (next.length) store.pending.set(key, next);
    else store.pending.delete(key);
    savePending();
    return next.length !== states.length || next.some((item, i) => item.state !== states[i]);
  }

  // The chat's transcript request. A teammate's agent is read through the team view.
  const transcriptUrl = (page) => ro
    ? `/api/app/team/transcript?member=${encodeURIComponent(member)}&workspace=${encodeURIComponent(ws)}&run=${encodeURIComponent(run)}&limit=300${page}`
    : `${transcriptPath(ws, run)}${page}`;

  // "Load earlier messages": the page before the oldest one shown, put in
  // above it. The first one pins the newest page's start (loadTranscript).
  async function loadEarlier() {
    const t = store.transcripts.get(key);
    const e = store.earlier.get(key) || { conversation: t?.conversation, pin: t?.earlier, cursor: t?.earlier, messages: [], edits: [], loading: false };
    if (!e.cursor || e.loading) return;
    e.loading = true;
    store.earlier.set(key, e);
    paint();
    try {
      const page = await api(transcriptUrl(`&before=${encodeURIComponent(e.cursor)}`));
      if (store.earlier.get(key) !== e || page.conversation !== e.conversation) return;
      // Which page each came from, for the details opened later (detailUrl).
      e.pages ??= new Map();
      for (const m of page.messages) e.pages.set(m.id, e.cursor);
      e.messages = [...page.messages, ...e.messages];
      e.edits = [...(page.edits || []), ...e.edits];
      e.cursor = page.earlier;
    } catch (err) {
      if (!destroyed && store.earlier.get(key) === e && err.status !== 401) toast(err.message, { error: true });
    } finally {
      e.loading = false;
      // Even at the bottom of a short chat: they go in above, out of the way.
      if (!destroyed) paint({ hold: true });
    }
  }
  el.querySelector(".load-earlier").addEventListener("click", loadEarlier);
  // Cmd+F: find in this chat, earlier pages too (chat-find.js).
  const find = chatFind({
    wrap: el.querySelector(".chat-wrap"), scroller, msgsEl, loadEarlier,
    earlier: () => { const e = store.earlier.get(key); return { cursor: e ? e.cursor : store.transcripts.get(key)?.earlier ?? null, loading: !!e?.loading }; },
    loaded: () => store.transcripts.has(key),
    settle: () => { atBottom = isAtBottom(); },
    openTools: openToolsFor,
  });
  // Find in a tool card's output (chat-find.js openTools): the cards, and the
  // runs of steps around them, whose input or output has the words are opened
  // (Show more too, for words past the first part of the output). The ones it
  // opened close again when the words change; with no words they all do, but
  // the card holding `keep` stays open as if clicked.
  const findOpened = { expanded: new Set(), more: new Set() };
  function openToolsFor(query, keep) {
    const words = query.toLowerCase();
    const want = { expanded: new Set(), more: new Set() };
    const hit = (m) => {
      if (!words || m.subagent || m.tool?.ask) return false;
      const output = String(m.tool?.output ?? "").toLowerCase();
      const at = output.indexOf(words);
      if (at >= OUT_LIMIT) want.more.add(String(m.id));
      return at >= 0 || String(m.tool?.input ?? "").toLowerCase().includes(words);
    };
    for (const node of msgsEl.querySelectorAll(":scope > .steps")) {
      const hits = (node._steps?.tools || []).filter(hit);
      if (!hits.length) continue;
      want.expanded.add(node.dataset.key);
      for (const m of hits) want.expanded.add(String(m.id));
    }
    for (const node of msgsEl.querySelectorAll(":scope > .tool")) if (node._msg && hit(node._msg)) want.expanded.add(node.dataset.key);
    const card = keep?.closest?.(".tool");
    if (card) {
      want.expanded.add(card.dataset.key);
      const steps = card.closest(".steps");
      if (steps) want.expanded.add(steps.dataset.key);
    }
    let changed = false;
    for (const [kind, set] of [["expanded", store.expanded], ["more", store.showMore]]) {
      for (const k of findOpened[kind]) {
        if (want[kind].has(k)) continue;
        findOpened[kind].delete(k);
        set.delete(`${key}|${k}`);
        changed = true;
      }
      for (const k of want[kind]) {
        if (set.has(`${key}|${k}`)) continue;
        set.add(`${key}|${k}`);
        findOpened[kind].add(k);
        changed = true;
      }
      // Closed with a card kept: it is open now as if clicked.
      if (!words) findOpened[kind].clear();
    }
    if (changed) paint({ hold: true });
  }

  function paintEarlier(t, e) {
    const cursor = e ? e.cursor : t.earlier;
    const bar = el.querySelector(".earlier-bar");
    bar.hidden = !cursor && !e?.messages.length;
    const btn = bar.querySelector(".load-earlier");
    btn.hidden = !cursor;
    btn.disabled = !!e?.loading;
    setText(btn, e?.loading ? "Loading earlier messages" : "Load earlier messages");
    bar.querySelector(".earlier-start").hidden = !!cursor;
  }

  function header() {
    paintRoBar();
    paintLock();
    chatModel?.refresh();
    const a = agentNow();
    const t = store.transcripts.get(key);
    const title = allAgents ? "All agents" : a?.title || t?.title || "Agent";
    if (!isRenaming(titleEl)) setText(titleEl, title);
    if (!ro && !allAgents) titleEl.setAttribute("aria-label", `${title}. Rename`);
    // Which project the chat belongs to, beside its name.
    const p = allAgents ? null : findProject(ws);
    const project = p?.name || p?.repo || "";
    const projectEl = el.querySelector(".title-project");
    setText(projectEl, project);
    projectEl.hidden = !project;
    // Of two agents side by side, the focused one names the window.
    if (screen?.el === el) document.title = ro ? `${title} · ${memberName(teamAgent(member, ws, run)?.member)} · Rudder` : `${title} · Rudder`;
    const nowMs = Date.now();
    const transcriptStarted = (t?.status === "working" || t?.status === "starting") && !isRunning(a?.status) && nowMs < boostUntil;
    const transcriptSettled = t?.status && !["working", "starting"].includes(t.status) && a?.status === "working" && !(nowMs < boostUntil);
    const pendingWorking = !ro && !interruptedAt && lastSentAt > 0 && nowMs - lastSentAt < 6000
      && !t?.compacting && t?.attention !== "error" && !pendingAsks(a).length
      && ((store.pending.get(key) || []).some((pi) => (pi.state === "sending" || pi.state === "sent") && leavesRecord(a?.backend || t?.backend, pi.text))
        || (t?.messages?.length > 0 && t.messages[t.messages.length - 1].role === "user"));
    const rawStatus = closedNow ? "closed"
      : transcriptStarted ? t.status
      : transcriptSettled ? t.status
      : pendingWorking ? "working"
      : a?.status || t?.status;
    if (interruptedAt && (!isRunning(rawStatus) || nowMs - interruptedAt > 25_000)) {
      interruptedAt = 0;
      interruptBtn.disabled = false;
      if (!isRunning(rawStatus)) setTimeout(() => { plainInterrupt = false; }, 400);
    }
    const status = rawStatus;
    const freezing = interruptedAt > 0 && isRunning(status);
    const prompt = pendingAsks(a).length > 0;
    const showAction = (needsYou(a) || canMergeChanges(a)) && (prompt || !(transcriptStarted || pendingWorking));
    const st = closedNow ? CLOSED_STATUS
      : freezing ? { label: "Interrupted", cls: "s-needs", live: false }
      : showAction ? agentStatus(a)
      : t?.attention === "error" && a?.reason !== "error" && (!a || transcriptSettled) ? failedTurn({ attentionDetail: t.attentionDetail })
      : (transcriptStarted || transcriptSettled || !a) ? agentStatus(t)
      : pendingWorking ? statusOf(status) : agentStatus(a);
    const sub = el.querySelector(".subtitle");
    sub.className = `subtitle ${st.cls}`;
    sub.querySelector(".dot").classList.toggle("live", !!st.live);
    const changes = canMergeChanges(a) || ["conflict", "not-in-trunk"].includes(a?.reason);
    const actionable = !ro && !closedNow && !freezing && showAction
      && (prompt || a.reason === "input" || (!allAgents && changes));
    const label = sub.querySelector(".st");
    label.hidden = actionable;
    statusAction.hidden = !actionable;
    if (actionable) {
      setText(statusAction, st.label);
      const destination = prompt ? "Show request" : changes ? "Open changes" : "Write a reply";
      statusAction.title = destination;
      statusAction.setAttribute("aria-label", `${st.label}. ${destination}`);
    } else {
      setText(label, st.label);
    }
    sub.title = st.title || "";
    // The goal first: the speed's fit measures the line with it.
    goalChip.update(t?.goal);
    agentStats.update(t?.stats, a?.workspaceMode);
    // Compact now: your own agent, idle, not compacting already.
    contextMeter.update(t?.context, {
      compacting: !!t?.compacting,
      compactable: !ro && ["claude", "codex", "antigravity", "opencode"].includes(t?.backend) && !isRunning(status) && !pendingAsks(a).length,
    });
    return status;
  }

  function paint({ hold = false } = {}) {
    const follow = !hold && !plainInterrupt && (firstPaint || (atBottom && !editAction.editing()));
    const seen = follow ? [] : onScreen();
    paintClosedChat();
    if (!ro && chatInView(key)) markRead(key);
    const status = header();
    const freezing = interruptedAt > 0 && isRunning(status);
    el.classList.toggle("is-interrupting", freezing);
    paintAsk();
    interruptBtn.hidden = ro || freezing || !isRunning(status);
    const agent = agentNow();
    interruptSendBtn.hidden = interruptBtn.hidden || !["working", "running"].includes(status) || !agent?.canInterruptAndSend
      || agent.stale || needsYou(agent);
    composer.el.classList.toggle("can-interrupt-send", !interruptSendBtn.hidden);
    suggestion?.update({ suggestion: store.transcripts.get(key)?.suggestion, idle: !isRunning(status) && !pendingAsks(agentNow()).length });
    const t = store.transcripts.get(key) ?? (transcriptNotice ? { messages: [] } : null);
    runningStrip.update(t?.messages, { interrupted: freezing });
    if (!t) {
      if (!msgsEl.firstElementChild) {
        msgsEl.innerHTML = `<div class="sk-wrap" data-key="sk">
          <div class="sk sk-line" style="width:55%;margin-left:auto;height:38px;border-radius:18px"></div>
          <div class="sk sk-line" style="width:92%;margin-top:22px"></div><div class="sk sk-line" style="width:84%"></div><div class="sk sk-line" style="width:60%"></div>
          <div class="sk sk-line" style="width:70%;height:38px;margin-top:18px;border-radius:12px"></div>
          <div class="sk sk-line" style="width:88%;margin-top:18px"></div><div class="sk sk-line" style="width:40%"></div></div>`;
      }
      return;
    }
    const earlier = store.earlier.get(key);
    // The prompts Edit goes on (chat-edit.js): those of the pages loaded above
    // the newest one, then its own. The pages follow on from each other, so
    // the last is the chat's latest prompt, which every edit names.
    chatEdits = [...(earlier?.edits || []), ...(t.edits || [])];
    const pendingList = store.pending.get(key) || [];
    checkBlockedInput(pendingList, agent);
    const activeEdit = pendingList.find((p) => p.editTarget) || null;
    let editPlaced = false;
    const items = [];
    let lastDay = null;
    // A run of tool calls between two things the agent SAYS is one collapsed
    // "Worked · N steps" line: a long turn was otherwise a wall of tool rows
    // with the actual replies lost between them.
    let steps = null;
    for (const m of [...(earlier?.messages || []), ...(t.messages || [])]) {
      if (activeEdit && m.id === activeEdit.editTarget) {
        steps = null;
        items.push({ kind: "pending", id: activeEdit.id, p: activeEdit });
        editPlaced = true;
        break;
      }
      // Short turns (a subagent reporting in) would each add "Worked for 1s".
      if (m.kind === "turn" && !(m.durationMs >= SHORT_TURN_MS)) continue;
      // A turn's time belongs to the turn above it, even past midnight.
      if (m.ts && m.kind !== "turn") {
        const d = new Date(m.ts).toDateString();
        if (d !== lastDay) { items.push({ kind: "day", id: `day-${d}`, label: dayLabel(m.ts) }); lastDay = d; steps = null; }
      }
      // A question the agent asked you is part of the conversation, not a step.
      if (m.role === "tool" && !m.subagent && !m.tool?.ask) {
        if (!steps) { steps = { kind: "steps", id: `steps-${m.id}`, tools: [] }; items.push(steps); }
        steps.tools.push(m);
        continue;
      }
      steps = null;
      items.push({ kind: "msg", id: m.id, m });
    }
    for (let i = 0; i < items.length; i += 1) {
      if (items[i].kind === "steps" && items[i].tools.length === 1) {
        const m = items[i].tools[0];
        items[i] = { kind: "msg", id: m.id, m };
      }
    }
    // Sent messages, then a compaction under way below them (the /compact
    // you sent stands above its card). The card stands where its marker will
    // (compaction.js), from the size the context meter last read. The marker
    // that replaces it settles in from it.
    for (const p of pendingList) {
      if (editPlaced && p === activeEdit) continue;
      items.push({ kind: "pending", id: p.id, p });
    }
    if (t.compacting) { items.push({ kind: "compacting", id: "compacting", since: t.compacting.since, before: t.context?.used }); compactEndedAt = 0; }
    else if (msgsEl.querySelector(".compact.live")) compactEndedAt = Date.now();

    if (!items.length && transcriptNotice) {
      items.push({ kind: "error", id: `transcript-notice-${transcriptNotice}`, ic: "refresh", title: "Waiting for the conversation", text: transcriptNotice });
    } else if (!items.length && t.waking) {
      items.push({ kind: "error", id: "waking", text: "Waking the cloud machine. Your agents reopen in about a minute." });
    } else if (!items.length && !t.error) {
      items.push({ kind: "empty", id: "empty" });
    } else if (!items.length && t.error) {
      items.push({ kind: "error", id: "error", text: t.error, ...(ro ? { ic: t.roNotice?.includes("private") ? "lock" : "power", title: t.roNotice?.includes("private") ? "Not visible to you" : "Their cloud machine is asleep" } : {}) });
    }

    // A message holds the view: a day's line or a run of steps moves as
    // messages go in above it. Include the DOM template shape in message keys
    // so positional ids that change role/kind across a conversation switch or
    // edit rewind never reuse an incompatible DOM node.
    const msgShape = (m) => (m.role === "tool" && m.tool?.ask ? "asked"
      : m.role === "system" && m.kind === "peer" ? (m.peer?.idle && !m.text ? "peer-idle" : "peer")
      : `${m.role || ""}:${m.kind || ""}`);
    const itemKey = (x) => (x.kind === "msg" ? `${msgShape(x.m)}|${x.id}` : String(x.id));
    const kept = new Set(items.filter((x) => x.kind === "msg").map(itemKey));
    const anchor = seen.find((s) => kept.has(s.node.dataset.key));
    paintEarlier(t, earlier);
    reconcile(msgsEl, items, itemKey, createItem, updateItem);
    images?.prune(msgsEl);
    // Hide the bottom bouncing dots when an Interrupt & send pending message is
    // already below the stopping turn so the dots never jump below your new message.
    typing.hidden = status !== "working" || !!t.compacting || !!agent?.background || pendingList.some((p) => p.interrupt);

    const count = (t.messages || []).length;
    if (follow) { toBottom(false); requestAnimationFrame(() => { if (atBottom) toBottom(false); }); }
    else {
      // Only when it moved: in WebKit a write to scrollTop can stop a scroll
      // the trackpad is still making.
      const shift = anchor ? Math.round(anchor.node.getBoundingClientRect().top - anchor.top) : 0;
      if (shift) scroller.scrollTop += shift;
      if (count > lastCount && lastCount > 0) pill.classList.add("show");
    }
    lastCount = count;
    firstPaint = false;
    atBottom = isAtBottom() || follow;
  }

  function createItem(x) {
    if (x.kind === "day") return h(`<div class="day"></div>`);
    if (x.kind === "empty") return emptyState({ ic: "inbox", title: "No messages yet", body: "This agent has not said anything yet. Its conversation shows up here as it works." });
    if (x.kind === "error") return emptyState({ ic: x.ic || "alert", title: x.title || "Couldn't load the conversation", body: escapeHtml(x.text) });
    if (x.kind === "pending") return h(`<div class="msg user"><div class="atts" hidden></div><div class="bubble md"></div><div class="m-foot" role="status"></div></div>`);
    if (x.kind === "compacting") return h(COMPACTING_HTML);
    if (x.kind === "steps") {
      return h(`<div class="steps"><button type="button" class="tool-row steps-row" aria-expanded="false">
        <span class="t-icon"></span><span class="t-name"></span><span class="t-input"></span>${icon("chevron").replace("<svg", '<svg class="t-caret"')}</button><div class="steps-list" hidden></div></div>`);
    }
    const role = x.m.role;
    if (role === "tool" && x.m.tool?.ask) return h(`<div class="msg asked"><div class="asked-head">${icon("inbox")}<span></span></div><div class="asked-list"></div></div>`);
    if (role === "tool") {
      // The toggle covers the row; the file links in it (tool-files.js) sit above it.
      const box = h(`<div class="tool"><div class="tool-row"><button type="button" class="t-toggle" aria-expanded="false"></button>
        <span class="t-icon" aria-hidden="true"></span><span class="t-name" aria-hidden="true"></span><span class="t-input" aria-hidden="true"></span><span class="t-files" hidden></span>${icon("chevron").replace("<svg", '<svg class="t-caret"')}</div></div>`);
      return box;
    }
    if (role === "user") return h(`<div class="msg user"><div class="atts" hidden></div><div class="bubble md"></div></div>`);
    if (role === "system" && x.m.kind === "peer") {
      // A teammate that went idle with nothing to report is one line.
      if (x.m.peer.idle && !x.m.text) return h(`<div class="msg peer"><div class="peer-line">${icon("agents")}<span></span></div></div>`);
      return h(`<div class="msg peer"><div class="peer-card"><div class="peer-from">${icon("agents")}<span>From <b></b></span></div><div class="peer-title" hidden></div><div class="peer-body md"></div><button type="button" class="peer-more" hidden></button></div></div>`);
    }
    if (role === "system" && x.m.kind === "compact") {
      const fresh = compactEndedAt && Date.now() - compactEndedAt < COMPACT_FRESH_MS;
      const node = h(compactHtml(fresh));
      if (fresh) node.addEventListener("animationend", () => node.classList.remove("c-new"), { once: true });
      return node;
    }
    if (role === "system" && x.m.kind === "notice") return h(NOTICE_HTML);
    if (role === "system" && (x.m.kind === "handoff" || x.m.kind === "scheduled" || x.m.kind === "goal" || x.m.kind === "rudder")) {
      return h(`<div class="compact"><button type="button" class="compact-row" aria-expanded="false"><span class="c-line"></span><span class="c-label"><span class="c-text"></span>${icon("chevron").replace("<svg", '<svg class="t-caret"')}</span><span class="c-line"></span></button><div class="compact-sum md" hidden></div></div>`);
    }
    if (role === "system" && x.m.kind === "turn") return h(`<div class="turn-time"></div>`);
    if (role === "system") return h(`<div class="msg system"><div class="sys md"></div></div>`);
    return h(`<div class="msg assistant"><div class="md"></div></div>`);
  }

  function updateItem(node, x) {
    if (x.kind === "day") return setText(node, x.label);
    if (x.kind === "empty" || x.kind === "error") return;
    if (x.kind === "pending") {
      const p = x.p;
      const problem = PROBLEMS.has(p.state) ? problemOf(p) : null;
      node.className = `msg user ${problem ? `problem ${problem.tone}` : "pending"}`;
      node.classList.toggle("queued", p.state === "queued" || p.state === "waiting");
      const md = node.querySelector(".md");
      // A reply's quote goes above the bubble (quote-reply.js).
      const body = paintQuote(node, p.text);
      if (md.dataset.sig !== body) { renderTyped(md, body); md.dataset.sig = body; }
      md.hidden = !body;
      paintAttachments(node.querySelector(".atts"), p.files || []);
      const uploading = (p.files || []).filter((f) => !f.path).length;
      let label = p.interrupt ? "Interrupting…" : p.editTarget ? "Editing…" : "Sending…";
      if (p.state === "queued") label = p.interrupt ? "Interrupting…" : "Queued";
      else if (p.state === "waiting") label = p.editTarget ? "Editing…" : "Waiting for agent";
      else if (p.state === "sent") label = p.editTarget ? "Editing…" : "Sent";
      else if (p.state === "uploading" && uploading) label = `Uploading ${p.files.length - uploading + 1} of ${p.files.length}`;
      const foot = node.querySelector(".m-foot");
      const canEditPending = !p.acting && !p.editRequest && p.state !== "sent";
      const html = problem
        ? noteHtml(problem, p.acting, p.actingLabel)
        : `<span>${escapeHtml(label)}</span>${canEditPending ? `<button type="button" class="edit-pending" aria-label="Edit pending message">Edit</button>` : ""}`;
      foot.setAttribute("role", problem && !problem.input ? "alert" : "status");
      if (foot.dataset.h !== html) { foot.innerHTML = html; foot.dataset.h = html; }
      return;
    }
    if (x.kind === "steps") return paintSteps(node, x);
    if (x.kind === "compacting") return paintCompacting(node, x.since, x.before);
    const m = x.m;
    node.dataset.msgId = String(m.id);
    if (m.role === "tool" && m.tool?.ask) return paintAsked(node, m.tool);
    if (m.role === "tool") { node._msg = m; return paintTool(node, m); }
    if (m.kind === "compact" || m.kind === "handoff" || m.kind === "scheduled" || m.kind === "goal" || m.kind === "rudder") { node._msg = m; return paintCompact(node, m); }
    if (m.kind === "notice") return paintNotice(node, m);
    if (m.kind === "peer") { node._msg = m; return paintPeer(node, m); }
    if (m.kind === "turn") {
      node.title = Number.isFinite(m.ts) ? new Date(m.ts).toLocaleString() : "";
      return setText(node, turnLine(m.durationMs, m.ts));
    }
    if (m.kind === "command") {
      const md = node.querySelector(".md");
      const out = m.text && m.text !== m.command ? ` ${m.text}` : "";
      const sig = `cmd|${m.command || ""}|${out}`;
      if (md.dataset.sig !== sig) {
        md.replaceChildren();
        if (m.command) {
          const pill = document.createElement("span");
          pill.className = "cmd-pill";
          pill.textContent = m.command;
          md.append(pill);
        }
        if (out) md.append(out);
        md.dataset.sig = sig;
      }
      return;
    }
    const md = node.querySelector(".md");
    let text = m.role === "user" && m.command && !(m.text || "").trim().startsWith("/")
      ? `${m.command}${m.text ? `\n${m.text}` : ""}`
      : (m.text || "");
    if (m.role === "user") {
      text = paintQuote(node, text);
      md.hidden = !text;
      paintAttachments(node.querySelector(".atts"), [...(m.attachments || []).map((path) => ({ path })), ...pastedImages(m)]);
      editAction(node, m, chatEdits);
    }
    // Your own messages read as you typed them; the agents' are Markdown.
    const sig = m.role === "user" ? text : `${text}|${markdownReady()}`;
    if (md.dataset.sig !== sig) {
      if (m.role === "user") renderTyped(md, text); else renderMarkdown(md, text, chatMarkdown);
      md.dataset.sig = sig;
    }
    if (startThread && (m.role === "assistant" || m.role === "user") && !node.querySelector(":scope > .msg-thread-btn")) {
      node.appendChild(h(`<button type="button" class="msg-thread-btn" aria-label="New side thread from this message" title="New side thread from this message"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 9a2 2 0 0 1-2 2H6l-4 4V4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2z"/><path d="M18 9h2a2 2 0 0 1 2 2v11l-4-4h-6a2 2 0 0 1-2-2v-1"/></svg></button>`));
    }
  }

  // A question the agent asked you (worker/transcripts.mjs `tool.ask`): each
  // question, then the answer you gave as your own small bubble. While it is
  // open, the card above the composer takes the answer.
  function paintAsked(node, tool) {
    const { questions, answers } = tool.ask;
    const sig = JSON.stringify([questions, answers, tool.output ? tool.isError : null]);
    if (node.dataset.sig === sig) return;
    node.dataset.sig = sig;
    setText(node.querySelector(".asked-head span"), questions.length > 1 ? "Asked you" : "Asked you a question");
    const list = node.querySelector(".asked-list");
    list.replaceChildren(...questions.map((q) => {
      const row = h(`<div class="asked-row"><div class="asked-q"></div><div class="asked-a"></div></div>`);
      renderQuestion(row.querySelector(".asked-q"), q.question);
      const a = row.querySelector(".asked-a");
      const answer = answers?.[q.question];
      if (answer) setText(a, answer);
      else {
        a.classList.add("none");
        setText(a, !tool.output ? "Waiting for your answer" : answers ? "No answer" : "Not answered");
      }
      return row;
    }));
  }

  // A compacted context (compaction.js), a chat moved here from another
  // harness ("Moved from Claude · Opus 5.5", cloud/worker/handoff.mjs), a
  // scheduled task's turn, a note about the goal (a check-in) or a prompt
  // Rudder itself sent (worker/transcripts.mjs rudderPrompt): one marker
  // with what the agent continued from, the prompt it ran, the check-in or
  // what Rudder sent behind it.
  function paintCompact(node, m) {
    if (m.kind === "compact") return paintCompactMarker(node, m);
    const moved = m.kind === "handoff";
    const c = (moved ? m.handoff : { summary: m.kind === "goal" ? m.goal.detail : m.kind === "rudder" ? m.rudder.prompt : m.scheduled.prompt }) || {};
    const open = store.expanded.has(`${key}|${node.dataset.key}`) && !!c.summary;
    const row = node.querySelector(".compact-row");
    node.classList.toggle("open", open);
    node.classList.toggle("has-sum", !!c.summary);
    row.disabled = !c.summary;
    row.setAttribute("aria-expanded", String(open));
    setText(row.querySelector(".c-text"), m.text);
    const behind = moved ? "what it was handed" : m.kind === "goal" ? "the details" : m.kind === "rudder" ? "what Rudder sent" : "the prompt it ran";
    row.setAttribute("aria-label", `${m.text}.${c.summary ? ` ${open ? "Hide" : "Show"} ${behind}.` : ""}`);
    const sum = node.querySelector(".compact-sum");
    sum.hidden = !open;
    if (!open) return;
    const sig = `${c.summary}|${markdownReady()}`;
    if (sum.dataset.sig !== sig) { renderMarkdown(sum, c.summary, chatMarkdown); sum.dataset.sig = sig; }
  }

  // The context compacted (compaction.js): opened, its summary, fetched then (wholeMessage).
  function paintCompactMarker(node, m) {
    const brief = m.compact || {};
    const open = store.expanded.has(`${key}|${node.dataset.key}`) && compactHasDetail(brief);
    const loaded = open && m.detail ? wholeMessage(m) : null;
    const c = loaded ? loaded.compact || {} : open && m.detail ? { ...brief, summary: detailNote(m, "Loading the summary") } : brief;
    paintCompaction(node, c, {
      open,
      backend: store.transcripts.get(key)?.backend,
      markdown: (el, text) => {
        const sig = `${text}|${markdownReady()}`;
        if (el.dataset.sig !== sig) { renderMarkdown(el, text, chatMarkdown); el.dataset.sig = sig; }
      },
    });
  }

  // A message another agent sent this one (worker/transcripts.mjs
  // peerMessages): a teammate, a subagent or another session. A card with who
  // it is from, its summary and its text, long text cut to its first lines.
  // It is not the user's, so it has no Edit.
  function paintPeer(node, m) {
    const p = m.peer;
    const line = node.querySelector(".peer-line");
    if (line) return setText(line.querySelector("span"), p.failure ? `${p.from} stopped: ${p.failure}` : `${p.from} is idle`);
    const long = m.text.length > PEER_LONG_CHARS || m.text.split("\n").length > PEER_LONG_LINES;
    const open = long && store.expanded.has(`${key}|${node.dataset.key}`);
    node.classList.toggle("clamped", long && !open);
    setText(node.querySelector(".peer-from b"), p.from);
    const title = p.summary || (p.failure ? `Stopped: ${p.failure}` : "");
    const head = node.querySelector(".peer-title");
    setText(head, title);
    head.hidden = !title;
    const md = node.querySelector(".peer-body");
    const sig = `${m.text}|${markdownReady()}`;
    if (md.dataset.sig !== sig) { renderMarkdown(md, m.text, chatMarkdown); md.dataset.sig = sig; }
    const more = node.querySelector(".peer-more");
    more.hidden = !long;
    setText(more, open ? "Show less" : "Show more");
    more.setAttribute("aria-expanded", String(open));
  }

  // A tool card's name and one-line input. The "All agents" chat names its own tools (all-agents.js).
  function toolShown(tool) {
    const coordinator = allAgents ? coordinatorTool(tool) : null;
    if (coordinator) return { ...coordinator, icon: "agents" };
    const helper = helperTool(tool);
    if (helper) return { ...helper, icon: "agents" };
    return { name: tool.name || "Tool", input: (tool.input || "").replace(/\s+/g, " ").trim(), icon: toolIcon(tool.name) };
  }

  // A tool row's icon, or a spinner while the call runs. Kept when unchanged,
  // so the spinner turns smoothly across polls.
  function paintToolIcon(box, name) {
    if (box.dataset.ic === name) return;
    box.dataset.ic = name;
    box.innerHTML = name === "running" ? `<span class="spin t-spin"></span>` : icon(name);
  }

  function paintSteps(node, x) {
    const open = store.expanded.has(`${key}|${x.id}`);
    node._steps = x;
    node.classList.toggle("open", open);
    const row = node.querySelector(".steps-row");
    row.setAttribute("aria-expanded", String(open));
    const failed = x.tools.filter((m) => m.tool?.isError).length;
    const bgRunning = x.tools.filter((m) => m.tool?.background && !m.tool.background.status).length;
    const last = toolShown(x.tools[x.tools.length - 1].tool || {});
    const running = x.tools.findLast((m) => m.tool?.running);
    paintToolIcon(row.querySelector(".t-icon"), running || bgRunning ? "running" : failed ? "alert" : "check");
    const bgNote = bgRunning ? ` · ${bgRunning} background ${bgRunning === 1 ? "task" : "tasks"} running` : "";
    const rest = ` · ${x.tools.length} steps${failed ? ` · ${failed} failed` : ""}${bgNote}`;
    if (running) row.querySelector(".t-name").replaceChildren(runningFor(running.ts), rest);
    else setText(row.querySelector(".t-name"), `Worked${rest}`);
    setText(row.querySelector(".t-input"), open ? "" : `${last.name} ${last.input}`);
    const list = node.querySelector(".steps-list");
    images?.paint(node, open ? [] : x.tools);
    list.hidden = !open;
    if (!open) { list.replaceChildren(); return; }
    reconcile(list, x.tools.map((m) => ({ kind: "msg", id: m.id, m })), (y) => y.id, createItem, updateItem);
  }

  // A message the chat poll sent without its detail (a long tool output, a
  // subagent's work, a compaction's summary): the whole of it as last
  // fetched, or null before the first. A newer `detail` token is fetched
  // once, the older whole showing until it lands (an open subagent card
  // keeps its work on screen while it updates).
  function wholeMessage(m) {
    const k = `${key}|${m.id}`;
    const hit = store.details.get(k);
    if (!hit || (hit.detail !== m.detail && !hit.loading)) void loadDetail(m, k, hit?.message);
    return store.details.get(k)?.message || null;
  }

  // Whether the whole shown for `m` is the one its token names.
  function wholeCurrent(m) {
    const hit = store.details.get(`${key}|${m.id}`);
    return hit?.detail === m.detail && !hit.loading;
  }

  // What shows in its place while it loads, or why it did not.
  function detailNote(m, text) {
    const hit = store.details.get(`${key}|${m.id}`);
    return hit?.detail === m.detail && hit.error ? `Couldn't load this: ${hit.error}` : text;
  }

  async function loadDetail(m, k, previous) {
    const entry = { detail: m.detail, loading: true, message: previous };
    store.details.set(k, entry);
    try {
      const res = await api(detailUrl(m.id));
      if (store.details.get(k) === entry) store.details.set(k, { detail: m.detail, message: res.message });
    } catch (err) {
      if (store.details.get(k) === entry) store.details.set(k, { detail: m.detail, error: err.message, message: previous });
    } finally {
      if (!destroyed && store.details.get(k)?.detail === m.detail) paint({ hold: true });
    }
  }

  // The detail request names the page the message came from: an earlier page
  // by its cursor, the newest by the start it is pinned to (loadTranscript).
  function detailUrl(id) {
    const e = store.earlier.get(key);
    const cursor = e?.pages?.get(id);
    const page = cursor ? `&before=${encodeURIComponent(cursor)}` : e?.pin ? `&after=${encodeURIComponent(e.pin)}` : "";
    const who = ro ? `/api/app/team/transcript/detail?member=${encodeURIComponent(member)}&` : "/api/app/transcript/detail?";
    return `${who}workspace=${encodeURIComponent(ws)}&run=${encodeURIComponent(run)}&limit=300&id=${encodeURIComponent(id)}${page}`;
  }

  function paintTool(box, m) {
    if (m.subagent) {
      // Opened, the card shows its work: the whole message, or its line while that loads.
      const open = store.expanded.has(`${key}|${box.dataset.key}`);
      return paintSubagent(box, (open && wholeMessage(m)) || m, open, fileLinks);
    }
    const tool = m.tool || {};
    images?.paint(box, [m]);
    const k = `${key}|${box.dataset.key}`;
    const open = store.expanded.has(k);
    // A long output comes on its own when the row opens (wholeMessage).
    const whole = open && m.detail ? wholeMessage(m) : null;
    const loading = open && m.detail && !whole ? detailNote(m, "Loading the output") : "";
    const sig = `${tool.name}|${tool.input}|${tool.outputChars ?? tool.output?.length}|${tool.isError}|${!!tool.running}|${toolFilesSig(tool)}|${open}|${store.showMore.has(k)}|${m.detail}|${whole ? wholeCurrent(m) : loading}`;
    if (box.dataset.sig === sig) return;
    box.dataset.sig = sig;
    box.classList.toggle("error", !!tool.isError);
    box.classList.toggle("open", open);
    const row = box.querySelector(".tool-row");
    const toggle = row.querySelector(".t-toggle");
    toggle.setAttribute("aria-expanded", String(open));
    const shown = toolShown(tool);
    paintToolIcon(row.querySelector(".t-icon"), tool.running ? "running" : tool.isError ? "alert" : shown.icon);
    setText(row.querySelector(".t-name"), shown.name);
    setText(row.querySelector(".t-input"), shown.input);
    row.querySelector(".t-input").hidden = paintToolFiles(row.querySelector(".t-files"), tool, fileLinks);
    toggle.setAttribute("aria-label", `${shown.name}${tool.running ? " (running)" : tool.isError ? " (error)" : ""}: ${shown.input}. ${open ? "Collapse" : "Expand"} output`);
    let out = box.querySelector(".tool-out");
    if (!open) { out?.remove(); return; }
    if (!out) { out = h(`<div class="tool-out"></div>`); row.after(out); }
    if (tool.running) { out.innerHTML = `<div class="t-empty"></div>`; out.firstChild.appendChild(runningFor(m.ts)); return; }
    if (loading) { out.innerHTML = `<div class="t-empty"></div>`; setText(out.firstChild, loading); return; }
    const text = (whole ? whole.tool?.output : tool.output) ?? "";
    if (!text && images && tool.images?.length) { out.remove(); return; }
    if (!text) { out.innerHTML = `<div class="t-empty">No output</div>`; return; }
    const full = store.showMore.has(k);
    const long = text.length > OUT_LIMIT;
    out.innerHTML = `<pre></pre>${long ? `<div class="t-more"><span></span><button type="button" class="show-more"></button></div>` : ""}`;
    paintToolOutput(out.querySelector("pre"), long && !full ? text.slice(0, OUT_LIMIT) : text, tool, fileLinks);
    if (long) {
      const lines = text.split("\n").length;
      setText(out.querySelector(".t-more span"), full ? `${lines.toLocaleString()} lines` : `${Math.round((text.length - OUT_LIMIT) / 100) / 10}k more characters`);
      setText(out.querySelector(".show-more"), full ? "Show less" : "Show more");
    }
  }

  // Polling. The chat is asked for every CHAT_LIVE_MS while the agent works,
  // waits on an answer or a message of yours is on its way (fastPoll), else
  // every CHAT_IDLE_MS, and at once when the app's state shows the agent
  // changed (noteState). An unchanged chat is a 304 with no body, so a
  // working agent's reply shows within a second of its write.
  const CHAT_LIVE_MS = 1000;
  const CHAT_IDLE_MS = 10000;
  // After a send, how long the state and the chat stay fast until the agent
  // is seen working. A Gemini 4 Carbon or Neon turn can take tens of seconds
  // on its first step, and a slash command that starts no turn just runs this out.
  const BOOST_MS = 45000;
  let timer = null;
  let ticking = false;
  const chatLive = () => fastPoll() || (store.pending.get(key) || []).some((p) => p.state !== "failed");
  const tick = async () => {
    if (destroyed || document.hidden) return;
    ticking = true;
    // A teammate's agent: its title and status come from the team view.
    if (ro) loadTeamFor(member).then(() => { if (!destroyed) paint(); });
    try {
      await showRested();
      await loadTranscript();
    } finally {
      ticking = false;
    }
    // A foreground refresh can overlap an outstanding poll. Keep one timer.
    clearTimeout(timer);
    if (!destroyed && !document.hidden) timer = setTimeout(tick, ro ? (waking ? 10000 : 3000) : waking ? 5000 : chatLive() ? CHAT_LIVE_MS : CHAT_IDLE_MS);
  };
  // A message just went: the state at once, and the state and the chat fast
  // until the agent is seen working (noteState) or BOOST_MS passes.
  function pollSoon() {
    boostUntil = Date.now() + BOOST_MS;
    void refreshState();
    pollState();
    if (!ticking && !destroyed && !document.hidden) { clearTimeout(timer); timer = setTimeout(tick, CHAT_LIVE_MS); }
  }
  // The app's state moved on for this agent: read the chat now, not at the
  // next idle poll. When it stops working, its last words are read fresh
  // (an outstanding read may predate them).
  let stateSig = null;
  let wasRunning = false;
  function noteState() {
    const a = agentNow();
    if (!a) return;
    const running = isRunning(a.status);
    if (running) { boostUntil = 0; lastSentAt = 0; }
    const sig = [a.status, a.updatedAt, a.phase, a.lastMessage, pendingAsks(a).length].join("|");
    const moved = stateSig !== null && sig !== stateSig;
    const before = wasRunning;
    stateSig = sig;
    wasRunning = running;
    if (!moved || destroyed || document.hidden) return;
    if (running && !before) tray?.poke();
    if (before && !running) { lastSentAt = 0; loadTranscript({ replace: true }); return; }
    // Polled every CHAT_LIVE_MS while it worked: that covers it. Otherwise
    // read now, and the next poll is timed for what the agent does now.
    if (!before && !ticking) { clearTimeout(timer); timer = setTimeout(tick, 0); }
  }
  let lastWakeAt = 0;
  const wakeChat = (replace = false) => {
    if (destroyed || document.hidden || el.classList.contains("tab-off")) return;
    if (checkingItem) recheckInput();
    lastWakeAt = Date.now();
    clearTimeout(timer);
    if (replace) {
      void loadTranscript({ replace: true }).finally(() => {
        if (!destroyed && !document.hidden) {
          clearTimeout(timer);
          timer = setTimeout(tick, ro ? (waking ? 10000 : 3000) : waking ? 5000 : chatLive() ? CHAT_LIVE_MS : CHAT_IDLE_MS);
        }
      });
      return;
    }
    void tick();
  };
  const onVis = () => {
    clearTimeout(timer);
    if (document.hidden) resetInput();
    else wakeChat(true);
  };
  const onWinFocus = () => {
    if (Date.now() - lastWakeAt < 1000) return;
    wakeChat(true);
  };
  document.addEventListener("visibilitychange", onVis);
  window.addEventListener("focus", onWinFocus);
  const stopMarkdownReady = onMarkdownReady(() => { if (el.isConnected) paint(); });
  tick();

  return {
    el,
    update: () => { noteState(); paint(); missionDeck?.update?.(); agentPreviewBtn?.update?.(); threadsBtn?.sync?.(); },
    wake: () => wakeChat(true),
    openModelPicker: chatModel?.open,
    readingPosition() {
      if (isAtBottom()) return { bottom: true };
      const first = onScreen()[0];
      return first && { key: first.node.dataset.key, offset: first.top - scroller.getBoundingClientRect().top };
    },
    restoreReadingPosition(position) {
      if (position.bottom) return newestMessage();
      const node = [...msgsEl.children].find((item) => item.dataset.key === position.key);
      if (!node) return;
      scroller.scrollTop += node.getBoundingClientRect().top - scroller.getBoundingClientRect().top - position.offset;
      atBottom = isAtBottom();
    },
    // The Cmd+K palette's "Show agent's terminal" (paletteCommands). A teammate's agent has none.
    terminal: ro ? null : { isOpen: () => terminalOpen(ws, run), set: setTerm },
    diff: ro || allAgents ? null : {
      isOpen: () => diffOpen(),
      toggle: () => { void toggleDiffPanel(diffTarget); },
      open: () => { void openDiffPanel(diffTarget); },
      guide: () => { void openDiffGuide(diffTarget); },
      hooks: { onSendReview: diffTarget.onSendReview, onInsertReview: diffTarget.onInsertReview },
    },
    preview: ro || allAgents ? null : {
      isOpen: () => previewOpen(),
      toggle: () => { void togglePreviewPanel(previewTarget); },
      open: () => { void openPreviewPanel(previewTarget); },
      hooks: { onQuotePreview: previewTarget.onQuotePreview },
    },
    // Alt+V and Alt+B (the keydown listener after mountCommandPalette).
    chat: { previous: previousMessage, newest: newestMessage },
    // Cmd+F and Search everything's messages (mountChatFindKey, mountGlobalSearch).
    find,
    destroy() {
      destroyed = true;
      resetInput();
      clearTimeout(timer);
      inflight?.abort();
      for (const k of store.details.keys()) if (k.startsWith(`${key}|`)) store.details.delete(k);
      stopMarkdownReady();
      fastPolls.delete(fastPoll);
      mountedChats.delete(chatEntry);
      document.removeEventListener("visibilitychange", onVis);
      window.removeEventListener("focus", onWinFocus);
      resizeObs.disconnect();
      images?.destroy();
      agentStats.destroy();
      contextMeter.destroy();
      goalChip.destroy();
      tray?.destroy();
      runningStrip.destroy();
      quoteReply?.destroy();
      find?.destroy();
      missionDeck?.destroy?.();
      agentPreviewBtn?.destroy?.();
      if (screen?.el === el) document.title = "Rudder";
    },
  };
}

/* ------------------------------------------------------------------ */
/* Viewport, polling, boot                                             */
/* ------------------------------------------------------------------ */

function syncViewport() {
  const vv = window.visualViewport;
  const root = document.documentElement;
  if (!vv) return;
  root.style.setProperty("--vvh", `${vv.height}px`);
  root.style.setProperty("--vvtop", `${vv.offsetTop}px`);
  document.body.classList.toggle("kb-open", window.innerHeight - vv.height > 120);
  if (window.scrollY !== 0 && !vv.offsetTop) window.scrollTo(0, 0);
}
window.visualViewport?.addEventListener("resize", syncViewport);
window.visualViewport?.addEventListener("scroll", syncViewport);
syncViewport();

let stateTimer = null;
// The open agent screen asks for a faster cadence while its agent is running
// or waiting on an answer, so a new prompt shows up promptly.
// Open agent screens that want state polled fast (a live agent, an open prompt).
const fastPolls = new Set();
function pollState() {
  clearTimeout(stateTimer);
  if (document.hidden) return;
  stateTimer = setTimeout(async () => {
    if (!document.hidden) await refreshState({ poll: true });
    pollState();
  }, stateQuiet ? 0 : [...fastPolls].some((f) => f()) ? 1500 : 4000);
}
// Back in view (a tab, the Mac window, the iPhone app's foreground through
// rudderRefresh): a deploy since this page opened reloads it (build-check.js).
const checkBuild = createBuildCheck({
  current: document.querySelector('meta[name="rudder-build"]')?.content,
  fetchShell: async () => {
    const res = await fetch("/app", { cache: "no-cache", credentials: "same-origin" });
    if (!res.ok) throw new Error(`shell ${res.status}`);
    return res.text();
  },
  // The iPhone and Mac apps show no "leave page?" prompt: a file being
  // edited holds the reload until it is saved or closed.
  reload: () => location.reload(),
  holds: unsavedFileEdits,
});
let lastWindowFocusRefreshAt = 0;
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) { lastWindowFocusRefreshAt = Date.now(); refreshState(); void checkBuild(); }
  pollState();
});
window.addEventListener("focus", () => {
  if (document.hidden || Date.now() - lastWindowFocusRefreshAt < 1500) return;
  lastWindowFocusRefreshAt = Date.now();
  void refreshState();
  void checkBuild();
  pollState();
});
document.addEventListener("visibilitychange", () => { if (!document.hidden) checkQuiet(); });
window.addEventListener("focus", checkQuiet);
window.addEventListener("online", checkQuiet);
// Re-render relative times every 30s even when data holds still.
setInterval(() => { if (!document.hidden) screen?.update?.(); }, 30000);

// Cmd+K (command-palette.js): the rows for the page on screen. The agent's
// terminal, then a new chat for the project on screen and the open chat's
// notes, the app's pages, and agents and projects to jump to. Older agents,
// and a new chat in the other projects, show once something is typed.
function paletteCommands() {
  if (store.signedOut) return [];
  const route = parseRoute(location.pathname);
  const projects = sortProjects(store.state?.projects || []);
  const here = ["project", "agent"].includes(route.name) ? projects.find((p) => p.workspaceId === route.ws) : null;
  const name = (p) => p.name || p.repo || "Project";
  const go = (path) => () => navigate(path);
  // A new chat starts from its project's task box (newChat).
  const startChat = (p) => () => newChat(p.workspaceId);
  const rows = [];
  // The machine's shell (shell-panel.js), from any page, then the terminal of
  // the agent on screen, which is the agent's own and read only.
  const shell = shellOpen();
  rows.push({ label: shell ? "Close terminal" : "Terminal", detail: "A shell on your cloud machine",
    icon: icon("terminal"), keywords: ["shell", "console", "bash", "ssh", "open"], run: () => { void setShell(!shell); } });
  const term = screen?.terminal;
  if (term) {
    const open = term.isOpen();
    rows.push({ label: open ? "Hide agent's terminal" : "Show agent's terminal", detail: findAgent(route.ws, route.run)?.title || "",
      icon: icon("terminal"), keywords: ["screen", "tui"], run: () => term.set(!open) });
  }
  const diffCtl = screen?.diff;
  if (diffCtl) {
    const open = diffCtl.isOpen();
    rows.push({
      label: open ? "Hide changes" : "Changes",
      detail: /Mac/.test(navigator.platform) ? "Cmd+Shift+D" : "Ctrl+Shift+D",
      icon: icon("diff"),
      keywords: ["diff", "review", "changes", "git", "jj", "commits"],
      run: () => diffCtl.toggle(),
    });
    rows.push({
      label: "Changes walkthrough (Guide)",
      detail: "Chapter-by-chapter diff guide",
      icon: icon("diff"),
      keywords: ["guide", "walkthrough", "chapters", "architecture", "diff"],
      run: () => diffCtl.guide(),
    });
  }
  const previewCtl = screen?.preview;
  if (previewCtl) {
    const open = previewCtl.isOpen();
    rows.push({
      label: open ? "Hide live preview" : "Live preview",
      detail: /Mac/.test(navigator.platform) ? "Option+P" : "Alt+P",
      icon: icon("globe"),
      keywords: ["preview", "ports", "localhost", "browser", "tailnet"],
      run: () => previewCtl.toggle(),
    });
  }
  const blockedCount = needsList().length;
  if (blockedCount > 0) {
    rows.push({
      label: `Review what needs you (${blockedCount})`,
      detail: /Mac/.test(navigator.platform) ? "Option+N" : "Alt+N",
      icon: icon("inbox"),
      keywords: ["triage", "needs", "approve", "questions", "inbox"],
      run: () => openNeedsDeck({ store, navigate }),
    });
  }
  if (route.name === "all" || route.name === "all-agent") rows.push({ label: "New chat", detail: "All agents", icon: icon("plus"), run: go(`${ALL_PATH}/new`) });
  if (here) {
    rows.push({ label: "New chat", detail: name(here), icon: icon("plus"), keywords: ["agent", "task"], run: startChat(here) });
  }
  const chat = route.name === "agent" ? findAgent(route.ws, route.run) : null;
  if (chat && !chat.pending) {
    rows.push({ label: "Branch agent", detail: chat.title || chat.task || "Untitled agent", icon: icon("branch"), keywords: ["branch", "fork", "duplicate", "copy", "clone"], run: () => branchAgent({ ws: route.ws, run: route.run, title: chat.title, backend: chat.backend }) });
    rows.push({ label: "Side question (/btw)", detail: chat.title || chat.task || "Untitled agent", icon: icon("inbox"), keywords: ["btw", "side", "question", "quick"], run: () => { void openBtw({ ws: route.ws, run: route.run, findAgent, onPromote: null }); } });
    rows.push({ label: "Notes", detail: chat.title || chat.task || "Untitled agent", icon: NOTES_ICON, run: () => openNotes({ ws: route.ws, run: route.run, findAgent }) });
  }
  const find = activeFind();
  if (find) rows.push({ label: sideHasFocus() && sideOccupant()?.find?.() ? "Find in file" : "Find in chat", detail: /Mac/.test(navigator.platform) ? "Cmd+F" : "Ctrl+F", icon: icon("search"), keywords: ["search"], run: () => find.open() });
  rows.push({ label: "Search everything", detail: "Agents, projects and messages", icon: icon("search"), keywords: ["find", "messages"], run: openGlobalSearch });
  rows.push(
    { label: "All agents", detail: "One chat with every agent", icon: icon("agents"), run: go(ALL_PATH) },
    { label: "All projects", icon: icon("code"), keywords: ["home"], run: go("/app") },
    { label: "Files", icon: icon("folder"), run: go("/app/files") },
    { label: "Machine & Cache", detail: "Warm snapshots, overlay forks, sccache and remote cache", icon: icon("server"), keywords: ["vfs", "cache", "warm", "sccache", "burst", "disk"], run: openMachine },
    { label: "Digest", icon: icon("sun"), run: go(digestPath(null)) },
    ...(hasTeam(store.state) ? [{ label: "Team", icon: icon("users"), run: go(teamPath()) }] : []),
    { label: "Monitors", detail: "What is being watched for you, and what needs you", icon: icon("eye"), keywords: ["monitor", "watch", "checks", "reminders", "alerts"], run: go(MONITORS_PATH) },
    { label: "Schedule a task", detail: "Run a project goal hourly, daily or weekly", icon: icon("refresh"), keywords: ["routines", "recurring", "schedule", "automate"], run: () => app.openMonitors("routine") },
    { label: "Notifications", detail: "Alerts on every device, and your webhook", icon: icon("inbox"), keywords: ["notifications", "alerts", "webhook", "ping"], run: () => app.openNotifications() },
    { label: "Settings", icon: icon("settings"), run: openSettings },
    { label: "Report feedback or bug", detail: "Creates an anonymized GitHub issue", icon: icon("inbox"), keywords: ["feedback", "bug", "issue", "report", "support"], run: () => openFeedbackModal() },
    { label: "Add project", icon: icon("plus"), run: openAddProject },
  );
  const agents = projects.flatMap((p) => (p.agents || []).filter((a) => !a.pending).map((a) => ({ p, a })))
    .sort((x, y) => (y.a.updatedAt || 0) - (x.a.updatedAt || 0));
  for (const { p, a } of agents) {
    const st = agentStatus(a);
    rows.push({ label: a.title || a.task || "Untitled agent", detail: `${name(p)} · ${st.label}`,
      icon: `<span class="dot ${st.cls}${st.live ? " live" : ""}"></span>`, keywords: [name(p)],
      searchOnly: groupOf(p, a) === "inactive", run: go(agentPath(p.workspaceId, a.id)) });
  }
  for (const p of projects) rows.push({ label: name(p), detail: p.repo && p.repo !== p.name ? p.repo : "", icon: icon("code"), run: go(projectPath(p.workspaceId)) });
  for (const p of projects) {
    if (p === here) continue;
    rows.push({ label: `New chat in ${name(p)}`, icon: icon("plus"), keywords: ["agent", "task"], searchOnly: true, run: startChat(p) });
  }
  return rows;
}
function activeFind() {
  if (store.signedOut) return null;
  const side = sideHasFocus() ? sideOccupant()?.find?.() : null;
  if (side) return side;
  const main = typeof screen?.find === "function" ? screen.find() : screen?.find;
  return main || sideOccupant()?.find?.() || null;
}
mountCommandPalette(paletteCommands);
// Cmd+F finds in the focused chat, file preview, folder or artifact (chat-find.js);
// Cmd+Shift+F searches every agent, project and chat (global-search.js). The Mac
// app's Edit menu calls them too (window.rudderFindInChat, window.rudderSearchEverything).
mountChatFindKey(activeFind);
mountGlobalSearch({
  state: () => (store.signedOut ? null : store.state),
  navigate,
  openChat: (path) => { navigate(path); return typeof screen?.find === "function" ? screen.find() : screen?.find || null; },
  agentPath, projectPath, agentStatus,
});
// Ctrl+` opens and closes the agent's terminal from anywhere, the terminal
// itself included, as in VS Code. Esc stays with the terminal's programs.
document.addEventListener("keydown", (e) => {
  if (e.code !== "Backquote" || !e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || e.repeat) return;
  const term = screen?.terminal;
  if (!term || document.querySelector("dialog[open]")) return;
  e.preventDefault();
  term.set(!term.isOpen());
}, { capture: true });
// Cmd+Shift+D (Ctrl+Shift+D elsewhere) and Option/Alt+D toggle the Changes
// diff panel on a project or agent screen.
document.addEventListener("keydown", (e) => {
  if (e.repeat || document.querySelector("dialog[open]")) return;
  const mac = /Mac|iPhone|iPad|iPod/.test(navigator.platform);
  const modShiftD = e.code === "KeyD" && e.shiftKey && !e.altKey && (mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey);
  const altD = e.code === "KeyD" && e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey && !document.activeElement?.closest(".tp");
  if (!modShiftD && !altD) return;
  const diffCtl = screen?.diff;
  if (!diffCtl) return;
  e.preventDefault();
  diffCtl.toggle();
}, { capture: true });
// Option/Alt+P toggles the Live Preview panel on a project or agent screen.
document.addEventListener("keydown", (e) => {
  if (e.repeat || document.querySelector("dialog[open]")) return;
  if (e.code !== "KeyP" || !e.altKey || e.metaKey || e.ctrlKey || e.shiftKey || document.activeElement?.closest(".tp")) return;
  const previewCtl = screen?.preview;
  if (!previewCtl) return;
  e.preventDefault();
  previewCtl.toggle();
}, { capture: true });
bindNeedsDeckShortcuts({ store, navigate });
// Alt+V and Alt+B walk the open chat (AgentScreen), the composer focused or
// not: back one of your messages per press, and down to the newest. They match e.code,
// as Option+V and Option+B arrive in e.key as "√" and "∫". The terminal keeps
// them: Option is Meta there, and Meta+B moves back a word.
document.addEventListener("keydown", (e) => {
  if (!e.altKey || e.metaKey || e.ctrlKey || e.shiftKey || (e.code !== "KeyV" && e.code !== "KeyB")) return;
  const chat = screen?.chat;
  if (!chat || document.querySelector("dialog[open]") || document.activeElement?.closest(".tp")) return;
  e.preventDefault();
  if (e.code === "KeyV") chat.previous();
  else chat.newest();
}, { capture: true });

// The iOS shell's 9:01 notification, tapped: open the newest digest.
window.rudderOpenDigest = () => { if (!store.signedOut) navigate(digestPath(null)); };
// The Mac shell opening a page (a notification, the menu bar, Cmd+,): move
// within the app, never reload it. Settings focuses an open Settings tab or
// opens one to the left of the current tab.
window.rudderOpenPath = ({ path } = {}) => {
  if (store.signedOut || typeof path !== "string" || !/^\/app(\/|\?|$)/.test(path)) return;
  if (path === "/app/settings") { openSettingsTab(); return; }
  navigate(path);
};

window.rudderRefresh = () => {
  nativeSignInRequested = false;
  void checkBuild();
  return refreshState().then(approvePendingComputer);
};
// A computer's approve code that waited for this phone to sign in.
function approvePendingComputer() {
  if (store.signedOut || !store.state) return;
  const code = takePendingApprove();
  if (code) openComputerSignIn(code);
}

function restoreLastRoute() {
  if (depth) return;
  const here = parseRoute(location.pathname);
  let path = location.pathname;
  if (here.name === "home") {
    const last = ls.get("rudder.lastRoute");
    if (!last || Date.now() - last.at > 24 * 3600 * 1000) return;
    path = last.path || "";
  } else if (!phoneHistory()) return;
  // A notification can launch the phone directly into a chat or thread.
  // Give it the same way home as a conversation restored after a restart.
  const r = parseRoute(path);
  if (r.name !== "project" && r.name !== "agent") return;
  if (!KEEP_HISTORY) { history.replaceState({ depth: 0 }, "", path); return; }
  history.replaceState({ depth: 0 }, "", "/app");
  pushPage(projectPath(r.ws));
  if (r.name === "agent") pushPage(agentPath(r.ws, r.run));
  if (r.thread) pushPage(path);
}

noteAppOpened();
if (!history.state) history.replaceState({ depth: 0 }, "", location.pathname + location.search);
// /app/join/<token> and /app/link/slack/<code> need an account: if signing in
// comes first, the link is waiting afterwards.
if (parseRoute(location.pathname).needsAccount) rememberPendingLink(location.pathname);
// /app/pair?code=ABCD-EFGH (the link `rudder cloud app` prints) signs in here.
const pairFromLink = location.pathname === "/app/pair" ? new URLSearchParams(location.search).get("code") : null;
// /app/approve?code=K7P-4QX (the QR `rudder login` prints) approves a computer
// once this phone is signed in.
const approveFromLink = location.pathname === "/app/approve" ? new URLSearchParams(location.search).get("code") : null;
if (approveFromLink) {
  ls.set(APPROVE_KEY, { code: formatComputerCode(approveFromLink), at: Date.now() });
  history.replaceState({ depth: 0 }, "", "/app");
}
if (pairFromLink && !NATIVE) {
  history.replaceState({ depth: 0 }, "", "/app");
  redeemPairCode(pairFromLink, null);
} else if (!approveFromLink) {
  restoreLastRoute();
}
store.lastSeen = lastSeen();
mountScreen();
refreshState().then(() => {
  pollState();
  approvePendingComputer();
});

if (!NATIVE && "serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "localhost")) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/app/sw.js", { scope: "/app" })
      .catch(() => navigator.serviceWorker.register("/app/sw.js", { scope: "/app/" }))
      .then(watchWorkerInstall)
      .catch((err) => console.warn("service worker not registered", err));
  });
}

// The tools an agent starts and talks to its helpers with (native
// agent_mcp.rs). An agents_start call whose helper is running shows as its
// subagent card instead (worker/transcripts.mjs attachHelpers).
const HELPER_TOOLS = { agents_start: "Start a helper", agents_result: "Wait for a helper", agents_send: "Message a helper" };

function helperTool(tool) {
  const name = /^mcp__rudder_agents__(agents_[a-z]+)$/.exec(tool.name || "")?.[1];
  if (!HELPER_TOOLS[name]) return null;
  const field = (key) => new RegExp(`"${key}":\\s*"([^"]+)"`).exec(tool.input || "")?.[1] || "";
  return { name: HELPER_TOOLS[name], input: name === "agents_start" ? field("model") : field("run_id") };
}
