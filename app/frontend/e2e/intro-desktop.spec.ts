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
      deviceScaleFactor: scale,
      viewport: { width: 960, height: 540 },
      reducedMotion: "reduce",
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
      await expect(area.getByRole("button")).toHaveCount(0);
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
      await expect(area.getByRole("button")).toHaveCount(2);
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
