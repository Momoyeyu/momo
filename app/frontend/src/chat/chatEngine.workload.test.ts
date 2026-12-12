import {performance as wall} from "node:perf_hooks";
import {afterEach, beforeEach, expect, it, vi} from "vitest";
import {getSettings, update} from "../lib/store";
import type {StoredMessage} from "../lib/types";
import {chat} from "../services/chatClient";
import {ChatEngine} from "./chatEngine";

vi.mock("../services/chatClient", () => ({
  chat: vi.fn(),
  interrupt: async () => {},
  acknowledgeDisplay: async () => {},
}));
vi.mock("../audio/player", () => ({
  TtsPlayer: class {
    setVolume() {}
    setPaused() {}
    stop() {}
    dispose() {}
  },
}));
vi.mock("../live2d/stage", () => ({getStage: () => ({})}));

const original = getSettings();
beforeEach(() => {
  vi.useFakeTimers();
  update({settings:{
    ...original,
    general: {...original.general, voiceMuted: true, textSpeed: 100},
    llm: {...original.llm, url: "http://llm.test"},
  }});
});
afterEach(() => {
  update({settings: original});
  vi.useRealTimers();
});

function engine() {
  return new ChatEngine({
    onStatus() {}, onDisplay() {}, onAssistantStart() {}, onAssistantDone() {},
    onUserMessage() {}, onSentence() {}, onError(error) { throw error; },
  });
}

interface Playback {
  turn: {disp: {idx:number; reveal:number; emitted:string; doneAt:number; pausedUntil:number}};
  displayTick(turn: Playback["turn"]): void;
}

it("leaves the presentation clock asleep during inference and while hidden", async () => {
  vi.mocked(chat).mockImplementationOnce(async function* () {
    await new Promise(resolve => setTimeout(resolve, 10001));
    yield {t:"sentence", no:0, text:"A response", cues:[], at:"t"};
    yield {t:"done"};
  });
  const chatEngine = engine();
  const tick = vi.spyOn(chatEngine as unknown as Playback, "displayTick");
  try {
    chatEngine.sendText("Question");
    await vi.advanceTimersByTimeAsync(10000);
    const waiting = tick.mock.calls.length;
    chatEngine.setSceneActive(false);
    await vi.advanceTimersByTimeAsync(10000);
    const hidden = tick.mock.calls.length - waiting;
    expect({waiting, hidden}).toEqual({waiting:0, hidden:0});
    expect(chatEngine.history).toHaveLength(0);
    chatEngine.setSceneActive(true);
    await vi.advanceTimersByTimeAsync(40);
    expect(chatEngine.display).toBe("A response");
  } finally {
    chatEngine.dispose();
  }
});

// Replay the same queued frame workload without model, network, animation or timer latency.
// Time is diagnostic only. The assertions check order, identity and the visible prefix.
it.each([100, 10_000])("publishes distinct sentence frames after %i existing entries", async length => {
  const stored: StoredMessage[] = Array.from({length}, (_, i) => ({
    role: "assistant", text: "Previous response", at: "t", eventId: "old-" + i,
  }));
  const count = 512;
  vi.mocked(chat).mockImplementation(async function* () {
    for (let i = 0; i < count; i++) {
      yield {t:"sentence", no:i, eventId:"reply-" + i, text:"好呀，我们接着说吧。🌙", cues:[], at:"t"};
    }
    yield {t:"done"};
  });
  const durations: number[] = [];
  for (let run = 0; run < 8; run++) {
    const chatEngine = engine();
    try {
      chatEngine.loadHistory(stored);
      chatEngine.sendText("Question");
      await vi.advanceTimersByTimeAsync(0);
      const playback = chatEngine as unknown as Playback;
      const start = wall.now();
      for (let i = 0; i < count; i++) {
        const state = playback.turn.disp;
        state.idx = i;
        state.emitted = "";
        state.reveal = state.doneAt = state.pausedUntil = 0;
        playback.displayTick(playback.turn);
      }
      if (run) durations.push(wall.now() - start);
      expect(chatEngine.history).toHaveLength(length + 1 + count);
      expect(chatEngine.history.at(-1)).toMatchObject({eventId:"reply-511", text:"好呀，我们接着说吧。🌙"});
    } finally {
      chatEngine.dispose();
    }
  }
  durations.sort((a, b) => a - b);
  console.info("Chat display workload", {priorMessages:length, frames:count, medianMs:durations[3]});
});
