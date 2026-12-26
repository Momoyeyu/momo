import {test, expect} from './fixtures';
import {openCustomize, readState, writeState} from './helpers';

test('many MCP entries page, search, and remove the original indexed record', async ({page, request}) => {
  const original = await readState(request);
  const seeded = structuredClone(original);
  seeded.settings.extensions = Array.from({length:17}, (_, i) => ({
    name: `Pagination MCP ${String(i).padStart(2, '0')}`, transport: 'http', enabled: false,
    endpoint: 'http://127.0.0.1:1/mcp', command: '', args: [], env: {}, headers: {},
  }));
  await writeState(request, seeded);
  try {
    await openCustomize(page);
    const panel = page.locator('#config-customize .ext-panel');
    const rows = panel.locator('.ext-row');
    const firstPageNames = await rows.locator('.ext-name').allTextContents();
    expect(firstPageNames.length).toBeGreaterThan(0);
    expect(firstPageNames.length).toBeLessThan(17);
    await panel.locator('.pager-btn').last().click();
    await expect(rows.first()).not.toContainText(firstPageNames[0]!);
    await panel.locator('.list-search').fill('Pagination MCP 16');
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText('Pagination MCP 16');
    await rows.getByRole('button', {name:'删除', exact:true}).click();
    const confirm=page.getByRole('dialog',{name:'删除',exact:true});
    await expect(confirm).toHaveAccessibleDescription(/Pagination MCP 16/);
    await confirm.getByRole('button', {name:'删除', exact:true}).click();
    await expect(rows).toHaveCount(0);
    await expect.poll(async () => (await readState(request)).settings.extensions.length).toBe(16);
    const remaining = (await readState(request)).settings.extensions;
    expect(remaining[0].name).toBe('Pagination MCP 00');
    expect(remaining.some((entry: {name: string}) => entry.name === 'Pagination MCP 16')).toBe(false);
    await panel.locator('.list-search').clear();
    await expect(rows.first()).toContainText('Pagination MCP 00');
  } finally {
    await writeState(request, original);
  }
});

test('a connection file can populate an SSE draft and persists through reload', async ({page, request}) => {
  const original = await readState(request);
  try {
    await openCustomize(page);
    const panel = page.locator('#config-customize .ext-panel');
    await panel.getByRole('button',{name:'导入 JSON',exact:true}).click();
    const editor = page.getByRole('dialog');
    await editor.locator('input[type=file]').setInputFiles({
      name:'service.json', mimeType:'application/json',
      buffer:Buffer.from(JSON.stringify({mcpServers:{'SSE fixture':{
        type:'sse',url:'https://example.invalid/events',headers:{'X-Client':'fixture'},enabled:false
      }}}))
    });
    await expect(editor.locator('.sel-face')).toHaveText(/SSE/);
    await editor.getByRole('button',{name:'保存',exact:true}).click();
    await expect.poll(async () => (await readState(request)).settings.extensions.find(
      (record:{name:string}) => record.name === 'SSE fixture')).toMatchObject({
        transport:'sse', endpoint:'https://example.invalid/events', headers:{'X-Client':'fixture'}, enabled:false
      });
    await page.reload();
    await openCustomize(page);
    await expect(panel.getByRole('searchbox')).toHaveCount(0);
    await panel.locator('.ext-row').filter({hasText:'SSE fixture'}).getByRole('button',{name:'编辑',exact:true}).click();
    await expect(editor.locator('.sel-face')).toHaveText(/SSE/);
  } finally {
    await writeState(request, original);
  }
});

test('importing one stdio connection keeps each argument intact when saving the draft', async ({page, request}) => {
  const original = await readState(request);
  const cwd = "C:\\项目 测试\\Server";
  const command = ".\\My Tools\\node.exe";
  const args = ["--root", "/Users/Test User/Documents", "", `"quoted" and 'single'`, "a\nb"];
  try {
    await openCustomize(page);
    await page.locator('#config-customize .ext-panel').getByRole('button',{name:'导入 JSON',exact:true}).click();
    const editor = page.getByRole('dialog');
    await editor.locator('input[type=file]').setInputFiles({
      name:'stdio.json', mimeType:'application/json',
      buffer:Buffer.from(JSON.stringify({mcpServers:{'Args fixture':{command,cwd,args,enabled:false}}}))
    });
    await expect(editor.locator('.sel-face')).toHaveText(/stdio/);
    await expect(editor.getByLabel('工作目录',{exact:true})).toHaveValue(cwd);
    await expect(editor.getByLabel('命令',{exact:true})).toHaveValue(command);
    await editor.getByRole('button',{name:'保存',exact:true}).click();
    await expect.poll(async () => (await readState(request)).settings.extensions.find(
      (record:{name:string}) => record.name === 'Args fixture')).toMatchObject({command,cwd,args,enabled:false});
  } finally {
    await writeState(request, original);
  }
});
