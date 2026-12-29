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
