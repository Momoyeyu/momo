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

it("attaches the visible room and each sentence's first ACT mood before prefetch", async () => {
  const clock = vi.spyOn(Date.prototype,"getHours").mockReturnValue(22);
  try {
    speech.mockImplementation(async (_text, options) => {options.onChunk(Uint8Array.of(1,0));});
    const queue = new SpeechQueue(output,changed,error);
    queue.enqueue(0, "First", [
      {id:"a",offset:0,motion:"listen"}, {id:"b",offset:0,mood:"comfort"}, {id:"c",offset:4,mood:"bright"},
    ]);
    queue.enqueue(1, "Second");
    queue.enqueue(2, "Opening", [{id:"d",offset:0,mood:"quiet"}],true);
    clock.mockReturnValue(7);
    queue.enqueue(3, "Morning", [{id:"e",offset:0,mood:"bright"}]);
    expect(speech).toHaveBeenCalledTimes(3);
    expect(output.push).toHaveBeenCalledOnce();
    queue.advance(1);
    await vi.waitFor(()=>expect(speech).toHaveBeenCalledTimes(4));
    expect(speech.mock.calls.map(([text, options])=>[text,options.intent])).toEqual([
      ["First",{mood:"comfort",scene:"night"}], ["Second",{mood:"comfort",scene:"night"}],
      ["Opening",{mood:"quiet",scene:"intro"}], ["Morning",{mood:"bright",scene:"morning"}],
    ]);
    expect(output.push).toHaveBeenCalledTimes(2);
  } finally {
    clock.mockRestore();
  }
});

it("carries a standalone mood cue into the next spoken line but never across turns", async () => {
  speech.mockResolvedValue(undefined);
  const queue = new SpeechQueue(output,changed,error);
  queue.enqueue(0,"",[{id:"mood",offset:0,mood:"quiet"}]);
  expect(speech).not.toHaveBeenCalled();
  queue.enqueue(1,"One");
  queue.clear();
  const next = new SpeechQueue(output,changed,error);
  next.enqueue(0,"Two");
  expect(speech.mock.calls.map(([text,options])=>[text,options.intent?.mood])).toEqual([
    ["One","quiet"],["Two","neutral"],
  ]);
});

it("holds a burst to the current line and two ahead, then cancels the rest in one pass", async () => {
  for (let i=0;i<5;i++) holdNextStream();
  const queue = new SpeechQueue(output,changed,error);
  for (let i=0;i<100;i++) queue.enqueue(i,String(i));
  expect(speech).toHaveBeenCalledOnce();
  speech.mock.calls[0][1].onChunk(Uint8Array.of(1,0));
  expect(speech).toHaveBeenCalledTimes(3);
  speech.mock.calls[2][1].onChunk(Uint8Array.of(3,0));
  speech.mock.calls[1][1].onChunk(Uint8Array.of(2,0));
  expect(output.push).toHaveBeenCalledOnce();
  expect(speech).toHaveBeenCalledTimes(3);
  queue.advance(1);
  queue.advance(2);
  expect(speech.mock.calls.map(([text])=>text)).toEqual(["0","1","2","3","4"]);
  expect(output.push.mock.calls.map(([pcm])=>pcm[0])).toEqual([1,2,3]);
  queue.clear();
  for (const [,options] of speech.mock.calls) {
    expect(options.signal?.aborted).toBe(true);
    options.onChunk(Uint8Array.of(9,0));
  }
  await Promise.resolve();
  expect(speech).toHaveBeenCalledTimes(5);
  expect(output.push).toHaveBeenCalledTimes(3);
});

it("keeps completed future clips bounded while subtitles are paused", async () => {
  speech.mockImplementation(async (_text, options)=>{options.onChunk(Uint8Array.of(0,0));});
  const queue = new SpeechQueue(output,changed,error);
  queue.pause(true);
  for (let i=0;i<12;i++) queue.enqueue(i,String(i));
  await Promise.resolve();
  expect(speech).toHaveBeenCalledTimes(3);
  expect(output.push).not.toHaveBeenCalled();
  queue.pause(false);
  for (let i=1;i<12;i++) queue.advance(i);
  expect(speech).toHaveBeenCalledTimes(12);
  expect(output.push).toHaveBeenCalledTimes(12);
});
