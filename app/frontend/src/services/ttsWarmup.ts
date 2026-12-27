import {SPEAKER_NAME} from "../lib/settingsSchema";
import {TtsPlayer} from "../audio/player";
import {observeFirstAudio, forgetVoiceTiming} from "../audio/voiceTiming";
// One short synthesis per effective voice. Keep PCM only while a listener is
// waiting: a silent warmup never enters playback, history or persistent state.
import { voiceChoice } from "../lib/voices";
import { getState, subscribe } from "../lib/store";
import { subscribeReferenceChanged, ttsConfigured, ttsEndpoint, voiceKey } from "../lib/asr";
import { streamSpeech } from "./ttsClient";
import { fetchVoiceSample } from "./voiceCatalog";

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

function inaudible() {
  const {general} = getState().settings;
  return general.voiceMuted || general.voiceVolume === 0;
}

function prepareVoice(listener?: Listener): Promise<Sample | undefined> {
  const { tts } = getState().settings;
  // A lease can preload the engine. Never upload a bundled voice just to prime it.
  if (inaudible() || !ttsConfigured(tts) || (!listener && voiceChoice(tts) !== "custom")) return Promise.resolve(undefined);
  const key = voiceKey(tts);
  if (flight?.key === key && !flight.controller.signal.aborted) {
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
  const check = () => {
    if (inaudible() || voiceKey(getState().settings.tts) !== key) controller.abort();
  };
  const unsubscribe = subscribe(check);
  const unwatchRecording = subscribeReferenceChanged(check);
  const result = (async () => {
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
    unsubscribe();
    unwatchRecording();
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
  if (inaudible()) return { ok: false, detail: "muted" };
  if (!ttsEndpoint(tts).url.trim()) return { ok: false, detail: "unconfigured" };
  if (!ttsConfigured(tts)) return {
    ok: false, detail: voiceChoice(tts) === "custom" ? "未上传参考音频" : "speech.reference_missing",
  };
  return playSample(signal);
}

export function auditionPreset(id: string, signal: AbortSignal) {
  return playSample(signal, id);
}

// The sound page and the service editor can coexist. Supersede the previous
// sample synchronously, including an in-flight local read or the tail of a clip.
let preview: AbortController | undefined;

async function playSample(owner: AbortSignal, preset?: string) {
  owner.throwIfAborted();
  preview?.abort();
  const controller = new AbortController();
  preview = controller;
  const signal = AbortSignal.any([owner, controller.signal, AbortSignal.timeout(preset ? 20_000 : synthesisTimeoutMs)]);
  const initial = voiceKey(getState().settings.tts);
  const voice = new TtsPlayer();
  const syncVolume = () => {
    const {tts, general} = getState().settings;
    if (inaudible() || initial !== voiceKey(tts)) controller.abort();
    voice.setVolume(general.voiceMuted ? 0 : general.voiceVolume / 100);
  };
  const unsubscribe = subscribe(syncVolume);
  const unwatchRecording = subscribeReferenceChanged(syncVolume);
  let ownedFlight: typeof flight;
  let reject!: (reason: unknown) => void;
  const stopped = new Promise<never>((_, fail) => { reject = fail; });
  const onAbort = () => {
    voice.stop();
    reject(signal.reason);
  };
  voice.onUnavailable = () => reject(new Error("Voice playback unavailable"));
  signal.addEventListener("abort", onAbort, {once: true});
  const play = (chunk: Uint8Array, rate: number) => {
    if (signal.aborted) return;
    voice.setSampleRate(rate);
    voice.push(chunk);
  };
  try {
    voice.activate();
    syncVolume();
    if (preset) {
      const {pcm, rate} = await Promise.race([fetchVoiceSample(preset, signal), stopped]);
      signal.throwIfAborted();
      play(pcm, rate);
    } else {
      const prepared = prepareVoice(play);
      if (flight?.sample.listener === play) ownedFlight = flight;
      const sample = await Promise.race([prepared, stopped]);
      signal.throwIfAborted();
      if (!sample) throw new Error("Missing voice");
    }
    if (voice.playing) {
      const drained = new Promise<void>(resolve => { voice.onDrain = resolve; });
      await Promise.race([drained, stopped]);
    }
    signal.throwIfAborted();
    return {ok: true, detail: ""};
  } finally {
    unsubscribe();
    unwatchRecording();
    signal.removeEventListener("abort", onAbort);
    if (preview === controller) preview = undefined;
    if (ownedFlight?.sample.listener === play) {
      ownedFlight.sample.listener = undefined;
      if (flight === ownedFlight) cancelWarmup();
    }
    voice.dispose();
  }
}
