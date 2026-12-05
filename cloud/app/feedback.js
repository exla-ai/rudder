// In-app anonymized feedback & automatic UI error reporting -> GitHub issues.
//
// Captures a privacy-safe `<canvas>` UI snapshot of the current viewport
// (redacting emails, repo slugs, chat message bodies, paths, and tokens on the
// client before upload) and posts to `/api/app/feedback`, where the server
// applies deterministic + Haiku scrubbing, deduplicates auto-errors, uploads
// the scrubbed PNG, and creates an anonymous GitHub issue on `exla-ai/rudder`.
import { h, icon, setText } from "/app/render.js";
import { api, NATIVE, openExternal, openSheet, PLATFORM, toast, track } from "/app/core.js";

const AUTO_REPORTED_KEY = "rudder.autoReportedErrors";
const MAX_AUTO_PER_SESSION = 4;
let lastAutoAt = 0;

const FEEDBACK_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/></svg>`;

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
    const ink = rootStyle.getPropertyValue("--ink").trim() || (dark ? "#f3f4f6" : "#18181b");
    const muted = rootStyle.getPropertyValue("--muted").trim() || (dark ? "#9ca3af" : "#71717a");
    const line = rootStyle.getPropertyValue("--line-strong").trim() || (dark ? "#2e323b" : "#dedad0");
    const danger = rootStyle.getPropertyValue("--danger").trim() || "#dc2626";
    const accent = rootStyle.getPropertyValue("--accent").trim() || "#2563eb";

    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, vw, vh);

    // Draw structural boxes in visual order.
    const boxes = document.querySelectorAll(
      ".dsk-side, .topbar, .card, .setup-sec .card, .msg, .composer, .empty, dialog[open] .dialog, .toast",
    );
    for (const el of boxes) {
      if (el.closest(".fb-sheet") || el.hidden) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 12 || r.height < 12 || r.bottom < 0 || r.top > vh || r.right < 0 || r.left > vw) continue;
      const isToastErr = el.classList.contains("toast") && el.classList.contains("error");
      const isSide = el.classList.contains("dsk-side");
      const isBar = el.classList.contains("topbar");
      ctx.fillStyle = isToastErr ? danger : isSide || isBar ? surface2 : surface;
      roundRect(ctx, r.left, r.top, r.width, r.height, isSide || isBar ? 0 : 10);
      ctx.fill();
      ctx.strokeStyle = isToastErr ? danger : line;
      ctx.lineWidth = 1;
      ctx.stroke();
    }

    // Draw safe redacted text & buttons.
    const labels = document.querySelectorAll(
      "h1, h2, h3, .topbar .title, .m-title span, .m-sub, .a-title span, .a-sub, .pill, button.btn, .toast, .empty p, .msg",
    );
    ctx.textBaseline = "middle";
    for (const el of labels) {
      if (el.closest(".fb-sheet") || el.hidden) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 8 || r.height < 8 || r.bottom < 0 || r.top > vh) continue;

      const isPrivateChatOrSidebar = Boolean(
        el.classList.contains("msg")
        || el.closest(".ds-agents, .projects .project, .chat"),
      );
      const raw = el.textContent || "";
      const clean = clientScrubLabel(raw, { maskProse: isPrivateChatOrSidebar });
      if (!clean) continue;

      if (el.matches("button.btn")) {
        const isAccent = el.classList.contains("accent") || el.classList.contains("primary");
        ctx.fillStyle = isAccent ? accent : surface2;
        roundRect(ctx, r.left, r.top, r.width, r.height, 8);
        ctx.fill();
        ctx.fillStyle = isAccent ? "#ffffff" : ink;
        ctx.font = "600 11px -apple-system, BlinkMacSystemFont, sans-serif";
        ctx.fillText(clean.slice(0, 22), r.left + 8, r.top + r.height / 2, Math.max(16, r.width - 16));
        continue;
      }

      const isErr = el.classList.contains("err") || (el.classList.contains("toast") && el.classList.contains("error"));
      const isHeading = el.matches("h1, h2, h3, .topbar .title, .m-title span, .a-title span");
      ctx.fillStyle = el.classList.contains("toast") && isErr ? "#ffffff" : isErr ? danger : isHeading ? ink : muted;
      ctx.font = `${isHeading ? "600 12px" : "400 11px"} -apple-system, BlinkMacSystemFont, sans-serif`;
      ctx.fillText(clean, r.left + 4, r.top + Math.min(18, r.height / 2), Math.max(24, r.width - 8));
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

function readUploadedImageAsPng(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Could not read image"));
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        const maxSide = 1280;
        const ratio = Math.min(1, maxSide / Math.max(img.width || 1, img.height || 1));
        const w = Math.max(1, Math.round(img.width * ratio));
        const hgt = Math.max(1, Math.round(img.height * ratio));
        const c = document.createElement("canvas");
        c.width = w;
        c.height = hgt;
        const ctx = c.getContext("2d");
        ctx.drawImage(img, 0, 0, w, hgt);
        resolve(c.toDataURL("image/png"));
      };
      img.onerror = () => reject(new Error("Invalid image file"));
      img.src = String(reader.result || "");
    };
    reader.readAsDataURL(file);
  });
}

function shouldIgnoreAutoError(text) {
  const s = String(text || "").trim();
  if (!s || s.length < 6) return true;
  // Skip normal user validation messages, offline states, auth expiry, and waking notices.
  return /check your connection|signed out|waking|say what the agent|copied|cancelled|canceled|already exists|choose a|enter a|not found: $/i.test(s);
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
          screenshotKind: "wireframe",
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
  const { dlg, body, close } = openSheet({
    title: errorText ? "Report this issue" : (title || "Report feedback"),
    className: "fb-sheet",
  });

  let currentPng = snapshot;
  let screenshotKind = "wireframe";
  let includeShot = Boolean(snapshot);

  const form = h(`<form class="fb-form">
    <p class="fb-note">Creates a scrubbed, anonymous GitHub issue for the Rudder team. Emails, repo names, secrets, and chat messages are stripped automatically.</p>
    <label class="fb-label" for="fb-msg">${errorText ? "What were you doing when this happened? (optional)" : "What broke, felt confusing, or could be better?"}</label>
    <textarea id="fb-msg" class="fb-ta" rows="4" placeholder="${errorText ? "Add any extra context..." : "Tell us what happened or what you would love to see..."}"></textarea>
    <div class="fb-err-box" hidden>
      <div class="fb-err-head">Error captured (auto-scrubbed before posting)</div>
      <pre class="fb-err-pre"></pre>
    </div>
    <div class="fb-shot-card" hidden>
      <div class="fb-shot-top">
        <label class="fb-check-row">
          <input type="checkbox" class="fb-inc" checked>
          <span>Include anonymized UI snapshot</span>
        </label>
        <div class="fb-shot-acts">
          <span class="pill s-done fb-scrub-pill">Auto-redacted</span>
          <label class="btn small fb-upload-lbl">Replace image<input type="file" accept="image/*" hidden></label>
        </div>
      </div>
      <div class="fb-shot-preview"><img alt="Anonymized UI snapshot preview"></div>
    </div>
    <div class="fb-submit-err err" hidden></div>
    <div class="fb-foot">
      <button type="button" class="btn fb-cancel">Cancel</button>
      <button type="submit" class="btn accent fb-send">Send anonymous report</button>
    </div>
  </form>`);

  const ta = form.querySelector(".fb-ta");
  const errBox = form.querySelector(".fb-err-box");
  const errPre = form.querySelector(".fb-err-pre");
  const shotCard = form.querySelector(".fb-shot-card");
  const shotImg = form.querySelector(".fb-shot-preview img");
  const shotPreviewWrap = form.querySelector(".fb-shot-preview");
  const incCheck = form.querySelector(".fb-inc");
  const scrubPill = form.querySelector(".fb-scrub-pill");
  const fileIn = form.querySelector('input[type="file"]');
  const submitErr = form.querySelector(".fb-submit-err");
  const sendBtn = form.querySelector(".fb-send");

  if (errorText) {
    errBox.hidden = false;
    setText(errPre, clientScrubLabel(errorText));
  }
  if (currentPng) {
    shotCard.hidden = false;
    shotImg.src = currentPng;
  }

  incCheck.addEventListener("change", () => {
    includeShot = incCheck.checked;
    shotPreviewWrap.hidden = !includeShot;
  });

  fileIn.addEventListener("change", async () => {
    const file = fileIn.files?.[0];
    if (!file) return;
    try {
      currentPng = await readUploadedImageAsPng(file);
      screenshotKind = "user";
      includeShot = true;
      incCheck.checked = true;
      shotCard.hidden = false;
      shotPreviewWrap.hidden = false;
      shotImg.src = currentPng;
      setText(scrubPill, "Checked for PII on send");
      scrubPill.className = "pill s-needs fb-scrub-pill";
    } catch (err) {
      toast(err.message || "Could not attach image", { error: false });
    }
  });

  form.addEventListener("paste", async (e) => {
    const item = [...(e.clipboardData?.items || [])].find((it) => it.type.startsWith("image/"));
    const file = item?.getAsFile();
    if (!file) return;
    try {
      currentPng = await readUploadedImageAsPng(file);
      screenshotKind = "user";
      includeShot = true;
      incCheck.checked = true;
      shotCard.hidden = false;
      shotPreviewWrap.hidden = false;
      shotImg.src = currentPng;
      setText(scrubPill, "Checked for PII on send");
      scrubPill.className = "pill s-needs fb-scrub-pill";
    } catch {}
  });

  form.querySelector(".fb-cancel").addEventListener("click", close);

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const message = ta.value.trim();
    if (!message && !errorText) {
      ta.focus();
      setText(submitErr, "Write a short note so we know what to fix.");
      submitErr.hidden = false;
      return;
    }
    submitErr.hidden = true;
    sendBtn.disabled = true;
    setText(sendBtn, "Scrubbing & sending...");
    try {
      const res = await api("/api/app/feedback", {
        method: "POST",
        body: {
          kind: "feedback",
          message,
          errorText: errorText || "",
          route: location.pathname,
          appVersion: typeof NATIVE?.version === "string" ? NATIVE.version : "web",
          screenshot: includeShot ? currentPng : null,
          screenshotKind,
        },
      });
      close();
      track("feedback_submitted", { hasError: Boolean(errorText), hasScreenshot: Boolean(includeShot && currentPng), platform: PLATFORM || "browser" });
      toast(
        res?.issueNumber ? `Anonymous report #${res.issueNumber} created` : "Anonymous report sent. Thank you!",
        res?.issueUrl ? { action: { label: "View issue", run: () => openExternal(res.issueUrl) } } : {},
      );
    } catch (err) {
      sendBtn.disabled = false;
      setText(sendBtn, "Send anonymous report");
      setText(submitErr, err?.message || "Could not send report right now.");
      submitErr.hidden = false;
    }
  });

  body.appendChild(form);
  setTimeout(() => { if (dlg.open) ta.focus(); }, 60);
}

/**
 * Compact top-right `Feedback` button for screen topbars.
 */
export function feedbackButton({ compact = false } = {}) {
  const b = h(`<button type="button" class="fb-top-btn${compact ? " compact" : ""}" aria-label="Report feedback" title="Report feedback or a bug">${FEEDBACK_ICON}<span class="fb-top-lbl">Feedback</span></button>`);
  b.addEventListener("click", () => openFeedbackModal());
  return b;
}
