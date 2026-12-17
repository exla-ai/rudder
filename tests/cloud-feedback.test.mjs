import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import http from "node:http";
import { FeedbackRoutes, computeErrorFingerprint, sanitizeRouteShape, scrubFeedbackText } from "../cloud/dist/feedback.js";

test("public feedback uses route templates for chat links and diagnostic text", () => {
  const routes = [
    ["/app/p/example-project", "/app/p/:project"],
    ["/app/p/example-project/a/example-agent", "/app/p/:project/a/:agent"],
    ["/app/p/example-project/a/example-agent/thread/example-thread", "/app/p/:project/a/:agent/thread/:thread"],
    ["/app/p/example-project/thread/example-thread", "/app/p/:project/thread/:thread"],
    ["/app/p/example-project/artifacts/example-file", "/app/p/:project/artifacts/:artifact"],
    ["/app/p/example-project/flow", "/app/p/:project/flow"],
    ["/app/all/example-project/example-agent", "/app/all/:project/:agent"],
    ["/app/team/example-person/example-project/example-agent", "/app/team/:member/:project/:agent"],
    ["/app/join/example-invite", "/app/join/:token"],
    ["/app/link/slack/example-code", "/app/link/slack/:code"],
    ["/app/digest/example-id", "/app/digest/:id"],
    ["/app/files", "/app/files"],
    ["/app/new-screen/example-project", "/app/:unknown"],
  ];
  for (const [route, shape] of routes) {
    const link = route + "?q=example-query#example-fragment";
    assert.equal(sanitizeRouteShape(link), shape);
    assert.equal(scrubFeedbackText("Opened " + link), "Opened " + shape);
    assert.equal(scrubFeedbackText("See https://app.rudder.exla.ai" + link), "See https://app.rudder.exla.ai" + shape);
  }
});

const TINY_PNG = "data:image/png;base64," + Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(64, 0x42),
]).toString("base64");

test("the feedback canvas never prints a private agent title or other DOM labels", async (t) => {
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      return next(specifier.startsWith("/app/") ? new URL(`../cloud${specifier}`, import.meta.url).href : specifier, context);
    },
  });
  const printed = [];
  const ctx = {
    scale() {}, fillRect() {}, beginPath() {}, moveTo() {}, arcTo() {}, closePath() {},
    fill() {}, stroke() {}, save() {}, restore() {}, rect() {}, clip() {},
    fillText(text) { printed.push(text); },
  };
  const title = {
    textContent: "Private client proposal",
    closest: () => null,
    matches: (selector) => selector.includes(".topbar .title"),
    classList: { contains: (name) => name === "title" },
    getBoundingClientRect: () => ({ left: 80, top: 8, right: 360, bottom: 32, width: 280, height: 24 }),
  };
  globalThis.window = { innerWidth: 1200, innerHeight: 800, addEventListener() {} };
  globalThis.matchMedia = () => ({ matches: false });
  globalThis.ResizeObserver = class {};
  globalThis.getComputedStyle = () => ({ getPropertyValue: () => "" });
  globalThis.document = {
    documentElement: { dataset: {} },
    createElement: () => ({ getContext: () => ctx, toDataURL: () => TINY_PNG }),
    querySelectorAll: (selector) => title.matches(selector) ? [title] : [],
  };
  t.after(() => {
    hooks.deregister();
    for (const key of ["window", "matchMedia", "ResizeObserver", "getComputedStyle", "document"]) delete globalThis[key];
  });
  const { captureAnonymizedScreenPng } = await import("../cloud/app/feedback.js");
  assert.equal(captureAnonymizedScreenPng(), TINY_PNG);
  assert.deepEqual(printed, ["Rudder anonymized UI snapshot"]);
});

test("scrubFeedbackText strips emails, tokens, Fly machine/volume ids, paths, and known customer repo/account terms", () => {
  const raw = [
    "User sandratang01@gmail.com hit failed_precondition: volume already claimed by machine 48e0323f514048",
    "on vol_4582zze7ee2wj5j4 (home-6387) in repo acme-corp/stealth-trading at /workspace/code/stealth-trading/src/secret.ts",
    "with token ghp_1234567890abcdefABCDEF and host my-mac.tail99.ts.net:3000",
    "on route https://app.rudder.exla.ai/app/projects/ws-stealth-123/agents/fix-auth-99?secret=xyz",
  ].join(" ");

  const scrubbed = scrubFeedbackText(raw, ["sandratang01@gmail.com", "sandratang01", "acme-corp/stealth-trading", "stealth-trading"]);
  assert(!scrubbed.includes("sandratang01"), `leaked email/user: ${scrubbed}`);
  assert(!scrubbed.includes("48e0323f514048"), `leaked machine id: ${scrubbed}`);
  assert(!scrubbed.includes("vol_4582zze7ee2wj5j4"), `leaked volume id: ${scrubbed}`);
  assert(!scrubbed.includes("home-6387"), `leaked home id: ${scrubbed}`);
  assert(!scrubbed.includes("stealth-trading"), `leaked repo name: ${scrubbed}`);
  assert(!scrubbed.includes("acme-corp"), `leaked org name: ${scrubbed}`);
  assert(!scrubbed.includes("ghp_"), `leaked github pat: ${scrubbed}`);
  assert(!scrubbed.includes("tail99.ts.net"), `leaked tailnet host: ${scrubbed}`);
  assert(!scrubbed.includes("secret=xyz"), `leaked query string: ${scrubbed}`);
  assert(scrubbed.includes("claimed by machine <machine-id>"), scrubbed);
  assert.equal(sanitizeRouteShape("/app/projects/ws-stealth-123/agents/fix-auth-99?foo=bar"), "/app/projects/:project/agents/:agent");
});

test("FeedbackRoutes uploads anonymized PNG, creates scrubbed GitHub issue, and deduplicates auto-errors", async () => {
  const s3Objects = new Map();
  const fakeS3 = {
    async send(cmd) {
      const name = cmd.constructor.name;
      if (name === "PutObjectCommand") {
        s3Objects.set(cmd.input.Key, cmd.input.Body);
        return {};
      }
      if (name === "GetObjectCommand") {
        const body = s3Objects.get(cmd.input.Key);
        if (!body) throw new Error("NoSuchKey");
        return { Body: { async transformToByteArray() { return body; } } };
      }
      return {};
    },
  };

  const createdIssues = [];
  const fakeFetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes("api.anthropic.com")) {
      return new Response(JSON.stringify({
        content: [{
          type: "text",
          text: JSON.stringify({
            title: "Cloud machine startup failed on claimed volume",
            summary: "A newly signed-in user hit a volume-already-claimed error on the home screen.",
            allowUserScreenshot: false,
          }),
        }],
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (u.endsWith("/issues?state=open&per_page=50")) {
      return new Response(JSON.stringify(createdIssues), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (u.endsWith("/repos/exla-ai/rudder/issues") && init.method === "POST") {
      const payload = JSON.parse(String(init.body));
      const item = { number: 400 + createdIssues.length + 1, html_url: `https://github.com/exla-ai/rudder/issues/${400 + createdIssues.length + 1}`, ...payload };
      createdIssues.push(item);
      return new Response(JSON.stringify(item), { status: 201, headers: { "content-type": "application/json" } });
    }
    throw new Error(`unexpected fetch ${u}`);
  };

  const routes = new FeedbackRoutes({
    s3: fakeS3,
    bucket: "test-bucket",
    baseURL: "https://app.rudder.exla.ai",
    hmacSecret: "test-secret",
    githubToken: "gho_test_token",
    githubRepo: "exla-ai/rudder",
    anthropicApiKey: "sk-ant-test",
    fetchImpl: fakeFetch,
    readJsonBody: async (req) => req._body,
    sendJson: (res, status, payload) => { res.statusCode = status; res._json = payload; },
  });

  const ctx = {
    accountId: "acct-sandra-99",
    email: "sandratang01@gmail.com",
    platform: "mac",
    privateTerms: ["acme/secret-repo"],
  };

  const callReport = async (body) => {
    const req = { method: "POST", _body: body };
    const res = { statusCode: 0, _json: null };
    const handled = await routes.handle(req, res, new URL("https://app.rudder.exla.ai/api/app/feedback"), ctx);
    assert.equal(handled, true);
    return res;
  };

  // Unmarked PNGs and wireframes that may contain titles must never go public.
  for (const screenshotKind of [undefined, "wireframe"]) {
    const rejected = await callReport({ message: "Report", screenshot: TINY_PNG, screenshotKind });
    assert.equal(rejected.statusCode, 400);
    assert.equal(s3Objects.size, 0);
    assert.equal(createdIssues.length, 0);
  }

  // First auto-error creates a scrubbed GitHub issue with a layout-only PNG.
  const first = await callReport({
    kind: "auto-error",
    errorKind: "machine_failed",
    errorText: "failed_precondition: volume already claimed by machine 48e0323f514048 for sandratang01@gmail.com in acme/secret-repo",
    route: "/app/projects/acme-secret-repo",
    appVersion: "5.1.23",
    screenshot: TINY_PNG,
    screenshotKind: "layout",
  });
  assert.equal(first.statusCode, 200);
  assert.equal(first._json.deduplicated, false);
  assert.equal(createdIssues.length, 1);
  assert(!createdIssues[0].body.includes("sandratang01"));
  assert(!createdIssues[0].body.includes("secret-repo"));
  assert(!createdIssues[0].body.includes("48e0323f514048"));
  assert(createdIssues[0].body.includes("![Anonymized UI snapshot](https://app.rudder.exla.ai/api/public/feedback-assets/"));

  // Second identical auto-error (even with a different hex machine id) deduplicates!
  const second = await callReport({
    kind: "auto-error",
    errorKind: "machine_failed",
    errorText: "failed_precondition: volume already claimed by machine 99ff0011223344 for sandratang01@gmail.com",
    route: "/app",
    appVersion: "5.1.23",
  });
  assert.equal(second.statusCode, 200);
  assert.equal(second._json.deduplicated, true);
  assert.equal(second._json.issueNumber, first._json.issueNumber);
  assert.equal(createdIssues.length, 1);

  // Check zero em dashes across feedback files.
  for (const rel of ["cloud/src/feedback.ts", "cloud/app/feedback.js", "cloud/app/feedback.css", "cloud/app/tutorial.js"]) {
    const src = fs.readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");
    assert(!src.includes("\u2014"), `${rel} must not contain em dashes`);
  }
});
