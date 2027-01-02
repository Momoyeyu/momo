import { test, expect } from '@playwright/test'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

const ui = JSON.parse(readFileSync(new URL('../../ui-release.json',import.meta.url),'utf8'))
const versions = Object.keys(ui.packages)

test('desktop: the component index, live examples and deep links are served inside momo', async ({page})=>{
  const errors=[]
  page.on('pageerror',error=>errors.push(error.message))
  await page.goto('/en/')
  const nav=page.getByTestId('global-navigation')
  const dev=nav.getByRole('link',{name:'Developers'})
  await expect(dev).toHaveAttribute('href','/ui/')
  await dev.click()
  await expect(page).toHaveURL('/ui/')
  await expect(page.locator('meta[name=momo-ui-version]')).toHaveAttribute('content',ui.version)
  await expect(nav.locator('a[aria-current]')).toHaveText('开发者')
  await page.locator('a[href="/ui/components/dialog/"]').first().click()
  await expect(page).toHaveURL('/ui/components/dialog/')
  await page.goto('/ui/components/dialog/?source=bookmark#api')
  await page.reload()
  await expect(page.getByRole('heading',{level:1})).toHaveText('Dialog')
  await expect(page.locator('#api')).toBeVisible()
  await expect(page.locator('link[rel=canonical]')).toHaveAttribute('href','https://momo.momoyeyu.com/ui/components/dialog/')
  await expect(page.locator('astro-island[ssr]')).toHaveCount(0)
  const launch=page.getByRole('button',{name:'打开舞台弹窗'})
  await launch.press('Enter')
  const modal=page.getByRole('dialog',{name:'书签'})
  const picker=modal.getByRole('button',{name:/书签位置/})
  await picker.click()
  await expect(picker).toHaveAttribute('aria-expanded','true')
  await page.keyboard.press('Escape')
  await expect(picker).toHaveAttribute('aria-expanded','false')
  await expect(modal).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(launch).toBeFocused()
  await nav.getByRole('link',{name:'首页'}).click()
  await expect(page).toHaveURL('/')
  await expect(page.locator('#intro-title')).toBeVisible()
  expect(errors).toEqual([])
})

test('mobile: developer navigation fits every locale and returns from a nested guide',async ({page})=>{
  const nav=page.getByTestId('global-navigation')
  for (const [locale,label] of [['/','开发者'],['/en/','Developers'],['/ja/','開発者']]){
    await page.goto(locale)
    for(const width of [320,390,701,900,1024]){
      await page.setViewportSize({width,height:780})
      const link=nav.getByRole('link',{name:label})
      await expect(link).toBeVisible()
      expect(await nav.evaluate(el=>{
        const header=el.closest('header')
        // Closed details can retain measured boxes that do not participate in hit testing.
        const boxes=[...header.querySelectorAll('a,summary')].filter(a=>!a.closest('details:not([open]) ul')).map(a=>a.getBoundingClientRect())
          .filter(b=>b.width>0 && b.height>0)
        return boxes.every((a,i)=>a.left>=0 && a.right<=innerWidth && boxes.slice(i+1).every(b =>
          a.right<=b.left || b.right<=a.left || a.top>=b.bottom || b.top>=a.bottom))
      }),locale+' '+width).toBe(true)
    }
    await page.setViewportSize({width:320,height:780})
    await nav.getByRole('link',{name:label}).press('Enter')
    await expect(page).toHaveURL('/ui/')
    await expect(page.getByRole('heading',{level:1})).toHaveText('momo-ui')
    await page.locator('.catalog a[href="/ui/components/slider/"]').click()
    await expect(page.getByRole('heading',{level:1})).toHaveText('Slider')
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true)
    await nav.getByRole('link',{name:'使用帮助'}).click()
    await expect(page).toHaveURL('/help/getting-started')
  }
})

test('desktop: component packages are the pinned release files, never a redirect page',async ({request})=>{
  for(const version of versions){
    const file=await request.get('/ui/packages/momo-ui-'+version+'.tgz',{maxRedirects:0})
    expect(file.status()).toBe(200)
    expect(createHash('sha256').update(await file.body()).digest('hex')).toBe(ui.packages[version].sha256)
  }
  const page=await request.get('/ui/components/getting-started/')
  expect(await page.text()).toContain('https://momo.momoyeyu.com/ui/packages/momo-ui-'+ui.version+'.tgz')
})
