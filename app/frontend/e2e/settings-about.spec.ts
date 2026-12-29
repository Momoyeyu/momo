import {readFileSync} from 'node:fs';
import {expect, test} from './fixtures';
import {zh} from '../src/i18n/zh';
import {en} from '../src/i18n/en';
import {ja} from '../src/i18n/ja';

const read = (name: string) => readFileSync(new URL(name, import.meta.url), 'utf8');
const {version} = JSON.parse(read('../../package.json'));
const files = {license: read('../../../LICENSE.md'), notices: read('../../../THIRD_PARTY_NOTICES.md')};
// Ignore Markdown presentation only. All wording and link destinations must survive.
const prose = (s: string) => s.replace(/^- |^\|[ \t|:-]+\|$/gm, '').replace(/[\s#|`*\[\]]/g, '');

test.use({hasTouch: true, viewport: {width:640, height:360}, reducedMotion: 'reduce'});

for (const [lang, copy] of Object.entries({zh, en, ja})) {
  test('About and offline terms are reachable before and after setup in ' + lang, async ({page}) => {
    let guided = true;
    await page.route('**/api/state', route => route.fulfill({
      json: {settings:{general:{lang, musicMuted:true, sfxMuted:true, voiceMuted:true}}},
      headers:{'x-momo-settings-revision':'0'},
    }));
    await page.route('**/api/intro', route => route.fulfill({json:{
      phase:guided ? 'setup' : 'completed', languageConfirmed:!guided, configurationValid:!guided,
    }}));
    await page.goto('/#/settings');
    await expect(page.locator('#startup')).toHaveCount(0, {timeout:30_000});
    const guide = page.locator('.intro-guide');
    const entry = page.getByRole('button',{name:copy.about.title,exact:true});
    const sheet = page.getByRole('dialog',{name:copy.about.title,exact:true});
    await expect(guide).toHaveAttribute('data-step','language');
    await expect(guide).toHaveAttribute('data-ready','true');
    await expect(entry).toBeInViewport({ratio:1});
    await entry.tap();
    await expect(sheet).toContainText('momo');
    await expect(sheet).toContainText('© 2026 Momoyeyu');
    await expect(sheet).toContainText('v' + version);
    for (const text of [copy.about.author, copy.about.personal, copy.about.restrictions, copy.about.thirdParty]) {
      await expect(sheet).toContainText(text);
    }
    for (const key of ['license', 'notices'] as const) {
      const opener = sheet.getByRole('button',{name:copy.about[key],exact:true});
      await opener.press('Enter');
      const article = page.getByRole('article',{name:copy.about[key]});
      await expect(article).toBeFocused();
      await expect(article.locator('a,iframe,script,img')).toHaveCount(0);
      expect(prose(await article.innerText())).toBe(prose(files[key]));
      for (const [width, height] of [[640,360], [1024,320], [960,540]]) {
        await page.setViewportSize({width,height});
        expect(await article.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
        await expect(page.locator('.about-reader .settings-back')).toBeInViewport({ratio:1});
      }
      await article.press('End');
      await expect.poll(() => article.evaluate(node => node.scrollHeight - node.scrollTop - node.clientHeight)).toBeLessThanOrEqual(1);
      await page.keyboard.press('Escape');
      await expect(opener).toBeFocused();
    }
    await page.keyboard.press('Escape');
    await expect(entry).toBeFocused();
    await expect(guide).toHaveAttribute('data-step','language');
    await page.keyboard.press('Tab');
    await expect(page.locator('[data-intro=language] .sel-face')).toBeFocused();

    guided = false;
    await page.reload();
    await expect(page.locator('#startup')).toHaveCount(0, {timeout:30_000});
    await expect(page.locator('.config-index button')).toHaveCount(7);
    await page.locator('[data-intro=tab-customize]').click();
    await entry.press('Enter');
    await sheet.getByRole('button',{name:copy.common.back,exact:true}).click();
    await expect(entry).toBeFocused();
    await expect(page.locator('[data-intro=tab-customize]')).toHaveAttribute('aria-current','location');
  });
}
