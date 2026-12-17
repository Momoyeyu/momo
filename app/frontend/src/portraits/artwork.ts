import { activeResource, subscribeMods } from "../services/mods";
import { readModAsset } from "../services/resourceClient";
import { PAGE_HEIGHT, PAGE_WIDTH } from "./framing";
import { portraitPath, type PortraitId, type PortraitSlot } from "./cast";

export async function decodePlate(url: string, slot: PortraitSlot, signal: AbortSignal) {
  signal.throwIfAborted();
  const image = new Image();
  const cancel = () => image.removeAttribute("src");
  signal.addEventListener("abort", cancel, { once: true });
  try {
    image.src = url;
    await image.decode();
    signal.throwIfAborted();
    const width = slot === "thumb" ? 156 : PAGE_WIDTH;
    const height = slot === "thumb" ? 156 : PAGE_HEIGHT;
    if (image.naturalWidth !== width || image.naturalHeight !== height) {
      throw new Error("Unexpected portrait dimensions");
    }
    return image;
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

/** The stage and settings preview use the same version-pinned, local resource.
 * Hold the object URL for exactly one selection. Revoke on failure, swap or eviction. */
export function watchArtwork(
  id: PortraitId, slot: PortraitSlot, changed: (image: HTMLImageElement | null) => void,
) {
  const path = portraitPath(id, slot);
  let current: { source: string; abort: AbortController } | null = null;

  async function load(source: string, signal: AbortSignal) {
    const response = await readModAsset(source, signal);
    const blob = await response.blob();
    signal.throwIfAborted();
    const url = URL.createObjectURL(blob);
    try {
      const image = await decodePlate(url, slot, signal);
      signal.throwIfAborted();
      signal.addEventListener("abort", () => URL.revokeObjectURL(url), { once: true });
      changed(image);
    } catch (error) {
      URL.revokeObjectURL(url);
      throw error;
    }
  }

  function refresh() {
    const source = activeResource("portrait", path);
    if (source === (current?.source ?? null)) return;
    if (current) {
      current.abort.abort();
      current = null;
      changed(null);
    }
    if (!source) return;
    const abort = new AbortController();
    current = { source, abort };
    // A broken optional image cannot interrupt a cue or displace the built-in page.
    void load(source, abort.signal).catch(() => {
      // Retry on a later catalog refresh, never on every animation frame.
      if (current?.abort === abort) current = null;
    });
  }

  const unsubscribe = subscribeMods(refresh);
  refresh();
  return () => {
    unsubscribe();
    current?.abort.abort();
  };
}
