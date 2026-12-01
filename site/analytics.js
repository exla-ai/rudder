/* Anonymous first-party site analytics for PostHog (and optional cookieless GA4).
 *
 * Zero cookies and zero storage: the distinct_id is random per page load and
 * lives only in memory, so there is nothing to consent to and nothing that
 * follows a person across sites. Events are sent with $process_person_profile:false
 * (anonymous, matching src/analytics.ts). Do Not Track and Global Privacy
 * Control turn it off completely.
 *
 * Captures first-party attribution (utm_source, utm_medium, utm_campaign,
 * utm_content, utm_term, initial_landing_page, initial_referrer_domain),
 * blog-slug -> Mac .dmg download and App Store click funnel events, install
 * command copies, and section read depth. */
(function () {
  if (navigator.doNotTrack === "1" || window.doNotTrack === "1" || navigator.globalPrivacyControl) return;

  var KEY = "phc_mfKRMMfVVkmnVSgijr7bN4ruZ6AagLgT9R3pfK4KfC5L";
  var URL_ = "https://us.i.posthog.com/i/v0/e/";
  var GA_ID = window.RUDDER_GA_MEASUREMENT_ID || document.documentElement.getAttribute("data-ga-id") || "";
  var id = "site-" + Math.random().toString(36).slice(2) + Date.now().toString(36);

  function cleanPath(p) {
    var out = String(p || "/").replace(/\/+$/, "") || "/";
    return out.charAt(0) === "/" ? out.slice(0, 120) : "/";
  }
  function cleanToken(v, max) {
    var s = String(v || "").trim().slice(0, max || 100);
    return /^[A-Za-z0-9._:/-]+$/.test(s) ? s : "";
  }
  function blogSlugFromPath(p) {
    var m = /^\/blog\/([a-z0-9-]+)$/i.exec(cleanPath(p));
    return m && m[1].toLowerCase() !== "rss" ? m[1].toLowerCase() : "";
  }

  var path = cleanPath(location.pathname);
  var params = new URLSearchParams(location.search);

  var utm = {};
  ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term"].forEach(function (k) {
    var v = params.get(k);
    if (v) utm[k] = v.trim().slice(0, 100);
  });

  var externalRef = "";
  var sameHostRefPath = "";
  try {
    if (document.referrer) {
      var r = new URL(document.referrer);
      if (r.host === location.host) {
        sameHostRefPath = cleanPath(r.pathname);
        var refParams = new URLSearchParams(r.search);
        ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term"].forEach(function (k) {
          if (!utm[k] && refParams.get(k)) utm[k] = refParams.get(k).trim().slice(0, 100);
        });
      } else {
        externalRef = r.host.replace(/^www\./, "").slice(0, 80);
      }
    }
  } catch (e) {}

  var paramRef = cleanToken(params.get("ref"), 80);
  var initialReferrerDomain = externalRef || paramRef || "$direct";
  var paramIlp = cleanToken(params.get("ilp"), 120);
  var initialLandingPage = (paramIlp && paramIlp.charAt(0) === "/" ? paramIlp : "") || sameHostRefPath || path;
  var currentBlogSlug = blogSlugFromPath(path);
  var attributedBlogSlug = currentBlogSlug || cleanToken(params.get("blog"), 80) || blogSlugFromPath(sameHostRefPath);
  var pageType = currentBlogSlug ? "blog_post" : path === "/blog" ? "blog_index" : path.indexOf("/docs") === 0 ? "docs" : path.indexOf("/guides") === 0 ? "guides" : path === "/" ? "home" : "landing";
  var pageSlug = path === "/" ? "home" : path.replace(/^\/+/, "").replace(/[^a-z0-9-]+/gi, "-").toLowerCase().slice(0, 52);

  // Optional cookieless GA4 measurement alongside PostHog when GA_ID is set.
  if (GA_ID && !window.gtag) {
    window.dataLayer = window.dataLayer || [];
    window.gtag = function () { window.dataLayer.push(arguments); };
    window.gtag("js", new Date());
    window.gtag("config", GA_ID, {
      send_page_view: false,
      client_storage: "none",
      client_id: id,
      anonymize_ip: true
    });
    var gs = document.createElement("script");
    gs.async = true;
    gs.src = "https://www.googletagmanager.com/gtag/js?id=" + encodeURIComponent(GA_ID);
    document.head.appendChild(gs);
  }

  function sendGa(event, props) {
    if (typeof window.gtag !== "function") return;
    var gaName = event === "$pageview" ? "page_view" : event;
    var gp = {
      transport_type: "beacon",
      page_path: path,
      page_location: location.origin + path,
      page_title: document.title.slice(0, 120),
      initial_landing_page: initialLandingPage,
      initial_referrer_domain: initialReferrerDomain
    };
    if (attributedBlogSlug) gp.blog_slug = attributedBlogSlug;
    for (var uk in utm) gp[uk] = utm[uk];
    for (var pk in props || {}) {
      if (pk.charAt(0) !== "$") gp[pk] = props[pk];
    }
    try { window.gtag("event", gaName, gp); } catch (e) {}
  }

  function send(event, props) {
    var p = {
      $process_person_profile: false,
      $lib: "rudder-site",
      source: "site",
      host: location.host,
      path: path,
      page_type: pageType,
      $current_url: location.origin + path,
      initial_landing_page: initialLandingPage,
      initial_referrer_domain: initialReferrerDomain
    };
    if (attributedBlogSlug) p.blog_slug = attributedBlogSlug;
    for (var k in utm) p[k] = utm[k];
    for (var k2 in props || {}) p[k2] = props[k2];
    var body = JSON.stringify({
      api_key: KEY,
      event: event,
      distinct_id: id,
      properties: p,
      timestamp: new Date().toISOString()
    });
    // text/plain avoids CORS preflight, and sendBeacon survives navigation.
    var sent = false;
    try {
      if (navigator.sendBeacon && navigator.sendBeacon(URL_, new Blob([body], { type: "text/plain" }))) sent = true;
    } catch (e) {}
    if (!sent) {
      try { fetch(URL_, { method: "POST", body: body, keepalive: true, mode: "no-cors" }); } catch (e) {}
    }
    sendGa(event, props);
  }
  window.rudderSiteTrack = send;

  send("$pageview", {
    title: document.title.slice(0, 120),
    $referring_domain: initialReferrerDomain,
    screen_width: window.innerWidth
  });

  // Links that matter, named by intent rather than raw URL.
  function target(href) {
    var u;
    try { u = new URL(href, location.href); } catch (e) { return null; }
    var same = u.host === location.host;
    if (same && (u.pathname === "/app" || u.pathname.indexOf("/app/") === 0 || u.pathname === "/login")) return "get_started";
    if (same && u.pathname.indexOf("/download/mac") === 0) return "download_mac";
    if (same && u.pathname.indexOf("/blog") === 0) return "blog";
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
    var s = el.closest("section[id], article[id], header, footer, nav, aside");
    return s ? (s.id || s.tagName.toLowerCase()) : "page";
  }

  function decorateMacDownload(el, section) {
    var u;
    try { u = new URL(el.getAttribute("href"), location.href); } catch (e) { return; }
    if (u.host !== location.host || u.pathname !== "/download/mac") return;
    if (!u.searchParams.get("from")) u.searchParams.set("from", (pageSlug + "-" + section).slice(0, 60));
    if (initialReferrerDomain !== "$direct" && !u.searchParams.get("ref")) {
      u.searchParams.set("ref", initialReferrerDomain.slice(0, 60));
    }
    if (initialLandingPage && !u.searchParams.get("ilp")) {
      u.searchParams.set("ilp", initialLandingPage.slice(0, 80));
    }
    if (attributedBlogSlug && !u.searchParams.get("blog")) {
      u.searchParams.set("blog", attributedBlogSlug.slice(0, 60));
    }
    for (var k in utm) {
      if (!u.searchParams.get(k)) u.searchParams.set(k, utm[k]);
    }
    el.setAttribute("href", u.pathname + u.search);
  }

  document.addEventListener("click", function (e) {
    var el = e.target.closest && e.target.closest("a[href], [data-copy]");
    if (!el) return;
    var sec = sectionOf(el);
    if (el.hasAttribute("data-copy")) {
      return send("site_install_copied", {
        section: sec,
        initial_referrer: initialReferrerDomain,
        funnel_source: attributedBlogSlug ? "blog" : pageType
      });
    }
    var href = el.getAttribute("href");
    var t = target(href);
    if (t === "download_mac") decorateMacDownload(el, sec);
    if (!t) return;
    var label = (el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 48);
    var destBlog = t === "blog" ? blogSlugFromPath(new URL(href, location.href).pathname) : "";
    var baseProps = {
      target: t,
      section: sec,
      initial_referrer: initialReferrerDomain,
      label: label
    };
    if (destBlog) baseProps.destination_blog_slug = destBlog;
    send("site_click", baseProps);

    if (t === "download_mac") {
      send("mac_dmg_download_clicked", {
        section: sec,
        funnel_source: attributedBlogSlug ? "blog" : pageType,
        label: label
      });
    } else if (t === "app_store") {
      send("app_store_clicked", {
        app_id: "6839510068",
        section: sec,
        funnel_source: attributedBlogSlug ? "blog" : pageType,
        label: label
      });
    }

    if (attributedBlogSlug && (t === "download_mac" || t === "app_store" || t === "get_started")) {
      send("blog_conversion_clicked", {
        blog_slug: attributedBlogSlug,
        conversion_target: t,
        section: sec
      });
    }
  }, true);

  // Sections seen, once each per page load: measures how far readers scroll.
  if ("IntersectionObserver" in window) {
    var seen = {};
    var io = new IntersectionObserver(function (es) {
      es.forEach(function (entry) {
        var s = entry.target.id;
        if (entry.isIntersecting && s && !seen[s]) {
          seen[s] = 1;
          io.unobserve(entry.target);
          send("site_section_viewed", { section: s });
        }
      });
    }, { threshold: 0.35 });
    document.querySelectorAll("main section[id], article section[id]").forEach(function (s) {
      io.observe(s);
    });
  }
})();
