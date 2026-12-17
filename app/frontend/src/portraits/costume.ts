import { decodePlate, watchArtwork } from "./artwork";
import { portraitUrl, type Plate, type PortraitId } from "./cast";

interface Page {
  builtin: HTMLImageElement;
  replacement: HTMLImageElement | null;
  release: () => void;
}

/** Every image, mod subscription and pending decode belongs to exactly one outfit.
 * Its lifetime is independent of dialogue, expression and speech timing. */
export class Costume {
  readonly failed = new Set<Plate>();
  private readonly pages = new Map<Plate, Page>();
  private readonly pending = new Map<Plate, Promise<boolean>>();
  private readonly abort = new AbortController();

  constructor(
    readonly id: PortraitId,
    private readonly changed: (plate: Plate) => void,
    private readonly keep: (plate: Plate) => boolean,
  ) {}

  image(plate: Plate) {
    const page = this.pages.get(plate);
    return page?.replacement ?? page?.builtin;
  }

  request(plate: Plate): Promise<boolean> {
    if (this.pages.has(plate)) return Promise.resolve(true);
    const pending = this.pending.get(plate);
    if (pending) return pending;
    const {signal} = this.abort;
    const task = decodePlate(portraitUrl(this.id, plate), plate, signal).then(image => {
      if (signal.aborted) return false;
      this.cache(plate, image);
      return true;
    }, () => {
      if (!signal.aborted) this.failed.add(plate);
      return false;
    }).finally(() => {
      this.pending.delete(plate);
      if (!signal.aborted) this.changed(plate);
    });
    this.pending.set(plate, task);
    return task;
  }

  private cache(plate: Plate, builtin: HTMLImageElement) {
    const entry: Page = {
      builtin,
      replacement: null,
      release: watchArtwork(this.id, plate, image => {
        entry.replacement = image;
        this.changed(plate);
      }),
    };
    this.pages.set(plate, entry);
    // Keep neutral, current and two recently-used drawings.
    for (const [old, page] of this.pages) {
      if (this.pages.size <= 4) break;
      if (old === "listen" || old === plate || this.keep(old)) continue;
      page.release();
      this.pages.delete(old);
    }
  }

  release = () => {
    this.abort.abort();
    for (const page of this.pages.values()) page.release();
    this.pages.clear();
  };
}
