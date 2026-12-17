import { test, expect } from "./fixtures";
import { presentation } from './helpers/runtime';
import {bootChat,waitForChatReady} from './helpers';

// Intercept configuration/chat only; exercise the bundled portraits and renderer.
// All writes are intercepted so the user's settings, memory and conversation stay intact.
test.beforeEach(async ({ page, request }) => {
  const state = await (await request.get('/api/state')).json();
  state.avatarId = 'momo-k1';
  state.settings.general = { ...state.settings.general, lang: "zh", voiceInput: false, textSpeed: 25, sentenceSpeed: 100 };
  state.settings.llm = { url: 'http://preview.test', model: 'preview', key: '' };
  state.settings.tts = { url: '', key: '', voice: '', prompt: '' };
  await page.route('**/api/state', (route) => route.fulfill({ json: state }));
  await page.route('**/api/chat/interrupt', (route) => route.fulfill({ status: 204 }));
  await page.route('**/api/asr/**', (route) => route.fulfill({ json: { ready: false, missing: [] } }));
});

async function face(page: import('@playwright/test').Page): Promise<string | null> {
  return (await presentation(page))?.expressionState.name ?? null;
}

test('the hidden avatar sleeps on title and resumes in chat', async ({ page }) => {
  await page.goto('/#/title');
  const actor = page.locator('.portrait-canvas');
  await expect(actor).toHaveAttribute("data-avatar","momo-k1");
  await expect(actor).toHaveCSS("opacity","0");
  const paints = await actor.evaluateHandle((node: HTMLCanvasElement)=>{
    const ctx = node.getContext("2d")!;
    const draw = ctx.clearRect.bind(ctx);
    const counter = {paints:0};
    ctx.clearRect = (...args)=>{counter.paints++; draw(...args);};
    return counter;
  });
  await page.evaluate(async()=>{for(let i=0;i<5;i++)await new Promise(requestAnimationFrame);});
  expect(await paints.jsonValue()).toEqual({paints:0});
  await bootChat(page);
  await expect(actor).toHaveCSS("opacity","1");
  await expect.poll(async()=>(await paints.jsonValue()).paints).toBeGreaterThan(0);
});

test('queued cues follow visible text, while transcript stays plain', async ({ page }) => {
  await page.route('**/api/chat', async (route) => {
    const body = route.request().postDataJSON();
    expect(body.presentation).toEqual({
      avatarId:"momo-k1",revision:expect.any(String),expressionState:{name:null,intensity:0},
    });
    const event = { t: 'sentence', no: 0, text: '你真的来了，不过你刚才去了哪里呀？', at: '', cues: [
      { id: '0:0', offset: 0, expression: { name: 'happy', intensity: 1 } },
      { id: '0:1', offset: 6, expression: { name: 'curious', intensity: 1 } },
      { id: '0:2', offset: 12, expression: { name: 'shy', intensity: 1 }, motion: 'show-letter' },
    ] };
    await route.fulfill({ contentType: 'text/event-stream', body: `data: ${JSON.stringify(event)}\n\ndata: {"t":"done"}\n\n` });
  });
  await bootChat(page);
  await expect.poll(() => presentation(page).then(snapshot => snapshot?.avatarId)).toBe("momo-k1");
  await waitForChatReady(page);
  // The next reaction can replace an expression between two browser polls.
  // Record each dispatched cue, including faces replaced during image decode.
  const observed = await page.evaluateHandle(async () => {
    const entry = performance.getEntriesByType('resource').find(r => new URL(r.name).pathname === '/src/stage/stage.ts')!;
    const stage = (await import(entry.name)).getStage();
    const history: (string | null)[] = [];
    const original = stage.applyCue.bind(stage);
    stage.applyCue = (...args: [{expression?:{name:string}},string,string]) => {
      original(...args);
      history.push(args[0]?.expression?.name ?? null);
    };
    return history;
  });
  await page.getByPlaceholder(/输入|说点/).fill('你好');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect.poll(() => observed.jsonValue()).toEqual(['happy', 'curious', 'shy']);
  await expect(page.locator('.portrait-canvas')).toHaveAttribute('data-plate','letter');
  await expect(page.locator('.subtitle')).not.toContainText('ACT');
  await expect.poll(() => face(page), { timeout: 10000 }).toBe(null);
});


test('short audio does not rush the remaining text or its late cue', async ({ page, request }) => {
  const state = await (await request.get('/api/state')).json();
  state.avatarId = 'momo-k1';
  state.settings.general = { ...state.settings.general, lang: 'zh', voiceInput: false, textSpeed: 0, sentenceSpeed: 100 };
  state.settings.llm = { url: 'http://preview.test', model: 'preview', key: '' };
  state.settings.tts = { url: 'http://tts.test', voice: 'reference.wav', prompt: '', key: '' };
  await page.route('**/api/state', (route) => route.fulfill({ json: state }));
  await page.route('**/api/tts/speech', (route) => route.fulfill({ contentType: 'audio/pcm', headers: { 'X-Sample-Rate': '32000' }, body: Buffer.alloc(640) }));
  await page.route('**/api/chat', (route) => route.fulfill({ contentType: 'text/event-stream', body: 'data: ' + JSON.stringify({
    t: 'sentence', no: 0, text: '我先慢慢地说这一句话，然后才有一点点害羞。', at: '', cues: [
      { id: '0:0', offset: 0, expression: {name: 'happy', intensity: 1} },
      { id: '0:1', offset: 15, expression: {name: 'shy', intensity: 1} }
    ]
  }) + '\n\ndata: {"t":"done"}\n\n' }));
  await bootChat(page);
  await expect.poll(() => presentation(page).then(snapshot => snapshot?.avatarId)).toBe("momo-k1");
  await waitForChatReady(page);
  await page.getByPlaceholder(/输入|说点|和 momo/).fill('你好');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect.poll(() => face(page)).toBe('happy');
  await expect.poll(() => face(page)).toBe('shy');
  await expect(page.locator('.subtitle')).toHaveText('我先慢慢地说这一句话，然后才有一点点害羞。');
});
