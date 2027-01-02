import { test, expect } from '@playwright/test'

for (const [name, width, height] of [
  ['desktop', 1440, 900],
  ['mobile', 667, 807],
]) {
  test(`${name}: soundtrack plays one full track at a time on demand`, async ({ page }) => {
    await page.setViewportSize({ width, height })
    const fetched = []
    page.on('request', (request) => {
      if (request.url().includes('/soundtrack/')) fetched.push(request.url())
    })
    await page.goto('./')
    const section = page.locator('#soundtrack')
    await section.scrollIntoViewIfNeeded()
    const tracks = section.getByRole('list').getByRole('button')
    await expect(tracks).toHaveCount(12)
    expect(fetched).toEqual([])
    const audio = section.locator('audio')
    const successful = page.waitForResponse(
      (response) => response.url().endsWith('/night-ost.mp3') && response.ok(),
    )
    await tracks.nth(3).click()
    await successful
    await expect(tracks.nth(3)).toHaveAttribute('aria-current', 'true')
    await expect
      .poll(() => audio.evaluate((player) => (player.paused ? 0 : player.duration)))
      .toBeGreaterThan(180)
    await expect(audio).not.toHaveAttribute('controls')
    const disc = section.locator('.turntable')
    await expect(disc).toHaveClass(/is-turning/)
    const indicator = tracks.nth(3).locator('.equalizer')
    await expect(indicator).toBeVisible()
    await expect(indicator).toHaveAttribute('data-active', 'true')
    await expect(indicator).toHaveAttribute('aria-hidden', 'true')
    // Stall only the playback indicator. The selected track must stay pausable.
    await audio.dispatchEvent('waiting')
    await expect(indicator).not.toHaveAttribute('data-active', 'true')
    await expect(disc).not.toHaveClass(/is-turning/)
    await expect(section.getByRole('button', { name: '暂停', exact: true })).toBeVisible()
    await audio.dispatchEvent('playing')
    await expect(indicator).toHaveAttribute('data-active', 'true')
    await expect(disc).toHaveClass(/is-turning/)
    await section.getByRole('button', { name: '暂停', exact: true }).click()
    await expect(audio).toHaveJSProperty('paused', true)
    await expect(disc).not.toHaveClass(/is-turning/)
    const position = section.getByRole('slider', { name: '播放进度' })
    await position.click()
    await expect
      .poll(() => audio.evaluate((player) => player.currentTime / player.duration))
      .toBeCloseTo(0.5, 1)
    await position.press('Home')
    await position.press('ArrowRight')
    await expect(position).toHaveValue('1')
    await expect(position).toHaveAttribute('aria-valuetext', /^0:01 \/ \d+:\d\d$/)
    await expect(audio).toHaveJSProperty('paused', true)
    const volume = section.getByRole('slider', { name: '音量' })
    await volume.press('ArrowLeft')
    await expect(audio).toHaveJSProperty('volume', 0.99)
    await section.getByRole('button', { name: '静音', exact: true }).click()
    await expect(audio).toHaveJSProperty('muted', true)
    await expect(volume).toHaveValue('0')
    await expect(volume).toHaveAttribute('aria-valuetext', '0%')
    await section.getByRole('button', { name: '取消静音', exact: true }).press('Enter')
    await expect(volume).toHaveValue('99')
    await expect(audio).toHaveJSProperty('muted', false)
    await section.getByRole('button', { name: '播放', exact: true }).press('Enter')
    await expect.poll(() => audio.evaluate((player) => !player.paused && player.currentTime > 1)).toBe(true)
    await tracks.nth(1).click()
    await expect(tracks.nth(1)).toHaveAttribute('aria-current', 'true')
    await expect
      .poll(() =>
        audio.evaluate(
          (player) =>
            !player.paused && player.duration > 155 && player.currentSrc.endsWith('connection-ost.mp3'),
        ),
      )
      .toBe(true)
    await tracks.last().click()
    await expect(tracks.last()).toHaveAttribute('aria-current', 'true')
    await expect.poll(() => audio.evaluate(player =>
      !player.paused && player.currentSrc.endsWith('lamp-ost.mp3') && player.currentTime > 0)).toBe(true)
    await expect(audio).toHaveCount(1)
    expect(await section.evaluate((el) => el.scrollWidth)).toBeLessThanOrEqual(width)
  })
}

test('reduced motion: a chosen track plays without rotating the record or pulsing bars', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.setViewportSize({ width: 320, height: 720 })
  await page.goto('./ja/#soundtrack')
  const section = page.locator('#soundtrack')
  await section.getByRole('button', { name: '再生', exact: true }).click()
  await expect(section.locator('audio')).toHaveJSProperty('paused', false)
  await expect(section.locator('.turntable .paper')).toHaveCSS('animation-name', 'none')
  await expect(section.locator('.equalizer i').first()).toHaveCSS('animation-name', 'none')
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
})
