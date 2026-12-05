import {test, expect, type Page} from './fixtures';
import {writeFile} from 'node:fs/promises';

type GlyphFrame={cells:number;painted:boolean;png:string};

async function fixture(page: Page, lang = 'zh') {
  await page.route('**/api/**', async route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    if(path.startsWith('/api/meeting/'))return route.fulfill(path.endsWith('/leave')?{status:204}:{json:{leaseId:'visual-lease',epoch:1,expiresIn:60}});
    if (!['/api/state','/api/onboarding','/api/life/history','/api/life/live','/api/memories'].includes(path)) return route.continue();
    if (request.method() !== 'GET') return route.fulfill({status:204});
    const json = path === '/api/state' ? {settings:{general:{lang,voiceInput:false},llm:{url:'https://fixture.test',key:'',model:'fixture'}}}
      : path === '/api/onboarding' ? {stage:'completed',configured:true}
      : path === '/api/life/history' ? {messages:[],summary:'',hasMore:false,nextBefore:null} : [];
    await route.fulfill({json});
  });
  await page.goto('/');
  await expect(page.locator('.title-screen')).toBeVisible();
}

test('Boot shows pending feedback in place and restores both actions after a failure',async({page})=>{
  await page.emulateMedia({reducedMotion:'reduce'});
  await fixture(page);
  let rejectBoot:(()=>void)|undefined;
  await page.route('**/api/meeting/enter',async route=>{
    await new Promise<void>(resolve=>{rejectBoot=resolve;});
    await route.fulfill({status:503,json:{detail:'unavailable'}});
  },{times:1});
  const boot=page.locator('[data-intro=boot]');
  const settings=page.locator('.title-menu [data-intro=settings]');
  const layout=()=>page.locator('.title-menu button').evaluateAll(buttons=>buttons.map(button=>{
    const {offsetLeft,offsetTop,offsetWidth,offsetHeight}=button as HTMLButtonElement;
    return {offsetLeft,offsetTop,offsetWidth,offsetHeight};
  }));
  await expect(boot).toBeEnabled();
  const bounds=await layout();
  await boot.click();
  await expect(boot).toHaveAccessibleName('启动中… boot');
  await expect(boot).toHaveAttribute('aria-busy','true');
  await expect(page.locator('.title-boot-status')).toHaveText('正在启动 momo…');
  await expect(settings).toBeDisabled();
  await expect(boot.locator('svg')).toHaveCSS('animation-name','none');
  expect(await layout()).toEqual(bounds);
  await expect.poll(()=>typeof rejectBoot).toBe('function');
  rejectBoot!();
  await expect(boot).toHaveAccessibleName('启动 boot');
  await expect(boot).toBeEnabled();
  await expect(settings).toBeEnabled();
  await expect(page.getByRole('alert')).toContainText('重试');
  await boot.click();
  await expect(page.locator('.input-row input')).toBeEditable();
});

for (const lang of ['zh','en','ja']) {
  test(`title keeps ${lang} controls below the brand and clear of the right silhouette`, async ({page},info) => {
    await fixture(page,lang);
    await expect.poll(() => page.locator('.title-menu .menu-item').last().evaluate(element=>Number(getComputedStyle(element).opacity))).toBe(1);
    for (const width of [960,1280]) {
      await page.setViewportSize({width,height:800});
      const layout = await page.evaluate(() => {
        const rect = (selector:string) => document.querySelector(selector)!.getBoundingClientRect();
        const brand=rect('.title-brand'),menu=rect('.title-menu'),art=rect('.title-presence'),tagline=rect('.title-tagline'),stage=rect('.app-stage');
        return {brandBottom:brand.bottom,brandLeft:brand.left,menuTop:menu.top,menuRight:menu.right,menuBottom:menu.bottom,
          artLeft:art.left,taglineLeft:tagline.left,stageBottom:stage.bottom,stageMid:stage.left+stage.width/2};
      });
      expect(layout.menuTop).toBeGreaterThan(layout.brandBottom+16);
      expect(layout.menuRight).toBeLessThan(layout.stageMid);
      expect(layout.menuRight).toBeLessThan(layout.artLeft);
      expect(layout.menuBottom).toBeLessThan(layout.stageBottom-16);
      expect(layout.taglineLeft).toBeGreaterThan(layout.brandLeft+30);
    }
    await page.screenshot({path:info.outputPath(`title-left-menu-${lang}.png`)});
  });
}

test('approved silhouette turns into visible ASCII, then releases real chat; settings retain RoPE', async ({page},info) => {
  await page.clock.install();
  await fixture(page);
  const portrait = page.locator('.title-presence');
  await expect(portrait).toHaveAttribute('src','/brand/momo-presence-v2.webp');
  await expect.poll(() => portrait.evaluate(image => (image as HTMLImageElement).naturalWidth)).toBe(1024);
  await expect.poll(() => page.locator('.title-menu .menu-item').last().evaluate(element=>Number(getComputedStyle(element).opacity))).toBe(1);
  await page.screenshot({path:info.outputPath('title-approved-silhouette.png')});
  await page.clock.pauseAt(await page.evaluate(()=>Date.now())+100);
  // Capture the transient phase in the page, atomically with its pixels. Trace
  // snapshots can outlive the animation between separate Playwright requests.
  // Drive only this visual phase with a clock; real image decoding still runs,
  // and the separate fallback/reduced-motion tests keep their real clocks.
  await page.evaluate(()=>{
    const observed=window as Window&{entryGlyphFrame?:GlyphFrame};
    const sample=()=>{
      const canvas=document.querySelector<HTMLCanvasElement>('.chat-entry-canvas');
      if(canvas?.dataset.phase==='glyphs'&&canvas.width>0&&canvas.height>0&&canvas.getBoundingClientRect().width>0){
        const context=canvas.getContext('2d');
        if(context){
          const painted=context.getImageData(0,0,canvas.width,canvas.height).data.some((value,index)=>index%4===3&&value>0);
          observed.entryGlyphFrame={cells:Number(canvas.dataset.cells),painted,png:canvas.toDataURL('image/png')};
          return;
        }
      }
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });
  await page.getByRole('button',{name:'启动 boot'}).click();
  const ink = page.locator('.chat-entry-canvas');
  await expect(ink).toBeVisible();
  await expect(ink).toHaveAttribute('width',/^\d+$/); // Assigned after real image decode and atlas preparation.
  await page.clock.runFor(550);
  await expect.poll(()=>page.evaluate(()=>(window as Window&{entryGlyphFrame?:GlyphFrame}).entryGlyphFrame?.cells??0)).toBeGreaterThan(1000);
  const frame=await page.evaluate(()=>(window as Window&{entryGlyphFrame?:GlyphFrame}).entryGlyphFrame!);
  expect(frame.painted).toBe(true);
  await writeFile(info.outputPath('ascii-entry.png'),Buffer.from(frame.png.split(',')[1]!,'base64'));
  await page.clock.runFor(1500);
  await page.clock.resume();
  await expect(ink).toHaveCount(0);
  await expect(page.locator('.page-wrap.is-booting')).toHaveCount(0);
  await expect(page.locator('.input-row input')).toBeVisible();
  await page.getByRole('button',{name:'设置',exact:true}).click();
  await expect(page.locator('.page-wrap.is-front')).toBeVisible();
  await expect(page.locator('.chat-entry-canvas')).toHaveCount(0);
  await expect(page.locator('.settings-page')).toBeVisible();
  await expect(page.locator('.page-wrap.is-front')).toHaveCount(0);
  await page.screenshot({path:info.outputPath('balanced-settings-backup.png')});
});

for (const destination of ['设置', '记录']) {
  test(`returning from ${destination} uses RoPE without replaying the title entry`, async ({page}) => {
    await fixture(page);
    await page.getByRole('button',{name:'启动 boot'}).click();
    await expect(page.locator('.chat-entry-canvas')).toBeVisible();
    await expect(page.locator('.chat-entry-canvas')).toHaveCount(0);
    await page.getByRole('button',{name:destination,exact:true}).click();
    await expect(page.locator('.page-wrap.is-front')).toHaveCount(0);
    await page.evaluate(() => {
      document.body.dataset.returnAsciiEntries = '0';
      document.body.dataset.returnRopeSeen = 'false';
      new MutationObserver(records => {
        if (document.querySelector('.page-wrap.is-chat.is-front')) document.body.dataset.returnRopeSeen = 'true';
        for (const record of records) for (const node of record.addedNodes) {
          if (node instanceof Element && (node.matches('.chat-entry-canvas') || node.querySelector('.chat-entry-canvas'))) {
            document.body.dataset.returnAsciiEntries = String(Number(document.body.dataset.returnAsciiEntries) + 1);
          }
        }
      }).observe(document.querySelector('.app-stage')!, {childList:true,subtree:true,attributes:true,attributeFilter:['class']});
    });
    await page.getByRole('button',{name:destination==='设置'?'返回':'返回对话',exact:true}).click();
    // Observe the brief transition at mutation time, even if the click response
    // reaches Playwright after the 560ms animation has already finished.
    await expect(page.locator('body')).toHaveAttribute('data-return-rope-seen','true');
    await expect(page.locator('.page-wrap.is-front')).toHaveCount(0);
    await expect(page.locator('.page-wrap')).toHaveCount(1);
    await expect(page.locator('.input-row input')).toBeEditable();
    await expect(page.locator('body')).toHaveAttribute('data-return-ascii-entries','0');
    await expect(page.locator('.page-wrap.is-booting')).toHaveCount(0);
  });
}

test('browser history cannot replay Boot or activate a released meeting', async ({page}) => {
  const activations: unknown[] = [];
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/api/meeting/enter') activations.push(request.postDataJSON());
  });
  await page.addInitScript(() => {
    document.addEventListener('DOMContentLoaded', () => {
      document.body.dataset.bootEntries = '0';
      new MutationObserver(records => {
        for (const record of records) for (const node of record.addedNodes) {
          if (node instanceof Element && (node.matches('.chat-entry-canvas') || node.querySelector('.chat-entry-canvas'))) {
            document.body.dataset.bootEntries = String(Number(document.body.dataset.bootEntries) + 1);
          }
        }
      }).observe(document.body, {childList:true,subtree:true});
    });
  });
  await fixture(page);
  await page.getByRole('button',{name:'启动 boot'}).click();
  await expect(page.locator('.input-row input')).toBeEditable();
  await expect(page.locator('body')).toHaveAttribute('data-boot-entries','1');
  await page.getByRole('button',{name:'设置',exact:true}).click();
  await expect(page.locator('[data-intro=settings-back]')).toBeVisible();
  await page.goBack();
  await expect(page.locator('.input-row input')).toBeEditable();
  await expect(page.locator('body')).toHaveAttribute('data-boot-entries','1');
  await page.evaluate(() => {location.hash='/title';});
  await expect(page.locator('.title-screen')).toBeVisible();
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('momo.meeting-owner.v1'))).toBeNull();
  await page.goBack();
  await expect(page).toHaveURL(/#\/title$/);
  await expect(page.locator('.title-screen')).toBeVisible();
  await expect(page.locator('.chat-page')).toHaveCount(0);
  await expect(page.locator('body')).toHaveAttribute('data-boot-entries','1');
  expect(activations).toEqual([{clientId:expect.any(String)}]);
});

test('Settings opened from browser history returns to Title after the meeting ends', async ({page}) => {
  await fixture(page);
  await page.getByRole('button',{name:'启动 boot'}).click();
  await expect(page.locator('.input-row input')).toBeEditable();
  await page.getByRole('button',{name:'设置',exact:true}).click();
  const back = page.locator('[data-intro=settings-back]');
  await expect(back).toHaveAccessibleName('返回');

  await page.evaluate(() => {location.hash='/title';});
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('momo.meeting-owner.v1'))).toBeNull();
  await expect(page.locator('.settings-page')).toHaveCount(0);
  await page.goBack();
  await expect(back).toHaveAccessibleName('返回');
  await back.click();
  await expect(page).toHaveURL(/#\/title$/);
});

// Sample the transient canvas in-page; a busy browser may complete the
// entrance before the next Playwright locator poll. Navigation can interrupt
// the same visible frame to exercise the actual cancellation path.
async function bootIntoAscii(page: Page, interrupt = false) {
  const seen = await page.evaluateHandle(cancel => {
    const state = {visible: false};
    const observer = new MutationObserver(() => {
      const canvas = document.querySelector('.chat-entry-canvas');
      if (!canvas || !canvas.getBoundingClientRect().width || !canvas.getBoundingClientRect().height) return;
      observer.disconnect();
      state.visible = true;
      if (cancel) location.hash = '/settings';
    });
    observer.observe(document.body, {childList:true,subtree:true});
    return state;
  }, interrupt);
  await page.getByRole('button',{name:'启动 boot'}).click();
  await expect.poll(() => seen.jsonValue().then(state => state.visible)).toBe(true);
  await seen.dispose();
}

test('an abandoned Boot releases a late meeting lease without opening Chat', async ({page}) => {
  await fixture(page);
  const requested = Promise.withResolvers<void>();
  const respond = Promise.withResolvers<void>();
  await page.route('**/api/meeting/enter', async route => {
    requested.resolve();
    await respond.promise;
    await route.fulfill({json:{leaseId:'abandoned-boot',epoch:1,expiresIn:60}});
  },{times:1});

  await page.getByRole('button',{name:'启动 boot'}).click();
  await requested.promise;
  await page.evaluate(() => {location.hash='/settings';});
  const back = page.locator('[data-intro=settings-back]');
  await expect(back).toBeVisible();
  const released = page.waitForRequest(request => new URL(request.url()).pathname==='/api/meeting/leave'
    && request.postDataJSON().leaseId==='abandoned-boot',{timeout:6000});
  respond.resolve();
  await released;
  await expect(page).toHaveURL(/#\/settings$/);
  await expect(back).toHaveAccessibleName('返回');
  await expect(page.locator('.chat-entry-canvas')).toHaveCount(0);
  expect(await page.evaluate(() => sessionStorage.getItem('momo.meeting-owner.v1'))).toBeNull();

  await back.click();
  await bootIntoAscii(page);
  await expect(page.locator('.input-row input')).toBeEditable();
});

test('rapid navigation cancels ASCII; only a new title-to-chat entry replays it', async ({page}) => {
  await fixture(page);
  await bootIntoAscii(page,true);
  await expect(page.locator('.chat-entry-canvas')).toHaveCount(0);
  await expect(page.locator('.settings-page')).toBeVisible();
  await page.evaluate(() => {location.hash='/chat';});
  await expect(page.locator('.page-wrap.is-chat.is-front')).toBeVisible();
  await expect(page.locator('.chat-entry-canvas')).toHaveCount(0);
  await expect(page.locator('.input-row input')).toBeVisible();
  await expect(page.locator('.page-wrap.is-front')).toHaveCount(0);
  await page.evaluate(() => {location.hash='/title';});
  await expect(page.locator('.title-screen')).toBeVisible();
  await bootIntoAscii(page);
  await expect(page.locator('.chat-entry-canvas')).toHaveCount(0);
  await expect(page.locator('.page-wrap')).toHaveCount(1);
});

test('missing decorative art and reduced motion never hold the dialogue behind a transition', async ({page}) => {
  await page.route('**/brand/momo-presence-v2.webp', route => route.abort());
  await fixture(page);
  await page.getByRole('button',{name:'启动 boot'}).click();
  await expect(page.locator('.chat-entry-canvas')).toHaveCount(0);
  await expect(page.locator('.input-row input')).toBeVisible();
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.evaluate(() => {location.hash='/title';});
  await expect(page.locator('.title-screen')).toBeVisible();
  await page.getByRole('button',{name:'启动 boot'}).click();
  await expect(page.locator('.chat-entry-canvas')).toHaveCount(0);
  await expect(page.locator('.input-row input')).toBeVisible();
});
