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
