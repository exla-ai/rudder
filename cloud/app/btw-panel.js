// Side question (/btw): ask a quick question grounded in this chat and its
// workspace without interrupting or adding turns to the main agent. Opens in
// the right-hand slot (side-panel.js), keeps each chat's side thread in
// memory, renders Markdown + clickable file links, and lets any answer be
// promoted into the main chat composer in one click.
import { api, coarse, fitTextarea, toast, track } from "/app/core.js";
import { h, icon, loadMarkdown, renderMarkdown, setText } from "/app/render.js";
import { closeSide, dragColumn, openSide, placeSide, sideOccupant } from "/app/side-panel.js";
import { mountFileRefs } from "/app/file-link.js";
import { paneFind } from "/app/chat-find.js";

const STARTERS = [
  "Summarize what this agent has changed so far",
  "Where in the codebase is this logic handled?",
  "What edge cases or tests are still worth checking?",
];

// `${ws}|${run}` -> [{ id, question, answer, error, model, durationMs, loading, controller }]
const threads = new Map();
let seq = 0;

const state = {
  target: null, // { ws, run, findAgent, onPromote }
};

const el = h(`<section class="btw" aria-label="Side question">
  <div class="side-grip" aria-hidden="true"></div>
  <header class="btw-head">
    <div class="btw-title"><span class="btw-badge">/btw</span><span>Side question</span><span class="btw-agent"></span></div>
    <button type="button" class="icon-btn btw-find" aria-label="Find in side questions" title="Find">${icon("search")}</button>
    <button type="button" class="icon-btn btw-clear" aria-label="Clear side thread" title="Clear" hidden>${icon("trash")}</button>
    <button type="button" class="icon-btn btw-close" aria-label="Close side question" title="Close">${icon("x")}</button>
  </header>
  <div class="btw-body">
    <div class="btw-scroll" role="log" aria-label="Side questions"></div>
  </div>
  <form class="btw-form" autocomplete="off">
    <textarea rows="1" placeholder="Ask a quick side question…" aria-label="Side question"></textarea>
    <button type="submit" class="btw-send" aria-label="Ask" disabled>${icon("send")}</button>
  </form>
</section>`);

const bodyEl = el.querySelector(".btw-body");
const scrollEl = el.querySelector(".btw-scroll");
const agentEl = el.querySelector(".btw-agent");
const clearBtn = el.querySelector(".btw-clear");
const findBtn = el.querySelector(".btw-find");
const form = el.querySelector(".btw-form");
const ta = form.querySelector("textarea");
const sendBtn = form.querySelector(".btw-send");

const find = paneFind({ wrap: bodyEl, scroller: scrollEl, root: scrollEl, placeholder: "Find in /btw", insertBefore: scrollEl });
findBtn.hidden = !find;
findBtn.addEventListener("click", () => find?.open());

el.querySelector(".side-grip").addEventListener("pointerdown", dragColumn);
el.querySelector(".btw-close").addEventListener("click", () => { closePanel(); });
clearBtn.addEventListener("click", () => {
  const k = threadKey();
  if (!k) return;
  for (const turn of threads.get(k) || []) turn.controller?.abort();
  threads.delete(k);
  paint();
  ta.focus();
});

// File links inside /btw answers open in the File Viewer when clicked.
mountFileRefs(scrollEl, {
  get ws() { return state.target?.ws ?? ""; },
  get run() { return state.target?.run ?? ""; },
});

const panel = {
  el,
  close: async () => { find?.close({ restore: false }); return true; },
  find: () => (currentList().length ? find : null),
};
const isOpen = () => sideOccupant() === panel;
const threadKey = () => (state.target ? `${state.target.ws}|${state.target.run}` : null);
const currentList = () => (threadKey() ? threads.get(threadKey()) || [] : []);

function syncInput() {
  fitTextarea(ta);
  sendBtn.disabled = !ta.value.trim();
}
ta.addEventListener("input", syncInput);
ta.addEventListener("keydown", (e) => {
  if (e.isComposing) return;
  if (e.key === "Escape" && !ta.value) {
    e.preventDefault();
    closePanel();
    return;
  }
  if (e.key === "Enter" && (e.metaKey || e.ctrlKey || (!coarse && !e.shiftKey))) {
    e.preventDefault();
    if (!sendBtn.disabled) form.requestSubmit();
  }
});
form.addEventListener("submit", (e) => {
  e.preventDefault();
  const q = ta.value.trim();
  if (!q || !state.target) return;
  ta.value = "";
  syncInput();
  void ask(q);
});

async function ask(question) {
  const target = state.target;
  if (!target) return;
  const k = `${target.ws}|${target.run}`;
  const list = threads.get(k) || [];
  const history = list
    .filter((t) => !t.loading && !t.error && t.answer)
    .slice(-6)
    .flatMap((t) => [{ role: "user", text: t.question }, { role: "assistant", text: t.answer }]);
  const controller = new AbortController();
  const item = { id: `btw-${++seq}`, question, answer: "", error: "", model: "", durationMs: 0, loading: true, controller };
  list.push(item);
  threads.set(k, list);
  paint();
  scrollEl.scrollTop = scrollEl.scrollHeight;
  track("feature_used", { feature: "btw" });
  try {
    await loadMarkdown();
    const res = await api("/api/app/btw", {
      method: "POST",
      body: { workspace: target.ws, run: target.run, question, history },
      signal: controller.signal,
    });
    item.answer = String(res?.answer || "").trim() || "(No response)";
    item.model = res?.model || res?.backend || "";
    item.durationMs = Number(res?.durationMs) || 0;
  } catch (err) {
    if (controller.signal.aborted) return;
    item.error = err?.message || "Could not answer side question";
  } finally {
    item.loading = false;
    item.controller = null;
    if (threadKey() === k) {
      paint();
      scrollEl.scrollTop = scrollEl.scrollHeight;
    }
  }
}

function paint() {
  const target = state.target;
  const agent = target?.findAgent?.(target.ws, target.run);
  setText(agentEl, agent?.title ? `· ${agent.title}` : "");
  const list = currentList();
  clearBtn.hidden = !list.length;
  findBtn.hidden = !find || !list.length;
  if (!list.length) {
    const intro = h(`<div class="btw-intro">
      <p class="btw-intro-lead">Ask anything about this chat or repository without interrupting or adding to the main agent's conversation.</p>
      <div class="btw-starters"></div>
    </div>`);
    const starters = intro.querySelector(".btw-starters");
    for (const prompt of STARTERS) {
      const b = h(`<button type="button" class="btw-starter"></button>`);
      setText(b, prompt);
      b.addEventListener("click", () => { void ask(prompt); });
      starters.appendChild(b);
    }
    scrollEl.replaceChildren(intro);
    return;
  }
  const nodes = list.map((item) => {
    const turn = h(`<div class="btw-turn"><div class="btw-q"></div><div class="btw-a"></div></div>`);
    setText(turn.querySelector(".btw-q"), item.question);
    const ans = turn.querySelector(".btw-a");
    if (item.loading) {
      ans.innerHTML = `<div class="btw-thinking"><span class="spin" aria-hidden="true"></span><span>Thinking…</span></div>`;
    } else if (item.error) {
      ans.classList.add("err");
      setText(ans, item.error);
      const meta = h(`<div class="btw-meta"><span>Failed</span><button type="button" class="btw-promote">Retry</button></div>`);
      meta.querySelector("button").addEventListener("click", () => {
        const cur = threads.get(threadKey()) || [];
        threads.set(threadKey(), cur.filter((x) => x !== item));
        void ask(item.question);
      });
      ans.appendChild(meta);
    } else {
      const md = h(`<div class="md"></div>`);
      renderMarkdown(md, item.answer, { fileRefs: true });
      ans.appendChild(md);
      const secs = item.durationMs >= 1000 ? `${(item.durationMs / 1000).toFixed(1)}s` : "";
      const info = [item.model, secs].filter(Boolean).join(" · ");
      const meta = h(`<div class="btw-meta"><span></span><button type="button" class="btw-promote" title="Copy into the main chat box">Send to chat</button></div>`);
      setText(meta.firstElementChild, info);
      meta.querySelector(".btw-promote").addEventListener("click", () => {
        if (state.target?.onPromote) {
          state.target.onPromote(`Context from /btw ("${item.question}"):\n${item.answer}`);
          toast("Copied into the chat box");
        }
      });
      ans.appendChild(meta);
    }
    return turn;
  });
  scrollEl.replaceChildren(...nodes);
}

function closePanel() {
  find?.close({ restore: false });
  closeSide(panel);
}

/** Open the /btw side panel for `target` ({ ws, run, findAgent, onPromote }), optionally asking `question` right away. */
export async function openBtw(target, question = "") {
  state.target = target;
  if (!isOpen() && !(await openSide(panel))) return;
  await loadMarkdown();
  paint();
  const q = String(question || "").trim();
  if (q) {
    await ask(q);
  } else {
    requestAnimationFrame(() => ta.focus());
  }
}

/** Topbar button for quick access to /btw on an agent screen. */
export function btwButton(target) {
  const b = h(`<button type="button" class="icon-btn btw-toggle" aria-label="Side question (/btw)" title="Side question (/btw)">${icon("inbox")}</button>`);
  b.addEventListener("click", () => {
    if (isOpen() && state.target?.ws === target.ws && state.target?.run === target.run) closePanel();
    else void openBtw(target);
  });
  return b;
}

/** Keep an open /btw panel pointed at the active chat as routes change. */
export function followBtw(route, findAgent) {
  if (!isOpen()) return;
  placeSide();
  if (route?.name !== "agent" || !route.ws || !route.run) {
    closePanel();
    return;
  }
  if (state.target?.ws !== route.ws || state.target?.run !== route.run) {
    state.target = { ws: route.ws, run: route.run, findAgent, onPromote: null };
    paint();
  }
}
