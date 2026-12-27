import { ServiceError } from "../lib/errors";
import type { Dict } from "./zh";

type ClipError = `settings.${Extract<keyof Dict["settings"], `ref${string}`>}`;

/** The local clip endpoint still sends prose. Keep its details out of the interface. */
export function referenceAudioError(error: unknown): ClipError {
  if (!(error instanceof ServiceError) || error.service !== "tts") return "settings.refFailed";
  if (error.failure === "unreachable") return "settings.refOffline";
  const detail = typeof error.detail === "string" ? error.detail : "";
  if (error.status === 409) return "settings.refChanged";
  if (error.status === 413 || detail.startsWith("文件过大")) return "settings.refLarge";
  if (error.status === 415 || detail.startsWith("不支持的音频格式")) return "settings.refFormat";
  if (detail === "文件为空") return "settings.refEmpty";
  if (detail.startsWith("参考音频时长")) return "settings.refDuration";
  return "settings.refFailed";
}
