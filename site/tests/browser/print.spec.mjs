import { test, expect } from '@playwright/test'
import { copy } from '../../docs/.vitepress/theme/product-copy.mjs'

// Compare opaque pixels in the actual composition against a reference drawn
// from the signed export. Merely checking z-index misses parent opacity,
// text overlays, desktop-only filters and a cropped autograph.
async function checkInk(page) {
  const portrait = page.locator('.momo-character-proof img')
  await expect(portrait).toHaveAttribute('src', '/momo/media/momo-k1-signed.webp')
  await portrait.evaluate(async (el) => {
    el.scrollIntoView({ block: 'center', behavior: 'instant' })
    await el.decode()
    await document.fonts.ready
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  })
  const screenshot = (await page.screenshot()).toString('base64')
  const inks = await portrait.evaluate(async (el, png) => {
    const photo = new Image()
    photo.src = 'data:image/png;base64,' + png
    await photo.decode()
    const ratio = photo.naturalWidth / innerWidth
    const box = el.getBoundingClientRect()
    const scale = ratio * Math.min(box.width / el.naturalWidth, box.height / el.naturalHeight)
    const w = scale * el.naturalWidth, h = scale * el.naturalHeight
    const x = ratio * (box.x + box.width / 2) - w / 2
    const y = ratio * (box.y + box.height / 2) - h / 2
    const canvas = document.createElement('canvas')
    canvas.width = photo.naturalWidth
    canvas.height = photo.naturalHeight
    const ctx = canvas.getContext('2d')
    ctx.drawImage(photo, 0, 0)
    const actual = ctx.getImageData(0, 0, canvas.width, canvas.height).data
    ctx.clearRect(0, 0, canvas.width, canvas.height)
    ctx.drawImage(el, x, y, w, h)
    const source = ctx.getImageData(0, 0, canvas.width, canvas.height).data
    function check(left, top, right, bottom, light) {
      let pixels = 0, visible = 0
      for (let j = Math.round(y + h * top); j < y + h * bottom; j++) {
        for (let i = Math.round(x + w * left); i < x + w * right; i++) {
          const k = (j * canvas.width + i) * 4
          if (source[k + 3] < 205 || source[k] < light) continue
          pixels++
          // Object-fit rounds the raster origin to the device-pixel grid.
          const stride = canvas.width * 4
          if ([k, k - 4, k + 4, k - stride, k + stride].some(offset =>
            Math.abs(source[k] - actual[offset]) + Math.abs(source[k + 1] - actual[offset + 1]) +
            Math.abs(source[k + 2] - actual[offset + 2]) < 110
          )) visible++
        }
      }
      return { pixels, fraction: visible / pixels }
    }
    return {
      face: check(.36, .1, .65, .25, 0),
      mark: check(.68, .92, .99, .99, 160),
      fits: y >= -1 && y + h <= canvas.height + 1 && x >= -1 && x + w <= canvas.width + 1,
    }
  }, screenshot)
  expect(inks.fits).toBe(true)
  expect(inks.face.pixels).toBeGreaterThan(1000)
  expect(inks.face.fraction).toBeGreaterThan(.91)
  // Thin calligraphic strokes are antialiased at phone scale.
  expect(inks.mark.pixels).toBeGreaterThan(20)
  expect(inks.mark.fraction).toBeGreaterThan(.55)
}

test('desktop: K1 stays in front of the four room plates and the time of day reverses', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 })
  await page.goto('./')
  await expect(page.locator('.product-chapters')).toHaveClass(/chapters-enhanced/)
  const rooms = page.locator('.room-view img')
  await expect(rooms).toHaveCount(4)
  // Sample each fully visible period, then scroll back through all four.
  const chapter = page.locator('#together')
  for (const [progress, day, dusk, night] of [
    [.1, 0, 0, 0], [.38, 1, 0, 0], [.48, 1, 1, 0], [.96, 1, 1, 1],
    [.48, 1, 1, 0], [.38, 1, 0, 0], [.1, 0, 0, 0],
  ]) {
    await page.evaluate(progress => {
      const chapter = document.getElementById('together')
      const stage = chapter.querySelector('.chapter-stage')
      scrollTo({ top: scrollY + chapter.getBoundingClientRect().top + (chapter.offsetHeight - stage.offsetHeight) * progress, behavior: 'instant' })
    }, progress)
    await expect.poll(async () => Math.abs(Number(await chapter.getAttribute('data-progress')) - progress)).toBeLessThan(.001)
    await expect(rooms.nth(1)).toHaveCSS('opacity', String(day))
    await expect(rooms.nth(2)).toHaveCSS('opacity', String(dusk))
    await expect(rooms.nth(3)).toHaveCSS('opacity', String(night))
    await rooms.evaluateAll(els => Promise.all(els.map(el => el.decode())))
    await checkInk(page)
  }
})

for (const [project, width, height, locale] of [
  ['reduced motion', 1440, 1000, 'en'],
  ['desktop', 667, 807, 'ja'],
  ['mobile', 390, 844, 'zh'],
]) {
  test(`${project}: signed portrait and reversible sample bookmark in ${locale}`, async ({ page }) => {
    if (project === 'reduced motion') await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.setViewportSize({ width, height })
    await page.goto(locale === 'zh' ? './' : './' + locale + '/')
    await expect(page.locator('.photo-caption')).toContainText('K1')
    await checkInk(page)
    const pin = page.locator('.ticket-pin')
    const response = page.locator('#sample-answer')
    const answer = await response.textContent()
    await expect(pin).toHaveAttribute('aria-pressed', 'true')
    await pin.press('Space')
    await expect(pin).toHaveAttribute('aria-pressed', 'false')
    await expect(page.locator('.archive-papers')).toHaveAttribute('data-pinned', 'false')
    await expect(response.locator('.reply-bookmark')).toHaveCount(0)
    await expect(response).toHaveText(answer)
    await pin.press('Enter')
    await expect(pin).toHaveAttribute('aria-pressed', 'true')
    await expect(response.locator('.reply-bookmark')).toHaveCount(1)
    await expect(response).toHaveText(answer)
    await expect(page.locator('.archive-papers')).toHaveAttribute('data-pinned', 'true')
    await expect(page.locator('.archive-entry')).toHaveCount(3)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await page.getByRole('button', { name: copy[locale].credits }).click()
    await expect(page.locator('#credits')).toContainText('K1')
    await expect(page.locator('#credits')).toContainText('K2')
    await expect(page.locator('.copyright')).toContainText('© 2026 Momoyeyu')
    await expect(page.locator('.copyright a')).toHaveAttribute('href', 'https://github.com/Momoyeyu/momo/blob/master/LICENSE.md')
    await expect(page.locator('a[href$="/releases/tag/v0.4.1"]').first()).toBeVisible()
  })
}

test('mobile: the poster stays still until play, even with motion enabled', async ({ page }) => {
  const media = []
  page.on('request', request => { if (request.url().endsWith('.webm')) media.push(request.url()) })
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('./')
  const video = page.getByTestId('hero-video')
  await expect(video).toBeInViewport()
  await page.evaluate(() => document.fonts.ready)
  await page.waitForTimeout(350)
  await expect(video).not.toHaveAttribute('src')
  expect(media).toHaveLength(0)
  await page.getByTestId('video-toggle').click()
  await expect.poll(() => video.evaluate(v => !v.paused && v.currentTime > 0)).toBe(true)
  expect(media.length).toBeGreaterThan(0)
  await expect(video).toHaveJSProperty('muted', true)
})

test('desktop: missing signed plate falls back without exposing a broken image or shifting copy', async ({ page }) => {
  await page.route('**/media/momo-k1-signed.webp', route => route.abort())
  await page.goto('./#together')
  await expect(page.locator('.room-fallback')).toBeVisible()
  await expect(page.locator('#together h2')).toBeInViewport()
  await expect(page.locator('.ticket-pin')).toBeEnabled()
})
