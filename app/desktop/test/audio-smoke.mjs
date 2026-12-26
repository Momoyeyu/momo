// Run from a checkout against a packaged app using an isolated profile.
// Optional speech input is supplied as a synthetic WAV, never from a device.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { connectPackaged } from "./packaged-app.mjs";

const executable = process.env.MOMO_E2E_APP;
if (!executable) throw Error("Set MOMO_E2E_APP to the packaged executable");
const [fixture, keyword] = process.argv.slice(2);
const voice = fixture ? await readFile(fixture) : null;
if (voice) {
  assert.equal(voice.toString("ascii", 0, 4), "RIFF");
  assert.equal(voice.toString("ascii", 8, 12), "WAVE");
  assert.ok(voice.length <= 2_000_000, "Use one short synthetic WAV");
}

async function renderAssets() {
  const manifest = await (await fetch("/audio/manifest.json")).json();
  const music = Object.values(manifest.music);
  const effects = Object.values(manifest.sfx);
  const context = new OfflineAudioContext(2, 1, 48000);
  for (const clip of [...music, ...effects]) {
    const response = await fetch("/audio/" + clip.file);
    if (!response.ok) throw Error("Missing clip " + clip.file);
    const bytes = await response.arrayBuffer();
    if (new DataView(bytes).getUint32(0) !== 0x664c6143)
      throw Error("Expected lossless package audio for " + clip.file);
    const decoded = await context.decodeAudioData(bytes);
    if (
      decoded.length !== clip.frames ||
      decoded.sampleRate !== clip.sampleRate ||
      decoded.numberOfChannels !== 2
    )
      throw Error("Unexpected format " + clip.file);
  }
  return { music: music.length, effects: effects.length };
}

// Exercise both engine clocks through the shipped processor, including a
// second identical run. No media device or online TTS service is required.
async function playAt(rate) {
  const render = async () => {
    const context = new OfflineAudioContext(1, rate, rate);
    await context.audioWorklet.addModule("/worklets/pcm-player.js");
    const node = new AudioWorkletNode(context, "pcm-player");
    node.connect(context.destination);
    const signal = Float32Array.from(
      { length: Math.floor(rate / 2) },
      (_, i) => 0.2 * Math.sin((2 * Math.PI * 367 * i) / rate),
    );
    // An offline graph can finish before a MessagePort callback is dispatched.
    // Stop at frame zero and wait for proof that this specific PCM was queued.
    const expected = signal.length;
    const queued = new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(Error("PCM queue did not acknowledge input")),
        5000,
      );
      node.port.onmessage = ({ data }) => {
        if (data.type !== "queued") return;
        clearTimeout(timer);
        if (data.sequence !== 1 || data.frames !== expected) {
          reject(Error("Unexpected PCM sequence or frame count"));
        } else resolve();
      };
      node.onprocessorerror = () => {
        clearTimeout(timer);
        reject(Error("Speech processor failed to start"));
      };
    });
    node.port.postMessage({ type: "push", sequence: 1, samples: signal }, [
      signal.buffer,
    ]);
    node.port.postMessage({ type: "sync" });
    const atStart = context.suspend(0);
    const rendering = context.startRendering();
    await Promise.all([atStart, queued]);
    await context.resume();
    const out = (await rendering).getChannelData(0);
    node.disconnect();
    node.port.close();
    return out;
  };
  const a = await render();
  const b = await render();
  const power = a.reduce((sum, value) => sum + value * value, 0);
  const difference = a.findIndex((value, i) => value !== b[i]);
  if (difference >= 0)
    throw Error(
      `Replay differs at ${rate} Hz, frame ${difference} (${a[difference]} vs ${b[difference]})`,
    );
  if (!(power > rate * 0.001) || !a.every((value) => Math.abs(value) < 1))
    throw Error("Silent or clipped worklet output at " + rate);
  if (a.subarray(Math.ceil(rate * 0.65)).some(Boolean))
    throw Error("Undrained speech at " + rate);
  return rate;
}

async function recognize({ wav, residue = false }) {
  const bridge = window.momoDesktop;
  if ((await bridge.getRuntime()).transport !== "message-port")
    throw Error("Not a packaged app");
  const id = 1_500_000_001 + (residue ? 1 : wav ? 2 : 0);
  let samples = new Float32Array(residue ? 155 * 512 : 16000);
  if (residue) {
    // Two isolated least-significant bits from a repeatable VAD false start.
    samples[108 * 512 + 42] = 1 / 32767;
    samples[117 * 512 + 265] = -1 / 32767;
  }
  if (wav) {
    const reader = new OfflineAudioContext(1, 1, 16000);
    const decoded = await reader.decodeAudioData(
      Uint8Array.fromBase64(wav).buffer,
    );
    if (decoded.duration > 10 || decoded.duration < 0.35)
      throw Error("Use 0.35–10 s of speech");
    samples = new Float32Array(decoded.length + 16000);
    samples.set(decoded.getChannelData(0), 4000);
  }
  const pcm = Int16Array.from(samples, (v) =>
    Math.round(Math.max(-1, Math.min(1, v)) * 32767),
  );
  const events = [];
  return new Promise((resolve, reject) => {
    const finish = (error) => {
      clearTimeout(timeout);
      unsubscribe();
      bridge.postRuntime({ type: "cancel", id });
      if (error) reject(Error(error));
      else resolve(events);
    };
    const timeout = setTimeout(
      () => finish("No terminal recognition event"),
      45000,
    );
    const unsubscribe = bridge.onRuntimeReply((frame) => {
      if (frame.type === "disconnected") return finish("Worker disconnected");
      if (frame.id !== id) return;
      if (frame.type !== "speech")
        return finish("Unexpected microphone response");
      const event = JSON.parse(frame.text);
      if (event.type === "error")
        return finish("ASR rejected synthetic speech");
      events.push(event);
      if (event.type === "ready") {
        for (let offset = 0; offset < pcm.byteLength; offset += 8192) {
          const body = new Uint8Array(pcm.buffer.slice(offset, offset + 8192));
          bridge.postRuntime({ type: "pcm", id, body });
        }
        bridge.postRuntime({ type: "finalize", id });
      }
      if (event.type === "finalized") finish();
    });
    bridge.postRuntime({ type: "mic", id });
  });
}

const profile = await mkdtemp(path.join(tmpdir(), "momo 音频 "));
let instance, page;
try {
  instance = await connectPackaged(executable, profile, ["--mute-audio"]);
  page = instance.browser
    .contexts()
    .flatMap((c) => c.pages())
    .find((p) => p.url().startsWith("momo://app/"));
  assert.ok(page);
  await page.waitForSelector(".title-screen", { timeout: 90000 });
  const assets = await page.evaluate(renderAssets);
  assert.ok(
    assets.music >= 12 && assets.effects >= 38,
    "Incomplete audio manifest",
  );
  console.log("PASS packaged clips", assets);
  for (const rate of [22050, 32000])
    console.log(
      "PASS worklet PCM and replay",
      await page.evaluate(playAt, rate),
    );
  const silence = await page.evaluate(recognize, {});
  assert.deepEqual(
    silence.map((e) => e.type),
    ["ready", "finalized"],
  );
  console.log("PASS silent microphone, no false onset");
  const residue = await page.evaluate(recognize, { residue: true });
  assert.deepEqual(
    residue.map((e) => e.type),
    ["ready", "finalized"],
  );
  console.log("PASS isolated PCM residue, no onset or transcript");
  if (voice) {
    const events = await page.evaluate(recognize, {
      wav: voice.toString("base64"),
    });
    assert.deepEqual(
      events.map((e) => e.type),
      ["ready", "speech_started", "transcript", "finalized"],
    );
    const final = events[2];
    assert.ok(final.text?.trim() && final.sequence === 1);
    if (keyword)
      assert.ok(
        final.text.toLowerCase().includes(keyword.toLowerCase()),
        "Missing expected speech",
      );
    console.log("PASS synthetic speech, one onset and one numbered final");
  } else
    console.log("SKIP spoken input, supply a synthetic WAV to test decoding");
} finally {
  if (instance) {
    const { child, browser } = instance;
    try {
      if (child.exitCode === null && !child.signalCode) {
        const exited = once(child, "exit", {
          signal: AbortSignal.timeout(25000),
        });
        if (page && !page.isClosed())
          void page.evaluate(() => window.momoDesktop.quit()).catch(() => {});
        await exited;
      }
    } finally {
      if (child.exitCode === null && !child.signalCode) child.kill("SIGTERM");
      await browser.close().catch(() => {});
    }
  }
  await rm(profile, { force: true, recursive: true, maxRetries: 5 });
}
