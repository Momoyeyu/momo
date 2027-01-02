import { test, expect } from '@playwright/test'
import { copy, localePath } from '../../docs/.vitepress/theme/product-copy.mjs'

const names = { zh: ['首页', '使用帮助', '开发者'], en: ['Home', 'Guides', 'Developers'], ja: ['ホーム', '使い方', '開発者'] }
const headings = {
  zh: ['初次见面', '让 momo 开口说话', '备份与迁移', '和 momo 一起玩 Minecraft'],
  en: ['Meeting momo', 'Giving momo a voice', 'Backup and migration', 'Playing Minecraft with momo'],
  ja: ['はじめての出会い', 'momo の声を聞く', 'バックアップと移行', 'momo と Minecraft で遊ぶ'],
}
const guidePath = (slug, code = 'zh') => `${localePath(code)}help/${slug}`
const globalNav = page => page.getByTestId('global-navigation')
const guideNav = page => page.getByTestId('guide-navigation')
const noOverflow = async page => {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
}

for (const code of ['zh', 'en', 'ja']) {
  test(`desktop: ${code} global navigation stays at the same level through the guide routes`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 1000 })
    await page.goto(`${localePath(code)}`)
    const nav = globalNav(page)
    await expect(nav.getByRole('link')).toHaveText(names[code])
    await expect(nav.getByRole('link', { name: names[code][0], exact: true })).toHaveAttribute('aria-current', 'page')
    await expect(nav.getByRole('link', { name: names[code][1], exact: true })).not.toHaveAttribute('aria-current')
    await nav.getByRole('link', { name: names[code][1], exact: true }).click()
    await expect(page).toHaveURL(guidePath('getting-started', code))
    await expect(page.locator('.help-page article h1')).toHaveText(headings[code][0])
    const gameName = {zh: '共享游戏窗口', en: 'share a game window', ja: 'ゲームウィンドウを共有'}
    const game = page.locator('.help-page article').getByRole('link', {name: gameName[code]})
    expect(await game.evaluate(link => new URL(link.href).pathname)).toBe(guidePath('game-observation', code))
    await game.click()
    await expect(page).toHaveURL(guidePath('game-observation', code))
    await expect(page.locator('.help-page article h1')).toHaveText(headings[code][3])
    await expect(guideNav(page).getByRole('link', {name:'Minecraft'})).toHaveAttribute('aria-current', 'page')
    await guideNav(page).getByRole('link', {name:copy[code].helpNav[0], exact:true}).click()
    await expect(page).toHaveURL(guidePath('getting-started', code))
    await expect(nav.getByRole('link')).toHaveText(names[code])
    await expect(nav.getByRole('link', { name: names[code][1], exact: true })).toHaveAttribute('aria-current', 'page')
    await guideNav(page).getByRole('link', { name: copy[code].helpNav[1], exact: true }).click()
    await expect(page).toHaveURL(guidePath('voice', code))
    await expect(page.locator('.help-page article h1')).toHaveText(headings[code][1])
    await expect(guideNav(page).locator('[aria-current="page"]')).toHaveText(`02${copy[code].helpNav[1]}`)
    // Guides represents the current section; its landing page is a different route.
    await expect(nav.getByRole('link', { name: names[code][1], exact: true })).toHaveAttribute('aria-current', 'true')
    await guideNav(page).getByRole('link', { name: copy[code].helpNav[2], exact: true }).click()
    await expect(page).toHaveURL(guidePath('data', code))
    await expect(guideNav(page).locator('[aria-current="page"]')).toHaveCount(1)
    await expect(page.locator('.help-page article')).toHaveAttribute('lang', copy[code].lang)
    await expect(page.locator('.help-page article h1')).toHaveText(headings[code][2])
    await guideNav(page).getByRole('link', { name: 'Minecraft', exact: true }).click()
    await expect(page).toHaveURL(guidePath('game-observation', code))
    await expect(page.locator('.help-page article h1')).toHaveText(headings[code][3])
    await expect(guideNav(page).locator('[aria-current="page"]')).toHaveText('04Minecraft')
    await expect(page.locator('.wordmark')).toHaveAttribute('href', `${localePath(code)}`)
    await expect(page.locator('html')).toHaveAttribute('lang', copy[code].lang)
    await noOverflow(page)
    await nav.getByRole('link', { name: names[code][0], exact: true }).click()
    await expect(page).toHaveURL(`${localePath(code)}`)
    await expect(nav.getByRole('link', { name: names[code][0], exact: true })).toHaveAttribute('aria-current', 'page')
  })
}

test('desktop: guide language roundtrip retains the article route and localized guide links', async ({ page }) => {
  await page.goto(guidePath('voice'))
  const menu = page.getByTestId('language-menu')
  for (const code of ['en', 'ja', 'zh']) {
    await menu.locator('summary').click()
    await expect(page.getByTestId(`locale-${code}`)).toHaveAttribute('href', guidePath('voice', code))
    await page.getByTestId(`locale-${code}`).click()
    await expect(page).toHaveURL(guidePath('voice', code))
    await expect(page.locator('.help-page article h1')).toHaveText(headings[code][1])
    await expect(globalNav(page).getByRole('link')).toHaveText(names[code])
    await expect(guideNav(page).getByRole('link', { name: copy[code].helpNav[2], exact: true })).toHaveAttribute('href', guidePath('data', code))
    await expect(page.locator('html')).toHaveAttribute('lang', copy[code].lang)
  }
})

test('desktop: guide index and long-form content fit a large desktop viewport', async ({ page }) => {
  await page.setViewportSize({ width: 1938, height: 1080 })
  await page.goto(guidePath('voice', 'en'))
  await expect(globalNav(page).getByRole('link', { name: 'Home', exact: true })).toBeVisible()
  await expect(globalNav(page).getByRole('link', { name: 'Guides', exact: true })).toBeVisible()
  const index = await guideNav(page).boundingBox()
  const article = await page.locator('.help-page article').boundingBox()
  expect(index.x + index.width).toBeLessThan(article.x)
  expect(article.width).toBeLessThanOrEqual(760)
  await expect(page.locator('.help-atmosphere img')).toHaveAttribute('src', '/brand/momo-presence-v2.webp')
  await noOverflow(page)
})

test('desktop: changing guide articles drops the previous article hash from language links', async ({ page }) => {
  await page.goto('/help/voice')
  const heading = await page.locator('.help-page article h2').first().getAttribute('id')
  await page.goto(`/help/voice#${encodeURIComponent(heading)}`)
  await guideNav(page).getByRole('link', { name: '备份与迁移', exact: true }).click()
  await expect(page).toHaveURL('/help/data')
  await page.getByTestId('language-menu').locator('summary').click()
  await expect(page.getByTestId('locale-en')).toHaveAttribute('href', '/en/help/data')
  await page.getByTestId('locale-en').click()
  await expect(page).toHaveURL('/en/help/data')
  await expect(page.locator('.help-page article h1')).toBeInViewport()
})

test('mobile: the global routes and language menu remain keyboard usable without overflow', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 760 })
  await page.goto('/')
  const nav = globalNav(page)
  await expect(nav.getByRole('link', { name: '首页', exact: true })).toBeVisible()
  await expect(nav.getByRole('link', { name: '使用帮助', exact: true })).toBeVisible()
  await expect(nav.getByRole('link', { name: '开发者', exact: true })).toBeVisible()
  await page.keyboard.press('Tab')
  await expect(page.getByRole('link', { name: '跳到正文', exact: true })).toBeFocused()
  await page.keyboard.press('Tab')
  await page.keyboard.press('Tab')
  await expect(nav.getByRole('link', { name: '首页', exact: true })).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(nav.getByRole('link', { name: '使用帮助', exact: true })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(guidePath('getting-started'))
  const summary = page.getByTestId('language-menu').locator('summary')
  await summary.focus()
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('language-menu')).toHaveAttribute('open', '')
  await page.keyboard.press('Escape')
  await expect(summary).toBeFocused()
  await expect(page.getByTestId('language-menu')).not.toHaveAttribute('open', '')
  await summary.press('Enter')
  await page.keyboard.press('Tab')
  await page.keyboard.press('Tab')
  await expect(page.getByTestId('locale-en')).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(guidePath('getting-started', 'en'))
  await guideNav(page).getByRole('link', { name: 'Voice', exact: true }).press('Enter')
  await expect(page).toHaveURL(guidePath('voice', 'en'))
  await expect(nav.getByRole('link', { name: 'Home', exact: true })).toBeVisible()
  await expect(nav.getByRole('link', { name: 'Guides', exact: true })).toBeVisible()
  await noOverflow(page)
  const service = page.locator('.help-page article a[href="https://github.com/Momoyeyu/momo-tts#readme"]')
  await service.scrollIntoViewIfNeeded()
  await expect(service).toBeInViewport()
  await expect(page.locator('.help-page article')).toContainText('Hi，我是 momo')
  await noOverflow(page)
})

test('desktop: the developer reference opens from a guide and returns to the same product', async ({page}) => {
  await page.goto(guidePath('voice'))
  const link = page.getByRole('contentinfo').getByRole('link', {name:'momo-ui'})
  await expect(link).toHaveAttribute('href', '/ui/')
  await link.click()
  await expect(page).toHaveURL('/ui/')
  await expect(page.getByRole('heading',{name:'momo-ui',exact:true})).toBeVisible()
  await expect(globalNav(page).getByRole('link')).toHaveText(names.zh)
  await expect(globalNav(page).locator('a[aria-current]')).toHaveText('开发者')
  await globalNav(page).getByRole('link',{name:'使用帮助'}).click()
  await expect(page.locator('.help-page article h1')).toHaveText(headings.zh[0])
})

test('desktop: guides are available in each language before hydration', async ({ request }) => {
  for (const code of Object.keys(headings)) {
    for (const [index, slug] of ['getting-started', 'voice', 'data', 'game-observation'].entries()) {
      const path = guidePath(slug, code)
      const response = await request.get(path)
      expect(response.status()).toBe(200)
      const html = await response.text()
      expect(html).toContain(`<html lang="${copy[code].lang}"`)
      expect(html).toContain(`<article lang="${copy[code].lang}"`)
      expect(html).toContain(headings[code][index])
      expect(html).toContain(`rel="canonical" href="https://momo.momoyeyu.com${path}"`)
      for (const other of Object.keys(headings)) {
        expect(html).toContain(`hreflang="${copy[other].lang}" href="https://momo.momoyeyu.com${guidePath(slug, other)}"`)
      }
    }
  }
})

test('desktop: a legacy guide bookmark keeps its section on redirect and language change', async ({ page }) => {
  const anchor = '网页管理'
  const heading = page.locator('article h2[id="' + anchor + '"]')
  await page.goto('/help/voice?lang=en&from=setup#' + encodeURIComponent(anchor))
  await expect(page).toHaveURL(guidePath('voice', 'en') + '?from=setup#' + encodeURIComponent(anchor))
  await expect(heading).toContainText('Listen, switch and replay')
  await expect(heading).toBeInViewport()
  await page.getByTestId('language-menu').locator('summary').click()
  await page.getByTestId('locale-ja').click()
  await expect(page).toHaveURL(guidePath('voice', 'ja') + '#' + encodeURIComponent(anchor))
  await expect(heading).toContainText('試聴と切り替え、もう一度聞く方法')
  await expect(heading).toBeInViewport()
})

test('mobile: the upgrade steps stay in view when switching languages from an old desktop install', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 740 })
  await page.goto(guidePath('data') + '#upgrade')
  for (const code of ['zh', 'en', 'ja']) {
    if (code !== 'zh') {
      await page.getByTestId('language-menu').locator('summary').click()
      await page.getByTestId('locale-' + code).click()
    }
    await expect(page).toHaveURL(guidePath('data', code) + '#upgrade')
    const section = page.locator('article h2#upgrade')
    await expect(section).toContainText('Electron')
    await expect(section).toBeInViewport()
    const versions = page.locator('article table').first()
    await expect(versions).toContainText('v0.3.2')
    await expect(versions).toContainText('0.4.0')
    await expect(versions).toContainText('0.4.1')
    await page.evaluate(() => document.fonts.ready)
    expect(await versions.evaluate(table => table.scrollWidth - table.clientWidth)).toBeLessThanOrEqual(1)
    await noOverflow(page)
  }
})

test('desktop: apostrophes use the local font metrics in each language', async ({ page }) => {
  for (const code of ['zh', 'en', 'ja']) {
    await page.goto(guidePath('data', code))
    const em = await page.locator('article').evaluate(async article => {
      const sample = document.createElement('span')
      sample.textContent = '’'
      sample.style.cssText = 'position:fixed;visibility:hidden;font-size:100px;letter-spacing:0'
      article.append(sample)
      try {
        const style = getComputedStyle(sample)
        await document.fonts.load(style.font, sample.textContent)
        return sample.getBoundingClientRect().width / parseFloat(style.fontSize)
      } finally {
        sample.remove()
      }
    })
    expect(em).toBeGreaterThan(0)
    if (code === 'zh') expect(em).toBeGreaterThan(0.8)
    else expect(em).toBeLessThan(0.45)
  }
})

test('mobile: all translated articles fit a narrow phone, including setup and troubleshooting', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 740 })
  for (const code of Object.keys(headings)) {
    for (const slug of ['getting-started', 'voice', 'data', 'game-observation']) {
      await page.goto(guidePath(slug, code))
      await page.evaluate(() => document.fonts.ready)
      await noOverflow(page)
      await expect(guideNav(page).locator('[aria-current="page"]')).toHaveCount(1)
      expect(await page.locator('article').evaluate(article => article.scrollWidth - article.clientWidth)).toBeLessThanOrEqual(1)
    }
  }
})
