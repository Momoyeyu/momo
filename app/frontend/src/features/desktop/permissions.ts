import {
  allowObservationForCurrentPet,
  desktopObservationAvailable,
  syncDesktopPresence,
} from "../../services/desktopPresence";
import { refreshActivities } from "../../services/extensionActivities";
import { readComputer, recordDesktopConsent } from "../../services/computerClient";
import {
  readAccessPolicy,
  writeAccessPolicy,
  type ApplicationScope,
  type SystemAccess,
  type SystemPermission,
} from "../../services/desktopPermissionGate";

export {
  readSystemAccess,
  requestSystemAccess,
  type DesktopAccessPolicy,
  type ApplicationScope,
  type SystemAccess,
} from "../../services/desktopPermissionGate";
export type SystemGuideRequest = { kind: SystemPermission; onError?: () => void };
export const systemGuideEvent = "momo:desktop-system-guide";
export const desktopAccessChanged = "momo:desktop-access-changed";
export function authorizeSystemPermission(kind: SystemPermission, onError?: () => void) {
  window.dispatchEvent(
    new CustomEvent<SystemGuideRequest>(systemGuideEvent, { detail: { kind, onError } }),
  );
}

export function isSystemPermissionGranted(system: SystemAccess | null, kind: SystemPermission) {
  return !!(kind === "screen" ? system?.screenPermission : system?.inputPermission);
}

export async function readDesktopAccess(signal?: AbortSignal) {
  const value = await readAccessPolicy(signal);
  if (!signal?.aborted) desktopObservationAvailable(value.available);
  return value;
}

export async function setDesktopConsent(granted: boolean, plugin: ApplicationScope = "computer") {
  const policy = await writeAccessPolicy(granted, plugin);
  if (plugin === "computer") {
    recordDesktopConsent(policy.granted);
    if (!granted) {
      allowObservationForCurrentPet(false);
      void syncDesktopPresence().catch(() => {});
    }
  }
  window.dispatchEvent(new Event(desktopAccessChanged));
  // The choice is already saved. A slow status read must not hold the dialog open.
  void Promise.allSettled([refreshActivities(), readComputer()]);
  return policy;
}
