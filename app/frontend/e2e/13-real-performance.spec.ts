import { test, expect } from './fixtures';
import { bootChat, waitForChatReady } from './helpers';
import { IsolatedMeeting } from './helpers/meeting';
import { readFileSync, writeFileSync } from 'node:fs';
const cases: {id:string; prompt:string; faces:string[]; avoidJoy:boolean; guided?:boolean; prop?:keyof typeof gesturePlate}[] = JSON.parse(readFileSync(new URL('./fixtures/performance-prompts.json', import.meta.url), 'utf8'));
import {facePlate, gesturePlate, PORTRAITS} from '../src/portraits/cast';
import { presentation } from './helpers/runtime';

test('real provider chooses calibrated controls and the stage executes them', async ({ context }, testInfo) => {
  test.skip(process.env.MOMO_REAL_LLM_E2E !== '1', 'Opt in: uses the configured real LLM, with isolated temporary backend data.');
  const results: {withinSentenceChanges: boolean}[] = [];
  const selected = process.env.MOMO_REAL_CASES ? cases.filter(c => process.env.MOMO_REAL_CASES!.split(',').includes(c.id)) : cases;
  expect(selected.length).toBeGreaterThan(0);
  // The provider is called once per isolated meeting. Keep its response
  // deadline and the stage's deadline independent of earlier scenarios.
  const responseMs = 110_000;
  const playbackMs = 45_000;
  const scenarioMs = responseMs + playbackMs + 30_000;
  test.setTimeout(selected.length * scenarioMs + 10_000);
  // Keep the quality bar for every prompt. Report all model-choice failures
  // together, but stop immediately on protocol or renderer failures.
  for (const c of selected) {
    await test.step(c.id, async () => {
      const page = await context.newPage();
      const meeting = new IsolatedMeeting();
      try {
        const profile = {real: true, legacy: true};
        await meeting.attach(page, profile);
        const state = JSON.parse((await meeting.call('/api/state', 'GET', undefined, profile)).body);
        state.avatarId = PORTRAITS[results.length % PORTRAITS.length];
        Object.assign(state.settings.general, {lang: 'zh', chatLang: 'zh', voiceInput: false, textSpeed: 70, sentenceSpeed: 100});
        expect((await meeting.call('/api/state', 'PUT', state)).status).toBe(204);
        await bootChat(page);
        await expect.poll(async () => (await presentation(page))?.avatarId).toBe(state.avatarId);
        const frames = await page.locator('.portrait-canvas').evaluateHandle(canvas => {
          const painted: string[] = [];
          new MutationObserver(() => {
            const plate = canvas.getAttribute('data-plate');
            if (plate && plate !== painted.at(-1)) painted.push(plate);
          }).observe(canvas,{attributes:true,attributeFilter:['data-plate']});
          return painted;
        });
        await waitForChatReady(page);
        await page.locator('.input-row input').fill(c.prompt);
        const modelStarted = performance.now();
        const [response] = await Promise.all([
          page.waitForResponse(r => new URL(r.url()).pathname === '/api/chat', {timeout: responseMs}),
          page.getByRole('button', {name:'发送', exact:true}).click(),
        ]);
        expect(response.status()).toBe(200);
        const events = (await response.text()).split('\n').filter(l => l.startsWith('data: ')).map(l => JSON.parse(l.slice(6)));
        const providerAndTransportMs = Math.round(performance.now() - modelStarted);
        expect(events.filter(e => e.t === 'error')).toEqual([]);
        expect(events.some(e => e.t === 'done')).toBe(true);
        const sentences = events.filter(e => e.t === 'sentence');
        const cues = sentences.flatMap(e => e.cues ?? []);
        const faces = cues.filter(cue => cue.expression).map(cue => cue.expression.name);
        const motions = cues.filter(cue => cue.motion).map(cue => cue.motion);
        const speech = sentences.map(s=>s.text).join('');
        expect.soft(speech.trim(),c.id+' should include spoken dialogue').not.toBe('');
        expect(speech).not.toMatch(/<\|ACT|momo-break\s*\/?>|<time[ >]/);
        if(c.prop) expect.soft(motions,c.id+' should pick the requested prop').toContain(c.prop);
        for (const cue of cues) {
          if (cue.expression) expect(Object.hasOwn(facePlate, cue.expression.name)).toBe(true);
          if (cue.motion) expect(Object.hasOwn(gesturePlate, cue.motion)).toBe(true);
        }
        writeFileSync(testInfo.outputPath('real-performance.json'), JSON.stringify([...results,{id:c.id,prompt:c.prompt,text:sentences.map(s=>s.text).join(''),faces,motions}],null,2));
        if (c.faces.length) expect.soft(faces.some(f => c.faces.includes(f)), c.id + ' should choose an appropriate face').toBe(true);
        if (c.avoidJoy) {
          expect.soft(faces, c.id).not.toContain('happy'); expect.soft(faces, c.id).not.toContain('shy');
          expect.soft(motions, c.id).not.toContain('hold-gamepad');
          expect.soft(motions, c.id).not.toContain('show-letter');
        }
        await expect(page.getByRole('button',{name:'发送',exact:true})).toBeVisible({timeout:playbackMs});
        const trace = await page.evaluate(async () => {
          const entry = performance.getEntriesByType('resource').find(e => new URL(e.name).pathname === '/src/stage/stage.ts')!;
          return (await import(entry.name)).getStage().getPerformanceTrace();
        });
        if (cues.length) expect(trace.some((t: {result:string}) => t.result === 'applied')).toBe(true);
        else expect.soft(c.faces, c.id + ' has no cues').toHaveLength(0);
        if(c.prop && motions.includes(c.prop)) {
          const expected = gesturePlate[c.prop];
          await expect.poll(()=>frames.jsonValue(),{timeout:4000,message:c.id+' should render the requested prop'}).toContain(expected);
        }
        const painted = await frames.jsonValue();
        const renderedFaces = Object.entries(facePlate).filter(([,plate]) => painted.includes(plate)).map(([face])=>face);
        if (c.avoidJoy) expect.soft(renderedFaces.filter(f=>f==="happy"||f==="shy"),c.id).toEqual([]);
        if (c.faces.length) expect.soft(renderedFaces.some(f=>c.faces.includes(f)), c.id + ' should render the face').toBe(true);
        expect(trace.some((t: {result:string}) => /rejected|failed|unavailable|stale/.test(t.result))).toBe(false);
        const result = {id:c.id,avatarId:state.avatarId,providerAndTransportMs,prompt:c.prompt,text:sentences.map(s=>s.text).join(''),faces,motions,guided:c.guided??false,renderedFaces,painted,withinSentenceChanges:sentences.some(s => (s.cues??[]).filter((q:any)=>q.expression).length>1),trace};
        if (c.guided) {
          expect.soft(result.withinSentenceChanges, c.id + ' should change expression within a sentence').toBe(true);
          expect.soft(renderedFaces.length,c.id+' should paint distinct expressions').toBeGreaterThanOrEqual(2);
        }
        results.push(result);
        writeFileSync(testInfo.outputPath('real-performance.json'), JSON.stringify(results,null,2));
        await testInfo.attach(c.id, {body:JSON.stringify(result,null,2),contentType:'application/json'});
        console.log(c.id,JSON.stringify({avatarId:state.avatarId,providerAndTransportMs,faces,motions}));
      } finally {
        await meeting.close(page);
      }
    }, {timeout: scenarioMs});
  }
  if (selected.length === cases.length) expect.soft(results.filter(r => r.withinSentenceChanges).length).toBeGreaterThanOrEqual(3);
  await testInfo.attach('real-performance-results', {body: JSON.stringify(results,null,2),contentType:'application/json'});
});
