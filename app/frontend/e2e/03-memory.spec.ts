// 记忆面板：添加 / PIN / 检索 / 详情弹窗 / 编辑 / 删除 / 分页。
//
// 记忆存在 momo.db（真实实例），所以用例只做「建 → 断言 → 删」，
// 并在 afterEach 用 API 兜底清掉本轮造的数据。
import { expect, test, type APIRequestContext } from "./fixtures";
import { openTab } from "./helpers";

const PREFIX = "e2e-";

/** 兜底清理：删掉所有 e2e- 前缀的记忆（幂等）。 */
async function purgeMemories(request: APIRequestContext): Promise<void> {
  const list = (await (await request.get("/api/memories")).json()) as {
    id: string;
    content: string;
  }[];
  for (const m of list) {
    if (m.content.startsWith(PREFIX)) await request.delete(`/api/memories/${m.id}`);
  }
}

/** 造一条记忆（走 UI，顺便验证添加弹窗）。 */
async function addViaUi(page: import("@playwright/test").Page, text: string): Promise<void> {
  await page.getByRole("button", {name: "添加记忆", exact: true}).click();
  await expect(page.locator(".modal-box:not(.config-modal)")).toBeVisible();
  await page.locator(".add-field").fill(text);
  await page.locator(".modal-foot").getByText("保存").click();
  await expect(page.locator(".modal-box:not(.config-modal)")).toBeHidden();
}

const card = (page: import("@playwright/test").Page, text: string) =>
  page.locator(".mem-panel .list-item").filter({ hasText: text });

test.beforeEach(async ({ request }) => {
  await purgeMemories(request); // 清掉上次跑剩的
});
test.afterEach(async ({ request }) => {
  await purgeMemories(request);
});

test("空态 → 添加 → 出现在列表 → 删除", async ({ page }) => {
  await openTab(page, "数据");
  await expect(page.locator("#config-data").getByRole("button", {name:"查看记忆",exact:true})).toHaveCount(1);
  await page.getByRole("button", {name:"查看记忆"}).click();
  await expect(page.locator(".mem-panel")).toBeVisible();

  await addViaUi(page, `${PREFIX}喜欢吃草莓蛋糕`);
  await expect(card(page, `${PREFIX}喜欢吃草莓蛋糕`)).toBeVisible();

  await card(page, `${PREFIX}喜欢吃草莓蛋糕`).getByLabel("删除").click();
  await page.locator(".confirm-box").getByRole("button", {name: "删除", exact: true}).click();
  await expect(card(page, `${PREFIX}喜欢吃草莓蛋糕`)).toHaveCount(0);
});

test("PIN 图钉：切换后后端 pinned 变化", async ({ page, request }) => {
  await openTab(page, "数据");
  await page.getByRole("button", {name:"查看记忆"}).click();
  await addViaUi(page, `${PREFIX}用户的名称是夜羽`);

  const item = card(page, `${PREFIX}用户的名称是夜羽`);
  const pin = item.locator(".mem-pinicon");
  await expect(pin).not.toHaveClass(/\bon\b/);
  await pin.click();

  await expect(pin).toHaveClass(/\bon\b/);
  await expect
    .poll(async () => {
      const list = (await (await request.get("/api/memories")).json()) as {
        content: string;
        pinned: boolean;
      }[];
      return list.find((m) => m.content.startsWith(PREFIX))?.pinned;
    })
    .toBe(true);
});

test("检索过滤命中集，空结果显示空态", async ({ page }) => {
  await openTab(page, "数据");
  await page.getByRole("button", {name:"查看记忆"}).click();
  // 用唯一 token 做内容与检索词：真实库里已有「夜羽喜欢吃拉面」这类数据，
  // 拿普通词做子串过滤会撞上（strict mode violation）。
  const alpha = `${PREFIX}ALPHA-检索目标`;
  const beta = `${PREFIX}BETA-另一个目标`;
  await addViaUi(page, alpha);
  await addViaUi(page, beta);

  await page.locator(".mem-panel .list-search").fill("ALPHA");
  await expect(card(page, alpha)).toBeVisible();
  await expect(card(page, beta)).toHaveCount(0);

  await page.locator(".mem-panel .list-search").fill("不存在的关键词xyz");
  await expect(page.locator(".mem-panel .muted", { hasText: "没有匹配的记忆" })).toBeVisible();
});

test("点卡片开详情弹窗（只读全文），用返回图标回到列表", async ({ page }) => {
  await openTab(page, "数据");
  await page.getByRole("button", {name:"查看记忆"}).click();
  const text = `${PREFIX}上周末她提到想去河边散步，傍晚的风很舒服`;
  await addViaUi(page, text);

  await card(page, text).click();
  await expect(page.locator(".modal-box:not(.config-modal)")).toBeVisible();
  await expect(page.locator(".modal-body")).toHaveText(text);
  const back = page.getByRole("dialog").getByRole("banner").getByRole("button", {name:"返回",exact:true});
  await expect(back.locator("svg")).toBeVisible();
  await back.click();
  await expect(page.locator(".modal-box:not(.config-modal)")).toBeHidden();
  await expect(card(page, text)).toBeVisible();
});

test("卡片内联编辑：改内容后列表与后端都更新", async ({ page, request }) => {
  await openTab(page, "数据");
  await page.getByRole("button", {name:"查看记忆"}).click();
  await addViaUi(page, `${PREFIX}旧事实`);

  await card(page, `${PREFIX}旧事实`).getByLabel("编辑").click();

  // 进入编辑态后内容在 <textarea> 里，不再是文本内容，
  // 按 hasText 定位的卡片会失效——改用「含有 .list-edit 的那张卡」定位。
  const editing = page
    .locator(".mem-panel .list-item")
    .filter({ has: page.locator(".list-edit") });
  await editing.locator("textarea").fill(`${PREFIX}新事实`);
  await editing.getByText("保存").click();

  await expect(card(page, `${PREFIX}新事实`)).toBeVisible();
  const list = (await (await request.get("/api/memories")).json()) as { content: string }[];
  expect(list.some((m) => m.content === `${PREFIX}新事实`)).toBe(true);
});

test("记忆单页不显示翻页器，多页可以翻阅、检索、用键盘读全文", async ({page}) => {
  const items = Array.from({length:7}, (_,i)=>({
    id:String(i),content:"我的故事 " + i,createdAt:new Date(2026, 11, 1+i).toISOString(),pinned:false,
  }));
  await page.route('**/api/memories',r=>r.fulfill({json:items}));
  await openTab(page, "数据");
  await page.getByRole("button", {name:"查看记忆"}).click();
  const panel = page.locator('.mem-panel');
  await expect(panel.locator('.pager-text')).toHaveText("1 / 2");
  await panel.getByRole("button",{name:"下一页"}).click();
  await expect(panel.locator(".list-item")).toHaveCount(2);
  await panel.getByRole("button",{name:"上一页"}).click();
  await panel.getByRole("searchbox").fill("故事 3");
  await expect(panel.locator(".list-pager")).toHaveCount(0);
  await expect(panel.locator(".list-item")).toHaveCount(1);
  const line = panel.getByRole('button',{name:/我的故事 3/});
  await line.focus();
  await line.press('Enter');
  await expect(page.locator('.modal-body')).toContainText('我的故事 3');
  await page.keyboard.press("Escape");
  await expect(line).toBeFocused();
});
