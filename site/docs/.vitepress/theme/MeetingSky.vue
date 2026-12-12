<script setup lang="ts">
import { onBeforeUnmount, ref } from 'vue'
import NightSky from './NightSky.vue'

const sky = ref<HTMLElement>()
let frame = 0
function follow(event: PointerEvent) {
  if (event.pointerType !== 'mouse' || frame) return
  frame = requestAnimationFrame(() => {
    frame = 0
    const layer = sky.value
    if (!layer) return
    const rect = layer.getBoundingClientRect()
    if (!rect.width || !rect.height) return
    const x = (event.clientX - rect.left) / rect.width - 0.5
    const y = (event.clientY - rect.top) / rect.height - 0.5
    layer.style.setProperty('--sky-x', `${x * 25}px`)
    layer.style.setProperty('--sky-y', `${y * 20}px`)
  })
}
function reset() {
  cancelAnimationFrame(frame)
  frame = 0
  sky.value?.style.removeProperty('--sky-x')
  sky.value?.style.removeProperty('--sky-y')
}
onBeforeUnmount(reset)
</script>

<template>
  <div ref="sky" class="meeting-sky" aria-hidden="true" @pointermove="follow" @pointerleave="reset">
    <NightSky />
    <svg class="orbit" viewBox="0 0 800 640" fill="none">
      <g transform="rotate(-26 407 315)" stroke="currentColor">
        <ellipse cx="407" cy="315" rx="384" ry="188" stroke-dasharray="1 7" opacity=".42" />
        <path d="M34 308A374 179 0 0 0 781 315" opacity=".26" />
        <path class="light" pathLength="1" d="M34 308A374 179 0 0 0 781 315" />
        <circle cx="124" cy="432" r="3" fill="currentColor" />
      </g>
    </svg>
  </div>
</template>

<style scoped>
.meeting-sky {
  position: absolute;
  inset: 0 0 0 29%;
  color: #f6cd8c;
  z-index: 4;
  overflow: clip;
  opacity: var(--scene-presence, 0.5);
  pointer-events: none;
  mask-image: radial-gradient(ellipse, black 48%, transparent 79%);
  background: radial-gradient(ellipse 56% 54% at 54% 44%, #c8916d12 0%, #ba86be0c 65%, transparent);
}
.orbit {
  position: absolute;
  inset: 0;
  height: 100%;
  width: 100%;
  stroke-width: 0.9;
}
.light {
  opacity: 0;
  stroke-dasharray: 0.13 0.87;
  stroke-dashoffset: 0;
  stroke-width: 1.4;
}
@media (min-width: 801px) and (hover: hover) and (pointer: fine) and (prefers-reduced-motion: no-preference) {
  .has-motion .meeting-scene[data-animation-progress='0.0000'] .meeting-sky {
    pointer-events: auto;
  }
  .meeting-sky .night-sky {
    transform: translate(var(--sky-x, 0px), var(--sky-y, 0px));
    transition: transform 0.64s cubic-bezier(0.18, 0.76, 0.28, 1);
  }
  .orbit {
    transform: translate(calc(-0.4 * var(--sky-x, 0px)), calc(-0.4 * var(--sky-y, 0px)));
    transition: transform 0.9s ease-out;
  }
  .meeting-sky:hover .light {
    animation: shoot 1.5s ease-out;
  }
}
@media (prefers-reduced-motion: no-preference) {
  .has-motion .meeting-sky .orbit {
    animation: arrive 1.45s cubic-bezier(0.2, 0.64, 0.23, 1) both;
  }
  .has-motion .meeting-sky .night-sky {
    animation: arrive 1.1s 0.12s ease-out both;
  }
}
@keyframes arrive {
  from {
    opacity: 0;
    scale: 0.94;
  }
  to {
    opacity: 1;
    scale: 1;
  }
}
@keyframes shoot {
  0% {
    stroke-dashoffset: 0;
    opacity: 0;
  }
  32% {
    opacity: 0.95;
  }
  100% {
    stroke-dashoffset: -0.87;
    opacity: 0;
  }
}
@media (max-width: 800px) {
  .meeting-sky {
    inset: 0 0 0 16%;
    mask-image: linear-gradient(90deg, transparent 6%, black 67%, transparent);
  }
}
@media (max-width: 600px), (max-height: 620px) {
  .meeting-sky {
    inset: 0 0 auto;
    height: 325px;
    opacity: 0.5;
  }
}
</style>
