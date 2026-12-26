import {afterEach, expect, it, vi} from "vitest";
import {ambient} from "./ambient";
import {MicStreamer} from "./capture";

const ambientMicrophone = vi.hoisted(() => vi.fn());
vi.mock("./ambient", () => ({ambient: {microphone: ambientMicrophone}}));

class FakeTrack {
  readyState = "live";
  listeners: Array<() => void> = [];
  stop = vi.fn(() => { this.readyState = "ended"; });
  addEventListener = vi.fn((type: string, fn: () => void) => type === "ended" && this.listeners.push(fn));
  emitEnded = () => this.listeners.forEach(fn => fn());
}
function makeStream() {
  const track = new FakeTrack();
  return {track, getTracks: vi.fn(() => [track]), getAudioTracks: vi.fn(() => [track])};
}
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return {promise, resolve, reject};
}

type MockFn = ReturnType<typeof vi.fn>;
const sources: Array<{connect: MockFn; disconnect: MockFn}> = [];
const contexts: FakeContext[] = [], nodes: FakeNode[] = [], streamers: MicStreamer[] = [];
const addModule = vi.fn(async () => {}), gum = vi.fn(async () => makeStream());
let contextError: unknown;
class FakeContext {
  sampleRate = 16000;
  state = "suspended";
  destination = {};
  audioWorklet = {addModule};
  resume = vi.fn(async () => { this.state = "running"; });
  close = vi.fn(async () => { this.state = "closed"; });
  createMediaStreamSource = vi.fn(() => {
    const source = {connect: vi.fn(), disconnect: vi.fn()};
    sources.push(source);
    return source;
  });
  constructor() {
    if (contextError) throw contextError;
    contexts.push(this);
  }
}
class FakeNode {
  port = {onmessage: null as null | ((e: {data: Float32Array}) => void), close: vi.fn()};
  onprocessorerror: null | (() => void) = null;
  connect = vi.fn();
  disconnect = vi.fn();
  constructor() { nodes.push(this); }
}

function setup() {
  contexts.length = nodes.length = sources.length = 0;
  contextError = undefined;
  addModule.mockReset().mockImplementation(async () => {});
  gum.mockReset().mockImplementation(async () => makeStream());
  vi.stubGlobal("navigator", {mediaDevices: {getUserMedia: gum}});
  vi.stubGlobal("AudioContext", FakeContext);
  vi.stubGlobal("AudioWorkletNode", FakeNode);
  const streamer = new MicStreamer();
  streamers.push(streamer);
  return {streamer, mic: vi.mocked(ambient.microphone)};
}
afterEach(() => {
  streamers.splice(0).forEach(s => s.cancel());
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});
const noneCalled = (...fns: MockFn[]) => fns.forEach(fn => expect(fn).not.toHaveBeenCalled());
function cleaned(i = 0) {
  expect([contexts[i].state, nodes[i].port.onmessage, nodes[i].onprocessorerror]).toEqual(["closed", null, null]);
  const mocks = [nodes[i].port.close, nodes[i].disconnect, sources[i].disconnect];
  mocks.forEach(m => expect(m).toHaveBeenCalledTimes(1));
}

it("requests AEC audio, frames 16 kHz PCM with tail flush and releases on stop", async () => {
  const {streamer, mic} = setup();
  const onChunk = vi.fn(), onError = vi.fn();
  await streamer.start(onChunk, {onError});
  expect(gum).toHaveBeenCalledWith({audio: {channelCount: 1, echoCancellation: true, noiseSuppression: true}});
  expect(addModule).toHaveBeenCalledWith("/worklets/microphone.js");
  expect(nodes[0].connect).toHaveBeenCalledWith(contexts[0].destination);
  expect(mic).toHaveBeenLastCalledWith(streamer, true);
  const deliver = nodes[0].port.onmessage!;
  deliver({data: new Float32Array(256)});
  expect(onChunk).not.toHaveBeenCalled();
  deliver({data: new Float32Array(256).fill(1)});
  deliver({data: new Float32Array(1024).fill(0.5)});
  deliver({data: new Float32Array(300).fill(0.25)});
  expect(onChunk).toHaveBeenCalledTimes(3);
  const first = onChunk.mock.calls[0][0], view = new DataView(first.buffer, first.byteOffset, first.byteLength);
  expect([view.getInt16(0, true), view.getInt16(512, true)]).toEqual([0, 32767]);
  streamer.stop();
  expect(onChunk.mock.calls.map(([pcm]) => pcm.byteLength)).toEqual([1024, 1024, 1024, 600]);
  cleaned();
  expect(mic).toHaveBeenLastCalledWith(streamer, false);
  noneCalled(onError);
});

it.each(["cancelled", "replacement", "concurrent"] as const)("stops superseded grant when %s", async mode => {
  const {streamer, mic} = setup();
  const p1 = deferred<ReturnType<typeof makeStream>>(), p2 = deferred<ReturnType<typeof makeStream>>();
  const s1 = makeStream(), s2 = makeStream();
  gum.mockReturnValueOnce(p1.promise).mockReturnValueOnce(p2.promise);
  const c1 = vi.fn(), c2 = vi.fn(), e1 = vi.fn();
  const first = streamer.start(c1, {onError: e1});
  if (mode !== "concurrent") streamer.cancel();
  const second = mode === "cancelled" ? undefined : streamer.start(c2);
  if (mode === "replacement") {
    p2.resolve(s2);
    await second;
  }
  p1.resolve(s1);
  await expect(first).resolves.toBeUndefined();
  expect(s1.track.stop).toHaveBeenCalledTimes(1);
  if (mode === "cancelled") {
    expect([contexts, nodes, mic.mock.calls]).toEqual([[], [], []]);
  } else {
    p2.resolve(s2);
    await second;
    expect([s2.track.stop.mock.calls, contexts.length, nodes.length]).toEqual([[], 1, 1]);
  }
  expect(mic).not.toHaveBeenCalledWith(streamer, false);
  noneCalled(c1, e1);
  nodes[0]?.port.onmessage?.({data: new Float32Array(512).fill(0.5)});
  expect(c2).toHaveBeenCalledTimes(mode === "cancelled" ? 0 : 1);
});

it("ignores stale messages, processor errors and track endings", async () => {
  const {streamer, mic} = setup();
  const s1 = makeStream(), s2 = makeStream();
  gum.mockResolvedValueOnce(s1).mockResolvedValueOnce(s2);
  const c1 = vi.fn(), c2 = vi.fn(), e1 = vi.fn(), e2 = vi.fn();
  await streamer.start(c1, {onError: e1});
  const oldNode = nodes[0], staleMsg = oldNode.port.onmessage!, staleErr = oldNode.onprocessorerror!;
  await streamer.start(c2, {onError: e2});
  cleaned();
  mic.mockClear();
  staleMsg({data: new Float32Array(1024).fill(0.8)});
  staleErr();
  s1.track.emitEnded();
  noneCalled(c1, c2, e1, e2);
  expect([mic.mock.calls, s2.track.stop.mock.calls, contexts[1].state]).toEqual([[], [], "running"]);
  nodes[1].port.onmessage!({data: new Float32Array(512).fill(0.5)});
  expect(c2).toHaveBeenCalledTimes(1);
});

it("reports an ended track once and fully releases the graph", async () => {
  const {streamer, mic} = setup();
  const stream = makeStream();
  gum.mockResolvedValueOnce(stream);
  const onChunk = vi.fn(), onError = vi.fn();
  await streamer.start(onChunk, {onError});
  const processorError = nodes[0].onprocessorerror!;
  Array.from({length: 2}).forEach(() => stream.track.emitEnded());
  processorError();
  expect(onError.mock.calls).toEqual([[new Error("microphone track ended")]]);
  expect(stream.track.stop).toHaveBeenCalledTimes(1);
  cleaned();
  expect(mic).toHaveBeenLastCalledWith(streamer, false);
  noneCalled(onChunk);
});

it.each(["worklet", "context"] as const)("%s setup failure cleans up and allows retry", async kind => {
  const {streamer, mic} = setup();
  const stream = makeStream(), failure = new Error(`${kind} failed`);
  gum.mockResolvedValueOnce(stream).mockResolvedValueOnce(makeStream());
  if (kind === "worklet") addModule.mockRejectedValueOnce(failure);
  else contextError = failure;
  const onChunk = vi.fn(), onError = vi.fn();
  await expect(streamer.start(onChunk, {onError})).rejects.toBe(failure);
  expect(stream.track.stop).toHaveBeenCalledTimes(1);
  expect([contexts.length, nodes.length]).toEqual(kind === "worklet" ? [1, 0] : [0, 0]);
  if (kind === "worklet") expect(contexts[0].state).toBe("closed");
  expect(mic).not.toHaveBeenCalledWith(streamer, true);
  noneCalled(onChunk, onError);
  contextError = undefined;
  await expect(streamer.start(vi.fn())).resolves.toBeUndefined();
  expect([contexts.length, nodes.length]).toEqual(kind === "worklet" ? [2, 1] : [1, 1]);
});

it("ignores module rejection arriving after cancellation", async () => {
  const {streamer} = setup();
  const load = deferred<void>();
  addModule.mockImplementationOnce(() => load.promise);
  const e1 = vi.fn(), e2 = vi.fn();
  const first = streamer.start(vi.fn(), {onError: e1});
  await vi.waitFor(() => expect(addModule).toHaveBeenCalledTimes(1));
  await streamer.start(vi.fn(), {onError: e2});
  load.reject(new Error("old worklet failed"));
  await expect(first).resolves.toBeUndefined();
  expect([e1.mock.calls, e2.mock.calls, contexts[1].state, nodes.length]).toEqual([[], [], "running", 1]);
});
