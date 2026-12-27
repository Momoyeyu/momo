import { describe, expect, it } from "vitest";
import { ServiceError } from "../lib/errors";
import { tFor, LANGS } from "./index";
import { referenceAudioError } from "./referenceAudioError";

describe("reference clip messages", () => {
  it.each([
    [400, "文件为空", "refEmpty"],
    [400, "文件过大（上限 10MB）", "refLarge"],
    [413, "", "refLarge"],
    [409, "speech.cancelled", "refChanged"],
    [415, "", "refFormat"],
    [400, "不支持的音频格式：.jpg", "refFormat"],
    [400, "参考音频时长 12.8 秒，需在 3~10 秒内", "refDuration"],
    [500, "DO_NOT_DISPLAY_SERVER_TEXT", "refFailed"],
  ] as const)("maps HTTP %s %s to a localized key", (code, detail, key) => {
    const result = referenceAudioError(new ServiceError("tts", "http", code, detail));
    expect(result).toBe("settings." + key);
    for (const lang of LANGS) {
      const text = tFor(lang, result);
      expect(text).not.toBe(result);
      expect(text).not.toContain("DO_NOT_DISPLAY_SERVER_TEXT");
    }
  });
  it("keeps connection failures and unknown failures distinct", () => {
    expect(referenceAudioError(new ServiceError("tts","unreachable"))).toBe("settings.refOffline");
    expect(referenceAudioError(new Error("private"))).toBe("settings.refFailed");
    expect(referenceAudioError(null)).toBe("settings.refFailed");
  });
});
