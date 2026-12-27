import type {Locator} from '@playwright/test';
import {test, expect, type Page} from './fixtures';
import {zh} from '../src/i18n/zh';
import {en} from '../src/i18n/en';
import {ja} from '../src/i18n/ja';

const languages = {zh, en, ja};
type Language = keyof typeof languages;

async function openSettings(page: Page, lang: Language) {
  const state = {settings:{
    general:{lang, musicMuted:false, musicVolume:20, voiceMuted:true, sfxMuted:true, asrCorrection:false},
    llm:{url:'https://fixture.test', key:'', model:'fixture'},
  }};
  await page.route('**/api/state', route => route.fulfill({json:state, headers:{'x-momo-settings-revision':'0'}}));
  await page.route('**/api/intro', route => route.fulfill({
    json:{phase:'completed',configurationValid:true,languageConfirmed:true},
  }));
  await page.goto('/#/settings');
  await expect(page.locator('#startup')).toHaveCount(0, {timeout:30_000});
}

async function checkHint(page: Page, mark: Locator, text: string) {
  const tip = page.getByRole('tooltip');
  await expect(mark).toHaveAccessibleDescription(text);
  await expect(mark).toHaveAttribute('aria-expanded','true');
  await expect(tip).toHaveText(text);
  await expect(tip).toHaveAttribute('id', (await mark.getAttribute('aria-controls'))!);
  const rects = await mark.evaluate(el => {
    const stage = document.querySelector('.app-stage')!.getBoundingClientRect();
    const bubble = document.getElementById(el.getAttribute('aria-controls')!)!;
    const tip = bubble.getBoundingClientRect();
    const row = el.closest('.opt-row') ?? el;
    const hits = [...row.querySelectorAll('button, input:not([hidden])')].filter(control => {
      const rect = control.getBoundingClientRect();
      return rect.left < tip.right && rect.right > tip.left && rect.top < tip.bottom && rect.bottom > tip.top;
    });
    return {
      overflow: Math.max(0, stage.top - tip.top, stage.left - tip.left, tip.bottom - stage.bottom,
        tip.right - stage.right, bubble.scrollWidth - bubble.clientWidth, bubble.scrollHeight - bubble.clientHeight),
      overlapped: hits.map(control=>control.getAttribute('aria-label')),
    };
  });
  expect(rects.overflow).toBeLessThanOrEqual(1);
  expect(rects.overlapped).toEqual([]);
}

async function closed(page: Page, mark: Locator) {
  await expect(mark).toHaveAttribute('aria-expanded','false');
  await expect(mark).not.toHaveAttribute('aria-controls',/.+/);
  await expect(page.getByRole('tooltip')).toHaveCount(0);
}

for (const lang of ['zh','en','ja'] as const) {
  const copy = languages[lang];
  test.describe(`settings help in ${lang}`, () => {
    test.use({viewport:{width:640,height:360}, deviceScaleFactor:1.5, hasTouch:true, reducedMotion:'reduce'});

    test('tapping the explanation never changes speech correction or saves settings', async ({page},info) => {
      const writes: string[] = [];
      page.on('request', request=>{
        if (request.method() !== 'GET' && new URL(request.url()).pathname === '/api/state') writes.push(request.method());
      });
      await openSettings(page,lang);
      await page.locator('[data-intro=tab-sound]').click();
      const row = page.locator('#config-sound .dictation-option');
      const hint = row.getByRole('button');
      const toggle = row.getByRole('switch');
      await expect(toggle).toBeInViewport({ratio:1});
      await expect(row).toHaveText(copy.settings.dictation);
      await expect(hint).toHaveAccessibleName(copy.common.detailsName.replace('{name}', copy.settings.dictation));
      await closed(page,hint);
      const before = await row.boundingBox();
      await hint.tap();
      await checkHint(page,hint,copy.settings.dictationCost);
      expect(await row.boundingBox()).toEqual(before);
      await page.screenshot({path:info.outputPath('privacy-' + lang + '.png')});
      // Tap the part of the explanation over the live music slider.
      const track = page.locator('#config-sound .ux-range').last();
      const slider = (await track.boundingBox())!;
      const bubble = (await page.getByRole('tooltip').boundingBox())!;
      const x = (Math.max(slider.x, bubble.x) + Math.min(slider.x + slider.width, bubble.x + bubble.width)) / 2;
      const y = slider.y + slider.height / 2;
      expect(y).toBeGreaterThan(bubble.y);
      expect(y).toBeLessThan(bubble.y + bubble.height);
      await page.touchscreen.tap(x, y);
      await expect(track).toHaveValue('20');
      await checkHint(page,hint,copy.settings.dictationCost);
      await hint.tap();
      await closed(page,hint);
      await hint.tap();
      await page.locator('#heading-sound').tap();
      await closed(page,hint);
      await expect(toggle).toHaveAttribute('aria-checked','false');
      expect(writes).toEqual([]);
    });

    test('keyboard focus, dismissal and scrolling keep the help attached to one row', async ({page}) => {
      await openSettings(page,lang);
      await page.locator('[data-intro=tab-sound]').click();
      const row = page.locator('#config-sound .dictation-option');
      const hint = row.getByRole('button');
      const toggle = row.getByRole('switch');
      await toggle.focus();
      await page.keyboard.press('Shift+Tab');
      await expect(hint).toBeFocused();
      await checkHint(page,hint,copy.settings.dictationCost);
      await page.keyboard.press('Escape');
      await closed(page,hint);
      await expect(hint).toBeFocused();
      await page.keyboard.press('Enter');
      await checkHint(page,hint,copy.settings.dictationCost);
      await page.keyboard.press('Space');
      await closed(page,hint);
      await page.keyboard.press('Space');
      await checkHint(page,hint,copy.settings.dictationCost);
      await page.keyboard.press('Tab');
      await closed(page,hint);
      await expect(toggle).toBeFocused();
      await hint.click();
      await page.locator('.config-scroll').evaluate(el=>{el.scrollTop += 32});
      await closed(page,hint);
      // Keyboard navigation may scroll a previously hidden help button into view.
      await page.locator('.config-scroll').evaluate(el=>{el.scrollTop=0});
      await toggle.evaluate(el=>(el as HTMLElement).focus({preventScroll:true}));
      await page.keyboard.press('Shift+Tab');
      await expect(hint).toBeFocused();
      await checkHint(page,hint,copy.settings.dictationCost);
      await page.keyboard.press('Escape');
      await closed(page,hint);
      await page.locator('[data-intro=tab-data]').click();
      const backup = page.locator('#config-data .hint');
      await backup.hover();
      await checkHint(page,backup,copy.config.backupHint);
      await page.setViewportSize({width:800,height:450});
      await closed(page,backup);
      await expect(toggle).toHaveAttribute('aria-checked','false');
    });

    test('the voice picker leaves room for the disclosure and every switch', async ({page}) => {
      let sampleRequests = 0;
      await page.route('**/api/tts/voices', route => route.fulfill({json:{
        portraits:{'momo-k1':'first','momo-k2':'first'},
        voices:[{id:'first',language:'zh',names:{zh:'样本一',en:'First',ja:'サンプル一'}}],
      }}));
      await page.route('**/api/tts/voices/*', route => {sampleRequests++; return route.abort();});
      await openSettings(page,lang);
      await page.locator('[data-intro=tab-sound]').click();
      const area = page.locator('#config-sound');
      await expect(area.locator('.voice-picker')).toBeInViewport({ratio:1});
      const toggle = area.getByRole('switch', {name:copy.settings.dictation, exact:true});
      await expect(toggle).toBeInViewport({ratio:1});
      for (const mark of await area.locator('button.hint').all()) {
        await expect(mark).toBeInViewport({ratio:1});
        await mark.tap();
        await checkHint(page,mark,(await mark.getAttribute('data-tip'))!);
        await mark.tap();
        await closed(page,mark);
      }
      await expect(toggle).toHaveAttribute('aria-checked','false');
      expect(sampleRequests).toBe(0);
    });

    test('Escape dismisses help before leaving the model dialog', async ({page}) => {
      await openSettings(page,lang);
      await page.locator('[data-intro=tab-models]').click();
      const entry = page.locator('[data-model=LLM]');
      await entry.click();
      const dialog = page.locator('.config-modal');
      const heading = dialog.locator('.config-modal-head .hint');
      await heading.click();
      await checkHint(page,heading,copy.settings.llmHint);
      await heading.press('Escape');
      await closed(page,heading);
      await expect(dialog).toBeVisible();
      const vision = dialog.locator('.vision-settings .hint');
      await vision.click();
      await checkHint(page,vision,copy.vision.hint);
      await page.keyboard.press('Escape');
      await closed(page,vision);
      await expect(dialog).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
      await expect(entry).toBeFocused();
    });

    test('empty names stay local and a touch test reports the result without hover', async ({page}) => {
      const tested: string[] = [];
      await page.route('**/api/probe/llm', route => {
        tested.push(route.request().postDataJSON().model);
        return route.fulfill({json: {ok:false, detail:'HTTP 503'}});
      });
      await openSettings(page,lang);
      await page.locator('[data-intro=tab-models]').click();
      await page.locator('[data-model=LLM]').click();
      const settings = page.locator('[data-intro=llm]');
      const name = settings.getByRole('textbox', {name:copy.settings.model, exact:true});
      const url = settings.getByRole('textbox', {name:copy.settings.apiUrl, exact:true});
      const probe = settings.getByRole('button', {name:copy.settings.test, exact:true});
      const message = page.getByRole('tooltip');
      for (const blank of ['', '  ']) {
        await name.fill(blank);
        await expect(name).toHaveAttribute('aria-invalid', 'true');
        await expect(url).toHaveAttribute('aria-invalid', 'false');
        await expect(probe).toBeDisabled();
        await expect(probe).toHaveAccessibleDescription(copy.settings.testNeedModel);
        await probe.press('Enter');
        await expect(message).toHaveText(copy.settings.testNeedModel);
        await page.keyboard.press('Escape');
        await expect(message).toHaveCount(0);
        await expect(settings).toBeVisible();
      }
      expect(tested).toEqual([]);
      await name.fill('synthetic-model');
      await expect(probe).toBeEnabled();
      await probe.tap();
      await expect(message).toContainText('HTTP 503');
      // A synthesized mouseout after a tap must not hide a delayed response.
      await page.mouse.move(0, 0);
      await page.waitForTimeout(400);
      await expect(message).toContainText('HTTP 503');
      expect(tested).toEqual(['synthetic-model']);
      await name.fill('different-model');
      await expect(message).toHaveCount(0);
      await expect(probe).toHaveAttribute('data-probe-state','idle');
    });

    test('failed changes leave proactive replies readable and in the same column', async ({page}) => {
      const writes: boolean[] = [];
      await page.route('**/api/computer/status', route =>
        route.fulfill({json:{proactive:false,reactions:false}}));
      await page.route('**/api/computer/settings', route => {
        const data = route.request().postDataJSON();
        writes.push(data.proactive);
        return route.fulfill(writes.length === 1 ? {status:503,json:{detail:'mock'}} : {json:data});
      });
      await openSettings(page,lang);
      await page.locator('[data-intro=tab-dialogue]').click();
      const area = page.locator('.dialogue-switches');
      const toggle = area.getByRole('switch', {name:copy.chat.proactive, exact:true});
      const hint = area.locator('button.hint');
      const error = area.getByRole('alert');
      await expect(toggle).toBeEnabled();
      const before = await toggle.boundingBox();
      await toggle.tap();
      await expect(error).toHaveText(copy.chat.proactiveError);
      await expect(error).toBeInViewport({ratio:1});
      await expect(toggle).toHaveAttribute('aria-checked','false');
      const after = await toggle.boundingBox();
      expect(after!.x).toBeCloseTo(before!.x, 0);
      expect((await hint.boundingBox())!.x).toBeLessThan(after!.x);
      await hint.tap();
      await checkHint(page,hint,copy.chat.proactiveHint);
      await expect(error).toBeVisible();
      await toggle.tap();
      await expect(toggle).toHaveAttribute('aria-checked','true');
      await expect(error).toHaveCount(0);
      expect(writes).toEqual([true,true]);
    });

    test('retrying an unavailable preference only reads the saved value', async ({page}) => {
      let unavailable = true;
      let writes = 0;
      await page.route('**/api/computer/status', route => route.fulfill(unavailable
        ? {status:503,json:{}}
        : {json:{proactive:true,reactions:true}}));
      await page.route('**/api/computer/settings', route => {
        writes++;
        return route.fulfill({status:500,json:{}});
      });
      await openSettings(page,lang);
      await page.locator('[data-intro=tab-dialogue]').click();
      const area = page.locator('.dialogue-switches');
      const toggle = area.getByRole('switch', {name:copy.chat.proactive, exact:true});
      const retry = area.getByRole('button', {name:copy.meeting.retry, exact:true});
      await expect(area.getByRole('alert')).toHaveText(copy.config.unavailable);
      await expect(area.getByRole('alert')).toBeInViewport({ratio:1});
      await expect(retry).toBeInViewport({ratio:1});
      await expect(toggle).toBeDisabled();
      unavailable = false;
      await retry.press('Enter');
      await expect(toggle).toBeEnabled();
      await expect(toggle).toHaveAttribute('aria-checked','true');
      await expect(retry).toHaveCount(0);
      await expect(area.getByRole('alert')).toHaveCount(0);
      expect(writes).toBe(0);
    });
  });
}
