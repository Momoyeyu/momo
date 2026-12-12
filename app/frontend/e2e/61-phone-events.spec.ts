import {expect, test} from './fixtures';
import {bootChat, readState, writeState, useStateRestore} from './helpers';

test.afterEach(useStateRestore());

test('idle phone and attention snapshots are event-driven while closed and open', async ({page, request}) => {
  const state = await readState(request);
  const settings = state.settings as {general: Record<string, unknown>};
  settings.general.phonePresentation = 'closed';
  await writeState(request, state);
  const activity = {phone: 0, meeting: 0, subscriptions: 0, heartbeats: 0};
  page.on('request', req => {
    const path = new URL(req.url()).pathname;
    if (path === '/api/phone') activity.phone++;
    if (path === '/api/meeting') activity.meeting++;
    if (path === '/api/phone/events') activity.subscriptions++;
    if (path === '/api/meeting/heartbeat') activity.heartbeats++;
  });
  await bootChat(page);
  await expect.poll(() => activity.phone).toBeGreaterThan(0);
  const start = {...activity};
  // Observe both former idle intervals and a real lease heartbeat.
  await page.waitForTimeout(3100);
  const closed = {...activity};
  await page.locator('.phone-toggle').click();
  await expect(page.locator('.phone-surface')).toHaveClass(/is-open/);
  await page.waitForTimeout(3100);
  console.log('Phone idle traffic', {start, closed, open: activity});
  expect(activity.phone).toBe(start.phone);
  expect(activity.meeting).toBe(start.meeting);
  expect(activity.subscriptions).toBe(1);
  expect(activity.heartbeats).toBeGreaterThan(0);

  // Simulate the model changing focus outside the settings UI. Only attention should refetch.
  const focus = page.locator('.tb-focus');
  const original = await focus.getAttribute('aria-pressed') === 'true';
  const owner = await page.evaluate(() => JSON.parse(sessionStorage.getItem('momo.meeting-owner.v1')!));
  async function setFocus(enabled: boolean) {
    const response = await request.post('/api/meeting/control', {
      data: {...owner, requestId: crypto.randomUUID(), action: enabled ? 'focus_on' : 'focus_off'},
    });
    expect(response.ok()).toBe(true);
    await expect(focus).toHaveAttribute('aria-pressed', String(enabled), {timeout: 2000});
  }
  try {
    await setFocus(!original);
    expect(activity.meeting).toBe(start.meeting + 1);
    expect(activity.phone).toBe(start.phone);
  } finally {
    await setFocus(original);
  }
});
