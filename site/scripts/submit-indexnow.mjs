#!/usr/bin/env node
// Submit all public sitemap URLs (or CLI-passed URLs) on rudder.exla.ai to IndexNow.
// Usage:
//   node site/scripts/submit-indexnow.mjs
//   node site/scripts/submit-indexnow.mjs https://rudder.exla.ai/t3-code-alternative
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HOST = "rudder.exla.ai";
const KEY = "82ba20184812445cace18fce8e8b99c0";
const KEY_LOCATION = `https://${HOST}/${KEY}.txt`;
const ENDPOINTS = [
  "https://api.indexnow.org/indexnow",
  "https://www.bing.com/indexnow",
];

const siteDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const passed = process.argv.slice(2).filter((arg) => arg.startsWith("https://"));

let urls = passed;
if (!urls.length) {
  const xml = readFileSync(path.join(siteDir, "sitemap.xml"), "utf8");
  urls = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1].trim());
}

if (!urls.length) {
  console.error("No URLs to submit.");
  process.exit(1);
}

const payload = JSON.stringify({
  host: HOST,
  key: KEY,
  keyLocation: KEY_LOCATION,
  urlList: urls,
});

let failed = false;
for (const endpoint of ENDPOINTS) {
  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json; charset=utf-8" },
    body: payload,
  });
  const body = (await res.text()).trim();
  console.log(`${endpoint} -> HTTP ${res.status} (${urls.length} URLs)${body ? `: ${body.slice(0, 120)}` : ""}`);
  if (res.status !== 200 && res.status !== 202) failed = true;
}

if (failed) process.exit(1);
