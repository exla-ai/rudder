// A file or folder a chat message names, opened beside the chat: a Markdown
// link to a local path or a file:// URL, or inline code that is a path, with
// its line when the message gives one (file-refs.js marks them). The panel
// takes the right-hand slot (side-panel.js) that Files, Canvas, the terminal
// and Notes share. Files open in FileView (Markdown rendered with Edit a toggle
// away, code scrolled to the line, media previewed), with clickable folder
// breadcrumbs in the path bar; folders open as an interactive directory listing
// where clicking any file or subfolder opens it in place.
import { api, saveLink } from "/app/core.js";
import { h, icon } from "/app/render.js";
import { FileView, errorRow, nameOf, parentOf, pathCrumbs } from "/app/file-view.js";
import { fileRef, fileRefOfLink } from "/app/file-refs.js";
import { openSide, closeSide, sideOccupant, placeSide, dragColumn } from "/app/side-panel.js";
import { paneFind } from "/app/chat-find.js";
import { UpdateNow } from "/app/home-update.js";

const el = h(`<section class="fp fl has-file show-file" aria-label="File">
  <div class="side-grip" aria-hidden="true"></div>
  <header class="fp-head">
    <span class="fp-title"><span class="fl-title-icon">${icon("file")}</span><span class="fl-title-label">File</span></span>
    <button type="button" class="icon-btn fp-refresh fl-refresh" aria-label="Refresh" title="Refresh">${icon("refresh")}</button>
    <button type="button" class="icon-btn fl-close" aria-label="Close" title="Close">${icon("x")}</button>
  </header>
  <div class="fp-body">
    <div class="fl-folder" hidden></div>
    <div class="fl-message" hidden></div>
  </div>
</section>`);
const bodyEl = el.querySelector(".fp-body");
const folderEl = el.querySelector(".fl-folder");
const messageEl = el.querySelector(".fl-message");
const titleIconEl = el.querySelector(".fl-title-icon");
const titleLabelEl = el.querySelector(".fl-title-label");

el.querySelector(".side-grip").addEventListener("pointerdown", dragColumn);
el.querySelector(".fl-close").addEventListener("click", async () => { if (await view.discardOk()) closePanel(); });
el.querySelector(".fl-refresh").addEventListener("click", () => {
  if (state.folderPath && state.target) void openFileRef(state.target, fileRef(state.folderPath));
  else void view.refresh();
});

// target: the chat the file was named in, { ws, run }. `opening` drops the
// answer to a click another click replaced.
const state = { target: null, opening: 0, updater: null, folderPath: null, folderFind: null };
const view = FileView({
  onFolder: (dir) => { if (state.target) void openFileRef(state.target, fileRef(dir)); },
  onLink: (path) => { if (state.target) void openFileRef(state.target, fileRef(path)); },
});
bodyEl.appendChild(view.el);

// The panel in the slot. Unsaved edits keep it open until they are discarded.
const panel = {
  el,
  close: async () => { if (!(await view.discardOk())) return false; stop(); return true; },
  find: () => state.folderFind || view.find(),
};
const isOpen = () => sideOccupant() === panel;

function setTitle(kind) {
  const isFolder = kind === "folder";
  el.setAttribute("aria-label", isFolder ? "Folder" : "File");
  titleIconEl.innerHTML = icon(isFolder ? "folder" : "file");
  titleLabelEl.textContent = isFolder ? "Folder" : "File";
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Make the file links in a chat's messages and tool cards (tool-files.js),
 * or in its subagent tray, open here. `target`: { ws, run }. */
export function mountFileRefs(chat, target) {
  const activate = (e) => {
    const link = e.target.closest?.("a.file-ref");
    if (!link || !chat.contains(link)) return;
    e.preventDefault();
    void openFileRef(target, fileRefOfLink(link));
  };
  chat.addEventListener("click", activate);
  chat.addEventListener("keydown", (e) => { if (e.key === "Enter") activate(e); });
}

/** Open `ref` ({ path, line, col, end }) as the chat `target` ({ ws, run }) names it. */
export async function openFileRef(target, ref) {
  if (isOpen() ? !(await view.discardOk()) : !(await openSide(panel))) return;
  state.target = target;
  state.folderPath = null;
  const mine = ++state.opening;
  dropUpdater();
  view.close();
  showFolder(null);
  showMessage(h(`<div class="fp-empty">Opening</div>`));
  try {
    const doc = await read(target, ref.path);
    if (mine !== state.opening) return;
    showMessage(null);
    if (doc.kind === "folder") {
      setTitle("folder");
      state.folderPath = doc.path;
      showFolder(renderFolder(target, doc));
      return;
    }
    setTitle("file");
    await view.open(source(target, doc), doc.path, { line: ref.line, col: ref.col, end: ref.end });
  } catch (e) {
    if (mine !== state.opening) return;
    setTitle("file");
    const parts = [errorRow(e, "Unable to open this path")];
    // Only offer downloads inside the download size limit.
    if (e?.status === 413 && /too large to show here$/i.test(e.message)) {
      parts.push(downloadOffer(target, ref.path));
    }
    // When a linked file (such as a deleted or renamed .zip bundle) is missing,
    // offer to open its parent folder or download that folder as a .zip.
    const parent = /file not found/i.test(e?.message || "") ? parentOf(ref.path) : "";
    if (parent && parent !== "/" && parent !== ".") {
      parts.push(missingFileActions(target, parent));
    }
    // An older cloud machine: Update now, then the file again.
    if (e?.needsUpdate) {
      state.updater = UpdateNow({ onDone: () => { if (mine === state.opening) void openFileRef(target, ref); } });
      parts.push(state.updater.el);
    }
    showMessage(...parts);
  }
}

function renderFolder(target, doc) {
  const wrap = h(`<div class="fl-dir">
    <div class="fp-file-head fl-dir-head">
      <span class="fp-path fp-crumbs"></span>
      <span class="fp-status"></span>
      <button type="button" class="icon-btn fp-find fl-dir-find" hidden aria-label="Find in folder" title="Find in folder">${icon("search")}</button>
      <button type="button" class="icon-btn fp-download fl-dir-download" aria-label="Download folder as ZIP" title="Download folder as ZIP">${icon("download")}</button>
    </div>
    <nav class="fp-tree fl-dir-list" aria-label="Folder contents"></nav>
  </div>`);
  const pathEl = wrap.querySelector(".fp-path");
  const statusEl = wrap.querySelector(".fp-status");
  const findBtn = wrap.querySelector(".fl-dir-find");
  const dlBtn = wrap.querySelector(".fl-dir-download");
  const listEl = wrap.querySelector(".fl-dir-list");
  const dirFind = paneFind({ wrap, scroller: listEl, root: listEl, placeholder: "Find in folder", insertBefore: listEl });
  state.folderFind = doc.entries.length ? dirFind : null;
  findBtn.hidden = !state.folderFind;
  findBtn.addEventListener("click", () => { dirFind?.open(); });
  const go = (p) => { void openFileRef(target, fileRef(p)); };
  dlBtn.hidden = !doc.entries.length;
  dlBtn.addEventListener("click", async () => {
    const prev = statusEl.textContent;
    statusEl.textContent = "Zipping";
    dlBtn.disabled = true;
    try {
      const link = await download(target, doc.path);
      saveLink(link.url, link.name);
      statusEl.textContent = prev;
    } catch (e) {
      statusEl.textContent = e?.message || "Download failed";
    } finally {
      dlBtn.disabled = false;
    }
  });

  // Segments above `doc.parent` may sit outside the home's allowed roots, so
  // only segments at or below the highest allowed ancestor are clickable.
  let minDepth = doc.path.split("/").filter(Boolean).length + 1;
  if (doc.parent) {
    minDepth = Math.max(1, doc.parent.split("/").filter(Boolean).length);
  }
  pathEl.replaceChildren(...pathCrumbs(doc.path, go, false, minDepth));
  pathEl.title = doc.path;
  queueMicrotask(() => { pathEl.scrollLeft = pathEl.scrollWidth; });

  const count = doc.entries.length;
  statusEl.textContent = doc.truncated ? `${count}+ items` : `${count} ${count === 1 ? "item" : "items"}`;

  const rows = [];
  if (doc.parent) {
    const parentName = nameOf(doc.parent) || "/";
    const up = h(`<button type="button" class="fp-row fl-up-row" data-kind="folder">${icon("back")}<span class="fp-name">..</span><span class="fl-meta"></span></button>`);
    up.querySelector(".fl-meta").textContent = parentName;
    up.title = `Up to ${doc.parent}`;
    up.addEventListener("click", () => go(doc.parent));
    rows.push(up);
  }
  if (!doc.entries.length) {
    const empty = h(`<div class="fp-empty">This folder is empty</div>`);
    rows.push(empty);
  }
  for (const entry of doc.entries) {
    const isDir = entry.kind === "folder";
    const row = h(`<button type="button" class="fp-row"><span class="fp-name"></span><span class="fl-meta"></span></button>`);
    row.dataset.kind = entry.kind;
    row.prepend(h(icon(isDir ? "folder" : "file")));
    row.querySelector(".fp-name").textContent = entry.name;
    row.querySelector(".fl-meta").textContent = isDir ? "" : formatBytes(entry.size);
    row.title = entry.path;
    row.addEventListener("click", () => go(entry.path));
    rows.push(row);
  }
  if (doc.truncated) {
    const more = h(`<div class="fp-note">Showing the first ${count} items in this folder</div>`);
    rows.push(more);
  }
  listEl.replaceChildren(...rows);
  return wrap;
}

/** The route changed, or the other of two panes took focus: the file stays
 * while its chat is on screen and closes with it. Unsaved edits keep it open. */
export function followFileLink(route) {
  if (!isOpen()) return;
  placeSide(); // The desktop shell is rebuilt when the window crosses its breakpoint.
  if (view.dirty()) return;
  const t = state.target;
  const chat = route?.name === "agent" || route?.name === "all-agent";
  if (!t || !chat || route.ws !== t.ws || route.run !== t.run) closePanel();
}

function closePanel() {
  stop();
  closeSide(panel);
}

function stop() {
  state.opening++;
  state.target = null;
  state.folderPath = null;
  dropUpdater();
  view.close();
  showFolder(null);
  showMessage(null);
}

function dropUpdater() {
  state.updater?.destroy();
  state.updater = null;
}

function downloadOffer(target, path, label = "Download") {
  const box = h(`<div class="fp-empty"><button type="button" class="btn">${icon("download")}<span></span></button><div class="fp-error fl-download-error" hidden></div></div>`);
  box.querySelector("span").textContent = label;
  const errorEl = box.querySelector(".fl-download-error");
  box.querySelector("button").addEventListener("click", async () => {
    errorEl.hidden = true;
    try { const link = await download(target, path); saveLink(link.url, link.name); }
    catch (e) { errorEl.textContent = e?.message || "The download failed"; errorEl.hidden = false; }
  });
  return box;
}

function missingFileActions(target, folderPath) {
  const box = h(`<div class="fp-empty" style="display:flex;gap:8px;justify-content:center;flex-wrap:wrap;padding-top:4px">
    <button type="button" class="btn fl-open-parent">${icon("folder")}<span>Open folder</span></button>
    <button type="button" class="btn fl-zip-parent">${icon("download")}<span>Download folder .zip</span></button>
    <div class="fp-error fl-download-error" style="flex-basis:100%" hidden></div>
  </div>`);
  const errorEl = box.querySelector(".fl-download-error");
  box.querySelector(".fl-open-parent").addEventListener("click", () => {
    void openFileRef(target, fileRef(folderPath));
  });
  box.querySelector(".fl-zip-parent").addEventListener("click", async (ev) => {
    const btn = ev.currentTarget;
    btn.disabled = true;
    errorEl.hidden = true;
    try {
      const link = await download(target, folderPath);
      saveLink(link.url, link.name);
    } catch (e) {
      errorEl.textContent = e?.message || "Could not zip folder";
      errorEl.hidden = false;
    } finally {
      btn.disabled = false;
    }
  });
  return box;
}

function showFolder(node) {
  if (!node && state.folderFind) { state.folderFind.destroy(); state.folderFind = null; }
  folderEl.replaceChildren(...(node ? [node] : []));
  folderEl.hidden = !node;
}

function showMessage(...nodes) {
  const shown = nodes.filter(Boolean);
  messageEl.replaceChildren(...shown);
  messageEl.hidden = !shown.length;
}

const download = (target, path) => api("/api/app/file-download", {
  method: "POST", body: { from: "file-ref", query: String(new URLSearchParams({ workspaceId: target.ws, runId: target.run, path, download: "1" })) },
});

const read = (target, path, knownRevision) =>
  api(`/api/app/file-ref?${new URLSearchParams({ workspaceId: target.ws, runId: target.run, path, ...(knownRevision ? { knownRevision } : {}) })}`);

/** The viewer's source for one opened file. Its first read is the one that
 * resolved the path; the viewer's refreshes and saves use the resolved path. */
function source(target, first) {
  let pending = first;
  return {
    key: JSON.stringify(["file-ref", target.ws, target.run]),
    async read(path, knownRevision) {
      if (pending && path === pending.path && !knownRevision) { const doc = pending; pending = null; return doc; }
      return read(target, path, knownRevision);
    },
    save: (path, baseRevision, text) => api("/api/app/file-ref", {
      method: "POST", body: { workspaceId: target.ws, runId: target.run, path, baseRevision, text },
    }),
    download: (path) => download(target, path),
  };
}
