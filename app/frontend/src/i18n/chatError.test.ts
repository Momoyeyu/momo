import { expect, it } from "vitest";
import { ServiceError } from "../lib/errors";
import { LANGS, tFor } from "./index";
import { chatErrorText } from "./chatError";

for (const lang of LANGS) {
  it(`uses ${lang} for a service cause and never exposes raw provider details`, () => {
    const errors = [
      [new ServiceError("llm", "unreachable"), "chat.errConn"],
      [new ServiceError("llm", "http", 0, "llm timeout"), "chat.errTimeout"],
      [new ServiceError("tts", "http", 503, "TTS 上游 401：private"), "chat.errAccess"],
      [new ServiceError("llm", "http", 0, "http 429"), "chat.errBusy"],
      [new ServiceError("llm", "http", 413), "chat.errTooLong"],
      [new ServiceError("llm", "http", 0, "llm produced no response within 24 rounds"), "chat.errReply"],
      [new ServiceError("llm", "http", 0, "private"), "chat.errUnexpected"],
      [new ServiceError("llm", "http", 400, "vision.size"), "vision.size"],
      [new Error("vision.disabled"), "vision.disabled"],
      [new Error("vision.private"), "chat.errDefault"],
      [new Error("private"), "chat.errDefault"],
    ] as const;
    for (const [error, key] of errors) {
      const shown = chatErrorText(error,lang);
      expect(shown).toContain(tFor(lang,key));
      expect(shown).not.toMatch(/private|\bHTTP 0\b|vision\.|TTS 上游/);
    }
    expect(chatErrorText(new ServiceError("tts","http",500,"unsafe"),lang)).toContain("HTTP 500");
  });
}
