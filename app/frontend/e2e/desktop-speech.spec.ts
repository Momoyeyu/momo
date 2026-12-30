import { test, expect } from "./fixtures";
import { bootChat, readState, useStateRestore, writeState } from "./helpers";
import { zh } from "../src/i18n/zh";
import { en } from "../src/i18n/en";
import { ja } from "../src/i18n/ja";
import type { BuiltinEvent } from "../src/services/asrClient";

type CapturePhase = "connecting" | "ready" | "capturing" | "closed";
type VoiceWindow = Window & {
  testAsr?: {generation: number; phase: CapturePhase; emit(expected: number, event: BuiltinEvent): void};
};

// A handoff stops capture for this meeting but keeps the saved microphone
// preference. Do not pass this fixture's simulated opt-in to the next test.
test.afterEach(useStateRestore());

for (const copy of [zh, en, ja]) {
  const lang = copy === zh ? "zh" : copy === en ? "en" : "ja";
  test("desktop dictation restores queued and interrupted words without replaying them (" + lang + ")", async ({page, request, baseURL}, info) => {
    const saved = await readState(request);
    Object.assign((saved as any).settings.general, {lang, voiceMuted: true, sfxMuted: true, musicMuted: true,
      microphoneEnabled: false, petDialogCollapsed: false, petClickThrough: false});
    await writeState(request, saved);
    await page.addInitScript(base => {
      Object.defineProperty(navigator, "platform", {value:"MacIntel", configurable:true});
      let state: {mode:"chat"|"pet"; clickThrough:boolean} = {mode:"chat", clickThrough:false};
      const listeners = new Set<(next:typeof state) => void>();
      window.momoDesktop = {
        getRuntime: async () => ({baseUrl:base,token:"fixture"}),
        getWindowState: async () => state,
        setWindowMode: async mode => {
          state = {mode,clickThrough:false};
          listeners.forEach(fn => fn(state));
          return state;
        },
        onWindowStateChanged: fn => { listeners.add(fn); return () => listeners.delete(fn); },
      };
      // Keep a stable, silent source. WebKit can replace the JS wrapper for
      // navigator.mediaDevices and discard properties on the old instance.
      const getUserMedia = async () => {
        const context = new AudioContext();
        const sink = context.createMediaStreamDestination();
        const silence = context.createConstantSource();
        silence.offset.value = 0;
        silence.connect(sink);
        silence.start();
        await context.resume();
        return sink.stream;
      };
      Object.defineProperty(navigator, "mediaDevices", {value: {getUserMedia}});
      const Original = window.WebSocket;
      let generation = 0;
      class Socket {
        static OPEN = 1;
        readyState = 1;
        generation = 0;
        phase: CapturePhase = "connecting";
        onopen?: () => void;
        onmessage?: (event: {data:string}) => void;
        constructor(url: string) {
          if (!url.includes("/api/asr/stream")) return new Original(url) as unknown as Socket;
          this.generation = ++generation;
          (window as VoiceWindow).testAsr = this;
          queueMicrotask(() => {
            if (this.readyState === Socket.OPEN) this.onopen?.();
          });
        }
        send(packet: string | Uint8Array) {
          if (this.readyState !== Socket.OPEN) return;
          if (typeof packet === "string") {
            if (this.phase !== "connecting" || JSON.parse(packet).type !== "authenticate" || !this.onmessage) return;
            this.onmessage({data:JSON.stringify({type:"ready"})});
            this.phase = "ready";
          } else if (this.phase === "ready" && packet instanceof Uint8Array && packet.byteLength > 0) {
            this.phase = "capturing";
          }
        }
        emit(expected: number, event: BuiltinEvent) {
          if (this.generation !== expected || this !== (window as VoiceWindow).testAsr ||
              this.phase !== "capturing" || !this.onmessage)
            throw Error("Speech event outside the expected capture");
          this.onmessage({data:JSON.stringify(event)});
        }
        close() {
          this.readyState = 3;
          this.phase = "closed";
        }
      }
      window.WebSocket = Socket as unknown as typeof WebSocket;
    }, baseURL!);
    await page.route("**/api/extensions/activities", route => route.fulfill({json:{enabled:{computer:true}}}));
    await page.route("**/api/computer/access", route => route.fulfill({json:{available:true,granted:true,blocked:[]}}));
    await page.route("**/api/computer/access/system", route => route.fulfill({json:{screenPermission:true,inputPermission:true}}));
    await page.route("**/api/computer/access/precheck", route => route.fulfill({json:{missing:[]}}));
    let revision = 0;
    await page.route("**/api/computer/desktop/presence", route => {
      const record = route.request().postDataJSON();
      revision = record.observation ? record.revision : 0;
      return route.fulfill({json:{ok:true}});
    });
    const requests: string[] = [];
    const interrupted = "Open the draft";
    const releaseReply = Promise.withResolvers<void>();
    const stopped: string[] = [];
    await page.route("**/api/chat/interrupt", route => {
      stopped.push(route.request().postDataJSON().user);
      return route.fulfill({status:204});
    });
    await page.route("**/api/chat", async route => {
      const text = route.request().postDataJSON().text;
      requests.push(text);
      if (text === interrupted) await releaseReply.promise;
      const response = route.fulfill({contentType:"text/event-stream", body:'data: {"t":"done"}\n\n'});
      if (text === interrupted) await response.catch(()=>{}); // The old request has already been aborted.
      else await response;
    });
    await bootChat(page);
    await page.getByRole("button", {name:copy.desktop.enter,exact:true}).click();
    await page.setViewportSize({width:320,height:440});
    await expect.poll(() => revision).toBeGreaterThan(0);
    const mic = page.locator(".input-row .mic-btn");
    const input = page.locator(".input-row input");
    const railMic = page.locator('.desktop-pet-controls [aria-keyshortcuts="Meta+D"]');
    // The button lights up before capture starts. Wait for the handshake and
    // the first nonempty PCM frame from each new connection, even on reopen.
    const voiceState = () => page.evaluate(() => {
      const socket = (window as VoiceWindow).testAsr;
      return socket && {generation:socket.generation, phase:socket.phase};
    });
    expect(await voiceState()).toBeUndefined();
    await expect(railMic).toHaveCount(1);
    await input.fill("preserved while speaking");
    await page.getByRole("button",{name:copy.desktop.collapseDialog,exact:true}).click();
    await railMic.hover();
    await expect(page.locator(".tooltip-bubble")).toContainText("⌘D");
    expect(await page.evaluate(() => Object.hasOwn(navigator, "mediaDevices"))).toBe(true);
    await page.keyboard.press("Meta+d");
    await expect(railMic).toHaveAttribute("aria-pressed","true");
    await expect.poll(voiceState).toEqual({generation:1,phase:"capturing"});
    await page.locator(".desktop-pet-controls .tb-framing").hover();
    await expect(page.locator('.tooltip-bubble[role="dialog"]')).toBeVisible();
    await page.keyboard.press("Meta+d");
    await expect(railMic).toHaveAttribute("aria-pressed","false");
    await expect.poll(voiceState).toEqual({generation:1,phase:"closed"});
    await expect(input).toBeFocused();
    await expect(input).toHaveValue("preserved while speaking");
    await page.getByRole("button",{name:copy.windowSession.title,exact:true}).click();
    const controls=page.getByRole("dialog",{name:copy.windowSession.title,exact:true});
    await expect(controls).toBeVisible();
    await page.keyboard.press("Meta+d");
    await expect(railMic).toHaveAttribute("aria-pressed","false");
    await controls.getByRole("button",{name:copy.common.close,exact:true}).click();
    await input.fill("");
    expect(await voiceState()).toEqual({generation:1,phase:"closed"});
    await mic.click();
    await expect(mic).toHaveClass(/mic-on/);
    await expect.poll(voiceState).toEqual({generation:2,phase:"capturing"});
    const emit = (event: BuiltinEvent) => page.evaluate(message =>
      (window as VoiceWindow).testAsr!.emit(2, message), event);
    const restore = page.locator(".input-row .held-draft");
    await expect(restore).toHaveCount(0);
    await emit({type:"speech_started"});
    await input.fill("held keyboard command");
    await input.press("Enter");
    await expect(restore).toBeVisible();
    expect(requests).toEqual([]);
    await input.fill("still editing");
    await emit({type:"speech_draft",text:"held voice command",sequence:1,revision});
    expect(requests).toEqual([]);
    await emit({type:"transcript",text:"only show me where",sequence:2});
    await expect.poll(() => requests).toEqual(["only show me where"]);
    await expect(input).toHaveValue("still editing");
    await expect(restore).toHaveAttribute("aria-label", copy.chat.restoreDraft.replace("{count}", "2"));
    await expect(restore).toBeInViewport({ratio:1});
    await page.screenshot({path:info.outputPath("held-drafts.png")});
    const fold = page.getByRole("button",{name:copy.desktop.collapseDialog,exact:true});
    const expand = page.getByRole("button",{name:copy.desktop.expandDialog,exact:true});
    await fold.click();
    await expect(expand).toHaveClass(/has-warning/);
    await expect(expand).toHaveAttribute("aria-description", copy.chat.restoreDraft.replace("{count}", "2"));
    // The hover strip is hidden at rest. The draft dot must remain visible
    // independently, including when the toolbar changes to multiple columns.
    await page.mouse.move(1, 1);
    await expand.evaluate(el => el.blur());
    for (const [width, height] of [[320,440], [240,320]]) {
      await page.setViewportSize({width, height});
      await expect.poll(() => expand.evaluate(el => {
        const dot = getComputedStyle(el, "::after");
        return dot.content !== "none" && dot.display !== "none" && dot.transform === "none" &&
          parseFloat(dot.width) >= 5 && parseFloat(dot.height) >= 5 && Number(dot.opacity) > 0;
      })).toBe(true);
    }
    await page.setViewportSize({width:320,height:440});
    await expand.click();
    await expect(input).toHaveValue("still editing");
    for (const item of ["held keyboard command", "held voice command", "still editing"]) {
      await restore.click();
      await expect(input).toHaveValue(item);
      await expect(input).toBeFocused();
      await input.fill("");
    }
    await expect(restore).toHaveCount(0);
    await fold.click();
    await expect(expand).not.toHaveClass(/has-warning/);
    await expand.click();
    expect(requests).toEqual(["only show me where"]);

    // A spoken request can reach the server before the player interrupts it.
    // Recovering the text must not imply it was never sent or replay it.
    try {
      await emit({type:"speech_started"});
      await emit({type:"transcript",text:interrupted,sequence:3});
      await expect.poll(() => requests).toEqual(["only show me where", interrupted]);
      await emit({type:"speech_started"});
      await emit({type:"transcript",text:"取消操作。",sequence:4});
      await expect.poll(() => revision).toBe(0);
      await expect.poll(() => stopped).toEqual([interrupted]);
      await expect(restore).toHaveAccessibleName(copy.chat.restoreDraft.replace("{count}", "1"));
      await expect(restore).not.toHaveAccessibleName(/未发|未送信|unsent/i);
      await restore.click();
      await expect(input).toHaveValue(interrupted);
      await expect(restore).toHaveCount(0);
    } finally { releaseReply.resolve(); }
    await expect(mic).not.toHaveClass(/mic-on/);
    await expect(railMic).toHaveCount(0);
    await expect.poll(voiceState).toEqual({generation:2,phase:"closed"});
    await page.keyboard.press("Meta+d");
    await expect(mic).not.toHaveClass(/mic-on/);
    expect(await voiceState()).toEqual({generation:2,phase:"closed"});
    expect(stopped).toEqual([interrupted]);
    expect(requests).toEqual(["only show me where", interrupted]);
  });
}
