import {test, expect, type Page} from './fixtures';
import {readState, writeState} from './helpers';

test('desktop startup asks once, waits for system access, and saves the user decision', async ({page, request, baseURL}) => {
  const state = await readState(request);
  Object.assign((state as any).settings.general, {lang:'zh'});
  await writeState(request, state);
  await page.addInitScript(base => {
    window.momoDesktop = {getRuntime: async () => ({baseUrl: base, token:'isolated-desktop-access'})};
  }, baseURL!);
  let granted: boolean | null = null;
  const requests: string[] = [];
  const system = {screenPermission:false, inputPermission:false, applications:[]};
  await page.route('**/api/intro', route => route.fulfill({json:{phase:'setup', languageConfirmed:false, configurationValid:false}}));
  await page.route('**/api/computer/access', route => route.fulfill({json:{available:true, granted, blocked:[]}}));
  await page.route('**/api/computer/access/system**', route => {
    if (route.request().method() === 'POST') {
      const kind = route.request().url().split('/').at(-1)!;
      requests.push(kind);
      if (kind === 'screen') system.screenPermission = true;
      if (kind === 'input') system.inputPermission = true;
    }
    return route.fulfill({json:system});
  });
  await page.route('**/api/computer/access/consent', route => {
    granted = route.request().postDataJSON().granted;
    return route.fulfill({json:{granted, blocked:[]}});
  });
  await page.goto('/#/');
  const guide = page.getByRole('dialog', {name:'桌面访问', exact:true});
  await expect(guide).toBeVisible({timeout:20000});
  await expect(page.locator('.intro-guide')).toHaveCount(0);
  const enable = guide.getByRole('button', {name:'启用桌面访问'});
  await expect(enable).toBeDisabled();
  expect(requests).toEqual([]);
  await guide.getByRole('button', {name:'屏幕录制，去授权', exact:true}).click();
  await expect(enable).toBeDisabled();
  await expect(guide.getByRole('button', {name:'屏幕录制，去授权', exact:true})).toHaveCount(0);
  await guide.getByRole('button', {name:'辅助功能，去授权', exact:true}).click();
  await expect(enable).toBeEnabled();
  await enable.click();
  await expect(guide).toHaveCount(0);
  await expect(page.locator('.intro-guide')).toBeVisible();
  expect(granted).toBe(true);
  expect(requests).toEqual(['screen','input']);
  await page.reload();
  await expect(page.locator('.intro-guide')).toBeVisible({timeout:20000});
  await expect(guide).toHaveCount(0);
});

test('a late system check cannot bring back the guide after Not now', async ({page, baseURL}) => {
  await page.addInitScript(base => {
    window.momoDesktop = {getRuntime: async () => ({baseUrl: base, token:'isolated-desktop-access'})};
  }, baseURL!);
  const release = Promise.withResolvers<void>();
  const decisions: boolean[] = [];
  await page.route('**/api/intro', r => r.fulfill({json:{phase:'setup', languageConfirmed:false, configurationValid:false}}));
  await page.route('**/api/computer/access', r => r.fulfill({json:{available:true, granted:decisions.at(-1) ?? null, blocked:[]}}));
  await page.route('**/api/computer/access/consent', r => {
    decisions.push(r.request().postDataJSON().granted);
    return r.fulfill({json:{granted:false, blocked:[]}});
  });
  const status = '**/api/computer/access/system';
  await page.route(status, async r => {
    await release.promise;
    await r.fulfill({json:{screenPermission:true, inputPermission:false}});
  });
  const requested = page.waitForRequest(status);
  const response = page.waitForResponse(status);
  await page.goto('/');
  const guide = page.getByRole('dialog', {name:'桌面访问', exact:true});
  try {
    await requested;
    await guide.getByRole('button', {name:'暂不开启', exact:true}).click();
    await expect(guide).toHaveCount(0);
    await expect(page.locator('.intro-guide')).toBeVisible();
    expect(decisions).toEqual([false]);
  } finally {
    release.resolve();
  }
  await (await response).finished();
  await page.evaluate(() => new Promise<void>(resolve =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(guide).toHaveCount(0);
  await page.locator('[data-intro=settings]').click({timeout:3000});
  await expect(page.locator('.intro-guide')).toHaveAttribute('data-step','language');
  expect(decisions).toEqual([false]);
});

for (const slow of ['retry', 'grant', 'denial', 'error'] as const) {
  test('desktop permission status ignores a late ' + slow, async ({page, baseURL}) => {
    await page.addInitScript(base => {
      window.momoDesktop = {getRuntime: async () => ({baseUrl:base,token:'isolated-check'})};
    }, baseURL!);
    const access = '**/api/computer/access';
    const system = access + '/system';
    await page.route('**/api/intro', r => r.fulfill({json:{phase:'setup',languageConfirmed:false}}));
    await page.route(access, r => r.fulfill({json:{available:true,granted:null}}));
    const decisions:boolean[] = [];
    await page.route(access + '/consent', r => {
      decisions.push(r.request().postDataJSON().granted);
      return r.fulfill({json:{granted:false}});
    });
    const release = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<void>();
    let reads = 0;
    const result = (granted:boolean) => ({json:{screenPermission:granted,inputPermission:granted}});
    const error = {status:503,json:{}};
    await page.route(system, async route => {
      reads++;
      if (slow === 'retry' && reads === 1) return route.fulfill(error);
      if (reads === (slow === 'retry' ? 2 : 1)) {
        pending.resolve();
        await release.promise;
        return route.fulfill(slow === 'error' ? error : result(slow !== 'denial'));
      }
      return route.fulfill(result(slow !== 'grant'));
    });
    const dialog = page.locator('.desktop-permission-modal');
    const later = dialog.getByRole('button',{name:'暂不开启',exact:true});
    const enable = dialog.getByRole('button',{name:'启用桌面访问',exact:true});
    try {
      await page.goto('/');
      await expect(dialog).toBeVisible({timeout:30000});
      if (slow === 'retry') await dialog.getByRole('button',{name:'重试',exact:true}).click();
      await pending.promise;
      if (slow === 'retry') {
        await expect(later).toBeEnabled();
        await later.click();
        await expect(dialog).toHaveCount(0);
      } else {
        const fresh = page.waitForResponse(system);
        await page.evaluate(() => window.dispatchEvent(new Event('focus')));
        await (await fresh).finished();
        await expect(dialog.getByRole('button',{name:/已授权$/})).toHaveCount(slow === 'grant' ? 0 : 2);
      }
      const stale = page.waitForResponse(system);
      release.resolve();
      const response = await stale;
      // apiFetch cancels unread error bodies. For a 503 the status is the
      // final input to the app, so waiting for the body can hang Chromium.
      expect(response.status()).toBe(slow === 'error' ? 503 : 200);
      if (response.ok()) await response.finished();
      await page.evaluate(() => new Promise<void>(ok => requestAnimationFrame(() => requestAnimationFrame(() => ok()))));
      if (slow === 'retry') {
        await expect(dialog).toHaveCount(0);
        expect(decisions).toEqual([false]);
      } else {
        await expect(enable).toBeEnabled({enabled:slow !== 'grant'});
        await expect(dialog.getByRole('alert')).toHaveCount(0);
        expect(decisions).toEqual([]);
      }
    } finally {
      release.resolve();
    }
  });
}

async function delayAccess(page: Page, baseUrl: string) {
  await page.addInitScript(baseUrl => {
    window.momoDesktop = {
      getRuntime: async () => ({baseUrl, token: 'isolated-startup'}),
      quit: async () => { document.documentElement.dataset.quit = 'requested'; },
    };
    const sequence: string[] = [];
    new MutationObserver(() => {
      const step = document.querySelector('.desktop-permission-modal') ? 'access'
        : document.querySelector('.intro-guide[data-ready=true]') ? 'intro' : '';
      if (step && sequence.at(-1) !== step) {
        sequence.push(step);
        document.documentElement.dataset.guides = sequence.join(',');
      }
    }).observe(document, {childList:true, attributes:true, attributeFilter:['data-ready'], subtree:true});
  }, baseUrl);
  const held = Promise.withResolvers<void>();
  const decisions: boolean[] = [];
  await page.route('**/api/intro', r => r.fulfill({json:{phase:'setup', languageConfirmed:false, configurationValid:false}}));
  await page.route('**/api/computer/access', async r => {
    await held.promise;
    await r.fulfill({json:{available:true, granted:decisions.at(-1) ?? null}});
  });
  await page.route('**/api/computer/access/system', r => r.fulfill({json:{screenPermission:true, inputPermission:true}}));
  await page.route('**/api/computer/access/consent', r => {
    decisions.push(r.request().postDataJSON().granted);
    return r.fulfill({json:{granted:false}});
  });
  const pending = page.waitForRequest('**/api/computer/access');
  await page.goto('/');
  await pending;
  return {release:held.resolve, decisions};
}

test('first launch resolves local consent before highlighting settings and never reopens a decline', async ({page, baseURL}) => {
  const {release, decisions} = await delayAccess(page, baseURL!);
  const guide = page.getByRole('dialog', {name:'桌面访问', exact:true});
  try {
    // Hold only the access read until history and onboarding have both arrived.
    await expect(page.locator('.title-screen')).toBeAttached();
    await page.evaluate(() => new Promise<void>(resolve =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(page.locator('.intro-guide')).toHaveCount(0);
    expect(decisions).toEqual([]);
  } finally {
    release();
  }
  await expect(guide).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('data-guides', 'access');
  await guide.getByRole('button', {name:'暂不开启', exact:true}).click();
  await expect(page.locator('html')).toHaveAttribute('data-guides', 'access,intro');
  await page.reload();
  await expect(page.locator('.intro-guide')).toHaveAttribute('data-ready', 'true');
  await expect(page.locator('html')).toHaveAttribute('data-guides', 'intro');
  expect(decisions).toEqual([false]);
});

for (const action of ['Quit', 'Settings']) {
  test('an unresponsive local access read leaves ' + action + ' usable without implicit consent', async ({page,baseURL}) => {
    const {release, decisions} = await delayAccess(page, baseURL!);
    try {
      await expect(page.locator('.intro-guide')).toHaveAttribute('data-ready','true', {timeout:8000});
      await expect(page.locator('.title-menu [data-intro=boot]')).toHaveAttribute('inert','');
      if (action === 'Quit') {
        const quit = page.getByRole('button', {name:'退出', exact:true});
        await expect(quit).toBeEnabled();
        await quit.press('Enter');
        await expect(page.locator('html')).toHaveAttribute('data-quit','requested');
      } else {
        release();
        await page.locator('.title-menu [data-intro=settings]').click();
        await expect(page.locator('.intro-guide')).toHaveAttribute('data-step','language');
      }
      await expect(page.locator('html')).toHaveAttribute('data-guides','intro');
      await expect(page.getByRole('dialog', {name:'桌面访问', exact:true})).toHaveCount(0);
      expect(decisions).toEqual([]);
    } finally {
      release();
    }
  });
}
