import {mockEnabledMod,openModSettings} from './mod-fixtures';
import {test,expect} from './fixtures';
import {zh} from '../src/i18n/zh';

const policyKeys=['proactive','friendRequests','groups','groupManagement'] as const;
const policyLabels=['主动发消息','处理好友申请','群管理'];
const basicKeys=['receive','reply','contacts','history','media'] as const;

test.beforeEach(async ({page}) => { await mockEnabledMod(page,'QQ'); });

test('group and contact allowlists keep all 200 entries behind independent compact pagers', async ({page,request}, info)=>{
  test.setTimeout(120_000);
  await page.setViewportSize({width:1280,height:720});
  const endpoint='/api/social/accounts/qq';
  const savedAccount=async()=>(await (await request.get('/api/social/accounts')).json()).accounts[0];
  const before=await savedAccount();
  const peers=Array.from({length:200},(_,i)=>({peerId:String(30000+i)}));
  const groups=Array.from({length:200},(_,i)=>({peerId:String(50000+i)}));
  const signedIn=(account:object)=>({...account,enabled:true,expectedSelfId:'10001',actualSelfId:'10001',status:'connected'});
  const writes:Record<string,unknown>[]=[];
  const batches:string[][]=[];
  try{
    const seed=await request.put(endpoint,{data:{
      permissions:{groups:true},allowlistEnabled:true,allowlist:peers,groupAllowlist:groups.slice(0,196),
    }});
    expect(seed.ok()).toBe(true);
    await page.route(/\/api\/social\/accounts$/,async route=>{
      const response=await route.fetch();
      const body=await response.json();
      await route.fulfill({json:{...body,accounts:body.accounts.map(signedIn)}});
    });
    await page.route(/\/api\/social\/accounts\/qq$/,async route=>{
      writes.push(route.request().postDataJSON());
      const response=await route.fetch();
      expect(response.ok()).toBe(true);
      await route.fulfill({json:signedIn(await response.json())});
    });
    await page.route(/\/api\/social\/accounts\/qq\/names$/,route=>{
      const {peerIds}=route.request().postDataJSON() as {peerIds:string[]};
      batches.push(peerIds);
      return route.fulfill({json:{selfId:'10001',conversations:peerIds.map(id=>{
        if(id.startsWith('group:'))return {peerId:id,groupName:`观星社 · ${Number(id.slice(6))-49999}`};
        return {peerId:id,nickname:`QQ 好友 ${Number(id)-29999}`,remark:`小岚 · ${Number(id)-29999}`};
      })}});
    });

    let dialog=await openModSettings(page,'QQ');
    let permissions=dialog.getByRole('tab',{name:'权限',exact:true});
    await permissions.click();
    const groupList=dialog.getByRole('list',{name:'已允许的群'});
    const contactsList=dialog.getByRole('list',{name:'已允许的 QQ 号'});
    const groupNav=dialog.getByRole('navigation',{name:'已允许的群'});
    const contactNav=dialog.getByRole('navigation',{name:'已允许的 QQ 号'});
    const groupInput=dialog.getByRole('textbox',{name:'添加群号',exact:true});
    const contactInput=dialog.getByRole('textbox',{name:'添加 QQ 号',exact:true});
    await expect(groupList.getByRole('listitem')).toHaveCount(6);
    await expect(groupList.getByText('观星社 · 1',{exact:true})).toBeVisible();
    await expect(contactsList.getByRole('listitem')).toHaveCount(6);
    await expect(contactNav).toContainText('1 / 34');
    // Both controls share the moving tab panel. Compare their geometry in the
    // same browser frame, so the tab translation cannot skew their relative x.
    const sizes = await groupInput.evaluate((group, contact) => {
      const a = group.getBoundingClientRect(), b = contact!.getBoundingClientRect();
      return {groupX:a.x, contactX:b.x, groupWidth:a.width, contactWidth:b.width};
    }, await contactInput.elementHandle());
    expect(sizes.groupX).toBe(sizes.contactX);
    expect(sizes.groupWidth).toBe(sizes.contactWidth);
    expect(sizes.groupWidth).toBeLessThan(160);
    expect(new Set(batches.flat()).size).toBe(12);
    const firstHeight=(await contactsList.boundingBox())!.height;
    await expect(dialog.locator('.social-group-policy').getByRole('button',{name:'添加',exact:true})).toBeDisabled();
    await groupInput.press('Enter');
    await expect(dialog.getByRole('alert')).toHaveCount(0);
    expect(writes).toHaveLength(0);
    await groupInput.fill(groups.slice(196).map(row=>row.peerId).join('，'));
    await dialog.locator('.social-group-policy').getByRole('button',{name:'添加',exact:true}).click();
    await expect.poll(async()=>(await savedAccount()).groupAllowlist.length).toBe(200);
    await expect(groupNav).toContainText('34 / 34');
    await expect(groupList.getByText('观星社 · 200',{exact:true})).toBeVisible();
    expect(writes).toHaveLength(1);
    await page.mouse.move(5,5);
    await page.screenshot({path:info.outputPath('group-last-page-200.png')});
    await groupInput.fill('90000');await groupInput.press('Enter');
    await expect(dialog.getByRole('alert')).toContainText('200');
    await groupInput.fill(groups[0]!.peerId);await groupInput.press('Enter');
    await expect(dialog.getByRole('alert')).toContainText('重复');
    await groupInput.fill('');
    expect(writes).toHaveLength(1);

    const next=contactNav.getByRole('button',{name:'下一页'});
    for(let pageIndex=1;pageIndex<34;pageIndex++)await next.click();
    await expect(next).toBeDisabled();
    await expect(contactNav).toContainText('34 / 34');
    await expect(contactsList.getByText('小岚 · 200',{exact:true})).toBeVisible();
    await expect(contactsList.getByRole('listitem')).toHaveCount(2);
    expect((await contactsList.boundingBox())!.height).toBe(firstHeight);
    await expect(groupNav).toContainText('34 / 34');
    expect(batches.some(batch=>batch.includes('30199'))).toBe(true);
    expect(batches.every(batch=>batch.length<=6)).toBe(true);
    expect(writes).toHaveLength(1);
    await page.mouse.move(5,5);
    await page.screenshot({path:info.outputPath('contacts-last-page-200.png')});

    const people=dialog.getByRole('group',{name:'和谁聊天'});
    await people.getByRole('button',{name:'所有人'}).click();
    await expect(contactInput).toBeDisabled();
    await expect(contactsList.getByRole('button').last()).toBeDisabled();
    await contactNav.getByRole('button',{name:'上一页'}).click();
    await expect(contactNav).toContainText('33 / 34');
    await people.getByRole('button',{name:'白名单',exact:true}).click();await next.click();
    for(const id of ['30199','30198'])await contactsList.getByRole('button',{name:`从白名单移除 QQ 号 ${id}`,exact:true}).click();
    await expect.poll(async()=>(await savedAccount()).allowlist.length).toBe(198);
    await expect(contactNav).toContainText('33 / 33');
    await expect(groupNav).toContainText('34 / 34');
    await contactInput.fill('30198,30199');await contactInput.press('Enter');
    await expect.poll(async()=>(await savedAccount()).allowlist.length).toBe(200);
    await dialog.getByRole('button',{name:'返回',exact:true}).click();
    dialog=await openModSettings(page,'QQ');permissions=dialog.getByRole('tab',{name:'权限',exact:true});await permissions.click();
    await expect(groupList.getByText('观星社 · 1',{exact:true})).toBeVisible();
    await expect(contactNav).toContainText('1 / 34');
    await page.mouse.move(5,5);
    await expect.poll(()=>dialog.locator('#social-panel-permissions').evaluate(el=>
      Math.abs(el.getBoundingClientRect().left - el.closest('.social-viewport')!.getBoundingClientRect().left))).toBeLessThan(1);
    await expect(groupList.getByRole('listitem').last()).toBeInViewport({ratio:1});
    await page.screenshot({path:info.outputPath('two-paged-lists-overview.png')});
  }finally{
    const restored=await request.put(endpoint,{data:{permissions:{groups:before.permissions.groups},ownerOnly:before.ownerOnly,allowlistEnabled:before.allowlistEnabled,allowlist:before.allowlist,groupAllowlist:before.groupAllowlist}});
    expect(restored.ok()).toBe(true);
  }
});

test('QQ full permissions autosave explicit scopes and limits; explanations stay in Hint',async({page,request},info)=>{
  await page.setViewportSize({width:1440,height:1000});
  const initial=(await (await request.get('/api/social/accounts')).json()).accounts[0];
  let account={...initial,permissions:{...initial.permissions,...Object.fromEntries(policyKeys.map(key=>[key,false]))},proactivePolicy:{recipientIds:[],maxPerHour:6,minIntervalSeconds:60,quietStart:22,quietEnd:8},groupAllowlist:[]};
  const writes:Record<string,any>[]=[];
  await page.route(/\/api\/social\/accounts$/,route=>route.fulfill({json:{accounts:[account],providers:[]}}));
  await page.route(/\/api\/social\/accounts\/qq$/,async route=>{
    const body=route.request().postDataJSON();writes.push(body);
    account={...account,...body,permissions:{...account.permissions,...body.permissions},proactivePolicy:{...account.proactivePolicy,...body.proactivePolicy}};
    await route.fulfill({json:account});
  });
  await openModSettings(page,'QQ');
  const dialog=page.getByRole('dialog',{name:'QQ 账号设置'});await dialog.getByRole('tab',{name:'权限',exact:true}).click();
  const permissions=dialog.locator('#social-panel-permissions');
  await expect(permissions.getByRole('switch')).toHaveCount(0);
  await expect(permissions.getByRole('group')).toHaveCount(2);
  await page.mouse.move(15,15);
  await expect.poll(()=>permissions.evaluate(el=>Math.abs(el.getBoundingClientRect().left-el.closest('.social-viewport')!.getBoundingClientRect().left))).toBeLessThan(1);
  await page.screenshot({path:info.outputPath('qq-basic-permissions.png')});
  await expect(dialog.locator('.social-unsupported')).toHaveCount(0);
  await dialog.getByRole('button',{name:'白名单',exact:true}).click();
  await expect(dialog.getByText(zh.social.contactHint,{exact:true})).toHaveCount(0);
  await expect(dialog.locator('.qq-people .qq-scope-note')).not.toBeEmpty();
  await expect(dialog.locator('.social-allowlist .social-scope-heading .hint')).toHaveAttribute('data-tip',/白名单为空/);
  await page.mouse.move(15,15);await page.waitForTimeout(450);
  await expect(dialog.getByRole('button',{name:'白名单',pressed:true})).toBeVisible();
  await page.screenshot({path:info.outputPath('qq-clean-permissions.png')});
  const groupReplies=dialog.getByRole('button',{name:'与我相关'});
  await groupReplies.click();
  await dialog.getByRole('button',{name:'更多权限'}).click();
  for(const label of policyLabels)await dialog.getByRole('switch',{name:label,exact:true}).click();
  await expect.poll(()=>account.permissions.groupProactiveReply).toBe(true);
  const proactive=dialog.getByRole('region',{name:'主动发送设置',exact:true});
  await proactive.getByRole('textbox',{name:'主动私信对象',exact:true}).fill('12345，23456');await proactive.getByRole('textbox',{name:'主动私信对象',exact:true}).press('Enter');
  await proactive.locator('.opt-row').filter({hasText:'每小时上限'}).getByRole('button').first().click();await proactive.getByRole('option',{name:'3 条',exact:true}).click();
  await proactive.locator('.opt-row').filter({hasText:'最短间隔'}).getByRole('button').first().click();await proactive.getByRole('option',{name:'300 秒',exact:true}).click();
  await expect.poll(()=>account.proactivePolicy.recipientIds).toEqual(['12345','23456']);
  await expect.poll(()=>account.proactivePolicy.maxPerHour).toBe(3);await expect.poll(()=>account.proactivePolicy.minIntervalSeconds).toBe(300);
  const groups=dialog.getByRole('region',{name:'群聊回复',exact:true});
  await groups.getByRole('textbox',{name:'添加群号',exact:true}).fill('34567');await groups.getByRole('textbox',{name:'添加群号',exact:true}).press('Enter');
  await expect.poll(()=>account.groupAllowlist).toEqual([{peerId:'34567'}]);
  await groups.getByRole('button',{name:'从允许的群中移除 34567',exact:true}).click();await expect.poll(()=>account.groupAllowlist).toEqual([]);
  await expect.poll(()=>policyKeys.every(key=>account.permissions[key])).toBe(true);
  await groups.getByRole('textbox',{name:'添加群号',exact:true}).fill('45678');await groups.getByRole('textbox',{name:'添加群号',exact:true}).press('Enter');
  await expect.poll(()=>account.groupAllowlist).toEqual([{peerId:'45678'}]);
  await expect(dialog.locator('.social-save-state')).toContainText('已保存');
  await dialog.getByRole('button',{name:'返回',exact:true}).click();
  await openModSettings(page,'QQ');
  await dialog.getByRole('tab',{name:'权限',exact:true}).click();
  await expect(groupReplies).toHaveAttribute('aria-pressed','true');
  await dialog.getByRole('button',{name:'更多权限'}).click();
  await expect(proactive.getByRole('listitem')).toHaveCount(2);
  await expect(proactive.locator('.opt-row').filter({hasText:'每小时上限'}).getByRole('button').first()).toContainText('3 条');
  await expect(proactive.locator('.opt-row').filter({hasText:'最短间隔'}).getByRole('button').first()).toContainText('300 秒');
  await expect(groups.locator('li span[title="45678"]')).toHaveText('群聊');
  await dialog.getByRole('button',{name:'返回',exact:true}).click();
  expect(writes.length).toBeGreaterThan(0);
  for(const write of writes){
    expect(write).not.toHaveProperty('enabled');
    expect(write).not.toHaveProperty('expectedSelfId');
    for(const key of basicKeys) expect(write.permissions??{}).not.toHaveProperty(key);
  }
});

for (const width of [960,1280]) test(`QQ permission switches preserve geometry and scroll at ${width}`, async ({page,request}, info) => {
  await page.setViewportSize({width,height:width*9/16});
  const original=(await (await request.get('/api/social/accounts')).json()).accounts[0];
  const groups=[{peerId:'34567'}], contacts=[{peerId:'45678'}], recipients=['56789'];
  let account={...original,ownerOnly:false,permissions:{...original.permissions,groups:false,groupManagement:false,groupProactiveReply:true,proactive:false},
    allowlistEnabled:false,allowlist:contacts,groupAllowlist:groups,proactivePolicy:{...original.proactivePolicy,recipientIds:recipients}};
  const writes:Record<string,any>[]=[];
  await page.route(/\/api\/social\/accounts$/,route=>route.fulfill({json:{accounts:[account],providers:[]}}));
  await page.route(/\/api\/social\/accounts\/qq$/,async route=>{
    const body=route.request().postDataJSON();
    writes.push(body);
    account={...account,...body,permissions:{...account.permissions,...body.permissions},policyRevision:account.policyRevision+1};
    await route.fulfill({json:account});
  });
  await openModSettings(page,'QQ');
  const dialog=page.getByRole('dialog',{name:'QQ 账号设置'});
  await dialog.getByRole('tab',{name:'权限',exact:true}).click();
  const pane=dialog.getByRole('tabpanel',{name:'权限',exact:true});
  await expect.poll(()=>pane.evaluate(el=>Math.abs(el.getBoundingClientRect().left-el.parentElement!.parentElement!.getBoundingClientRect().left))).toBeLessThan(1);

  const layout=()=>pane.evaluate(el=>{
    const rect=(item:Element)=>{
      const {x,y,width,height}=item.getBoundingClientRect();
      return [x,y,width,height];
    };
    return {
      scroll:[el.scrollTop,el.scrollHeight,el.clientHeight,el.scrollWidth],
      dialog:rect(el.closest('[role=dialog]')!),
      controls:Array.from(el.querySelectorAll('.opt-row, input, button, .social-contact-list')).map(rect),
    };
  });
  const editGroup=pane.getByRole('textbox',{name:'添加群号',exact:true});
  const editContact=pane.getByRole('textbox',{name:'添加 QQ 号',exact:true});
  await expect(editGroup).toBeDisabled();
  await expect(editContact).toBeDisabled();
  let count=0;
  for(const [control,editor,options] of [
    [pane.getByRole('group',{name:'群聊回复'}),editGroup,['仅限 @我','与我相关','关闭']],
    [pane.getByRole('group',{name:'和谁聊天'}),editContact,['白名单','仅自己','所有人']],
  ] as const){
    for(const option of options){
      await control.scrollIntoViewIfNeeded();
      const before=await layout();
      await control.getByRole('button',{name:option,exact:true}).click();
      await expect.poll(()=>writes.length).toBe(++count);
      await expect(dialog.locator('.social-save-state')).toHaveText('已保存');
      if(editor===editGroup){
        expect(writes.at(-1)).toEqual({permissions:{groups:option!=='关闭',groupProactiveReply:option==='与我相关'}});
        await page.screenshot({path:info.outputPath(`group-${option}-${width}.png`)});
        if(option==='关闭')await expect(editor).toBeDisabled();else await expect(editor).toBeEnabled();
      }else{
        expect(writes.at(-1)).toEqual({ownerOnly:option==='仅自己',allowlistEnabled:option==='白名单'});
        if(option==='白名单')await expect(editor).toBeEnabled();else await expect(editor).toBeDisabled();
      }
      expect(await layout()).toEqual(before);
    }
  }
  await pane.getByRole('button',{name:'更多权限'}).click();
  const proactive=pane.getByRole('switch',{name:'主动发消息',exact:true});
  const editRecipient=pane.getByRole('textbox',{name:'主动私信对象',exact:true});
  for(const enabled of [true,false]){
    await proactive.scrollIntoViewIfNeeded();
    const initial=await layout();
    await proactive.click();
    await expect.poll(()=>writes.length).toBe(++count);
    expect(writes.at(-1)).toEqual({permissions:{proactive:enabled}});
    if(enabled)await expect(editRecipient).toBeEnabled();else await expect(editRecipient).toBeDisabled();
    expect(await layout()).toEqual(initial);
  }
  expect(account.groupAllowlist).toEqual(groups);
  expect(account.allowlist).toEqual(contacts);
  expect(account.proactivePolicy.recipientIds).toEqual(recipients);
  await expect(pane.getByRole('button',{name:'从允许的群中移除 34567'})).toBeDisabled();
  for(const trigger of await pane.locator('.social-policy-grid button[aria-haspopup=listbox]').all())
    await expect(trigger).toBeDisabled();
});

test('legacy basic capability flags cannot disable built-in QQ support',async({request})=>{
  const legacy=Object.fromEntries(basicKeys.map(key=>[key,false]));
  const initial=(await(await request.get('/api/social/accounts')).json()).accounts[0];
  const result=await request.put('/api/social/accounts/qq',{data:{permissions:legacy}});
  expect(result.ok(),await result.text()).toBe(true);
  const loaded=(await(await request.get('/api/social/accounts')).json()).accounts[0];
  for(const key of basicKeys) expect(loaded.permissions[key]).toBe(true);
  for(const key of policyKeys) expect(loaded.permissions[key]).toBe(initial.permissions[key]);
});

test('operation records prefer QQ names and use a contact label when a name is unavailable',async({page})=>{
  await page.route(/\/api\/social\/accounts\/qq\/records$/,route=>route.fulfill({json:{records:[
    {commandId:'read-contacts-command',action:'contacts.list',status:'completed'},
    {commandId:'group-command',action:'groups.manage',peerId:'group:12345',peerName:'周末联机',status:'completed'},
    {commandId:'old-command',peerId:'67890',peerName:'夜羽',status:'completed'},
    {commandId:'future-command',action:'future.technical.action',peerId:'98765',status:'completed'},
  ]}}));
  await openModSettings(page,'QQ');
  const dialog=page.getByRole('dialog',{name:'QQ 账号设置'});await dialog.getByRole('tab',{name:'记录',exact:true}).click();
  const records=dialog.locator('.social-record');await expect(records).toHaveCount(4);
  await expect(records.nth(0).locator('.social-record-top strong')).toHaveText('读取联系人');
  await expect(records.nth(1).locator('.social-record-top strong')).toHaveText('群管理 · 周末联机');
  await expect(records.nth(2).locator('.social-record-top strong')).toHaveText('夜羽');
  await expect(records.nth(3).locator('.social-record-top strong')).toHaveText('QQ 联系人');
  await expect(dialog.getByText('future.technical.action',{exact:true})).toHaveCount(0);
});

for(const viewport of [{width:1280,height:720},{width:1100,height:700}])test(`QQ permissions and records reach their actual bottom with wheel at ${viewport.width}`,async({page,request},info)=>{
  await page.setViewportSize(viewport);
  const initial=(await(await request.get('/api/social/accounts')).json()).accounts[0];
  const account={...initial,permissions:{...initial.permissions,...Object.fromEntries(policyKeys.map(key=>[key,true]))},ownerOnly:false,allowlistEnabled:true,allowlist:[],groupAllowlist:[]};
  await page.route(/\/api\/social\/accounts$/,route=>route.fulfill({json:{accounts:[account],providers:[]}}));
  await page.route(/\/api\/social\/accounts\/qq\/records$/,route=>route.fulfill({json:{records:Array.from({length:35},(_,i)=>({commandId:`scroll-record-${i}`,status:'completed',peerId:'12345',action:'history.list'}))}}));
  await openModSettings(page,'QQ');
  const dialog=page.getByRole('dialog',{name:'QQ 账号设置'});
  for(const tab of ['权限','记录']){
    await dialog.getByRole('tab',{name:tab,exact:true}).click();
    const panel=dialog.locator('.social-pane[aria-hidden="false"]');
    await expect.poll(()=>panel.evaluate(el=>Math.abs(el.getBoundingClientRect().left - el.closest('.social-viewport')!.getBoundingClientRect().left))).toBeLessThan(1);
    if(tab==='权限')await panel.getByRole('button',{name:'更多权限'}).click();
    await panel.hover({position:{x:60,y:60}});
    await expect.poll(async()=>{
      await page.mouse.wheel(0,10000);
      return panel.evaluate(el=>Math.abs(el.scrollHeight-el.clientHeight-el.scrollTop));
    }).toBeLessThan(2);
    const bottom=tab==='权限'?panel.locator('.social-proactive-policy .opt-row').last():panel.getByText('scroll-record-34',{exact:true});
    const target=await bottom.boundingBox();const clip=await dialog.locator('.social-viewport').boundingBox();
    expect(target!.y+target!.height).toBeLessThanOrEqual(clip!.y+clip!.height+1);
    await expect(dialog.getByRole('button',{name:'返回',exact:true})).toBeInViewport();
    await page.screenshot({path:info.outputPath(`qq-${tab==='权限'?'permissions':'records'}-bottom.png`)});
  }
});

test('QQ settings show native account, contact and group names while policy uses numeric IDs',async({page,request},info)=>{
  const initial=(await(await request.get('/api/social/accounts')).json()).accounts[0];
  const account={...initial,accountId:'qq-main',expectedSelfId:'10001',actualSelfId:'10001',
    enabled:true,selfNickname:'月桃',ownerPeerId:'20002',status:'connected',ownerOnly:false,allowlistEnabled:true,
    allowlist:[{peerId:'20002'},{peerId:'30003'}],groupAllowlist:[{peerId:'40004'}],
    permissions:{...initial.permissions,groups:true}};
  await page.route(/\/api\/social\/accounts$/,route=>route.fulfill({json:{accounts:[account],providers:[]}}));
  await page.route(/\/api\/social\/accounts\/qq\/runtime$/,route=>route.fulfill({json:{
    provider:'qq',status:'connected',running:true,connected:true,actualSelfId:'10001',
    attemptId:'fixture-login',error:null,executorQuiescent:false,qr:null,
  }}));
  await page.route(/\/api\/social\/accounts\/qq\/names$/,route=>{
    const query=route.request().postDataJSON();
    expect(query.selfId).toBe('10001');
    if(query.ownerPreview){
      expect(query.peerIds).toEqual(['23456']);
      return route.fulfill({json:{selfId:'10001',conversations:[{peerId:'23456',nickname:'新昵称'}]}});
    }
    expect(query.peerIds.every((peer:string)=>['20002','30003','group:40004'].includes(peer))).toBe(true);
    return route.fulfill({json:{selfId:'10001',conversations:[
      {peerId:'20002',nickname:'原昵称',remark:'小岚'},
      {peerId:'30003',remark:'30003',nickname:'阿木'},
      {peerId:'group:40004',groupName:'周末联机'},
    ].filter(row=>query.peerIds.includes(row.peerId))}});
  });
  const dialog=await openModSettings(page,'QQ');
  await expect(dialog.getByRole('region',{name:'momo 的 QQ',exact:true}).getByText('月桃',{exact:true})).toBeVisible();
  const accountPanel=dialog.getByRole('tabpanel',{name:'账号',exact:true});
  await expect(accountPanel).not.toContainText('10001');
  const owner=accountPanel.getByRole('region',{name:'我的 QQ 号',exact:true});
  await expect(owner.getByText('小岚',{exact:true})).toBeVisible();
  await expect(dialog.locator('#qq-owner-number')).toHaveCount(0);
  for(const width of [1280,960]){
    await page.setViewportSize({width,height:width*9/16});
    await expect(dialog.getByRole('button',{name:'退出登录',exact:true})).toBeInViewport({ratio:1});
    const edit=owner.getByRole('button',{name:'编辑',exact:true});
    await expect(edit).toBeInViewport({ratio:1});
    await page.screenshot({path:info.outputPath(`qq-account-saved-${width}.png`)});
    await edit.click();
    const number=dialog.getByRole('textbox',{name:'我的 QQ 号',exact:true});
    await expect(number).toHaveValue('20002');
    await number.fill('23456');
    await expect(accountPanel.locator('#qq-owner-preview')).toHaveText('新昵称');
    for(const label of ['保存','清除我的 QQ 号','取消']){
      await expect(dialog.getByRole('button',{name:label,exact:true})).toBeInViewport({ratio:1});
    }
    await page.screenshot({path:info.outputPath(`qq-account-edit-${width}.png`)});
    await dialog.getByRole('button',{name:'取消',exact:true}).click();
    await expect(accountPanel.getByText('小岚',{exact:true})).toBeVisible();
    await expect(number).toHaveCount(0);
  }
  await dialog.getByRole('tab',{name:'权限',exact:true}).click();
  const contacts=dialog.getByRole('list',{name:'已允许的 QQ 号'}).locator('li > span');
  await expect(contacts).toHaveText(['小岚','阿木']);
  await expect(contacts.first()).toHaveAttribute('title','小岚 · 20002');
  await expect(dialog.locator('.social-group-policy li > span')).toHaveText('周末联机');
});
