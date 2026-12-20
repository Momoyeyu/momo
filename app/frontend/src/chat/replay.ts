import {resolveChatLang} from "../i18n";
import {ttsConfigured} from "../lib/asr";
import {getSettings} from "../lib/store";
import type {ChatMessage} from "../lib/types";
import {acknowledgePresentation, acquireReplay, meetingIdentity} from "../services/meetingClient";
import {streamSpeech} from "../services/ttsClient";
import type {AudioOutput} from "./audioOutput";

interface Replay {
  owner: NonNullable<ReturnType<typeof meetingIdentity>>;
  permit: ReturnType<typeof acquireReplay>;
  abort: AbortController;
  drained?: () => void;
  finalizing?: Promise<void>;
}

async function acknowledge(replay: Replay, outcome: "completed" | "stopped") {
  const {runId, token, generation, text} = await replay.permit;
  await acknowledgePresentation(runId, token, generation, outcome, outcome === "completed" ? text : "", replay.owner);
}

/** A replay borrows presentation ownership, never appending to the transcript. */
export class HistoryReplay {
  private current?: Replay;

  constructor(private readonly output: Pick<AudioOutput, "push" | "sampleRate" | "stop" | "setPaused" | "playing">) {}

  drained() { this.current?.drained?.(); }

  async play(message: ChatMessage) {
    if (this.current || message.role !== "assistant" || !message.text.trim() ||
        !message.runId || !message.eventId) return;
    const owner = meetingIdentity();
    const settings = getSettings();
    if (!owner || !ttsConfigured(settings.tts)) return;
    const replay: Replay = {
      owner,
      permit: acquireReplay(message.runId, message.eventId),
      abort: new AbortController(),
    };
    this.current = replay;
    const {signal} = replay.abort;
    try {
      const permit = await replay.permit;
      if (signal.aborted) return;
      this.output.stop();
      this.output.setPaused(false);
      await streamSpeech(permit.text, {
        lang: resolveChatLang(settings.general), intent: {scene: "replay"},
        signal,
        onSampleRate: hz => { if (!signal.aborted && this.current === replay) this.output.sampleRate(hz); },
        onChunk: pcm => { if (!signal.aborted && this.current === replay) this.output.push(pcm); },
      });
      if (signal.aborted) return;
      if (this.output.playing) {
        await new Promise<void>(resolve => {
          replay.drained = resolve;
          if (!this.output.playing) resolve();
        });
      }
      if (signal.aborted) return;
      replay.finalizing = acknowledge(replay, "completed").catch(async error => {
        // A lost completion must not strand the presentation capability.
        await acknowledge(replay, "stopped").catch(() => {});
        throw error;
      });
      await replay.finalizing;
    } catch (error) {
      if (!signal.aborted && !replay.finalizing) await this.stop();
      throw error;
    } finally {
      if (this.current === replay && !signal.aborted) this.current = undefined;
    }
  }

  async stop() {
    const replay = this.current;
    if (!replay) return;
    if (!replay.finalizing) {
      // Capture an outstanding grant too. A new turn waits for its release.
      replay.finalizing = acknowledge(replay, "stopped");
      replay.abort.abort();
      replay.drained?.();
      this.output.stop();
    }
    await replay.finalizing.catch(() => {});
    if (this.current === replay) this.current = undefined;
  }
}
