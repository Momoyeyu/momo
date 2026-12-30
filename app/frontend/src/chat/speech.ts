import {AUDIO_GRACE_MS, firstAudioBudget, observeFirstAudio} from "../audio/voiceTiming";
import {trailingQuietSamples} from "../audio/pcm";
import {resolveChatLang} from "../i18n";
import {ttsConfigured} from "../lib/asr";
import {getSettings} from "../lib/store";
import type {PerformanceCue} from "../stage/performanceTypes";
import {roomPhase, type RoomPhase} from "../stage/roomTime";
import {streamSpeech, type SpeechIntent} from "../services/ttsClient";
import {probeTts} from "../services/probe";
import {cancelWarmup} from "../services/ttsWarmup";
import type {AudioOutput} from "./audioOutput";
import type {SpokenLines} from "./spokenLines";
import type {SentenceIdentity} from "../services/chatClient";

interface Utterance {
  capture?: ReturnType<SpokenLines["capture"]>;
  rate?: number;
  eventId?: string;
  appliedRate?: number;
  pushed?: boolean;
  drained?: boolean;
  failed?: boolean;
  quietTailSamples?: number;
  text: string;
  language: string;
  intent: SpeechIntent;
  controller: AbortController;
  chunks: Uint8Array[];
  leadIn?: {timer: ReturnType<typeof setTimeout>; bytesLeft: number};
  waitMs: number;
  started: boolean;
  received: boolean;
  done: boolean;
}

export {AUDIO_GRACE_MS};
const PREFETCH_LINES = 2;
// A 640 ms burst can arrive 56 ms short of the next one. Include device
// scheduling jitter, but release a completed or well-stocked stream early.
const STARTUP_AUDIO_MS = 720;
const MAX_LEAD_IN_MS = 112;

// Only the opening face can guide a whole, unsplit line. A later expression
// still plays on stage, but must not change the preceding words or the BGM.
function faceMood(face: PerformanceCue["expression"], phase: RoomPhase): NonNullable<SpeechIntent["mood"]> {
  if (!face || !Number.isFinite(face.intensity) || face.intensity <= 0) return "neutral";
  if (face.name === "concern") return "comfort";
  if (face.name === "shy") return "quiet";
  // The service softens neutral speech at night. Let explicit directions
  // override it, but a smile alone should not wake the player.
  if (face.name === "happy" && phase !== "night") return "bright";
  return "neutral";
}

/** Synthesize ahead, but feed the player only in subtitle order. One queue per turn. */
export class SpeechQueue {
  private readonly items = new Map<number, Utterance>();
  private current = 0;
  private paused = false;
  private reported = false;
  private readonly played = new Map<string, "rendered" | "drained">();
  private turnMood?: NonNullable<SpeechIntent["mood"]>;
  private pendingFace?: PerformanceCue["expression"];

  constructor(
    private readonly output: Pick<AudioOutput, "push" | "playing" | "sampleRate">,
    private readonly changed: () => void,
    private readonly error: (reason: unknown) => void,
    private readonly recordings?: SpokenLines,
  ) {}

  enqueue(index: number, text: string, cues: readonly PerformanceCue[] = [], opening = false, identity?: SentenceIdentity) {
    // Pi emits one ACT mood for a whole reply, possibly in a control-only
    // event. Keep it local to this turn, including any prefetched sentences.
    const mood = cues.find(cue => cue?.mood)?.mood;
    if (mood === "neutral" || mood === "bright" || mood === "quiet" || mood === "comfort") this.turnMood = mood;
    // A standalone cue belongs to the next sentence. Match the stage when
    // a correction and the original face share the same subtitle offset.
    for (const cue of cues) {
      if (cue?.offset === 0 && "expression" in cue) this.pendingFace = cue.expression;
    }
    if (!text.trim()) return;
    const face = this.pendingFace;
    this.pendingFace = undefined;
    const {tts, general} = getSettings();
    if (general.voiceMuted || general.voiceVolume === 0 || !ttsConfigured(tts)) return;
    const priming = cancelWarmup();
    const language = resolveChatLang(general);
    const phase = roomPhase(new Date().getHours());
    const item: Utterance = {
      eventId: identity?.eventId,
      capture: identity && this.recordings?.capture(identity, text, language),
      text, language, waitMs: firstAudioBudget(tts, text),
      intent: {mood: this.turnMood ?? faceMood(face, phase), scene: opening ? "intro" : phase},
      controller: new AbortController(), chunks: [], received: false, started: false, done: false,
    };
    this.items.set(index, item);
    this.prefetch();
    // An immediate reply can replace the silent startup sample while the
    // GPU is still loading. Only a reachable v1 gateway changes this one
    // deadline. Offline and third-party endpoints keep their normal budget.
    if (priming) {
      const {signal} = item.controller;
      void probeTts(tts, signal).then(({ok, resident}) => {
        if (!ok || resident === undefined || item.done || item.received || signal.aborted) return;
        item.waitMs = Math.max(item.waitMs, resident ? 6_000 : 45_000);
      });
    }
  }

  // Count prefetched audio, including completed clips awaiting their subtitle.
  // Limit GPU work and queued PCM even when the entire reply arrives in a burst.
  private prefetch() {
    let position = 0;
    for (const item of this.items.values()) {
      if (position > PREFETCH_LINES) break;
      if (!item.started) {
        item.started = true;
        void this.synthesize(item);
      }
      if (position === 0 && !item.received && !item.done) break;
      position++;
    }
  }

  private async synthesize(item: Utterance) {
    const {signal} = item.controller;
    const voice = getSettings().tts;
    const started = performance.now();
    try {
      await streamSpeech(item.text, {
        lang: item.language, intent: item.intent, signal,
        onSampleRate: hz => { item.rate = hz; },
        onChunk: pcm => {
          if (signal.aborted || item.done) return;
          const first = !item.received;
          item.received = true;
          item.capture?.append(pcm);
          item.chunks.push(pcm);
          if (this.items.get(this.current) === item) this.deliver(item, pcm.byteLength, first);
          if (first) {
            observeFirstAudio(voice, item.text, performance.now() - started);
            this.prefetch();
          }
        },
      });
    } catch (reason) {
      item.failed = true;
      item.capture = undefined;
      item.quietTailSamples = undefined;
      item.chunks.length = 0;
      if (!signal.aborted && !this.reported) {
        this.reported = true;
        this.error(reason);
      }
    } finally {
      item.done = true;
      if (this.items.get(this.current) === item) this.creditDrain(item);
      if (!signal.aborted && !item.received) this.prefetch();
      if (!signal.aborted && this.items.get(this.current) === item) {
        this.releaseLeadIn(item);
        this.changed();
      }
    }
  }

  private deliver(item: Utterance, bytes: number, first: boolean) {
    if (this.paused) return;
    // Only a live first packet starts a deadline. A prefetched sentence
    // already waited for its turn. Replays never pass through this queue.
    if (first && item.rate) {
      const targetBytes = 2 * item.rate * STARTUP_AUDIO_MS / 1000;
      if (bytes < targetBytes) {
        const timer = setTimeout(() => this.releaseLeadIn(item), MAX_LEAD_IN_MS);
        item.leadIn = {timer, bytesLeft: targetBytes};
      }
    }
    if (item.leadIn) {
      item.leadIn.bytesLeft -= bytes;
      if (item.leadIn.bytesLeft > 0) return;
      this.releaseLeadIn(item);
    } else this.flush();
  }

  private releaseLeadIn(item: Utterance) {
    if (!item.leadIn) return;
    clearTimeout(item.leadIn.timer);
    item.leadIn = undefined;
    if (this.items.get(this.current) === item) this.flush();
  }

  private flush() {
    const item = this.items.get(this.current);
    if (!item?.chunks.length || this.paused || item.leadIn) return;
    // A future stream's sample rate must not reset the current audio device.
    if (item.rate !== undefined && item.rate !== item.appliedRate) {
      this.output.sampleRate(item.rate);
      item.appliedRate = item.rate;
    }
    for (const pcm of item.chunks) {
      // Only measure packets handed to the device. A quiet packet can extend
      // a spoken line's tail but an entirely silent response earns no credit.
      const quiet = trailingQuietSamples(pcm);
      if (quiet * 2 < pcm.byteLength) item.quietTailSamples = quiet;
      else if (item.quietTailSamples !== undefined) item.quietTailSamples += quiet;
      item.pushed = true;
      item.drained = false;
      this.output.push(pcm);
    }
    item.chunks.length = 0; // The device owns the samples now.
  }

  /** A submitted buffer, time spent revealing text and replay are not playback evidence. */
  rendered() {
    const item = this.items.get(this.current);
    if (this.paused || !item?.pushed || !item.eventId || this.played.has(item.eventId)) return;
    this.played.set(item.eventId, "rendered");
  }

  /** A buffered or prefetched line does not establish that the player is listening. */
  get renderedLine() {
    const item = this.items.get(this.current);
    if (item?.eventId && this.output.playing && this.played.get(item.eventId) === "rendered")
      return item.text;
  }

  outputDrained() {
    const item = this.items.get(this.current);
    if (!item?.pushed || this.paused) return;
    item.drained = true;
    this.creditDrain(item);
  }

  private creditDrain(item: Utterance) {
    // A stream can starve between chunks or finish after the worklet.
    // Neither the last push nor the last drain in isolation suffices.
    if (item.done && !item.failed && item.drained && !item.chunks.length && item.eventId &&
        this.played.get(item.eventId) === "rendered") this.played.set(item.eventId, "drained");
  }

  playback() {
    return Array.from(this.played, ([eventId, state]) => ({eventId, state})).slice(-32);
  }

  pause(paused: boolean) {
    this.paused = paused;
    if (!paused) this.flush();
  }

  /** Silence that has already played at the end of this line. */
  get trailingQuietMs(): number {
    const item = this.items.get(this.current);
    if (!item?.rate || !item.done || item.chunks.length || this.output.playing) return 0;
    return Math.floor((item.quietTailSamples ?? 0) * 1000 / item.rate);
  }

  get firstAudioGrace(): number {
    return this.items.get(this.current)?.waitMs ?? AUDIO_GRACE_MS;
  }

  /** Never delay initial text. Retire only after the measured voice deadline. */
  state(fullyVisibleMs: number): "silent" | "waiting" | "playing" | "drained" {
    const item = this.items.get(this.current);
    if (!item) return "silent";
    if (item.received) {
      if (!item.done || this.output.playing || item.chunks.length) return "playing";
      if (item.rate) item.capture?.drained(item.rate);
      item.capture = undefined;
      return "drained";
    }
    if (!item.done && fullyVisibleMs < item.waitMs) return "waiting";
    this.retire(this.current);
    this.prefetch();
    return "silent";
  }

  advance(index: number) {
    if (index === this.current) return;
    this.retire(this.current);
    this.current = index;
    this.flush();
    this.prefetch();
  }

  private retire(index: number) {
    const item = this.items.get(index);
    if (!item) return;
    this.items.delete(index);
    clearTimeout(item.leadIn?.timer);
    item.chunks.length = 0;
    if (!item.done) item.controller.abort();
  }

  clear() {
    this.pendingFace = undefined;
    for (const index of this.items.keys()) this.retire(index);
  }
}
