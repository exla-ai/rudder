import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ArtifactRoutes } from "../cloud/dist/artifact-routes.js";
import { artifactsRpc } from "../cloud/worker/artifacts.mjs";

function project(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-artifacts-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (file, text) => { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), text); };
  const artifact = (id, kind, file, body, runId, updatedAt) => {
    write(`.rudder/artifacts/${id}/${file}`, body);
    write(`.rudder/artifacts/${id}/meta.json`, JSON.stringify({ id, title: `Title of ${id}`, description: null, kind, file, runId, backend: "codex", model: "gpt-6.1-sol", createdAt: updatedAt, updatedAt, revision: 1 }));
  };
  write(".rudder/runs/run_a/run.json", JSON.stringify({ id: "run_a", taskSummary: "Latency dashboard" }));
  artifact("page-1a2b3c", "html", "content.html", "<script>document.title = 'agent page'</script>", "run_a", 2000);
  artifact("notes-4d5e6f", "markdown", "content.md", "# Notes\n", "run_gone", 1000);
  // An agent's own file under .rudder/artifacts is not an artifact.
  write(".rudder/artifacts/scratch.txt", "loose\n");
  return dir;
}

async function serve(t, routes) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://cloud.test");
    if (routes.serveView(req, res, url)) return;
    if (!(await routes.handle(req, res, url, "acct_1"))) res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
}

test("an agent's page is listed with its chat and served sandboxed off Rudder's origin", async (t) => {
  const dir = project(t);
  const routes = new ArtifactRoutes({
    workspace: (account, ws) => {
      assert.equal(account, "acct_1");
      if (ws !== "wsp_1") throw new Error("not this account's project");
      return { homeId: "home_1", repoId: "repo_1" };
    },
    rpc: async (_home, params) => {
      assert.equal(params.workspaceId, "repo_1");
      return artifactsRpc(dir, params);
    },
  });
  const base = await serve(t, routes);

  const list = await (await fetch(`${base}/api/app/artifacts?workspace=wsp_1`)).json();
  assert.deepEqual(list.artifacts.map((a) => [a.id, a.chat]), [
    ["page-1a2b3c", { title: "Latency dashboard", closed: false }],
    ["notes-4d5e6f", null],
  ]);
  assert.ok(list.artifacts.every((a) => !("file" in a)));

  const open = (id) => fetch(`${base}/api/app/artifacts`, { method: "POST", body: JSON.stringify({ workspace: "wsp_1", id }) }).then((r) => r.json());
  const page = await open("page-1a2b3c");
  assert.match(page.url, /^\/api\/app\/artifact-view\/[A-Za-z0-9_-]{43}$/);
  // The same revision opened again keeps its link.
  assert.equal((await open("page-1a2b3c")).url, page.url);
  const view = await fetch(`${base}${page.url}`);
  assert.equal(view.status, 200);
  assert.equal(view.headers.get("content-type"), "text/html; charset=utf-8");
  const csp = view.headers.get("content-security-policy");
  assert.match(csp, /^sandbox allow-scripts /);
  assert.doesNotMatch(csp, /allow-same-origin/);
  assert.equal(await view.text(), "<script>document.title = 'agent page'</script>");

  const doc = await open("notes-4d5e6f");
  assert.equal(doc.text, "# Notes\n");
  assert.equal(doc.url, undefined);

  assert.equal((await fetch(`${base}/api/app/artifact-view/${"A".repeat(43)}`)).status, 404);
  assert.equal((await open("missing-000000")).error, "no such artifact in this project");
});

test("Antigravity brain outputs and Codex generated images appear in their project's artifacts", async (t) => {
  const dir = project(t);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-artifacts-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const agyId = "41c367f5-ea16-4a56-8a1f-653f651b32b0";
  const codexId = "01a1ba2f-518f-7b93-a658-3cafe2bcffa4";
  fs.mkdirSync(path.join(dir, ".rudder", "runs", "run_agy"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".rudder", "runs", "run_agy", "run.json"), JSON.stringify({
    id: "run_agy", backend: "antigravity", model: "gemini-4-carbon-medium", taskSummary: "Lookbook photos",
    session: { nativeSessionId: agyId },
  }));
  fs.mkdirSync(path.join(dir, ".rudder", "closed", "run_codex"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".rudder", "closed", "run_codex", "run.json"), JSON.stringify({
    id: "run_codex", backend: "codex", model: "gpt-6.2-sol", taskSummary: "Hero illustration",
    session: { nativeSessionId: codexId },
  }));
  const brain = path.join(home, ".gemini", "antigravity-cli", "brain", agyId);
  fs.mkdirSync(path.join(brain, ".system_generated"), { recursive: true });
  fs.writeFileSync(path.join(brain, "walkthrough.md"), "# Lookbook Walkthrough\n\nAll shots.\n");
  fs.writeFileSync(path.join(brain, "walkthrough.md.metadata.json"), JSON.stringify({ summary: "Editorial lookbook review" }));
  fs.writeFileSync(path.join(brain, "ood_glamour_denim_red_1796068753948.jpg"), Buffer.from([255, 216, 255, 217]));
  fs.writeFileSync(path.join(brain, "offstage-taaft-pack.zip"), Buffer.from([0x50, 0x4b, 0x05, 0x06, ...new Array(18).fill(0)]));
  const codexDir = path.join(home, ".codex", "generated_images", codexId);
  fs.mkdirSync(codexDir, { recursive: true });
  fs.writeFileSync(path.join(codexDir, "exec-hero.png"), Buffer.from([137, 80, 78, 71]));

  const routes = new ArtifactRoutes({
    workspace: () => ({ homeId: "home_1", repoId: "repo_1" }),
    rpc: async (_home, params) => artifactsRpc(dir, params, { home }),
  });
  const base = await serve(t, routes);
  const list = await (await fetch(`${base}/api/app/artifacts?workspace=wsp_1`)).json();
  const walk = list.artifacts.find((a) => a.title === "Lookbook Walkthrough");
  const photo = list.artifacts.find((a) => a.title === "Ood glamour denim red");
  const hero = list.artifacts.find((a) => a.title === "Exec hero");
  assert.ok(walk && photo && hero);
  assert.deepEqual([walk.backend, walk.description, walk.chat], ["antigravity", "Editorial lookbook review", { title: "Lookbook photos", closed: false }]);
  assert.deepEqual([photo.kind, photo.backend], ["image", "antigravity"]);
  assert.deepEqual([hero.kind, hero.backend, hero.chat], ["image", "codex", { title: "Hero illustration", closed: true }]);

  const openedDoc = await (await fetch(`${base}/api/app/artifacts`, { method: "POST", body: JSON.stringify({ workspace: "wsp_1", id: walk.id }) })).json();
  assert.equal(openedDoc.text, "# Lookbook Walkthrough\n\nAll shots.\n");
  const openedImg = await (await fetch(`${base}/api/app/artifacts`, { method: "POST", body: JSON.stringify({ workspace: "wsp_1", id: photo.id }) })).json();
  assert.match(openedImg.url, /^\/api\/app\/artifact-view\//);
  const pack = list.artifacts.find((a) => a.title === "Offstage taaft pack");
  assert.ok(pack);
  assert.deepEqual([pack.kind, pack.backend], ["archive", "antigravity"]);
  const openedPack = await (await fetch(`${base}/api/app/artifacts`, { method: "POST", body: JSON.stringify({ workspace: "wsp_1", id: pack.id }) })).json();
  const packResp = await fetch(`${base}${openedPack.url}`);
  assert.equal(packResp.headers.get("content-type"), "application/zip");
  assert.match(packResp.headers.get("content-disposition") || "", /^attachment; filename=".*\.zip"$/);
});
