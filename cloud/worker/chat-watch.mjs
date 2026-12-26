// The chats open in the app right now, as Cloud names them (`chat-watch`,
// cloud/src/chat-watch.ts). Each is checked ten times a second, and Cloud hears
// `chat-changed` at once when there are new words in it or its agent's status
// changed. Tool steps are most of what an agent writes, and wait for the app's
// next poll. A check stats the few files the chat was read from (transcripts.mjs
// transcriptPoll). A session that keeps growing is read again at most a tenth
// of the time.
import { setTimeout as sleep } from "node:timers/promises";

const CHECK_MS = 100;

/** `poll(workspaceId, runId)` is the chat's { body } now; `send(message)` posts one control message. */
export function createChatWatch({ poll, send, log }) {
  const watched = new Map();

  async function watch(workspaceId, runId, signal) {
    let told = news(poll(workspaceId, runId).body);
    let pause = CHECK_MS;
    for (;;) {
      await sleep(pause, undefined, { signal });
      const at = performance.now();
      const now = news(poll(workspaceId, runId).body);
      pause = Math.min(1000, Math.max(CHECK_MS, (performance.now() - at) * 10));
      if (now === told) continue;
      told = now;
      send({ type: "chat-changed", workspaceId, runId });
    }
  }

  return {
    set({ workspaceId, runId, on }) {
      const key = `${workspaceId} ${runId}`;
      watched.get(key)?.abort();
      watched.delete(key);
      if (on !== true) return;
      const stop = new AbortController();
      watched.set(key, stop);
      watch(workspaceId, runId, stop.signal).catch((error) => {
        // The app still reads this chat every second.
        if (!stop.signal.aborted) log(`chat watch ended: ${error.message}`);
      });
    },
    /** The control socket dropped: Cloud names the open chats again on the next one. */
    clear() {
      for (const stop of watched.values()) stop.abort();
      watched.clear();
    },
  };
}

function news(body) {
  const message = body.messages.findLast((m) => m.role !== "tool");
  return JSON.stringify([body.status, body.attention, message?.id, message?.text?.length]);
}
