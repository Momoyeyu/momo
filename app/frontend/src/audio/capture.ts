import {ambient} from "./ambient";
import {EchoReference} from "./echoReference";
import {ASR_SAMPLE_RATE, S16leFramer} from "./pcm";

interface MicStreamOpts {
  onError?: (err: unknown) => void;
  frameMs?: number;
}

interface Capture {
  stream: MediaStream;
  context: AudioContext;
  source?: MediaStreamAudioSourceNode;
  node?: AudioWorkletNode;
  framer?: S16leFramer;
  onChunk(pcm: Uint8Array): void;
}

/** A start attempt owns exactly one permission request and one audio graph. */
export class MicStreamer {
  private attempt = 0;
  private active?: Capture;
  private readonly reference = new EchoReference();

  async start(onChunk: Capture["onChunk"], opts?: MicStreamOpts) {
    this.cancel();
    const attempt = this.attempt;
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {channelCount: 1, echoCancellation: true, noiseSuppression: true},
    });
    if (attempt !== this.attempt) {
      for (const track of stream.getTracks()) track.stop();
      return;
    }
    try {
      const context = new AudioContext();
      const capture: Capture = {stream, context, onChunk};
      this.active = capture;
      const fail = (reason: string) => {
        if (this.active !== capture) return;
        this.cancel();
        opts?.onError?.(new Error(reason));
      };
      const track = stream.getAudioTracks()[0];
      if (!track || track.readyState === "ended") throw new Error("microphone track ended");
      track.addEventListener("ended", () => fail("microphone track ended"), {once: true});
      await context.audioWorklet.addModule("/worklets/microphone.js");
      if (this.active !== capture) return;
      await context.resume();
      if (this.active !== capture) return;

      const framer = new S16leFramer(context.sampleRate, ASR_SAMPLE_RATE, opts?.frameMs ?? 32,
        frame => this.reference.reduce(frame));
      capture.framer = framer;
      capture.source = context.createMediaStreamSource(stream);
      const node = new AudioWorkletNode(context, "momo-pcm-capture");
      capture.node = node;
      node.onprocessorerror = () => fail("microphone processor stopped");
      node.port.onmessage = (event: MessageEvent<Float32Array>) => {
        if (this.active !== capture) return;
        for (const pcm of framer.push(event.data, this.reference.isLoopback(event.data))) {
          if (this.active === capture) onChunk(pcm);
        }
      };
      this.reference.start(context.sampleRate);
      capture.source.connect(node);
      node.connect(context.destination); // The processor itself is silent.
      ambient.microphone(this, true);
    } catch (error) {
      if (attempt !== this.attempt) return;
      if (this.active) this.cancel();
      else for (const track of stream.getTracks()) track.stop();
      throw error;
    }
  }

  stop() {
    const capture = this.active;
    const tail = capture?.framer?.flush();
    this.cancel();
    if (tail?.byteLength) capture?.onChunk(tail);
  }

  cancel() {
    this.attempt++;
    const capture = this.active;
    if (!capture) return;
    this.active = undefined;
    const {node, source, stream, context} = capture;
    this.reference.stop();
    ambient.microphone(this, false);
    if (node) {
      node.port.onmessage = null;
      node.onprocessorerror = null;
      node.port.close();
      node.disconnect();
    }
    source?.disconnect();
    for (const track of stream.getTracks()) track.stop();
    if (context.state !== "closed") void context.close().catch(() => {});
  }
}
