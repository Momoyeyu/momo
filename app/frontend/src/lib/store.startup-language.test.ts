import {afterEach, expect, it, vi} from "vitest";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

it("uses the local display language for the loading screen before profile restore", async () => {
  vi.stubGlobal("localStorage", {getItem: () => null});
  const { startupLanguage, getSettings } = await import("./store");
  expect(startupLanguage("en-GB")).toBe("en");
  expect(startupLanguage("ja_JP")).toBe("ja");
  expect(startupLanguage("zh-Hant")).toBe("zh");
  expect(startupLanguage("nl")).toBe("zh");
  expect(getSettings().general.lang).toBe("zh");
});

it("prefers the saved interface language even when the dialogue is in another language", async () => {
  vi.stubGlobal("localStorage", {getItem: (key: string) =>
    key === "momo-web.v1" ? '{"settings":{"general":{"lang":"ja","chatLang":"en"}}}' : null});
  const { startupLanguage } = await import("./store");
  expect(startupLanguage("zh-CN")).toBe("ja");
});

it("still works without access to browser storage", async () => {
  vi.stubGlobal("localStorage", {getItem: () => { throw new Error("unavailable"); }});
  const { startupLanguage } = await import("./store");
  expect(startupLanguage("en")).toBe("en");
});
