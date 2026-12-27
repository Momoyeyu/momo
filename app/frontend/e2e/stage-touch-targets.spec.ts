import {expect, test, type Page} from './fixtures';
import type {Locator} from '@playwright/test';
import {waitForChatReady} from './helpers';
import {en} from '../src/i18n/en';
import {zh} from '../src/i18n/zh';
import {ja} from '../src/i18n/ja';

const sizes = [
  {width: 960, height: 540},
  {width: 768, height: 432},
  {width: 640, height: 360},
];
const languages = {en, zh, ja} as const;
type Locale = keyof typeof languages;

// Exercise actual controls inside the desktop matte. A partially visible button
// still passes toBeVisible(), and a transparent sibling can intercept its hit.
async function expectHits(controls: Locator, count?: number) {
  if (count != null) await expect(controls).toHaveCount(count);
  const missed = await controls.evaluateAll(buttons => {
    if (!buttons.length) return ['missing controls'];
    const region = document.querySelector('.app-stage')!.getBoundingClientRect();
    return buttons.flatMap(el => {
      const visible = el.checkVisibility({visibilityProperty: true, opacityProperty: true}) && !el.closest('[inert]');
      const r = el.getBoundingClientRect();
      const inside = r.left >= region.left - .5 && r.right <= region.right + .5 &&
        r.top >= region.top - .5 && r.bottom <= region.bottom + .5;
      const hit = [[.5, .5], [.25, .25], [.75, .75]].every(([x,y]) =>
        el.contains(document.elementFromPoint(r.x + r.width * x, r.y + r.height * y)));
      if (visible && inside && hit) return [];
      return [{name: el.getAttribute('aria-label') || el.textContent, bounds: [r.x, r.y, r.width, r.height], visible, inside, hit}];
    });
  });
  expect(missed).toEqual([]);
}

async function isolatedStage(page: Page, lang: Locale, baseUrl: string, {visit=false, textSpeed=100}={}) {
  await page.emulateMedia({reducedMotion: 'reduce'});
  await page.addInitScript(baseUrl => {
    const listeners = new Set<(v: {mode:'chat'|'pet';clickThrough:boolean})=>void>();
    window.momoDesktop = {
      getRuntime: async () => ({baseUrl, token:'isolated-stage-layout'}),
      getWindowState: async () => ({mode:'chat', clickThrough:false}),
      onWindowStateChanged: fn => { listeners.add(fn); return () => listeners.delete(fn); },
      setWindowMode: async mode => {
        const state = {mode, clickThrough:false};
        listeners.forEach(fn => fn(state));
        return state;
      },
      setPetPanel: async open => ({
        mode:'pet', clickThrough:false, panel:open ? {width:0, petWidth:innerWidth} : undefined,
      }),
      quit: async () => { throw Error('test-only failed exit'); },
    };
  }, baseUrl);
  await page.route('**/api/intro', r => r.fulfill({json: {phase:'completed', languageConfirmed:true, configurationValid:true}}));
  await page.route('**/api/computer/access', r => r.fulfill({json: {available:visit, granted:visit, blocked:[]}}));
  await page.route('**/api/computer/access/precheck', r => r.fulfill({json:{missing:[]}}));
  await page.route('**/api/computer/desktop/presence', r => r.fulfill({json:r.request().postDataJSON()}));
  await page.route('**/api/extensions/activities', r => r.fulfill({json: {enabled: {minecraft:true, computer:visit}}}));
  await page.route('**/api/minecraft/status', r => r.fulfill({json: {active:false, tasks:[], goal:null, generation:0}}));
  await page.route('**/api/meeting/**', r => r.fulfill({json: {
    leaseId:'stage-check', epoch:1, expiresIn:3600, activation:'active', focus:false,
    phonePaused:false, activity: visit ? null : {source:'qq', phase:'typing', runId:'fixture'}, presentation:null,
  }}));
  await page.route('**/api/state', async r => {
    if (r.request().method() !== 'GET') return r.fulfill({status:204});
    const data = await (await r.fetch()).json();
    Object.assign(data.settings.general, {
      lang, textSpeed, sentenceSpeed:100, showStatus:true, voiceMuted:true, microphoneEnabled:false, sfxMuted:true, musicMuted:true,
      chatCloseUp:true, phonePresentation:'closed', petDialogCollapsed:false, petClickThrough:false,
    });
    data.settings.llm.vision = true;
    await r.fulfill({json:data});
  });
  await page.route('**/api/life/history**', r => r.fulfill({json: {
    messages:[{seq:1, role:'assistant', source:'meeting', text:'A paper boat. 一隻の舟。风起了。 '.repeat(24), eventId:'long', runId:'reply'}],
    hasMore:false, nextBefore:null,
  }}));
  await page.route('**/api/vision/images', r => r.fulfill({status:400, json:{detail:'vision.uploadFailed'}}));
}

async function pasteImages(page: Page, count: number) {
  await page.locator('.input-row input').evaluate((field, count) => {
    const data = new DataTransfer();
    const canvas = document.createElement('canvas');
    for (let i = 0; i < count; i++) {
      const image = Uint8Array.from(atob(canvas.toDataURL().split(',')[1]), c => c.charCodeAt(0));
      data.items.add(new File([image], 'fixture-' + i + '.png', {type:'image/png'}));
    }
    field.dispatchEvent(new ClipboardEvent('paste', {clipboardData:data, bubbles:true, cancelable:true}));
  }, count);
}

for (const lang of ['en','zh','ja'] as const) {
  test(`title perforations, captions, attachment and rail hit areas at zoom (${lang})`, async ({page, baseURL}) => {
    await isolatedStage(page, lang, baseURL!);
    await page.setViewportSize({width:560, height:315});
    await page.goto('/#/title');
    const menu = page.locator('.title-menu');
    await menu.locator('[data-intro=quit]').click();
    const error = page.locator('.title-boot-error');
    await expect(error).toBeVisible();
    const box = (await menu.boundingBox())!;
    expect((await error.boundingBox())!.y).toBeGreaterThan(box.y + box.height + 2);
    await page.route('**/api/meeting/enter', r => r.fulfill({status:409, json:{detail:'meeting_owned'}}), {times:1});
    await menu.locator('[data-intro=boot]').click();
    await expect(error).toHaveText(languages[lang].meeting.ownerUnavailable);
    expect((await error.boundingBox())!.y).toBeGreaterThan(box.y + box.height + 5);
    let resume!: () => void;
    const hold = new Promise<void>(resolve => {resume = resolve;});
    await page.route('**/api/meeting/enter', async r => {await hold; await r.fallback();});
    await menu.locator('[data-intro=boot]').click();
    try {
      await expect(menu.locator('[aria-busy=true]')).toHaveCount(1);
      await page.evaluate(() => document.fonts.ready);
      const margins = await menu.locator('.menu-item').evaluateAll(buttons => buttons.map(button => {
        const text = document.createRange();
        text.selectNodeContents(button.querySelector('.mi-label')!);
        const perforation = button.getBoundingClientRect().right - parseFloat(getComputedStyle(button,'::after').right) - 1;
        return Math.min(perforation - text.getBoundingClientRect().right,
          button.querySelector('.mi-hint')!.getBoundingClientRect().left - perforation);
      }));
      expect(Math.min(...margins)).toBeGreaterThan(4);
    } finally {
      resume();
    }
    await waitForChatReady(page);
    const rail = page.locator('.chat-page .chat-toolbar');
    await expect(rail.locator('.tb')).toHaveCount(11);
    await pasteImages(page, 4);
    await expect(page.locator('.image-retry')).toHaveCount(4);
    await pasteImages(page, 1);
    await expect(page.locator('.image-draft-error')).toBeVisible();
    for (const size of sizes) {
      await page.setViewportSize(size);
      await expectHits(rail.locator('.tb-side > .tb'), 11);
      await expectHits(page.locator('.image-draft button, .input-row button, .input-row input'), 11);
      const geometry = await page.evaluate(() => {
        const el = (s: string) => document.querySelector<HTMLElement>(s)!;
        const r = (s: string) => el(s).getBoundingClientRect();
        const output = el('.subtitle');
        output.scrollTop = output.scrollHeight;
        const end = output.scrollTop + output.clientHeight;
        output.scrollTop = 0;
        return {
          top: r('.dialog-box').top - r('.app-stage').top,
          gap: r('.chat-toolbar').left - r('.dialog-box').right,
          scrolls: output.scrollHeight > output.clientHeight && end >= output.scrollHeight - 1,
          line: r('.subtitle').height / parseFloat(getComputedStyle(output).lineHeight),
        };
      });
      expect(geometry.top).toBeGreaterThan(8);
      expect(geometry.gap).toBeGreaterThan(10);
      expect(geometry.scrolls).toBe(true);
      expect(geometry.line).toBeGreaterThan(.98);
    }
    await page.route('**/api/meeting/control', r => r.fulfill({json:{focus:true}}));
    await page.route('**/api/meeting/control', r => r.fulfill({status:503}), {times:1});
    await rail.locator('.tb-focus').click();
    const notice = page.locator('.chat-error');
    await expect(notice).toHaveText(languages[lang].attention.controlError);
    const warning = (await notice.boundingBox())!;
    expect(warning.y + warning.height).toBeLessThan((await page.locator('.dialog-box').boundingBox())!.y);
    await rail.locator('.tb-focus').click();
    await expect(rail.locator('.tb-focus')).toHaveAttribute('aria-pressed','true');
    await expect(notice).toHaveCount(0, {timeout:500});
    await rail.locator('.tb-framing').click();
    await rail.locator('.phone-toggle').click();
    await expect(page.locator('.chat-page')).toHaveClass(/has-phone/);
    await expect(page.locator('.image-drafts')).toHaveAttribute('inert', '');
    const icons = (await page.locator('.phone-apps').boundingBox())!;
    expect((await page.locator('.phone-field').boundingBox())!.y).toBeGreaterThan(icons.y + icons.height + 3);
    await page.locator('.dialog-reopen').focus();
    await page.keyboard.press('Tab');
    expect(await page.evaluate(() => !!document.activeElement?.closest('.image-drafts'))).toBe(false);
    await page.locator('.dialog-reopen').press('Enter');
    await expect(page.locator('.input-row input')).toBeFocused();
    await expect(page.locator('.image-drafts')).not.toHaveAttribute('inert');
    await expect(page.locator('.image-draft')).toHaveCount(4);
  });
}

test('the pet rail fits a full draft and a changing set of tools without falling off the stage', async ({page, baseURL}) => {
  await isolatedStage(page, 'en', baseURL!);
  await page.setViewportSize(sizes[0]);
  await page.goto('/#/title');
  await page.locator('[data-intro=boot]').click();
  await waitForChatReady(page);
  await page.getByRole('button', {name: en.desktop.enter, exact:true}).click();
  await page.setViewportSize({width:320, height:440});
  const rail = page.locator('.desktop-pet-controls');
  await expect(rail).toBeVisible();
  await expect(page.locator('.chat-page .chat-toolbar')).toBeHidden();
  const keys = rail.locator('.tb-side > .tb');
  // Stand-ins exercise the layout only. No permissions or game process are required.
  await rail.locator('.tb-side').evaluate(node => {
    while (node.querySelectorAll(':scope > .tb').length < 8) {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'tb';
      item.dataset.fixture = 'tool';
      item.textContent = '+';
      node.append(item);
    }
  });
  await expect(keys).toHaveCount(8);
  await pasteImages(page, 4);
  await expect(page.locator('.image-retry')).toHaveCount(4);
  await pasteImages(page, 1);
  await expect(page.locator('.image-draft-error')).toBeVisible();
  for (const size of [
    {width:320,height:440}, {width:360,height:520}, {width:288,height:416}, {width:240,height:347},
  ]) {
    await page.setViewportSize(size);
    await expect.poll(async () => {
      const tools = (await rail.boundingBox())!;
      const dialog = (await page.locator('.dialog-box').boundingBox())!;
      return Math.min(tools.y, dialog.y - tools.y - tools.height);
    }).toBeGreaterThanOrEqual(7);
    await expectHits(keys);
    await expectHits(page.locator('.image-drafts button, .input-row input, .input-row button'), 11);
    const targets = await page.locator('.image-draft, .desktop-pet-controls .tb').evaluateAll(nodes =>
      nodes.map(el => ({top:el.getBoundingClientRect().top, width: el.clientWidth, height:el.clientHeight})));
    expect(new Set(targets.slice(0,4).map(t => t.top)).size).toBe(1);
    expect(Math.min(...targets.map(t => Math.min(t.width,t.height)))).toBeGreaterThanOrEqual(24);
  }
  await page.setViewportSize({width:320,height:440});
  await rail.getByRole('button', {name: en.desktop.collapseDialog}).click();
  await expect(page.locator('.dialog-box')).toBeHidden();
  await expect(page.locator('.image-drafts')).toHaveAttribute('inert','');
  await rail.getByRole('button', {name: en.desktop.expandDialog}).click();
  await expect(page.locator('.image-drafts')).not.toHaveAttribute('inert');
  await rail.locator('[data-fixture]').evaluateAll(nodes => nodes.forEach(el => el.remove()));
  for (const button of (await page.locator('.image-draft > button:first-of-type').all()).reverse()) {
    await button.click();
  }
  await expect(rail).toHaveAttribute('data-columns','1');
  await expectHits(keys);
});

for (const lang of ['en','zh','ja'] as const) {
  test(`inline pet visit keeps the controls, stop and image draft reachable (${lang})`, async ({page, baseURL}) => {
    const copy = languages[lang];
    await isolatedStage(page, lang, baseURL!, {visit:true});
    await page.setViewportSize(sizes[0]);
    await page.goto('/#/title');
    await page.locator('[data-intro=boot]').click();
    await waitForChatReady(page);
    await page.getByRole('button', {name:copy.desktop.enter,exact:true}).click();
    await page.setViewportSize({width:320,height:440});
    const rail = page.locator('.desktop-pet-controls');
    const eye = rail.getByRole('button', {name:copy.windowSession.title,exact:true});
    const stop = rail.getByRole('button', {name:copy.desktopHandoff.stop,exact:true});
    const menu = page.getByRole('dialog', {name:copy.windowSession.title});
    await expect(eye).toBeEnabled();
    await expect(rail.locator('.tb-side > .tb')).toHaveCount(7);
    await pasteImages(page,4);
    await expect(page.locator('.image-retry')).toHaveCount(4);
    await pasteImages(page,1);
    await expect(page.locator('.image-draft-error')).toBeVisible();
    for (const [width, height] of [[320,440],[288,416],[240,347],[240,320],[214,294]]) {
      await page.setViewportSize({width,height});
      await eye.click();
      await expect(menu).toBeInViewport({ratio:1});
      await expect(stop).toBeInViewport({ratio:1});
      await expectHits(rail.locator('.tb-side > .tb'), 7);
      await expectHits(stop, 1);
      await expectHits(menu.locator('[role=switch], button'), 6);
      await stop.click({trial:true});
      const follow = menu.getByRole('switch');
      await follow.click();
      await expect(follow).toHaveAttribute('aria-checked','true');
      for (const speed of ['deliberate','fast','balanced'] as const) {
        const button = menu.getByRole('button', {name:copy.windowSession[speed], exact:true});
        await button.click();
        await expect(button).toHaveAttribute('aria-pressed','true');
      }
      await follow.click();
      await expect(follow).toHaveAttribute('aria-checked','false');
      await menu.getByRole('button',{name:copy.common.close,exact:true}).click();
      await expect(eye).toBeFocused();
      await expect(page.locator('.image-retry:visible')).toHaveCount(4);
      await expectHits(page.locator('.image-drafts button, .input-row input, .input-row button'), 11);
    }
    await eye.click();
    await stop.click();
    await expect(menu).toHaveCount(0);
    await expect(stop).toHaveCount(0);
    await expect(page.locator('.image-retry:visible')).toHaveCount(4);
  });
}

test('a long line follows the typewriter until scrolled back, then yields to the next reply', async ({page, baseURL}) => {
  await isolatedStage(page, 'en', baseURL!, {textSpeed:97});
  await page.route('**/api/meeting/**', r => r.fulfill({json:{
    leaseId:'reader', epoch:1, expiresIn:3600, activation:'active', focus:false, activity:null,
  }}));
  const lines = ['The night ferry took a small paper star. '.repeat(10).trim(), 'Hello again.'];
  await page.route('**/api/chat', r => r.fulfill({contentType:'text/event-stream',
    body:'data: ' + JSON.stringify({t:'sentence',no:0,text:lines.shift(),at:'',cues:[]}) + '\n\ndata: {"t":"done"}\n\n'}));
  await page.setViewportSize({width:640,height:360});
  await page.goto('/#/title');
  await page.locator('[data-intro=boot]').click();
  await waitForChatReady(page);
  const line=page.locator('.subtitle');
  const scroll=()=>line.evaluate(el=>el.scrollTop);
  const atTail=()=>line.evaluate(el=>el.scrollTop>0 && el.scrollHeight-el.clientHeight-el.scrollTop<2);
  await expect(line).toHaveAttribute('tabindex','0');
  await expect.poll(scroll).toBe(0);
  await line.press('End');
  await expect.poll(atTail).toBe(true);
  const input = page.locator('.input-row input');
  await input.fill('Tell me a story.');
  await input.press('Enter');
  await expect(line).toContainText('The night ferry');
  await expect.poll(atTail).toBe(true);
  const height = () => line.evaluate(el => el.scrollHeight);
  const rewind = await line.evaluate(el => {el.scrollTop = 0; return el.scrollHeight;});
  await expect.poll(height).toBeGreaterThan(rewind);
  expect(await scroll()).toBe(0);
  const resume = await line.evaluate(el => {el.scrollTop = el.scrollHeight; return el.scrollHeight;});
  await expect.poll(height).toBeGreaterThan(resume);
  await expect.poll(atTail).toBe(true);
  await expect(page.locator('.chat-page')).toHaveAttribute('data-channel','idle',{timeout:16_000});
  expect(await atTail()).toBe(true);
  await input.fill('One more line.');
  await input.press('Enter');
  await expect(line).toHaveText('Hello again.');
  await expect(line).not.toHaveAttribute('tabindex','0');
  expect(await scroll()).toBe(0);
});
