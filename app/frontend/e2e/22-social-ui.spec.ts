import {mockEnabledMod,openModLibrary,openModSettings} from './mod-fixtures';
import {test,expect} from './fixtures';
import {bootChat,openCustomize,waitForChatReady} from './helpers';

test('cold routes stay dormant until Boot, including settings and a direct chat URL',async({page,request})=>{
  await page.goto('/#/chat');
  await expect(page.locator('.title-screen')).toBeVisible();
  expect((await (await request.get('/api/meeting')).json()).activation).toBe('dormant');
  await openCustomize(page);
  await expect(page.locator('#config-customize').getByRole('button',{name:'管理模组',exact:true})).toBeVisible();
  await expect(page.locator('#config-customize .customize-library')).not.toContainText(/QQ|Minecraft/);
  await expect(page.getByRole('dialog',{name:'QQ 账号设置',exact:true})).toHaveCount(0);
  expect((await (await request.get('/api/meeting')).json()).activation).toBe('dormant');
  await page.getByRole('button',{name:'返回',exact:true}).click();
  await bootChat(page);
  await waitForChatReady(page);
  expect((await (await request.get('/api/meeting')).json()).activation).toBe('active');
  await page.getByRole('button',{name:'设置',exact:true}).click();
  await expect(page.locator('.settings-page')).toBeVisible();
  expect((await (await request.get('/api/meeting')).json()).activation).toBe('active');
  await page.getByRole('button',{name:'返回',exact:true}).click();
  await page.getByRole('button',{name:'返回标题',exact:true}).click();
  await expect.poll(async()=> (await (await request.get('/api/meeting')).json()).activation).toBe('dormant');
});

test('QQ account settings offer managed sign-in only and enforce an empty allowlist',async({page,request},info)=>{
  await mockEnabledMod(page,'QQ');
  const accountsResponse=await request.get('/api/social/accounts');
  expect(accountsResponse.ok(),await accountsResponse.text()).toBe(true);
  const original=(await accountsResponse.json()).accounts as Array<{provider:string;ownerOnly:boolean;allowlistEnabled:boolean;allowlist:Array<{peerId:string}>}>;
  expect(original.map(account=>account.provider)).toEqual(['qq']);
  expect(original.every(account=>account.allowlistEnabled===false)).toBe(true);
  try{
    const dialog=await openModSettings(page,'QQ');
    await expect(dialog.getByRole('heading',{name:'QQ',exact:true})).toBeVisible();
    await expect(dialog.locator('input[type="password"]')).toHaveCount(0);
    await expect(dialog.locator('input[placeholder^="ws:"]')).toHaveCount(0);
    await expect(dialog.getByText('高级连接（兼容旧桥接）',{exact:true})).toHaveCount(0);
    await expect(dialog.getByText('连接标识',{exact:true})).toHaveCount(0);
    await expect(dialog.locator('.qq-login')).toBeVisible();
    await expect(dialog.locator('.qq-login').locator('xpath=ancestor::details')).toHaveCount(0);
    await page.screenshot({path:info.outputPath('qq-account.png')});
    await dialog.getByRole('tab',{name:'权限'}).click();
    await page.mouse.move(20,20);
    await page.waitForTimeout(450); // Let the horizontal tab transition finish for visual evidence.
    await page.screenshot({path:info.outputPath('qq-permissions.png')});
    await expect(dialog.getByRole('button',{name:'仅自己',pressed:true})).toBeVisible();
    await expect(dialog.getByRole('group',{name:'群聊回复'}).getByRole('button',{name:'关闭',pressed:true})).toBeVisible();
    await expect(dialog.getByRole('switch')).toHaveCount(0);
    await expect(dialog.locator('.social-unsupported')).toHaveCount(0);
    const policy=dialog.locator('.social-allowlist');
    await dialog.getByRole('button',{name:'白名单',exact:true}).click();
    await expect(dialog.locator('.social-empty-policy')).toHaveCount(0);
    await expect(policy.locator('.social-scope-heading .hint')).toHaveAttribute('data-tip',/白名单为空/);
    await expect(dialog.locator('#social-contact-hint')).toHaveCount(0);
    await expect.poll(async()=>((await (await request.get('/api/social/accounts')).json()).accounts[0].allowlistEnabled)).toBe(true);
    const input=dialog.getByRole('textbox',{name:'添加 QQ 号',exact:true});
    const list=dialog.getByRole('list',{name:'已允许的 QQ 号'});
    await input.fill('12345, bad');await policy.getByRole('button',{name:'添加',exact:true}).click();
    await expect(input).toHaveAttribute('aria-invalid','true');
    expect((await (await request.get('/api/social/accounts')).json()).accounts[0].allowlist).toEqual([]);
    await input.fill('12345，23456');await input.press('Enter');
    await expect(list.getByRole('listitem')).toHaveCount(2);
    await expect.poll(async()=>((await (await request.get('/api/social/accounts')).json()).accounts[0].allowlist.map((p:{peerId:string})=>p.peerId))).toEqual(['12345','23456']);
    await input.fill('12345');await input.press('Enter');await expect(dialog.getByRole('alert')).toContainText('重复');
    await dialog.getByRole('button',{name:'更多权限'}).click();
    await dialog.getByRole('switch',{name:'处理好友申请',exact:true}).click();
    await expect.poll(async()=>((await (await request.get('/api/social/accounts')).json()).accounts[0].permissions.friendRequests)).toBe(true);
    await expect(input).toHaveValue('12345');
    await dialog.getByRole('switch',{name:'处理好友申请',exact:true}).click();
    await dialog.getByRole('button',{name:'从白名单移除 QQ 号 12345',exact:true}).click();
    await dialog.getByRole('button',{name:'从白名单移除 QQ 号 23456',exact:true}).click();
    await expect(list.getByRole('listitem')).toHaveCount(0);
    await expect.poll(async()=>((await (await request.get('/api/social/accounts')).json()).accounts[0].allowlist)).toEqual([]);
    await page.screenshot({path:info.outputPath('qq-allowlist-validated.png')});
    await dialog.getByRole('button',{name:'返回',exact:true}).click();
    await expect(dialog).toHaveCount(0);
    const library=await openModLibrary(page);
    await expect(library.getByRole('button',{name:'配置 QQ',exact:true})).toBeFocused();
    const saved=(await (await request.get('/api/social/accounts')).json()).accounts;
    expect(saved.find((item:{provider:string})=>item.provider==='qq').allowlistEnabled).toBe(true);
    expect(saved.find((item:{provider:string})=>item.provider==='qq').allowlist).toEqual([]);
    for(const key of ['endpoint','token','hasCredential'])expect(saved[0]).not.toHaveProperty(key);
    await openModSettings(page,'QQ');
    await dialog.getByRole('tab',{name:'记录'}).click();
    await expect(dialog.getByText('还没有操作记录。')).toBeVisible();
  }finally{
    for(const account of original){
      await request.put(`/api/social/accounts/${account.provider}`,{data:{ownerOnly:account.ownerOnly,allowlistEnabled:account.allowlistEnabled,allowlist:account.allowlist}});
    }
  }
});

test('chat focus can be changed while text input remains available',async({page,request})=>{
  await bootChat(page);
  await waitForChatReady(page);
  const focus=page.getByRole('button',{name:'专注对话'});
  await expect(focus).toHaveAttribute('aria-pressed','false');
  await focus.click();
  await expect(focus).toHaveAttribute('aria-pressed','true');
  await expect(page.locator('.input-row input')).toBeEditable();
  expect((await (await request.get('/api/meeting')).json()).focus).toBe(true);
  await focus.click();
  await expect(focus).toHaveAttribute('aria-pressed','false');
});

test('retired unknown operations require confirming the old executor stopped before ending a wait',async({page},info)=>{
  await mockEnabledMod(page,'QQ');
  const record={commandId:'retired-unknown-command',source:'wechat',accountId:'archived-account',peerId:'archived-peer',status:'unknown',createdAt:'2026-01-01T00:00:00Z',deliveryStatus:'unknown'};
  let records:typeof record[]=[];
  const closedBodies:unknown[]=[];
  const retiredProviderRequests:string[]=[];
  await page.route('**/api/social/accounts/retired/records',route=>route.fulfill({json:{records}}));
  await page.route('**/api/social/accounts/retired/end-wait',async route=>{
    closedBodies.push(route.request().postDataJSON());
    if(closedBodies.length===1){await route.fulfill({status:409,json:{detail:'Old executor remains active'}});return;}
    if(closedBodies.length===2){await route.fulfill({json:{ok:true,records:null}});return;}
    records=[];
    await route.fulfill({json:{ok:true,records,attention:{activation:'dormant',focus:false,phonePaused:false,busy:false,activity:null,presentation:null}}});
  });
  await page.route('**/api/social/accounts/wechat/**',route=>{retiredProviderRequests.push(route.request().url());return route.abort();});
  let library = await openModLibrary(page);
  await expect(library.getByRole('button',{name:'历史待处理',exact:true})).toHaveCount(0);
  records=[record];
  await page.reload();
  library = await openModLibrary(page);
  await library.getByRole('button',{name:'历史待处理',exact:true}).click();
  const archive=page.getByRole('dialog',{name:'历史待处理',exact:true});
  await expect(archive.getByText('archived-account',{exact:true})).toBeVisible();
  await expect(archive.getByText('archived-peer',{exact:true})).toBeVisible();
  await expect(archive.getByText('retired-unknown-command',{exact:true})).toBeVisible();
  await archive.getByRole('button',{name:'处理…',exact:true}).click();
  const confirm=page.getByRole('dialog',{name:'结束等待',exact:true});
  await expect(confirm.getByText('消息是否发出仍未知。结束等待只解除旧操作的等待，不会重发消息，也不会恢复微信。')).toBeVisible();
  const endWait=confirm.getByRole('button',{name:'结束等待',exact:true});
  await expect(endWait).toBeDisabled();
  expect(closedBodies).toEqual([]);
  await confirm.getByRole('checkbox',{name:'我已停止旧微信桥接及其执行进程，并确认它不会继续发送。'}).check();
  await page.screenshot({path:info.outputPath('retired-operation-confirmation.png')});
  await endWait.click();
  await expect(confirm.getByRole('alert')).toBeVisible();
  expect(closedBodies).toEqual([{commandId:'retired-unknown-command',executorStopped:true}]);
  await endWait.click();
  await expect.poll(()=>closedBodies.length).toBe(2);
  await expect(confirm.getByRole('alert')).toBeVisible();
  await endWait.click();
  await expect(confirm).toHaveCount(0);
  await expect(archive.getByText('还没有操作记录。')).toBeVisible();
  await archive.getByRole('button',{name:'返回',exact:true}).click();
  await expect(library).toBeVisible();
  await expect(library.getByRole('button',{name:'历史待处理',exact:true})).toHaveCount(0);
  expect(closedBodies).toEqual([{commandId:'retired-unknown-command',executorStopped:true},{commandId:'retired-unknown-command',executorStopped:true},{commandId:'retired-unknown-command',executorStopped:true}]);
  const settings=await openModSettings(page,'QQ');
  expect(retiredProviderRequests).toEqual([]);
  await expect(settings.getByRole('heading',{name:'QQ',exact:true})).toBeVisible();
});
