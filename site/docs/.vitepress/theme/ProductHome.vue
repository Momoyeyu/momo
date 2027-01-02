<script setup lang="ts">
import { Button as UiButton, Cluster, Container, Link as UiLink, useDisclosure } from '@momoyeyu/momo-ui/vue'
import { useData, withBase } from 'vitepress'
import MeetingSky from './MeetingSky.vue'
import ProductChapters from './ProductChapters.vue'
import ProductClosing from './ProductClosing.vue'
import ProductSoundtrack from './ProductSoundtrack.vue'
import { copy, localePath } from './product-copy.mjs'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { guidePath, helpLinks, pageLocale } from './product-content.mjs'
import { clamp, meetingFrame } from './meeting-motion.mjs'
import { createMeetingPixels } from './meeting-pixels.mjs'
import { createScrollFollow } from './scroll-follow.mjs'
import { sceneProgress as sceneBeat } from './scroll-beats.mjs'

const { open: creditsOpen, trigger: creditsTrigger } = useDisclosure('credits')
const active = ref(0)
const { page } = useData()
const locale = computed(() => pageLocale(page.value.relativePath))
const t = computed(() => copy[locale.value])
const themes = computed(() => t.value.themes)
const helpHref = (key: keyof typeof helpLinks) => withBase(guidePath(locale.value, helpLinks[key]))
const deck = ref<HTMLElement>()
const runway = ref<HTMLElement>()
const scene = ref<HTMLElement>()
const pixelCanvas = ref<HTMLCanvasElement>()
const presenceFigure = ref<HTMLImageElement>()
let pixels: Awaited<ReturnType<typeof createMeetingPixels>> | undefined
let sceneLoading = false
let sceneFailed = false
let initialization = 0
const animated = ref(false)
const sceneVisible = ref(true)
const pageHidden = ref(false)
const sceneProgress = ref(0)
const sceneCopy = computed(() => ({
  zh: { skip: '直接看对话示例', scroll: '向下，走近一点', title: '先从一句「你好」开始。', body: '打字，或打开麦克风。她用表情和动作回应，聊过的小事，也可以留到下次。' },
  en: { skip: 'Go to the conversation', scroll: 'Scroll a little closer', title: 'Start with a simple hello.', body: 'Type or use your mic. Watch her face when you mention something she wrote down.' },
  ja: { skip: '会話を見る', scroll: 'スクロールして、もう少し近くへ', title: 'まずは、「こんにちは」から。', body: '文字でも、マイクでも。メモ帳に書いた約束を思い出したときの顔、見てみて。' },
}[locale.value]))
let sceneObserver: IntersectionObserver | undefined
let resizeObserver: ResizeObserver | undefined
let layoutRequest = 0
let hashRequest = 0
function readSceneProgress() {
  if (!scene.value || !runway.value) return sceneProgress.value
  const rect = runway.value.getBoundingClientRect()
  return clamp(-rect.top / Math.max(1, runway.value.offsetHeight - scene.value.offsetHeight))
}
function paintScene(scroll: number) {
  if (!scene.value || !deck.value || !animated.value) return
  const progress = sceneBeat(scroll, 'meeting')
  const wasRevealed = sceneProgress.value >= .7
  sceneProgress.value = progress
  if (progress < .97 && active.value !== 0) active.value = 0
  const frame = meetingFrame(progress, deck.value.getBoundingClientRect(), { width: innerWidth, height: innerHeight })
  const style = scene.value.style
  for (const [key, value] of Object.entries(frame)) style.setProperty(`--scene-${key}`, String(value))
  scene.value.dataset.progress = scroll.toFixed(4)
  scene.value.dataset.animationProgress = progress.toFixed(4)
  scene.value.dataset.landed = String(progress >= .97)
  if (pixels && pixelCanvas.value && presenceFigure.value && video.value) {
    const origin = scene.value.getBoundingClientRect()
    const relative = (rect: DOMRect) => ({ left: rect.left - origin.left, top: rect.top - origin.top, width: rect.width, height: rect.height })
    pixels.draw(progress, { width: origin.width, height: origin.height }, relative(presenceFigure.value.getBoundingClientRect()), relative(video.value.getBoundingClientRect()))
  }
  // The displayed phase owns playback too: clear the canvas before starting the live surface.
  if (wasRevealed !== (progress >= .7)) void syncPlayback()
}
const sceneFollow = createScrollFollow({ read: readSceneProgress, write: paintScene })
function requestScene() {
  if (animated.value && sceneVisible.value && !document.hidden) sceneFollow.request()
}
function refreshScene() {
  if (animated.value && sceneVisible.value && !document.hidden) sceneFollow.request({ immediate: true })
  else sceneFollow.stop()
}
function scheduleSceneRefresh() {
  sceneFollow.stop()
  if (layoutRequest) cancelAnimationFrame(layoutRequest)
  layoutRequest = requestAnimationFrame(() => { layoutRequest = 0; refreshScene() })
}
function jumpToConversation(event?: Event, focusDeck = true) {
  if (!animated.value || !runway.value || !scene.value) return
  event?.preventDefault()
  const top = scrollY + runway.value.getBoundingClientRect().top + runway.value.offsetHeight - scene.value.offsetHeight
  window.scrollTo({ top, behavior: 'instant' as ScrollBehavior })
  if (location.hash !== '#moments') location.hash = 'moments'
  refreshScene()
  if (focusDeck) deck.value?.focus({ preventScroll: true })
}
function hashScene() {
  if (location.hash === '#moments') jumpToConversation(undefined, false)
  else refreshScene()
}
async function preparePixels() {
  if (sceneLoading || pixels || !pixelCanvas.value || !presenceFigure.value) return
  sceneLoading = true
  const attempt = ++initialization
  try {
    const renderer = await createMeetingPixels(pixelCanvas.value, presenceFigure.value, withBase('/media/first-meeting.png'))
    if (!mounted || attempt !== initialization) { renderer.dispose(); return }
    pixels = renderer
    pixelCanvas.value.dataset.ready = 'true'
    requestScene()
  } catch {
    if (mounted && attempt === initialization) {
      sceneFailed = true
      animated.value = false
      sceneFollow.stop()
      pixelCanvas.value?.setAttribute('data-ready', 'fallback')
      void syncPlayback()
    }
  } finally { if (attempt === initialization) sceneLoading = false }
}
function scenePreferences() {
  animated.value = !sceneFailed && !motion?.matches && !connection?.saveData && innerWidth > 600 && innerHeight > 620
  if (animated.value) void preparePixels()
  else { initialization++; sceneLoading = false; pixels?.dispose(); pixels = undefined }
  scheduleSceneRefresh()
}
function sceneVisibility() {
  pageHidden.value = document.hidden
  if (document.hidden) sceneFollow.stop()
  else refreshScene()
  void syncPlayback()
}
function ensureConversationFocus(event: FocusEvent) { if ((event.target as HTMLElement).matches(':focus-visible') && animated.value && sceneProgress.value < .97) jumpToConversation() }
function ensureIntroFocus() { if (animated.value && sceneProgress.value > .08 && sceneProgress.value < .95) jumpToConversation() }
const video = ref<HTMLVideoElement>()
const dragging = ref(false)
const playing = ref(false)
const hasSource = ref(false)
// Match the dialogue and phone shots in the silent 20.25 s preview. Use media
// time so pausing, seeking or switching languages never starts a second clock.
const captionStarts = [0, 3.4, 7.2, 10.2, 14, 16.3]
const captionIndex = ref(1) // The poster shows momo's first reply.
function syncCaption() {
  const seconds = video.value?.currentTime ?? 0
  captionIndex.value = captionStarts.findLastIndex(start => seconds >= start)
}
// Only a deliberate visit to the animated landing can auto-play. On
// static layouts the poster may be visible before the first interaction.
const playback = ref<'automatic' | 'play' | 'pause'>('automatic')
const wantsPlayback = computed(() => playback.value === 'play' || (playback.value === 'automatic' && animated.value))
const currentTheme = computed(() => themes.value[active.value])
let visible = false
let mounted = false
let playbackAttempt = 0
let observer: IntersectionObserver | undefined
let motion: MediaQueryList | undefined
let connection: (EventTarget & { saveData?: boolean }) | undefined
let pointerStart: { x: number; y: number; id: number; width: number } | undefined

function position(index: number) {
  return index === active.value ? 'active' : (index - active.value + 3) % 3 === 1 ? 'next' : 'previous'
}
function select(index: number) { if (animated.value && sceneProgress.value < .97) jumpToConversation(); active.value = (index + 3) % 3 }
function keyboard(event: KeyboardEvent) {
  if ((event.target as HTMLElement).closest('a,button')) return
  const actions: Record<string, () => void> = {
    ArrowLeft: () => select(active.value - 1), ArrowRight: () => select(active.value + 1),
    Home: () => select(0), End: () => select(2),
  }
  if (actions[event.key]) { event.preventDefault(); actions[event.key]() }
}
function pointerDown(event: PointerEvent) {
  if (!event.isPrimary || event.button !== 0 || (event.target as HTMLElement).closest('a,button')) return
  pointerStart = { x: event.clientX, y: event.clientY, id: event.pointerId, width: deck.value!.clientWidth }
  dragging.value = true
  deck.value?.setPointerCapture(event.pointerId)
}
// Limit the preview to the edge of the stack. A swipe never moves the
// scroll-driven transform that assembles the first photograph.
function pointerMove(event: PointerEvent) {
  if (!pointerStart || event.pointerId !== pointerStart.id || motion?.matches) return
  const dx = event.clientX - pointerStart.x
  const dy = event.clientY - pointerStart.y
  const pull = Math.abs(dx) > Math.abs(dy) ? Math.tanh(dx / pointerStart.width * 3) : 0
  deck.value?.style.setProperty('--pull', pull.toFixed(3))
}
function pointerUp(event: PointerEvent) {
  if (!pointerStart || pointerStart.id !== event.pointerId) return
  const x = event.clientX - pointerStart.x
  const y = event.clientY - pointerStart.y
  cancelPointer()
  if (Math.abs(x) > 45 && Math.abs(x) > Math.abs(y) * 1.25) select(active.value + (x < 0 ? 1 : -1))
}
function cancelPointer() {
  pointerStart = undefined
  dragging.value = false
  deck.value?.style.removeProperty('--pull')
}
async function syncPlayback() {
  const attempt = ++playbackAttempt
  const element = video.value
  if (!mounted || !element) return
  if (!wantsPlayback.value || !visible || document.hidden || active.value !== 0 || (animated.value && sceneProgress.value < .7)) {
    element.pause()
    return
  }
  if (!hasSource.value) {
    hasSource.value = true
    element.src = withBase('/media/momo-moments.webm')
  }
  try { await element.play() } catch {
    // A pause/cut to another card invalidates older play promises, not the player’s intent.
    if (attempt === playbackAttempt && mounted && visible && !document.hidden && active.value === 0) playback.value = 'pause'
  }
}
function toggleVideo() {
  const shouldPlay = !playing.value
  // An explicit play request brings the real surface fully into view. A sliver
  // of the controls can be clickable while the visibility gate still pauses it.
  if (shouldPlay && animated.value) jumpToConversation(undefined, false)
  playback.value = shouldPlay ? 'play' : 'pause'
  void syncPlayback()
}
function respectPreferences() {
  if (motion?.matches || connection?.saveData) playback.value = 'pause'
  scenePreferences()
  void syncPlayback()
}
watch([active, animated], () => { void syncPlayback() })
onMounted(() => {
  mounted = true
  pageHidden.value = document.hidden
  motion = window.matchMedia('(prefers-reduced-motion: reduce)')
  connection = (navigator as Navigator & { connection?: typeof connection }).connection
  observer = new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting
    void syncPlayback()
  }, { threshold: .2 })
  if (video.value) observer.observe(video.value)
  scenePreferences()
  // Initial hash navigation waits for Vue to apply the motion layout. Later resizes only repaint.
  const startHash = location.hash
  // The router measures deep links before the scroll runway and chapter
  // holds expand. Resolve the initial jump after its own animation frame.
  // A saved, precise history offset always takes precedence.
  if (startHash) hashRequest = requestAnimationFrame(() => {
    hashRequest = requestAnimationFrame(() => {
      hashRequest = 0
      if (location.hash !== startHash || history.state?.scrollPosition != null) return
      const target = document.getElementById(startHash.slice(1))
      if (startHash === '#moments') hashScene()
      else if (target?.tagName === 'SECTION') target.scrollIntoView({ behavior: 'instant' as ScrollBehavior })
    })
  })
  sceneObserver = new IntersectionObserver(([entry]) => {
    sceneVisible.value = entry.isIntersecting
    if (entry.isIntersecting) refreshScene()
    else sceneFollow.stop()
  })
  if (runway.value) sceneObserver.observe(runway.value)
  resizeObserver = new ResizeObserver(() => { scenePreferences(); requestScene() })
  if (deck.value) resizeObserver.observe(deck.value)
  window.addEventListener('scroll', requestScene, { passive: true })
  window.addEventListener('resize', scenePreferences)
  window.addEventListener('hashchange', hashScene)
  document.addEventListener('visibilitychange', sceneVisibility)
  motion.addEventListener('change', respectPreferences)
  connection?.addEventListener('change', respectPreferences)
})
onBeforeUnmount(() => {
  mounted = false
  initialization++
  pixels?.dispose()
  pixels = undefined
  video.value?.pause()
  observer?.disconnect()
  sceneObserver?.disconnect()
  resizeObserver?.disconnect()
  sceneFollow.dispose()
  cancelAnimationFrame(layoutRequest)
  cancelAnimationFrame(hashRequest)
  window.removeEventListener('scroll', requestScene)
  window.removeEventListener('resize', scenePreferences)
  window.removeEventListener('hashchange', hashScene)
  document.removeEventListener('visibilitychange', sceneVisibility)
  motion?.removeEventListener('change', respectPreferences)
  connection?.removeEventListener('change', respectPreferences)
})
</script>

<template>
  <Container as="main" width="1500px" gutter="6%" id="main" :class="`locale-${locale}`">
    <div ref="runway" class="meeting-runway" :class="{ 'has-motion': animated }" data-testid="meeting-runway">
    <span id="moments" class="meeting-anchor" aria-hidden="true"></span>
    <div ref="scene" class="meeting-scene" :class="{ 'scene-resting': !sceneVisible || pageHidden }" data-testid="meeting-scene">
    <section class="first-meeting" aria-labelledby="intro-title">
      <div class="meeting-presence" aria-hidden="true">
        <img ref="presenceFigure" class="presence-figure" :src="withBase('/brand/momo-presence-v2.webp')" alt="" decoding="async">
      </div>
      <MeetingSky :locale="locale" :active="!animated || sceneProgress < .08" />
      <canvas ref="pixelCanvas" class="meeting-pixels" data-testid="meeting-pixels" aria-hidden="true"></canvas>
      <div class="intro" :aria-hidden="animated && sceneProgress > .16 ? true : undefined" :inert="animated && sceneProgress > .16" @focusin="ensureIntroFocus"><div class="intro-flourish" aria-hidden="true"><span></span>✧<span></span></div><h1 id="intro-title"><template v-for="(line, index) in t.hero" :key="line">{{ line }}<br v-if="index === 0"></template></h1><p><template v-for="(line, index) in t.intro" :key="line">{{ line }}<br v-if="index < 2"></template></p><UiButton variant="bare" class="button primary" href="#start">{{ t.meet }}<span aria-hidden="true">✦</span></UiButton><a class="scene-skip" href="#moments" data-testid="skip-meeting" @click="jumpToConversation">{{ sceneCopy.skip }}<span aria-hidden="true">↓</span></a><p class="intro-note"><template v-for="(line, index) in t.note" :key="line">{{ line }}<br v-if="index === 0"></template></p></div>
      <div class="conversation-chapter" :aria-hidden="!animated || sceneProgress < .75 ? true : undefined" :inert="!animated || sceneProgress < .75" @focusin="ensureConversationFocus"><h2>{{ sceneCopy.title }}</h2><p>{{ sceneCopy.body }}</p><UiLink class="text-link" href="#start">{{ t.meet }}</UiLink></div>
      <div class="keepsakes" @focusin="ensureConversationFocus">
        <div ref="deck" :class="{ 'is-dragging': dragging }" class="moment-deck" data-testid="moment-deck" role="region" :aria-roledescription="t.carouselRole" :aria-label="t.carousel" aria-describedby="deck-instructions" tabindex="0" @keydown="keyboard" @pointerdown="pointerDown" @pointermove="pointerMove" @pointerup="pointerUp" @pointercancel="cancelPointer" @lostpointercapture="cancelPointer">
          <article class="keepsake-card room-card" data-testid="moment-card" :data-position="position(0)"
            :aria-hidden="active !== 0" :inert="active !== 0" :aria-label="themes[0]">
            <div class="photo-mount">
              <video ref="video" data-testid="hero-video" :poster="withBase('/media/first-meeting.png')"
                preload="none" muted loop playsinline :aria-label="t.video" aria-describedby="film-lines"
                @timeupdate="syncCaption" @seeked="syncCaption" @loadeddata="syncCaption"
                @play="playing = true" @pause="playing = false" @error="playback = 'pause'; playing = false" />
            </div>
            <div class="photo-caption">
              <div class="film-label">
                <span>{{ t.caption }}</span>
                <span aria-hidden="true" data-testid="clip-subtitle">{{ t.clip[captionIndex] }}</span>
              </div>
              <span id="film-lines" hidden>{{ t.clip.join(' ') }}</span>
              <UiButton variant="bare" class="video-toggle" data-testid="video-toggle"
                :aria-label="playing ? t.pause : t.play" @click="toggleVideo">
                <span aria-hidden="true">{{ playing ? 'Ⅱ' : '▷' }}</span>{{ playing ? t.paused : t.playShort }}
              </UiButton>
            </div>
          </article>
          <article class="keepsake-card memory-card" data-testid="moment-card" :data-position="position(1)" :aria-hidden="active !== 1" :inert="active !== 1" :aria-label="themes[1]"><div class="binding" aria-hidden="true"></div><div class="paper-content"><span class="paper-motif" aria-hidden="true">✧</span><p class="handwritten-note">{{ t.memoryCard[0] }}<br>{{ t.memoryCard[1] }}</p><div class="memory-lines"><span v-for="label in t.memoryLabels" :key="label">{{ label }}</span></div><p class="paper-description">{{ t.memoryDescription[0] }}<br>{{ t.memoryDescription[1] }}</p><UiLink class="text-link" :href="helpHref('data')">{{ t.memoryLink }}</UiLink></div><span class="paper-stamp" aria-hidden="true">momo<br>✧</span></article>
          <article class="keepsake-card choices-card" data-testid="moment-card" :data-position="position(2)" :aria-hidden="active !== 2" :inert="active !== 2" :aria-label="themes[2]"><div class="choice-orbit" aria-hidden="true">✦</div><div class="paper-content"><span class="paper-motif" aria-hidden="true">✧</span><p class="handwritten-note">{{ t.choicesCard[0] }}<br>{{ t.choicesCard[1] }}</p><ul class="choice-list"><li v-for="choice in t.choices" :key="choice[0]"><span>{{ choice[0] }}</span>{{ choice[1] }}</li></ul><UiLink class="text-link" :href="helpHref('start')">{{ t.choicesLink }}</UiLink></div><span class="paper-stamp" aria-hidden="true">{{ t.stamp[0] }}<br>{{ t.stamp[1] }}</span></article>
        </div>
        <div class="deck-controls"><div class="deck-tabs" :aria-label="t.chooseMoment"><UiButton variant="bare" v-for="(theme, index) in themes" :key="theme" data-testid="deck-tab" type="button" :aria-label="theme" :aria-pressed="active === index" @click="select(index)"><span></span></UiButton></div><p class="deck-status" data-testid="deck-status" aria-live="polite" aria-atomic="true">{{ currentTheme }}</p><Cluster class="deck-arrows" gap="sm" align="stretch" :wrap="false"><UiButton variant="bare" data-testid="deck-prev" type="button" :aria-label="t.previous" @click="select(active - 1)">←</UiButton><UiButton variant="bare" data-testid="deck-next" type="button" :aria-label="t.next" @click="select(active + 1)">→</UiButton></Cluster></div>
        <p id="deck-instructions" class="sr-only">{{ t.instructions }}</p><p class="keepsake-note"><span aria-hidden="true">✧</span>{{ t.keepsakeNote }}</p>
      </div>
    </section>
    <p class="meeting-scroll" aria-hidden="true"><span></span>{{ sceneCopy.scroll }}</p>
    </div>
    </div>
    <ProductChapters :locale="locale" />
    <ProductSoundtrack :locale="locale" />
    <ProductClosing :locale="locale" />
  </Container>
  <footer class="site-footer"><div><a class="wordmark" :href="withBase(localePath(locale))" :aria-label="t.home"><img class="brand-mark" :src="withBase('/brand/momo-mark.svg')" alt=""><img class="brand-wordmark" :src="withBase('/brand/momo-wordmark.svg')" alt="momo"></a><p>{{ t.tagline }}</p></div><Cluster class="footer-links" align="start"><a :href="helpHref('start')">{{ t.nav[3] }}</a><a href="#soundtrack">{{ t.soundtrack.label }}</a><a href="https://github.com/Momoyeyu/momo">{{ t.source }}</a><UiLink variant="bare" href="https://momoyeyu.github.io/momo-ui/" target="_self">momo-ui</UiLink><UiButton variant="bare" type="button" v-bind="creditsTrigger">{{ t.credits }}</UiButton></Cluster><div v-if="creditsOpen" id="credits" class="credits"><p>{{ t.creditsBody }}</p><p><a tabindex="0" :href="withBase('/media/asset-notice.txt')">{{ t.assetSource }}</a> · <a tabindex="0" :href="withBase('/brand/octicons-license.txt')">GitHub {{ t.license }}</a></p><p>{{ t.fonts }}</p><p><a tabindex="0" :href="withBase('/fonts/notosanssc-OFL.txt')">Noto Sans SC {{ t.license }}</a> · <a tabindex="0" :href="withBase('/fonts/notosansjp-OFL.txt')">Noto Sans JP {{ t.license }}</a> · <a tabindex="0" :href="withBase('/fonts/nunito-OFL.txt')">Nunito {{ t.license }}</a></p></div><p class="copyright">© 2026 Momoyeyu · <a href="https://github.com/Momoyeyu/momo/blob/master/LICENSE.md">{{ t.copyright }}</a></p></footer>
</template>
