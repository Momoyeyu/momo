import { afterEach, expect, it, vi } from "vitest";
import { MicStreamer } from "../audio/capture";
import { createAsr, type AsrEvents } from "../services/asrClient";
import { Microphone } from "./microphone";

vi.mock("../audio/capture", () => ({
  MicStreamer: class {
    async start(_send: (frame: Uint8Array) => void) {}
    cancel() {}
  },
}));
vi.mock("../services/asrClient", () => ({ createAsr: vi.fn() }));

function setup() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  let send!: (frame: Uint8Array) => void;
  let events!: AsrEvents;
  const connected = new Promise<void>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  const transport = { send: vi.fn(), close: vi.fn(), connect: () => connected };
  vi.mocked(createAsr).mockImplementation((handlers) => {
    events = handlers;
    return transport;
  });
  const capture = vi
    .spyOn(MicStreamer.prototype, "start")
    .mockImplementation(async (callback) => {
      send = callback;
    });
  const cancel = vi.spyOn(MicStreamer.prototype, "cancel");
  const observer = {
    statusChanged: vi.fn(),
    speechStarted: vi.fn(),
    transcript: vi.fn(),
    error: vi.fn(),
  };
  const mic = new Microphone(observer);
  const opening = mic.start();
  return {
    opening,
    mic,
    observer,
    transport,
    capture,
    cancel,
    resolve,
    reject,
    write: (...pcm: number[]) => send(Uint8Array.from(pcm)),
    callbacks: () => events,
  };
}

afterEach(() => vi.restoreAllMocks());

it("keeps the beginning of a cold utterance and flushes once in order", async () => {
  const f = setup();
  expect(f.capture).toHaveBeenCalledOnce();
  f.write(1, 2);
  f.write(3, 4);
  expect(f.transport.send).not.toHaveBeenCalled();
  f.resolve();
  await f.opening;
  f.write(5, 6);
  expect(
    f.transport.send.mock.calls.map(([bytes]) => Array.from(bytes)),
  ).toEqual([
    [1, 2, 3, 4],
    [5, 6],
  ]);
  expect(f.mic.listening).toBe(true);
  f.mic.stop();
});

it.each(["stop", "suspend", "close", "error"])(
  "drops cold frames on %s and ignores a late connection",
  async (reason) => {
    const f = setup();
    f.write(3, 4);
    if (reason === "stop") f.mic.stop();
    if (reason === "suspend") f.mic.suspend();
    if (reason === "close") f.callbacks().onClose?.(1006);
    if (reason === "error") f.reject(Error("fixture"));
    else f.resolve();
    await f.opening;
    f.write(1, 2);
    f.callbacks().onTranscript?.("stale");
    expect(f.transport.send).not.toHaveBeenCalled();
    expect(f.observer.transcript).not.toHaveBeenCalled();
    expect(f.cancel).toHaveBeenCalled();
    expect(f.mic.active).toBe(false);
    expect(f.observer.error).toHaveBeenCalledTimes(reason === "error" ? 1 : 0);
  },
);

it("delivers eight seconds of buffered speech, preserving the short final block", async () => {
  const f = setup();
  const push = f.capture.mock.calls[0][0];
  for (let i = 0; i < 250; i++) push(new Uint8Array(1024).fill(i));
  expect(f.transport.send).not.toHaveBeenCalled();
  f.resolve();
  await f.opening;
  const sent = f.transport.send.mock.calls.map(
    ([bytes]) => bytes as Uint8Array,
  );
  expect(sent.map((bytes) => bytes.byteLength)).toEqual([
    ...Array(31).fill(8192),
    2048,
  ]);
  expect(sent[31].at(-1)).toBe(249);
  expect(f.mic.listening).toBe(true);
  f.mic.stop();
});

it("does not flush another block when the first send closes the transport", async () => {
  const f = setup();
  f.capture.mock.calls[0][0](new Uint8Array(3 * 8192));
  f.transport.send.mockImplementationOnce(() => f.callbacks().onClose?.(1006));
  f.resolve();
  await f.opening;
  expect(f.transport.send).toHaveBeenCalledOnce();
  expect(f.mic.listening).toBe(false);
  expect(f.observer.error).not.toHaveBeenCalled();
});

it("rejects even one extra sample instead of executing only the end of a longer command", async () => {
  const f = setup();
  const callback = f.capture.mock.calls[0][0];
  callback(new Uint8Array(256000));
  callback(new Uint8Array(2));
  f.resolve();
  await f.opening;
  expect(f.transport.send).not.toHaveBeenCalled();
  expect(f.observer.error).toHaveBeenCalledOnce();
  expect(f.mic.active).toBe(false);
});
