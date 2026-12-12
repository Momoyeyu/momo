import test from "node:test";
import assert from "node:assert/strict";
import { createDialogTexts, dialogLocale } from "../main/dialog-locale.ts";

test("OS locales fall back before a runtime exists", async () => {
  for (const [locale, expected] of [
    ["zh-CN", "取消"],
    ["ja_JP", "キャンセル"],
    ["fr-FR", "Cancel"],
  ]) {
    assert.equal(
      (await createDialogTexts(locale, () => undefined)()).cancel,
      expected,
    );
  }
  assert.equal(dialogLocale("ZH-TW"), "zh");
});

test("a live language change reaches the tray and survives a runtime restart", async () => {
  let preference: string | undefined = "ja";
  const texts = createDialogTexts("zh", () => preference);
  assert.equal((await texts()).quit, "終了");
  assert.equal((await texts()).returnToChat, "会話に戻る");
  preference = "en";
  assert.equal((await texts()).quit, "Quit");
  assert.equal((await texts()).disableClickThrough, "Disable click-through");
  preference = undefined;
  assert.equal((await texts()).quit, "Quit");
  preference = "unsupported";
  assert.equal((await texts()).quit, "Quit");
});
