import {test,expect} from './fixtures';
import {bootChat} from './helpers';
import {mockEnabledMod,openModSettings} from './mod-fixtures';
import {phoneEvents} from './phoneEvents';

test('QQ drafts follow the active mobile turn without interrupting, opening the phone or reordering',async ({page,request})=>{
  const events=await phoneEvents(page,request);
  const submissions:string[]=[];
  let interrupts=0;
  let active=true;
  await page.route('**/api/meeting',async route=>{
    const response=await route.fetch();
    const original=await response.json();
    await route.fulfill({json:{...original,busy:active,
      activity:active?{runId:'remote',source:'qq',phase:'sending'}:null}});
  });
  await page.route('**/api/chat/interrupt',route=>{ interrupts++;return route.fulfill({status:204}); });
  await page.route('**/api/chat',route=>{
    submissions.push(route.request().postDataJSON().text);
    return route.fulfill({contentType:'text/event-stream',body:'data: {"t":"done"}\n\n'});
  });
  await bootChat(page);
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
