// 设置页：七章、i18n 即时生效、控件写盘、端点探测、拓展登记、内置立绘。
//
// 打的是真实实例，故：配置改动由 useStateRestore 整体快照还原；
// 拓展记录只做「建 → 断言 → 删」。
import { expect, test } from "./fixtures";
import {
  fieldRow,
  openApp,
  openTab,
  openCustomize,
  pickSelect,
  readState,
  useStateRestore,
  waitSaved,
  writeState,
} from "./helpers";

const restore = useStateRestore();
test.afterEach(restore);

test("目录章节与正文顺序一致，最后一章可以定位到阅读线", async ({ page }) => {
  await openApp(page, "settings");
  const index = page.locator(".config-index button");
  expect(await index.allTextContents()).toEqual(await page.locator(".config-scroll h2").allTextContents());
  await expect(index).toHaveCount(7);
  for (const link of await index.all()) {
    await link.click();
    await expect(link).toHaveAttribute("aria-current", "location");
  }
  await expect.poll(() => page.locator('#config-customize').evaluate(el =>
    Math.abs(el.getBoundingClientRect().top - el.parentElement!.getBoundingClientRect().top - 24))).toBeLessThan(2);
});

test("界面语言即时生效，且写回后端", async ({ page, request }) => {
  await openTab(page, "语言");
  await pickSelect(page, "界面语言", "日本語");
  await waitSaved(page);

  await expect(page.locator(".config-index button").first()).toHaveText("言語");
  const state = await readState(request);
  expect((state.settings as { general: { lang: string } }).general.lang).toBe("ja");
});

test("滑块拖动即时反映数值并写盘", async ({ page, request }) => {
  await openTab(page, "声音");
  const field = fieldRow(page, "语音");
  await field.locator("input.ux-range").fill("42");
  await expect(field.locator(".slider-val")).toHaveText("42%");
  await waitSaved(page);

  const state = await readState(request);
  expect(
    (state.settings as { general: { voiceVolume: number } }).general.voiceVolume,
  ).toBe(42);
});

test("开关点击切换并写盘", async ({ page, request }) => {
  await openTab(page, "语言");
  await openTab(page, "对话");
  const read = async () =>
    (await readState(request)).settings as { general: { showStatus: boolean } };
  const sw = fieldRow(page, "显示对话状态").locator(".switch");
  // 起点取界面实际状态：本开关另有用例也在动它，硬编码 true/false 会跨次跑互相污染
  await expect(sw).toHaveAttribute("aria-checked", /true|false/);
  const before = (await sw.getAttribute("aria-checked")) === "true";

  await sw.click();
  await waitSaved(page);
  expect((await read()).general.showStatus).toBe(!before);
});

test("端点探测在原位显示等待、失败和成功，修改地址清除结果", async ({page}) => {
  const reply = Promise.withResolvers<void>();
  let calls = 0;
  await page.route('**/api/probe/llm', async route => {
    if (++calls === 1) {
      await reply.promise;
      await route.fulfill({json: {ok:false, detail:'HTTP 503'}});
    } else {
      await route.fulfill({json: {ok:true, detail:'1234ms'}});
    }
  });
  await openTab(page, "模型");
  await page.getByRole("button", {name:"配置模型"}).click();
  const dialog = page.getByRole("dialog");
  const testButton = dialog.getByRole('button', {name:'测试', exact:true});
  const eye = dialog.getByRole('button', {name:'显示密钥', exact:true});
  const geometry = async () => {
    const button = await testButton.boundingBox();
    const row = await testButton.locator('xpath=ancestor::*[contains(@class,"opt-row")]').boundingBox();
    return {button,row};
  };
  await expect(testButton).toHaveAttribute('data-probe-state','idle');
  await expect(testButton).toHaveText('');
  const before = await geometry();
  expect(before.button).toMatchObject({width:34,height:34});
  expect((await eye.boundingBox())?.x).toBe(before.button?.x);
  await testButton.press('Enter');
  await expect(testButton).toHaveAttribute('data-probe-state','running');
  await expect(testButton).toBeFocused();
  expect(await geometry()).toEqual(before);
  await testButton.hover();
  await expect(page.getByRole('tooltip')).toHaveText('测试中');
  reply.resolve();
  await expect(testButton).toHaveAttribute('data-probe-state','failed');
  await expect(testButton).toHaveAttribute('data-tip', /HTTP 503/);
  await expect(page.getByRole('tooltip')).toContainText('HTTP 503');
  expect(await geometry()).toEqual(before);
  await testButton.click();
  await expect(testButton).toHaveAttribute('data-probe-state','passed');
  await expect(testButton).toHaveText('');
  await expect(testButton).toHaveAttribute('data-tip', /1234 ms/);
  expect(await geometry()).toEqual(before);
  await dialog.locator('[data-intro=llm] input').nth(2).fill('different-model');
  await expect(testButton).toHaveAttribute('data-probe-state','idle');
});

test("工具章节：登记、停用并删除一条 MCP 连接", async ({ page }) => {
  await openCustomize(page);
  // 「说明书」性质的说明收进了问号浮窗：正文里不该再有那段长句，
  // 但说明本身要能在浮窗里拿到（鼠标走 data-tip，读屏走 aria-description）。
  // 直接查内容而不是类名：以后就算换了类名，只要长句又排回版面上就会红
  await expect(page.locator(".ext-panel")).not.toContainText("下一轮对话起");
  const hint = page.locator(".ext-panel .hint").first();
  await expect(hint).toHaveAttribute("data-tip", /MCP/);
  await expect(hint).toHaveAccessibleDescription(/MCP/);
  await expect(page.locator(".ext-panel .mcp-items")).toBeVisible();

  await page.locator(".ext-panel").getByRole("button",{name:"添加 MCP server",exact:true}).click();
  await expect(page.getByRole("dialog")).toHaveCount(1);

  await fieldRow(page, "名称", ".ext-modal").locator("input").fill("e2e-echo");
  await pickSelect(page, "连接方式", "stdio", ".ext-modal");
  await fieldRow(page, "命令", ".ext-modal").locator("input").fill("echo");
  await page.locator(".ext-actions").getByText("保存").click();

  await expect(page.getByRole("dialog")).toHaveCount(0);
  const created = page.locator(".ext-row").filter({ hasText: "e2e-echo" });
  await expect(created).toBeVisible();
  const enabled = created.getByRole("switch", {name: "e2e-echo"});
  await expect(enabled).toHaveAttribute("aria-checked", "true");
  await enabled.click();
  await expect(enabled).toHaveAttribute("aria-checked", "false");

  // 用完即删（配置随后还会被 afterEach 整体还原）
  await created.getByRole("button", { name: "删除", exact:true }).click();
  await page.getByRole("dialog",{name:"删除",exact:true}).getByRole("button", { name: "删除", exact:true }).click();
  await expect(page.locator(".ext-row").filter({ hasText: "e2e-echo" })).toHaveCount(0);
});

test('adapter permission policy survives JSON import, metadata edit and document reload',async({page,request})=>{
  await openCustomize(page);
  await page.locator('.ext-panel').getByRole('button',{name:'导入 JSON',exact:true}).click();
  const policy={declaredPermissions:['mcp.tools','activities.game'],grantedPermissions:['mcp.tools','activities.game']};
  await page.locator('.ext-json textarea').fill(JSON.stringify({name:'e2e-scoped-game',command:'echo',enabled:false,...policy}));
  await page.locator('.ext-json-ops').getByRole('button',{name:'填入表单',exact:true}).click();
  await page.locator('.ext-actions').getByText('保存',{exact:true}).click();
  const row=page.locator('.ext-row').filter({hasText:'e2e-scoped-game'});
  await row.getByRole('button',{name:'编辑',exact:true}).click();
  const editor=page.getByRole('dialog');
  await expect(editor.getByRole('switch')).toHaveCount(0);
  await editor.getByRole('button',{name:'导入 JSON',exact:true}).click();
  await page.locator('.ext-json textarea').fill(JSON.stringify({command:'echo',enabled:true}));
  await page.locator('.ext-json-ops').getByRole('button',{name:'填入表单',exact:true}).click();
  await fieldRow(page,'名称','.ext-modal').locator('input').fill('e2e-scoped-renamed');
  await page.locator('.ext-actions').getByText('保存',{exact:true}).click();
  const persisted=async()=>((await readState(request)).settings as {extensions:{name:string}[]}).extensions.find(ext=>ext.name==='e2e-scoped-renamed');
  await expect.poll(persisted).toMatchObject({...policy,enabled:false});
  await page.reload();
  await openTab(page,'对话'); // A general edit must leave the MCP policy untouched.
  const saved=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/state'&&response.request().method()==='PATCH'&&response.status()===204);
  await fieldRow(page,'显示对话状态').locator('.switch').click();
  expect(Object.keys((await saved).request().postDataJSON())).toEqual(['general']);
  await expect.poll(persisted).toMatchObject({...policy,enabled:false});
});

test("对话设置：预览默认可见并跟随对话状态开关", async ({
  page,
}) => {
  await openTab(page, "对话");
  await expect(page.getByRole("region", {name: "对话框预览"}).locator(".dialog-box")).toBeVisible();
  const dialogPanel = page.locator("#config-dialogue");
  await expect(page.getByText("语义检索", {exact:true})).toHaveCount(0);
  const preview = page.locator(".dialog-preview .chat-status");
  const sw = dialogPanel.locator(".opt-row", { hasText: "显示对话状态" }).locator(".switch");
  // 本开关的起点由前序用例决定，先归位到「开」再断言关掉后的效果
  if ((await sw.getAttribute("aria-checked")) !== "true") {
    await sw.click();
    await waitSaved(page);
  }
  await expect(preview).toHaveCount(1);
  await expect(preview).toContainText("空闲");
  await sw.click();
  await waitSaved(page);
  await expect(page.locator(".dialog-preview .chat-status")).toHaveCount(0);
});

test("模型配置图标对齐，键盘关闭后焦点回到入口", async ({page}) => {
  await openTab(page, "模型");
  const section = page.locator("#config-models");
  const entry = section.getByRole("button", {name:"配置模型",exact:true});
  const speech = section.getByRole("button", {name:"配置语音",exact:true});
  const modelBox = await entry.boundingBox();
  const speechBox = await speech.boundingBox();
  expect(modelBox!.height).toBeGreaterThanOrEqual(44);
  expect(speechBox).toMatchObject({x:modelBox!.x,width:modelBox!.width,height:modelBox!.height});
  for (const button of [entry, speech]) {
    await expect(button).toHaveAttribute("aria-haspopup","dialog");
    await expect(button.locator("svg")).toBeVisible();
    await button.click({position:{x:10,y:22}});
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(button).toBeFocused();
  }
  await entry.focus(); await entry.press("Enter");
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape"); await expect(entry).toBeFocused();
});

test("定制页只提供两张立绘，键盘可直接切换，持久化只传形象 ID", async ({page,request})=>{
  await writeState(request,{...await readState(request), avatarId:"momo-k1"});
  await openCustomize(page);
  const gallery=page.locator(".portrait-picker");
  await expect(gallery.getByRole("button")).toHaveCount(2);
  await expect(gallery.locator("input,canvas,.list-pager")).toHaveCount(0);
  await expect(page.locator("#config-customize input[type=file]")).toHaveCount(0);
  const changes: unknown[] = [];
  page.on("request", r=>{
    if(r.method()==="PATCH"&&new URL(r.url()).pathname==="/api/state")changes.push(r.postDataJSON());
  });
  for(const [id,key] of [["momo-k2","Space"],["momo-k1","Enter"]]) {
    const button=gallery.locator('[data-appearance="'+id+'"]');
    await button.focus();
    await button.press(key);
    await expect(button).toBeFocused();
    await expect(button).toHaveAttribute("aria-pressed","true");
    await expect(gallery.locator('[aria-pressed=true]')).toHaveCount(1);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect.poll(async()=>(await readState(request)).avatarId).toBe(id);
  }
  expect(changes).toEqual([{avatarId:"momo-k2"}, {avatarId:"momo-k1"}]);
});

test("语言设置：下拉选项可见且可点", async ({ page }) => {
  await openTab(page, "语言");

  await fieldRow(page, "对话语言").locator(".sel-face").click();
  const list = page.locator(".sel-list");
  await expect(list).toBeVisible();

  // 层叠问题的可靠判据是命中测试：选项列底部那个点，谁在最上层。
  // 若被面板盖住，elementFromPoint 返回的是面板而不是选项列。
  const hit = await list.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const top = document.elementFromPoint(r.left + r.width / 2, r.bottom - 6);
    return {
      inside: !!top && el.contains(top),
      who: top ? `${top.tagName}.${String(top.className)}`.slice(0, 60) : "(null)",
    };
  });
  expect(hit.inside, `命中到 ${hit.who} —— 选项列被别的面板盖住了`).toBe(true);

  // 选项可点（能选到非首项，说明整列都在最上层）
  await page.locator(".sel-opt").filter({ hasText: "日本語" }).click();
  await expect(page.locator(".config-index button").first()).toHaveText("语言"); // 界面语言未变
});

test("所有章节都不产生横向溢出", async ({ page }) => {
  await openApp(page, "settings");
  for (const tab of await page.locator(".config-index button").allTextContents()) {
    await page.locator(".config-index").getByRole("button", {name:tab, exact:true}).click();
    const { scroll, client } = await page.evaluate(() => ({
      scroll: document.documentElement.scrollWidth,
      client: document.documentElement.clientWidth,
    }));
    // 「禁止溢出」是硬约束：任何 tab 出现横向滚动都算回归
    expect(scroll, `${tab} tab 出现横向溢出`).toBeLessThanOrEqual(client + 1);
  }
});

test('RoPE uses actual scroll distance and stays fixed under reduced motion', async ({page}) => {
  await page.addInitScript(() => {
    const original = CanvasRenderingContext2D.prototype.rotate;
    CanvasRenderingContext2D.prototype.rotate = function(angle) {
      if (this.canvas.matches('.config-document .grid-backdrop')) {
        this.canvas.dataset.drawnDegrees = String(angle * 180 / Math.PI);
      }
      original.call(this, angle);
    };
  });
  await openApp(page, 'settings');
  const angle = () => page.locator('.config-document canvas').evaluate(el => Number((el as HTMLElement).dataset.drawnDegrees));
  const scroll = page.locator('.config-scroll');
  for (const y of [500, 1000, 250, 0]) {
    await scroll.evaluate((el, target) => el.scrollTop = target, y);
    await expect.poll(angle).toBeCloseTo(25 + y * 0.02);
  }
  await page.emulateMedia({reducedMotion:'reduce'});
  await scroll.evaluate(el => el.scrollTop = 500);
  await expect.poll(angle).toBeCloseTo(25);
  await page.locator('[data-intro=tab-customize]').click();
  await expect(page.locator('[data-intro=tab-customize]')).toHaveAttribute('aria-current','location');
  expect(await angle()).toBeCloseTo(25);
});
