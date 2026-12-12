import {MicStreamer} from "../audio/capture";
import {createAsr, type AsrEngine} from "../services/asrClient";

interface Recording {
  mic: MicStreamer;
  asr: AsrEngine;
  ready: boolean;
}

interface InputEvents {
  speechStarted(): void;
  transcript(text: string): void;
  statusChanged(): void;
  error(reason: unknown): void;
}

function release({mic, asr}: Recording) {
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
      onError: reason => { if (current()) this.events.error(reason); },
      onClose: () => { if (current()) this.stop(); },
    });
    const recording = {mic, asr, ready: false};
    this.recording = recording;
    try {
      // Capture only after the recognizer can consume the first PCM frame.
      await asr.connect();
      if (!current()) return;
      await mic.start(pcm => { if (current()) asr.send(pcm); }, {
        onError: reason => {
          if (!current()) return;
          this.stop();
          this.events.error(reason);
        },
      });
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
