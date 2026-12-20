import {resolveChatLang} from "../i18n";
import {ttsConfigured} from "../lib/asr";
import {getSettings} from "../lib/store";
import {streamSpeech} from "../services/ttsClient";
import {cancelWarmup} from "../services/ttsWarmup";
import type {AudioOutput} from "./audioOutput";

interface Utterance {
  controller: AbortController;
  chunks: Uint8Array[];
  releaseFirst?: () => void;
  sampleRate?: number;
  received: boolean;
  firstAudioGrace: number;
  done: boolean;
}

export const AUDIO_GRACE_MS = 1500;
// IndexTTS must finish a whole WAV before the first PCM can reach the player.
// Limit the wait after subtitle reveal. Playback, errors and cancellation still wake it immediately.
const INDEX_GRACE_MS = 12_000;

/** Synthesize ahead, but feed the player only in subtitle order. One queue per turn. */
export class SpeechQueue {
  private readonly items = new Map<number, Utterance>();
  private current = 0;
  private firstChunk?: Promise<void>;
  private paused = false;
  private reported = false;

  constructor(
    private readonly output: Pick<AudioOutput, "push" | "playing" | "sampleRate">,
    private readonly changed: () => void,
    private readonly error: (reason: unknown) => void,
  ) {}

  enqueue(index: number, text: string) {
    const {tts, general} = getSettings();
    if (!ttsConfigured(tts)) return;
    cancelWarmup();
    const item: Utterance = {
      controller: new AbortController(), chunks: [], received: false, done: false,
      firstAudioGrace: tts.engine === 'index-tts' ? INDEX_GRACE_MS : AUDIO_GRACE_MS,
    };
    this.items.set(index, item);
    // Preserve first-audio priority without serializing all subsequent synthesis.
    const ahead = this.firstChunk;
    if (!ahead) this.firstChunk = new Promise(resolve => { item.releaseFirst = resolve; });
    void this.synthesize(item, text, resolveChatLang(general), ahead);
  }

  private async synthesize(item: Utterance, text: string, lang: string, ahead?: Promise<void>) {
    const {signal} = item.controller;
    try {
      if (ahead) await ahead;
      if (signal.aborted) return;
      await streamSpeech(text, {
        lang, signal,
        onSampleRate: hz => { item.sampleRate = hz; },
        onChunk: pcm => {
          if (signal.aborted || item.done) return;
          if (!item.received) {
            item.received = true;
            item.releaseFirst?.();
          }
          item.chunks.push(pcm);
          if (this.items.get(this.current) === item) this.flush();
        },
      });
    } catch (reason) {
      if (!signal.aborted && !this.reported) {
        this.reported = true;
        this.error(reason);
      }
    } finally {
      item.releaseFirst?.();
      item.done = true;
      if (!signal.aborted && this.items.get(this.current) === item) this.changed();
    }
  }

  private flush() {
    const item = this.items.get(this.current);
    if (!item?.chunks.length || this.paused) return;
    // A future stream's sample rate must not reset the current audio device.
    if (item.sampleRate !== undefined) {
      this.output.sampleRate(item.sampleRate);
      item.sampleRate = undefined;
    }
    for (const pcm of item.chunks) this.output.push(pcm);
    item.chunks.length = 0; // The device owns the samples now.
  }

  pause(paused: boolean) {
    this.paused = paused;
    if (!paused) this.flush();
  }

  get firstAudioGrace() {
    return this.items.get(this.current)?.firstAudioGrace ?? AUDIO_GRACE_MS;
  }

  /** Wait for first PCM after full reveal, then retire that request. */
  state(fullyVisibleMs: number): "silent" | "waiting" | "playing" | "drained" {
    const item = this.items.get(this.current);
    if (!item) return "silent";
    if (item.received) return item.done && !this.output.playing ? "drained" : "playing";
    if (!item.done && fullyVisibleMs < item.firstAudioGrace) return "waiting";
    this.retire(this.current);
    return "silent";
  }

  advance(index: number) {
    if (index === this.current) return;
    this.retire(this.current);
    this.current = index;
    this.flush();
  }

  private retire(index: number) {
    const item = this.items.get(index);
    if (!item) return;
    this.items.delete(index);
    item.chunks.length = 0;
    item.releaseFirst?.();
    if (!item.done) item.controller.abort();
  }

  clear() {
    for (const index of this.items.keys()) this.retire(index);
    this.firstChunk = undefined;
  }
}
