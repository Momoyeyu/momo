import {test, expect} from './fixtures';
import {openApp} from './helpers';

test('title menu hints are plain text', async ({page}) => {
  await openApp(page);
  const hints = page.locator('.title-menu .mi-hint');
  await expect(hints).toHaveText(['boot', 'config']);
  for (const hint of await hints.all()) {
    await expect(hint).toHaveCSS('border-top-width', '0px');
    await expect(hint).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(hint).toHaveCSS('text-transform', 'uppercase');
  }
});

test('uninstall confirmation leaves room below its footer divider', async ({page}) => {
  await page.route(/\/api\/mods$/, route => route.fulfill({json:{
    mods:[{id:'demo.content', name:'Fixture mod', enabled:false, resources:[]}],
  }}));
  await openApp(page, 'settings');
  await page.locator('#config-customize').getByRole('button',{name:'管理模组',exact:true}).click();
  const library = page.getByRole('dialog',{name:'模组库',exact:true});
  await library.getByRole('button',{name:'卸载 Fixture mod',exact:true}).click();
  const dialog = page.getByRole('dialog',{name:'卸载模组',exact:true});
  await expect(dialog.getByText('Fixture mod',{exact:true})).toBeVisible();
  const footer = dialog.locator('.modal-foot');
  const action = footer.getByRole('button',{name:'卸载模组'});
  await expect(action).toBeVisible();
  await expect(footer).toHaveCSS('border-top-width', '1px');
  expect(await action.evaluate(button =>
    button.getBoundingClientRect().top - button.parentElement!.getBoundingClientRect().top,
  )).toBeGreaterThanOrEqual(12);
});

for (const width of [640, 960, 1280]) {
  test(`settings action icons align in three languages at ${width}px`, async ({page, request}) => {
    const state = await (await request.get('/api/state')).json();
    await page.setViewportSize({width, height: width * 9 / 16});
    await page.route('**/api/state', route => route.fulfill({json: state}));
    await page.route('**/api/intro', route => route.fulfill({json: {phase: 'completed', configurationValid: true}}));
    await page.route('**/api/mods', route => route.fulfill({
      json: {mods: [{id: 'momo.qq', name: 'QQ', enabled: false, resources: []}]},
    }));

    for (const lang of ['zh', 'en', 'ja']) {
      state.settings.general.lang = lang;
      await page.goto('/#/settings');
      await page.reload();
      await expect(page.locator('html')).toHaveAttribute('lang', lang === 'zh' ? 'zh-CN' : lang);
      await expect(page.locator('.config-index button')).toHaveCount(7, {timeout: 2000});
      const back = page.locator('.config-header [data-intro=settings-back]');
      await expect(back).toHaveText('');
      await expect(back).toHaveAccessibleName({zh:'返回',en:'Back',ja:'戻る'}[lang]!);
      await expect(back.locator('svg')).toBeVisible();
      const backBox = (await back.boundingBox())!;
      const titleBox = (await page.locator('.config-header h1').boundingBox())!;
      expect(backBox.width).toBe(44);
      expect(backBox.x + backBox.width).toBeLessThan(titleBox.x);
      const customize = page.locator('#config-customize');
      await expect(customize.getByRole('heading', {level: 2})).toHaveText(
        {zh:'定制',en:'Customize',ja:'カスタム'}[lang]!,
      );
      const library = customize.locator('.customize-library');
      const gallery = customize.locator('.portrait-picker');
      const cards = gallery.getByRole('button');
      await expect(cards).toHaveCount(2);
      const manageMods = library.locator('button.settings-entry');
      await expect(library).not.toContainText(/QQ|Minecraft/);
      await expect(manageMods).toHaveAccessibleName(/\S/);
      await expect(manageMods.locator('svg')).toBeVisible();
      for (const button of await cards.all()) {
        await expect(button).toHaveAccessibleName(/K[12]/);
        await expect(button.locator("img").first()).toBeVisible();
        expect(await button.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      }
      const dialogue = page.locator('#config-dialogue > .config-card');
      const switches = dialogue.locator('.dialogue-switches').getByRole('switch');
      await expect(switches).toHaveCount(2);
      const [statusToggle, proactiveToggle] = await Promise.all(
        (await switches.all()).map(toggle => toggle.boundingBox()),
      );
      if (width >= 960) {
        expect(statusToggle!.y).toBeCloseTo(proactiveToggle!.y, 0);
        expect(statusToggle!.x + statusToggle!.width).toBeLessThan(proactiveToggle!.x);
      } else {
        expect(statusToggle!.x).toBeCloseTo(proactiveToggle!.x, 0);
        expect(statusToggle!.y + statusToggle!.height).toBeLessThan(proactiveToggle!.y);
      }
      await expect(dialogue.locator('.config-preview')).toBeVisible();
      await expect(dialogue.getByRole('button')).toHaveCount(1);
      await expect(dialogue.getByRole('button')).toHaveClass(/\bhint\b/);
      const left = (await cards.first().boundingBox())!;
      const right = (await cards.last().boundingBox())!;
      const modBox = (await manageMods.boundingBox())!;
      expect(left.width).toBeCloseTo(right.width, 0);
      expect(left.y).toBeCloseTo(right.y, 0);
      expect(left.x + left.width).toBeLessThan(right.x);
      expect(modBox.height).toBeGreaterThanOrEqual(44);
      if (width >= 960) {
        expect(right.x + right.width).toBeLessThan(modBox.x);
        expect((await gallery.boundingBox())!.y).toBeCloseTo(modBox.y, 0);
      } else {
        expect(left.x).toBeCloseTo(modBox.x, 0);
        expect(left.y + left.height).toBeLessThan(modBox.y);
      }
      await page.evaluate(() => document.fonts.ready);
      const languageFields = page.locator('#config-language .sel-face');
      await expect(languageFields).toHaveCount(2);
      const interfaceLanguage = (await languageFields.nth(0).boundingBox())!;
      const chatLanguage = (await languageFields.nth(1).boundingBox())!;
      expect(interfaceLanguage).not.toBeNull();
      expect(chatLanguage).not.toBeNull();
      expect(interfaceLanguage.x + interfaceLanguage.width).toBeLessThan(chatLanguage.x);
      expect(interfaceLanguage.y).toBeCloseTo(chatLanguage.y, 0);
      expect(interfaceLanguage.width).toBeCloseTo(chatLanguage.width, 0);
      expect(interfaceLanguage.width).toBeLessThanOrEqual(144);

      const operations = page.locator('#config-operations');
      await expect(operations.getByRole('switch')).toHaveCount(2);
      await expect(operations.locator('.sel-face')).toHaveCount(0);

      const dataRows = page.locator('#config-data > .config-card > :is(.settings-entry,.opt-row)');
      await expect(dataRows).toHaveCount(2);
      await expect(dataRows.first().locator('.opt-label')).toHaveText({zh:'记忆',en:'Memory',ja:'記憶'}[lang]!);
      const transferActions = dataRows.last().locator('.opt-ctl').getByRole('button');
      await expect(transferActions).toHaveCount(2);
      const [exportTip, importTip] = {zh:['导出','导入'],en:['Export','Import'],ja:['書き出し','読み込み']}[lang]!;
      await expect(transferActions.first()).toHaveAttribute('data-tip', exportTip);
      await expect(transferActions.last()).toHaveAttribute('data-tip', importTip);
      const [exportBox, importBox] = await Promise.all(
        (await transferActions.all()).map(action => action.boundingBox()),
      );
      expect(exportBox!.y).toBeCloseTo(importBox!.y, 0);
      expect(exportBox!.x + exportBox!.width).toBeLessThan(importBox!.x);

      const actions = page.locator([
        '#config-data .opt-ctl > button',
        '#config-sound .opt-ctl > button:not(.sel-face, [role="switch"])',
      ].join(', '));
      await expect(actions).toHaveCount(8);
      const entries = page.locator('button.settings-entry');
      await expect(entries).toHaveCount(4);
      for (const entry of await entries.all()) {
        await expect(entry).toHaveAccessibleName(/\S/);
        await expect(entry).toHaveAttribute("aria-haspopup","dialog");
        expect(await entry.evaluate(el=>el.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
      }
      for (const action of await actions.all()) {
        await expect(action).toHaveCSS('border-top-color', 'rgba(0, 0, 0, 0)');
      }
      expect(await actions.evaluateAll(buttons => buttons.filter(button => {
        const bounds = button.getBoundingClientRect();
        const row = button.closest('.opt-row, .config-model-row')!.getBoundingClientRect();
        const label = button.getAttribute('aria-label');
        const leadsGroup = button.nextElementSibling?.matches('button');
        return bounds.width !== 34 || bounds.height !== 34
          || (leadsGroup ? bounds.right > row.right : Math.abs(bounds.right - row.right) > 1)
          || button.textContent !== '' || !button.querySelector('svg')
          || !label || !button.getAttribute('data-tip');
      }).map(button => button.getAttribute('aria-label'))), `${lang} at ${width}px`).toEqual([]);
      expect(await page.locator('.config-scroll').evaluate(el=>el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    }
  });
}
