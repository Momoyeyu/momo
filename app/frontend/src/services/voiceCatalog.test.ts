import { afterEach, expect, it, vi } from "vitest";
import { command } from "../../../contracts/commands";
import { installVoices, voices } from "../lib/voices";
import { runtimeFetch } from "./runtime";
import { fetchVoiceSample, loadVoices } from "./voiceCatalog";

vi.mock("./runtime", () => ({ runtimeFetch: vi.fn() }));
const request = vi.mocked(runtimeFetch);
afterEach(() => {
  request.mockReset();
  vi.restoreAllMocks();
  installVoices({ voices: [], portraits: {} });
});

it("loads metadata alone, discarding ambiguous IDs and dangling portrait mappings", async () => {
  const valid = { id: "clip-1", language: "ja", names: { zh: "样本", ja: "サンプル", en: "Sample" } };
  const duplicate = { ...valid, id: "duplicate" };
  request.mockResolvedValueOnce(Response.json({
    voices: [
      null, { ...valid, id: undefined }, { ...valid, id: null }, valid,
      ...["../path", "custom", "follow", "a".repeat(49)].map(id => ({ ...valid, id })),
      duplicate, { ...duplicate, language: "zh" },
      { ...valid, id: "other", language: "xx" },
      { ...valid, id: "blank", names: { ...valid.names, en: " " } },
      { ...valid, id: "missing", names: { en: "Sample", zh: "样本" } },
    ],
    portraits: { "momo-k1": "duplicate", "momo-k2": valid.id, unknown: valid.id },
  }));
  await loadVoices();
  expect(request).toHaveBeenCalledExactlyOnceWith(command("speech.voices"), { signal: expect.any(AbortSignal) });
  expect(voices()).toEqual({ voices: [valid], portraits: { "momo-k2": valid.id } });
});

it("allows startup to finish on an older server or invalid JSON", async () => {
  request.mockResolvedValueOnce(new Response(null, { status: 404 })).mockResolvedValueOnce(new Response("{"));
  await loadVoices();
  await loadVoices();
  expect(request).toHaveBeenCalledTimes(2);
  expect(voices().voices).toEqual([]);
});

it("bounds the startup request and tolerates a local catalog timeout", async () => {
  const deadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
  request.mockImplementationOnce((_target, init) => new Promise<Response>((_resolve, reject) => {
    const signal = init?.signal;
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
  }));
  const pending = loadVoices();
  expect(timeout).toHaveBeenCalledExactlyOnceWith(1800);
  deadline.abort(new DOMException("Timed out", "TimeoutError"));
  await pending;
  expect(voices().voices).toEqual([]);
});

const headers = (rate: number, type = "audio/pcm") => ({
  "content-type": type, "x-sample-rate": String(rate),
});

it.each([[16_000, 3], [24_000, 4], [32_000, 5], [44_100, 8], [48_000, 10]])(
  "reads only the named local PCM16 sample at %i Hz for %i seconds",
  async (rate, seconds) => {
    const signal = new AbortController().signal;
    const bytes = new Uint8Array(rate * seconds * 2);
    bytes.set([1, 128, 255, 127]);
    bytes[bytes.length - 1] = 42;
    request.mockResolvedValueOnce(new Response(bytes, { headers: headers(rate, "audio/pcm; format=s16le") }));
    const sample = await fetchVoiceSample("clip-1", signal);
    expect(request).toHaveBeenCalledExactlyOnceWith(command("speech.sample", "clip-1"), { signal });
    expect(sample.rate).toBe(rate);
    expect(sample.pcm.byteLength).toBe(bytes.length);
    expect(sample.pcm.subarray(0, 4)).toEqual(bytes.subarray(0, 4));
    expect(sample.pcm.at(-1)).toBe(42);
  },
);

const invalidHeaders: Record<string, string>[] = [
  headers(15_999), headers(48_001), headers(32_000.5), headers(NaN),
  headers(32_000, "audio/wav"), { "content-type": "audio/pcm" }, { "x-sample-rate": "32000" },
];
it.each(invalidHeaders)("releases the unread producer for invalid PCM headers %j", async metadata => {
  const cancel = vi.fn();
  request.mockResolvedValueOnce(new Response(new ReadableStream({ cancel }), { headers: metadata }));
  await expect(fetchVoiceSample("clip-1", new AbortController().signal)).rejects.toThrow("Invalid sample format");
  expect(cancel).toHaveBeenCalledOnce();
});

it.each([0, 48_000 * 6 - 2, 48_000 * 6 + 1, 48_000 * 20 + 2])(
  "rejects a truncated, misaligned or oversized 48 kHz body of %i bytes",
  async size => {
    request.mockResolvedValueOnce(new Response(new Uint8Array(size), { headers: headers(48_000) }));
    await expect(fetchVoiceSample("clip-1", new AbortController().signal)).rejects.toThrow("Invalid sample duration");
  },
);

it("propagates cancellation during a pending sample read without retrying or requesting synthesis", async () => {
  const controller = new AbortController();
  let started!: () => void;
  const reading = new Promise<void>(resolve => { started = resolve; });
  request.mockImplementationOnce(async (_target, init) => new Response(new ReadableStream({
    start(stream) {
      const signal = init?.signal;
      stream.enqueue(new Uint8Array([1, 2]));
      signal?.addEventListener("abort", () => stream.error(signal.reason), { once: true });
    },
    // The queue starts full. Pull only runs once the client consumes the first chunk.
    pull() { started(); },
  }), { headers: headers(32_000) }));
  const pending = fetchVoiceSample("clip-1", controller.signal);
  await reading;
  controller.abort();
  await expect(pending).rejects.toBe(controller.signal.reason);
  expect(request).toHaveBeenCalledOnce();
});

it("reports a sample removed since startup without trying another source", async () => {
  request.mockResolvedValueOnce(new Response(null, { status: 404 }));
  await expect(fetchVoiceSample("removed", new AbortController().signal)).rejects.toMatchObject({ status: 404 });
  expect(request).toHaveBeenCalledOnce();
});
