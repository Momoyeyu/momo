import { resetStage, markReceipt } from "./stageActivity";
import { command } from "../../../contracts/commands";
import {
  PresentationBusy,
  retryDelay,
  transientMeetingError,
  waitForRecovery,
} from "./meetingRecovery";
import { runtimeFetch } from "./runtime";
import { observePhoneVersion, subscribePhoneChanges } from "./phoneEvents";

interface Lease {
  clientId: string;
  leaseId: string;
  epoch: number;
  expiresAt: number;
}
export interface AttentionState {
  activation: "active" | "dormant" | "fault";
  focus: boolean;
  phonePaused: boolean;
  busy: boolean;
  activity: {
    runId: string;
    source: string;
    peerId?: string;
    accountId?: string;
    phase: string;
    toolSource?: string;
  } | null;
  presentation: { runId: string; token: string; generation: number } | null;
}
const DORMANT: AttentionState = {
  activation: "dormant",
  focus: false,
  phonePaused: false,
  busy: false,
  activity: null,
  presentation: null,
};
type Failure = "owned" | "unavailable" | "disconnected" | "expired";
export type MeetingSnapshot = {
  state: "idle" | "entering" | "active" | "failed";
  lease: Lease | null;
  reason?: Failure;
  attention: AttentionState;
};
class MeetingError extends Error {
  constructor(
    public reason: Failure,
    public status = 0,
  ) {
    super("Meeting is unavailable");
  }
}
const STORAGE = "momo.meeting-owner.v1";
const listeners = new Set<() => void>();
let snapshot: MeetingSnapshot = {
  state: "idle",
  lease: null,
  attention: DORMANT,
};
let clientId: string | null = null;
let pending: Promise<Lease> | null = null;
let departing: Promise<void> | null = null;
let generation = 0;
let attentionRead = 0;
let heartbeatTimer: ReturnType<typeof setTimeout> | null = null;
let renewal: AbortController | undefined;
let expiryTimer: ReturnType<typeof setTimeout> | null = null;
function stored(): Partial<Lease> | null {
  try {
    return JSON.parse(
      sessionStorage.getItem(STORAGE) || "null",
    ) as Partial<Lease> | null;
  } catch {
    return null;
  }
}
function write(lease: Lease | null): void {
  try {
    if (lease)
      sessionStorage.setItem(
        STORAGE,
        JSON.stringify({ clientId: lease.clientId, leaseId: lease.leaseId }),
      );
    else sessionStorage.removeItem(STORAGE);
  } catch {
    /* Restricted browser storage still permits this window's meeting. */
  }
}
function publish(next: MeetingSnapshot): void {
  snapshot = next;
  for (const listener of listeners) listener();
}
function attentionOf(data: unknown): AttentionState {
  const value = data as Partial<AttentionState>;
  return {
    activation: value.activation ?? "active",
    focus: !!value.focus,
    phonePaused: !!value.phonePaused,
    busy: !!value.busy,
    activity: value.activity ?? null,
    presentation: value.presentation ?? null,
  };
}
function clearTimers(): void {
  renewal?.abort();
  renewal = undefined;
  if (heartbeatTimer) clearTimeout(heartbeatTimer);
  if (expiryTimer) clearTimeout(expiryTimer);
  heartbeatTimer = null;
  expiryTimer = null;
}
function fail(
  reason: Failure = "unavailable",
  retainStoredIdentity = false,
): void {
  clearTimers();
  resetStage();
  if (!retainStoredIdentity) write(null);
  publish({
    state: "failed",
    lease: null,
    reason,
    attention: { ...DORMANT, activation: "fault" },
  });
}
/** Only an existing owner capability restores a meeting on subpage refresh. */
export function storedMeetingIdentity():
  | { clientId: string; leaseId: string }
  | undefined {
  const value = stored();
  return typeof value?.clientId === "string" &&
    typeof value.leaseId === "string"
    ? { clientId: value.clientId, leaseId: value.leaseId }
    : undefined;
}
export function meetingSnapshot(): MeetingSnapshot {
  return snapshot;
}
export function subscribeMeeting(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
export function meetingIdentity():
  | { clientId: string; leaseId: string }
  | undefined {
  const lease = snapshot.lease;
  if (snapshot.state !== "active" || !lease || lease.expiresAt <= Date.now())
    return undefined;
  return { clientId: lease.clientId, leaseId: lease.leaseId };
}
type MeetingAction =
  | "enter"
  | "heartbeat"
  | "leave"
  | "control"
  | "presentation"
  | "replay";
async function post(
  path: MeetingAction,
  body: unknown,
  signal?: AbortSignal,
): Promise<Response> {
  const timeout = AbortSignal.timeout(8000);
  const response = await runtimeFetch(command(`session.${path}`), {
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    keepalive: true,
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as {
      detail?: unknown;
    } | null;
    const detail = typeof body?.detail === "string" ? body.detail : "";
    if (
      path === "presentation" &&
      response.status === 409 &&
      detail === "presentation_busy"
    )
      throw new PresentationBusy("Another activity owns attention");
    const reason = /^Another window|meeting_owned/i.test(detail)
      ? "owned"
      : path === "heartbeat" && response.status === 409
        ? "expired"
        : "unavailable";
    throw new MeetingError(reason, response.status);
  }
  return response;
}
function parseLease(data: unknown, id: string, sentAt: number): Lease {
  const value = data as {
    leaseId?: unknown;
    epoch?: unknown;
    expiresIn?: unknown;
  };
  if (
    !value ||
    typeof value.leaseId !== "string" ||
    !value.leaseId.trim() ||
    typeof value.epoch !== "number" ||
    !Number.isSafeInteger(value.epoch) ||
    typeof value.expiresIn !== "number" ||
    !Number.isFinite(value.expiresIn) ||
    value.expiresIn <= 0
  )
    throw new Error("Invalid meeting lease");
  // Transport and suspended windows cannot add time to the server grant.
  const expiresAt = sentAt + value.expiresIn * 1000;
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now())
    throw new MeetingError("expired");
  return {
    clientId: id,
    leaseId: value.leaseId,
    epoch: value.epoch,
    expiresAt,
  };
}
function observeLeaseVersion(data: unknown): void {
  observePhoneVersion((data as { phoneVersion?: unknown }).phoneVersion);
}
function schedule(lease: Lease, version: number): void {
  clearTimers();
  const remaining = lease.expiresAt - Date.now();
  expiryTimer = setTimeout(() => {
    if (version === generation && snapshot.lease === lease) fail("expired");
  }, remaining);
  heartbeatTimer = setTimeout(
    () => void heartbeat(lease, version),
    Math.max(500, Math.min(5000, remaining / 3)),
  );
}

async function heartbeat(
  lease: Lease,
  version: number,
  attempt = 0,
): Promise<void> {
  const current = () => version === generation && snapshot.lease === lease;
  if (!current()) return;
  const sentAt = Date.now();
  if (sentAt >= lease.expiresAt) return fail("expired");
  const read = ++attentionRead;
  const controller = new AbortController();
  renewal = controller;
  let data: unknown;
  try {
    const response = await post(
      "heartbeat",
      {
        clientId: lease.clientId,
        leaseId: lease.leaseId,
      },
      controller.signal,
    );
    data = await response.json();
  } catch (error) {
    if (!current()) return;
    if (Date.now() >= lease.expiresAt) return fail("expired");
    if (!transientMeetingError(error)) {
      return fail(error instanceof MeetingError ? error.reason : "unavailable");
    }
    const delay = retryDelay[attempt];
    // Keep the original expiry timer. Only a valid reply can renew the lease.
    if (delay !== undefined && Date.now() + delay < lease.expiresAt) {
      heartbeatTimer = setTimeout(
        () => void heartbeat(lease, version, attempt + 1),
        delay,
      );
    } else {
      // A reload can interrupt the response. Only a server-validated restore can resume.
      fail("disconnected", true);
    }
    return;
  } finally {
    if (renewal === controller) renewal = undefined;
  }
  if (!current()) return;
  if (Date.now() >= lease.expiresAt) return fail("expired");
  let renewed: Lease;
  try {
    renewed = parseLease(data, lease.clientId, sentAt);
  } catch {
    return fail("unavailable");
  }
  if (renewed.leaseId !== lease.leaseId) return fail("unavailable");
  schedule(renewed, version);
  publish({
    state: "active",
    lease: renewed,
    attention: read === attentionRead ? attentionOf(data) : snapshot.attention,
  });
  observeLeaseVersion(data);
}
/** The App owns one meeting through chat/settings/backlog. Enter is a server gate. */
export function enterMeeting(restore = false): Promise<Lease> {
  if (departing) return departing.then(() => enterMeeting(restore));
  const active = snapshot.lease;
  if (snapshot.state === "active" && active && active.expiresAt > Date.now())
    return Promise.resolve(active);
  if (pending) return pending;
  const saved = stored();
  if (restore && !storedMeetingIdentity())
    return Promise.reject(new MeetingError("unavailable"));
  clientId ??=
    typeof saved?.clientId === "string" ? saved.clientId : crypto.randomUUID();
  const id = clientId,
    version = ++generation;
  clearTimers();
  publish({ state: "entering", lease: null, attention: DORMANT });
  const sentAt = Date.now();
  const request = post("enter", {
    clientId: id,
    ...(typeof saved?.leaseId === "string" ? { leaseId: saved.leaseId } : {}),
    ...(restore ? { restore: true } : {}),
  })
    .then(async (response) => {
      const data: unknown = await response.json();
      const lease = parseLease(data, id, sentAt);
      if (version !== generation) {
        await post("leave", {
          clientId: lease.clientId,
          leaseId: lease.leaseId,
        }).catch(() => undefined);
        throw new Error("Meeting entry superseded");
      }
      observeLeaseVersion(data);
      write(lease);
      resetStage(lease.leaseId, (data as { roomMarks?: unknown }).roomMarks);
      schedule(lease, version);
      publish({ state: "active", lease, attention: attentionOf(data) });
      return lease;
    })
    .catch((error) => {
      if (version === generation)
        fail(error instanceof MeetingError ? error.reason : "unavailable");
      throw error;
    })
    .finally(() => {
      if (pending === request) pending = null;
    });
  pending = request;
  return request;
}
export function leaveMeeting(
  after: Promise<unknown> = Promise.resolve(),
): Promise<void> {
  if (departing) return departing;
  const entering = pending,
    lease = snapshot.lease ?? storedMeetingIdentity();
  generation++;
  pending = null;
  clearTimers();
  resetStage();
  write(null);
  publish({ state: "idle", lease: null, attention: DORMANT });
  const operation = (async () => {
    // Keep the old server lease alive long enough to persist the observed prefix.
    await after.catch(() => undefined);
    let identity: { clientId: string; leaseId: string } | undefined = lease;
    if (!identity && entering) {
      try {
        identity = await entering;
      } catch {
        /* Superseded entry releases itself. */
      }
    }
    if (identity)
      await post("leave", {
        clientId: identity.clientId,
        leaseId: identity.leaseId,
      }).catch(() => undefined);
  })().finally(() => {
    if (departing === operation) departing = null;
  });
  departing = operation;
  return operation;
}
/** Discard local state on profile replacement, without sending a stale leave. */
export function resetMeetingClient(): void {
  generation++;
  pending = null;
  departing = null;
  clientId = null;
  attentionRead++;
  clearTimers();
  resetStage();
  write(null);
  snapshot = { state: "idle", lease: null, attention: DORMANT };
}

/** Older snapshots cannot overwrite a newer attention read or a renewed lease. */
export async function refreshAttention(signal?: AbortSignal): Promise<void> {
  const lease = snapshot.lease;
  if (snapshot.state !== "active" || !lease) return;
  const version = generation;
  const read = ++attentionRead;
  const response = await runtimeFetch(command("session.snapshot"), { signal });
  if (!response.ok) throw new MeetingError("unavailable");
  const data: unknown = await response.json();
  if (
    !signal?.aborted &&
    read === attentionRead &&
    version === generation &&
    snapshot.lease?.leaseId === lease.leaseId
  ) {
    const attention = attentionOf(data);
    // The server withdrew this grant. A revoked host and an unresolved
    // phone delivery have different recovery paths. Neither is retried here.
    const reason = (data as { interruption?: unknown }).interruption;
    if (attention.activation === "fault") {
      if (reason === "lease_expired") return fail("expired");
      if (
        reason === "heartbeat_failed" ||
        reason === "heartbeat_expired" ||
        reason === "disconnected"
      )
        return fail("disconnected");
    }
    publish({ ...snapshot, attention });
  }
}

/** Subscribe only for the lifetime of the active lease. A burst costs one read plus a trailing update. */
export function watchAttention() {
  let stopped = false;
  let changed = false;
  let pending: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function schedule() {
    changed = true;
    if (timer || pending) return;
    timer = setTimeout(async () => {
      timer = undefined;
      changed = false;
      pending = new AbortController();
      const timeout = setTimeout(() => pending?.abort(), 8000);
      try {
        await refreshAttention(pending.signal);
      } catch {
        // The authenticated heartbeat also carries current attention and checks ownership.
      } finally {
        clearTimeout(timeout);
        pending = undefined;
        if (changed && !stopped) schedule();
      }
    }, 16);
  }

  // A laptop can wake before the document's suspended timers resume.
  const checkExpiry = () => {
    if (snapshot.lease && snapshot.lease.expiresAt <= Date.now())
      fail("expired");
  };
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", checkExpiry);
    window.addEventListener("pageshow", checkExpiry);
    window.addEventListener("focus", checkExpiry);
  }
  const unsubscribe = subscribePhoneChanges(({ kind }) => {
    if (kind === "activity" || kind === "attention" || kind === "reset")
      schedule();
  });
  return () => {
    stopped = true;
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", checkExpiry);
      window.removeEventListener("pageshow", checkExpiry);
      window.removeEventListener("focus", checkExpiry);
    }
    unsubscribe();
    clearTimeout(timer);
    pending?.abort();
  };
}

export async function controlAttention(
  action: "focus_on" | "focus_off" | "stop" | "resume_phone" | "use_phone",
): Promise<void> {
  const owner = meetingIdentity();
  if (!owner) throw new MeetingError("unavailable");
  const read = ++attentionRead;
  const response = await post("control", {
    ...owner,
    requestId: crypto.randomUUID(),
    action,
  });
  const data: unknown = await response.json();
  if (read === attentionRead && snapshot.lease?.leaseId === owner.leaseId)
    publish({ ...snapshot, attention: attentionOf(data) });
}
export async function acknowledgePresentation(
  runId: string,
  token: string,
  generation: number,
  outcome: "completed" | "stopped" | "resume" | "discarded",
  text: string,
  owner = meetingIdentity(),
): Promise<void> {
  if (!owner) throw new MeetingError("unavailable");
  const award =
    outcome === "completed" ? markReceipt(owner.leaseId) : undefined;
  // Only this one receipt can be retried. Its identity survives both a lost
  // HTTP response and a disconnect halfway through reading the response body.
  const body = {
    ...owner,
    runId,
    token,
    generation,
    outcome,
    text,
    requestId: crypto.randomUUID(),
  };
  const current = () => meetingIdentity()?.leaseId === owner.leaseId;
  return deliverReceipt(owner, async () => {
    const response = await post("presentation", body);
    if (award && response.body) {
      const result = await response.json();
      if (result?.newMarks && current()) award(result.newMarks);
    } else {
      void response.body?.cancel().catch(() => {});
    }
  });
}

/** Retry only a receipt with a stable server identity, never a tool or a turn. */
export async function deliverReceipt(
  owner: NonNullable<ReturnType<typeof meetingIdentity>>,
  deliver: () => Promise<void>,
): Promise<void> {
  const current = () => meetingIdentity()?.leaseId === owner.leaseId;
  for (let attempt = 0; ; attempt++) {
    try {
      await deliver();
      return;
    } catch (error) {
      if (
        error instanceof PresentationBusy ||
        !current() ||
        !snapshot.lease ||
        !transientMeetingError(error)
      )
        throw error;
      const delay = retryDelay[attempt];
      const remaining = snapshot.lease.expiresAt - Date.now();
      if (delay === undefined || delay >= remaining) {
        fail("disconnected", true);
        throw error;
      }
      await waitForRecovery(delay);
      if (!current()) throw error;
    }
  }
}
export async function acquireReplay(
  runId: string,
  eventId: string,
): Promise<{ runId: string; token: string; generation: number; text: string }> {
  const owner = meetingIdentity();
  if (!owner) throw new MeetingError("unavailable");
  const response = await post("replay", { ...owner, runId, eventId });
  const data = (await response.json()) as {
    presentation?: {
      runId: string;
      token: string;
      generation: number;
      text: string;
    };
  };
  if (!data.presentation?.token) throw new MeetingError("unavailable");
  return data.presentation;
}
