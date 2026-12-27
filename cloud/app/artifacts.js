// Artifacts: what a project's agents publish for the user to look at, from
// any harness (artifact_publish, native/src/artifacts.rs). The sidebar keeps
// a small folder of them under each open project, the project screen a
// section, and each opens in a viewer at /app/p/<project>/artifacts/<id>,
// the link Copy link gives. A page is framed from a sandboxed link that never
// runs as Rudder's origin (cloud/src/artifact-routes.ts); Markdown renders
// here as chat does; images and PDFs show inline.
// Plain ES module, no build step.
import { api, ls, openExternal, rel, saveLink, toast } from "/app/core.js";
import { copyText, h, icon, loadMarkdown, reconcile, renderMarkdown, setText } from "/app/render.js";
import { harnessLogo } from "/app/harness-logos.js";
import { paneFind } from "/app/chat-find.js";

export const artifactPath = (ws, id) => `/app/p/${encodeURIComponent(ws)}/artifacts/${encodeURIComponent(id)}`;

// What a framed page may do (artifact-routes.ts PAGE_SANDBOX): never allow-same-origin.
const PAGE_SANDBOX = "allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms allow-modals allow-downloads";
const KIND_ICON = { html: "globe", markdown: "file", image: "image", pdf: "file", archive: "download" };
const KIND_WORD = { html: "Page", markdown: "Doc", image: "Image", pdf: "PDF", archive: "ZIP" };
// A list is asked for when shown, then again after this long or when the window comes back.
const FRESH_MS = 30_000;
const SIDEBAR_ROWS = 6;

/* Each project's list, shared by the sidebar, the project screen and tabs. */
const lists = new Map(); // ws -> { list, error, at, loading, subs }
// Told whenever any project's list lands (the tab strip names artifact tabs from it).
const changed = new Set();

/** `fn()` after any project's artifacts load; returns the unsubscribe. */
export function onArtifactsChange(fn) {
  changed.add(fn);
  return () => changed.delete(fn);
}

function slot(ws) {
  let s = lists.get(ws);
  if (!s) lists.set(ws, (s = { list: null, error: null, at: 0, loading: null, subs: new Set() }));
  return s;
}

function load(ws) {
  const s = slot(ws);
  s.loading ??= api(`/api/app/artifacts?workspace=${encodeURIComponent(ws)}`)
    .then((res) => { s.list = res.artifacts; s.error = null; }, (err) => { s.error = err; })
    .finally(() => {
      s.loading = null;
      s.at = Date.now();
      for (const fn of s.subs) fn();
      for (const fn of changed) fn();
    });
  return s.loading;
}

function freshen(ws) {
  const s = slot(ws);
  if (!s.loading && Date.now() - s.at > FRESH_MS) load(ws);
}

function watch(ws, fn) {
  const s = slot(ws);
  s.subs.add(fn);
  freshen(ws);
  return () => s.subs.delete(fn);
}

const watched = () => [...lists].filter(([, s]) => s.subs.size).map(([ws]) => ws);
addEventListener("focus", () => { for (const ws of watched()) load(ws); });
setInterval(() => { if (document.visibilityState === "visible") for (const ws of watched()) freshen(ws); }, FRESH_MS);

/** An artifact's title, once this device has listed its project (tabs.js). */
export function artifactTitle(ws, id) {
  return lists.get(ws)?.list?.find((a) => a.id === id)?.title ?? null;
}

/* A row: kind, title, and the chat it came from with its harness's logo. */
function rowEl(cls) {
  return h(`<a class="art-row ${cls}" data-link><span class="art-ic"></span><span class="art-t"><span class="art-n"></span><span class="art-m"><span class="art-logo"></span><span class="art-c"></span><span class="art-sep" aria-hidden="true">·</span><span class="art-time"></span></span></span></a>`);
}

function source(a) {
  return a.chat ? a.chat.title : "Deleted chat";
}

function paintRow(el, ws, a, on) {
  el.href = artifactPath(ws, a.id);
  el.classList.toggle("on", on);
  if (on) el.setAttribute("aria-current", "page"); else el.removeAttribute("aria-current");
  const sig = `${a.kind}|${a.backend}`;
  if (el.dataset.sig !== sig) {
    el.dataset.sig = sig;
    el.querySelector(".art-ic").innerHTML = icon(KIND_ICON[a.kind]);
    el.querySelector(".art-logo").innerHTML = harnessLogo(a.backend);
  }
  setText(el.querySelector(".art-n"), a.title);
  setText(el.querySelector(".art-c"), source(a));
  setText(el.querySelector(".art-time"), rel(a.updatedAt));
  el.title = [a.title, a.description, `${KIND_WORD[a.kind]} from ${source(a)}`].filter(Boolean).join("\n");
}

/**
 * The sidebar's folder under an open project: hidden while the project has
 * none, collapsed until opened (remembered per project), the newest few and
 * then the rest on request. `update({ shown, route })`: shown while the
 * project is open there.
 */
export function ArtifactsFolder(ws) {
  const el = h(`<div class="ds-arts" hidden>
    <button type="button" class="ds-arts-h" aria-expanded="false">${icon("chevron").replace("<svg", '<svg class="ds-arts-chev"')}${icon("folder")}<span class="ds-arts-l">Artifacts</span><span class="ds-arts-c"></span></button>
    <div class="ds-arts-list" hidden></div>
  </div>`);
  const head = el.querySelector(".ds-arts-h");
  const listEl = el.querySelector(".ds-arts-list");
  const key = `rudder.artifactsOpen.${ws}`;
  let open = ls.get(key, false) === true;
  let shown = false;
  let current = null;
  let all = false;
  let stop = null;
  head.addEventListener("click", () => { open = !open; all = false; ls.set(key, open); paint(); });
  function paint() {
    const s = slot(ws);
    const list = shown ? s.list ?? [] : [];
    el.hidden = !shown;
    if (el.hidden) return;
    setText(el.querySelector(".ds-arts-c"), s.list ? String(list.length) : s.error ? "!" : "");
    head.setAttribute("aria-expanded", String(open));
    head.setAttribute("aria-label", `${open ? "Hide" : "Show"} artifacts`);
    listEl.hidden = !open;
    if (!open) { listEl.replaceChildren(); return; }
    if (!list.length) {
      const empty = h(`<div class="ds-arts-empty"></div>`);
      const msg = s.error?.message || "";
      setText(empty, /unknown method/i.test(msg)
        ? "Update your cloud machine (Alt+R) to load artifacts."
        : s.error ? `Could not load artifacts: ${msg}`
        : s.loading ? "Loading" : "No artifacts yet");
      listEl.replaceChildren(empty);
      return;
    }
    // The one on screen stays in sight even when it is not among the newest.
    const rows = all ? list.slice() : list.slice(0, SIDEBAR_ROWS);
    const on = list.find((a) => a.id === current);
    if (on && !rows.includes(on)) rows.push(on);
    reconcile(listEl, rows, (a) => a.id, () => rowEl("ds-art"), (r, a) => paintRow(r, ws, a, a.id === current));
    let more = listEl.querySelector(":scope > .ds-arts-more");
    if (list.length > rows.length) {
      if (!more) {
        more = listEl.appendChild(h(`<button type="button" class="ds-arts-more"></button>`));
        more.addEventListener("click", () => { all = true; paint(); });
      }
      setText(more, `${list.length - rows.length} more`);
    } else more?.remove();
  }
  return {
    el,
    update({ shown: next, route }) {
      current = route?.name === "artifact" && route.ws === ws ? route.id : null;
      if (next && !stop) stop = watch(ws, paint);
      if (!next && stop) { stop(); stop = null; }
      shown = next;
      if (shown) freshen(ws);
      paint();
    },
    destroy() { stop?.(); stop = null; },
  };
}

/** The project screen's section: every artifact, collapsible and remembered per project, hidden while there are none. */
export function ArtifactsSection(ws) {
  const el = h(`<div class="section arts-sec" id="artifacts" hidden>
    <button type="button" class="section-head arts-head" aria-expanded="true">
      <span class="arts-head-l">${icon("chevron").replace("<svg", '<svg class="arts-chev"')}<h2>Artifacts</h2><span class="count"></span></span>
      <span class="arts-toggle"></span>
    </button>
    <div class="list grouped card arts-list"></div>
    <p class="hint arts-err" hidden></p>
  </div>`);
  const head = el.querySelector(".arts-head");
  const listEl = el.querySelector(".arts-list");
  const key = `rudder.projectArtifactsOpen.${ws}`;
  // On phones, start Artifacts collapsed so the project's agents stay above the fold.
  const defaultOpen = typeof innerWidth === "undefined" || innerWidth > 540;
  let open = ls.get(key, defaultOpen) !== false;
  head.addEventListener("click", () => { open = !open; ls.set(key, open); paint(); });
  const paint = () => {
    const s = slot(ws);
    const list = s.list ?? [];
    const err = el.querySelector(".arts-err");
    err.hidden = !s.error || !!list.length;
    if (s.error) setText(err, `Artifacts did not load: ${s.error.message}`);
    el.hidden = !list.length && err.hidden;
    setText(el.querySelector(".count"), list.length ? String(list.length) : "");
    head.setAttribute("aria-expanded", String(open));
    head.setAttribute("aria-label", `${open ? "Hide" : "Show"} artifacts`);
    setText(el.querySelector(".arts-toggle"), list.length ? (open ? "Hide" : "Show") : "");
    const showList = open && list.length > 0;
    listEl.hidden = !showList;
    reconcile(listEl, showList ? list : [], (a) => a.id, () => rowEl("row tap arts-row"), (r, a) => paintRow(r, ws, a, false));
  };
  const stop = watch(ws, paint);
  paint();
  return { el, update() { freshen(ws); paint(); }, destroy: stop };
}

/**
 * The viewer. `openChat(runId)` goes to the chat it came from; `back` is the
 * project's page.
 */
export function ArtifactScreen({ ws, id, back, goBack, openChat }) {
  const el = h(`<section class="screen artifact-screen">
    <header class="topbar">
      <a class="icon-btn back" aria-label="Back to the project">${icon("back")}</a>
      <div class="titles"><div class="title"></div><div class="subtitle art-src"><span class="art-logo"></span><button type="button" class="art-chat" hidden></button><span class="art-gone" hidden></span><span class="art-sep" aria-hidden="true">·</span><span class="art-when"></span></div></div>
      <button type="button" class="btn small art-open-chat" hidden>${icon("reply")}<span>Open chat</span></button>
      <button type="button" class="icon-btn art-find" aria-label="Find in artifact" title="Find in artifact" hidden>${icon("search")}</button>
      <button type="button" class="icon-btn art-download" aria-label="Download" title="Download" hidden>${icon("download")}</button>
      <button type="button" class="icon-btn art-reload" aria-label="Reload" title="Reload">${icon("refresh")}</button>
      <button type="button" class="icon-btn art-copy" aria-label="Copy link" title="Copy link">${icon("copy")}</button>
      <button type="button" class="icon-btn art-open" aria-label="Open in a new window" title="Open in a new window" hidden>${icon("external")}</button>
    </header>
    <div class="art-body"><div class="art-status">Loading</div></div>
  </section>`);
  const $ = (s) => el.querySelector(s);
  const body = $(".art-body");
  const findBtn = $(".art-find");
  const backEl = $(".back");
  backEl.href = back;
  backEl.addEventListener("click", (e) => { e.preventDefault(); goBack(back); });
  let gone = false;
  let opened = null;
  let docFind = null;

  function clearFind() {
    docFind?.destroy();
    docFind = null;
    findBtn.hidden = true;
  }
  findBtn.addEventListener("click", () => { docFind?.open(); });

  function paintHead(a) {
    setText($(".title"), a.title);
    document.title = `${a.title} · Rudder`;
    $(".art-logo").innerHTML = harnessLogo(a.backend);
    $(".art-logo").title = a.model || a.backend;
    const chat = $(".art-chat");
    chat.hidden = !a.chat || a.chat.closed;
    if (a.chat) setText(chat, a.chat.title);
    chat.title = "Open the chat it came from";
    chat.onclick = () => openChat(a.runId);
    const openBtn = $(".art-open-chat");
    openBtn.hidden = chat.hidden;
    openBtn.onclick = () => openChat(a.runId);
    const missing = $(".art-gone");
    missing.hidden = !!a.chat && !a.chat.closed;
    setText(missing, a.chat ? `${a.chat.title} (closed)` : "Deleted chat");
    setText($(".art-when"), a.revision > 1 ? `Updated ${rel(a.updatedAt)}` : rel(a.createdAt));
    $(".art-download").hidden = !a.url;
    $(".art-open").hidden = !a.url || a.kind === "archive";
  }

  function downloadArtifact(a) {
    if (!a?.url) return;
    const ext = a.kind === "archive" ? ".zip" : a.kind === "pdf" ? ".pdf" : a.kind === "html" ? ".html" : "";
    const slug = String(a.title || a.id || "artifact").trim().replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || a.id;
    saveLink(a.url, ext && !slug.toLowerCase().endsWith(ext) ? `${slug}${ext}` : slug);
  }

  async function show() {
    clearFind();
    let a;
    try {
      a = await api("/api/app/artifacts", { method: "POST", body: { workspace: ws, id } });
    } catch (err) {
      if (gone) return;
      body.replaceChildren(h(`<div class="art-status"></div>`));
      setText(body.firstChild, err.message);
      return;
    }
    if (gone) return;
    opened = a;
    paintHead(a);
    // A link opened cold: list the project too, so its tab and folder name it.
    if (!slot(ws).list) load(ws);
    if (a.kind === "html") {
      const frame = h(`<iframe class="art-frame" referrerpolicy="no-referrer"></iframe>`);
      frame.setAttribute("sandbox", PAGE_SANDBOX);
      frame.title = a.title;
      frame.src = a.url;
      body.replaceChildren(frame);
    } else if (a.kind === "pdf") {
      const frame = h(`<iframe class="art-frame art-pdf" referrerpolicy="no-referrer"></iframe>`);
      frame.title = a.title;
      frame.src = a.url;
      body.replaceChildren(frame);
    } else if (a.kind === "image") {
      const img = h(`<div class="art-image"><img alt=""></div>`);
      img.firstChild.alt = a.title;
      img.firstChild.src = a.url;
      body.replaceChildren(img);
    } else if (a.kind === "archive") {
      const card = h(`<div class="art-status" style="display:flex;flex-direction:column;align-items:center;gap:12px">
        <div class="art-zip-desc"></div>
        <button type="button" class="btn accent">${icon("download")}<span>Download ZIP</span></button>
      </div>`);
      setText(card.querySelector(".art-zip-desc"), a.description || `${a.title}.zip`);
      card.querySelector("button").addEventListener("click", () => downloadArtifact(a));
      body.replaceChildren(card);
    } else {
      await loadMarkdown();
      if (gone) return;
      const doc = h(`<div class="art-doc"><div class="md"></div></div>`);
      const md = doc.firstChild;
      renderMarkdown(md, a.text);
      // A doc must not restyle or re-id the app around it.
      for (const node of md.querySelectorAll("style, link, meta, base")) node.remove();
      for (const node of md.querySelectorAll("[style], [id]")) { node.removeAttribute("style"); node.removeAttribute("id"); }
      body.replaceChildren(doc);
      docFind = paneFind({ wrap: body, scroller: doc, root: md, placeholder: "Find in artifact", insertBefore: doc });
      findBtn.hidden = !docFind;
    }
  }

  $(".art-reload").addEventListener("click", () => {
    clearFind();
    body.replaceChildren(h(`<div class="art-status">Loading</div>`));
    load(ws);
    show();
  });
  $(".art-copy").addEventListener("click", async () => {
    const copied = await copyText(new URL(artifactPath(ws, id), location.href).href);
    toast(copied ? "Link copied" : "Could not copy the link", { error: !copied });
  });
  $(".art-download").addEventListener("click", () => {
    if (opened) downloadArtifact(opened);
  });
  $(".art-open").addEventListener("click", () => {
    if (opened?.url) openExternal(new URL(opened.url, location.href).href);
  });
  show();
  return {
    el,
    find: () => docFind,
    destroy() { gone = true; clearFind(); document.title = "Rudder"; },
  };
}
