import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

// Match the browser duplex tests. The two presets vary echo and player levels.
export const echoCases = {
  early: { delay: 64, gain: 0.7, level: 0.12 },
  late: { delay: 128, gain: 0.58, level: 0.18 },
  discard: { delay: 64, gain: 0.7, level: 0.12 },
};

export function replyWithAudio(req, res, raw, recording) {
  const protocol = "momo-tts/v1";
  if (req.url === "/v1/speech") {
    const input = JSON.parse(raw);
    assert.equal(input.reference_id, "test-ref");
    // Only the interrupted turn is audible on the test line. A non-silent
    // tail would otherwise be indistinguishable from resumed stale speech.
    const pcm = /已经勾选|正在等你确认/.test(input.text)
      ? recording
      : Buffer.alloc(9600);
    res.writeHead(200, {
      "content-type": "audio/pcm",
      "x-sample-rate": "48000",
      "x-momo-protocol": protocol,
      "content-length": pcm.length,
    });
    res.end(pcm);
    return;
  }
  assert.match(
    req.url,
    /^\/v1\/(capabilities|references|warmup|sessions\/[\w-]+|requests\/[\w-]+)$/,
  );
  res.writeHead(200, { "content-type": "application/json" });
  res.end(
    JSON.stringify({
      protocol,
      engine: "gpt",
      ready: true,
      resident: true,
      reference_id: "test-ref",
    }),
  );
}

export async function waitForOverlap(kind, mic, marks, wait) {
  await wait(async () => !!(await marks()).outputAt, "No rendered audio");
  if (kind === "late") {
    await delay(600);
    await mic.click();
  }
  await wait(async () => {
    const sample = await marks();
    assert.equal(
      sample.onsets,
      0,
      "Echo before the correction triggered an onset",
    );
    assert(!sample.clears, "Player stopped before the correction");
    return (
      sample.references > 20 &&
      sample.firstVoicedAt &&
      sample.lastOutputAt - sample.outputAt >= 1500
    );
  }, "Missing simultaneous playback and capture");
  assert.equal((await marks()).onsets, 0, "Playback alone fired a false onset");
}

export function verifyOverlap(result) {
  assert.equal(
    result.clears,
    1,
    "Expected one clear across interruption and follow-up",
  );
  assert(
    result.clearedAtOnset &&
      result.clearAt > result.startAt &&
      result.clearAt <= result.stoppedAt,
  );
  assert(
    result.lastOutputAt - result.clearAt < 100,
    "Old voice resumed after handoff",
  );
}

// Install before chat can restore a previous microphone preference. Keep
// WebKit on this synthetic device for the entire lifetime of the test page.
export function guardMicrophone() {
  window.unexpectedCapture = false;
  Object.defineProperty(navigator, "mediaDevices", {
    value: {
      async getUserMedia() {
        if (window.captureCorrection) return window.captureCorrection();
        window.unexpectedCapture = true;
        throw Error("Unexpected microphone request outside a voice test");
      },
    },
  });
}

// The WebView runs the production worklet, VAD, recognizer and interrupt transport.
export async function installProbe({ encoded, expected, echo }) {
  const marks = (window.cuaTiming = {
    stops: 0,
    onsets: 0,
    finals: 0,
    captures: 0,
  });
  const chat = document.querySelector(".chat-page:not([inert])");
  const subtitle = chat.querySelector(".terminal-output-text");
  const interaction = (event) => {
    const button = event.target.closest(".send-btn");
    if (!button) return;
    if (button.classList.contains("is-stopping"))
      marks.stopAt = performance.now();
    else marks.sendAt ??= performance.now();
  };
  chat.addEventListener("click", interaction, true);
  const watcher = new MutationObserver(() => {
    const value = subtitle.textContent.trim();
    if (marks.sendAt && value && expected.startsWith(value))
      marks.replyAt ??= performance.now();
    if (value === expected) marks.fullAt ??= performance.now();
  });
  watcher.observe(subtitle, {
    childList: true,
    characterData: true,
    subtree: true,
  });
  const off = window.momoDesktop.onRuntimeReply((frame) => {
    if (
      frame.type === "response" &&
      frame.status === 204 &&
      frame.headers?.["x-momo-generation"] !== undefined
    ) {
      marks.stops++;
      marks.generation = Number(frame.headers["x-momo-generation"]);
      marks.stoppedAt = performance.now();
    }
    if (frame.type === "speech") {
      const event = JSON.parse(frame.text);
      if (event.type === "ready") marks.readyAt = performance.now();
      if (event.type === "speech_started") {
        marks.onsets++;
        marks.onsetAt = performance.now();
        // The application can receive the same event before this observer.
        if (echo)
          queueMicrotask(() => {
            marks.clearedAtOnset = marks.clears === 1;
          });
      }
      if (event.type === "transcript") {
        marks.finals++;
        marks.finalAt = performance.now();
        marks.negated = event.text.includes("不要点击");
      }
    }
  });
  const detach = () => {
    off();
    watcher.disconnect();
    chat.removeEventListener("click", interaction, true);
  };
  window.stopProbe = detach;
  if (!encoded) return;
  const audio = new AudioContext();
  const NativeWorklet = window.AudioWorkletNode;
  window.AudioWorkletNode = class extends NativeWorklet {
    constructor(ctx, name, options) {
      super(ctx, name, options);
      if (echo && name === "pcm-player" && options?.processorOptions?.duplex) {
        // Keep the production player on its device clock, with a silent
        // destination and a delayed copy of the rendered voice as mic input.
        const muted = ctx.createGain();
        muted.gain.value = 0;
        muted.connect(ctx.destination);
        const speaker = ctx.createMediaStreamDestination();
        const reflection = ctx.createDelay();
        const leakage = ctx.createGain();
        reflection.delayTime.value = echo.delay / 1000;
        leakage.gain.value = echo.gain;
        this.connect(reflection).connect(leakage).connect(speaker);
        audio.createMediaStreamSource(speaker.stream).connect(sink);
        this.connect = () => super.connect(muted);
        const post = this.port.postMessage.bind(this.port);
        this.port.postMessage = (data, ...rest) => {
          if (data.type === "clear" && marks.outputAt) {
            marks.clearAt ??= performance.now();
            marks.clears = (marks.clears ?? 0) + 1;
          }
          post(data, ...rest);
        };
        this.port.addEventListener("message", ({ data }) => {
          if (data.type === "rms" && data.rms > 0.006) {
            marks.outputAt ??= performance.now();
            marks.lastOutputAt = performance.now();
          }
          if (
            data.type === "reference" &&
            data.samples.some((x) => Math.abs(x) > 0.005)
          )
            marks.references = (marks.references ?? 0) + 1;
        });
        this.port.start();
        return;
      }
      if (name !== "momo-pcm-capture") return;
      marks.captureRate = ctx.sampleRate;
      marks.createdAt = performance.now();
      this.port.addEventListener("message", ({ data }) => {
        marks.firstPacketAt ??= performance.now();
        if (data.some((value) => Math.abs(value) > 0.05)) {
          marks.firstVoicedAt ??= performance.now();
          marks.lastVoicedAt = performance.now();
        }
      });
      this.port.start();
    }
  };
  const sink = audio.createMediaStreamDestination();
  const voice = audio.createBufferSource();
  voice.buffer = await audio.decodeAudioData(
    Uint8Array.fromBase64(encoded).buffer,
  );
  const level = audio.createGain();
  level.gain.value = echo?.level ?? 1;
  voice.connect(level).connect(sink);
  const silent = audio.createConstantSource();
  silent.offset.value = 0;
  silent.connect(sink);
  silent.start();
  window.captureCorrection = async () => {
    marks.captures++;
    await audio.resume();
    return sink.stream;
  };
  window.startCorrection = async () => {
    if (marks.captures !== 1) throw Error("Expected one synthetic capture");
    await audio.resume();
    marks.sourceRate = audio.sampleRate;
    marks.startAt = performance.now();
    marks.durationMs = Math.round(1000 * voice.buffer.duration);
    voice.start();
  };
  window.stopProbe = async () => {
    detach();
    window.AudioWorkletNode = NativeWorklet;
    delete window.captureCorrection;
    await audio.close();
  };
}
