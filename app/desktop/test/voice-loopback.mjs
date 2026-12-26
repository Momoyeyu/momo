import { expect } from "@playwright/test";

// Runs in the isolated, muted window. Only the current synthesized output
// feeds the track. The platform microphone is never opened.
function installEchoLine({ delay, gain }) {
  const stats = (window.echoProbe = {
    ready: 0,
    starts: 0,
    transcripts: 0,
    frames: 0,
    voiced: 0,
    closed: 0,
    created: 0,
    connected: 0,
    captureNodes: 0,
  });
  window.momoDesktop.onRuntimeReply((frame) => {
    if (frame.type !== "speech") return;
    const { type } = JSON.parse(frame.text);
    if (type === "ready") stats.ready++;
    if (type === "speech_started") stats.starts++;
    if (type === "transcript") stats.transcripts++;
  });

  let output, input;
  function connect() {
    if (!output || !input) return;
    input.context.createMediaStreamSource(output.stream).connect(input);
    stats.connected++;
  }
  // Hold the mock at the navigator boundary. WebKit can recreate the native
  // mediaDevices wrapper between evaluation and the first microphone click.
  const devices = {};
  Object.defineProperty(navigator, "mediaDevices", { value: devices });
  Object.defineProperty(devices, "getUserMedia", {
    value: async () => {
      stats.created++;
      const ctx = new AudioContext();
      await ctx.resume();
      stats.started = ctx.state;
      const sink = (input = ctx.createMediaStreamDestination());
      // Keep the input clock ticking before TTS starts and after it drains.
      const zero = ctx.createConstantSource();
      zero.offset.value = 0;
      zero.connect(sink);
      zero.start();
      connect();
      const track = sink.stream.getAudioTracks()[0];
      const stop = track.stop.bind(track);
      track.stop = () => {
        stop();
        if (input === sink) input = undefined;
        stats.closed++;
        void ctx.close();
      };
      return sink.stream;
    },
  });

  window.AudioWorkletNode = class extends window.AudioWorkletNode {
    constructor(ctx, name, options) {
      super(ctx, name, options);
      if (name === "momo-pcm-capture") {
        stats.captureNodes++;
        stats.captureState = ctx.state;
        this.addEventListener("processorerror", () => {
          stats.error = true;
        });
        this.port.addEventListener("message", ({ data }) => {
          stats.frames++;
          // A disconnected or silent graph must fail the test.
          if (data.some((sample) => Math.abs(sample) > 0.005)) stats.voiced++;
        });
        this.port.start();
      }
      if (name !== "pcm-player" || !options?.processorOptions?.duplex) return;
      output = ctx.createMediaStreamDestination();
      const latency = ctx.createDelay();
      latency.delayTime.value = delay / 1000;
      const scale = ctx.createGain();
      scale.gain.value = gain;
      this.connect(latency).connect(scale).connect(output);
      connect();
    }
  };
}

// Exercise the same capture and native ASR path with either activation order.
export async function observeEcho(page, order) {
  if (!order) return;
  const early = order === "before";
  const line = early ? { delay: 64, gain: 0.7 } : { delay: 128, gain: 0.58 };
  await page.execute(installEchoLine, line);
  expect(
    await page.execute(() =>
      Object.hasOwn(navigator.mediaDevices, "getUserMedia"),
    ),
  ).toBe(true);
  const read = () => page.execute(() => window.echoProbe);
  const mic = page.$(".input-row .mic-btn");
  return async (engine, send) => {
    const prior = await read();
    await expect.poll(() => mic.getAttribute("class")).not.toMatch(/mic-on/);
    const open = async () => {
      await mic.click();
      await expect
        .poll(async () => (await read()).ready, { timeout: 35000 })
        .toBe(prior.ready + 1);
    };
    if (early) await open();
    const result = await send(async () => {
      if (early) return;
      await page.waitUntil(
        () =>
          page.execute(() => {
            const clip = window.voiceClip;
            return (
              clip.first &&
              !clip.end &&
              performance.now() - clip.start - clip.first >= 380
            );
          }),
        { timeout: 25000 },
      );
      await open();
    });
    const end = await read();
    // More than one second past drain covers the delay and the endpoint window.
    await expect
      .poll(async () => (await read()).frames)
      .toBeGreaterThan(end.frames + 65);
    await mic.click();
    await expect.poll(() => mic.getAttribute("class")).not.toMatch(/mic-on/);
    await expect.poll(async () => (await read()).closed).toBe(prior.closed + 1);
    const after = await read();
    const voiced = after.voiced - prior.voiced;
    console.log(
      JSON.stringify({
        engine,
        order,
        ...line,
        voiced,
        frames: after.frames - prior.frames,
        starts: after.starts,
        transcripts: after.transcripts,
      }),
    );
    expect(voiced).toBeGreaterThan(10);
    expect(after.starts).toBe(0);
    expect(after.transcripts).toBe(0);
    return result;
  };
}
