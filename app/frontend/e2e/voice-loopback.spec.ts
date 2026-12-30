import { readFileSync } from "node:fs";
import { test, expect } from "./fixtures";
import { bootChat } from "./helpers";
import { defaults } from "../src/lib/settingsSchema";

const wav = process.env.MOMO_BARGE_IN_WAV!;
const fixture = process.env.MOMO_ECHO_PCM!;
const cue = process.env.MOMO_LISTENING_CUE_WAV;
const sourceRate = Number(process.env.MOMO_ECHO_RATE ?? 48000);
const openAfter = Number(process.env.MOMO_MIC_AFTER_PLAY_MS ?? 0);
const lag = Number(process.env.MOMO_TEST_ECHO_DELAY ?? 128);
const gain = Number(process.env.MOMO_TEST_ECHO_GAIN ?? 0.58);
const level = Number(process.env.MOMO_TEST_PLAYER_GAIN ?? 0.18);
// Each test keeps the actual audio clocks, player, microphone, VAD and ASR.
for (const mode of ["echo", "correction", "cancel", "listening", "revision"]) {
  test("local microphone during TTS playback: " + mode, async ({ page }) => {
    test.skip(!wav || !fixture, "Requires two synthetic spoken recordings");
    const pure = mode === "echo";
    const listening = mode === "listening";
    const rendered = listening || mode === "revision";
    test.skip(listening && !cue, "Requires a synthetic listening cue");
    test.setTimeout(115000);
    const state = defaults();
    Object.assign(state.settings.general, {
      lang: "zh",
      chatLang: "zh",
      voiceMuted: false,
      voiceVolume: 100,
      microphoneEnabled: false,
    });
    Object.assign(state.settings.tts, {
      engine: "gpt-sovits",
      url: "https://voice.invalid",
      voice: "test.wav",
    });
    Object.assign(state.settings.llm, {
      model: "fixture",
      url: "https://fixture.invalid",
      key: "",
    });
    await page.route("**/api/state", (route) => route.fulfill({ json: state }));
    await page.route("**/api/intro", (route) =>
      route.fulfill({
        json: {
          phase: "completed",
          languageConfirmed: true,
          configurationValid: true,
        },
      }),
    );
    await page.route("**/api/onboarding", (route) =>
      route.fulfill({ json: { stage: "completed", configured: true } }),
    );
    expect([22050, 24000, 32000, 44100, 48000]).toContain(sourceRate);
    const pcm = readFileSync(fixture);
    expect(pcm.byteLength % 2).toBe(0);
    expect(pcm.byteLength).toBeGreaterThan(5 * sourceRate * 2);
    expect(pcm.byteLength).toBeLessThan(15 * sourceRate * 2);
    const turns: string[] = [];
    const stops: string[] = [];
    const playback: unknown[] = [];
    if (rendered)
      await page.route("**/api/life/ack", (route) => route.fulfill({ status: 204 }));
    await page.route("**/api/tts/speech", (route) => {
      return route.fulfill({
        contentType: "audio/pcm",
        headers: { "x-sample-rate": String(sourceRate) },
        body: pcm,
      });
    });
    await page.route("**/api/chat", (route) => {
      turns.push(route.request().postDataJSON().text);
      const line = {
        t: "sentence",
        no: 0,
        text: "我来检查一下现在这个页面。蓝色的窗口还开着，等我看一眼。",
        ...(rendered ? { generation: 1, runId: "local", eventId: "line-1" } : {}),
        at: "",
        cues: [],
      };
      const output =
        turns.length === 1 ? [line, { t: "done" }] : [{ t: "done" }];
      return route.fulfill({
        contentType: "text/event-stream",
        body: output.map((e) => "data: " + JSON.stringify(e) + "\n\n").join(""),
      });
    });
    await page.route("**/api/chat/interrupt", (route) => {
      const body = route.request().postDataJSON();
      stops.push(body.user);
      playback.push(body.playback);
      return route.fulfill({ status: 204 });
    });
    await page.addInitScript(
      ({ encoded, gain, level, lag, pure }) => {
        const marks: Record<string, number> = {};
        const mark = (k: string) => {
          marks[k] ??= performance.now();
          marks[k + "Count"] = (marks[k + "Count"] || 0) + 1;
        };
        Object.assign(window, { loopback: marks });
        const WS = window.WebSocket;
        window.WebSocket = class extends WS {
          constructor(url: string | URL, protocols?: string | string[]) {
            super(url, protocols);
            if (String(url).includes("/api/asr/stream"))
              this.addEventListener("message", (e) => {
                const msg = JSON.parse(e.data);
                mark(msg.type);
                if (msg.type === "transcript" && /^(?:嗯+|哦+|唔)[。.!]?$/u.test(msg.text)) mark("cue");
              });
          }
          send(v: Parameters<WebSocket["send"]>[0]) {
            if (v instanceof Uint8Array && this.url.includes("/api/asr/stream"))
              mark("pcm");
            super.send(v);
          }
        };
        let capture: AudioContext, sink: MediaStreamAudioDestinationNode;
        let speech: AudioBufferSourceNode;
        let speaker: MediaStreamAudioDestinationNode | undefined;
        Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
          value: async () => {
            capture = new AudioContext({ sampleRate: 48000 });
            await capture.resume();
            sink = capture.createMediaStreamDestination();
            const zero = capture.createConstantSource();
            zero.offset.value = 0;
            zero.connect(sink);
            zero.start();
            speech = capture.createBufferSource();
            speech.buffer = await capture.decodeAudioData(
              Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0)).buffer,
            );
            const player = capture.createGain();
            player.gain.value = level;
            speech.connect(player).connect(sink);
            // Opening during playback also receives the part already in flight.
            if (speaker) capture.createMediaStreamSource(speaker.stream).connect(sink);
            return sink.stream;
          },
        });
        const original = window.AudioWorkletNode;
        window.AudioWorkletNode = class extends original {
          constructor(
            context: BaseAudioContext,
            name: string,
            options?: AudioWorkletNodeOptions,
          ) {
            super(context, name, options);
            if (name !== "pcm-player") return;
            const tts = context as AudioContext;
            marks.renderRate = tts.sampleRate;
            const send = this.port.postMessage.bind(this.port);
            this.port.postMessage = ((
              data: { type: string; paused?: boolean },
              transfer?: Transferable[],
            ) => {
              if (data.type === "clear" && marks.output) mark("clear");
              if (data.type === "pause" && marks.output)
                mark(data.paused ? "pause" : "resume");
              if (transfer) send(data, transfer);
              else send(data);
            }) as MessagePort["postMessage"];
            this.port.addEventListener("message", (e) => {
              if (e.data.type === "rms" && e.data.rms > 0.005) {
                mark("audible");
                if (marks.resume) mark("afterResume");
              }
              if (e.data.type === "drain") mark("drain");
              if (e.data.type !== "reference") return;
              mark("reference");
              if (marks.output) return;
              mark("output");
              if (!pure)
                setTimeout(() => {
                  mark("player");
                  speech.start();
                }, 2050);
            });
            this.port.start();
            // Route the real rendered worklet to an isolated delayed line.
            // A null gain keeps its render clock alive without audible output.
            const mute = tts.createGain();
            mute.gain.value = 0;
            mute.connect(tts.destination);
            const line = tts.createMediaStreamDestination();
            const delay = tts.createDelay();
            delay.delayTime.value = lag / 1000;
            const leakage = tts.createGain();
            leakage.gain.value = gain;
            this.connect(delay).connect(leakage).connect(line);
            speaker = line;
            if (capture) capture.createMediaStreamSource(line.stream).connect(sink);
            // Subsequent calls are from the real player. Keep both speakers and hardware mic out of the test.
            this.connect = (() => super.connect(mute)) as AudioNode["connect"];
          }
        };
      },
      { encoded: readFileSync(listening ? cue! : wav).toString("base64"), gain, level, lag, pure },
    );
    const status = () => page.evaluate(() => (window as any).loopback);
    try {
      await bootChat(page);
      const mic = page.locator(".input-row .mic-btn");
      const open = async () => {
        await mic.click();
        await expect
          .poll(async () => !!(await status()).pcm, { timeout: 35000 })
          .toBe(true);
      };
      if (!openAfter) await open();
      const input = page.locator(".input-row input");
      await input.fill("检查这个页面");
      await input.press("Enter");
      if (openAfter) {
        await expect
          .poll(
            () => page.evaluate(() => {
              const start = (window as any).loopback.audible;
              return start === undefined ? 0 : performance.now() - start;
            }),
            { timeout: 12000, intervals: [16, 32] },
          )
          .toBeGreaterThanOrEqual(openAfter);
        await open();
      }
      await expect
        .poll(async () => !!(await status()).output, { timeout: 12000 })
        .toBe(true);
      if (pure) {
        await expect
          .poll(
            async () => {
              const s = await status();
              return !!(s.drain || s.speech_started);
            },
            { timeout: 16000 },
          )
          .toBe(true);
        const drained = (await status()).pcmCount;
        await expect
          .poll(async () => (await status()).pcmCount, { timeout: 8000 })
          .toBeGreaterThan(drained + 35);
        expect(stops).toEqual([]);
        expect((await status()).speech_started).toBeUndefined();
        expect(turns).toHaveLength(1);
      } else if (listening) {
        await expect.poll(async () => !!(await status()).afterResume, { timeout: 26_000 }).toBe(true);
        const s = await status();
        expect(s.pauseCount).toBe(1);
        expect(s.pause).toBeGreaterThanOrEqual(s.speech_started);
        expect(s.pause).toBeLessThan(s.transcript);
        expect(s.cueCount).toBe(1);
        expect(s.resumeCount).toBe(1);
        expect(s.resume).toBeGreaterThanOrEqual(s.transcript);
        expect(s.afterResume).toBeGreaterThan(s.resume);
        expect(s.clear).toBeUndefined();
        expect(turns).toEqual(["检查这个页面"]);
        expect(stops).toEqual([]);
      } else if (mode === "cancel") {
        await expect.poll(() => stops.length, { timeout: 16000 }).toBe(1);
        expect((await status()).speech_started).toBeGreaterThan(
          (await status()).player,
        );
        // Close the real connection in the middle of the utterance. Reopen on
        // silence, wait for more than one endpoint window and check for leaks.
        await mic.click();
        await expect(mic).not.toHaveClass(/mic-on/);
        const before = (await status()).pcmCount;
        await mic.click();
        await expect
          .poll(async () => (await status()).readyCount, { timeout: 35000 })
          .toBe(2);
        await expect
          .poll(async () => (await status()).pcmCount, { timeout: 12000 })
          .toBeGreaterThan(before + 45);
        expect(turns).toEqual(["检查这个页面"]);
        expect((await status()).transcriptCount).toBeUndefined();
        expect((await status()).clearCount).toBe(1);
      } else {
        await expect.poll(() => turns.length, { timeout: 46000 }).toBe(2);
        const s = await status();
        expect(s.speech_started).toBeGreaterThan(s.player);
        expect(s.speech_startedCount).toBe(1);
        expect(s.clear).toBeGreaterThanOrEqual(s.speech_started);
        if (rendered) {
          expect(s.pauseCount).toBe(1);
          expect(s.pause).toBeGreaterThanOrEqual(s.speech_started);
          expect(s.pause).toBeLessThan(s.transcript);
          expect(s.clear).toBeGreaterThanOrEqual(s.transcript);
          expect(s.afterResume).toBeUndefined();
          expect(playback).toEqual([[{ eventId: "line-1", state: "rendered" }]]);
        } else expect(s.clear).toBeLessThan(s.transcript);
        expect(s.clearCount).toBe(1);
        expect(stops).toEqual(["检查这个页面"]);
        expect(turns[1]).toContain("不要点击");
        expect(s.transcriptCount).toBe(1);
      }
      await mic.click();
    } finally {
      console.log(
        "duplex",
        JSON.stringify({
          sourceRate,
          openAfter,
          gain,
          level,
          lag,
          mode,
          marks: await status(),
          keptNegation: turns[1]?.includes("不要点击"),
          stops: stops.length,
          turns: turns.length,
        }),
      );
    }
  });
}
