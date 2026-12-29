<script setup lang="ts">
import { withBase } from 'vitepress'
import { onMounted, ref } from 'vue'
import { phase } from './chapter-motion.mjs'
import NightSky from './NightSky.vue'
import morning from '../../../../app/frontend/public/stage/room-morning.webp'
import day from '../../../../app/frontend/public/stage/stage-room.jpg'
import evening from '../../../../app/frontend/public/stage/room-evening.webp'
import night from '../../../../app/frontend/public/stage/room-night.webp'

defineProps<{ progress: number; moving: boolean; description: string }>()
const failed = ref(false)
const portrait = ref<HTMLImageElement>()
onMounted(() => {
  // A failed SSR image can finish before Vue attaches its error handler.
  if (portrait.value?.complete && !portrait.value.naturalWidth) failed.value = true
})
</script>

<template>
  <figure class="soul-impression">
    <NightSky />
    <!-- Only the scenery changes with the light. Neither the orbit nor
         the parallax layer ever crosses the portrait or the artist's mark. -->
    <div class="room-arch" aria-hidden="true">
      <div class="room-view">
        <img v-if="moving" :src="morning" alt="" loading="lazy" />
        <img v-if="moving" :src="day" alt="" loading="lazy" :style="{ opacity: phase(progress, .04, .26) }" />
        <img v-if="moving" :src="evening" alt="" loading="lazy" :style="{ opacity: phase(progress, .38, .61) }" />
        <img :src="night" alt="" loading="lazy" :style="{ opacity: phase(progress, .74, .95) }" />
      </div>
    </div>
    <svg class="room-orbit" aria-hidden="true" viewBox="0 0 560 650" fill="none">
      <ellipse cx="280" cy="355" rx="303" ry="60" transform="rotate(-24 280 355)" stroke-dasharray="1 6" />
      <g :transform="`rotate(${-9 - 15 * progress} 280 355)`">
        <path pathLength="1" stroke-dasharray="1" :stroke-dashoffset="1 - phase(progress, 0, .97)"
          d="M-23 355a303 60 0 1 0 606 0a303 60 0 1 0 -606 0" />
        <path class="orbit-letter" d="M-37 349h28v17h-28zM-37 349l14 10 14-10" />
        <path class="orbit-letter" d="M578 355l5-5 5 5-5 5z" />
      </g>
    </svg>
    <div class="momo-character-proof">
      <img v-if="!failed" ref="portrait" :src="withBase('/media/momo-k1-signed.webp')" :alt="description"
        width="1024" height="1536" loading="lazy" @error="failed = true" />
      <img v-else class="room-fallback" :src="withBase('/brand/momo-mark.svg')" alt="momo" />
    </div>
  </figure>
</template>

<style scoped>
.soul-impression {
  position: relative;
  isolation: isolate;
  width: 100%;
  max-width: 680px;
  height: clamp(490px, 48vw, min(720px, 80svh));
  justify-self: center;
  color: var(--ink-yellow);
}
.room-arch, .room-view, .room-orbit, .momo-character-proof {
  position: absolute;
  margin: auto;
  pointer-events: none;
}
.room-arch {
  inset: 5% 9% 7%;
  border-radius: 50% 50% 3px 3px / 43% 43% 3px 3px;
  border: 1px solid #e7be7799;
  background: var(--sky-grain), var(--ink-stage);
  background-blend-mode: soft-light;
  box-shadow: 0 0 60px #e9ae6821, 0 16px 26px #0a060f99;
}
.room-arch::before {
  content: '';
  position: absolute;
  inset: 6px;
  border: 1px dashed #e7be779e;
  border-radius: inherit;
}
.room-view {
  inset: 12px;
  border-radius: inherit;
  overflow: hidden;
}
.room-view img, .room-view::after {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
  object-position: calc(14% + var(--soul-lock) * 12%) 50%;
}
.room-view::after {
  content: '';
  background: var(--sky-grain),
    linear-gradient(180deg, #21172926, #3526340d 50%, #1d1625a1);
  background-blend-mode: overlay;
  box-shadow: inset 0 0 26px #17121c85;
}
.room-orbit {
  inset: 0;
  width: 86%;
  height: 100%;
  overflow: visible;
  filter: drop-shadow(1px 1px 1px #261f2d);
  stroke: currentColor;
}
.orbit-letter {
  fill: var(--ink-yellow);
  stroke: var(--ink-base);
  stroke-width: 1.5;
}
.momo-character-proof {
  inset: 0;
  transform: translateY(calc(var(--soul-drift) * 1.5%));
}
.momo-character-proof img {
  width: 100%;
  height: 100%;
  object-fit: contain;
  filter: drop-shadow(4px 5px 1px #24182a55);
}
.momo-character-proof .room-fallback {
  display: block;
  width: 38%;
  margin: auto;
}
@media (max-width: 800px) {
  .soul-impression {
    max-width: 530px;
    height: clamp(350px, 121vw, 550px);
  }
}
</style>
