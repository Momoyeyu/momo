import { test, expect, type Page } from "./fixtures";
import { IsolatedMeeting } from "./helpers/meeting";
import { openIntroModel } from "./helpers/intro";
import { en } from "../src/i18n/en";
import { ja } from "../src/i18n/ja";
import { zh } from "../src/i18n/zh";
let meeting: IsolatedMeeting;
test.beforeEach(async ({ page }) => {
  meeting = new IsolatedMeeting();
  await meeting.attach(page, { configured: false, intro: true });
  await page.goto("/");
  await expect(page.locator("#startup")).toHaveCount(0, { timeout: 30000 });
  await page.locator("[data-intro=settings]").click();
});
test.afterEach(async ({ page }) => {
  await meeting.close(page);
});

async function failOnce(page: Page, step: string, commit = false, status = 503) {
  let calls = 0;
  const pathname = "/api/intro/" + step;
  await page.route("**" + pathname, async (route) => {
    if (++calls > 1) return route.fallback();
    if (commit)
      expect(
        (await meeting.call(pathname, "POST", route.request().postDataJSON()))
          .status,
      ).toBe(200);
    await route.fulfill({ status, json: { detail: "No reply" } });
  });
  return () => calls;
}
for (const lang of ["zh", "en", "ja"] as const) {
  const copy = { zh, en, ja }[lang];
  async function selectLanguage(page: Page) {
    await page.setViewportSize({ width: 640, height: 360 });
    const picker = page.locator("[data-intro=language] .sel-face");
    if (lang !== "zh") {
      await picker.click();
      await page
        .getByRole("option", { name: copy.settings.langs[lang], exact: true })
        .click();
    }
    return picker;
  }

  test(`service errors leave the model draft available in ${lang}`, async ({
    page,
  }, info) => {
    await selectLanguage(page);
    const guide = page.locator(".intro-guide");
    await guide.getByRole("button", { name: copy.intro.continue, exact: true }).click();
    const model = await openIntroModel(page);
    const url = model.locator("input").first();
    const name = model.locator("input").nth(2);
    await url.fill("https://api.deepseek.com");
    const thinking = model.getByRole("switch", {name: copy.settings.thinking});
    const explanation = model.locator(".opt-label .hint");
    await expect(thinking).toBeDisabled();
    await explanation.click();
    await expect(page.getByRole("tooltip")).toHaveText(copy.settings.thinkingHint);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("tooltip")).toHaveCount(0);
    await expect(thinking).toBeDisabled();
    await url.fill("https://preview.test");
    await name.fill("test");
    const probe = model.getByRole("button", { name: copy.settings.test, exact: true });
    const alert = guide.getByRole("alert");
    for (const [status, message] of [
      [504, copy.intro.modelTimeout],
      [429, copy.intro.modelBusy],
      [502, copy.config.unreachable],
      [409, copy.intro.modelError],
    ] as const) {
      const requests = await failOnce(page, "verify", false, status);
      const help = guide.getByRole("button", { name: copy.meeting.helpLabel });
      await help.click();
      await expect(help).toHaveAttribute("aria-expanded", "true");
      await probe.click();
      await expect(alert).toHaveText(message);
      await expect(alert).toBeInViewport({ ratio: 1 });
      await expect(model.locator(".opt-group .hint")).toHaveCount(0);
      await help.click();
      await expect(guide).toContainText(copy.meeting.connectBody);
      await expect(alert).toHaveText(message);
      await expect(alert).toBeInViewport({ ratio: 1 });
      const provider = guide.getByRole("link", {name: copy.meeting.providerLink});
      await expect(provider).toBeInViewport({ratio: 1});
      await provider.press("Escape");
      await expect(help).toBeFocused();
      await expect(help).toHaveAttribute("aria-expanded", "false");
      await expect(alert).toHaveText(message);
      await expect(url).toHaveValue("https://preview.test");
      await expect(name).toHaveValue("test");
      await expect(probe).toBeEnabled();
      await probe.click({ trial: true });
      expect(requests()).toBe(1);
      await page.unroute("**/api/intro/verify");
      if (status === 504) await page.screenshot({ path: info.outputPath("timeout-" + lang + ".png") });
    }
    await probe.click();
    await expect(guide).toHaveAttribute("data-step", "tts");
    await expect(alert).toHaveCount(0);
  });

  test(`saving language in ${lang} can recover without a tool error`, async ({
    page,
  }, info) => {
    const picker = await selectLanguage(page);
    const guide = page.locator(".intro-guide");
    const calls = await failOnce(page, "language");
    const confirm = guide.getByRole("button", {
      name: copy.intro.continue,
      exact: true,
    });
    await confirm.click();
    await expect(guide.getByRole("alert")).toHaveText(copy.intro.saveError);
    await expect(guide.getByRole("button")).toHaveCount(1);
    await expect(guide).toBeInViewport({ ratio: 1 });
    await expect(confirm).toBeInViewport({ ratio: 1 });
    await picker.click();
    // An in-bounds guide can still cover the menu. Exercise the mouse target,
    // including the first option where the previous overlay intercepted clicks.
    const choices = page.locator("[data-intro=language]").getByRole("option");
    await expect(choices).toHaveCount(3);
    for (const choice of await choices.all()) {
      await expect(choice).toBeInViewport({ ratio: 1 });
      await choice.click({ trial: true });
    }
    await page.screenshot({
      path: info.outputPath("language-error-" + lang + ".png"),
    });
    await choices.filter({ hasText: copy.settings.langs[lang] }).click();
    await confirm.click();
    await expect(guide).toHaveAttribute("data-step", "tab-models");
    expect(calls()).toBe(2);
    await expect(guide.getByRole("alert")).toHaveCount(0);
  });
}
test("a missing language receipt advances once", async ({ page }, info) => {
  const calls = await failOnce(page, "language", true);
  const guide = page.locator(".intro-guide");
  await guide.getByRole("button", { name: "继续", exact: true }).click();
  await expect(guide).toHaveAttribute("data-step", "tab-models");
  await page.screenshot({ path: info.outputPath("late-receipt.png") });
  await expect(guide.getByRole("alert")).toHaveCount(0);
  expect(calls()).toBe(1);
});

async function configure(page: Page) {
  const guide = page.locator(".intro-guide");
  await guide.getByRole("button", { name: "继续", exact: true }).click();
  const model = await openIntroModel(page);
  const url = model.getByRole("textbox", { name: zh.settings.apiUrl, exact: true });
  const name = model.getByRole("textbox", { name: zh.settings.model, exact: true });
  await url.fill("https://preview.test");
  await name.fill("test");
  await expect(url).toHaveValue("https://preview.test");
  await expect(name).toHaveValue("test");
  const probe = model.getByRole("button", { name: zh.settings.test, exact: true });
  await expect(probe).toBeEnabled();
  await probe.click();
  await expect(guide).toHaveAttribute("data-step", "tts");
}
test("a lost model receipt must not make the next Boot recheck an empty address", async ({
  page,
}) => {
  const checks = await failOnce(page, "verify", true);
  await configure(page);
  await page
    .locator(".intro-guide")
    .getByRole("button", { name: "暂时跳过" })
    .click();
  await page.locator("[data-intro=settings-back]").click();
  await page.locator("[data-intro=boot]").click();
  await expect(page.locator(".subtitle")).toHaveText("我该怎么称呼你呀？");
  expect(checks()).toBe(2);
});
test("a disconnected first Boot reports the connection problem once", async ({
  page,
}) => {
  await configure(page);
  const guide = page.locator(".intro-guide");
  await guide.getByRole("button", { name: zh.intro.skip }).click();
  await page.locator("[data-intro=settings-back]").click();
  const calls = await failOnce(page, "verify", false, 502);
  const boot = page.locator("[data-intro=boot]");
  await boot.click();
  await expect(guide.getByRole("alert")).toHaveText(zh.config.unreachable);
  await expect(page.locator(".title-boot-error")).toHaveCount(0);
  await expect(boot).toBeEnabled();
  await boot.click();
  await expect(page.locator(".subtitle")).toHaveText("我该怎么称呼你呀？");
  expect(calls()).toBe(2);
});
test("voice probes, progress writes and reads recover with one action each", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 640, height: 360 });
  await configure(page);
  const guide = page.locator(".intro-guide");
  const skip = guide.getByRole("button", { name: "暂时跳过", exact: true });
  const calls = await failOnce(page, "tts");
  await guide.getByRole("button", { name: "继续", exact: true }).click();
  await expect(guide.getByRole("alert")).toContainText("语音");
  const card = page.locator("[data-intro=tts]");
  await card.getByRole("button", {name: /合成引擎/}).click({trial:true});
  const picker = card.locator(".voice-picker .sel-face");
  if (await picker.count()) {
    await picker.click();
    await page.getByRole("option",{name:"自定义参考音频",exact:true}).click();
  }
  const transcript = card.getByRole("textbox", {name: "参考文本", exact: true});
  await skip.focus();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Shift+Tab");
  await expect(transcript).toBeFocused();
  await expect(transcript).toBeInViewport({ ratio: 1 });
  await skip.click();
  await expect(guide.getByRole("alert")).toHaveCount(1);
  await expect(guide.getByRole("alert")).toContainText("进度");
  await page.screenshot({ path: info.outputPath("tts-error.png") });
  await skip.click();
  await expect(guide).toHaveAttribute("data-step", "settings-back");
  expect(calls()).toBe(2);
  let reads = 0;
  await page.route("**/api/intro", (route) => {
    reads++;
    return route.fulfill({ status: 503 });
  });
  await expect(guide.getByRole("alert")).toContainText("读不到");
  await expect(guide.getByRole("button")).toHaveCount(1);
  const retry = guide.getByRole("button", { name: zh.meeting.retry });
  const before = reads;
  await retry.click();
  await expect.poll(() => reads).toBeGreaterThan(before);
  await page.unroute("**/api/intro");
  await expect(guide.getByRole("alert")).toHaveCount(0);
  await expect(guide).toContainText("返回标题");
  expect(calls()).toBe(2);
});
test("a pin, nickname receipt and closing handshake can fail independently", async ({
  page,
}, info) => {
  test.setTimeout(130_000);
  await configure(page);
  const guide = page.locator(".intro-guide");
  await guide.getByRole("button", { name: "暂时跳过" }).click();
  await page.locator("[data-intro=settings-back]").click();
  await page.locator("[data-intro=boot]").click();
  await expect(page.locator(".subtitle")).toHaveText("我该怎么称呼你呀？");
  const field = page.locator(".input-row input");
  await field.fill("叫我小星");
  await field.press("Enter");
  await expect(guide).toHaveAttribute("data-step", "chat-settings");
  await page.locator("[data-intro=chat-settings]").click();
  await page.locator("[data-intro=tab-data]").click();
  await expect(page.locator(".intro-guide[data-step=name-pin]")).toHaveAttribute(
    "data-ready",
    "true",
  );
  const pin = page.locator("[data-intro=name-pin]");
  const next = guide.getByRole("button", { name: "继续", exact: true });
  const receipt = await failOnce(page, "memory");
  await page.route(
    "**/api/memories/*",
    (route) => route.fulfill({ status: 503 }),
    { times: 1 },
  );
  await pin.click();
  await expect(pin).toBeEnabled();
  // A scroll while the failed write settles must not send the guide back
  // to the chapter picker or hide the only available recovery action.
  await page.locator(".config-scroll").evaluate((pane) => {pane.scrollTop = 0;});
  await expect(pin).toBeInViewport({ ratio: 1 });
  await expect(guide).toHaveAttribute("data-step", "name-pin");
  await expect(guide.getByRole("alert")).toContainText("图钉");
  await page.screenshot({ path: info.outputPath("pin-error.png") });
  await expect(next).toBeDisabled();
  let offline = false;
  let writes = 0;
  await page.route("**/api/memories", (route) =>
    offline ? route.fulfill({ status: 503 }) : route.fallback(),
  );
  await page.route("**/api/memories/*", async (route) => {
    ++writes;
    const request = route.request();
    const saved = await meeting.call(
      new URL(request.url()).pathname,
      "PATCH",
      request.postDataJSON(),
    );
    expect(saved.status).toBe(200);
    offline = true;
    await route.fulfill({ status: 503 });
  });
  await pin.click();
  const reload = page.locator("[data-intro=name-reload]");
  await expect(guide).toHaveAttribute("data-step", "name-reload");
  await expect(guide).toHaveAttribute("data-ready", "true");
  await expect(pin).toHaveCount(0);
  await expect(guide).not.toContainText("图钉");
  const recovery = page.waitForRequest(
    (r) => new URL(r.url()).pathname === "/api/memories",
  );
  await reload.click();
  await recovery;
  offline = false;
  await expect(guide).toHaveAttribute("data-step", "name-pin");
  await expect(pin).toHaveAttribute("aria-pressed", "true");
  await expect(guide.getByRole("alert")).toHaveCount(0);
  expect(writes).toBe(1);
  await next.click();
  await expect(guide.getByRole("alert")).toContainText("进度");
  await expect(pin).toHaveAttribute("aria-pressed", "true");
  await next.click();
  await expect(guide).toHaveAttribute("data-step", "settings-back");
  expect(receipt()).toBe(2);
  const finish = await failOnce(page, "finish");
  await page.locator("[data-intro=settings-back]").click();
  await expect(guide.getByRole("alert")).toContainText("初次见面");
  await page.waitForResponse((r) => new URL(r.url()).pathname === "/api/intro");
  expect(finish()).toBe(1);
  await page.screenshot({ path: info.outputPath("finish-error.png") });
  await guide.getByRole("button", { name: "重试" }).click();
  await expect(guide).toHaveAttribute("data-step", "celebration");
  expect(finish()).toBe(2);
  const confirm = await failOnce(page, "acknowledge");
  await guide.getByRole("button", { name: "好的" }).click();
  await expect(guide.getByRole("alert")).toContainText("进度");
  await expect(guide.getByRole("button")).toHaveCount(1);
  await guide.getByRole("button", { name: "好的" }).click();
  await expect(guide).toHaveCount(0);
  expect(confirm()).toBe(2);
  expect(JSON.parse((await meeting.call("/api/memories")).body)).toMatchObject([
    { content: expect.stringContaining("小星"), pinned: true },
  ]);
});
