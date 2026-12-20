import { expect, test, type Page } from './fixtures';
import { presentation, perform } from './helpers/runtime';
import { bootChat, waitForChatReady } from './helpers';

function voice(page: Page, value?:number, active?:boolean) {
  return page.evaluate(async ({value,active})=>{
    const entry = performance.getEntriesByType('resource').find(e=>new URL(e.name).pathname==='/src/stage/stage.ts')!;
    const stage = (await import(entry.name)).getStage();
    if (value !== undefined) stage.setMouthOpen(value,active);
    return stage.speech.sample(performance.now()) as {value:number;weight:number};
  }, {value,active});
}

test("unsupported cues and late turns cannot take over another reader's pose", async ({page})=>{
  await bootChat(page);
  const canvas=page.locator('.portrait-canvas');
  await perform(page,{expression:{name:"concern",intensity:1}},"current");
  await expect(canvas).toHaveAttribute("data-plate","quiet");
  const errors = await page.evaluate(async()=>{
    const entry = performance.getEntriesByType('resource').find(e=>new URL(e.name).pathname==='/src/stage/stage.ts')!;
    const stage = (await import(entry.name)).getStage();
    const rev=stage.getPresentation().revision;
    stage.applyCue({id:"old",offset:0,expression:{name:"happy",intensity:1}}, "old", rev);
    stage.applyCue({id:"foreign",offset:0,expression:{name:"unexpected",intensity:1}}, "current", rev);
    stage.applyCue({id:"wrong",offset:0,motion:"other"}, "current", rev);
    return stage.getPerformanceTrace().slice(-3).map((e:{result:string})=>e.result);
  });
  expect(errors).toEqual(["stale-turn","expression-unavailable","motion-unavailable"]);
  await expect(canvas).toHaveAttribute("data-plate","quiet");
  expect((await presentation(page))?.expressionState.name).toBe("concern");
});

test("a prop can hold its expression while speech animates and releases the mouth",async({page})=>{
  await page.emulateMedia({reducedMotion:"reduce"});
  await bootChat(page);
  const canvas=page.locator('.portrait-canvas');
  await perform(page,{expression:{name:"happy",intensity:.86},motion:"open-journal"});
  await expect(canvas).toHaveAttribute("data-plate","notes");
  const pixels=()=>canvas.evaluate((c:HTMLCanvasElement)=>c.getContext("2d")!
    .getImageData(0,0,c.width,c.height).data.reduce((sum,b)=>sum+b,0));
  const rest=await pixels();
  expect(rest).toBeGreaterThan(0);
  expect(await voice(page,1,true)).toEqual({value:1,weight:1});
  await expect.poll(pixels).not.toBe(rest);
  await voice(page,0,false);
  await expect.poll(async()=>(await voice(page)).weight).toBe(0);
  await expect.poll(pixels).toBe(rest);
  expect((await presentation(page))?.expressionState).toEqual({name:"happy", intensity:.86});
});

test("a voice released in the same frame repaints before the prop expires", async ({page}) => {
  let stageUrl = "";
  page.on("request", r => {
    if (new URL(r.url()).pathname === "/src/stage/stage.ts") stageUrl = r.url();
  });
  await page.emulateMedia({reducedMotion: "reduce"});
  await page.clock.install();
  await bootChat(page);
  const canvas = page.locator(".portrait-canvas");
  const stage = await page.evaluateHandle(async url => (await import(url)).getStage(), stageUrl);
  await stage.evaluate(s => {
    s.beginPerformance("release");
    s.applyCue({id:"book", offset:0, motion:"open-journal"}, "release", s.getPresentation().revision);
  });
  await expect(canvas).toHaveAttribute("data-plate", "notes");
  await page.clock.pauseAt(await page.evaluate(() => Date.now()) + 200);
  try {
    const pixels = () => canvas.evaluate((c: HTMLCanvasElement) => c.getContext("2d")!
      .getImageData(0, 0, c.width, c.height).data.reduce((sum, b) => sum + b, 0));
    const rest = await pixels();
    await stage.evaluate(s => s.setMouthOpen(1, true));
    await page.clock.runFor(32);
    expect(await pixels()).not.toBe(rest);
    // Deliver the stop immediately before a requested repaint in the same frame.
    await stage.evaluate(s => {
      requestAnimationFrame(() => s.setMouthOpen(0, false));
      s.setMouthOpen(1, true);
    });
    await page.clock.runFor(220);
    expect(await stage.evaluate(s => s.speech.sample(performance.now()).weight)).toBe(0);
    expect(await pixels()).toBe(rest);
    await expect(canvas).toHaveAttribute("data-plate", "notes");
  } finally {
    await page.clock.resume();
  }
});

test('configured real TTS drives mouth opening and releases the channel after drain', async ({page,request}) => {
  test.skip(process.env.MOMO_REAL_TTS_E2E !== '1', 'Opt in: uses the configured real speech service.');
  test.setTimeout(120_000);
  const state=await(await request.get('/api/state')).json();
  state.avatarId = 'momo-k2';
  test.skip(!state.settings.tts.url || !state.settings.tts.voice, 'No speech service/voice configured.');
  state.settings.general={...state.settings.general,lang:'zh',chatLang:'zh',voiceInput:false,textSpeed:70,sentenceSpeed:100,voiceVolume:100,voiceMuted:false};
  await page.route('**/api/state',r=>r.fulfill({json:state}));
  await page.route('**/api/life/history**',r=>r.fulfill({json:{summary:'',messages:[]}}));
  await page.route('**/api/chat',r=>r.fulfill({contentType:'text/event-stream',body:'data: '+JSON.stringify({t:'sentence',no:0,text:'欢迎回来，今天有什么开心的事情想和我说呢？',at:'',cues:[{id:'tts:0',offset:0,expression:{name:'happy',intensity:0.8}}]})+'\n\ndata: {"t":"done"}\n\n'}));
  await bootChat(page);await expect.poll(()=>presentation(page).then(s=>s?.avatarId)).toBe('momo-k2');
  await page.evaluate(async()=>{
    const entry=performance.getEntriesByType('resource').find(e=>new URL(e.name).pathname==='/src/stage/stage.ts')!;
    const stage=(await import(entry.name)).getStage();
    const metrics = window as Window & {__audioPeak?:number};
    metrics.__audioPeak=0;
    const set = stage.setMouthOpen.bind(stage);
    stage.setMouthOpen=(value:number,active?:boolean)=>{
      set(value,active);
      const mouth = stage.speech.sample(performance.now());
      if (mouth.weight===1) metrics.__audioPeak=Math.max(metrics.__audioPeak ?? 0,mouth.value);
    };
  });
  await waitForChatReady(page);
  await page.locator('.input-row input').fill('口型联调');await page.getByRole('button',{name:'发送',exact:true}).click();
  await expect.poll(()=>page.evaluate(()=>(window as any).__audioPeak),{timeout:90_000}).toBeGreaterThan(0.05);
  await expect(page.getByRole('button',{name:'发送',exact:true})).toBeVisible({timeout:90_000});
  await expect.poll(()=>voice(page).then(v=>v.weight)).toBe(0);
});
