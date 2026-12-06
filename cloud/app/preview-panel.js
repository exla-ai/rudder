// Live Preview side panel: shows live localhost dev servers exposed over private
// Tailscale HTTPS beside the project, conversation, or diff. Shares the right
// column / sheet slot with Files, Changes, Canvas, Terminal, and Notes (side-panel.js).
import { app, coarse, ls, openExternal, toast, track } from "/app/core.js";
import { copyText, h, icon, reconcile, setText } from "/app/render.js";
import { closeSide, dragColumn, openSide, placeSide, sideOccupant } from "/app/side-panel.js";
import { openTailscaleConnect, tailscaleState } from "/app/tailscale-step.js";

const VIEWPORT_KEY = "rudder.previewViewport";
const POLL_MS = 8000;

const DESKTOP_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.5" y="4" width="19" height="13" rx="2"/><path d="M8.5 20h7M12 17v3"/></svg>`;
const TABLET_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="2.5" width="14" height="19" rx="2.3"/><path d="M11.2 18.5h1.6"/></svg>`;
const PHONE_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="7" y="2.5" width="10" height="19" rx="2.4"/><path d="M11 5.5h2M11.3 18.5h1.4"/></svg>`;
const QUOTE_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 14a2 2 0 0 1-2 2H8l-5 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/><path d="M9 8.5h6M9 12h4"/></svg>`;
const PIP_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.5" y="4" width="19" height="15" rx="2.2"/><rect x="11.5" y="10.5" width="7.5" height="6" rx="1.2" fill="currentColor" fill-opacity="0.18"/></svg>`;
const DOCK_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M14 4v16"/></svg>`;

const VIEWPORTS = {
  desktop: { id: "desktop", label: "Desktop", width: 0, height: 0, dimLabel: "100%" },
  tablet: { id: "tablet", label: "Tablet", width: 768, height: 1024, dimLabel: "768 × 1024" },
  phone: { id: "phone", label: "Phone", width: 393, height: 852, dimLabel: "393 × 852" },
};

const reducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

function normalizeViewport(v) {
  return v === "tablet" || v === "phone" ? v : "desktop";
}

function normalizePath(raw) {
  const s = String(raw ?? "").trim();
  if (!s || s === "/") return "/";
  if (s.startsWith("/")) return s;
  if (s.startsWith("?") || s.startsWith("#")) return `/${s}`;
  return `/${s}`;
}

function joinPreviewUrl(baseUrl, rawPath) {
  const base = String(baseUrl || "").trim();
  const pathPart = normalizePath(rawPath);
  if (!base) return pathPart;
  try {
    const u = new URL(base, location.origin);
    const sub = new URL(pathPart, "https://preview.local");
    const baseClean = u.pathname.replace(/\/+$/, "");
    u.pathname = pathPart === "/" ? (baseClean || "/") : `${baseClean}${sub.pathname}`;
    if (sub.search) {
      const merged = new URLSearchParams(u.search);
      for (const [k, v] of new URLSearchParams(sub.search)) merged.set(k, v);
      const q = merged.toString();
      u.search = q ? `?${q}` : "";
    }
    if (sub.hash) u.hash = sub.hash;
    return /^https?:\/\//i.test(base) ? u.href : `${u.pathname}${u.search}${u.hash}`;
  } catch {
    const clean = base.replace(/\/+$/, "");
    return pathPart === "/" ? `${clean}/` : `${clean}${pathPart}`;
  }
}

function portsForWorkspace(ws, explicitState) {
  if (!ws) return [];
  const st = explicitState !== undefined ? explicitState : app.store?.state;
  const proj = st?.projects?.find((p) => p.workspaceId === ws);
  return Array.isArray(proj?.ports) ? proj.ports.filter((p) => p && p.port && p.url) : [];
}

function currentTailnet(explicitState) {
  const st = explicitState !== undefined ? explicitState : app.store?.state;
  return st?.tailnet ?? st?.home?.tailnet ?? null;
}

/* ---------- Singleton Side Panel State ---------- */

const state = {
  open: false,
  target: null, // { ws, run, port, findAgent, onQuotePreview }
  selectedPort: null,
  pathsByPort: new Map(), // `${ws}:${port}` -> "/pricing"
  viewport: normalizeViewport(ls.get(VIEWPORT_KEY, "desktop")),
  frameSrc: "",
  reloadNonce: 0,
  refreshing: false,
  pollTimer: 0,
};

const el = h(`<section class="pv-panel" aria-label="Live preview">
  <div class="side-grip" aria-hidden="true"></div>
  <header class="pv-head">
    <span class="pv-title">${icon("globe")}<span>Preview</span></span>
    <div class="pv-ports" role="tablist" aria-label="Listening ports"></div>
    <span class="pv-spacer"></span>
    <div class="pv-viewports" role="group" aria-label="Viewport size">
      <button type="button" class="pv-vp" data-vp="desktop" title="Desktop (100%)" aria-label="Desktop viewport">${DESKTOP_SVG}<span>Desktop</span></button>
      <button type="button" class="pv-vp" data-vp="tablet" title="Tablet (768px)" aria-label="Tablet viewport">${TABLET_SVG}<span>Tablet</span></button>
      <button type="button" class="pv-vp" data-vp="phone" title="Phone (393px)" aria-label="Phone viewport">${PHONE_SVG}<span>Phone</span></button>
    </div>
    <button type="button" class="icon-btn pv-close" aria-label="Close preview" title="Close preview">${icon("x")}</button>
  </header>
  <div class="pv-bar" hidden>
    <form class="pv-url-form" autocomplete="off">
      <span class="pv-lock" aria-hidden="true">${icon("lock")}</span>
      <span class="pv-origin"></span>
      <input type="text" class="pv-path" placeholder="/" aria-label="Preview URL path" spellcheck="false" autocapitalize="off" autocorrect="off">
    </form>
    <div class="pv-tools">
      <button type="button" class="icon-btn pv-reload" aria-label="Reload preview" title="Reload preview">${icon("refresh")}</button>
      <button type="button" class="btn small pv-quote" title="Quote preview URL in chat">${QUOTE_SVG}<span>Quote</span></button>
      <button type="button" class="icon-btn pv-pip-btn" aria-label="Pop out Picture-in-Picture preview" title="Floating PiP preview">${PIP_SVG}</button>
      <button type="button" class="icon-btn pv-copy" aria-label="Copy private link" title="Copy private link">${icon("copy")}</button>
      <button type="button" class="icon-btn pv-ext" aria-label="Open in new tab" title="Open in new tab">${icon("external")}</button>
    </div>
  </div>
  <div class="pv-stage">
    <div class="pv-device-wrap" hidden>
      <div class="pv-device" data-vp="desktop">
        <div class="pv-bezel-top" aria-hidden="true"><span class="pv-sensor"></span></div>
        <div class="pv-screen"></div>
        <div class="pv-bezel-bot" aria-hidden="true"><span class="pv-homebar"></span></div>
      </div>
      <div class="pv-dim-pill" hidden></div>
    </div>
    <div class="pv-empty-slot"></div>
  </div>
</section>`);

const $ = (sel) => el.querySelector(sel);
const portsEl = $(".pv-ports");
const viewportsEl = $(".pv-viewports");
const barEl = $(".pv-bar");
const urlForm = $(".pv-url-form");
const lockEl = $(".pv-lock");
const originEl = $(".pv-origin");
const pathInput = $(".pv-path");
const reloadBtn = $(".pv-reload");
const quoteBtn = $(".pv-quote");
const pipBtn = $(".pv-pip-btn");
const copyBtn = $(".pv-copy");
const extBtn = $(".pv-ext");
const stageEl = $(".pv-stage");
const deviceWrap = $(".pv-device-wrap");
const deviceEl = $(".pv-device");
const screenEl = $(".pv-screen");
const dimPillEl = $(".pv-dim-pill");
const emptySlot = $(".pv-empty-slot");

const panel = {
  el,
  close: async () => {
    stopPanel();
    syncPreviewButtons();
    return true;
  },
};

$(".side-grip").addEventListener("pointerdown", dragColumn);
$(".pv-close").addEventListener("click", () => closePreviewPanel());

for (const b of viewportsEl.querySelectorAll(".pv-vp")) {
  b.addEventListener("click", () => {
    const next = normalizeViewport(b.dataset.vp);
    if (state.viewport === next) return;
    state.viewport = next;
    ls.set(VIEWPORT_KEY, next);
    paintViewports();
    fitDeviceScale();
  });
}

function pathKey(ws, port) {
  return `${ws}|${port}`;
}

function activePortEntry(ports = portsForWorkspace(state.target?.ws)) {
  if (!ports.length) return null;
  const found = state.selectedPort != null ? ports.find((p) => Number(p.port) === Number(state.selectedPort)) : null;
  return found || ports[0];
}

function currentPathFor(portEntry) {
  if (!portEntry || !state.target?.ws) return "/";
  return state.pathsByPort.get(pathKey(state.target.ws, portEntry.port)) || "/";
}

function setPathFor(portEntry, rawPath) {
  if (!portEntry || !state.target?.ws) return "/";
  const norm = normalizePath(rawPath);
  state.pathsByPort.set(pathKey(state.target.ws, portEntry.port), norm);
  return norm;
}

urlForm.addEventListener("submit", (e) => {
  e.preventDefault();
  const portEntry = activePortEntry();
  if (!portEntry) return;
  const norm = setPathFor(portEntry, pathInput.value);
  pathInput.value = norm;
  state.frameSrc = "";
  paintPanel();
});

pathInput.addEventListener("blur", () => {
  const portEntry = activePortEntry();
  if (!portEntry) return;
  const prev = currentPathFor(portEntry);
  const next = normalizePath(pathInput.value);
  if (next !== prev) {
    setPathFor(portEntry, next);
    pathInput.value = next;
    state.frameSrc = "";
    paintPanel();
  } else {
    pathInput.value = prev;
  }
});

pathInput.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  const portEntry = activePortEntry();
  if (portEntry) pathInput.value = currentPathFor(portEntry);
  pathInput.blur();
});

reloadBtn.addEventListener("click", () => {
  const portEntry = activePortEntry();
  if (!portEntry) {
    void triggerRefresh();
    return;
  }
  reloadBtn.classList.add("spinning");
  state.reloadNonce += 1;
  state.frameSrc = "";
  paintPanel();
  const wait = reducedMotion() ? 0 : 380;
  setTimeout(() => reloadBtn.classList.remove("spinning"), wait);
});

copyBtn.addEventListener("click", async () => {
  const portEntry = activePortEntry();
  if (!portEntry) return;
  const fullUrl = joinPreviewUrl(portEntry.url, currentPathFor(portEntry));
  const ok = await copyText(fullUrl);
  if (ok) toast("Copied private preview link");
  else toast("Could not copy preview link", { error: true });
});

/* ---------- Floating Picture-in-Picture (PiP) Window ---------- */

let pipEl = null;
let pipMode = "desktop"; // "desktop" | "phone"
let pipPos = null; // { right, bottom }

function clampPipPos() {
  if (!pipEl || !pipPos) return;
  const rect = pipEl.getBoundingClientRect();
  const maxRight = Math.max(12, window.innerWidth - rect.width - 12);
  const maxBottom = Math.max(12, window.innerHeight - rect.height - 12);
  pipPos = {
    right: Math.round(Math.max(12, Math.min(maxRight, pipPos.right))),
    bottom: Math.round(Math.max(12, Math.min(maxBottom, pipPos.bottom))),
  };
  pipEl.style.right = `${pipPos.right}px`;
  pipEl.style.bottom = `${pipPos.bottom}px`;
}

window.addEventListener("resize", clampPipPos);

function openPipPreview() {
  const portEntry = activePortEntry();
  if (!portEntry || !state.target?.ws) return;
  const savedTarget = { ...state.target, port: portEntry.port };
  const fullUrl = joinPreviewUrl(portEntry.url, currentPathFor(portEntry));
  closePreviewPanel();
  closePipPreview();

  pipEl = h(`<aside class="pv-pip" data-mode="${pipMode}" aria-label="Floating live preview">
    <div class="pv-pip-bar">
      <span class="pv-pip-dot" aria-hidden="true"></span>
      <span class="pv-pip-title"></span>
      <span class="pv-pip-spacer"></span>
      <button type="button" class="pv-pip-act pv-pip-vp" aria-label="Toggle desktop or phone size" title="Toggle desktop / phone size">${pipMode === "phone" ? DESKTOP_SVG : PHONE_SVG}</button>
      <button type="button" class="pv-pip-act pv-pip-reload" aria-label="Reload preview" title="Reload">${icon("refresh")}</button>
      <button type="button" class="pv-pip-act pv-pip-dock" aria-label="Dock to side panel" title="Dock to side panel">${DOCK_SVG}</button>
      <button type="button" class="pv-pip-act pv-pip-close" aria-label="Close floating preview" title="Close">${icon("x")}</button>
    </div>
    <div class="pv-pip-body"><iframe class="pv-pip-frame" referrerpolicy="no-referrer" allow="clipboard-read; clipboard-write"></iframe></div>
  </aside>`);
  setText(pipEl.querySelector(".pv-pip-title"), `${portEntry.label || "Preview"} :${portEntry.port}`);
  const pipBody = pipEl.querySelector(".pv-pip-body");
  let frame = pipEl.querySelector(".pv-pip-frame");
  frame.src = fullUrl;

  const bar = pipEl.querySelector(".pv-pip-bar");
  bar.addEventListener("pointerdown", (e) => {
    if (e.target.closest("button") || !e.isPrimary) return;
    e.preventDefault();
    bar.setPointerCapture(e.pointerId);
    const rect = pipEl.getBoundingClientRect();
    const startX = e.clientX;
    const startY = e.clientY;
    const startRight = window.innerWidth - rect.right;
    const startBottom = window.innerHeight - rect.bottom;
    const drag = new AbortController();
    pipEl.classList.add("dragging");
    bar.addEventListener("pointermove", (ev) => {
      const right = Math.round(Math.max(12, Math.min(window.innerWidth - rect.width - 12, startRight - (ev.clientX - startX))));
      const bottom = Math.round(Math.max(12, Math.min(window.innerHeight - rect.height - 12, startBottom - (ev.clientY - startY))));
      pipPos = { right, bottom };
      pipEl.style.right = `${right}px`;
      pipEl.style.bottom = `${bottom}px`;
    }, { signal: drag.signal });
    bar.addEventListener("lostpointercapture", () => {
      drag.abort();
      pipEl?.classList.remove("dragging");
    }, { signal: drag.signal });
  });

  pipEl.querySelector(".pv-pip-vp").addEventListener("click", (ev) => {
    pipMode = pipMode === "phone" ? "desktop" : "phone";
    pipEl.dataset.mode = pipMode;
    ev.currentTarget.innerHTML = pipMode === "phone" ? DESKTOP_SVG : PHONE_SVG;
    if (pipPos) {
      const targetW = pipMode === "phone" ? 244 : Math.min(390, window.innerWidth - 24);
      const targetH = pipMode === "phone" ? 432 : 268;
      pipPos = {
        right: Math.round(Math.max(12, Math.min(Math.max(12, window.innerWidth - targetW - 12), pipPos.right))),
        bottom: Math.round(Math.max(12, Math.min(Math.max(12, window.innerHeight - targetH - 12), pipPos.bottom))),
      };
      pipEl.style.right = `${pipPos.right}px`;
      pipEl.style.bottom = `${pipPos.bottom}px`;
    }
  });
  pipEl.querySelector(".pv-pip-reload").addEventListener("click", () => {
    const next = document.createElement("iframe");
    next.className = "pv-pip-frame";
    next.referrerPolicy = "no-referrer";
    next.allow = "clipboard-read; clipboard-write";
    next.src = fullUrl;
    pipBody.replaceChildren(next);
    frame = next;
  });
  pipEl.querySelector(".pv-pip-dock").addEventListener("click", () => {
    closePipPreview();
    void openPreviewPanel(savedTarget);
  });
  pipEl.querySelector(".pv-pip-close").addEventListener("click", closePipPreview);
  document.body.appendChild(pipEl);
  clampPipPos();
  track("feature_used", { feature: "preview_pip" });
}

export function closePipPreview() {
  if (!pipEl) return;
  pipEl.remove();
  pipEl = null;
}

pipBtn.addEventListener("click", openPipPreview);

extBtn.addEventListener("click", () => {
  const portEntry = activePortEntry();
  if (!portEntry) return;
  const fullUrl = joinPreviewUrl(portEntry.url, currentPathFor(portEntry));
  openExternal(fullUrl);
});

quoteBtn.addEventListener("click", async () => {
  const portEntry = activePortEntry();
  if (!portEntry) return;
  const normPath = currentPathFor(portEntry);
  const fullUrl = joinPreviewUrl(portEntry.url, normPath);
  const mdLink = `[Preview :${portEntry.port}${normPath}](${fullUrl})`;
  if (typeof state.target?.onQuotePreview === "function") {
    state.target.onQuotePreview(mdLink, { url: fullUrl, port: portEntry.port, path: normPath });
    toast(`Quoted Preview :${portEntry.port}${normPath} in chat`);
    return;
  }
  const ok = await copyText(mdLink);
  if (ok) toast(`Copied ${mdLink} for chat`);
  else toast("Could not copy preview link", { error: true });
});

async function triggerRefresh(btnEl = null) {
  if (state.refreshing) return;
  state.refreshing = true;
  const spinTarget = btnEl || reloadBtn;
  spinTarget?.classList.add("spinning");
  const started = Date.now();
  try {
    await app.refreshState?.();
  } finally {
    state.refreshing = false;
    const wait = reducedMotion() ? 0 : Math.max(0, 340 - (Date.now() - started));
    setTimeout(() => spinTarget?.classList.remove("spinning"), wait);
    syncPreviewButtons();
    if (previewOpen()) paintPanel();
  }
}

/* ---------- Viewport Scaling ---------- */

function fitDeviceScale() {
  if (!previewOpen() || deviceWrap.hidden) return;
  const vp = VIEWPORTS[state.viewport] || VIEWPORTS.desktop;
  deviceEl.dataset.vp = vp.id;
  if (vp.id === "desktop") {
    deviceEl.style.width = "";
    deviceEl.style.height = "";
    deviceEl.style.transform = "";
    dimPillEl.hidden = true;
    return;
  }
  const padX = 28;
  const padY = 42;
  const availW = Math.max(120, stageEl.clientWidth - padX);
  const availH = Math.max(160, stageEl.clientHeight - padY);
  const bezelW = vp.id === "phone" ? 20 : 24;
  const bezelH = vp.id === "phone" ? 44 : 38;
  const totalW = vp.width + bezelW;
  const totalH = vp.height + bezelH;
  const scale = Math.min(1, availW / totalW, availH / totalH);

  deviceEl.style.width = `${totalW}px`;
  deviceEl.style.height = `${totalH}px`;
  deviceEl.style.transform = scale < 0.995 ? `scale(${scale.toFixed(4)})` : "";
  dimPillEl.hidden = false;
  setText(dimPillEl, scale < 0.98 ? `${vp.dimLabel} (${Math.round(scale * 100)}%)` : vp.dimLabel);
}

new ResizeObserver(() => {
  if (previewOpen()) fitDeviceScale();
}).observe(stageEl);

function paintViewports() {
  viewportsEl.dataset.active = state.viewport;
  for (const b of viewportsEl.querySelectorAll(".pv-vp")) {
    const on = b.dataset.vp === state.viewport;
    b.classList.toggle("on", on);
    b.setAttribute("aria-pressed", String(on));
  }
}
paintViewports();

/* ---------- Painting the Panel ---------- */

function paintEmpty() {
  const tailnet = currentTailnet();
  const tsOffline = Boolean(tailnet && !tailnet.online);
  const tsInfo = tailscaleState(app.store?.state?.home || (tailnet ? { tailnet } : null));

  const card = h(`<div class="pv-empty">
    <div class="pv-empty-ic">${icon("globe")}</div>
    <h3>No live servers yet</h3>
    <p>Any server an agent starts on localhost appears here automatically over private Tailscale HTTPS.</p>
    <div class="pv-cmds" aria-label="Example server commands">
      <code>pnpm dev</code>
      <code>cargo run</code>
      <code>python -m http.server</code>
    </div>
    <div class="pv-ts-hint" hidden>
      <div class="pv-ts-copy">
        <strong>Tailscale is not connected</strong>
        <span></span>
      </div>
      <button type="button" class="btn small pv-ts-btn">Connect</button>
    </div>
    <div class="pv-empty-acts">
      <button type="button" class="btn pv-refresh-btn">${icon("refresh")}<span>Refresh</span></button>
    </div>
  </div>`);

  if (tsOffline) {
    const hintBox = card.querySelector(".pv-ts-hint");
    hintBox.hidden = false;
    setText(hintBox.querySelector("span"), tsInfo.sub || "Connect Tailscale so private HTTPS preview links can reach your cloud machine.");
    hintBox.querySelector(".pv-ts-btn").addEventListener("click", () => openTailscaleConnect());
  }

  const refBtn = card.querySelector(".pv-refresh-btn");
  refBtn.addEventListener("click", () => { void triggerRefresh(refBtn); });
  emptySlot.replaceChildren(card);
}

function paintPanel() {
  if (!state.open || !state.target?.ws) return;
  const ports = portsForWorkspace(state.target.ws);
  const active = activePortEntry(ports);

  viewportsEl.hidden = !active;
  barEl.hidden = !active;

  if (!active) {
    portsEl.replaceChildren();
    deviceWrap.hidden = true;
    screenEl.replaceChildren();
    state.frameSrc = "";
    emptySlot.hidden = false;
    paintEmpty();
    return;
  }

  state.selectedPort = active.port;
  emptySlot.hidden = true;
  emptySlot.replaceChildren();
  deviceWrap.hidden = false;

  // Port switcher pills
  reconcile(
    portsEl,
    ports,
    (p) => p.port,
    () => h(`<button type="button" class="pv-port-pill" role="tab"><span class="pv-port-dot"></span><span class="pv-port-num"></span></button>`),
    (pill, p) => {
      const on = Number(p.port) === Number(active.port);
      pill.classList.toggle("on", on);
      pill.setAttribute("aria-selected", String(on));
      setText(pill.querySelector(".pv-port-num"), `:${p.port}`);
      const label = p.label && p.label !== "Project preview" ? `${p.label} (:${p.port})` : `Port ${p.port}`;
      pill.title = label;
      pill.onclick = () => {
        if (Number(state.selectedPort) === Number(p.port)) return;
        state.selectedPort = p.port;
        state.frameSrc = "";
        paintPanel();
      };
    },
  );

  // URL path bar
  const isHttps = active.https !== false && String(active.url || "").startsWith("https:");
  lockEl.innerHTML = icon(isHttps ? "lock" : "globe");
  lockEl.classList.toggle("is-https", isHttps);
  setText(originEl, `:${active.port}`);
  const curPath = currentPathFor(active);
  if (document.activeElement !== pathInput) pathInput.value = curPath;

  // Quote button label adapts when an explicit chat quote handler is wired
  setText(quoteBtn.querySelector("span"), typeof state.target?.onQuotePreview === "function" ? "Quote in chat" : "Quote URL");

  // Live iframe (kept intact across polls unless the target URL actually changed)
  const targetUrl = joinPreviewUrl(active.url, curPath);
  const frameKey = `${state.target.ws}|${active.port}|${targetUrl}`;
  if (state.frameSrc !== frameKey || !screenEl.querySelector("iframe")) {
    state.frameSrc = frameKey;
    const frame = document.createElement("iframe");
    frame.className = "pv-frame";
    frame.title = `Live preview on port ${active.port}`;
    frame.allow = "clipboard-read; clipboard-write; fullscreen";
    frame.src = targetUrl;
    screenEl.replaceChildren(frame);
  }

  paintViewports();
  requestAnimationFrame(fitDeviceScale);
}

/* ---------- Live Button Watcher ---------- */

const liveButtons = new Set();
let watchTimer = 0;
let lastStateRef = null;

function ensureWatcher() {
  if (watchTimer || !state.open) return;
  watchTimer = setInterval(() => {
    for (const entry of [...liveButtons]) {
      if (!entry.alive) liveButtons.delete(entry);
    }
    if (!state.open) {
      clearInterval(watchTimer);
      watchTimer = 0;
      return;
    }
    const cur = app.store?.state || null;
    if (cur !== lastStateRef) {
      lastStateRef = cur;
      syncPreviewButtons();
      if (previewOpen()) paintPanel();
    }
  }, 600);
}

/** Synchronize all mounted preview buttons with the latest store state. */
export function syncPreviewButtons(explicitState) {
  for (const entry of [...liveButtons]) {
    if (!entry.alive) { liveButtons.delete(entry); continue; }
    entry.paint(explicitState);
  }
}

function schedulePoll() {
  clearTimeout(state.pollTimer);
  if (!state.open) return;
  state.pollTimer = setTimeout(async () => {
    if (state.open && document.visibilityState === "visible") {
      await app.refreshState?.();
      syncPreviewButtons();
      if (state.open) paintPanel();
    }
    if (state.open) schedulePoll();
  }, POLL_MS);
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && state.open) {
    void app.refreshState?.().then(() => {
      syncPreviewButtons();
      if (state.open) paintPanel();
    });
  }
});

/* ---------- Public Surface ---------- */

export function previewOpen() {
  return Boolean(state.open && sideOccupant() === panel);
}

/**
 * Topbar Live Preview button for ProjectScreen, AgentScreen, or Diff header.
 */
export function previewButton({ ws, run = null, findAgent, onQuotePreview } = {}) {
  const b = h(`<button type="button" class="icon-btn pv-toggle" aria-label="Live preview">${icon("globe")}</button>`);

  const paint = (explicitState) => {
    const ports = portsForWorkspace(ws, explicitState);
    const isOpen = previewOpen() && state.target?.ws === ws;
    b.classList.toggle("on", isOpen);
    b.setAttribute("aria-pressed", String(isOpen));
    const label = ports.length === 1
      ? `Live preview on port ${ports[0].port}`
      : ports.length > 1
        ? `Live previews (${ports.map((p) => `:${p.port}`).join(", ")})`
        : "Live preview";
    b.title = label;
    b.setAttribute("aria-label", label);
  };

  b.addEventListener("click", () => {
    void togglePreviewPanel({ ws, run, findAgent, onQuotePreview });
  });

  const entry = { el: b, paint, alive: true };
  liveButtons.add(entry);
  paint();

  b.el = b;
  b.update = paint;
  b.paint = paint;
  b.destroy = () => {
    entry.alive = false;
    liveButtons.delete(entry);
  };
  return b;
}

export async function togglePreviewPanel(target) {
  if (previewOpen() && state.target?.ws === target?.ws) {
    closePreviewPanel();
    return;
  }
  await openPreviewPanel(target);
}

export async function openPreviewPanel({ ws, run = null, port = null, findAgent, onQuotePreview } = {}) {
  if (!ws) return;
  if (!previewOpen() && !(await openSide(panel))) return;
  const switchedWs = state.target?.ws !== ws;
  state.open = true;
  state.target = { ws, run, port, findAgent, onQuotePreview };
  if (port != null) state.selectedPort = port;
  else if (switchedWs) state.selectedPort = null;
  if (switchedWs) state.frameSrc = "";
  ensureWatcher();
  track("feature_used", { feature: "preview" });
  syncPreviewButtons();
  paintPanel();
  schedulePoll();
}

export function closePreviewPanel() {
  stopPanel();
  closeSide(panel);
  syncPreviewButtons();
}

function stopPanel() {
  state.open = false;
  clearTimeout(state.pollTimer);
  state.pollTimer = 0;
  clearInterval(watchTimer);
  watchTimer = 0;
}

/** Follow route or split-pane switches while the Live Preview panel is open. */
export function followPreview(route, findAgent, hooks = {}) {
  if (!previewOpen()) return;
  placeSide();
  if (!route?.ws || !["project", "agent"].includes(route.name)) {
    closePreviewPanel();
    return;
  }
  const prevWs = state.target?.ws;
  state.target = {
    ws: route.ws,
    run: route.name === "agent" ? route.run : null,
    port: prevWs === route.ws ? state.selectedPort : null,
    findAgent,
    onQuotePreview: hooks.onQuotePreview ?? (prevWs === route.ws ? state.target?.onQuotePreview : undefined),
  };
  if (prevWs !== route.ws) {
    state.selectedPort = null;
    state.frameSrc = "";
  }
  syncPreviewButtons();
  paintPanel();
}
