// What a chat notice shows (app.js paintNotice): the text a backend recorded,
// cut into plain strings and links. A web address becomes a short link named
// for its site, so a long key or query string never fills the note. An error
// Rudder knows is said in plain words with the one thing to do about it.

const URL_RE = /https:\/\/[^\s<>"')\]]+/g;
// OpenRouter, when the key's limit or the account's credit cannot cover the reply.
const OPENROUTER_CREDIT = /requires more credits, or fewer max_tokens\. You requested up to (\d+) tokens, but can only afford (\d+)\./;

// Antigravity turning a turn away, as its hook said it: "generating and
// executing: transport error (ResourceExhausted, HTTP 429): Individual quota
// reached. Please upgrade your subscription to increase your limits. Resets in
// 2h29m59s." Without "quota reached" it is a short rate limit.
const AGY_429 = /\(ResourceExhausted, HTTP 429\)/;
const AGY_QUOTA = /\bquota reached\b/i;
const RESETS_IN = /\bResets in\s+((?:\d+[dhms])+)/i;

const count = (digits) => Number(digits).toLocaleString("en-US");

// "2h29m59s" -> "2h 29m": days and hours, or minutes alone, seconds dropped.
function resetWords(span) {
  const part = (unit) => Number(new RegExp(`(\\d+)${unit}`).exec(span)?.[1] ?? 0);
  const [d, h, m] = [part("d"), part("h"), part("m")];
  return [d && `${d}d`, h && `${h}h`, !d && m && `${m}m`].filter(Boolean).join(" ") || "under a minute";
}

// -> [string | { href, label }]
export function noticeParts(text) {
  const said = String(text ?? "");
  const credit = OPENROUTER_CREDIT.exec(said);
  if (credit) {
    // OpenRouter names the key's limit whenever the key has one, even when it
    // is the account that has run out, so both ways on are offered.
    const key = said.match(URL_RE)?.find((url) => /^https:\/\/openrouter\.ai\/.*\/keys\//.test(url));
    const parts = [`OpenRouter is out of credit. This reply could use up to ${count(credit[1])} tokens and the credit left pays for ${count(credit[2])}. `, { href: "https://openrouter.ai/settings/credits", label: "Add credit" }];
    if (key) parts.push(" or ", { href: key.replace(/[.,;:!?]+$/, ""), label: "raise the key's limit" });
    return parts;
  }
  if (AGY_429.test(said)) {
    if (!AGY_QUOTA.test(said)) return ["Antigravity turned this turn away as over its rate limit. Send it again in a moment, or switch this chat to another model."];
    const reset = RESETS_IN.exec(said)?.[1];
    return [`Antigravity has used up its quota for this model${reset ? ` and resets in ${resetWords(reset)}` : ""}. Switch this chat to another model to keep going, or send again after the reset.`];
  }
  const parts = [];
  let at = 0;
  for (const found of said.matchAll(URL_RE)) {
    // A full stop or comma after an address ends the sentence, not the address.
    const href = found[0].replace(/[.,;:!?]+$/, "");
    if (found.index > at) parts.push(said.slice(at, found.index));
    parts.push({ href, label: new URL(href).hostname.replace(/^www\./, "") });
    at = found.index + href.length;
  }
  if (at < said.length) parts.push(said.slice(at));
  return parts;
}
