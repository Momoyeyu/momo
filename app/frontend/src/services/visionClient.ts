import {
  command,
  webRequest,
  withQuery,
  type Address,
} from "../../../contracts/commands";
import type { ImageRef, LlmConfig } from "../lib/types";
import { apiFetch, apiJson, jsonBody } from "./http";
import { desktop, runtimeFetch } from "./runtime";

export interface VisionStatus {
  verified: boolean;
  enabled: boolean;
  fingerprint: string;
}

export function visionStatus(
  cfg: LlmConfig,
  signal?: AbortSignal,
): Promise<Pick<VisionStatus, "verified">> {
  return apiJson(command("vision.capability"), { ...jsonBody(cfg), signal });
}

export function probeVision(
  cfg: LlmConfig,
  signal?: AbortSignal,
): Promise<{ ok: boolean; detail: string }> {
  return apiJson(command("vision.probe"), { ...jsonBody(cfg), signal });
}

export async function uploadImage(
  file: File,
  signal: AbortSignal,
): Promise<ImageRef> {
  const body = new FormData();
  body.append("file", file);
  const response = await runtimeFetch(command("vision.store"), {
    body,
    signal,
  });
  if (!response.ok) {
    let key = "vision.uploadFailed";
    try {
      const { detail } = await response.json();
      if (typeof detail === "string" && detail.startsWith("vision."))
        key = detail;
    } catch {
      /* Only expose localized errors. */
    }
    throw new Error(key);
  }
  return response.json();
}

const DELETED = "momo:image-deleted";

export async function deleteImage(id: string, forget = false): Promise<void> {
  const remove = command("vision.delete", id);
  const target = forget
    ? withQuery(remove, new URLSearchParams({ forget: "true" }))
    : remove;
  try {
    await apiFetch(target);
  } catch {
    throw new Error("vision.unavailable");
  }
  window.dispatchEvent(new CustomEvent(DELETED, { detail: id }));
}

async function attachment(target: Address, signal: AbortSignal): Promise<Blob> {
  const response = await apiFetch(target, { signal });
  const blob = await response.blob();
  signal.throwIfAborted();
  return blob;
}

export function readImage(id: string, signal: AbortSignal): Promise<Blob> {
  return attachment(command("vision.read", id), signal);
}

type MediaListener = (url: string | null) => void;

/** Each mounted preview owns its request and its temporary URL. */
function observe(target: Address, receive: MediaListener): () => void {
  const controller = new AbortController();
  const { signal } = controller;
  let url: string | undefined;
  void attachment(target, signal)
    .then((blob) => {
      if (signal.aborted) return;
      url = URL.createObjectURL(blob);
      receive(url);
    })
    .catch(() => {
      if (!signal.aborted) receive(null);
    });
  return () => {
    controller.abort();
    if (url) URL.revokeObjectURL(url);
    url = undefined;
  };
}

export function observeImage(id: string, receive: MediaListener): () => void {
  const stop = observe(command("vision.read", id), receive);
  const deleted = (event: Event) => {
    if ((event as CustomEvent<string>).detail !== id) return;
    stop();
    receive(null);
  };
  window.addEventListener(DELETED, deleted);
  return () => {
    window.removeEventListener(DELETED, deleted);
    stop();
  };
}

/** Web audio stays lazy with preload="none". Desktop clips use the private transport. */
export function webVoiceSource(id: string): string | null {
  if (desktop()) return null;
  try {
    return webRequest(command("conversation.voice", id)).path;
  } catch {
    return "";
  }
}

export function observeVoice(id: string, receive: MediaListener): () => void {
  return observe(command("conversation.voice", id), receive);
}
