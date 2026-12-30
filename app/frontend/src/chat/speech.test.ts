import {afterEach, expect, it, vi} from "vitest";
import {forgetVoiceTiming, observeFirstAudio} from "../audio/voiceTiming";
import {probeTts} from "../services/probe";
import {cancelWarmup} from "../services/ttsWarmup";
import {getSettings} from "../lib/store";
import {streamSpeech} from "../services/ttsClient";
import {SpokenLines} from "./spokenLines";
import {AUDIO_GRACE_MS, SpeechQueue} from "./speech";

const fixture = vi.hoisted(() => ({engine: "gpt-sovits"}));
vi.mock("../lib/store", () => ({
  getSettings: () => ({tts:{engine:fixture.engine,url:"http://speech.test",indexUrl:"http://index.test",voice:"test"},general:{lang:"zh",chatLang:"zh"}}),
}));
vi.mock("../i18n", () => ({resolveChatLang: () => "zh"}));
vi.mock("../services/probe", () => ({probeTts: vi.fn()}));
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
  vi.useRealTimers();
  output.playing = false;
  forgetVoiceTiming();
  fixture.engine = "gpt-sovits";
  vi.resetAllMocks();
});

it.each([16, 56, 96])("covers a %i ms delivery gap with only one startup deadline", async lag => {
  vi.useFakeTimers();
  const finish = holdNextStream();
  const queue = new SpeechQueue(output, changed, error);
  queue.enqueue(0, "First");
  const cb = speech.mock.calls[0][1];
  cb.onSampleRate?.(32000);
  const arrivals: number[] = [];
  output.push.mockImplementation(() => arrivals.push(Date.now()));
  const origin = Date.now();
  // Both packets of the initial 640 ms burst share a deadline.
  cb.onChunk(new Uint8Array(4082));
  await vi.advanceTimersByTimeAsync(3);
  cb.onChunk(new Uint8Array(36878));
  expect(queue.state(5000)).toBe("playing");
  await vi.advanceTimersByTimeAsync(640 + lag - 3);
  cb.onChunk(new Uint8Array(64000));
  expect(arrivals).toHaveLength(3);
  expect(arrivals[0] - origin).toBe(112);
  expect(arrivals[1]).toBe(arrivals[0]);
  expect(arrivals[2] - arrivals[0]).toBeLessThan(640);
  finish();
  await Promise.resolve();
  expect(output.push).toHaveBeenCalledTimes(3);
});

it("releases the lead-in immediately on sufficient audio or end of stream", async () => {
  vi.useFakeTimers();
  const first = holdNextStream();
  const next = holdNextStream();
  const queue = new SpeechQueue(output, changed, error);
  queue.enqueue(0, "Long");
  queue.enqueue(1, "Short");
  const live = speech.mock.calls[0][1];
  live.onSampleRate?.(22050);
  live.onChunk(new Uint8Array(4410));
  expect(output.push).not.toHaveBeenCalled();
  live.onChunk(new Uint8Array(39690));
  expect(output.push).toHaveBeenCalledTimes(2);
  first();
  await Promise.resolve();
  queue.advance(1);
  const short = speech.mock.calls[1][1];
  short.onSampleRate?.(24000);
  short.onChunk(new Uint8Array(4800));
  expect(output.push).toHaveBeenCalledTimes(2);
  next();
  await Promise.resolve();
  expect(output.push).toHaveBeenCalledTimes(3);
  expect(vi.getTimerCount()).toBe(0);
});

it("drops a cancelled lead-in and never leaks paused audio from a timer", async () => {
  vi.useFakeTimers();
  const done = holdNextStream();
  const queue = new SpeechQueue(output, changed, error);
  queue.enqueue(0, "Old");
  const old = speech.mock.calls[0][1];
  old.onSampleRate?.(32000);
  old.onChunk(new Uint8Array(4096));
  expect(output.push).not.toHaveBeenCalled();
  queue.clear();
  done();
  expect(vi.getTimerCount()).toBe(0);
  const end = holdNextStream();
  queue.enqueue(0, "New");
  const live = speech.mock.calls[1][1];
  live.onSampleRate?.(32000);
  const next = new Uint8Array(8192);
  live.onChunk(next);
  queue.pause(true);
  await vi.advanceTimersByTimeAsync(200);
  expect(output.push).not.toHaveBeenCalled();
  queue.pause(false);
  expect(output.push.mock.calls).toEqual([[next]]);
  end();
  await Promise.resolve();
});

it("never plays a buffered fragment after the provider fails", async () => {
  vi.useFakeTimers();
  speech.mockImplementationOnce(async (_, cb) => {
    cb.onSampleRate?.(32000);
    cb.onChunk(new Uint8Array(4082));
    throw new Error("connection lost");
  });
  const queue = new SpeechQueue(output, changed, error);
  queue.enqueue(0, "Interrupted");
  await vi.advanceTimersByTimeAsync(200);
  expect(error).toHaveBeenCalledOnce();
  expect(output.push).not.toHaveBeenCalled();
  expect(queue.state(0)).toBe("drained");
  expect(vi.getTimerCount()).toBe(0);
});

it("prefetches after first audio without playing future samples or changing sample rate early", async () => {
  vi.useFakeTimers();
  const first = holdNextStream();
  const second = holdNextStream();
  const queue = new SpeechQueue(output, changed, error);
  queue.enqueue(0, "First");
  queue.enqueue(1, "Second");
  expect(speech).toHaveBeenCalledOnce();
  const live = speech.mock.calls[0][1];
  live.onSampleRate?.(24000);
  live.onChunk(Uint8Array.of(1, 0));
  await Promise.resolve();
  expect(speech).toHaveBeenCalledTimes(2);
  const next = speech.mock.calls[1][1];
  next.onSampleRate?.(44100);
  next.onChunk(Uint8Array.of(3, 0));
  second();
  live.onChunk(Uint8Array.of(2, 0));
  expect(output.sampleRate).not.toHaveBeenCalled();
  expect(output.push).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(120);
  expect(output.sampleRate.mock.calls).toEqual([[24000]]);
  expect(output.push.mock.calls).toEqual([[Uint8Array.of(1, 0)], [Uint8Array.of(2, 0)]]);
  output.playing = true;
  first();
  await Promise.resolve();
  expect(queue.state(5000)).toBe("playing");
  output.playing = false;
  expect(queue.state(5000)).toBe("drained");
  queue.advance(1);
  expect(output.push.mock.calls.at(-1)).toEqual([Uint8Array.of(3, 0)]);
  expect(output.sampleRate.mock.calls).toEqual([[24000], [44100]]);
  queue.pause(true);
  queue.pause(false);
  expect(output.push).toHaveBeenCalledTimes(3);
  expect(error).not.toHaveBeenCalled();
});

it("keeps a complete-WAV request alive while the streaming engine would have retired it", async () => {
  fixture.engine = "index-tts";
  const complete = holdNextStream();
  const queue = new SpeechQueue(output, changed, error);
  queue.enqueue(0, "Full WAV");
  // A settings change must not change the deadline of an existing request.
  fixture.engine = "gpt-sovits";
  expect(queue.firstAudioGrace).toBe(12_000);
  expect(queue.state(5500)).toBe("waiting");
  const request = speech.mock.calls[0][1];
  request.onSampleRate?.(22050);
  request.onChunk(Uint8Array.of(12, 1));
  output.playing = true;
  complete();
  await Promise.resolve();
  expect(queue.state(5600)).toBe("playing");
  expect(output.push).toHaveBeenCalledOnce();
  expect(changed).toHaveBeenCalledOnce();
  output.playing = false;
  expect(queue.state(5601)).toBe("drained");
  queue.clear();
});

it("still bounds IndexTTS waits and drops cancelled audio", () => {
  fixture.engine = "index-tts";
  for (const cancel of [false, true]) {
    const complete = holdNextStream();
    const queue = new SpeechQueue(output, changed, error);
    queue.enqueue(0, "Late WAV");
    const request = speech.mock.calls.at(-1)![1];
    expect(queue.state(queue.firstAudioGrace - 1)).toBe("waiting");
    if (cancel) queue.clear();
    expect(queue.state(cancel ? 0 : 12_000)).toBe("silent");
    expect(request.signal?.aborted).toBe(true);
    request.onChunk(Uint8Array.of(4, 5));
    complete();
  }
  expect(output.push).not.toHaveBeenCalled();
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

const face = (name: string, offset = 0, intensity = 1) =>
  ({id: name, offset, expression: {name, intensity}});

it("reads the first face of each line independently, before prefetched audio starts", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 1, 1, 12));
  const queue = new SpeechQueue(output, changed, error);
  holdNextStream();
  speech.mockImplementation(async (_text, callbacks) => { callbacks.onChunk(Uint8Array.of(5, 0)); });
  queue.enqueue(0, "Welcome back.", [face("happy"), face("concern", 7)]);
  queue.enqueue(1, "Just saying.", [face("shy")]);
  queue.enqueue(2, "Is something wrong?", [face("concern")]);
  queue.enqueue(3, "Listening.");
  expect(speech).toHaveBeenCalledOnce();
  speech.mock.calls[0][1].onChunk(Uint8Array.of(5, 0));
  queue.advance(1);
  expect(speech.mock.calls.map(([text, options]) => [text, options.intent])).toEqual([
    ["Welcome back.", {scene: "day", mood: "bright"}],
    ["Just saying.", {scene: "day", mood: "quiet"}],
    ["Is something wrong?", {scene: "day", mood: "comfort"}],
    ["Listening.", {scene: "day", mood: "neutral"}],
  ]);
  queue.clear();
});

it("only a leading expression can guide delivery and only for the next spoken line", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 1, 1, 8));
  speech.mockResolvedValue(undefined);
  const queue = new SpeechQueue(output, changed, error);
  queue.enqueue(0, "", [face("happy")]);
  queue.enqueue(1, " ", [{id: "prop", offset: 0, motion: "hold-gamepad"}]);
  expect(speech).not.toHaveBeenCalled();
  queue.enqueue(2, "Morning!", [], true);
  queue.enqueue(3, "No cue.", [face("happy", 2)]);
  queue.advance(2);
  await Promise.resolve();
  expect(speech.mock.calls[1][1].intent).toEqual({scene: "morning", mood: "neutral"});
  expect(speech.mock.calls[0][1].intent).toEqual({scene: "intro", mood: "bright"});
  queue.clear();
});

it.each(["neutral", "quiet", "bright", "comfort"] as const)(
  "respects an explicit %s direction across faces and consecutive lines", async mood => {
    speech.mockResolvedValue(undefined);
    const queue = new SpeechQueue(output, changed, error);
    queue.enqueue(0, "One", [face("happy"), {id: "tone", offset: 0, mood}]);
    queue.enqueue(1, "Two", [face("shy")]);
    await vi.waitFor(() => expect(speech).toHaveBeenCalledTimes(2));
    expect(speech.mock.calls.map(([, options]) => options.intent?.mood)).toEqual([mood, mood]);
  },
);

it("keeps night playback subdued and leaves non-voice cues out of the request", () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 1, 1, 23));
  speech.mockResolvedValue(undefined);
  const checks = [
    [face("happy")], [face("pout")], [face("surprised")], [face("curious")],
    [face("shy", 0, 0)], [face("shy", 0, NaN)], [face("concern", -1)],
    [face("shy", 1)], [face("shy"), {id: "reset", offset: 0, expression: null}],
    [face("unknown")], [{id: "music", offset: 0, music: "next" as const}],
  ];
  for (const cues of checks) new SpeechQueue(output, changed, error).enqueue(0, "Line", cues);
  expect(speech).toHaveBeenCalledTimes(checks.length);
  for (const [text, opts] of speech.mock.calls) {
    expect(text).toBe("Line");
    expect(opts.intent).toEqual({scene: "night", mood: "neutral"});
  }
  const queue = new SpeechQueue(output, changed, error);
  queue.enqueue(0, "Brilliant!", [{id: "tone", offset: 0, mood: "bright"}]);
  expect(speech.mock.calls.at(-1)?.[1].intent).toEqual({scene: "night", mood: "bright"});
});

it("uses the final face at the same position and clears a pending face on interruption", () => {
  speech.mockResolvedValue(undefined);
  const queue = new SpeechQueue(output, changed, error);
  queue.enqueue(0, "", [face("shy")]);
  queue.clear();
  queue.enqueue(0, "Really?");
  expect(speech.mock.calls[0][1].intent?.mood).toBe("neutral");
  const second = new SpeechQueue(output, changed, error);
  second.enqueue(0, "I'm here.", [face("happy"), face("concern")]);
  expect(speech.mock.calls[1][1].intent?.mood).toBe("comfort");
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

it("keeps a measured non-streaming voice alive beyond the original grace period", async () => {
  observeFirstAudio(getSettings().tts, "First", 3100);
  const finish = holdNextStream();
  const queue = new SpeechQueue(output, changed, error);
  queue.enqueue(0, "Good morning.");
  expect(queue.state(3600)).toBe("waiting");
  expect(queue.firstAudioGrace).toBeLessThanOrEqual(12_000);
  const options = speech.mock.calls[0][1];
  options.onChunk(Uint8Array.of(1,0));
  finish();
  await Promise.resolve();
  expect(options.signal?.aborted).toBe(false);
  expect(output.push).toHaveBeenCalledOnce();
  expect(queue.state(4300)).toBe("drained");
});

it("bounds a cold load and forgets the estimate when the voice is replaced", () => {
  observeFirstAudio(getSettings().tts, "Hi", 35_000);
  const queue = new SpeechQueue(output, changed, error);
  queue.enqueue(0, "A".repeat(500));
  expect(queue.firstAudioGrace).toBe(12_000);
  expect(queue.state(12_000)).toBe("silent");
  forgetVoiceTiming();
  queue.enqueue(1, "Hi");
  queue.advance(1);
  expect(queue.firstAudioGrace).toBe(AUDIO_GRACE_MS);
  queue.clear();
});

it("only archives the complete line after playback has drained", async () => {
  const recordings = new SpokenLines();
  const event = {runId:"run", eventId:"utterance"};
  const queue = new SpeechQueue(output, changed, error, recordings);
  const done = holdNextStream();
  queue.enqueue(0, "First", [], false, event);
  const live = speech.mock.calls[0][1];
  live.onSampleRate?.(32000);
  live.onChunk(Uint8Array.of(4, 3));
  output.playing = true;
  done();
  await Promise.resolve();
  expect(queue.state(0)).toBe("playing");
  expect(recordings.find(event, "First", "zh")).toBeUndefined();
  output.playing = false;
  expect(queue.state(0)).toBe("drained");
  expect(recordings.find(event, "First", "zh")?.pcm).toEqual(Uint8Array.of(4, 3));
  expect(recordings.find(event, "First", "ja")).toBeUndefined();
  expect(recordings.find({...event, runId:"other"}, "First", "zh")).toBeUndefined();
});

it("never archives a prefetched, interrupted or failed line", async () => {
  const recordings = new SpokenLines();
  const event = {runId:"run", eventId:"utterance"};
  const queue = new SpeechQueue(output, changed, error, recordings);
  speech.mockImplementationOnce(async (_, cb) => {
    cb.onSampleRate?.(32000);
    cb.onChunk(Uint8Array.of(4, 3));
    throw new Error("connection lost");
  });
  queue.enqueue(0, "First", [], false, event);
  await Promise.resolve();
  queue.state(0);
  expect(recordings.find(event, "First", "zh")).toBeUndefined();
  speech.mockImplementationOnce(async (_, cb) => {
    cb.onSampleRate?.(32000);
    cb.onChunk(Uint8Array.of(5, 4));
  });
  queue.enqueue(1, "Second", [], false, event);
  await Promise.resolve();
  queue.clear();
  expect(recordings.find(event, "Second", "zh")).toBeUndefined();
});

it("bounds recent audio by bytes and count, invalidating in-flight captures on exit", () => {
  const recordings = new SpokenLines();
  const id = (n:number) => ({runId:"run",eventId:String(n)});
  const clip = (i:number, length:number) => {
    const draft = recordings.capture(id(i), "Hi", "zh")!;
    draft.append(new Uint8Array(length));
    draft.drained(32000);
  };
  for(let i=0;i<25;i++) clip(i,2);
  expect(recordings.find(id(0),"Hi","zh")).toBeUndefined();
  expect(recordings.find(id(1),"Hi","zh")).toBeDefined();
  clip(25, 1024 * 1024 + 2);
  expect(recordings.find(id(25),"Hi","zh")).toBeUndefined();
  for(let i=26;i<32;i++) clip(i,1024*1024);
  expect(recordings.find(id(24),"Hi","zh")).toBeUndefined();
  const draft = recordings.capture(id(32), "Hi", "zh")!;
  draft.append(Uint8Array.of(1,2));
  recordings.clear();
  draft.drained(32000);
  expect(recordings.find(id(32),"Hi","zh")).toBeUndefined();
  expect(recordings.find(id(31),"Hi","zh")).toBeUndefined();
});

it.each([
  [{ok:true, detail:"", resident:false}, 45000],
  [{ok:true, detail:"", resident:true}, 6000],
  [{ok:true, detail:""}, AUDIO_GRACE_MS],
  [{ok:false, detail:"unreachable"}, AUDIO_GRACE_MS],
] as const)("only extends the interrupted startup sample after confirmation (%o)", async (result, limit) => {
  vi.mocked(cancelWarmup).mockReturnValueOnce(true);
  vi.mocked(probeTts).mockResolvedValueOnce(result);
  const finish = holdNextStream();
  const queue = new SpeechQueue(output, changed, error);
  queue.enqueue(0, "Already here?");
  await Promise.resolve();
  queue.enqueue(1, "Listen");
  expect(probeTts).toHaveBeenCalledOnce();
  expect(queue.firstAudioGrace).toBe(limit);
  expect(queue.state(limit - 1)).toBe("waiting");
  queue.clear();
  expect(speech.mock.calls[0][1].signal?.aborted).toBe(true);
  expect(vi.mocked(probeTts).mock.calls[0][1]?.aborted).toBe(true);
  finish();
});

it("retires a silent caption without a grace wait or a clip and plays the next sentence once", async () => {
  const recordings = new SpokenLines();
  const silent = {runId: "turn", eventId: "marks"};
  const next = {runId: "turn", eventId: "reply"};
  const title = "小夏——明天 08:05 见。";
  const queue = new SpeechQueue(output, changed, error, recordings);
  const finishSilent = holdNextStream();
  const finishNext = holdNextStream();
  queue.enqueue(0, "……", [], false, silent);
  queue.enqueue(1, title, [], false, next);
  expect(speech).toHaveBeenCalledOnce();

  finishSilent();
  await Promise.resolve();
  expect(speech.mock.calls.map(([text]) => text)).toEqual(["……", title]);
  expect(queue.state(0)).toBe("silent");
  expect(recordings.find(silent, "……", "zh")).toBeUndefined();

  const audio = speech.mock.calls[1][1];
  audio.onSampleRate?.(24000);
  audio.onChunk(Uint8Array.of(1, 0));
  finishNext();
  await Promise.resolve();
  expect(output.sampleRate).not.toHaveBeenCalled();
  expect(output.push).not.toHaveBeenCalled();

  queue.advance(1);
  expect(queue.state(0)).toBe("drained");
  expect(output.sampleRate).toHaveBeenCalledWith(24000);
  expect(output.push).toHaveBeenCalledOnce();
  expect(recordings.find(next, title, "zh")?.pcm).toEqual(Uint8Array.of(1, 0));
  expect(recordings.find(next, "小夏，明天 8点零5分 见。", "zh")).toBeUndefined();
  expect(error).not.toHaveBeenCalled();
});

it.each([16000, 22050, 24000, 32000, 44100, 48000])("counts the final quiet run only after %i Hz playback drains", async rate => {
  const queue = new SpeechQueue(output, changed, error);
  const finish = holdNextStream();
  queue.enqueue(0, "言いかけて。");
  const {onSampleRate, onChunk} = speech.mock.calls[0][1];
  onSampleRate?.(rate);
  const head = new Uint8Array(rate * 2);
  head[0] = 96;
  const last = new Uint8Array(2 + rate / 5);
  last[0] = 25;
  const quiet = new Uint8Array(rate * 2 / 5);
  onChunk(head);
  onChunk(last);
  onChunk(quiet);
  expect(queue.trailingQuietMs).toBe(0);
  output.playing = true;
  finish();
  await Promise.resolve();
  expect(queue.trailingQuietMs).toBe(0);
  output.playing = false;
  expect(queue.state(1000)).toBe("drained");
  expect(queue.trailingQuietMs).toBe(300);
  expect(output.push.mock.calls.map(x => x[0])).toEqual([head, last, quiet]);
  queue.advance(1);
  expect(queue.trailingQuietMs).toBe(0);
});

it("does not shorten a pause after an empty, inaudible, or broken response", async () => {
  const queue = new SpeechQueue(output, changed, error);
  const finish = holdNextStream();
  queue.enqueue(0, "…");
  const a = speech.mock.calls[0][1];
  a.onSampleRate?.(16000);
  a.onChunk(new Uint8Array(32000));
  finish();
  await Promise.resolve();
  expect(queue.trailingQuietMs).toBe(0);
  speech.mockImplementationOnce(async (_, o) => {
    o.onSampleRate?.(16000);
    const chunk = new Uint8Array(32000);
    chunk[0] = 60;
    o.onChunk(chunk);
    throw Error("lost");
  });
  queue.advance(1);
  queue.enqueue(1, "またね。");
  await Promise.resolve();
  expect(error).toHaveBeenCalledOnce();
  expect(queue.trailingQuietMs).toBe(0);
});

it("resets the tail on a faint pickup and never counts a queued or interrupted clip", async () => {
  const queue = new SpeechQueue(output, changed, error);
  const finish = holdNextStream();
  queue.pause(true);
  queue.enqueue(0, "おかえり。");
  const {onSampleRate, onChunk} = speech.mock.calls[0][1];
  onSampleRate?.(16000);
  onChunk(Uint8Array.of(25, 0));
  onChunk(new Uint8Array(16000));
  onChunk(Uint8Array.of(231, 255));  // −25, just outside the quiet range.
  onChunk(new Uint8Array(640));
  finish();
  await Promise.resolve();
  expect(queue.trailingQuietMs).toBe(0);
  queue.pause(false);
  expect(queue.trailingQuietMs).toBe(20);
  queue.clear();
  expect(queue.trailingQuietMs).toBe(0);
});

it.each([22050,32000,48000])("splits render, producer completion and device drain at %i Hz", async rate=>{
  const finish = holdNextStream();
  const queue = new SpeechQueue(output, changed, error);
  queue.enqueue(0,"Hello",[],false,{eventId:"first"});
  const cb = speech.mock.calls[0][1];
  cb.onSampleRate?.(rate);
  cb.onChunk(new Uint8Array(rate*2));
  queue.enqueue(1,"Next",[],false,{eventId:"second"});
  const next = speech.mock.calls[1][1];
  next.onSampleRate?.(rate);
  next.onChunk(new Uint8Array(rate*2));
  expect(queue.playback()).toEqual([]);
  queue.rendered();
  queue.outputDrained(); // temporary starvation
  expect(queue.playback()).toEqual([{eventId:"first",state:"rendered"}]);
  cb.onChunk(new Uint8Array(rate*2));
  finish();
  await Promise.resolve();
  expect(queue.playback()).toEqual([{eventId:"first",state:"rendered"}]);
  queue.outputDrained();
  expect(queue.playback()).toEqual([{eventId:"first",state:"drained"}]);
  queue.advance(1);
  queue.outputDrained(); // no non-silent evidence for the second line
  expect(queue.playback()).toEqual([{eventId:"first",state:"drained"}]);
  queue.clear();
  queue.rendered();
  queue.outputDrained();
  expect(queue.playback()).toEqual([{eventId:"first",state:"drained"}]);
});

it("does not convert a failed partial stream, mute or pause to a completed playback",async()=>{
  let reject!:(reason:Error)=>void;
  speech.mockReturnValueOnce(new Promise<void>((_,fail)=>{reject=fail;}));
  const queue = new SpeechQueue(output,changed,error);
  queue.enqueue(0,"A",[],false,{eventId:"a"});
  const cb=speech.mock.calls[0][1];
  cb.onSampleRate?.(32000);
  cb.onChunk(new Uint8Array(64000));
  queue.pause(true);
  queue.rendered();
  queue.outputDrained();
  expect(queue.playback()).toEqual([]);
  queue.pause(false);
  queue.rendered();
  reject(new Error("no tail"));
  await Promise.resolve();
  queue.outputDrained();
  expect(queue.playback()).toEqual([{eventId:"a",state:"rendered"}]);
  queue.clear();
  expect(queue.playback()).toEqual([{eventId:"a",state:"rendered"}]);
});
