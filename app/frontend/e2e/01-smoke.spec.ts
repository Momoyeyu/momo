// 冒烟：应用能起来、路由能走、控制台干净。
// 真实实例的界面语言可能是 ja，用 useStateRestore 先固定为 zh（跑完还原）。
import { expect, test } from "./fixtures";
import { collectErrors, gotoRoute, openApp, useStateRestore } from "./helpers";

const restore = useStateRestore();
test.afterEach(restore);

test("网页版首页保留启动与设置，隐藏桌面端退出操作", async ({ page }) => {
  const errors = collectErrors(page);
  await openApp(page, "title");

  await expect(page.locator(".title-logo")).toHaveAccessibleName("momo");
  await expect(page.locator(".title-tagline")).not.toBeEmpty();
  await expect(page.locator(".title-menu [data-intro=quit]")).toHaveCount(0);
  await expect(page.locator(".ecg-canvas")).toHaveCount(1);
  expect(await page.locator(".mi-label").allTextContents()).toEqual([
    "启动",
    "设置",
  ]);

  expect(errors, `控制台错误：${errors.join(" | ")}`).toHaveLength(0);
});

test("四条路由都能渲染出各自的页面骨架", async ({ page }) => {
  await openApp(page, "title");

  const routes: [string, string][] = [
    ["settings", ".settings-page"],
    ["chat", ".chat-page"],
    ["backlog", ".backlog-page"],
    ["title", ".title-screen"],
  ];
  for (const [route, sel] of routes) {
    await gotoRoute(page, route);
    await expect(page.locator(sel).first()).toBeVisible();
  }
});

test("标题页「设置」进设置页，「返回标题」回得去", async ({ page }) => {
  await openApp(page, "title");
  await page.locator(".menu-item", { hasText: "设置" }).click();
  await expect(page.locator(".settings-page")).toBeVisible();

  await page.getByRole("button",{name:"返回",exact:true}).click();
  await expect(page.locator(".title-screen")).toBeVisible();
});

test("进入聊天后，原生立绘画布已绘制首帧", async ({ page }) => {
  await openApp(page, "chat");
  const canvas = page.locator(".portrait-home canvas[data-renderer=portrait]");
  await expect(canvas).toHaveCSS("opacity", "1");
  await expect(canvas).toHaveAttribute("data-plate", /.+/);
  expect((await canvas.boundingBox())?.width ?? 0).toBeGreaterThan(100);
});
