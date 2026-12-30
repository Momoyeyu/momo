import { expect } from "@playwright/test";

// Runs in the isolated, muted window. The track contains only the current
// synthesis and, optionally, one synthetic interruption. No device input.
function installEchoLine({ delay, gain, player, wav }) {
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
  // Timing and counters only. Do not log the reference or recognized text.
  let injection;
  window.momoDesktop.onRuntimeReply((frame) => {
    if (frame.type !== "speech") return;
    const { type, sequence, text } = JSON.parse(frame.text);
    if (type === "ready") stats.ready++;
    if (type === "speech_started") {
      stats.starts++;
      stats.onset = performance.now();
      // Both listeners run in the same dispatch, in either order.
      queueMicrotask(() => {
        stats.silentOnStart = stats.silenced !== undefined;
      });
    }
    if (type === "transcript") {
      stats.transcripts++;
      stats.sequence = sequence;
      stats.final = performance.now();
      stats.negation = text.includes("不要点击");
    }
  });

  let output, input;
  function connect() {
    if (!output || !input) return;
    input.context.createMediaStreamSource(output.stream).connect(input);
    stats.connected++;
  }
  if (wav) {
    window.injectQuietVoice = async () => {
      const ctx = input.context;
      const clip = await ctx.decodeAudioData(Uint8Array.fromBase64(wav).buffer);
      if (clip.duration < 1 || clip.duration > 10)
        throw Error("Use a short spoken correction");
      const source = ctx.createBufferSource();
      source.buffer = clip;
      const volume = ctx.createGain();
      volume.gain.value = player;
      source.connect(volume).connect(input);
      injection = () => {
        // A fast first burst may already have emptied once. This RMS
        // packet confirms that audio is playing again at injection time.
        delete stats.drained;
        stats.playerAt = performance.now();
        stats.echoOnly = stats.voiced;
        stats.gapBeforePlayerMs = window.voiceClip.gapMs;
        source.start();
      };
    };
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
      if (wav) {
        const send = this.port.postMessage.bind(this.port);
        this.port.postMessage = (packet, ...args) => {
          // Generated local speech can pause for a listening cue. Both a
          // correction and a cancelled mic must still clear the old queue.
          const hold = packet.type === "pause" && packet.paused;
          if (
            (packet.type === "clear" || hold) &&
            stats.playerAt &&
            !stats.silenced
          ) {
            stats.silenced = performance.now();
            stats.silenceMode = packet.type;
            stats.gapAtStopMs = window.voiceClip.gapMs;
            queueMicrotask(() => {
              stats.silencedBeforeStart = stats.onset === undefined;
            });
          }
          if (packet.type === "clear" && stats.playerAt && !stats.cleared)
            stats.cleared = performance.now();
          if (
            packet.type === "pause" &&
            !packet.paused &&
            stats.silenced &&
            !stats.cleared
          )
            stats.staleResume = true;
          // A successful correction may start a new answer, but only after
          // the final transcript. A cancelled utterance gets no new audio.
          if (packet.type === "push" && stats.silenced && !stats.final)
            stats.stalePush = true;
          return send(packet, ...args);
        };
        this.port.addEventListener("message", ({ data }) => {
          if (
            injection &&
            data.type === "rms" &&
            data.rms > 0.005 &&
            stats.voiced - stats.baseline >= 18
          ) {
            const start = injection;
            injection = undefined;
            start();
          }
          if (data.type === "drain") stats.drained = performance.now();
        });
        this.port.start();
      }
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
export async function observeEcho(page, order, wav) {
  if (!order) return;
  const early = order === "before";
  const line = early ? { delay: 64, gain: 0.7 } : { delay: 128, gain: 0.58 };
  const player = early ? 0.12 : 0.18;
  await page.execute(installEchoLine, {
    ...line,
    player,
    wav,
  });
  expect(
    await page.execute(() =>
      Object.hasOwn(navigator.mediaDevices, "getUserMedia"),
    ),
  ).toBe(true);
  const read = () => page.execute(() => window.echoProbe);
  // The input row is remounted after history or settings.
  const mic = () => page.$(".input-row .mic-btn");
  const waitOpen = async () => {
    const before = await read();
    await mic().click();
    await expect
      .poll(async () => (await read()).ready, { timeout: 35000 })
      .toBe(before.ready + 1);
    await expect
      .poll(async () => (await read()).frames, { timeout: 15000 })
      .toBeGreaterThan(before.frames + 2);
  };
  const close = async () => {
    const before = await read();
    await mic().click();
    await expect.poll(() => mic().getAttribute("class")).not.toMatch(/mic-on/);
    await expect
      .poll(async () => (await read()).closed)
      .toBe(before.closed + 1);
  };
  const openDuring = async () => {
    await page.waitUntil(
      () =>
        page.execute(() => {
          const clip = window.voiceClip;
          return !!(
            clip.first &&
            !clip.end &&
            performance.now() - clip.start - clip.first >= 380
          );
        }),
      { timeout: 25000, interval: 32 },
    );
    await waitOpen();
  };

  async function pure(engine, send) {
    const prior = await read();
    await expect.poll(() => mic().getAttribute("class")).not.toMatch(/mic-on/);
    if (early) await waitOpen();
    const result = await send(early ? undefined : openDuring);
    const end = await read();
    // More than one second past drain covers the delay and the endpoint window.
    await expect
      .poll(async () => (await read()).frames)
      .toBeGreaterThan(end.frames + 65);
    await close();
    const after = await read();
    const voiced = after.voiced - prior.voiced;
    console.log(
      JSON.stringify({
        engine,
        order,
        ...line,
        voiced,
        frames: after.frames - prior.frames,
        starts: after.starts - prior.starts,
        transcripts: after.transcripts - prior.transcripts,
      }),
    );
    expect(voiced).toBeGreaterThan(10);
    expect(after.starts).toBe(prior.starts);
    expect(after.transcripts).toBe(prior.transcripts);
    return result;
  }

  async function interrupt(engine, send, cancel) {
    const prior = await read();
    await page.execute(() => {
      const probe = window.echoProbe;
      probe.baseline = probe.voiced;
      for (const key of [
        "cleared",
        "silenced",
        "silenceMode",
        "silencedBeforeStart",
        "silentOnStart",
        "staleResume",
        "playerAt",
        "echoOnly",
        "gapBeforePlayerMs",
        "gapAtStopMs",
        "stalePush",
        "drained",
        "onset",
        "final",
        "sequence",
        "negation",
      ])
        delete probe[key];
    });
    if (early) await waitOpen();
    await send();
    if (!early) await openDuring();
    await page.execute(() => window.injectQuietVoice());
    await page.waitUntil(
      async () => {
        const state = await read();
        // A temporary drain before the player speaks is not an end of
        // synthesis. Never accept onset before injection or after drain.
        return (
          state.starts > prior.starts || !!(state.playerAt && state.drained)
        );
      },
      {
        timeout: 25000,
        interval: 30,
        timeoutMsg: "No speech onset during a voiced playback window",
      },
    );
    const onset = await read();
    expect(onset.playerAt).toBeGreaterThan(0);
    expect(onset.echoOnly - prior.voiced).toBeGreaterThanOrEqual(18);
    expect(onset.onset).toBeGreaterThan(onset.playerAt);
    expect(onset.drained).toBeUndefined();
    expect(onset.silentOnStart).toBe(true);
    expect(onset.silencedBeforeStart).toBe(false);
    expect(onset.silenced).toBeGreaterThanOrEqual(onset.playerAt);
    if (cancel) {
      await close();
      await waitOpen();
      const baseline = await read();
      await expect
        .poll(async () => (await read()).frames, { timeout: 8000 })
        .toBeGreaterThan(baseline.frames + 70);
    } else {
      await expect
        .poll(async () => (await read()).transcripts, { timeout: 35000 })
        .toBe(prior.transcripts + 1);
    }
    await close();
    const result = await read();
    expect(result.starts - prior.starts).toBe(1);
    expect(result.transcripts - prior.transcripts).toBe(cancel ? 0 : 1);
    expect(result.stalePush).toBeUndefined();
    expect(result.staleResume).toBeUndefined();
    expect(result.cleared).toBeGreaterThanOrEqual(result.silenced);
    if (!cancel) {
      expect(result.sequence).toBe(1);
      expect(result.negation).toBe(true);
      expect(result.final).toBeGreaterThan(result.silenced);
    }
    console.log(
      JSON.stringify({
        engine,
        order,
        mode: cancel ? "cancel" : "correction",
        ...line,
        gainPlayer: player,
        echoOnly: result.echoOnly - prior.voiced,
        gapBeforePlayerMs: result.gapBeforePlayerMs,
        gapMs: result.gapAtStopMs,
        onsetMs: result.onset - result.playerAt,
        silentOnStart: result.silentOnStart,
        silenceMode: result.silenceMode,
        clearedMs: result.cleared - result.playerAt,
        finalMs: result.final ? result.final - result.playerAt : null,
        negation: result.negation,
        starts: result.starts - prior.starts,
        transcripts: result.transcripts - prior.transcripts,
      }),
    );
  }
  return { pure, interrupt };
}
