import {apiJson, jsonInit} from '../../services/http';
import {allowObservationForCurrentPet, desktopObservationAvailable, syncDesktopPresence} from '../../services/desktopPresence';
import {refreshActivities} from '../../services/extensionActivities';
import {readComputer, recordDesktopConsent} from '../../services/computerClient';
import type {SystemPermission} from '../../services/desktopPermissionGate';

export type DesktopAccessPolicy = {available: boolean; granted: boolean | null; browserGranted?: boolean; stopUnconfirmed?: boolean};
export type ApplicationScope = 'computer' | 'browser';
export type SystemAccess = {screenPermission: boolean; inputPermission: boolean};
export type SystemGuideRequest = {kind: SystemPermission; onError?: () => void};
const endpoint = '/api/computer/access';
export const systemGuideEvent = 'momo:desktop-system-guide';
export const desktopAccessChanged = 'momo:desktop-access-changed';
export function authorizeSystemPermission(kind: SystemPermission, onError?: () => void) {
  window.dispatchEvent(new CustomEvent<SystemGuideRequest>(systemGuideEvent, {detail: {kind, onError}}));
}

export function readSystemAccess(signal?: AbortSignal) {
  return apiJson<SystemAccess>(endpoint + '/system', {signal});
}

export function isSystemPermissionGranted(system: SystemAccess | null, kind: SystemPermission) {
  return !!(kind === 'screen' ? system?.screenPermission : system?.inputPermission);
}

export async function readDesktopAccess(signal?: AbortSignal) {
  const value = await apiJson<DesktopAccessPolicy>(endpoint, {signal});
  if (!signal?.aborted) desktopObservationAvailable(value.available);
  return value;
}

export async function setDesktopConsent(granted: boolean, plugin: ApplicationScope = 'computer') {
  const policy = await apiJson<DesktopAccessPolicy>(endpoint + '/consent', jsonInit('PUT', plugin === 'computer' ? {granted} : {granted, plugin}));
  if (plugin === 'computer') {
    recordDesktopConsent(policy.granted);
    if (!granted) {
      allowObservationForCurrentPet(false);
      void syncDesktopPresence().catch(() => {});
    }
  }
  window.dispatchEvent(new Event(desktopAccessChanged));
  await Promise.allSettled([refreshActivities(), readComputer()]);
  return policy;
}

export function requestSystemAccess(kind: SystemPermission) {
  return apiJson<SystemAccess>(endpoint + '/system/' + kind, {method: 'POST'});
}
