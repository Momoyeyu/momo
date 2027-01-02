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
async function shortWindow(page:Page) {
  await page.setViewportSize({width:427,height:240});
  await page.evaluate(() => document.documentElement.classList.add('desktop-shell'));
}

async function hitsCenter(control: Locator) {
  return control.evaluate(element => {
    const {left,top,width,height} = element.getBoundingClientRect();
    return element.contains(document.elementFromPoint(left+width/2,top+height/2));
  });
}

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
    const trigger = button(sheet,im.guide);
    await trigger.click();
    await expect(trigger).toBeFocused();
    await expect(trigger).toHaveAttribute('aria-expanded','true');
    await expect(sheet.getByText('im.message.receive_v1',{exact:true})).toBeVisible();
    const guide = sheet.locator('.im-guide');
    expect(await trigger.getAttribute('aria-controls')).toBe(await guide.getAttribute('id'));
    await expect(guide.locator('li')).toHaveText([
      im.prepare, im.scopes, im.local, im.events+' im.message.receive_v1', im.publish,
    ]);
    await page.keyboard.press('Escape');
    await expect(sheet.getByText('im.message.receive_v1',{exact:true})).toHaveCount(0);
    await expect(trigger).toBeFocused();
    await expect(trigger).toHaveAttribute('aria-expanded','false');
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
    await expect(input(sheet,im.ownerPeerId)).toBeFocused();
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
    await expect(button(sheet,common.edit)).toBeFocused();
    const toggle = sheet.getByRole('switch',{name:im.directOnly});
    await expect(toggle).toHaveAttribute('aria-checked','false');
    await expect(toggle).toBeDisabled();
    await button(sheet,im.addGroup).click();
    const editor = page.locator('.im-editor');
    await input(editor,im.groupId).fill('g1');
    await input(editor,im.groupLabel).fill('Friday Club');
    const members = input(editor,im.members);
    const hint = editor.locator('button.hint').last();
    const original = page.viewportSize()!;
    await shortWindow(page);
    await hint.evaluate(el => el.scrollIntoView({block:'center'}));
    for (const trigger of ['hover','keyboard']) {
      if (trigger === 'hover') await hint.hover();
      else await hint.press('Enter');
      const tip = page.getByRole('tooltip',{name:im.openIds});
      await expect(tip).toBeVisible();
      await page.screenshot({path:info.outputPath('hint-'+lang+'-'+trigger+'.png')});
      expect.soft(await hitsCenter(members)).toBe(true);
      await page.keyboard.press('Escape');
      await expect(tip).toHaveCount(0);
      await expect(editor).toBeVisible();
    }
    await page.setViewportSize(original);
    await page.evaluate(() => document.documentElement.classList.remove('desktop-shell'));
    await members.fill('u1\nu2');
    await button(editor,common.save).click();
    await expect(sheet.getByText('Friday Club',{exact:true})).toBeVisible();
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked','true');
    expect(accounts[0].groupAllowlist).toEqual([{peerId:'g1',label:'Friday Club',memberIds:['u1','u2']}]);
    await page.screenshot({path:info.outputPath('scope-'+lang+'.png')});
    await tab(sheet,social.tabs.account).click();
    await button(sheet,im.connect).click();
    await expect(sheet.locator('.im-connection')).toHaveText(social.status.connected);
    await expect(button(sheet,im.disconnect)).toBeFocused();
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
    await page.keyboard.press('Escape');
    const library = page.locator('.mod-library');
    const toggleBot = library.getByRole('switch',{name:social.providers.feishu,exact:true});
    await shortWindow(page);
    const removal = page.locator('.confirm-box');
    const remove = button(library,copy.modManager.removeName.replace('{name}',social.providers.feishu));
    for (const action of [toggleBot,remove]) {
      await action.click();
      await expect(removal).toContainText(im.revokeAll);
      await expect(button(removal,common.cancel)).toBeFocused();
      await page.screenshot({path:info.outputPath((action===toggleBot ? 'disable-' : 'uninstall-')+lang+'.png')});
      for (const control of await removal.getByRole('button').all()) {
        expect.soft(await hitsCenter(control)).toBe(true);
      }
      if (action===toggleBot) await button(removal,common.cancel).click();
      else await page.keyboard.press('Escape');
      await expect(toggleBot).toHaveAttribute('aria-checked','true');
    }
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
    const label = sheet.locator('.social-modal-heading .im-current-account');
    const selected = im.slot.replace('{n}','2')+' · ••••2';
    await shortWindow(page);
    for (const pane of ['permissions','records'] as const) {
      await tab(sheet,social.tabs[pane]).click();
      await expect(label).toHaveText(selected);
      await expect(label).toBeInViewport({ratio:0.99});
      expect(await label.evaluate(el => el.scrollWidth<=el.clientWidth)).toBe(true);
      await page.screenshot({path:info.outputPath(pane+'-slot-'+lang+'.png')});
    }
    await expect(sheet.getByText(social.noRecords)).toBeVisible();
    await expect(sheet.locator('.social-record')).toHaveCount(0);
    expect(calls.filter(item => item.action === 'records').at(-1)?.accountId).toBe('app2');
    records[0].executorQuiescent = true;
    await tab(sheet,social.tabs.account).click();
    await sheet.locator('.sel-face').click();
    await sheet.getByRole('option').first().click();
    await tab(sheet,social.tabs.records).click();
    await expect(label).toContainText(im.slot.replace('{n}','1'));
    await button(sheet,im.endWait).click();
    await button(page.locator('.confirm-box'),im.endWait).click();
    await expect(sheet.locator('.social-record-top span').first()).toHaveText(social.delivery.closed_unknown);
    expect(calls.filter(call => call.method !== 'GET').map(call => call.action)).toEqual(['reconcile']);
  });

  test('offline IM · local and catalog replacements need a current decision · '+lang, async ({page},info) => {
    await installImOffline(page,lang);
    const manager = copy.modManager;
    const bot = {id:'momo.feishu',name:'飞书',version:'1.1.0',compatible:true};
    const requests: {path:string; query:string}[] = [];
    const local = '/api/mods', official = '/api/mods/official/'+bot.id;
    const file = {name:'local.momomod',mimeType:'application/octet-stream',buffer:Buffer.from('synthetic body')};
    // WebKit excludes the file bytes from intercepted multipart requests.
    // Inspect the FormData at the renderer boundary in both engines.
    const uploads: boolean[] = [];
    await page.exposeFunction('checkTestUpload',(same:boolean) => uploads.push(same));
    await page.addInitScript(({name,body}) => {
      const send = window.fetch.bind(window);
      window.fetch = async (resource, init) => {
        if (init?.body instanceof FormData) {
          const part = init.body.get('file');
          const verify = (window as Window & {checkTestUpload?:(ok:boolean)=>Promise<void>}).checkTestUpload!;
          await verify(part instanceof File && part.name === name && await part.text() === body);
        }
        return send(resource,init);
      };
    },{name:file.name,body:file.buffer.toString()});
    let revision = 'a'.repeat(64), version = bot.version;
    let unchanged = false, failDownload = false, changedFile = false;
    await page.route('**/api/mods**',async route => {
      const request = route.request(), {pathname,search} = new URL(request.url());
      if (pathname === '/api/mods/official') return route.fulfill({json:{mods:[bot]}});
      if (request.method() !== 'POST') return route.fallback();
      requests.push({path:pathname,query:search});
      if (failDownload && pathname === official && search) {
        return route.fulfill({status:409,json:{detail:'Official release download failed.'}});
      }
      if (changedFile && pathname === local && search) {
        return route.fulfill({status:409,json:{detail:'The selected integration changed'}});
      }
      if (pathname === local) {
        expect(request.headers()['content-type']).toContain('multipart/form-data');
      }
      if (unchanged || search === '?replaceRevision='+revision) return route.fulfill({
        json:{...bot,version,enabled:true,kind:'integration',capabilities:['im'],resources:[]},
      });
      return route.fulfill({status:409,json:{detail:{code:'IM_REPLACE',...bot,version,revision}}});
    });
    await gotoRoute(page,'settings');
    await page.locator('[aria-controls=config-customize]').click();
    await button(page,manager.manageLibrary).click();
    const library = page.locator('.mod-library'), dialog = page.locator('.confirm-box');
    const choose = library.locator('input[type=file]');
    const confirm = button(dialog,im.replaceMod);
    await shortWindow(page);
    for (const path of [local,official]) {
      const index = requests.length;
      await button(library,manager.catalog).click();
      const trigger = button(library,path===local ? manager.import : manager.update);
      const submit = async () => {
        await trigger.focus();
        if (path===local) await choose.setInputFiles(file);
        else await trigger.press('Enter');
      };
      await submit();
      await expect(dialog).toContainText(im.replaceWarning);
      await expect(button(dialog,common.cancel)).toBeFocused();
      await expect(dialog).toContainText(social.providers.feishu+' · '+version);
      await expect(dialog).not.toContainText(revision);
      expect(await hitsCenter(confirm)).toBe(true);
      await expect(choose).toHaveValue('');
      if (path===local) await button(dialog,common.cancel).click();
      else await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
      await expect(trigger).toBeFocused();
      expect(requests.slice(index)).toEqual([{path,query:''}]);
      await submit();
      await expect(dialog).toContainText(im.replaceWarning);
      const original = revision;
      revision = path===local ? 'b'.repeat(64) : 'c'.repeat(64);
      if (path===official) version = '1.2.0';
      // The first click approves only the original revision. Even if the
      // response is fast, its second click must not consent to the next one.
      await confirm.dblclick({delay:55});
      await expect(dialog).toContainText(im.replaceChanged);
      await expect(button(dialog,common.cancel)).toBeFocused();
      await expect(dialog).toContainText(social.providers.feishu+' · '+version);
      expect(requests.length).toBe(index+3);
      expect(await hitsCenter(confirm)).toBe(true);
      await page.screenshot({path:info.outputPath('recheck-'+(path===local?'file-':'catalog-')+lang+'.png')});
      await confirm.dblclick();
      await expect(dialog).toHaveCount(0);
      await expect(button(library,manager.installed)).toHaveAttribute('aria-pressed','true');
      expect(requests.slice(index+1)).toEqual([
        {path,query:''},{path,query:'?replaceRevision='+original},{path,query:'?replaceRevision='+revision},
      ]);
    }
    // A failed, confirmed update must not authorize the next attempt.
    await button(library,manager.catalog).click();
    await button(library,manager.update).press('Enter');
    await expect(dialog).toContainText(im.replaceWarning);
    const earlier = revision;
    revision = 'd'.repeat(64);
    await confirm.focus();
    await page.keyboard.down('Enter');
    await expect(dialog).toContainText(im.replaceChanged);
    await expect(button(dialog,common.cancel)).toBeFocused();
    await page.keyboard.down('Enter');
    await page.keyboard.up('Enter');
    await expect(button(dialog,common.cancel)).toBeFocused();
    failDownload = true;
    await confirm.press('Enter');
    const retry = button(library,manager.downloadAgain);
    await expect(retry).toBeFocused();
    await page.screenshot({path:info.outputPath('retry-'+lang+'.png')});
    expect(await hitsCenter(retry)).toBe(true);
    await expect(retry).toBeInViewport({ratio:0.99});
    await expect(library.getByRole('alert')).toBeInViewport({ratio:0.99});
    await expect(library.locator('.mod-dialog-heading .settings-back')).toBeInViewport({ratio:0.99});
    await retry.press('Enter');
    await expect(dialog).toContainText(im.replaceWarning);
    await page.keyboard.press('Escape');
    expect(requests.slice(-4)).toEqual([
      {path:official,query:''},{path:official,query:'?replaceRevision='+earlier},
      {path:official,query:'?replaceRevision='+revision},{path:official,query:''},
    ]);
    changedFile = true;
    const loadFile = button(library,manager.import);
    await loadFile.focus();
    await choose.setInputFiles(file);
    await confirm.press('Enter');
    const error = library.getByRole('alert');
    await expect(error).toContainText(manager.actionError);
    await page.screenshot({path:info.outputPath('import-error-'+lang+'.png')});
    await expect(error).toBeInViewport({ratio:0.99});
    await expect(loadFile).toBeInViewport({ratio:0.99});
    await expect(loadFile).toBeFocused();
    expect(requests.slice(-2)).toEqual([{path:local,query:''},{path:local,query:'?replaceRevision='+revision}]);
    unchanged = true;
    await choose.setInputFiles(file);
    await expect(button(library,manager.installed)).toHaveAttribute('aria-pressed','true');
    await expect(dialog).toHaveCount(0);
    expect(requests.at(-1)).toEqual({path:local,query:''});
    expect(uploads).toEqual(Array(7).fill(true));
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
    await expect(button(sheet,im.replace)).toHaveCount(0);
    await expect(button(sheet,im.clear)).toHaveCount(0);
    await button(sheet,im.removeAccount).click();
    await button(page.locator('.confirm-box'),im.removeAccount).click();
    await expect(input(sheet,im.selfId)).toHaveValue('');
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
    const previous = button(pager,copy.common.prevPage);
    await expect(previous).toBeFocused();
    await previous.press('Space');
    await previous.press('Space');
    await expect(button(pager,copy.common.nextPage)).toBeFocused();
    await tab(sheet,copy.social.tabs.records).click();
    await expect(sheet.getByRole('alert')).toHaveText(copy.social.recordsError);
    await expect(sheet.getByText(copy.social.noRecords)).toHaveCount(0);
    await expect(sheet.getByText(account.error)).toHaveCount(0);
  });
}

test('editing the last group, adding and removing keeps pagination in the selected account', async ({page}, info) => {
  await installImOffline(page,'en');
  const {accounts} = await installImAccounts(page,{multiple:true});
  accounts[0].groupAllowlist = Array.from({length:6},(_,i) => ({
    peerId:'group'+i, label:'Group '+i, memberIds:['user'+i],
  }));
  const sheet = await open(page,en);
  await page.setViewportSize({width:640,height:360});
  await tab(sheet,en.social.tabs.permissions).click();
  await button(sheet,en.common.nextPage).click();
  await button(sheet,en.im.editGroup+' · Group 5').press('Enter');
  const editor = page.locator('.im-editor');
  await input(editor,en.im.groupLabel).fill('Revised');
  await button(editor,en.common.save).press('Enter');
  await expect(editor).toHaveCount(0);
  await expect(sheet.getByText('Revised',{exact:true})).toBeVisible();
  await expect(button(sheet,en.im.editGroup+' · Revised')).toBeFocused();
  await button(sheet,en.im.addGroup).press('Enter');
  await input(editor,en.im.groupId).fill('later');
  await input(editor,en.im.groupLabel).fill('Friday');
  await input(editor,en.im.members).fill('Rin');
  await button(editor,en.common.save).press('Enter');
  const saved = button(sheet,en.im.editGroup+' · Friday');
  await expect(saved).toBeFocused();
  await expect(saved).toBeInViewport();
  await page.screenshot({path:info.outputPath('group-return.png')});
  await button(sheet,en.im.removeGroup+' · Friday').press('Enter');
  await button(page.locator('.confirm-box'),en.im.removeGroup).press('Enter');
  await expect(sheet.getByText('Revised',{exact:true})).toBeVisible();
  await expect(sheet.getByText('Friday',{exact:true})).toHaveCount(0);
  await tab(sheet,en.social.tabs.account).click();
  await sheet.locator('.sel-face').click();
  await sheet.getByRole('option').last().click();
  await tab(sheet,en.social.tabs.permissions).click();
  await expect(sheet.getByText(en.im.emptyGroups)).toBeVisible();
  await expect(sheet.locator('.im-groups li')).toHaveCount(0);
});

test('after a credential failure the retry field is reachable, scoped and empty', async ({page},info) => {
  await installImOffline(page,'en');
  const {accounts} = await installImAccounts(page,{configured:false});
  const sheet = await open(page,en);
  await page.setViewportSize({width:640,height:360});
  await page.route('**/api/social/accounts/feishu/credentials',r => r.fulfill({
    status:409,json:{detail:{code:'AUTH_FAILED',message:'synthetic unexpected private error'}},
  }),{times:1});
  await input(sheet,en.im.appId).fill('test-app');
  await input(sheet,en.im.tenantId).fill('tenant');
  const field = sheet.locator('input[type=password]');
  await field.fill(randomUUID());
  await button(sheet,en.common.save).press('Enter');
  await expect(sheet.getByRole('alert')).toHaveText(en.im.errors.AUTH_FAILED);
  await expect(field).toHaveValue('');
  await expect(field).toBeFocused();
  await expect(field).toBeInViewport({ratio:0.95});
  await expect(button(sheet,en.common.save)).toBeInViewport({ratio:0.95});
  await expect(sheet).not.toContainText('synthetic unexpected private error');
  await page.screenshot({path:info.outputPath('error-empty.png')});
  await field.fill(randomUUID());
  await button(sheet,en.common.save).press('Enter');
  const owner = input(sheet,en.im.ownerPeerId);
  await expect(owner).toBeFocused();
  await owner.fill('user1');
  await owner.press('Enter');
  await expect(button(sheet,en.common.edit)).toBeFocused();
  await tab(sheet,en.social.tabs.account).press('Enter');
  await button(sheet,en.im.connect).press('Enter');
  await expect(button(sheet,en.im.disconnect)).toBeFocused();
  expect(accounts[0].enabled).toBe(true);
});

test('settings preserve a stable provider slot across status changes and reordering',async({page}) => {
  await installImOffline(page,'en');
  const {accounts} = await installImAccounts(page,{multiple:true});
  accounts[0].slotNumber = 3;
  accounts[0].accountLabel = '••••bot';
  accounts[1].slotNumber = 2;
  accounts[1].accountLabel = '••••bot';
  const sheet = await open(page,en);
  await expect(sheet.locator('.sel-face')).toContainText('Account 3 · ••••bot');
  await sheet.locator('.sel-face').click();
  await sheet.getByRole('option').nth(1).click();
  await expect(sheet.locator('.sel-face')).toContainText('Account 2 · ••••bot');
  await button(sheet,en.im.connect).click();
  await expect(sheet.locator('.im-connection')).toHaveText(en.social.status.connected);
  await expect(sheet.locator('.sel-face')).toContainText('Account 2 · ••••bot');
});
