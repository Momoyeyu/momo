import { test, expect } from '@playwright/test'
import { copy, localePath } from '../../docs/.vitepress/theme/product-copy.mjs'

const labels = {
  zh: ['播放进度', '音量'],
  en: ['Playback position', 'Volume'],
  ja: ['再生位置', '音量'],
}

for (const locale of ['zh', 'en', 'ja']) {
  test('mobile: player units and credit links keep keyboard focus · ' + locale, async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 })
    await page.emulateMedia({ reducedMotion: 'reduce' })
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    page.on('console', message => {
      if (/hydration/i.test(message.text())) errors.push(message.text())
    })
    await page.goto(localePath(locale) + '#soundtrack')
    const player = page.locator('#soundtrack')
    const [seek, level] = labels[locale]
    const position = player.getByRole('slider', { name: seek })
    const volume = player.getByRole('slider', { name: level })
    await expect(position).toHaveAttribute('aria-valuetext', /^0:00 \/ \d+:\d\d$/)
    await expect(position).toHaveAttribute('step', '1')
    expect(Number(await position.getAttribute('max'))).toBeGreaterThan(100)
    await volume.press('ArrowLeft')
    await expect(volume).toHaveAttribute('aria-valuetext', '99%')
    await expect(position).toHaveValue('0')
    await expect(player.locator('audio')).toHaveJSProperty('paused', true)

    const footer = page.getByRole('contentinfo')
    const toggle = footer.getByRole('button', { name: copy[locale].credits })
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await toggle.press('Space')
    await expect(toggle).toHaveAttribute('aria-controls', 'credits')
    await page.keyboard.press('Tab')
    const source = footer.getByRole('link', { name: copy[locale].assetSource, exact: true })
    await expect(source).toBeFocused()
    await expect(footer.locator('#credits')).toContainText(copy[locale].creditsBody)
    await page.keyboard.press('Escape')
    await expect(toggle).toBeFocused()
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await expect(footer.locator('#credits')).toHaveCount(0)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    expect(errors).toEqual([])
  })
}
