<script setup lang="ts">
import { Link as UiLink, Button as UiButton, PaperBookmark } from '@momoyeyu/momo-ui/vue'
import { withBase } from 'vitepress'
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { copy } from './product-copy.mjs'
import { guidePath, helpLinks } from './product-content.mjs'
import { clamp } from './meeting-motion.mjs'
import { archiveGlyph, phase } from './chapter-motion.mjs'
import { createScrollFollow } from './scroll-follow.mjs'
import { sceneProgress } from './scroll-beats.mjs'
import './chapters.css'
import PortraitWindow from './PortraitWindow.vue'
import ChoiceOrbit from './ChoiceOrbit.vue'
import EchoScene from './EchoScene.vue'

const props = defineProps<{ locale: 'zh' | 'en' | 'ja' }>()
const t = computed(() => copy[props.locale])
const labels = computed(
  () =>
    ({
      zh: {
        index: '在这里，慢慢展开',
        sections: ['熟悉的她', '记忆与记录', '字句与回应', '你的相处方式'],
        portrait: '开发版里的 momo K1，别着金色发夹，站在窗前。',
        sample: '示例手记', pin: '置顶这条手记', pinned: '已置顶',
        note: '约好周六一起坐船去看海。',
        question: '还记得周六的约定吗？', answer: '当然啦，周六一起去看海。',
        memory: ['记忆', '记录', '备份'],
      },
      en: {
        index: 'A little more to discover',
        sections: ['A familiar presence', 'Memories & history', 'Words & responses', 'Your own way'],
        portrait: 'momo K1 in the preview build, standing by the window with a golden hairpin.',
        sample: 'Sample note', pin: 'Pin this note', pinned: 'Pinned',
        note: 'Saturday, a ferry ride together.',
        question: 'Remember our plans for Saturday?', answer: 'Of course! A day by the sea.',
        memory: ['Memories', 'History', 'Backups'],
      },
      ja: {
        index: 'ここから、少しずつ',
        sections: ['いつもの彼女', '記憶と履歴', '言葉と返事', 'あなたらしく'],
        portrait: '金色の髪留めをつけて窓辺に立つ、開発版の momo K1。',
        sample: '手記の例', pin: 'このメモを固定', pinned: '固定中',
        note: '土曜日は一緒に船で海へ。',
        question: '土曜日の約束、覚えてる？', answer: 'うん。一緒に海を見に行くんだよね。',
        memory: ['記憶', '履歴', 'バックアップ'],
      },
    })[props.locale],
)
const ids = ['together', 'memory', 'voice', 'extensions']
const beats = ['soul', 'memory', 'echo', 'paths']
// Local demonstration only. Removing a bookmark does not erase the note.
const pinned = ref(true)
const container = ref<HTMLElement>()
const enhanced = ref(false)
const echoEnhanced = ref(false)
const allowMotion = ref(false)
const echoAvailable = ref(true)
const progress = ref([1, 1, 1, 1])
const helpHref = (key: keyof typeof helpLinks) =>
  withBase(guidePath(props.locale, helpLinks[key]))
const glyphs = computed(() =>
  Array.from(t.value.memoryLabels.join('　')).map((char, index, all) => ({
    char,
    ...archiveGlyph(index, all.length, progress.value[1]),
  })),
)
const soul = computed(() => phase(progress.value[0], 0.05, 0.82))
const stitch = computed(() => phase(progress.value[3], 0.08, 0.83))
let media: MediaQueryList | undefined
let connection: (EventTarget & { saveData?: boolean }) | undefined
let observer: IntersectionObserver | undefined
let resize: ResizeObserver | undefined
let clocks: ReturnType<typeof createScrollFollow>[] = []
let sections: HTMLElement[] = []
const visible = new Set<number>()

function measure(index: number) {
  const section = sections[index]
  const stage = section?.querySelector<HTMLElement>('.chapter-stage')
  if (!section || !stage || !(index === 2 ? echoEnhanced.value : enhanced.value)) return 1
  return clamp(-section.getBoundingClientRect().top / Math.max(1, section.offsetHeight - stage.offsetHeight))
}
function write(index: number, value: number) {
  const motion = (index === 2 ? echoEnhanced.value : enhanced.value) ? sceneProgress(value, beats[index]) : 1
  progress.value[index] = motion
  const section = sections[index]
  if (section) {
    section.dataset.progress = value.toFixed(4)
    section.dataset.animationProgress = motion.toFixed(4)
  }
}
function request() {
  if ((!enhanced.value && !echoEnhanced.value) || document.hidden) return
  for (const index of visible) clocks[index]?.request()
}
function useStaticEcho() {
  echoAvailable.value = false
  preferences()
}
function preferences() {
  allowMotion.value = !media?.matches && !connection?.saveData
  echoEnhanced.value = echoAvailable.value && allowMotion.value && innerHeight > 600 && (innerWidth > 480 || innerHeight >= 755)
  enhanced.value = allowMotion.value && innerWidth > 1000 && innerHeight > 740
  for (let index = 0; index < clocks.length; index++) {
    if ((index === 2 ? echoEnhanced.value : enhanced.value) && !document.hidden)
      clocks[index].request({ immediate: true })
    else {
      clocks[index].stop()
      write(index, 1)
    }
  }
}
function visibility() {
  if (document.hidden) clocks.forEach((clock) => clock.stop())
  else for (const index of visible) clocks[index]?.request({ immediate: true })
}
function directNavigation() {
  clocks.forEach((clock) => clock.request({ immediate: true }))
}
onMounted(() => {
  sections = Array.from(container.value?.querySelectorAll<HTMLElement>('.story-chapter') || [])
  clocks = sections.map((_, index) =>
    createScrollFollow({ read: () => measure(index), write: (value: number) => write(index, value) }),
  )
  media = matchMedia('(prefers-reduced-motion: reduce)')
  connection = (navigator as Navigator & { connection?: typeof connection }).connection
  preferences()
  observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const index = sections.indexOf(entry.target as HTMLElement)
      if (entry.isIntersecting) {
        visible.add(index)
        if ((index === 2 ? echoEnhanced.value : enhanced.value) && !document.hidden)
          clocks[index]?.request({ immediate: true })
      } else {
        visible.delete(index)
        clocks[index]?.stop()
      }
    }
  })
  sections.forEach((section) => observer?.observe(section))
  resize = new ResizeObserver(preferences)
  if (container.value) resize.observe(container.value)
  window.addEventListener('scroll', request, { passive: true })
  window.addEventListener('resize', preferences)
  window.addEventListener('hashchange', directNavigation)
  document.addEventListener('visibilitychange', visibility)
  media.addEventListener('change', preferences)
  connection?.addEventListener('change', preferences)
})
onBeforeUnmount(() => {
  clocks.forEach((clock) => clock.dispose())
  observer?.disconnect()
  resize?.disconnect()
  window.removeEventListener('scroll', request)
  window.removeEventListener('resize', preferences)
  window.removeEventListener('hashchange', directNavigation)
  document.removeEventListener('visibilitychange', visibility)
  media?.removeEventListener('change', preferences)
  connection?.removeEventListener('change', preferences)
})
</script>

<template>
  <div
    ref="container"
    class="product-chapters"
    :class="{ 'chapters-enhanced': enhanced, 'echo-enhanced': echoEnhanced, 'allow-motion': allowMotion }"
  >
    <nav class="chapter-index" :aria-label="labels.index" data-testid="chapter-index">
      <span>{{ labels.index }}</span>
      <div>
        <a v-for="(label, index) in labels.sections" :key="label" :href="`#${ids[index]}`"
          >{{ label }}<span aria-hidden="true">✧</span></a
        >
      </div>
    </nav>

    <section
      id="together"
      class="story-chapter soul-chapter"
      data-testid="soul-chapter"
      aria-labelledby="relationship-title"
      :style="{ '--soul-lock': soul, '--soul-drift': 1 - soul }"
    >
      <div class="chapter-stage">
        <div class="chapter-copy">
          <div class="soul-signature" aria-hidden="true">
            <img class="signature-echo echo-a" :src="withBase('/brand/momo-wordmark.svg')" alt="" />
            <img class="signature-echo echo-b" :src="withBase('/brand/momo-wordmark.svg')" alt="" />
            <img class="signature-fixed" :src="withBase('/brand/momo-wordmark.svg')" alt="" />
          </div>
          <h2 id="relationship-title">{{ t.relationship.title[0] }}<br />{{ t.relationship.title[1] }}</h2>
          <p class="chapter-lead">{{ t.relationship.lead }}</p>
          <p>{{ t.relationship.body }}</p>
          <p class="chapter-aside">{{ t.relationship.closing }}</p>
        </div>
        <PortraitWindow :progress="soul" :moving="enhanced" :description="labels.portrait" />
        <p class="chapter-footnote soul-footnote">{{ t.relationship.aside }}</p>
      </div>
    </section>

    <section
      id="memory"
      class="story-chapter archive-chapter"
      data-testid="archive-chapter"
      aria-labelledby="memory-title"
      :style="{ '--archive-open': phase(progress[1], 0.05, 0.82) }"
    >
      <div class="chapter-stage">
        <div class="chapter-copy">
          <h2 id="memory-title">{{ t.memory.title[0] }}<br />{{ t.memory.title[1] }}</h2>
          <p class="chapter-lead">{{ t.memory.lead }}</p>
          <UiLink class="text-link" :href="helpHref('data')">{{ t.memory.link }}</UiLink>
          <div class="ferry-ticket" :data-pinned="pinned">
            <div class="ticket-note">
              <span>{{ labels.sample }}</span>
              <p>{{ labels.note }}</p>
            </div>
            <UiButton
              variant="bare" type="button" class="ticket-pin" :aria-label="labels.pin"
              :aria-pressed="pinned" aria-controls="sample-answer" @click="pinned = !pinned"
            >
              <svg width="16" height="21" viewBox="0 0 16 21" fill="none" aria-hidden="true">
                <path d="M1 1h14v18l-7-5-7 5z" stroke="currentColor" stroke-width="1.5"/>
              </svg>
              {{ pinned ? labels.pinned : labels.pin }}
            </UiButton>
          </div>
        </div>
        <div class="archive-papers" :data-pinned="pinned">
          <div class="archive-shadow shadow-a" aria-hidden="true"></div>
          <div class="archive-shadow shadow-b" aria-hidden="true"></div>
          <div class="archive-binding" aria-hidden="true"><i v-for="ring in 6" :key="ring" /></div>
          <PaperBookmark class="ribbon">✧</PaperBookmark>
          <article
            v-for="(item, index) in t.memory.items"
            :key="item[0]"
            class="archive-entry"
            :style="{ '--arrive': phase(progress[1], 0.08 + index * 0.19, 0.47 + index * 0.19) }"
          >
            <span class="entry-tab">{{ labels.memory[index] }}</span>
            <h3>{{ item[0] }}</h3>
            <p>{{ item[1] }}</p>
            <span class="entry-seal" aria-hidden="true">
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="1.35"
                stroke-linejoin="round"
                stroke-linecap="round"
              >
                <path v-if="index === 0" d="M14 4H4v16h16V10M9 15l1-4 9-9 3 3-9 9Z" />
                <path v-else-if="index === 1" d="M5 3h14v18l-7-4-7 4ZM9 7h6" />
                <path v-else d="M4 14v6h16v-6M12 3v12m-5-5 5 5 5-5" />
              </svg>
            </span>
          </article>
        </div>
        <div class="archive-fragments" aria-hidden="true">
          <span
            v-for="(glyph, index) in glyphs"
            :key="index"
            :style="{
              left: `${glyph.x}%`,
              top: `${glyph.y}%`,
              opacity: glyph.opacity,
              transform: `rotate(${glyph.rotation}deg)`,
            }"
            >{{ glyph.char }}</span
          >
        </div>
        <p class="chapter-footnote archive-footnote">{{ t.memory.note }}</p>
      </div>
    </section>

    <section
      id="voice"
      class="story-chapter response-chapter"
      data-testid="response-chapter"
      aria-labelledby="voice-title"
      :style="{ '--response-scan': phase(progress[2], 0.02, 0.9) }"
    >
      <div class="chapter-stage">
        <div class="chapter-copy">
          <h2 id="voice-title">{{ t.voice.title[0] }}<br />{{ t.voice.title[1] }}</h2>
          <p class="chapter-lead">{{ t.voice.heading }}</p>
          <p>{{ t.voice.body }}</p>
          <p class="chapter-aside">{{ t.voice.detail }} <UiLink class="voice-service-link" href="https://github.com/Momoyeyu/momo-tts">momo-tts ↗</UiLink></p>
          <UiLink class="text-link" :href="helpHref('voice')">{{ t.voice.link }}</UiLink>
        </div>
        <EchoScene
          :pinned="pinned"
          :question="labels.question"
          :answer="labels.answer"
          :tagline="t.taglineQuestion"
          @unavailable="useStaticEcho"
          :progress="progress[2]"
          :enhanced="echoEnhanced"
        />
        <p class="chapter-footnote response-footnote">{{ t.voice.note }}</p>
      </div>
    </section>

    <section
      id="extensions"
      class="story-chapter paths-chapter"
      data-testid="paths-chapter"
      aria-labelledby="extensions-title"
      :style="{ '--stitch': stitch }"
    >
      <div class="chapter-stage">
        <div class="chapter-copy">
          <h2 id="extensions-title">{{ t.extensions.title[0] }}<br />{{ t.extensions.title[1] }}</h2>
          <p class="chapter-lead">{{ t.extensions.body }}</p>
          <p>{{ t.extensions.detail }}</p>
          <UiLink class="text-link" :href="helpHref('start')">{{ t.extensions.link }}</UiLink>
        </div>
        <ChoiceOrbit :locale="locale" :progress="stitch" />
      </div>
    </section>
  </div>
</template>
