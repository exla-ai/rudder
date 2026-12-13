// An open page reloads onto a newer deploy when it comes back into view
// (cloud/app/build-check.js). The iPhone and Mac apps keep one page for days,
// and foregrounding them refreshed only data, so a web fix did not reach them.
import assert from "node:assert/strict";
import test from "node:test";

import { BUILD_CHECK_MS, buildMeta, createBuildCheck, shellBuild } from "../cloud/app/build-check.js";

const OLD = "0123456789abcdef";
const NEW = "fedcba9876543210";
const shell = (id) => `<!doctype html>\n<html lang="en">\n<head>\n  <meta charset="utf-8">\n  ${buildMeta(id)}\n</head></html>`;

function harness(served, holds = () => false) {
  let at = 0;
  const calls = { fetches: 0, reloads: 0 };
  const check = createBuildCheck({
    current: OLD,
    fetchShell: async () => { calls.fetches += 1; return served(); },
    reload: () => { calls.reloads += 1; },
    holds: () => holds(),
    now: () => at,
  });
  return { check, calls, later: (ms) => { at += ms; } };
}

test("a page reloads once the served shell names a newer build, and not before", async () => {
  let current = OLD;
  const { check, calls, later } = harness(() => shell(current));
  assert.equal(await check(), false, "same build: the page stays");
  current = NEW;
  assert.equal(await check(), false, "looked a moment ago");
  assert.equal(calls.fetches, 1);
  later(BUILD_CHECK_MS);
  assert.equal(await check(), true);
  assert.deepEqual(calls, { fetches: 2, reloads: 1 });
});

test("a shell that cannot be read or is not Rudder's keeps the page", async () => {
  let answer = () => { throw new Error("offline"); };
  const { check, calls, later } = harness(() => answer());
  assert.equal(await check(), false);
  answer = () => "<html><body>Sign in to this Wi-Fi network</body></html>";
  later(BUILD_CHECK_MS);
  assert.equal(await check(), false);
  answer = () => shell(NEW);
  later(BUILD_CHECK_MS);
  assert.equal(await check(), true);
  assert.deepEqual(calls, { fetches: 3, reloads: 1 });
});

test("a file with unsaved edits holds the reload until it is saved", async () => {
  let editing = true;
  const { check, calls, later } = harness(() => shell(NEW), () => editing);
  assert.equal(await check(), false);
  assert.equal(calls.fetches, 0, "nothing to do while editing");
  editing = false;
  assert.equal(await check(), true, "saved: the next return reloads, with no wait");
  assert.deepEqual(calls, { fetches: 1, reloads: 1 });
});

test("a page that names no build is refused at start", () => {
  assert.throws(() => createBuildCheck({ current: undefined, fetchShell: async () => "", reload() {}, holds: () => false }), /names no build/);
  assert.equal(shellBuild(shell(NEW)), NEW);
  assert.throws(() => buildMeta("not-a-build"), /bad build id/);
});
