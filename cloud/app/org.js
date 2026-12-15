// Settings, organizations and integrations.
// - Settings is a screen (/app/settings): account facts, the org switcher
//   (personal or an org), that org's members and invite links, and the Slack
//   connection for whichever is selected.
// - /app/join/<token> previews and accepts an org invite.
// - /app/link/slack/<code> binds a Slack user (from `/rudder link`) to this account.
import { h, icon, setText, copyText } from "/app/render.js";
import { app, api, ls, PLATFORM, rel, confirmDialog, openSheet, openExternal, showError, toast, track } from "/app/core.js";
import { DOWNLOAD_MAC_URL, openTour } from "/app/tutorial.js";
import { dropdown } from "/app/select.js";
import { planUsageShown, setPlanUsageShown } from "/app/agent-stats.js";
import { TailscaleCard } from "/app/tailscale-step.js";
import { UpdateNow } from "/app/home-update.js";
import { NotificationsCard, refreshNotificationStatus } from "/app/notifications.js";
import { SpendDashboardCard } from "/app/spend-panel.js";
import { ReleasesCard } from "/app/releases.js";
import { FleetHealthCard } from "/app/fleet-health.js";
import { WrappedCard } from "/app/wrapped.js";

const ROLE_LABEL = { admin: "Admin", member: "Member" };
const SCOPE_KEY = "rudder.org";
const PENDING_KEY = "rudder.pendingLink";

const SLACK_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M9 3.5v7M15 13.5v7M3.5 15h7M13.5 9h7"/><path d="M9 14.5v6M15 3.5v6M3.5 9h6M14.5 15h6"/></svg>';

/** The selected owner scope: an org id, or "" for personal. */
export function currentScope() {
  const id = ls.get(SCOPE_KEY) || "";
  const orgs = app.store?.state?.orgs;
  if (id && Array.isArray(orgs) && !orgs.some((o) => o.id === id)) return "";
  return id;
}
function setScope(id) { ls.set(SCOPE_KEY, id || ""); app.onScopeChange?.(); }
const scopeQuery = (org) => (org ? `?org=${encodeURIComponent(org)}` : "");
const scopeBody = (org) => (org ? { org } : {});

/* Links that need a signed-in account first -------------------------- */

/** Remember a join / Slack link opened while signed out; it reopens after sign-in. */
export function rememberPendingLink(path) { ls.set(PENDING_KEY, { path, at: Date.now() }); }
export function takePendingLink() {
  const p = ls.get(PENDING_KEY);
  ls.set(PENDING_KEY, null);
  return p && Date.now() - p.at < 60 * 60_000 ? p.path : null;
}

/* Integrations cache ------------------------------------------------- */

const integrationsCache = new Map(); // scope -> { at, data }
async function loadIntegrations(org, force = false) {
  const hit = integrationsCache.get(org);
  if (!force && hit && Date.now() - hit.at < 60_000) return hit.data;
  const data = await api(`/api/app/integrations${scopeQuery(org)}`);
  integrationsCache.set(org, { at: Date.now(), data });
  return data;
}

/* Shared bits -------------------------------------------------------- */

export function screenShell(title, { back = "/app" } = {}) {
  const el = h(`<section class="screen settings-screen">
    <header class="topbar">
      <a class="icon-btn back" aria-label="Back">${icon("back")}</a>
      <div class="titles"><div class="title"></div></div>
    </header>
    <div class="scroller"><div class="set-body"></div></div></section>`);
  setText(el.querySelector(".title"), title);
  const backEl = el.querySelector(".back");
  backEl.href = back;
  backEl.addEventListener("click", (e) => { e.preventDefault(); app.goBack?.(back); });
  const bar = el.querySelector(".topbar");
  const scroller = el.querySelector(".scroller");
  scroller.addEventListener("scroll", () => bar.classList.toggle("scrolled", scroller.scrollTop > 2), { passive: true });
  return { el, body: el.querySelector(".set-body") };
}

export function section(title, { count } = {}) {
  const sec = h(`<div class="section"><div class="section-head"><h2></h2><span class="count"></span></div><div class="sec-body"></div></div>`);
  setText(sec.querySelector("h2"), title);
  if (count != null) setText(sec.querySelector(".count"), String(count));
  return { el: sec, body: sec.querySelector(".sec-body"), setCount: (n) => setText(sec.querySelector(".count"), n == null ? "" : String(n)) };
}

export function initials(s) {
  const t = String(s || "?").trim();
  const parts = t.split(/[\s@._-]+/).filter(Boolean);
  return ((parts[0]?.[0] || "?") + (parts.length > 1 ? parts[1][0] : "")).toUpperCase();
}

export function note(text, cls = "") {
  const n = h(`<div class="repo-note ${cls}"></div>`);
  n.textContent = text;
  return n;
}

/* Settings ----------------------------------------------------------- */

const PROVIDER_NAME = { slack: "Slack" };
// What the OAuth callbacks put in ?error= (with &provider=).
function oauthErrorText(code, provider) {
  const p = PROVIDER_NAME[provider] || "The integration";
  switch (code) {
    case "cancelled": return `${p} was not connected: you cancelled.`;
    case "denied": return `${p} was not connected: access was declined.`;
    case "bad_state": return `That ${p} sign-in expired. Try Connect again.`;
    case "no_code": return `${p} did not finish signing in. Try Connect again.`;
    case "forbidden": return `Only an admin of this organization can connect ${p}.`;
    case "exchange_failed": return `${p} could not be reached to finish connecting. Try again in a minute.`;
    case "not_configured": return `${p} is not set up on this server yet.`;
    default: return `${p} was not connected (${code}).`;
  }
}

// A tiny Rudder window for the Appearance cards: the sidebar with the open
// chat, a reply and the composer. data-theme scopes the real theme tokens
// (styles.css) to it, so it is drawn in that theme whatever the page uses.
function lookWindow(theme) {
  return h(`<svg class="look-win" data-theme="${theme}" viewBox="0 0 160 104" aria-hidden="true">
    <rect class="lw-main" width="160" height="104"/><rect class="lw-side" width="50" height="104"/><path class="lw-edge" d="M50.5 0V104"/>
    <circle class="lw-r" cx="9" cy="9" r="2.4"/><circle class="lw-y" cx="16" cy="9" r="2.4"/><circle class="lw-g" cx="23" cy="9" r="2.4"/>
    <rect class="lw-on" x="5" y="19" width="40" height="11" rx="3.5"/><circle class="lw-accent" cx="11" cy="24.5" r="2"/><rect class="lw-ink" x="16" y="23" width="23" height="3" rx="1.5"/>
    <rect class="lw-faint" x="10" y="38" width="30" height="3" rx="1.5"/><rect class="lw-faint" x="10" y="48" width="24" height="3" rx="1.5"/><rect class="lw-faint" x="10" y="58" width="27" height="3" rx="1.5"/>
    <rect class="lw-bubble" x="96" y="12" width="54" height="12" rx="6"/>
    <rect class="lw-text" x="60" y="34" width="86" height="3.5" rx="1.75"/><rect class="lw-text" x="60" y="42" width="78" height="3.5" rx="1.75"/><rect class="lw-text" x="60" y="50" width="50" height="3.5" rx="1.75"/>
    <rect class="lw-input" x="58.5" y="80.5" width="93" height="15" rx="7.5"/><circle class="lw-accent" cx="144" cy="88" r="4.5"/>
  </svg>`);
}

export function SettingsScreen() {
  const { el, body } = screenShell("Settings");
  // Back from an OAuth round trip: say whether it worked, once.
  const params = new URLSearchParams(location.search);
  const connected = params.get("connected");
  const connectError = params.get("error");
  if (connected || connectError) {
    history.replaceState(history.state, "", "/app/settings");
    // The callback names the org it connected for: show that org's cards.
    const forOrg = params.get("org");
    if (forOrg) setScope(forOrg);
    integrationsCache.clear();
    const name = PROVIDER_NAME[connected] || "";
    if (name) toast(`${name} connected`);
    else if (connectError) toast(oauthErrorText(connectError, params.get("provider")), { error: true });
  }

  // A newer Rudder for the cloud machine, first on the page while Cloud offers
  // one (home.updateTo) or one is on its way. Update now is the same update as
  // Alt+r in the machine's terminal dashboard (home-update.js). Once shown it
  // stays, so its last line says how the update ended.
  const updateSec = section("Update");
  updateSec.el.hidden = true;
  const updateCard = h(`<div class="card set-update"><div class="su-title"></div><div class="su-sub"></div></div>`);
  updateSec.body.appendChild(updateCard);
  let updateNow = null;
  const account = section("Account");
  // Rudder's own admins: what every surface runs now (releases.js). Shown once
  // the app state says this account is an admin.
  const releasesSec = section("Production releases");
  releasesSec.el.hidden = true;
  let releasesCard = null;
  const fleetSec = section("Fleet autonomy");
  fleetSec.el.hidden = true;
  const rsiSec = section("Self-RSI");
  rsiSec.el.hidden = true;
  let fleetCard = null;
  const paintReleases = () => {
    if (!app.store?.state?.admin) return;
    if (!releasesCard) {
      releasesCard = ReleasesCard();
      releasesSec.body.appendChild(releasesCard.el);
      releasesSec.el.hidden = false;
    }
    if (!fleetCard) {
      fleetCard = FleetHealthCard();
      fleetSec.body.appendChild(fleetCard.el);
      fleetSec.el.hidden = false;
      rsiSec.body.appendChild(fleetCard.rsi);
      rsiSec.el.hidden = false;
    }
  };
  // Appearance: this device follows the system, or stays light or dark (theme.js).
  // Each choice is a card with a small drawing of the app in that theme.
  const look = section("Appearance");
  const LOOKS = [["system", "System"], ["light", "Light"], ["dark", "Dark"]];
  const lookPick = h(`<div class="look-pick" role="radiogroup" aria-label="Appearance"></div>`);
  for (const [value, label] of LOOKS) {
    const b = h(`<button type="button" role="radio" class="look-opt"><span class="look-card"></span><span class="look-name"></span></button>`);
    b.dataset.value = value;
    const card = b.querySelector(".look-card");
    if (value === "system") card.append(lookWindow("light"), lookWindow("dark"));
    else card.append(lookWindow(value));
    setText(b.querySelector(".look-name"), label);
    b.addEventListener("click", () => pickLook(value));
    lookPick.appendChild(b);
  }
  const paintLook = () => {
    for (const b of lookPick.children) {
      const on = b.dataset.value === window.RudderTheme.get();
      b.setAttribute("aria-checked", String(on));
      b.tabIndex = on ? 0 : -1;
    }
  };
  const pickLook = (value) => { window.RudderTheme.set(value); paintLook(); };
  // A radio group: Tab lands on the chosen card, arrow keys move the choice.
  lookPick.addEventListener("keydown", (e) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    if (!step) return;
    e.preventDefault();
    const at = LOOKS.findIndex(([v]) => v === window.RudderTheme.get());
    const next = (at + step + LOOKS.length) % LOOKS.length;
    pickLook(LOOKS[next][0]);
    lookPick.children[next].focus();
  });
  paintLook();
  // The plan usage meter (agent-stats.js), shown or hidden on this device.
  const usageRow = h(`<button type="button" class="card set-switch" role="switch">
    <span class="ss-text"><span class="ss-name">Plan usage meter</span><span class="ss-sub">How much of your Claude and Codex plans is used</span></span>
    <span class="ss-track" aria-hidden="true"><span class="ss-knob"></span></span>
  </button>`);
  const paintUsage = () => usageRow.setAttribute("aria-checked", String(planUsageShown()));
  usageRow.addEventListener("click", () => { setPlanUsageShown(!planUsageShown()); paintUsage(); });
  paintUsage();
  look.body.append(lookPick, usageRow);
  // Notifications across Mac, iPhone, and browser.
  const notifSec = section("Notifications");
  const notifCard = NotificationsCard();
  notifSec.body.appendChild(notifCard.el);
  const bellSvg = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>`;
  const monitorsBtn = h(`<button type="button" class="btn block set-mcp">${bellSvg}<span>Notifications &amp; Monitors</span><span class="chev">${icon("chevron")}</span></button>`);
  monitorsBtn.addEventListener("click", () => app.openMonitors?.("inbox"));
  notifSec.body.appendChild(monitorsBtn);

  // Usage & Spend: subscriptions paying vs API-equivalent token value across models and accounts.
  const spendSec = section("Usage & Spend");
  spendSec.el.id = "spend";
  const spendCard = SpendDashboardCard();
  spendSec.body.appendChild(spendCard.el);

  // Claude Code and Codex on the cloud machine: sign in, or switch accounts.
  const agentsSec = section("Agents");
  const agentsCard = app.accountsCard?.();
  if (agentsCard) agentsSec.body.appendChild(agentsCard.el);
  // MCP servers for every agent on the machine (mcp-panel.js), as /mcp opens it.
  const mcpBtn = h(`<button type="button" class="btn block set-mcp">${icon("server")}<span>MCP servers</span><span class="chev">${icon("chevron")}</span></button>`);
  mcpBtn.addEventListener("click", () => app.openMcp?.());
  agentsSec.body.appendChild(mcpBtn);
  // Tailscale on the cloud machine: connect, or disconnect (tailscale-step.js).
  const tailscaleSec = section("Tailscale");
  const tailscaleCard = TailscaleCard();
  tailscaleSec.body.appendChild(tailscaleCard.el);
  const scopeSec = section("Workspace");
  const orgSec = section("Organization");
  const intSec = section("Integrations");
  const more = h(`<div class="section set-foot"></div>`);
  // Your Wrapped: the year with your agents, full screen (wrapped.js).
  const wrappedSec = h(`<div class="section set-wrapped"></div>`);
  wrappedSec.appendChild(WrappedCard().el);
  body.append(updateSec.el, wrappedSec, account.el, releasesSec.el, fleetSec.el, rsiSec.el, look.el, notifSec.el, spendSec.el, agentsSec.el, tailscaleSec.el, scopeSec.el, orgSec.el, intSec.el, more);
  if (location.hash === "#spend") {
    requestAnimationFrame(() => spendSec.el.scrollIntoView({ behavior: "smooth", block: "start" }));
  }

  // Account: who, where the agents run, sign-in helpers.
  const kvs = h(`<div class="card set-kvs"></div>`);
  const acts = h(`<div class="set-acts"></div>`);
  account.body.append(kvs, acts);
  const addAct = (ic, label, fn, cls = "") => {
    const b = h(`<button type="button" class="btn ${cls}">${ic.startsWith("<svg") ? ic : icon(ic)}<span></span></button>`);
    setText(b.querySelector("span"), label);
    b.addEventListener("click", fn);
    acts.appendChild(b);
    return b;
  };
  addAct("server", "Machine & Cache", () => app.openMachine?.()).insertAdjacentHTML("beforeend", `<span class="chev">${icon("chevron")}</span>`);
  addAct("terminal", "Sign in a computer", () => app.openComputerSignIn?.());
  const ghBtn = addAct("github", "Connect GitHub", () => app.openGithubConnect?.());
  addAct("spark", "Show the tour", () => openTour({ again: true }));
  if (!PLATFORM) {
    addAct("down", "Get the Mac app", () => { track("download_mac_clicked", { from: "settings" }); openExternal(DOWNLOAD_MAC_URL); });
  }

  const signOutBtn = h(`<button type="button" class="btn block danger">Sign out</button>`);
  signOutBtn.addEventListener("click", () => app.signOut?.());
  more.appendChild(signOutBtn);
  const deleteBtn = h(`<button type="button" class="btn block danger">Delete account</button>`);
  deleteBtn.addEventListener("click", () => app.deleteAccount?.());
  more.appendChild(deleteBtn);

  function paintAccount() {
    const s = app.store?.state || {};
    const home = s.home;
    agentsCard?.update(home);
    tailscaleCard.update(home);
    if (!updateNow && (home?.updateTo || home?.updating)) {
      updateNow = UpdateNow({ state: s, onDone: () => void app.refreshState?.() });
      updateCard.appendChild(updateNow.el);
      updateSec.el.hidden = false;
    } else {
      updateNow?.update(s);
    }
    if (updateNow) {
      setText(updateCard.querySelector(".su-title"), home?.updateTo ? `Rudder ${home.updateTo} is ready` : "Updating your cloud machine");
      setText(updateCard.querySelector(".su-sub"), home?.version ? `Your cloud machine runs Rudder ${home.version}.` : "");
    }
    const rows = [["Account", s.email || "Signed in"], ["Cloud machine", home ? app.machineLabel?.(home)?.label || home.status : "None"]];
    if (home?.version) rows.push(["Rudder", home.version]);
    const gh = app.githubState?.(s);
    if (gh) rows.push(["GitHub", gh.kind === "ok" ? gh.sub.replace(/^Connected as /, "") : "Not connected"]);
    if (PLATFORM) rows.push(["App", PLATFORM === "mac" ? "Mac" : "iOS"]);
    const sig = JSON.stringify(rows);
    if (kvs.dataset.sig !== sig) {
      kvs.dataset.sig = sig;
      kvs.replaceChildren(...rows.map(([k, v]) => {
        const r = h(`<div class="kv"><span></span><span></span></div>`);
        r.children[0].textContent = k; r.children[1].textContent = v;
        return r;
      }));
    }
    setText(ghBtn.querySelector("span"), gh?.kind === "ok" ? "Reconnect GitHub" : "Connect GitHub");
  }

  // Workspace: personal, or one of your orgs. Integrations follow it.
  let orgs = Array.isArray(app.store?.state?.orgs) ? app.store.state.orgs : null;
  let scope = currentScope();
  const scopeList = h(`<div class="owner-list scope-list" role="radiogroup" aria-label="Workspace"></div>`);
  const newOrgBtn = h(`<button type="button" class="ghost-add">${icon("plus")}<span>Create organization</span></button>`);
  newOrgBtn.addEventListener("click", () => openCreateOrg((org) => { scope = org.id; setScope(scope); loadOrgs(); }));
  scopeSec.body.append(scopeList, newOrgBtn);

  function paintScopes() {
    const list = [{ id: "", name: "Personal", sub: app.store?.state?.email || "Just you" }, ...(orgs || []).map((o) => ({
      id: o.id, name: o.name, sub: `${ROLE_LABEL[o.role] || o.role} · ${o.memberCount || 1} ${o.memberCount === 1 ? "member" : "members"}`,
    }))];
    if (!list.some((x) => x.id === scope)) scope = "";
    scopeList.replaceChildren(...list.map((o) => {
      const b = h(`<button type="button" role="radio" class="owner-opt"><span class="o-av"><span class="org-av"></span></span><span class="o-text"><span class="o-name"></span><span class="o-kind"></span></span><span class="o-radio">${icon("check")}</span></button>`);
      const av = b.querySelector(".org-av");
      if (o.id) setText(av, initials(o.name)); else av.innerHTML = icon("server");
      setText(b.querySelector(".o-name"), o.name);
      setText(b.querySelector(".o-kind"), o.sub);
      b.setAttribute("aria-checked", String(o.id === scope));
      b.addEventListener("click", () => {
        if (scope === o.id) return;
        scope = o.id; setScope(scope);
        paintScopes(); paintOrg(); paintIntegrations();
      });
      return b;
    }));
  }

  async function loadOrgs() {
    try {
      const res = await api("/api/app/orgs");
      orgs = res?.orgs || [];
      if (app.store?.state) app.store.state.orgs = orgs;
    } catch (err) {
      if (err.status === 404) orgs = [];
      else showError(err);
    }
    paintScopes(); paintOrg(); paintIntegrations();
  }

  // Organization: members, roles, invites. Admins manage; members see.
  let detail = null; // { org, role, members, invites }
  let detailFor = null;
  async function loadDetail(id) {
    detailFor = id;
    try {
      const res = await api(`/api/app/orgs/${encodeURIComponent(id)}`);
      if (detailFor !== id) return;
      detail = res;
    } catch (err) {
      if (detailFor !== id) return;
      detail = { error: err.message };
      if (err.status === 404) { scope = ""; setScope(""); loadOrgs(); return; }
    }
    paintOrg();
  }

  function paintOrg() {
    orgSec.el.hidden = !scope;
    if (!scope) return;
    if (detailFor !== scope) { detail = null; orgSec.body.replaceChildren(h(`<div class="sk sk-card" style="height:120px"></div>`)); loadDetail(scope); return; }
    if (!detail) return;
    if (detail.error) { orgSec.body.replaceChildren(note(detail.error, "err")); return; }
    const admin = detail.role === "admin";
    const org = detail.org || {};
    const members = detail.members || [];
    orgSec.setCount(members.length);
    const frag = [];

    // Name (rename for admins)
    const nameRow = h(`<div class="card org-name"><div class="org-av big"></div><div class="on-body"><div class="on-name"></div><div class="on-sub"></div></div></div>`);
    setText(nameRow.querySelector(".org-av"), initials(org.name));
    setText(nameRow.querySelector(".on-name"), org.name || "Organization");
    setText(nameRow.querySelector(".on-sub"), `You're ${admin ? "an admin" : "a member"}${org.createdAt ? ` · created ${rel(org.createdAt)}` : ""}`);
    if (admin) {
      const rename = h(`<button type="button" class="btn small">Rename</button>`);
      rename.addEventListener("click", () => openRenameOrg(org, () => { loadDetail(scope); loadOrgs(); }));
      nameRow.appendChild(rename);
    }
    frag.push(nameRow);

    // Team: what everyone's agents are doing (team.js).
    const teamLink = h(`<a class="card team-link tap" data-link><span class="tl-ic">${icon("users")}</span><span class="tl-text"><span class="tl-name">See your team's agents</span><span class="tl-sub">What each person is running right now. Read only.</span></span>${icon("chevron")}</a>`);
    teamLink.href = `/app/team?org=${encodeURIComponent(scope)}`;
    frag.push(teamLink);

    // Members
    const list = h(`<div class="card members" role="list" aria-label="Members"></div>`);
    for (const m of members) {
      const row = h(`<div class="member" role="listitem"><span class="m-av"></span><span class="m-text"><span class="m-name"></span><span class="m-email"></span></span><span class="m-role"></span></div>`);
      setText(row.querySelector(".m-av"), initials(m.name || m.email));
      setText(row.querySelector(".m-name"), m.name || m.email || m.accountId);
      if (m.you) row.querySelector(".m-name").appendChild(h(`<span class="chip you">You</span>`));
      setText(row.querySelector(".m-email"), m.name && m.email ? m.email : m.joinedAt ? `Joined ${rel(m.joinedAt)}` : "");
      const roleBox = row.querySelector(".m-role");
      if (admin) {
        const sel = h(`<select class="role-select" aria-label="Role"><option value="admin">Admin</option><option value="member">Member</option></select>`);
        sel.value = m.role;
        sel.setAttribute("aria-label", `Role for ${m.name || m.email || "member"}`);
        sel.addEventListener("change", async () => {
          const role = sel.value;
          sel.disabled = true;
          try {
            await api(`/api/app/orgs/${encodeURIComponent(scope)}/members/${encodeURIComponent(m.accountId)}`, { method: "POST", body: { role } });
            toast(`${m.name || m.email || "Member"} is now ${ROLE_LABEL[role].toLowerCase() === "admin" ? "an admin" : "a member"}`);
            loadDetail(scope); loadOrgs();
          } catch (err) { sel.value = m.role; showError(err); }
          finally { sel.disabled = false; }
        });
        roleBox.appendChild(dropdown(sel));
        if (!m.you) {
          const rm = h(`<button type="button" class="icon-btn m-rm">${icon("x")}</button>`);
          rm.setAttribute("aria-label", `Remove ${m.name || m.email || "member"}`);
          rm.title = "Remove from organization";
          rm.addEventListener("click", () => removeMember(m));
          roleBox.appendChild(rm);
        }
      } else {
        roleBox.appendChild(h(`<span class="chip"></span>`));
        setText(roleBox.firstChild, ROLE_LABEL[m.role] || m.role);
      }
      list.appendChild(row);
    }
    frag.push(list);

    // Invites (admins)
    if (admin) {
      const inv = h(`<div class="card invite-card">
        <div class="ic-title">Invite people</div>
        <div class="ic-sub">Make a link and send it however you like. Each link works once and lasts 7 days.</div>
        <form class="invite-form" novalidate>
          <input class="input" type="email" name="email" placeholder="Email (optional)" aria-label="Email (optional, locks the link to this address)" autocapitalize="off" autocorrect="off" spellcheck="false">
          <select class="role-select" name="role" aria-label="Role"><option value="member">Member</option><option value="admin">Admin</option></select>
          <button type="submit" class="btn accent">Create link</button>
        </form>
        <div class="invite-out" hidden><code class="io-url"></code><button type="button" class="btn small io-copy">${icon("copy")}<span>Copy</span></button></div>
      </div>`);
      const form = inv.querySelector("form");
      dropdown(form.role);
      const out = inv.querySelector(".invite-out");
      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        const email = form.email.value.trim();
        if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { toast("That email doesn't look right", { error: true }); return; }
        const btn = form.querySelector("button");
        btn.disabled = true;
        try {
          const res = await api(`/api/app/orgs/${encodeURIComponent(scope)}/invites`, { method: "POST", body: email ? { email, role: form.role.value } : { role: form.role.value } });
          const url = res?.invite?.url || "";
          out.hidden = !url;
          setText(out.querySelector(".io-url"), url);
          out.querySelector(".io-copy").onclick = async () => { if (await copyText(url)) toast("Invite link copied"); };
          if (url && await copyText(url)) toast("Invite link created and copied");
          form.email.value = "";
          const keepOut = out;
          await loadDetail(scope);
          // Repaint keeps the fresh link on screen.
          orgSec.body.querySelector(".invite-card")?.replaceWith(inv);
          keepOut.hidden = !url;
        } catch (err) { showError(err); }
        finally { btn.disabled = false; }
      });
      frag.push(inv);

      const invites = detail.invites || [];
      if (invites.length) {
        const pend = h(`<div class="card members invites" role="list" aria-label="Pending invites"><div class="inv-h">Pending invites</div></div>`);
        for (const i of invites) {
          const row = h(`<div class="member" role="listitem"><span class="m-av">${icon("external")}</span><span class="m-text"><span class="m-name"></span><span class="m-email"></span></span><span class="m-role"><button type="button" class="btn small">Revoke</button></span></div>`);
          setText(row.querySelector(".m-name"), i.email || "Anyone with the link");
          setText(row.querySelector(".m-email"), `${ROLE_LABEL[i.role] || i.role}${i.expiresAt ? ` · expires ${new Date(i.expiresAt).toLocaleDateString(undefined, { month: "short", day: "numeric" })}` : ""}`);
          row.querySelector("button").setAttribute("aria-label", `Revoke invite for ${i.email || "anyone with the link"}`);
          row.querySelector("button").addEventListener("click", async () => {
            try {
              await api(`/api/app/orgs/${encodeURIComponent(scope)}/invites/${encodeURIComponent(i.id)}`, { method: "DELETE" });
              toast("Invite revoked");
              loadDetail(scope);
            } catch (err) { showError(err); }
          });
          pend.appendChild(row);
        }
        frag.push(pend);
      }
    }

    // Leave / delete
    const foot = h(`<div class="org-foot"></div>`);
    const me = members.find((m) => m.you);
    if (me) {
      const leave = h(`<button type="button" class="btn danger">Leave organization</button>`);
      leave.addEventListener("click", () => removeMember(me, { leave: true }));
      foot.appendChild(leave);
    }
    if (admin) {
      const del = h(`<button type="button" class="btn danger">Delete organization</button>`);
      del.addEventListener("click", async () => {
        const ok = await confirmDialog({ title: `Delete ${org.name}?`, body: "Everyone loses access to it, and its Slack connection is removed. This cannot be undone.", confirm: "Delete", danger: true });
        if (!ok) return;
        try {
          await api(`/api/app/orgs/${encodeURIComponent(scope)}`, { method: "DELETE" });
          toast("Organization deleted");
          scope = ""; setScope(""); loadOrgs();
        } catch (err) { showError(err); }
      });
      foot.appendChild(del);
    }
    frag.push(foot);
    orgSec.body.replaceChildren(...frag);
  }

  async function removeMember(m, { leave = false } = {}) {
    const orgName = detail?.org?.name || "this organization";
    const ok = await confirmDialog(leave
      ? { title: `Leave ${orgName}?`, body: "You lose access to its integrations. An admin can invite you back.", confirm: "Leave", danger: true }
      : { title: `Remove ${m.name || m.email || "this member"}?`, body: `They lose access to ${orgName} and its integrations.`, confirm: "Remove", danger: true });
    if (!ok) return;
    try {
      await api(`/api/app/orgs/${encodeURIComponent(scope)}/members/${encodeURIComponent(m.accountId)}`, { method: "DELETE" });
      toast(leave ? `You left ${orgName}` : "Member removed");
      if (leave) { scope = ""; setScope(""); }
      loadOrgs();
      if (!leave) loadDetail(scope);
    } catch (err) { showError(err); }
  }

  // Integrations: Slack for the selected scope.
  let intFor = null;
  async function paintIntegrations(force = false, quiet = false) {
    const org = scope;
    intSec.el.querySelector("h2").textContent = org ? `Integrations · ${orgs?.find((o) => o.id === org)?.name || "Organization"}` : "Integrations · Personal";
    if (intFor !== org || (force && !quiet)) {
      intFor = org;
      intSec.body.replaceChildren(h(`<div class="sk sk-card" style="height:76px"></div>`));
    }
    let data;
    try { data = await loadIntegrations(org, force); }
    catch (err) {
      if (intFor !== org) return;
      intSec.body.replaceChildren(note(err.status === 404 ? "Integrations are not available on this server yet." : err.message, err.status === 404 ? "" : "err"));
      return;
    }
    if (intFor !== org) return;
    const key = JSON.stringify(data);
    if (quiet && key === intShown) return; // nothing moved: keep the cards (and any open select)
    intShown = key;
    intSec.body.replaceChildren(slackCard(org, data));
  }
  let intShown = "";

  function integrationCard({ svg, name, blurb }) {
    const card = h(`<div class="card integ"><div class="in-head"><span class="in-ic"></span><span class="in-text"><span class="in-name"></span><span class="in-sub"></span></span><span class="in-act"></span></div><div class="in-extra" hidden></div></div>`);
    card.querySelector(".in-ic").innerHTML = svg;
    setText(card.querySelector(".in-name"), name);
    setText(card.querySelector(".in-sub"), blurb);
    return card;
  }
  const connectBtn = (provider, org) => {
    const b = h(`<button type="button" class="btn small accent">Connect</button>`);
    b.addEventListener("click", async () => {
      b.disabled = true;
      track("integration_connect_clicked", { provider, scope: org ? "org" : "personal" });
      try {
        const res = await api(`/api/app/integrations/${provider}/start`, { method: "POST", body: scopeBody(org) });
        if (!res?.url) throw new Error("The server returned no sign-in link");
        location.href = res.url;
      } catch (err) { showError(err); b.disabled = false; }
    });
    return b;
  };
  const disconnectBtn = (provider, label, org) => {
    const b = h(`<button type="button" class="btn small">Disconnect</button>`);
    b.addEventListener("click", async () => {
      const ok = await confirmDialog({ title: `Disconnect ${label}?`, body: "Rudder stops posting agent updates to Slack, and /rudder stops working there.", confirm: "Disconnect", danger: true });
      if (!ok) return;
      try {
        await api(`/api/app/integrations/${provider}${scopeQuery(org)}`, { method: "DELETE" });
        toast(`${label} disconnected`);
        paintIntegrations(true);
      } catch (err) { showError(err); }
    });
    return b;
  };
  const noAdmin = (label) => { const s = h(`<span class="in-note"></span>`); setText(s, "An admin connects it"); s.title = `Ask an admin of this organization to connect ${label}`; return s; };

  function slackCard(org, data) {
    const s = data?.slack || {};
    const card = integrationCard({ svg: SLACK_SVG, name: "Slack", blurb: "Agent updates in a channel, and /rudder to start tasks." });
    const act = card.querySelector(".in-act");
    const sub = card.querySelector(".in-sub");
    if (!s.configured) { setText(sub, "Not set up on this server yet"); card.classList.add("off"); return card; }
    if (!s.connected) { act.appendChild(data.canManage ? connectBtn("slack", org) : noAdmin("Slack")); return card; }
    setText(sub, `Connected to ${s.team?.name || "your workspace"}`);
    card.classList.add("on");
    if (data.canManage) act.appendChild(disconnectBtn("slack", "Slack", org));
    const extra = card.querySelector(".in-extra");
    extra.hidden = false;
    const label = h(`<label class="field-label">Post updates to</label>`);
    const sel = h(`<select class="role-select channel-select" aria-label="Slack channel for agent updates"></select>`);
    const id = `ch-${Math.random().toString(36).slice(2, 7)}`;
    sel.id = id; label.htmlFor = id;
    const cur = s.channel;
    sel.appendChild(new Option(cur ? `#${cur.name}` : "Choose a channel", cur?.id || ""));
    sel.disabled = !data.canManage;
    const pick = dropdown(sel);
    let loaded = false;
    const loadChannels = async () => {
      if (loaded) return;
      loaded = true;
      try {
        const res = await api(`/api/app/integrations/slack/channels${scopeQuery(org)}`);
        const chans = res?.channels || [];
        sel.replaceChildren(...(cur ? [] : [new Option("Choose a channel", "")]), ...chans.map((c) => new Option(`#${c.name}`, c.id)));
        if (cur) sel.value = cur.id;
        if (!chans.length) sel.appendChild(new Option("No channels the Rudder app can see", "", false, false));
      } catch (err) { loaded = false; showError(err); }
    };
    if (data.canManage) { pick.addEventListener("focusin", loadChannels); pick.addEventListener("pointerdown", loadChannels); loadChannels(); }
    sel.addEventListener("change", async () => {
      if (!sel.value) return;
      try {
        const res = await api("/api/app/integrations/slack/channel", { method: "POST", body: { ...scopeBody(org), channel: sel.value } });
        toast(`Updates go to #${res?.channel?.name || sel.selectedOptions[0]?.textContent?.replace(/^#/, "")}`);
        integrationsCache.delete(org);
      } catch (err) { showError(err); }
    });
    const hint = h(`<div class="hint">In Slack, type <code>/rudder link</code> once to connect your Slack account.</div>`);
    extra.append(label, pick, hint);
    return card;
  }

  function update() {
    paintAccount();
    paintReleases();
    const fresh = app.store?.state?.orgs;
    if (Array.isArray(fresh) && JSON.stringify(fresh) !== JSON.stringify(orgs)) { orgs = fresh; paintScopes(); }
  }
  paintAccount(); paintReleases(); paintScopes(); paintOrg(); paintIntegrations();
  loadOrgs();
  // A Connect can finish in another window (the Mac app hands OAuth to the
  // default browser), so look again when this one comes back.
  let lastFocus = 0;
  const onFocus = () => {
    if (document.visibilityState === "hidden" || Date.now() - lastFocus < 2000) return;
    lastFocus = Date.now();
    refreshNotificationStatus(false);
    paintIntegrations(true, true);
  };
  window.addEventListener("focus", onFocus);
  document.addEventListener("visibilitychange", onFocus);
  return {
    el,
    update,
    destroy() {
      updateNow?.destroy();
      notifCard.destroy();
      spendCard.destroy();
      releasesCard?.destroy();
      fleetCard?.destroy();
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
    },
  };
}

function openCreateOrg(onCreated) {
  const { body, close } = openSheet({ title: "Create organization", className: "org-sheet" });
  body.append(h(`<form class="org-form" novalidate>
    <label class="field-label" for="org-name">Name</label>
    <input id="org-name" class="input" name="name" placeholder="Acme" maxlength="80" autocomplete="organization" enterkeyhint="go">
    <p class="hint">You'll be its admin. Invite people with a link next; they share its Slack connection.</p>
    <button type="submit" class="btn accent block" disabled>Create</button>
  </form>`));
  const form = body.querySelector("form");
  const btn = form.querySelector("button");
  form.name.addEventListener("input", () => { btn.disabled = !form.name.value.trim(); });
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const name = form.name.value.trim();
    if (!name) return;
    btn.disabled = true;
    try {
      const res = await api("/api/app/orgs", { method: "POST", body: { name } });
      close();
      toast(`Created ${res?.org?.name || name}`);
      if (res?.org) onCreated?.(res.org);
    } catch (err) { showError(err); btn.disabled = false; }
  });
  setTimeout(() => form.name.focus(), 50);
}

function openRenameOrg(org, onDone) {
  const { body, close } = openSheet({ title: "Rename organization", className: "org-sheet" });
  body.append(h(`<form class="org-form" novalidate>
    <label class="field-label" for="org-rename">Name</label>
    <input id="org-rename" class="input" name="name" maxlength="80" enterkeyhint="go">
    <button type="submit" class="btn accent block">Save</button>
  </form>`));
  const form = body.querySelector("form");
  form.name.value = org.name || "";
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const name = form.name.value.trim();
    if (!name) return;
    try {
      await api(`/api/app/orgs/${encodeURIComponent(org.id)}`, { method: "PATCH", body: { name } });
      close(); toast("Renamed"); onDone?.();
    } catch (err) { showError(err); }
  });
  setTimeout(() => form.name.select(), 50);
}

/* Join an org -------------------------------------------------------- */

function centerScreen() {
  const el = h(`<section class="screen"><div class="signin center-card"></div></section>`);
  return { el, box: el.querySelector(".center-card") };
}

export function JoinScreen(token) {
  const { el, box } = centerScreen();
  box.replaceChildren(h(`<div class="ls-wait"><span class="spin"></span><div class="ls-title">Opening your invite…</div></div>`));
  const fail = (title, text) => {
    box.replaceChildren(h(`<div class="cc-icon">${icon("alert")}</div>`), h(`<h1></h1>`), h(`<p></p>`), h(`<div class="actions"><a class="btn primary block" href="/app" data-link>Go to Rudder</a></div>`));
    setText(box.querySelector("h1"), title);
    setText(box.querySelector("p"), text);
  };
  api(`/api/app/invites/${encodeURIComponent(token)}`).then((inv) => {
    const org = inv?.org || {};
    if (inv?.alreadyMember) {
      box.replaceChildren(h(`<div class="cc-icon ok">${icon("check")}</div>`), h(`<h1></h1>`), h(`<p>You're already a member.</p>`), h(`<div class="actions"><a class="btn primary block" href="/app/settings" data-link>Open settings</a></div>`));
      setText(box.querySelector("h1"), org.name || "Organization");
      setScope(org.id);
      return;
    }
    box.replaceChildren(h(`<div class="org-av big">${""}</div>`), h(`<h1></h1>`), h(`<p class="ji-text"></p>`), h(`<p class="ji-lock" hidden></p>`),
      h(`<div class="actions"><button type="button" class="btn accent block ji-accept">Join</button><div class="alt"><a href="/app" data-link>Not now</a></div></div>`));
    setText(box.querySelector(".org-av"), initials(org.name));
    setText(box.querySelector("h1"), `Join ${org.name || "this organization"}`);
    setText(box.querySelector(".ji-text"), `You're invited as ${inv.role === "admin" ? "an admin" : "a member"}${inv.expiresAt ? `. The invite expires ${new Date(inv.expiresAt).toLocaleDateString(undefined, { month: "short", day: "numeric" })}` : ""}.`);
    const me = app.store?.state?.email;
    if (inv.email) {
      const lock = box.querySelector(".ji-lock");
      lock.hidden = false;
      setText(lock, me && me.toLowerCase() !== inv.email.toLowerCase()
        ? `This invite is for ${inv.email}, and you're signed in as ${me}. Sign in with that account to accept it.`
        : `For ${inv.email}.`);
    }
    const accept = box.querySelector(".ji-accept");
    accept.addEventListener("click", async () => {
      accept.disabled = true;
      try {
        const res = await api(`/api/app/invites/${encodeURIComponent(token)}/accept`, { method: "POST", body: {} });
        if (res?.org?.id) setScope(res.org.id);
        toast(`You joined ${res?.org?.name || org.name}`);
        await app.refreshState?.();
        app.navigate?.("/app/settings", { replace: true });
      } catch (err) {
        accept.disabled = false;
        if (err.status === 403) toast(err.message || "This invite is for a different email.", { error: true });
        else if (err.status === 410) fail("This invite has expired", "It was used already or it is more than 7 days old. Ask for a new link.");
        else showError(err);
      }
    });
  }).catch((err) => {
    if (err.status === 401) return;
    if (err.status === 410) fail("This invite has expired", "It was used already or it is more than 7 days old. Ask for a new link.");
    else if (err.status === 404) fail("Invite not found", "Check that you opened the whole link.");
    else fail("Couldn't open the invite", err.message);
  });
  return { el };
}

/* Link Slack --------------------------------------------------------- */

export function SlackLinkScreen(code) {
  const { el, box } = centerScreen();
  const me = app.store?.state?.email;
  const expired = () => {
    box.replaceChildren(h(`<div class="cc-icon">${icon("alert")}</div>`), h(`<h1>This link has expired</h1>`),
      h(`<p>Type <code>/rudder link</code> in Slack for a new one.</p>`),
      h(`<div class="actions"><a class="btn primary block" href="/app" data-link>Go to Rudder</a></div>`));
  };
  box.replaceChildren(h(`<div class="ls-wait"><span class="spin"></span><div class="ls-title">Opening the link…</div></div>`));
  api(`/api/app/link/slack/${encodeURIComponent(code)}`).then((info) => {
    const team = info?.team?.name;
    const who = info?.slackUser;
    box.replaceChildren(h(`<div class="cc-icon">${SLACK_SVG}</div>`), h(`<h1>Link Slack to Rudder</h1>`), h(`<p class="sl-who"></p>`), h(`<p class="sl-text"></p>`),
      h(`<div class="actions"><button type="button" class="btn accent block sl-go">Link my Slack account</button><div class="alt"><a href="/app" data-link>Cancel</a></div></div>`));
    const whoEl = box.querySelector(".sl-who");
    setText(whoEl, [who ? `Slack user ${who}` : null, team ? `in ${team}` : null].filter(Boolean).join(" "));
    whoEl.hidden = !who && !team;
    setText(box.querySelector(".sl-text"), `/rudder in Slack will start tasks and show agents for ${me || "this account"}.`);
    const go = box.querySelector(".sl-go");
    go.addEventListener("click", async () => {
      go.disabled = true;
      try {
        await api(`/api/app/link/slack/${encodeURIComponent(code)}`, { method: "POST", body: {} });
        box.replaceChildren(h(`<div class="cc-icon ok">${icon("check")}</div>`), h(`<h1>Slack is linked</h1>`),
          h(`<p>Try <code>/rudder status</code> in Slack, or <code>/rudder &lt;project&gt; &lt;task&gt;</code> to start an agent.</p>`),
          h(`<div class="actions"><a class="btn primary block" href="/app" data-link>Go to Rudder</a></div>`));
      } catch (err) {
        go.disabled = false;
        if (err.status === 401) return;
        if (err.status === 404 || err.status === 410) return expired();
        const p = box.querySelector(".sl-text");
        p.classList.add("err");
        setText(p, err.message);
      }
    });
  }).catch((err) => {
    if (err.status === 401) return;
    if (err.status === 404 || err.status === 410) return expired();
    box.replaceChildren(h(`<div class="cc-icon">${icon("alert")}</div>`), h(`<h1>Couldn't open the link</h1>`), h(`<p></p>`),
      h(`<div class="actions"><a class="btn primary block" href="/app" data-link>Go to Rudder</a></div>`));
    setText(box.querySelector("p"), err.message);
  });
  return { el };
}
