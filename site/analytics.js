/* Anonymous site analytics, in the same PostHog project as the CLI and the app.
 *
 * No cookies and no storage: the id is random per page load and lives in
 * memory, so there is nothing to consent to and nothing that follows a person
 * around. Events are sent with $process_person_profile:false (anonymous, like
 * src/analytics.ts). Do Not Track and Global Privacy Control turn it off.
 *
 * What is sent: page views (path, referrer domain, utm tags, screen width),
 * clicks on the links that matter (Get started, Download for Mac, App Store,
 * docs, GitHub, npm), install-line copies, and which sections were seen.
 * Never query strings other than utm_*, never anything typed. */
(function () {
  if (navigator.doNotTrack === "1" || window.doNotTrack === "1" || navigator.globalPrivacyControl) return;

  var KEY = "phc_mfKRMMfVVkmnVSgijr7bN4ruZ6AagLgT9R3pfK4KfC5L";
  var URL_ = "https://us.i.posthog.com/i/v0/e/";
  var id = "site-" + Math.random().toString(36).slice(2) + Date.now().toString(36);
  var path = location.pathname.replace(/\/+$/, "") || "/";

  var utm = {};
  new URLSearchParams(location.search).forEach(function (v, k) {
    if (/^utm_(source|medium|campaign|content|term)$/.test(k)) utm[k] = v.slice(0, 100);
  });

  function send(event, props) {
    var p = { $process_person_profile: false, $lib: "rudder-site", source: "site", host: location.host, path: path, $current_url: location.origin + path };
    for (var k in utm) p[k] = utm[k];
    for (var k2 in props || {}) p[k2] = props[k2];
    var body = JSON.stringify({ api_key: KEY, event: event, distinct_id: id, properties: p, timestamp: new Date().toISOString() });
    // text/plain keeps it a simple request (no CORS preflight), and a beacon
    // still goes out when the click navigates away.
    try {
      if (navigator.sendBeacon && navigator.sendBeacon(URL_, new Blob([body], { type: "text/plain" }))) return;
    } catch (e) {}
    try { fetch(URL_, { method: "POST", body: body, keepalive: true, mode: "no-cors" }); } catch (e) {}
  }
  window.rudderSiteTrack = send;

  var ref = "";
  try { if (document.referrer) { var r = new URL(document.referrer); if (r.host !== location.host) ref = r.host.replace(/^www\./, ""); } } catch (e) {}
  var pageSlug = path === "/" ? "home" : path.replace(/^\/+/, "").replace(/[^a-z0-9-]+/gi, "-").toLowerCase().slice(0, 44);
  send("$pageview", { title: document.title.slice(0, 120), $referring_domain: ref || "$direct", screen_width: window.innerWidth });

  // Links that matter, named by what they do rather than by URL.
  function target(href) {
    var u;
    try { u = new URL(href, location.href); } catch (e) { return null; }
    var same = u.host === location.host;
    if (same && (u.pathname === "/app" || u.pathname.indexOf("/app/") === 0 || u.pathname === "/login")) return "get_started";
    if (same && u.pathname.indexOf("/download/mac") === 0) return "download_mac";
    if (same && u.pathname.indexOf("/docs") === 0) return "docs";
    if (same && u.pathname.indexOf("/guides") === 0) return "guides";
    if (same && u.pathname === "/claude-pro-vs-max-calculator") return "calculator";
    if (same && u.pathname === "/setup") return "setup";
    if (u.host === "apps.apple.com") return "app_store";
    if (u.host === "github.com") return "github";
    if (u.host === "www.npmjs.com") return "npm";
    if (u.host === "twitter.com" || u.host === "x.com") return "x";
    if (!same) return "external";
    return null;
  }
  function sectionOf(el) {
    var s = el.closest("section[id], article[id], header, footer, nav");
    return s ? (s.id || s.tagName.toLowerCase()) : "page";
  }
  function decorateMacDownload(el, section) {
    var u;
    try { u = new URL(el.getAttribute("href"), location.href); } catch (e) { return; }
    if (u.host !== location.host || u.pathname !== "/download/mac") return;
    if (!u.searchParams.get("from")) u.searchParams.set("from", (pageSlug + "-" + section).slice(0, 60));
    if (ref && !u.searchParams.get("ref")) u.searchParams.set("ref", ref.slice(0, 60));
    for (var k in utm) { if (!u.searchParams.get(k)) u.searchParams.set(k, utm[k]); }
    el.setAttribute("href", u.pathname + u.search);
  }
  document.addEventListener("click", function (e) {
    var el = e.target.closest && e.target.closest("a[href], [data-copy]");
    if (!el) return;
    var sec = sectionOf(el);
    if (el.hasAttribute("data-copy")) return send("site_install_copied", { section: sec, initial_referrer: ref || "$direct" });
    var t = target(el.getAttribute("href"));
    if (t === "download_mac") decorateMacDownload(el, sec);
    if (t) send("site_click", { target: t, section: sec, initial_referrer: ref || "$direct", label: (el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 40) });
  }, true);

  // Sections seen, once each per page load: how far people actually read.
  if ("IntersectionObserver" in window) {
    var seen = {};
    var io = new IntersectionObserver(function (es) {
      es.forEach(function (e) {
        var s = e.target.id;
        if (e.isIntersecting && !seen[s]) { seen[s] = 1; io.unobserve(e.target); send("site_section_viewed", { section: s }); }
      });
    }, { threshold: 0.35 });
    document.querySelectorAll("main section[id]").forEach(function (s) { io.observe(s); });
  }
})();
