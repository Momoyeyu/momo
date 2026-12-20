import {test,expect} from './fixtures';
import type {Page} from './fixtures';
import { IsolatedMeeting } from './helpers/meeting';

let meeting: IsolatedMeeting;
test.beforeEach(() => { meeting = new IsolatedMeeting(); });
test.afterEach(async ({page}) => { await meeting.close(page); });

async function openTitle(page: Page) {
  await page.goto('/');
  // The isolated backend starts with the first /api/state request. Test the
  // guide's first click only once that profile has reached the title page.
  await expect(page.locator('#startup')).toHaveCount(0, {timeout: 30_000});
}

async function setup(page:Page,options={}){
 await meeting.attach(page,{configured:false,intro:true,...options});await openTitle(page);
 await expect(page.locator('.intro-guide')).toContainText('设置');
 const messages:string[]=[];
 await page.evaluate(()=>{
  const scope=window as unknown as {introObserved:string[]};scope.introObserved=[];
  new MutationObserver(()=>{const text=document.querySelector('.intro-guide')?.textContent;if(text)scope.introObserved.push(text);}).observe(document.body,{subtree:true,childList:true,characterData:true});
 });
 await page.locator('[data-intro=settings]').click();
 await expect(page.locator('.intro-guide')).toContainText('语言');
 messages.push(...await page.evaluate(()=>(window as unknown as {introObserved:string[]}).introObserved));
 expect(messages.every(text=>!text.includes('准备下一步')&&!text.includes('结束初识'))).toBeTruthy();
 expect(await page.locator('.intro-guide').evaluate(el=>getComputedStyle(el).backgroundColor)).toMatch(/rgba\([^)]*, 0\.76\)/);

 await page.locator('.intro-guide').getByRole('button',{name:'继续',exact:true}).click();
 await page.locator('[data-intro=tab-models]').click();
 await expect(page.locator('.intro-guide')).toHaveAttribute('data-step','llm');
 const model=page.locator('[data-intro=llm]');
 await model.locator('input').nth(0).fill('https://preview.test');
 await model.locator('input').nth(2).fill('test');
 await model.getByRole('button',{name:'测试',exact:true}).click();
 await expect(page.locator('.intro-guide')).toHaveAttribute('data-step','tts');
 if((options as {keepTts?:boolean}).keepTts)return;
 await page.locator('.intro-guide').getByRole('button',{name:'暂时跳过'}).click();
 await expect(page.locator('.intro-guide')).toContainText('返回标题');
 await page.locator('[data-intro=settings-back]').click();
 await expect(page.locator('.intro-guide')).toContainText('启动');
}

test('settings spotlight persists CP1 and naming memory completes only after returning to title',async({page},info)=>{
 await setup(page,{delayedReply:true});await page.reload();
 await expect(page.locator('.intro-guide')).toContainText('启动');
 await page.locator('[data-intro=boot]').click();
 await expect(page.locator('.subtitle')).toHaveText('我该怎么称呼你呀？');
 await expect(page.locator('.intro-guide')).toContainText('称呼');
 for(const viewport of [{width:1280,height:720},{width:800,height:450}]){
  await page.setViewportSize(viewport);
  await expect.poll(async()=>{const guide=await page.locator('.intro-guide').boundingBox(),dialog=await page.locator('.dialog-box').boundingBox();return guide!.y+guide!.height<=dialog!.y-8;}).toBe(true);
 }
 await page.setViewportSize({width:1280,height:720});
 await page.locator('.input-row input').fill('随便聊聊');await page.locator('.input-row input').press('Enter');
 await expect.poll(async()=>JSON.parse((await meeting.call('/api/onboarding')).body).stage).toBe('clarifying');
 await expect(page.locator('.input-row input')).toBeEnabled();
 await page.locator('.input-row input').fill('叫我小星');await page.locator('.input-row input').press('Enter');
 await expect(page.locator('.intro-guide')).toHaveAttribute('data-step','chat-settings');
 await page.screenshot({path:info.outputPath('intro-name-saved.png')});
 const guideEnd=await page.locator('.intro-guide').boundingBox(),dialogEnd=await page.locator('.dialog-box').boundingBox();
 expect(guideEnd!.y+guideEnd!.height).toBeLessThanOrEqual(dialogEnd!.y-8);
 await page.locator('[data-intro=chat-settings]').click();
 await page.locator('[data-intro=tab-data]').click();
 await expect(page.locator('.intro-guide')).toHaveAttribute('data-step','name-pin');
 await page.locator('[data-intro=name-pin]').click();
 await page.locator('.intro-guide').getByRole('button',{name:'继续',exact:true}).click();
 await page.locator('[data-intro=settings-back]').click();
 await expect(page.locator('.title-screen')).toBeVisible();
 await expect(page.locator('.intro-guide')).toHaveAttribute('data-step','celebration');
 await page.screenshot({path:info.outputPath('intro-celebration.png')});
 await page.locator('.intro-guide').getByRole('button',{name:'好的'}).click();
 await expect(page.locator('.intro-guide')).toHaveCount(0);
 await expect.poll(async()=>JSON.parse((await meeting.call('/api/intro')).body).phase).toBe('completed');
 expect(JSON.stringify(JSON.parse((await meeting.call('/api/memories')).body))).toContain('小星');
 await page.locator('[data-intro=boot]').click();
 await expect(page.locator('.intro-guide')).toHaveCount(0);
});

test('the highlighted language picker accepts the very first interaction after the transition', async ({page}) => {
 await meeting.attach(page,{configured:false,intro:true});
 await openTitle(page);
 await expect(page.locator('.intro-guide[data-step=settings]')).toHaveAttribute('data-ready','true');
 await page.evaluate(() => {
  const observer = new MutationObserver(() => {
   const guide = document.querySelector('.intro-guide[data-step=language][data-ready=true]');
   const picker = document.querySelector<HTMLButtonElement>('[data-intro=language] .sel-face');
   if (!guide || !picker || picker.closest('[inert]')) return;
   observer.disconnect();
   // Same instant the cutout is visible, without a wait for the next focus poll.
   picker.click();
  });
  observer.observe(document.body,{subtree:true,attributes:true,childList:true});
 });
 await page.locator('[data-intro=settings]').click();
 const language = page.locator('[data-intro=language] .sel-face');
 await expect(language).toHaveAttribute('aria-expanded','true',{timeout:3500});
 await page.getByRole('option',{name:'English',exact:true}).click();
 await expect(page.locator('.intro-guide')).toContainText('language');
});

test('language step traps focus, disables off-path interactions and resumes after reload',async({page},info)=>{
 await meeting.attach(page,{configured:false,intro:true});await openTitle(page);
 await expect(page.locator('.intro-guide')).toContainText('设置');
 await page.locator('[data-intro=settings]').click();
 await expect(page.locator('.intro-guide')).toContainText('语言');
 await page.locator('[data-intro=language] button').first().click();
 await page.getByRole('option',{name:'English',exact:true}).click();
 await expect(page.locator('.intro-guide')).toContainText('language');
 for(let i=0;i<8;i++){await page.keyboard.press('Tab');expect(await page.evaluate(()=>!!document.activeElement?.closest('[data-intro=language],.intro-guide'))).toBeTruthy();}
 await page.screenshot({path:info.outputPath('intro-language.png')});
 await page.locator('.intro-guide').getByRole('button',{name:'Continue',exact:true}).click();
 await expect(page.locator('.intro-guide')).toHaveAttribute('data-step','tab-models');
 await openTitle(page);await expect(page.locator('.intro-guide')).toContainText('Settings');
 await page.locator('[data-intro=settings]').click();
 await expect(page.locator('.intro-guide')).toContainText('Models');
});

test('failed model validation cannot advance or Boot; retry saves the same settings',async({page})=>{
 await meeting.attach(page,{configured:false,intro:true});await openTitle(page);
 await expect(page.locator('.intro-guide')).toHaveAttribute('data-step','settings');
 const forbidden=await meeting.call('/api/meeting/enter','POST',{clientId:'intro-early-boot'});
 expect(forbidden.status).toBe(409);
 await page.locator('[data-intro=settings]').click();
 await page.locator('.intro-guide').getByRole('button',{name:'继续',exact:true}).click();
 await page.locator('[data-intro=tab-models]').click();await expect(page.locator('.intro-guide')).toHaveAttribute('data-step','llm');
 const model=page.locator('[data-intro=llm]');
 await model.locator('input').nth(0).fill('https://preview.test');await model.locator('input').nth(2).fill('wrong');
 await page.route('**/api/intro/verify',route=>route.fulfill({status:409,json:{detail:'invalid model'}}));
 await model.locator('.probe-btn').click();await expect(page.locator('.intro-guide [role=alert]')).toBeVisible();
 expect(JSON.parse((await meeting.call('/api/intro')).body).phase).toBe('setup');
 await expect(model.locator('input').nth(2)).toHaveValue('wrong');
 await page.unroute('**/api/intro/verify');await meeting.attach(page,{configured:false,intro:true});
 await model.locator('input').nth(2).fill('test');await model.locator('.probe-btn').click();
 await expect(page.locator('.intro-guide')).toHaveAttribute('data-step','tts');
});

test('small PC window keeps spotlight and language dropdown inside the stage',async({page},info)=>{
 await page.setViewportSize({width:800,height:450});
 await meeting.attach(page,{configured:false,intro:true});await openTitle(page);
 await expect(page.locator('.intro-guide')).toHaveAttribute('data-step','settings');
 await page.locator('[data-intro=settings]').click();await expect(page.locator('.intro-guide')).toHaveAttribute('data-step','language');
 await page.locator('[data-intro=language] button').first().click();await page.getByRole('option',{name:'日本語',exact:true}).click();
 await expect(page.locator('.intro-guide')).toContainText('言語');
 await page.locator('.intro-guide button').click();await page.locator('[data-intro=tab-models]').click();
 await expect(page.locator('.intro-guide')).toHaveAttribute('data-step','llm');
 await expect.poll(()=>page.locator('.config-scroll').evaluate(el=>el.scrollLeft)).toBe(0);
 await expect(page.locator('[data-intro=llm] input').first()).toBeInViewport();
 await expect(page.locator('.intro-guide')).toHaveAttribute('data-ready','true');
 const ring=await page.locator('.intro-ring').boundingBox(),modelBox=await page.locator('[data-intro=llm]').boundingBox();
 expect(Math.abs(ring!.x-modelBox!.x)).toBeLessThanOrEqual(8);
 const guide=await page.locator('.intro-guide').boundingBox(),stage=await page.locator('.app-stage').boundingBox();
 expect(guide!.x).toBeGreaterThanOrEqual(stage!.x);expect(guide!.y).toBeGreaterThanOrEqual(stage!.y);
 expect(guide!.x+guide!.width).toBeLessThanOrEqual(stage!.x+stage!.width);expect(guide!.y+guide!.height).toBeLessThanOrEqual(stage!.y+stage!.height);
 const url=await page.locator('[data-intro=llm] input').first().boundingBox();
 expect(guide!.x>=url!.x+url!.width||guide!.x+guide!.width<=url!.x||guide!.y>=url!.y+url!.height||guide!.y+guide!.height<=url!.y).toBeTruthy();
 await page.screenshot({path:info.outputPath('intro-small-model.png')});
});


test('refresh after naming resumes memory pinning and celebration requires confirmation',async({page})=>{
 await setup(page);await page.locator('[data-intro=boot]').click();
 await expect(page.locator('.subtitle')).toHaveText('我该怎么称呼你呀？');
 await expect(page.locator('.intro-guide')).toHaveAttribute('data-step','name-input');
 await page.locator('.input-row input').fill('叫我小星');await page.locator('.input-row input').press('Enter');
 await expect.poll(async()=>JSON.parse((await meeting.call('/api/intro')).body).phase).toBe('memory');
 await page.reload();await expect(page.locator('.title-screen')).toBeVisible();
 await page.locator('[data-intro=settings]').click();await page.locator('[data-intro=tab-data]').click();
 await expect(page.locator('.intro-guide')).toHaveAttribute('data-step','name-pin');
 await expect(page.locator('.intro-guide').getByRole('button',{name:'继续',exact:true})).toBeDisabled();
 await page.locator('[data-intro=name-pin]').click();
 await page.locator('.intro-guide').getByRole('button',{name:'继续',exact:true}).click();
 await page.locator('[data-intro=settings-back]').click();
 await expect(page.locator('.intro-guide')).toHaveAttribute('data-step','celebration');
 await page.reload();await expect(page.locator('.intro-guide')).toHaveAttribute('data-step','celebration');
 await expect(page.locator('.intro-guide')).toContainText('你的名字，刚刚写进了她的记事本。');
 await page.locator('.intro-guide').getByRole('button',{name:'好的'}).click();
 await expect.poll(async()=>JSON.parse((await meeting.call('/api/intro')).body).phase).toBe('completed');
});

test('optional TTS can be configured and continued, or skipped after failure',async({page})=>{
 await setup(page,{keepTts:true});
 await page.locator('.intro-guide').getByRole('button',{name:'继续',exact:true}).click();
 await expect(page.locator('.intro-guide [role=alert]')).toBeVisible();
 await page.locator('[data-intro=tts] input').first().fill('https://voice.test');
 await page.route('**/api/tts/status',route=>route.fulfill({json:{configured:true,reachable:true,detail:'ready'}}));
 await page.locator('.intro-guide').getByRole('button',{name:'继续',exact:true}).click();
 await expect(page.locator('.intro-guide')).toHaveAttribute('data-step','settings-back');
});

test('real configured model completes settings health and durable first-name memory',async({page})=>{
 test.skip(process.env.MOMO_REAL_ONBOARDING_E2E!=='1','opt-in real provider');test.setTimeout(240000);
 await meeting.attach(page,{real:true,intro:true});await openTitle(page);
 await expect(page.locator('.intro-guide')).toHaveAttribute('data-step','settings');
 await page.locator('[data-intro=settings]').click();await page.locator('.intro-guide button').click();
 await page.locator('[data-intro=tab-models]').click();await expect(page.locator('.intro-guide')).toHaveAttribute('data-step','llm');
 await page.locator('[data-intro=llm] .probe-btn').click();
 await expect(page.locator('.intro-guide')).toHaveAttribute('data-step','tts',{timeout:90000});
 await page.locator('.intro-guide').getByRole('button',{name:'暂时跳过'}).click();
 await expect(page.locator('.intro-guide')).toHaveAttribute('data-step','settings-back');
 await page.locator('[data-intro=settings-back]').click();await page.locator('[data-intro=boot]').click();
 await expect(page.locator('.subtitle')).toHaveText('我该怎么称呼你呀？');
 await page.locator('.input-row input').fill('先聊聊天吧，我还没想好昵称。');await page.locator('.input-row input').press('Enter');
 await expect.poll(async()=>JSON.parse((await meeting.call('/api/onboarding')).body).stage,{timeout:90000}).toBe('clarifying');
 await expect(page.locator('.input-row input')).toBeEnabled({timeout:90000});
 await page.locator('.input-row input').fill('叫我小星就好。');await page.locator('.input-row input').press('Enter');
 await expect(page.locator('.intro-guide')).toHaveAttribute('data-step','chat-settings',{timeout:90000});
 await expect(page.locator('.intro-guide')).toHaveAttribute('data-ready','true',{timeout:90000});
 await page.locator('[data-intro=chat-settings]').click();
 await page.locator('[data-intro=tab-data]').click();await page.locator('[data-intro=name-pin]').click();
 await page.locator('.intro-guide').getByRole('button',{name:'继续',exact:true}).click();await page.locator('[data-intro=settings-back]').click();
 await page.locator('.intro-guide').getByRole('button',{name:'好的'}).click();await expect.poll(async()=>JSON.parse((await meeting.call('/api/intro')).body).phase).toBe('completed');
 expect(JSON.stringify(JSON.parse((await meeting.call('/api/memories')).body))).toContain('小星');
});
