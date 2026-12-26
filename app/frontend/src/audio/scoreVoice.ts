import {FlacTrack, type MusicClip} from './flacTrack';

/** A voice owns the sources for one continuously playing score. Only the Web
 * Audio sample clock sets boundaries. Ended events refill the lookahead,
 * never determine the start time of the immediately following segment. */
export class ScoreVoice {
  private sources = new Set<AudioBufferSourceNode>();
  private stopAt = Infinity;
  private nextFrame = 0;
  private index = 0;
  private busy = false;
  private looping = false;
  private closed = false;

  constructor(
    private ctx: BaseAudioContext,
    private gain: GainNode,
    readonly clip: MusicClip,
    private ended: () => void,
  ) {}

  start(at: number) {
    if (this.clip instanceof FlacTrack) {
      this.nextFrame = Math.round(at * this.ctx.sampleRate);
      this.queue(this.clip.first);
      void this.refill();
    } else this.schedule(this.clip, at, true);
  }

  stop(at: number) {
    if (this.closed || this.stopAt <= at) return;
    this.stopAt = at;
    for (const source of this.sources) source.stop(at);
    this.releaseIfSilent();
  }

  private releaseIfSilent() {
    if (this.closed || this.stopAt === Infinity || this.sources.size) return;
    this.closed = true;
    this.ended();
  }

  private get nextTime() { return this.nextFrame / this.ctx.sampleRate; }

  private schedule(clip: AudioBuffer, at: number, loop: boolean, offset = 0) {
    const source = this.ctx.createBufferSource();
    source.buffer = clip;
    source.loop = loop;
    if (loop) source.loopEnd = clip.duration;
    source.connect(this.gain);
    source.onended = () => {
      source.disconnect();
      this.sources.delete(source);
      this.releaseIfSilent();
      if (!loop && !this.closed) void this.refill();
    };
    if (offset) source.start(at, offset);
    else source.start(at);
    this.sources.add(source);
    if (this.stopAt !== Infinity) source.stop(this.stopAt);
  }

  private queue(clip: AudioBuffer) {
    // If the browser was frozen longer than the lookahead, resume the next
    // phrase intact without overlapping expired deadlines or skipping notes.
    this.nextFrame = Math.max(this.nextFrame, Math.round(this.ctx.currentTime * this.ctx.sampleRate));
    this.schedule(clip, this.nextTime, false);
    this.nextFrame += clip.length;
    this.index++;
  }

  private async refill() {
    if (this.closed || this.busy || this.looping || !(this.clip instanceof FlacTrack)) return;
    this.busy = true;
    try {
      // Always leave a successor even when the final part is longer than
      // the lookahead. This keeps the first frame of the next cycle gapless.
      while (this.nextTime < this.stopAt &&
        (this.sources.size < 2 || this.nextTime - this.ctx.currentTime < 3.4)) {
        const index = this.index % this.clip.count;
        const next = await this.clip.part(index);
        if (this.closed || Math.max(this.ctx.currentTime, this.nextTime) >= this.stopAt) return;
        this.queue(next);
      }
    } catch {
      if (this.stopAt !== Infinity) return;
      // A decoder may accept the first frame but reject a nonzero frame number.
      try {
        const {clip, offset} = await this.clip.remainder(this.index % this.clip.count);
        if (this.stopAt !== Infinity) return;
        this.looping = true;
        this.schedule(clip, Math.max(this.ctx.currentTime, this.nextTime), true, offset);
      } catch {
        this.stop(this.ctx.currentTime);
      }
    } finally {
      this.busy = false;
    }
  }
}
