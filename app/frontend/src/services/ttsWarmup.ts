import {SPEAKER_NAME} from "../lib/settingsSchema";
import {TtsPlayer} from "../audio/player";
import {observeFirstAudio, forgetVoiceTiming} from "../audio/voiceTiming";
// One short synthesis per effective voice. Keep PCM only while a listener is
// waiting: a silent warmup never enters playback, history or persistent state.
import { getState, flushPendingState, subscribe } from "../lib/store";
import { ttsConfigured, ttsEndpoint } from "../lib/asr";
import { streamSpeech } from "./ttsClient";

const freshnessMs = 5 * 60_000;
const retryMs = 15_000;
const auditionText = `Hi，我是 ${SPEAKER_NAME}`;
// Match the backend speech budget so an idle GPU has time to load the model.
const synthesisTimeoutMs = 120_000;
type Listener = (chunk: Uint8Array, rate: number) => void;
type Sample = { rate: number; chunks: Uint8Array[]; listener?: Listener };
let flight: { key: string; controller: AbortController; sample: Sample; result: Promise<Sample> } | undefined;
let recent = { key: "", until: 0 };

export function cancelWarmup() {
  const waitingForVoice = !!flight && !flight.sample.chunks.length;
  flight?.controller.abort();
  flight = undefined;
  return waitingForVoice;
}

export function invalidateWarmup() {
  cancelWarmup();
  recent = { key: "", until: 0 };
  forgetVoiceTiming();
}

function prepareVoice(listener?: Listener): Promise<Sample | undefined> {
  const { tts } = getState().settings;
  if (!ttsConfigured(tts)) return Promise.resolve(undefined);
  const key = JSON.stringify([tts.engine, ttsEndpoint(tts), tts.voice, tts.prompt]);
  if (flight?.key === key) {
    if (listener) {
      flight.sample.listener = listener;
      for (const chunk of flight.sample.chunks) listener(chunk, flight.sample.rate);
    }
    return flight.result;
  }
  cancelWarmup();
  if (!listener && recent.key === key && Date.now() < recent.until) return Promise.resolve(undefined);
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(synthesisTimeoutMs)]);
  const sample: Sample = { rate: 0, chunks: [], listener };
  const result = (async () => {
    await flushPendingState(); // speech reads the committed configuration on the server
    signal.throwIfAborted();
    const started = performance.now();
    await streamSpeech(auditionText, {
      lang: "zh", intent: {scene: "preview"}, signal,
      onSampleRate: rate => { sample.rate = rate; },
      onChunk: chunk => {
        if (signal.aborted) return;
        if (!sample.chunks.length) observeFirstAudio(tts, auditionText, performance.now() - started);
        sample.chunks.push(chunk);
        sample.listener?.(chunk, sample.rate);
      },
    });
    signal.throwIfAborted();
    if (!sample.chunks.length) throw new Error("Empty speech");
    recent = { key, until: Date.now() + freshnessMs };
    return sample;
  })().catch(error => {
    if (!controller.signal.aborted) recent = { key, until: Date.now() + retryMs };
    throw error;
  }).finally(() => {
    if (flight?.controller === controller) flight = undefined;
  });
  flight = { key, controller, sample, result };
  return result;
}

export function warmVoice(): Promise<void> {
  return prepareVoice().then(() => {}, () => {}); // Voice is optional at startup.
}

export async function auditionVoice(signal: AbortSignal) {
  const { tts } = getState().settings;
  if (!ttsEndpoint(tts).url.trim()) return { ok: false, detail: "unconfigured" };
  if (!tts.voice) return { ok: false, detail: "未上传参考音频" };
  signal.throwIfAborted();
  const voice = new TtsPlayer();
  voice.activate();
  const syncVolume = () => {
    const preferences = getState().settings.general;
    voice.setVolume(preferences.voiceMuted ? 0 : preferences.voiceVolume / 100);
  };
  syncVolume();
  const unsubscribe = subscribe(syncVolume);
  let ownedFlight: typeof flight;
  let reject!: (reason: unknown) => void;
  const stopped = new Promise<never>((_, fail) => { reject = fail; });
  const onAbort = () => reject(signal.reason);
  voice.onUnavailable = () => reject(new Error("Voice playback unavailable"));
  signal.addEventListener("abort", onAbort, {once: true});
  const play = (chunk: Uint8Array, rate: number) => {
    if (signal.aborted) return;
    voice.setSampleRate(rate);
    voice.push(chunk);
  };
  try {
    const prepared = prepareVoice(play);
    ownedFlight = flight;
    const sample = await Promise.race([prepared, stopped]);
    signal.throwIfAborted();
    if (!sample) throw new Error("Missing voice");
    if (voice.playing) {
      const drained = new Promise<void>(resolve => { voice.onDrain = resolve; });
      await Promise.race([drained, stopped]);
    }
    signal.throwIfAborted();
    return {ok: true, detail: ""};
  } finally {
    unsubscribe();
    signal.removeEventListener("abort", onAbort);
    if (ownedFlight?.sample.listener === play) {
      ownedFlight.sample.listener = undefined;
      if (flight === ownedFlight) cancelWarmup();
    }
    voice.dispose();
  }
}
