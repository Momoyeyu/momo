<script setup lang="ts">
import { Button as UiButton } from '@momoyeyu/momo-ui/vue'
import { useData, withBase } from 'vitepress'
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { copy } from './product-copy.mjs'
import SoundtrackDisc from './SoundtrackDisc.vue'

const { theme } = useData<{ soundtrackTracks: string[][] }>()
const soundtrackTracks = theme.value.soundtrackTracks
const labels = {
  zh: { play: '播放', pause: '暂停', seek: '播放进度', mute: '静音', unmute: '取消静音', volume: '音量' },
  en: {
    play: 'Play',
    pause: 'Pause',
    seek: 'Playback position',
    mute: 'Mute',
    unmute: 'Unmute',
    volume: 'Volume',
  },
  ja: {
    play: '再生',
    pause: '一時停止',
    seek: '再生位置',
    mute: 'ミュート',
    unmute: 'ミュート解除',
    volume: '音量',
  },
}
const props = defineProps<{ locale: 'zh' | 'en' | 'ja' }>()
const words = computed(() => copy[props.locale].soundtrack)
const controls = computed(() => labels[props.locale])
const trackNames = { zh: 1, en: 2, ja: 3 } as const
const title = (index: number) => soundtrackTracks[index][trackNames[props.locale]]
const player = ref<HTMLAudioElement>()
const section = ref<HTMLElement>()
const selected = ref(0)
// A play request can still be buffering. Keep Pause available, but move
// the needle and bars only once the media clock is advancing.
const playing = ref(false)
const advancing = ref(false)
const failed = ref(false)
const elapsed = ref(0)
const duration = ref(0)
const volume = ref(100)
const muted = ref(false)
const visible = ref(false)
const inForeground = ref(true)
const animate = computed(() => advancing.value && visible.value && inForeground.value)
const total = computed(() => {
  if (duration.value > 0) return duration.value
  const [minutes, seconds] = soundtrackTracks[selected.value][4].split(':').map(Number)
  return minutes * 60 + seconds
})
const progress = computed(() => Math.min(1, elapsed.value / total.value))
let observer: IntersectionObserver | undefined

function time(seconds: number) {
  return Math.floor(seconds / 60) + ':' + String(Math.floor(seconds % 60)).padStart(2, '0')
}

async function select(index: number) {
  const audio = player.value
  if (!audio) return
  if (selected.value === index && !audio.paused) {
    audio.pause()
    return
  }
  if (selected.value !== index || audio.error) {
    advancing.value = false
    selected.value = index
    elapsed.value = 0
    duration.value = 0
    audio.src = withBase(`/soundtrack/${soundtrackTracks[index][0]}-ost.mp3`)
  }
  failed.value = false
  try {
    await audio.play()
  } catch (error) {
    if (
      audio !== player.value ||
      index !== selected.value ||
      (error instanceof DOMException && error.name === 'AbortError')
    )
      return
    failed.value = true
  }
}

function playbackError() {
  failed.value = true
  stopped()
}

function stopped() {
  playing.value = false
  advancing.value = false
}

function syncTime() {
  const audio = player.value
  if (!audio || !Number.isFinite(audio.duration)) return
  duration.value = Math.floor(audio.duration)
  elapsed.value = audio.currentTime
}

function seek(event: Event) {
  const audio = player.value
  if (!audio) return
  elapsed.value = (event.target as HTMLInputElement).valueAsNumber
  audio.currentTime = elapsed.value
}

function setVolume(event: Event) {
  const audio = player.value
  if (!audio) return
  const level = (event.target as HTMLInputElement).valueAsNumber
  if (level > 0) audio.volume = level / 100
  audio.muted = level === 0
}

function toggleMute() {
  const audio = player.value
  if (audio) audio.muted = !audio.muted
}

function syncVolume() {
  const audio = player.value
  if (!audio) return
  volume.value = Math.round(audio.volume * 100)
  muted.value = audio.muted
}

function visibility() {
  inForeground.value = !document.hidden
  if (inForeground.value) syncTime()
}

onMounted(() => {
  visibility()
  document.addEventListener('visibilitychange', visibility)
  observer = new IntersectionObserver(([entry]) => {
    visible.value = entry.isIntersecting
    if (visible.value) syncTime()
  })
  if (section.value) observer.observe(section.value)
})

onBeforeUnmount(() => {
  document.removeEventListener('visibilitychange', visibility)
  observer?.disconnect()
  const audio = player.value
  if (!audio) return
  audio.pause()
  audio.removeAttribute('src')
  audio.load()
})
</script>

<template>
  <section
    id="soundtrack"
    ref="section"
    class="soundtrack product-section"
    aria-labelledby="soundtrack-title"
  >
    <div class="album">
      <div>
        <p class="album-label">{{ words.label }}</p>
        <h2 id="soundtrack-title">Phase &amp; Presence</h2>
      </div>
      <p class="album-description">{{ words.description }}</p>
      <SoundtrackDisc :playing="animate" :progress="progress" />
    </div>

    <div class="soundtrack-player">
      <ol :aria-label="words.label">
        <li v-for="(track, index) of soundtrackTracks" :key="track[0]">
          <UiButton
            variant="bare"
            class="track"
            :aria-current="selected === index ? 'true' : undefined"
            :aria-label="
              (selected === index && playing ? controls.pause : controls.play) + ' ' + title(index)
            "
            @click="select(index)"
          >
            <span class="track-number" aria-hidden="true">{{ String(index + 1).padStart(2, '0') }}</span>
            <span>{{ title(index) }}</span>
            <span
              v-if="selected === index && playing"
              class="equalizer"
              :class="{ moving: animate }"
              aria-hidden="true"
            >
              <i v-for="bar in 4" :key="bar"></i>
            </span>
            <svg v-else class="track-play" aria-hidden="true" width="14" height="14" viewBox="0 0 16 16">
              <path d="M4 2L14 8L4 14Z" fill="currentColor" />
            </svg>
            <span class="track-duration">{{ track[4] }}</span>
          </UiButton>
        </li>
      </ol>

      <div class="momo-slider seek">
        <input
          type="range"
          min="0"
          :max="total"
          step="1"
          :value="Math.floor(elapsed)"
          :aria-label="controls.seek"
          :aria-valuetext="time(elapsed) + ' / ' + time(total)"
          :style="{ '--fill': progress * 100 + '%' }"
          @input="seek"
        />
      </div>
      <div class="transport">
        <UiButton
          variant="bare"
          class="play"
          :aria-label="playing ? controls.pause : controls.play"
          @click="select(selected)"
        >
          <svg viewBox="0 0 24 24" width="23" height="23" fill="currentColor" aria-hidden="true">
            <path v-if="playing" d="M6 4h4v16H6zm8 0h4v16h-4z" />
            <path v-else d="M7 3.8a1 1 0 0 1 1.5-.86l13 8.2a1 1 0 0 1 0 1.72l-13 8.2A1 1 0 0 1 7 20.2Z" />
          </svg>
        </UiButton>
        <div class="timing" aria-hidden="true">
          {{ time(elapsed) }} <span>/ &nbsp;{{ time(total) }}</span>
        </div>
        <UiButton
          variant="bare"
          class="mute"
          :aria-label="muted ? controls.unmute : controls.mute"
          @click="toggleMute"
        >
          <svg
            viewBox="0 0 24 24"
            width="21"
            height="21"
            fill="none"
            stroke="currentColor"
            stroke-width="1.8"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <path d="M3 9h4l5-5v16l-5-5H3Z" />
            <path v-if="muted" d="m16 9 6 6m0-6-6 6" />
            <template v-else>
              <path d="M16 8a6 6 0 0 1 0 8" />
              <path v-if="volume > 50" d="M19 5a10 10 0 0 1 0 14" />
            </template>
          </svg>
        </UiButton>
        <div class="momo-slider volume">
          <input
            type="range"
            min="0"
            max="100"
            step="1"
            :value="muted ? 0 : volume"
            :aria-label="controls.volume"
            :aria-valuetext="(muted ? 0 : volume) + '%'"
            :style="{ '--fill': (muted ? 0 : volume) + '%' }"
            @input="setVolume"
          />
        </div>
      </div>
      <audio
        ref="player"
        :src="withBase('/soundtrack/' + soundtrackTracks[0][0] + '-ost.mp3')"
        preload="none"
        @play="playing = true"
        @playing="advancing = true"
        @waiting="advancing = false"
        @pause="stopped"
        @ended="stopped"
        @error="playbackError"
        @loadedmetadata="syncTime"
        @timeupdate="visible && inForeground && syncTime()"
        @volumechange="syncVolume"
      />
      <p v-if="failed" role="status">{{ words.error }}</p>
    </div>
  </section>
</template>

<style scoped>
.soundtrack {
  display: grid;
  grid-template-columns: minmax(0, 0.9fr) minmax(0, 1.1fr);
  gap: clamp(3rem, 8vw, 7rem);
  align-items: center;
  padding-block: clamp(3.5rem, 7vw, 7rem);
}
.album,
.soundtrack-player {
  min-width: 0;
}
.album-label {
  color: var(--accent);
  font-size: 0.875rem;
  letter-spacing: 0.06em;
}
.album h2 {
  font:
    600 clamp(2rem, 3.5vw, 3.375rem) / 1.1 'Nunito',
    sans-serif;
  color: var(--text);
  margin-top: 0.35rem;
  text-wrap: balance;
  letter-spacing: -0.035em;
}
.album-description {
  max-width: 28rem;
  margin-top: 1rem;
  color: var(--secondary);
  font-size: 0.9rem;
}
.album .turntable {
  margin-top: 2rem;
}
.soundtrack-player ol {
  list-style: none;
  padding: 0;
  margin: 0;
}
.soundtrack-player li + li {
  border-top: 1px solid #f2d4ca19;
}
.track {
  display: grid;
  width: 100%;
  grid-template-columns: 2rem minmax(0, 1fr) 1.25rem 3.25rem;
  gap: clamp(0.4rem, 1vw, 1rem);
  align-items: center;
  min-height: clamp(2.75rem, 3.55vw, 3.375rem);
  padding: 0.625rem clamp(0.5rem, 1.25vw, 1.25rem);
  font-size: clamp(0.875rem, 1.15vw, 1rem);
  text-align: start;
  background: transparent;
  border: 0;
  color: var(--text);
  transition: color 0.2s;
}
.track-number,
.track-duration,
.timing {
  font-family: 'Nunito', sans-serif;
  font-variant-numeric: tabular-nums;
  font-size: 0.875rem;
}
.track-number,
.track-duration {
  color: var(--secondary);
}
.track-duration {
  text-align: end;
}
.track[aria-current] {
  background: linear-gradient(90deg, #e7be771f, #e7be7703);
  box-shadow: inset 2px 0 var(--accent);
}
.track[aria-current],
.track[aria-current] .track-number,
.track:hover {
  color: var(--accent);
}
.track-play {
  opacity: 0;
  transition: opacity 0.2s;
}
.track[aria-current] .track-play,
.track:is(:hover, :focus-visible) .track-play {
  opacity: 1;
}
.equalizer {
  height: 1.125rem;
  display: flex;
  gap: 2px;
  align-items: center;
}
.equalizer i {
  background: currentColor;
  width: 2px;
  height: 100%;
  border-radius: 1px;
  transform: scaleY(0.35);
}
.equalizer i:nth-child(even) {
  transform: scaleY(0.7);
}
.equalizer.moving i {
  animation: pulse 0.64s ease-in-out infinite alternate;
}
.equalizer.moving i:nth-child(2) {
  animation-delay: -0.52s;
}
.equalizer.moving i:nth-child(3) {
  animation-delay: -0.28s;
}
.equalizer.moving i:nth-child(4) {
  animation-delay: -0.12s;
}
@keyframes pulse {
  to {
    transform: scaleY(1);
  }
}
.transport {
  display: flex;
  align-items: center;
  margin-top: 0.25rem;
}
.play,
.mute {
  flex: none;
  display: grid;
  place-items: center;
  border: 0;
  padding: 0;
  border-radius: 50%;
  transition:
    background 0.18s,
    color 0.18s;
}
.play {
  background: var(--accent);
  color: var(--bg);
  width: 3rem;
  height: 3rem;
}
.play:hover {
  background: var(--momo-accent-strong);
}
.timing {
  margin-left: 1rem;
  white-space: nowrap;
}
.timing span {
  color: var(--secondary);
  margin-left: 0.45rem;
}
.mute {
  width: 2.75rem;
  height: 2.75rem;
  margin-left: auto;
  background: transparent;
  color: var(--secondary);
}
.mute:hover {
  color: var(--accent);
}
.seek {
  margin-top: 1.125rem;
}
.volume {
  width: clamp(4rem, 9vw, 7.5rem);
}
.soundtrack .momo-slider input {
  width: 100%;
  height: 2.5rem;
  block-size: 2.5rem;
  background: linear-gradient(to right, var(--accent) var(--fill), var(--border) var(--fill)) center / 100%
    3px no-repeat;
}
.soundtrack button:focus-visible,
.soundtrack input:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 3px;
}
.soundtrack-player [role='status'] {
  color: var(--secondary);
  font-size: 0.875rem;
  margin-top: 1rem;
}
@media (max-width: 800px) {
  .soundtrack {
    grid-template-columns: 1fr;
    gap: 1.5rem;
    padding-block: 3rem;
  }
  .album {
    display: grid;
    grid-template-columns: 1fr 36%;
    align-items: center;
    column-gap: 6%;
  }
  .album-description {
    align-self: start;
    font-size: 0.85rem;
  }
  .album .turntable {
    grid-column: 2;
    grid-row: 1 / 3;
    margin: 0;
  }
  .seek {
    margin-top: 0.5rem;
  }
}
@media (max-width: 520px) {
  .album {
    grid-template-columns: minmax(0, 1fr) 40%;
  }
  .album h2 {
    font-size: clamp(1.625rem, 6.6vw, 2rem);
  }
  .album-description {
    grid-column: 1 / -1;
    margin-top: 0.875rem;
  }
  .album .turntable {
    grid-row: 1;
  }
  .track {
    grid-template-columns: 1.5rem minmax(0, 1fr) 1rem 2.75rem;
    gap: 0.4rem;
  }
  .play {
    width: 2.625rem;
    height: 2.625rem;
  }
  .timing {
    margin-left: 0.65rem;
    font-size: 0.8rem;
  }
}
@media (prefers-reduced-motion: reduce) {
  .equalizer.moving i {
    animation: none;
  }
  .track,
  .track-play,
  .play,
  .mute {
    transition: none;
  }
}
</style>
