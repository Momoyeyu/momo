import {readFileSync} from 'node:fs';
import {test, expect, type Page} from './fixtures';
import {bootChat, openApp, openTab, waitForChatReady} from './helpers';
import {IsolatedMeeting} from './helpers/meeting';

// Observe actual decoded buffers reaching a source. A network request alone
// proves nothing when prefetch, autoplay or a late response is involved.
async function observeAudio(page: Page) {
  // Identify the actual first encoded frame of the bundled title, also when
  // the player reads the response incrementally instead of calling arrayBuffer.
  const title = readFileSync(new URL('../public/audio/title.flac', import.meta.url));
  let pos = 4;
  for (;;) {
    const block = title.readUInt32BE(pos);
    pos += 4 + (block & 0xffffff);
    if (block >>> 31) break;
  }
  const opening = [...title.subarray(pos, pos + 32)];
  await page.addInitScript(first => {
    const files = new WeakMap<ArrayBuffer, string>();
    const clips = new WeakMap<AudioBuffer, string>();
    const played: string[] = [];
    Object.assign(window, {played});
    const body = Response.prototype.arrayBuffer;
    Response.prototype.arrayBuffer = async function () {
      const bytes = await body.call(this);
      if (this.url.includes('/audio/')) files.set(bytes, this.url.split('/').at(-1)!);
      return bytes;
    };
    const decode = AudioContext.prototype.decodeAudioData;
    AudioContext.prototype.decodeAudioData = async function (bytes, ...callbacks) {
      const header = new Uint8Array(bytes, 0, Math.min(74, bytes.byteLength));
      const file = files.get(bytes) ?? (first.every((v, i) => header[i + 42] === v) ? 'title.flac' : undefined);
      const clip = await decode.call(this, bytes, ...callbacks);
      if (file) clips.set(clip, file);
      return clip;
    };
    const start = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (...args) {
      start.apply(this, args);
      const file = this.buffer && clips.get(this.buffer);
      if (file && this.context.state === 'running') played.push(file);
    };
  }, opening);
  return () => page.evaluate(() => (window as unknown as {played: string[]}).played);
}

test('first gesture, phone and local memory cues follow real gameplay events', async ({page}) => {
  const meeting = new IsolatedMeeting();
  try {
    const played = await observeAudio(page);
    await meeting.attach(page, {legacy: true, searchQuery: '轮渡'});
    await page.emulateMedia({reducedMotion: 'reduce'});
    await openApp(page, 'title');
    expect(await played()).toEqual([]);
    await page.locator('.heartlight').click();
    await expect.poll(played).toContain('warm-heart.wav');
    await expect.poll(played).toContain('title.flac');
    await page.locator('.heartlight').click();
    await bootChat(page);
    await page.locator('.phone-toggle').click();
    await expect.poll(played).toContain('warm-phone-in.wav');
    await page.locator('.phone-app').filter({hasText:'时钟'}).click();
    await page.locator('.phone-dial-trigger').press('Enter');
    await expect.poll(played).toContain('warm-clock.wav');
    await page.locator('.phone-close').click();
    await expect.poll(played).toContain('warm-phone-out.wav');
    expect((await played()).filter(name => name.includes('tap'))).toHaveLength(0);

    await openTab(page, '数据');
    await page.locator('#config-data').getByRole('button', {name:'查看记忆', exact:true}).click();
    await page.getByRole('button', {name:'添加记忆', exact:true}).click();
    await page.locator('.add-field').fill('约好星期六坐轮渡去看海。');
    await page.locator('.mem-pinopt .mem-pinicon').click();
    await page.locator('.modal-foot').getByText('保存').click();
    await expect(page.locator('.memory-leaf[data-pinned=true]')).toHaveCount(1);
    expect(await played()).not.toContain('warm-memory-save.wav');
    await page.keyboard.press('Escape');
    await page.locator('[data-intro=settings-back]').click();
    await expect.poll(played).toContain('warm-memory-save.wav');
    await page.locator('[data-intro=chat-back]').click();
    await page.locator('.title-menu [data-intro=boot]').press('Enter');
    await expect.poll(async () => (await played()).filter(name => name === 'warm-boot.wav')).toHaveLength(2);
    await waitForChatReady(page);
    expect(await played()).not.toContain('warm-memory-recall.wav');
    const input = page.locator('.input-row input');
    await input.press('Enter');
    expect(await played()).not.toContain('warm-send.wav');
    await input.fill('还记得坐轮渡吗？');
    await input.press('Enter');
    await expect.poll(played).toContain('warm-send.wav');
    await expect(page.getByRole('img', {name:'翻过置顶记忆'})).toBeVisible();
    await expect.poll(played).toContain('warm-memory-recall.wav');
    const all = await played();
    for (const cue of ['heart', 'clock', 'send', 'memory-save', 'memory-recall']) {
      expect(all.filter(name => name === 'warm-' + cue + '.wav')).toHaveLength(1);
    }
    await test.info().attach('sound-cues', {body:JSON.stringify(all), contentType:'application/json'});
  } finally {
    await meeting.close(page);
  }
});

test('Web Audio renders a continuous scene change, preview exit and speech envelope', async ({page}, info) => {
  await page.goto('/#/title');
  const metrics = await page.evaluate(async () => {
    const module = '/src/audio/ambientMix.ts';
    const {Soundtrack, approach, protectPeaks, playPreview} = await import(module);
    const hz = 48000;
    const ctx = new OfflineAudioContext(2, hz * 4, hz);
    const bus = ctx.createGain();
    const background = ctx.createGain();
    background.connect(bus);
    bus.connect(protectPeaks(ctx));
    // Constant values in separate channels make both fade gains directly measurable.
    function clip(channel: number, level = .5) {
      const buffer = ctx.createBuffer(2, hz, hz);
      buffer.getChannelData(channel).fill(level);
      return buffer;
    }
    const score = new Soundtrack(ctx, background);
    score.play('title', clip(0));
    const switchScene = ctx.suspend(.5);
    const duck = ctx.suspend(1.8);
    const release = ctx.suspend(2);
    const preview = ctx.suspend(2.8);
    const stop = ctx.suspend(3.1);
    const mute = ctx.suspend(3.5);
    const rendering = ctx.startRendering();
    await switchScene;
    score.play('daily', clip(1));
    await ctx.resume();
    await duck;
    approach(bus, .4, .065);
    await ctx.resume();
    await release;
    approach(bus, 1, .65);
    await ctx.resume();
    await preview;
    const controller = new AbortController();
    playPreview(ctx, [clip(0, 1.2)], bus, background, controller.signal, () => {});
    await ctx.resume();
    await stop;
    controller.abort();
    await ctx.resume();
    await mute;
    score.stop();
    await ctx.resume();
    const rendered = await rendering;
    const left = rendered.getChannelData(0);
    const right = rendered.getChannelData(1);
    let min = Infinity, max = 0, maxStep = 0, peak = 0;
    for (let i = 1; i < left.length; i++) {
      const level = Math.hypot(left[i], right[i]);
      if (i > hz * .5 && i < hz * 1.7) {
        min = Math.min(min, level);
        max = Math.max(max, level);
      }
      maxStep = Math.max(maxStep, Math.abs(left[i] - left[i - 1]), Math.abs(right[i] - right[i - 1]));
      peak = Math.max(peak, Math.abs(left[i]), Math.abs(right[i]));
    }
    return {min, max, maxStep, peak, duck: right[hz * 1.95], release: right[hz * 2.75],
      preview: left[hz * 3], restored: right[hz * 3.45], stopped: right[hz * 3.6]};
  });
  await info.attach('pcm', {body:JSON.stringify(metrics), contentType:'application/json'});
  expect(metrics.min).toBeGreaterThan(.498);
  expect(metrics.max).toBeLessThan(.502);
  expect(metrics.duck).toBeCloseTo(.2, 2);
  expect(metrics.release).toBeGreaterThan(.48);
  expect(metrics.preview).toBeGreaterThan(.84);
  expect(metrics.peak).toBeLessThan(.86);
  expect(metrics.restored).toBeGreaterThan(.49);
  expect(metrics.stopped).toBe(0);
  expect(metrics.maxStep).toBeLessThan(.003);
});
