import {mockEnabledMod,openModSettings} from './mod-fixtures';
import {test,expect,type Page} from './fixtures';
const PNG='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==';
const state=(status='idle')=>({provider:'qq',status,running:false,connected:false,actualSelfId:null as string|null,attemptId:null as string|null,error:null as string|null,executorQuiescent:true,qr:null as null|{dataUrl:string;expiresAt:number}});
const connected=()=>({...state('connected'),running:true,connected:true,executorQuiescent:false,actualSelfId:'123456',attemptId:'authenticated'});
const pending=(id='attempt-1',expiresAt=Date.now()+60000)=>({...state('qr_pending'),running:true,executorQuiescent:false,attemptId:id,qr:{dataUrl:PNG,expiresAt}});
const openQQ=(page:Page)=>openModSettings(page,'QQ');
const messagingSwitch=(page:Page)=>page.locator('#social-panel-account [role=switch]');
const noExtraControls=async(page:Page)=>{
  const dialog=page.getByRole('dialog',{name:'QQ 账号设置'});
  await expect(dialog.getByRole('button',{name:/^(刷新二维码|重新扫码|取消登录|保存并启用 QQ 聊天|保存|取消|核对后恢复新消息|生成核验口令|检查核验结果)$/})).toHaveCount(0);
  await expect(messagingSwitch(page)).toHaveCount(0);
  await expect(dialog.getByLabel('我的 QQ 号',{exact:true})).toBeVisible();
};

test.beforeEach(async ({page}) => { await mockEnabledMod(page,'QQ'); });

test('closing and reopening preferences keeps old and new editor writes in one order',async({page,request})=>{
  const initial=(await (await request.get('/api/social/accounts')).json()).accounts[0];
  let account={...initial,enabled:false};const writes:Record<string,any>[]=[];let release:(()=>void)|undefined;
  await page.route(/\/api\/social\/accounts$/,route=>route.fulfill({json:{accounts:[account],providers:[]}}));
  await page.route(/\/api\/social\/accounts\/qq\/runtime$/,route=>route.fulfill({json:state()}));
  await page.route(/\/api\/social\/accounts\/qq$/,async route=>{
    const body=route.request().postDataJSON();writes.push(body);
    if(writes.length===1)await new Promise<void>(resolve=>{release=resolve;});
    account={...account,...body,permissions:{...account.permissions,...body.permissions},policyRevision:account.policyRevision+1};
    await route.fulfill({json:account});
  });
  let dialog=await openQQ(page);await dialog.getByRole('tab',{name:'权限',exact:true}).click();
  await dialog.getByRole('switch',{name:'处理好友申请',exact:true}).click();
  await expect.poll(()=>writes.length).toBe(1);
  await dialog.getByRole('button',{name:'返回',exact:true}).click();
  dialog=await openQQ(page);await dialog.getByRole('tab',{name:'权限',exact:true}).click();
  const friendRequests=dialog.getByRole('switch',{name:'处理好友申请',exact:true});
  await expect(friendRequests).toHaveAttribute('aria-checked','false');await friendRequests.click();await friendRequests.click();
  await page.waitForTimeout(600);
  expect(writes).toEqual([{permissions:{friendRequests:true}}]);
  release!();await expect.poll(()=>writes.length).toBe(2);
  await expect(dialog.locator('.social-save-state')).toContainText('已保存');
  expect(writes[1]).toEqual({permissions:{friendRequests:false}});
  expect(account.permissions.friendRequests).toBe(false);expect(account.enabled).toBe(false);
  await expect(friendRequests).toHaveAttribute('aria-checked','false');
});

test('a failed initial account read recovers automatically without a Retry action',async({page,request})=>{
  const initial=(await (await request.get('/api/social/accounts')).json()).accounts[0];
  let reads=0;
  await page.route(/\/api\/social\/accounts$/,async route=>{
    reads++;
    if(reads===1){await route.fulfill({status:503,json:{detail:'Synthetic temporary configuration outage'}});return;}
    await route.fulfill({json:{accounts:[initial],providers:[]}});
  });
  await page.route(/\/api\/social\/accounts\/qq\/runtime$/,route=>route.fulfill({json:state()}));
  const dialog=await openQQ(page);
  await expect(dialog.getByRole('button',{name:'登录 QQ',exact:true})).toBeEnabled({timeout:15000});
  expect(reads).toBeGreaterThanOrEqual(2);
  await expect(dialog.getByRole('button',{name:'重试',exact:true})).toHaveCount(0);
  await expect(messagingSwitch(page)).toHaveCount(0);
});

test('unknown native status offers no lifecycle action and cannot enable QQ',async({page})=>{
  let release:(()=>void)|undefined;
  await page.route(/\/api\/social\/accounts\/qq\/runtime$/,async route=>{
    await new Promise<void>(resolve=>{release=resolve;});await route.fulfill({json:state()});
  });
  const dialog=await openQQ(page);
  await expect(dialog.getByText('正在读取登录状态…',{exact:true})).toBeVisible();
  await expect(dialog.getByRole('button',{name:/^(登录 QQ|退出登录)$/})).toHaveCount(0);
  await expect(messagingSwitch(page)).toHaveCount(0);
  await expect.poll(()=>typeof release).toBe('function');release!();
  await expect(dialog.getByRole('button',{name:'登录 QQ',exact:true})).toBeEnabled();
});

test('A verified login needs only one user action with a cached session',async({page,request})=>{
  let runtime=state();const actions:string[]=[];let connects=0;
  await page.route(/\/api\/social\/accounts\/qq\/connect$/,route=>{connects++;return route.abort();});
  await page.route(/\/api\/social\/accounts\/qq\/runtime(?:\/[^/?]+)?$/,async route=>{
    if(route.request().method()==='POST'){actions.push(route.request().url().split('/').at(-1)!);expect(route.request().postDataJSON()).toEqual({});runtime=connected();}
    await route.fulfill({json:runtime});
  });
  const dialog=await openQQ(page);await noExtraControls(page);
  await expect(dialog.getByRole('button',{name:'退出登录',exact:true})).toHaveCount(0);
  await dialog.getByRole('button',{name:'登录 QQ',exact:true}).click();
  await expect(dialog.getByText('QQ 已登录',{exact:true})).toBeVisible();
  await expect(dialog.getByText('实际登录身份尚未核验',{exact:true})).toHaveCount(0);
  await expect(dialog.getByRole('button',{name:'退出登录',exact:true})).toBeEnabled();
  await expect(dialog.getByRole('button',{name:'登录 QQ',exact:true})).toHaveCount(0);
  await expect(dialog.locator('.qq-login img')).toHaveCount(0);
  expect(actions).toEqual(['begin']);expect(connects).toBe(0);
  expect((await (await request.get('/api/meeting')).json()).activation).toBe('dormant');
});

test('QR automatically updates through one shared observer; tabs and Close never cancel login',async({page,request},info)=>{
  let runtime=state();let reads=0;let inFlight=0;let maxInFlight=0;const actions:string[]=[];
  await page.route(/\/api\/social\/accounts\/qq\/runtime(?:\/[^/?]+)?$/,async route=>{
    if(route.request().method()==='POST'){actions.push(route.request().url().split('/').at(-1)!);runtime=pending();}
    else{reads++;inFlight++;maxInFlight=Math.max(maxInFlight,inFlight);await new Promise(resolve=>setTimeout(resolve,80));inFlight--;}
    await route.fulfill({json:runtime});
  });
  let dialog=await openQQ(page);await dialog.getByRole('button',{name:'登录 QQ',exact:true}).click();
  await expect(dialog.locator('.qq-login img')).toBeVisible();await noExtraControls(page);
  await expect(dialog.getByRole('button',{name:'正在登录…',exact:true})).toBeDisabled();
  await page.screenshot({path:info.outputPath('qq-login-qr.png')});
  runtime=pending('attempt-2',Date.now()+90000);
  await dialog.getByRole('tab',{name:'权限',exact:true}).click();
  const before=reads;await page.waitForTimeout(1500);expect(reads-before).toBeLessThanOrEqual(2);
  await dialog.getByRole('tab',{name:'账号',exact:true}).click();
  await expect(dialog.locator('.qq-login-expiry')).toContainText(/8\d 秒后过期/);
  await dialog.getByRole('button',{name:'返回',exact:true}).click();await expect(dialog).toHaveCount(0);
  dialog=await openQQ(page);await expect(dialog.locator('.qq-login img')).toBeVisible();
  expect(maxInFlight).toBe(1);expect(actions).toEqual(['begin']);
  expect((await (await request.get('/api/meeting')).json()).activation).toBe('dormant');
});

test('resource and identity errors remain safe and never offer Logout or enable QQ',async({page},info)=>{
  let runtime={...state('error'),error:'RESOURCE_UNAVAILABLE'};
  await page.route(/\/api\/social\/accounts\/qq\/runtime(?:\/[^/?]+)?$/,async route=>{
    if(route.request().method()==='POST'){runtime={...state('identity_mismatch'),error:'ACCOUNT_MISMATCH'};await route.fulfill({status:409,json:{detail:{code:'ACCOUNT_MISMATCH',message:'/private/session-token'}}});return;}
    await route.fulfill({json:runtime});
  });
  const dialog=await openQQ(page);await expect(dialog.getByRole('alert').filter({hasText:'QQ 组件尚未就绪'})).toBeVisible();
  await dialog.getByRole('button',{name:'登录 QQ',exact:true}).click();
  await expect(dialog.getByRole('alert').filter({hasText:'登录账号与已绑定账号不同'})).toBeVisible();
  await expect(dialog.getByRole('button',{name:'退出登录',exact:true})).toHaveCount(0);await expect(dialog).not.toContainText('/private/session-token');
  await expect(messagingSwitch(page)).toHaveCount(0);
  await page.screenshot({path:info.outputPath('qq-login-error.png')});
});

test('Logout immediately disables the plugin and clears login with one action, without a second confirmation',async({page,request},info)=>{
  const initial=(await (await request.get('/api/social/accounts')).json()).accounts[0];
  let account={...initial,enabled:true,expectedSelfId:'123456',actualSelfId:'123456',status:'connected'};let runtime=connected();
  const actions:string[]=[];let connects=0;let hold=false;let release:(()=>void)|undefined;
  await page.route(/\/api\/social\/accounts$/,async route=>{if(hold){hold=false;await new Promise<void>(resolve=>{release=resolve;});}await route.fulfill({json:{accounts:[account],providers:[]}});});
  await page.route(/\/api\/social\/accounts\/qq\/connect$/,route=>{connects++;return route.abort();});
  await page.route(/\/api\/social\/accounts\/qq\/runtime(?:\/[^/?]+)?$/,async route=>{
    if(route.request().method()==='POST'){actions.push(route.request().url().split('/').at(-1)!);account={...account,enabled:false,status:'disabled'};runtime=state() as ReturnType<typeof connected>;hold=true;}
    await route.fulfill({json:runtime});
  });
  const dialog=await openQQ(page);await expect(dialog.getByRole('button',{name:'退出登录',exact:true})).toBeEnabled();
  await dialog.getByRole('button',{name:'退出登录',exact:true}).click();
  await expect.poll(()=>typeof release).toBe('function');
  await expect(dialog.getByRole('button',{name:'登录 QQ',exact:true})).toBeDisabled();release!();
  await expect(dialog.getByRole('button',{name:'登录 QQ',exact:true})).toBeEnabled();
  await expect(dialog.getByRole('button',{name:'退出登录',exact:true})).toHaveCount(0);
  await expect(messagingSwitch(page)).toHaveCount(0);
  expect(actions).toEqual(['forget']);expect(connects).toBe(0);expect(account.permissions).toEqual(initial.permissions);await noExtraControls(page);
  await page.screenshot({path:info.outputPath('qq-logged-out.png')});
});

for(const disabled of [true,false])test(`failed Logout re-reads actual ${disabled?'OFF':'still ON'} state`,async({page,request})=>{
  const initial=(await (await request.get('/api/social/accounts')).json()).accounts[0];
  let account={...initial,enabled:true,expectedSelfId:'123456',actualSelfId:'123456',status:'connected'};
  await page.route(/\/api\/social\/accounts$/,route=>route.fulfill({json:{accounts:[account],providers:[]}}));
  await page.route(/\/api\/social\/accounts\/qq\/runtime(?:\/[^/?]+)?$/,async route=>{
    if(route.request().method()==='POST'){if(disabled)account={...account,enabled:false,status:'disabled'};await route.fulfill({status:409,json:{detail:{code:'FORGET_FAILED'}}});return;}
    await route.fulfill({json:connected()});
  });
  const dialog=await openQQ(page);await dialog.getByRole('button',{name:'退出登录',exact:true}).click();
  await expect(dialog.getByRole('alert').filter({hasText:'未能移除登录会话'})).toBeVisible();
  await dialog.getByLabel('我的 QQ 号',{exact:true}).fill('654321');
  const bind=dialog.getByRole('button',{name:'生成验证码',exact:true});
  if(disabled)await expect(bind).toBeDisabled();
  else await expect(bind).toBeEnabled();
});

test('permissions autosave only changed fields, serialize newer edits and never reactivate after Logout',async({page,request})=>{
  const initial=(await (await request.get('/api/social/accounts')).json()).accounts[0];
  let account={...initial,enabled:true,expectedSelfId:'123456',actualSelfId:'123456',status:'connected'};let runtime=connected();
  const writes:Record<string,any>[]=[];let release:(()=>void)|undefined;let first=true;let connects=0;
  await page.route(/\/api\/social\/accounts$/,route=>route.fulfill({json:{accounts:[account],providers:[]}}));
  await page.route(/\/api\/social\/accounts\/qq$/,async route=>{
    const body=route.request().postDataJSON();writes.push(body);expect(body).not.toHaveProperty('enabled');expect(body).not.toHaveProperty('expectedSelfId');
    if(first){first=false;await new Promise<void>(resolve=>{release=resolve;});}
    account={...account,...body,permissions:{...account.permissions,...body.permissions},policyRevision:account.policyRevision+1};await route.fulfill({json:account});
  });
  await page.route(/\/api\/social\/accounts\/qq\/connect$/,route=>{connects++;return route.abort();});
  await page.route(/\/api\/social\/accounts\/qq\/runtime(?:\/[^/?]+)?$/,async route=>{
    if(route.request().method()==='POST'){account={...account,enabled:false,status:'disabled'};runtime=state() as ReturnType<typeof connected>;}
    await route.fulfill({json:runtime});
  });
  const dialog=await openQQ(page);await dialog.getByRole('tab',{name:'权限',exact:true}).click();
  const friendRequests=dialog.getByRole('switch',{name:'处理好友申请',exact:true});await friendRequests.click();await expect.poll(()=>writes.length).toBe(1);
  await friendRequests.click();await dialog.getByRole('switch',{name:'群聊',exact:true}).click();
  await dialog.getByRole('tab',{name:'账号',exact:true}).click();await dialog.getByRole('button',{name:'退出登录',exact:true}).click();
  await expect(dialog.getByRole('button',{name:'登录 QQ',exact:true})).toBeEnabled();release!();
  await expect.poll(()=>writes.length).toBe(2);await expect(dialog.locator('.social-modal-footer')).toHaveCount(0);
  expect(writes).toEqual([{permissions:{friendRequests:true}},{permissions:{friendRequests:false,groups:true}}]);
  expect(account.enabled).toBe(false);expect(connects).toBe(0);await expect(messagingSwitch(page)).toHaveCount(0);
  await dialog.getByRole('tab',{name:'权限',exact:true}).click();await expect(dialog.locator('.social-save-state')).toContainText('已保存');await expect(friendRequests).toHaveAttribute('aria-checked','false');
  await expect(dialog.getByRole('switch',{name:'群聊',exact:true})).toHaveAttribute('aria-checked','true');
  await dialog.getByRole('button',{name:'返回',exact:true}).click();
});

test('a rejected preference save reads actual settings and rolls back only the failed edit',async({page,request})=>{
  const initial=(await (await request.get('/api/social/accounts')).json()).accounts[0];const account={...initial,enabled:false};let reads=0;
  await page.route(/\/api\/social\/accounts$/,route=>{reads++;return route.fulfill({json:{accounts:[account],providers:[]}});});
  await page.route(/\/api\/social\/accounts\/qq\/runtime$/,route=>route.fulfill({json:state()}));
  await page.route(/\/api\/social\/accounts\/qq$/,route=>route.fulfill({status:409,json:{detail:'denied'}}));
  const dialog=await openQQ(page);await dialog.getByRole('tab',{name:'权限',exact:true}).click();
  const before=reads;const friendRequests=dialog.getByRole('switch',{name:'处理好友申请',exact:true});await friendRequests.click();
  await expect(dialog.getByRole('alert')).toContainText('未能保存');await expect(friendRequests).toHaveAttribute('aria-checked','false');expect(reads).toBeGreaterThan(before);
  await expect(messagingSwitch(page)).toHaveCount(0);
});

test('identity and unresolved records are read-only with no manual owner or delivery recovery workflow',async({page,request})=>{
  const initial=(await (await request.get('/api/social/accounts')).json()).accounts[0];
  const account={...initial,enabled:true,ownerPeerId:'verified-owner',status:'quarantined'};const mutations:string[]=[];
  await page.route(/\/api\/social\/accounts$/,route=>route.fulfill({json:{accounts:[account],providers:[]}}));
  await page.route(/\/api\/social\/accounts\/qq\/runtime$/,route=>route.fulfill({json:connected()}));
  let reads=0;let delivered=false;
  await page.route(/\/api\/social\/accounts\/qq\/records$/,route=>{
    reads++;return route.fulfill({json:{records:[{commandId:'unknown-command',peerId:'peer',status:delivered?'completed':'unknown',executorQuiescent:true}]}});
  });
  await page.route(/\/api\/social\/accounts\/qq\/(reconcile|resume|owner-challenge)$/,route=>{if(route.request().method()==='GET')return route.fulfill({json:{ownerPeerId:account.ownerPeerId,challengeStatus:'idle',peerId:null,senderPeerId:null,expiresAt:null}});mutations.push(route.request().url());return route.abort();});
  const dialog=await openQQ(page);await expect(dialog.getByText('已核验玩家',{exact:true})).toBeVisible();await expect(dialog.locator('#qq-owner-number')).toHaveCount(0);await noExtraControls(page);
  await dialog.getByRole('tab',{name:'记录',exact:true}).click();await expect(dialog.getByText('unknown-command',{exact:true})).toBeVisible();
  await expect(dialog.getByText('结果未知',{exact:true})).toBeVisible();await expect(dialog.getByRole('button',{name:/标记|结束未知|重发/})).toHaveCount(0);expect(mutations).toEqual([]);
  await expect(dialog.getByRole('button',{name:'刷新',exact:true})).toHaveCount(0);
  const before=reads;delivered=true;
  await expect(dialog.getByText('操作完成',{exact:true})).toBeVisible({timeout:15000});
  expect(reads).toBeGreaterThan(before);expect(mutations).toEqual([]);
});

test('title settings display a live code, identify a sender mismatch, and complete a fresh verification',async({page,request})=>{
  const base=(await(await request.get('/api/social/accounts')).json()).accounts[0];
  let owner:string|null=null;
  let target:string|null=null;
  let state:'idle'|'waiting'|'sender_mismatch'='idle';
  let listening=false;
  const numbers:string[]=[];
  const expiry=Math.floor(Date.now()/1000)+300;
  await page.route(/\/api\/social\/accounts$/,route=>route.fulfill({json:{accounts:[{...base,enabled:true,expectedSelfId:'10001',ownerPeerId:owner}],providers:[]}}));
  await page.route(/\/api\/social\/accounts\/qq\/runtime$/,route=>route.fulfill({json:connected()}));
  await page.route(/\/api\/social\/accounts\/qq\/owner-challenge$/,route=>{
    if(route.request().method()==='POST'){
      if(!listening)return route.fulfill({status:409,json:{detail:{code:'QQ_LISTENER_UNAVAILABLE'}}});
      target=route.request().postDataJSON().peerId;
      numbers.push(target!);
      state='waiting';
      return route.fulfill({json:{challenge:'momo-link-fixture-'+numbers.length,expiresAt:expiry}});
    }
    return route.fulfill({json:{ownerPeerId:owner,challengeStatus:state,peerId:target,expiresAt:target?expiry:null,
      senderPeerId:state==='sender_mismatch'?'30003':null}});
  });
  const dialog=await openQQ(page);
  const input=dialog.getByLabel('我的 QQ 号',{exact:true});
  await input.fill('20002');
  const issue=dialog.getByRole('button',{name:'生成验证码',exact:true});
  await issue.click();
  await expect(dialog.getByText(/QQ 验证监听已断开/)).toBeVisible();
  await expect(dialog.locator('.qq-binding-code')).toHaveCount(0);
  listening=true;
  await issue.click();
  await expect(dialog.locator('.qq-binding-code code')).toHaveText('momo-link-fixture-1');
  state='sender_mismatch';
  await expect(dialog.getByText(/发送账号是 30003/)).toBeVisible();
  await expect(dialog.getByText(/已核验玩家/)).toHaveCount(0);
  await dialog.getByRole('button',{name:'用此号码重新验证'}).click();
  await expect(input).toHaveValue('30003');
  await expect(dialog.locator('.qq-binding-code code')).toHaveText('momo-link-fixture-2');
  expect(numbers).toEqual(['20002','30003']);
  owner=target;
  state='idle';
  target=null;
  await expect(dialog.getByText('已核验玩家',{exact:true})).toBeVisible();
  await expect(dialog.locator('#qq-owner-number')).toHaveCount(0);
  await dialog.getByRole('button',{name:'更换绑定'}).click();
  await expect(input).toHaveValue('');
  await dialog.getByRole('button',{name:'取消',exact:true}).click();
  await expect(dialog.getByText('已核验玩家',{exact:true})).toBeVisible();
  await expect(dialog.locator('.qq-binding-code')).toHaveCount(0);
  expect((await(await request.get('/api/meeting')).json()).activation).toBe('dormant');
});
