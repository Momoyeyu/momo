import {bootChat, openCustomize} from './helpers';
import { test, expect } from './fixtures';
import { activeAvatar, presentation } from './helpers/runtime';

test('switching both prints preserves the live canvas, camera, control focus and current meeting', async ({ page, request }) => {
  const state = await (await request.get('/api/state')).json();
  Object.assign(state.settings.general, {lang:'zh', voiceInput:false, chatCloseUp:true});
  state.avatarId = "momo-k1";
  await page.route('**/api/state', r => r.fulfill({json:state}));
  await page.route('**/api/life/history**', r => r.fulfill({json:{summary:'',messages:[]}}));
  await bootChat(page);
  await page.locator('.chat-toolbar .tb-framing').click();
  const canvas = page.locator('.portrait-home canvas');
  await expect(canvas).toHaveAttribute('data-shot','full');
  const original = await canvas.elementHandle();
  const meeting = () => page.evaluate(() => sessionStorage.getItem('momo.meeting-owner.v1'));
  const before = await meeting();
  expect(before).toBeTruthy();
  await page.locator('[data-intro=chat-settings]').click();
  await page.locator('[aria-controls=config-customize]').click();
  for (const id of ['momo-k2','momo-k1','momo-k2']) {
    const choice = page.locator('[data-appearance="'+id+'"]');
    await choice.focus();
    await choice.press('Enter');
    await expect(choice).toBeFocused();
    await expect(canvas).toHaveAttribute('data-avatar',id);
    await expect(canvas).toHaveAttribute('data-shot','full');
    expect(await activeAvatar(page)).toBe(id);
    expect((await presentation(page))?.avatarId).toBe(id);
    expect(await original!.evaluate(c=>c===document.querySelector('.portrait-canvas'))).toBe(true);
  }
  await page.locator('.config-header [data-intro=settings-back]').click();
  await expect(page.locator('.chat-page:not([inert])')).toBeVisible();
  await expect(canvas).toHaveCSS('opacity','1');
  await expect(canvas).toHaveAttribute('data-shot','full');
  expect(await meeting()).toEqual(before);
});

test('retired archives and unknown saved ids never reach the stage', async ({page,request})=>{
  const state = await (await request.get('/api/state')).json();
  const old = 'av_legacy';
  const requests:string[] = [];
  page.on("request",r=>{
    if (/live2d|cubism|\.model3|\.moc3|av_legacy/i.test(r.url())) requests.push(r.url());
  });
  await page.addInitScript(()=>{
    const open = indexedDB.open.bind(indexedDB);
    indexedDB.open = (name: string, version?:number) => {
      if(name === 'momo-web') throw Error('tried to read old player assets during selection');
      return open(name, version);
    };
  });
  await page.route("**/api/state",r=>r.fulfill({json:{...state,avatarId:old,avatars:[{id:old,name:'Legacy model'}]}}));
  await openCustomize(page);
  await expect(page.locator('.portrait-canvas')).toHaveAttribute('data-avatar','momo-k1');
  await expect(page.locator('.portrait-picker button')).toHaveCount(2);
  await expect(page.locator('#config-customize')).not.toContainText('Legacy model');
  await page.locator('[data-appearance=momo-k2]').click();
  await expect(page.locator('.portrait-canvas')).toHaveAttribute('data-avatar','momo-k2');
  expect(requests).toEqual([]);
});
