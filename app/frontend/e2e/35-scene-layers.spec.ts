import {test,expect} from './fixtures';
import {bootChat,waitForChatReady} from './helpers';

for(const destination of ['设置','记录'])test(`chat to ${destination} keeps the avatar underneath and pauses speech`,async({page},info)=>{
 await page.route('**/api/intro',r=>r.fulfill({json:{phase:'completed',languageConfirmed:true,configurationValid:true}}));
 await page.route('**/api/meeting**',r=>r.fulfill({json:{leaseId:'layer-fixture',epoch:1,expiresIn:3600,activation:'active',focus:false,phonePaused:false,busy:false,activity:null,presentation:null}}));
 await bootChat(page);
 await page.evaluate(async()=>{
  const entry=performance.getEntriesByType('resource').find(e=>e.name.includes('/src/chat/engineInstance.ts'))!;
  const engine=(await import(entry.name)).getChatEngine();
  const scope=window as unknown as {avatarNode:HTMLCanvasElement;hiddenFrames:number;audioPauses:boolean[];watchLayers:boolean};
  scope.avatarNode=document.querySelector('.portrait-canvas')!;scope.hiddenFrames=0;scope.audioPauses=[];scope.watchLayers=true;
  const original=engine.player.setPaused;
  engine.player.setPaused=function(paused:boolean){scope.audioPauses.push(paused);return original.call(this,paused);};
  const sample=()=>{if(!scope.watchLayers)return;if(getComputedStyle(scope.avatarNode).opacity!=='1')scope.hiddenFrames++;requestAnimationFrame(sample);};requestAnimationFrame(sample);
 });
 await page.getByRole('button',{name:destination,exact:true}).click();
 await expect(page.locator('.page-wrap.is-front')).toBeVisible();
 await expect.poll(()=>page.evaluate(()=>(window as unknown as {audioPauses:boolean[]}).audioPauses.includes(true))).toBe(true);
 await page.screenshot({path:info.outputPath('covered-scene.png')});
 await expect(page.locator('.page-wrap.is-front')).toHaveCount(0);
 const covered=await page.evaluate(()=>{const s=window as unknown as {avatarNode:HTMLCanvasElement;hiddenFrames:number};return {hidden:s.hiddenFrames,same:s.avatarNode===document.querySelector('.portrait-canvas'),opacity:getComputedStyle(s.avatarNode).opacity,pointer:getComputedStyle(s.avatarNode).pointerEvents};});
 expect(covered.hidden).toBe(0);expect(covered.same).toBe(true);expect(covered.opacity).toBe('1');expect(covered.pointer).toBe('none');
 await page.getByRole('button',{name:destination==='设置'?'返回':'返回对话',exact:true}).click();
 await waitForChatReady(page);
 const returned=await page.evaluate(()=>{const s=window as unknown as {avatarNode:HTMLCanvasElement;hiddenFrames:number;watchLayers:boolean};s.watchLayers=false;return {hidden:s.hiddenFrames,same:s.avatarNode===document.querySelector('.portrait-canvas'),pointer:getComputedStyle(s.avatarNode).pointerEvents};});
 expect(returned.hidden).toBe(0);expect(returned.same).toBe(true);expect(returned.pointer).toBe('auto');
});

test('the ink edge grows and recedes without moving the settings sheet', async ({page}, info) => {
  await page.route('**/api/intro', route => route.fulfill({
    json: {phase: 'completed', languageConfirmed: true, configurationValid: true},
  }));
  await page.goto('/#/title');
  await expect(page.locator('.title-screen')).toBeVisible();
  const hold = await page.addStyleTag({content: `
    .page-wrap, .page-wrap > :first-child {animation-play-state: paused !important}
  `});
  for (const back of [false, true]) {
    await page.locator(back ? '[data-intro=settings-back]' : '[data-intro=settings]').click();
    const front = page.locator('.page-wrap.is-front');
    await expect(front).toHaveAttribute('inert', '');
    const sheet = page.locator('.settings-page');
    const frames = await sheet.evaluate(element => {
      const mask = element.parentElement!;
      const stage = mask.parentElement!;
      const actions = [...mask.getAnimations(), ...element.getAnimations()];
      return [95, 200, 375].map(time => {
        for (const action of actions) action.currentTime = time;
        const css = getComputedStyle(mask);
        const rect = element.getBoundingClientRect();
        const bounds = stage.getBoundingClientRect();
        return {
          mask: css.maskImage.startsWith('url('),
          zoom: mask.getBoundingClientRect().width / bounds.width * parseFloat(css.maskSize) / 100,
          offset: Math.max(Math.abs(rect.x - bounds.x), Math.abs(rect.y - bounds.y),
            Math.abs(rect.width - bounds.width), Math.abs(rect.height - bounds.height)),
        };
      });
    });
    expect(frames.every(frame => frame.mask && frame.offset < 0.5)).toBe(true);
    const radii = frames.map(frame => frame.zoom);
    if (back) radii.reverse();
    expect(radii[0]).toBeLessThan(0.75);
    expect(radii[1]).toBeGreaterThan(radii[0]);
    expect(radii[1]).toBeLessThan(radii[2]);
    expect(radii[2]).toBeGreaterThan(2.5);
    await page.screenshot({path: info.outputPath(back ? 'fold.png' : 'open.png')});
    await sheet.evaluate(element => {
      for (const layer of [element, element.parentElement!]) {
        for (const action of layer.getAnimations()) action.finish();
      }
    });
    await expect(front).toHaveCount(0);
    await expect(page.locator('.page-wrap:not([inert])')).toHaveCount(1);
    await expect(page.locator('.page-wrap')).toHaveCount(1);
  }
  await hold.evaluate(element => element.remove());
  await expect(page.locator('[data-intro=settings]')).toBeEnabled();
});

test('the first Windows settings reveal survives a route change and releases its first click', async ({page, baseURL}) => {
  await page.addInitScript(baseUrl => {
    Object.defineProperty(navigator, 'platform', {value: 'Win32'});
    window.momoDesktop = {
      getRuntime: async () => ({baseUrl, token: 'isolated-first-sheet'}),
      getWindowState: async () => ({mode: 'chat', clickThrough: false}),
      setWindowMode: async mode => ({mode, clickThrough: false}),
      onWindowStateChanged: () => () => {},
    };
  }, baseURL!);
  await page.route('**/api/intro', route => route.fulfill({
    json: {phase: 'completed', languageConfirmed: true, configurationValid: true},
  }));
  const settings = page.locator('.page-wrap:not([inert]) [data-intro=settings]');
  const back = page.locator('.page-wrap:not([inert]) [data-intro=settings-back]');
  const trigger = page.locator('.page-wrap:not([inert]) [data-intro=language] .sel-face');
  const reveal = async () => {
    await expect(settings).toBeVisible();
    const state = page.evaluate(() => new Promise(resolve => {
      const observer = new MutationObserver(() => {
        const layer = document.querySelector('.page-wrap.is-front.is-bloom');
        if (!layer) return;
        observer.disconnect();
        const mask = layer.getAnimations().find(a => a instanceof CSSAnimation && a.animationName === 'page-bloom');
        resolve([mask?.playState, layer.hasAttribute('inert')]);
      });
      observer.observe(document.querySelector('.app-stage')!, {childList: true});
    }));
    await settings.click();
    return state;
  };
  await page.goto('/#/title');
  expect(await reveal()).toEqual(['paused', true]);
  await trigger.click();
  await expect(page.locator('[data-intro=language] [role=option]')).toHaveCount(3);
  await trigger.click();
  await back.click();
  expect(await reveal()).toEqual(['running', true]);
  await expect(back).toBeVisible();
  await back.click();
  await expect(settings).toBeVisible();

  // A true restart has a fresh first paint. A hash-only visit does not.
  await page.reload();
  expect(await reveal()).toEqual(['paused', true]);
  await page.evaluate(() => {location.hash = '#/title';});
  await expect(settings).toBeVisible();
  await expect(page.locator('.page-wrap')).toHaveCount(1);
  await expect(page.locator('.settings-page')).toHaveCount(0);
});
