// Talking to Rudder from the Apple Watch (cloud/src/voice-turns.ts): the
// recording's WAV is checked and unwrapped, and a push-to-talk conversation
// against a fake OpenAI realtime server runs a tool call between two
// responses, keeps the conversation for the next turn, and ends on
// end_conversation.
import { test as nodeTest } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";

const here = path.dirname(fileURLToPath(import.meta.url));
const cloudDir = path.join(path.resolve(here, ".."), "cloud");
const built = fs.existsSync(path.join(cloudDir, "dist", "voice-turns.js"));
const test = built ? nodeTest : (name, fn) => nodeTest(name, { skip: "cloud not built (npm --prefix cloud run build)" }, fn);
const turns = built ? await import(path.join(cloudDir, "dist", "voice-turns.js")) : null;

function wav({ rate = 24000, channels = 1, bits = 16, samples = Buffer.alloc(24000), extra = null } = {}) {
  const fmt = Buffer.alloc(24);
  fmt.write("fmt ", 0, "ascii");
  fmt.writeUInt32LE(16, 4);
  fmt.writeUInt16LE(1, 8);
  fmt.writeUInt16LE(channels, 10);
  fmt.writeUInt32LE(rate, 12);
  fmt.writeUInt32LE(rate * channels * bits / 8, 16);
  fmt.writeUInt16LE(channels * bits / 8, 20);
  fmt.writeUInt16LE(bits, 22);
  const data = Buffer.alloc(8);
  data.write("data", 0, "ascii");
  data.writeUInt32LE(samples.length, 4);
  const parts = [fmt, ...(extra ? [extra] : []), data, samples];
  const head = Buffer.alloc(12);
  head.write("RIFF", 0, "ascii");
  head.writeUInt32LE(4 + parts.reduce((sum, part) => sum + part.length, 0), 4);
  head.write("WAVE", 8, "ascii");
  return Buffer.concat([head, ...parts]);
}

test("the watch's WAV is unwrapped, and anything the model cannot take is refused", () => {
  const samples = Buffer.from(Array.from({ length: 4800 }, (_, i) => i % 256));
  // Apple's recorder pads with an FLLR chunk before the samples.
  const filler = Buffer.alloc(8 + 7 + 1);
  filler.write("FLLR", 0, "ascii");
  filler.writeUInt32LE(7, 4);
  assert.deepEqual(turns.pcmFromWav(wav({ samples, extra: filler })), samples);
  assert.deepEqual(turns.pcmFromWav(turns.wavFromPcm(samples)), samples, "the reply's WAV reads back");
  for (const bad of [wav({ rate: 16000 }), wav({ channels: 2 }), Buffer.from("not a wav at all")]) {
    assert.throws(() => turns.pcmFromWav(bad), (error) => error.status === 400);
  }
});

/** A fake realtime server: `script(event, socket)` answers each client event. */
async function fakeRealtime(script) {
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise((resolve) => server.once("listening", resolve));
  const seen = [];
  server.on("connection", (socket, request) => {
    seen.push({ type: "connect", authorization: request.headers.authorization, url: request.url });
    socket.on("message", (data) => {
      const event = JSON.parse(data.toString());
      seen.push(event);
      script(event, (reply) => socket.send(JSON.stringify(reply)));
    });
  });
  return { baseUrl: `http://127.0.0.1:${server.address().port}`, seen, close: () => new Promise((resolve) => server.close(resolve)) };
}

const projects = [{
  workspaceId: "ws1",
  name: "libra",
  agents: [{ id: "run1", title: "Fix the login bug", status: "waiting", updatedAt: Date.now() }],
}];
const ctx = { projects: () => projects, rpc: async () => ({}), openRepo: async () => ({}) };

test("a push-to-talk conversation runs tools between responses and ends on end_conversation", async () => {
  let creates = 0;
  const realtime = await fakeRealtime((event, reply) => {
    if (event.type !== "response.create") return;
    creates += 1;
    if (creates === 1) {
      reply({ type: "response.created", response: { id: "r1" } });
      reply({ type: "error", error: { message: "private-error" } });
      reply({ type: "response.output_audio_transcript.delta", delta: "Let me check." });
      reply({ type: "response.output_audio.delta", delta: Buffer.from([1, 2, 3, 4]).toString("base64") });
      reply({ type: "response.done", response: { id: "r1", status: "completed", output: [{ type: "function_call", status: "completed", name: "get_overview", arguments: "{}", call_id: "c1" }] } });
    } else if (creates === 2) {
      reply({ type: "response.created", response: { id: "r2" } });
      reply({ type: "response.output_audio.delta", delta: Buffer.from([5, 6]).toString("base64") });
      reply({ type: "response.output_audio_transcript.delta", delta: "Fix the login bug needs you." });
      reply({ type: "response.done", response: { id: "r2", status: "completed", output: [] } });
      // The transcript of what the user said arrives after the answer.
      reply({ type: "conversation.item.input_audio_transcription.completed", transcript: " what needs me " });
    } else {
      reply({ type: "response.created", response: { id: "r3" } });
      reply({ type: "response.output_audio_transcript.delta", delta: "Bye." });
      reply({ type: "conversation.item.input_audio_transcription.completed", transcript: "that's all" });
      reply({ type: "response.done", response: { id: "r3", status: "completed", output: [{ type: "function_call", status: "completed", name: "end_conversation", arguments: "{}", call_id: "c2" }] } });
    }
  });
  const logs = [];
  const voice = new turns.WatchVoice({ baseUrl: realtime.baseUrl, model: "gpt-realtime-test", transcriptMs: 2_000, log: (line) => logs.push(line) });
  let starts = 0;
  const start = async () => {
    starts += 1;
    return { secret: "secret-1", ctx };
  };
  try {
    const speech = Buffer.alloc(48_000, 7);
    const first = await voice.turn({ accountId: "acct", conversation: null, pcm: speech, start });
    assert.equal(first.heard, "what needs me");
    assert.equal(first.said, "Let me check. Fix the login bug needs you.");
    assert.equal(first.end, false);
    assert.deepEqual(turns.pcmFromWav(first.audio), Buffer.from([1, 2, 3, 4, 5, 6]));
    assert.equal(realtime.seen[0].authorization, "Bearer secret-1");
    assert.match(realtime.seen[0].url, /model=gpt-realtime-test/);
    const sent = realtime.seen.slice(1).map((event) => event.type);
    assert.deepEqual(sent, ["input_audio_buffer.append", "input_audio_buffer.commit", "response.create", "conversation.item.create", "response.create"]);
    assert.deepEqual(Buffer.from(realtime.seen[1].audio, "base64"), speech);
    const toolOutput = realtime.seen.find((event) => event.item?.type === "function_call_output");
    assert.equal(toolOutput.item.call_id, "c1");
    assert.match(toolOutput.item.output, /Fix the login bug/);

    await assert.rejects(voice.turn({ accountId: "someone else", conversation: first.conversation, pcm: speech, start }), (error) => error.status === 404);
    await assert.rejects(voice.turn({ accountId: "acct", conversation: first.conversation, pcm: Buffer.alloc(100), start }), (error) => error.status === 400);

    const second = await voice.turn({ accountId: "acct", conversation: first.conversation, pcm: speech, start });
    assert.equal(starts, 1, "the next turn reuses the conversation");
    assert.equal(second.conversation, first.conversation);
    assert.equal(second.said, "Bye.");
    assert.equal(second.heard, "that's all");
    assert.equal(second.end, true);
    assert.equal(creates, 3, "no response is asked for after end_conversation");
    assert.ok(voice.end("acct", first.conversation));
    assert.equal(voice.size, 0);
    // Only lifecycle labels reach logs, even when the
    // Watch receives full transcripts and the model receives a private title.
    assert.deepEqual(logs, [
      "watch voice: started",
      "watch voice: realtime error",
      "watch voice: turn completed",
      "watch voice: turn completed, ended",
      "watch voice: closed (ended on the watch)",
    ]);
  } finally {
    voice.closeAll();
    await realtime.close();
  }
});
