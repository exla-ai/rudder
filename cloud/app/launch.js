// A launch has a request ID, never a provisional agent ID. Stay out of the
// router, agent lists and transcript poller until the dashboard confirms it.
import { api, app, fitTextarea, toast } from "/app/core.js";
import { h, icon } from "/app/render.js";
import { closeSide, openSide, sideOccupant } from "/app/side-panel.js";

export async function launchReceipt(ws, response, onQueued) {
  if (response.status === "delivered") return response;
  if (response.status !== "queued" || !response.requestId) throw new Error("Couldn’t confirm the request. Check the project before retrying.");
  onQueued?.();
  // Use the ID returned by the home. A running older home assigns its own
  // branch ID. A missed response is never grounds for repeating the POST.
  const { requestId } = response;
  const query = new URLSearchParams({ workspace: ws, requestId });
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    const receipt = await api(`/api/app/launch-receipt?${query}`);
    if (receipt.requestId !== requestId) throw new Error("The receipt belongs to another request.");
    if (receipt.status === "delivered") return receipt;
    if (receipt.status === "failed") throw Object.assign(new Error(receipt.error), { refused: true });
    if (receipt.status !== "queued") throw new Error("Unknown request status.");
    await new Promise((next) => setTimeout(next, 900));
  }
  throw new Error("Still waiting for confirmation. Check the project before retrying.");
}

export async function launchedRun(ws, response, onQueued) {
  const { run } = await launchReceipt(ws, response, onQueued);
  if (!run) throw new Error("No conversation ID returned. Check the project before retrying.");
  return run;
}

let visible = null;
export function dismissLaunch() { visible?.close(); }

// Keep the original composer or branch sheet intact behind the starting
// view. Its draft survives refusal. The follow-up stays local and unsent.
export function beginLaunch({ ws, text, label, thread, draft, status, files = [] }) {
  dismissLaunch();
  const el = h(`<section class="launch-pane" aria-label="Starting conversation">
    <header class="sl-thread-head">
      <button type="button" class="icon-btn" aria-label="Back" title="Continue in background">${icon("back")}</button>
      <div class="sl-th-titles">
        <input type="text" maxlength="200" aria-label="Conversation name" enterkeyhint="done" autocomplete="off">
        <div class="sl-th-sub"></div>
      </div>
    </header>
    <div class="launch-body">
      <div class="launch-message"></div>
      <div class="launch-status" role="status"><span class="dot sl-dot working live"></span><span></span></div>
    </div>
    <div class="composer">
      <div class="launch-draft"><textarea rows="1" aria-label="Draft a follow-up" placeholder="Draft a follow-up…" enterkeyhint="enter"></textarea></div>
    </div>
  </section>`);
  const project = app.findProject(ws);
  el.querySelector(".sl-th-sub").textContent = project?.name || project?.repo || "";
  const message = el.querySelector(".launch-message");
  message.textContent = [text, ...files.map((f) => f.name)].filter(Boolean).join("\n");
  message.hidden = !message.textContent;
  const progress = (value) => { el.querySelector(".launch-status span:last-child").textContent = value; };
  progress(status);
  const name = el.querySelector("input");
  const reply = el.querySelector("textarea");
  if (draft.text !== text) Object.assign(draft, { text, name: "", reply: "" });
  name.placeholder = label;
  name.value = draft.name || "";
  reply.value = draft.reply || "";
  name.oninput = () => { draft.name = name.value; };
  reply.oninput = () => { draft.reply = reply.value; fitTextarea(reply); };
  name.onkeydown = (e) => {
    if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); reply.focus(); }
  };

  let composing = false;
  let finishEditing;
  reply.oncompositionstart = () => { composing = true; };
  reply.oncompositionend = () => { composing = false; finishEditing?.(); };
  name.onblur = () => finishEditing?.();

  const home = app.store.state?.home?.id;
  const sameHome = () => !app.store.signedOut && home === app.store.state?.home?.id;
  const panel = { el, widthKey: "rudder.threadWidth", close };
  const back = el.querySelector("button");
  // Changing tabs, switching panes, or starting to type elsewhere hands
  // navigation back to the user, even if the URL ends up the same.
  let foreground = true;
  const track = (event) => { foreground = el.contains(event.target) && !back.contains(event.target); };
  const active = () => foreground && visible === panel && el.isConnected && !document.querySelector("dialog[open]");
  document.addEventListener("pointerdown", track, true);
  document.addEventListener("focusin", track, true);
  function close() {
    if (visible === panel) visible = null;
    document.removeEventListener("pointerdown", track, true);
    document.removeEventListener("focusin", track, true);
    finishEditing?.();
    closeSide(panel);
    el.remove();
    return true;
  }
  visible = panel;
  back.onclick = close;
  el.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !e.isComposing) { e.stopPropagation(); close(); }
  });
  // Never close an existing editor or navigate away from the source thread
  // for a speculative launch. An empty side slot opens synchronously.
  const side = sideOccupant()?.el;
  if (thread && !side) void openSide(panel);
  else {
    const host = side?.matches(".sl-thread-panel, .side-sheet") ? side : app.currentScreen();
    el.classList.add("launch-overlay");
    host.append(el);
  }
  reply.focus({ preventScroll: true });
  if (reply.value) fitTextarea(reply);

  return {
    progress, sameHome,
    fail(message, review) {
      const here = active();
      close();
      if (!sameHome()) return;
      if (here && review) review();
      else toast(message, { error: true, action: review && { label: "Review", run: review } });
    },
    async done(run, unsent = "") {
      if (!sameHome()) return close();
      progress("Opening conversation…");
      // The first refresh may still be behind the receipt on a busy home.
      // Only open a real row, so a transient transcript miss can't say Closed.
      const ready = await app.waitForAgent(ws, run);
      if (active() && (document.activeElement === name || composing)) {
        progress("Ready. Finish editing to open.");
        await new Promise((resolve) => { finishEditing = resolve; });
      }
      if (!sameHome()) return close();
      const here = active();
      const focus = here && document.activeElement === reply;
      const selection = [reply.selectionStart, reply.selectionEnd];
      close();
      await app.finishLaunch({ ws, run, thread, title: name.value, reply: [unsent, reply.value].filter(Boolean).join("\n\n"),
        open: here && ready, focus: focus && !unsent, selection });
    },
  };
}
