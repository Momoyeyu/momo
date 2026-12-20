<script setup lang="ts">
import { Button as UiButton } from '@momoyeyu/momo-ui/vue'
import { ref, watch, onMounted, onBeforeUnmount } from 'vue'
import { withBase } from 'vitepress'
import { mountSignal, type Signal } from '../../../../app/frontend/src/art/paperSignal'
import '../../../../app/frontend/src/art/nocturne.css'

const props = defineProps<{locale: 'zh' | 'en' | 'ja'; active: boolean}>()
const label = {
  zh: ['碰一碰纸心', '拼出 momo 的 32 位二进制数排成心形，又折回她的手里。'],
  en: ['Tap the paper heart', 'The 32 bits spelling momo form a heart and fold back into her hand.'],
  ja: ['紙のハートに触れる', 'momo を表す32桁の二進数がハートを描き、彼女の手に戻ります。'],
}
const frame = ref<HTMLElement>()
let signal: Signal | undefined
onMounted(() => {
  signal = mountSignal(frame.value!)
  signal?.enable(props.active)
})
watch(() => props.active, active => signal?.enable(active))
onBeforeUnmount(() => signal?.dispose())
</script>

<template>
  <div class="nocturne meeting-sky" ref="frame" :inert="!active" :aria-hidden="!active || undefined">
    <div class="orbit" aria-hidden="true"><i v-for="n in 4" :key="n" class="sheet"></i></div>
    <div class="sky-seed">
      <img class="sky-portrait" width="1024" height="1536" alt="" draggable="false"
        fetchpriority="high" :src="withBase('/brand/momo-presence-v2.webp')">
      <canvas class="sky-lights" aria-hidden="true"></canvas>
      <UiButton variant="bare" type="button" class="heartlight" :aria-label="label[locale][0]"
        aria-pressed="false" aria-describedby="sky-caption"><i aria-hidden="true"></i></UiButton>
      <span class="sky-description" id="sky-caption">{{ label[locale][1] }}</span>
    </div>
  </div>
</template>

<style scoped>
.meeting-sky {
  opacity:var(--scene-presence,1);
  left:50%;
  right:auto;
  width:100vw;
  transform:translateX(-50%);
  z-index:1;
  mask-image:linear-gradient(black 82%,transparent);
}
.meeting-sky::before {background-position:67% center}
@media (hover:hover) and (pointer:fine) and (prefers-reduced-motion:no-preference) {
  .has-motion .meeting-scene[data-animation-progress='0.0000'] .meeting-sky {
    pointer-events:auto;
    z-index:4;
  }
}
@media (min-width:601px) and (max-width:800px) and (min-height:621px) {
  .meeting-sky::before {background:linear-gradient(90deg,var(--ink-carbon),transparent 72%),var(--sky-print) 64% center / cover}
  .meeting-sky .sky-seed {mask-image:linear-gradient(90deg,transparent,black 28%)}
}
@media (max-width:600px) {
  .meeting-sky {--portrait: min(76vw,360px);--portrait-left:45%;--portrait-top:12%;height:min(390px,96vw)}
  .meeting-sky::before {background-position:63% center}
  .meeting-sky .sky-seed {mask-image:linear-gradient(90deg,transparent,black 28%)}
  .meeting-sky .sheet {display:none}
}
</style>
