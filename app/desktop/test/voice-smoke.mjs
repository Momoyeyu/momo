// Opt-in real-service check. Only the language model is a synthetic loopback fixture.
// Use dedicated, idle services. Never include key material in a command or a report.
import { expect as check } from "@playwright/test";
import { expect } from "expect-webdriverio";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  closePackaged,
  connectPackaged,
  completeIntro,
} from "./packaged-app.mjs";
import { request } from "./runtime-probe.mjs";
import { observeEcho } from "./voice-loopback.mjs";

const echoOrder = process.env.MOMO_TEST_VOICE_LOOPBACK;
if (echoOrder && !["before", "during"].includes(echoOrder))
  throw Error("Set MOMO_TEST_VOICE_LOOPBACK to before or during");

const [base, keyDirectory, reference, transcript] = process.argv.slice(2);
const executable = process.env.MOMO_E2E_APP;
if (!(executable && base && keyDirectory && reference && transcript))
  throw Error(
    "Set MOMO_E2E_APP and supply the gateway URL, key directory, WAV and transcript file",
  );
async function spokenCorrection(file) {
  if (!echoOrder || !file) return;
  const info = await stat(file);
  assert.ok(
    info.isFile() && info.size <= 2_000_000 && info.size > 44,
    "Use a short synthetic WAV",
  );
  const bytes = await readFile(file);
  assert.equal(bytes.toString("ascii", 0, 4), "RIFF");
  assert.equal(bytes.toString("ascii", 8, 12), "WAVE");
  return bytes.toString("base64");
}
const correction = await spokenCorrection(process.env.MOMO_BARGE_IN_WAV);
const url = new URL(base);
assert.ok(
  url.protocol === "https:" ||
    (url.protocol === "http:" &&
      ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)),
);
assert.ok(!url.username && !url.password && !url.search && !url.hash);
const load = async (name) => (await readFile(name, "utf8")).trim();
const engines = {
  gpt: { rate: 32000, label: "GPT-SoVITS", id: "gpt-sovits" },
  index: { rate: 22050, label: "IndexTTS", id: "index-tts" },
};
async function health(engine) {
  const { endpoint, key } = engines[engine];
  const status = await fetch(endpoint + "/v1/health", {
    headers: { Authorization: "Bearer " + key },
    redirect: "error",
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(status.status, 200, engine + " health");
  const value = await status.json();
  assert.equal(value.engine, engine);
  assert.equal(value.protocol, "momo-tts/v1");
  assert.ok(value.ready, engine + " is not installed");
  return { sessions: value.sessions, resident: value.resident };
}
async function verifyLease(engine, active, timeout = 130_000) {
  await check
    .poll(() => health(engine), { timeout, intervals: [250, 500, 1000] })
    .toEqual({ sessions: active ? 1 : 0, resident: active });
}
for (const [name, engine] of Object.entries(engines)) {
  engine.key = await load(path.join(keyDirectory, name + "-key"));
  engine.endpoint = base.replace(/\/$/, "") + "/" + name;
  await verifyLease(name, false, 12_000);
}
const line = "窗外的雨停了，我们一起听首歌吧。";
const provider = createServer(async (req, res) => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const { stream } = JSON.parse(raw || "{}");
  if (stream) {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(
      "data: " +
        JSON.stringify({ choices: [{ index: 0, delta: { content: line } }] }) +
        "\n\ndata: " +
        JSON.stringify({
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        }) +
        "\n\ndata: [DONE]\n\n",
    );
  } else {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        choices: [{ message: { role: "assistant", content: line } }],
      }),
    );
  }
});
const profile = await mkdtemp(path.join(tmpdir(), "momo-voice-"));
let instance, page;
const api = (route, init) => request(page, route, init);
const state = async () => (await api("/api/state")).json();
const button = (name) => page.$("aria/" + name);
const mark = () => Math.round(performance.now());
async function start() {
  instance = await connectPackaged(executable, profile);
  page = instance.page;
}
async function stop() {
  const previous = instance;
  instance = page = undefined;
  await closePackaged(previous);
}
async function seed() {
  console.log("Preparing disposable profile");
  await start();
  const policy = await api("/api/computer/access");
  assert.ok(policy.ok);
  if ((await policy.json()).available) {
    const dialog = page.$(".desktop-permission-modal");
    await dialog.waitForDisplayed();
    await dialog
      .$(
        './/footer//button[normalize-space(.)="暂不开启" or normalize-space(.)="Not now" or normalize-space(.)="今は許可しない"]',
      )
      .click();
    await dialog.waitForExist({ reverse: true });
    const declined = await api("/api/computer/access");
    assert.ok(declined.ok);
    assert.equal((await declined.json()).granted, false);
  }
  const form = new FormData();
  form.append(
    "file",
    new Blob([await readFile(reference)], { type: "audio/wav" }),
    "example.wav",
  );
  const ref = await api("/api/tts/ref", { method: "POST", body: form });
  assert.ok(ref.ok);
  const value = await state();
  const { settings } = value;
  Object.assign(settings.general, {
    lang: "zh",
    chatLang: "zh",
    musicVolume: 20,
    sfxVolume: 20,
    voiceMuted: false,
    voiceVolume: 65,
    microphoneEnabled: false,
    asrCorrection: false,
    textSpeed: 100,
    phonePresentation: "closed",
  });
  settings.llm = {
    url: "http://127.0.0.1:" + provider.address().port,
    key: "synthetic",
    model: "local",
    thinking: false,
  };
  Object.assign(settings.tts, {
    engine: engines.gpt.id,
    voice: (await ref.json()).name,
    prompt: await load(transcript),
    url: engines.gpt.endpoint,
    key: engines.gpt.key,
    indexUrl: engines.index.endpoint,
    indexKey: engines.index.key,
  });
  assert.equal(
    (await api("/api/state", { method: "PUT", body: JSON.stringify(value) }))
      .status,
    204,
  );
  console.log("Closing setup profile");
  await stop();
  completeIntro(profile);
  await verifyLease("gpt", false);
}

// Mute only the final hardware sink in this test window. The production
// worklet and the duplex reference retain the actual sample amplitudes.
function monitor() {
  const connect = AudioNode.prototype.connect;
  AudioNode.prototype.connect = function (next, ...ports) {
    if (
      next !== this.context.destination ||
      !(this.context instanceof AudioContext)
    )
      return connect.call(this, next, ...ports);
    const silent = this.context.createGain();
    silent.gain.value = 0;
    connect.call(this, silent, ...ports);
    connect.call(silent, next);
    return next;
  };
  window.AudioWorkletNode = class extends window.AudioWorkletNode {
    constructor(context, name, options) {
      super(context, name, options);
      if (name !== "pcm-player") return;
      const send = this.port.postMessage.bind(this.port);
      this.port.postMessage = (packet, ...args) => {
        const clip = window.voiceClip;
        if (clip && packet.type === "push") {
          clip.frames += packet.samples.length;
          if (clip.end !== undefined) {
            clip.gapMs += Math.round(performance.now() - clip.start - clip.end);
            delete clip.end;
          }
          for (const sample of packet.samples) {
            clip.checksum = Math.imul(
              clip.checksum ^ Math.round(sample * 32768),
              16777619,
            );
          }
        }
        return send(packet, ...args);
      };
      this.port.addEventListener("message", ({ data }) => {
        const clip = window.voiceClip;
        if (!clip || context.state !== "running") return;
        if (data.type === "rms" && data.rms > 0.005) {
          clip.rate = context.sampleRate;
          clip.sourceRate =
            options?.processorOptions?.source ?? context.sampleRate;
          clip.first ??= Math.round(performance.now() - clip.start);
          clip.peakRms = Math.max(clip.peakRms, data.rms);
          clip.windows++;
        }
        if (data.type === "drain" && clip.windows)
          clip.end = Math.round(performance.now() - clip.start);
      });
    }
  };
}
async function prepareClip() {
  await page.execute(() => {
    document.addEventListener(
      "click",
      () => {
        window.voiceClip.start = performance.now();
      },
      { capture: true, once: true },
    );
    window.voiceClip = {
      start: performance.now(),
      startCount: window.echoProbe?.starts ?? 0,
      windows: 0,
      peakRms: 0,
      frames: 0,
      checksum: 0,
      gapMs: 0,
    };
  });
}
async function play(engine, scene, action) {
  console.log("Listening", engine, scene);
  await prepareClip();
  await action();
  await page.waitUntil(
    () =>
      page.execute(() =>
        Boolean(
          window.echoProbe?.starts > window.voiceClip.startCount ||
            (window.voiceClip.end && window.voiceClip.windows >= 5),
        ),
      ),
    { timeout: scene === "preview" ? 130000 : 25000 },
  );
  if (echoOrder) {
    assert.equal(
      await page.execute(
        () => window.echoProbe.starts - window.voiceClip.startCount,
      ),
      0,
      "Playback interrupted itself",
    );
  }
  // A network gap can drain a packet before the stream ends. The app
  // releases its presentation only after both synthesis and playback finish.
  if (scene === "chat")
    await button("发送").waitForDisplayed({ timeout: 30000 });
  if (scene === "preview")
    await expect(page.$('[data-intro="tts"] .probe-btn')).toHaveAttribute(
      "data-probe-state",
      "passed",
      { wait: 30000 },
    );
  if (scene === "replay")
    await page
      .$('.bl-replay[aria-busy="true"]')
      .waitForExist({ timeout: 30000, reverse: true });
  const clip = await page.execute(() => window.voiceClip);
  const { rate, windows, peakRms, first, end } = clip;
  assert.ok(clip.frames > 0);
  assert.equal(clip.sourceRate, engines[engine].rate);
  assert.ok(rate >= clip.sourceRate);
  assert.ok(peakRms > 0.005 && peakRms <= 1 && end > first);
  console.log(
    JSON.stringify({
      engine,
      scene,
      sourceRate: clip.sourceRate,
      rate,
      windows,
      peakRms,
      firstMs: first,
      frames: clip.frames,
      gapMs: clip.gapMs,
      drainMs: end,
    }),
  );
  return clip;
}
async function audition(engine, switchFrom) {
  // Both pages contain settings controls while the previous page folds away.
  const settings = page.$(
    '.chat-page:not([inert]) [data-intro="chat-settings"]',
  );
  await settings.waitForDisplayed({ timeout: 30000 });
  await settings.click();
  await page.$("[data-intro=tab-models]").click();
  await button("配置语音").click();
  const card = page.$('[data-intro="tts"]');
  const control = card.$('button[aria-haspopup="listbox"]');
  if (switchFrom) {
    await control.click();
    await page.$("aria/" + engines[engine].label).click();
    await check
      .poll(async () => (await state()).settings.tts.engine)
      .toBe(engines[engine].id);
  }
  await play(engine, "preview", () => card.$(".probe-btn").click());
  await expect(card.$(".probe-btn")).toHaveAttribute(
    "data-probe-state",
    "passed",
  );
  if (switchFrom) await verifyLease(switchFrom, false, 20000);
  await verifyLease(engine, true);
  await page.keys("Escape");
  await page.$(".settings-page").$('[data-intro="settings-back"]').click();
  await expect(page.$(".input-row input")).toBeDisplayed();
}
async function userLines() {
  const { messages } = await (await api("/api/life/history")).json();
  return messages.filter((m) => m.role === "user").map((m) => m.text);
}

async function checkInterrupt(engine, loopback, cancel) {
  console.log(
    "Checking",
    engine,
    cancel ? "close and reopen" : "spoken correction",
  );
  const input = page.$(".input-row input");
  await input.waitForDisplayed();
  await page.waitUntil(
    async () =>
      (await page.$$(".app-stage.tx-active, .page-wrap.is-leaving").length) ===
      0,
  );
  await button("发送").waitForDisplayed({ timeout: 30000 });
  const before = await userLines();
  const text = cancel ? "继续说说看" : "再讲给我听听";
  await input.setValue(text);
  await expect(input).toHaveValue(text);
  await loopback.interrupt(
    engine,
    async () => {
      await prepareClip();
      await button("发送").click();
    },
    cancel,
  );
  await button("发送").waitForDisplayed({ timeout: 30000 });
  const count = before.length + (cancel ? 1 : 2);
  await check
    .poll(async () => (await userLines()).length, { timeout: 20000 })
    .toBe(count);
  const lines = (await userLines()).slice(before.length);
  assert.equal(lines[0], text);
  assert.equal(lines.length, cancel ? 1 : 2);
  if (!cancel)
    assert.ok(
      lines[1].includes("不要点击"),
      "Correction lost the negative instruction",
    );
}

async function chat(engine, checkEcho) {
  await page.waitUntil(
    async () =>
      (await page.$$(".app-stage.tx-active, .page-wrap.is-leaving").length) ===
      0,
  );
  await expect(page.$(".chat-page")).not.toHaveAttribute("inert", "");
  const input = page.$(".input-row input");
  await input.setValue("雨还在下吗？");
  await expect(input).toHaveValue("雨还在下吗？");
  await expect(button("发送")).toBeEnabled();
  const send = (afterClick) =>
    play(engine, "chat", async () => {
      await button("发送").click();
      await afterClick?.();
      await expect(page.$(".chat-page")).toHaveText(
        expect.stringContaining(line),
        {
          wait: 15000,
        },
      );
    });
  const original = checkEcho
    ? await checkEcho.pure(engine, send)
    : await send();
  await button("记录").click();
  const messages = await page.$$(".bl-item.assistant");
  const last = messages.at(-1);
  assert.ok(last);
  assert.ok((await last.getText()).includes(line));
  await expect(last).toBeDisplayed();
  await page.waitUntil(
    async () =>
      (await page.$$(".app-stage.tx-active, .page-wrap.is-leaving").length) ===
      0,
  );
  await expect(last.$(".bl-replay")).toBeEnabled();
  const replay = await play(engine, "replay", () =>
    last.$(".bl-replay").click(),
  );
  await expect(last.$(".bl-replay")).toBeEnabled();
  assert.equal(replay.frames, original.frames);
  assert.equal(replay.checksum, original.checksum);
  assert.ok(
    replay.first < 1000,
    "Replay took more than a second after a confirmed click",
  );
  await button("返回对话").click();
  await verifyLease(engine, true);
  if (correction) {
    await checkInterrupt(engine, checkEcho, false);
    await checkInterrupt(engine, checkEcho, true);
  }
}
try {
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  await seed();
  console.log("Starting configured profile");
  const startTime = mark();
  await start();
  await page.execute(monitor);
  const checkEcho = await observeEcho(page, echoOrder, correction);
  const titleMs = mark() - startTime;
  await verifyLease("gpt", true);
  console.log(JSON.stringify({ titleMs, readyMs: mark() - startTime }));
  await page.$('[data-intro="boot"]').click();
  await audition("gpt");
  await chat("gpt", checkEcho);
  await audition("index", "gpt");
  await chat("index", checkEcho);
  await audition("gpt", "index");
  const closing = mark();
  await stop();
  for (const name of Object.keys(engines))
    await verifyLease(name, false, 20000);
  console.log(JSON.stringify({ releaseMs: mark() - closing }));
  console.log("PASS packaged speech protocol, playback and session release");
} catch (error) {
  if (page && instance?.child.exitCode === null) {
    console.log(
      await page.execute(() => ({
        clip: window.voiceClip,
        echo: window.echoProbe,
        subtitle: document.querySelector(".subtitle")?.textContent?.length,
        control: document.querySelector(".input-row input")?.value?.length,
      })),
    );
  }
  throw error;
} finally {
  await stop();
  provider.closeAllConnections();
  provider.close();
  await rm(profile, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 150,
  });
}
