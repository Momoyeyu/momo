<script setup lang="ts">
import { Link as UiLink, Stack } from '@momoyeyu/momo-ui/vue'
import { Content, useData, withBase } from 'vitepress'
import { helpLinks, guidePath, pagePath } from './product-content.mjs'
import { computed } from 'vue'
import { copy, localePath } from './product-copy.mjs'
const { page } = useData()
const props = defineProps<{locale: 'zh' | 'en' | 'ja'}>()
const t = computed(() => copy[props.locale])
const labels = computed(() => ({
  zh: { home: '首页', guides: '使用帮助', breadcrumb: '当前位置', index: '从这里开始', part: '指南' },
  en: { home: 'Home', guides: 'Guides', breadcrumb: 'Breadcrumb', index: 'Start here', part: 'Guide' },
  ja: { home: 'ホーム', guides: '使い方', breadcrumb: '現在の位置', index: 'ここからはじめる', part: 'ガイド' },
}[props.locale]))
const guideEntries = computed(() => Object.values(helpLinks).map((href, index) => ({
  href,
  number: String(index + 1).padStart(2, '0'),
  title: t.value.helpNav[index],
  current: pagePath(page.value.relativePath) === href,
})))
const currentGuide = computed(() => guideEntries.value.find(guide => guide.current))
const localizedHref = (path: string) => withBase(guidePath(props.locale, path))
</script>
<template>
  <main id="help-content" class="help-page" tabindex="-1">
    <div class="help-atmosphere" aria-hidden="true"><img :src="withBase('/brand/momo-presence-v2.webp')" alt=""></div>
    <div class="help-shell">
      <nav class="help-breadcrumb" :aria-label="labels.breadcrumb">
        <UiLink variant="bare" :href="withBase(localePath(locale))">{{ labels.home }}</UiLink><span aria-hidden="true">/</span>
        <UiLink variant="bare" :href="localizedHref(helpLinks.start)">{{ labels.guides }}</UiLink>
        <template v-if="currentGuide"><span aria-hidden="true">/</span><span aria-current="page">{{ currentGuide.title }}</span></template>
      </nav>
      <aside class="help-index">
        <p class="help-index-title">{{ labels.index }}</p>
        <Stack as="nav" gap="none" class="guide-navigation" :aria-label="labels.guides" data-testid="guide-navigation">
          <UiLink variant="bare" v-for="guide in guideEntries" :key="guide.href" :href="localizedHref(guide.href)" :aria-current="guide.current ? 'page' : undefined">
            <span class="guide-number" aria-hidden="true">{{ guide.number }}</span><span>{{ guide.title }}</span>
          </UiLink>
        </Stack>
        <UiLink variant="bare" class="back-home" :href="withBase(localePath(locale))"><span aria-hidden="true">↶</span>{{ t.back }}</UiLink>
      </aside>
      <div class="help-reading">
        <div v-if="currentGuide" class="guide-folio" aria-hidden="true"><span>{{ labels.part }} {{ currentGuide.number }}</span><i></i><span>momo</span></div>
        <article v-if="!page.isNotFound" :lang="t.lang"><Content /></article>
        <article v-else><h1>{{ t.missing }}</h1><p><UiLink variant="bare" :href="withBase(localePath(locale))">{{ t.back }}</UiLink></p></article>
      </div>
    </div>
  </main>
  <footer class="help-footer">momo · {{ t.tagline }} · <UiLink variant="bare" href="https://momoyeyu.github.io/momo-ui/" target="_self">momo-ui</UiLink></footer>
</template>
