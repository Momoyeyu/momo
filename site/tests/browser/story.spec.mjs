import { test, expect } from '@playwright/test'

test('desktop: stars follow the opening pointer and the landed photo follows a short drag', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 1000 })
  await page.goto('./')
  const scene = page.getByTestId('meeting-scene')
  await expect(scene).toHaveAttribute('data-animation-progress', '0.0000')
  const sky = page.locator('.meeting-sky')
  const bounds = await sky.boundingBox()
  await page.mouse.move(bounds.x + bounds.width * 0.72, bounds.y + bounds.height * 0.35)
  await expect
    .poll(() => sky.evaluate((el) => parseFloat(el.style.getPropertyValue('--sky-x'))))
    .toBeGreaterThan(0)
  await page.getByTestId('skip-meeting').click()
  await expect(scene).toHaveAttribute('data-landed', 'true')
  const deck = page.getByTestId('moment-deck')
  const box = await deck.boundingBox()
  const x = box.x + box.width / 2,
    y = box.y + box.height / 2
  const card = deck.locator('[data-position=active]')
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x - 32, y)
  await expect.poll(() => card.evaluate((el) => parseFloat(getComputedStyle(el).translate))).toBeLessThan(0)
  await page.mouse.up()
  await expect(card).toHaveCSS('translate', 'none')
  await expect(page.getByTestId('deck-status')).toHaveText('初次见面的房间')
})

for (const [code, width, section, phrase] of [
  ['zh', 1440, 'desktop', '日文'],
  ['en', 390, 'mobile', 'Japanese'],
  ['ja', 320, 'mobile', '日本語'],
]) {
  test(`${section}: ${code} settings examples and FAQ preserve keyboard navigation`, async ({ page }) => {
    await page.setViewportSize({ width, height: 850 })
    await page.goto(code === 'zh' ? './#extensions' : './' + code + '/#extensions')
    const choices = page.locator('#extensions').getByRole('button')
    await expect(choices).toHaveCount(3)
    await expect(choices.first()).toHaveAttribute('aria-pressed', 'true')
    await choices.nth(1).press('Enter')
    await expect(page.locator('#choice-caption')).toContainText(phrase)
    await choices.nth(2).click()
    await expect(page.locator('#choice-caption')).toContainText('MCP')
    await expect(page.locator('#extensions [aria-pressed=true]')).toHaveCount(1)
    const question = page.locator('#faq summary').first()
    const answer = page.locator('#faq details p').first()
    await question.press('Space')
    await expect(answer).toBeVisible()
    await question.press('Enter')
    await expect(answer).toBeHidden()
    await expect(question).toBeFocused()
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  })
}

test('reduced motion: the new illustrations stay still while the controls work', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.goto('./')
  for (const selector of ['.meeting-sky .orbit', '.night-lake .moon', '.night-lake .shore', '.sky-chart']) {
    await expect(page.locator(selector)).toHaveCSS('animation-name', 'none')
  }
  await page.locator('#extensions').getByRole('button').last().click()
  await expect(page.locator('#choice-caption')).toContainText('MCP')
  await expect(page.locator('#choice-caption span')).toHaveCSS('animation-name', 'none')
})
