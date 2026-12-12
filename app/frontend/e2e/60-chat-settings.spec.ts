import { createServer } from "node:http";
import { once } from "node:events";

import type { PersistedState } from "../src/lib/types";
import { expect, test } from "./fixtures";
import { bootChat, settle, writeState, readState } from "./helpers";

test("a local chat changes the saved audio and both language preferences", async ({ page, request }) => {
  const previous = await readState(request);
  const changed = {
    audio: { music: { enabled: true, volume: 29 }, voice: { enabled: true, volume: 67 } },
    language: { interface: "en", dialogue: "ja" },
  };
  const modelReply = "設定を変更したよ。";
  let toolExposed = false;
  let toolResult: unknown;
  let japanesePrompt = false;
  const model = createServer(async (incoming, outgoing) => {
    let body = "";
    for await (const bytes of incoming) body += bytes;
    const input = JSON.parse(body);
    if (!input.stream) {
      outgoing.writeHead(200, { "content-type": "application/json" });
      outgoing.end(JSON.stringify({ choices: [{ message: { content: "[]" } }] }));
      return;
    }
    const result = input.messages.find((message: { role: string }) => message.role === "tool");
    toolExposed ||= input.tools?.some((tool: { function: { name: string } }) =>
      tool.function.name === "settings_update") === true;
    if (result) {
      toolResult = JSON.parse(result.content);
      japanesePrompt = input.messages.some((message: { role: string; content: unknown }) =>
        message.role === "system" && String(message.content).includes("Your conversation language is 日本語"));
    }
    const delta = result ? { content: modelReply } : {
      tool_calls: [{ index: 0, id: "settings-call", type: "function",
        function: { name: "settings_update", arguments: JSON.stringify(changed) } }],
    };
    outgoing.writeHead(200, { "content-type": "text/event-stream" });
    outgoing.end("data: " + JSON.stringify({ choices: [{
      index: 0, delta: { role: "assistant", ...delta }, finish_reason: result ? "stop" : "tool_calls",
    }] }) + "\n\ndata: [DONE]\n\n");
  });
  model.listen(0, "127.0.0.1");
  await once(model, "listening");

  try {
    const address = model.address();
    if (!address || typeof address === "string") throw new Error("Test model has no port");
    const state = structuredClone(previous) as unknown as PersistedState;
    state.settings.llm = { ...state.settings.llm, url: `http://127.0.0.1:${address.port}` };
    Object.assign(state.settings.general, { lang: "zh", chatLang: "auto", phonePresentation: "closed", musicMuted: true, voiceMuted: true });
    await writeState(request, state as unknown as Record<string, unknown>);
    await page.addInitScript(() => {
      const start = AudioBufferSourceNode.prototype.start;
      AudioBufferSourceNode.prototype.start = function (...args: Parameters<typeof start>) {
        start.apply(this, args);
        if (this.loop) {
          const data = document.documentElement.dataset;
          data.testMusicStarts = String(Number(data.testMusicStarts ?? 0) + 1);
        }
      };
    });
    const musicStarts = () => page.evaluate(() => Number(document.documentElement.dataset.testMusicStarts ?? 0));
    await bootChat(page);
    await expect(page.getByLabel("语音·关")).toBeVisible();
    expect(await musicStarts()).toBe(0);
    await page.locator(".input-row input").fill("打开音乐和语音，界面改英文，对话改日文。");
    await page.getByLabel("发送").click();
    await expect(page.getByLabel("Voice·On")).toBeVisible();
    await expect(page.locator(".subtitle")).toContainText(modelReply);
    await expect.poll(musicStarts).toBeGreaterThan(0);
    expect(toolExposed).toBe(true);
    expect(toolResult).toMatchObject({ ok: true });
    expect(japanesePrompt).toBe(true);

    await page.evaluate(() => { location.hash = "#/settings"; });
    await expect(page.getByRole("heading", { name: "Settings", exact: true })).toBeVisible();
    await settle(page);
    const sliders = page.locator("#config-sound input[type=range]");
    await expect(sliders.nth(0)).toBeEnabled();
    await expect(sliders.nth(0)).toHaveValue("67");
    await expect(sliders.nth(2)).toBeEnabled();
    await expect(sliders.nth(2)).toHaveValue("29");
    const saved = await (await request.get("/api/state")).json();
    expect(saved.settings.general).toMatchObject({ lang: "en", chatLang: "ja", voiceMuted: false, musicMuted: false,
      voiceVolume: 67, musicVolume: 29 });
  } finally {
    model.closeAllConnections();
    await new Promise<void>(resolve => model.close(() => resolve()));
    await writeState(request, previous);
  }
});
