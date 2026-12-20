import {mockEnabledMod,openModSettings} from './mod-fixtures';
import {test,expect,type Page} from './fixtures';
// Encodes the inert text “momo-ui-test” for realistic QR sizing and contrast.
const PNG='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAB0AAAAdCAAAAABz+DjTAAAAhElEQVR42r2SSxbAIAgDc/9L048kRqHdtSy0COkLo4i3wLdVjDh3z1TNxrtD2Vx4fkmY7dVQD3ptW80VOvcqPVO5eLYBgTqv5O7atDQ9iGDVAvrr2FxLG2mNTG0YMZwfsVkUT/R3ZA7KHTmZynkeRK0mip2VYNB78zYINRaSG+Pf3vNjHMMWZLiC/aFnAAAAAElFTkSuQmCC';
const state=(status='idle')=>({provider:'qq',status,running:false,connected:false,actualSelfId:null as string|null,attemptId:null as string|null,error:null as string|null,executorQuiescent:true,qr:null as null|{dataUrl:string;expiresAt:number}});
const connected=()=>({...state('connected'),running:true,connected:true,executorQuiescent:false,actualSelfId:'123456',attemptId:'authenticated'});
const pending=(id='attempt-1',expiresAt=Date.now()+60000)=>({...state('qr_pending'),running:true,executorQuiescent:false,attemptId:id,qr:{dataUrl:PNG,expiresAt}});
const openQQ=(page:Page)=>openModSettings(page,'QQ');
const messagingSwitch=(page:Page)=>page.locator('#social-panel-account [role=switch]');
const noExtraControls=async(page:Page)=>{
  const dialog=page.getByRole('dialog',{name:'QQ 账号设置'});
  await expect(dialog.getByRole('button',{name:/^(刷新二维码|重新扫码|取消登录|保存并启用 QQ 聊天|取消|核对后恢复新消息|生成核验口令|检查核验结果)$/})).toHaveCount(0);
  await expect(messagingSwitch(page)).toHaveCount(0);
  await expect(dialog.getByText('我的 QQ 号',{exact:true})).toBeVisible();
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
  await dialog.getByRole('button',{name:'更多权限'}).click();
  await dialog.getByRole('switch',{name:'处理好友申请',exact:true}).click();
  await expect.poll(()=>writes.length).toBe(1);
  await dialog.getByRole('button',{name:'返回',exact:true}).click();
  dialog=await openQQ(page);await dialog.getByRole('tab',{name:'权限',exact:true}).click();
  await dialog.getByRole('button',{name:'更多权限'}).click();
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

test('unknown native status keeps the login action disabled and cannot enable QQ',async({page})=>{
  let release:(()=>void)|undefined;
  await page.route(/\/api\/social\/accounts\/qq\/runtime$/,async route=>{
    await new Promise<void>(resolve=>{release=resolve;});await route.fulfill({json:state()});
  });
  const dialog=await openQQ(page);
  await expect(dialog.getByText('正在读取登录状态…',{exact:true})).toBeVisible();
  await expect(dialog.getByRole('button',{name:'登录 QQ',exact:true})).toBeDisabled();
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
  await expect(dialog.getByRole('img',{name:'用手机 QQ 扫描此二维码登录 momo 的账号',exact:true})).toHaveCount(0);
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
  await expect(dialog.getByRole('img',{name:'用手机 QQ 扫描此二维码登录 momo 的账号',exact:true})).toBeVisible();await noExtraControls(page);
  await expect(dialog.getByRole('button',{name:'正在登录…',exact:true})).toBeDisabled();
  const qr=dialog.getByRole('img',{name:'用手机 QQ 扫描此二维码登录 momo 的账号',exact:true});
  const viewport=page.viewportSize()!;
  for(const width of [1280,960]){
    await page.setViewportSize({width,height:width*9/16});
    await expect(qr).toBeInViewport({ratio:1});
    await page.screenshot({path:info.outputPath(`qq-login-qr-${width}.png`)});
  }
  await page.setViewportSize(viewport);
  runtime=pending('attempt-2',Date.now()+90000);
  await dialog.getByRole('tab',{name:'权限',exact:true}).click();
  const before=reads;await page.waitForTimeout(1500);expect(reads-before).toBeLessThanOrEqual(2);
  await dialog.getByRole('tab',{name:'账号',exact:true}).click();
  await expect(dialog.locator('.qq-login-expiry')).toContainText(/8\d 秒后过期/);
  await dialog.getByRole('button',{name:'返回',exact:true}).click();await expect(dialog).toHaveCount(0);
  dialog=await openQQ(page);await expect(dialog.getByRole('img',{name:'用手机 QQ 扫描此二维码登录 momo 的账号',exact:true})).toBeVisible();
  expect(maxInFlight).toBe(1);expect(actions).toEqual(['begin']);
  expect((await (await request.get('/api/meeting')).json()).activation).toBe('dormant');
});

for(const width of [1280,960]) test(`login changes in place through the entire QR lifecycle at ${width}px`,async({page},info)=>{
  await page.setViewportSize({width,height:width*9/16});
  let runtime=state();
  const actions:string[]=[];
  await page.route(/\/api\/social\/accounts\/qq\/runtime(?:\/[^/?]+)?$/,async route=>{
    if(route.request().method()==='POST'){
      actions.push(route.request().url().split('/').at(-1)!);
      runtime={...state('preparing'),running:true,executorQuiescent:false,attemptId:'test-login'};
    }
    await route.fulfill({json:runtime});
  });
  const dialog=await openQQ(page);
  const submit=dialog.getByRole('button',{name:'登录 QQ',exact:true});
  const scan=dialog.getByRole('img',{name:'用手机 QQ 扫描此二维码登录 momo 的账号',exact:true});
  const frame=['.qq-settings','.social-modal-heading','.social-tabs'];
  const account=[...frame,'.qq-login-visual','.qq-login-content .config-action','.qq-owner'];
  const boxes=async(selectors:string[])=>Promise.all(selectors.map(selector=>page.locator(selector).boundingBox()));
  await expect(submit).toBeEnabled();
  const initial=await boxes(account);
  expect(initial.every(Boolean)).toBe(true);
  await expect(dialog.locator('.qq-owner')).toBeInViewport({ratio:1});
  await page.screenshot({path:info.outputPath('idle.png')});

  await submit.click();
  await expect(dialog.getByText('正在准备 QQ 登录…',{exact:true})).toBeVisible();
  expect(await boxes(account)).toEqual(initial);
  runtime=pending();
  await expect(scan).toBeVisible();
  expect(await boxes(account)).toEqual(initial);
  await page.screenshot({path:info.outputPath('scan.png')});

  runtime={...pending(),status:'awaiting_confirmation'};
  await expect(dialog.getByText('已扫码，请在手机上确认登录。',{exact:true})).toBeVisible();
  expect(await boxes(account)).toEqual(initial);
  runtime=pending('test-expired',Date.now()-100);
  await expect(dialog.getByText('二维码已过期。',{exact:true})).toBeVisible();
  await expect(scan).toHaveCount(0);
  expect(await boxes(account)).toEqual(initial);
  runtime={...state('error'),error:'RUNTIME_FAILED'};
  await expect(dialog.getByRole('alert').filter({hasText:'QQ 暂时无法连接'})).toBeVisible();
  expect(await boxes(account)).toEqual(initial);
  runtime=connected();
  await expect(dialog.getByRole('button',{name:'退出登录',exact:true})).toBeEnabled();
  expect(await boxes(account)).toEqual(initial);
  await page.screenshot({path:info.outputPath('signed-in.png')});

  for(const tab of ['权限','记录','账号']){
    await dialog.getByRole('tab',{name:tab,exact:true}).click();
    expect(await boxes(frame)).toEqual(initial.slice(0,frame.length));
  }
  expect(actions).toEqual(['begin']);
});

test('resource and identity errors remain safe and never offer Logout or enable QQ',async({page},info)=>{
  let runtime={...state('error'),error:'RESOURCE_UNAVAILABLE'};
  await page.route(/\/api\/social\/accounts\/qq\/runtime(?:\/[^/?]+)?$/,async route=>{
    if(route.request().method()==='POST'){runtime={...state('identity_mismatch'),error:'ACCOUNT_MISMATCH'};await route.fulfill({status:409,json:{detail:{code:'ACCOUNT_MISMATCH',message:'/private/session-token'}}});return;}
    await route.fulfill({json:runtime});
  });
  const dialog=await openQQ(page);await expect(dialog.getByRole('alert').filter({hasText:'QQ 组件还没准备好'})).toBeVisible();
  await dialog.getByRole('button',{name:'登录 QQ',exact:true}).click();
  await expect(dialog.getByRole('alert').filter({hasText:'登录的账号与已关联的账号不符'})).toBeVisible();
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
  for(const width of [1280,960]){
    await page.setViewportSize({width,height:width*9/16});
    await expect(dialog.getByRole('textbox',{name:'我的 QQ 号',exact:true})).toBeInViewport({ratio:1});
    await expect(dialog.getByRole('button',{name:'登录 QQ',exact:true})).toBeInViewport({ratio:1});
    await page.screenshot({path:info.outputPath(`qq-logged-out-${width}.png`)});
  }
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
  await expect(dialog.getByRole('alert').filter({hasText:'未能清除本机 QQ 登录信息'})).toBeVisible();
  await dialog.getByLabel('我的 QQ 号',{exact:true}).fill('654321');
  await expect(dialog.getByRole('button',{name:'保存',exact:true})).toBeEnabled();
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
  await dialog.getByRole('button',{name:'更多权限'}).click();
  const friendRequests=dialog.getByRole('switch',{name:'处理好友申请',exact:true});await friendRequests.click();await expect.poll(()=>writes.length).toBe(1);
  await friendRequests.click();await dialog.getByRole('button',{name:'仅限 @我'}).click();
  await dialog.getByRole('tab',{name:'账号',exact:true}).click();await dialog.getByRole('button',{name:'退出登录',exact:true}).click();
  await expect(dialog.getByRole('button',{name:'登录 QQ',exact:true})).toBeEnabled();release!();
  await expect.poll(()=>writes.length).toBe(2);await expect(dialog.locator('.social-modal-footer')).toHaveCount(0);
  expect(writes).toEqual([{permissions:{friendRequests:true}},{permissions:{friendRequests:false,groups:true,groupProactiveReply:false}}]);
  expect(account.enabled).toBe(false);expect(connects).toBe(0);await expect(messagingSwitch(page)).toHaveCount(0);
  await dialog.getByRole('tab',{name:'权限',exact:true}).click();await expect(dialog.locator('.social-save-state')).toContainText('已保存');await expect(friendRequests).toHaveAttribute('aria-checked','false');
  await expect(dialog.getByRole('button',{name:'仅限 @我',pressed:true})).toBeVisible();
  await dialog.getByRole('button',{name:'返回',exact:true}).click();
});

test('a rejected preference save reads actual settings and rolls back only the failed edit',async({page,request})=>{
  const initial=(await (await request.get('/api/social/accounts')).json()).accounts[0];const account={...initial,enabled:false};let reads=0;
  await page.route(/\/api\/social\/accounts$/,route=>{reads++;return route.fulfill({json:{accounts:[account],providers:[]}});});
  await page.route(/\/api\/social\/accounts\/qq\/runtime$/,route=>route.fulfill({json:state()}));
  await page.route(/\/api\/social\/accounts\/qq$/,route=>route.fulfill({status:409,json:{detail:'denied'}}));
  const dialog=await openQQ(page);await dialog.getByRole('tab',{name:'权限',exact:true}).click();
  await dialog.getByRole('button',{name:'更多权限'}).click();
  const before=reads;const friendRequests=dialog.getByRole('switch',{name:'处理好友申请',exact:true});await friendRequests.click();
  await expect(dialog.getByRole('alert')).toContainText('未能保存');await expect(friendRequests).toHaveAttribute('aria-checked','false');expect(reads).toBeGreaterThan(before);
  await expect(messagingSwitch(page)).toHaveCount(0);
});

test('opening settings leaves the saved owner and unresolved deliveries untouched',async({page,request})=>{
  const initial=(await (await request.get('/api/social/accounts')).json()).accounts[0];
  const account={...initial,enabled:true,ownerPeerId:'876543',status:'quarantined'};const mutations:string[]=[];
  await page.route(/\/api\/social\/accounts$/,route=>route.fulfill({json:{accounts:[account],providers:[]}}));
  await page.route(/\/api\/social\/accounts\/qq\/runtime$/,route=>route.fulfill({json:connected()}));
  let reads=0;let delivered=false;
  await page.route(/\/api\/social\/accounts\/qq\/records$/,route=>{
    reads++;return route.fulfill({json:{records:[{commandId:'unknown-command',peerId:'peer',status:delivered?'completed':'unknown',executorQuiescent:true}]}});
  });
  await page.route(/\/api\/social\/accounts\/qq\/(reconcile|resume|owner)$/,route=>{mutations.push(route.request().url());return route.abort();});
  const dialog=await openQQ(page);await expect(dialog.getByText('已设置',{exact:true})).toBeVisible();await expect(dialog.locator('#qq-owner-number')).toHaveCount(0);await noExtraControls(page);
  await dialog.getByRole('tab',{name:'记录',exact:true}).click();await expect(dialog.getByText('unknown-command',{exact:true})).toBeVisible();
  await expect(dialog.getByText('结果未知',{exact:true})).toBeVisible();await expect(dialog.getByRole('button',{name:/标记|结束未知|重发/})).toHaveCount(0);expect(mutations).toEqual([]);
  await expect(dialog.getByRole('button',{name:'刷新',exact:true})).toHaveCount(0);
  const before=reads;delivered=true;
  await expect(dialog.getByText('操作完成',{exact:true})).toBeVisible({timeout:15000});
  expect(reads).toBeGreaterThan(before);expect(mutations).toEqual([]);
});

test('player saves, changes and clears their QQ number in title settings before login',async({page,request})=>{
  const requests:string[]=[];
  page.on('request',req=>{if(req.url().includes('/api/social/accounts/qq/'))requests.push(new URL(req.url()).pathname);});
  const actualOwner=async()=>(await(await request.get('/api/social/accounts')).json()).accounts[0].ownerPeerId;
  expect(await actualOwner()).toBeNull();
  let dialog=await openQQ(page);
  const input=dialog.getByRole('textbox',{name:'我的 QQ 号',exact:true});
  const save=dialog.getByRole('button',{name:'保存',exact:true});
  await input.fill('123abc');
  await expect(save).toBeDisabled();
  await input.fill('20002');
  await save.click();
  await expect.poll(actualOwner).toBe('20002');
  await expect(dialog.getByText('已设置',{exact:true})).toBeVisible();
  await dialog.getByRole('button',{name:'返回',exact:true}).click();
  dialog=await openQQ(page);
  await dialog.getByRole('button',{name:'编辑',exact:true}).click();
  await expect(input).toHaveValue('20002');
  await input.fill('30003');
  await input.press('Enter');
  await expect.poll(actualOwner).toBe('30003');
  await dialog.getByRole('button',{name:'编辑',exact:true}).click();
  await expect(input).toHaveValue('30003');
  await dialog.getByRole('button',{name:'清除我的 QQ 号',exact:true}).click();
  await expect.poll(actualOwner).toBeNull();
  await expect(input).toHaveValue('');
  expect(requests.filter(path=>path.endsWith('/owner'))).toHaveLength(3);
  expect(requests.some(path=>/owner-challenge|runtime\/begin/.test(path))).toBe(false);
  expect((await(await request.get('/api/meeting')).json()).activation).toBe('dormant');
});
