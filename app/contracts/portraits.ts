// Only these two portraits ship with the app. Mods own any additional presentation.
export const PORTRAITS = ["momo-k1", "momo-k2"] as const;
export type PortraitId = (typeof PORTRAITS)[number];
export const DEFAULT_AVATAR = PORTRAITS[0];

export function isPortrait(value: unknown): value is PortraitId {
  return PORTRAITS.some((id) => id === value);
}
