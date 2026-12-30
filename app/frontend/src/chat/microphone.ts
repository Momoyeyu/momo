import {MicStreamer} from "../audio/capture";
import {ASR_SAMPLE_RATE} from "../audio/pcm";
import {ServiceError} from "../lib/errors";
import {createAsr, type AsrEngine} from "../services/asrClient";

// 8 seconds of mono s16le, bounded to one native binary frame. Allocate
// only when the first captured samples beat the local recognizer to ready.
const STARTUP_BYTES = 8 * ASR_SAMPLE_RATE * Int16Array.BYTES_PER_ELEMENT;
// 256 ms per packet (eight VAD windows), up to 32 packets for an 8 s backlog.
const FLUSH_BYTES = 8 * 512 * Int16Array.BYTES_PER_ELEMENT;

interface Recording {
  mic: MicStreamer;
  asr: AsrEngine;
  ready: boolean;
  pending?: Uint8Array;
  used: number;
}

interface InputEvents {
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

  async start() {
    if (this.active) return;
    const mic = new MicStreamer();
    const current = () => this.recording?.mic === mic;
    const asr = createAsr({
      onSpeechStarted: () => { if (current()) this.events.speechStarted(); },
      onTranscript: text => { if (current() && text.trim()) this.events.transcript(text); },
      onDraft: (text, revision) => { if (current()) this.events.draft?.(text, revision); },
      onDiscarded: revision => { if (current()) this.events.discarded?.(revision); },
      onError: reason => { if (current()) this.events.error(reason); },
      onClose: () => { if (current()) this.stop(); },
    });
    const recording: Recording = {mic, asr, ready: false, used: 0};
    this.recording = recording;
    try {
      const fail = (reason: unknown) => {
        if (!current()) return;
        this.stop();
        this.events.error(reason);
      };
      const capture = mic.start(pcm => {
        if (!current()) return;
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
