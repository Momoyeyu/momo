import {mockEnabledMod,openModSettings} from './mod-fixtures';
import {test,expect} from './fixtures';
import {bootChat,waitForChatReady} from './helpers';
test.beforeEach(async ({page}) => { await mockEnabledMod(page,'Minecraft'); });

test('chat offers independent game control beside the scene, with reachable pause and stop',async({page},info)=>{
 let active=false,paused=false;let attached:Record<string,unknown>|null=null;const actions:string[]=[];
 await page.setViewportSize({width:1600,height:900});
 await page.route('**/api/extensions/activities',r=>r.fulfill({json:{enabled:{computer:false,browser:false,minecraft:true}}}));
 await page.route('**/api/minecraft/**',async r=>{
  const path=new URL(r.request().url()).pathname;
  if(path.endsWith('/sessions')){await r.fulfill({json:{sessions:[{id:'fixture',pid:42,world:'local/test',account:'owner',playerName:'momo-test',ready:true}]}});return;}
  if(path.endsWith('/attach')){attached=r.request().postDataJSON();active=true;}
  if(path.endsWith('/tasks')){const action=r.request().postDataJSON().action;actions.push(action);paused=action==='pause';}
  if(path.endsWith('/stop'))active=false;
  await r.fulfill({json:{active,sessionId:active?'fixture':null,generation:17,permissions:active?['game.observe','game.chat','game.move','game.modify']:[],paused,autonomous:false,decisionNeeded:false,tasks:[],goal:null}});
 });
 await bootChat(page);
 const trigger=page.getByRole('button',{name:'Minecraft 陪玩',exact:true});await trigger.click();
 const panel=page.locator('#chat-game-activity');await expect(panel).toBeVisible();
 await expect(page.locator('.modal-overlay')).toHaveCount(0);
 const box=(await panel.boundingBox())!,stage=(await page.locator('.app-stage').boundingBox())!;
 expect(box.x).toBeGreaterThan(stage.x+stage.width/2);expect(box.y).toBeGreaterThanOrEqual(stage.y);
 expect(box.y+box.height).toBeLessThanOrEqual(stage.y+stage.height);
 await panel.locator('.sel-face').click();await panel.getByRole('option',{name:'momo-test · local/test'}).click();
 const permit=panel.getByRole('switch',{name:'操控角色与世界交互'});
 const originallyPermitted=await permit.getAttribute('aria-checked')==='true';
 if(!originallyPermitted)await permit.click();
 await panel.getByRole('button',{name:'启动陪玩'}).click();
 await expect.poll(()=>attached).toMatchObject({sessionId:'fixture',permissions:['game.observe','game.chat','game.move','game.modify']});
 await expect(panel.getByRole('button',{name:'启动陪玩'})).toHaveCount(0);await expect(permit).toHaveCount(0);
 await panel.getByRole('button',{name:'暂停游玩'}).click();await expect.poll(()=>actions).toEqual(['pause']);
 await panel.getByRole('button',{name:'继续游玩'}).click();await expect.poll(()=>actions).toEqual(['pause','resume']);
 await page.screenshot({path:info.outputPath('game-entry-wide.png')});
 await page.setViewportSize({width:800,height:450});
 await expect.poll(async()=>{const a=await panel.boundingBox(),b=await page.locator('.app-stage').boundingBox();return !!a&&!!b&&a.x>=b.x+b.width/2&&a.y>=b.y&&a.y+a.height<=b.y+b.height+1;}).toBe(true);
 await panel.getByRole('button',{name:'停止陪玩'}).scrollIntoViewIfNeeded();await panel.getByRole('button',{name:'停止陪玩'}).click();
 await expect.poll(()=>active).toBe(false);await expect(panel.getByText('已停止',{exact:true})).toBeVisible();await page.screenshot({path:info.outputPath('game-entry-compact.png')});
 if(!originallyPermitted)await permit.click();
 await expect.poll(async()=>Boolean((await (await page.request.get('/api/state')).json()).settings.general.minecraftPlay)).toBe(originallyPermitted);
 await panel.getByRole('button',{name:'关闭',exact:true}).click();await expect(panel).toHaveCount(0);
});
test('an active game stays attached across closing the panel and returning from settings',async({page})=>{
 let stops=0;
 await page.route('**/api/extensions/activities',route=>route.fulfill({json:{enabled:{computer:false,browser:false,minecraft:true}}}));
 await page.route('**/api/minecraft/**',async route=>{
  const path=new URL(route.request().url()).pathname;
  if(path.endsWith('/sessions')){
   await route.fulfill({json:{sessions:[{id:'running',pid:42,world:'local/test',account:'owner',playerName:'momo-test',ready:true}]}});
   return;
  }
  if(path.endsWith('/stop'))stops++;
  await route.fulfill({json:{active:true,sessionId:'running',generation:17,permissions:['game.observe'],tasks:[]}});
 });
 await bootChat(page);
 const trigger=page.getByRole('button',{name:'Minecraft 陪玩',exact:true});
 const panel=page.locator('#chat-game-activity');
 await trigger.click();
 await expect(panel.getByText('momo-test · local/test',{exact:true})).toBeVisible();
 await page.keyboard.press('Escape');
 await expect(panel).toHaveCount(0);
 await expect(trigger).toBeFocused();
 await page.getByRole('button',{name:'设置',exact:true}).click();
 await expect(page.locator('.settings-page')).toBeVisible();
 await page.getByRole('button',{name:'返回',exact:true}).click();
 await waitForChatReady(page);
 await trigger.click();
 await expect(panel.getByText('momo-test · local/test',{exact:true})).toBeVisible();
 expect(stops).toBe(0);
});

test('Minecraft attaches existing world without launcher or login',async({page})=>{
 let active=false;let attached:Record<string,unknown>|null=null;
 await page.route('**/api/extensions/activities',r=>r.fulfill({json:{enabled:{computer:true,browser:true,minecraft:true}}}));
 await page.route('**/api/minecraft/**',async r=>{
 const path=new URL(r.request().url()).pathname;
 if(path.endsWith('/sessions')){await r.fulfill({json:{sessions:[{id:'fixture',pid:42,world:'local/minecraft:overworld',account:'owner',playerName:'momo-test',ready:true}]}});return;}
 if(path.endsWith('/attach')){attached=r.request().postDataJSON();active=true;}
 if(path.endsWith('/stop'))active=false;
 await r.fulfill({json:{active,generation:17,permissions:[],paused:false,autonomous:false,decisionNeeded:false,tasks:[],goal:null}});
 });
 await bootChat(page);
 const modal=await openModSettings(page,'Minecraft');
 await expect(modal.getByText('微软公共客户端 ID',{exact:true})).toHaveCount(0);
 await modal.locator('.sel-face').click();await modal.getByRole('option',{name:'momo-test · local/minecraft:overworld'}).click();
 const gameplay=modal.getByRole('switch',{name:'操控角色与世界交互'});
 if(await gameplay.getAttribute('aria-checked')!=='true')await gameplay.click();
 await modal.getByRole('button',{name:'启动陪玩'}).click();
 await expect.poll(()=>attached).toMatchObject({sessionId:'fixture',permissions:['game.observe','game.chat','game.move','game.modify']});
 await modal.getByRole('button',{name:'停止陪玩'}).click();
 await expect.poll(()=>active).toBe(false);

 const back = modal.getByRole('button',{name:'返回',exact:true});
 await expect(back).toHaveCSS('width','40px');
 await expect(back).toHaveCSS('border-top-width','0px');
 const backBounds = (await back.boundingBox())!;
 const titleBounds = (await modal.getByRole('heading',{name:'Minecraft 陪玩',exact:true}).boundingBox())!;
 expect(backBounds.x + backBounds.width).toBeLessThan(titleBounds.x);
 await back.click();
 const library = page.getByRole('dialog',{name:'模组库',exact:true});
 await expect(library.getByRole('button',{name:'返回',exact:true})).toHaveCSS('width','40px');
 await expect(library.getByRole('button',{name:'配置 Minecraft',exact:true})).toBeFocused();
 const selection = library.locator('.mod-library-views button[aria-pressed=true]');
 await expect(selection).toHaveCSS('border-bottom-width','2px');
 await expect(selection).toHaveCSS('border-top-width','0px');
});

test('connection mod folder selection requires a separate install confirmation',async({page,baseURL})=>{
 const picked='/fixtures/minecraft/Fabric instance';
 const writes:unknown[]=[];
 await page.addInitScript(({baseURL,picked})=>{
  window.momoDesktop={
   getRuntime:async()=>({baseUrl:baseURL,token:'fixture-desktop-runtime'}),
   chooseMinecraftInstance:async()=>picked,
  };
 },{baseURL:baseURL!,picked});
 await page.route('**/api/extensions/activities',route=>route.fulfill({json:{enabled:{computer:false,browser:false,minecraft:true}}}));
 await page.route('**/api/minecraft/**',route=>{
  const kind=new URL(route.request().url()).pathname.split('/').at(-1);
  if(kind==='install'){
   writes.push(route.request().postDataJSON());
   return route.fulfill({json:{installed:true,restartRequired:true}});
  }
  return route.fulfill({json:kind==='sessions'?{sessions:[]}:{active:false,tasks:[]}});
 });
 const companion=await openModSettings(page,'Minecraft');
 const install=companion.getByRole('button',{name:'安装…',exact:true});
 await expect(companion.locator('details')).toHaveCount(0);
 await install.click();
 const confirm=page.getByRole('dialog',{name:'安装／更新连接模组',exact:true});
 await expect(confirm.getByText(picked,{exact:true})).toBeVisible();
 await expect(confirm.getByText('模组包版本 1.0.0',{exact:true})).toBeVisible();
 expect(writes).toEqual([]);
 await confirm.getByRole('button',{name:'取消',exact:true}).click();
 await expect(install).toBeFocused();
 await install.click();
 await confirm.getByRole('button',{name:'安装',exact:true}).click();
 await expect(companion.getByRole('status')).toHaveText('已安装，重启游戏后生效');
 expect(writes).toEqual([{instancePath:picked}]);
});

test('settings-owned gameplay requests subsequent decisions and discards unseen speech across reload',async({page})=>{
 let active=false,decisions=0;const discarded:Record<string,unknown>[]=[];
 await page.route('**/api/extensions/activities',r=>r.fulfill({json:{enabled:{computer:false,browser:false,minecraft:true}}}));
 await page.route('**/api/minecraft/**',async r=>{
  const path=new URL(r.request().url()).pathname;
  if(path.endsWith('/sessions')){await r.fulfill({json:{sessions:[{id:'fixture',pid:42,world:'local/minecraft:overworld',account:'owner',playerName:'momo-test',ready:true}]}});return;}
  if(path.endsWith('/attach'))active=true;
  if(path.endsWith('/stop'))active=false;
  await r.fulfill({json:{active,generation:17,permissions:['game.observe','game.chat','game.move','game.modify'],paused:false,autonomous:active,decisionNeeded:active,tasks:[],goal:null}});
 });
 await page.route('**/api/chat/minecraft-decision',async r=>{
  decisions++;const identity={runId:`game-${decisions}`,generation:17,presentationToken:`speech-${decisions}`};
  await r.fulfill({contentType:'text/event-stream',body:[{t:'sentence',no:0,text:'Invisible game commentary.',cues:[],at:'',...identity},{t:'done',...identity}].map(event=>`data: ${JSON.stringify(event)}\n\n`).join('')});
 });
 await page.route('**/api/meeting/presentation',async r=>{
  const body=r.request().postDataJSON();if(body.outcome==='discarded')discarded.push(body);
  await r.fulfill({json:{activation:'active'}});
 });
 await bootChat(page);
 const modal=await openModSettings(page,'Minecraft');await modal.locator('.sel-face').click();
 await modal.getByRole('option',{name:'momo-test · local/minecraft:overworld'}).click();
 const gameplay=modal.getByRole('switch',{name:'操控角色与世界交互'});
 if(await gameplay.getAttribute('aria-checked')!=='true')await gameplay.click();
 await modal.getByRole('button',{name:'启动陪玩'}).click();
 await expect.poll(()=>discarded.length,{timeout:12000}).toBeGreaterThanOrEqual(2);
 expect(discarded.every(item=>item.text==='')).toBe(true);
 const prior=decisions;await page.reload();await expect(page.locator('.settings-page')).toBeVisible();
 await expect.poll(()=>decisions,{timeout:12000}).toBeGreaterThan(prior);
 await expect.poll(()=>discarded.length,{timeout:12000}).toBeGreaterThan(prior);
 expect(discarded.every(item=>item.text==='')).toBe(true);
});

test('an active Minecraft decision uses the current meeting once the game resumes', async ({page}) => {
 let paused = true, needed = true, statusReads = 0;
 const decisions: {generation:number; leaseId:string}[] = [];
 await page.route('**/api/extensions/activities', route => route.fulfill({json: {enabled:{minecraft:true,computer:false,browser:false}}}));
 await page.route('**/api/minecraft/status', route => {
  statusReads++;
  return route.fulfill({json:{active:true, generation:37, autonomous:true, decisionNeeded:needed, paused, tasks:[], goal:null}});
 });
 await page.route('**/api/chat/minecraft-decision', route => {
  needed = false;
  decisions.push(route.request().postDataJSON());
  return route.fulfill({contentType:'text/event-stream',body:'data: {"t":"done","suppressed":true}\n\n'});
 });
 await bootChat(page);
 await expect.poll(() => statusReads).toBeGreaterThan(0);
 expect(decisions).toEqual([]);
 const owner = await page.evaluate(()=>JSON.parse(sessionStorage.getItem('momo.meeting-owner.v1')!));
 paused = false;
 await expect.poll(() => decisions).toHaveLength(1);
 expect(decisions[0]).toMatchObject({generation:37,leaseId:owner.leaseId});
 const readsAfterDecision = statusReads;
 await expect.poll(() => statusReads).toBeGreaterThan(readsAfterDecision);
 expect(decisions).toHaveLength(1);
});
