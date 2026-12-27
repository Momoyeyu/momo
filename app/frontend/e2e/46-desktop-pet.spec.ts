import {test,expect} from './fixtures';
import {bootChat,readState,writeState} from './helpers';
import {zh} from '../src/i18n/zh';
import {en} from '../src/i18n/en';
import {ja} from '../src/i18n/ja';

test('game control brings the same meeting into desktop pet once per connection',async({page,baseURL,request})=>{
 const saved=await readState(request);
 Object.assign((saved as any).settings.general,{lang:'zh',minecraftPlay:false,petDialogCollapsed:true});
 await writeState(request,saved);
 await page.addInitScript(base=>{
  let state:{mode:'chat'|'pet';clickThrough:boolean}={mode:'chat',clickThrough:false};
  const listeners=new Set<(value:typeof state)=>void>();
  window.momoDesktop={
   getRuntime:async()=>({baseUrl:base,token:'isolated-game-pet'}),getWindowState:async()=>state,
   setGameOverlay:async enabled=>{document.documentElement.dataset.gameOverlay=String(enabled);},
   setWindowMode:async mode=>{state={mode,clickThrough:false};listeners.forEach(fn=>fn(state));return state;},
   setPetClickThrough:async clickThrough=>{state={...state,clickThrough};return state;},
   onWindowStateChanged:fn=>{listeners.add(fn);return()=>listeners.delete(fn);},
  };
 },baseURL!);
 const automaticVisits: {mode:string;observation:boolean}[] = [];
 await page.route('**/api/computer/access',r=>r.fulfill({json:{available:true,granted:true,blocked:[]}}));
 await page.route('**/api/computer/access/system',r=>r.fulfill({json:{screenPermission:true,inputPermission:true}}));
 await page.route('**/api/computer/desktop/presence',r=>{automaticVisits.push(r.request().postDataJSON());return r.fulfill({json:{ok:true}});});
 const session={id:'game-one',pid:8123,world:'local:test',account:'test',playerName:'Player',worldName:'Fixture',ready:true};
 let permissions:string[]=[],generation=0,paused=false;
 const status=()=>({active:!!permissions.length,sessionId:permissions.length?session.id:null,generation,permissions,paused,autonomous:false,decisionNeeded:false,tasks:[],goal:null});
 await page.route('**/api/extensions/activities',r=>r.fulfill({json:{enabled:{computer:false,browser:false,minecraft:true}}}));
 await page.route('**/api/minecraft/sessions',r=>r.fulfill({json:{sessions:[session]}}));
 await page.route('**/api/minecraft/status',r=>r.fulfill({json:status()}));
 await page.route('**/api/minecraft/attach',r=>{permissions=r.request().postDataJSON().permissions;generation++;paused=false;return r.fulfill({json:status()});});
 await page.route('**/api/minecraft/tasks',r=>{paused=r.request().postDataJSON().action==='pause';return r.fulfill({json:status()});});
 await page.route('**/api/minecraft/stop',r=>{permissions=[];return r.fulfill({json:status()});});
 await bootChat(page);
 const lease=()=>page.evaluate(()=>sessionStorage.getItem('momo.meeting-owner.v1'));
 const owner=await lease();
 const chatGame=page.locator('.chat-toolbar:not(.desktop-pet-controls)').getByRole('button',{name:zh.minecraft.title,exact:true});
 const panel=page.locator('#chat-game-activity');
 const start=async()=>{
  await panel.locator('.sel-face').click();
  await panel.getByRole('option',{name:'Player · Fixture'}).click();
  await panel.getByRole('button',{name:zh.minecraft.start,exact:true}).click();
 };
 await chatGame.click();await start();
 await expect(panel.getByText(zh.minecraft.running,{exact:true})).toBeVisible();
 await expect(page.locator('html')).not.toHaveClass(/desktop-pet/);
 await panel.getByRole('button',{name:zh.minecraft.stop,exact:true}).click();
 await panel.getByRole('switch',{name:zh.minecraft.play,exact:true}).click();
 await start();
 await expect(page.locator('html')).toHaveClass(/desktop-pet/);
 await expect.poll(()=>automaticVisits.at(-1)).toMatchObject({mode:'pet',observation:false});
 expect(await lease()).toBe(owner);
 await expect(page.locator('html')).toHaveAttribute('data-game-overlay','true');
 await expect(page.locator('.dialog-box')).toBeHidden();
 const petGame=page.locator('.desktop-pet-controls').getByRole('button',{name:zh.minecraft.title,exact:true});
 await petGame.click();
 const petPanel=page.locator('.pet-utility');
 await petPanel.getByRole('button',{name:zh.minecraft.pausePlay,exact:true}).click();
 await expect(petPanel.getByRole('button',{name:zh.minecraft.resumePlay,exact:true})).toBeVisible();
 await page.getByRole('button',{name:zh.desktop.return,exact:true}).click();
 await chatGame.click();
 await expect(panel.getByRole('button',{name:zh.minecraft.resumePlay,exact:true})).toBeVisible();
 await panel.getByRole('button',{name:zh.minecraft.resumePlay,exact:true}).click();
 await expect(panel.getByRole('button',{name:zh.minecraft.pausePlay,exact:true})).toBeVisible();
 await expect(page.locator('html')).not.toHaveClass(/desktop-pet/);
 await panel.getByRole('button',{name:zh.minecraft.stop,exact:true}).click();
 await start();
 await expect(page.locator('html')).toHaveClass(/desktop-pet/);
 expect(await lease()).toBe(owner);
});

for(const lang of ['zh','en','ja'] as const)test(`desktop framing, folding, hit regions and escape controls (${lang})`,async({page,baseURL,request},info)=>{
 const copy={zh,en,ja}[lang];
 const saved=await readState(request);
 Object.assign((saved as any).settings.general,{lang,petDialogCollapsed:true,petCloseUp:false,petClickThrough:false,chatCloseUp:true});
 await writeState(request,saved);
 await page.setViewportSize({width:1280,height:720});
 await page.addInitScript(({base})=>{
  let state:{mode:'chat'|'pet';clickThrough:boolean;panel?:{width:number;petWidth:number}}={mode:'chat',clickThrough:false};
  const listeners=new Set<(value:typeof state)=>void>();
  window.momoDesktop={
   getRuntime:async()=>({baseUrl:base,token:'isolated-ui-fixture'}),
   getWindowState:async()=>state,
   setPetPanel:async open=>{
    const panel=(window as any).__smallDisplay?{width:0,petWidth:innerWidth}:{width:292,petWidth:320};
    state={...state,panel:open?panel:undefined};
    listeners.forEach(fn=>fn(state));
    return state;
   },
   dragPetWindow:async phase=>{((window as any).__drag??=[]).push(phase);},
   setPetHitRegions:async regions=>{(window as any).__petRegions=regions;},
   onDesktopHandoff:fn=>{(window as any).__handoff=fn;return()=>{delete (window as any).__handoff;};},
   setWindowMode:async mode=>{state={mode,clickThrough:false};listeners.forEach(fn=>fn(state));return state;},
   setPetClickThrough:async value=>{state={...state,clickThrough:value};listeners.forEach(fn=>fn(state));return state;},
   onWindowStateChanged:fn=>{listeners.add(fn);return()=>listeners.delete(fn);},
  };
 },{base:baseURL!});
 await page.route('**/api/extensions/activities',r=>r.fulfill({json:{enabled:{computer:true,browser:true,minecraft:true}}}));
 await page.route('**/api/computer/access',r=>r.fulfill({json:{available:true,granted:true,blocked:[]}}));
 await page.route('**/api/computer/access/system',r=>r.fulfill({json:{screenPermission:true,inputPermission:true,applications:[]}}));
 await page.route('**/api/computer/access/precheck',r=>r.fulfill({json:{missing:[]}}));
 const presence: {mode:string;observation:boolean;leaseId:string;revision:number;liveWindow?:boolean;actionSpeed?:string}[] = [];
 await page.route('**/api/computer/desktop/presence', r => {
  const body=r.request().postDataJSON();
  presence.push(body);
  return r.fulfill({json:body});
 });
 let observing=false,allowed=true,desktopError='',reacting=false;let requests=0,frames=0;
 const computerStatus=()=>({observing:false,desktopAllowed:allowed,desktopAccessGranted:true,desktopError,proactive:reacting,reactions:reacting});
 await page.route('**/api/computer/settings',r=>{const data=r.request().postDataJSON();expect(data.proactive).toBe(data.reactions);reacting=data.proactive;return r.fulfill({json:computerStatus()});});
 await page.route('**/api/computer/desktop/frame',r=>{frames++;return r.fulfill({json:computerStatus()});});
 const target={windowId:42,ownerPid:123,bundleId:'test.editor',path:'/test',name:'Test Editor',title:'Smoke document'};
 await page.route('**/api/computer/native/status',r=>r.fulfill({json:{active:observing,plugin:'computer',target:observing?target:null}}));
 await page.route('**/api/computer/native/targets',r=>r.fulfill({json:{targets:Array.from({length:24},(_,i)=>({...target,windowId:42+i,title:`Smoke document ${i}`})),screenPermission:true,inputPermission:true}}));
 await page.route('**/api/computer/native/start',r=>{expect(r.request().postDataJSON().permissions).toEqual(['observe','interact']);requests++;observing=true;return r.fulfill({json:{active:true}});});
 await page.route('**/api/computer/native/stop',r=>{observing=false;return r.fulfill({json:{active:false}});});
 await page.route('**/api/computer/native/frame',r=>r.fulfill({json:{}}));
 await page.route('**/api/computer/status',r=>r.fulfill({json:computerStatus()}));
 await page.route('**/api/computer/desktop/observation',r=>{allowed=r.request().postDataJSON().enabled;return r.fulfill({json:computerStatus()});});
 await bootChat(page);
 await expect(page.getByRole('button',{name:copy.settings.tabs.extend,exact:true})).toHaveCount(0);
 const proactive=page.getByRole('button',{name:copy.chat.proactive,exact:true});
 await expect(proactive).toHaveAttribute('aria-pressed','false');
 const tts=page.locator('.chat-toolbar button').filter({has:page.locator('svg path[d="M4.6 9.8h2.9L11.4 6.6v10.8L7.5 14.2H4.6z"]')});
 const ttsLabel=await tts.getAttribute('aria-label');
 expect(await proactive.locator('svg').innerHTML()).not.toBe(await tts.locator('svg').innerHTML());
 const inactiveColor=await proactive.evaluate(el=>getComputedStyle(el).color);
 await proactive.click();await expect(proactive).toHaveAttribute('aria-pressed','true');
 await expect.poll(()=>proactive.evaluate(el=>getComputedStyle(el).color)).not.toBe(inactiveColor);
 await expect(tts).toHaveAttribute('aria-label',ttsLabel!);
 await page.mouse.move(1,1);await page.screenshot({path:info.outputPath('chat-proactive.png')});
 const before=await page.evaluate(()=>({lease:sessionStorage.getItem('momo.meeting-owner.v1'),canvases:document.querySelectorAll('.portrait-canvas').length}));
 await page.getByRole('button',{name:copy.desktop.enter,exact:true}).click();
 await page.setViewportSize({width:360,height:520});
 await expect(page.locator('html')).toHaveClass(/desktop-pet/);
 await expect.poll(()=>presence.at(-1)).toMatchObject({mode:'pet',observation:true});
 expect(presence.at(-1)?.liveWindow).toBeUndefined();
 const options=page.getByRole('button',{name:copy.windowSession.title,exact:true});
 const sheet=page.getByRole('dialog',{name:copy.windowSession.title,exact:true});
 await options.click();
 await page.setViewportSize({width:612,height:440});
 await expect(sheet).toHaveClass(/is-beside/);
 await expect(sheet).toBeInViewport({ratio:1});
 const follow=sheet.getByRole('switch',{name:copy.windowSession.live,exact:true});
 const mark=sheet.getByRole('button',{name:copy.common.detailsName.replace('{name}',copy.windowSession.live),exact:true});
 const explanation=page.getByRole('tooltip',{name:copy.windowSession.liveHint,exact:true});
 async function checkFollowHelp() {
  const sent=presence.length;
  await mark.click();
  await expect(explanation).toBeInViewport({ratio:1});
  const card=(await sheet.boundingBox())!,tip=(await explanation.boundingBox())!;
  expect(tip.x).toBeGreaterThanOrEqual(card.x-1);
  expect(tip.x+tip.width).toBeLessThanOrEqual(card.x+card.width+1);
  const toggle=(await follow.boundingBox())!;
  expect(tip.y+tip.height<=toggle.y || tip.y>=toggle.y+toggle.height).toBe(true);
  await explanation.click();
  await expect(mark).toHaveAttribute('aria-expanded','true');
  const stop=page.getByRole('button',{name:copy.desktopHandoff.stop,exact:true});
  await expect(stop).toBeInViewport({ratio:1});
  // A click at the centre can succeed while the hint still hides the label
  // or one edge of the emergency target. Keep the entire button clear.
  await expect.poll(async()=>{
   const [button,hint]=await Promise.all([stop.boundingBox(),explanation.boundingBox()]);
   return !!button && !!hint && (button.x+button.width<=hint.x || hint.x+hint.width<=button.x ||
    button.y+button.height<=hint.y || hint.y+hint.height<=button.y);
  }).toBe(true);
  if(page.viewportSize()?.width===320)await page.screenshot({path:info.outputPath('pet-follow-help.png')});
  await stop.click({trial:true,timeout:3000});
  await mark.click();
  await expect(explanation).toHaveCount(0);
  expect(presence.length).toBe(sent);
 }
 await checkFollowHelp();
 await expect(follow).toHaveAttribute('aria-checked','false');
 await follow.click();
 await expect(follow).toHaveAttribute('aria-checked','true');
 await expect.poll(()=>presence.at(-1)).toMatchObject({observation:true,liveWindow:true,actionSpeed:'balanced'});
 for (const speed of ['deliberate','balanced','fast'] as const) {
  const pick=sheet.getByRole('button',{name:copy.windowSession[speed],exact:true});
  await pick.click();
  await expect(pick).toHaveAttribute('aria-pressed','true');
  expect(presence.at(-1)?.actionSpeed).toBe(speed);
 }
 await page.mouse.move(1,1);
 await expect(sheet).toBeInViewport({ratio:1});
 const side=await sheet.boundingBox();
 expect(side!.x+side!.width).toBeLessThan(292);
 await expect(page.getByRole('button',{name:copy.desktopHandoff.stop,exact:true})).toBeInViewport({ratio:1});
 expect(await sheet.getByRole('group').locator('button').evaluateAll(elements =>
   elements.every(button => button.scrollWidth <= button.clientWidth && button.scrollHeight <= button.clientHeight)
 )).toBe(true);
 await expect.poll(()=>sheet.getByRole('group').locator('button[aria-pressed=false]').evaluateAll(elements =>
   elements.map(button => getComputedStyle(button).backgroundColor)
 )).toEqual(['rgba(0, 0, 0, 0)','rgba(0, 0, 0, 0)']);
 await page.screenshot({path:info.outputPath('pet-window-controls.png')});
 await page.keyboard.press('Escape');
 await expect(sheet).toBeHidden();
 await expect(options).toBeFocused();
 await page.setViewportSize({width:360,height:520});
 await expect(proactive).toHaveAttribute('aria-pressed','true');
 await proactive.click();await expect(proactive).toHaveAttribute('aria-pressed','false');
 const stoppedFrames=frames;await page.waitForTimeout(2800);expect(frames).toBe(stoppedFrames);
 await expect(page.locator('.chat-toolbar:not(.desktop-pet-controls)')).toBeHidden();
 await expect(page.locator('.dialog-box')).toBeHidden();
 await page.screenshot({path:info.outputPath('pet-collapsed-full.png')});
 const dragBox=await page.locator('.desktop-pet-drag').boundingBox();
 await page.mouse.move(dragBox!.x+40,dragBox!.y+80);await page.mouse.down();
 await page.mouse.move(dragBox!.x+70,dragBox!.y+100,{steps:4});await page.mouse.up();
 expect(await page.evaluate(()=>(window as any).__drag)).toEqual(expect.arrayContaining(['start','move','end']));
 await page.getByRole('button',{name:copy.desktop.expandDialog,exact:true}).click();
 await expect(page.locator('.dialog-box')).toBeVisible();
 await page.locator('.dialog-drawer').evaluate(async el=>{await Promise.allSettled(el.getAnimations().map(a=>a.finished));});
 const bounds=await page.locator('.dialog-box').boundingBox();
 expect(bounds!.width).toBeGreaterThan(300);expect(bounds!.x).toBeGreaterThanOrEqual(0);expect(bounds!.x+bounds!.width).toBeLessThanOrEqual(361);expect(bounds!.y+bounds!.height).toBeLessThanOrEqual(521);
 expect(await page.locator('.stage-scene').evaluate(el=>getComputedStyle(el).backgroundImage)).toBe('none');
 await expect(page.locator('.room-background')).toBeHidden();
 await expect(page.getByRole('button',{name:copy.desktop.return,exact:true})).toBeVisible();
 await page.screenshot({path:info.outputPath('desktop-pet.png')});
 await page.getByRole('button',{name:copy.desktop.clickThrough,exact:true}).click();
 await expect.poll(()=>page.evaluate(()=>(window as any).__petRegions?.length??0)).toBeGreaterThan(1);
 await page.getByRole('button',{name:copy.desktop.collapseDialog,exact:true}).click();
 await expect(page.locator('.dialog-box')).toBeHidden();
 // With a granted visit both the rail and the external stop target stay usable.
 await expect.poll(()=>page.evaluate(()=>(window as any).__petRegions?.length??0)).toBe(2);
 await page.getByRole('button',{name:copy.desktop.clickThrough,exact:true}).click();
 await page.getByRole('button',{name:copy.desktop.halfBody,exact:true}).click();
 await page.screenshot({path:info.outputPath('pet-collapsed-half.png')});
 await page.locator('.desktop-pet-controls').getByRole('button',{name:copy.performance.fullBody,exact:true}).click();
 for(const size of [{width:360,height:520},{width:320,height:440}]){
  await page.setViewportSize(size);
  await page.getByRole('button',{name:copy.desktop.expandDialog,exact:true}).click();
  await expect(page.locator('.dialog-box')).toBeVisible();
 await page.locator('.dialog-drawer').evaluate(async el=>{await Promise.allSettled(el.getAnimations().map(a=>a.finished));});
  const rail=await page.locator('.desktop-pet-controls').boundingBox(),panel=await page.locator('.dialog-box').boundingBox();
  expect(rail!.y+rail!.height).toBeLessThan(panel!.y);
  const handoff=page.getByRole('button',{name:copy.desktopHandoff.stop,exact:true});
  await expect(handoff).toBeInViewport({ratio:1});
  await page.evaluate(()=>{(window as any).__smallDisplay=true;});
  await options.click();
  await expect(sheet).toBeInViewport({ratio:1});
  await checkFollowHelp();
  await expect(follow).toHaveAttribute('aria-checked','true');
  await expect(sheet.getByRole('button',{name:copy.windowSession.fast,exact:true})).toHaveAttribute('aria-pressed','true');
  const menu=await sheet.boundingBox(), emergency=await handoff.boundingBox();
  expect(menu!.y+menu!.height).toBeLessThanOrEqual(emergency!.y);
  const cross=await sheet.getByRole('button',{name:copy.common.close,exact:true}).boundingBox();
  const toggle=await follow.boundingBox();
  expect(toggle!.x+toggle!.width).toBeLessThanOrEqual(cross!.x-4);
  if(size.width===320)await page.screenshot({path:info.outputPath('pet-compact-controls.png')});
  await handoff.click({trial:true});
  await sheet.getByRole('button',{name:copy.common.close,exact:true}).click();
  await page.evaluate(()=>{(window as any).__smallDisplay=false;});
  await expect(sheet).toBeHidden();
  const stopBox=await handoff.boundingBox();
  expect(stopBox!.y+stopBox!.height).toBeLessThan(panel!.y);
  await handoff.click({trial:true});
  const through=page.getByRole('button',{name:copy.desktop.clickThrough,exact:true});
  await through.hover();
  const card=page.locator('.tooltip-bubble');
  await card.locator('.tooltip-help').click();
  for(const viewport of [size, {width:340,height:480}, size]){
   await page.setViewportSize(viewport);
   await expect(card.locator('.tooltip-detail')).toHaveText(copy.desktop.clickThroughHint);
   await expect(card).toBeInViewport({ratio:1});
   await expect.poll(()=>handoff.evaluate(button=>{
    const box=button.getBoundingClientRect();
    const tip=document.querySelector('.tooltip-bubble')?.getBoundingClientRect();
    const separate=tip && (box.left>=tip.right || box.right<=tip.left ||
      box.top>=tip.bottom || box.bottom<=tip.top);
    return !!separate && [box.left+8,box.left+box.width/2,box.right-8].every(x=>
      button.contains(document.elementFromPoint(x,box.top+box.height/2)));
   })).toBe(true);
   await handoff.click({trial:true,timeout:3000});
  }
  await expect(through).toHaveAttribute('aria-pressed','false');
  // A pinned explanation survives hover while the stop remains clickable.
  // Close it before checking the next control's hover shortcut.
  await card.locator('.tooltip-help').click();
  await expect(card.locator('.tooltip-detail')).toHaveCount(0);
  await expect(through).toBeFocused();
  await handoff.hover();
  const shortcut = page.getByRole('tooltip',{name:'Esc × 2'});
  await expect(shortcut).toBeVisible();
  const tipBox=await shortcut.boundingBox();
  expect(tipBox!.x+tipBox!.width).toBeLessThan(stopBox!.x);
  for(const button of await page.locator('.desktop-pet-controls .tb').all()){
   const box=await button.boundingBox(),icon=await button.locator('svg').boundingBox();
   expect(Math.abs(box!.x+box!.width/2-icon!.x-icon!.width/2)).toBeLessThan(1);
   expect(Math.abs(box!.y+box!.height/2-icon!.y-icon!.height/2)).toBeLessThan(1);
  }
  await page.screenshot({path:info.outputPath(`pet-expanded-${size.width}.png`)});
  await page.getByRole('button',{name:copy.desktop.collapseDialog,exact:true}).click();
 }
 await expect(page.getByRole('button',{name:copy.desktop.observe,exact:true})).toHaveCount(0);
 await expect(page.getByRole('button',{name:copy.desktop.operate,exact:true})).toHaveCount(0);

 // With the drawer folded, the player can still stop a request before the first sentence.
 await page.setViewportSize({width:320,height:440});
 const clickThroughToggle=page.getByRole('button',{name:copy.desktop.clickThrough,exact:true});
 const wasClickThrough=(await clickThroughToggle.getAttribute('aria-pressed'))==='true';
 let sentId:string|undefined;const interrupted:(string|undefined)[]=[];
 let releaseChat!:()=>void;const chatGate=new Promise<void>(resolve=>{releaseChat=resolve;});
 const isChat=(url:URL)=>url.pathname==='/api/chat',isInterrupt=(url:URL)=>url.pathname==='/api/chat/interrupt';
 await page.route(isChat,async r=>{sentId=r.request().postDataJSON().messageId;await chatGate;await r.fulfill({contentType:'text/event-stream',body:'data: {"t":"done"}\n\n'}).catch(()=>{});});
 await page.route(isInterrupt,r=>{interrupted.push(r.request().postDataJSON().messageId);return r.fulfill({status:204});});
 try{
  await page.getByRole('button',{name:copy.desktop.expandDialog,exact:true}).click();
  await expect(page.locator('.dialog-box')).toBeVisible();
  const input=page.locator('.input-row input');await input.fill('pet stop probe');await input.press('Enter');
  await expect.poll(()=>sentId).toBeTruthy();
  if(!wasClickThrough)await clickThroughToggle.click();
  await expect(clickThroughToggle).toHaveAttribute('aria-pressed','true');
  await page.getByRole('button',{name:copy.desktop.collapseDialog,exact:true}).click();
  await expect(page.locator('.dialog-box')).toBeHidden();
  const stop=page.locator('.desktop-pet-controls .pet-interrupt');
  await expect(stop).toHaveCount(1);await expect(stop).toBeVisible();
  await expect(stop).toHaveAttribute('data-pet-interactive',/.*/);
  await expect(stop).toHaveAttribute('aria-label',copy.desktopHandoff.stop);
  await expect.poll(async()=>{
   const box=await stop.boundingBox();if(!box)return false;
   return page.evaluate(({x,y})=>((window as any).__petRegions??[]).some((r:any)=>x/innerWidth>=r.x&&x/innerWidth<=r.x+r.width&&y/innerHeight>=r.y&&y/innerHeight<=r.y+r.height),{x:box.x+box.width/2,y:box.y+box.height/2});
  }).toBe(true);
  const stable=page.locator('.desktop-pet-controls .tb-framing');
  const origin=await stable.boundingBox();
  await page.mouse.move(1,1);
  await page.screenshot({path:info.outputPath('pet-handoff.png')});
  // An emergency handoff must work directly from an expanded explanation.
  await clickThroughToggle.hover();
  await page.locator('.tooltip-bubble .tooltip-help').click();
  await expect(page.locator('.tooltip-detail')).toHaveText(copy.desktop.clickThroughHint);
  await stop.click();
  await expect(stop).toHaveCount(0);
  await expect(page.locator('.tooltip-detail')).toHaveCount(0);
  await expect(clickThroughToggle).toHaveAttribute('aria-pressed','true');
  await expect.poll(()=>presence.at(-1)).toMatchObject({mode:'pet',observation:false});
  expect(presence.at(-1)?.liveWindow).toBeUndefined();
  await expect(page.getByRole('button',{name:copy.windowSession.off,exact:true})).toBeDisabled();
  expect(await stable.boundingBox()).toEqual(origin);
  await expect.poll(()=>interrupted).toEqual([sentId]);
 }finally{
  if(((await clickThroughToggle.getAttribute('aria-pressed'))==='true')!==wasClickThrough)await clickThroughToggle.click();
  releaseChat();await page.unroute(isChat);await page.unroute(isInterrupt);
 }
 expect(frames).toBe(0);
 expect(requests).toBe(0);
 await page.setViewportSize({width:320,height:440});
 await page.locator('.chat-page').evaluate(el=>{el.inert=true;});
 await page.getByRole('button',{name:copy.desktop.return,exact:true}).click();
 await page.locator('.chat-page').evaluate(el=>{el.inert=false;});
 await page.setViewportSize({width:1280,height:720});
 await expect(page.locator('html')).not.toHaveClass(/desktop-pet/);
 const after=await page.evaluate(()=>({lease:sessionStorage.getItem('momo.meeting-owner.v1'),canvases:document.querySelectorAll('.portrait-canvas').length}));
 expect(after).toEqual(before);
 await expect(page.locator('.chat-toolbar:not(.desktop-pet-controls)')).toBeVisible();
 await expect(proactive).toHaveAttribute('aria-pressed','false');
 await expect(tts).toHaveAttribute('aria-label',ttsLabel!);
 // Explicit switches survive leaving pet mode and a full renderer restart.
 await page.getByRole('button',{name:copy.desktop.enter,exact:true}).click();
 await page.setViewportSize({width:360,height:520});
 await page.getByRole('button',{name:copy.desktop.halfBody,exact:true}).click();
 await page.getByRole('button',{name:copy.desktop.expandDialog,exact:true}).click();
 const emergency=page.getByRole('button',{name:copy.desktopHandoff.stop,exact:true});
 await expect(emergency).toBeVisible();
 const draft=page.locator('.input-row input');
 await draft.fill('draft that must survive');
 await draft.press('Shift+Escape');
 await page.keyboard.down('Escape');await page.keyboard.down('Escape');await page.keyboard.up('Escape');
 await expect(emergency).toBeVisible();
 await page.keyboard.press('Escape');
 await expect(emergency).toHaveCount(0);
 await expect(draft).toHaveValue('draft that must survive');
 await expect.poll(()=>presence.at(-1)).toMatchObject({mode:'pet',observation:false});
 const priorVisit=presence.filter(x=>x.observation).at(-1)!;
 await page.getByRole('button',{name:copy.desktop.clickThrough,exact:true}).click();
 await page.getByRole('button',{name:copy.desktop.return,exact:true}).click();
 await page.reload();await page.setViewportSize({width:1280,height:720});
 await bootChat(page);
 await page.getByRole('button',{name:copy.desktop.enter,exact:true}).click();
 await page.setViewportSize({width:360,height:520});
 await expect(page.locator('.desktop-pet-controls').getByRole('button',{name:copy.performance.fullBody,exact:true})).toBeVisible();
 await expect(page.locator('.dialog-box')).toBeVisible();
 await expect(page.getByRole('button',{name:copy.desktop.clickThrough,exact:true})).toHaveAttribute('aria-pressed','true');
 await expect.poll(()=>page.evaluate(()=>(window as any).__petRegions?.length??0)).toBeGreaterThan(1);
 await page.mouse.move(1,1);await page.screenshot({path:info.outputPath('pet-restored.png')});
 await expect.poll(()=>presence.at(-1)).toMatchObject({mode:'pet',observation:true});
 await page.evaluate(signal=>(window as any).__handoff(signal),priorVisit);
 await expect(emergency).toBeVisible();
 const latest=presence.at(-1)!;
 await page.evaluate(signal=>(window as any).__handoff(signal),latest);
 await expect(emergency).toHaveCount(0);
 await expect.poll(()=>presence.at(-1)).toMatchObject({mode:'pet',observation:false});
 // Keep language cases independent even though the test API owns one state file.
 await page.evaluate(async()=>{const store=await import('/src/lib/store.ts');store.updateGeneral({petCloseUp:false,petDialogCollapsed:true,petClickThrough:false});await store.flushPendingState();});
});

test('pet mode and its return control work with desktop access declined',async({page,baseURL,request})=>{
 const saved=await readState(request);
 Object.assign((saved as any).settings.general,{lang:'zh',petClickThrough:false});
 await writeState(request,saved);
 await page.addInitScript(base=>{
   let state:{mode:'chat'|'pet';clickThrough:boolean}={mode:'chat',clickThrough:false};
   const listeners=new Set<(s:typeof state)=>void>();
   window.momoDesktop={
     getRuntime:async()=>({baseUrl:base,token:'isolated-pet-test'}),
     getWindowState:async()=>state,
     setWindowMode:async mode=>{state={mode,clickThrough:false};listeners.forEach(fn=>fn(state));return state;},
     onWindowStateChanged:fn=>{listeners.add(fn);return()=>listeners.delete(fn);},
   };
 },baseURL!);
 await page.route('**/api/extensions/activities',r=>r.fulfill({json:{enabled:{computer:false,browser:false,minecraft:false},supported:{computer:true,browser:true,minecraft:false}}}));
 await page.route('**/api/computer/access',r=>r.fulfill({json:{available:true,granted:false,blocked:[]}}));
 await page.route('**/api/computer/status',r=>r.fulfill({json:{desktopAllowed:true,desktopAccessGranted:false,proactive:true,reactions:true}}));
 const records: {mode: string; observation: boolean; revision: number}[] = [];
 const sideEffects: string[] = [];
 let missing: string[] = ['screen'];
 await page.route('**/api/computer/access/precheck', r => {
   expect(r.request().postDataJSON().operation).toBe('observe');
   return r.fulfill({json:{missing}});
 });
 await page.route('**/api/computer/desktop/presence', async r => {
   records.push(r.request().postDataJSON());
   await r.fulfill({json:{ok:true}});
 });
 page.on('request', r => {
   if (/\/api\/(computer\/(desktop\/frame|frames|start|access\/consent)|chat(?:$|\/screen-reaction))$/.test(new URL(r.url()).pathname)) sideEffects.push(r.url());
 });
 await bootChat(page);
 const enter = page.getByRole('button',{name:zh.desktop.enter,exact:true});
 const rail = page.locator('.desktop-pet-controls');
 const home = rail.getByRole('button',{name:zh.desktop.return,exact:true});
 // The same native pet can run with no camera grant.
 await enter.click();
 await page.getByRole('button',{name:zh.petObservation.companion,exact:true}).click();
 await expect(page.locator('html')).toHaveClass(/desktop-pet/);
 await expect.poll(()=>records.at(-1)).toMatchObject({mode:'pet',observation:false});
 await home.click();
 await expect(page.locator('html')).not.toHaveClass(/desktop-pet/);
 // Cancelling the screen-only system permission flow also enters as a companion.
 await enter.click();
 await page.getByRole('button',{name:zh.petObservation.allow,exact:true}).click();
 const prompt = page.getByRole('dialog',{name:zh.desktopAccess.requestTitle});
 await expect(prompt.getByText(zh.desktopAccess.screen,{exact:true})).toBeVisible();
 await expect(prompt.getByText(zh.desktopAccess.input,{exact:true})).toHaveCount(0);
 await expect(prompt.getByText(zh.desktopAccess.title,{exact:true})).toHaveCount(0);
 await prompt.getByRole('button',{name:zh.petObservation.companion,exact:true}).click();
 await expect(page.locator('html')).toHaveClass(/desktop-pet/);
 await expect.poll(()=>records.at(-1)).toMatchObject({mode:'pet',observation:false});
 await home.click();
 // A new explicit choice authorizes this visit only. The UI never captures or starts a turn.
 missing = [];
 await enter.click();
 await page.getByRole('button',{name:zh.petObservation.allow,exact:true}).click();
 await expect.poll(()=>records.at(-1)).toMatchObject({mode:'pet',observation:true});
 const granted = records.at(-1)!.revision;
 await page.reload();
 await expect.poll(()=>records.at(-1)).toMatchObject({mode:'chat',observation:false});
 expect(records.at(-1)!.revision).toBeGreaterThan(granted);
 expect(sideEffects).toEqual([]);
});
