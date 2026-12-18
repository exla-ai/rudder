// "When usage runs out": the models a chat carries on with when its usage
// runs out, beside its model and effort chips (model-picker.js
// mountChatModelControl). The cloud machine keeps the list and switches the
// chat itself, with the app open or not (cloud/worker/usage-fallback.mjs);
// the agent row carries `fallback: { models, last }`.
//
// The model sheet's pieces (tabs, model list, efforts, search, accounts) come
// in as `picker`, so this module and model-picker.js do not import each other.
import { h, icon, setText } from "/app/render.js";
import { app, api, ls, showError, toast, track } from "/app/core.js";
import { harnessLogo } from "/app/harness-logos.js";

const MAX = 3;
// Two arrows passing a turn on: what the chip and the sheet's head show.
const RELAY = `<svg class="uf-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 8h13"/><path d="M14 5l3 3-3 3"/><path d="M20 16H7"/><path d="M10 13l-3 3 3 3"/></svg>`;
// The notice of a switch shows for a day, until it is dismissed.
const NOTICE_MS = 24 * 60 * 60 * 1000;
const seenKey = (workspace, run) => `rudder.fallback.seen.${workspace}.${run}`;

const keyOf = (m) => {
  const acct = m?.account && m.account !== "main" ? `@${m.account}` : "";
  return `${m.backend}/${m.model}${acct}`;
};

/** The notice's sentence for the last switch. */
export function lastSwitchText(last) {
  if (!last?.from) return "";
  if (last.restored && last.to) return `Usage reset on your prioritized model. Switched back to ${last.to}.`;
  if (!last.to) return `Usage ran out on ${last.from}. No model was left to continue with${last.error ? ` (${last.error})` : ""}.`;
  if (last.error) return `Usage ran out on ${last.from}. Could not continue with ${last.to}: ${last.error}`;
  // The dashboard holds monitors' and other agents' messages meanwhile (fallback_hold).
  return `Usage ran out on ${last.from}. Continued with ${last.to}. Only your own messages reach it until ${last.from} is back.`;
}

/**
 * The chip after the effort chip, and the notice above the row. `agent()`
 * returns the chat's row; refresh() repaints from it.
 */
export function mountUsageFallback(container, { workspace, run, agent, picker }) {
  const chip = h(`<button type="button" class="model-chip uf-chip" aria-haspopup="dialog">${RELAY}<span class="uf-then" hidden><span class="uf-logo"></span><span class="uf-name"></span><span class="uf-more"></span></span></button>`);
  const notice = h(`<div class="uf-notice" role="status" hidden>${RELAY}<span class="uf-text"></span><button type="button" class="icon-btn uf-dismiss" aria-label="Dismiss">${icon("x")}</button></div>`);
  const refresh = () => {
    const a = agent();
    chip.hidden = !a;
    if (!a) { notice.hidden = true; return; }
    const models = a.fallback?.models ?? [];
    const then = chip.querySelector(".uf-then");
    then.hidden = !models.length;
    chip.classList.toggle("on", models.length > 0);
    if (models.length) {
      const first = models[0];
      const slot = chip.querySelector(".uf-logo");
      if (slot.dataset.backend !== first.backend) {
        slot.innerHTML = harnessLogo(first.backend);
        slot.dataset.backend = first.backend;
      }
      const firstLabel = (m) => {
        const base = m.name || m.model;
        const multi = (picker.accountsOf?.(m.backend)?.length ?? 0) > 1;
        return multi ? `${base} (${picker.accountName(m.backend, m.account || "main")})` : base;
      };
      setText(chip.querySelector(".uf-name"), first.name || first.model);
      setText(chip.querySelector(".uf-more"), models.length > 1 ? `+${models.length - 1}` : "");
      const names = models.map(firstLabel).join(", then ");
      chip.setAttribute("aria-label", `When usage runs out, this chat continues with ${names}. Change`);
      chip.title = `When usage runs out: ${names}`;
    } else {
      chip.setAttribute("aria-label", "When usage runs out, this chat stops. Choose models to continue with");
      chip.title = "When usage runs out";
    }
    const last = a.fallback?.last;
    const seen = Number(ls.get(seenKey(workspace, run), 0)) || 0;
    notice.hidden = !last?.at || last.at <= seen || Date.now() - last.at > NOTICE_MS;
    if (!notice.hidden) {
      setText(notice.querySelector(".uf-text"), lastSwitchText(last));
      notice.classList.toggle("uf-failed", Boolean(last.error || !last.to));
    }
  };
  chip.addEventListener("click", () => openFallbackSheet({ workspace, run, agent, picker, onSaved: refresh }));
  notice.querySelector(".uf-dismiss").addEventListener("click", () => {
    ls.set(seenKey(workspace, run), agent()?.fallback?.last?.at ?? Date.now());
    notice.hidden = true;
  });
  container.append(chip);
  container.before(notice);
  refresh();
  return { el: chip, refresh };
}

/** The sheet: the list in order, then a model sheet to add one. */
function openFallbackSheet({ workspace, run, agent, picker, onSaved }) {
  const start = agent();
  const saved = (start?.fallback?.models ?? []).map(({ backend, model, effort, account, name }) => ({ backend, model, effort, account, name }));
  let list = saved.map((m) => ({ ...m }));
  const dlg = h(`<dialog class="sheet add-sheet model-sheet uf-sheet" aria-label="When usage runs out"><div class="dialog">
    <div class="sheet-grab"></div>
    <div class="add-head"><h3>When usage runs out</h3><button type="button" class="icon-btn" data-act="close" aria-label="Close">${icon("x")}</button></div>
    <section class="uf-view uf-list-view">
      <p class="uf-lead">If this chat runs out of usage, it switches to the next model here and carries on where it stopped. On a backup model it takes only your own messages, not ones from monitors or other agents.</p>
      <ol class="uf-list" aria-label="Models to continue with, in order"></ol>
      <div class="uf-empty">Off. The chat stops when its usage runs out.</div>
      <button type="button" class="btn block uf-add">${icon("plus")}<span>Add a model</span></button>
      <button type="button" class="btn accent block uf-save" disabled>Save</button>
      <div class="create-note uf-note"></div>
    </section>
    <section class="uf-view uf-add-view" hidden>
      <div class="repo-note err mp-error" hidden></div>
      <div class="seg modes mp-tabs" role="tablist" aria-label="Harness"></div>
      <div class="mp-account"></div>
      <label class="search-wrap mp-search" hidden>${icon("search")}<input class="input repo-search" type="search" autocapitalize="off" autocorrect="off" spellcheck="false" autocomplete="off"></label>
      <div class="mp-models" role="radiogroup" aria-label="Model"><div class="repo-note">Loading models…</div></div>
      <div class="mp-effort-wrap">
        <div class="field-label" id="uf-effort-l">Effort</div>
        <div class="mp-efforts" role="radiogroup" aria-labelledby="uf-effort-l"></div>
      </div>
      <div class="uf-actions"><button type="button" class="btn uf-back">Back</button><button type="button" class="btn accent uf-use" disabled>Add</button></div>
      <div class="create-note uf-add-note"></div>
    </section>
  </div></dialog>`);
  const listView = dlg.querySelector(".uf-list-view");
  const addView = dlg.querySelector(".uf-add-view");
  const listEl = dlg.querySelector(".uf-list");
  const emptyEl = dlg.querySelector(".uf-empty");
  const addBtn = dlg.querySelector(".uf-add");
  const saveBtn = dlg.querySelector(".uf-save");
  const note = dlg.querySelector(".uf-note");

  const effortName = (m) => picker.effortWord(m.effort);
  const harnessName = (backend) => picker.harnessLabel(backend) || backend;
  const changed = () => JSON.stringify(list.map(keyAndSetting)) !== JSON.stringify(saved.map(keyAndSetting));
  function keyAndSetting(m) { return [m.backend, m.model, m.effort, m.account]; }

  function paintList() {
    listEl.replaceChildren(...list.map((m, i) => {
      const row = h(`<li class="uf-row"><span class="uf-n"></span><span class="uf-rlogo"></span><span class="uf-rt"><span class="uf-rname"></span><span class="uf-rsub"></span></span><span class="uf-ops"><button type="button" class="icon-btn uf-up" aria-label="Move up">${icon("up")}</button><button type="button" class="icon-btn uf-down" aria-label="Move down">${icon("down")}</button><button type="button" class="icon-btn uf-remove" aria-label="Remove">${icon("x")}</button></span></li>`);
      setText(row.querySelector(".uf-n"), String(i + 1));
      row.querySelector(".uf-rlogo").innerHTML = harnessLogo(m.backend);
      setText(row.querySelector(".uf-rname"), m.name || m.model);
      const acctId = m.account || "main";
      const showAcct = (picker.accountsOf?.(m.backend)?.length ?? 0) > 1 || acctId !== "main";
      const acctLabel = showAcct ? picker.accountName(m.backend, acctId) : "";
      const refusal = picker.accountRefusal(m.backend, acctId, m.model);
      setText(row.querySelector(".uf-rsub"), [harnessName(m.backend), acctLabel, effortName(m), refusal].filter(Boolean).join(" · "));
      row.classList.toggle("uf-refused", Boolean(refusal));
      const up = row.querySelector(".uf-up");
      const down = row.querySelector(".uf-down");
      up.hidden = list.length < 2;
      down.hidden = list.length < 2;
      up.disabled = i === 0;
      down.disabled = i === list.length - 1;
      up.addEventListener("click", () => { [list[i - 1], list[i]] = [list[i], list[i - 1]]; paintList(); listEl.children[i - 1]?.querySelector(".uf-up:not(:disabled), .uf-down")?.focus(); });
      down.addEventListener("click", () => { [list[i + 1], list[i]] = [list[i], list[i + 1]]; paintList(); listEl.children[i + 1]?.querySelector(".uf-down:not(:disabled), .uf-up")?.focus(); });
      row.querySelector(".uf-remove").addEventListener("click", () => { list.splice(i, 1); paintList(); });
      return row;
    }));
    emptyEl.hidden = list.length > 0;
    listEl.hidden = !list.length;
    addBtn.hidden = list.length >= MAX;
    const dirty = changed();
    saveBtn.disabled = !dirty;
    setText(saveBtn, !list.length && saved.length ? "Turn off" : "Save");
    const a = agent() || start;
    const current = list.find((m) => keyOf(m) === keyOf(a));
    setText(note, current
      ? `This chat runs on ${current.name || current.model} now, so it is skipped until the chat moves to another model or account.`
      : list.length ? `Tried in priority order (up to ${MAX}). When a 5-hour usage window resets on your prioritized model, Rudder switches back automatically.` : "");
  }

  saveBtn.addEventListener("click", async () => {
    saveBtn.disabled = true;
    try {
      const res = await api("/api/app/agent-fallback", {
        method: "POST",
        body: { workspace, run, models: list.map(({ backend, model, effort, account }) => ({ backend, model, effort, account })) },
      });
      track("chat_usage_fallback_set", { count: list.length });
      const a = agent();
      if (a) a.fallback = res?.fallback ?? null;
      toast(list.length ? `When usage runs out, this chat continues with ${list[0].name || list[0].model}` : "This chat stops when its usage runs out");
      dlg.close();
      onSaved();
      app.refreshState();
    } catch (err) {
      showError(err);
      paintList();
    }
  });

  // Adding: the model sheet's own tabs, list, efforts and search.
  const errEl = addView.querySelector(".mp-error");
  const tabsEl = addView.querySelector(".mp-tabs");
  const accountEl = addView.querySelector(".mp-account");
  const modelsEl = addView.querySelector(".mp-models");
  const effortWrap = addView.querySelector(".mp-effort-wrap");
  const effortsEl = addView.querySelector(".mp-efforts");
  const useBtn = addView.querySelector(".uf-use");
  const addNote = addView.querySelector(".uf-add-note");
  let data = picker.data();
  let tab = null;
  let pick = null;
  let effort = null;
  let revealed = false;
  const picked = {};
  const defaultAddAccount = (backend) => {
    if (picked[backend]) return picked[backend];
    const a = agent() || start;
    const all = (picker.accountsOf?.(backend) ?? []).filter((x) => x.ok || x.signedIn);
    if (backend === a?.backend && all.length > 1) {
      const curAcct = a.account || "main";
      const unused = all.find((x) => x.id !== curAcct && !list.some((m) => m.backend === backend && (m.account || "main") === x.id));
      if (unused) return unused.id;
      const other = all.find((x) => x.id !== curAcct);
      if (other) return other.id;
    }
    return picker.availableDefault(backend);
  };
  const search = picker.modelSearch(addView, modelsEl, () => paintAdd());
  const sections = () => picker.harnesses(data).map((harness) => ({ harness, models: harness.models }));
  const rowOf = (p) => p && sections().find((x) => x.harness.id === p.backend)?.models.find((o) => picker.matchesModel(o, p.model)) || null;

  function paintAdd() {
    if (!data) return;
    const all = sections();
    if (!all.length) {
      tabsEl.replaceChildren();
      modelsEl.replaceChildren(h(`<div class="repo-note">No models found on the cloud machine.</div>`));
      useBtn.disabled = true;
      return;
    }
    const section = all.find((x) => x.harness.id === tab) || all[0];
    tab = section.harness.id;
    picker.paintTabs(tabsEl, all.map((x) => x.harness), { tab, onTab: (id) => { tab = id; revealed = false; search.tab(); paintAdd(); } });
    const account = defaultAddAccount(tab);
    if (picker.paintAccounts) {
      picker.paintAccounts(accountEl, section.harness, {
        selected: account,
        model: pick?.backend === tab ? pick.model : null,
        allowAtLimit: true,
        onPick: (id) => { picked[tab] = id; paintAdd(); },
      });
    } else {
      setText(accountEl, `Runs on ${picker.accountName(tab, account)}`);
    }
    search.paint(section.harness, section.models.length);
    const row = rowOf(pick);
    picker.paintModels(modelsEl, section, {
      selected: pick && { backend: pick.backend, model: row?.value },
      current: { backend: (agent() || start).backend, model: rowOf(agent() || start)?.value },
      onPick: (backend, model) => {
        const destination = rowOf({ backend, model });
        pick = { backend, model: destination?.variants?.medium?.value ?? model };
        paintAdd();
      },
      reveal: !revealed,
      query: search.query(),
    });
    revealed = true;
    const eff = row ? picker.effortFor(row, effort, pick.model) : null;
    picker.paintEfforts(effortWrap, effortsEl, { row, effort: eff, onPick: (v) => { effort = v; paintAdd(); } });
    if (!row) {
      effortWrap.hidden = true;
      useBtn.disabled = true;
      setText(useBtn, "Add");
      setText(addNote, "Pick the model and account to continue with.");
      return;
    }
    const chosenAccount = defaultAddAccount(pick.backend);
    const request = picker.modelRequest(row, eff);
    const multiAcct = (picker.accountsOf?.(pick.backend)?.length ?? 0) > 1;
    const acctSuffix = multiAcct ? ` · ${picker.accountName(pick.backend, chosenAccount)}` : "";
    const name = [row.label, picker.effortWord(eff)].filter(Boolean).join(" · ") + acctSuffix;
    const taken = list.some((m) => keyOf(m) === keyOf({ backend: pick.backend, model: request.model, account: chosenAccount }));
    const refusal = picker.accountRefusal(pick.backend, chosenAccount, request.model);
    useBtn.disabled = taken;
    setText(useBtn, taken ? "Already in the list" : `Add ${name}`);
    setText(addNote, refusal ? `${refusal}. It is skipped while that lasts, then prioritized once reset.` : "");
  }

  useBtn.addEventListener("click", () => {
    const row = rowOf(pick);
    if (!row) return;
    const eff = picker.effortFor(row, effort, pick.model);
    const request = picker.modelRequest(row, eff);
    const effortId = request.effort ?? "auto";
    list.push({
      backend: pick.backend,
      model: request.model,
      effort: effortId,
      account: defaultAddAccount(pick.backend),
      name: request.name,
    });
    showList();
  });
  addView.querySelector(".uf-back").addEventListener("click", () => showList());

  function showList() {
    addView.hidden = true;
    listView.hidden = false;
    paintList();
    addBtn.focus();
  }
  addBtn.addEventListener("click", () => {
    listView.hidden = true;
    addView.hidden = false;
    pick = null;
    effort = null;
    revealed = false;
    tab = tab ?? (agent() || start).backend;
    search.tab();
    paintAdd();
    if (!data || !picker.fresh()) {
      picker.load().then((res) => { data = res; errEl.hidden = true; paintAdd(); })
        .catch((err) => picker.showListError(errEl, modelsEl, err, !!data));
    }
  });

  dlg.addEventListener("click", (e) => {
    if (e.target === dlg || e.target.closest('[data-act="close"]')) dlg.close();
  });
  dlg.addEventListener("close", () => dlg.remove());
  document.body.appendChild(dlg);
  dlg.showModal();
  paintList();
}
