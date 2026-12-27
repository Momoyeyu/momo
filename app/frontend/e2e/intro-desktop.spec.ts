import { test, expect } from "./fixtures";
import { en } from "../src/i18n/en";
import { ja } from "../src/i18n/ja";
import { zh } from "../src/i18n/zh";

// A native window alone doesn't imply support for macOS system permissions.
for (const [lang, scale] of [
  ["en", 1.25],
  ["ja", 1.5],
  ["zh", 2],
] as const) {
  test.describe("desktop setup " + lang, () => {
    test.use({
      locale: { en: "en-US", ja: "ja-JP", zh: "zh-CN" }[lang],
      deviceScaleFactor: scale,
      viewport: { width: 960, height: 540 },
      reducedMotion: "reduce",
    });
    test("an empty profile keeps one language from consent to the first choice", async ({ page, baseURL }) => {
      const copy = { zh, en, ja }[lang];
      await page.addInitScript((baseUrl) => {
        window.momoDesktop = {
          getRuntime: async () => ({ baseUrl, token: "isolated-first-launch" }),
        };
      }, baseURL!);
      let granted: boolean | null = null;
      const writes: string[] = [];
      await page.route("**/api/state", route => {
        if (route.request().method() !== "GET") writes.push(route.request().method());
        return route.fulfill({ json: {}, headers: { "x-momo-settings-revision": "0" } });
      });
      await page.route("**/api/intro", route =>
        route.fulfill({ json: { phase: "setup", languageConfirmed: false, configurationValid: false } }),
      );
      await page.route("**/api/computer/access", route =>
        route.fulfill({ json: { available: true, granted, blocked: [] } }),
      );
      await page.route("**/api/computer/access/system", route =>
        route.fulfill({ json: { inputPermission: false, screenPermission: false } }),
      );
      await page.route("**/api/computer/access/consent", route => {
        granted = route.request().postDataJSON().granted;
        return route.fulfill({ json: { granted, blocked: [] } });
      });
      await page.goto("/");
      const access = page.getByRole("dialog", { name: copy.desktopAccess.title });
      const guide = page.locator(".intro-guide");
      await expect(access).toBeVisible({ timeout: 30000 });
      await expect(guide).toHaveCount(0);
      await expect(page.locator("html")).toHaveAttribute("lang", lang === "zh" ? "zh-CN" : lang);
      await access.getByRole("button", { name: copy.desktopAccess.later }).click();
      await expect(guide).toContainText(copy.intro.settings);
      expect(granted).toBe(false);
      await page.locator('.title-menu [data-intro="settings"]').click();
      await expect(guide).toContainText(copy.intro.language);
      await expect(page.locator('[data-intro="language"] .sel-face')).toContainText(copy.settings.langs[lang]);
      expect(writes).toEqual([]);
    });

    test("a failed decline retries the same choice without requesting system access", async ({page, baseURL}) => {
      const copy = { zh, en, ja }[lang];
      await page.setViewportSize({ width: 640, height: 360 });
      await page.addInitScript((baseUrl) => {
        window.momoDesktop = {getRuntime: async () => ({baseUrl, token: "local-choice-test"})};
      }, baseURL!);
      const decisions: boolean[] = [];
      const systemActions: string[] = [];
      let unavailable = true;
      await page.route("**/api/state", route => route.fulfill({json: {settings: {general: {lang}}}}));
      await page.route("**/api/intro", route => route.fulfill({json: {phase: "setup", languageConfirmed: false}}));
      await page.route("**/api/computer/access", route =>
        route.fulfill({json: {available: true, granted: null, blocked: []}}));
      await page.route("**/api/computer/access/system**", route => {
        if (route.request().method() !== 'GET') systemActions.push(route.request().method());
        return route.fulfill(unavailable ? {status: 503, json: {}}
          : {json: {screenPermission: true, inputPermission: true}});
      });
      await page.route("**/api/computer/access/consent", route => {
        decisions.push(route.request().postDataJSON().granted);
        return route.fulfill(decisions.length === 1
          ? {status: 503, json: {detail: 'synthetic failure'}}
          : {json: {granted: false, blocked: []}});
      });
      await page.goto("/");
      const access = page.getByRole("dialog", {name: copy.desktopAccess.title});
      await expect(access).toBeVisible({timeout: 30000});
      const later = access.getByRole("button", {name: copy.desktopAccess.later, exact: true});
      const alert = access.getByRole("alert");
      await expect(alert).toHaveText(copy.desktopAccess.checkError);
      const retry = access.getByRole("button", {name: copy.meeting.retry, exact: true});
      await expect(later).toBeEnabled();
      await expect(retry).toBeInViewport({ratio: 1});
      unavailable = false;
      await retry.click();
      await expect(access.getByRole("button", {name: copy.desktopAccess.enable, exact: true})).toBeEnabled();
      await expect(alert).toHaveCount(0);
      expect(decisions).toEqual([]);
      await later.click();
      await expect(alert).toHaveText(copy.desktopAccess.choiceError);
      await expect(retry).toHaveCount(0);
      await expect(alert).toBeInViewport({ratio: 1});
      await expect(later).toBeEnabled();
      await expect(page.locator(".intro-guide")).toHaveCount(0);
      await later.click();
      await expect(access).toHaveCount(0);
      await expect(page.locator(".intro-guide")).toContainText(copy.intro.settings);
      expect(decisions).toEqual([false, false]);
      expect(systemActions).toEqual([]);
    });

    test("one failed permission read has one retry and does not grant access", async ({page, baseURL}) => {
      const copy = {zh, en, ja}[lang];
      await page.setViewportSize({width:640, height:360});
      await page.addInitScript((baseUrl) => {
        window.momoDesktop = {getRuntime:async () => ({baseUrl, token:"isolated-settings"})};
      }, baseURL!);
      let unavailable: "system" | "policy" | null = "system";
      const changes: string[] = [];
      await page.route("**/api/state", route => route.fulfill({json:{settings:{general:{lang}}}}));
      await page.route("**/api/intro", route => route.fulfill({json:{phase:"completed",configurationValid:true}}));
      await page.route("**/api/computer/access", route => route.fulfill(unavailable === "policy"
        ? {status:503,json:{}} : {json:{available:true,granted:false,browserGranted:false}}));
      await page.route("**/api/computer/access/system**", route => {
        if (route.request().method() !== "GET") changes.push("system");
        return route.fulfill(unavailable === "system" ? {status:503,json:{}}
          : {json:{screenPermission:true,inputPermission:false}});
      });
      await page.route("**/api/computer/access/consent", route => {
        changes.push("save");
        return route.fulfill({status:503,json:{}});
      });
      await page.goto("/#/settings");
      await expect(page.locator("#startup")).toHaveCount(0, {timeout:30000});
      await page.locator("[data-intro=tab-operations]").click();
      const area = page.locator("#config-operations");
      const retry = area.getByRole("button", {name:copy.meeting.retry, exact:true});
      const alert = area.getByRole("alert");
      await expect(alert).toHaveText(copy.desktopAccess.checkError);
      await expect(retry).toBeInViewport({ratio:1});
      await expect(area.getByRole("status")).toHaveCount(0);
      unavailable = "policy";
      await retry.click();
      await expect(alert).toHaveText(copy.config.unavailable);
      await expect(area.getByRole("switch").first()).toBeDisabled();
      unavailable = null;
      await retry.press("Enter");
      await expect(area.locator(".desktop-permission-action")).toHaveCount(2);
      await expect(alert).toHaveCount(0);
      await expect(retry).toHaveCount(0);
      expect(changes).toEqual([]);
      await area.getByRole("switch").first().click();
      await expect(alert).toHaveText(copy.desktopAccess.choiceError);
      await expect(alert).toBeInViewport({ratio:1});
      await expect(area.getByRole("switch").first()).toHaveAttribute("aria-checked","false");
      expect(changes).toEqual(["save"]);
    });

    test("only offers platform controls when the desktop reports support", async ({
      page,
      baseURL,
    }, info) => {
      const copy = { zh, en, ja }[lang];
      let systemReads = 0,
        accessReads = 0,
        denied = true;
      await page.addInitScript((baseUrl) => {
        window.momoDesktop = {
          getRuntime: async () => ({
            baseUrl,
            token: "isolated-platform-fixture",
          }),
          getWindowState: async () => ({ mode: "chat", clickThrough: false }),
          setWindowMode: async (mode) => ({ mode, clickThrough: false }),
          onWindowStateChanged: (listener) => {
            const toggle = () =>
              listener({ mode: "chat", clickThrough: false, fullscreen: true });
            window.addEventListener("qa:full", toggle);
            return () => window.removeEventListener("qa:full", toggle);
          },
          quit: async () => {},
        };
      }, baseURL!);
      await page.route("**/api/state", (route) =>
        route.fulfill({
          json: { settings: { general: { lang, voiceInput: false } } },
        }),
      );
      await page.route("**/api/intro", (route) =>
        route.fulfill({
          json: {
            phase: "completed",
            configurationValid: true,
            languageConfirmed: true,
          },
        }),
      );
      await page.route("**/api/computer/access", (route) => {
        accessReads++;
        return route.fulfill({
          json: denied
            ? { available: false }
            : { available: true, granted: false },
        });
      });
      await page.route("**/api/computer/access/system", (route) => {
        systemReads++;
        return route.fulfill({
          json: { screenPermission: false, inputPermission: false },
        });
      });
      await page.goto("/#/settings");
      await expect(page.locator("#startup")).toHaveCount(0, { timeout: 30000 });
      await expect(page.locator("html")).toHaveAttribute(
        "lang",
        lang === "zh" ? "zh-CN" : lang,
      );
      await expect(page.locator(".desktop-window-titlebar")).toBeVisible();
      expect(await page.evaluate(() => devicePixelRatio)).toBe(scale);
      await page.locator("[data-intro=tab-operations]").click();
      const area = page.locator("#config-operations");
      await expect.poll(() => accessReads).toBeGreaterThan(0);
      await expect(area.getByRole("status")).toHaveText(
        copy.activities.platformUnsupported,
      );
      await expect(area.getByRole("switch")).toHaveCount(2);
      for (const toggle of await area.getByRole("switch").all())
        await expect(toggle).toBeDisabled();
      await expect(area).not.toContainText(copy.desktopAccess.screen);
      await expect(area).not.toContainText(copy.desktopAccess.input);
      await expect(area.locator(".opt-ctl").getByRole("button")).toHaveCount(0);
      await expect(area.locator("button.hint")).toHaveCount(2);
      await expect(area.getByRole("alert")).toHaveCount(0);
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(area.getByRole("status")).toBeInViewport({ ratio: 1 });
      await page.screenshot({
        path: info.outputPath("platform-" + lang + ".png"),
      });
      await page.evaluate(() => window.dispatchEvent(new Event("qa:full")));
      await expect(page.locator(".desktop-window-titlebar")).toBeHidden();
      await expect(area.getByRole("status")).toBeInViewport({ ratio: 1 });
      expect(systemReads).toBe(0);
      denied = false;
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await expect(
        area.getByRole("group", { name: copy.desktopAccess.system }),
      ).toBeVisible();
      await expect(area.locator(".opt-ctl").getByRole("button")).toHaveCount(2);
      expect(systemReads).toBeGreaterThan(0);
    });

    test("the permission guide describes only actions available in this window", async ({
      page,
    }, info) => {
      const strings = { zh, en, ja }[lang].desktopAccess;
      const copy = {
        language: lang,
        title: strings.input,
        instructions: strings.guideInstructions,
        manualInstructions: strings.settingsHelp,
        dragLabel: "momo.app",
        revealLabel: strings.guideReveal,
        closeLabel: strings.guideClose,
      };
      // The native builder injects this payload before loading the isolated page.
      await page.addInitScript((copy) => {
        const canDrag = location.search.includes("bundle");
        Object.assign(window, {
          momoGuide: { copy, canDrag, arrow: canDrag ? "left" : "up" },
        });
      }, copy);
      await page.route("**/app-icon.png", (route) =>
        route.fulfill({ path: "../desktop/assets/icon.png" }),
      );
      for (const canDrag of [true, false]) {
        await page.setViewportSize({ width: canDrag ? 340 : 520, height: 132 });
        await page.goto(
          "/permission-guide.html?" + (canDrag ? "bundle" : "manual"),
        );
        await expect(page.locator("html")).toHaveAttribute(
          "lang",
          lang === "zh" ? "zh-CN" : lang,
        );
        await expect(page).toHaveTitle(strings.input);
        await expect(page.getByRole("heading")).toHaveText(strings.input);
        await expect(
          page.getByRole("button", { name: strings.guideClose }),
        ).toBeVisible();
        const instructions = page.locator("#instructions");
        await expect(instructions).toHaveText(
          canDrag ? strings.guideInstructions : strings.settingsHelp,
        );
        await expect(instructions).toBeInViewport({ ratio: 1 });
        const tile = page.locator("#tile");
        if (canDrag) {
          await expect(tile).toBeInViewport({ ratio: 1 });
          await expect(tile).toHaveAccessibleName(
            "momo.app · " + strings.guideReveal,
          );
          await expect(tile).toHaveAccessibleDescription(
            strings.guideInstructions,
          );
        } else {
          await expect(tile).toBeHidden();
        }
        expect(
          await page
            .locator("main")
            .evaluate((el) => el.scrollHeight - el.clientHeight),
        ).toBeLessThanOrEqual(1);
        await page.screenshot({
          path: info.outputPath(
            `guide-${lang}-${canDrag ? "bundle" : "manual"}.png`,
          ),
        });
      }
    });
  });
}
