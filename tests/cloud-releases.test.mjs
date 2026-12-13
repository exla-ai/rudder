// Settings > Production releases (cloud/src/releases.ts, built to cloud/dist)
// against a fake GitHub, npm and App Store: which tag is the release, each
// surface's status, the homes breakdown, Cloud built off the tag, and a source
// that fails.
import { test as nodeTest } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const built = new URL("../cloud/dist/releases.js", import.meta.url);
const lib = fs.existsSync(built) ? await import(built.href) : null;
const test = lib ? nodeTest : (name, fn) => nodeTest(name, { skip: "cloud not built" }, fn);

const TAG = "a".repeat(40);
const OLD = "b".repeat(40);

function fakeFetch(answers) {
  const calls = [];
  const fn = async (url) => {
    calls.push(url);
    const key = Object.keys(answers).find((k) => url.includes(k));
    const body = answers[key];
    if (body === undefined) throw new Error(`unexpected fetch ${url}`);
    if (typeof body === "number") return new Response("", { status: body });
    return Response.json(body);
  };
  return { fn, calls };
}

const sources = {
  "/tags": [
    { name: "mac-v5.2.0-5002000", commit: { sha: TAG } },
    { name: "v5.1.60", commit: { sha: OLD } },
    { name: "v5.2.0", commit: { sha: TAG } },
    { name: "v5.10.0-rc", commit: { sha: OLD } },
  ],
  "registry.npmjs.org": { "dist-tags": { latest: "5.2.0" }, time: { "5.2.0": "2026-12-13T20:00:00Z" } },
  "/releases/latest": { tag_name: "mac-v5.2.0-5002000", published_at: "2026-12-13T20:10:00Z" },
  "itunes.apple.com": { resultCount: 1, results: [{ version: "5.1.3", currentVersionReleaseDate: "2026-11-29T01:09:54Z" }] },
};

function board(overrides = {}, deps = {}) {
  const fake = fakeFetch({ ...sources, ...overrides });
  const read = lib.releaseBoard({
    fetch: fake.fn,
    cloud: { version: "5.2.0", commit: TAG, startedAt: "2026-12-13T20:05:00Z" },
    workerImage: "registry.fly.io/rudder-workers-exla:5.2.0",
    homeImages: () => ["registry.fly.io/rudder-workers-exla:5.1.49", null, "registry.fly.io/rudder-workers-exla:5.2.0", "registry.fly.io/rudder-workers-exla:5.2.0@sha256:abc"],
    ...deps,
  });
  return { read, calls: fake.calls };
}

const byId = (answer) => Object.fromEntries(answer.surfaces.map((s) => [s.id, s]));

test("each surface against the newest vX.Y.Z tag", async () => {
  const answer = await board().read();
  assert.deepEqual(answer.release, { version: "5.2.0", commit: TAG });
  const s = byId(answer);
  assert.deepEqual(Object.values(s).map((x) => [x.id, x.version, x.status]), [
    ["cli", "5.2.0", "live"],
    ["mac", "5.2.0", "live"],
    ["iphone", "5.1.3", "behind"],
    ["cloud", "5.2.0", "live"],
    ["homes", "5.2.0", "live"],
  ]);
  assert.equal(s.cli.commit, TAG);
  assert.equal(s.cli.at, "2026-12-13T20:00:00Z");
  assert.equal(s.iphone.commit, null, "v5.1.3 is not among the tags");
  assert.equal(s.cloud.note, null);
  assert.deepEqual(s.homes.homes, [{ version: "5.2.0", count: 2 }, { version: "5.1.49", count: 1 }, { version: null, count: 1 }]);
  assert.equal(s.homes.note, "2 homes have not updated yet");
});

test("Cloud off the tag, ahead of it, or built without its release", async () => {
  const drift = byId(await board({}, { cloud: { version: "5.2.0", commit: OLD, startedAt: "x" } }).read()).cloud;
  assert.equal(drift.status, "live");
  assert.equal(drift.note, `Built from ${OLD.slice(0, 7)}, not the v5.2.0 commit ${TAG.slice(0, 7)}`);
  const ahead = byId(await board({}, { cloud: { version: "5.3.0", commit: OLD, startedAt: "x" }, workerImage: "img:5.3.0" }).read());
  assert.equal(ahead.cloud.status, "ahead");
  assert.equal(ahead.homes.status, "ahead");
  const bare = byId(await board({}, { cloud: { version: undefined, commit: undefined, startedAt: "x" } }).read()).cloud;
  assert.equal(bare.status, "error");
  assert.match(bare.error, /built without RUDDER_VERSION and RUDDER_COMMIT/);
});

test("a source that fails is that row's error, not the board's", async () => {
  const answer = await board({ "registry.npmjs.org": 503, "itunes.apple.com": { resultCount: 0, results: [] } }).read();
  const s = byId(answer);
  assert.equal(s.cli.status, "error");
  assert.equal(s.cli.error, "npm answered 503");
  assert.equal(s.iphone.error, "the App Store does not list ai.exla.rudder");
  assert.equal(s.mac.status, "live");
  const noTags = await board({ "/tags": 403 }).read();
  assert.equal(noTags.release, null);
  assert.equal(noTags.releaseError, "GitHub tags answered 403");
  assert.ok(noTags.surfaces.every((x) => x.status === "error"));
});

test("outside sources are asked at most once a minute, homes every time", async () => {
  let t = 0;
  let images = ["img:5.2.0"];
  const { read, calls } = board({}, { now: () => t, homeImages: () => images });
  await read();
  assert.equal(calls.length, 4);
  t = 30_000;
  images = ["img:5.2.0", "img:5.2.0"];
  assert.deepEqual(byId(await read()).homes.homes, [{ version: "5.2.0", count: 2 }]);
  assert.equal(calls.length, 4);
  await read(true);
  assert.equal(calls.length, 8, "a fresh read after 15 s asks again");
  t = 31_000;
  await read(true);
  assert.equal(calls.length, 8, "but not twice within 15 s");
});
