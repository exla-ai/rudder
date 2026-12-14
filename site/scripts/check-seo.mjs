#!/usr/bin/env node
// Static SEO, link-integrity, crawl-reachability, and copy guard for rudder.exla.ai.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const siteDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const errors = [];

function walkHtml(dir, out = []) {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === "mint" || ent.name === "node_modules" || ent.name.startsWith(".")) continue;
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walkHtml(p, out);
    else if (ent.name.endsWith(".html")) out.push(p);
  }
  return out;
}

function urlToFile(urlPath) {
  const clean = urlPath.replace(/[?#].*$/, "").replace(/\/+$/, "") || "/";
  if (clean === "/") return path.join(siteDir, "index.html");
  const rel = clean.slice(1);
  if (existsSync(path.join(siteDir, `${rel}.html`))) return path.join(siteDir, `${rel}.html`);
  if (existsSync(path.join(siteDir, rel, "index.html"))) return path.join(siteDir, rel, "index.html");
  if (existsSync(path.join(siteDir, rel))) return path.join(siteDir, rel);
  return null;
}

const KNOWN_REDIRECTS = new Set(["/login", "/app", "/setup", "/download/mac"]);
const htmlFiles = walkHtml(siteDir);
const graph = new Map();

for (const file of htmlFiles) {
  const rel = path.relative(siteDir, file);
  const html = readFileSync(file, "utf8");
  const route =
    rel === "index.html"
      ? "/"
      : rel.endsWith("/index.html")
      ? "/" + rel.slice(0, -"/index.html".length)
      : "/" + rel.slice(0, -".html".length);

  if (html.includes("\u2014")) errors.push(`${rel}: contains em dash`);
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (!titleMatch) errors.push(`${rel}: missing <title>`);
  if (rel === "index.html" && titleMatch?.[1].trim() !== "Rudder") {
    errors.push(`index.html: <title> must stay plain "Rudder" (got "${titleMatch?.[1].trim()}")`);
  }
  if (!/<meta[^>]+name=["']description["']/i.test(html)) errors.push(`${rel}: missing meta description`);
  if (!/<link[^>]+rel=["']canonical["']/i.test(html)) errors.push(`${rel}: missing canonical link`);
  if (!/<h1[^>]*>/i.test(html)) errors.push(`${rel}: missing <h1>`);

  for (const m of html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      JSON.parse(m[1]);
    } catch (err) {
      errors.push(`${rel}: invalid JSON-LD (${err.message})`);
    }
  }

  const outLinks = new Set();
  for (const m of html.matchAll(/href="(\/[^"]*)"/g)) {
    const raw = m[1];
    const clean = raw.replace(/[?#].*$/, "").replace(/\/+$/, "") || "/";
    if (KNOWN_REDIRECTS.has(clean) || clean.startsWith("/app/")) continue;
    const target = urlToFile(clean);
    if (!target) {
      errors.push(`${rel}: broken internal link "${raw}"`);
    } else if (target.endsWith(".html")) {
      const tRel = path.relative(siteDir, target);
      const tRoute =
        tRel === "index.html"
          ? "/"
          : tRel.endsWith("/index.html")
          ? "/" + tRel.slice(0, -"/index.html".length)
          : "/" + tRel.slice(0, -".html".length);
      outLinks.add(tRoute);
    }
  }
  graph.set(route, outLinks);
}

// Check BFS reachability from / within 2 hops
const dist = new Map([["/", 0]]);
const queue = ["/"];
while (queue.length) {
  const u = queue.shift();
  const d = dist.get(u);
  for (const v of graph.get(u) || []) {
    if (!dist.has(v)) {
      dist.set(v, d + 1);
      queue.push(v);
    }
  }
}

const xml = readFileSync(path.join(siteDir, "sitemap.xml"), "utf8");
const sitemapUrls = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1].trim());
for (const u of sitemapUrls) {
  const route = u.replace(/^https:\/\/rudder\.exla\.ai/, "").replace(/\/+$/, "") || "/";
  if (!urlToFile(route)) errors.push(`sitemap.xml: missing file for ${u}`);
  const hops = dist.get(route);
  if (hops === undefined) errors.push(`sitemap.xml: orphan URL unreachable from /: ${route}`);
  else if (hops > 2) errors.push(`sitemap.xml: ${route} is ${hops} hops from / (max 2)`);
}

// Check IndexNow key & LLM text files
const keyPath = path.join(siteDir, "82ba20184812445cace18fce8e8b99c0.txt");
if (!existsSync(keyPath) || readFileSync(keyPath, "utf8").trim() !== "82ba20184812445cace18fce8e8b99c0") {
  errors.push("IndexNow key file missing or mismatched");
}
for (const txt of ["llms.txt", "llms-full.txt", "agents.md"]) {
  const p = path.join(siteDir, txt);
  if (!existsSync(p)) errors.push(`missing ${txt}`);
  else if (readFileSync(p, "utf8").includes("\u2014")) errors.push(`${txt}: contains em dash`);
}

if (errors.length) {
  console.error(`SEO check failed (${errors.length} issue(s)):\n- ${errors.join("\n- ")}`);
  process.exit(1);
}
console.log(`SEO check passed: ${htmlFiles.length} HTML pages, ${sitemapUrls.length} sitemap URLs (all <= 2 hops from /), 0 broken links, 0 em dashes.`);
