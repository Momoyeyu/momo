import {TtsPlayer} from "../audio/player";

/** A failed or disposed device must not prevent the transcript from advancing. */
function optional(effect: () => void) {
  try { effect(); } catch { /* Audio is optional for all turns. */ }
}

/** One device is shared by live speech and authorized history replay. */
export class AudioOutput {
  private readonly player = new TtsPlayer({duplex: true});

  constructor(events: {
    mouth(value: number, playing: boolean): void;
    unavailable(): void;
    rendered(): void;
    drained(): void;
  }) {
    this.player.onMouthOpen = value => events.mouth(value, this.player.audible);
    this.player.onUnavailable = events.unavailable;
    this.player.onRendered = events.rendered;
    this.player.onDrain = events.drained;
  }

  get playing() {
    try { return this.player.playing; } catch { return false; }
  }

  volume(level: number) { optional(() => this.player.setVolume(level)); }
  setPaused(paused: boolean) { optional(() => this.player.setPaused(paused)); }
  sampleRate(hz: number) { optional(() => this.player.setSampleRate(hz)); }
  push(pcm: Uint8Array) { optional(() => this.player.push(pcm)); }
  stop() { optional(() => this.player.stop()); }
  dispose() { optional(() => this.player.dispose()); }
}
