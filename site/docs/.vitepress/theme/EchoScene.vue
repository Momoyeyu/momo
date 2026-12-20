<script setup lang="ts">
import { PaperBookmark } from '@momoyeyu/momo-ui/vue'
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { phase } from './chapter-motion.mjs'
import NightSky from './NightSky.vue'
import { sampleEcho } from './echo-motion.mjs'
const props = defineProps<{
  progress: number
  enhanced: boolean
  pinned: boolean
  question: string
  answer: string
  tagline: string
}>()
const emit = defineEmits<{ unavailable: [] }>()
const canvas = ref<HTMLCanvasElement>()
const available = ref(false)
let context: CanvasRenderingContext2D | null = null
let folds: [string, Path2D][] = []
let observer: ResizeObserver | undefined
let width = 0,
  height = 0
function draw() {
  if (!context || !canvas.value || document.hidden) return
  const frame = sampleEcho(props.enhanced ? props.progress : 1, width, height)
  context.clearRect(0, 0, width, height)
  // A continuous thread for each row, then the individual letters above it.
  // Batch the paths instead of issuing a stroke for every pair of glyphs.
  const palette = ['#95e0d1', '#ffce89']
  const rows = frame.glyphs.reduce(
    (groups, glyph) => {
      if (glyph.start) groups.push([])
      groups[groups.length - 1].push(glyph)
      return groups
    },
    [] as (typeof frame.glyphs)[],
  )
  for (const row of rows) {
    const line = row.filter((glyph) => glyph.opacity > 0.01)
    if (line.length < 2) continue
    const gold = line[0].gold
    const peak = line[Math.floor(line.length / 2)]
    context.globalAlpha = Math.min(0.62, peak.opacity * 0.75)
    context.strokeStyle = palette[Number(gold)]
    context.lineWidth = 0.95
    context.beginPath()
    context.moveTo(line[0].x, line[0].y)
    for (const point of line) context.lineTo(point.x, point.y)
    context.stroke()
    // The incoming and outgoing light run in opposite directions.
    const front = gold ? 1 - frame.reply : frame.input
    const point = row[Math.round(front * (row.length - 1))]
    const pulse = Math.sin(front * Math.PI)
    if (pulse > 0.01) {
      context.globalAlpha = pulse * 0.9
      context.fillStyle = palette[Number(gold)]
      context.beginPath()
      context.arc(point.x, point.y, 2.7, 0, 2 * Math.PI)
      context.fill()
    }
  }
  for (const glyph of frame.glyphs) {
    if (glyph.opacity < 0.01) continue
    context.globalAlpha = Math.min(1, glyph.opacity * 1.22)
    context.fillStyle = palette[Number(glyph.gold)]
    context.font = `${glyph.size}px ui-monospace, monospace`
    context.fillText(glyph.char, glyph.x, glyph.y)
  }
  // The folded boat rides the same crest as the first returning glyphs.
  // No independent timer. Seeking backwards undoes the trip.
  const ridge = rows[rows.length / 2]
  if (frame.reply > 0 && ridge) {
    const at = (.88 - .56 * frame.reply) * (ridge.length - 1)
    const left = ridge[Math.floor(at)], right = ridge[Math.floor(at) + 1]
    const t = at % 1
    const scale = Math.min(1.4, width / 410, height / 180)
    context.save()
    context.globalAlpha = Math.min(1, 4 * frame.reply)
    context.translate(left.x + (right.x - left.x) * t, left.y + (right.y - left.y) * t)
    context.rotate(.38 * Math.atan2(right.y - left.y, right.x - left.x))
    context.scale(scale, scale)
    context.strokeStyle = '#231d2b'
    context.lineJoin = 'round'
    for (const [color, shape] of folds) {
      context.fillStyle = color
      context.fill(shape)
      context.stroke(shape)
    }
    context.restore()
  }
  context.globalAlpha = 1
  canvas.value.dataset.frame = (props.enhanced ? props.progress : 1).toFixed(4)
}
function measure() {
  if (!canvas.value || !context) return
  const box = canvas.value.getBoundingClientRect()
  width = box.width
  height = box.height
  const dpr = Math.min(devicePixelRatio || 1, 1.5)
  canvas.value.width = Math.round(width * dpr)
  canvas.value.height = Math.round(height * dpr)
  context.setTransform(dpr, 0, 0, dpr, 0, 0)
  draw()
}
onMounted(() => {
  try {
    context = canvas.value?.getContext('2d') ?? null
  } catch {
    context = null
  }
  available.value = !!context
  if (!context) {
    emit('unavailable')
    return
  }
  folds = [
    ['#f5e3c3', new Path2D('M-24 -6 -2 -27 25 -6Z')],
    ['#e79f50', new Path2D('M-2 -27 25 -6 -3 -1Z')],
    ['#f2bc68', new Path2D('M-32 -18 -15 1 13 1 33 -18 0 -7Z')],
    ['#ffe4a7', new Path2D('M-32 -18 -15 1 13 1 Z')],
    ['#c47b48', new Path2D('M33 -18 13 1 0 -7Z')],
  ]
  observer = new ResizeObserver(measure)
  observer.observe(canvas.value!)
  document.addEventListener('visibilitychange', draw)
  measure()
})
watch(() => [props.progress, props.enhanced], draw)
onBeforeUnmount(() => {
  observer?.disconnect()
  document.removeEventListener('visibilitychange', draw)
  context = null
})
</script>
<template>
  <div
    class="echo-scene"
    :class="{ 'echo-static': !enhanced || !available }"
    :style="{
      '--echo-question': enhanced && available ? phase(progress, .7, .8) : 1,
      '--echo-reply': enhanced && available ? phase(progress, .54, .72) : 1,
    }"
  >
    <div class="echo-orbits" aria-hidden="true" :style="{ '--resonance': phase(progress, 0.15, 0.78) }">
      <NightSky />
      <i v-for="ring in 3" :key="ring" :style="{ '--ring': ring }"></i>
    </div>
    <p class="echo-in">{{ question }}</p>
    <canvas ref="canvas" class="echo-canvas" aria-hidden="true"></canvas>
    <p id="sample-answer" class="echo-out">
      <span>momo</span>
      <PaperBookmark v-if="pinned" class="reply-bookmark" />
      {{ answer }}
    </p>
    <p class="echo-question">{{ tagline.slice(0, -1) }}<span>{{ tagline.slice(-1) }}</span></p>
  </div>
</template>

<style scoped>
.echo-orbits {
  position: absolute;
  inset: 10% 0 26%;
  z-index: -1;
  pointer-events: none;
  overflow: clip;
}
.echo-orbits .night-sky {
  opacity: 0.48;
  transform: translateX(calc((0.5 - var(--resonance)) * 7%));
}
.echo-orbits i {
  display: block;
  position: absolute;
  left: 50%;
  top: 50%;
  border: 1px solid #ecc5882e;
  height: calc(38% + var(--ring) * 14%);
  aspect-ratio: 1;
  border-radius: 50%;
  transform: translate(-50%, -50%) scale(calc(0.85 + 0.15 * var(--resonance)));
}
.echo-orbits i:nth-of-type(2) {
  border-style: dashed;
  border-color: #95e0d146;
  transform: translate(-50%, -50%) rotate(calc(var(--resonance) * 60deg));
}
.echo-orbits i:nth-of-type(3) {
  border-color: #ecc58816;
}
.echo-orbits i:nth-of-type(2)::before {
  content: '';
  position: absolute;
  top: 0;
  left: 50%;
  width: 7px;
  height: 7px;
  transform: translate(-50%, -50%) rotate(45deg);
  background: var(--accent);
  box-shadow: 0 0 14px #ffe1bd;
}
</style>
