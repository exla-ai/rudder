// Which harness, model and effort new agents in a project start on. Choosing
// sends the dashboard `/model <harness> <model> <effort>`, exactly what
// typing it in the dashboard's task bar does (effort "auto" lets the agent
// decide; native/src/main.rs handle_command).
import { h, icon, setText } from "/app/render.js";
import { app, api, coarse, ls, showError, toast, track, accountCanRun, accountUsageLabel } from "/app/core.js";
import { harnessLogo } from "/app/harness-logos.js";
import { UpdateNow } from "/app/home-update.js";
import { arrowIndex, groupAntigravityEfforts, matchesModel, variantEffort, modelRequest, searchModels } from "./model-effort.js";
import { mountUsageFallback } from "/app/usage-fallback.js";

const PLAN_LABEL = { max: "Max", pro: "Pro", plus: "Plus", team: "Team", business: "Business", enterprise: "Enterprise", edu: "Edu", free: "Free", API: "API key" };
// Effort names. Which ones a model takes comes with the list: each row's
// `efforts` (src/models.ts modelEfforts), plus Auto when it takes any.
const EFFORTS = [
  { id: "auto", label: "Auto", detail: "the agent decides" },
  { id: "low", label: "Low", detail: "fastest" },
  { id: "medium", label: "Medium", detail: "balanced" },
  { id: "high", label: "High", detail: "deeper reasoning" },
  { id: "xhigh", label: "Extra high", detail: "extended reasoning" },
  { id: "max", label: "Max", detail: "maximum reasoning" },
  { id: "ultra", label: "Ultra", detail: "maximum reasoning, delegates to subagents" },
  { id: "persistent", label: "Persistent", detail: "keeps working on long tasks, uses many more tokens" },
];
/** Antigravity offers only the concrete variants returned by its CLI. */
const effortsOf = (row) => (row?.efforts?.length ? EFFORTS.filter((e) => (e.id === "auto" && !row.variants) || row.efforts.includes(e.id)) : []);
/** `effort` when `row` takes it, else Auto. */
function effortFor(row, effort, model) {
  if (effortsOf(row).some((e) => e.id === effort)) return effort;
  if (!row?.variants) return "auto";
  return variantEffort(row, model) ?? (row.variants.medium ? "medium" : row.efforts[0]);
}
const effortLabel = (e) => EFFORTS.find((x) => x.id === e)?.label || "";
/** How an effort reads after a model's name ("high"); Auto and none read as nothing. */
/** The effort as the chat's effort chip names it ("Low", "Extra high"); none for Auto. */
const effortWord = (e) => (e && e !== "auto" ? effortLabel(e) : null);

// The list (`rudder __models` on the cloud machine, built ahead of time):
// { current, harnesses: [{ id, label, account, models }] }, one entry per
// harness (src/models.ts HARNESSES) in the order the pickers show them, each
// model named by its name and then its version ("Opus 5.5", "Sol 6.1"), and
// `current` named the same way. It is kept on this device, so the sheet opens
// on the last one at once and swaps in the fresh one when it arrives.
//
// The app never names a model from its id. The cloud machine names every one
// it sends by the same rules (src/models.ts modelName): the list's rows and
// `current`, and `modelName` on agents, plan nodes and digest runs.
const MODELS_KEY = "rudder.models";
let modelsCache = ls.get(MODELS_KEY);
let modelsFresh = false; // fetched since this page loaded
let modelsAsked = false; // a fetch started since this page loaded
let modelsFetch = null;
let modelsRefreshFetch = null;
let modelsRequestVersion = 0;
function storeModels(data) {
  const changed = JSON.stringify(data) !== JSON.stringify(modelsCache);
  modelsCache = data;
  modelsFresh = true;
  ls.set(MODELS_KEY, modelsCache);
  // Agent rows on screen read their model names from the list.
  if (changed) app.updateScreen();
  return modelsCache;
}
function loadModels({ refresh = false } = {}) {
  modelsAsked = true;
  if (refresh) {
    modelsRefreshFetch ??= (() => {
      const version = ++modelsRequestVersion;
      return api("/api/app/models?refresh=true").then((data) => {
        if (version === modelsRequestVersion) storeModels(data);
        return data;
      }).finally(() => { modelsRefreshFetch = null; });
    })();
    return modelsRefreshFetch;
  }
  if (modelsRefreshFetch) return modelsRefreshFetch;
  modelsFetch ??= (() => {
    const version = ++modelsRequestVersion;
    return api("/api/app/models").then((data) => {
      if (version === modelsRequestVersion) storeModels(data);
      return data;
    }).finally(() => { modelsFetch = null; });
  })();
  return modelsFetch;
}
const harnessesOf = (data) => (data?.harnesses || []).map((harness) => harness.id === "antigravity"
  ? { ...harness, models: groupAntigravityEfforts(harness.models) }
  : harness);
const harnessOf = (data, id) => harnessesOf(data).find((x) => x.id === id) || null;
const rowsOf = (data, backend) => harnessOf(data, backend)?.models || [];
const rowFor = (backend, model) => rowsOf(modelsCache, backend).find((o) => matchesModel(o, model)) || null;

/**
 * A harness's name ("Claude"), from the list; one the list does not have
 * reads as its id. Before this device has a list, none: the first
 * call fetches it, and the screen repaints when it lands.
 */
function harnessLabel(backend) {
  if (!modelsCache && !modelsAsked) loadModels().catch(() => {});
  return modelsCache ? harnessOf(modelsCache, backend)?.label ?? backend : null;
}

/** A model in words, harness first: "Claude · Opus 5.5 · High". Any part may be missing. */
function modelText(backend, name, effort) {
  return [harnessLabel(backend), name, effortWord(effort)].filter(Boolean).join(" · ");
}

/**
 * How an agent's harness and model read in text: "Codex · Sol 6.1". `row` is
 * an agent, a plan node or a digest run, each with `backend` and the
 * `modelName` the cloud machine gave its model.
 */
export const agentModelLabel = (row) => modelText(row.backend, row.modelName);

const CHIP = `<button type="button" class="model-chip" aria-haspopup="dialog"><span class="mc-logo"></span><span class="mc-l"><span class="mc-n"></span><span class="mc-e"></span></span>${icon("chevron").replace("<svg", '<svg class="mc-caret"')}</button>`;

/**
 * A model chip's face: the harness's logo, the model's name and, quieter, its
 * effort: [logo] Opus 5.5 · High. The logo says which harness it is, so the
 * name goes without "Claude ·"; a harness with no logo yet (harness-logos.js)
 * is named in words instead. With no name (a cloud machine too old to send
 * one, or a harness that does not say what it runs by default) the chip
 * names the harness: [logo] Claude. It is never just a logo.
 */
function paintChip(el, { backend, name, effort }) {
  const logo = harnessLogo(backend);
  const slot = el.querySelector(".mc-logo");
  if (slot.dataset.backend !== String(backend)) {
    slot.innerHTML = logo;
    slot.dataset.backend = String(backend);
  }
  slot.hidden = !logo;
  setText(el.querySelector(".mc-n"), logo ? name || harnessLabel(backend) : modelText(backend, name));
  const word = effortWord(effort);
  setText(el.querySelector(".mc-e"), word ? ` · ${word}` : "");
}

const pickKey = (ws) => `rudder.model.${ws}`;
/**
 * What this device last chose for the project, or else the dashboard's
 * current model, with its name: the list's while it lists the model (an
 * alias's name moves with it), else the name it was picked under.
 */
function currentChoice(ws) {
  const mine = ls.get(pickKey(ws));
  if (mine?.backend && mine?.model && mine?.name) {
    const row = rowFor(mine.backend, mine.model);
    const effort = variantEffort(row, mine.model);
    return { backend: mine.backend, model: mine.model, effort: mine.effort || null, name: effort ? row.variants[effort].label : row?.label ?? mine.name };
  }
  const cur = modelsCache?.current;
  if (cur?.backend && cur?.model && cur?.name) return { backend: cur.backend, model: cur.model, effort: cur.effort || null, name: cur.name };
  return null;
}
/** "Codex · Sol 6.1 · High" */
function choiceLabel(c) {
  return c ? modelText(c.backend, c.name, c.effort) : "Choose model";
}

// A harness's accounts on the cloud machine, as its last sign-in check found
// them: "main" (the CLI's own) first. Claude Code and Codex can hold several
// (src/accounts.ts), each its own sign-in; an agent runs on one of them.
const MAIN = "main";
/** The machine's accounts of a harness, or [] before its first check. */
const accountsOf = (backend) => app.store?.state?.home?.credentials?.[backend] ?? [];
const accountOf = (backend, id) => accountsOf(backend).find((a) => a.id === id) ?? null;
/** The account new agents on a harness start on. */
const defaultAccount = (backend) => accountsOf(backend).find((a) => a.default)?.id ?? MAIN;
/** Why the account cannot run an agent, on `model` when one is named; "" when it can. */
function accountRefusal(backend, id, model = null) {
  const account = accountOf(backend, id);
  if (!account) return "";
  if (accountCanRun(account)) return model ? poolRefusal(account, model) : "";
  return accountUsageLabel(account) || (account.signedIn
    ? account.detail || "Could not check usage for this account"
    : "Sign in to this account from Settings");
}

// Antigravity's models draw on separate pools (the account's `modelPools`,
// each with the ids of its models; cloud/worker/home.mjs checkAntigravity): a
// spent pool stops its own models and leaves the rest of the account working.
function poolRefusal(account, model) {
  const pool = (account.modelPools ?? []).find((entry) => entry.models.includes(model));
  if (!pool?.spent || (pool.resetsAt !== null && pool.resetsAt <= Date.now())) return "";
  const said = /\d/.test(pool.name) ? `${pool.name} is used up` : `${pool.name} models are used up`;
  if (pool.resetsAt === null) return said;
  const when = new Intl.DateTimeFormat(undefined, {
    month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short",
  }).format(pool.resetsAt);
  return `${said} · Resets ${when}`;
}

// Use the preferred account again after its allowance resets.
function availableDefault(backend) {
  const preferred = defaultAccount(backend);
  if (!accountUsageLabel(accountOf(backend, preferred))) return preferred;
  return accountsOf(backend).find(accountCanRun)?.id ?? preferred;
}
/** An account in words: its email, else which one it is. */
const accountName = (backend, id) => {
  const list = accountsOf(backend);
  const account = list.find((a) => a.id === id);
  return account?.account || (id === MAIN ? "Main account" : `Account ${list.indexOf(account) + 1}`);
};

function accountLine(harness, id, model = null) {
  const cred = accountOf(harness.id, id);
  if (!cred) return `Runs on your own ${harness.account} subscription`;
  if (cred.ok || cred.signedIn) return [
    cred.account,
    cred.plan ? `${PLAN_LABEL[cred.plan] || cred.plan} plan` : null,
    accountRefusal(harness.id, id, model),
  ].filter(Boolean).join(" · ") || "Signed in";
  return cred.account ? `${cred.account} · sign in again on the cloud machine` : `Not signed in on the cloud machine`;
}

/**
 * Under the harness tabs: the account its agents run on. One account is a
 * line; several are a choice, `selected` checked, the signed-out ones off.
 */
function paintAccounts(el, harness, { selected, onPick, model = null, allowAtLimit = false }) {
  const list = accountsOf(harness.id);
  const addable = ADDABLE.has(harness.id);
  el.hidden = false;
  if (list.length < 2 && !(addable && list.length)) {
    el.classList.remove("mp-accounts");
    el.removeAttribute("role");
    el.removeAttribute("aria-label");
    setText(el, accountLine(harness, selected, model));
    return;
  }
  el.classList.add("mp-accounts");
  el.setAttribute("role", "radiogroup");
  el.setAttribute("aria-label", `${harness.label} account`);
  // The chips are made again on each paint: the one in focus keeps it.
  const focused = el.contains(document.activeElement) ? document.activeElement.dataset.account ?? null : null;
  el.replaceChildren(...list.map((a) => {
    const b = h(`<button type="button" role="radio" class="mp-acct"><span class="mp-acct-n"></span><span class="mp-acct-p"></span></button>`);
    b.dataset.account = a.id;
    setText(b.querySelector(".mp-acct-n"), accountName(harness.id, a.id));
    const refusal = accountRefusal(harness.id, a.id);
    const label = accountUsageLabel(a) ? "At limit" : refusal ? (a.signedIn ? "Check failed" : "Signed out") : PLAN_LABEL[a.plan] || a.plan || "";
    setText(b.querySelector(".mp-acct-p"), label);
    b.setAttribute("aria-checked", String(a.id === selected));
    const signedOut = !(a.ok || a.signedIn);
    b.disabled = allowAtLimit ? signedOut : Boolean(refusal);
    b.title = accountLine(harness, a.id);
    b.addEventListener("click", () => onPick(a.id));
    return b;
  }), ...(addable ? [addAccountChip(harness)] : []));
  if (focused !== null) [...el.children].find((b) => b.dataset.account === focused && !b.disabled)?.focus({ preventScroll: true });
}

/**
 * Arrow keys, Home and End in a group of choices (the harness tabs, a model
 * list, the effort chips): they move the focus and pick what it lands on, as
 * in a group of radio buttons. Tab reaches the group once, at its picked
 * choice (setRoving). `axis` and `wrap` as arrowIndex takes them.
 */
function arrowKeys(groupEl, selector, options) {
  if (groupEl.dataset.arrows) return;
  groupEl.dataset.arrows = "1";
  groupEl.addEventListener("keydown", (e) => {
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const from = e.target.closest?.(selector);
    if (!from) return;
    const items = [...groupEl.querySelectorAll(selector)].filter((b) => !b.disabled);
    const to = items[arrowIndex(e.key, items.indexOf(from), items.length, options)];
    if (!to) return;
    e.preventDefault();
    if (to === from) return;
    to.focus();
    to.click();
  });
}

/** One Tab stop for a group: its picked choice, or its first while none is. */
function setRoving(items, picked) {
  const stop = items.find(picked) ?? items[0];
  for (const b of items) b.tabIndex = b === stop ? 0 : -1;
}

// Claude Code and Codex hold several accounts, each its own sign-in
// (src/accounts.ts); the "+" after the chips adds one (app.js openAgentSignIn).
const ADDABLE = new Set(["claude", "codex"]);
function addAccountChip(harness) {
  const b = h(`<button type="button" class="mp-acct mp-acct-add">${icon("plus")}<span>Add account</span></button>`);
  b.setAttribute("aria-label", `Add another ${harness.label} account`);
  b.title = `Sign in to another ${harness.label} account`;
  b.addEventListener("click", () => app.openAgentSignIn(harness.id, "new"));
  return b;
}

/**
 * The harness tabs over a model sheet's list, the Add project sheet's
 * segmented control (`.seg.modes`): each harness's logo and name, `tab`
 * selected. The buttons stay put while the list and labels do, so a tab keeps
 * focus when it is picked from the keyboard.
 */
function paintTabs(tabsEl, harnesses, { tab, onTab }) {
  const key = harnesses.map((x) => `${x.id}:${x.label}`).join(" ");
  if (tabsEl.dataset.key !== key) {
    tabsEl.dataset.key = key;
    tabsEl.replaceChildren(...harnesses.map((x) => {
      const b = h(`<button type="button" role="tab">${harnessLogo(x.id)}<span></span></button>`);
      setText(b.querySelector("span"), x.label);
      b.dataset.harness = x.id;
      b.addEventListener("click", () => onTab(x.id));
      return b;
    }));
  }
  for (const b of tabsEl.children) b.setAttribute("aria-selected", String(b.dataset.harness === tab));
  arrowKeys(tabsEl, '[role="tab"]', { axis: "x", wrap: true });
  setRoving([...tabsEl.children], (b) => b.dataset.harness === tab);
}

/**
 * One harness's models, the aliases last under "Always the newest".
 * `selected` is checked, `current` badged and `next` badged "Next turn"
 * ({ backend, model } each), whichever tab they are on. While the tab and the
 * search show the same models, the rows stay the ones they were: the list
 * keeps its scroll and the row in focus keeps it. A new tab or a new search
 * starts at the top. `reveal` brings the checked row into view, and so does
 * clearing a search.
 *
 * Up, Down, Home and End move through the rows and pick the one they land
 * on; Enter picks the row and presses the sheet's button; a letter goes to
 * the search when the tab has one, else to the next model named so.
 */
function paintModels(modelsEl, section, { selected, current, next = null, account = null, onPick, reveal, query = "" }) {
  const { harness, models } = section;
  const shown = searchModels(models, query);
  const searching = shown !== models;
  const sameTab = modelsEl.dataset.harness === harness.id;
  const cleared = sameTab && !searching && Boolean(modelsEl.dataset.query?.trim());
  const top = sameTab && modelsEl.dataset.query === query ? modelsEl.scrollTop : 0;
  modelsEl.dataset.harness = harness.id;
  modelsEl.dataset.query = query;
  modelsEl.setAttribute("aria-label", `${harness.label} models`);
  modelsEl._pick = onPick;
  const key = JSON.stringify([harness.id, shown.map((o) => [o.value, Boolean(o.alias)])]);
  if (modelsEl._key !== key || !shown.length) {
    const focused = modelsEl.contains(document.activeElement) ? document.activeElement.dataset.model ?? null : null;
    modelsEl._key = key;
    modelsEl._rows = [];
    modelsEl.replaceChildren();
    let aliases = false;
    for (const o of shown) {
      if (o.alias && !aliases) {
        aliases = true;
        modelsEl.appendChild(h(`<div class="mp-group" role="presentation">Always the newest</div>`));
      }
      const b = h(`<button type="button" role="radio" class="mp-model"><span class="mp-mt"><span class="mp-name"></span><span class="mp-badge mp-current" hidden>Current</span><span class="mp-badge mp-next" hidden>Next turn</span><span class="mp-badge mp-spent" hidden>Used up</span></span><span class="mp-detail"><span class="mp-id"></span><span class="mp-desc"></span></span><span class="mp-radio">${icon("check")}</span></button>`);
      b.dataset.model = o.value;
      b.addEventListener("click", () => modelsEl._pick(harness.id, o.value));
      modelsEl.appendChild(b);
      modelsEl._rows.push({ o, b });
    }
    if (!shown.length) {
      const note = h(`<div class="repo-note"></div>`);
      note.textContent = models.length ? `No ${harness.label} model matches "${query.trim()}".` : `No ${harness.label} models found on the cloud machine.`;
      modelsEl.appendChild(note);
    }
    modelsEl.scrollTop = top;
    if (focused !== null) modelsEl._rows.find(({ o }) => o.value === focused)?.b.focus({ preventScroll: true });
  }
  // The same rows, read from this paint's list: a fresh one can rename a model.
  modelsEl._rows.forEach((row, i) => { row.o = shown[i]; });
  const at = (choice, o) => choice?.backend === harness.id && choice.model === o.value;
  for (const { o, b } of modelsEl._rows) {
    const spent = Boolean(account && poolRefusal(account, o.value));
    setText(b.querySelector(".mp-name"), o.label);
    b.querySelector(".mp-current").hidden = !at(current, o);
    b.querySelector(".mp-next").hidden = !at(next, o);
    b.querySelector(".mp-spent").hidden = !spent;
    setText(b.querySelector(".mp-id"), o.family ?? o.value);
    setText(b.querySelector(".mp-desc"), o.detail || "");
    b.title = [o.family ?? o.value, o.detail].filter(Boolean).join(" · ");
    b.setAttribute("aria-label", `${harness.label} ${o.label}${at(current, o) ? ", current" : ""}${at(next, o) ? ", next turn" : ""}${spent ? ", used up" : ""}`);
    b.setAttribute("aria-checked", String(at(selected, o)));
  }
  setRoving(modelsEl._rows.map(({ b }) => b), (b) => b.getAttribute("aria-checked") === "true");
  arrowKeys(modelsEl, ".mp-model", { axis: "y" });
  listKeys(modelsEl);
  // After this paint's layout: the effort chips under the list are painted
  // after it and take their height from it.
  if ((reveal || cleared) && !searching) requestAnimationFrame(() => revealChecked(modelsEl));
}

/** Brings the checked row into view, to the middle of the list; one already in view stays put. */
function revealChecked(modelsEl) {
  const row = modelsEl.querySelector('.mp-model[aria-checked="true"]');
  if (!row) return;
  const list = modelsEl.getBoundingClientRect();
  const r = row.getBoundingClientRect();
  if (r.top >= list.top && r.bottom <= list.bottom) return;
  modelsEl.scrollTop += r.top - list.top - (list.height - r.height) / 2;
}

/** The button a model sheet's list answers to: Use, Switch, Add. */
const confirmButton = (modelsEl) => modelsEl.parentElement.querySelector(".mp-use, .uf-use");

// Enter and letters in a model list (paintModels).
const TYPE_AHEAD_MS = 800;
function listKeys(modelsEl) {
  if (modelsEl.dataset.keys) return;
  modelsEl.dataset.keys = "1";
  let typed = "";
  let typedAt = 0;
  modelsEl.addEventListener("keydown", (e) => {
    const row = e.target.closest?.(".mp-model");
    if (!row || e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.key === "Enter") {
      e.preventDefault();
      if (row.getAttribute("aria-checked") !== "true") row.click();
      const use = confirmButton(modelsEl);
      if (use && !use.disabled) use.click();
      return;
    }
    if (e.key.length !== 1 || e.key === " ") return;
    // The key types into the search, which takes the focus from here.
    const search = modelsEl.parentElement.querySelector(".mp-search:not([hidden]) input");
    if (search) { search.focus(); return; }
    typed = e.timeStamp - typedAt > TYPE_AHEAD_MS ? e.key : typed + e.key;
    typedAt = e.timeStamp;
    const word = typed.toLowerCase();
    const named = (test) => modelsEl._rows.find(({ o, b }) => b !== row && test(o.label.toLowerCase()))
      ?? modelsEl._rows.find(({ o }) => test(o.label.toLowerCase()));
    const hit = named((label) => label.startsWith(word)) ?? named((label) => label.includes(word));
    if (!hit) return;
    e.preventDefault();
    if (hit.b === row) return;
    hit.b.focus();
    hit.b.click();
  });
}

// A long list has a search over it: OpenCode lists every provider's models
// (over 400 on a cloud machine).
const SEARCH_OVER = 20;

/**
 * The search between a sheet's accounts and its model list, on the tab of a
 * harness with more than SEARCH_OVER models. Typing filters the list by name,
 * provider/model id and detail. Escape clears it before it would close the
 * sheet. Enter picks the first match, and presses the sheet's button when
 * that is the pick already; Down goes into the list. A new tab clears it.
 * While it has text, the list keeps the height it had with every model, so
 * the sheet does not shrink and move the field under the cursor.
 */
function modelSearch(dlg, modelsEl, onInput) {
  const wrap = dlg.querySelector(".mp-search");
  const input = wrap.querySelector("input");
  const hold = () => {
    if (!input.value) modelsEl.style.minHeight = "";
    else if (!modelsEl.style.minHeight) modelsEl.style.minHeight = `${modelsEl.getBoundingClientRect().height}px`;
  };
  input.addEventListener("input", () => { hold(); onInput(); });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && input.value) {
      e.preventDefault();
      input.value = "";
      hold();
      onInput();
    } else if (e.key === "Enter") {
      e.preventDefault();
      const first = modelsEl.querySelector(".mp-model");
      if (!first) return;
      if (first.getAttribute("aria-checked") !== "true") { first.click(); return; }
      const use = confirmButton(modelsEl);
      if (use && !use.disabled) use.click();
    } else if (e.key === "ArrowDown") {
      const row = modelsEl.querySelector('.mp-model[tabindex="0"]');
      if (!row) return;
      e.preventDefault();
      row.focus();
    }
  });
  return {
    query: () => (wrap.hidden ? "" : input.value),
    paint(harness, count) {
      wrap.hidden = count <= SEARCH_OVER;
      input.placeholder = `Search ${count} ${harness.label} models`;
      input.setAttribute("aria-label", `Search ${harness.label} models`);
    },
    // A tab picked: an empty search, focused when the tab has one. Not on a
    // phone, where it would raise the keyboard over the list, and not while
    // the arrow keys walk the tabs, which would leave them.
    tab() {
      input.value = "";
      hold();
      if (coarse) return;
      requestAnimationFrame(() => {
        if (!wrap.hidden && !document.activeElement?.matches('[role="tab"]:focus-visible')) input.focus();
      });
    },
  };
}

/** The list with no harness in it: no tabs, a note. */
function paintNoModels(tabsEl, accountEl, modelsEl) {
  tabsEl.replaceChildren();
  tabsEl.dataset.key = "";
  accountEl.hidden = true;
  delete modelsEl.dataset.harness;
  modelsEl._key = null;
  modelsEl._rows = [];
  modelsEl.replaceChildren(h(`<div class="repo-note">No models found on the cloud machine.</div>`));
}

/**
 * The effort chips of `row`, `effort` checked. Returns whether it takes an
 * effort. The chips stay the ones they were while the model takes the same
 * efforts, so the one in focus keeps it; the arrow keys move through them.
 */
function paintEfforts(effortWrap, effortsEl, { row, effort, onPick }) {
  const choices = effortsOf(row);
  effortWrap.hidden = !choices.length;
  effortsEl._pick = onPick;
  const key = choices.map((e) => e.id).join(" ");
  if (effortsEl.dataset.key !== key) {
    effortsEl.dataset.key = key;
    effortsEl.replaceChildren(...choices.map((e) => {
      const b = h(`<button type="button" role="radio" class="mp-effort"><span></span></button>`);
      setText(b.querySelector("span"), e.label);
      b.title = e.detail;
      b.dataset.effort = e.id;
      b.addEventListener("click", () => effortsEl._pick(e.id));
      return b;
    }));
  }
  for (const b of effortsEl.children) b.setAttribute("aria-checked", String(b.dataset.effort === effort));
  arrowKeys(effortsEl, ".mp-effort", { axis: "xy", wrap: true });
  setRoving([...effortsEl.children], (b) => b.getAttribute("aria-checked") === "true");
  return choices.length > 0;
}

/** The list's error above the list; the list shown stays usable. */
function showListError(errEl, modelsEl, err, hasList) {
  const message = err.status === 401 ? "Signed out." : err.message;
  if (hasList) {
    errEl.hidden = false;
    errEl.textContent = `Could not refresh the list: ${message}`;
  } else {
    modelsEl._key = null;
    modelsEl._rows = [];
    modelsEl.replaceChildren(h(`<div class="repo-note err"></div>`));
    modelsEl.firstChild.textContent = message;
  }
}

// Each sheet's effort label has an id of its own: one can open over another.
let sheets = 0;

/**
 * A model sheet's frame, the same for every picker: the harness tabs, the
 * account, the search, the model list, the effort chips, the button and the
 * note under it. `open()` shows it. Each paint with the list in it ends in
 * `painted()`: the first one moves the focus from Close, where the dialog
 * put it, to the checked model, so the arrow keys and Enter work at once.
 */
function modelSheet({ title, use, note = "" }) {
  const effortId = `mp-effort-l${++sheets}`;
  const dlg = h(`<dialog class="sheet add-sheet model-sheet"><div class="dialog">
    <div class="sheet-grab"></div>
    <div class="add-head"><h3></h3><button type="button" class="icon-btn" data-act="close" aria-label="Close">${icon("x")}</button></div>
    <div class="repo-note err mp-error" hidden></div>
    <div class="seg modes mp-tabs" role="tablist" aria-label="Harness"></div>
    <div class="mp-account" hidden></div>
    <label class="search-wrap mp-search" hidden>${icon("search")}<input class="input repo-search" type="search" autocapitalize="off" autocorrect="off" spellcheck="false" autocomplete="off"></label>
    <div class="mp-models" role="radiogroup" aria-label="Model"><div class="repo-note">Loading models…</div></div>
    <div class="mp-effort-wrap">
      <div class="field-label" id="${effortId}">Effort</div>
      <div class="mp-efforts" role="radiogroup" aria-labelledby="${effortId}"></div>
    </div>
    <button type="button" class="btn accent block mp-use" disabled></button>
    <div class="create-note"></div>
  </div></dialog>`);
  dlg.setAttribute("aria-label", title);
  const part = (selector) => dlg.querySelector(selector);
  setText(part("h3"), title);
  setText(part(".mp-use"), use);
  setText(part(".create-note"), note);
  const closeBtn = part('[data-act="close"]');
  const modelsEl = part(".mp-models");
  let focused = false;
  return {
    dlg, modelsEl,
    errEl: part(".mp-error"), tabsEl: part(".mp-tabs"), accountEl: part(".mp-account"),
    effortWrap: part(".mp-effort-wrap"), effortsEl: part(".mp-efforts"), useBtn: part(".mp-use"), note: part(".create-note"),
    open() {
      dlg.addEventListener("click", (e) => {
        if (e.target === dlg || e.target.closest('[data-act="close"]')) dlg.close();
      });
      dlg.addEventListener("close", () => dlg.remove());
      document.body.appendChild(dlg);
      dlg.showModal();
    },
    painted() {
      if (focused) return;
      const row = modelsEl.querySelector('.mp-model[tabindex="0"]');
      if (!row) return;
      focused = true;
      // Anywhere else, the viewer moved it there.
      if (document.activeElement === closeBtn || document.activeElement === dlg) row.focus({ preventScroll: true });
    },
  };
}

/**
 * A chip that shows the harness and model new agents start on and opens the
 * picker; `compact` leaves the effort out. Returns { el, refresh() }.
 */
export function modelChip(ws, { compact = false, onPicked } = {}) {
  const el = h(CHIP);
  if (compact) el.classList.add("compact");
  let taskModel = null;
  const refresh = () => {
    if (taskModel) {
      paintChip(el, { backend: taskModel.backend, name: taskModel.label });
      el.title = taskModel.label + " for this task. Choose a project default";
      el.setAttribute("aria-label", el.title);
      return;
    }
    const c = currentChoice(ws);
    const row = c && rowFor(c.backend, c.model);
    paintChip(el, c ? { backend: c.backend, name: row?.label ?? c.name, effort: compact ? null : variantEffort(row, c.model) ?? c.effort } : { backend: null, name: "Choose model" });
    el.setAttribute("aria-label", `Model for new agents: ${choiceLabel(c)}. Change`);
    el.title = `New agents start on ${choiceLabel(c)}`;
  };
  el.addEventListener("click", () => openModelPicker(ws, { onPicked: onPicked ?? refresh }));
  refresh();
  // The label reads the list; a failed fetch shows when the sheet opens.
  if (!modelsFresh) loadModels().then(refresh).catch(() => {});
  return { el, refresh, forTask(model) { taskModel = model; refresh(); } };
}

export function openModelPicker(ws, { onPicked } = {}) {
  const sheet = modelSheet({ title: "Model for new agents", use: "Use this model", note: "Applies to agents you start next. Running agents keep theirs." });
  const { dlg, errEl, tabsEl, accountEl, modelsEl, effortWrap, effortsEl, useBtn, note } = sheet;
  let data = modelsCache;
  const start = currentChoice(ws);
  let pick = start && { backend: start.backend, model: start.model };
  let effort = start?.effort || null;
  // The account picked per harness; until a pick, the harness's default.
  const picked = {};
  const accountFor = (backend) => picked[backend] ?? availableDefault(backend);
  // The harness tab shown: the picked model's until another is chosen.
  let tab = pick?.backend ?? null;
  let revealed = false;
  const search = modelSearch(dlg, modelsEl, () => render());
  const showTab = (id) => { tab = id; revealed = false; search.tab(); render(); };

  const pickedRow = () => (pick ? rowsOf(data, pick.backend).find((o) => matchesModel(o, pick.model)) || null : null);
  function render() {
    if (!data) return;
    // A model the list does not have starts on its harness's first model.
    if (!pickedRow()) {
      const harness = harnessOf(data, pick?.backend) || harnessesOf(data)[0];
      pick = harness?.models.length ? { backend: harness.id, model: harness.models[0].value } : null;
    }
    const current = data.current?.backend && data.current?.model ? {
      ...data.current, model: rowsOf(data, data.current.backend).find((row) => matchesModel(row, data.current.model))?.value ?? data.current.model,
    } : null;
    const harnesses = harnessesOf(data);
    // A tab the list no longer has opens on the picked model's harness.
    if (!harnessOf(data, tab)) tab = pick?.backend ?? harnesses[0]?.id ?? null;
    if (harnesses.length) {
      paintTabs(tabsEl, harnesses, { tab, onTab: showTab });
      const harness = harnessOf(data, tab);
      paintAccounts(accountEl, harness, { selected: accountFor(harness.id), model: pick?.backend === harness.id ? pick.model : null, onPick: (id) => { picked[harness.id] = id; render(); } });
      search.paint(harness, harness.models.length);
      paintModels(modelsEl, { harness, models: harness.models }, { selected: pick && { ...pick, model: pickedRow()?.value }, current, account: accountOf(harness.id, accountFor(harness.id)), onPick: (backend, model) => {
        if (backend !== pick?.backend || model !== pickedRow()?.value) {
          const row = rowsOf(data, backend).find((entry) => entry.value === model);
          pick = { backend, model: row?.variants?.medium?.value ?? model };
        }
        render();
      }, reveal: !revealed, query: search.query() });
    } else paintNoModels(tabsEl, accountEl, modelsEl);
    revealed = true;
    sheet.painted();
    const row = pickedRow();
    const eff = effortFor(row, effort, pick?.model);
    const dial = paintEfforts(effortWrap, effortsEl, { row, effort: eff, onPick: (v) => { effort = v; render(); } });
    const asked = row ? modelRequest(row, eff).model : pick?.model ?? null;
    const blocked = pick ? accountRefusal(pick.backend, accountFor(pick.backend), asked) : "";
    setText(note, blocked || "Applies to agents you start next. Running agents keep theirs.");
    note.classList.toggle("mp-blocked", Boolean(blocked));
    useBtn.disabled = !pick || Boolean(blocked);
    setText(useBtn, pick ? `Use ${modelText(pick.backend, row.label, dial ? eff : null)}` : "Use this model");
  }

  useBtn.addEventListener("click", async () => {
    if (!pick) return;
    const { backend } = pick;
    const row = pickedRow();
    const eff = effortsOf(row).length ? effortFor(row, effort, pick.model) : null;
    useBtn.disabled = true;
    try {
      // New agents on a harness start on its default account (native reads
      // it at launch), so picking another account here makes it the default.
      const account = accountFor(backend);
      if (picked[backend] && account !== defaultAccount(backend)) {
        await api("/api/app/agent-account", { method: "POST", body: { provider: backend, account, action: "default" } });
      }
      // Exactly the dashboard grammar: /model <harness> <model> [effort].
      const choice = { backend, ...modelRequest(row, eff) };
      const text = `/model ${backend} ${choice.model}${choice.effort ? ` ${choice.effort}` : ""}`;
      await api("/api/app/task", { method: "POST", body: { workspace: ws, text } });
      ls.set(pickKey(ws), choice);
      track("model_picked", { backend, model: choice.model, effort: eff || "none" });
      dlg.close();
      const as = accountsOf(backend).length > 1 ? ` as ${accountName(backend, account)}` : "";
      toast(`New agents start on ${choiceLabel(choice)}${as}`);
      app.refreshState();
      onPicked?.(choice);
    } catch (err) { showError(err); useBtn.disabled = false; }
  });

  sheet.open();
  render();
  loadModels({ refresh: true }).then((res) => {
    data = res;
    errEl.hidden = true;
    if (!start && data.current?.backend && data.current?.model) {
      pick = { backend: data.current.backend, model: data.current.model };
      effort = data.current.effort || effort;
      tab = pick.backend;
      revealed = false;
    }
    render();
  }).catch((err) => showListError(errEl, modelsEl, err, !!data));
}

/* The model control in an agent's chat --------------------------------- */

// The model sheet's pieces, lent to the "When usage runs out" sheet.
const FALLBACK_PICKER = {
  data: () => modelsCache,
  fresh: () => modelsFresh,
  load: () => loadModels({ refresh: true }),
  harnesses: harnessesOf,
  harnessLabel,
  matchesModel,
  modelRequest,
  effortFor,
  effortWord,
  paintTabs,
  paintAccounts,
  paintModels,
  paintEfforts,
  modelSearch,
  showListError,
  accountsOf,
  defaultAccount,
  availableDefault,
  accountName,
  accountRefusal,
};

/** "Codex · Sol 6.1 · High" */
const chatLabel = (a) => modelText(a.backend, a.modelName, a.effort);

/**
 * The model the home has queued for the next turn. The chips, effort menu
 * and sheet use the same selection across all devices.
 */
function chatRunsOn(a) {
  return a?.pendingModel ? { ...a, ...a.pendingModel, queued: true } : a;
}

/**
 * The harness, model and effort one agent's chat runs on, next to its
 * composer, and a sheet to switch the model and effort for that chat only.
 * A model of its own harness: the dashboard reopens the same conversation on
 * it (POST /api/app/agent-model, native deliver_model_request), so the
 * agent's next turn uses it, and not in the middle of a turn. A model of
 * another harness moves the chat there (openHandoffDialog). `agent()`
 * returns the agent's current row. Call refresh() when it changes.
 */
export function mountChatModelControl(container, { workspace, run, agent }) {
  const el = h(CHIP);
  const effortEl = h(EFFORT_CHIP);
  let fallback = null;
  const refresh = () => {
    fallback?.refresh();
    const now = agent();
    const a = chatRunsOn(now);
    // The sheet switches among its harness's models: none for a harness the
    // list lacks. An agent started without a model shows what it runs.
    el.hidden = !a || !harnessOf(modelsCache, a.backend);
    // The effort has a chip of its own: one for a model that takes any.
    const row = el.hidden ? null : rowFor(a.backend, a.model);
    effortEl.hidden = !effortsOf(row).length;
    if (el.hidden) return;
    paintChip(el, { backend: a.backend, name: row?.label ?? a.modelName, effort: null });
    // A switch waiting for the turn to end: the model it goes to, marked.
    el.classList.toggle("queued", Boolean(a.queued));
    setText(el.querySelector(".mc-e"), a.queued ? " · next turn" : "");
    const id = a.model ? ` (${a.model})` : "";
    el.setAttribute("aria-label", a.queued ? `This chat switches to ${chatLabel(a)} on its next turn. Change` : `This chat runs on ${chatLabel(a)}. Change`);
    el.title = a.queued ? `Switches to ${chatLabel(a)}${id} when this turn ends. Now on ${chatLabel(now)}` : `This chat runs on ${chatLabel(a)}${id}`;
    // As the model sheet reads it: an effort the model does not list is Auto.
    if (!effortEl.hidden) paintEffortChip(effortEl, effortFor(row, a.effort, a.model));
  };
  const open = () => openChatModelPicker({ workspace, run, agent, onSwitched: refresh });
  el.addEventListener("click", open);
  effortEl.addEventListener("click", () => {
    if (closeEffortMenu) { closeEffortMenu(); return; }
    openEffortMenu(effortEl, { workspace, run, agent, onSwitched: refresh });
  });
  container.append(el, effortEl);
  // When usage runs out: the models it carries on with, after the effort (usage-fallback.js).
  fallback = mountUsageFallback(container, { workspace, run, agent, picker: FALLBACK_PICKER });
  refresh();
  // The label reads the list; a failed fetch shows when the sheet opens.
  if (!modelsFresh) loadModels().then(refresh).catch(() => {});
  return { el, open, refresh };
}

/**
 * Switch an agent's chat to another model of its own harness, or the same
 * model at another effort: the dashboard reopens the conversation on it
 * (POST /api/app/agent-model). The model sheet's Switch and the effort chip
 * both land here. Throws what the request threw.
 */
async function switchChatModel({ workspace, run, agent, backend, row, effort, account }) {
  const request = modelRequest(row, effort);
  const { model } = request;
  const res = await api("/api/app/agent-model", { method: "POST", body: { workspace, run, model, effort: request.effort ?? "auto", account } });
  track("chat_model_switched", { backend, model, effort });
  await app.refreshState();
  const a = agent();
  const label = modelText(backend, row.label, effort);
  const as = account === MAIN ? "" : ` as ${accountName(backend, account)}`;
  if (a?.pendingModel?.model === model) toast(`Next turn uses ${label}${as}`);
  else if (res?.status === "delivered" && a?.model === model && (a.effort ?? "auto") === (request.effort ?? "auto") && (a.account ?? MAIN) === account) {
    toast(`This chat now runs on ${label}${as}`);
  } else toast(`Switch to ${label}${as} requested`);
}

/* The effort chip beside the model chip -------------------------------- */

// A dial whose needle leans further right the harder the agent thinks; Auto
// points straight up.
const NEEDLE = { auto: 0, low: -60, medium: -25, high: 25, xhigh: 50, max: 70, ultra: 80, persistent: 90 };
const GAUGE = `<svg class="ec-gauge" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 17a8.5 8.5 0 0 1 17 0"/><path class="ec-needle" d="M12 17V10"/><circle cx="12" cy="17" r="1.2" fill="currentColor" stroke="none"/></svg>`;
const EFFORT_CHIP = `<button type="button" class="model-chip effort-chip" aria-haspopup="menu" aria-expanded="false">${GAUGE}<span class="mc-n"></span>${icon("chevron").replace("<svg", '<svg class="mc-caret"')}</button>`;

function paintEffortChip(el, effort) {
  const label = effortLabel(effort);
  setText(el.querySelector(".mc-n"), label);
  el.querySelector(".ec-needle").setAttribute("transform", `rotate(${NEEDLE[effort]} 12 17)`);
  el.setAttribute("aria-label", `Effort: ${label}. Change`);
  el.title = `Effort: ${label}`;
}

let closeEffortMenu = null;

/**
 * The effort levels of the chat's model, as a menu above the effort chip.
 * Up and Down move, Enter picks, Esc or a click elsewhere closes. A pick
 * switches the chat the way the model sheet does (switchChatModel). It lives
 * in the composer, like the attach menu, so it rides up with the keyboard.
 */
function openEffortMenu(chip, { workspace, run, agent, onSwitched }) {
  // The model a switch on its way goes to keeps it: only the effort changes.
  const a = chatRunsOn(agent());
  const row = a && rowFor(a.backend, a.model);
  const choices = effortsOf(row);
  if (!choices.length) return;
  const current = effortFor(row, a.effort, a.model);
  const busy = a.status === "working";
  const composer = chip.closest(".composer");
  const menu = h(`<div class="menu effort-menu" role="menu" aria-label="Effort"></div>`);
  if (busy) {
    const note = h(`<div class="em-note"></div>`);
    setText(note, "Takes effect on the next turn.");
    menu.appendChild(note);
  }
  for (const e of choices) {
    const b = h(`<button type="button" role="menuitemradio"><span class="m-label"><span></span><small></small></span>${icon("check").replace("<svg", '<svg class="em-ck"')}</button>`);
    setText(b.querySelector(".m-label > span"), e.label);
    setText(b.querySelector("small"), e.detail);
    b.setAttribute("aria-checked", String(e.id === current));
    b.addEventListener("click", async () => {
      close();
      if (e.id === current) return;
      chip.disabled = true;
      try {
        await switchChatModel({ workspace, run, agent, backend: a.backend, row, effort: e.id, account: a.account ?? MAIN });
        onSwitched();
      } catch (err) { showError(err); }
      finally { chip.disabled = false; }
    });
    menu.appendChild(b);
  }
  const buttons = () => [...menu.querySelectorAll("button:not([disabled])")];
  function close(refocus = false) {
    if (closeEffortMenu !== close) return;
    closeEffortMenu = null;
    menu.remove();
    chip.setAttribute("aria-expanded", "false");
    document.removeEventListener("pointerdown", outside, true);
    document.removeEventListener("keydown", onKey, true);
    removeEventListener("resize", onAway);
    if (refocus) chip.focus();
  }
  const onAway = () => close();
  const outside = (e) => { if (!menu.contains(e.target) && !chip.contains(e.target)) close(); };
  const onKey = (e) => {
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(true); return; }
    if (e.key === "Tab") { close(); return; }
    const list = buttons();
    if (!list.length) return;
    const at = list.indexOf(document.activeElement);
    const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: list.length - 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    list[(to + list.length) % list.length].focus();
  };
  closeEffortMenu?.();
  composer.appendChild(menu);
  // Above the chip, its left edge on the chip's (kept inside the composer).
  const c = composer.getBoundingClientRect();
  const r = chip.getBoundingClientRect();
  menu.style.left = `${Math.max(8, Math.min(r.left - c.left, c.width - menu.offsetWidth - 8))}px`;
  menu.style.bottom = `${c.bottom - r.top + 6}px`;
  closeEffortMenu = close;
  chip.setAttribute("aria-expanded", "true");
  document.addEventListener("pointerdown", outside, true);
  document.addEventListener("keydown", onKey, true);
  addEventListener("resize", onAway);
  (menu.querySelector('[aria-checked="true"]:not([disabled])') || buttons()[0])?.focus();
}

function openChatModelPicker({ workspace, run, agent, onSwitched }) {
  // It opens on what the chat runs on next: a switch on its way, else its row.
  const start = chatRunsOn(agent());
  if (!start) return;
  const backend = start.backend;
  const sheet = modelSheet({ title: "Model for this chat", use: "Switch" });
  const { dlg, errEl, tabsEl, accountEl, modelsEl, effortWrap, effortsEl, useBtn, note } = sheet;
  let data = modelsCache;
  // The picked row; until a pick, the row the agent runs on.
  let pick = { backend, model: start.model };
  let effort = start.effort || null;
  // The account picked per harness: the chat's own for its harness, the
  // default for the others, until a pick.
  const own = start.account ?? MAIN;
  const picked = { [backend]: own };
  const accountFor = (b) => picked[b] ?? availableDefault(b);
  // The harness tab shown: the chat's own until another is chosen.
  let tab = backend;
  let revealed = false;
  const search = modelSearch(dlg, modelsEl, () => render());
  const showTab = (id) => { tab = id; revealed = false; search.tab(); render(); };

  // Every harness in the list's order. Its own is led by the model the agent
  // runs on when the list does not have it (an id it was started with by
  // hand, or one its CLI no longer lists), under the name the cloud machine
  // gave it. Picking a model of another harness moves the chat.
  const sections = () => harnessesOf(data).map((harness) => {
    if (harness.id !== backend || !start.model || harness.models.some((o) => matchesModel(o, start.model))) return { harness, models: harness.models };
    return { harness, models: [{ value: start.model, label: start.modelName, detail: "", efforts: [] }, ...harness.models] };
  });
  const rowOf = (p) => sections().find((x) => x.harness.id === p.backend)?.models.find((o) => matchesModel(o, p.model)) || null;
  function render() {
    if (!data) return;
    const now = agent() || start;
    // What a pick is compared with: a switch on its way, else the agent's row.
    const a = chatRunsOn(now);
    const busy = a.queued || now.status === "working";
    const moving = pick.backend !== backend;
    const account = accountFor(pick.backend);
    const reaccount = !moving && account !== (a.account ?? MAIN);
    const row = rowOf(pick);
    const eff = effortFor(row, effort, pick.model);
    const all = sections();
    // A tab the list no longer has opens on the first harness it does.
    const section = all.find((x) => x.harness.id === tab) || all[0];
    if (section) {
      tab = section.harness.id;
      paintTabs(tabsEl, all.map((x) => x.harness), { tab, onTab: showTab });
      paintAccounts(accountEl, section.harness, { selected: accountFor(tab), model: pick?.backend === section.harness.id ? pick.model : null, onPick: (id) => { picked[section.harness.id] = id; render(); } });
      search.paint(section.harness, section.models.length);
      paintModels(modelsEl, section, {
        selected: { ...pick, model: row?.value }, current: { backend, model: rowOf({ backend, model: now.model })?.value ?? now.model },
        next: a.queued ? { backend, model: rowOf({ backend, model: a.model })?.value ?? a.model } : null,
        account: accountOf(section.harness.id, accountFor(tab)),
        onPick: (backendId, model) => {
          if (backendId !== pick.backend || model !== row?.value) {
            const destination = rowOf({ backend: backendId, model });
            pick = { backend: backendId, model: destination?.variants?.medium?.value ?? model };
          }
          render();
        }, reveal: !revealed, query: search.query(),
      });
    } else paintNoModels(tabsEl, accountEl, modelsEl);
    revealed = true;
    sheet.painted();
    const dial = paintEfforts(effortWrap, effortsEl, { row, effort: eff, onPick: (v) => { effort = v; render(); } });
    const to = harnessLabel(pick.backend);
    // An account the machine is not signed in to can't take the chat: its
    // agent would fail at once. The home refuses it too.
    // A model whose pool is used up fails at once too, on any account.
    const asked = row ? modelRequest(row, eff).model : null;
    const acct = accountOf(pick.backend, account);
    const blocked = ((moving || reaccount) && accountRefusal(pick.backend, account, asked))
      || (acct && asked ? poolRefusal(acct, asked) : "");
    const request = row && modelRequest(row, eff);
    const sameModel = request?.model === a.model;
    const same = !moving && !reaccount && sameModel && (!dial || (request.effort ?? "auto") === (a.effort || "auto"));
    setText(note, blocked
      ? blocked
      : same && a.queued ? `This chat switches to ${chatLabel(a)} when this turn ends.`
      : moving ? `Moves this chat to ${to}, which starts in the same files with a summary of this conversation.`
      : busy ? `Takes effect on the next turn${reaccount ? ` as ${accountName(pick.backend, account)}` : ""}.`
      : reaccount ? `The conversation carries on as ${accountName(pick.backend, account)}. Its next reply uses that account.`
      : "The conversation carries on. Its next reply uses the new model.");
    note.classList.toggle("mp-blocked", Boolean(blocked));
    const name = row ? [row.label, dial ? effortWord(eff) : null].filter(Boolean).join(" · ") : "";
    useBtn.disabled = !row || same || Boolean(blocked);
    setText(useBtn, !row ? "Current model" : same ? (a.queued ? "Set for next turn" : "Current model") : moving ? `Move to ${to} · ${name}` : busy ? `Use next turn · ${name}` : reaccount && sameModel ? `Switch to ${accountName(pick.backend, account)}` : `Switch to ${name}`);
  }

  useBtn.addEventListener("click", async () => {
    const row = rowOf(pick);
    if (!row) return;
    const eff = effortFor(row, effort, pick.model);
    if (pick.backend !== backend) {
      const request = modelRequest(row, eff);
      openHandoffDialog({
        workspace, run, agent,
        to: { backend: pick.backend, ...request, effort: request.effort === "auto" ? null : request.effort, account: accountFor(pick.backend) },
        onMoved: () => { dlg.close(); onSwitched(); },
      });
      return;
    }
    useBtn.disabled = true;
    try {
      await switchChatModel({ workspace, run, agent, backend, row, effort: eff, account: accountFor(backend) });
      dlg.close();
      onSwitched();
    } catch (err) { showError(err); render(); }
  });

  sheet.open();
  render();
  loadModels({ refresh: true }).then((res) => { data = res; errEl.hidden = true; render(); })
    .catch((err) => showListError(errEl, modelsEl, err, !!data));
}

/* Moving a chat to another harness ------------------------------------- */

/** How the popup's Switch is pressed from the keyboard; nothing on a touch screen. */
const SUBMIT_KEYS = matchMedia("(pointer: coarse)").matches ? "" : /Mac|iP(hone|ad|od)/.test(navigator.platform || navigator.userAgent) ? "⌘ Enter" : "Ctrl Enter";

/**
 * The popup that moves a chat to another harness: where it goes, optional
 * instructions for the summary the new harness starts from, then Switch or
 * Cancel. The cloud machine builds the summary from the conversation and the
 * dashboard starts the new harness in the same agent and workspace (POST
 * /api/app/agent-harness; cloud/worker/handoff.mjs, native agent_model.rs).
 * It opens over the model sheet, so Cancel and Esc go back to it. Enter is a
 * new line; Cmd or Ctrl+Enter switches. `onMoved()` runs once it moved.
 */
function openHandoffDialog({ workspace, run, agent, to, onMoved }) {
  const a = agent();
  const toText = modelText(to.backend, to.name, to.effort);
  const fromHarness = harnessLabel(a.backend);
  const toHarness = harnessLabel(to.backend);
  const dlg = h(`<dialog class="handoff-dialog" aria-labelledby="ho-t"><form class="dialog">
    <div class="ho-route" aria-hidden="true"><span class="ho-end"></span>${icon("chevron").replace("<svg", '<svg class="ho-arrow"')}<span class="ho-end"></span></div>
    <h3 id="ho-t"></h3>
    <p class="ho-sub"></p>
    <label class="field-label" for="ho-ask">Summary instructions <span class="opt">optional</span></label>
    <textarea id="ho-ask" class="ask-other-text" rows="3" placeholder="Focus on the open bug and the files touched"></textarea>
    <p class="ho-hint">Empty gives the default summary: the goal, decisions, where it stopped, files touched and next steps.</p>
    <p class="repo-note err ho-err" role="alert" hidden></p>
    <div class="ho-update" hidden></div>
    <div class="d-actions"><button type="button" class="btn" data-act="cancel">Cancel</button><button type="submit" class="btn accent ho-go"><span class="ho-go-t">Switch</span><kbd class="ho-keys"></kbd></button></div>
  </form></dialog>`);
  const [fromEl, toEl] = dlg.querySelectorAll(".ho-end");
  const end = (el, backend, name) => {
    const logo = harnessLogo(backend);
    el.innerHTML = logo;
    el.append(logo ? name : modelText(backend, name));
  };
  end(fromEl, a.backend, [a.modelName || fromHarness, effortWord(a.effort)].filter(Boolean).join(" · "));
  end(toEl, to.backend, [to.name, effortWord(to.effort)].filter(Boolean).join(" · "));
  setText(dlg.querySelector("h3"), `Move this chat to ${toText}`);
  setText(dlg.querySelector(".ho-sub"), a.status === "working"
    ? `${fromHarness} stops this turn, and ${toHarness} carries on from a summary of the chat, in the same files.`
    : `${fromHarness} stops, and ${toHarness} picks up from a summary of the chat, in the same files.`);
  const form = dlg.querySelector("form");
  const ask = dlg.querySelector("textarea");
  const err = dlg.querySelector(".ho-err");
  const go = dlg.querySelector(".ho-go");
  const goText = dlg.querySelector(".ho-go-t");
  const keys = dlg.querySelector(".ho-keys");
  setText(keys, SUBMIT_KEYS);
  keys.hidden = !SUBMIT_KEYS;
  let updater = null;
  let sending = false;
  ask.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); form.requestSubmit(); }
  });
  form.querySelector('[data-act="cancel"]').addEventListener("click", () => dlg.close());
  dlg.addEventListener("click", (e) => { if (e.target === dlg && !sending) dlg.close(); });
  // Esc cancels, except while it switches: the answer is on its way.
  dlg.addEventListener("cancel", (e) => { if (sending) e.preventDefault(); });
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (sending) return;
    sending = true;
    go.disabled = true;
    setText(goText, "Switching…");
    err.hidden = true;
    const instructions = ask.value.trim();
    try {
      const res = await api("/api/app/agent-harness", {
        method: "POST",
        body: { workspace, run, backend: to.backend, model: to.model, effort: to.effort || "auto", account: to.account, instructions },
      });
      // The dashboard took it: show it now, the next state refresh carries the real row.
      const row = agent();
      if (row) Object.assign(row, { backend: to.backend, model: to.model, modelName: to.name, effort: to.effort, account: to.account, status: "working" });
      sending = false;
      dlg.close();
      toast(res?.status === "queued" ? `Moving to ${toText} when the cloud machine picks it up` : `This chat moved to ${toText}`);
      onMoved();
      app.refreshState();
    } catch (error) {
      sending = false;
      go.disabled = false;
      setText(goText, "Switch");
      if (error.needsUpdate) {
        // A cloud machine older than this: its Update now, here.
        if (!updater) {
          const box = dlg.querySelector(".ho-update");
          const why = h(`<p class="ho-why"></p>`);
          setText(why, error.message);
          updater = UpdateNow({ onDone: () => { updater.destroy(); updater = null; box.replaceChildren(); box.hidden = true; } });
          box.append(why, updater.el);
          box.hidden = false;
        }
        return;
      }
      err.textContent = error.status === 401 ? "Signed out." : error.message;
      err.hidden = false;
    }
  });
  dlg.addEventListener("close", () => { updater?.destroy(); dlg.remove(); });
  document.body.appendChild(dlg);
  dlg.showModal();
  ask.focus();
}

/* The bot a new side thread starts on ---------------------------------- */

/**
 * The chip in the "New side thread" sheet: the harness and model the side
 * thread starts on. Until a pick it is the chat's own, and the side thread
 * carries the conversation on as it is. A pick of another model or harness
 * is `choice()`: { backend, model, name, effort, account }; the same as the
 * chat reads as no pick (null). `onChange()` runs after each pick.
 */
export function threadBotChip({ agent, onChange }) {
  const el = h(CHIP);
  let choice = null;
  const paint = () => {
    const a = agent();
    const shown = choice || (a && { backend: a.backend, name: rowFor(a.backend, a.model)?.label ?? a.modelName, effort: a.effort });
    paintChip(el, shown ? { backend: shown.backend, name: shown.name, effort: shown.effort } : { backend: null, name: "Choose model" });
    const label = shown ? modelText(shown.backend, shown.name, shown.effort) : "no model";
    el.setAttribute("aria-label", `This side thread starts on ${label}. Change`);
    el.title = choice ? `Starts on ${label}` : `Same as this chat: ${label}`;
  };
  el.addEventListener("click", () => openThreadBotPicker({
    agent, choice,
    onPick: (next) => { choice = next; paint(); onChange?.(); },
  }));
  paint();
  if (!modelsFresh) loadModels().then(paint).catch(() => {});
  return { el, choice: () => choice };
}

function openThreadBotPicker({ agent, choice, onPick }) {
  const source = agent();
  const sheet = modelSheet({ title: "Model for this side thread", use: "Use this model" });
  const { dlg, errEl, tabsEl, accountEl, modelsEl, effortWrap, effortsEl, useBtn, note } = sheet;
  let data = modelsCache;
  const own = { backend: source.backend, model: source.model };
  let pick = choice ? { backend: choice.backend, model: choice.model } : { ...own };
  let effort = (choice ? choice.effort : source.effort) || null;
  const picked = choice ? { [choice.backend]: choice.account } : { [source.backend]: source.account ?? MAIN };
  const accountFor = (b) => picked[b] ?? availableDefault(b);
  let tab = pick.backend;
  let revealed = false;
  const search = modelSearch(dlg, modelsEl, () => render());
  const showTab = (id) => { tab = id; revealed = false; search.tab(); render(); };
  // As the chat's own sheet lists them: its harness is led by the model the
  // chat runs on when the list does not have it.
  const sections = () => harnessesOf(data).map((harness) => {
    if (harness.id !== own.backend || !own.model || harness.models.some((o) => matchesModel(o, own.model))) return { harness, models: harness.models };
    return { harness, models: [{ value: own.model, label: source.modelName, detail: "", efforts: [] }, ...harness.models] };
  });
  const rowOf = (p) => sections().find((x) => x.harness.id === p.backend)?.models.find((o) => matchesModel(o, p.model)) || null;
  // What the pick asks for, or null when it is the chat's own model, effort and account.
  const asked = () => {
    const row = rowOf(pick);
    if (!row) return null;
    const eff = effortFor(row, effort, pick.model);
    const request = modelRequest(row, eff);
    const account = accountFor(pick.backend);
    const same = pick.backend === own.backend && request.model === own.model
      && (request.effort ?? "auto") === (source.effort || "auto") && account === (source.account ?? MAIN);
    return { same, row, eff, to: { backend: pick.backend, model: request.model, name: request.name, effort: request.effort === "auto" ? null : request.effort ?? null, account } };
  };
  function render() {
    if (!data) return;
    const all = sections();
    const section = all.find((x) => x.harness.id === tab) || all[0];
    const row = rowOf(pick);
    if (section) {
      tab = section.harness.id;
      paintTabs(tabsEl, all.map((x) => x.harness), { tab, onTab: showTab });
      paintAccounts(accountEl, section.harness, { selected: accountFor(tab), model: pick.backend === section.harness.id ? pick.model : null, onPick: (id) => { picked[section.harness.id] = id; render(); } });
      search.paint(section.harness, section.models.length);
      paintModels(modelsEl, section, {
        selected: { ...pick, model: row?.value }, current: { backend: own.backend, model: rowOf(own)?.value ?? own.model },
        account: accountOf(section.harness.id, accountFor(tab)),
        onPick: (backendId, model) => {
          if (backendId !== pick.backend || model !== row?.value) {
            const destination = rowOf({ backend: backendId, model });
            pick = { backend: backendId, model: destination?.variants?.medium?.value ?? model };
          }
          render();
        }, reveal: !revealed, query: search.query(),
      });
    } else paintNoModels(tabsEl, accountEl, modelsEl);
    revealed = true;
    sheet.painted();
    const want = asked();
    const dial = paintEfforts(effortWrap, effortsEl, { row, effort: want?.eff, onPick: (v) => { effort = v; render(); } });
    const acct = want && accountOf(pick.backend, want.to.account);
    const blocked = want && !want.same
      ? accountRefusal(pick.backend, want.to.account, want.to.model) || (acct ? poolRefusal(acct, want.to.model) : "")
      : "";
    const moving = pick.backend !== own.backend;
    setText(note, blocked
      || (!want || want.same ? "The side thread carries this conversation on, on the same model."
        : moving ? `${harnessLabel(pick.backend)} starts from a summary of this conversation, in a copy of its files.`
        : "The side thread carries this conversation on, on this model."));
    note.classList.toggle("mp-blocked", Boolean(blocked));
    useBtn.disabled = !want || Boolean(blocked);
    setText(useBtn, !want ? "Use this model" : want.same ? "Same as this chat" : `Start on ${modelText(pick.backend, want.row.label, dial ? want.eff : null)}`);
  }
  useBtn.addEventListener("click", () => {
    const want = asked();
    if (!want) return;
    onPick(want.same ? null : want.to);
    dlg.close();
  });
  sheet.open();
  render();
  loadModels({ refresh: true }).then((res) => { data = res; errEl.hidden = true; render(); })
    .catch((err) => showListError(errEl, modelsEl, err, !!data));
}
