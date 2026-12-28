// Shared plumbing for every screen: the native bridge, storage, the API
// client, toasts, dialogs, sheets and product events. app.js fills `app` with
// the router and store so the feature modules can reach them without a cycle.
import { h, icon } from "/app/render.js";

/** Filled in by app.js at boot: navigate, refreshState, store, updateScreen, ... */
export const app = {};

/* Native shell bridge ------------------------------------------------ */

export const NATIVE = window.RUDDER_NATIVE || null;
/** "ios" | "mac" | null: which native shell, if any, hosts this page. */
export const PLATFORM = NATIVE?.platform || null;
export function postNative(msg) {
  try { window.webkit?.messageHandlers?.rudder?.postMessage(msg); } catch { /* not in the shell */ }
}
/** Save the file a download link (`/api/app/file-download/...`) serves. The
 * iPhone and Mac apps' web views save nothing, so there the system browser
 * fetches the link; it needs no session. */
export function saveLink(url, name) {
  const href = new URL(url, location.href).href;
  if (NATIVE) { postNative({ type: "openExternal", url: href }); return; }
  const a = document.createElement("a");
  a.href = href; a.download = name;
  document.body.append(a); a.click(); a.remove();
}
export function openExternal(url) {
  if (!url) return;
  if (NATIVE) postNative({ type: "openExternal", url });
  else window.open(url, "_blank", "noopener,noreferrer");
}

/* Images: copy and download ------------------------------------------ */

// The Mac app from 6.15.0 (RUDDER_NATIVE.images) puts images on the
// pasteboard, GIFs still moving, and saves them itself: a web view can do
// neither. It answers here, also for its own right-click menu.
if (NATIVE?.images) {
  window.rudderImageCopied = ({ ok, error }) => (ok ? toast("Image copied") : toast(error, { error: true }));
  window.rudderDownloaded = ({ ok, name, path, error }) => (ok
    ? toast(`Saved ${name} to Downloads`, { action: { label: "Show in Finder", run: () => postNative({ type: "showDownload", path }) } })
    : toast(`Could not download: ${error}`, { error: true }));
}
async function sendImage(type, blob, name) {
  const url = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
  postNative({ type, name, mime: blob.type, data: url.slice(url.indexOf(",") + 1) });
}
/** Copy an image so other apps can paste it. Browsers only take a PNG. */
export async function copyImage(blob, name) {
  if (NATIVE?.images) { await sendImage("copyImage", blob, name); return; }
  const png = blob.type === "image/png" ? blob : toPng(blob);
  // Safari wants the write inside the click, so the PNG goes in as a promise.
  await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
  toast("Image copied");
}
async function toPng(blob) {
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    canvas.getContext("2d").drawImage(img, 0, 0);
    return await new Promise((resolve, reject) => canvas.toBlob((png) => (png ? resolve(png) : reject(new Error("Could not convert the image"))), "image/png"));
  } finally {
    URL.revokeObjectURL(url);
  }
}
export async function saveImage(blob, name) {
  if (NATIVE?.images) { await sendImage("saveImage", blob, name); return; }
  // The iPhone's share sheet has Save Image and Save to Files.
  if (PLATFORM === "ios") {
    try { await navigator.share({ files: [new File([blob], name, { type: blob.type })] }); }
    catch (err) { if (err.name !== "AbortError") throw err; }
    return;
  }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}

/* Small utilities ---------------------------------------------------- */

export const ls = {
  get(k, d = null) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode */ } },
  remove(k) { try { localStorage.removeItem(k); } catch { /* private mode */ } },
};
export const coarse = matchMedia("(pointer: coarse)").matches;
// Size a text box to its content. Measuring collapses the box, and that lays
// out the page around it: the chat above the composer grows and its scroll
// clamps. WebKit has no scroll anchoring to undo that, so the transcript jumped
// off the bottom on every keystroke. The box's parent holds its height while
// the box collapses, so nothing outside moves. The box collapses to height 0,
// not auto: a parent that stretches its children (the chat's .slash-input, a
// flex row) stretches an auto box to the height it holds, so the box measured
// its old height and never shrank. It measures without a scrollbar: a classic
// one (a Mac with a mouse) narrows the text, which then wraps a line early.
// scrollHeight leaves out the border, which a border-box height includes.
// `resized(grew)` runs before the parent lets go, with how many pixels taller
// the box got (negative: shorter). The page is then laid out with the taller
// of the two boxes, so a chat above can follow it before it ever shrinks.
export function fitTextarea(ta, resized) {
  const box = ta.parentElement;
  const was = ta.offsetHeight;
  box.style.minHeight = `${box.offsetHeight}px`;
  ta.style.height = "0";
  ta.style.overflowY = "hidden";
  ta.style.height = `${ta.scrollHeight + ta.offsetHeight - ta.clientHeight}px`;
  ta.style.overflowY = "";
  const grew = resized ? ta.offsetHeight - was : 0;
  if (grew) resized(grew);
  box.style.minHeight = "";
}
export { toMs, rel } from "./time.js";

export const TIME_ZONE = (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || ""; } catch { return ""; } })();

/* API ---------------------------------------------------------------- */

export class ApiError extends Error { constructor(msg, status, waking = false, needsUpdate = false) { super(msg); this.status = status; this.waking = waking; this.needsUpdate = needsUpdate; } }
// Errors the server marked `needsUpdate` (the cloud machine is too old for the
// request): a toast showing one offers Update now (home-update.js).
const needsUpdateMessages = new Set();

function authHeaders() {
  const headers = { Accept: "application/json" };
  const token = NATIVE?.token || ls.get("rudder.token");
  if (token) headers.Authorization = `Bearer ${token}`;
  // The morning digest arrives at 9:01 on this phone's clock.
  if (TIME_ZONE) headers["X-Rudder-Timezone"] = TIME_ZONE;
  // Which client this is (web, mac, ios), for the server's product events.
  headers["X-Rudder-Platform"] = PLATFORM || "browser";
  return headers;
}

export async function apiBlob(path, { signal } = {}) {
  const res = await request(path, { method: "GET", headers: { ...authHeaders(), Accept: "image/*" }, signal });
  if (!res.ok) return answer(res);
  return res.blob();
}

export async function api(path, { method = "GET", body, raw, signal } = {}) {
  const headers = authHeaders();
  if (raw) headers["Content-Type"] = raw.type || "application/octet-stream";
  else if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await request(path, { method, headers, signal, body: raw || (body !== undefined ? JSON.stringify(body) : undefined) });
  return answer(res, { whole: true });
}

/**
 * A poll (the app's state, a chat) with the ETag of the copy the caller has:
 * `{ data, etag }`, where `data` is null when that copy is still current (a
 * 304, no body). `heard` is called as the answer and each part of it arrives.
 */
export async function pollApi(path, { etag = null, signal, heard } = {}) {
  const headers = authHeaders();
  if (etag) headers["If-None-Match"] = `"${etag}"`;
  const res = await request(path, { method: "GET", headers, signal });
  heard?.();
  const tag = (res.headers.get("ETag") || "").replace(/^W\//, "").replace(/"/g, "") || null;
  if (res.status === 304) return { data: null, etag: tag };
  const parts = heard && res.body?.pipeThrough(new TransformStream({ transform(part, out) { heard(); out.enqueue(part); } }));
  return { data: await answer(parts ? new Response(parts, res) : res), etag: tag };
}

/*
 * Live polls (the app's state, the open chat). A connection can go silent
 * without failing (Wi-Fi to cell, a laptop waking), and then a poll waits for
 * minutes. When none of them has received a byte for `quietLimit`, they all end
 * and their callers ask again. Bytes, not total time: a slow link still
 * delivering a big answer is left alone, and so is a chat the machine is slow
 * to read while the state still answers. The clock waits for the first answer,
 * which shows how slow this link and server are. Reads only: a send is never
 * ended here, since asking twice could run an agent twice.
 *
 * 12 seconds fits how Chromium replaces a silent HTTP/2 connection: it checks
 * one only when a request starts over 10 s after the last byte, and gives up on
 * it 10 s later. Asking again sooner skips that check, and a poll sent on
 * coming back to the app outlasts it.
 */
const QUIET_MS = 12_000;
const QUIET_MAX_MS = 80_000;
const livePolls = new Set();
let quietLimit = null; // until the first answer
let quietBefore = false; // the last polls were ended for silence too
let quietTimer = null;
let heardAt = 0;
let worker = null;

/** Watches the service worker: installing a build downloads all of it, which
 * can leave a slow link no room for a poll. The clock waits for that, and after
 * a failed install, whose data is still arriving, for the next answer. */
export function watchWorkerInstall(registration) {
  worker = registration.installing;
  registration.addEventListener("updatefound", () => { worker = registration.installing; });
}

/** Also called when the app is back in front or online: timers stop while a computer sleeps. */
export function checkQuiet() {
  clearTimeout(quietTimer);
  if (!livePolls.size || !quietLimit) return;
  if (worker?.state === "installing" || worker?.state === "redundant") heardAt = Date.now();
  const left = heardAt + quietLimit - Date.now();
  if (left > 0) { quietTimer = setTimeout(checkQuiet, left); return; }
  // Hidden, or this timer is far too late: the page was asleep, which says
  // nothing about the connection. Ask again without an error.
  const slept = document.hidden || left < -5000;
  // One silence can be a busy link. Say so once the retry, given twice as long, is silent too.
  const untold = slept || !quietBefore;
  if (!slept) { quietBefore = true; quietLimit = Math.min(quietLimit * 2, QUIET_MAX_MS); }
  const ended = [...livePolls];
  // Before their replacements join, so the first of those starts the clock again.
  livePolls.clear();
  for (const end of ended) end(untold);
}

/** pollApi for a live poll. One ended for silence throws an error marked
 * `quiet`, and `untold` when there is nothing to tell the user yet. */
export async function livePoll(path, { etag, signal } = {}) {
  const life = new AbortController();
  const asked = Date.now();
  let ended = null;
  let answered = false;
  const end = (untold) => {
    ended = Object.assign(new ApiError("Can't reach Rudder. Check your connection.", 0), { quiet: true, untold });
    life.abort();
  };
  const heard = () => {
    heardAt = Date.now();
    quietBefore = false;
    if (worker?.state === "redundant") worker = null;
    const first = !quietLimit;
    // A link this slow to answer gets twice that long next time.
    if (!answered) quietLimit = Math.min(Math.max(QUIET_MS, (heardAt - asked) * 2), QUIET_MAX_MS);
    answered = true;
    if (first) checkQuiet();
  };
  signal?.addEventListener("abort", () => life.abort());
  livePolls.add(end);
  if (livePolls.size === 1) { heardAt = asked; checkQuiet(); }
  try {
    const polled = await pollApi(path, { etag, signal: life.signal, heard });
    // Ended partway through the body, which `answer` reads as an empty one.
    if (ended) throw ended;
    return polled;
  } catch (err) {
    throw ended || err;
  } finally {
    livePolls.delete(end);
  }
}

// The shape of an API path for error events: "send", "pair/finish". Ids and
// anything typed never go out (product-analytics.ts routeTemplate).
function routeTemplate(path) {
  const parts = String(path).split("?")[0].replace(/^\/+api\/app\/?/, "").split("/").filter(Boolean).slice(0, 2);
  return parts.map((part) => (/^[a-z][a-z-]{1,23}$/.test(part) ? part : ":id")).join("/") || "app";
}

// One client_error for each stretch offline, sent once a request gets through
// again (it could not be sent before).
let offlineRoute = null;
// A poll that keeps failing is one error a minute for its route, not one a poll.
const serverErrorAt = new Map();
async function request(path, { method, headers, signal, body }) {
  let res;
  try {
    res = await fetch(path, { method, headers, credentials: "same-origin", cache: "no-store", signal, body });
  } catch (error) {
    if (error?.name !== "AbortError") offlineRoute ??= routeTemplate(path);
    throw new ApiError("Can't reach Rudder. Check your connection.", 0);
  }
  if (offlineRoute) {
    const route = offlineRoute;
    offlineRoute = null;
    track("client_error", { kind: "network_offline", route, status: 0 });
  }
  // 503 is a machine waking up, which every caller waits out.
  if (res.status >= 500 && res.status !== 503) {
    const route = routeTemplate(path);
    if (Date.now() - (serverErrorAt.get(route) || 0) > 60_000) {
      serverErrorAt.set(route, Date.now());
      track("client_error", { kind: "api_5xx", route, status: res.status });
      if (!String(path).startsWith("/api/app/feedback")) {
        app.autoReportError?.({ errorKind: "api_5xx", errorText: `API ${res.status} on ${route}` });
      }
    }
  }
  return res;
}

/** `whole`: a body cut off part way is an error. A poll takes it as no news and asks again. */
async function answer(res, { whole = false } = {}) {
  if (res.status === 401) { app.onSignedOut?.(); throw new ApiError("Signed out", 401); }
  let data = null;
  try {
    const text = await res.text();
    if (text) data = JSON.parse(text);
  } catch (error) {
    if (error?.name === "AbortError" && whole) throw error;
    if (whole && res.ok) throw new ApiError("The connection was lost while loading.", 0);
  }
  if (!res.ok) {
    const err = new ApiError(data?.error || `${res.status} ${res.statusText || "Request failed"}`.trim(), res.status, !!data?.waking, data?.needsUpdate === true);
    err.transcriptUnavailable = data?.transcriptUnavailable === true;
    if (err.needsUpdate) needsUpdateMessages.add(err.message);
    throw err;
  }
  return data;
}

/** Toast an API error unless it is the sign-out every screen already handles. */
export function showError(err) {
  if (err?.status !== 401) toast(err?.message || "Something went wrong", { error: true });
}

/**
 * Product events (the tour, orgs, integrations...). Fire and forget: a
 * failed or refused event never reaches the person using the app.
 */
export function track(name, props) {
  try {
    const headers = authHeaders();
    headers["Content-Type"] = "application/json";
    fetch("/api/app/event", {
      method: "POST", headers, credentials: "same-origin", cache: "no-store", keepalive: true,
      body: JSON.stringify({ name, props: { platform: PLATFORM || "browser", app_version: APP_VERSION, session_id: visit.id, ...(props || {}) } }),
    }).catch(() => {});
  } catch { /* never throws */ }
}

/*
 * Visits. One runs from the app coming to the front until it is hidden, and
 * every event carries its id. Coming back within half an hour continues the
 * same id, so a glance at another app does not split a visit's events; each
 * time in front is still its own session_started and session_ended.
 */
const APP_VERSION = typeof NATIVE?.version === "string" ? NATIVE.version : "web";
const VISIT_IDLE_MS = 30 * 60 * 1000;
const visit = { id: crypto.randomUUID(), startedAt: 0, hiddenAt: 0, screens: 0 };

/** A screen was shown in this visit (session_ended carries the count). */
export function noteScreenInVisit() { visit.screens += 1; }

function startVisit(trigger) {
  if (visit.startedAt) return;
  if (visit.hiddenAt && Date.now() - visit.hiddenAt > VISIT_IDLE_MS) visit.id = crypto.randomUUID();
  visit.startedAt = Date.now();
  visit.screens = 0;
  track("session_started", { trigger });
}

function endVisit() {
  if (!visit.startedAt) return;
  const duration_s = Math.round((Date.now() - visit.startedAt) / 1000);
  visit.startedAt = 0;
  visit.hiddenAt = Date.now();
  track("session_ended", { duration_s, screens: visit.screens });
}

/** Starts counting visits, once the app knows it is signed in. */
let visitsWatched = false;
export function watchVisits() {
  if (visitsWatched) return;
  visitsWatched = true;
  if (document.visibilityState === "visible") startVisit("launch");
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") startVisit("foreground");
    else endVisit();
  });
  window.addEventListener("pagehide", endVisit);
  // A script error says only that one happened and where the app was: never
  // its text, which can hold what someone typed.
  let scriptErrors = 0;
  const scriptError = (ev) => {
    const reason = String(ev?.error?.message || ev?.reason?.message || ev?.message || "Unhandled client error");
    if (/ResizeObserver loop|AbortError/i.test(reason)) return;
    if (scriptErrors >= 5) return;
    scriptErrors += 1;
    track("client_error", { kind: "js_error", route: routeTemplate(location.pathname.replace(/^\/app/, "/api/app")), status: 0 });
    app.autoReportError?.({ errorKind: "js_error", errorText: reason });
  };
  window.addEventListener("error", scriptError);
  window.addEventListener("unhandledrejection", scriptError);
}

/*
 * Before sign-in there is no account, so the first steps (first open, the
 * sign-in screen, a sign-in button, signed in) are keyed by a random id this
 * device keeps. The server hashes it; nothing else about the device goes with
 * it (cloud/src/product-analytics.ts DEVICE_EVENTS).
 */
const DEVICE_KEY = "rudder.device";
const SIGNIN_KEY = "rudder.signinPending";
function trackDevice(name, props) {
  const device = ls.get(DEVICE_KEY);
  if (typeof device !== "string") return;
  try {
    fetch("/api/app/anon-event", {
      method: "POST", headers: { "Content-Type": "application/json" }, credentials: "omit", cache: "no-store", keepalive: true,
      body: JSON.stringify({ name, device, props: { platform: PLATFORM || "browser", ...(props || {}) } }),
    }).catch(() => {});
  } catch { /* never throws */ }
}

/** Gives this device its id on its first open, and counts that open. A device
 * that used the app before (a rudder.* key in storage) gets its id quietly, so
 * a release is not a wave of first opens. The Mac and iPhone apps count
 * their own first open in the native shell, where they sign in. */
export function noteAppOpened() {
  if (typeof ls.get(DEVICE_KEY) === "string") return;
  let used;
  try { used = Object.keys(localStorage).some((k) => k.startsWith("rudder.")); } catch { return; }
  ls.set(DEVICE_KEY, crypto.randomUUID());
  if (!used && PLATFORM !== "mac" && PLATFORM !== "ios") trackDevice("app_first_opened");
}

let signInViewed = false;
export function noteSignInViewed() {
  if (signInViewed) return;
  signInViewed = true;
  trackDevice("signin_viewed");
}

/** provider: google, github, pair or native. */
export function noteSignInClicked(provider) {
  ls.set(SIGNIN_KEY, provider);
  trackDevice("signin_clicked", { provider });
}

/** The first signed-in load after a sign-in button on this device. */
export function noteSignedIn() {
  const provider = ls.get(SIGNIN_KEY);
  if (typeof provider !== "string") return;
  ls.remove(SIGNIN_KEY);
  trackDevice("signin_completed", { provider });
}

/* Toasts + dialogs --------------------------------------------------- */

let lastToast = { text: "", at: 0 };
/** A short message at the top. `action`: { label, run }, a button on it
 * (Open, Update now), and it stays longer. Urgent notifications get the
 * same emphasis as UI errors. Only UI errors go to feedback. */
let toastBox;
export function toast(text, { error = false, urgent = false, action = null } = {}) {
  toastBox ??= document.getElementById("toasts");
  if (!toastBox) return;
  const box = toastBox;
  // Over an open modal dialog, not behind it where nothing can be pressed.
  const host = [...document.querySelectorAll("dialog:modal")].at(-1) || document.body;
  if (box.parentElement !== host) host.append(box);
  if (text === lastToast.text && Date.now() - lastToast.at < 2500) return;
  lastToast = { text, at: Date.now() };
  const prominent = error || urgent;
  const el = h(`<div class="toast${prominent ? " error" : ""}"></div>`);
  el.textContent = text;
  const act = error && needsUpdateMessages.has(text)
    ? { label: "Update now", run: () => void import("/app/home-update.js").then((m) => m.openUpdateSheet(text)) }
    : action || (error && app.openFeedback
      ? { label: "Report", run: () => app.openFeedback({ errorText: text }) }
      : null);
  if (error && !needsUpdateMessages.has(text)) {
    app.autoReportError?.({ errorKind: "toast_error", errorText: text });
  }
  if (act) {
    const b = h(`<button type="button" class="toast-act"></button>`);
    b.textContent = act.label;
    b.addEventListener("click", () => { el.remove(); act.run(); });
    el.append(b);
  }
  box.appendChild(el);
  setTimeout(() => { el.classList.add("out"); setTimeout(() => el.remove(), 220); }, act ? (prominent ? 9000 : 6000) : prominent ? 4200 : 2800);
}

export function confirmDialog({ title, body, confirm = "Confirm", danger = false }) {
  return new Promise((resolve) => {
    const dlg = h(`<dialog aria-labelledby="dlg-t"><div class="dialog">
      <h3 id="dlg-t"></h3><p></p>
      <div class="d-actions"><button type="button" class="btn" data-v="0">Cancel</button>
      <button type="button" class="btn ${danger ? "confirm-danger" : "primary"}" data-v="1"></button></div></div></dialog>`);
    dlg.querySelector("h3").textContent = title;
    dlg.querySelector("p").textContent = body;
    dlg.querySelector('[data-v="1"]').textContent = confirm;
    let result = false;
    dlg.addEventListener("click", (e) => {
      const b = e.target.closest("[data-v]");
      if (b) { result = b.dataset.v === "1"; dlg.close(); }
      else if (e.target === dlg) dlg.close();
    });
    dlg.addEventListener("close", () => { dlg.remove(); resolve(result); });
    document.body.appendChild(dlg);
    dlg.showModal();
  });
}

/**
 * A bottom sheet (a centered dialog on desktop) with a title and a close
 * button. Returns { dlg, body, close }; the caller fills `body`.
 */
export function openSheet({ title, className = "" }) {
  const dlg = h(`<dialog class="sheet add-sheet ${className}"><div class="dialog">
    <div class="sheet-grab"></div>
    <div class="add-head"><h3></h3><button type="button" class="icon-btn" data-act="close" aria-label="Close">${icon("x")}</button></div>
    <div class="sheet-body"></div>
  </div></dialog>`);
  dlg.querySelector("h3").textContent = title;
  dlg.setAttribute("aria-label", title);
  dlg.addEventListener("click", (e) => {
    if (e.target === dlg || e.target.closest('[data-act="close"]')) dlg.close();
  });
  dlg.addEventListener("close", () => { if (!dlg.open) dlg.remove(); });
  document.body.appendChild(dlg);
  dlg.showModal();
  return { dlg, body: dlg.querySelector(".sheet-body"), close: () => dlg.close() };
}


export function accountUsageLabel(account, now = Date.now()) {
  const limit = account?.usageLimit;
  if (!limit || (limit.resetsAt !== null && limit.resetsAt <= now)) return "";
  const label = limit.window === "weekly" ? "Weekly limit reached"
    : limit.window === "session" ? "Session limit reached" : "Usage limit reached";
  if (limit.resetsAt === null) return label;
  const when = new Intl.DateTimeFormat(undefined, {
    month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short",
  }).format(limit.resetsAt);
  return `${label} · Resets ${when}`;
}

export function accountCanRun(account) {
  return !accountUsageLabel(account) && (account?.ok || (account?.signedIn && account.usageLimit));
}
