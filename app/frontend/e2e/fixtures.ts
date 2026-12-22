import {test as base, expect} from '@playwright/test';
export {expect};
export type {Page, TestInfo, APIRequestContext} from '@playwright/test';

/** Always finish the same Vite modules that acquired this page's meeting.
 * A page with a simulated clock can report zero resource timings after a reload.
 * Capture URLs at request time, including the dev server's module query string. */
export const test = base.extend<{releaseOwnedMeeting: void}>({
  releaseOwnedMeeting: [async ({page, baseURL, request}, use) => {
    // Each page gets a fresh browser context, but the isolated server is
    // shared. Restore only its seed language before tests set their own.
    const lang = process.env.MOMO_E2E_SEEDED_LANGUAGE;
    if (lang) {
      const response = await request.get("/api/state");
      expect(response.ok()).toBe(true);
      if ((await response.json()).settings.general.lang !== lang) {
        const revision = response.headers()["x-momo-settings-revision"];
        const saved = await request.patch("/api/state", {
          headers: {"if-match": revision}, data: {general: {lang}},
        });
        expect(saved.status()).toBe(204);
      }
    }
    const origin = new URL(baseURL!).origin;
    const modules: {meeting?: string; engine?: string} = {};
    page.on('request', request => {
      const url = new URL(request.url());
      if (url.origin !== origin) return;
      if (url.pathname === '/src/services/meetingClient.ts') modules.meeting = url.href;
      if (url.pathname === '/src/chat/engineInstance.ts') modules.engine = url.href;
    });
    await use();
    if (page.isClosed() || new URL(page.url()).origin !== origin || !modules.meeting) return;
    await page.evaluate(async ({meeting, engine}) => {
      const finish = engine ? (await import(engine)).getChatEngine().finishMeeting() : Promise.resolve();
      await (await import(meeting!)).leaveMeeting(finish);
    }, modules);
  }, {auto: true}],
});
