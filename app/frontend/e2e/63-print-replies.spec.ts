import {test, expect, type Page} from './fixtures';
import {bootChat, openTab, readState, waitForChatReady} from './helpers';
import {IsolatedMeeting} from './helpers/meeting';

const note = {id:'ferry', content:'约好星期六坐轮渡去看海。',createdAt:'2026-11-06T09:00:00Z',pinned:false};
async function showPaper(page: Page, state: Record<string, unknown>) {
  const settings = state.settings as Record<string,Record<string,unknown>>;
  Object.assign(settings.general, {lang:'zh',showStatus:true,phonePresentation:'closed',voiceInput:false,
    chatCloseUp:true, textSpeed:3, sentenceSpeed:60});
  Object.assign(settings.tts,{url:'',voice:''});
  await page.route('**/api/state', route=>route.fulfill({json:state}));
  await page.route('**/api/intro', route=>route.fulfill({json:{phase:'completed',languageConfirmed:true,configurationValid:true}}));
  await page.route('**/api/meeting**', route=>route.fulfill(route.request().url().endsWith('/leave')
    ? {status:204} : {json:{leaseId:'proof',epoch:1,expiresIn:3600,activation:'active',focus:false,phonePaused:false,busy:false,activity:null}}));
  await page.route('**/api/phone?**', route=>route.fulfill({json:{apps:[],accountKey:'',pending:0,conversations:[],messages:[],operations:[],hasMore:false,nextBefore:null,activity:null}}));
  await page.route('**/api/life/history**', route=>route.fulfill({json:{summary:'',messages:[],hasMore:false,nextBefore:null}}));
  await page.route('**/api/life/ack', route=>route.fulfill({json:{ok:true}}));
  await page.route('**/api/chat/interrupt', route=>route.fulfill({status:204}));
}

test('a bookmark appears only after saving and belongs to the same notebook entry',async({page,request},info)=>{
  await showPaper(page,await readState(request));
  await page.setViewportSize({width:1280,height:720});
  const record={...note};
  let held: (()=>void)|undefined, refuse=false;
  await page.route('**/api/memories',route=>route.fulfill({json:[record,{...note,id:'tea',content:'今天一起泡了茶。'}]}));
  await page.route('**/api/memories/ferry',async route=>{
    if (refuse) return route.fulfill({status:503,json:{detail:'unavailable'}});
    if(!record.pinned)await new Promise<void>(resolve=>{held=resolve;});
    record.pinned=route.request().postDataJSON().pinned;
    await route.fulfill({json:record});
  });
  await bootChat(page);
  const mark=page.locator('.nameplate-row .memory-bookmark');
  const dot=page.locator('.nameplate-row .dot');
  const resting=await dot.boundingBox();
  await expect(mark).toHaveCount(0);
  const checkNote=async (pinned:boolean) => {
    await page.locator('.phone-toggle').click();
    await page.locator('.phone-app[data-app=notebook]').click();
    const notes=page.locator('.phone-notes p');
    await expect(notes).toHaveCount(2);
    await expect(notes.filter({hasText:note.content})).toHaveAttribute('data-pinned',String(pinned));
    await expect(notes.filter({hasText:'泡了茶'})).toHaveAttribute('data-pinned','false');
    if (pinned) await page.screenshot({path:info.outputPath('pinned-on-phone.png')});
    await page.locator('.phone-home-bar').click();
    await page.locator('.phone-close').click();
  };
  const memory=async()=>{
    await page.locator('[data-intro=chat-settings]').click();
    await openTab(page,'数据');
    await page.locator('#config-data').getByRole('button',{name:'查看记忆',exact:true}).click();
  };
  const back=async()=>{
    await page.keyboard.press('Escape');
    await expect(page.locator('.mem-panel')).toHaveCount(0);
    await page.locator('[data-intro=settings-back]').click();
    await waitForChatReady(page);
  };
  const leaf=page.locator('.memory-leaf').filter({hasText:note.content});
  const pin=leaf.getByRole('button',{name:'置顶'});
  await memory();
  await pin.click();
  await expect.poll(()=>typeof held).toBe('function');
  await expect(leaf).toHaveAttribute('data-pinned','false');
  held!();
  await expect(leaf).toHaveAttribute('data-pinned','true');
  await expect(pin).toHaveAttribute('aria-pressed','true');
  await page.waitForTimeout(410);
  await page.screenshot({path:info.outputPath('pinned-in-settings.png')});
  await back();
  await expect(mark).toHaveAttribute('data-bookmark','saved');
  await expect(mark).toHaveAccessibleName('已置顶记忆');
  await expect(mark).toBeVisible();
  await expect(mark).toHaveText('');
  expect(await dot.boundingBox()).toEqual(resting);
  await page.waitForTimeout(580);
  await page.screenshot({path:info.outputPath('pinned-in-chat.png')});
  await checkNote(true);
  await expect(mark).toHaveCount(0);
  await memory();
  await pin.click();
  await expect(leaf).toHaveAttribute('data-pinned','false');
  refuse=true;
  await pin.click();
  await expect(page.locator('.mem-panel')).toContainText('无法更新记忆，请重试。');
  expect(record.pinned).toBe(false);
  await expect(page.locator('.memory-leaf[data-pinned=true]')).toHaveCount(0);
  await back();
  await expect(mark).toHaveCount(0);
  await checkNote(false);
});

test('a real Pi search finds a pin in the next meeting without reloading the notebook', async({page},info)=>{
  const meeting=new IsolatedMeeting();
  try {
    await page.emulateMedia({reducedMotion:'reduce'});
    await meeting.attach(page,{legacy:true,searchQuery:'轮渡'});
    await bootChat(page);
    await openTab(page,'数据');
    await page.locator('#config-data').getByRole('button',{name:'查看记忆',exact:true}).click();
    await page.getByRole('button',{name:'添加记忆',exact:true}).click();
    await page.locator('.add-field').fill(note.content);
    await page.locator('.mem-pinopt .mem-pinicon').click();
    await page.locator('.modal-foot').getByText('保存').click();
    await expect(page.locator('.memory-leaf[data-pinned=true]')).toContainText(note.content);
    await page.keyboard.press('Escape');
    await page.locator('[data-intro=settings-back]').click();
    await expect(page.getByRole('img',{name:'已置顶记忆'})).toBeVisible();
    await page.locator('[data-intro=chat-back]').click();
    await bootChat(page);
    await page.setViewportSize({width:640,height:360});
    await expect(page.locator('.memory-bookmark')).toHaveCount(0);
    let reads=0;
    page.on('request',r=>{if (new URL(r.url()).pathname==='/api/memories') reads++;});
    const input=page.locator('.input-row input');
    await input.fill('还记得坐轮渡吗？');
    const reply=page.waitForResponse('**/api/chat');
    await input.press('Enter');
    expect(await (await reply).text()).not.toContain(note.content);
    await expect(page.locator('.subtitle')).toHaveText('周六见。');
    const found=page.getByRole('img',{name:'检索到置顶记忆'});
    await expect(found).toBeVisible();
    await expect(found).toHaveCSS('animation-name','none');
    expect((await found.boundingBox())!.y).toBe((await page.locator('.dialog-box').boundingBox())!.y);
    await page.screenshot({path:info.outputPath('pinned-retrieval.png')});
    await expect(found).toHaveCount(0);
    expect(reads).toBe(0);
  } finally {
    await meeting.close(page);
  }
});

test('room letters change direction with the visible reply and stop on interruption',async({page,request},info)=>{
  await showPaper(page,await readState(request));
  await page.setViewportSize({width:1440,height:810});
  let release: (()=>void)|undefined;
  const text='要是你不介意，我们就坐最早的那班船。等一下，我还想带一样东西。'.repeat(3);
  await page.route('**/api/chat',async route=>{
    await new Promise<void>(resolve=>{release=resolve});
    const event={t:'sentence',no:0,text,cues:[{id:'letter',offset:0,expression:{name:'curious',intensity:1}}],at:'t',
      runId:'note-run',eventId:'note-event',userEventId:'note-user',seq:2,userSeq:1,generation:1};
    await route.fulfill({contentType:'text/event-stream',body:'data: '+JSON.stringify(event)+'\n\ndata: {"t":"done"}\n\n'});
  });
  await bootChat(page);
  const fold=page.locator('.post-fold'), status=page.locator('.reply-light');
  await expect(status).toHaveAttribute('data-beat','idle');
  await expect(fold).toHaveCSS('animation-name','none');
  await page.locator('.input-row input').fill('几点去坐轮渡？');
  await page.locator('.input-row input').press('Enter');
  await expect(status).toHaveAttribute('data-beat','thinking');
  await expect(fold).toHaveCSS('animation-name','outbound');
  await page.waitForTimeout(440);
  await page.screenshot({path:info.outputPath('outbound.png')});
  await expect.poll(()=>typeof release).toBe('function');
  release!();
  await expect(status).toHaveAttribute('data-beat','speaking');
  await expect(fold).toHaveCSS('animation-name','inbound');
  await page.waitForTimeout(490);
  await page.screenshot({path:info.outputPath('inbound.png')});
  await page.getByRole('button',{name:'打断',exact:true}).click();
  await expect(status).toHaveAttribute('data-beat','idle');
  await expect(fold).toHaveCSS('animation-name','none');
  await expect(page.locator('.room-post')).toHaveCSS('opacity','0');
  await page.emulateMedia({reducedMotion:'reduce'});
  await expect(page.locator('.room-air')).not.toBeVisible();
});
