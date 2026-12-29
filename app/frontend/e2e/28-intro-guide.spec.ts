import {test,expect} from './fixtures';
import type {Page} from './fixtures';
import { IsolatedMeeting } from './helpers/meeting';
import { openIntroModel } from './helpers/intro';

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
 const model=await openIntroModel(page);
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
 let holdGreeting = false;
 let release!: () => void;
 const pendingReply = new Promise<void>(resolve => { release = resolve; });
 await setup(page,{beforeChatReply: () => holdGreeting ? pendingReply : undefined});
 await page.reload();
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
 holdGreeting = true;
 const guide = page.locator('.intro-guide[data-step=chat-settings]');
 try {
  await page.locator('.input-row input').fill('叫我小星');await page.locator('.input-row input').press('Enter');
  // The nickname transaction commits before the greeting arrives.
  await expect(guide).toHaveAttribute('data-ready','false');
  await page.screenshot({path:info.outputPath('intro-name-waiting.png')});
  await expect(guide.locator('p')).toHaveText('称呼记好了。');
  await expect(page.locator('.intro-ring')).toHaveCount(0);
  await page.keyboard.press('Tab');
  await expect(guide).toBeFocused();
  await page.locator('[data-intro=chat-settings]').dispatchEvent('click');
  await expect(guide).toHaveAttribute('data-ready','false');
 } finally {
  release();
 }
 await expect(guide).toHaveAttribute('data-ready','true');
 await expect(guide).toContainText('打开「设置」');
 await page.keyboard.press('Tab');
 await expect(page.locator('[data-intro=chat-settings]')).toBeFocused();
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
 for(let i=0;i<8;i++){await page.keyboard.press('Tab');expect(await page.evaluate(()=>!!document.activeElement?.closest('[data-intro=language],.intro-guide,[data-intro=about]'))).toBeTruthy();}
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
 const model=await openIntroModel(page);
 await model.locator('input').nth(0).fill('https://preview.test');await model.locator('input').nth(2).fill('wrong');
 await page.route('**/api/intro/verify',route=>route.fulfill({status:409,json:{detail:'invalid model'}}));
 await model.locator('.probe-btn').click();await expect(page.locator('.intro-guide [role=alert]')).toContainText('工具调用');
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
 await page.locator('.intro-guide button').click();await openIntroModel(page);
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


test('a failed greeting still leaves the confirmed name reachable after reload', async ({page},info) => {
  // This covers two launches and four separate window sizes. Keep the
  // deadlines for each actual step independent of the total scenario.
  test.setTimeout(120_000);
  await page.setViewportSize({width:800,height:450});
  await setup(page, {greetingFailure:true});
  await page.locator('[data-intro=boot]').click();
  await expect(page.locator('.subtitle')).toHaveText('我该怎么称呼你呀？');
  const input=page.locator('.input-row input');
  const nickname='小星'.repeat(20);
  await input.fill('叫我'+nickname);
  const reply=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/chat');
  await input.press('Enter');
  expect((await reply).status()).toBe(200);
  await expect.poll(async()=>JSON.parse((await meeting.call('/api/intro')).body).phase).toBe('memory');
  const guide=page.locator('.intro-guide');
  await expect(guide).toHaveAttribute('data-step','chat-settings');
  await expect(guide).toHaveAttribute('data-ready','true');
  await expect(guide).toContainText('没有收到回复');
  await expect(guide).toContainText('称呼已保存');
  await expect(page.locator('.subtitle')).not.toContainText('怎么称呼你');
  await expect(page.locator('.chat-error')).toHaveCount(0);
  await page.screenshot({path:info.outputPath('greeting-without-reply.png')});
  const notes = async () => JSON.parse((await meeting.call('/api/memories')).body);
  const saved = await notes();
  expect(saved).toMatchObject([{content:expect.stringContaining(nickname),pinned:false}]);
  for(let i=0;i<6;i++) {
    const result=await meeting.call('/api/memories','POST',{content:'Other note '+i});
    expect(result.status).toBe(201);
  }
  await page.reload();
  await page.locator('[data-intro=settings]').click();
  await page.locator('[data-intro=tab-data]').click();
  const pin=page.locator('[data-intro=name-pin]');
  await expect(pin).toBeInViewport();
  const visibleNote=page.locator('[data-intro-memory=name] .list-content');
  await expect(visibleNote).toContainText(nickname);
  await expect(pin).toHaveAccessibleDescription(saved[0].content);
  await expect(guide).toHaveAttribute('data-ready','true');
  await expect(guide).toHaveAttribute('data-step','name-pin');
  await page.evaluate(()=>document.fonts.ready);
  for(const width of [640,800,960,1280]){
    await page.setViewportSize({width,height:width*9/16});
    await expect(visibleNote).toBeInViewport({ratio:1});
    await expect(pin).toBeInViewport({ratio:1});
    await expect.poll(async()=>{
      const overlay=await guide.boundingBox();
      const text=await visibleNote.boundingBox();
      return overlay!.y+overlay!.height <= text!.y;
    }).toBe(true);
    await page.screenshot({path:info.outputPath('nickname-'+width+'.png')});
    expect(await visibleNote.evaluate(el=>Math.max(el.scrollHeight-el.clientHeight,el.scrollWidth-el.clientWidth))).toBeLessThanOrEqual(1);
  }
  await pin.click();
  await expect(pin).toHaveAttribute('aria-pressed','true');
  await guide.getByRole('button',{name:'继续',exact:true}).click();
  await page.locator('[data-intro=settings-back]').click();
  await expect(guide).toHaveAttribute('data-step','celebration');
  await guide.getByRole('button',{name:'好的'}).click();
  await expect(guide).toHaveCount(0);
  expect((await notes()).filter((item:{pinned:boolean})=>item.pinned)).toEqual([{...saved[0],pinned:true}]);
});

test('an expired first meeting leaves Reconnect operable and resumes the nickname question',async ({page},info)=>{
  const question='我该怎么称呼你呀？';
  await setup(page);
  await page.locator('[data-intro=boot]').click();
  await expect(page.locator('.subtitle')).toHaveText(question);
  const guide=page.locator('.intro-guide');
  await expect(guide).toHaveAttribute('data-step','name-input');
  let sends=0;
  page.on('request',request=>{if(new URL(request.url()).pathname==='/api/chat') sends++;});
  await page.route('**/api/meeting/heartbeat',async route=>{
    const released=await meeting.call('/api/meeting/leave','POST',route.request().postDataJSON());
    expect(released.status).toBe(200);
    await route.fulfill({status:409,json:{detail:'Activation lease expired or belongs to another window'}});
  },{times:1});
  const reconnect=page.locator('.meeting-gate button').first();
  await expect(reconnect).toHaveText('重新连接');
  await page.screenshot({path:info.outputPath('nickname-reconnect.png')});
  await expect(guide).toHaveCount(0);
  await expect(reconnect).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('.meeting-gate')).toHaveCount(0);
  await expect(guide).toHaveAttribute('data-step','name-input');
  await expect(guide).toHaveAttribute('data-ready','true');
  await expect(page.locator('.subtitle')).toHaveText(question);
  expect(sends).toBe(0);
  const field=page.locator('.input-row input');
  await field.fill('叫我小星');
  await field.press('Enter');
  await expect(guide).toHaveAttribute('data-step','chat-settings');
  expect(sends).toBe(1);
});

test('a failed name check still asks for a name and never claims it was saved',async ({page})=>{
  await setup(page);
  await page.locator('[data-intro=boot]').click();
  await expect(page.locator('.subtitle')).toHaveText('我该怎么称呼你呀？');
  const field=page.locator('.input-row input');
  await field.fill('模拟失败');
  await field.press('Enter');
  await expect(page.locator('.chat-error')).toBeVisible();
  const guide=page.locator('.intro-guide');
  await expect(guide).toHaveAttribute('data-step','name-input');
  expect(JSON.parse((await meeting.call('/api/memories')).body)).toEqual([]);
  await field.fill('叫我小星');
  await field.press('Enter');
  await expect(guide).toHaveAttribute('data-step','chat-settings');
  await expect(guide).toHaveAttribute('data-ready','true');
  await expect(guide).toContainText('称呼记好了');
  await expect(page.locator('.subtitle')).toHaveText('你好呀，小星。');
  await expect(page.locator('.chat-error')).toHaveCount(0);
});

test('a removed name returns to the question without repeating setup or restoring the old note', async ({page}) => {
  await setup(page,{greetingFailure:true});
  const guide=page.locator('.intro-guide');
  const input=page.locator('.input-row input');
  await page.locator('[data-intro=boot]').click();
  await expect(page.locator('.subtitle')).toHaveText('我该怎么称呼你呀？');
  await input.fill('叫我小雨');
  await input.press('Enter');
  await expect(guide).toHaveAttribute('data-step','chat-settings');
  await page.locator('[data-intro=chat-settings]').click();
  await page.locator('[data-intro=tab-data]').click();
  await expect(guide).toHaveAttribute('data-step','name-pin');
  const notes=async()=>JSON.parse((await meeting.call('/api/memories')).body);
  const [first]=await notes();
  expect(first.content).toContain('小雨');
  expect((await meeting.call('/api/memories/'+first.id, 'DELETE')).status).toBe(204);
  await expect(guide).toHaveAttribute('data-step','settings-back');
  await expect(guide).toContainText('称呼没保留下来');
  await page.locator('[data-intro=settings-back]').click();
  await expect(guide).toHaveAttribute('data-step','name-input');
  await expect(guide).toContainText('再告诉');
  await expect(guide).toHaveAttribute('data-ready','true');
  await input.fill('叫我小星');
  const accepted=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/chat');
  await input.press('Enter');
  expect((await accepted).status()).toBe(200);
  await expect(guide).toHaveAttribute('data-step','chat-settings');
  const fresh=await notes();
  expect(fresh).toMatchObject([{content:expect.stringContaining('小星'),pinned:false}]);
  expect(fresh[0].id).not.toBe(first.id);
});

test('the guide keeps Reload operable while the name cannot be read', async ({page}) => {
  await setup(page);
  await page.locator('[data-intro=boot]').click();
  await expect(page.locator('.subtitle')).toHaveText('我该怎么称呼你呀？');
  await page.locator('.input-row input').fill('叫我小星');
  await page.locator('.input-row input').press('Enter');
  const guide=page.locator('.intro-guide');
  await expect(guide).toHaveAttribute('data-step','chat-settings');
  let offline = true;
  await page.route('**/api/memories', route=>offline
    ? route.fulfill({status:503,json:{detail:'unavailable'}}) : route.fallback());
  await page.locator('[data-intro=chat-settings]').click();
  await page.locator('[data-intro=tab-data]').click();
  await expect(guide).toHaveAttribute('data-step','name-reload');
  await expect(guide).toContainText('重新加载');
  const retry=page.locator('[data-intro=name-reload]');
  await retry.click();
  offline=false;
  await expect(guide).toHaveAttribute('data-step','name-pin');
  await page.locator('[data-intro=name-pin]').click();
  await expect(guide.getByRole('button',{name:'继续',exact:true})).toBeEnabled();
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
 // Only the actual provider may take longer than the normal UI budget.
 const providerStep=async(path:'/api/intro/verify'|'/api/chat',trigger:()=>Promise<void>)=>{
  const [response]=await Promise.all([
   page.waitForResponse(r=>new URL(r.url()).pathname===path && r.request().method()==='POST',{timeout:90_000}),
   trigger(),
  ]);
  expect(response.ok()).toBe(true);
 };
 await meeting.attach(page,{real:true,intro:true});await openTitle(page);
 await expect(page.locator('.intro-guide')).toHaveAttribute('data-step','settings');
 await page.locator('[data-intro=settings]').click();await page.locator('.intro-guide button').click();
 const model=await openIntroModel(page);
 await providerStep('/api/intro/verify',()=>model.locator('.probe-btn').click());
 await expect(page.locator('.intro-guide')).toHaveAttribute('data-step','tts');
 await page.locator('.intro-guide').getByRole('button',{name:'暂时跳过'}).click();
 await expect(page.locator('.intro-guide')).toHaveAttribute('data-step','settings-back');
 await page.locator('[data-intro=settings-back]').click();
 await providerStep('/api/intro/verify',()=>page.locator('[data-intro=boot]').click());
 await expect(page.locator('.subtitle')).toHaveText('我该怎么称呼你呀？');
 const field=page.locator('.input-row input');
 await field.fill('先聊聊天吧，我还没想好昵称。');
 await providerStep('/api/chat',()=>field.press('Enter'));
 await expect.poll(async()=>JSON.parse((await meeting.call('/api/onboarding')).body).stage).toBe('clarifying');
 await expect(field).toBeEnabled();
 await field.fill('叫我小星就好。');
 await providerStep('/api/chat',()=>field.press('Enter'));
 await expect(page.locator('.intro-guide[data-step=chat-settings]')).toHaveAttribute('data-ready','true');
 await page.locator('[data-intro=chat-settings]').click();
 await page.locator('[data-intro=tab-data]').click();await page.locator('[data-intro=name-pin]').click();
 await page.locator('.intro-guide').getByRole('button',{name:'继续',exact:true}).click();await page.locator('[data-intro=settings-back]').click();
 await page.locator('.intro-guide').getByRole('button',{name:'好的'}).click();await expect.poll(async()=>JSON.parse((await meeting.call('/api/intro')).body).phase).toBe('completed');
 expect(JSON.stringify(JSON.parse((await meeting.call('/api/memories')).body))).toContain('小星');
});
