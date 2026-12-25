// In-app anonymized feedback & automatic UI error reporting -> GitHub issues.
//
// Captures a privacy-safe `<canvas>` UI snapshot of viewport geometry
// without copying any DOM text and posts to `/api/app/feedback`, where the server
// applies deterministic + Haiku scrubbing, deduplicates auto-errors, uploads
// the scrubbed PNG, and creates an anonymous GitHub issue on `exla-ai/rudder`.
import { h, setText } from "/app/render.js";
import { api, NATIVE, openExternal, openSheet, PLATFORM, toast, track } from "/app/core.js";

const AUTO_REPORTED_KEY = "rudder.autoReportedErrors";
const MAX_AUTO_PER_SESSION = 4;
const MAX_DIAG_ENTRIES = 40;
let lastAutoAt = 0;
const diagRing = [];

/**
 * Records a lightweight, scrubbed UI/thread diagnostic event into the in-memory
 * ring buffer so manual feedback and automatic error reports carry recent
 * route, thread, stall, and runtime context.
 */
export function recordUiDiag(kind, detail = {}) {
  try {
    const safeKind = String(kind || "event").replace(/[^a-z0-9_.-]/gi, "").slice(0, 32) || "event";
    const parts = [];
    if (detail && typeof detail === "object") {
      for (const [k, v] of Object.entries(detail).slice(0, 6)) {
        if (v === undefined || v === null || v === "") continue;
        const val = typeof v === "number" || typeof v === "boolean"
          ? String(v)
          : clientScrubLabel(String(v)).slice(0, 64);
        if (val) parts.push(`${k}=${val}`);
      }
    }
    diagRing.push({ at: Date.now(), kind: safeKind, text: parts.join(" ") });
    if (diagRing.length > MAX_DIAG_ENTRIES) diagRing.splice(0, diagRing.length - MAX_DIAG_ENTRIES);
  } catch {}
}

function recentUiDiagnostics() {
  const now = Date.now();
  return diagRing.slice(-25).map((e) => {
    const ago = Math.max(0, Math.round((now - e.at) / 1000));
    return `-${ago}s ${e.kind}${e.text ? `: ${e.text}` : ""}`.slice(0, 160);
  });
}

// Capture UI main-thread stalls (>400ms) and unhandled runtime errors once.
if (typeof window !== "undefined" && !window.__rudderDiagHooked) {
  window.__rudderDiagHooked = true;
  window.addEventListener("error", (ev) => {
    const msg = ev?.message || ev?.error?.message || "";
    if (!msg || /ResizeObserver loop/i.test(msg)) return;
    recordUiDiag("js_error", { msg });
  });
  window.addEventListener("unhandledrejection", (ev) => {
    const msg = ev?.reason?.message || (typeof ev?.reason === "string" ? ev.reason : "");
    if (!msg || /AbortError/i.test(msg)) return;
    recordUiDiag("unhandled_rejection", { msg });
  });
  if (typeof PerformanceObserver !== "undefined") {
    try {
      const obs = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          if (entry.duration >= 400) {
            recordUiDiag("ui_stall", { ms: Math.round(entry.duration), platform: PLATFORM || "browser" });
          }
        }
      });
      obs.observe({ entryTypes: ["longtask"] });
    } catch {}
  }
}

const FEEDBACK_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m8 2 1.88 1.88"/><path d="M14.12 3.88 16 2"/><path d="M9 7.13v-1a3.003 3.003 0 1 1 6 0v1"/><path d="M12 20c-3.3 0-6-2.7-6-6v-3a4 4 0 0 1 4-4h4a4 4 0 0 1 4 4v3c0 3.3-2.7 6-6 6"/><path d="M12 20v-9"/><path d="M6.53 9C4.6 8.8 3 7.1 3 5"/><path d="M6 13H2"/><path d="M3 21c0-2.1 1.7-3.9 3.8-4"/><path d="M20.97 5c0 2.1-1.6 3.8-3.5 4"/><path d="M22 13h-4"/><path d="M17.2 17c2.1.1 3.8 1.9 3.8 4"/></svg>`;

function clientScrubLabel(text, { maskProse = false } = {}) {
  const s = String(text || "").replace(/\s+/g, " ").trim();
  if (!s) return "";
  if (maskProse) {
    return s
      .split(" ")
      .slice(0, 14)
      .map((w) => "•".repeat(Math.min(8, Math.max(3, w.length))))
      .join(" ");
  }
  return s
    .replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, "<email>")
    .replace(/\b[a-z0-9_.-]+\/[a-z0-9_.-]+(?:\s*@\s*[^\s]+)?/gi, (m) => (/^(http|app\/)/i.test(m) ? m : "<repo>"))
    .replace(/\b((?:bound to|claimed by) machine:?\s*)[0-9a-f]{10,20}\b/gi, "$1<machine-id>")
    .replace(/\bvol_[0-9a-z]{10,32}\b/gi, "<volume-id>")
    .replace(/\bhome-\d{3,10}\b/gi, "<home-id>")
    .replace(/\b[a-z0-9-]+\.[a-z0-9-]+\.ts\.net(?::\d+)?\b/gi, "<tailnet-host>")
    .replace(/\/(?:Users|home|workspace\/code)\/[^\s/]+/g, "/<redacted>")
    .slice(0, 96);
}

function roundRect(ctx, x, y, w, hgt, r) {
  const rad = Math.max(0, Math.min(r, w / 2, hgt / 2));
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.arcTo(x + w, y, x + w, y + hgt, rad);
  ctx.arcTo(x + w, y + hgt, x, y + hgt, rad);
  ctx.arcTo(x, y + hgt, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}

function drawSkeletonLines(ctx, x, y, w, hgt, color, { maxLines = 3, rightAlign = false } = {}) {
  const padX = 12;
  const padY = 11;
  const availW = w - padX * 2;
  const availH = hgt - padY * 2;
  if (availW < 24 || availH < 6) return;
  const barH = 7;
  const gap = 8;
  const count = Math.max(1, Math.min(maxLines, Math.floor((availH + gap) / (barH + gap))));
  const ratios = [0.78, 0.92, 0.56, 0.84];
  ctx.fillStyle = color;
  for (let i = 0; i < count; i++) {
    const bw = Math.max(24, Math.min(availW, Math.round(availW * ratios[i % ratios.length])));
    const bx = rightAlign ? x + w - padX - bw : x + padX;
    const by = y + padY + i * (barH + gap);
    roundRect(ctx, bx, by, bw, barH, 3.5);
    ctx.fill();
  }
}

function isVisibleNode(el) {
  if (!el || el.hidden || el.closest(".fb-sheet, .tab-off, [hidden]")) return false;
  const cs = getComputedStyle(el);
  return cs.display !== "none" && cs.visibility !== "hidden" && cs.opacity !== "0";
}

/**
 * Renders a crisp, zero-PII UI snapshot of the current viewport onto an
 * offscreen `<canvas>` and returns a `data:image/png;base64,...` URL.
 * Works identically in Safari, Chrome, Firefox, and Mac/iOS WKWebViews with
 * zero canvas-taint restrictions or permission dialogs.
 */
export function captureAnonymizedScreenPng() {
  try {
    const vw = Math.max(320, Math.min(1440, window.innerWidth || 1024));
    const vh = Math.max(320, Math.min(960, window.innerHeight || 720));
    const scale = vw > 900 ? 1 : 1.25;
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(vw * scale);
    canvas.height = Math.round(vh * scale);
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.scale(scale, scale);

    const rootStyle = getComputedStyle(document.documentElement);
    const dark = document.documentElement.dataset.theme === "dark";
    const bg = rootStyle.getPropertyValue("--bg").trim() || (dark ? "#111215" : "#f6f4ef");
    const surface = rootStyle.getPropertyValue("--surface").trim() || (dark ? "#191b20" : "#ffffff");
    const surface2 = rootStyle.getPropertyValue("--surface-2").trim() || (dark ? "#22252c" : "#efede7");
    const muted = rootStyle.getPropertyValue("--muted").trim() || (dark ? "#9ca3af" : "#71717a");
    const line = rootStyle.getPropertyValue("--line-strong").trim() || (dark ? "#2e323b" : "#dedad0");
    const danger = rootStyle.getPropertyValue("--danger").trim() || "#dc2626";
    const accent = rootStyle.getPropertyValue("--accent").trim() || "#2563eb";
    const skel = dark ? "rgba(255, 255, 255, 0.14)" : "rgba(24, 24, 27, 0.11)";
    const skelStrong = dark ? "rgba(255, 255, 255, 0.22)" : "rgba(24, 24, 27, 0.18)";
    const userFill = dark ? "rgba(59, 130, 246, 0.22)" : "rgba(37, 99, 235, 0.11)";

    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, vw, vh);

    // 1. Structural chrome & cards.
    const boxes = document.querySelectorAll(
      ".dsk-side, .tab-strip, .topbar, .dsk-files, .card, .setup-sec .card, .msg.user .bubble, .msg.assistant, .composer form, .empty, dialog[open] .dialog, .toast",
    );
    for (const el of boxes) {
      if (!isVisibleNode(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 16 || r.height < 16 || r.bottom < 0 || r.top > vh || r.right < 0 || r.left > vw) continue;
      const isToastErr = el.classList.contains("toast") && el.classList.contains("error");
      const isSide = el.classList.contains("dsk-side");
      const isBar = el.classList.contains("topbar") || el.classList.contains("tab-strip");
      const isUserBubble = el.matches(".msg.user .bubble");
      const isAssistant = el.matches(".msg.assistant");
      if (isAssistant) {
        drawSkeletonLines(ctx, r.left, r.top, Math.min(r.width, 620), r.height, skel, { maxLines: 4 });
        continue;
      }
      ctx.fillStyle = isToastErr ? danger : isUserBubble ? userFill : isSide || isBar ? surface2 : surface;
      roundRect(ctx, r.left, r.top, r.width, r.height, isSide || isBar ? 0 : isUserBubble ? 14 : 10);
      ctx.fill();
      ctx.strokeStyle = isToastErr ? danger : line;
      ctx.lineWidth = 1;
      ctx.stroke();
      if (isUserBubble) {
        drawSkeletonLines(ctx, r.left, r.top, r.width, r.height, skelStrong, { maxLines: 2 });
      }
    }

    // 2. Sidebar rows & tab pills as clean redacted bars (never overlapping text).
    for (const el of document.querySelectorAll(".tab, .ds-agent, .ds-proj")) {
      if (!isVisibleNode(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 24 || r.height < 14 || r.bottom < 0 || r.top > vh || r.right < 0 || r.left > vw) continue;
      const isTab = el.classList.contains("tab");
      if (isTab) {
        ctx.fillStyle = el.classList.contains("on") ? surface : "transparent";
        roundRect(ctx, r.left, r.top, r.width, r.height, 7);
        ctx.fill();
      }
      ctx.fillStyle = el.classList.contains("on") ? skelStrong : skel;
      const barW = Math.max(24, Math.min(r.width - 20, Math.round(r.width * 0.62)));
      roundRect(ctx, r.left + 10, r.top + (r.height - 7) / 2, barW, 7, 3.5);
      ctx.fill();
    }

    // Even headings, buttons and errors can contain private text. Draw only geometry.
    const labels = document.querySelectorAll(
      ".topbar .title, h1, h2, h3, button.btn, .toast, .empty p, .err",
    );
    ctx.textBaseline = "middle";
    const drawn = [];
    for (const el of labels) {
      if (!isVisibleNode(el) || el.closest(".ds-agents, .projects .project, .chat, .msgs")) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 12 || r.height < 10 || r.bottom < 0 || r.top > vh || r.right < 0 || r.left > vw) continue;
      if (drawn.some((b) => !(r.right <= b.left || r.left >= b.right || r.bottom <= b.top || r.top >= b.bottom))) continue;

      drawn.push(r);
      const button = el.matches("button.btn");
      const highlighted = button && (el.classList.contains("accent") || el.classList.contains("primary"));
      if (button) {
        ctx.fillStyle = highlighted ? accent : surface2;
        roundRect(ctx, r.left, r.top, r.width, r.height, 8);
        ctx.fill();
      }
      const onDanger = el.matches(".toast.error");
      ctx.fillStyle = highlighted || onDanger ? "#ffffff" : el.classList.contains("err") ? danger : skelStrong;
      roundRect(ctx, r.left + 4, r.top + (r.height - 7) / 2, Math.min(r.width - 8, 180), 7, 3.5);
      ctx.fill();
    }

    // Watermark badge in bottom-right corner confirming redaction.
    const badgeW = 196;
    const badgeH = 22;
    ctx.fillStyle = dark ? "rgba(17, 18, 21, 0.88)" : "rgba(255, 255, 255, 0.92)";
    roundRect(ctx, vw - badgeW - 10, vh - badgeH - 10, badgeW, badgeH, 6);
    ctx.fill();
    ctx.strokeStyle = line;
    ctx.stroke();
    ctx.fillStyle = muted;
    ctx.font = "600 10px -apple-system, BlinkMacSystemFont, sans-serif";
    ctx.fillText("Rudder anonymized UI snapshot", vw - badgeW, vh - badgeH / 2 - 10);

    return canvas.toDataURL("image/png");
  } catch {
    return null;
  }
}

async function readUploadedImageAsPng(file) {
  // Match the server's 1,500,000 byte ceiling so a selected image can't vanish silently.
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const ratio = Math.min(1, 1280 / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(img.naturalWidth * ratio));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * ratio));
    canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
    const png = canvas.toDataURL("image/png");
    if (!png.startsWith("data:image/png;base64,")) throw new Error("Could not prepare the image.");
    if (png.length > 2_000_000 + "data:image/png;base64,".length) {
      throw new Error("Image too large. Crop the screenshot and try again.");
    }
    return png;
  } finally {
    URL.revokeObjectURL(url);
  }
}

function shouldIgnoreAutoError(text) {
  const s = String(text || "").trim();
  if (!s || s.length < 6) return true;
  // Skip normal user validation messages, offline states, auth expiry, waking notices, a full Fly host,
  // and a prompt that was answered elsewhere first.
  return /check your connection|signed out|waking|say what the agent|copied|cancelled|canceled|already exists|cloud machine is full right now|that prompt was already answered|choose a|enter a|not found: $/i.test(s);
}

function seenAutoSet() {
  try {
    return new Set(JSON.parse(sessionStorage.getItem(AUTO_REPORTED_KEY) || "[]"));
  } catch {
    return new Set();
  }
}

function saveAutoSet(set) {
  try {
    sessionStorage.setItem(AUTO_REPORTED_KEY, JSON.stringify([...set].slice(-20)));
  } catch {}
}

/**
 * Automatically submits a deduplicated, scrubbed GitHub bug report in the
 * background when a genuine UI / machine / unhandled runtime error occurs.
 */
export function autoReportUiError({ errorKind = "ui_error", errorText = "" } = {}) {
  const clean = String(errorText || "").trim();
  if (shouldIgnoreAutoError(clean)) return;
  const now = Date.now();
  if (now - lastAutoAt < 8_000) return;
  const seen = seenAutoSet();
  if (seen.size >= MAX_AUTO_PER_SESSION) return;
  const sig = `${errorKind}:${clean.toLowerCase().replace(/\d+/g, "#").slice(0, 120)}`;
  if (seen.has(sig)) return;
  seen.add(sig);
  saveAutoSet(seen);
  lastAutoAt = now;

  setTimeout(async () => {
    try {
      const screenshot = captureAnonymizedScreenPng();
      await api("/api/app/feedback", {
        method: "POST",
        body: {
          kind: "auto-error",
          errorKind,
          errorText: clean,
          route: location.pathname,
          appVersion: typeof NATIVE?.version === "string" ? NATIVE.version : "web",
          screenshot,
          screenshotKind: "layout",
          diagnostics: recentUiDiagnostics(),
        },
      });
      track("feedback_auto_reported", { errorKind });
    } catch {
      // Auto-reporting is silent best-effort and never interrupts the user.
    }
  }, 180);
}

/**
 * Opens the Report feedback / Report issue sheet, pre-capturing an anonymized
 * UI snapshot of the screen underneath before the dialog opens.
 */
export function openFeedbackModal({ errorText = "", title = "" } = {}) {
  const snapshot = captureAnonymizedScreenPng();
  const diagnostics = recentUiDiagnostics();
  const route = location.pathname;
  const { dlg, body, close } = openSheet({
    title: errorText ? "Report this issue" : (title || "Send feedback"),
    className: "fb-sheet",
  });

  let currentPng = snapshot;
  let screenshotKind = "layout";
  let preparing = false;
  let sending = false;

  const form = h(`<form class="fb-form">
    <div class="fb-fields">
      <label class="fb-label" for="fb-msg">${errorText ? "What were you doing? (optional)" : "What could we improve?"}</label>
      <textarea id="fb-msg" class="fb-ta" rows="4" placeholder="What happened? What did you expect?" aria-describedby="fb-privacy"></textarea>
      <div class="fb-err-box" hidden>
        <div class="fb-err-head">Reported error</div>
        <pre class="fb-err-pre"></pre>
      </div>
      <div class="fb-shot-card">
        <div class="fb-shot-top">
          <label class="fb-check-row">
            <input type="checkbox" class="fb-inc" ${snapshot ? "checked" : ""}>
            <span class="fb-inc-lbl">${snapshot ? "Include text-free layout" : "Include screenshot"}</span>
          </label>
          <button type="button" class="btn small fb-upload-lbl">Choose image</button>
          <input type="file" accept="image/*" hidden>
        </div>
        <div class="fb-shot-preview"${snapshot ? "" : " hidden"}><img alt="Attached image preview"></div>
        <div class="fb-shot-hint" role="status"></div>
        <div class="fb-shot-err" role="alert" hidden></div>
      </div>
      <label class="fb-check-row"${diagnostics.length ? "" : " hidden"}>
        <input type="checkbox" class="fb-diag" checked>Include recent app diagnostics
      </label>
    </div>
    <div id="fb-privacy" class="fb-note">This creates a <strong>public GitHub issue</strong>. <span></span></div>
    <div class="fb-submit-err" role="alert" hidden></div>
    <div class="fb-foot">
      <button type="button" class="btn fb-cancel">Cancel</button>
      <button type="submit" class="btn accent fb-send">Create issue</button>
    </div>
  </form>`);

  const ta = form.querySelector(".fb-ta");
  const errBox = form.querySelector(".fb-err-box");
  const errPre = form.querySelector(".fb-err-pre");
  const shotCard = form.querySelector(".fb-shot-card");
  const shotImg = form.querySelector(".fb-shot-preview img");
  const shotPreviewWrap = form.querySelector(".fb-shot-preview");
  const incCheck = form.querySelector(".fb-inc");
  const incLbl = form.querySelector(".fb-inc-lbl");
  const shotHint = form.querySelector(".fb-shot-hint");
  const shotError = form.querySelector(".fb-shot-err");
  const privacy = form.querySelector(".fb-note span");
  const choose = form.querySelector(".fb-upload-lbl");
  const diagCheck = form.querySelector(".fb-diag");
  const fileIn = form.querySelector('input[type="file"]');
  const submitErr = form.querySelector(".fb-submit-err");
  const sendBtn = form.querySelector(".fb-send");

  if (errorText) {
    errBox.hidden = false;
    setText(errPre, clientScrubLabel(errorText));
  }
  function updateAttachment() {
    const included = incCheck.checked && Boolean(currentPng);
    shotPreviewWrap.hidden = !included;
    if (included) shotImg.src = currentPng;
    setText(shotHint, preparing ? "Preparing image…" : "You can also paste or drop a screenshot here.");
    setText(privacy, included && screenshotKind === "user"
      ? "Remove private details first. Anthropic checks screenshots before publication."
      : "Remove private details before sending.");
    sendBtn.disabled = preparing || sending;
    incCheck.disabled = choose.disabled = preparing || sending;
  }
  updateAttachment();

  async function attachImageFile(file) {
    if (sending || preparing) return;
    preparing = true;
    shotError.hidden = true;
    updateAttachment();
    try {
      if (!file.type.startsWith("image/")) throw new Error("Choose an image file.");
      currentPng = await readUploadedImageAsPng(file);
      screenshotKind = "user";
      incCheck.checked = true;
      setText(incLbl, "Include screenshot");
    } catch (err) {
      setText(shotError, err instanceof DOMException ? "Could not read this image. Choose another file." : err.message);
      shotError.hidden = false;
    } finally {
      preparing = false;
      updateAttachment();
    }
  }

  choose.addEventListener("click", () => fileIn.click());
  incCheck.addEventListener("change", () => {
    if (!currentPng && incCheck.checked) {
      incCheck.checked = false;
      fileIn.click();
      return;
    }
    updateAttachment();
  });

  fileIn.addEventListener("change", async () => {
    const file = fileIn.files?.[0];
    fileIn.value = "";
    if (file) await attachImageFile(file);
  });

  dlg.addEventListener("paste", async (e) => {
    const item = [...(e.clipboardData?.items || [])].find((it) => it.type.startsWith("image/"));
    const file = item?.getAsFile();
    if (!file) return;
    e.preventDefault();
    await attachImageFile(file);
  });

  form.addEventListener("dragover", (e) => {
    if (![...(e.dataTransfer?.types || [])].includes("Files")) return;
    e.preventDefault();
    shotCard.classList.add("fb-drop-active");
  });
  form.addEventListener("dragleave", (e) => {
    if (e.relatedTarget && form.contains(e.relatedTarget)) return;
    shotCard.classList.remove("fb-drop-active");
  });
  form.addEventListener("drop", async (e) => {
    shotCard.classList.remove("fb-drop-active");
    const file = e.dataTransfer?.files?.[0];
    if (!file) return;
    e.preventDefault();
    await attachImageFile(file);
  });

  const cancel = form.querySelector(".fb-cancel");
  cancel.addEventListener("click", close);
  ta.addEventListener("input", () => { submitErr.hidden = true; });

  function setSending(value) {
    sending = value;
    ta.readOnly = diagCheck.disabled = value;
    setText(cancel, value ? "Close" : "Cancel");
    setText(sendBtn, value ? "Creating issue…" : "Create issue");
    updateAttachment();
  }

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (preparing || sending) return;
    const message = ta.value.trim();
    if (!message && !errorText) {
      ta.focus();
      setText(submitErr, "Write a short note so we know what to fix.");
      submitErr.hidden = false;
      return;
    }
    submitErr.hidden = true;
    const includeShot = incCheck.checked && Boolean(currentPng);
    setSending(true);
    try {
      const res = await api("/api/app/feedback", {
        method: "POST",
        body: {
          kind: "feedback",
          message,
          errorText: errorText || "",
          route,
          appVersion: typeof NATIVE?.version === "string" ? NATIVE.version : "web",
          screenshot: includeShot ? currentPng : null,
          screenshotKind,
          diagnostics: diagCheck.checked ? diagnostics : [],
        },
      });
      close();
      track("feedback_submitted", { hasError: Boolean(errorText), hasScreenshot: Boolean(includeShot && currentPng), platform: PLATFORM || "browser" });
      const receipt = res.issueNumber ? `Issue #${res.issueNumber} created` : "Issue created";
      toast(
        includeShot && !res.screenshotUrl ? `${receipt} without the image` : receipt,
        res?.issueUrl ? { action: { label: "View issue", run: () => openExternal(res.issueUrl) } } : {},
      );
    } catch (err) {
      if (!dlg.open) {
        toast("Could not confirm feedback submission.", { urgent: true });
        return;
      }
      setSending(false);
      setText(submitErr, [0, 502, 504].includes(err.status)
        ? "We lost the connection. Check GitHub for your issue before trying again."
        : err.message);
      submitErr.hidden = false;
    }
  });

  body.appendChild(form);
  ta.focus({ preventScroll: true });
}

/**
 * Subtle gray top-right `Report feedback` button with a bug icon.
 */
export function feedbackButton({ compact = false } = {}) {
  const b = h(`<button type="button" class="fb-top-btn${compact ? " compact" : ""}" aria-label="Report feedback" title="Report feedback or a bug">${FEEDBACK_ICON}<span class="fb-top-lbl">Report feedback</span></button>`);
  b.addEventListener("click", () => openFeedbackModal());
  return b;
}
