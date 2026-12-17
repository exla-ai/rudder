import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createBuilderServer, useToolCache } from "../cloud/worker/builder.mjs";
import { execRemote } from "../cloud/worker/burst.mjs";
import { sha256Hex } from "../cloud/worker/burst-protocol.mjs";

test("burst Cargo builds use sccache and allow per-command incremental builds", async (t) => {
  if (["cargo", "sccache"].some((tool) => spawnSync(tool, ["--version"]).status !== 0)) {
    return t.skip("requires Cargo and sccache");
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-burst-rust-"));
  const env = {
    HOME: root,
    PATH: process.env.PATH,
    RUSTUP_HOME: process.env.RUSTUP_HOME || path.join(os.homedir(), ".rustup"),
    SCCACHE_SERVER_UDS: `\\x00rudder-builder-rust-${process.pid}`,
  };
  const token = "test-builder";
  const builder = createBuilderServer({ root, env, tokenSha256: sha256Hex(token), log() {} });
  t.after(() => {
    builder.close();
    spawnSync("sccache", ["--stop-server"], { env, timeout: 5_000 });
    fs.rmSync(root, { recursive: true, force: true });
  });
  const cache = path.join(root, "cache");
  const modulePath = new URL("../dist/tool-cache.js", import.meta.url).href;
  await useToolCache(env, cache, modulePath);
  const repo = path.join(root, "demo");
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  fs.writeFileSync(path.join(repo, "Cargo.toml"), '[workspace]\n[package]\nname="demo"\nversion="0.1.0"\nedition="2021"\n');
  fs.writeFileSync(path.join(repo, "src/lib.rs"), "pub fn answer() -> u32 { 42 }\n");
  await new Promise((resolve) => builder.server.listen(0, "127.0.0.1", resolve));
  const lease = { url: `http://127.0.0.1:${builder.server.address().port}`, token };
  async function build(overrides, expected) {
    let output = "";
    const sink = { write(chunk) { output += chunk; } };
    const command = 'echo "$RUSTC_WRAPPER/$CARGO_INCREMENTAL" && cargo build --lib --offline';
    const result = await execRemote(lease, { key: "demo", command, env: overrides }, { stdout: sink, stderr: sink });
    assert.equal(result.code, 0, output);
    assert.equal(output.split("\n")[0], expected);
  }
  await build({}, "sccache/0");
  fs.rmSync(path.join(repo, "target"), { recursive: true });
  await build({}, "sccache/0");
  const stats = spawnSync("sccache", ["--show-stats", "--stats-format", "json"], { env, encoding: "utf8" });
  assert.equal(stats.status, 0, stats.stderr);
  assert.ok(Object.values(JSON.parse(stats.stdout).stats.cache_hits.counts).some((hits) => hits > 0));
  await build({ CARGO_INCREMENTAL: "1" }, "/1");
  await build({ RUSTC_WRAPPER: "" }, "/");
  await build({}, "sccache/0");
  env.RUSTC_WRAPPER = "";
  await useToolCache(env, cache, modulePath);
  await build({}, "/");
});
