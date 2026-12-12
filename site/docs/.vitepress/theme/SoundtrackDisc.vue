<script setup lang="ts">
import { withBase } from 'vitepress'

defineProps<{ playing: boolean; progress: number }>()
</script>

<template>
  <div class="turntable" :class="{ 'is-turning': playing }" aria-hidden="true">
    <div class="vinyl">
      <div class="rotor">
        <div class="paper">
          <img :src="withBase('/brand/momo-mark.svg')" alt="" />
          <img :src="withBase('/brand/momo-wordmark.svg')" alt="" />
        </div>
      </div>
    </div>
    <svg viewBox="0 0 400 324" fill="none">
      <defs>
        <linearGradient id="arm-metal">
          <stop stop-color="#967658" />
          <stop offset=".35" stop-color="#ffdfac" />
          <stop offset=".62" stop-color="#d7b99a" />
          <stop offset="1" stop-color="#655455" />
        </linearGradient>
        <radialGradient id="arm-pivot">
          <stop stop-color="#40353e" />
          <stop offset=".76" stop-color="#332b37" />
          <stop offset=".82" stop-color="#1f1822" />
          <stop offset=".86" stop-color="#b7936b" />
          <stop offset=".98" stop-color="#493c3c" />
        </radialGradient>
      </defs>
      <circle cx="353" cy="52" r="26" fill="url(#arm-pivot)" stroke="#66555d" />
      <g class="arm" :style="{ transform: `rotate(${playing ? 15 + progress * 24 : 0}deg)` }">
        <path d="M353 18V182Q353 192 349 202L338 232" stroke="#39313d" stroke-width="8" />
        <path d="M353 18V182Q353 192 349 202L338 232" stroke="url(#arm-metal)" stroke-width="5" />
        <path d="M352 19V182Q352 192 348 202L337 232" stroke="#fff2d1" stroke-opacity=".65" />
        <rect x="344" y="9" width="18" height="20" rx="2" fill="url(#arm-metal)" />
        <circle cx="353" cy="52" r="13" fill="url(#arm-metal)" />
        <circle cx="353" cy="52" r="7" fill="#2a232e" stroke="#7a6463" />
        <path d="M350 52H356" stroke="#c9a580" />
        <g transform="rotate(21 338 232)">
          <path d="M338 229H356" stroke="#dab27e" stroke-width="3" stroke-linecap="round" />
          <rect x="330" y="213" width="16" height="27" rx="3" fill="url(#arm-metal)" />
          <rect x="332" y="221" width="12" height="22" rx="2" fill="#403340" stroke="#b99b78" />
          <path d="M338 228V237" stroke="#ecc78a" stroke-width="2" />
        </g>
      </g>
    </svg>
  </div>
</template>

<style scoped>
.turntable {
  position: relative;
  width: min(100%, 390px);
  aspect-ratio: 400 / 324;
  pointer-events: none;
  user-select: none;
}
.vinyl {
  position: absolute;
  inset: 0 auto 0 0;
  width: 81%;
  aspect-ratio: 1;
  border-radius: 50%;
  background:
    radial-gradient(
      circle closest-side,
      #151219 40%,
      transparent 41% 95%,
      #1b1821 96%,
      #16131d 98%,
      #5a4d55 99%,
      #17151c
    ),
    repeating-radial-gradient(circle closest-side, transparent 0 1.3px, #c5aece1c 1.6px, #140f1840 2.3px),
    conic-gradient(
      from -36deg,
      #1f1b24,
      #685664 6%,
      #2b252e 12%,
      #0d0b12 22%,
      #35303f 35%,
      #100e17 45%,
      #63515c 55%,
      #302834 62%,
      #0b0910 70%,
      #403847 87%,
      #1f1b24
    );
  box-shadow:
    inset 1px 1px 0 #edceae55,
    inset -2px -2px 3px #050308,
    0 14px 28px #08060d80;
}
.vinyl::before,
.vinyl::after {
  content: '';
  position: absolute;
  border-radius: 50%;
}
/* The glint stays under the room light while the pressed label rotates. */
.vinyl::before {
  inset: 4%;
  background:
    radial-gradient(
      circle closest-side,
      transparent 42%,
      #100b1499 43%,
      transparent 44% 66%,
      #0f0a1680 67%,
      transparent 68% 86%,
      #120e1799 87%,
      transparent 88%
    ),
    conic-gradient(
      from -30deg,
      transparent,
      #ffddb433 3%,
      transparent 6% 32%,
      #a39bd124 36%,
      transparent 41% 49%,
      #f2d2cd29 52%,
      transparent 57% 81%,
      #d6c5ef17 84%,
      transparent 92%
    );
}
.vinyl::after {
  inset: 48.5%;
  background: radial-gradient(circle at 60% 65%, #352930, #08050b 60%, #ad8164);
  box-shadow: 0 1px 1px #fde3ad;
}
.rotor {
  position: absolute;
  inset: 33%;
  transform: rotate(0deg);
  transition: transform 1s cubic-bezier(0.25, 0.65, 0.5, 1);
}
.paper {
  height: 100%;
  border-radius: 50%;
  background: linear-gradient(145deg, #f3d29d, #e7be77 45%, #d6997c 68%, #bf8690);
  box-shadow:
    inset 0 0 0 1px #edd4a4,
    0 0 0 3px #100d17,
    0 0 0 4px #ac899348;
  animation: revolve 5.5s linear infinite paused;
}
.paper::before {
  content: '';
  position: absolute;
  inset: 6%;
  border-radius: 50%;
  border: 1px solid #47263955;
}
.paper img {
  position: absolute;
  left: 50%;
  transform: translateX(-50%);
  width: 28%;
  top: 14%;
  filter: brightness(0.18) sepia(0.4);
}
.paper img + img {
  top: 66%;
  width: 44%;
}
.turntable svg {
  position: absolute;
  inset: 0;
  width: 100%;
  filter: drop-shadow(3px 6px 3px #05030a8c);
}
.arm {
  transform-origin: 353px 52px;
  transition: transform 0.75s cubic-bezier(0.23, 0.7, 0.24, 1);
}
@keyframes revolve {
  to {
    transform: rotate(1turn);
  }
}
/* Counter-rotate briefly on play and coast forward on pause without a frame loop. */
.is-turning .rotor {
  transform: rotate(-25deg);
}
.is-turning .paper {
  animation-play-state: running;
}
@media (prefers-reduced-motion: reduce) {
  .arm,
  .rotor {
    transition: none;
    transform: none !important;
  }
  .paper {
    animation: none;
  }
}
</style>
