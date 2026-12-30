// Isolated browser fixture. Feed real synthesized sound into the capture
// worklet. Only delay delivery of the service's ready or speech_started event.
import { readFileSync } from "node:fs";
import { test, expect } from "./fixtures";
import { bootChat, readState, useStateRestore, writeState } from "./helpers";
import { zh } from "../src/i18n/zh";

const wav = process.env.MOMO_BARGE_IN_WAV;
test.afterEach(useStateRestore());

for (const gate of ["ready", "speech_started"] as const) {
  test(
    "desktop typing is held after speech is captured but before " + gate,
    async ({ page, request, baseURL }) => {
      test.skip(!wav, "Requires a synthetic correction");
      test.setTimeout(90_000);
      const state = (await readState(request)) as any;
      Object.assign(state.settings.general, {
        lang: "zh",
        chatLang: "zh",
        voiceMuted: true,
        musicMuted: true,
        sfxMuted: true,
        microphoneEnabled: false,
        asrCorrection: false,
        petDialogCollapsed: false,
        petClickThrough: false,
      });
      await writeState(request, state);
      await page.addInitScript(
        ({ base, gate, b64 }) => {
          const timeline: Record<string, number> = {};
          const mark = (k: string) => {
            timeline[k] ??= performance.now();
          };
          Object.assign(window, { timeline });
          let state: { mode: "chat" | "pet"; clickThrough: boolean } = {
            mode: "chat",
            clickThrough: false,
          };
          const listeners = new Set<(v: typeof state) => void>();
          window.momoDesktop = {
            getRuntime: async () => ({ baseUrl: base, token: "fixture" }),
            getWindowState: async () => state,
            setWindowMode: async (mode) => {
              state = { mode, clickThrough: false };
              listeners.forEach((f) => f(state));
              return state;
            },
            onWindowStateChanged: (fn) => {
              listeners.add(fn);
              return () => listeners.delete(fn);
            },
          };
          Object.defineProperty(navigator, "mediaDevices", {
            value: {
              getUserMedia: async () => {
                mark("media");
                const context = new AudioContext(),
                  sink = context.createMediaStreamDestination();
                const speech = context.createBufferSource();
                speech.buffer = await context.decodeAudioData(
                  Uint8Array.from(atob(b64), (x) => x.charCodeAt(0)).buffer,
                );
                speech.connect(sink);
                await context.resume();
                const silence = context.createConstantSource();
                silence.offset.value = 0;
                silence.connect(sink);
                silence.start();
                (window as any).inject = () => {
                  mark("source");
                  speech.start();
                };
                return sink.stream;
              },
            },
          });
          const Worklet = window.AudioWorkletNode;
          window.AudioWorkletNode = class extends Worklet {
            constructor(
              ctx: BaseAudioContext,
              name: string,
              options?: AudioWorkletNodeOptions,
            ) {
              super(ctx, name, options);
              if (name !== "momo-pcm-capture") return;
              this.port.addEventListener("message", (e) => {
                mark("capture");
                if (e.data.some((n: number) => Math.abs(n) > 0.005)) {
                  timeline.voiced = (timeline.voiced || 0) + 1;
                  if (timeline.voiced >= 4) mark("captured");
                }
              });
              this.port.start();
            }
          };
          const Socket = window.WebSocket;
          window.WebSocket = class extends Socket {
            constructor(url: string | URL, protocols?: string | string[]) {
              super(url, protocols);
              if (!String(url).includes("/api/asr/stream")) return;
              mark("created");
              this.addEventListener("open", () => mark("opened"));
              const pending: MessageEvent[] = [];
              let block = true;
              (window as any).release = () => {
                mark("release");
                block = false;
                for (const event of pending)
                  this.dispatchEvent(
                    new MessageEvent("message", { data: event.data }),
                  );
                pending.length = 0;
              };
              this.addEventListener("message", (e) => {
                const name = JSON.parse(e.data).type;
                if (block && (pending.length || name === gate)) {
                  mark("held");
                  pending.push(e);
                  e.stopImmediatePropagation();
                } else mark(name);
              });
            }
            send(data: Parameters<WebSocket["send"]>[0]) {
              if (
                this.url.includes("/api/asr/stream") &&
                data instanceof Uint8Array &&
                data.some((b) => b)
              )
                mark("sentPCM");
              super.send(data);
            }
          };
        },
        { base: baseURL!, gate, b64: readFileSync(wav!).toString("base64") },
      );

      await page.route("**/api/extensions/activities", (r) =>
        r.fulfill({ json: { enabled: { computer: true } } }),
      );
      await page.route("**/api/computer/access", (r) =>
        r.fulfill({ json: { available: true, granted: true, blocked: [] } }),
      );
      await page.route("**/api/computer/access/system", (r) =>
        r.fulfill({ json: { screenPermission: true, inputPermission: true } }),
      );
      await page.route("**/api/computer/access/precheck", (r) =>
        r.fulfill({ json: { missing: [] } }),
      );
      let armed = false;
      await page.route("**/api/computer/desktop/presence", (r) => {
        armed = r.request().postDataJSON().observation;
        return r.fulfill({ json: { ok: true } });
      });
      const requests: string[] = [];
      await page.route("**/api/chat", async (r) => {
        requests.push(r.request().postDataJSON().text);
        const first = await page.evaluate(() => {
          const times = (window as any).timeline;
          times.request ??= performance.now();
          return times;
        });
        console.log(
          "first-chat",
          JSON.stringify({
            gate,
            first,
            keyboard: requests[0] === "pending keyboard command",
          }),
        );
        await r.fulfill({
          contentType: "text/event-stream",
          body: 'data: {"t":"done"}\n\n',
        });
      });
      await bootChat(page);
      await page
        .getByRole("button", { name: zh.desktop.enter, exact: true })
        .click();
      await expect.poll(() => armed).toBe(true);
      const mic = page.locator(".input-row .mic-btn"),
        input = page.locator(".input-row input");
      const marks = () =>
        page.evaluate(() => ({
          ...((window as any).timeline as Record<string, number>),
        }));
      await page.setViewportSize({ width: 360, height: 515 });
      await input.fill("pending keyboard command");
      await expect(input).toHaveValue("pending keyboard command");
      await mic.click();
      await expect
        .poll(async () => !!(await marks()).capture, {
          timeout: 35000,
          intervals: [8, 16],
        })
        .toBe(true);
      await page.evaluate(() => (window as any).inject());
      await expect
        .poll(async () => !!(await marks()).captured, {
          timeout: 16000,
          intervals: [8],
        })
        .toBe(true);
      if (gate === "speech_started")
        await expect
          .poll(async () => !!(await marks()).sentPCM, {
            timeout: 15_000,
            intervals: [8, 16],
          })
          .toBe(true);
      await page.evaluate(() => {
        (window as any).timeline.enter = performance.now();
      });
      await input.press("Enter");
      await expect(page.locator(".input-row .held-draft")).toBeVisible();
      await expect
        .poll(async () => !!(await marks()).held, { timeout: 12000 })
        .toBe(true);
      expect(requests).toEqual([]);
      await page.evaluate(() => (window as any).release());
      await expect
        .poll(async () => !!(await marks()).request, { timeout: 35000 })
        .toBe(true);
      expect(requests).toHaveLength(1);
      expect(requests[0]).toContain("不要点击");
      const times = await marks();
      expect(times.captured).toBeLessThanOrEqual(times.enter);
      expect(times.enter).toBeLessThanOrEqual(times.release);
      expect(times.release).toBeLessThanOrEqual(times.speech_started);
      expect(times.sentPCM).toBeLessThanOrEqual(times.speech_started);
      expect(times.transcript).toBeLessThanOrEqual(times.request);
      if (gate === "ready") expect(times.enter).toBeLessThan(times.sentPCM);
      else expect(times.sentPCM).toBeLessThanOrEqual(times.enter);

      await mic.click();
      await page.locator(".input-row .held-draft").click();
      await expect(input).toHaveValue("pending keyboard command");
      expect(requests).toHaveLength(1);
    },
  );
}
