import assert from "node:assert/strict";
import test from "node:test";
import { createProjectControl } from "../cloud/worker/project-control.mjs";

test("a send sees the preceding project list even when the first vault refresh is slow", async () => {
  const vault = Promise.withResolvers();
  const applied = [];
  let first = true;
  const control = createProjectControl({
    refresh() {
      if (first) {
        first = false;
        return vault.promise;
      }
    },
    reconcile(repos) { applied.push(repos); },
    async handleRpc(method, { workspaceId }) {
      if (method === "models") return "ready";
      if (!applied.at(-1).includes(workspaceId)) throw new Error("project unavailable");
      return "queued";
    },
  });

  const initial = control.update(["one"]);
  const send = control.rpc("send", { workspaceId: "one" });
  const added = control.update(["one", "two"]);
  const second = control.rpc("send", { workspaceId: "two" });
  assert.equal(await control.rpc("models", {}), "ready");
  assert.deepEqual(applied, []);
  vault.resolve();
  await Promise.all([initial, added]);
  assert.deepEqual(await Promise.all([send, second]), ["queued", "queued"]);
  assert.deepEqual(applied, [["one"], ["one", "two"]]);
  await assert.rejects(control.rpc("send", { workspaceId: "absent" }), /project unavailable/);
});
