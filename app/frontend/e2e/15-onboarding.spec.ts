import { test, expect, type Page } from './fixtures';
import {waitForChatReady} from './helpers';

async function launch(page: Page) {
  await page.goto('/');
  await expect(page.locator('.title-screen')).toBeVisible({ timeout: 30_000 });
  await page.locator('.title-menu .menu-item').first().click();
  await expect(page.locator('.chat-page')).toBeVisible();
}

import { IsolatedMeeting } from './helpers/meeting';

let meeting: IsolatedMeeting;
test.beforeEach(() => { meeting = new IsolatedMeeting(); });
test.afterEach(async ({page}) => { await meeting.close(page); });

test('first launch speaks first, remembers the name, and does not repeat after reload or meeting again', async ({page}) => {
  await meeting.attach(page);
  await launch(page);
  await expect(page).toHaveURL(/#\/chat$/);
  await expect(page.locator('.subtitle')).toHaveText('我该怎么称呼你呀？');
  let live = JSON.parse((await meeting.call('/api/checkpoints/live')).body);
  expect(live.messages.map((m: {role:string}) => m.role)).toEqual(['assistant', 'assistant']);
  await waitForChatReady(page);
  await page.locator('.input-row input').fill('叫我小星');
  await page.locator('.input-row input').press('Enter');
  await expect(page.locator('.subtitle')).toHaveText('你现在想聊什么？');
  expect(JSON.parse((await meeting.call('/api/onboarding')).body).stage).toBe('completed');
  const memories = JSON.parse((await meeting.call('/api/memories')).body);
  expect(JSON.stringify(memories)).toContain('小星');
  expect(await page.evaluate(()=>sessionStorage.getItem('momo.meeting-owner.v1'))).not.toBeNull();
  await page.reload();
  await expect(page.locator('.subtitle')).toHaveText('你现在想聊什么？');
  expect(await page.evaluate(()=>sessionStorage.getItem('momo.meeting-owner.v1'))).not.toBeNull();
  live = JSON.parse((await meeting.call('/api/checkpoints/live')).body);
  expect(live.messages.filter((m: {text:string}) => m.text.includes('我叫 momo'))).toHaveLength(1);
  const legacyReset = await meeting.call('/api/checkpoints/live/new', 'POST');
  expect(legacyReset.status).toBe(410);
  await page.goto('/');
  await expect(page).not.toHaveURL(/#\/chat$/);
  await page.getByRole('button',{name:'启动',exact:true}).click();
  await expect(page.locator('.subtitle')).toHaveText('你现在想聊什么？');
});

test('refusal ends the first meeting without inventing a memory', async ({page}) => {
  await meeting.attach(page);
  await launch(page);
  await expect(page.locator('.subtitle')).toHaveText('我该怎么称呼你呀？');
  await waitForChatReady(page);
  await page.locator('.input-row input').fill('暂时不想说，聊聊游戏吧');
  await page.locator('.input-row input').press('Enter');
  await expect(page.locator('.subtitle')).toHaveText('没关系，我们先聊聊吧。');
  expect(JSON.parse((await meeting.call('/api/onboarding')).body).stage).toBe('skipped');
  expect(JSON.parse((await meeting.call('/api/memories')).body)).toEqual([]);
});

test('refresh resumes the current question and model failure can be retried', async ({page}) => {
  await meeting.attach(page);
  await launch(page);
  await expect(page.locator('.subtitle')).toHaveText('我该怎么称呼你呀？');
  await page.reload();
  await expect(page.locator('.subtitle')).toHaveText('我该怎么称呼你呀？');
  await waitForChatReady(page);
  await page.locator('.input-row input').fill('模拟失败');
  await page.locator('.input-row input').press('Enter');
  await expect(page.locator('.chat-error')).toBeVisible();
  expect(JSON.parse((await meeting.call('/api/onboarding')).body).stage).toBe('asking');
  const live = JSON.parse((await meeting.call('/api/checkpoints/live')).body);
  expect(live.messages.some((m:{text:string}) => m.text === '模拟失败')).toBe(false);
  await waitForChatReady(page);
  await page.locator('.input-row input').fill('叫我小星');
  await page.locator('.input-row input').press('Enter');
  await expect(page.locator('.subtitle')).toHaveText('你现在想聊什么？');
});

test('unconfigured player sees a small connection gate and can continue', async ({page},info) => {
  await meeting.attach(page, {configured: false});
  await launch(page);
  const dialog = page.getByRole('dialog', {name:'与 momo 见面'});
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('link', {name:'DeepSeek 开放平台'})).not.toBeVisible();
  await expect(dialog.getByText('兼容 OpenAI API', {exact: false})).not.toBeVisible();
  await expect(dialog.locator('label[for="first-meeting-key"]')).toHaveText('API 密钥');
  await dialog.getByRole('button', {name:'关于模型连接', exact: true}).click();
  await expect(dialog).toContainText('兼容 OpenAI API');
  await expect(dialog.getByRole('link', {name:'DeepSeek 开放平台'})).toHaveAttribute('href', 'https://platform.deepseek.com/');
  await dialog.getByRole('link', {name:'DeepSeek 开放平台'}).press('Escape');
  await expect(dialog.getByRole('button', {name:'关于模型连接', exact: true})).toBeFocused();
  await expect(dialog.getByRole('link', {name:'DeepSeek 开放平台'})).toBeHidden();
  await dialog.locator('label[for="first-meeting-key"]').locator('..').locator('.hint').hover();
  await expect(page.getByRole('tooltip')).toContainText('可留空');
  await page.mouse.move(0, 0);
  await page.screenshot({path:info.outputPath('connect.png')});
  await dialog.getByRole('textbox', {name:'模型 API 地址', exact:true}).fill('https://preview.test');
  await dialog.getByRole('textbox', {name:'模型名称', exact:true}).fill('test-model');
  // A slow connection leaves time to reopen help. Once the form is gone,
  // it must not intercept Escape intended for the rest of the app.
  let release!: () => void;
  const pending = new Promise<void>(resolve => {release = resolve;});
  await page.route('**/api/probe/llm', async route => {
    await pending;
    await route.fallback();
  });
  try {
    const checking = page.waitForRequest('**/api/probe/llm');
    await dialog.getByRole('button', {name:'连接', exact:true}).click();
    await checking;
    await dialog.getByRole('button', {name:'关于模型连接', exact:true}).click();
    await expect(dialog.getByRole('link')).toBeVisible();
  } finally {release();}
  await expect(dialog).not.toBeVisible();
  await expect(page.locator('.subtitle')).toHaveText('我该怎么称呼你呀？');
  expect(await page.evaluate(() => document.dispatchEvent(new KeyboardEvent('keydown', {
    key:'Escape', cancelable:true, bubbles:true,
  })))).toBe(true);
});

test('a rejected model leaves setup and its draft intact without saving or starting the meeting', async ({page}) => {
  await meeting.attach(page, {configured: false});
  await page.route('**/api/probe/llm', route => route.fulfill({json: {ok: false, detail: 'HTTP 400'}}));
  await launch(page);
  const dialog = page.getByRole('dialog', {name:'与 momo 见面'});
  await dialog.getByRole('textbox', {name:'模型 API 地址', exact:true}).fill('https://preview.test');
  await dialog.getByRole('textbox', {name:'模型名称', exact:true}).fill('Deepseek-chat');
  await dialog.getByRole('button', {name:'连接', exact:true}).click();
  await expect(dialog.getByRole('alert')).toContainText('HTTP 400');
  await expect(dialog.getByRole('alert')).toContainText('大小写');
  await expect(dialog.locator('#first-meeting-model')).toHaveValue('Deepseek-chat');
  expect(JSON.parse((await meeting.call('/api/onboarding')).body).configured).toBe(false);
  expect(JSON.parse((await meeting.call('/api/checkpoints/live')).body).messages).toHaveLength(0);
  await page.route('**/api/probe/llm', route => route.fulfill({json: {ok: true, detail: '1ms'}}));
  await dialog.locator('#first-meeting-model').fill('deepseek-chat');
  await dialog.getByRole('button', {name:'连接', exact:true}).click();
  await expect(dialog).not.toBeVisible();
  await expect(page.locator('.subtitle')).toHaveText('我该怎么称呼你呀？');
});

test('leaving setup during health checking cannot save an obsolete draft', async ({page}) => {
  await meeting.attach(page, {configured:false});
  let release!:()=>void;
  const held = new Promise<void>(resolve=>{release=resolve;});
  await page.route('**/api/probe/llm', async route => {
    await held;
    await route.fulfill({json:{ok:true,detail:'1ms'}}).catch(()=>{});
  });
  await launch(page);
  await page.locator('#first-meeting-url').fill('https://preview.test');
  await page.locator('#first-meeting-model').fill('obsolete-model');
  const checking=page.waitForRequest('**/api/probe/llm');
  await page.getByRole('button',{name:'连接', exact:true}).click();
  await checking;
  await page.evaluate(()=>{location.hash='/title';});
  // Complete the old request before the outgoing page has unmounted.
  release();
  await expect(page.locator('.title-screen')).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('.first-meeting-setup')).toHaveCount(0);
  expect(JSON.parse((await meeting.call('/api/onboarding')).body).configured).toBe(false);
  expect(JSON.parse((await meeting.call('/api/checkpoints/live')).body).messages).toHaveLength(0);
});

test('existing player is not redirected into a first meeting', async ({page}) => {
  await meeting.attach(page, {legacy:true});
  await page.goto('/');
  await expect(page).not.toHaveURL(/#\/chat$/);
  expect(JSON.parse((await meeting.call('/api/onboarding')).body).stage).toBe('legacy');
});

for (const [lang, question, message, name, note] of [
  ['zh', '我该怎么称呼你呀？', '你好 momo，叫我小星就好。', '小星', '第一次见面，你让我叫你「小星」。'],
  ['en', 'What should I call you?', 'You can call me Rain.', 'Rain', 'When we met, you asked me to call you Rain.'],
  ['ja', 'なんて呼んだらいい？', 'ユウって呼んでね。', 'ユウ', '初めて会った日、「ユウ」って呼ぶことにした。'],
] as const) {
  test(`real LLM first meeting forms a real editable memory in ${lang}`, async ({page}, info) => {
    test.skip(process.env.MOMO_REAL_ONBOARDING_E2E !== '1', 'opt-in real provider');
    test.setTimeout(120_000);
    await meeting.attach(page, {real:true, lang});
    await launch(page);
    await expect(page.locator('.subtitle')).toHaveText(question);
    await waitForChatReady(page);
    const field = page.locator('.input-row input');
    await field.fill(message);
    const response = page.waitForResponse(r => new URL(r.url()).pathname === '/api/chat');
    await field.press('Enter');
    const body = await (await response).text();
    expect(body).not.toContain('"t": "error"');
    await expect.poll(async () => JSON.parse((await meeting.call('/api/onboarding')).body).stage, {timeout:90_000}).toBe('completed');
    await expect(page.locator('.subtitle')).toContainText(name, {timeout:60_000});
    const send = {zh:'发送', en:'Send', ja:'送信'}[lang];
    await expect(page.getByRole('button', {name:send, exact:true})).toBeVisible({timeout:60_000});
    const memories = JSON.parse((await meeting.call('/api/memories')).body);
    expect(memories).toMatchObject([{content:note}]);
    const live = JSON.parse((await meeting.call('/api/checkpoints/live')).body);
    const greeting = live.messages.filter((m:{role:string}) => m.role === 'assistant')
      .slice(2).map((m:{text:string}) => m.text).join('');
    expect(greeting.split(name)).toHaveLength(2);
    expect(greeting).not.toMatch(/First meeting direction|<\|ACT|memory_add|设置|settings|設定/i);
    await page.screenshot({path:info.outputPath('first-meeting-' + lang + '.png')});
  });
}


test('typing before the model loads resolves the name without a late scripted intro', async ({page}) => {
  await meeting.attach(page);
  let releaseModel!:()=>void;
  const modelGate=new Promise<void>(resolve=>{releaseModel=resolve;});
  let requested=false;
  await page.route('**/portraits/k1/listen.webp', async route => {
    requested=true;
    await modelGate;await route.continue();
  });
  await launch(page);
  await waitForChatReady(page);
  await page.locator('.input-row input').fill('叫我小星');
  await page.locator('.input-row input').press('Enter');
  expect(requested).toBe(true);
  releaseModel();
  await expect(page.locator('.subtitle')).toHaveText('你现在想聊什么？');
  const live = JSON.parse((await meeting.call('/api/checkpoints/live')).body);
  expect(live.messages.some((m:{text:string}) => m.text.includes('我叫 momo'))).toBe(false);
  expect(JSON.parse((await meeting.call('/api/onboarding')).body).stage).toBe('completed');
});

test('blocked autoplay falls back to subtitles and finishes the opening', async ({page}) => {
  await page.addInitScript(() => {
    const NativeContext = window.AudioContext;
    window.AudioContext = class extends NativeContext {
      constructor(options?: AudioContextOptions) {
        super(options);
        Object.defineProperty(this, 'state', {get: () => 'suspended'});
      }
      override resume() { return new Promise<void>(() => {}); }
    };
  });
  await meeting.attach(page, {tts:true});
  await page.route('**/api/tts/speech', route => route.fulfill({status:200, headers:{'x-sample-rate':'24000'}, contentType:'application/octet-stream', body:Buffer.alloc(4800, 20)}));
  await launch(page);
  await expect(page.locator('.subtitle')).toHaveText('我该怎么称呼你呀？');
  await expect(page.getByRole('button', {name:'终止', exact:true})).not.toBeVisible();
  expect(JSON.parse((await meeting.call('/api/onboarding')).body).stage).toBe('asking');
});


test('brand-new installation can save its very first model configuration', async ({page}) => {
  await meeting.attach(page, {pristine:true});
  await launch(page);
  const dialog = page.getByRole('dialog', {name:'与 momo 见面'});
  await expect(dialog).toBeVisible();
  await dialog.getByRole('textbox', {name:'模型 API 地址', exact:true}).fill('https://preview.test');
  await dialog.getByRole('textbox', {name:'模型名称', exact:true}).fill('test-model');
  await dialog.getByRole('button', {name:'连接', exact:true}).click();
  await expect(dialog).not.toBeVisible();
  await expect(page.locator('.subtitle')).toHaveText('我该怎么称呼你呀？');
});

test('refresh continues an opening from its acknowledged prefix without repeating or losing words',async({page})=>{
  await meeting.attach(page);
  const state=JSON.parse((await meeting.call('/api/state')).body);
  state.settings.general.textSpeed=0;
  await meeting.call('/api/state','PUT',state);
  let openings=0;
  page.on('request',request=>{if(new URL(request.url()).pathname==='/api/onboarding/opening')openings++;});
  await launch(page);
  await expect.poll(async()=>JSON.parse((await meeting.call('/api/life/live')).body).messages.map((message:{text:string})=>message.text).join('').length).toBeGreaterThan(0);
  await page.evaluate(()=>{
    Object.defineProperty(document,'visibilityState',{configurable:true,get:()=> 'hidden'});
    document.dispatchEvent(new Event('visibilitychange'));
  });
  const partial=JSON.parse((await meeting.call('/api/life/live')).body).messages.map((message:{text:string})=>message.text).join('');
  expect(partial.length).toBeLessThan('啊，你来了。……我叫 momo。我该怎么称呼你呀？'.length);
  await page.reload();
  await expect(page.locator('.subtitle')).toHaveText('我该怎么称呼你呀？',{timeout:20000});
  await expect.poll(async()=>JSON.parse((await meeting.call('/api/life/live')).body).messages.map((message:{text:string})=>message.text).join('')).toBe('啊，你来了。……我叫 momo。我该怎么称呼你呀？');
  expect(openings).toBe(2);
  await page.reload();
  await expect(page.locator('.subtitle')).toHaveText('我该怎么称呼你呀？',{timeout:20000});
  await page.waitForTimeout(300);
  expect(openings).toBe(2);
});

test('a pending model reply does not block the meeting heartbeat', async ({page}) => {
  await meeting.attach(page, {waitForHeartbeat: true});
  await launch(page);
  await waitForChatReady(page);
  await expect(page.locator('.subtitle')).toHaveText('我该怎么称呼你呀？');
  await page.locator('.input-row input').fill('叫我小星');
  const sending = page.waitForRequest('**/api/chat');
  await page.locator('.input-row input').press('Enter');
  await sending;
  const owner = await page.evaluate(() => JSON.parse(sessionStorage.getItem('momo.meeting-owner.v1')!));
  const beat = await meeting.call('/api/meeting/heartbeat', 'POST', owner);
  expect(beat.status).toBe(200);
  expect(JSON.parse(beat.body).leaseId).toBe(owner.leaseId);
  await expect(page.locator('.subtitle')).toHaveText('你现在想聊什么？');
  await expect(page.locator('.meeting-gate')).toHaveCount(0);
});
