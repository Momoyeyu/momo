import {bootChat} from './helpers';
import { test, expect } from './fixtures';

for (const lang of ['zh', 'en', 'ja']) {
  test(`visual preview keeps aligned controls and local fonts (${lang})`, async ({ page, request }) => {
    const state = await (await request.get('/api/state')).json();
    state.settings.general = { ...state.settings.general, lang, chatLang: 'auto', voiceInput: false };
    await page.route('**/api/state', route => route.fulfill({ json: state }));
    await page.route('**/api/life/history**', route => route.fulfill({ json: { summary: '', messages: [] } }));
    const fontErrors: string[] = [];
    page.on('response', r => { if (r.url().includes('/fonts/') && !r.ok()) fontErrors.push(r.url()); });
    await bootChat(page);
    await page.evaluate(() => document.fonts.ready);
    await expect(page.locator('.dialog-box')).toHaveAttribute('lang', lang);
    const uiFont = await page.locator('.dialog-box').evaluate(el => getComputedStyle(el).fontFamily);
    expect(uiFont).toContain(lang === 'ja' ? 'Noto Sans JP' : 'Noto Sans SC');
    for (const viewport of [{ width: 1440, height: 900 }, { width: 960, height: 600 }, { width: 800, height: 450 }]) {
      await page.setViewportSize(viewport);
      const dialog = await page.locator('.dialog-box').boundingBox();
      const toolbar = await page.locator('.chat-toolbar').boundingBox();
      expect(toolbar!.width).toBeLessThan(60);
      expect(toolbar!.height).toBeGreaterThan(toolbar!.width);
      expect(dialog!.x + dialog!.width + 12).toBeLessThan(toolbar!.x);
      expect(toolbar!.y).toBeGreaterThanOrEqual(0);
      expect(toolbar!.y + toolbar!.height).toBeLessThanOrEqual(viewport.height);
      const input = await page.locator('.input-row input').boundingBox();
      expect(input!.width).toBeGreaterThan(100);
      expect(input!.y + input!.height).toBeLessThanOrEqual(viewport.height);
    }
    expect(fontErrors).toEqual([]);
  });
}

test("a print reacts without changing clothes, opening an editor or requesting motion under reduced motion", async ({page}) => {
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.goto('/#/settings');
  await page.locator('[aria-controls=config-customize]').click();
  const button = page.locator('[data-appearance=momo-k2]');
  const selection = await button.getAttribute('aria-pressed');
  await button.locator('.portrait-print').hover();
  await expect(button.locator('.portrait-greeting')).toHaveCount(0);
  await page.mouse.move(4,4);
  await page.emulateMedia({reducedMotion:'no-preference'});
  const print = button.locator('.portrait-print');
  await print.hover();
  await expect(print.locator('.portrait-greeting')).toHaveCSS('opacity','1');
  await page.mouse.move(4,4);
  await expect(print.locator('.portrait-greeting')).toHaveCSS('opacity','0');
  await expect(button).toHaveAttribute('aria-pressed',selection!);
  await expect(page.getByRole("dialog")).toHaveCount(0);
});
