import { test, expect } from '@playwright/test'
import { mkdirSync } from 'node:fs'
import { copy, localePath } from '../../docs/.vitepress/theme/product-copy.mjs'
const evidence=process.env.MOMO_SITE_EVIDENCE||'.playwright-evidence'
mkdirSync(evidence,{recursive:true})
for (const code of ['zh','en','ja']) {
  test(`desktop: ${code} SSR language, full product content, menu and local guide`,async({page,request})=>{
    const path=`/momo${localePath(code)}`
    const t=copy[code]
    const openDeck = async () => {
      await page.getByTestId('skip-meeting').click()
      await expect(page.getByTestId('meeting-scene')).toHaveAttribute('data-landed','true')
    }
    const response=await request.get(path)
    const html=await response.text()
    expect(response.status()).toBe(200)
    expect(html).toContain(`<html lang="${t.lang}"`)
    expect(html).toContain(t.hero[0])
    expect(html).toContain(t.horizon.nowItems[0])
    expect(html).toContain('hreflang="en"')
    expect(html).toContain('hreflang="ja"')
    expect(html).toContain(`rel="canonical" href="https://momoyeyu.github.io${path}"`)
    await page.setViewportSize({width:1440,height:1000})
    const errors=[];page.on('pageerror',e=>errors.push(e.message))
    await page.goto(path)
    await page.evaluate(()=>document.fonts.ready)
    await expect(page.locator('h1')).toHaveText(t.hero.join(''))
    await expect(page.locator('html')).toHaveAttribute('lang',t.lang)
    const menu=page.getByTestId('language-menu')
    await menu.locator('summary').click()
    await expect(menu).toHaveAttribute('open','')
    await page.keyboard.press('Escape')
    await expect(menu).not.toHaveAttribute('open','')
    await expect(menu.locator('summary')).toBeFocused()
    await menu.locator('summary').click()
    await page.locator('h1').click()
    await expect(menu).not.toHaveAttribute('open','')
    const github=page.getByRole('link',{name:t.github})
    await expect(github.locator('svg')).toHaveCount(1)
    await expect(github).toHaveAttribute('href','https://github.com/Momoyeyu/momo')
    expect(await page.locator('html').evaluate(el=>el.scrollWidth<=innerWidth)).toBe(true)
    await openDeck()
    await expect(page.locator('#voice .voice-service-link')).toHaveAttribute('href','https://github.com/Momoyeyu/momo-tts')
    await expect(page.locator('#voice .response-footnote')).toHaveText(t.voice.note)
    await expect(page.locator('#voice .text-link')).toHaveAttribute('href', path + 'help/voice')
    await page.getByTestId('deck-next').click()
    await expect(page.getByTestId('deck-status')).toHaveText(t.themes[1])
    expect(await page.locator('[data-position="active"]').evaluate(el=>el.scrollHeight<=el.clientHeight+2)).toBe(true)
    await page.getByTestId('deck-next').click()
    expect(await page.locator('[data-position="active"]').evaluate(el=>el.scrollHeight<=el.clientHeight+2)).toBe(true)
    await page.getByTestId('deck-next').click()
    await page.getByTestId('video-toggle').click()
    await page.screenshot({path:`${evidence}/desktop-${code}.png`,fullPage:true,animations:'disabled'})
    await page.locator('#faq summary').first().click()
    await expect(page.locator('#faq details').first()).toHaveAttribute('open','')
    const links=[...new Set(await page.locator('a[href]').evaluateAll(nodes=>nodes.map(n=>n.href)))]
    const documents=new Map()
    for(const href of links){
      const url=new URL(href)
      if(url.origin!==new URL(page.url()).origin)continue
      expect(url.pathname.startsWith('/momo/')).toBe(true)
      // Fragments address sections of the same static document.
      if(!documents.has(url.pathname)){
        const result=await request.get(url.origin + url.pathname)
        expect(result.status(),url.href).toBe(200)
        documents.set(url.pathname,await result.text())
      }
      if(url.hash)expect(documents.get(url.pathname)).toContain(`id="${decodeURIComponent(url.hash.slice(1))}"`)
    }
    await page.goto(path)
    await openDeck()
    await page.getByTestId('deck-next').click()
    await expect(page.getByTestId('deck-status')).toHaveText(t.themes[1])
    await page.locator('.chapter-index a[href="#memory"]').click()
    await expect(page).toHaveURL(new RegExp(`${path}#memory$`))
    await menu.locator('summary').click()
    const next=code==='zh'?'en':code==='en'?'ja':'zh'
    await expect(page.getByTestId(`locale-${next}`)).toHaveAttribute('href',`/momo${localePath(next)}#memory`)
    await page.getByTestId(`locale-${next}`).click()
    await expect(page).toHaveURL(new RegExp(`/momo${localePath(next)}#memory$`))
    await expect(page.locator('html')).toHaveAttribute('lang',copy[next].lang)
    await page.goto(path)
    await page.getByRole('link',{name:t.guide,exact:true}).click()
    await expect(page.locator('.help-page article h1')).toBeVisible()
    if(code!=='zh') {
      await expect(page.locator('.help-page article')).toHaveAttribute('lang', t.lang)
      const voiceLink=page.locator('.help-page article a').filter({hasText:'TTS'})
      await expect(voiceLink).toHaveAttribute('href',/voice$/)
      expect(await voiceLink.evaluate(link=>new URL(link.href).pathname)).toBe(`${path}help/voice`)
      await voiceLink.click()
      await expect(page).toHaveURL(`${path}help/voice`)
      await page.reload()
      await expect(page.locator('.help-page article')).toHaveAttribute('lang', t.lang)
      await page.goBack()
      await expect(page.locator('.help-page article')).toHaveAttribute('lang', t.lang)
    }
    await page.getByRole('link',{name:t.back,exact:true}).click()
    await expect(page.locator('h1')).toHaveText(t.hero.join(''))
    expect(errors).toEqual([])
  })
}

for (const code of ['zh', 'en', 'ja']) {
  test(`mobile: ${code} translated clip follows seeking without moving the picture`, async ({page}) => {
    const t = copy[code]
    await page.setViewportSize({width:320,height:740})
    await page.goto('/momo' + localePath(code))
    await page.evaluate(() => document.fonts.ready)
    const clip = page.getByTestId('hero-video')
    const subtitle = page.getByTestId('clip-subtitle')
    const card = page.locator('.room-card')
    await expect(clip).not.toHaveAttribute('src')
    await expect(clip).toHaveAccessibleDescription(t.clip.join(' '))
    await expect(subtitle).toHaveText(t.clip[1])
    await expect(page.locator('.echo-question')).toHaveText(t.taglineQuestion)
    const size = () => clip.evaluate(video => [video.clientWidth,video.clientHeight])
    const steady = await size()
    const button = page.getByTestId('video-toggle')
    await button.click()
    await expect.poll(() => clip.evaluate(v => v.currentTime)).toBeGreaterThan(0)
    await button.click()
    await expect(clip).toHaveJSProperty('paused',true)
    await expect(button).toHaveAccessibleName(t.play)
    for (const [index, at] of [1.5,5,8,11,15,18,1.5].entries()) {
      await clip.evaluate((v,time) => { v.currentTime = time },at)
      await expect(subtitle).toHaveText(t.clip[index % t.clip.length])
      expect(await size()).toEqual(steady)
      expect(await card.evaluate(el => el.scrollHeight-el.clientHeight)).toBeLessThanOrEqual(1)
      expect(await subtitle.evaluate(el => el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1)
    }
  })

  test(`mobile: ${code} voice guidance stays readable before configuring a service`, async ({page}) => {
    await page.setViewportSize({width:320,height:755})
    await page.goto('/momo' + localePath(code) + '#voice')
    await page.evaluate(() => document.fonts.ready)
    const voice = page.locator('#voice')
    const note = voice.locator('.response-footnote')
    await expect(note).toHaveText(copy[code].voice.note)
    // The voice chapter changes from a pinned scene to normal flow on short screens.
    for (const height of [755, 740]) {
      await page.setViewportSize({width:320,height})
      await expect.poll(() => voice.locator('.chapter-stage').evaluate(el =>
        getComputedStyle(el).position)).toBe(height === 755 ? 'sticky' : 'relative')
      // A short screen returns to normal flow. Center the text there rather
      // than leaving the last line on a fractional viewport boundary.
      if (height === 740) {
        await note.evaluate(el => el.scrollIntoView({block:'center', behavior:'instant'}))
      }
      await expect(note).toBeInViewport({ratio:1})
      expect(await note.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
    }
    const [question, answer] = copy[code].faqs[1]
    const item = page.locator('#faq details').filter({hasText:question})
    await item.locator('summary').click()
    await expect(item.locator('p')).toHaveText(answer)
    await expect(item.locator('p')).toBeVisible()
    expect(await item.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  })
}

for (const code of ['zh', 'en', 'ja']) {
  test(`reduced motion: ${code} cover keeps its line breaks and single-line action across widths`, async ({page}) => {
    await page.emulateMedia({reducedMotion:'reduce'})
    await page.goto('/momo' + localePath(code))
    await page.evaluate(() => document.fonts.ready)
    const intro = page.locator('.first-meeting .intro')
    for (const width of [320, 390, 600, 601, 801, 900, 1101, 1220, 1938]) {
      await page.setViewportSize({width, height:844})
      const layout = await intro.evaluate(el => {
        const lines = selector => {
          const node = el.querySelector(selector)
          return Math.round(node.offsetHeight / parseFloat(getComputedStyle(node).lineHeight))
        }
        const ticket = el.querySelector('a.primary')
        const range = document.createRange()
        range.selectNodeContents(ticket.firstChild)
        return {
          title: lines('h1'), description: lines('p:not(.intro-note)'), note: lines('.intro-note'),
          action: range.getClientRects().length,
          fits: ticket.getBoundingClientRect().right <= el.getBoundingClientRect().right + 1
            && ticket.scrollWidth <= ticket.clientWidth + 1
            && range.getBoundingClientRect().right < ticket.lastElementChild.getBoundingClientRect().left,
        }
      })
      expect(layout, code + ' at ' + width).toEqual({title:2,description:3,note:2,action:1,fits:true})
    }
  })
}
