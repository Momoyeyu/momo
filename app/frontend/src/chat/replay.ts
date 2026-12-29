import {resolveChatLang} from "../i18n";
import {ttsConfigured} from "../lib/asr";
import {getSettings} from "../lib/store";
import type {ChatMessage} from "../lib/types";
import {acknowledgePresentation, acquireReplay, meetingIdentity} from "../services/meetingClient";
import {streamSpeech} from "../services/ttsClient";
import {SpokenLines} from "./spokenLines";
import {isLocalMessage} from "./transcript";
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

  constructor(
    private readonly output: Pick<AudioOutput, "push" | "sampleRate" | "stop" | "setPaused" | "playing">,
    private readonly recordings = new SpokenLines(),
  ) {}

  drained() { this.current?.drained?.(); }

  async play(message: ChatMessage) {
    if (this.current || message.role !== "assistant" || !isLocalMessage(message) || !message.text.trim() ||
        !message.runId || !message.eventId) return;
    const owner = meetingIdentity();
    const settings = getSettings();
    if (!owner || settings.general.voiceMuted || settings.general.voiceVolume === 0 || !ttsConfigured(settings.tts)) return;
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
      const language = resolveChatLang(settings.general);
      const clip = this.recordings.find(message, permit.text, language);
      const capture = !clip ? this.recordings.capture(message, permit.text, language) : undefined;
      let rate = 0;
      if (clip) {
        this.output.sampleRate(clip.rate);
        this.output.push(clip.pcm);
      } else {
        await streamSpeech(permit.text, {
          lang: language, intent: {scene: "replay"}, signal,
          onSampleRate: hz => {
            if (signal.aborted || this.current !== replay) return;
            rate = hz;
            this.output.sampleRate(hz);
          },
          onChunk: pcm => {
            if (signal.aborted || this.current !== replay) return;
            capture?.append(pcm);
            this.output.push(pcm);
          },
        });
      }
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
      capture?.drained(rate);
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
