<script setup lang="ts">
import { Button as UiButton, Grid } from '@momoyeyu/momo-ui/vue'
import { computed } from 'vue'
import { withBase } from 'vitepress'
import NightLake from './NightLake.vue'
import { copy } from './product-copy.mjs'
import { helpLinks, latestReleaseUrl } from './product-content.mjs'

const props = defineProps<{ locale: 'zh' | 'en' | 'ja' }>()
const t = computed(() => copy[props.locale])
const guide = computed(
  () => withBase(helpLinks.start) + (props.locale === 'zh' ? '' : `?lang=${props.locale}`),
)
</script>

<template>
  <section class="horizon-section" aria-labelledby="horizon-title">
    <h2 id="horizon-title">{{ t.horizon.title }}</h2>
    <Grid class="horizon-columns" :columns="2">
      <article class="today">
        <h3>{{ t.horizon.now }}</h3>
        <ul>
          <li v-for="item in t.horizon.nowItems" :key="item">{{ item }}</li>
        </ul>
      </article>
      <article class="tomorrow">
        <h3>{{ t.horizon.vision }}</h3>
        <p>{{ t.horizon.visionBody }}</p>
        <p class="fine-note">{{ t.horizon.boundary }}</p>
      </article>
    </Grid>
  </section>

  <section id="faq" class="faq-section product-section" aria-labelledby="faq-title">
    <div class="section-heading">
      <span class="section-flower" aria-hidden="true">✧</span>
      <h2 id="faq-title">{{ t.faqTitle }}</h2>
    </div>
    <div class="faq-list">
      <details v-for="item in t.faqs" :key="item[0]">
        <summary>{{ item[0] }}<span aria-hidden="true"></span></summary>
        <p>{{ item[1] }}</p>
      </details>
    </div>
  </section>

  <section id="start" class="start" aria-labelledby="start-title">
    <NightLake />
    <div class="invitation">
      <h2 id="start-title">{{ t.startTitle[0] }}<br />{{ t.startTitle[1] }}</h2>
      <p>{{ t.startBody[0] }}<br />{{ t.startBody[1] }}</p>
    </div>
    <Grid class="start-actions">
      <UiButton variant="primary" :href="latestReleaseUrl">{{ t.releases }}</UiButton>
      <UiButton variant="outline" :href="guide">{{ t.guide }}</UiButton>
      <p class="release-note">{{ t.releaseNote[0] }}<br />{{ t.releaseNote[1] }}</p>
    </Grid>
  </section>
</template>

<style scoped>
.horizon-section {
  padding-block: clamp(58px, 7vw, 110px);
  border-top: 1px solid var(--border);
}
h2 {
  font-size: clamp(28px, 2.65vw, 42px);
  line-height: 1.45;
  letter-spacing: 0.01em;
  text-wrap: balance;
}
.horizon-columns {
  --momo-layout-gap: clamp(34px, 8vw, 128px);
  margin-top: 50px;
}
.horizon-columns article {
  position: relative;
  padding: 32px 0 0;
}
.horizon-columns article::before {
  content: '';
  position: absolute;
  top: 0;
  left: 0;
  width: calc(100% + var(--momo-layout-gap));
  height: 1px;
  background: linear-gradient(90deg, #ebb866, #cf9c9e);
}
.horizon-columns .tomorrow::before {
  width: 100%;
  background: linear-gradient(90deg, #cf9c9e, transparent);
  mask-image: repeating-linear-gradient(90deg, black 0 5px, transparent 5px 10px);
}
.horizon-columns h3 {
  font-size: clamp(18px, 1.4vw, 23px);
  margin-bottom: 15px;
}
.horizon-columns h3::before {
  content: '';
  position: absolute;
  left: 2px;
  top: -5px;
  transform: rotate(45deg);
  width: 11px;
  height: 11px;
  background: var(--accent);
  box-shadow:
    0 0 0 6px var(--bg),
    0 0 19px #efbe6e94;
}
.tomorrow h3::before {
  background: var(--bg);
  border: 1px solid #deb0ae;
}
.today ul {
  padding: 0;
  list-style: none;
  margin: 0;
}
.today li,
.tomorrow p {
  font-size: 15px;
  color: #d0c6d4;
  line-height: 2.1;
}
.today li {
  position: relative;
  padding-left: 20px;
}
.today li::before {
  content: '';
  position: absolute;
  top: 1.05em;
  left: 5px;
  width: 4px;
  height: 4px;
  transform: rotate(45deg);
  background: var(--accent);
}
.tomorrow .fine-note {
  font-size: 13px;
  margin-top: 20px;
  color: var(--secondary);
}
.faq-section {
  padding-block: clamp(60px, 7vw, 100px);
}
.section-heading {
  max-width: 10em;
  font-size: clamp(28px, 2.65vw, 42px);
}
.faq-list details {
  border-bottom: 1px solid var(--border);
}
.faq-list summary {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1em;
  list-style: none;
  cursor: pointer;
  padding: 23px 0;
  font-size: 16px;
  line-height: 1.65;
  transition: color 0.22s;
}
summary::-webkit-details-marker {
  display: none;
}
details[open] summary,
summary:hover {
  color: var(--accent);
}
summary:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 5px;
}
summary span {
  width: 18px;
  height: 18px;
  flex: none;
  position: relative;
  color: var(--accent);
}
summary span::before,
summary span::after {
  content: '';
  position: absolute;
  top: 50%;
  left: 0;
  width: 100%;
  height: 1.5px;
  background: currentColor;
  transition: transform 0.28s;
}
summary span::after {
  transform: rotate(90deg);
}
details[open] summary span::after {
  transform: rotate(180deg);
}
details p {
  font-size: 15px;
  color: #d0c6d4;
  line-height: 1.95;
  margin: 0 5% 24px 0;
  max-width: 48em;
}
@supports (interpolate-size: allow-keywords) {
  .faq-list {
    interpolate-size: allow-keywords;
  }
  details::details-content {
    height: 0;
    overflow: clip;
    opacity: 0;
    transition:
      height 0.32s ease,
      opacity 0.25s ease,
      content-visibility 0.32s allow-discrete;
  }
  details[open]::details-content {
    height: auto;
    opacity: 1;
  }
}
.start {
  position: relative;
  isolation: isolate;
  overflow: clip;
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: clamp(58px, 6.5vw, 106px) 5% clamp(110px, 9.8vw, 144px);
  margin-bottom: 72px;
  background: #201e2d;
  border: 1px solid var(--border);
  border-radius: 16px;
  scroll-margin-top: 40px;
}
.invitation {
  max-width: 38%;
  text-wrap: pretty;
}
.invitation p {
  font-size: 14px;
  color: #e2d9e5;
  margin-top: 16px;
  text-shadow: 0 1px 8px #18151f;
}
.start-actions {
  --momo-layout-gap: 12px;
  max-width: 36%;
}
.start-actions .momo-button {
  min-height: 48px;
  padding: 13px 25px;
  font-family: inherit;
  font-size: 14px;
  font-weight: 600;
  transition:
    box-shadow 0.3s,
    transform 0.3s;
}
.start-actions .momo-button:hover {
  box-shadow: 0 0 28px #e7be772b;
  transform: translateY(-2px);
}
.start-actions .momo-button:nth-child(2) {
  background-color: #1d1928b3;
}
.release-note {
  font-size: 12px;
  text-align: center;
  color: #d0c6d4;
  line-height: 1.7;
}
@media (max-width: 1000px) {
  .start {
    padding: 52px 5% 170px;
  }
  .invitation,
  .start-actions {
    max-width: 47%;
  }
  .today li,
  .tomorrow p {
    font-size: 14px;
  }
}
@media (max-width: 800px) {
  .horizon-columns {
    grid-template-columns: 1fr;
    margin-top: 32px;
    gap: 32px;
  }
  .horizon-columns article::before {
    width: 100%;
  }
  .horizon-columns article {
    padding-top: 22px;
  }
  .faq-section {
    grid-template-columns: 1fr;
  }
  .faq-list summary {
    font-size: 15px;
    padding: 20px 0;
  }
  details p {
    font-size: 14px;
  }
  .section-heading {
    max-width: none;
  }
}
@media (max-width: 660px) {
  .start {
    display: grid;
    gap: 26px;
    justify-items: center;
    justify-content: center;
    text-align: center;
    padding: 40px 7% 208px;
    margin-bottom: 45px;
  }
  .invitation,
  .start-actions {
    max-width: 100%;
  }
  .invitation p {
    font-size: 13px;
  }
  .release-note {
    font-size: 11px;
  }
}
@media (prefers-reduced-motion: no-preference) {
  @supports (animation-timeline: view()) {
    .horizon-columns article::before {
      transform-origin: left;
      animation: draw linear both;
      animation-timeline: view();
      animation-range: entry 0% cover 45%;
    }
    .start {
      view-timeline-name: --lake;
    }
    .start :deep(.moon),
    .start :deep(.shore) {
      animation: rise linear both;
      animation-timeline: --lake;
      animation-range: entry 0% entry 85%;
    }
    .start :deep(.shore) {
      animation-direction: reverse;
    }
    @keyframes rise {
      from {
        transform: translateY(32px);
      }
      to {
        transform: translateY(0);
      }
    }
    @keyframes draw {
      from {
        transform: scaleX(0);
      }
      to {
        transform: scaleX(1);
      }
    }
  }
}
</style>
