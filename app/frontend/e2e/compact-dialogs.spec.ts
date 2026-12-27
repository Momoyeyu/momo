import { expect, test, type Locator } from "./fixtures";
import { openApp } from "./helpers";
import { zh } from "../src/i18n/zh";
import { en } from "../src/i18n/en";
import { ja } from "../src/i18n/ja";

// 640 × 360 is the 960 × 540 window at 150% zoom. Check the framed sheet,
// not just the viewport: an overflowing button may still be clickable.
async function checkActions(box: Locator) {
  const buttons = box.locator(".modal-foot button");
  await expect(buttons).toHaveCount(2);
  const failures = await box.evaluate((panel) => {
    const rect = panel.getBoundingClientRect();
    return [...panel.querySelectorAll(".modal-foot button")].flatMap((button) => {
      const b = button.getBoundingClientRect();
      const target = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2);
      const margin = Math.min(b.top - rect.top, b.left - rect.left,
        rect.right - b.right, rect.bottom - b.bottom);
      return margin < 6 || !button.contains(target) ? [{ label: button.textContent, margin }] : [];
    });
  });
  expect(failures).toEqual([]);
}

for (const lang of ["zh", "en", "ja"] as const) {
  test(`backup errors and note drafts keep their controls inside the sheet in ${lang}`, async ({ page, request }) => {
    const copy = { zh, en, ja }[lang];
    const state = await (await request.get("/api/state")).json();
    state.settings.general.lang = lang;
    await page.route("**/api/state", (r) => r.fulfill({ json: state }));
    await page.route("**/api/intro", (r) => r.fulfill({ json: { phase: "completed", configurationValid: true } }));
    await page.route("**/api/memories", (r) => r.request().method() === "POST"
      ? r.fulfill({ status: 503 }) : r.fulfill({ json: [] }));
    await page.route("**/api/data/validate", (r) => r.fulfill({ status: 400 }));
    await page.setViewportSize({ width: 640, height: 360 });
    await openApp(page, "settings");
    await page.locator("[aria-controls=config-data]").click();

    const filename = "backup-" + "winter-reading-journal-".repeat(9) + "01.zip";
    await page.locator('#config-data input[accept=".zip"]').setInputFiles({
      name: filename, mimeType: "application/zip", buffer: Buffer.from("invalid"),
    });
    const restore = page.getByRole("dialog", { name: copy.config.restore, exact: true });
    await expect(restore).toBeVisible();
    await expect(restore).toHaveAccessibleDescription(new RegExp(filename));
    await expect(restore.getByRole("button", { name: copy.common.cancel, exact: true })).toBeFocused();
    await checkActions(restore);
    await restore.getByRole("button", { name: copy.config.restore, exact: true }).click();
    await expect(restore.getByRole("alert")).toHaveText(copy.config.restoreError);
    await expect(restore.getByRole("alert")).toBeInViewport({ ratio: 1 });
    await checkActions(restore);
    await page.keyboard.press("Escape");
    await expect(restore).toHaveCount(0);

    await page.getByRole("button", { name: copy.config.memoriesAction, exact: true }).click();
    await page.locator(".mem-panel").getByRole("button", { name: copy.memory.newTitle, exact: true }).click();
    const add = page.locator(".add-modal");
    const field = add.getByRole("textbox");
    await expect(field).toBeFocused();
    const save = add.getByRole("button", { name: copy.common.save, exact: true });
    await expect(save).toBeDisabled();
    const background = () => save.evaluate(async (button) => {
      const style = getComputedStyle(button);
      await Promise.allSettled(button.getAnimations().map(animation => animation.finished));
      return style.backgroundColor;
    });
    const idle = await background();
    await save.hover();
    expect(await background()).toBe(idle);
    await field.fill("First line\nSecond line");
    await expect(save).toBeEnabled();
    expect(await background()).not.toBe(idle);
    await save.click();
    await expect(add.getByRole("alert")).toBeVisible();
    await expect(field).toHaveValue("First line\nSecond line");
    expect(await field.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1);
    await checkActions(add);
    await page.keyboard.press("Escape");
    await expect(add).toHaveCount(0);
    await expect(page.locator(".mem-panel")).toBeVisible();
  });
}
