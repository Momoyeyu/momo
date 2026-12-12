import {afterEach, expect, it, vi} from "vitest";
import {streamSpeech} from "../services/ttsClient";
import {AUDIO_GRACE_MS, SpeechQueue} from "./speech";

vi.mock("../lib/store", () => ({
  getSettings: () => ({tts:{url:"http://speech.test",voice:"test"},general:{lang:"zh",chatLang:"zh"}}),
}));
vi.mock("../i18n", () => ({resolveChatLang: () => "zh"}));
vi.mock("../services/ttsClient", () => ({streamSpeech: vi.fn()}));
vi.mock("../services/ttsWarmup", () => ({cancelWarmup: vi.fn()}));

const speech = vi.mocked(streamSpeech);
const output = {push:vi.fn(), sampleRate:vi.fn(), playing:false};
const changed = vi.fn();
const error = vi.fn();

function holdNextStream() {
  let finish!: () => void;
  speech.mockReturnValueOnce(new Promise<void>(resolve => {finish = resolve;}));
  return finish;
}

afterEach(() => {
  output.playing = false;
  vi.resetAllMocks();
});

it("prefetches after first audio without playing future samples or changing sample rate early", async () => {
  const first = holdNextStream();
  const second = holdNextStream();
  const queue = new SpeechQueue(output, changed, error);
  queue.enqueue(0, "First");
  queue.enqueue(1, "Second");
  expect(speech).toHaveBeenCalledOnce();
  const live = speech.mock.calls[0][1];
  live.onSampleRate?.(24000);
  live.onChunk(Uint8Array.of(1));
  await Promise.resolve();
  const next = speech.mock.calls[1][1];
  next.onSampleRate?.(44100);
  next.onChunk(Uint8Array.of(3));
  second();
  live.onChunk(Uint8Array.of(2));
  expect(output.sampleRate.mock.calls).toEqual([[24000]]);
  expect(output.push.mock.calls).toEqual([[Uint8Array.of(1)], [Uint8Array.of(2)]]);
  output.playing = true;
  first();
  await Promise.resolve();
  expect(queue.state(5000)).toBe("playing");
  output.playing = false;
  expect(queue.state(5000)).toBe("drained");
  queue.advance(1);
  expect(output.push.mock.calls.at(-1)).toEqual([Uint8Array.of(3)]);
  expect(output.sampleRate.mock.calls).toEqual([[24000], [44100]]);
  queue.pause(true);
  queue.pause(false);
  expect(output.push).toHaveBeenCalledTimes(3);
  expect(error).not.toHaveBeenCalled();
});

it("releases a stalled first request and ignores samples that arrive after the grace deadline", async () => {
  const first = holdNextStream();
  const second = holdNextStream();
  const queue = new SpeechQueue(output, changed, error);
  queue.enqueue(0, "First");
  queue.enqueue(1, "Second");
  expect(queue.state(AUDIO_GRACE_MS - 1)).toBe("waiting");
  expect(queue.state(AUDIO_GRACE_MS)).toBe("silent");
  const skipped = speech.mock.calls[0][1];
  expect(skipped.signal?.aborted).toBe(true);
  await Promise.resolve();
  skipped.onChunk(Uint8Array.of(1));
  queue.advance(1);
  speech.mock.calls[1][1].onChunk(Uint8Array.of(2));
  first();
  second();
  await Promise.resolve();
  expect(output.push.mock.calls).toEqual([[Uint8Array.of(2)]]);
  expect(changed).toHaveBeenCalledOnce();
});

it("drops paused, muted and stale chunks, then synthesizes the next unmuted sentence", async () => {
  const previous = holdNextStream();
  const next = holdNextStream();
  const queue = new SpeechQueue(output, changed, error);
  queue.pause(true);
  queue.enqueue(0, "Earlier");
  const old = speech.mock.calls[0][1];
  old.onChunk(Uint8Array.of(1));
  queue.clear();
  queue.pause(false);
  queue.advance(1);
  queue.enqueue(1, "Current");
  old.onChunk(Uint8Array.of(2));
  speech.mock.calls[1][1].onChunk(Uint8Array.of(3));
  previous();
  next();
  await Promise.resolve();
  expect(output.push.mock.calls).toEqual([[Uint8Array.of(3)]]);
  expect(changed).toHaveBeenCalledOnce();
});

it("reports at most one failed stream per turn and still allows text-only progression", async () => {
  speech.mockRejectedValue(new Error("No speech"));
  const queue = new SpeechQueue(output, changed, error);
  queue.enqueue(0, "First");
  queue.enqueue(1, "Second");
  await vi.waitFor(() => expect(speech).toHaveBeenCalledTimes(2));
  expect(queue.state(0)).toBe("silent");
  queue.advance(1);
  expect(queue.state(0)).toBe("silent");
  expect(error).toHaveBeenCalledOnce();
});
