import {expect, test, type APIRequestContext, type Page} from './fixtures';
import {gotoRoute, readState, useStateRestore, writeState} from './helpers';

const restore = useStateRestore();
test.afterEach(restore);

// Metadata and tones only. No speech provider, real person's voice or hardware microphone.
const library = {
  portraits: {'momo-k1': 'first', 'momo-k2': 'second'},
  voices: [
    {id: 'first', language: 'zh', names: {zh: '样本一', ja: 'サンプル一', en: 'First'}},
    {id: 'second', language: 'ja', names: {zh: '样本二', ja: 'サンプル二', en: 'Second'}},
  ],
};
const own = {voice: 'imported.wav', prompt: '  momo，说好了！次は？  '};

async function setProfile(request: APIRequestContext, tts: object, lang = 'zh') {
  const value = await readState(request);
  const settings = value.settings as {general: object; tts: object};
  await writeState(request, {...value, avatarId:'momo-k1', settings:{...settings,
    general:{...settings.general, lang, voiceVolume:80, voiceMuted:false},
    tts:{engine:'gpt-sovits',url:'',key:'',indexUrl:'',indexKey:'',voice:'',prompt:'',...tts},
  }});
}
async function saved(request: APIRequestContext) {
  return ((await readState(request)).settings as {tts: {voiceChoice?: string; voice: string; prompt: string}}).tts;
}

async function serve(page: Page, catalog: {voices: typeof library.voices; portraits: Record<string,string>} = library) {
  const reads: string[] = [], remote: string[] = [];
  let broken = false;
  await page.route('**/api/tts/**', async route => {
    const resource = new URL(route.request().url()).pathname.slice('/api/tts/'.length);
    if (resource === 'voices') return route.fulfill({json: catalog});
    if (resource === 'voices/first' || resource === 'voices/second') {
      reads.push(resource);
      if (broken) return route.fulfill({status:404, json:{detail:'speech.reference_missing'}});
      const rate = resource === 'voices/first' ? 24_000 : 32_000;
      const body = Buffer.alloc(6 * rate);
      for (let i=0; i<3*rate; i++) body.writeInt16LE(Math.round(620 * Math.sin(2*Math.PI*i*255/rate)), 2*i);
      return route.fulfill({contentType:'audio/pcm', headers:{'X-Sample-Rate':String(rate)}, body});
    }
    remote.push(resource);
    return route.fulfill({status:503,json:{detail:'speech.engine_unavailable'}});
  });
  await page.addInitScript(() => {
    const Node = window.AudioWorkletNode;
    window.AudioWorkletNode = class extends Node {
      constructor(context: BaseAudioContext, name: string, options?: AudioWorkletNodeOptions) {
        super(context, name, options);
        if (name === 'pcm-player') this.port.addEventListener('message', ({data}) => {
          if (data.type === 'rms' && data.rms > .002) document.documentElement.dataset.voiceClock = String(context.sampleRate);
          if (data.type === 'drain') document.documentElement.dataset.voiceEnd = 'yes';
        });
      }
    };
  });
  return {reads, remote, fail: (yes: boolean) => {broken = yes;}};
}

const sound = (page: Page) => page.locator('#config-sound .voice-picker');
const tab = (page: Page, id: string) => page.locator('[data-intro="tab-'+id+'"]').click();
const picker = (page: Page) => page.locator('[data-intro=tts] .voice-picker');
async function choose(page: Page, name: string, root = sound(page)) {
  await root.locator('.sel-face').click();
  await page.getByRole('option', {name,exact:true}).click();
}
async function settings(page: Page) {
  await gotoRoute(page, 'settings');
  await tab(page, 'sound');
}

test('local voice preview works offline, stops, recovers and never synthesizes on selection', async ({page, request}) => {
  await setProfile(request, {});
  const io = await serve(page);
  await settings(page);
  const row = sound(page);
  await expect(row.locator('.sel-face')).toContainText('跟随立绘 · 样本一');
  const play = row.getByRole('button', {name:'播放声线样本'});
  await expect(play).toBeEnabled();
  expect(io.reads).toEqual([]);
  await play.click();
  await expect(page.locator('html')).toHaveAttribute('data-voice-clock','24000');
  await row.getByRole('button', {name:'停止播放样本'}).click();
  await expect(play).toBeVisible();
  await choose(page, '样本二');
  io.fail(true);
  await play.click();
  await expect(play).toHaveClass(/audio-preview-failed/);
  io.fail(false);
  await play.click();
  await expect(page.locator('html')).toHaveAttribute('data-voice-clock','32000');
  await expect(page.locator('html')).toHaveAttribute('data-voice-end','yes');
  await expect(play).not.toHaveClass(/audio-preview-failed/);
  expect(io.reads).toEqual(['voices/first','voices/second','voices/second']);
  expect(io.remote).toEqual([]);
});

test('follow changes with portraits, a fixed voice survives edits and the original import survives reload', async ({page,request}) => {
  await setProfile(request, {...own,url:'https://invalid.test',indexUrl:'https://invalid.test'});
  const io = await serve(page);
  await settings(page);
  const row = sound(page).locator('.sel-face');
  await expect(row).toContainText('自定义参考音频');
  await choose(page, '跟随立绘 · 样本一');
  await tab(page, 'customize');
  await page.locator('.portrait-choice[data-appearance="momo-k2"]').click();
  await expect(row).toContainText('跟随立绘 · 样本二');
  await tab(page, 'sound');
  await choose(page, '样本二');
  await tab(page, 'customize');
  await page.locator('.portrait-choice[data-appearance="momo-k1"]').click();
  await expect(row).toHaveText('样本二');
  await expect.poll(()=>saved(request)).toMatchObject({...own,voiceChoice:'second'});
  await page.reload();
  await tab(page,'models');
  await page.locator('[data-model=TTS]').click();
  const card = page.locator('[data-intro=tts]');
  await expect(picker(page).locator('.sel-face')).toHaveText('样本二');
  await expect(card.locator('.ref-status')).toHaveCount(0);
  await card.getByRole('button',{name:/合成引擎/}).click();
  await page.getByRole('option',{name:'IndexTTS'}).click();
  await choose(page, '自定义参考音频', picker(page));
  await expect(card.locator('.ref-name')).toHaveText(own.voice);
  await expect(card.getByRole('textbox',{name:'参考文本',exact:true})).toHaveCount(0);
  await card.getByRole('button',{name:/合成引擎/}).click();
  await page.getByRole('option',{name:'GPT-SoVITS'}).click();
  await expect(card.getByRole('textbox',{name:'参考文本',exact:true})).toHaveValue(own.prompt);
  await expect.poll(()=>saved(request)).toMatchObject({...own,voiceChoice:'custom'});
  expect(io.remote).toEqual([]);
  expect(io.reads).toEqual([]);
});

test('a missing preset cannot silently reveal or use an older private recording', async ({page, request}) => {
  await setProfile(request, {...own, voiceChoice:'retired', url:'https://invalid.test'});
  const io = await serve(page, {voices:[], portraits:{}});
  await settings(page);
  await expect(sound(page).locator('.voice-missing')).toBeVisible();
  await page.locator('[data-model=TTS]').click();
  const card = page.locator('[data-intro=tts]');
  await expect(card.locator('.ref-name')).toHaveCount(0);
  await expect(card.locator('.probe-btn')).toHaveAttribute('aria-disabled','true');
  await choose(page, '自定义参考音频', picker(page));
  await expect(card.locator('.ref-name')).toHaveText(own.voice);
  await expect(card.getByRole('textbox',{name:'参考文本',exact:true})).toHaveValue(own.prompt);
  expect(io.remote).toEqual([]);
});

for (const [lang,name,preview] of [
  ['zh','跟随立绘 · 样本一','播放声线样本'],
  ['en','Match portrait · First','Play voice sample'],
  ['ja','立ち絵に合わせる · サンプル一','声のサンプルを再生'],
]) {
  test('both local sample controls stay reachable in a compact '+lang+' window',async ({page,request}, info)=>{
    await page.setViewportSize({width: 640, height: 520});
    await setProfile(request,{},lang);
    const io = await serve(page);
    await settings(page);
    await expect(page.locator('[data-intro=tab-sound]')).toHaveAttribute('aria-current', 'location');
    for (const [index,scope] of [sound(page),picker(page)].entries()) {
      if (index === 1) {
        await tab(page,'models');
        await page.locator('[data-model=TTS]').click();
      }
      await expect(scope.locator('.sel-face')).toHaveText(name);
      await scope.getByRole('button',{name:preview}).click({trial:true});
      const overflow = await scope.evaluate(el=>el.scrollWidth-el.clientWidth);
      expect(overflow).toBeLessThanOrEqual(1);
      await page.screenshot({path:info.outputPath(lang+'-'+(await page.locator('.config-modal').count()?'service':'sound')+'.png')});
    }
    expect(io.remote).toEqual([]);
    expect(io.reads).toEqual([]);
  });
}

test('an in-flight import cannot switch back from a saved preset or overwrite its retained recording', async ({page,request}) => {
  await setProfile(request,{...own,voiceChoice:'custom'});
  const io=await serve(page);
  let resume!:()=>void;
  const gate=new Promise<void>(done=>{resume=done;});
  await page.route('**/api/tts/ref', async route=>{
    await gate;
    await route.continue();
  });
  await settings(page);
  await page.locator('[data-model=TTS]').click();
  const card=page.locator('[data-intro=tts]');
  const onWire=page.waitForRequest('**/api/tts/ref');
  const complete=page.waitForResponse('**/api/tts/ref');
  await card.locator('input[type=file]').setInputFiles({
    name:'late.wav',mimeType:'audio/wav',buffer:Buffer.from('temporary synthetic bytes'),
  });
  const requestOnWire=await onWire;
  try {
    expect(requestOnWire.headers()['if-match']).toMatch(/^"\d+"$/);
    await choose(page,'样本二',picker(page));
    await expect.poll(()=>saved(request)).toMatchObject({...own,voiceChoice:'second'});
  } finally {resume();}
  expect((await complete).status()).toBe(409);
  await expect(picker(page).locator('.sel-face')).toHaveText('样本二');
  await choose(page,'自定义参考音频',picker(page));
  await expect(card.locator('.ref-name')).toHaveText(own.voice);
  await expect(card.getByRole('textbox',{name:'参考文本',exact:true})).toHaveValue(own.prompt);
  await expect.poll(()=>saved(request)).toMatchObject({...own,voiceChoice:'custom'});
  expect(io.remote).toEqual([]);
});

test('the two shipped recordings play locally and follow the selected portrait', async ({page,request}) => {
  await setProfile(request, {});
  const calls: string[] = [];
  page.on('request', r => {
    const {pathname} = new URL(r.url());
    if (pathname.startsWith('/api/tts/')) calls.push(pathname);
  });
  await settings(page);
  const row = sound(page);
  for (const [portrait, id, name] of [
    ['momo-k1', 'k1-s08', 'K1 轻柔'],
    ['momo-k2', 'k2-u02', 'K2 轻快'],
  ]) {
    if (portrait === 'momo-k2') {
      await tab(page,'customize');
      await page.locator('.portrait-choice[data-appearance="momo-k2"]').click();
      await tab(page,'sound');
    }
    await expect(row.locator('.sel-face')).toHaveText('跟随立绘 · '+name);
    const play = row.getByRole('button',{name:'播放声线样本'});
    const sample = page.waitForResponse(r => new URL(r.url()).pathname === '/api/tts/voices/'+id);
    await play.click();
    const response = await sample;
    expect(response.ok()).toBe(true);
    expect(await response.headerValue('x-sample-rate')).toBe('48000');
    expect((await response.body()).length).toBeGreaterThan(3 * 48000 * 2);
    await expect(row.getByRole('button',{name:'停止播放样本'})).toBeVisible();
    await expect(play).toBeVisible({timeout:12000});
    await expect(play).not.toHaveClass(/audio-preview-failed/);
  }
  expect(calls.filter(path => path !== '/api/tts/voices')).toEqual([
    '/api/tts/voices/k1-s08', '/api/tts/voices/k2-u02',
  ]);
});
