import {test, expect} from './fixtures';
import {zh} from '../src/i18n/zh';
import {en} from '../src/i18n/en';
import {ja} from '../src/i18n/ja';

for (const lang of ['zh','en','ja'] as const) {
  test(`sound preview is available from the sound chapter in ${lang}`, async ({page, request}, info) => {
    await page.setViewportSize({width:1280, height:720});
    const state = await (await request.get('/api/state')).json();
    Object.assign(state.settings.general, {lang, sfxVolume:35, sfxMuted:false});
    await page.route('**/api/state', r => r.fulfill({json:state}));
    await page.goto('/#/settings');
    await page.locator('[data-intro=tab-sound]').click();
    const panel = page.locator('#config-sound');
    // The portrait voice is selectable. Volume and playback remain inline.
    await expect(panel.locator('.voice-picker .sel-face')).toHaveCount(1);
    await expect(panel.locator('.sel-face:not(.voice-picker .sel-face)')).toHaveCount(0);
    const words = {zh,en,ja}[lang].settings;
    const play = panel.getByRole('button', {
      name:words.audioPlay.replace('{channel}', words.sfxVolume), exact:true,
    });
    await expect(play).toBeEnabled();
    await play.click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(play).toBeFocused();
    await page.screenshot({path:info.outputPath('sound-preview.png')});
  });
}
