import { useEffect, useSyncExternalStore } from "react";
import { command } from "../../../contracts/commands";
import { apiJson, jsonBody } from "./http";
import { desktop } from "./runtime";
export type ActivityId = "computer" | "browser" | "minecraft";
type Enabled = Record<ActivityId, boolean>;
let enabled = { computer: false, browser: false, minecraft: false, gameWindow: false };
let supported: Record<ActivityId, boolean> = { computer: true, browser: true, minecraft: true };
export const activitySupported = (id: ActivityId) => supported[id];
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
const snapshot = () => enabled;
let activityRevision = 0;
export async function refreshActivities() {
  const revision = ++activityRevision;
  const value = await apiJson<{ enabled: Enabled; supported?: typeof supported; gameWindow?: boolean }>(
    command("extensions.activities"),
  );
  if (revision !== activityRevision) return;
  // Window sharing is a local capability, independent of the optional Fabric mod.
  enabled = { ...value.enabled, gameWindow: desktop() && value.gameWindow === true };
  supported = value.supported ?? { computer: true, browser: true, minecraft: true };
  listeners.forEach((fn) => fn());
}
export const gameWindowAvailable = () => enabled.gameWindow;
export async function setActivityEnabled(id: ActivityId, value: boolean) {
  try {
    await apiJson(command("extensions.configure"), jsonBody({ id, enabled: value }));
  } finally {
    await refreshActivities();
  }
}
export function useActivities() {
  const value = useSyncExternalStore(subscribe, snapshot);
  useEffect(() => {
    void refreshActivities().catch(() => {});
  }, []);
  return value;
}
