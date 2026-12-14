#!/usr/bin/env node
// Emits static HTML for Rudder's comparison pages, technical guides, and /guides hub
// with consistent navigation, JSON-LD (@graph: Organization, BreadcrumbList, TechArticle,
// SoftwareApplication, FAQPage), PostHog download attribution, and Exla footer links.
//
// Run after editing site/scripts/seo-pages-*.mjs:
//   node site/build-seo-pages.mjs

import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { COMPARE_PAGES } from "./scripts/seo-pages-compare.mjs";
import { GUIDE_PAGES, GUIDES_HUB } from "./scripts/seo-pages-guides.mjs";

const siteDir = path.dirname(fileURLToPath(import.meta.url));
const UPDATED = "2026-12-14";

function esc(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function safeJsonLd(obj) {
  return JSON.stringify(obj, null, 2).replace(/</g, "\\u003c");
}

function orgNode() {
  return {
    "@type": "Organization",
    "@id": "https://exla.ai/#organization",
    name: "Exla",
    url: "https://exla.ai",
    logo: "https://rudder.exla.ai/favicon.svg",
    sameAs: [
      "https://libra.exla.ai",
      "https://offstage.cloud",
      "https://rudder.exla.ai",
      "https://github.com/exla-ai/rudder",
      "https://www.npmjs.com/package/@exla/rudder",
    ],
  };
}

function softwareNode(url) {
  return {
    "@type": "SoftwareApplication",
    "@id": "https://rudder.exla.ai/#software",
    name: "Rudder",
    applicationCategory: "DeveloperApplication",
    operatingSystem: "macOS, Linux, iOS, Web",
    url,
    downloadUrl: "https://rudder.exla.ai/download/mac",
    installUrl: "https://apps.apple.com/app/rudder-steer-coding-agents/id6839510068",
    author: { "@id": "https://exla.ai/#organization" },
    offers: {
      "@type": "Offer",
      price: "0",
      priceCurrency: "USD",
      description: "Free local CLI, Mac app, and iPhone app using your existing Claude, ChatGPT, OpenRouter, and Gemini subscriptions.",
    },
  };
}

function sidebarHtml(currentSlug, toc) {
  const link = (href, label, slug) => {
    const cur = slug === currentSlug ? ' aria-current="page"' : "";
    return `          <li><a href="${href}"${cur}>${esc(label)}</a></li>`;
  };
  const tocSection = toc?.length
    ? `\n        <h2>on this page</h2>\n        <ul>\n${toc
        .map(([id, label]) => `          <li><a href="#${id}">${esc(label)}</a></li>`)
        .join("\n")}\n        </ul>`
    : "";

  return `      <nav class="docs-nav" aria-label="Guides and comparisons">
        <h2>tools</h2>
        <ul>
${link("/claude-pro-vs-max-calculator", "Claude Pro vs Max Calculator", "claude-pro-vs-max-calculator")}
        </ul>
        <h2>guides</h2>
        <ul>
${link("/guides", "All guides & comparisons", "guides")}
${GUIDE_PAGES.map((p) => link(`/${p.slug}`, p.navLabel, p.slug)).join("\n")}
        </ul>
        <h2>compare</h2>
        <ul>
${COMPARE_PAGES.map((p) => link(`/${p.slug}`, p.navLabel, p.slug)).join("\n")}
          <li><a href="/blog/rudder-vs-conductor-t3-code-claude-squad-superset">Full 5-tool matrix</a></li>
        </ul>
        <h2>engineering</h2>
        <ul>
          <li><a href="/blog">Engineering blog</a></li>
          <li><a href="/docs">Documentation</a></li>
          <li><a href="/docs/workspaces">jj workspaces</a></li>
          <li><a href="/docs/plans">Plans and the DAG</a></li>
        </ul>${tocSection}
      </nav>`;
}

function headerHtml(active) {
  const cur = (k) => (k === active ? ' aria-current="page"' : "");
  return `    <div class="page">
      <header class="site-head">
        <a class="brand" href="/">
          <img src="/favicon.svg" alt="" />
          <span>Rudder</span>
        </a>
        <nav class="site-nav" aria-label="Primary">
          <a href="/guides"${cur("guides")}>Guides</a>
          <a href="/blog"${cur("blog")}>Blog</a>
          <a href="/claude-pro-vs-max-calculator"${cur("calc")}>Calculator</a>
          <a href="/docs"${cur("docs")}>Docs</a>
          <a href="/download/mac">Mac app</a>
          <a href="/login">Sign in</a>
        </nav>
      </header>
    </div>`;
}

function footerHtml() {
  return `        <footer class="docs-foot">
          <a href="/">Home</a>
          <a href="/guides">Guides</a>
          <a href="/blog">Blog</a>
          <a href="/claude-pro-vs-max-calculator">Calculator</a>
          <a href="/docs">Docs</a>
          <a href="/t3-code-alternative">vs T3 Code</a>
          <a href="/conductor-alternative">vs Conductor</a>
          <a href="/claude-squad-alternative">vs Claude Squad</a>
          <a href="/download/mac">Mac app</a>
          <a href="https://apps.apple.com/app/rudder-steer-coding-agents/id6839510068">iPhone app</a>
          <a href="https://github.com/exla-ai/rudder">GitHub</a>
          <a href="/privacy">Privacy</a>
          <a href="/support">Support</a>
          <div class="docs-foot-exla">
            <span>Also by Exla:</span>
            <a href="https://libra.exla.ai/">Libra Logs</a>
            <span>(customer-grouped production logs &amp; MCP)</span>
            <span>·</span>
            <a href="https://offstage.cloud/">Offstage Cloud</a>
            <span>(on-demand Apple silicon macOS sandboxes &amp; CI)</span>
          </div>
        </footer>`;
}

function renderFaqs(faqs) {
  if (!faqs?.length) return "";
  const items = faqs
    .map(
      (f) => `          <div class="faq-item">
            <h3>${esc(f.q)}</h3>
            <p>${esc(f.a)}</p>
          </div>`
    )
    .join("\n");
  return `
        <h2 id="faq">Frequently asked questions</h2>
        <div class="faq-list">
${items}
        </div>`;
}

function renderArticle(page) {
  const url = `https://rudder.exla.ai/${page.slug}`;
  const graph = [
    orgNode(),
    {
      "@type": "BreadcrumbList",
      itemListElement: [
        { "@type": "ListItem", position: 1, name: "Rudder", item: "https://rudder.exla.ai/" },
        { "@type": "ListItem", position: 2, name: "Guides", item: "https://rudder.exla.ai/guides" },
        { "@type": "ListItem", position: 3, name: page.h1, item: url },
      ],
    },
    {
      "@type": "TechArticle",
      headline: page.h1,
      description: page.description,
      datePublished: UPDATED,
      dateModified: UPDATED,
      author: { "@id": "https://exla.ai/#organization" },
      publisher: { "@id": "https://exla.ai/#organization" },
      mainEntityOfPage: url,
      image: "https://rudder.exla.ai/og.png",
    },
    softwareNode(url),
  ];
  if (page.faqs?.length) {
    graph.push({
      "@type": "FAQPage",
      mainEntity: page.faqs.map((f) => ({
        "@type": "Question",
        name: f.q,
        acceptedAnswer: { "@type": "Answer", text: f.a },
      })),
    });
  }

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${esc(page.title)}</title>
    <meta name="description" content="${esc(page.description)}" />
    <meta name="robots" content="index, follow, max-image-preview:large" />
    <link rel="canonical" href="${url}" />
    <link rel="alternate" type="text/plain" href="https://rudder.exla.ai/llms.txt" title="Rudder for language models" />
    <link rel="alternate" type="application/rss+xml" href="https://rudder.exla.ai/blog/rss.xml" title="Rudder Engineering Blog" />
    <meta name="apple-itunes-app" content="app-id=6839510068" />
    <link rel="icon" href="/favicon.svg" type="image/svg+xml" />
    <link rel="apple-touch-icon" href="/apple-touch-icon.png" />
    <meta property="og:type" content="article" />
    <meta property="og:url" content="${url}" />
    <meta property="og:site_name" content="Rudder" />
    <meta property="og:title" content="${esc(page.ogTitle)}" />
    <meta property="og:description" content="${esc(page.description)}" />
    <meta property="og:image" content="https://rudder.exla.ai/og.png" />
    <meta property="og:image:width" content="1200" />
    <meta property="og:image:height" content="630" />
    <meta name="twitter:card" content="summary_large_image" />
    <meta name="twitter:title" content="${esc(page.ogTitle)}" />
    <meta name="twitter:description" content="${esc(page.description)}" />
    <meta name="twitter:image" content="https://rudder.exla.ai/og.png" />
    <meta name="theme-color" content="#fdfdfd" media="(prefers-color-scheme: light)" />
    <meta name="theme-color" content="#111417" media="(prefers-color-scheme: dark)" />
    <link rel="preconnect" href="https://fonts.googleapis.com" />
    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
    <link
      href="https://fonts.googleapis.com/css2?family=Archivo:wght@400;500;600&family=JetBrains+Mono:wght@400;500&display=swap"
      rel="stylesheet"
    />
    <link rel="stylesheet" href="/docs.css" />
    <script defer src="/analytics.js"></script>
    <script type="application/ld+json">
${safeJsonLd({ "@context": "https://schema.org", "@graph": graph })}
    </script>
  </head>
  <body>
    <a class="skip-link" href="#main">Skip to content</a>
${headerHtml("guides")}

    <div class="docs">
${sidebarHtml(page.slug, page.toc)}

      <main class="docs-main" id="main">
        <h1>${esc(page.h1)}</h1>
        <p class="docs-lede">${esc(page.lede)}</p>
${page.body.trim()}
${renderFaqs(page.faqs)}

        <div class="cta-box">
          <span class="field-label">try rudder</span>
          <strong>${esc(page.ctaTitle)}</strong>
          <p>${esc(page.ctaBody)}</p>
          <div class="cta-actions">
            <a class="cta-btn cta-btn--primary" href="/download/mac?from=${page.slug}">Download Mac app (.dmg)</a>
            <a class="cta-btn" href="https://apps.apple.com/app/rudder-steer-coding-agents/id6839510068">Download iPhone app</a>
            <a class="cta-btn" href="/app">Open in Browser</a>
            <a class="cta-btn" href="/claude-pro-vs-max-calculator">Pro vs Max Calculator</a>
          </div>
        </div>

${footerHtml()}
      </main>
    </div>
  </body>
</html>
`;
}

function renderGuidesHub() {
  const url = "https://rudder.exla.ai/guides";
  const allSpokes = [...GUIDE_PAGES, ...COMPARE_PAGES];
  const graph = [
    orgNode(),
    {
      "@type": "BreadcrumbList",
      itemListElement: [
        { "@type": "ListItem", position: 1, name: "Rudder", item: "https://rudder.exla.ai/" },
        { "@type": "ListItem", position: 2, name: "Guides", item: url },
      ],
    },
    {
      "@type": "CollectionPage",
      name: GUIDES_HUB.h1,
      description: GUIDES_HUB.description,
      url,
      publisher: { "@id": "https://exla.ai/#organization" },
      hasPart: [
        { "@type": "WebApplication", name: "Claude Pro vs Max Calculator", url: "https://rudder.exla.ai/claude-pro-vs-max-calculator" },
        ...allSpokes.map((p) => ({ "@type": "TechArticle", name: p.h1, url: `https://rudder.exla.ai/${p.slug}` })),
      ],
    },
  ];

  const card = (href, kicker, title, desc) => `          <a class="guide-card" href="${href}">
            <span class="kicker">${esc(kicker)}</span>
            <h3>${esc(title)}</h3>
            <p>${esc(desc)}</p>
          </a>`;

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${esc(GUIDES_HUB.title)}</title>
    <meta name="description" content="${esc(GUIDES_HUB.description)}" />
    <meta name="robots" content="index, follow, max-image-preview:large" />
    <link rel="canonical" href="${url}" />
    <link rel="alternate" type="text/plain" href="https://rudder.exla.ai/llms.txt" title="Rudder for language models" />
    <link rel="alternate" type="application/rss+xml" href="https://rudder.exla.ai/blog/rss.xml" title="Rudder Engineering Blog" />
    <meta name="apple-itunes-app" content="app-id=6839510068" />
    <link rel="icon" href="/favicon.svg" type="image/svg+xml" />
    <link rel="apple-touch-icon" href="/apple-touch-icon.png" />
    <meta property="og:type" content="website" />
    <meta property="og:url" content="${url}" />
    <meta property="og:site_name" content="Rudder" />
    <meta property="og:title" content="${esc(GUIDES_HUB.ogTitle)}" />
    <meta property="og:description" content="${esc(GUIDES_HUB.description)}" />
    <meta property="og:image" content="https://rudder.exla.ai/og.png" />
    <meta property="og:image:width" content="1200" />
    <meta property="og:image:height" content="630" />
    <meta name="twitter:card" content="summary_large_image" />
    <meta name="twitter:image" content="https://rudder.exla.ai/og.png" />
    <meta name="theme-color" content="#fdfdfd" media="(prefers-color-scheme: light)" />
    <meta name="theme-color" content="#111417" media="(prefers-color-scheme: dark)" />
    <link rel="preconnect" href="https://fonts.googleapis.com" />
    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
    <link
      href="https://fonts.googleapis.com/css2?family=Archivo:wght@400;500;600&family=JetBrains+Mono:wght@400;500&display=swap"
      rel="stylesheet"
    />
    <link rel="stylesheet" href="/docs.css" />
    <script defer src="/analytics.js"></script>
    <script type="application/ld+json">
${safeJsonLd({ "@context": "https://schema.org", "@graph": graph })}
    </script>
  </head>
  <body>
    <a class="skip-link" href="#main">Skip to content</a>
${headerHtml("guides")}

    <div class="docs">
${sidebarHtml("guides", [])}

      <main class="docs-main" id="main">
        <h1>${esc(GUIDES_HUB.h1)}</h1>
        <p class="docs-lede">${esc(GUIDES_HUB.lede)}</p>

        <h2>Interactive tool</h2>
        <div class="guide-grid">
${card(
  "/claude-pro-vs-max-calculator",
  "calculator",
  "Claude Pro vs Max Calculator (2026)",
  "Model 5-hour session windows, parallel agents, repo size, API token billing, and Codex/Gemini fallback across Pro ($20), Max 5x ($100), and Max 20x ($200)."
)}
        </div>

        <h2>Workflow &amp; architecture guides</h2>
        <div class="guide-grid">
${GUIDE_PAGES.map((p) => card(`/${p.slug}`, p.kicker, p.h1, p.description)).join("\n")}
        </div>

        <h2>Workbench comparisons &amp; features</h2>
        <div class="guide-grid">
${COMPARE_PAGES.map((p) => card(`/${p.slug}`, p.kicker, p.h1, p.description)).join("\n")}
        </div>

        <h2>Systems engineering blog</h2>
        <p>
          Deep dives into the internals behind Rudder, including stacked OverlayFS and APFS warm forks, the Rust content-addressed VFS, colocated Jujutsu (<code>jj</code>), live PTY multiplexing, 16-CPU remote burst builds, shared agent memory, and thread routing.
        </p>
        <div class="guide-grid">
${card(
  "/blog",
  "9 articles + rss",
  "Rudder Engineering Blog",
  "Read every architecture write-up from building Rudder's local engine and Cloud supervisor."
)}
${card(
  "/blog/rudder-vs-conductor-t3-code-claude-squad-superset",
  "systems matrix",
  "Rudder vs Conductor, T3 Code, Claude Squad & Superset",
  "Full side-by-side matrix comparing warm isolation, 4-harness PTYs, 5-hour quota priority, and mobile steering."
)}
${card(
  "/blog/zero-copy-jj-overlay-workspaces",
  "storage & vcs",
  "Zero-Copy OverlayFS and APFS Agent Isolation",
  "How stacked warm layers and upper-only jj snapshots let parallel agents start in milliseconds."
)}
        </div>

${footerHtml()}
      </main>
    </div>
  </body>
</html>
`;
}

await mkdir(path.join(siteDir, "guides"), { recursive: true });

for (const page of [...COMPARE_PAGES, ...GUIDE_PAGES]) {
  await writeFile(path.join(siteDir, `${page.slug}.html`), renderArticle(page), "utf8");
}
await writeFile(path.join(siteDir, "guides", "index.html"), renderGuidesHub(), "utf8");

console.log(`Built ${COMPARE_PAGES.length + GUIDE_PAGES.length} SEO pages + guides/index.html.`);
