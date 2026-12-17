<script setup lang="ts">
import { Button as UiButton } from '@momoyeyu/momo-ui/vue'
import { withBase } from 'vitepress'
import { ref } from 'vue'
import { copy } from './product-copy.mjs'
import { phase } from './chapter-motion.mjs'
import NightSky from './NightSky.vue'

defineProps<{ locale: 'zh' | 'en' | 'ja'; progress: number }>()
const selected = ref(0)
const paths = ['M145 220C254 220 220 74 339 74', 'M145 220H370', 'M145 220C254 220 220 366 339 366']
const tips = {
  zh: [
    '在「定制」里换一个形象，试试她大笑和翻开手记的样子。',
    '界面选日文，对话用中文。两种语言可以分开设。',
    '在「定制」里接入 MCP 服务，或到模组库挑选 QQ、Minecraft。',
  ],
  en: [
    'Switch avatars in Customize. Preview her laughing or opening her notebook.',
    'Use Japanese menus and chat in English. Set the two languages independently.',
    'Connect an MCP service in Customize, or choose QQ and Minecraft from the mod library.',
  ],
  ja: [
    'カスタマイズで姿を変えて、笑顔やノートを開くしぐさを試せます。',
    'メニューは日本語、会話は中国語。表示と会話の言語は別々に設定できます。',
    'カスタマイズで MCP を接続したり、MOD ライブラリで QQ や Minecraft を選べます。',
  ],
}
</script>

<template>
  <div class="possibility-map">
    <div class="sky-chart">
      <NightSky />
      <svg class="connections" viewBox="0 0 640 440" fill="none" aria-hidden="true">
        <g stroke="currentColor">
          <circle cx="145" cy="220" r="120" opacity=".23" stroke-dasharray="2 6" />
          <circle cx="145" cy="220" r="92" opacity=".3" />
          <ellipse cx="145" cy="220" rx="161" ry="64" transform="rotate(-48 145 220)" opacity=".26" />
          <g :transform="`rotate(${-125 + progress * 194} 145 220)`">
            <path d="M145 128A92 92 0 0 1 237 220" opacity=".65" />
            <path
              class="point"
              d="M237 209Q238 219 245 220Q238 221 237 231Q236 221 229 220Q236 219 237 209Z"
              fill="currentColor"
            />
            <circle cx="25" cy="220" r="3" fill="currentColor" />
          </g>
        </g>
        <path
          class="map-branch"
          :d="paths.join(' ')"
          stroke="currentColor"
          stroke-opacity=".35"
          stroke-dasharray="2 5"
        />
        <g v-for="(path, i) in paths" :key="path" :class="{ chosen: selected === i }" class="wire">
          <path
            :d="path"
            pathLength="1"
            stroke-dasharray="1"
            :stroke-dashoffset="1 - phase(progress, i * 0.13, 0.6 + i * 0.16)"
          />
          <path
            :d="path"
            class="comet"
            pathLength="1"
            stroke-dasharray=".012 1"
            :stroke-dashoffset="-0.985 * phase(progress, i * 0.13, 0.6 + i * 0.16)"
          />
        </g>
      </svg>
      <div class="star-core"><img alt="" :src="withBase('/brand/momo-mark.svg')" /></div>
      <UiButton
        v-for="(label, i) in copy[locale].extensions.labels"
        :key="i"
        variant="bare"
        type="button"
        class="sky-choice"
        :aria-pressed="selected === i"
        aria-controls="choice-caption"
        @click="selected = i"
      >
        <span class="choice-icon" aria-hidden="true">
          <svg
            viewBox="0 0 28 28"
            stroke="currentColor"
            fill="none"
            stroke-width="1.5"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <path
              v-if="i === 0"
              d="M15 4A10 10 0 1 0 24 14M10 12v1m8-1v1M10 17q4 5 8 0M22 2q0 5-5 5 5 0 5 5 0-5 5-5-5 0-5-5Z"
            />
            <path
              v-else-if="i === 1"
              d="M2 7h15M9 3v4M5 10q2 6 8 9M14 7C12 15 7 19 3 21M14 24l6-15 6 15M16 20h8"
            />
            <path v-else d="M5 5h6a3 3 0 1 1 6 0h6v6a3 3 0 1 1 0 6v6h-6a3 3 0 0 0-6 0H5v-6a3 3 0 1 0 0-6Z" />
          </svg>
        </span>
        {{ label }}
      </UiButton>
    </div>
    <p id="choice-caption" aria-live="polite" aria-atomic="true">
      <span :key="selected">{{ tips[locale][selected] }}</span>
    </p>
  </div>
</template>

<style scoped>
.possibility-map {
  position: relative;
  min-width: 0;
  width: 100%;
  max-width: 740px;
  justify-self: center;
}
.sky-chart {
  position: relative;
  aspect-ratio: 640 / 440;
  color: var(--accent);
  isolation: isolate;
}
.sky-chart::before {
  content: '';
  position: absolute;
  inset: -14% -5%;
  z-index: -1;
  background:
    radial-gradient(ellipse 30% 48% at 25% 52%, #e7be771b, transparent),
    radial-gradient(ellipse 49% 62% at 58% 46%, #9d80be16, transparent);
}
.sky-chart :deep(.night-sky) {
  opacity: 0.45;
}
.connections {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  overflow: visible;
}
.wire {
  stroke: currentColor;
  opacity: 0.43;
  stroke-width: 1.35;
  transition: opacity 0.32s;
}
.wire.chosen {
  opacity: 1;
}
.comet {
  stroke-width: 4.5;
  stroke-linecap: round;
}
.point,
.comet {
  filter: drop-shadow(0 0 5px #edb765);
}
.star-core,
.choice-icon {
  display: grid;
  place-items: center;
  border-radius: 50%;
  color: var(--accent);
  background: linear-gradient(153deg, #3d333b, #201c28 82%);
  border: 1px solid #ffe3a951;
}
.star-core {
  position: absolute;
  top: 50%;
  left: 22.66%;
  width: 18%;
  aspect-ratio: 1;
  transform: translate(-50%, -50%);
  box-shadow:
    0 0 0 5px #e7be7708,
    0 0 45px #e7be7716;
}
.star-core img {
  width: 61%;
  transform: rotate(calc((1 - var(--stitch, 1)) * -35deg));
}
.sky-choice {
  position: absolute;
  left: 48.4%;
  top: 16.82%;
  transform: translateY(-50%);
  display: flex;
  align-items: center;
  gap: clamp(10px, 1.25vw, 20px);
  background: transparent;
  padding: 0;
  border: none;
  text-align: left;
  color: var(--secondary);
  width: 51%;
  font-size: clamp(14px, 1.1vw, 18px);
  line-height: 1.5;
  white-space: normal;
}
.sky-choice:nth-of-type(2) {
  left: 53.25%;
  top: 50%;
  width: 46%;
}
.sky-choice:nth-of-type(3) {
  top: 83.18%;
}
.choice-icon {
  width: clamp(42px, 4.5vw, 68px);
  aspect-ratio: 1;
  flex-shrink: 0;
  transition:
    box-shadow 0.4s,
    transform 0.4s;
}
.choice-icon svg {
  width: 47%;
}
.sky-choice[aria-pressed='true'],
.sky-choice:is(:hover, :focus-visible) {
  color: var(--text);
}
.sky-choice[aria-pressed='true'] .choice-icon {
  border-color: var(--accent);
  color: #251c2a;
  background: var(--accent);
  box-shadow:
    0 0 0 6px #e7be7710,
    0 0 40px #f5b64c20;
}
.sky-choice:is(:hover, :focus-visible) .choice-icon {
  transform: scale(1.08);
}
#choice-caption {
  text-align: center;
  min-height: 3.8em;
  margin: 20px auto 0;
  max-width: 36em;
  font-size: 14px;
  color: var(--secondary);
  text-wrap: balance;
}
#choice-caption span {
  display: block;
  animation: ink 0.35s ease-out;
}
@keyframes ink {
  from {
    opacity: 0.15;
    transform: translateY(4px);
  }
}
@media (max-width: 520px) {
  .sky-choice {
    font-size: 12px;
    gap: 8px;
    min-height: 44px;
  }
  .choice-icon {
    width: 36px;
  }
  #choice-caption {
    font-size: 13px;
    min-height: 5.7em;
  }
}
@media (prefers-reduced-motion: reduce) {
  .sky-choice:is(:hover, :focus-visible) .choice-icon {
    transform: none;
  }
}
</style>
