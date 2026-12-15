import { expect, test, type Locator } from './fixtures';

async function insideStage(element: Locator) {
  const stage = await element.page().locator('.app-stage').boundingBox();
  const box = await element.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.x).toBeGreaterThanOrEqual(stage!.x - 1);
  expect(box!.y).toBeGreaterThanOrEqual(stage!.y - 1);
  expect(box!.x + box!.width).toBeLessThanOrEqual(stage!.x + stage!.width + 1);
  expect(box!.y + box!.height).toBeLessThanOrEqual(stage!.y + stage!.height + 1);
}

test.beforeEach(async ({ page, request }) => {
  const state = await (await request.get('/api/state')).json();
  state.settings.general = { ...state.settings.general, lang: 'zh', voiceInput: false };
  await page.route('**/api/state', route => route.fulfill({ json: state }));
  await page.route('**/api/memories', route => route.fulfill({ json: [{ id: 'audit', content: '布局检查 '.repeat(50), pinned: true, createdAt: '2026-10-21T00:00:00Z' }] }));
  await page.goto('/#/settings');
});

test('explanatory tooltips stay inside the stage and dismiss on scroll', async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 450 });
  await page.getByRole('button', { name: '模型', exact: true }).click();
  await page.getByRole('button', { name: '配置模型' }).click();
  const pane = page.locator('.config-modal');
  for (const hint of await pane.locator('.hint').all()) {
    await hint.scrollIntoViewIfNeeded();
    await hint.hover();
    const tooltip = page.getByRole('tooltip');
    await expect(tooltip).toBeVisible();
    await insideStage(tooltip);
    const tip = await tooltip.boundingBox(), trigger = await hint.boundingBox();
    expect(tip!.y + tip!.height <= trigger!.y || tip!.y >= trigger!.y + trigger!.height).toBeTruthy();
  }
  await pane.evaluate(el => el.dispatchEvent(new Event('scroll')));
  await expect(page.getByRole('tooltip')).toHaveCount(0);
});

test('settings overlays and resource controls remain reachable in a small window', async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 450 });
  await page.getByRole('button', {name:'数据',exact:true}).click();
  await page.getByRole('button', {name:'查看记忆'}).click();
  await page.locator('.mem-panel .list-item').first().click();
  await insideStage(page.getByRole('dialog').last());
  await page.keyboard.press('Escape');
  await page.locator('.mem-panel .list-toolbar .icon-btn').click();
  await insideStage(page.getByRole('dialog').last());
  await expect(page.getByRole('dialog').last().getByRole('button').last()).toBeInViewport();
  await page.keyboard.press('Escape');
  await page.locator('.mem-panel .list-item').first().getByRole('button', { name: '删除', exact: true }).click();
  await insideStage(page.getByRole('dialog').last());
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await page.getByRole('button', {name:'定制',exact:true}).click();
  const connections=page.locator('.ext-panel');
  await connections.getByRole('button',{name:'导入 JSON',exact:true}).click();
  await insideStage(page.getByRole('dialog').last());
  await expect(page.getByRole('dialog').last().getByRole('button',{name:'选择文件'})).toBeVisible();
  await page.keyboard.press('Escape');
  await connections.getByRole('button',{name:'添加 MCP server',exact:true}).click();
  await insideStage(page.getByRole('dialog').last());
  const mcp = page.getByRole('dialog').last();
  const mcpBounds = await mcp.boundingBox();
  await page.mouse.move(mcpBounds!.x + mcpBounds!.width / 2, mcpBounds!.y + 30);
  await page.mouse.wheel(0, 10000);
  await expect.poll(() => mcp.evaluate(el => Math.abs(el.scrollHeight - el.clientHeight - el.scrollTop))).toBeLessThan(2);
  const mcpLast = await mcp.getByRole('button').last().boundingBox();
  expect(mcpLast!.y + mcpLast!.height).toBeLessThanOrEqual(mcpBounds!.y + mcpBounds!.height + 1);
  await page.getByRole('dialog').last().locator('.sel-face').scrollIntoViewIfNeeded();
  await page.getByRole('dialog').last().locator('.sel-face').click();
  const modalBounds = await page.getByRole('dialog').last().boundingBox();
  const listBounds = await page.getByRole('listbox').boundingBox();
  expect(listBounds!.y + listBounds!.height).toBeLessThanOrEqual(modalBounds!.y + modalBounds!.height);
  await insideStage(page.getByRole('listbox'));
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog').last()).toBeVisible();
  await expect(page.getByRole('listbox')).toHaveCount(0);
  await page.keyboard.press('Escape');

  await page.getByRole('button', { name: '管理形象' }).click();
  const chooseAvatar=page.waitForEvent('filechooser');
  await page.getByRole('button',{name:'导入模型',exact:true}).click();
  await (await chooseAvatar).setFiles([]);
  await insideStage(page.getByRole('dialog').last());
  await expect(page.getByRole('dialog')).toHaveCount(1);
  await page.locator('[data-appearance="builtin"] .avatar-row').click();
  const dialog = page.getByRole('dialog', { name: /表情与动作/ });
  await insideStage(dialog);
  await expect(dialog.locator('.avatar-res-row .icon-btn').first()).not.toHaveAttribute('data-tip');
  await dialog.locator('.avatar-res-row .icon-btn').first().hover();
  await expect(page.getByRole('tooltip')).toHaveCount(0);
  await dialog.getByRole('button', { name: /动作\s*10/ }).click();
  const scroll=dialog.locator('.avatar-res-scroll');
  const scrollBounds=await scroll.boundingBox();
  await page.mouse.move(scrollBounds!.x+scrollBounds!.width/2,scrollBounds!.y+30);
  await page.mouse.wheel(0,10000);
  await expect.poll(()=>scroll.evaluate(el=>Math.abs(el.scrollHeight-el.clientHeight-el.scrollTop))).toBeLessThan(2);
  const last=await dialog.locator('.avatar-res-row').last().boundingBox();
  const clip=await scroll.boundingBox();
  expect(last!.y+last!.height).toBeLessThanOrEqual(clip!.y+clip!.height+1);
  await expect(dialog.getByRole('button', {name:'返回',exact:true})).toBeInViewport();
});
