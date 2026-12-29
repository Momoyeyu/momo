import {test, expect} from '@playwright/test';
import {bootChat} from './helpers';
import {installImOffline} from './helpers/imOffline';
import {zh} from '../src/i18n/zh';
import {en} from '../src/i18n/en';
import {ja} from '../src/i18n/ja';

test.use({reducedMotion:'reduce', serviceWorkers:'block', trace:'off', screenshot:'off', video:'off'});

const apps = [
  {id:'momo-qq', provider:'qq', name:'QQ', enabled:true, pending:0},
  {id:'momo-feishu', provider:'feishu', name:'飞书', enabled:true, pending:1},
  {id:'test-text', provider:'text', name:'Text', enabled:true, pending:0},
  {id:'off', provider:'off', name:'Off', enabled:false, pending:0},
];

for (const lang of ['zh','en','ja'] as const) {
  test('offline phone · independent text channels and QQ · ' + lang, async ({page}, info) => {
    await installImOffline(page,lang);
    const copy = {zh,en,ja}[lang];
    await page.route('**/api/phone?**', route => {
      const query = new URL(route.request().url()).searchParams;
      const app = query.get('app');
      const group = query.get('peer') === 'g1';
      const source = apps.find(row => row.id === app)?.provider ?? '';
      return route.fulfill({json:{
        streamId:'test',revision:0,apps,accountKey:source+':app1:t1',pending:1,
        conversations:source ? [
          {id:'g1',name:source === 'feishu' ? 'Café · 週末' : 'Club',kind:'group',pending:1,preview:'今天见到什么了？'},
          {id:'dm9',name:'Lin',kind:'private',pending:0,preview:'Good morning'},
        ] : [],
        messages:group ? [
          {id:'m1',direction:'in',status:'received',speaker:'u1',speakerName:'Lin',at:'0',text:'今天见到什么了？'},
          {id:'m2',direction:'out',status:'accepted',speaker:'bot1',at:'1',text:source+' · A blue butterfly.'},
          {id:'m3',direction:'out',status:'unknown',speaker:'bot1',at:'2',text:'…'},
        ] : [],
        operations:[],hasMore:false,nextBefore:null,activity:null,
      }});
    });
    await bootChat(page);
    await page.locator('.phone-toggle').click();
    const phone = page.locator('.phone-surface');
    await expect(phone.locator('.phone-app')).toHaveText([
      copy.phone.notebook,copy.phone.clock,'QQ',copy.social.providers.feishu,'Text',
    ]);
    await phone.screenshot({path:info.outputPath('apps-'+lang+'.png')});
    await phone.locator('[data-app="momo-feishu"]').click();
    await expect(phone.locator('.phone-app-title')).toHaveText(copy.social.providers.feishu);
    await phone.getByText('Café · 週末').click();
    await expect(phone.locator('.phone-channel-heading small')).toHaveText(copy.social.providers.feishu);
    await expect(phone.locator('.phone-message.out p').first()).toHaveText('feishu · A blue butterfly.');
    const receipts = phone.locator('.phone-message.out small');
    await expect(receipts.first()).toContainText(copy.social.delivery.accepted);
    await expect(receipts.last()).toContainText(copy.social.delivery.unknown);
    await expect(phone.locator('audio,img,.phone-message button')).toHaveCount(0);
    await phone.screenshot({path:info.outputPath('thread-'+lang+'.png')});
    await phone.locator('.phone-home-bar').click();
    await phone.locator('[data-app="test-text"]').click();
    await phone.getByText('Club').click();
    await expect(phone.locator('.phone-message.out p').first()).toHaveText('text · A blue butterfly.');
    await expect(phone.getByText('feishu · A blue butterfly.')).toHaveCount(0);
    await phone.locator('.phone-home-bar').click();
    await phone.locator('[data-app="momo-qq"]').click();
    await expect(phone.locator('.phone-app-title')).toHaveText('QQ');
    await expect(phone.locator('.phone-message')).toHaveCount(0);
  });
}

test('the first unread thread stays visible and compact windows keep both return controls', async ({page}, info) => {
  await installImOffline(page,'en');
  await page.setViewportSize({width:960,height:540});
  await page.route('**/api/phone?**', route => {
    const selected = new URL(route.request().url()).searchParams.has('peer');
    return route.fulfill({json:{
      streamId:'test',revision:0,apps:apps.slice(0,1),accountKey:'test',pending:1,
      conversations:Array.from({length:14},(_,i) => ({
        id:'chat-'+i, name:'Conversation '+i, kind:'private', pending:i === 0 ? 1 : 0, preview:'Hello!',
      })),
      messages:selected ? [{id:'in',direction:'in',speaker:'Lin',text:'Hello!',at:'0',status:'received'}] : [],
      operations:[],hasMore:false,nextBefore:null,activity:null,
    }});
  });
  await bootChat(page);
  await page.evaluate(() => document.documentElement.classList.add('desktop-shell'));
  await page.locator('.phone-toggle').click();
  await page.locator('[data-app="momo-qq"]').click();
  const first = page.locator('.phone-conversation').first();
  const scroll = page.locator('.phone-scroll');
  await expect(first).toBeInViewport({ratio:0.9});
  await expect(first.locator('.phone-dot')).toBeVisible();
  await first.click();
  await expect(page.locator('.phone-message')).toHaveCount(1);
  await page.setViewportSize({width:427,height:240});
  await page.screenshot({path:info.outputPath('compact.png')});
  const metrics = await page.evaluate(() => Object.fromEntries(
    ['.app-stage','.phone-surface','.phone-scroll','.phone-home-bar','.dialog-reopen'].map(selector => {
      const node = document.querySelector(selector)!;
      const box = node.getBoundingClientRect();
      const target = document.elementFromPoint(box.left+box.width/2,box.top+box.height/2);
      return [selector,[box.x,box.y,box.width,box.height,target?.getAttribute('class')]];
    })));
  expect((await scroll.boundingBox())!.height,JSON.stringify(metrics)).toBeGreaterThanOrEqual(56);
  await page.locator('.phone-home-bar').click({timeout:2500});
  await expect(page.locator('.phone-home')).toBeVisible();
  await page.locator('.dialog-reopen').click({timeout:2500});
  await expect(page.locator('.phone-toggle')).toHaveAttribute('aria-expanded','false');
});

for (const lang of ['zh','en','ja'] as const) {
  test('two bot slots, named topics, keyboard and unsupported content · '+lang,async ({page},info) => {
    await installImOffline(page,lang);
    await page.setViewportSize({width:640,height:360});
    const copy = {zh,en,ja}[lang];
    const kinds = ['audio','image','video','file','sticker','unknown'] as const;
    const slots = ['纸飞机','月亮船'].map((name,index) => ({
      id:'tile-'+index, provider:'feishu', name:'飞书 · '+name, enabled:true, pending:0,
      accountId:'opaque-slot-'+index,policyRevision:3,status:index ? 'attention_required' : 'connected',
    }));
    await page.route('**/api/phone?**',route => {
      const query = new URL(route.request().url()).searchParams;
      const tile = slots.find(row=>row.id===query.get('app'));
      const peer = query.get('peer');
      return route.fulfill({json:{
        streamId:'dual',revision:1,apps:slots,accountKey:tile?.accountId ?? '',policyRevision:tile?.policyRevision,
        conversations:['•• R7','•• B4'].map((topic,i) => ({
          id:'chat-'+i,name:'Design Club',topic,kind:'group',pending:0,preview:'Hello',
        })),
        messages:!peer ? [] : kinds.map((contentType,index)=>({
          id:'in-'+index,direction:'in',status:'unsupported',speaker:'hidden',speakerName:'Rin',
          contentType:contentType === 'unknown' ? 'vendor:unmapped' : contentType,text:'',at:String(index),
        })),
        pending:0,operations:[],hasMore:false,nextBefore:null,activity:null,
      }});
    });
    await bootChat(page);
    await page.locator('.phone-toggle').click();
    const phone = page.locator('.phone-surface');
    const tiles = phone.locator('[data-source=feishu]');
    await expect(tiles.first()).toContainText('纸飞机');
    await expect(tiles.last()).toContainText('月亮船');
    await expect(tiles.last()).toHaveAttribute('aria-description',copy.im.attention_required);
    await phone.screenshot({path:info.outputPath('slots-'+lang+'.png')});
    await tiles.first().press('Enter');
    const back = phone.locator('.phone-app-header .phone-nav');
    await expect(back).toBeFocused();
    const rows = phone.locator('.phone-conversation');
    await expect(rows.first()).toContainText('•• R7');
    await expect(rows.last()).toContainText('•• B4');
    await phone.screenshot({path:info.outputPath('topics-'+lang+'.png')});
    await page.keyboard.press('Tab');
    const focus = await page.evaluate(() => [document.activeElement?.tagName,document.activeElement?.className]);
    await expect(rows.first(),JSON.stringify(focus)).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(back).toBeFocused();
    await expect(phone.locator('.phone-channel-heading')).toContainText('纸飞机');
    await expect(phone.locator('.phone-channel-heading')).toContainText('•• R7');
    await expect(phone.locator('.phone-message p')).toHaveText(kinds.map(kind=>copy.messageKind[kind]));
    await expect(phone.locator('audio,img,.phone-message button')).toHaveCount(0);
    await expect(phone).not.toContainText(/opaque-slot-|vendor:unmapped/);
    await phone.screenshot({path:info.outputPath('types-'+lang+'.png')});
    await back.press('Enter');
    await expect(rows.first()).toBeFocused();
    await rows.last().press('Enter');
    await expect(phone.locator('.phone-channel-heading')).toContainText('•• B4');
    await phone.locator('.phone-home-bar').click();
    await tiles.last().click();
    await expect(phone.locator('.phone-app-title')).toContainText('月亮船');
    await expect(phone.locator('.phone-operation')).toHaveText(copy.im.attention_required);
  });
}

for (const lang of ['zh','en','ja'] as const) {
  test('stable slots, distinct topics and typed previews without interpreting literal text · '+lang,async({page},info) => {
    await installImOffline(page,lang);
    const copy = {zh,en,ja}[lang];
    const tiles = [2,3].map(slotNumber=>({
      slotNumber,accountLabel:'••••bot',provider:'feishu',name:'Feishu',pending:0,enabled:true,status:'connected',
      id:'tile-'+slotNumber,accountId:'hidden-'+slotNumber,policyRevision:6,
    }));
    const rows = [
      {id:'r1',topic:'••K73C9P',preview:'Hi'},
      {id:'r2',topic:'••F82A9P',preview:'Hi'},
      {id:'r3',preview:'[image]'},
      {id:'r4',preview:'',previewContentType:'image'},
      {id:'r5',preview:'',previewContentType:'audio'},
      {id:'r6',preview:'',previewContentType:'vendor.unknown'},
    ].map(row=>({name:'Club',kind:'group',pending:0,...row}));
    await page.route('**/api/phone?**',route => {
      const query = new URL(route.request().url()).searchParams;
      const tile = tiles.find(row=>row.id===query.get('app'));
      return route.fulfill({json:{
        streamId:'slots',revision:1,apps:tiles,accountKey:tile?.accountId ?? '',policyRevision:tile?.policyRevision,
        conversations:rows,messages:[],operations:[],hasMore:false,nextBefore:null,activity:null,
      }});
    });
    await bootChat(page);
    await page.setViewportSize({width:960,height:540});
    await page.locator('.phone-toggle').click();
    const phone = page.locator('.phone-surface');
    const label = copy.social.providers.feishu+' 2 · ••••bot';
    const channels = phone.locator('[data-source=feishu]');
    await expect(channels).toHaveText([label,copy.social.providers.feishu+' 3 · ••••bot']);
    await expect(channels.first()).toHaveAccessibleName(label);
    await page.evaluate(() => document.documentElement.classList.add('desktop-shell'));
    for (const width of [1280,1152,960,768,640,512,480,427]) {
      await page.setViewportSize({width,height:Math.round(width*9/16)});
      await page.evaluate(() => document.fonts.ready.then(() => null));
      for (const tile of await channels.all()) {
        await tile.focus();
        await tile.scrollIntoViewIfNeeded();
        const visible = await tile.evaluate(button => {
          const label = button.lastElementChild!;
          const words = document.createTreeWalker(label,NodeFilter.SHOW_TEXT);
          let suffix: Node | null = null;
          for (let node = words.nextNode(); node; node = words.nextNode()) {
            if (node.textContent?.endsWith('bot')) suffix = node;
          }
          if (!suffix) return false;
          const range = document.createRange();
          range.setStart(suffix,suffix.textContent!.length-3);
          range.setEnd(suffix,suffix.textContent!.length);
          const tail = range.getBoundingClientRect();
          const box = label.getBoundingClientRect();
          const clip = button.closest('.phone-home')!.getBoundingClientRect();
          return tail.top>=clip.top-1 && tail.bottom<=clip.bottom+1 && tail.width>0 && tail.height>0 && tail.top>=box.top-1 && tail.bottom<=box.bottom+1
            && tail.left>=box.left-1 && tail.right<=box.right+1 && label.scrollHeight <= label.clientHeight+1;
        });
        expect(visible,lang+' at '+width+'px · clipped account hint').toBe(true);
      }
      if ([960,640,427].includes(width)) await page.screenshot({path:info.outputPath('labels-'+lang+'-'+width+'.png')});
    }
    await page.setViewportSize({width:960,height:540});
    await channels.first().click();
    const conversations = phone.locator('.phone-conversation');
    await expect(conversations.locator('span')).toHaveText(['Hi','Hi','[image]',copy.messageKind.image,
      copy.messageKind.audio,copy.messageKind.unknown]);
    await expect(conversations.locator('.phone-topic')).toHaveText(rows.slice(0,2).map(r=>copy.im.topic+' · '+r.topic));
    await phone.screenshot({path:info.outputPath('previews-'+lang+'.png')});
    for (let i=0;i<2;i++) {
      await conversations.nth(i).press('Enter');
      await expect(phone.locator('.phone-account-label')).toHaveText(label);
      await expect(phone.locator('.phone-channel-heading .phone-topic')).toHaveText(rows[i].topic!);
      await phone.locator('.phone-app-header .phone-nav').press('Enter');
    }
    await expect(phone).not.toContainText(/hidden-|vendor\.unknown/);
  });
}
