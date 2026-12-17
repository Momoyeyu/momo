import { test, expect, type Page } from "./fixtures";
import { bootChat } from "./helpers";
import { activeAvatar } from "./helpers/runtime";
import { defaults } from "../src/lib/settingsSchema";
import type { Lang } from "../src/lib/types";

const actor = (page: Page) => page.locator(".live2d-canvas");
const progress = (page: Page) => page.locator(".resource-preview-progress");
const resource = (page: Page, name: string) => page.locator('[data-resource-id="' + name + '"] .resource-play');
const pixels = (page: Page) => actor(page).evaluate((canvas: HTMLCanvasElement) => {
  const ctx = canvas.getContext("2d")!;
  const bytes = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
  return bytes.reduce((sum, value) => sum + value, 0);
});

async function profile(page: Page, lang: Lang = "zh") {
  const state = defaults();
  Object.assign(state.settings.general, {lang, voiceMuted:true, microphoneEnabled:false, phonePresentation:"closed"});
  state.settings.llm = {url:"https://test.invalid",key:"", model:"fixture"};
  await page.route("**/api/state", r => r.fulfill({json:state}));
  await page.route("**/api/intro", r => r.fulfill({json:{phase:"completed",languageConfirmed:true,configurationValid:true}}));
  await page.route("**/api/onboarding", r => r.fulfill({json:{stage:"completed",configured:true}}));
}

async function library(page: Page, lang: Lang = "zh") {
  await profile(page, lang);
  await page.goto("/#/settings");
  await page.locator('[aria-controls="config-customize"]').click();
  await page.getByRole("button", {name:{zh:"管理形象",en:"Manage avatar",ja:"姿を管理"}[lang],exact:true}).click();
}

for (const id of ["k1", "k2"]) {
  test(id+" retries failed plates, then preserves a blush on the controller pose", async ({page},info) => {
    await library(page);
    await page.locator('[data-appearance="momo-'+id+'"] .avatar-row').click();
    for (const [name,plate] of [["shy","shy"],["hold-gamepad","play"]]) {
      if (plate === "play") {
        await page.getByRole("button",{name:"组合",exact:true}).click();
        await page.locator(".resource-sections button").last().click();
      }
      await page.route("**/portraits/"+id+"/"+plate+".webp", route=>route.abort(), {times:1});
      await resource(page,name).click();
      await expect(progress(page)).toHaveAttribute("data-state","failed");
      await expect(page.getByTestId("performance-face")).toHaveText("加载失败");
      await expect(actor(page)).not.toHaveAttribute("data-plate",plate);
      await resource(page,name).click();
      await expect(actor(page)).toHaveAttribute("data-plate",plate);
      await expect(page.getByTestId("performance-face")).toHaveText("shy");
    }
    const composed = await pixels(page);
    await page.screenshot({path:info.outputPath(id+"-composed.png")});
    await page.getByRole("button",{name:"原始",exact:true}).click();
    await expect(page.getByTestId("performance-face")).toHaveText("中性");
    await expect(actor(page)).toHaveAttribute("data-plate","play");
    expect(await pixels(page)).not.toBe(composed);
    await page.screenshot({path:info.outputPath(id+"-raw.png")});
    await page.getByRole("button",{name:"组合",exact:true}).click();
    await expect(actor(page)).toHaveAttribute("data-plate","play");
    await expect.poll(()=>pixels(page)).toBe(composed);
    await page.getByRole("button",{name:"恢复自然",exact:true}).click();
    await page.getByRole("button",{name:"原始",exact:true}).click();
    await expect(progress(page)).toHaveAttribute("data-state","idle");
    await expect(actor(page)).toHaveAttribute("data-plate","listen");
    await expect(page.getByTestId("performance-face")).toHaveText("中性");
  });
}

test("fallback identifies the actual actor and retries the saved choice in place", async ({page}) => {
  await page.route("**/portraits/k1/listen.webp", r => r.abort(), {times:1});
  await library(page);
  const current = page.locator(".avatar-current");
  await expect(actor(page)).toHaveAttribute("data-avatar","momo-k2");
  await expect(current).toContainText("临时使用");
  await expect(current).toHaveAttribute("data-appearance","momo-k2");
  expect(await activeAvatar(page)).toBe("momo-k1");
  await page.getByRole("button",{name:"重新加载 momo · K1"}).click();
  await expect(current).toHaveAttribute("data-appearance","momo-k1");
  await expect(current).toContainText("使用中");
  await expect(actor(page)).toHaveAttribute("data-avatar","momo-k1");
});

for (const lang of ["en","ja"] as const) {
  test(lang+" portrait fields use the UI locale", async ({page}) => {
    await library(page,lang);
    await page.locator('[data-appearance="momo-k1"] .avatar-row').click();
    await expect(resource(page,"shy")).toBeEnabled();
    const inputs = page.locator('[data-resource-id="shy"] input[type=text], [data-resource-id="shy"] input:not([type])');
    await expect(inputs.nth(0)).toHaveValue(lang==="en" ? "Shy" : "照れ笑い");
    await expect(inputs.nth(1)).toHaveValue(lang==="en" ? /Blushes/ : /頬を染め/);
    await expect(inputs.nth(2)).toHaveValue(lang==="en" ? /Compliments/ : /褒められ/);
  });
}

test("the same face can change strength without motion, and a reset clears all ink", async ({page}) => {
  let moduleURL="";
  page.on("request", r=>{ if (new URL(r.url()).pathname === "/src/live2d/stage.ts") moduleURL = r.url(); });
  await page.emulateMedia({reducedMotion:"reduce"});
  await profile(page);
  await bootChat(page);
  await expect(actor(page)).toHaveAttribute("data-plate","listen");
  const baseline = await pixels(page);
  const cue = (intensity:number) => page.evaluate(async ({url,intensity})=>{
    const stage = (await import(url)).getStage();
    stage.beginPerformance("test");
    stage.applyCue({id:"face", offset:0, expression:{name:"shy",intensity}}, "test", stage.getPresentation().revision);
  }, {url: moduleURL,intensity});
  await cue(.1);
  await expect(actor(page)).toHaveAttribute("data-plate","shy");
  const low = await pixels(page);
  await cue(1);
  await expect.poll(()=>pixels(page)).not.toBe(low);
  await expect(actor(page)).toHaveAttribute("data-plate","shy");
  await cue(0);
  await expect(actor(page)).toHaveAttribute("data-plate","listen");
  expect(await pixels(page)).toBe(baseline);
});

test("arming a silent microphone keeps the resting pose until speech starts", async ({page},info) => {
  await profile(page);
  await page.addInitScript(() => {
    // Real capture pipeline and WebSocket client with a silent source and no hardware access.
    Object.defineProperty(navigator.mediaDevices,"getUserMedia",{ value: async () => {
      const context = new AudioContext();
      const destination = context.createMediaStreamDestination();
      const silence = context.createConstantSource();
      silence.offset.value = 0;
      silence.connect(destination);
      silence.start();
      return destination.stream;
    }});
    const original = window.WebSocket;
    class SpeechSocket {
      static OPEN = 1;
      readyState = 1;
      onmessage?: (event: {data:string}) => void;
      constructor(url:string) {
        if (!url.includes("/api/asr/stream")) return new original(url) as unknown as SpeechSocket;
        const emit = (type: string) => this.onmessage?.({data: JSON.stringify({type})});
        setTimeout(()=>emit("ready"),20);
        window.addEventListener("voice-test",()=>emit("speech_started"));
      }
      send(){}
      close(){this.readyState=3;}
    }
    window.WebSocket=SpeechSocket as unknown as typeof WebSocket;
  });
  await bootChat(page);
  const mic = page.locator(".input-row .mic-btn");
  await mic.click();
  await expect(page.locator(".chat-page")).toHaveAttribute("data-channel","listening");
  await expect(actor(page)).toHaveAttribute("data-plate","listen");
  await page.screenshot({path:info.outputPath("silent.png")});
  await page.evaluate(()=>window.dispatchEvent(new Event("voice-test")));
  await expect(actor(page)).toHaveAttribute("data-plate","ear");
  await page.screenshot({path:info.outputPath("speech.png")});
  await expect(actor(page)).toHaveAttribute("data-plate","listen");
  await expect(mic).toHaveClass(/mic-on/);
  await mic.click();
});
