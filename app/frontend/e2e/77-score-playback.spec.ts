import {test, expect} from './fixtures';

test('every indexed score decodes to the same stereo samples as its continuous FLAC', async ({page}, info) => {
  test.setTimeout(120_000);
  await page.goto('/#/title');
  const audit = await page.evaluate(async () => {
    const lib = '/src/audio/flacTrack.ts';
    const {FlacTrack} = await import(lib);
    const ctx = new OfflineAudioContext(2, 1, 48000);
    const {music} = await (await fetch('/audio/manifest.json')).json();
    const rows = [];
    for (const id of Object.keys(music)) {
      const data = await (await fetch('/audio/' + music[id].file)).arrayBuffer();
      const before = performance.now();
      const whole = await ctx.decodeAudioData(data.slice(0));
      const cold = performance.now();
      const score = await FlacTrack.open(ctx, data);
      const ready = performance.now();
      if (!score) throw Error('No seekable score for ' + id);
      let offset = 0, difference = 0;
      const compare = (part: AudioBuffer, start: number) => {
        for (let channel = 0; channel < 2; channel++) {
          const expected = whole.getChannelData(channel);
          const pcm = part.getChannelData(channel);
          for (let i = 0; i < pcm.length; i++) {
            if (expected[i + start] !== pcm[i]) difference++;
          }
        }
      };
      for (let i = 0; i < score.count; i++) {
        const part = await score.part(i);
        compare(part, offset);
        offset += part.length;
      }
      const excerpt = await score.preview();
      compare(excerpt, 0);
      rows.push({
        id, frames: offset, expected: music[id].frames, difference, preview: excerpt.duration,
        firstFrames: score.first.length, parts: score.count, wholeMs: cold - before, pickupMs: ready - cold,
        cached: score.bytes, pcm: whole.length * 8,
      });
    }
    return rows;
  });
  await info.attach('flac-sample-comparison', {body: JSON.stringify(audit), contentType: 'application/json'});
  expect(audit.length).toBeGreaterThan(0);
  for (const row of audit) {
    expect(row.frames).toBe(row.expected);
    expect(row.difference, row.id).toBe(0);
    expect(row.preview).toBeGreaterThanOrEqual(4);
    expect(row.firstFrames).toBeLessThan(48000);
    expect(row.cached).toBeLessThan(row.pcm / 3);
  }
});

test('a real sequenced score crosses FLAC boundaries on exactly the same clock as one buffer', async ({page}) => {
  await page.goto('/#/title');
  const result = await page.evaluate(async () => {
    const lib = '/src/audio/flacTrack.ts';
    const playback = '/src/audio/scoreVoice.ts';
    const {FlacTrack} = await import(lib);
    const {ScoreVoice} = await import(playback);
    const data = await (await fetch('/audio/title.flac')).arrayBuffer();
    const hz = 48000;
    const ctx = new OfflineAudioContext(2, hz * 7, hz);
    const full = await ctx.decodeAudioData(data.slice(0));
    const score = await FlacTrack.open(ctx, data);
    if (!score) throw Error('No seek table');
    const bus = ctx.createGain();
    bus.connect(ctx.destination);
    const clip = new ScoreVoice(ctx, bus, score, () => {});
    const arrivals: number[] = [];
    const start = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (...args) {
      if (this.context === ctx) arrivals.push(args[0] ?? 0);
      start.apply(this, args);
    };
    // An offline renderer can outrun async decode. Pause inside each part
    // until the next scheduled source has reached the audio graph.
    async function untilScheduled(n: number) {
      const limit = performance.now() + 5000;
      while (arrivals.length < n && performance.now() < limit) {
        await new Promise(resolve => setTimeout(resolve, 8));
      }
      if (arrivals.length < n) throw Error('Score stalled after ' + arrivals.length);
    }
    try {
      clip.start(0);
      await untilScheduled(3);
      const wait = ctx.suspend(4);
      const rendering = ctx.startRendering();
      await wait;
      await untilScheduled(4);
      await ctx.resume();
      const pcm = await rendering;
      let max = 0, count = 0;
      for (let c = 0; c < 2; c++) {
        const expected = full.getChannelData(c);
        const actual = pcm.getChannelData(c);
        for (let i = 0; i < actual.length; i++) {
          const d = Math.abs(expected[i] - actual[i]);
          if (d) count++;
          max = Math.max(max, d);
        }
      }
      return {arrivals, max, count};
    } finally {
      AudioBufferSourceNode.prototype.start = start;
    }
  });
  expect(result.arrivals.length).toBeGreaterThanOrEqual(4);
  expect(result.max, JSON.stringify(result)).toBe(0);
});
