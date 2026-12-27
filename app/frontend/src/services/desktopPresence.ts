import { command } from "../../../contracts/commands";
import type { DesktopHandoff } from "../../../contracts/runtime";
import { readAccessPolicy } from "./desktopPermissionGate";
import { apiFetch, jsonBody } from "./http";
import { meetingIdentity, meetingSnapshot } from "./meetingClient";

type Mode = "chat" | "pet";
type Owner = NonNullable<ReturnType<typeof meetingIdentity>>;
type Presence = Owner & { mode: Mode; observation: boolean };
const revisionKey = "momo.desktop-presence-revision";
let revision = 0;
let available: boolean | undefined;
// Until the shell confirms its window, enforce the narrower companion policy.
let mode: Mode = "pet";
let observationLease: string | undefined;
let last: Presence | undefined;
let pending: Promise<void> | undefined;
// An unacknowledged grant may already be active. Only the newest confirmed
// denial can retire the need for a final revocation on pagehide or lease loss.
let possiblyObserving: Owner | undefined;
let visit: DesktopHandoff | undefined;
const listeners = new Set<() => void>();

export const currentDesktopVisit = () => visit;
export function subscribeDesktopVisit(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function claimDesktopHandoff(expected: DesktopHandoff) {
  if (!visit || expected.leaseId !== visit.leaseId || expected.revision !== visit.revision ||
      meetingIdentity()?.leaseId !== visit.leaseId) return false;
  observationLease = undefined;
  // Also deny on the public presence path. A physical stop already revoked
  // this exact revision, but the on-screen button uses this path directly.
  void syncDesktopPresence().catch(() => {});
  return true;
}

function send(value: Presence) {
  // A reload may resume the same lease while the preceding pagehide is still in flight.
  let previous = 0;
  try {
    previous = Number(sessionStorage.getItem(revisionKey)) || 0;
  } catch {
    /* No restored lease without storage. */
  }
  revision = Math.max(Date.now() * 1000, previous + 1, revision + 1);
  if (value.observation || visit) {
    visit = value.observation ? { leaseId: value.leaseId, revision } : undefined;
    listeners.forEach(fn => fn());
  }
  try {
    sessionStorage.setItem(revisionKey, String(revision));
  } catch {
    /* Keep this document's counter. */
  }
  return apiFetch(command("desktop.presence"), {
    ...jsonBody({ ...value, revision }),
    keepalive: true,
  }).then(() => {});
}

export function syncDesktopPresence(): Promise<void> {
  if (!available) return Promise.resolve();
  const owner = meetingIdentity();
  if (!owner || owner.leaseId !== observationLease || meetingSnapshot().attention.focus)
    observationLease = undefined;
  if (!owner) return releaseDesktopPresence();
  const value = { ...owner, mode, observation: mode === "pet" && owner.leaseId === observationLease };
  if (last?.leaseId === value.leaseId && last.mode === mode && last.observation === value.observation) {
    return pending ?? Promise.resolve();
  }
  last = value;
  // A restored lease may still have the previous page's observation grant.
  possiblyObserving = owner;
  const request = send(value).then(
    () => {
      if (last === value && !value.observation) possiblyObserving = undefined;
    },
    (error) => {
      if (last === value) last = undefined;
      throw error;
    },
  );
  pending = request;
  return request;
}

export function releaseDesktopPresence(): Promise<void> {
  observationLease = undefined;
  const old = possiblyObserving;
  possiblyObserving = undefined;
  last = undefined;
  pending = undefined;
  if (!old) return Promise.resolve();
  return send({ ...old, mode, observation: false });
}

export function desktopObservationAvailable(value: boolean) {
  available = value;
  if (available) void syncDesktopPresence().catch(() => {});
  else void releaseDesktopPresence().catch(() => {});
}

export function nativeWindowModeChanged(value: Mode) {
  mode = value;
  if (mode === "chat") observationLease = undefined;
  return syncDesktopPresence();
}

export async function preparePetTransition() {
  mode = "pet";
  observationLease = undefined;
  if (available === undefined) {
    const status = await readAccessPolicy();
    available = status.available === true;
  }
  await syncDesktopPresence();
}

export function allowObservationForCurrentPet(allowed: boolean) {
  observationLease =
    allowed && !meetingSnapshot().attention.focus ? meetingIdentity()?.leaseId : undefined;
}
