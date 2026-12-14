import assert from "node:assert/strict";
import test from "node:test";
import { noticeParts } from "../cloud/app/notice-text.js";

test("an OpenRouter credit error is said in plain words with both ways on", () => {
  const key = "https://openrouter.ai/workspaces/default/keys/abc123";
  const parts = noticeParts(`This request requires more credits, or fewer max_tokens. You requested up to 32000 tokens, but can only afford 40. To increase, visit ${key} and adjust the key's total limit`);
  assert.deepEqual(parts, [
    "OpenRouter is out of credit. This reply could use up to 32,000 tokens and the credit left pays for 40. ",
    { href: "https://openrouter.ai/settings/credits", label: "Add credit" },
    " or ",
    { href: key, label: "raise the key's limit" },
  ]);
});

test("an address in any other notice becomes a link named for its site", () => {
  assert.deepEqual(noticeParts("Rate limited. See https://www.example.com/docs/limits?x=1. Try later"), [
    "Rate limited. See ",
    { href: "https://www.example.com/docs/limits?x=1", label: "example.com" },
    ". Try later",
  ]);
  assert.deepEqual(noticeParts("Stopped"), ["Stopped"]);
});

test("Antigravity's spent quota says when it resets and what to do", () => {
  const said = "generating and executing: transport error (ResourceExhausted, HTTP 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h29m59s.";
  assert.deepEqual(noticeParts(said), ["Antigravity has used up its quota for this model and resets in 2h 29m. Switch this chat to another model to keep going, or send again after the reset."]);
  assert.match(noticeParts(said.replace("2h29m59s", "1d3h4m"))[0], /resets in 1d 3h\./);
  assert.match(noticeParts(said.replace("2h29m59s", "41s"))[0], /resets in under a minute\./);
  assert.match(noticeParts("generating and executing: transport error (ResourceExhausted, HTTP 429): Too many requests")[0], /over its rate limit/);
});
