import { fileURLToPath } from 'node:url'
import { defineConfig, type HeadConfig } from 'vitepress'
import { prepareHelp } from '../../scripts/prepare-help.mjs'
import { copy, localePath } from './theme/product-copy.mjs'
import { helpLinks, pageLocale, pagePath } from './theme/product-content.mjs'
import { prepareSoundtrack } from '../../scripts/prepare-soundtrack.mjs'
prepareHelp()
const soundtrackTracks = prepareSoundtrack()
const origin = 'https://momoyeyu.github.io/momo'
export default defineConfig({
  vite: { server: { fs: { allow: [
    fileURLToPath(new URL('../..',import.meta.url)),
    fileURLToPath(new URL('../../../app/frontend/src/art',import.meta.url)),
    fileURLToPath(new URL('../../../app/frontend/public/stage',import.meta.url)),
  ] } } },
  themeConfig: { soundtrackTracks },
  title: copy.zh.title,
  description: copy.zh.description,
  scrollOffset: 0, // Our header scrolls with the page; the default theme’s fixed-header offset does not apply.
  base: '/momo/', lang: 'zh-CN', cleanUrls: true, appearance: false,
  locales: {
    root: { label: '简体中文', lang: 'zh-CN', title: copy.zh.title, description: copy.zh.description },
    en: { label: 'English', lang: 'en', title: copy.en.title, description: copy.en.description },
    ja: { label: '日本語', lang: 'ja', title: copy.ja.title, description: copy.ja.description },
  },
  head: [
    ['meta', { name: 'theme-color', content: '#18151F' }],
    ['link', { rel: 'icon', href: '/momo/favicon.svg', type: 'image/svg+xml' }],
    ['link', { rel: 'stylesheet', href: '/momo/fonts/fonts.css' }],
  ],
  transformHead({ pageData }) {
    const path = pagePath(pageData.relativePath)
    if (path !== '/' && !Object.values(helpLinks).includes(path)) return []
    const locale = pageLocale(pageData.relativePath)
    const canonical = (code: string) => origin + localePath(code) + path.slice(1)
    const tags: HeadConfig[] = [
      ['link', { rel: 'canonical', href: canonical(locale) }],
      ...(Object.keys(copy) as (keyof typeof copy)[]).map((code): HeadConfig => ['link', {
        rel: 'alternate', hreflang: copy[code].lang, href: canonical(code),
      }]),
      ['link', { rel: 'alternate', hreflang: 'x-default', href: canonical('zh') }],
    ]
    // Old bookmarks use /help/topic?lang=en. Redirect them before the Chinese
    // document paints and keep any section fragment or other query parameters.
    if (path !== '/' && locale === 'zh') {
      tags.push(['script', {}, `(() => {
        const url = new URL(location.href)
        const lang = url.searchParams.get('lang')
        if (lang !== 'en' && lang !== 'ja') return
        url.pathname = url.pathname.replace('/help/', '/' + lang + '/help/')
        url.searchParams.delete('lang')
        location.replace(url.href)
      })()`])
    }
    return tags
  },
})
