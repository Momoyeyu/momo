import {test,expect} from './fixtures';
import {bootChat,readState,writeState,useStateRestore} from './helpers';
import {mockEnabledMod,openModSettings} from './mod-fixtures';
import {phoneEvents} from './phoneEvents';

test.afterEach(useStateRestore());

test('QQ drafts follow the active mobile turn without interrupting, opening the phone or reordering',async ({page,request})=>{
  const state=await readState(request);
  const {general}=state.settings as {general:Record<string,unknown>};
  Object.assign(general,{phonePresentation:'auto',showStatus:true});
  await writeState(request,state);
  const events=await phoneEvents(page,request);
  const submissions:string[]=[];
  let interrupts=0;
  let active=false;
  const signal=()=>active?{runId:'remote',source:'qq',phase:'sending',peerId:'20002'}:null;
  await page.route('**/api/phone?**',route=>route.fulfill({json:{
    ...events.version,
    apps:[{id:'momo-qq',provider:'qq',name:'QQ',enabled:true,pending:active?1:0}],
    accountKey:'qq-test',pending:active?1:0,conversations:[],messages:[],operations:[],
    hasMore:false,nextBefore:null,activity:signal(),
  }}));
  await page.route('**/api/meeting',async route=>{
    const response=await route.fetch();
    const original=await response.json();
    await route.fulfill({json:{...original,busy:active,
      activity:signal()}});
  });
  await page.route('**/api/chat/interrupt',route=>{ interrupts++;return route.fulfill({status:204}); });
  await page.route('**/api/chat',route=>{
    submissions.push(route.request().postDataJSON().text);
    return route.fulfill({contentType:'text/event-stream',body:'data: {"t":"done"}\n\n'});
  });
  await bootChat(page);
  await expect(page.locator('.phone-toggle')).toHaveAttribute('aria-expanded','false');
  active=true;
  await events.changed('activity');
  await expect(page.locator('.chat-phone-status')).toBeVisible();
  const input=page.locator('.input-row input');
  for (const text of ['first', 'second']) {
    await input.fill(text);
    await input.press('Enter');
    await expect(input).toHaveValue('');
  }
  await expect(page.locator('.chat-phone-status')).toBeVisible();
  await expect(page.locator('.phone-toggle')).toHaveAttribute('aria-expanded','false');
  expect(submissions).toEqual([]);
  active=false;
  await events.changed('activity');
  await expect.poll(()=>submissions).toEqual(['first','second']);
  expect(interrupts).toBe(0);
  await page.locator('.phone-toggle').click();
  await page.locator('.phone-app[data-app=clock]').click();
  await expect(page.locator('.phone-dial-trigger')).toBeVisible();
  active=true;
  await events.changed('activity');
  await expect(page.locator('.chat-phone-status')).toBeVisible();
  await expect(page.locator('.phone-dial-trigger')).toBeVisible();
  await expect(page.locator('.phone-toggle')).toHaveAttribute('aria-expanded','true');
});

test('owner editing shows the matching native name in place and ignores stale responses',async({page,request},info)=>{
  const initial=(await (await request.get('/api/social/accounts')).json()).accounts[0];
  const account={...initial,accountId:'qa',enabled:true,status:'connected',actualSelfId:'10001',
    expectedSelfId:'10001',selfNickname:'月桃',ownerPeerId:'20002',allowlistEnabled:false};
  await mockEnabledMod(page,'QQ');
  await page.route('**/api/social/accounts',route=>route.fulfill({json:{accounts:[account],providers:[]}}));
  await page.route('**/api/social/accounts/qq/runtime',route=>route.fulfill({json:{
    provider:'qq',status:'connected',running:true,connected:true,actualSelfId:'10001',
    attemptId:'fixture',error:null,executorQuiescent:false,qr:null,
  }}));
  const queries:string[]=[];
  let writes=0;
  await page.route('**/api/social/accounts/qq/owner',r=>{writes++;return r.abort();});
  await page.route('**/api/social/accounts/qq/names', async route=>{
    const peer=route.request().postDataJSON().peerIds[0];
    queries.push(peer);
    if(peer==='30003')await new Promise(r=>setTimeout(r,750));
    await route.fulfill({json:{selfId:'10001',conversations:peer==='20002'?[]:[
      {peerId:peer,nickname:'原名',remark:peer==='30003'?'旧结果':'小岚'},
    ]}}).catch(()=>{});
  });
  const dialog=await openModSettings(page,'QQ');
  const owner=dialog.locator('.qq-owner');
  await expect(owner.getByRole('button',{name:'编辑'})).toBeVisible();
  await expect(owner.getByRole('status')).toHaveText('未匹配到名称');
  const original=await owner.boundingBox();
  await owner.getByRole('button',{name:'编辑'}).click();
  const input=owner.locator('#qq-owner-number');
  await input.fill('30003');
  await expect.poll(()=>queries).toContain('30003');
  await input.fill('40004');
  await expect(owner.getByRole('status')).toHaveText('小岚');
  await page.waitForTimeout(400);
  await expect(owner.getByRole('status')).toHaveText('小岚');
  expect(await owner.boundingBox()).toEqual(original);
  await page.screenshot({path:info.outputPath('qq-owner-match.png')});
  await input.fill('10001');
  await expect(owner.getByRole('status')).toHaveCount(0);
  await expect(owner.getByRole('button',{name:'保存'})).toBeDisabled();
  expect(writes).toBe(0);
});

test('local QQ library uploads and removes a file without granting proactive contact',async({page,request},info)=>{
  const endpoint='/api/social/accounts/qq';
  const before=(await(await request.get('/api/social/accounts')).json()).accounts[0];
  expect(before.enabled).toBe(false);
  expect(before.ownerPeerId).toBeNull();
  const snapshot={expectedSelfId:before.expectedSelfId};
  let uploadedId:string|undefined;
  const items=async()=>(await (await request.get(endpoint+'/media')).json()).items;
  await mockEnabledMod(page,'QQ');
  try {
    expect((await request.put(endpoint,{data:{expectedSelfId:'10001'}})).ok()).toBe(true);
    expect(await items()).toHaveLength(0);
    const dialog=await openModSettings(page,'QQ');
    await dialog.getByRole('tab',{name:'权限',exact:true}).click();
    const more=dialog.getByRole('button',{name:'更多权限'});
    await expect(dialog.locator('.social-file-picker')).toHaveCount(0);
    await more.click();
    const library=dialog.getByRole('region',{name:'可发送的附件'});
    const upload=library.locator('input[type=file]');
    const formats=(await upload.getAttribute('accept'))?.split(',');
    expect(formats).toEqual(expect.arrayContaining(['.wav','.mp3','.ogg','.aac','.m4a','.flac','.mp4']));
    await expect(library.getByRole('button',{name:'添加附件'})).toBeEnabled();
    await upload.setInputFiles({name:'readme.txt',mimeType:'text/plain',buffer:Buffer.from('For this profile only.')});
    await expect(library.getByText('readme.txt')).toBeVisible();
    await expect.poll(async()=> (await items()).map((r:{name:string})=>r.name)).toEqual(['readme.txt']);
    uploadedId=(await items())[0].mediaId;
    await more.click();
    await more.click();
    await expect(library.getByText('readme.txt')).toBeVisible();
    await library.scrollIntoViewIfNeeded();
    await page.screenshot({path:info.outputPath('qq-uploaded.png')});
    await library.getByRole('button',{name:'移除附件 readme.txt'}).click();
    await expect.poll(items).toEqual([]);
    uploadedId=undefined;
    await expect(library.getByText('readme.txt')).toHaveCount(0);
    expect((await(await request.get('/api/social/accounts')).json()).accounts[0].permissions).toEqual(before.permissions);
  } finally {
    if(uploadedId)await request.delete(endpoint+'/media/'+uploadedId);
    expect((await request.put(endpoint,{data:snapshot})).ok()).toBe(true);
  }
});
