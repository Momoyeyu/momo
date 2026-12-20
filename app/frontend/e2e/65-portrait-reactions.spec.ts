import { test, expect, type Page } from "./fixtures";
import { bootChat } from "./helpers";
import { activeAvatar, perform, presentation } from "./helpers/runtime";
import { defaults } from "../src/lib/settingsSchema";
import type { Lang } from "../src/lib/types";

const actor = (page: Page) => page.locator(".portrait-canvas");
const pixels = (page: Page) => actor(page).evaluate((canvas: HTMLCanvasElement) => {
  const ctx = canvas.getContext("2d")!;
  const bytes = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
  return bytes.reduce((sum, value) => sum + value, 0);
});

async function profile(page: Page, lang: Lang = "zh", id: "momo-k1"|"momo-k2" = "momo-k1") {
  const state = defaults();
  state.avatarId = id;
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
  await expect(page.locator(".portrait-picker")).toBeInViewport();
}

for (const id of ["k1", "k2"] as const) {
  test(id+" retries failed plates, then preserves a blush on the controller pose", async ({page},info) => {
    await profile(page,"zh",`momo-${id}`);
    await page.emulateMedia({reducedMotion:"reduce"});
    await bootChat(page);
    await expect(actor(page)).toHaveAttribute("data-plate","listen");
    for (const [name,plate] of [["shy","shy"],["hold-gamepad","play"]]) {
      const part = "/portraits/"+id+"/"+plate+".webp";
      await page.route("**"+part, route=>route.abort(), {times:1});
      const requestFailed=page.waitForEvent('requestfailed',r=>r.url().endsWith(part));
      const cue = plate==="play" ? {motion:name} : {expression:{name,intensity:1}};
      await perform(page,cue);
      await requestFailed;
      await expect.poll(() => page.evaluate(async plate => {
        const entry = performance.getEntriesByType("resource").find(e=>new URL(e.name).pathname==="/src/stage/stage.ts")!;
        return (await import(entry.name)).getStage().actor.costume.failed.has(plate);
      },plate)).toBe(true);
      await expect(actor(page)).not.toHaveAttribute("data-plate",plate);
      await perform(page,cue);
      await expect(actor(page)).toHaveAttribute("data-plate",plate);
      expect((await presentation(page))?.expressionState.name).toBe("shy");
    }
    const composed = await pixels(page);
    await page.screenshot({path:info.outputPath(id+"-composed.png")});
    await perform(page,{expression:null});
    await expect.poll(()=>pixels(page)).not.toBe(composed);
    await expect(actor(page)).toHaveAttribute("data-plate","play");
    await page.screenshot({path:info.outputPath(id+"-raw.png")});
    await perform(page,{expression:{name:"shy",intensity:1},motion:"hold-gamepad"});
    await expect.poll(()=>pixels(page)).toBe(composed);
    await expect(actor(page)).toHaveAttribute("data-plate","shy");
    await perform(page,{expression:null});
    await expect(actor(page)).toHaveAttribute("data-plate","listen");
  });
}

test("keyboard greetings preview a print without changing the actor, stamp or reading width", async ({page}) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await library(page, "en");
  const stamp = page.locator(".preview-stamp");
  const print = page.locator('[data-appearance=momo-k2]');
  await page.mouse.move(1, 1);
  await page.keyboard.press("Tab");
  await print.focus();
  await expect(print.locator(".portrait-greeting")).toHaveCSS("opacity", "1");
  await expect(print).toHaveAttribute("aria-pressed", "false");
  await expect(stamp).toHaveAttribute("data-portrait", "momo-k1");
  await print.press("Space");
  await expect(stamp).toHaveAttribute("data-portrait", "momo-k2");
  await expect(stamp.locator("img")).toHaveAttribute("src", "/portraits/k2/thumb.webp");
  await page.locator('[aria-controls=config-dialogue]').click();
  await expect(stamp).toBeInViewport();
  await expect(print.locator(".portrait-greeting")).toHaveCSS("opacity", "0");
  for (const width of [1280, 960, 840, 640]) {
    await page.setViewportSize({ width, height: Math.round(width * 9/16) });
    const fit = await stamp.evaluate(el => {
      const sample = document.querySelector(".dialog-preview .subtitle")!.getBoundingClientRect();
      const badge = el.getBoundingClientRect();
      return { fits: !badge.width || sample.right < badge.left, shown: !!badge.width };
    });
    expect(fit.fits).toBe(true);
    if (width === 640) expect(fit.shown).toBe(false);
  }
});

test("fallback identifies the actual actor and retries the saved choice in place", async ({page}) => {
  // Simulate the real first launch. In a deep link to Settings the browser may
  // request its static print before the game begins decoding the same plate.
  await page.route("**/portraits/k1/listen.webp", r => r.abort());
  await profile(page);
  await page.goto("/");
  await expect(actor(page)).toHaveAttribute("data-avatar","momo-k2");
  await page.unroute("**/portraits/k1/listen.webp");
  await page.locator('[data-intro=settings]').click();
  await page.locator('[aria-controls=config-customize]').click();
  const current = page.locator('[data-appearance="momo-k1"]');
  await expect(actor(page)).toHaveAttribute("data-avatar","momo-k2");
  await expect(page.locator('[data-appearance=momo-k2]')).toContainText("临时使用");
  await expect(current).toHaveAttribute('data-failed','true');
  expect(await activeAvatar(page)).toBe("momo-k1");
  await expect(page.locator(".preview-stamp")).toHaveAttribute("data-portrait", "momo-k2");
  await page.getByRole("button",{name:/重新加载 K1/}).click();
  await expect(current).toContainText("使用中");
  await expect(page.locator(".preview-stamp")).toHaveAttribute("data-portrait", "momo-k1");
  await expect(actor(page)).toHaveAttribute("data-avatar","momo-k1");
  await expect(page.locator(".portrait-picker")).not.toContainText("临时使用");
});

for (const lang of ["en","ja"] as const) {
  test(lang+" portrait captions and keyboard actions use the UI locale", async ({page}) => {
    await library(page,lang);
    const pair = page.locator(".portrait-stub");
    await expect(pair).toHaveText(lang==="en"?["K1Amber eyes","K2Gold stitches"]:["K1琥珀の瞳","K2金の縫い目"]);
    await expect(page.locator(".portrait-seal")).toHaveText(lang==="en"?"In use":"使用中");
    await expect(page.locator('[data-appearance=momo-k2]')).toHaveAccessibleName(lang==="en"?/Use K2/:/K2.*使う/);
  });
}

test("the same face can change strength without motion, and a reset clears all ink", async ({page}) => {
  let moduleURL="";
  page.on("request", r=>{ if (new URL(r.url()).pathname === "/src/stage/stage.ts") moduleURL = r.url(); });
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

test("a prop from an earlier turn cannot arrive in the next reply", async ({page}) => {
  await profile(page);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await bootChat(page);
  const canvas = actor(page);
  await expect(canvas).toHaveAttribute("data-plate", "listen");
  const blocked = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route("**/portraits/k1/play.webp", async route => {
    blocked.resolve();
    await release.promise;
    await route.continue();
  });
  const watch = await canvas.evaluateHandle(node => {
    const seen: string[] = [];
    new MutationObserver(() => seen.push(node.getAttribute("data-plate") || ""))
      .observe(node, { attributes: true, attributeFilter: ["data-plate"] });
    return seen;
  });
  try {
    await perform(page, {motion: "hold-gamepad"}, "old");
    await blocked.promise;
    await page.evaluate(async () => {
      const entry = performance.getEntriesByType("resource").find(r => new URL(r.name).pathname === "/src/stage/stage.ts")!;
      (await import(entry.name)).getStage().endPerformance("old");
    });
    await perform(page, {expression: {name: "curious", intensity: .8}}, "new");
    await expect(canvas).toHaveAttribute("data-plate", "ear");
    const loaded = page.waitForResponse("**/portraits/k1/play.webp");
    release.resolve();
    await (await loaded).finished();
    // Wait for the real decode and the next two paints. A cache hit is fine,
    // but a stale command must never change the new reply.
    await page.evaluate(async () => {
      const entry = performance.getEntriesByType("resource").find(r => new URL(r.name).pathname === "/src/stage/stage.ts")!;
      await (await import(entry.name)).getStage().actor.costume.request("play");
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    });
    expect(await watch.jsonValue()).not.toContain("play");
    await expect(canvas).toHaveAttribute("data-plate", "ear");
  } finally {
    release.resolve();
  }
});

test('a second face cannot erase a requested prop before its first frame', async ({page},info) => {
  await profile(page);
  await bootChat(page);
  const actor = page.locator('.portrait-canvas');
  await expect(actor).toHaveAttribute("data-plate","listen");
  await perform(page,{expression:{name:"happy",intensity:1},motion:"hold-gamepad"});
  await expect(actor).toHaveAttribute("data-plate","happy");
  await perform(page,{expression:{name:"curious",intensity:.85}});
  await expect(actor).toHaveAttribute("data-plate","play",{timeout:2000});
  await expect.poll(async()=>(await presentation(page))?.expressionState.name).toBe("curious");
  await page.screenshot({path:info.outputPath('gamepad-continued.png')});
  await expect(actor).toHaveAttribute("data-plate","ear");
});

test('a real recall receipt lights the pin without replacing the pose or moving the subtitle', async({page},info)=>{
  await profile(page);
  await page.route("**/api/life/history**",r=>r.fulfill({json:{messages:[],hasMore:false,nextBefore:null}}));
  await page.route('**/api/chat',r=>r.fulfill({contentType:"text/event-stream",body:'data: '+JSON.stringify({
    t:"sentence", no:0, text:"你说的是那班船吧，我们约好周六一起去看海。",at:"",recalledPin:true,
    cues:[{id:"face",offset:0,expression:{name:"curious",intensity:.8}}],
  })+'\n\ndata: {"t":"done"}\n\n'}));
  await bootChat(page);
  const box=page.locator(".dialog-box");
  const before=await box.boundingBox();
  const input=page.locator(".input-row input");
  await input.fill('还记得那个约定吗？');
  await input.press("Enter");
  await expect(page.locator('[data-bookmark=found]')).toBeVisible();
  await expect(actor(page)).toHaveAttribute("data-plate","ear");
  const marks=await actor(page).evaluate(async(canvas:HTMLCanvasElement)=>{
    const ctx=canvas.getContext("2d")!;
    const sums=new Set<number>();
    const start=performance.now();
    const factor=canvas.height/720;
    while(performance.now()-start<490){
      const sample=ctx.getImageData(635*factor,150*factor,125*factor,103*factor);
      sums.add(sample.data.reduce((sum,value)=>sum+value,0));
      await new Promise(requestAnimationFrame);
    }
    return sums.size;
  });
  expect(marks).toBeGreaterThan(2);
  await page.screenshot({path:info.outputPath('recalled-pin.png')});
  expect(await box.boundingBox()).toEqual(before);
  await expect(page.locator('[data-bookmark=found]')).toHaveCount(0);
});
