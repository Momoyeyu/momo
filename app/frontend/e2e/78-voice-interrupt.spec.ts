import { readFileSync } from "node:fs";
import { test, expect } from "./fixtures";
import { bootChat } from "./helpers";
import { defaults } from "../src/lib/settingsSchema";

// Set this to a synthetic recording of the correction for real, on-device
// VAD + ASR. The normal CI fixture sends the identical events over a fake socket.
const audio = process.env.MOMO_BARGE_IN_WAV;
const correction = "等一下，先不要点击，告诉我在哪里。";

test("a spoken correction stops the old turn before its first sentence and waits for the stop receipt", async ({
  page,
}, info) => {
  test.setTimeout(90_000);
  const state = defaults();
  Object.assign(state.settings.general, {
    lang: "zh",
    voiceMuted: true,
    microphoneEnabled: false,
  });
  state.settings.llm = {
    url: "https://fixture.invalid",
    key: "",
    model: "fixture",
  };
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
  await page.addInitScript(
    ({ wav, phrase }) => {
      const marks: Record<string, number> = {};
      const mark = (key: string) => (marks[key] = performance.now());
      Object.assign(window, { voiceMarks: marks });
      Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
        value: async () => {
          const context = new AudioContext();
          const sink = context.createMediaStreamDestination();
          const silence = context.createConstantSource();
          silence.offset.value = 0;
          silence.connect(sink);
          silence.start();
          await context.resume();
          if (wav) {
            const data = Uint8Array.from(atob(wav), (ch) => ch.charCodeAt(0));
            const source = context.createBufferSource();
            source.buffer = await context.decodeAudioData(data.buffer);
            source.connect(sink);
            window.addEventListener(
              "correct",
              () => {
                mark("start");
                source.start();
              },
              { once: true },
            );
            mark("sourceReady");
          }
          return sink.stream;
        },
      });
      const Original = window.WebSocket;
      if (wav) {
        window.WebSocket = class extends Original {
          send(data: Parameters<WebSocket["send"]>[0]) {
            if (
              this.url.includes("/api/asr/stream") &&
              data instanceof Uint8Array
            ) {
              if (!marks.packets) mark("firstPacket");
              marks.packets = (marks.packets ?? 0) + 1;
              if (
                new Int16Array(
                  data.buffer,
                  data.byteOffset,
                  data.byteLength / 2,
                ).some((x) => Math.abs(x) > 1600)
              ) {
                if (!marks.firstSignal) mark("firstSignal");
                mark("lastSignal");
              }
            }
            super.send(data);
          }
          constructor(url: string | URL, protocols?: string | string[]) {
            super(url, protocols);
            if (String(url).includes("/api/asr/stream")) {
              this.addEventListener("message", (event) =>
                mark(JSON.parse(event.data).type),
              );
            }
          }
        };
        return;
      }
      class Socket {
        static OPEN = 1;
        readyState = 1;
        onmessage?: (event: { data: string }) => void;
        constructor(url: string) {
          if (!url.includes("/api/asr/stream"))
            return new Original(url) as unknown as Socket;
          const emit = (type: string, text?: string) => {
            mark(type);
            this.onmessage?.({
              data: JSON.stringify({ type, text, sequence: 1 }),
            });
          };
          setTimeout(() => emit("ready"), 20);
          window.addEventListener(
            "correct",
            () => {
              mark("start");
              emit("speech_started");
              emit("transcript", phrase);
              emit("transcript", phrase); // duplicate transport record
            },
            { once: true },
          );
        }
        send() {}
        close() {
          this.readyState = 3;
        }
      }
      window.WebSocket = Socket as unknown as typeof WebSocket;
    },
    {
      wav: audio ? readFileSync(audio).toString("base64") : "",
      phrase: correction,
    },
  );

  const inputs: { messageId: string; text: string }[] = [];
  const interrupts: string[] = [];
  const order: string[] = [];
  const sent = Promise.withResolvers<void>();
  const receipt = Promise.withResolvers<void>();
  await page.route("**/api/chat", async (route) => {
    order.push("send");
    inputs.push(route.request().postDataJSON());
    if (inputs.length === 1) await sent.promise;
    await route
      .fulfill({
        contentType: "text/event-stream",
        body: 'data: {"t":"done"}\n\n',
      })
      .catch(() => {});
  });
  await page.route("**/api/chat/interrupt", async (route) => {
    order.push("stop");
    interrupts.push(route.request().postDataJSON().messageId);
    await page.evaluate(() => {
      (window as any).voiceMarks.stopRequested = performance.now();
    });
    // Only the deterministic socket deliberately holds the receipt. A cold
    // decode can outlast the real interrupt transport's eight-second timeout.
    if (!audio) await receipt.promise;
    order.push("ack");
    await route.fulfill({ status: 204 });
  });
  try {
    await bootChat(page);
    const mic = page.locator(".input-row .mic-btn");
    await mic.click();
    await expect(mic).toHaveClass(/mic-on/, { timeout: 35_000 });
    const marks = () =>
      page.evaluate(() => ({ ...(window as any).voiceMarks }));
    if (audio)
      await expect.poll(async () => !!(await marks()).sourceReady).toBe(true);
    const input = page.locator(".input-row input");
    await input.fill("按一下按钮");
    await input.press("Enter");
    await expect.poll(() => inputs.length).toBe(1);
    expect(inputs[0].messageId).toBeTruthy();
    await page.evaluate(() => window.dispatchEvent(new Event("correct")));
    await expect
      .poll(() => interrupts, { timeout: 18_000 })
      .toEqual([inputs[0].messageId]);
    await expect
      .poll(async () => !!(await marks()).transcript, { timeout: 25_000 })
      .toBe(true);
    if (!audio) expect(inputs).toHaveLength(1);
    await expect(mic).toHaveClass(/mic-on/);
    receipt.resolve();
    await expect.poll(() => inputs.length).toBe(2);
    expect(order).toEqual(["send", "stop", "ack", "send"]);
    expect(inputs[1].messageId).not.toBe(inputs[0].messageId);
    expect(inputs[1].text).toContain("不要");
    if (!audio) expect(inputs[1].text).toBe(correction);
    const events = await marks();
    expect(events.stopRequested).toBeGreaterThanOrEqual(events.speech_started);
    if (audio) {
      expect(events.stopRequested).toBeLessThan(events.transcript);
      expect(inputs[1].text.replace(/[，。！？、,.!?\s]/gu, "")).toBe(
        "等一下先不要点击告诉我在哪里",
      );
    }
    expect(interrupts).toHaveLength(1);
    await info.attach("onset-to-action", {
      contentType: "application/json",
      body: JSON.stringify({
        mode: audio ? "local SenseVoice" : "fixture",
        ...events,
        recognized: inputs[1].text,
      }),
    });
    console.log(
      "voice handoff",
      JSON.stringify({
        mode: audio ? "local" : "fixture",
        ...events,
        text: inputs[1].text,
      }),
    );
    await mic.click();
  } finally {
    sent.resolve();
    receipt.resolve();
  }
});
