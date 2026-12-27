import { command } from "../../../contracts/commands";
import type { DesktopHandoff } from "../../../contracts/runtime";
import { readAccessPolicy } from "./desktopPermissionGate";
import { apiFetch, jsonBody } from "./http";
import { meetingIdentity, meetingSnapshot } from "./meetingClient";

type Mode = "chat" | "pet";
type Owner = NonNullable<ReturnType<typeof meetingIdentity>>;
export type WindowPreferences = Readonly<{
  liveWindow: boolean;
  actionSpeed: "deliberate" | "balanced" | "fast";
}>;
type Presence = Owner & { mode: Mode; observation: boolean; visitRevision?: number } & Partial<WindowPreferences>;
const defaults: WindowPreferences = { liveWindow: false, actionSpeed: "balanced" };
// These are choices for this visit only. Never restore them from a profile or session storage.
let requested: WindowPreferences | undefined;
let confirmed = defaults;
let followIssue: "system" | "vision" | undefined;
const revisionKey = "momo.desktop-presence-revision";
let revision = 0;
let available: boolean | undefined;
// Until the shell confirms its window, enforce the narrower companion policy.
let mode: Mode = "pet";
let observationOwner: Owner | undefined;
let enteringOwner: Owner | undefined;
let last: Presence | undefined;
let pending: Promise<void> | undefined;
let granting = false;
// An unacknowledged grant may already be active. Only the newest confirmed
// denial can retire the need for a final revocation on pagehide or lease loss.
let possiblyObserving: Owner | undefined;
let visit: DesktopHandoff | undefined;
const listeners = new Set<() => void>();

export const currentDesktopVisit = () => visit && sameOwner(meetingIdentity(), possiblyObserving) ? visit : undefined;
// A stop is allowed even while the visit is pending. Starting a shortcut is not.
export const confirmedDesktopVisit = () => !granting && sameOwner(observationOwner, meetingIdentity())
  ? currentDesktopVisit() : undefined;
export const desktopCompanionOnly = () => available === true && mode === "pet" && !currentDesktopVisit();
export const currentWindowPreferences = () => confirmed;
export const currentFollowIssue = () => followIssue;

function sameOwner(owner?: Owner, expected?: Owner) {
  return !!owner && !!expected && owner.clientId === expected.clientId && owner.leaseId === expected.leaseId;
}

export async function setWindowPreferences(choice: WindowPreferences) {
  const scope = visit;
  // A visible stop is available during grant delivery. A setting may only
  // amend the visit once the server has accepted that grant.
  if (granting) await pending;
  if (choice.liveWindow && followIssue) throw Error("Live window following is unavailable");
  const owner = meetingIdentity();
  if (!available || granting || !visit || visit !== scope || mode !== "pet" || !sameOwner(owner, observationOwner) ||
      owner?.leaseId !== visit.leaseId || meetingSnapshot().attention.focus) throw Error("No active desktop visit");
  if (requested?.liveWindow === choice.liveWindow && requested.actionSpeed === choice.actionSpeed)
    return pending;
  const next = { liveWindow: choice.liveWindow, actionSpeed: choice.actionSpeed };
  requested = next;
  try {
    await syncDesktopPresence();
    if (requested === next && visit === scope && sameOwner(meetingIdentity(), owner)) {
      confirmed = next;
      listeners.forEach(fn => fn());
    }
  } catch (error) {
    // A lost acknowledgement can still mean the helper accepted the change.
    // Deny only this visit. A delayed error must not end a replacement visit.
    if (requested === next && visit === scope) claimDesktopHandoff(scope);
    throw error;
  }
}
export function subscribeDesktopVisit(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function claimDesktopHandoff(expected: DesktopHandoff) {
  if (!visit || expected.leaseId !== visit.leaseId || expected.revision !== visit.revision ||
      !sameOwner(meetingIdentity(), possiblyObserving)) return false;
  observationOwner = undefined;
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
  const sentRevision = revision;
  if (!value.observation) {
    requested = undefined;
    confirmed = defaults;
    granting = false;
  }
  if (value.visitRevision === undefined && (value.observation || visit)) {
    followIssue = undefined;
    granting = value.observation;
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
  }).then(async response => {
    if (last !== value || !value.observation) return;
    if (value.visitRevision === undefined) {
      const receipt = response.body ? await response.json() : undefined;
      if (last !== value) return;
      if (meetingSnapshot().attention.focus || !sameOwner(value, meetingIdentity()) ||
          (receipt?.observation !== undefined && receipt.observation !== true) || receipt?.ok === false ||
          (receipt?.mode !== undefined && receipt.mode !== "pet") ||
          (receipt?.revision !== undefined && receipt.revision !== sentRevision))
        throw Error("Desktop observation was not granted");
      const issue = receipt?.liveWindowIssue;
      if (last === value && receipt?.revision === sentRevision && (issue === "system" || issue === "vision")) {
        followIssue = issue;
        listeners.forEach(fn => fn());
      }
      return;
    }
    const reply = await response.json();
    if (reply?.revision !== sentRevision || reply.visitRevision !== value.visitRevision ||
        reply.mode !== "pet" || reply.observation !== true ||
        (reply.liveWindow ?? false) !== value.liveWindow ||
        (reply.actionSpeed ?? "balanced") !== value.actionSpeed)
      throw Error("Desktop collaboration change was not acknowledged");
  });
}

export function syncDesktopPresence(): Promise<void> {
  const owner = meetingIdentity();
  const focused = meetingSnapshot().attention.focus;
  if (focused || !sameOwner(owner, enteringOwner)) enteringOwner = undefined;
  if (!available) return Promise.resolve();
  if (!sameOwner(owner, observationOwner) || focused)
    observationOwner = undefined;
  if (!owner) return releaseDesktopPresence();
  const observation = mode === "pet" && !!observationOwner;
  const value: Presence = { ...owner, mode, observation };
  if (observation && requested) {
    if (!visit || visit.leaseId !== owner.leaseId) return releaseDesktopPresence();
    Object.assign(value, requested, {visitRevision: visit.revision});
  }
  if (last && sameOwner(last, value) && last.mode === mode && last.observation === value.observation &&
      last.visitRevision === value.visitRevision &&
      last.liveWindow === value.liveWindow && last.actionSpeed === value.actionSpeed) {
    return pending ?? Promise.resolve();
  }
  last = value;
  // A restored lease may still have the previous page's observation grant.
  possiblyObserving = owner;
  const request = send(value).then(
    () => {
      if (last === value) granting = false;
      if (last === value && !value.observation) possiblyObserving = undefined;
    },
    (error) => {
      if (last === value) {
        last = undefined;
        granting = false;
        // Never let a heartbeat retry an ambiguous allow as a new grant.
        if (value.observation) {
          observationOwner = undefined;
          // Clear the provisional stop target now. A lost reply may also
          // need a real denial, but a heartbeat must never repeat an allow.
          if (value.visitRevision === undefined) void syncDesktopPresence().catch(() => {});
        }
      }
      throw error;
    },
  );
  pending = request;
  return request;
}

export function releaseDesktopPresence(): Promise<void> {
  enteringOwner = undefined;
  observationOwner = undefined;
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
  if (mode === "chat") enteringOwner = observationOwner = undefined;
  return syncDesktopPresence();
}

export async function preparePetTransition(allowObservation = false) {
  mode = "pet";
  observationOwner = undefined;
  // The native mode change may finish after focus has come and gone. Keep
  // this intent separate from authority and never restore a cancelled one.
  const owner = allowObservation && !meetingSnapshot().attention.focus ? meetingIdentity() : undefined;
  enteringOwner = owner;
  if (available === undefined) {
    const status = await readAccessPolicy();
    available = status.available === true;
  }
  await syncDesktopPresence();
  return () => enteringOwner === owner && sameOwner(owner, meetingIdentity());
}

export function allowObservationForCurrentPet(allowed: boolean) {
  enteringOwner = undefined;
  observationOwner = allowed && !meetingSnapshot().attention.focus ? meetingIdentity() : undefined;
}
