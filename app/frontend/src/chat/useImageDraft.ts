import { useCallback, useEffect, useRef, useState } from "react";
import type { ImageRef } from "../lib/types";
import { deleteImage, readImage, uploadImage } from "../services/visionClient";

export interface ImageDraft {
  key: string;
  file: File;
  url: string;
  image?: ImageRef;
  pending: boolean;
  error?: string;
  abort: AbortController;
}

function removeDraftImage(image: ImageRef) {
  void deleteImage(image.id).catch(() => {});
}

function discard(item: ImageDraft, remove = true) {
  item.abort.abort();
  URL.revokeObjectURL(item.url);
  if (remove && item.image) removeDraftImage(item.image);
}

export function releaseImageDrafts(batch: { current: ImageDraft[] }, accepted = false) {
  // Detach before aborting. An old upload or animated preview can never
  // republish its contents (or clear a new batch) in the replacement editor.
  const old = batch.current;
  batch.current = [];
  for (const item of old) discard(item, !accepted);
}

/** Draft lifetime is independent of server turns. Removed or replaced uploads never return. */
export function useImageDraft() {
  const [items, setItems] = useState<ImageDraft[]>([]);
  const [error, setError] = useState("");
  const current = useRef<ImageDraft[]>([]);
  const publish = () => setItems([...current.current]);

  const reset = useCallback(() => {
    releaseImageDrafts(current);
    setItems([]);
    setError("");
  }, []);

  useEffect(() => () => releaseImageDrafts(current), []);

  async function upload(item: ImageDraft) {
    const { signal } = item.abort;
    const active = () => !signal.aborted && current.current.includes(item);
    try {
      const image = await uploadImage(item.file, signal);
      if (!active()) {
        removeDraftImage(image);
        return;
      }
      item.image = image;
      if (image.animated) {
        const preview = await readImage(image.id, signal);
        if (!active()) return;
        const url = URL.createObjectURL(preview);
        URL.revokeObjectURL(item.url);
        item.url = url;
      }
    } catch (cause) {
      if (active()) {
        item.error =
          cause instanceof Error && cause.message.startsWith("vision.")
            ? cause.message
            : "vision.uploadFailed";
      }
    } finally {
      if (active()) {
        item.pending = false;
        publish();
      }
    }
  }

  function retry(item: ImageDraft) {
    if (!current.current.includes(item)) return;
    item.abort.abort();
    if (item.image) removeDraftImage(item.image);
    item.image = undefined;
    item.error = undefined;
    item.pending = true;
    item.abort = new AbortController();
    publish();
    void upload(item);
  }

  function add(files: File[]) {
    setError("");
    if (current.current.length + files.length > 4) {
      setError("vision.count");
      return;
    }
    if (files.some((file) => file.size > 10 * 1024 * 1024)) {
      setError("vision.size");
      return;
    }
    for (const file of files) {
      const item: ImageDraft = {
        key: crypto.randomUUID(),
        file,
        url: URL.createObjectURL(file),
        pending: true,
        abort: new AbortController(),
      };
      current.current.push(item);
      void upload(item);
    }
    publish();
  }

  function remove(key: string) {
    const item = current.current.find((candidate) => candidate.key === key);
    if (!item) return;
    current.current = current.current.filter((candidate) => candidate !== item);
    setError("");
    discard(item);
    publish();
  }

  function accepted() {
    // The accepted turn owns these server assets from here on.
    releaseImageDrafts(current, true);
    setError("");
    publish();
  }

  const ready =
    items.length > 0 &&
    items.every((item) => item.image && !item.pending && !item.error);
  return { items, error, add, remove, retry, accepted, ready, reset };
}
