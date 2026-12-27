import type { useT } from "../i18n";
import type { ChatMessage, StoredMessage } from "./types";

type Parts = StoredMessage["displayParts"];
type Translate = ReturnType<typeof useT>;
type Bubble = Pick<ChatMessage, "text" | "displayParts" | "images" | "voices">;
const visual = new Set(["image", "sticker", "animation", "face"]);

/** Only the adapter can mark a generated label. Names and text stay literal. */
export function qqText(text: string, parts: Parts, t: Translate): string {
  if (!parts?.length) return text;
  return parts.map(part => {
    if (typeof part === "string") return part;
    // Quoted media has a text label only. It cannot stand in for an outer
    // attachment that the bubble has actually rendered (or vice versa).
    const key = "qqMessage." + (part.type.startsWith("quoted_") ? part.type.slice(7) : part.type);
    const value = t(key);
    const label = value === key ? t("qqMessage.unknown") : value;
    const detail = part.detail ? ": " + part.detail : part.id ? " #" + part.id : "";
    return "[" + label + detail + "]";
  }).join("");
}

export function qqPreview(text: string, parts: Parts, t: Translate): string {
  if (!parts?.length) return text;
  return Array.from(qqText(text, parts, t)).slice(0, 120).join("");
}

export function qqBubble(message: Bubble, t: Translate) {
  const { text, displayParts, images, voices } = message;
  // A decoded image or voice is already visible in MessageMedia. Keep its
  // label for previews, failed downloads and mixed media with missing parts.
  if (!displayParts || (!images?.length && !voices?.length)) return qqText(text, displayParts, t);
  const imagesComplete = images?.every(image => !image.unavailable) &&
    images.length === displayParts.filter(p => typeof p !== "string" && visual.has(p.type)).length;
  const voicesComplete = voices?.length === displayParts.filter(p => typeof p !== "string" && p.type === "audio").length;
  const parts = displayParts.filter(p => typeof p === "string" ||
    !(imagesComplete && visual.has(p.type) || voicesComplete && p.type === "audio"));
  return parts.length ? qqText(text, parts, t) : "";
}
