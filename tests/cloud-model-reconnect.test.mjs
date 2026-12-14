import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  createModelReconnect,
  opencodeConfigs,
  providerBaseUrl,
  recentRuns,
  serverAnswers,
  unreachableFailure,
  WAIT_MS,
} from "../cloud/worker/model-reconnect.mjs";

const NOW = 1_800_000_000_000;
const DOWN = "Cannot connect to API: Unable to connect. Is the computer able to access the url?";
const failed = (extra = {}) => ({
  backend: "opencode",
  model: "colab-basalt/unbound",
  attention: "error",
  attentionDetail: DOWN,
  lastUserInputAt: NOW - 60_000,
  ...extra,
});
const config = { provider: { "colab-basalt": { options: { baseURL: "http://127.0.0.1:8090/v1/" } } } };

test("only an OpenCode turn that could not reach its model counts", () => {
  assert.deepEqual(unreachableFailure(failed()), {
    key: `colab-basalt/unbound@${NOW - 60_000}`,
    provider: "colab-basalt",
    since: NOW - 60_000,
  });
  assert.equal(unreachableFailure(failed({ backend: "claude" })), null);
  assert.equal(unreachableFailure(failed({ attention: null })), null);
  assert.equal(unreachableFailure(failed({ attentionDetail: "Usage limit reached" })), null);
  assert.equal(unreachableFailure(failed({ model: "unbound" })), null);
});

test("the provider's baseURL comes from the last config that sets it", () => {
  assert.equal(providerBaseUrl([config], "colab-basalt"), "http://127.0.0.1:8090/v1");
  const project = { provider: { "colab-basalt": { options: { baseURL: "http://10.0.0.2:9000/v1" } } } };
  assert.equal(providerBaseUrl([config, project], "colab-basalt"), "http://10.0.0.2:9000/v1");
  assert.equal(providerBaseUrl([config, { provider: {} }], "colab-basalt"), "http://127.0.0.1:8090/v1");
  assert.equal(providerBaseUrl([config], "openai"), null);
});

test("a chat is told to carry on once, after its model's server answers again", async () => {
  const runs = [
    { runId: "down", record: failed() },
    { runId: "old", record: failed({ lastUserInputAt: NOW - WAIT_MS - 1 }) },
    { runId: "busy", record: failed({ status: "working" }) },
    { runId: "claude", record: failed({ backend: "claude" }) },
  ];
  let answers = false;
  const probes = [];
  const sent = [];
  const reconnect = createModelReconnect({
    runs: () => runs,
    settled: (record) => record.status !== "working",
    configs: () => [config],
    probe: async (url) => {
      probes.push(url);
      return answers;
    },
    send: async (project, runId, text) => {
      sent.push({ dir: project.dir, runId, text });
      return { status: "delivered" };
    },
    now: () => NOW,
    log: () => {},
  });
  const project = { dir: "/p", name: "p" };

  await reconnect.check([project]);
  assert.deepEqual(probes, ["http://127.0.0.1:8090/v1"]);
  assert.deepEqual(sent, []);

  answers = true;
  await reconnect.check([project]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].runId, "down");
  assert.match(sent[0].text, /continue the last request/);

  await reconnect.check([project]);
  assert.equal(sent.length, 1, "one carry-on message per failed turn");

  // The carried-on turn failed again: a new failure, so a new carry-on.
  runs[0] = { runId: "down", record: failed({ lastUserInputAt: NOW - 1000 }) };
  await reconnect.check([project]);
  assert.equal(sent.length, 2);
});

test("a provider with no baseURL is not waited on", async () => {
  const logs = [];
  let probed = 0;
  const reconnect = createModelReconnect({
    runs: () => [{ runId: "r", record: failed({ model: "openai/gpt-6" }) }],
    settled: () => true,
    configs: () => [config],
    probe: async () => { probed += 1; return true; },
    send: async () => assert.fail("nothing to send"),
    now: () => NOW,
    log: (line) => logs.push(line),
  });
  await reconnect.check([{ dir: "/p", name: "p" }]);
  await reconnect.check([{ dir: "/p", name: "p" }]);
  assert.equal(probed, 0);
  assert.equal(logs.length, 1);
});

test("configs, recent runs and the probe read the real things", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rudder-model-reconnect-"));
  const server = http.createServer((req, res) => res.writeHead(req.url === "/v1/models" ? 200 : 404).end());
  try {
    fs.mkdirSync(path.join(root, "config", "opencode"), { recursive: true });
    fs.writeFileSync(path.join(root, "config", "opencode", "opencode.json"), JSON.stringify(config));
    const project = path.join(root, "project");
    fs.mkdirSync(path.join(project, ".rudder", "runs", "fresh"), { recursive: true });
    fs.mkdirSync(path.join(project, ".rudder", "runs", "stale"), { recursive: true });
    fs.writeFileSync(path.join(project, ".rudder", "runs", "fresh", "run.json"), JSON.stringify(failed()));
    const staleFile = path.join(project, ".rudder", "runs", "stale", "run.json");
    fs.writeFileSync(staleFile, JSON.stringify(failed()));
    const hourAgo = new Date(Date.now() - 60 * 60_000);
    fs.utimesSync(staleFile, hourAgo, hourAgo);

    assert.deepEqual(opencodeConfigs(path.join(root, "config"), project), [config]);
    const read = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
    assert.deepEqual(recentRuns(project, WAIT_MS, read).map((run) => run.runId), ["fresh"]);
    assert.deepEqual(recentRuns(path.join(root, "none"), WAIT_MS, read), []);

    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    assert.equal(await serverAnswers(`http://127.0.0.1:${port}/v1`), true);
    await new Promise((resolve) => server.close(resolve));
    assert.equal(await serverAnswers(`http://127.0.0.1:${port}/v1`), false);
  } finally {
    if (server.listening) server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
