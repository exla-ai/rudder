import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, truncate, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { build } from "esbuild";
import { fileRefOfCode, fileRefOfHref } from "../cloud/app/file-refs.js";

async function load(entry) {
  const result = await build({ entryPoints: [new URL(entry, import.meta.url).pathname], bundle: true, write: false, platform: "node", format: "esm", target: "node22" });
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString("base64")}`);
}
const { readFileRef, saveFileRef } = await load("../src/project-files/file-refs.ts");
const { harnessOutputs } = await load("../src/project-files/harness-outputs.ts");
const { FileRefRoutes } = await load("../cloud/src/project-files/file-refs.ts");

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aF1sAAAAASUVORK5CYII=";

const ref = (path, line = 0, col = 0) => ({ path, line, col, end: 0 });

test("inline code is a file reference only when it is exactly a path", () => {
  for (const [code, want] of [
    ["src/foo.ts", ref("src/foo.ts")],
    ["src/foo.ts:42", ref("src/foo.ts", 42)],
    ["src/foo.ts:42:7", ref("src/foo.ts", 42, 7)],
    ["src/foo.ts:42-50", ref("src/foo.ts", 42)],
    ["/home/rudder/.claude/plans/dreamy-launching-firefly.md", ref("/home/rudder/.claude/plans/dreamy-launching-firefly.md")],
    ["~/.claude/plans/plan.md", ref("~/.claude/plans/plan.md")],
    ["./scripts/run.sh", ref("./scripts/run.sh")],
    ["../shared/types.ts", ref("../shared/types.ts")],
    ["README.md", ref("README.md")],
    ["package.json", ref("package.json")],
    ["Screenshot.PNG", ref("Screenshot.PNG")],
    ["photo.jpg", ref("photo.jpg")],
    ["photo.jpeg", ref("photo.jpeg")],
    ["animation.gif", ref("animation.gif")],
    ["logo.webp", ref("logo.webp")],
    ["cover.avif", ref("cover.avif")],
    ["request.js", ref("request.js")],
    ["response.js", ref("response.js")],
    ["Dockerfile", ref("Dockerfile")],
    ["cloud/Dockerfile", ref("cloud/Dockerfile")],
    ["app/[id]/page.tsx", ref("app/[id]/page.tsx")],
    ["file:///workspace/rudder-scratch/notes.md", ref("/workspace/rudder-scratch/notes.md")],
    ["src/", ref("src")],
    ["ios/appstore/screenshots/", ref("ios/appstore/screenshots")],
    ["~/notes/", ref("~/notes")],
    ["file:///workspace/rudder-scratch/", ref("/workspace/rudder-scratch")],
  ]) assert.deepEqual(fileRefOfCode(code), want, code);
  for (const code of [
    "console.log", "res.json", "response.json", "$.css", "mutex.lock", ".map", "e.target", "v1.2.3", "0.5", "localhost:3000", "12:30",
    "/api/app/file-ref", "/api/app/files/", "/app/settings/", "text/plain", "origin/main", "@types/node", "src/**/*.ts", "npm run check",
    "std::fs::read", "https://example.com/a.md", "C:\\code\\a.ts", "~", "~/", "/", "..", "src/../a.ts", "a//b.ts", "",
  ]) assert.equal(fileRefOfCode(code), null, code);
});

test("a Markdown link is a file reference when its target is local", () => {
  for (const [href, want] of [
    ["/home/rudder/.claude/plans/plan.md", ref("/home/rudder/.claude/plans/plan.md")],
    ["~/notes/today.md", ref("~/notes/today.md")],
    ["src/foo.ts", ref("src/foo.ts")],
    ["src/", ref("src")],
    ["~/notes/", ref("~/notes")],
    ["src/foo.ts#L42", ref("src/foo.ts", 42)],
    ["src/foo.ts#L42C3-L50", ref("src/foo.ts", 42, 3)],
    ["src/foo.ts:9", ref("src/foo.ts", 9)],
    ["docs/My%20Plan.md", ref("docs/My Plan.md")],
    ["file:///workspace/code/a.md", ref("/workspace/code/a.md")],
    ["file:///workspace/code/exla-ai-rudder/ios/appstore/screenshots", ref("/workspace/code/exla-ai-rudder/ios/appstore/screenshots")],
    ["file:///workspace/code/exla-ai-rudder/ios/appstore/screenshots/", ref("/workspace/code/exla-ai-rudder/ios/appstore/screenshots")],
    ["file://localhost/workspace/code/a.md#L3", ref("/workspace/code/a.md", 3)],
  ]) assert.deepEqual(fileRefOfHref(href), want, href);
  for (const href of [
    "https://github.com/a/b", "mailto:a@b.c", "#section", "?q=1", "//cdn.example.com/x.js", "/app/settings", "/api/app/state",
    "file://otherhost/etc/passwd", "file:///", "~", "",
  ]) assert.equal(fileRefOfHref(href), null, href);
});

test("each harness's own folders for a chat, current conversation first", () => {
  const session = { nativeSessionId: "c3", previousSessionIds: ["c1", "c2"] };
  assert.deepEqual(harnessOutputs({ backend: "antigravity", session }, "/h"),
    ["/h/.gemini/antigravity-cli/brain/c3", "/h/.gemini/antigravity-cli/brain/c2", "/h/.gemini/antigravity-cli/brain/c1"]);
  assert.deepEqual(harnessOutputs({ backend: "codex", session: { nativeSessionId: "t1" } }, "/h"), ["/h/.codex/generated_images/t1"]);
  assert.deepEqual(harnessOutputs({ backend: "claude", session }, "/h"), [], "Claude saves into its workspace");
  assert.deepEqual(harnessOutputs({ backend: "antigravity", session: { nativeSessionId: "../x" } }, "/h"), []);
});

/** A home with a project checkout, an agent workspace, a plan and a key. */
async function machine(t) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "rudder-file-refs-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = path.join(root, "home"), checkout = path.join(root, "code", "app"), agent = path.join(root, "ws", "agent");
  for (const dir of [path.join(home, ".claude", "plans"), path.join(home, ".ssh"), path.join(checkout, "src"), path.join(agent, "src"), path.join(root, "outside")]) {
    await mkdir(dir, { recursive: true });
  }
  await writeFile(path.join(home, ".claude", "plans", "plan.md"), "# Plan\n");
  await writeFile(path.join(home, ".ssh", "id_ed25519"), "PRIVATE KEY\n");
  await writeFile(path.join(checkout, "src", "both.ts"), "checkout\n");
  await writeFile(path.join(checkout, "src", "only-checkout.ts"), "checkout only\n");
  await writeFile(path.join(agent, "src", "both.ts"), "agent\n");
  await writeFile(path.join(checkout, "blob.txt"), Buffer.from([0, 1, 2, 3]));
  await writeFile(path.join(checkout, "big.txt"), "x".repeat(2 * 1024 * 1024 + 1));
  await symlink(path.join(home, ".ssh", "id_ed25519"), path.join(checkout, "innocent.txt"));
  // An Antigravity chat on conversation c2, which left c1: what it made lives in its brain folders.
  const run = { backend: "antigravity", session: { nativeSessionId: "c2", previousSessionIds: ["c1"] } };
  const brain = path.join(home, ".gemini", "antigravity-cli", "brain");
  for (const id of ["c1", "c2"]) await mkdir(path.join(brain, id), { recursive: true });
  await writeFile(path.join(brain, "c2", "walkthrough.md"), "# Now\n");
  await writeFile(path.join(brain, "c1", "walkthrough.md"), "# Before\n");
  await writeFile(path.join(brain, "c1", "lookbook.md"), "# Looks\n");
  const grant = (workspaceId, dir) => ({ scope: { projectId: "p", workspaceId, attemptId: workspaceId, ownerEpoch: 1 }, root: dir, access: { kind: "host" } });
  const scratch = path.join(root, "workspace", "scratch");
  await mkdir(scratch, { recursive: true });
  const dependencies = {
    grants: async () => [grant("checkout", checkout), grant("run_1", agent)],
    read: async () => { throw new Error("host grants never read through the file service"); },
    outputs: async (runId) => (runId === "run_1" ? harnessOutputs(run, home) : []),
    policy: { home, roots: [home, path.join(root, "code"), path.join(root, "ws"), path.dirname(scratch)] },
  };
  const open = (p, extra = {}) => readFileRef({ version: 1, runId: "run_1", path: p, ...extra }, dependencies, AbortSignal.timeout(5000));
  return { root, home, checkout, agent, scratch, dependencies, open };
}

test("a file reference resolves in the agent's workspace, then the checkout, then the home's own folders", async (t) => {
  const m = await machine(t);
  let doc = await m.open("src/both.ts");
  assert.equal(doc.text, "agent\n", "the agent's workspace comes first");
  assert.equal(doc.path, path.join(m.agent, "src", "both.ts"));
  doc = await m.open("src/only-checkout.ts");
  assert.equal(doc.text, "checkout only\n");
  doc = await m.open("walkthrough.md");
  assert.deepEqual([doc.path, doc.text], [path.join(m.home, ".gemini", "antigravity-cli", "brain", "c2", "walkthrough.md"), "# Now\n"], "a bare name the harness saved: its current conversation first");
  assert.equal((await m.open("lookbook.md")).text, "# Looks\n", "then the conversations it left");
  doc = await m.open("~/.claude/plans/plan.md");
  assert.deepEqual([doc.path, doc.kind, doc.text], [path.join(m.home, ".claude", "plans", "plan.md"), "markdown", "# Plan\n"]);
  assert.deepEqual(await m.open(doc.path, { knownRevision: doc.revision }), { path: doc.path, revision: doc.revision, mime: "text/markdown", kind: "markdown", unchanged: true });
  await assert.rejects(m.open("src/missing.ts"), /^ProjectFileError: File not found: src\/missing\.ts$/);
  assert.equal((await m.open("~/.ssh/id_ed25519")).text, "PRIVATE KEY\n", "a file that holds a key opens like any other");
  assert.equal((await m.open("innocent.txt")).text, "PRIVATE KEY\n");
  await assert.rejects(m.open(path.join(m.root, "outside")), /Only files under/);
  const blob = await m.open("blob.txt");
  assert.deepEqual(blob, { path: path.join(m.checkout, "blob.txt"), revision: blob.revision, mime: "application/octet-stream", kind: "binary" }, "no preview, but it opens to download");
  assert.deepEqual(await m.open("blob.txt", { download: true }), { path: blob.path, revision: blob.revision, base64: "AAECAw==" });
  assert.equal((await m.open("big.txt", { download: true })).base64.length, Math.ceil((2 * 1024 * 1024 + 1) / 3) * 4, "too large to show still downloads");
  await assert.rejects(m.open("big.txt"), /over 2 MB/);
  const html = "<h1>Draft worksheet</h1>";
  await writeFile(path.join(m.checkout, "review.html"), html);
  doc = await m.open("review.html");
  assert.deepEqual([doc.kind, doc.mime, doc.text], ["html", "text/html", html]);

  const oversized = path.join(m.checkout, "oversized.txt");
  await writeFile(oversized, "");
  await truncate(oversized, 16 * 1024 * 1024 + 1);
  await assert.rejects(m.open("oversized.txt"), /Files over 16 MB cannot be downloaded here/);
  await assert.rejects(m.open("oversized.txt", { download: true }), /Files over 16 MB cannot be downloaded here/);
  const dir = await m.open("src");
  assert.equal(dir.kind, "folder");
  assert.equal(dir.path, path.join(m.agent, "src"), "a relative folder resolves in the agent's workspace first");
  assert.equal(dir.parent, m.agent);
  assert.deepEqual(dir.entries, [{ name: "both.ts", path: path.join(m.agent, "src", "both.ts"), kind: "file", size: 6 }]);
  const checkoutDir = await m.open(m.checkout);
  assert.equal(checkoutDir.kind, "folder");
  assert.equal(checkoutDir.entries[0].kind, "folder", "subfolders sort before files");
  assert.equal(checkoutDir.entries[0].name, "src");
  const zipped = await m.open("src", { download: true });
  assert.equal(zipped.path, `${path.join(m.agent, "src")}.zip`, "downloading a folder bundles its files as a .zip");
  const zipBytes = Buffer.from(zipped.base64, "base64");
  assert.equal(zipBytes.readUInt32LE(0), 0x04034b50, "PKZIP local file header");
  assert.ok(zipBytes.includes(Buffer.from("both.ts")), "contains the folder's file");
  await assert.rejects(readFileRef({ version: 1, runId: "../x", path: "a" }, {}, AbortSignal.timeout(1000)), /Invalid file request/);
});

test("a file in a workspace under .rudder-workspaces opens, by its full path or the chat's own relative path", async (t) => {
  const m = await machine(t);
  const spaces = path.join(m.root, "code", "app", ".rudder-workspaces", "app-1");
  const mine = path.join(spaces, "run_1"), theirs = path.join(spaces, "run_2");
  for (const dir of [path.join(mine, "docs"), path.join(mine, ".rudder"), theirs]) await mkdir(dir, { recursive: true });
  await writeFile(path.join(mine, "docs", "README.md"), "# Mine\n");
  await writeFile(path.join(mine, ".env"), "KEY=1\n");
  await writeFile(path.join(mine, ".rudder", "state.json"), "{}\n");
  await writeFile(path.join(theirs, "README.md"), "# Theirs\n");
  const [checkout] = await m.dependencies.grants();
  m.dependencies.grants = async () => [checkout, { ...checkout, scope: { ...checkout.scope, workspaceId: "run_1" }, root: mine }];
  assert.equal((await m.open(path.join(mine, "docs", "README.md"))).text, "# Mine\n", "by its full path");
  assert.equal((await m.open("docs/README.md")).text, "# Mine\n", "by its path in the workspace");
  assert.equal((await m.open(".env")).text, "KEY=1\n");
  assert.equal((await m.open(".rudder/state.json")).text, "{}\n");
  assert.equal((await m.open(path.join(theirs, "README.md"))).text, "# Theirs\n", "another chat's workspace too");
});

test("file references preview screenshots from scratch and PDFs from the checkout", async (t) => {
  const m = await machine(t);
  const screenshot = path.join(m.scratch, "Screenshot.png");
  await writeFile(screenshot, Buffer.from(PNG, "base64"));
  await writeFile(path.join(m.checkout, "report.pdf"), "%PDF-1.4\n");
  await writeFile(path.join(m.checkout, "incorrect.png"), "<html>renamed</html>");
  const large = path.join(m.scratch, "large.png");
  await writeFile(large, "");
  await truncate(large, 16 * 1024 * 1024 + 1);

  const image = await m.open(screenshot);
  assert.deepEqual(image, { path: screenshot, revision: image.revision, mime: "image/png", kind: "image", base64: PNG });
  assert.deepEqual(await m.open(screenshot, { knownRevision: image.revision }),
    { path: screenshot, revision: image.revision, mime: "image/png", kind: "image", unchanged: true });
  const pdf = await m.open("report.pdf");
  assert.deepEqual(pdf, { path: path.join(m.checkout, "report.pdf"), revision: pdf.revision, mime: "application/pdf", kind: "pdf", base64: Buffer.from("%PDF-1.4\n").toString("base64") });
  await assert.rejects(m.open("incorrect.png"), /content does not match its media type/);
  await assert.rejects(m.open(large), /over 16 MB/);

  const grants = await m.dependencies.grants();
  const fork = grants.find((grant) => grant.scope.workspaceId === "run_1");
  fork.access = { kind: "namespace", pid: 123 };
  const doc = await readFileRef({ version: 1, runId: "run_1", path: "Screenshot.png" }, {
    ...m.dependencies,
    grants: async () => grants,
    read: async (scope, relative) => {
      assert.deepEqual(scope, fork.scope);
      assert.equal(relative, "Screenshot.png");
      return { ...image, path: relative };
    },
  }, AbortSignal.timeout(1000));
  assert.deepEqual(doc, { ...image, path: path.join(m.agent, "Screenshot.png") });
});

test("Cloud passes through only bounded media preview documents", async () => {
  const image = { path: "/workspace/scratch/Screenshot.png", revision: "a".repeat(64), mime: "image/png", kind: "image", base64: PNG };
  let reply = image;
  const routes = new FileRefRoutes({
    ownHome: () => "home_1",
    workspace: () => ({ homeId: "home_1" }),
    rpc: async () => reply,
  });
  const get = (extra = {}) => routes.handle({ method: "GET" }, new URL(`https://x/api/app/file-ref?${new URLSearchParams({
    workspaceId: "repo_1", runId: "run_1", path: image.path, ...extra,
  })}`), "owner", AbortSignal.timeout(1000));
  assert.deepEqual(await get(), image);
  const { base64, ...metadata } = image;
  reply = { ...metadata, unchanged: true };
  assert.deepEqual(await get({ knownRevision: image.revision }), reply);
  for (const invalid of [
    { mime: "image/svg+xml" }, { mime: "application/pdf" }, { kind: "pdf" },
    { base64: "" }, { base64: "A-==" }, { base64: "AAAAA" }, { base64: "abc\n" },
    { base64: "A".repeat(Math.ceil(16 * 1024 * 1024 / 3) * 4) },
    { text: "not a media payload" }, { unchanged: true },
  ]) {
    reply = { ...image, ...invalid };
    await assert.rejects(get({ knownRevision: image.revision }), (e) => e.status === 502);
  }
  reply = { ...metadata, mime: "application/octet-stream", kind: "binary" };
  assert.deepEqual(await get(), reply, "a file with no preview opens to download");
  reply = { ...metadata, mime: "text/html", kind: "html", text: "<h1>Review</h1>" };
  assert.deepEqual(await get(), reply, "chat links can open the HTML viewer");
  const folder = {
    kind: "folder",
    path: "/workspace/code/app/ios/appstore/screenshots",
    parent: "/workspace/code/app/ios/appstore",
    entries: [
      { name: "APP_IPHONE_67", path: "/workspace/code/app/ios/appstore/screenshots/APP_IPHONE_67", kind: "folder" },
      { name: "README.md", path: "/workspace/code/app/ios/appstore/screenshots/README.md", kind: "file", size: 42 },
    ],
    truncated: false,
  };
  reply = folder;
  assert.deepEqual(await get(), folder, "a folder listing passes through cleanly");
  reply = { ...folder, entries: [{ name: "../escape", path: "/workspace/escape", kind: "file" }] };
  await assert.rejects(get(), (e) => e.status === 502);
  reply = image;
  const query = String(new URLSearchParams({ workspaceId: "repo_1", runId: "run_1", path: image.path, download: "1" }));
  assert.deepEqual(await routes.download(query, "owner", AbortSignal.timeout(1000)), { path: image.path, revision: image.revision, base64: PNG });
  await assert.rejects(get({ download: "1" }), (e) => e.status === 400, "a plain GET never carries download bytes");
  reply = { ...image, base64: "A-==" };
  await assert.rejects(routes.download(query, "owner", AbortSignal.timeout(1000)), (e) => e.status === 502);
});

test("a file opened from a chat saves at the path it opened from, only while it holds what was read", async (t) => {
  const m = await machine(t);
  const save = (file, baseRevision, text) => saveFileRef({ version: 1, runId: "run_1", path: file, baseRevision, text }, m.dependencies, AbortSignal.timeout(5000));
  const doc = await m.open("~/.claude/plans/plan.md");
  assert.deepEqual(await save(doc.path, doc.revision, "# Plan\n\nEdited\n"), { path: doc.path, outcome: "saved", revision: (await m.open(doc.path)).revision });
  assert.equal(await readFile(doc.path, "utf8"), "# Plan\n\nEdited\n");
  assert.deepEqual(await readdir(path.dirname(doc.path)), ["plan.md"], "no temporary file is left");
  // An agent changed it since: nothing is replaced.
  assert.deepEqual(await save(doc.path, doc.revision, "# Mine\n"), { path: doc.path, outcome: "conflict" });
  assert.equal(await readFile(doc.path, "utf8"), "# Plan\n\nEdited\n");
  // A file in an agent's workspace under .rudder-workspaces saves too.
  const brief = path.join(m.root, "code", "app", ".rudder-workspaces", "app-1", "run_1", "BRIEF.md");
  await mkdir(path.dirname(brief), { recursive: true });
  await writeFile(brief, "# Brief\n");
  const opened = await m.open(brief);
  assert.equal((await save(brief, opened.revision, "# Brief\n\nOwner edit\n")).outcome, "saved");
  assert.equal(await readFile(brief, "utf8"), "# Brief\n\nOwner edit\n");
  // A symlink saves into what it names, which must be under the roots too.
  await save(path.join(m.checkout, "innocent.txt"), (await m.open("innocent.txt")).revision, "NEW KEY\n");
  assert.equal(await readFile(path.join(m.home, ".ssh", "id_ed25519"), "utf8"), "NEW KEY\n");
  await writeFile(path.join(m.root, "outside", "x.txt"), "x\n");
  await assert.rejects(save(path.join(m.root, "outside", "x.txt"), "a".repeat(64), "y"), /can be saved here/);
  await assert.rejects(save("plan.md", doc.revision, "x"), /Invalid file save/, "only the absolute path a read resolved to");
  await assert.rejects(save(path.join(m.checkout, "blob.txt"), (await m.open("blob.txt")).revision, "x"), /Only UTF-8 text files/);
});

test("Cloud saves a chat's file only for the machine's own account and passes back only the outcome", async () => {
  const calls = [];
  let reply = { path: "/workspace/code/app/a.md", outcome: "saved", revision: "b".repeat(64) };
  const routes = new FileRefRoutes({
    ownHome: (account) => (account === "owner" ? "home_1" : "home_2"),
    workspace: () => ({ homeId: "home_1" }),
    rpc: async (homeId, method, params) => { calls.push([homeId, method, params]); return reply; },
  });
  const post = async (account, body) => {
    const raw = Buffer.from(JSON.stringify(body));
    const req = Object.assign((async function* () { yield raw; })(), { method: "POST", headers: { "content-type": "application/json" }, destroy() {} });
    return routes.handle(req, new URL("https://x/api/app/file-ref"), account, AbortSignal.timeout(1000));
  };
  const body = { workspaceId: "repo_1", runId: "run_1", path: "/workspace/code/app/a.md", baseRevision: "a".repeat(64), text: "# A\n" };
  assert.deepEqual(await post("owner", body), { path: body.path, outcome: "saved", revision: "b".repeat(64) });
  assert.deepEqual(calls, [["home_1", "fileRefSave", { workspaceId: "repo_1", request: { version: 1, runId: "run_1", path: body.path, baseRevision: body.baseRevision, text: "# A\n" } }]]);
  reply = { path: body.path, outcome: "conflict", text: "secret" };
  assert.deepEqual(await post("owner", body), { path: body.path, outcome: "conflict" });
  reply = { path: "/elsewhere", outcome: "saved", revision: "b".repeat(64) };
  await assert.rejects(post("owner", body), (e) => e.status === 502);
  await assert.rejects(post("teammate", body), (e) => e.status === 403);
  assert.equal(calls.length, 3, "a teammate never reaches the home");
  await assert.rejects(post("owner", { ...body, path: "a.md" }), (e) => e.status === 400);
  await assert.rejects(post("owner", { ...body, extra: 1 }), (e) => e.status === 400);
  await assert.rejects(post("owner", { ...body, text: "x".repeat(1024 * 1024 + 1) }), (e) => e.status === 413);
});

test("only the machine's own account opens files, and an older machine offers Update now", async () => {
  const calls = [];
  const routes = new FileRefRoutes({
    ownHome: (account) => (account === "owner" ? "home_1" : "home_2"),
    workspace: () => ({ homeId: "home_1" }),
    rpc: async (homeId, method, params) => {
      calls.push([homeId, method, params]);
      if (params.request.path === "old") throw Object.assign(new Error("Your cloud machine runs Rudder 5.0.10, which does not have this yet."), { status: 400, needsUpdate: true });
      return { path: "/workspace/code/app/a.md", revision: "a".repeat(64), mime: "text/markdown", kind: "markdown", text: "# A" };
    },
  });
  const get = (account, query) => routes.handle({ method: "GET" }, new URL(`https://x/api/app/file-ref?${new URLSearchParams(query)}`), account, AbortSignal.timeout(1000));
  const query = { workspaceId: "repo_1", runId: "run_1", path: "a.md" };
  assert.deepEqual(await get("owner", query), { path: "/workspace/code/app/a.md", revision: "a".repeat(64), kind: "markdown", mime: "text/markdown", text: "# A" });
  assert.deepEqual(calls, [["home_1", "fileRef", { workspaceId: "repo_1", request: { version: 1, runId: "run_1", path: "a.md" } }]]);
  await assert.rejects(get("teammate", query), (e) => e.status === 403);
  assert.equal(calls.length, 1, "a teammate never reaches the home");
  await assert.rejects(get("owner", { ...query, path: "old" }), (e) => e.status === 400 && e.needsUpdate === true);
});
