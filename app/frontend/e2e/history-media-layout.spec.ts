import {expect, test} from './fixtures';
import {bootChat} from './helpers';
import {en} from '../src/i18n/en';
import {ja} from '../src/i18n/ja';
import {zh} from '../src/i18n/zh';

for (const lang of ['en', 'zh', 'ja'] as const) {
  test(`image preview and confirmation stay on the paper in ${lang}`, async ({page, request}) => {
    const copy = {en, zh, ja}[lang];
    const state = await (await request.get('/api/state')).json();
    Object.assign(state.settings.general, {lang, voiceMuted: true, microphoneEnabled: false});
    await page.route('**/api/state', route => route.fulfill({json: state}));
    const images = [
      {id: 'tall', width: 300, height: 880},
      {id: 'wide', width: 1800, height: 800},
      {id: 'tiny', width: 24, height: 24},
    ];
    let removes = 0;
    await page.route('**/api/life/history**', route => route.fulfill({json: {
      messages: [{eventId: 'photo', seq: 1, role: 'user', source: 'meeting', text: 'abc', images}],
      summary: '', hasMore: false, nextBefore: null,
    }}));
    await page.route('**/api/vision/images/**', route => {
      const url = new URL(route.request().url());
      if (route.request().method() === 'DELETE') {
        expect(url.searchParams.get('forget')).toBe('true');
        return route.fulfill({status: ++removes === 1 ? 503 : 204});
      }
      const image = images.find(item => url.pathname.endsWith('/' + item.id))!;
      return route.fulfill({contentType: 'image/svg+xml',
        body: `<svg xmlns="http://www.w3.org/2000/svg" width="${image.width}" height="${image.height}"><rect width="100%" height="100%" fill="tan"/></svg>`});
    });
    await bootChat(page);
    await page.getByRole('button', {name: copy.chat.backlog, exact: true}).click();
    const list = page.locator('.page-wrap:not([inert]) .backlog-list');
    const previews = list.getByRole('button', {name: copy.vision.preview});
    await expect(previews).toHaveCount(3);
    const panel = page.getByRole('dialog', {name: copy.vision.preview});
    const close = panel.getByRole('button', {name: copy.vision.close});
    const remove = panel.getByRole('button', {name: copy.vision.delete});
    for (const size of [{width: 960, height: 850}, {width: 640, height: 360}]) {
      await page.setViewportSize(size);
      for (const [i, image] of images.entries()) {
        const thumbnail = previews.nth(i);
        await thumbnail.press('Enter');
        await expect(close).toBeFocused();
        await remove.hover();
        const picture = panel.locator('img');
        await picture.evaluate(el => (el as HTMLImageElement).decode());
        const frame = (await page.locator('.app-stage').boundingBox())!;
        const box = (await panel.boundingBox())!;
        const photo = (await picture.boundingBox())!;
        expect(Math.min(box.x - frame.x, box.y - frame.y,
          frame.x + frame.width - box.x - box.width,
          frame.y + frame.height - box.y - box.height)).toBeGreaterThan(14);
        expect(photo.width / photo.height).toBeCloseTo(image.width / image.height, 1);
        expect(photo.y + photo.height).toBeLessThan(box.y + box.height - 10);
        for (const action of [remove, close]) {
          const item = (await action.boundingBox())!;
          expect(item.x).toBeGreaterThanOrEqual(box.x + 10);
          expect(item.x + item.width).toBeLessThanOrEqual(box.x + box.width - 10);
          expect(item.y + item.height + 8).toBeLessThanOrEqual(photo.y);
          await action.click({trial: true});
        }
        await page.keyboard.press('Escape');
        await expect(thumbnail).toBeFocused();
      }
    }
    await previews.first().press('Enter');
    await close.press('Tab');
    await expect(remove).toBeFocused();
    await remove.press('Enter');
    const confirmation = page.getByRole('dialog', {name: copy.vision.delete});
    await expect(confirmation.getByRole('button', {name: copy.common.cancel})).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(remove).toBeFocused();
    expect(removes).toBe(0);
    await remove.click();
    const confirm = confirmation.getByRole('button', {name: copy.common.del, exact: true});
    await confirm.click();
    await expect(confirmation.getByRole('alert')).toHaveText(copy.vision.deleteFailed);
    await confirm.click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(removes).toBe(2);
    await expect(previews).toHaveCount(2);
    await expect(list.locator('.image-attachment.muted')).toBeFocused();
    await expect(page.locator('.bl-text')).toHaveText('abc');
  });
}

test('replay stays anchored and reports a failed request at the clicked line', async ({page, request, baseURL}) => {
  await page.setViewportSize({width: 800, height: 450});
  const state = await (await request.get('/api/state')).json();
  Object.assign(state.settings.general, {lang: 'en', voiceMuted: false, microphoneEnabled: false});
  state.settings.tts = {engine: 'gpt-sovits', voice: 'unplayed.wav', url: baseURL};
  await page.route('**/api/state', route => route.fulfill({json: state}));
  await page.route('**/api/life/history**', route => route.fulfill({json: {
    messages: Array.from({length: 25}, (_, seq) => ({
      seq, runId: 'line-'+seq, eventId: 'msg-'+seq, role: 'assistant', source: 'meeting', text: 'Line '+seq,
    })),
    hasMore: false, nextBefore: null,
  }}));
  let release!: () => void;
  const pending = new Promise<void>(resolve => {release = resolve;});
  let requests = 0;
  await page.route('**/api/meeting/replay', async route => {
    requests++;
    await pending;
    await route.fulfill({status: 503});
  });
  await bootChat(page);
  await page.getByRole('button', {name: en.chat.backlog, exact: true}).click();
  const row = page.locator('.page-wrap:not([inert]) .bl-item').last();
  const replay = row.getByRole('button', {name: en.backlog.replay});
  await replay.focus();
  const before = await replay.boundingBox();
  try {
    await replay.press('Enter');
    await expect(replay).toHaveAttribute('aria-busy', 'true');
    await expect(replay).toBeFocused();
    expect(await replay.boundingBox()).toEqual(before);
    await page.keyboard.press('Enter');
    await expect.poll(() => requests).toBe(1);
  } finally {
    release();
  }
  await expect(row.getByRole('alert')).toBeInViewport({ratio: 0.99});
  await expect(replay).toBeEnabled();
  await expect(replay).toBeFocused();
  expect(requests).toBe(1);
});

test('earlier pages keep the reader at the same row across live transcript updates', async ({page}) => {
  await page.setViewportSize({width:640, height:360});
  const makeLine = (seq: number) => ({
    eventId:'line-'+seq, runId:'p'+seq, seq, role:seq % 2 ? 'assistant' : 'user',
    source:'meeting', text:'Note '+seq+'. '+(seq % 5 ? 'The ferry is leaving.' : 'Look at the water. '.repeat(8)),
  });
  const recent = Array.from({length:24}, (_, i) => makeLine(i+101));
  const cursors: string[] = [];
  await page.route('**/api/life/history**', route => {
    const cursor = new URL(route.request().url()).searchParams.get('before');
    if (cursor != null) cursors.push(cursor);
    const older = cursor === '101';
    return route.fulfill({json:{
      messages:older ? Array.from({length:100}, (_,i) => makeLine(i+1)) : recent,
      hasMore:!older, nextBefore:older ? null : 101,
    }});
  });
  let engineURL = '';
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/src/chat/engineInstance.ts') engineURL = request.url();
  });
  await bootChat(page);
  await page.locator('.chat-page .phone-toggle + button').click();
  const list = page.locator('.page-wrap:not([inert]) .backlog-list');
  const first = list.locator('[data-run-id=p101]');
  const more = list.locator('.backlog-earlier button');
  await expect(more).toBeEnabled();
  await list.evaluate(el => el.scrollTop = 0);
  const y = () => first.evaluate(el => Math.round(el.getBoundingClientRect().top));
  const before = await y();
  await more.click();
  await expect(list.locator('.bl-item')).toHaveCount(124);
  await expect.poll(async () => Math.abs(await y() - before)).toBeLessThan(2);
  // Publish through the same module that owns this meeting. A fresh Vite
  // instance would not update the rendered transcript.
  const publish = async () => page.evaluate(async ({src, rows}) => {
    (await import(src)).loadTranscript(rows);
    await new Promise(requestAnimationFrame);
  }, {src:engineURL,rows:recent});
  await publish();
  expect(Math.abs(await y() - before)).toBeLessThan(2);
  recent.push(makeLine(125));
  await publish();
  await expect(list.locator('.bl-item')).toHaveCount(125);
  expect(Math.abs(await y() - before)).toBeLessThan(2);
  await list.evaluate(el => el.scrollTop = el.scrollHeight);
  recent.push(makeLine(126));
  await publish();
  await expect(list.locator('[data-run-id=p126]')).toBeInViewport({ratio:0.95});
  expect(cursors).toEqual(['101']);
});

test('keyboard history navigation lets the reader page immediately and returns to the rail', async ({page}) => {
  await page.setViewportSize({width:800,height:450});
  await page.route('**/api/life/history**', route => route.fulfill({json:{
    messages:Array.from({length:24}, (_,i)=>({
      seq:i+1, runId:'run-'+i, eventId:'item-'+i, source:'meeting', role:'assistant', text:'Line '+i,
    })), hasMore:false, nextBefore:null,
  }}));
  await bootChat(page);
  const open=page.locator('.chat-page .tb-backlog');
  const list=page.locator('.backlog-list');
  await open.press('Enter');
  await expect(list).toBeFocused();
  await expect.poll(()=>list.evaluate(el=>el.scrollTop)).toBeGreaterThan(0);
  await page.keyboard.press('Home');
  await expect.poll(()=>list.evaluate(el=>el.scrollTop)).toBe(0);
  await page.keyboard.press('Shift+Tab');
  await expect(page.locator('.backlog-head button')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(open).toBeFocused();
  await open.click();
  await expect(page.locator('.page-wrap:not([inert]) .backlog-list')).toBeVisible();
  await expect(list).not.toBeFocused();
});
