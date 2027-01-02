<script setup lang="ts">
import { Link as UiLink } from '@momoyeyu/momo-ui/vue'
import { useData, withBase } from 'vitepress'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { copy, languages, localePath } from './product-copy.mjs'
import { helpLinks, guidePath, pagePath } from './product-content.mjs'
import './header-help.css'
const props = defineProps<{ locale: 'zh' | 'en' | 'ja'; help?: boolean }>()
const { page, hash: currentHash } = useData()
const menu = ref<HTMLDetailsElement>()
const summary = ref<HTMLElement>()
const nav = ref<HTMLElement>()
const indicator = ref<HTMLElement>()
let observer: ResizeObserver | undefined
let indicatorFrame = 0
function measureIndicator() {
  const selected = nav.value?.querySelector<HTMLElement>('a[aria-current]')
  if (!selected || !indicator.value) return
  indicator.value.style.width = `${selected.offsetWidth}px`
  indicator.value.style.transform = `translateX(${selected.offsetLeft}px)`
}
watch(() => [props.help, props.locale], () => { void nextTick(measureIndicator) })
const t = computed(() => copy[props.locale])
const navigation = computed(() => ({
  zh: { home: '首页', label: '主导航', developer: '开发者' },
  en: { home: 'Home', label: 'Main navigation', developer: 'Developers' },
  ja: { home: 'ホーム', label: 'メインナビゲーション', developer: '開発者' },
}[props.locale]))
const article = computed(() => pagePath(page.value.relativePath))
function languageHref(code: string) {
  const path = props.help && Object.values(helpLinks).includes(article.value)
    ? guidePath(code, article.value)
    : localePath(code)
  return withBase(path) + currentHash.value
}
function selectLanguage() { if (menu.value) menu.value.open = false }
function closeOutside(event: PointerEvent) {
  if (menu.value?.open && !menu.value.contains(event.target as Node)) menu.value.open = false
}
function menuKey(event: KeyboardEvent) {
  if (event.key === 'Escape' && menu.value?.open) {
    event.preventDefault()
    menu.value.open = false
    summary.value?.focus()
  }
}
onMounted(() => {
  measureIndicator()
  indicatorFrame = requestAnimationFrame(() => { indicator.value?.setAttribute('data-ready', 'true') })
  observer = new ResizeObserver(measureIndicator)
  if (nav.value) observer.observe(nav.value)
  document.addEventListener('pointerdown', closeOutside)
})
onBeforeUnmount(() => {
  observer?.disconnect()
  cancelAnimationFrame(indicatorFrame)
  document.removeEventListener('pointerdown', closeOutside)
})
</script>
<template>
  <header class="site-header global-header">
    <UiLink variant="bare" class="wordmark" :href="withBase(localePath(locale))" :aria-label="t.home"><img class="brand-mark" :src="withBase('/brand/momo-mark.svg')" alt=""><img class="brand-wordmark" :src="withBase('/brand/momo-wordmark.svg')" alt="momo"></UiLink>
    <span class="header-thread" aria-hidden="true"><i></i></span>
    <nav ref="nav" class="primary-nav" :aria-label="navigation.label" data-testid="global-navigation">
      <span ref="indicator" class="nav-indicator" data-testid="nav-indicator" aria-hidden="true"></span>
      <UiLink variant="bare" :href="withBase(localePath(locale))" :aria-current="!help ? 'page' : undefined">{{ navigation.home }}</UiLink>
      <UiLink variant="bare" :href="withBase(guidePath(locale))" :aria-current="help ? (article === helpLinks.start ? 'page' : 'true') : undefined">{{ t.nav[3] }}</UiLink>
      <!-- Load the static reference as a document, outside VitePress's client router. -->
      <UiLink variant="bare" :href="withBase('/ui/')" target="_self" hreflang="zh-CN">{{ navigation.developer }}</UiLink>
    </nav>
    <div class="header-utilities">
      <details ref="menu" class="language-menu" @keydown="menuKey" data-testid="language-menu"><summary ref="summary" :aria-label="t.language"><svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.3" aria-hidden="true"><circle cx="12" cy="12" r="9"/><ellipse cx="12" cy="12" rx="4" ry="9"/><path d="M3 12h18M5 6h14M5 18h14"/></svg><span>{{ languages[locale] }}</span><span class="language-chevron" aria-hidden="true">⌄</span></summary><ul><li v-for="(label, code) in languages" :key="code"><a :href="languageHref(code)" :lang="copy[code].lang" :hreflang="copy[code].lang" :aria-current="locale === code ? 'true' : undefined" :data-testid="`locale-${code}`" @click="selectLanguage">{{ label }}<span v-if="locale === code" aria-hidden="true">✧</span></a></li></ul></details>
      <UiLink variant="bare" class="github-link" href="https://github.com/Momoyeyu/momo" :aria-label="t.github" :title="t.github"><svg viewBox="0 0 24 24" width="21" height="21" fill="currentColor" aria-hidden="true"><path d="M12 .75a11.25 11.25 0 0 0-3.558 21.924c.563.104.769-.244.769-.542 0-.267-.01-.974-.016-1.912-3.13.68-3.79-1.509-3.79-1.509-.512-1.3-1.25-1.646-1.25-1.646-1.023-.7.077-.686.077-.686 1.131.08 1.727 1.16 1.727 1.16 1.005 1.723 2.637 1.225 3.279.937.102-.728.393-1.225.715-1.507-2.499-.284-5.126-1.25-5.126-5.565 0-1.23.44-2.234 1.16-3.022-.117-.285-.503-1.43.11-2.98 0 0 .945-.303 3.094 1.154A10.78 10.78 0 0 1 12 6.177a10.8 10.8 0 0 1 2.815.379c2.148-1.457 3.09-1.153 3.09-1.153.615 1.549.229 2.694.112 2.979.722.788 1.158 1.793 1.158 3.022 0 4.327-2.631 5.278-5.138 5.557.404.348.764 1.034.764 2.084 0 1.504-.014 2.718-.014 3.087 0 .3.203.65.774.54A11.25 11.25 0 0 0 12 .75Z"/></svg></UiLink>
    </div>
  </header>
</template>
