import {createServer, type Server} from 'node:http';
import {once} from 'node:events';
import {expect, test} from './fixtures';
import {bootChat, readState, settle, writeState} from './helpers';

const example = {input: '午后好', sentences: ['下午已经过半了，你想出门吗？', '如果外面天气好，我们就沿着小路散散步吧。']};

async function serveReply(sentences: string[]): Promise<Server> {
  const server = createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      response.writeHead(200, {'content-type': 'text/event-stream'});
      for (const content of sentences) {
        response.write('data: ' + JSON.stringify({choices: [{index: 0, delta: {content}}]}) + '\n\n');
      }
      response.end('data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server;
}

test('Backlog preserves the displayed local sentences and replays each saved event', async ({page, request}) => {
  const fixture = example;
  const [first, second] = fixture.sentences;
  const provider = await serveReply(fixture.sentences);
  const previous = await readState(request);
  try {
    const config = structuredClone(previous);
    const settings = config.settings as Record<string, Record<string, unknown>>;
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Missing loopback listener');
    Object.assign(settings.llm, {url: 'http://127.0.0.1:' + address.port, key: '', model: 'synthetic'});
    Object.assign(settings.general, {lang: 'zh', voiceInput: false, voiceMuted: false, voiceVolume: 65, phonePresentation: 'closed', textSpeed: 100, sentenceSpeed: 55});
    Object.assign(settings.tts, {engine: 'gpt-sovits', url: 'http://127.0.0.1:' + address.port, voice: 'fixture.wav'});
    await writeState(request, config);
    await page.setViewportSize({width: 1440, height: 900});
    const speech: string[] = [];
    await page.route('**/api/tts/speech', route => {
      speech.push(route.request().postDataJSON().input);
      return route.fulfill({contentType: 'audio/pcm', headers: {'X-Sample-Rate':'24000'}, body: Buffer.alloc(4800)});
    });
    await bootChat(page);
    await page.locator('.input-row input').fill(fixture.input);
    await page.locator('.input-row input').press('Enter');
    const subtitle = page.locator('.subtitle');
    await expect(subtitle).toHaveText(first);
    await expect(subtitle).toHaveText(second);
    await expect(page.getByLabel('发送', {exact: true})).toBeVisible();
    await page.getByRole('button', {name: '记录', exact: true}).click();
    await settle(page);
    const history = await (await request.get('/api/life/history')).json();
    const user = history.messages.findLast((m: {role: string; text: string}) => m.role === 'user' && m.text === fixture.input);
    expect(user).toBeTruthy();
    const rows = history.messages.filter((m: {role: string; runId: string}) => m.role === 'assistant' && m.runId === user.runId);
    expect(rows.map((m: {text: string}) => m.text)).toEqual(fixture.sentences);
    const run = rows[0].runId;
    const entries = page.locator('.bl-item.assistant[data-run-id="' + run + '"]');
    await expect(entries.first()).toBeVisible();
    await expect(entries.locator('.bl-text')).toHaveText(fixture.sentences);
    expect(speech.filter(text=>fixture.sentences.includes(text))).toEqual(fixture.sentences);
    speech.length = 0;
    for (const [i, entry] of rows.entries()) {
      const permit = page.waitForRequest(r => /\/replay(?:\?|$)/.test(r.url()) && r.method() === 'POST');
      await entries.nth(i).locator('.bl-replay').click();
      expect((await permit).postDataJSON().eventId).toEqual(entry.eventId);
      await expect(entries.nth(i).locator('.bl-replay')).toBeEnabled();
      expect(speech).toEqual([]); // No second synthesis for authorized audio already played here.
    }
    // Boot reads the selected profile without rewriting the loopback provider.
    const reloadedState = page.waitForResponse(response =>
      new URL(response.url()).pathname === '/api/state' && response.request().method() === 'GET');
    await page.reload();
    await expect(entries.locator('.bl-text')).toHaveText(fixture.sentences);
    expect((await reloadedState).ok()).toBe(true);
    speech.length = 0;
    await entries.first().locator('.bl-replay').click();
    await expect.poll(() => speech.filter(text=>fixture.sentences.includes(text))).toEqual([first]);
  } finally {
    await writeState(request, previous);
    provider.closeAllConnections();
    await new Promise<void>(resolve => provider.close(() => resolve()));
  }
});
