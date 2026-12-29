import {test,expect,type Page} from '@playwright/test';
import {readFileSync} from 'node:fs';
import type {PhoneSnapshot, PhoneMessage} from '../src/services/phoneClient';
import {bootChat} from './helpers';
import {installImOffline} from './helpers/imOffline';
import {phoneEvents} from './phoneEvents';

test.use({reducedMotion:'reduce',serviceWorkers:'block',trace:'off',screenshot:'off',video:'off'});
const sample = JSON.parse(readFileSync(new URL('../../contracts/im.mock.json',import.meta.url),'utf8')).phone;
const message = (name:string,at:string):PhoneMessage =>
  ({id:name,direction:'in',speaker:name,speakerName:name,status:'received',text:name,at});

async function fixture(page:Page, lang:'zh'|'en'|'ja') {
  await installImOffline(page,lang);
  const phone:PhoneSnapshot = structuredClone(sample);
  const changes = await phoneEvents(page,phone);
  const app = phone.apps[0].id;
  const peer = phone.conversations[0].id;
  phone.messages = [message('Aster','2'),message('Sora','3')];
  phone.draft = {runId:'r',segmentId:'draft',text:'Old draft',phase:'typing'};
  await page.route('**/api/phone?**',route => {
    const params = new URL(route.request().url()).searchParams;
    const selected = params.get('peer') === peer && params.get('app') === app;
    return route.fulfill({json:{...phone,...changes.version,...(!selected && {messages:[],draft:null})}});
  });
  await bootChat(page);
  const view=page.locator('.phone-surface');
  await page.locator('.phone-toggle').click();
  await view.locator('[data-source=feishu]').click();
  await view.locator('.phone-conversation').first().click();
  await expect(view.locator('.phone-message p')).toHaveText(['Aster','Sora']);
  return {phone,changes,view};
}

for (const lang of ['zh','en','ja'] as const) for (const removeGroup of [false,true]) {
  test('scope shrinks · ' + (removeGroup ? 'remove group' : 'remove member') + ' · ' + lang, async ({page}) => {
    const {phone,changes,view} = await fixture(page,lang);
    const bubbles = view.locator('.phone-message p');
    await expect(view.locator('.phone-composer-field')).toHaveText('Old draft');
    phone.policyRevision!++;
    phone.apps[0].policyRevision = phone.policyRevision;
    phone.messages = removeGroup ? [] : [phone.messages[0]];
    if (removeGroup) phone.conversations.shift();
    phone.draft = null;
    await changes.changed('account');
    await expect(bubbles).toHaveText(removeGroup ? [] : ['Aster']);
    await expect(view.getByText('Old draft')).toHaveCount(0);
    await changes.changed('account');
    if (removeGroup) await expect(view.locator('.phone-conversation')).toHaveCount(phone.conversations.length);
    await expect(bubbles).toHaveText(removeGroup ? [] : ['Aster']);
  });
}

test('keep authorized pages on new mail but reject an old page racing a scope change', async ({page}) => {
  const {phone,changes,view} = await fixture(page,'en');
  const bubbles = view.locator('.phone-message p');
  phone.hasMore = true;
  phone.nextBefore = 2;
  let release!: () => void;
  const held = new Promise<void>(resolve => {release=resolve;});
  const policies:string[] = [];
  await page.route(url=>url.pathname==='/api/phone' && url.searchParams.has('before'),async route=>{
    const params = new URL(route.request().url()).searchParams;
    const cursor = params.get('before');
    const old = structuredClone({...phone,...changes.version,nextBefore:1,messages:[message(cursor==='2'?'Earlier':'Late',cursor==='2'?'1':'0')]});
    policies.push(params.get('policyRevision') ?? '');
    if(cursor==='1')await held;
    await route.fulfill({json:old});
  });
  await changes.changed('message');
  await view.locator('.phone-earlier').click();
  await expect(bubbles).toHaveText(['Earlier','Aster','Sora']);
  phone.messages.push(message('Latest','4'));
  await changes.changed('conversation');
  await expect(bubbles).toHaveText(['Earlier','Aster','Sora','Latest']);
  phone.messages[0] = {...phone.messages[0],text:'Aster updated'};
  await changes.changed('account');
  await expect(bubbles).toHaveText(['Earlier','Aster updated','Sora','Latest']);
  await view.locator('.phone-earlier').click();
  try {
    await expect.poll(()=>policies.length).toBe(2);
    expect(policies).toEqual([String(phone.policyRevision),String(phone.policyRevision)]);
    phone.messages = [message('Aster','2')];
    phone.policyRevision!++;
    phone.apps[0].policyRevision = phone.policyRevision;
    phone.hasMore = false;
    phone.nextBefore = null;
    await changes.changed('account');
    await expect(bubbles).toHaveText(['Aster']);
  } finally {release();}
  phone.messages.push(message('Current','5'));
  await changes.changed('delivery');
  await expect(bubbles).toHaveText(['Aster','Current']);
});
