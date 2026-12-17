// Markdown rendering, icons and small DOM helpers.
import { markFileRefs } from "/app/file-refs.js";

// DOMPurify's default allowed URIs plus file:, for chat Markdown only, where
// markFileRefs turns every file: link into a file link without an href.
const WITH_FILE_URIS = /^(?:(?:(?:f|ht)tps?|mailto|tel|callto|sms|cid|xmpp|file):|[^a-z]|[a-z+.-]+(?:[^a-z+.\-:]|$))/i;
let libs = null;
let libsPromise = null;
let highlighter = null;
let highlighterPromise = null;
const listeners = new Set();

// An open chat can repaint once Markdown is ready and unsubscribe on close.
export function onMarkdownReady(fn) {
  if (!libs) listeners.add(fn);
  return () => listeners.delete(fn);
}
export function markdownReady() { return !!libs; }

// Marked extensions for Gemini / standard LaTeX math:
//   - Block:  $$...$$ and \[...\]
//   - Inline: \(...\) and $...$ (guarded against currency like "$5 and $10")
// Emits inert data-math placeholders so Markdown never mangles `_` or `\\`
// inside equations, and KaTeX renders safe DOM inside enhance() after DOMPurify.
const MATH_EXTENSIONS = [
  {
    name: "mathBlock",
    level: "block",
    start(src) {
      const m = src.match(/(?:^|\n)[ \t]*(?:\$\$|\\\[)/);
      return m ? m.index : undefined;
    },
    tokenizer(src) {
      const dollar = /^[ \t]*\$\$([\s\S]+?)\$\$[ \t]*(?:\n|$)/.exec(src);
      if (dollar && dollar[1].trim()) {
        return { type: "mathBlock", raw: dollar[0], text: dollar[1].trim() };
      }
      const bracket = /^[ \t]*\\\[([\s\S]+?)\\\][ \t]*(?:\n|$)/.exec(src);
      if (bracket && bracket[1].trim()) {
        return { type: "mathBlock", raw: bracket[0], text: bracket[1].trim() };
      }
      return undefined;
    },
    renderer(token) {
      return `<div class="math-block" data-math="${escapeHtml(token.text)}">${escapeHtml(token.text)}</div>\n`;
    },
  },
  {
    name: "mathInline",
    level: "inline",
    start(src) {
      const m = src.match(/\\\(|\\\[|\$/);
      return m ? m.index : undefined;
    },
    tokenizer(src) {
      // Inline display \[...\] inside a paragraph
      const brk = /^\\\[([\s\S]+?)\\\]/.exec(src);
      if (brk && brk[1].trim()) {
        return { type: "mathInline", raw: brk[0], text: brk[1].trim(), display: true };
      }
      // Inline \(...\) (allows line wraps inside one paragraph, never across blank lines)
      const paren = /^\\\(((?:(?!\n\n)[\s\S])+?)\\\)/.exec(src);
      if (paren && paren[1].trim()) {
        return { type: "mathInline", raw: paren[0], text: paren[1].trim(), display: false };
      }
      // Inline $$...$$ inside a paragraph
      const dd = /^\$\$([^\n]+?)\$\$/.exec(src);
      if (dd && dd[1].trim()) {
        return { type: "mathInline", raw: dd[0], text: dd[1].trim(), display: true };
      }
      // Inline $...$ guarded so currency ("$5 and $10", "$HOME") never triggers math.
      const single = /^\$(?!\s)((?:[^$\\\n]|\\.)+?)(?<!\s)\$(?!\d)/.exec(src);
      if (single) {
        const inner = single[1];
        // Reject currency spans like "$5 to $10" (starts with digits + space, no LaTeX operators).
        const looksCurrency = /^\d[\d,.]*\s+/.test(inner) && !/[\\^_{}=<>+\-*/]/.test(inner);
        if (!looksCurrency && inner.trim()) {
          return { type: "mathInline", raw: single[0], text: inner.trim(), display: false };
        }
      }
      return undefined;
    },
    renderer(token) {
      const cls = token.display ? "math-block" : "math-inline";
      const tag = token.display ? "div" : "span";
      return `<${tag} class="${cls}" data-math="${escapeHtml(token.text)}">${escapeHtml(token.text)}</${tag}>`;
    },
  },
];

export function loadMarkdown() {
  if (libsPromise) return libsPromise;
  libsPromise = Promise.all([
    // Pinned in cloud/package.json and bundled as lazy chunks (scripts/build-app.mjs).
    import("marked"),
    import("dompurify/dist/purify.es.mjs"),
    import("katex"),
  ]).then(([m, p, k]) => {
    const marked = new m.Marked({ gfm: true, breaks: false });
    // Only double-tilde ~~text~~ triggers strikethrough; single tildes like
    // "~1.4s (~2x faster)" must never accidentally strike through prose.
    marked.use({
      tokenizer: {
        del(src) {
          const match = /^~~(?!~)(?=\S)([\s\S]*?\S)~~(?!~)/.exec(src);
          if (match) {
            return {
              type: "del",
              raw: match[0],
              text: match[1],
              tokens: this.lexer.inlineTokens(match[1]),
            };
          }
          return undefined;
        },
      },
      extensions: MATH_EXTENSIONS,
    });
    const purify = p.default;
    const katex = k.default || k;
    purify.addHook("uponSanitizeAttribute", (node, attr) => {
      if (node.tagName !== "A" || attr.attrName !== "href" || !/^vnc:\/\//i.test(attr.attrValue)) return;
      try {
        const url = new URL(attr.attrValue);
        if (url.hostname && !url.password) attr.forceKeepAttr = true;
      } catch { /* Let the sanitizer drop malformed links. */ }
    });
    purify.addHook("afterSanitizeAttributes", (node) => {
      if (node.tagName !== "A") return;
      const href = node.getAttribute("href");
      if (href) {
        node.setAttribute("target", "_blank");
        node.setAttribute("rel", "noopener noreferrer");
        if (/^vnc:/i.test(href)) node.setAttribute("title", href);
      }
    });
    // Keep literal placeholders like <project> visible in agent questions.
    const questionRenderer = new m.Renderer();
    questionRenderer.html = escapeHtml;
    questionRenderer.image = (_href, _title, alt) => alt;
    libs = { marked, purify, katex, questionRenderer };
    const waiting = [...listeners];
    listeners.clear();
    for (const fn of waiting) { try { fn(); } catch (e) { console.error(e); } }
  }).catch((err) => {
    console.warn("markdown libraries unavailable, using plain text", err);
    libsPromise = null;
  });
  return libsPromise;
}

function loadHighlighter() {
  if (!highlighterPromise) {
    highlighterPromise = import("@highlightjs/cdn-assets/es/highlight.min.js")
      .then(({ default: lib }) => { highlighter = lib; })
      .catch((err) => {
        console.warn("syntax highlighter unavailable", err);
        highlighterPromise = null;
      });
  }
  return highlighterPromise;
}

export function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

/** Render markdown into `el`. Falls back to escaped text until libraries load.
 * `fileRefs`: chat messages, where file paths open beside the chat (file-refs.js). */
export function renderMarkdown(el, text, { fileRefs = false } = {}) {
  const src = String(text ?? "");
  if (!libs) {
    el.innerHTML = src.split(/\n{2,}/).map((p) => `<p>${escapeHtml(p).replace(/\n/g, "<br>")}</p>`).join("");
    el.dataset.plain = "1";
    return;
  }
  delete el.dataset.plain;
  const html = libs.purify.sanitize(libs.marked.parse(src), { USE_PROFILES: { html: true }, ...(fileRefs ? { ALLOWED_URI_REGEXP: WITH_FILE_URIS } : {}) });
  el.innerHTML = html;
  enhance(el);
  if (fileRefs) markFileRefs(el);
}

// Questions sit inside legends and next to answer controls. Keep the markup
// inline and never let a prompt add controls, media or app actions of its own.
export function renderQuestion(el, text) {
  const src = String(text ?? "");
  el.classList.add("md", "question-copy");
  if (!libs) {
    setText(el, src);
    loadMarkdown().then(() => {
      if (libs && el.isConnected && el.textContent === src) renderQuestion(el, src);
    });
    return;
  }
  const copy = libs.purify.sanitize(libs.marked.parseInline(src, { renderer: libs.questionRenderer }), {
    ALLOWED_TAGS: ["a", "br", "code", "del", "em", "strong"],
    ALLOWED_ATTR: ["href"],
    ALLOW_ARIA_ATTR: false,
    ALLOW_DATA_ATTR: false,
    RETURN_DOM_FRAGMENT: true,
  });
  for (const link of copy.querySelectorAll("a")) {
    if (!/^https?:\/\//i.test(link.getAttribute("href") || "")) link.replaceWith(...link.childNodes);
  }
  el.replaceChildren(copy);
}

// A web address in typed text, without the punctuation that ends a sentence.
const WEB_ADDRESS = /\bhttps?:\/\/[^\s<>"'`]*[^\s<>"'`.,;:!?)\]}]/g;
const LEADING_SLASH_CMD = /^(\/[A-Za-z][A-Za-z0-9_.:-]*)(?=\s|$)/;

function appendLinkedText(el, src) {
  let at = 0;
  for (const m of src.matchAll(WEB_ADDRESS)) {
    const a = document.createElement("a");
    a.href = m[0];
    a.textContent = m[0];
    el.append(src.slice(at, m.index), a);
    at = m.index + m[0].length;
  }
  el.append(src.slice(at));
}

/** Text as a person typed it (their own chat messages): its spaces, line
 * breaks and Markdown characters shown as they are, web addresses as links,
 * and a leading `/command` styled as a command token. */
export function renderTyped(el, text) {
  const src = String(text ?? "");
  el.classList.add("typed");
  el.replaceChildren();
  const cmd = LEADING_SLASH_CMD.exec(src);
  if (cmd) {
    const badge = document.createElement("span");
    badge.className = "slash-tok";
    badge.textContent = cmd[1];
    el.append(badge);
    appendLinkedText(el, src.slice(cmd[1].length));
    return;
  }
  appendLinkedText(el, src);
}

const PREVIEW_BLOCKS = "blockquote, div, h1, h2, h3, h4, h5, h6, li, ol, p, pre, table, tbody, td, th, thead, tr, ul";

function previewFragment(text, linked) {
  const html = libs.marked.parse(text, linked ? { renderer: libs.questionRenderer } : {});
  return libs.purify.sanitize(html, {
    ALLOWED_TAGS: ["a", "b", "br", "code", "del", "em", "hr", "i", "s", "strong", ...PREVIEW_BLOCKS.split(", ")],
    ALLOWED_ATTR: linked ? ["href"] : [],
    ALLOW_ARIA_ATTR: false,
    ALLOW_DATA_ATTR: false,
    RETURN_DOM_FRAGMENT: true,
  });
}

// Channel replies can contain links, but never media, controls or agent-supplied app actions.
export function renderThreadReply(el, text) {
  if (!libs) {
    setText(el, text);
    if (text) loadMarkdown();
    return;
  }
  const reply = previewFragment(text, true);
  for (const link of reply.querySelectorAll("a")) {
    const href = link.getAttribute("href") || "";
    if (!/^(?:https?:\/\/|\/app\/)/i.test(href) || !URL.canParse(href, location.href)) {
      link.replaceWith(...link.childNodes);
      continue;
    }
    const url = new URL(href, location.href);
    if ([location.origin, "https://rudder.exla.ai", "https://app.rudder.exla.ai"].includes(url.origin) && url.pathname.startsWith("/app/")) {
      link.setAttribute("href", url.pathname + url.search + url.hash);
      link.removeAttribute("target");
      link.dataset.link = "";
    }
  }
  el.replaceChildren(reply);
}

function markdownExcerpt(text) {
  const excerpt = previewFragment(text, false);
  for (const separator of excerpt.querySelectorAll("br, hr")) separator.replaceWith(" ");
  for (const block of excerpt.querySelectorAll(PREVIEW_BLOCKS)) block.replaceWith(" ", ...block.childNodes, " ");
  // The whole agent row is a link. Keep each label and its emphasis in the preview.
  for (const link of excerpt.querySelectorAll("a")) link.replaceWith(...link.childNodes);
  return excerpt;
}

/** Render a compact excerpt inside an agent row. */
export function renderMarkdownExcerpt(el, text) {
  if (libs) el.replaceChildren(markdownExcerpt(text));
  else {
    setText(el, text.replace(/\s+/g, " "));
    if (text) loadMarkdown();
  }
}

/** Convert Markdown to a single line for native notification banners. */
export async function markdownPreview(text, limit) {
  await loadMarkdown();
  return (libs ? markdownExcerpt(text).textContent : text).replace(/\s+/g, " ").trim().slice(0, limit);
}

// Which sides of a sideways-scrolling table have more to show (styles.css
// .table-wrap.more-left/.more-right). Measured as its box changes size, which
// covers it first being laid out; a table taken off the page is let go.
function paintTableEdges(wrap) {
  const max = wrap.scrollWidth - wrap.clientWidth;
  wrap.classList.toggle("more-left", max > 1 && wrap.scrollLeft > 1);
  wrap.classList.toggle("more-right", max > 1 && wrap.scrollLeft < max - 1);
}
const tableEdges = new ResizeObserver((entries) => {
  for (const { target } of entries) {
    if (target.isConnected) paintTableEdges(target);
    else tableEdges.unobserve(target);
  }
});

function enhance(root) {
  if (libs?.katex) {
    for (const node of root.querySelectorAll(".math-block[data-math], .math-inline[data-math]")) {
      const tex = node.getAttribute("data-math") || "";
      if (!tex) continue;
      const displayMode = node.classList.contains("math-block");
      try {
        libs.katex.render(tex, node, { displayMode, throwOnError: false, strict: "ignore", trust: false });
      } catch {
        // Leave escaped fallback text in place.
      }
    }
  }
  for (const table of root.querySelectorAll("table")) {
    const wrap = document.createElement("div");
    wrap.className = "table-wrap";
    table.replaceWith(wrap);
    wrap.appendChild(table);
    wrap.addEventListener("scroll", () => paintTableEdges(wrap), { passive: true });
    tableEdges.observe(wrap);
  }
  for (const pre of root.querySelectorAll("pre")) {
    const code = pre.querySelector("code");
    if (!code) continue;
    const lang = /language-([\w+#-]+)/.exec(code.className || "")?.[1] || "";
    const box = document.createElement("div");
    box.className = "codeblock";
    box.innerHTML = `<div class="cb-head"><span class="cb-lang">${escapeHtml(lang || "text")}</span><button type="button" class="copy-btn" aria-label="Copy code">${icon("copy")}<span>Copy</span></button></div>`;
    pre.replaceWith(box);
    box.appendChild(pre);
    const copyBtn = box.querySelector(".copy-btn");
    copyBtn.addEventListener("click", async (e) => {
      e.stopPropagation();
      if (await copyText(code.textContent || "")) {
        clearTimeout(copyBtn._copiedTimer);
        copyBtn.innerHTML = `${icon("check")}<span>Copied</span>`;
        copyBtn._copiedTimer = setTimeout(() => {
          copyBtn.innerHTML = `${icon("copy")}<span>Copy</span>`;
        }, 1600);
      }
    });
    const label = box.querySelector(".cb-lang");
    if (highlighter) highlightCode(code, label, lang);
    else loadHighlighter().then(() => {
      // The Markdown, copy button and links are ready even on a slow load of
      // the optional colors. Leave a user's active code selection intact.
      if (highlighter && !window.getSelection()?.containsNode(code, true)) highlightCode(code, label, lang);
    });
  }
}

function highlightCode(code, label, lang) {
  try {
    if (lang && highlighter.getLanguage(lang)) highlighter.highlightElement(code);
    else if (code.textContent.length < 20000) {
      const r = highlighter.highlightAuto(code.textContent);
      if (r.relevance > 5) {
        code.innerHTML = r.value;
        label.textContent = lang || r.language || "text";
      }
    }
  } catch { /* leave plain */ }
}

export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand("copy"); } catch { ok = false; }
    ta.remove();
    return ok;
  }
}

// Icons: 24px stroke glyphs.
const P = {
  back: '<path d="M15 18l-6-6 6-6"/>',
  chevron: '<path d="M9 18l6-6-6-6"/>',
  refresh: '<path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/>',
  more: '<circle cx="5" cy="12" r="1.3" fill="currentColor"/><circle cx="12" cy="12" r="1.3" fill="currentColor"/><circle cx="19" cy="12" r="1.3" fill="currentColor"/>',
  send: '<path d="M12 19V5"/><path d="M5 12l7-7 7 7"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  terminal: '<path d="M4 17l6-6-6-6"/><path d="M12 19h8"/>',
  file: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/>',
  edit: '<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13.5 6.5l4 4"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="2"/>',
  trash: '<path d="M4 7h16"/><path d="M10 11v6M14 11v6"/><path d="M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12"/><path d="M9 7V4h6v3"/>',
  merge: '<circle cx="6" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><circle cx="18" cy="12" r="2"/><path d="M6 7v10"/><path d="M6 7c0 3 3 5 10 5"/>',
  diff: '<rect x="3.5" y="3.5" width="17" height="17" rx="2.5"/><path d="M9 9.5h6M12 6.5v6M9 16h6"/>',
  branch: '<path d="M6 3v13"/><circle cx="6" cy="18" r="2"/><circle cx="18" cy="6" r="2"/><path d="M18 8a10 10 0 0 1-10 10"/>',
  external: '<path d="M14 4h6v6"/><path d="M20 4l-9 9"/><path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>',
  copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a1 1 0 0 1 1-1h10"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  server: '<rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 7.5h.01M7 16.5h.01"/>',
  power: '<path d="M12 3v8"/><path d="M6.3 6.8a8 8 0 1 0 11.4 0"/>',
  tool: '<path d="M14.7 6.3a4 4 0 0 0-5.4 5.2L4 16.8V20h3.2l5.3-5.3a4 4 0 0 0 5.2-5.4l-2.5 2.5-2.8-.7-.7-2.8z"/>',
  web: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18"/>',
  task: '<path d="M9 11l3 3 8-8"/><path d="M20 12v7a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h11"/>',
  agents: '<circle cx="12" cy="5" r="2.3"/><circle cx="6" cy="19" r="2.3"/><circle cx="18" cy="19" r="2.3"/><path d="M12 7.3v4.2M6 16.7V13a1.5 1.5 0 0 1 1.5-1.5h9A1.5 1.5 0 0 1 18 13v3.7"/>',
  clip: '<path d="M20.5 11.5l-8.3 8.3a5 5 0 0 1-7.1-7.1l8.5-8.5a3.3 3.3 0 0 1 4.7 4.7l-8.5 8.5a1.7 1.7 0 0 1-2.4-2.4l7.8-7.8"/>',
  x: '<path d="M6 6l12 12M18 6L6 18"/>',
  reply: '<path d="M9.5 14.5L4.5 9.5l5-5"/><path d="M4.5 9.5H14a5.5 5.5 0 0 1 0 11h-2.5"/>',
  pin: '<path d="M9 3h6"/><path d="M10 3v5.5L7 13h10l-3-4.5V3z"/><path d="M12 13v8"/>',
  canvas: '<rect x="3" y="4" width="7" height="6" rx="1.5"/><rect x="14" y="14" width="7" height="6" rx="1.5"/><path d="M6.5 10v3.5a2 2 0 0 0 2 2H14"/><path d="M17 4.5c1.6 1.2 2.6 2.9 2.5 5"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  sidebar: '<rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M9.5 4v16"/>',
  split: '<rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M12 4v16"/>',
  expand: '<path d="M15 3h6v6"/><path d="M9 21H3v-6"/><path d="M21 3l-7 7"/><path d="M3 21l7-7"/>',
  image: '<rect x="3" y="4" width="18" height="16" rx="2.5"/><circle cx="9" cy="10" r="1.8"/><path d="M21 15.5l-5-5L5.5 20"/>',
  spark: '<path d="M12 3v18M3 12h18M5.6 5.6l12.8 12.8M18.4 5.6L5.6 18.4"/>',
  code: '<path d="M8.5 7.5L4 12l4.5 4.5M15.5 7.5L20 12l-4.5 4.5M13.5 5l-3 14"/>',
  camera: '<path d="M4 9a2 2 0 0 1 2-2h1.8l1.5-2.2h5.4L16.2 7H18a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z"/><circle cx="12" cy="13" r="3.5"/>',
  down: '<path d="M12 5v14"/><path d="M6 13l6 6 6-6"/>',
  download: '<path d="M12 4v11"/><path d="M7 10l5 5 5-5"/><path d="M5 20h14"/>',
  up: '<path d="M12 19V5"/><path d="M6 11l6-6 6 6"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
  inbox: '<path d="M3 13l3-8h12l3 8"/><path d="M3 13v5a1 1 0 0 0 1 1h16a1 1 0 0 0 1-1v-5h-6l-1 2h-4l-1-2z"/>',
  github: '<path d="M9 19c-4.3 1.4-4.3-2.5-6-3m12 5v-3.5c0-1 .1-1.4-.5-2 2.8-.3 5.5-1.4 5.5-6a4.6 4.6 0 0 0-1.3-3.2 4.2 4.2 0 0 0-.1-3.2s-1.1-.3-3.5 1.3a12 12 0 0 0-6.2 0C6.5 2.8 5.4 3.1 5.4 3.1a4.2 4.2 0 0 0-.1 3.2A4.6 4.6 0 0 0 4 9.5c0 4.6 2.7 5.7 5.5 6-.6.6-.6 1.2-.5 2V21"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
  lock: '<rect x="5" y="11" width="14" height="9.5" rx="2.2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
  unlock: '<rect x="5" y="11" width="14" height="9.5" rx="2.2"/><path d="M8 11V8a4 4 0 0 1 7.7-1.5"/>',
  users: '<circle cx="9" cy="8.5" r="3.2"/><path d="M3.5 19.5a5.5 5.5 0 0 1 11 0"/><path d="M15.5 5.6a3.2 3.2 0 0 1 0 5.8"/><path d="M17.5 14.6a5.5 5.5 0 0 1 3 4.9"/>',
  eye: '<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="2.8"/>',
  alert: '<path d="M12 9v4M12 17h.01"/><path d="M10.3 3.9L1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/>',
};
const G = '<path fill="#4285F4" d="M22.6 12.2c0-.7-.1-1.4-.2-2H12v3.9h5.9a5 5 0 0 1-2.2 3.3v2.7h3.6c2.1-1.9 3.3-4.8 3.3-7.9z"/><path fill="#34A853" d="M12 23c3 0 5.5-1 7.3-2.7l-3.6-2.8c-1 .7-2.3 1.1-3.7 1.1-2.9 0-5.3-1.9-6.2-4.5H2.1v2.9A11 11 0 0 0 12 23z"/><path fill="#FBBC05" d="M5.8 14.1a6.6 6.6 0 0 1 0-4.2V7H2.1a11 11 0 0 0 0 9.9z"/><path fill="#EA4335" d="M12 5.4c1.6 0 3.1.6 4.2 1.7l3.2-3.2A11 11 0 0 0 2.1 7l3.7 2.9C6.7 7.3 9.1 5.4 12 5.4z"/>';

export function icon(name) {
  if (name === "google") return `<svg viewBox="0 0 24 24" aria-hidden="true">${G}</svg>`;
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${P[name] || P.tool}</svg>`;
}

export function toolIcon(name) {
  const n = String(name || "").toLowerCase();
  if (/bash|shell|exec|command|run/.test(n)) return "terminal";
  if (/read|view|cat|open/.test(n)) return "file";
  if (/grep|glob|search|find|ls/.test(n)) return "search";
  if (/edit|write|patch|apply|multiedit|notebook/.test(n)) return "edit";
  if (/web|fetch|browser|http/.test(n)) return "globe";
  if (/task|agent|todo/.test(n)) return "task";
  return "tool";
}

/** Build an element from an HTML string (single root). */
export function h(html) {
  const t = document.createElement("template");
  t.innerHTML = html.trim();
  return t.content.firstElementChild;
}

/** Set textContent only when it changed (keeps layout stable during polls). */
export function setText(el, text) {
  const v = text ?? "";
  if (el && el.textContent !== v) el.textContent = v;
}

/**
 * Keyed reconcile: reuse children by key, create missing, remove stale, keep order.
 * create(item) -> Element; update(el, item) mutates in place.
 */
export function reconcile(container, items, keyOf, create, update) {
  const existing = new Map();
  for (const child of Array.from(container.children)) {
    if (child.dataset.key != null) existing.set(child.dataset.key, child);
  }
  let cursor = container.firstElementChild;
  const seen = new Set();
  for (const item of items) {
    const key = String(keyOf(item));
    seen.add(key);
    let el = existing.get(key);
    if (!el) {
      el = create(item);
      el.dataset.key = key;
    }
    update(el, item);
    if (el !== cursor) container.insertBefore(el, cursor);
    else cursor = cursor.nextElementSibling;
  }
  for (const [key, el] of existing) if (!seen.has(key)) el.remove();
}

const rowMoves = new WeakMap();

// Measure around the synchronous repaint so a pin moves from its old spot.
// Coordinates are local to each list, including when the list itself moves.
export function animateReorder(lists, repaint) {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return repaint();
  const measure = (list, selector) => {
    const top = list.getBoundingClientRect().top;
    return [...list.querySelectorAll(selector)].flatMap((row) => {
      const bounds = row.getBoundingClientRect();
      return bounds.height ? [{ row, y: bounds.top - top }] : [];
    });
  };
  const before = lists.map(([list, selector]) => {
    const rows = measure(list, selector);
    for (const { row } of rows) rowMoves.get(row)?.cancel();
    return new Map(rows.map(({ row, y }) => [row.dataset.key, y]));
  });
  repaint();
  const after = lists.map(([list, selector]) => measure(list, selector));
  for (const [i, rows] of after.entries()) {
    for (const { row, y } of rows) {
      const delta = (before[i].get(row.dataset.key) ?? y) - y;
      if (Math.abs(delta) < 1) continue;
      row.setAttribute("data-pin-moving", "");
      const move = row.animate([{ translate: `0 ${delta}px` }, { translate: "0 0" }], {
        duration: 300,
        easing: "cubic-bezier(.2,.75,.25,1)",
      });
      rowMoves.set(row, move);
      const clear = () => {
        if (rowMoves.get(row) !== move) return;
        rowMoves.delete(row);
        row.removeAttribute("data-pin-moving");
      };
      move.onfinish = move.oncancel = clear;
    }
  }
}
