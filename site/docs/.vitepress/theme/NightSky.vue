<script setup lang="ts">
/** A fixed star chart. Only the two layers move, never individual points. */
const faint = Array.from({ length: 86 }, (_, i) => ({
  x: (i * 211 + i * i * 23) % 800,
  y: (i * 59 + i * i * 3) % 640,
  radius: 0.65 + (i % 4) * 0.28,
  alpha: 0.18 + (i % 6) * 0.08,
}))
const bright = [
  [78, 336, 5],
  [154, 214, 10],
  [326, 72, 4],
  [590, 148, 6],
  [675, 242, 12],
  [719, 390, 5],
  [472, 542, 7],
  [286, 495, 4],
  [123, 523, 7],
]
</script>

<template>
  <svg class="night-sky" viewBox="0 0 800 640" aria-hidden="true" focusable="false" fill="currentColor">
    <g class="distant-stars">
      <circle v-for="(s, i) in faint" :key="i" :cx="s.x" :cy="s.y" :r="s.radius" :opacity="s.alpha" />
    </g>
    <g class="near-stars">
      <path
        v-for="[x, y, r] in bright"
        :key="x"
        :transform="`translate(${x} ${y}) scale(${r / 10})`"
        d="M0-12Q1-1 9 0Q1 1 0 12Q-1 1-9 0Q-1-1 0-12"
      />
    </g>
  </svg>
</template>

<style scoped>
.night-sky {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  color: var(--accent);
  pointer-events: none;
}
.near-stars {
  filter: drop-shadow(0 0 6px #efb25785);
}
</style>
