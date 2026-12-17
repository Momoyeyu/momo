import type { Page } from '@playwright/test';
import type { PerformanceCue, PresentationSnapshot } from '../../src/stage/performanceTypes';

/** Read the module actually loaded by Vite, including its HMR version query. */
export async function presentation(page: Page): Promise<PresentationSnapshot | null> {
  return page.evaluate(async () => {
    const entry = performance.getEntriesByType('resource').find(item => new URL(item.name).pathname === '/src/stage/stage.ts');
    if (!entry) return null;
    return (await import(entry.name)).getStage().getPresentation();
  });
}

export async function activeAvatar(page: Page): Promise<string | null> {
  return page.evaluate(async () => {
    const entry = performance.getEntriesByType('resource').find(item => new URL(item.name).pathname === '/src/lib/store.ts');
    return entry ? (await import(entry.name)).getAvatarId() : null;
  });
}

export async function perform(page: Page, cue: Omit<PerformanceCue,"id"|"offset">, turn = "performance") {
  await page.evaluate(async ({cue,turn}) => {
    const entry = performance.getEntriesByType('resource').find(item => new URL(item.name).pathname === '/src/stage/stage.ts')!;
    const stage = (await import(entry.name)).getStage();
    stage.beginPerformance(turn);
    stage.applyCue({...cue, id:crypto.randomUUID(), offset:0}, turn, stage.getPresentation().revision);
  }, {cue,turn});
}
