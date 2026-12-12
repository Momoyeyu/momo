<script setup lang="ts">
// One stable skyline on all pages. Water reflections narrow towards the horizon.
const stars = Array.from({ length: 118 }, (_, i) => ({
  x: (i * 431 + 17) % 1440,
  y: (i * 73 + i * i * 19) % 295,
  r: 0.6 + (i % 5) * 0.28,
}))
const water = Array.from({ length: 32 }, (_, i) => {
  const x = 720 + Math.sin(i * 329) * (0.6 + i * 1.55)
  const width = ((i % 5) + 1) * (2 + i * 0.57)
  return { x, width, y: 278 + 3 * i, opacity: 0.7 - i * 0.02 }
})
const pines = Array.from({ length: 100 }, (_, i) => {
  const x = (i * 179) % 1440
  const scale = (Math.abs(x - 720) / 720) ** 2
  return { x, y: 382 - 100 * scale, height: scale * (40 + ((i * 47) % 75)) }
})
</script>

<template>
  <svg
    class="night-lake"
    viewBox="0 0 1440 400"
    preserveAspectRatio="xMidYMax slice"
    fill="none"
    aria-hidden="true"
  >
    <defs>
      <radialGradient id="sky-glow" cx=".5" cy=".76" r=".68">
        <stop stop-color="#bf7863" />
        <stop offset=".22" stop-color="#744862" />
        <stop offset=".48" stop-color="#423049" />
        <stop offset="1" stop-color="#221f33" stop-opacity="0" />
      </radialGradient>
      <linearGradient id="water-shade" x2="0" y2="1">
        <stop stop-color="#99667c" />
        <stop offset=".48" stop-color="#523850" />
        <stop offset="1" stop-color="#211d30" />
      </linearGradient>
      <path
        id="fir"
        d="M0 0L-10 33 -5 31 -15 60 -8 57 -21 91 -2 86 -2 100H2V86L22 91 9 56 16 60 6 31 10 34Z"
      />
    </defs>
    <path fill="url(#sky-glow)" opacity=".82" d="M0 0H1440V400H0z" />
    <g fill="#ffe6b4">
      <circle
        v-for="(star, i) in stars"
        :key="i"
        :cx="star.x"
        :cy="star.y"
        :r="star.r"
        :opacity="0.17 + (i % 7) * 0.1"
      />
      <path
        v-for="(xy, i) in ['626 152', '824 108', '678 47', '787 190', '595 84']"
        :key="xy"
        d="M0-10Q1 0 7 0Q1 1 0 10Q-1 1-7 0Q-1-1 0-10"
        :transform="`translate(${xy}) scale(${0.5 + (i % 3) * 0.23})`"
      />
    </g>
    <g class="moon">
      <circle cx="720" cy="143" r="75" stroke="#ecbf8644" stroke-dasharray="1 7" />
      <circle cx="720" cy="143" r="51" stroke="#ecbf862e" />
      <path fill="#ffe3a9" d="M740 119a31 31 0 1 0 11 34 25 25 0 1 1-11-34" />
    </g>
    <path
      fill="#423144"
      d="M0 155L185 230 361 194 432 238 496 213 581 250 651 231 792 268 946 222 1067 242 1277 173 1440 197V282H0Z"
    />
    <path
      fill="#30283e"
      d="M0 178L185 208 243 187 379 232 456 248 548 237 701 272 811 263 925 246 1020 201 1261 227 1440 204V285H0Z"
    />
    <path fill="url(#water-shade)" d="M0 275H1440V400H0Z" />
    <g class="glints" stroke="#ffdc9e" stroke-linecap="round">
      <path
        v-for="line in water"
        :key="line.y"
        :d="`M${line.x - line.width / 2} ${line.y}h${line.width}`"
        :opacity="line.opacity"
      />
    </g>
    <path
      fill="#241f32"
      d="M0 148Q160 174 310 244T656 300Q348 328 0 380ZM1440 138Q1220 168 1070 244T788 302Q1080 326 1440 375Z"
    />
    <g class="shore" fill="#191622">
      <path d="M0 246Q380 320 580 342T947 332Q1308 278 1440 234V420H0Z" />
      <use
        v-for="tree in pines"
        :key="tree.x"
        href="#fir"
        :transform="`translate(${tree.x} ${tree.y - tree.height}) scale(${tree.height / 100})`"
      />
    </g>
  </svg>
</template>

<style scoped>
.night-lake {
  position: absolute;
  inset: auto 0 0;
  width: 100%;
  height: 100%;
  pointer-events: none;
  z-index: -1;
}
.moon {
  filter: drop-shadow(0 0 12px #f3b07177);
}
@media (max-width: 1000px) {
  .night-lake {
    height: 180px;
    mask-image: linear-gradient(transparent, black 38%);
  }
}
@media (max-width: 660px) {
  .night-lake {
    height: 216px;
  }
}
</style>
