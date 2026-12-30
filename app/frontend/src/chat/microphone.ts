import {MicStreamer} from "../audio/capture";
import {ASR_SAMPLE_RATE} from "../audio/pcm";
import {ServiceError} from "../lib/errors";
import {createAsr, type AsrEngine} from "../services/asrClient";

// 8 seconds of mono s16le, bounded to one native binary frame. Allocate
// only when the first captured samples beat the local recognizer to ready.
const STARTUP_MS = 8000;
const STARTUP_BYTES = STARTUP_MS / 1000 * ASR_SAMPLE_RATE * Int16Array.BYTES_PER_ELEMENT;
// 256 ms per packet (eight VAD windows), up to 32 packets for an 8 s backlog.
const FLUSH_BYTES = 8 * 512 * Int16Array.BYTES_PER_ELEMENT;

// Cold microphone frames can beat VAD by a round trip. A local signal
// may park a concurrent keypress. It never generates an onset or a send.
const STARTUP_FRAMES = 12; // 384 ms of newly captured 32 ms audio after ready
const VAD_LOOKAHEAD = 6 * 512;
const STARTUP_GRACE_MS = 750;

function hasSignal(pcm: Uint8Array) {
  const data = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  let supported = 0;
  for (let i = 0; i + 1 < data.byteLength; i += 2) {
    // Require at least 1 ms of samples above the S16 rounding floor.
    if (Math.abs(data.getInt16(i, true)) > 1 && ++supported >= 16) return true;
  }
  return false;
}

interface Recording {
  mic: MicStreamer;
  asr: AsrEngine;
  ready: boolean;
  pending?: Uint8Array;
  used: number;
  startup?: StartupGuard;
}

/** Observes only the first local frames. It has no timer and retains no PCM. */
class StartupGuard {
  private remaining = STARTUP_FRAMES;
  private processed = 0;
  private samples = 0;
  private through = 0;
  private deadline = 0;

  constructor(readonly visit: object) {}

  captured(pcm: Uint8Array, ready: boolean) {
    this.samples += pcm.byteLength / 2;
    if (this.remaining > 0 && hasSignal(pcm)) {
      this.through = this.samples + VAD_LOOKAHEAD;
      this.deadline = performance.now() + (ready ? STARTUP_GRACE_MS : STARTUP_MS);
    }
    if (ready && this.remaining) this.remaining--;
    return this.remaining > 0 || this.waiting;
  }

  flushed() {
    if (this.through) this.deadline = Math.min(this.deadline, performance.now() + STARTUP_GRACE_MS);
  }

  acknowledge(samples: number) {
    if (samples > this.processed && samples <= this.samples) this.processed = samples;
  }

  get waiting() {
    return this.through > this.processed && performance.now() < this.deadline;
  }
}

interface InputEvents {
  visit?(): object | undefined;
  speechStarted(): void;
  transcript(text: string): void;
  draft?(text: string, revision?: number): void;
  discarded?(revision?: number): void;
  statusChanged(): void;
  error(reason: unknown): void;
}

function release(recording: Recording) {
  recording.pending = undefined;
  const {mic, asr} = recording;
  try { mic.cancel(); } catch { /* The hardware may have disconnected. */ }
  try { asr.close(); } catch { /* The recognizer may already be closed. */ }
}

/** Scope capture, permission prompts and recognizer callbacks to the same attempt. */
export class Microphone {
  private recording?: Recording;
  private resumeRequested = false;

  constructor(private readonly events: InputEvents) {}

  get listening() { return !!this.recording?.ready; }

  /** A second click cancels an in-flight connection or permission prompt. */
  get active() { return !!this.recording; }

  conflictsWithTyping(visit: object) {
    const startup = this.recording?.startup;
    return startup?.visit === visit && startup.waiting;
  }

  async start() {
    if (this.active) return;
    const mic = new MicStreamer();
    const current = () => this.recording?.mic === mic;
    const asr = createAsr({
      onSpeechStarted: () => {
        if (!current()) return;
        recording.startup = undefined;
        this.events.speechStarted();
      },
      onProgress: samples => {
        if (current()) recording.startup?.acknowledge(samples);
      },
      onTranscript: text => { if (current() && text.trim()) this.events.transcript(text); },
      onDraft: (text, revision) => { if (current()) this.events.draft?.(text, revision); },
      onDiscarded: revision => { if (current()) this.events.discarded?.(revision); },
      onError: reason => { if (current()) this.events.error(reason); },
      onClose: () => { if (current()) this.stop(); },
    });
    const visit = this.events.visit?.();
    const recording: Recording = {mic, asr, ready: false, used: 0, startup: visit && new StartupGuard(visit)};
    this.recording = recording;
    try {
      const fail = (reason: unknown) => {
        if (!current()) return;
        this.stop();
        this.events.error(reason);
      };
      const capture = mic.start(pcm => {
        if (!current()) return;
        if (recording.startup && !recording.startup.captured(pcm, recording.ready))
          recording.startup = undefined;
        if (recording.ready) return asr.send(pcm);
        if (recording.used + pcm.byteLength > STARTUP_BYTES) {
          // Never dispatch a truncated command missing its first words.
          return fail(new ServiceError("asr", "unreachable"));
        }
        recording.pending ??= new Uint8Array(STARTUP_BYTES);
        recording.pending.set(pcm, recording.used);
        recording.used += pcm.byteLength;
      }, {onError: fail}).then(() => {
        if (!current()) mic.cancel();
      });
      await Promise.all([capture, asr.connect()]);
      if (!current()) return;
      // Deliver buffered audio in order, in small enough blocks for the VAD
      // to report speech onset before decoding a longer, complete sentence.
      if (recording.pending) {
        const pending = recording.pending;
        recording.pending = undefined;
        for (let offset = 0; offset < recording.used && current(); offset += FLUSH_BYTES) {
          asr.send(pending.slice(offset, Math.min(offset + FLUSH_BYTES, recording.used)));
        }
      }
      if (!current()) return;
      // A legacy recognizer can omit progress. Expiry only affects
      // subsequent keypresses. Previously held words are always manual.
      recording.startup?.flushed();
      recording.ready = true;
      this.events.statusChanged();
    } catch (reason) {
      if (current()) this.events.error(reason);
    } finally {
      // A permission grant can arrive after suspension. Dispose that device,
      // including a late capture, without closing a subsequent connection.
      if (!recording.ready) {
        if (current()) this.recording = undefined;
        release(recording);
      }
    }
  }

  suspend() {
    if (!this.active) return;
    this.stop();
    this.resumeRequested = true;
  }

  resume(enabled: boolean) {
    if (!this.resumeRequested && !enabled) return;
    this.resumeRequested = false;
    void this.start();
  }

  stop() {
    this.resumeRequested = false;
    const recording = this.recording;
    if (!recording) return;
    this.recording = undefined;
    release(recording);
    this.events.statusChanged();
  }
}
