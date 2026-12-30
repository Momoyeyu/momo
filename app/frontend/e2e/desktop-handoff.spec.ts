import {test, expect, type Page, type APIRequestContext} from './fixtures';
import type {Locator} from '@playwright/test';
import type {Lang,Settings} from '../src/lib/types';
import {bootChat, readState, waitForChatReady, useStateRestore, writeState} from './helpers';
import {zh} from '../src/i18n/zh';
import {en} from '../src/i18n/en';
import {ja} from '../src/i18n/ja';
import type {DesktopHandoff} from '../../contracts/runtime';

test.afterEach(useStateRestore());
test.use({reducedMotion:'reduce',serviceWorkers:'block',trace:'off',video:'off'});

type PetPage = {page:Page; request:APIRequestContext; baseURL?:string};
type Presence = DesktopHandoff & {observation:boolean};

async function pet({page,request,baseURL}:PetPage, lang:Lang) {
  const copy = {zh,en,ja}[lang];
  const saved = await readState(request);
  Object.assign((saved.settings as Settings).general, {
    lang, voiceMuted:true, musicMuted:true, sfxMuted:true, voiceInput:false, microphoneEnabled:false,
    petDialogCollapsed:false, petClickThrough:false, phonePresentation:'closed',
  });
  await writeState(request,saved);
  const presence: Presence[] = [];
  const returns: DesktopHandoff[] = [];
  await page.exposeFunction('testHandBack',(event:DesktopHandoff) => { returns.push(event); });
  await page.addInitScript(base => {
    type State = {mode:'chat'|'pet'; clickThrough:boolean};
    let state:State = {mode:'chat',clickThrough:false};
    const listeners = new Set<(next:State)=>void>();
    const probe = window as Window & {
      testHandBack?:(event:DesktopHandoff)=>Promise<void>;
      nativeHandoff?:(event:DesktopHandoff)=>void;
    };
    window.momoDesktop = {
      getRuntime:async () => ({baseUrl:base, token:'isolated-pet-probe'}),
      getWindowState:async () => state,
      setWindowMode:async mode => {
        state = {mode,clickThrough:false};
        listeners.forEach(listener => listener(state));
        return state;
      },
      onWindowStateChanged:listener => { listeners.add(listener); return () => listeners.delete(listener); },
      handBack:async event => probe.testHandBack!(event),
      onDesktopHandoff:listener => {
        probe.nativeHandoff=listener;
        return () => { delete probe.nativeHandoff; };
      },
    };
  },baseURL!);
  await page.route('**/api/extensions/activities',r=>r.fulfill({json:{enabled:{computer:true}}}));
  await page.route('**/api/computer/access',r=>r.fulfill({json:{available:true,granted:true,blocked:[]}}));
  await page.route('**/api/computer/access/system',r=>r.fulfill({json:{screenPermission:true,inputPermission:true}}));
  await page.route('**/api/computer/access/precheck',r=>r.fulfill({json:{missing:[]}}));
  await page.route('**/api/computer/desktop/presence',r=>{
    const event = r.request().postDataJSON();
    presence.push(event);
    return r.fulfill({json:event});
  });
  const button = (name:string) => page.getByRole('button',{name,exact:true});
  await bootChat(page);
  await button(copy.desktop.enter).click();
  await page.setViewportSize({width:240,height:320});
  const stop = button(copy.desktopHandoff.stop);
  await expect(stop).toBeVisible();
  await expect.poll(() => presence.at(-1)?.observation).toBe(true);
  return {
    stop, presence, returns, button, input:page.locator('.input-row input'), restore:page.locator('.input-row .held-draft'),
    fold:button(copy.desktop.collapseDialog), expand:button(copy.desktop.expandDialog),
    async leavePet() {
      await button(copy.desktop.return).click();
      await expect(page.locator('html')).not.toHaveClass(/desktop-pet/);
      await page.setViewportSize({width:1280,height:720});
    },
  };
}

async function hit(element:Locator) {
  await expect(element).toBeInViewport({ratio:0.99});
  await expect.poll(() => element.evaluate(el => {
    const box = el.getBoundingClientRect();
    return el.contains(document.elementFromPoint(box.x+box.width/2,box.y+box.height/2));
  })).toBe(true);
}

// Exercise the real editor, send queue and owner checks. Only the desktop
// bridge, delayed chat transport and permission responses are simulated.
for (const lang of ['zh','en','ja'] as const) {
  const copy = {zh,en,ja}[lang];
  test('take back once while correcting a pending command · '+lang,async({page,request,baseURL},info)=>{
    const {input,stop,returns,presence,restore,fold,expand,button,leavePet}=await pet({page,request,baseURL},lang);
    const sent:string[] = [], interrupted:string[] = [];
    const wait = Promise.withResolvers<void>();
    const stream = Promise.withResolvers<void>();
    const held = 'Keep the book open';
    const editing = 'I meant the second book';
    await page.route('**/api/chat',async route => {
      sent.push(route.request().postDataJSON().text);
      if (sent.length===1) await stream.promise;
      await route.fulfill({contentType:'text/event-stream',body:'data: {"t":"done"}\n\n'}).catch(()=>{});
    });
    await page.route('**/api/chat/interrupt',async route => {
      interrupted.push(route.request().postDataJSON().user);
      await wait.promise;
      await route.fulfill({status:204}).catch(()=>{});
    });
    try {
      await input.fill('Find the book');
      await input.press('Enter');
      await expect.poll(()=>sent).toEqual(['Find the book']);
      await input.fill(held);
      await input.press('Enter');
      await expect.poll(()=>interrupted).toEqual(['Find the book']);
      await input.fill(editing);
      await fold.click();
      await hit(stop);
      await page.keyboard.down('Escape');
      await page.keyboard.down('Escape');
      await page.keyboard.up('Escape');
      await expect(stop).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(stop).toHaveCount(0);
      await expect.poll(()=>returns.length).toBe(1);
      await expect.poll(()=>presence.at(-1)?.observation).toBe(false);
      const notice=copy.chat.restoreDraft.replace('{count}','1');
      await expect(expand).toHaveAttribute('aria-description',notice);
      await hit(expand);
      await page.mouse.move(1,1);
      await page.screenshot({path:info.outputPath('folded.png')});
      wait.resolve();
      stream.resolve();
      await expand.click();
      await expect(input).toHaveValue(editing);
      await expect(restore).toHaveAccessibleName(notice);
      await hit(restore);
      await restore.focus();
      await page.keyboard.down('Enter');
      await expect(input).toBeFocused();
      await expect(input).toHaveValue(held);
      await page.keyboard.down('Enter');
      await page.keyboard.up('Enter');
      await page.screenshot({path:info.outputPath('recovered.png')});
      await expect(input).toHaveValue(held);
      await input.dispatchEvent('keydown',{key:'Enter',isComposing:true});
      await input.dispatchEvent('keydown',{key:'Enter',keyCode:229});
      await expect(input).toHaveValue(held);
      await leavePet();
      await button(copy.chat.backlog).click();
      await expect(page.locator('.chat-page')).toHaveCount(0);
      await button(copy.common.backChat).click();
      await waitForChatReady(page);
      await page.screenshot({path:info.outputPath('back-to-chat.png')});
      await expect(input).toHaveValue(held);
      await input.fill('editing after a correction');
      await page.locator('[data-intro=chat-settings]').click();
      await expect(page.locator('.chat-page')).toHaveCount(0);
      await page.locator('[data-intro=settings-back]').click();
      await waitForChatReady(page);
      await expect(input).toHaveValue('editing after a correction');
      expect(sent).toEqual(['Find the book']);
      const stored = await page.evaluate(()=>JSON.stringify([localStorage,sessionStorage]));
      for (const draft of [held,editing,'editing after a correction']) expect(stored).not.toContain(draft);
      await input.fill('');
      await restore.click();
      await expect(input).toHaveValue(editing);
      await expect(restore).toHaveCount(0);
      await input.press('Enter');
      await expect.poll(()=>sent.at(-1)).toBe(editing);
      expect(sent).toEqual(['Find the book',editing]);
      expect(returns).toHaveLength(1);
      // A late native receipt from the previous visit must not take away
      // a newer visit, even if both belong to the very same meeting.
      await button(copy.desktop.enter).click();
      await page.setViewportSize({width:320,height:440});
      await expect(stop).toBeVisible();
      await expect.poll(()=>presence.at(-1)?.observation).toBe(true);
      const latest=presence.at(-1)!;
      expect(latest.leaseId).toBe(returns[0].leaseId);
      expect(latest.revision).not.toBe(returns[0].revision);
      await page.evaluate(visit=>{
        const probe = window as Window & {nativeHandoff?:(event:DesktopHandoff)=>void};
        probe.nativeHandoff!(visit);
      },returns[0]);
      await expect(stop).toBeVisible();
      await stop.click();
      await expect.poll(()=>returns).toHaveLength(2);
      expect(returns[1]).toEqual({leaseId:latest.leaseId,revision:latest.revision});
      expect(sent).toEqual(['Find the book',editing]);
    } finally {
      wait.resolve();
      stream.resolve();
    }
  });
}

test('expired desktop access never leaves the pet toolbar in the keyboard order', async({page,request,baseURL},info)=>{
  let expired=false,leases=0;
  await page.route('**/api/meeting/**',r=>{
    const action=new URL(r.request().url()).pathname.split('/').at(-1);
    if(action==='leave')return r.fulfill({status:204});
    if(action==='enter')leases++;
    if(action==='heartbeat' && expired)return r.fulfill({status:409,json:{detail:'Activation lease expired'}});
    return r.fulfill({json:{leaseId:'mock-'+leases,epoch:leases,expiresIn:4,activation:'active'}});
  });
  const {input} = await pet({page,request,baseURL},'en');
  await input.fill('belongs only to first visit');
  expired=true;
  const gate=page.locator('.meeting-gate');
  await expect(gate.getByRole('alert')).toBeVisible();
  await expect(gate.getByRole('button').first()).toBeFocused();
  const escaped=[];
  for(let i=0;i<10;i++){
    await page.keyboard.press('Tab');
    if(await page.locator('#desktop-controls-host :focus').count())escaped.push(i);
  }
  await page.screenshot({path:info.outputPath('waiting.png')});
  expect(escaped).toEqual([]);
  await expect(page.locator('.tooltip-bubble')).toHaveCount(0);
  expired=false;
  await gate.getByRole('button').first().click();
  await waitForChatReady(page);
  expect(leases).toBe(2);
  await expect(input).toHaveValue('');
  await expect(page.locator('.held-draft,.pet-interrupt')).toHaveCount(0);
});

test('returning to the same meeting retains a pending attachment, leaving releases it', async({page})=>{
  // An actual page transition unmounts Chat. The server finishes reading the
  // synthetic file on the History page, after the editor has disappeared.
  const pending = Promise.withResolvers<void>();
  const deleted:string[]=[];
  let uploads=0, sent=0, leases=0;
  await page.route('**/api/meeting/**',route=>{
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/leave')) return route.fulfill({status:204});
    if (path.endsWith('/enter')) leases++;
    return route.fulfill({json:{leaseId:'attachment-'+leases,epoch:leases,expiresIn:60,activation:'active'}});
  });
  await page.route('**/api/state',async route=>{
    if(route.request().method()!=='GET')return route.fulfill({status:204});
    const data=await(await route.fetch()).json();
    Object.assign(data.settings.general,{lang:'en',voiceMuted:true,sfxMuted:true,musicMuted:true,microphoneEnabled:false,phonePresentation:'closed'});
    data.settings.llm.vision=true;
    return route.fulfill({json:data});
  });
  await page.route('**/api/vision/images',async route=>{
    uploads++;
    await pending.promise;
    await route.fulfill({json:{id:'temp-picture',width:8,height:4,mime:'image/png'}}).catch(()=>{});
  });
  await page.route('**/api/vision/images/*',route=>{
    if(route.request().method()==='DELETE')deleted.push(new URL(route.request().url()).pathname);
    return route.fulfill({status:204});
  });
  await page.route('**/api/chat',route=>{sent++;return route.fulfill({status:409});});
  await bootChat(page);
  const input=page.locator('.input-row input');
  const image=page.locator('.image-draft');
  const caption='A note for this picture';
  try {
    await input.fill(caption);
    await input.evaluate(el=>{
      const canvas=document.createElement('canvas');
      canvas.width=8;canvas.height=4;
      const bytes=Uint8Array.from(atob(canvas.toDataURL().split(',')[1]),c=>c.charCodeAt(0));
      const clipboardData=new DataTransfer();
      clipboardData.items.add(new File([bytes],'paper.png',{type:'image/png'}));
      el.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData}));
    });
    await expect.poll(()=>uploads).toBe(1);
    await expect(image).toBeVisible();
    await expect(page.locator('.input-row .send-btn')).toBeDisabled();
    await page.locator('.tb-backlog').click();
    await expect(page.locator('.chat-page')).toHaveCount(0);
    pending.resolve();
    await page.getByRole('button',{name:en.common.backChat}).click();
    await waitForChatReady(page);
    await expect(input).toHaveValue(caption);
    await expect(image).toBeVisible();
    await expect(page.locator('.input-row .send-btn')).toBeEnabled();
    expect([uploads,deleted.length,sent]).toEqual([1,0,0]);
    await page.locator('[data-intro=chat-back]').click();
    await expect(page.locator('.title-screen')).toBeVisible();
    await expect.poll(()=>deleted).toEqual(['/api/vision/images/temp-picture']);
    await bootChat(page);
    expect(leases).toBe(2);
    await expect(input).toHaveValue('');
    await expect(image).toHaveCount(0);
    expect([uploads,deleted.length,sent]).toEqual([1,1,0]);
  } finally { pending.resolve(); }
});

for (const gesture of ['hold enter','double click','release pointer','release space'] as const) {
  test('a gesture started on Stop never sends the pending correction · '+gesture,
    async({page,request,baseURL})=>{
      const {input,leavePet}=await pet({page,request,baseURL},'zh');
      const control=page.locator('.input-row .send-btn');
      const sent:string[]=[];
      const stops:string[]=[];
      const suspended=Promise.withResolvers<void>();
      await page.route('**/api/chat',async route=>{
        sent.push(route.request().postDataJSON().text);
        if (sent.length===1) await suspended.promise;
        await route.fulfill({contentType:'text/event-stream',body:'data: {"t":"done"}\n\n'}).catch(()=>{});
      });
      await page.route('**/api/chat/interrupt',route=>{
        stops.push(route.request().postDataJSON().user);
        return route.fulfill({status:204});
      });
      const correction='等一下，先别发。';
      try {
        await input.fill('查一下进度。');
        await input.press('Enter');
        await expect.poll(()=>sent.length).toBe(1);
        await expect(control).toHaveAccessibleName(zh.chat.stop);
        await input.fill(correction);
        await control.focus();
        if (gesture==='hold enter') {
          await page.keyboard.down('Enter');
          await expect(control).toHaveAccessibleName(zh.chat.send);
          await page.keyboard.down('Enter');
          await page.keyboard.up('Enter');
        } else if (gesture==='double click') {
          await control.dblclick({delay:55});
        } else {
          if (gesture==='release pointer') {
            await hit(control);
            await control.hover({position:{x:5,y:14}});
            await page.mouse.down();
          } else await page.keyboard.down('Space');
          suspended.resolve();
          await expect(control).toHaveAccessibleName(zh.chat.send);
          if (gesture==='release pointer') await page.mouse.up();
          else await page.keyboard.up('Space');
        }
        if (gesture==='hold enter' || gesture==='double click')
          await expect.poll(()=>stops).toEqual(['查一下进度。']);
        suspended.resolve();
        await expect(control).toHaveAccessibleName(zh.chat.send);
        expect.soft(await input.inputValue()).toBe(correction);
        if (gesture==='hold enter') await expect(input).toBeFocused();
        await leavePet();
        await expect(input).toHaveValue(correction);
        expect(sent).toEqual(['查一下进度。']);
        expect(stops).toEqual(gesture.startsWith('release') ? [] : ['查一下进度。']);
        await control.press('Enter');
        await expect.poll(()=>sent).toEqual(['查一下进度。',correction]);
      } finally { suspended.resolve(); }
    });
}
