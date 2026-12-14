// Talking to Rudder from an Apple Watch (ios/Watch/WatchVoice.swift).
//
// watchOS lets an app hold a WebSocket only while it streams audio, runs a
// call or a workout, so the watch cannot keep the realtime socket the phone
// does (ios/App/VoiceAssistant.swift). This server keeps it instead: one
// OpenAI realtime session per watch conversation, push to talk. Each turn is
// one HTTP request carrying what the user said (16-bit PCM, 24 kHz, mono, as
// a WAV), and its answer is Rudder's spoken reply as a WAV plus what it heard
// and said. Tool calls run here (runVoiceTool), as on a phone call
// (voice-call.ts), so the watch only records and plays.

import { randomBytes } from "node:crypto";
import { WebSocket } from "ws";
import { runVoiceTool, voiceUpdateMessage, voiceUpdates, type VoiceContext, type VoiceSeen } from "./voice.js";

/** The realtime model's PCM rate, both ways. */
export const TURN_SAMPLE_RATE = 24_000;

export type WatchTurn = {
  conversation: string;
  /** What the user said, as transcribed ("" when the transcript did not come in time). */
  heard: string;
  /** What Rudder said. */
  said: string;
  /** Rudder's reply: a 24 kHz mono 16-bit WAV. */
  audio: Buffer;
  /** Rudder ended the conversation (end_conversation). */
  end: boolean;
};

export type WatchConversationStart = {
  /** A realtime client secret minted with the conversation's session. */
  secret: string;
  ctx: VoiceContext;
  /** What Rudder opens with when the first turn has no speech (a tapped agent). */
  opening?: string | null;
};

export type WatchTurnRequest = {
  accountId: string;
  /** The conversation to continue, or null to start one. */
  conversation: string | null;
  /** The user's speech as raw PCM (pcmFromWav), or null for the opening turn. */
  pcm: Buffer | null;
  /** Mints the session of a new conversation; only called when one starts. */
  start: () => Promise<WatchConversationStart>;
};

export type WatchVoiceOptions = {
  /** https://api.openai.com, or a test double. */
  baseUrl: string;
  model: string;
  /** A conversation with no turn for this long is closed. */
  idleMs?: number;
  /** A turn that has not finished after this long fails (a tool can wake the machine, ~90 s). */
  turnMs?: number;
  /** How long a finished turn waits for the transcript of what the user said. */
  transcriptMs?: number;
  log?: (line: string) => void;
};

type ToolCall = { name: string; arguments: string; callId: string };

type RealtimeEvent = {
  type?: string;
  delta?: string;
  transcript?: string;
  response?: Record<string, unknown>;
  error?: { message?: string; code?: string };
};

type Conversation = {
  id: string;
  accountId: string;
  socket: WebSocket;
  ctx: VoiceContext;
  seen: VoiceSeen | null;
  busy: boolean;
  lastTurn: number;
  closed: boolean;
  /** The turn in progress hears every server event, then the close. */
  listener: ((event: RealtimeEvent | "closed") => void) | null;
};

function turnError(status: number, message: string): Error {
  return Object.assign(new Error(message), { status });
}

const AUDIO_CHUNK_BYTES = 96_000;
/** A quarter second: shorter is a tap, not speech (the model refuses under 100 ms). */
const MIN_SPEECH_BYTES = TURN_SAMPLE_RATE / 2;

export class WatchVoice {
  readonly #conversations = new Map<string, Conversation>();
  readonly #options: WatchVoiceOptions;
  readonly #sweep: NodeJS.Timeout;

  constructor(options: WatchVoiceOptions) {
    this.#options = options;
    this.#sweep = setInterval(() => this.#closeIdle(), 15_000);
    this.#sweep.unref?.();
  }

  get size(): number {
    return this.#conversations.size;
  }

  async turn(request: WatchTurnRequest): Promise<WatchTurn> {
    if (request.pcm && request.pcm.length < MIN_SPEECH_BYTES) {
      throw turnError(400, "Rudder did not hear anything. Tap the microphone and talk.");
    }
    let conversation: Conversation;
    let opening: string | null = null;
    if (request.conversation) {
      const known = this.#conversations.get(request.conversation);
      if (!known || known.accountId !== request.accountId || known.closed) {
        throw turnError(404, "That conversation ended. Tap to talk again.");
      }
      if (known.busy) {
        throw turnError(409, "Rudder is still answering the last thing you said.");
      }
      if (!request.pcm) {
        throw turnError(400, "A turn needs the user's speech.");
      }
      conversation = known;
    } else {
      const started = await request.start();
      opening = started.opening?.trim() || null;
      if (!request.pcm && !opening) {
        throw turnError(400, "Say something, or open a conversation about an agent.");
      }
      // One conversation per account: the watch has one microphone.
      for (const other of this.#conversations.values()) {
        if (other.accountId === request.accountId) {
          this.#close(other, "replaced by a new conversation");
        }
      }
      conversation = await this.#open(request.accountId, started);
    }
    conversation.busy = true;
    try {
      return await this.#runTurn(conversation, request.pcm, opening);
    } finally {
      conversation.busy = false;
      conversation.lastTurn = Date.now();
    }
  }

  /** Ends a conversation the user closed on the watch. */
  end(accountId: string, id: string): boolean {
    const conversation = this.#conversations.get(id);
    if (!conversation || conversation.accountId !== accountId) {
      return false;
    }
    this.#close(conversation, "ended on the watch");
    return true;
  }

  closeAll(): void {
    clearInterval(this.#sweep);
    for (const conversation of this.#conversations.values()) {
      this.#close(conversation, "server stopping");
    }
  }

  async #open(accountId: string, started: WatchConversationStart): Promise<Conversation> {
    const url = `${this.#options.baseUrl.replace(/^http/, "ws")}/v1/realtime?model=${encodeURIComponent(this.#options.model)}`;
    const socket = new WebSocket(url, { headers: { authorization: `Bearer ${started.secret}` } });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        socket.terminate();
        reject(turnError(504, "The voice service did not answer."));
      }, 20_000);
      socket.once("open", () => {
        clearTimeout(timer);
        resolve();
      });
      socket.once("error", (error) => {
        clearTimeout(timer);
        reject(turnError(502, `Could not reach the voice service: ${error.message}`));
      });
    });
    let seen: VoiceSeen | null = null;
    try {
      // What is already true when the conversation starts is not news.
      seen = voiceUpdates(started.ctx.projects(), null).seen;
    } catch {
      // Watching starts with the next turn instead.
    }
    const conversation: Conversation = {
      id: randomBytes(16).toString("hex"),
      accountId,
      socket,
      ctx: started.ctx,
      seen,
      busy: false,
      lastTurn: Date.now(),
      closed: false,
      listener: null,
    };
    socket.on("message", (data) => {
      let event: RealtimeEvent;
      try {
        event = JSON.parse(data.toString());
      } catch {
        return;
      }
      conversation.listener?.(event);
    });
    socket.on("close", () => {
      conversation.closed = true;
      this.#conversations.delete(conversation.id);
      conversation.listener?.("closed");
    });
    socket.on("error", (error) => this.#log(conversation, `socket error: ${error.message}`));
    this.#conversations.set(conversation.id, conversation);
    this.#log(conversation, "started");
    return conversation;
  }

  #runTurn(conversation: Conversation, pcm: Buffer | null, opening: string | null): Promise<WatchTurn> {
    const { socket, ctx } = conversation;
    const send = (event: Record<string, unknown>) => socket.send(JSON.stringify(event));
    const systemMessage = (text: string) => send({
      type: "conversation.item.create",
      item: { type: "message", role: "system", content: [{ type: "input_text", text }] },
    });

    return new Promise<WatchTurn>((resolve, reject) => {
      const audio: Buffer[] = [];
      const said: string[] = [];
      let heard = "";
      let end = false;
      let responding = false;
      let answered = false;
      let settled = false;
      let transcriptTimer: NodeJS.Timeout | undefined;

      const settle = (outcome: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(turnTimer);
        clearTimeout(transcriptTimer);
        conversation.listener = null;
        outcome();
      };
      const fail = (error: Error) => settle(() => reject(error));
      const succeed = () => settle(() => {
        const text = said.map((part) => part.trim()).filter(Boolean).join(" ");
        this.#log(conversation, `heard ${JSON.stringify(heard.slice(0, 200))}, said ${JSON.stringify(text.slice(0, 200))}${end ? ", ended" : ""}`);
        resolve({ conversation: conversation.id, heard, said: text, audio: wavFromPcm(Buffer.concat(audio)), end });
      });
      // The transcript of what the user said can come after the answer.
      const answeredNow = () => {
        answered = true;
        if (!pcm || heard) {
          succeed();
          return;
        }
        transcriptTimer = setTimeout(succeed, this.#options.transcriptMs ?? 1_500);
      };
      const turnTimer = setTimeout(() => fail(turnError(504, "Rudder took too long to answer.")), this.#options.turnMs ?? 150_000);

      const runCalls = async (calls: ToolCall[]) => {
        for (const call of calls) {
          const reply = call.name === "end_conversation"
            ? { output: "Ending.", end: true }
            : await runVoiceTool(ctx, call.name, call.arguments).catch((error) => ({
                output: `That did not work: ${error instanceof Error ? error.message : String(error)}`,
                end: false,
              }));
          if (settled) return;
          this.#log(conversation, `tool ${call.name} -> ${reply.output.slice(0, 160)}`);
          send({ type: "conversation.item.create", item: { type: "function_call_output", call_id: call.callId, output: reply.output } });
          end ||= Boolean(reply.end);
        }
        if (end) {
          // The goodbye was spoken with the end_conversation call.
          answeredNow();
          return;
        }
        send({ type: "response.create" });
      };

      conversation.listener = (event) => {
        if (event === "closed") {
          fail(turnError(502, "The voice service hung up. Tap to talk again."));
          return;
        }
        switch (event.type) {
          case "response.output_audio.delta":
          case "response.audio.delta":
            if (event.delta) audio.push(Buffer.from(event.delta, "base64"));
            break;
          case "response.output_audio_transcript.delta":
          case "response.audio_transcript.delta":
            if (said.length === 0) said.push("");
            said[said.length - 1] += event.delta ?? "";
            break;
          case "conversation.item.input_audio_transcription.completed":
            heard = (event.transcript ?? "").trim();
            if (answered) succeed();
            break;
          case "response.created":
            responding = true;
            said.push("");
            break;
          case "response.done": {
            responding = false;
            const response = event.response;
            const status = typeof response?.status === "string" ? response.status : "";
            if (status === "failed") {
              const details = response?.status_details as { error?: { message?: string } } | undefined;
              fail(turnError(502, details?.error?.message ?? "Rudder could not answer that."));
              return;
            }
            // Only finished calls of a finished response run: a cut-off call
            // can carry half its arguments.
            const output = status === "completed" && Array.isArray(response?.output) ? response.output as Record<string, unknown>[] : [];
            const calls = output
              .filter((item) => item.type === "function_call" && item.status === "completed" && typeof item.name === "string" && typeof item.call_id === "string")
              .map((item) => ({ name: item.name as string, arguments: typeof item.arguments === "string" ? item.arguments : "{}", callId: item.call_id as string }));
            if (calls.length) {
              void runCalls(calls);
            } else {
              answeredNow();
            }
            break;
          }
          case "error":
            if (event.error?.code === "input_audio_buffer_commit_empty") {
              fail(turnError(400, "Rudder did not hear anything. Tap the microphone and talk."));
            } else if (!responding) {
              // A refused response.create sends neither created nor done.
              fail(turnError(502, event.error?.message ?? "The voice service reported an error."));
            } else {
              this.#log(conversation, `error: ${event.error?.message ?? "unknown"}`);
            }
            break;
        }
      };

      try {
        const next = voiceUpdates(ctx.projects(), conversation.seen);
        conversation.seen = next.seen;
        if (next.updates.length) {
          systemMessage(voiceUpdateMessage(next.updates));
        }
      } catch (error) {
        this.#log(conversation, `updates: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (opening) {
        systemMessage(opening);
      }
      if (pcm) {
        for (let at = 0; at < pcm.length; at += AUDIO_CHUNK_BYTES) {
          send({ type: "input_audio_buffer.append", audio: pcm.subarray(at, at + AUDIO_CHUNK_BYTES).toString("base64") });
        }
        send({ type: "input_audio_buffer.commit" });
      }
      send({ type: "response.create" });
    });
  }

  #closeIdle(): void {
    const idleMs = this.#options.idleMs ?? 3 * 60_000;
    const now = Date.now();
    for (const conversation of this.#conversations.values()) {
      if (!conversation.busy && now - conversation.lastTurn > idleMs) {
        this.#close(conversation, "idle");
      }
    }
  }

  #close(conversation: Conversation, why: string): void {
    if (conversation.closed) return;
    conversation.closed = true;
    this.#conversations.delete(conversation.id);
    this.#log(conversation, `closed (${why})`);
    conversation.socket.close();
  }

  #log(conversation: Conversation, line: string): void {
    this.#options.log?.(`watch voice ${conversation.accountId.slice(-6)} ${conversation.id.slice(0, 6)}: ${line}`);
  }
}

/**
 * The PCM samples of a WAV the watch recorded. Only what the realtime model
 * takes: 16-bit PCM, 24 kHz, one channel.
 */
export function pcmFromWav(wav: Buffer): Buffer {
  if (wav.length < 12 || wav.toString("ascii", 0, 4) !== "RIFF" || wav.toString("ascii", 8, 12) !== "WAVE") {
    throw turnError(400, "The recording is not a WAV file.");
  }
  let format: { tag: number; channels: number; rate: number; bits: number } | null = null;
  for (let at = 12; at + 8 <= wav.length;) {
    const id = wav.toString("ascii", at, at + 4);
    const size = wav.readUInt32LE(at + 4);
    const body = at + 8;
    if (id === "fmt " && size >= 16 && body + 16 <= wav.length) {
      let tag = wav.readUInt16LE(body);
      // WAVE_FORMAT_EXTENSIBLE names the real format in its subformat GUID.
      if (tag === 0xfffe && size >= 40 && body + 26 <= wav.length) {
        tag = wav.readUInt16LE(body + 24);
      }
      format = { tag, channels: wav.readUInt16LE(body + 2), rate: wav.readUInt32LE(body + 4), bits: wav.readUInt16LE(body + 14) };
    } else if (id === "data") {
      if (!format) {
        throw turnError(400, "The recording has no format before its samples.");
      }
      if (format.tag !== 1 || format.channels !== 1 || format.rate !== TURN_SAMPLE_RATE || format.bits !== 16) {
        throw turnError(400, `The recording must be 16-bit PCM at ${TURN_SAMPLE_RATE} Hz, mono (got format ${format.tag}, ${format.channels} channels, ${format.rate} Hz, ${format.bits} bits).`);
      }
      const end = Math.min(wav.length, body + size);
      return wav.subarray(body, end - ((end - body) % 2));
    }
    at = body + size + (size % 2);
  }
  throw turnError(400, "The recording has no samples.");
}

/** A 24 kHz mono 16-bit WAV around raw PCM. */
export function wavFromPcm(pcm: Buffer): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(TURN_SAMPLE_RATE, 24);
  header.writeUInt32LE(TURN_SAMPLE_RATE * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}
