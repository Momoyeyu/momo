import {randomUUID} from 'node:crypto';
import {test,expect,type Page,type Locator} from '@playwright/test';
import {installImOffline} from './helpers/imOffline';
import {installImAccounts} from './helpers/imAccounts';
import {gotoRoute} from './helpers';
import {zh,type Dict} from '../src/i18n/zh';
import {en} from '../src/i18n/en';
import {ja} from '../src/i18n/ja';

test.use({reducedMotion:'reduce',serviceWorkers:'block',trace:'off',screenshot:'off',video:'off'});

const button = (root:Page|Locator,name:string) => root.getByRole('button',{name,exact:true});
const tab = (root:Locator,name:string) => root.getByRole('tab',{name,exact:true});
const input = (root:Locator,name:string) => root.getByLabel(name,{exact:true});
async function open(page:Page,copy:Dict, name=copy.social.providers.feishu) {
  await gotoRoute(page,'settings');
  await page.locator('[aria-controls=config-customize]').click();
  await button(page,copy.modManager.manageLibrary).click();
  await button(page,copy.modManager.configureName.replace('{name}',name)).click();
  const sheet = page.locator('.social-modal');
  await expect(sheet.getByRole('tablist')).toBeVisible();
  return sheet;
}

for (const lang of ['zh','en','ja'] as const) {
  const copy = {zh,en,ja}[lang];
  const {im,social,common} = copy;
  test('offline IM · register, link locally, connect and clear · '+lang, async ({page},info) => {
    await installImOffline(page,lang);
    const {accounts,calls} = await installImAccounts(page,{configured:false});
    const sheet = await open(page,copy);
    await expect(sheet.locator('.qq-login,.qq-owner,.qq-more')).toHaveCount(0);
    await expect(sheet.locator('input[type=password]')).toHaveCount(1);
    await page.screenshot({path:info.outputPath('setup-'+lang+'.png')});
    await button(sheet,im.guide).click();
    await expect(sheet.getByText('im.message.receive_v1',{exact:true})).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(sheet.getByText('im.message.receive_v1',{exact:true})).toHaveCount(0);
    const key = randomUUID();
    let outside = false;
    page.on('console', message => {if (message.text().includes(key)) outside = true;});
    page.on('request', request => {
      if (request.url().includes(key) || (!request.url().endsWith('/feishu/credentials') &&
          request.postData()?.includes(key))) outside = true;
    });
    await input(sheet,im.appId).fill('test-app');
    await input(sheet,im.tenantId).fill('t1');
    await sheet.locator('input[type=password]').fill(key);
    await button(sheet,common.save).click();
    await expect(tab(sheet,social.tabs.permissions)).toHaveAttribute('aria-selected','true');
    expect(accounts.length).toBe(1);
    expect(accounts[0].enabled).toBe(false);
    expect(calls.some(c => c.action === 'connect')).toBe(false);
    await expect(sheet.locator('input[type=password]')).toHaveCount(0);
    const leak = await page.evaluate(secret => [document.documentElement.outerHTML,
      JSON.stringify(localStorage),JSON.stringify(sessionStorage),location.href].some(value => value.includes(secret)),key);
    expect(outside || leak).toBe(false);
    await input(sheet,im.ownerPeerId).fill('u1');
    await button(sheet,im.link).click();
    await expect(sheet.locator('.im-bound')).toHaveText('••••');
    const toggle = sheet.getByRole('switch',{name:im.directOnly});
    await expect(toggle).toHaveAttribute('aria-checked','false');
    await expect(toggle).toBeDisabled();
    await button(sheet,im.addGroup).click();
    const editor = page.locator('.im-editor');
    await input(editor,im.groupId).fill('g1');
    await input(editor,im.groupLabel).fill('Friday Club');
    await input(editor,im.members).fill('u1\nu2');
    await button(editor,common.save).click();
    await expect(sheet.getByText('Friday Club',{exact:true})).toBeVisible();
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked','true');
    expect(accounts[0].groupAllowlist).toEqual([{peerId:'g1',label:'Friday Club',memberIds:['u1','u2']}]);
    await page.screenshot({path:info.outputPath('scope-'+lang+'.png')});
    await tab(sheet,social.tabs.account).click();
    await button(sheet,im.connect).click();
    await expect(sheet.locator('.im-connection')).toHaveText(social.status.connected);
    await page.screenshot({path:info.outputPath('connected-'+lang+'.png')});
    await button(sheet,im.disconnect).click();
    await expect(sheet.locator('.im-connection')).toHaveText(social.status.disconnected);
    await button(sheet,im.clear).click();
    await button(page.locator('.confirm-box'),common.cancel).click();
    expect(accounts[0].hasCredential).toBe(true);
    await button(sheet,im.clear).click();
    await button(page.locator('.confirm-box'),im.clear).click();
    await expect(sheet.locator('input[type=password]')).toHaveValue('');
    expect(accounts[0].hasCredential).toBe(false);
    expect(accounts[0].ownerPeerIdHint).toBeUndefined();
    expect(outside).toBe(false);
  });

  test('offline IM · multiple accounts, isolated records and explicit recovery · '+lang, async ({page},info) => {
    await installImOffline(page,lang);
    const {calls,records} = await installImAccounts(page,{multiple:true});
    const sheet = await open(page,copy);
    const keys = tab(sheet,social.tabs.account);
    await keys.focus();
    await page.keyboard.press('End');
    await expect(tab(sheet,social.tabs.records)).toBeFocused();
    await expect(sheet.locator('.social-record-top span')).toHaveText([social.delivery.unknown,social.delivery.accepted]);
    await expect(button(sheet,im.endWait)).toHaveCount(0);
    await page.screenshot({path:info.outputPath('history-'+lang+'.png')});
    await page.keyboard.press('Home');
    await expect(keys).toBeFocused();
    await sheet.locator('.sel-face').click();
    await sheet.getByRole('option').nth(1).click();
    await expect(sheet.locator('.im-connection')).toHaveText(social.status.disconnected);
    await tab(sheet,social.tabs.records).click();
    await expect(sheet.getByText(social.noRecords)).toBeVisible();
    await expect(sheet.locator('.social-record')).toHaveCount(0);
    expect(calls.filter(item => item.action === 'records').at(-1)?.accountId).toBe('app2');
    records[0].executorQuiescent = true;
    await tab(sheet,social.tabs.account).click();
    await sheet.locator('.sel-face').click();
    await sheet.getByRole('option').first().click();
    await tab(sheet,social.tabs.records).click();
    await button(sheet,im.endWait).click();
    await button(page.locator('.confirm-box'),im.endWait).click();
    await expect(sheet.locator('.social-record-top span').first()).toHaveText(social.delivery.closed_unknown);
    expect(calls.filter(call => call.method !== 'GET').map(call => call.action)).toEqual(['reconcile']);
  });

  test('offline IM · direct-only provider requests just its own identifiers · '+lang, async ({page}) => {
    await installImOffline(page,lang);
    const {accounts} = await installImAccounts(page,{configured:false});
    const sheet = await open(page,copy,'Text');
    await expect(sheet.locator('input')).toHaveCount(1);
    await expect(sheet.locator('input[type=password],.qq-login,.im-groups')).toHaveCount(0);
    await input(sheet,im.selfId).fill('bot1');
    await button(sheet,common.save).click();
    await input(sheet,im.ownerPeerId).fill('u1');
    await button(sheet,im.link).click();
    await expect(sheet.locator('.im-bound')).toBeVisible();
    await expect(sheet.getByRole('switch')).toHaveCount(0);
    await tab(sheet,social.tabs.account).click();
    await expect(sheet.getByText(im.appSecret)).toHaveCount(0);
    await button(sheet,im.connect).click();
    await expect(sheet.locator('.im-connection')).toHaveText(social.status.connected);
    expect(accounts[0].hasCredential).toBe(false);
    expect(accounts[0].provider).toBe('text');
  });
}

for (const lang of ['zh','en','ja'] as const) {
  test('legacy QQ · keyboard retains its place and errors never masquerade as an empty ledger · '+lang, async ({page}) => {
    await installImOffline(page,lang);
    const copy = {zh,en,ja}[lang];
    const account = {provider:'qq', id:'momo-qq', accountId:'main', ownerPeerId:'60001', enabled:false,
      expectedSelfId:'', status:'disconnected',policyRevision:1, permissions:{groups:false},allowlistEnabled:true,
      allowlist:Array.from({length:13},(_,i) => ({peerId:String(i+60001)})),groupAllowlist:[],
      error:'Channel connection is unavailable'};
    await page.route('**/api/social/accounts',route => route.fulfill({json:{providers:[],accounts:[account]}}));
    await page.route('**/api/social/accounts/qq/runtime',route=>route.fulfill({json:{
      provider:'qq',status:'idle',running:false,connected:false,executorQuiescent:true,
      actualSelfId:null,attemptId:null,error:null,qr:null,
    }}));
    await page.route('**/api/social/accounts/qq/records',route=>route.fulfill({status:503}));
    const sheet = await open(page,copy,'QQ');
    await expect(sheet.getByRole('alert')).toHaveText(copy.social.login.errors.RUNTIME_UNAVAILABLE);
    const edit = button(sheet,copy.common.edit);
    await edit.press('Enter');
    await button(sheet,copy.common.cancel).press('Enter');
    await expect(edit).toBeFocused();
    await tab(sheet,copy.social.tabs.permissions).click();
    const pager = sheet.locator('.social-allowlist .qq-scope-pager');
    await button(pager,copy.common.nextPage).press('Enter');
    await button(pager,copy.common.nextPage).press('Enter');
    await expect(button(pager,copy.common.prevPage)).toBeFocused();
    await tab(sheet,copy.social.tabs.records).click();
    await expect(sheet.getByRole('alert')).toHaveText(copy.social.recordsError);
    await expect(sheet.getByText(copy.social.noRecords)).toHaveCount(0);
    await expect(sheet.getByText(account.error)).toHaveCount(0);
  });
}
