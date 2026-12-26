import { test, expect, type Page } from './fixtures';
import {IsolatedMeeting} from './helpers/meeting';
import {bootChat,waitForChatReady} from './helpers';

let meeting: IsolatedMeeting | undefined;
function call(path:string, method='GET', body?:unknown, real=false) {
  return meeting!.call(path, method, body, {real, legacy:true});
}
test.beforeEach(async ({page}) => {
  const real = test.info().title.startsWith('real model');
  test.skip(real && process.env.MOMO_REAL_LLM_E2E !== '1', 'Opt in: real provider');
  meeting = new IsolatedMeeting();
  await call('/api/state', 'GET', undefined, real);
  const state=JSON.parse((await call('/api/state')).body);
  if (!real) state.settings.llm={url:'https://api.deepseek.com',key:'test-only',model:'deepseek-chat',thinking:false};
  state.settings.general.voiceInput=false;
  // Mark the synthetic profile as established; opening must not hijack settings.
  await call('/api/state','PUT',state);
  await page.route('**/api/**',async route=>{
    const req=route.request();
    // The isolated browser instance owns the long-lived phone cursor stream.
    if(new URL(req.url()).pathname==='/api/phone/events')return route.continue();
    const result=await call(new URL(req.url()).pathname+new URL(req.url()).search,req.method(),req.postData()?req.postDataJSON():undefined);
    if(!page.isClosed())await route.fulfill({status:result.status,body:result.body,contentType:result.contentType,headers:result.headers});
  });
});
test.afterEach(async ({page})=>{
  const active = meeting;
  meeting = undefined;
  await active?.close(page);
});
async function models(page:Page){
  await page.goto('/#/settings');
  await page.getByRole('button',{name:'模型',exact:true}).click();
  return page.locator('#config-models');
}
test('the two model entries open details, thinking persists, four rows align, and unknown providers disable thinking',async({page}, info)=>{
  const pane=await models(page);
  await expect(pane.locator('button.config-model-row')).toHaveCount(2);
  await expect(pane).not.toContainText('Embedding');
  await pane.getByRole('button',{name:'配置模型'}).click();
  await expect(page.locator('[data-intro=llm] .opt-row')).toHaveCount(4);
  const thinking=page.getByRole('switch',{name:'思考模式',exact:true});
  await thinking.click();
  await expect(thinking).toHaveAttribute('aria-checked','true');
  await expect.poll(async()=>JSON.parse((await call('/api/state')).body).settings.llm.thinking).toBe(true);
  await page.reload();
  await page.getByRole('button',{name:'模型',exact:true}).click();
  await page.getByRole('button',{name:'配置模型'}).click();
  await expect(thinking).toHaveAttribute('aria-checked','true');
  const first=page.locator('[data-intro=llm]');
  await first.locator('.opt-row').first().locator('input').fill('https://other.example/v1');
  await expect(thinking).toBeDisabled();
  await expect(thinking).toHaveAttribute('aria-checked','false');
  await expect.poll(async()=>JSON.parse((await call('/api/state')).body).settings.llm.thinking).toBe(false);
  await page.screenshot({path:info.outputPath('settings-models.png')});
});
test('model details stay aligned and within a narrow stage in all interface languages',async({page})=>{
  await page.setViewportSize({width:800,height:450});
  await models(page);
  for(const [lang,label,thinking] of [['zh','模型','思考模式'],['en','Models','Thinking'],['ja','モデル','思考モード']]){
    const state=JSON.parse((await call('/api/state')).body);
    state.settings.general.lang=lang;
    await call('/api/state','PUT',state);
    await page.reload();
    await page.getByRole('button',{name:label,exact:true}).click();
    await page.locator('#config-models .config-model-row').filter({hasText:'LLM'}).click();
    const sw=page.getByRole('switch',{name:thinking,exact:true});
    await sw.scrollIntoViewIfNeeded();
    await expect(sw).toBeInViewport();
    const pane=page.locator('.config-modal');
    expect(await pane.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
    await expect(pane.locator('[data-intro=llm] .opt-row')).toHaveCount(4);
  }
});

test('missing recall resources explain the fallback without reintroducing configuration',async({page})=>{
  await page.route('**/api/resources/status',route=>route.fulfill({json:{asr:{ready:false},embedding:{state:'missing'},index:{state:'pending'}}}));
  await models(page);
  await expect(page.locator('.builtin-resource-notice')).toHaveText('语义搜索暂不可用，已改用文字匹配。');
  await expect(page.locator('#config-models button.config-model-row')).toHaveCount(2);
});

test('clicking the microphone twice during connection cancels pending activation',async({page})=>{
  const state=JSON.parse((await call('/api/state')).body);
  state.settings.general.voiceInput=true;
  await call('/api/state','PUT',state);
  await call('/api/onboarding','GET');
  // A completed synthetic conversation prevents the first-meeting overlay.
  await call('/api/onboarding/opening','POST');
  await page.route('**/api/onboarding',route=>route.fulfill({json:{stage:'completed',generation:0}}));
  await page.addInitScript(()=>{
    // Capture and the ASR handshake start together. Keep this test off the
    // hardware microphone, including a permission response after cancellation.
    let allow!: (stream:MediaStream)=>void;
    const permission = new Promise<MediaStream>(resolve=>{allow=resolve;});
    Object.defineProperty(navigator.mediaDevices,'getUserMedia',{value:()=>permission});
    const probe={released:0, grant:()=>{
      const stream = new AudioContext().createMediaStreamDestination().stream;
      const track=stream.getAudioTracks()[0];
      const stop=track.stop.bind(track);
      track.stop=()=>{probe.released++;stop();};
      allow(stream);
    }};
    Object.assign(window,{lateMic:probe});
    const Original=window.WebSocket;
    class PendingSocket {
      static OPEN=1;
      readyState=1; binaryType='';
      onmessage:((ev:{data:string})=>void)|null=null;
      onclose:((ev:{code:number})=>void)|null=null;
      constructor(url:string){
        if(!url.includes('/api/asr/stream'))return new Original(url) as unknown as PendingSocket;
        (window as unknown as {asrClosed:boolean}).asrClosed=false;
      }
      send(){}
      close(){this.readyState=3;(window as unknown as {asrClosed:boolean}).asrClosed=true;this.onclose?.({code:1000});}
    }
    window.WebSocket=PendingSocket as unknown as typeof WebSocket;
  });
  await bootChat(page);
  const mic=page.locator('.mic-btn');
  await expect(mic).toBeEnabled();
  await mic.click();
  await expect(mic).toHaveClass(/mic-on/);
  await mic.click();
  await expect(mic).not.toHaveClass(/mic-on/);
  await expect.poll(()=>page.evaluate(()=>(window as unknown as {asrClosed:boolean}).asrClosed)).toBe(true);
  await page.evaluate(()=>(window as unknown as {lateMic:{grant:()=>void}}).lateMic.grant());
  await expect.poll(()=>page.evaluate(()=>(window as unknown as {lateMic:{released:number}}).lateMic.released)).toBeGreaterThan(0);
  await expect(mic).not.toHaveClass(/mic-on/);
});

for (const thinking of [false, true]) {
  test(`real model browser reply remains pure dialogue with thinking ${thinking ? 'on' : 'off'}`, async ({page}) => {
    test.setTimeout(120_000);
    const state=JSON.parse((await call('/api/state')).body);
    state.settings.llm.thinking=thinking;
    state.settings.general.textSpeed=100;
    state.settings.general.sentenceSpeed=100;
    await call('/api/state','PUT',state);
    await page.route('**/api/onboarding',route=>route.fulfill({json:{stage:'completed',generation:0}}));
    await bootChat(page);
    const input=page.locator('.input-row input');
    await expect(input).toBeVisible();
    await waitForChatReady(page);
    await input.fill('momo，我回来啦！今天路过甜品店，特意给你带了一块草莓蛋糕。');
    await input.press('Enter');
    await expect.poll(async()=>{
      const live=JSON.parse((await call('/api/checkpoints/live')).body);
      return live.messages.filter((row:{role:string})=>row.role==='assistant').map((row:{text:string})=>row.text).join('');
    },{timeout:90_000}).toContain('蛋糕');
    await expect(page.locator('.chat-error')).toHaveCount(0);
    await expect(page.locator('.subtitle')).not.toContainText('<|ACT');
    await expect(page.locator('.subtitle')).not.toContainText('reasoning_content');
    const live=(await call('/api/checkpoints/live')).body;
    expect(live).not.toContain('reasoning_content');
    expect(live).not.toContain('<|ACT');
    await page.goto('/#/backlog');
    await expect(page.locator('.bl-item.assistant').first()).toBeVisible();
    await expect(page.locator('.backlog-list')).not.toContainText('reasoning_content');
  });
}
