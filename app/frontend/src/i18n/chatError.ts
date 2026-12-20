import { ServiceError } from "../lib/errors";
import { tFor, type Dict } from "./index";
import type { Lang } from "../lib/types";

const imageErrors = new Set<string>([
  "disabled", "changed", "size", "count", "format", "libraryFull", "unavailable",
  "uploadFailed", "historyDenied", "notVerified", "checkFailed",
] satisfies (keyof Dict["vision"])[]);

/** Only display recognized causes and status codes. Provider messages can include
 * private input, internal URLs and diagnostics in a different language. */
export function chatErrorText(error: Error, lang: Lang): string {
  const text = (key: string) => tFor(lang, key);
  const service = error instanceof ServiceError ? error : undefined;
  const detail = service ? (typeof service.detail === "string" ? service.detail : "") : error.message;
  if (detail.startsWith("vision.") && imageErrors.has(detail.slice(7))) return text(detail);
  if (!service) {
    if (error.name === "NotAllowedError") return text("chat.micPermission");
    if (error.name === "NotFoundError") return text("chat.micMissing");
    if (error.name === "NotReadableError") return text("chat.micBusy");
    return text("chat.errDefault");
  }
  const prefix = (detail: string) => tFor(lang, "chat.errSvc." + service.service, {detail});
  if (service.failure === "unconfigured" || detail === "llm url not configured" || detail === "TTS 未配置")
    return prefix(text("chat.errCfg"));
  if (service.failure === "unreachable" || detail === "llm unreachable" || detail.startsWith("TTS 连接失败"))
    return prefix(text("chat.errConn"));
  if (detail === "未上传参考音频") return text("settings.ttsNeedRef");
  if (detail.startsWith("Could not confirm your answer")) return text("chat.nameRetry");
  if (detail.startsWith("Context capacity reached")) return prefix(text("chat.errBusy"));
  if (detail.includes("exceeds the configured context budget") || detail === "Pi request exceeds its transport limit")
    return prefix(text("chat.errTooLong"));
  if (detail === "llm timeout") return prefix(text("chat.errTimeout"));
  if (detail === "llm returned invalid tool markup" || detail.startsWith("llm produced no response"))
    return prefix(text("chat.errReply"));
  // The local adapter may return 503 for a more specific upstream failure.
  const status = Number(/^(?:http |TTS 上游 |IndexTTS 上游 HTTP )(\d{3})\b/i.exec(detail)?.[1]) || service.status;
  if (status === 401 || status === 403) return prefix(text("chat.errAccess"));
  if (status === 404) return prefix(text("chat.errMissingModel"));
  if (status === 408 || status === 504) return prefix(text("chat.errTimeout"));
  if (status === 413) return prefix(text("chat.errTooLong"));
  if (status === 429 || status === 503) return prefix(text("chat.errBusy"));
  if (Number.isInteger(status) && status >= 400 && status <= 599) return prefix("HTTP " + status);
  return prefix(text(service.service === "tts" ? "chat.errAudio" : "chat.errUnexpected"));
}
