import type {Locator} from '@playwright/test';
import {test,expect} from './fixtures';
import {mockEnabledMod} from './mod-fixtures';
import {gotoRoute} from './helpers';
import {defaults} from '../src/lib/settingsSchema';
import {en} from '../src/i18n/en';
import {ja} from '../src/i18n/ja';
import {zh} from '../src/i18n/zh';

// The arrow rotates outside its untransformed box. Measure the painted edge.
async function checkDisclosure(button:Locator) {
  const inset=await button.evaluate(el=>{
    const box=el.getBoundingClientRect();
    const text=document.createRange();
    text.selectNodeContents(el.firstChild!);
    const label=text.getBoundingClientRect();
    const arrow=el.querySelector('i')!.getBoundingClientRect();
    return [label.left-box.left,arrow.left-label.right,box.right-arrow.right];
  });
  expect(Math.min(...inset)).toBeGreaterThanOrEqual(7);
}

async function checkFocus(button:Locator) {
  await expect(button).toBeFocused();
  expect(await button.evaluate(el=>{
    const b=el.getBoundingClientRect(),p=el.closest('.social-pane')!.getBoundingClientRect();
    const style=getComputedStyle(el);
    const outline=parseFloat(style.outlineWidth)+parseFloat(style.outlineOffset);
    return el.matches(':focus-visible')&&style.outlineStyle!=='none'&&
      Math.min(b.left-p.left,p.right-b.right,b.top-p.top,p.bottom-b.bottom)>=outline;
  })).toBe(true);
}

for(const lang of ['zh','en','ja'] as const) {
  test(`QQ tabs preserve room to read, expand and focus in ${lang}`,async({page},info)=>{
    const copy={zh,en,ja}[lang];
    const state=defaults();
    Object.assign(state.settings.general,{lang,voiceInput:false,musicMuted:true,sfxMuted:true});
    await page.emulateMedia({reducedMotion:'reduce'});
    await page.route('**/api/state',r=>r.fulfill({json:state}));
    await page.route('**/api/intro',r=>r.fulfill({json:{phase:'completed',configurationValid:true}}));
    await mockEnabledMod(page,'QQ');
    const writes:string[]=[];
    await page.route(/\/api\/social\/accounts\/qq(?:\/owner)?$/,r=>{writes.push(r.request().method());return r.abort();});
    await page.route('**/api/social/accounts',r=>r.fulfill({json:{providers:[],accounts:[{
      provider:'qq',accountId:'demo',enabled:false,status:'disabled',policyRevision:1,
      permissions:{groups:true,proactive:true},allowlistEnabled:true,allowlist:[],groupAllowlist:[],
      proactivePolicy:{recipientIds:Array.from({length:7},(_,i)=>String(i+20000)),minIntervalSeconds:86400},
    }]}}));
    // An inert square PNG stands in for the rotating login image.
    const dataUrl='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    await page.route('**/api/social/accounts/qq/runtime',r=>r.fulfill({json:{
      provider:'qq',status:'qr_pending',connected:false,running:true,executorQuiescent:false,
      actualSelfId:null,attemptId:'demo',qr:{dataUrl,expiresAt:Date.now()+120000},
    }}));
    const peerName='MorningGlory_'.repeat(8);
    await page.route('**/api/social/accounts/qq/records',r=>r.fulfill({json:{records:[
      {commandId:'demo',action:'message.send',peerName,status:'closed_unknown'},
      ...Array.from({length:10},(_,i)=>({commandId:'entry-'+i,action:'contacts.list',status:'completed'})),
    ]}}));
    await gotoRoute(page,'settings');
    await page.evaluate(()=>document.documentElement.classList.add('desktop-shell'));
    await page.locator('[aria-controls=config-customize]').click();
    await page.getByRole('button',{name:copy.modManager.manageLibrary,exact:true}).click();
    await page.getByRole('button',{name:copy.modManager.configureName.replace('{name}','QQ'),exact:true}).click();
    for(const width of [640,427]){
      await page.setViewportSize({width,height:Math.round(width*9/16)});
      const image=page.locator('.qq-login-visual img'),expiry=page.locator('.qq-login-expiry');
      await expect(image).toBeInViewport({ratio:1});
      await expect(expiry).toBeInViewport({ratio:1});
      const code=(await image.boundingBox())!;
      expect(code.y+code.height).toBeLessThan((await expiry.boundingBox())!.y);
      await expect(page.locator('.qq-login-content .config-action')).toBeInViewport({ratio:1});
    }
    const owner=page.getByRole('textbox',{name:copy.social.myQQ,exact:true});
    await owner.fill('12345');
    await owner.press('Tab');
    await checkFocus(page.getByRole('button',{name:copy.common.save,exact:true}));
    await page.getByRole('tab',{name:copy.social.tabs.permissions,exact:true}).click();
    const pane=page.locator('#social-panel-permissions');
    const more=pane.getByRole('button',{name:copy.social.more,exact:true});
    // 640 and 427 CSS pixels approximate 150% scaling of 960 and 640 wide windows.
    for(const width of [1280,960,640,427]){
      await page.setViewportSize({width,height:Math.round(width*9/16)});
      await pane.evaluate(el=>{el.scrollTop=0;});
      if(width>=960)await expect(more).toBeInViewport({ratio:1});
      await more.hover();
      await checkDisclosure(more);
      await more.click();
      await expect(more).toHaveAttribute('aria-expanded','true');
      await checkDisclosure(more);
      await expect(more).toBeInViewport({ratio:1});
      if(width===1280)await expect(pane.locator('.qq-people .qq-options')).toBeInViewport({ratio:1});
      await expect(pane.getByRole('switch',{name:copy.social.permissions.friendRequests})).toBeInViewport({ratio:1});
      expect(await pane.evaluate(el=>{
        const bottom=el.getBoundingClientRect().bottom;
        return Array.from(el.querySelectorAll('[role=switch]')).every(control=>{
          const rect=control.getBoundingClientRect();
          return rect.top>=bottom||rect.bottom<=bottom;
        });
      })).toBe(true);
      if(width>=960)await expect(pane.getByRole('switch',{name:copy.social.permissions.proactive})).toBeInViewport({ratio:1});
      await more.press('Tab');
      await page.keyboard.press('Shift+Tab');
      await checkFocus(more);
      await page.screenshot({path:info.outputPath(`expanded-${width}.png`)});
      const xs=await pane.locator('.social-contact-add input').evaluateAll(inputs=>inputs.map(i=>i.getBoundingClientRect().left));
      expect(xs).toHaveLength(3);
      expect(Math.max(...xs)-Math.min(...xs)).toBeLessThan(1);
      const labels=await pane.locator('.sel-face > span:first-child').evaluateAll(elements=>elements.map(e=>e.scrollWidth-e.clientWidth));
      expect(labels).toHaveLength(4);
      expect(Math.max(...labels)).toBeLessThanOrEqual(1);
      const next=pane.getByRole('button',{name:copy.common.nextPage,exact:true});
      const box=(await next.boundingBox())!;
      expect(Math.min(box.width,box.height)).toBeGreaterThanOrEqual(24);
      await more.press('Space');
      await expect(more).toHaveAttribute('aria-expanded','false');
      await expect(pane.getByRole('switch')).toHaveCount(0);
    }
    await page.getByRole('tab',{name:copy.social.tabs.records,exact:true}).click();
    const records=page.locator('#social-panel-records');
    await expect(records.locator('strong').first()).toContainText(peerName);
    await expect(records.locator('.social-record-top span').first()).toHaveText(copy.social.delivery.closed_unknown);
    expect(await records.evaluate(e=>e.scrollWidth-e.clientWidth)).toBeLessThanOrEqual(1);
    await page.keyboard.press('Tab');
    await expect(records).toBeFocused();
    await page.keyboard.press('End');
    await expect(records.getByText('entry-9',{exact:true})).toBeInViewport({ratio:1});
    expect(writes).toEqual([]);
  });
}
