<script setup lang="ts">
import { Link as UiLink } from '@momoyeyu/momo-ui/vue'
import { withBase } from 'vitepress'
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { copy } from './product-copy.mjs'
import { helpLinks } from './product-content.mjs'
import { clamp } from './meeting-motion.mjs'
import { archiveGlyph, phase } from './chapter-motion.mjs'
import { createScrollFollow } from './scroll-follow.mjs'
import { sceneProgress } from './scroll-beats.mjs'
import './chapters.css'
import NightSky from './NightSky.vue'
import ChoiceOrbit from './ChoiceOrbit.vue'
import EchoScene from './EchoScene.vue'

const props = defineProps<{ locale: 'zh' | 'en' | 'ja' }>()
const t = computed(() => copy[props.locale])
const labels = computed(
  () =>
    ({
      zh: {
        index: '在这里，慢慢展开',
        sections: ['熟悉的她', '记忆与存档', '字句与回应', '你的相处方式'],
        imprint: '留下经历，仍是她自己。',
        memory: ['记忆', '存档', '备份'],
      },
      en: {
        index: 'A little more to discover',
        sections: ['A familiar presence', 'Memories & saves', 'Words & responses', 'Your own way'],
        imprint: 'More shared days. Still herself.',
        memory: ['Memories', 'Saves', 'Backups'],
      },
      ja: {
        index: 'ここから、少しずつ',
        sections: ['いつもの彼女', '記憶とセーブ', '言葉と返事', 'あなたらしく'],
        imprint: '思い出が増えても、彼女らしく。',
        memory: ['記憶', 'セーブ', 'バックアップ'],
      },
    })[props.locale],
)
const ids = ['together', 'memory', 'voice', 'extensions']
const beats = ['soul', 'memory', 'echo', 'paths']
const container = ref<HTMLElement>()
const enhanced = ref(false)
const echoEnhanced = ref(false)
const allowMotion = ref(false)
const echoAvailable = ref(true)
const progress = ref([1, 1, 1, 1])
const helpHref = (key: keyof typeof helpLinks) =>
  withBase(helpLinks[key]) + (props.locale === 'zh' ? '' : `?lang=${props.locale}`)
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
  echoEnhanced.value = echoAvailable.value && allowMotion.value && innerHeight > 600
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
          <h2 id="relationship-title">{{ t.relationship.title[0] }}<br />{{ t.relationship.title[1] }}</h2>
          <p class="chapter-lead">{{ t.relationship.lead }}</p>
          <p>{{ t.relationship.body }}</p>
          <p class="chapter-aside">{{ t.relationship.closing }}</p>
        </div>
        <div class="soul-impression" aria-hidden="true">
          <NightSky />
          <figure class="momo-character-proof">
            <img :src="withBase('/media/momo-k1-signed.svg')" alt="momo K1，右下角有 Momoyeyu 签名" loading="lazy" />
          </figure>
          <div class="ink-register">
            <img
              v-for="n in 3"
              :key="n"
              :class="`ink-plate plate-${n}`"
              :src="withBase('/brand/momo-presence-v2.webp')"
              alt=""
              loading="lazy"
            />
          </div>
          <svg class="soul-threads" viewBox="0 0 640 650" fill="none">
            <path d="M55 192C-16 415 263 606 464 506S707 188 462 100" />
            <path d="M134 523C403 674 663 351 554 157S168 12 84 304" />
            <path
              class="thread-gold"
              pathLength="1"
              :stroke-dashoffset="1 - soul"
              d="M40 420C110 114 463 33 553 223S410 609 132 484"
            />
            <g class="orbit-pin" :transform="`translate(320 325) rotate(${-124 + soul * 196})`">
              <circle cx="0" cy="-240" r="5" fill="currentColor" />
              <circle cx="0" cy="-240" r="13" stroke="currentColor" opacity=".45" />
            </g>
            <circle cx="320" cy="325" r="240" stroke="currentColor" opacity=".36" stroke-dasharray="1 9" />
            <g
              v-for="n in 28"
              :key="n"
              :transform="`translate(${72 + ((n * 73) % 496)} ${76 + ((n * 137) % 489)})`"
              :opacity="0.12 + Math.sin(n) * 0.07"
            >
              <path d="M-2 0h4M0-2v4" />
            </g>
          </svg>
          <div class="soul-signature">
            <img class="signature-echo echo-a" :src="withBase('/brand/momo-wordmark.svg')" alt="" /><img
              class="signature-echo echo-b"
              :src="withBase('/brand/momo-wordmark.svg')"
              alt=""
            /><img class="signature-fixed" :src="withBase('/brand/momo-wordmark.svg')" alt="" />
            <p>{{ labels.imprint }}</p>
          </div>
          <div class="soul-witnesses">
            <span v-for="(line, index) in t.relationship.paper" :key="line" :class="`witness-${index}`"
              ><i></i>{{ line }}</span
            >
          </div>
        </div>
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
          <div class="archive-source" aria-hidden="true">
            <span v-for="label in t.memoryLabels" :key="label">{{ label }}</span
            ><svg viewBox="0 0 320 160" fill="none">
              <path d="M2 35C230 190 298-43 310 45M2 84C180-15 259 215 310 98M2 125C127 178 212 39 310 130" />
            </svg>
          </div>
        </div>
        <div class="archive-papers">
          <div class="archive-shadow shadow-a" aria-hidden="true"></div>
          <div class="archive-shadow shadow-b" aria-hidden="true"></div>
          <div class="archive-binding" aria-hidden="true"><i v-for="ring in 6" :key="ring" /></div>
          <span class="ribbon" aria-hidden="true">✧</span>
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
          <p class="chapter-aside">{{ t.voice.detail }}</p>
          <UiLink class="text-link" :href="helpHref('voice')">{{ t.voice.link }}</UiLink>
        </div>
        <EchoScene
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
