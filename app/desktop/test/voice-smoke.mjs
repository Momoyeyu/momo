// Opt-in real-service check. Only the language model is a synthetic loopback fixture.
// Use dedicated, idle services. Never include key material in a command or a report.
import { expect } from "@playwright/test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { connectPackaged, completeIntro } from "./packaged-app.mjs";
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
  await expect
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
const button = (name) => page.getByRole("button", { name, exact: true });
const mark = () => Math.round(performance.now());
async function start() {
  instance = await connectPackaged(executable, profile, ["--mute-audio"]);
  page = instance.browser
    .contexts()
    .flatMap((c) => c.pages())
    .find((p) => p.url().startsWith("momo://app/"));
  page.setDefaultTimeout(20000);
  await expect(page.locator(".title-screen")).toBeVisible({ timeout: 135000 });
  await expect(page.locator("#startup")).toHaveCount(0, { timeout: 65000 });
}
async function stop() {
  if (!instance) return;
  const { child, browser } = instance;
  try {
    if (child.exitCode === null && !child.signalCode) {
      const exit = once(child, "exit", { signal: AbortSignal.timeout(20000) });
      if (page && !page.isClosed()) {
        const quit = page
          .evaluate(() => window.momoDesktop.quit())
          .catch(() => {});
        await Promise.race([quit, exit]);
      }
      await exit;
    }
  } finally {
    if (child.exitCode === null && !child.signalCode) child.kill("SIGTERM");
    await browser.close().catch(() => {});
    page = instance = undefined;
  }
}
async function seed() {
  console.log("Preparing disposable profile");
  await start();
  const policy = await api("/api/computer/access");
  assert.ok(policy.ok);
  if ((await policy.json()).available) {
    const guide = page.getByRole("dialog", { name: "桌面访问" });
    await guide.getByRole("button", { name: "暂不开启", exact: true }).click();
    await expect(guide).toHaveCount(0);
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

// Observe the shipping processor after EQ and dynamics. The Chromium device sink is muted.
function monitor() {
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
async function play(engine, scene, action) {
  console.log("Listening", engine, scene);
  await page.evaluate(() => {
    document.addEventListener(
      "click",
      () => {
        window.voiceClip.start = performance.now();
      },
      { capture: true, once: true },
    );
    window.voiceClip = {
      start: performance.now(),
      windows: 0,
      peakRms: 0,
      frames: 0,
      checksum: 0,
      gapMs: 0,
    };
  });
  await action();
  await page.waitForFunction(
    () =>
      window.echoProbe?.starts ||
      (window.voiceClip.end && window.voiceClip.windows >= 5),
    null,
    { timeout: scene === "preview" ? 130000 : 25000 },
  );
  if (echoOrder) {
    assert.equal(
      await page.evaluate(() => window.echoProbe.starts),
      0,
      "Playback interrupted itself",
    );
  }
  // A network gap can drain a packet before the stream ends. The app
  // releases its presentation only after both synthesis and playback finish.
  if (scene === "chat")
    await expect(button("发送")).toBeVisible({ timeout: 30000 });
  if (scene === "preview")
    await expect(page.locator('[data-intro="tts"] .probe-btn')).toHaveAttribute(
      "data-probe-state",
      "passed",
      { timeout: 30000 },
    );
  if (scene === "replay")
    await expect(page.locator('.bl-replay[aria-busy="true"]')).toHaveCount(0, {
      timeout: 30000,
    });
  const clip = await page.evaluate(() => window.voiceClip);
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
async function enter() {
  await page.locator(".menu-item").filter({ hasText: "启动" }).click();
  await expect(page.locator(".chat-page")).toBeVisible({ timeout: 30000 });
  await expect(page.locator(".chat-page")).not.toHaveAttribute("inert", "", {
    timeout: 30000,
  });
}
async function audition(engine, switchFrom) {
  await button("设置").click();
  await page.locator("[data-intro=tab-models]").click();
  await button("配置语音").click();
  const card = page.locator('[data-intro="tts"]');
  const control = card.getByRole("button", { name: /合成引擎/ });
  if (switchFrom) {
    await control.click();
    await page.getByRole("option", { name: engines[engine].label }).click();
    await expect
      .poll(async () => (await state()).settings.tts.engine)
      .toBe(engines[engine].id);
  }
  await play(engine, "preview", () => card.locator(".probe-btn").click());
  await expect(card.locator(".probe-btn")).toHaveAttribute(
    "data-probe-state",
    "passed",
  );
  if (switchFrom) await verifyLease(switchFrom, false, 20000);
  await verifyLease(engine, true);
  await page.keyboard.press("Escape");
  await page
    .locator(".settings-page")
    .getByRole("button", { name: "返回", exact: true })
    .click();
  await expect(page.locator(".input-row input")).toBeVisible();
}
async function chat(engine, checkEcho) {
  await expect(
    page.locator(".app-stage.tx-active, .page-wrap.is-leaving"),
  ).toHaveCount(0);
  await expect(page.locator(".chat-page")).not.toHaveAttribute("inert", "");
  const input = page.locator(".input-row input");
  await input.fill("雨还在下吗？");
  await expect(input).toHaveValue("雨还在下吗？");
  await expect(button("发送")).toBeEnabled();
  const send = (afterClick) =>
    play(engine, "chat", async () => {
      await button("发送").click();
      await afterClick?.();
      await expect(page.locator(".chat-page")).toContainText(line, {
        timeout: 15000,
      });
    });
  const original = checkEcho ? await checkEcho(engine, send) : await send();
  await button("记录").click();
  const last = page
    .locator(".bl-item.assistant")
    .filter({ hasText: line })
    .last();
  await expect(last).toBeVisible();
  await expect(
    page.locator(".app-stage.tx-active, .page-wrap.is-leaving"),
  ).toHaveCount(0);
  await expect(last.locator(".bl-replay")).toBeEnabled();
  const replay = await play(engine, "replay", () =>
    last.locator(".bl-replay").click(),
  );
  await expect(last.locator(".bl-replay")).toBeEnabled();
  assert.equal(replay.frames, original.frames);
  assert.equal(replay.checksum, original.checksum);
  assert.ok(
    replay.first < 1000,
    "Replay took more than a second after a confirmed click",
  );
  await button("返回对话").click();
  await verifyLease(engine, true);
}
try {
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  await seed();
  console.log("Starting configured profile");
  const startTime = mark();
  await start();
  await page.evaluate(monitor);
  const checkEcho = await observeEcho(page, echoOrder);
  const titleMs = mark() - startTime;
  await verifyLease("gpt", true);
  console.log(JSON.stringify({ titleMs, readyMs: mark() - startTime }));
  await enter();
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
  console.log("PASS packaged GPU speech");
} catch (error) {
  if (page && !page.isClosed()) {
    console.log(
      await page.evaluate(() => ({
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
  await rm(profile, { force: true, recursive: true });
}
