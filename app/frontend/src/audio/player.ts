import {captureRate, observeOutput, playedVoice} from "./echoReference";
import {ambient} from "./ambient";
import {s16leToFloat32} from "./pcm";
import {voiceInterpolation} from "./voiceInterpolation";

const MOUTH_ATTACK = .60;
const MOUTH_RELEASE = .25;
const MOUTH_GAIN = 3;
const VOLUME_RAMP_SEC = .005;
const DEVICE_RECOVERY_MS = 1500;

interface WorkletOutMsg {
  type: "rms" | "drain";
  rms?: number;
  sequence: number;
}

/** A mono PCM output shared by live speech, replay and voice audition.
 * During duplex speech match the microphone clock. The worklet consumes
 * the original PCM and reports only audio actually sent to the output. */
export class TtsPlayer {
  onMouthOpen: ((value: number) => void) | null = null;
  onDrain: (() => void) | null = null;
  /** A non-silent block has reached this live worklet. No claim about hardware audibility. */
  onRendered: (() => void) | null = null;
  onUnavailable: (() => void) | null = null;

  private unobserve?: () => void;
  private ctx: AudioContext | null = null;
  private node: AudioWorkletNode | null = null;
  private gain: GainNode | null = null;
  private initPromise: Promise<void> | null = null;
  private recovery?: ReturnType<typeof setTimeout>;
  private pending: Float32Array[] = [];
  private pushed = 0;
  private clearedThrough = 0;
  private mouth = 0;
  private _playing = false;
  private volume = 1;
  private paused = false;
  private rate = 24000;
  private playbackRate = 24000;

  private readonly duplex: boolean;

  constructor({duplex = false} = {}) {
    this.duplex = duplex;
  }

  private clock() {
    const mic = captureRate();
    return mic && mic > this.rate && Number.isSafeInteger(this.rate) ? mic : this.rate;
  }

  setSampleRate(hz: number) {
    if (!hz || hz === this.rate) return;
    if (this.ctx) this.dispose();
    this.rate = hz;
  }

  setVolume(level: number) {
    if (!Number.isFinite(level)) return;
    const volume = Math.max(0, Math.min(1, level));
    if (this.volume === volume) return;
    const muteChanged = (this.volume === 0) !== (volume === 0);
    this.volume = volume;
    const gain = this.gain?.gain;
    if (gain && this.ctx) {
      const now = this.ctx.currentTime;
      const current = gain.value;
      if (gain.cancelAndHoldAtTime) gain.cancelAndHoldAtTime(now);
      else gain.cancelScheduledValues(now);
      gain.setValueAtTime(current, now);
      gain.linearRampToValueAtTime(volume, now + VOLUME_RAMP_SEC);
    }
    if (this.duplex && muteChanged) {
      this.node?.port.postMessage({type: "audible", enabled: volume > 0});
    }
    if (!volume) this.quiet();
  }

  /** A settings click can precede the first PCM by a cold model startup. */
  activate() {
    if (!this.ctx) {
      // A chat can become duplex during any word. Start it on the same
      // device clock as a future microphone, without requesting mic access.
      const device = this.duplex ? new AudioContext() : undefined;
      if (device && device.sampleRate >= this.rate) {
        this.ctx = device;
      } else {
        if (device) void device.close().catch(() => {});
        this.ctx = new AudioContext({sampleRate: this.clock()});
      }
      this.playbackRate = this.ctx.sampleRate || this.rate;
    }
    const ctx = this.ctx;
    if (ctx.state === "suspended" || ctx.state === "interrupted") {
      if (this.node) this.resumeOutput(ctx);
      else void ctx.resume().catch(() => {});
    }
    return ctx;
  }

  // A replay may already be entirely queued when the device is interrupted.
  // No further push will wake it, and a blocked resume() may never settle.
  private resumeOutput(ctx: AudioContext) {
    if (!this._playing || this.paused || this.recovery !== undefined) return;
    this.recovery = setTimeout(() => {
      this.recovery = undefined;
      if (this.ctx === ctx && ctx.state !== "running" && this._playing && !this.paused)
        this.unavailable();
    }, DEVICE_RECOVERY_MS);
    void ctx.resume().catch(() => {}); // The deadline also covers a rejected resume.
  }

  private cancelRecovery() {
    clearTimeout(this.recovery);
    this.recovery = undefined;
  }

  push(pcm: Uint8Array) {
    if (pcm.byteLength < 2) return;
    if (!this.duplex && this.ctx && !this._playing && this.clock() !== this.playbackRate) this.dispose();
    const samples = s16leToFloat32(pcm);
    this._playing = true;
    if (this.node) {
      this.activate();
      this.postSamples(this.node, samples);
      return;
    }
    this.pending.push(samples);
    if (!this.initPromise) {
      const loading: Promise<void> = this.init().catch(() => {
        if (this.initPromise !== loading) return;
        this.unavailable();
      });
      this.initPromise = loading;
    }
  }

  setPaused(paused: boolean) {
    if (this.paused === paused) return;
    this.paused = paused;
    this.node?.port.postMessage({type: "pause", paused});
    if (paused) {
      this.cancelRecovery();
      this.quiet();
    } else if (this.ctx && this._playing) this.activate();
  }

  private quiet() {
    ambient.speech(this, false);
    this.mouth = 0;
    this.onMouthOpen?.(0);
  }

  stop() {
    this.cancelRecovery();
    this.pending = [];
    this.clearedThrough = this.pushed;
    this.node?.port.postMessage({type: "clear"});
    this._playing = false;
    this.quiet();
  }

  get playing() { return this._playing; }
  get audible() { return this._playing && !this.paused && this.volume > 0 && this.ctx?.state === "running"; }

  private unavailable() {
    const inUse = this._playing;
    this.dispose();
    if (inUse) this.onUnavailable?.();
  }

  dispose() {
    const {ctx, node, gain} = this;
    const releasing = node && ctx?.state === "running";
    this.stop();
    if (ctx) ctx.onstatechange = null;
    if (node) {
      node.port.onmessage = null;
      node.onprocessorerror = null;
    }
    this.unobserve?.();
    this.unobserve = undefined;
    this.node = null;
    this.gain = null;
    this.ctx = null;
    this.initPromise = null;
    const close = () => {
      node?.port.close();
      node?.disconnect();
      gain?.disconnect();
      if (ctx && ctx.state !== "closed") void ctx.close().catch(() => {});
    };
    // Let the worklet finish the 3 ms release it started on clear. It owns
    // no queued samples or UI callbacks once detached.
    if (releasing) setTimeout(close, 16);
    else close();
  }

  private async init() {
    const ctx = this.activate();
    await ctx.audioWorklet.addModule("/worklets/pcm-player.js");
    if (this.ctx !== ctx) return;
    if (ctx.state !== "running") throw new Error("Voice playback blocked");

    // Build the coefficients outside the real-time thread. Rate changes
    // happen between utterances, never in the middle of a queued sentence.
    const interpolation = voiceInterpolation(this.rate, this.playbackRate);
    const node = new AudioWorkletNode(ctx, "pcm-player", {
      processorOptions: this.duplex ? {...interpolation, duplex: true} : interpolation,
    });
    node.port.onmessage = (ev: MessageEvent<WorkletOutMsg | {type:"reference"; samples:Float32Array; firstFrame:number}>) => {
      if (this.node !== node) return;
      if (ev.data.type === "reference") {
        if (this.audible) playedVoice(node.port, ev.data.samples, this.playbackRate, ev.data.firstFrame);
      } else this.onWorkletMsg(ev.data);
    };
    node.onprocessorerror = () => {
      if (this.node !== node) return;
      this.unavailable();
    };
    ctx.onstatechange = () => {
      if (this.ctx !== ctx) return;
      if (ctx.state === "running") return this.cancelRecovery();
      if (ctx.state === "closed") return this.unavailable();
      this.quiet();
      this.resumeOutput(ctx);
    };
    node.port.postMessage({type: "pause", paused: this.paused});
    if (this.duplex && !this.volume) node.port.postMessage({type: "audible", enabled: false});
    const gain = ctx.createGain();
    gain.gain.value = this.volume;
    node.connect(gain);
    gain.connect(ctx.destination);
    this.gain = gain;
    this.node = node;
    this.unobserve = observeOutput(node.port);
    for (const samples of this.pending) this.postSamples(node, samples);
    this.pending = [];
  }

  private postSamples(node: AudioWorkletNode, samples: Float32Array) {
    node.port.postMessage({type: "push", sequence: ++this.pushed, samples}, [samples.buffer]);
  }

  private onWorkletMsg(msg: WorkletOutMsg) {
    if (!msg || !this._playing || !Number.isSafeInteger(msg.sequence) ||
        msg.sequence <= this.clearedThrough || msg.sequence > this.pushed) return;
    if (msg.type === "rms" && this.audible) {
      const rms = msg.rms ?? 0;
      if (!Number.isFinite(rms) || rms < 0) return;
      const voiced = rms * this.volume > .001;
      if (voiced) this.onRendered?.();
      ambient.speech(this, voiced);
      const target = Math.min(1, rms * MOUTH_GAIN);
      this.mouth += (target - this.mouth) * (target > this.mouth ? MOUTH_ATTACK : MOUTH_RELEASE);
      this.onMouthOpen?.(this.mouth);
    } else if (msg.type === "drain" && msg.sequence === this.pushed) {
      // A drain can cross a newer push in transit to the audio thread.
      // Late meters from the previous sentence must not credit its successor.
      this.clearedThrough = msg.sequence;
      this.cancelRecovery();
      this._playing = false;
      this.quiet();
      this.onDrain?.();
    }
  }
}
