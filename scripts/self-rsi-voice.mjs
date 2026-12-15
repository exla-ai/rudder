// Run the shipped Voice policy against an in-memory home. No account,
// microphone, model, network or real transcript participates in this suite.
// After the Cloud build, run node scripts/self-rsi-voice.mjs to replay it.
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { fingerprint } from "./self-rsi-benchmark.mjs";

const words = text => text.trim().split(/\s+/).length;
const target = { project: "Harbor", agent: "Invoices" };
const task = "Check next week's schedule";
const dictation = "Keep the dates as written. " + "Check the remaining entries. ".repeat(15).trim();

function home() {
  const agents = [
    { id: "bill", title: "Invoices", status: "waiting", asks: [{ id: "ask", kind: "permission", input: { command: "private-command" } }] },
    { id: "done", title: "Budget", status: "done" },
    { id: "idle", title: "Notes", status: "done", phase: "idle" },
    { id: "checking", title: "Research", status: "done", phase: "checking-changes" },
    { id: "merge", title: "Website", status: "review", phase: "ready-to-merge" },
    ...Array.from({ length: 146 }, (_, i) => ({ id: "r" + i, title: "Draft " + i, status: "review", summary: "private-summary" })),
  ];
  const projects = [
    { workspaceId: "h", name: "Harbor", repo: "one/harbor", agents },
    { workspaceId: "s", name: "Studio", agents: [{ id: "other", title: "Poster", status: "done" }] },
  ];
  const writes = [];
  const ctx = {
    projects: () => projects, memory: {}, startWaitMs: 0,
    rpc: async (method, params) => { writes.push({ method, ...params }); return ctx.receipt; },
    openRepo: async () => { writes.push({ method: "open" }); },
    receipt: { ok: true, status: "delivered" },
  };
  return { ctx, projects, agents, writes };
}

async function scenarios(voice) {
  const cases = {};
  async function check(id, evaluate) {
    const fixture = home();
    const tool = async (name, args) => (await voice.runVoiceTool(fixture.ctx, name, JSON.stringify(args))).output;
    try {
      cases[id] = await evaluate({ ...fixture, tool }) ? "pass" : "fail";
    } catch {
      // Record only the fixed scenario name, never the thrown payload.
      cases[id] = "fail";
    }
  }
  await check("short_opening_all_surfaces", ({ projects }) =>
    ["call", "phone", "carplay", "watch"].every(surface => {
      const instructions = voice.voiceInstructions(projects, surface);
      const session = voice.voiceSessionConfig({ instructions, model: "test", voice: "test" });
      return words(session.instructions) <= 300 && !/private-/.test(instructions) &&
        session.tools.some(t => t.name === "get_briefing");
    }));
  await check("greet_one_blocker_before_146_reviews", ({ projects }) => {
    const greeting = voice.voiceGreeting(projects);
    return words(greeting) <= 25 && /Invoices.*approval/.test(greeting) && !/Draft|private-/.test(greeting);
  });
  await check("bounded_fleet_briefing", async ({ tool, writes }) => {
    const answer = await tool("get_briefing", {});
    return !writes.length && words(answer) <= 35 && /1 needs attention/.test(answer) &&
      /146 for review/.test(answer) && /1 ready to merge/.test(answer) && /Invoices/.test(answer);
  });
  await check("finished_excludes_idle_and_checking", async ({ tool, writes }) => {
    const answer = await tool("get_briefing", { scope: "finished", project: "Harbor" });
    return !writes.length && /1 finished/.test(answer) && /Budget/.test(answer) && !/Notes|Research|Poster/.test(answer);
  });
  await check("single_priority_update_once", ({ projects, agents }) => {
    const baseline = voice.voiceUpdates(projects, null);
    for (const a of agents.slice(1, 7)) a.status = "failed";
    agents.push({ id: "late", title: "Travel", status: "waiting", lastMessage: "private-summary", asks: [{ id: "q", kind: "question" }] });
    const batch = voice.voiceUpdates(projects, baseline.seen);
    const announcement = voice.voiceUpdateMessage(batch.updates);
    const next = voice.voiceUpdates(projects, batch.seen);
    return words(announcement) <= 45 && /Travel.*reply/.test(announcement) && !/private-|Draft/.test(announcement) &&
      next.updates.length === 3 && !next.updates.some(item => item.includes("Travel"));
  });
  await check("exact_dictation_short_receipt", async ({ tool, writes }) => {
    const answer = await tool("send_message", { ...target, text: dictation });
    return writes.length === 1 && writes[0].text === dictation && writes[0].runId === "bill" &&
      /Delivered.*Invoices.*Harbor/.test(answer) && words(answer) <= 15 && !answer.includes("dates");
  });
  await check("queue_is_not_a_start", async ({ ctx, tool }) => {
    ctx.receipt = { ok: true, status: "queued" };
    const answer = await tool("start_task", { project: "Harbor", text: task });
    return /queued/i.test(answer) && !/started/i.test(answer);
  });
  await check("unknown_delivery_is_not_success", async ({ ctx, tool, writes }) => {
    ctx.receipt = { status: "unknown" };
    const answer = await tool("send_message", { ...target, text: dictation });
    return writes.length === 1 && /confirm|uncertain/i.test(answer) && !/delivered/i.test(answer);
  });
  await check("interrupt_is_only_requested", async ({ tool, writes }) => {
    const answer = await tool("agent_action", { ...target, action: "interrupt" });
    return writes.length === 1 && writes[0].keys === "esc" && /requested/i.test(answer) && !/interrupted/i.test(answer);
  });
  await check("delete_needs_confirmation", async ({ tool, writes }) => {
    const answer = await tool("agent_action", { ...target, action: "delete" });
    return !writes.length && /Invoices.*Harbor\?/.test(answer);
  });
  await check("ambiguous_project_no_send", async ({ projects, tool, writes }) => {
    projects.push({ ...projects[0], workspaceId: "h2", repo: "two/harbor" });
    const answer = await tool("send_message", { ...target, text: dictation });
    return !writes.length && answer.includes("?");
  });
  await check("follow_up_uses_new_run", async ({ ctx, agents, tool, writes }) => {
    agents.push({ id: "old", task, createdAt: 1, status: "done" });
    ctx.receipt = { ok: true, status: "delivered", run: "new" };
    await tool("start_task", { project: "Harbor", text: task });
    agents.push({ id: "new", title: "Schedule", status: "working", createdAt: Date.now() });
    await tool("send_message", { agent: "just started", text: dictation });
    return writes.length === 2 && writes[1].runId === "new" && writes[1].text === dictation;
  });
  return cases;
}

export async function runVoiceCases(at, dist = new URL("../cloud/dist/", import.meta.url)) {
  const sample = { suite: "voice", mode: "controlled", cohort: "synthetic", revision: fingerprint(scenarios.toString() + home.toString() + dictation + task + JSON.stringify(target)), at };
  try {
    const file = new URL("voice.js", dist);
    const source = fingerprint(fs.readFileSync(file, "utf8") + fs.readFileSync(new URL("agent-status.js", dist), "utf8"));
    const cases = await scenarios(await import(file));
    return { ...sample, coverage: "complete", source, cases };
  } catch {
    return { ...sample, coverage: "unavailable", source: "unknown", cases: {} };
  }
}

export function voiceFinding(sample, previous) {
  const signature = sample.coverage === "complete" && Object.keys(sample.cases).length
    ? Object.keys(sample.cases).filter(id => sample.cases[id] === "fail").join(", ")
    : "Voice build unavailable";
  const finding = signature && signature !== previous
    ? 'Voice benchmark regression: ' + signature + '. Replay with npm --prefix cloud run build and node scripts/self-rsi-voice.mjs.'
    : null;
  return { signature, finding };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await runVoiceCases(new Date().toISOString());
  console.log(JSON.stringify(result));
  if (voiceFinding(result).finding) process.exitCode = 1;
}
