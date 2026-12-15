import { test, expect } from './fixtures';
import { bootChat, waitForChatReady } from './helpers';
import { IsolatedMeeting } from './helpers/meeting';
import { readFileSync, writeFileSync } from 'node:fs';
const cases: {id:string; prompt:string; faces:string[]; avoidJoy:boolean; guided?:boolean}[] = JSON.parse(readFileSync(new URL('./fixtures/performance-prompts.json', import.meta.url), 'utf8'));
import {normalize} from '../src/lib/settingsSchema';
import { presentation } from './helpers/runtime';

test('real provider chooses calibrated controls and the stage executes them', async ({ context }, testInfo) => {
  test.skip(process.env.MOMO_REAL_LLM_E2E !== '1', 'Opt in: uses the configured real LLM, with isolated temporary backend data.');
  test.setTimeout(600_000);
  const results: {withinSentenceChanges: boolean}[] = [];
  const selected = process.env.MOMO_REAL_CASES ? cases.filter(c => process.env.MOMO_REAL_CASES!.split(',').includes(c.id)) : cases;
  expect(selected.length).toBeGreaterThan(0);
  // Keep the quality bar for every prompt. Report all model-choice failures
  // together, but stop immediately on protocol or renderer failures.
  for (const c of selected) {
    const page = await context.newPage();
    const meeting = new IsolatedMeeting();
    try {
      const profile = {real: true, legacy: true};
      await meeting.attach(page, profile);
      const state = JSON.parse((await meeting.call('/api/state', 'GET', undefined, profile)).body);
      state.avatars = normalize(state).avatars;
      state.avatarId = 'builtin';
      Object.assign(state.settings.general, {lang: 'zh', chatLang: 'zh', voiceInput: false, textSpeed: 70, sentenceSpeed: 100});
      expect((await meeting.call('/api/state', 'PUT', state)).status).toBe(204);
      await bootChat(page);
      await expect.poll(() => presentation(page).then(s => s?.motions.length ?? 0)).toBe(10);
      const catalog = (await presentation(page))!;
      await page.evaluate(async () => {
        const entry = performance.getEntriesByType('resource').find(e => new URL(e.name).pathname === '/src/live2d/stage.ts')!;
        const stage = (await import(entry.name)).getStage();
        const frames: any[] = []; (window as any).__performanceFrames = frames;
        let last = 0;
        stage.actor.model.internalModel.on('beforeModelUpdate', () => {
          if (performance.now() - last < 100) return; last = performance.now();
          const core = stage.actor.model.internalModel.coreModel;
          frames.push({ name:stage.getPresentation()?.expressionState.name,
            values:['ParamEyeLSmile','ParamBrowLY','ParamCheek'].map(id=>core.getParameterValueById(id)) });
        });
      });
      await waitForChatReady(page);
      await page.locator('.input-row input').fill(c.prompt);
      const [response] = await Promise.all([
        page.waitForResponse(r => new URL(r.url()).pathname === '/api/chat', {timeout: 110_000}),
        page.getByRole('button', {name:'发送', exact:true}).click(),
      ]);
      expect(response.status()).toBe(200);
      const events = (await response.text()).split('\n').filter(l => l.startsWith('data: ')).map(l => JSON.parse(l.slice(6)));
      expect(events.some(e => e.t === 'done')).toBe(true);
      expect(events.filter(e => e.t === 'error')).toEqual([]);
      const sentences = events.filter(e => e.t === 'sentence');
      const cues = sentences.flatMap(e => e.cues ?? []);
      const faces = cues.filter(cue => cue.expression).map(cue => cue.expression.name);
      const motions = cues.filter(cue => cue.motion).map(cue => cue.motion);
      expect(sentences.map(s => s.text).join('')).not.toContain('<|ACT');
      for (const cue of cues) {
        if (cue.expression) expect(catalog.expressions.some(r => r.name === cue.expression.name)).toBe(true);
        if (cue.motion) expect(catalog.motions.some(r => r.name === cue.motion)).toBe(true);
      }
      writeFileSync(testInfo.outputPath('real-performance.json'), JSON.stringify([...results,{id:c.id,prompt:c.prompt,text:sentences.map(s=>s.text).join(''),faces,motions}],null,2));
      if (c.faces.length) expect.soft(faces.some(f => c.faces.includes(f)), c.id + ' should choose an appropriate face').toBe(true);
      if (c.avoidJoy) {
        expect.soft(faces, c.id).not.toContain('happy'); expect.soft(faces, c.id).not.toContain('shy');
        expect.soft(motions, c.id).not.toContain('motions/Hiyori_m08.motion3.json');
        expect.soft(motions, c.id).not.toContain('motions/Hiyori_m06.motion3.json');
      }
      await expect(page.getByRole('button',{name:'发送',exact:true})).toBeVisible({timeout:45_000});
      const trace = await page.evaluate(async () => {
        const entry = performance.getEntriesByType('resource').find(e => new URL(e.name).pathname === '/src/live2d/stage.ts')!;
        return (await import(entry.name)).getStage().getPerformanceTrace();
      });
      if (cues.length) expect(trace.some((t: {result:string}) => t.result === 'applied')).toBe(true);
      else expect.soft(c.faces, c.id + ' has no cues').toHaveLength(0);
      const frames = await page.evaluate(() => (window as any).__performanceFrames);
      if (c.avoidJoy) expect.soft(frames.some((f:any) => f.name === 'happy' || f.name === 'shy')).toBe(false);
      if (c.faces.length) expect.soft(frames.some((f:any) => c.faces.includes(f.name) && f.values.some((v:number)=>Math.abs(v)>0.1)), c.id + ' should render the face').toBe(true);
      expect(trace.some((t: {result:string}) => /rejected|failed|unavailable|stale/.test(t.result))).toBe(false);
      const result = {id:c.id,prompt:c.prompt,text:sentences.map(s=>s.text).join(''),faces,motions,guided:c.guided??false,renderedFaces:[...new Set(frames.map((f:any)=>f.name).filter(Boolean))],withinSentenceChanges:sentences.some(s => (s.cues??[]).filter((q:any)=>q.expression).length>1),trace};
      if (c.guided) expect.soft(result.withinSentenceChanges, c.id + ' should change expression within a sentence').toBe(true);
      results.push(result);
      writeFileSync(testInfo.outputPath('real-performance.json'), JSON.stringify(results,null,2));
      await testInfo.attach(c.id, {body:JSON.stringify(result,null,2),contentType:'application/json'});
      console.log(c.id,JSON.stringify({faces,motions}));
    } finally {
      await meeting.close(page);
    }
  }
  if (selected.length === cases.length) expect.soft(results.filter(r => r.withinSentenceChanges).length).toBeGreaterThanOrEqual(3);
  await testInfo.attach('real-performance-results', {body: JSON.stringify(results,null,2),contentType:'application/json'});
});
