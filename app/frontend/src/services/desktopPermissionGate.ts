import { command } from "../../../contracts/commands";
import { apiJson, jsonBody } from "./http";
import { desktop } from "./runtime";

export type SystemPermission = "screen" | "input";
type ConsentState = {
  granted: boolean | null;
  browserGranted?: boolean;
  stopUnconfirmed?: boolean;
};
export type DesktopAccessPolicy = ConsentState & { available: boolean };
export type ApplicationScope = "computer" | "browser";
export type SystemAccess = {
  screenPermission: boolean;
  inputPermission: boolean;
};
export type PermissionKind = SystemPermission | "access";
export type DesktopOperation = "targets" | "observe" | "control";
export type PermissionRequest = {
  missing: PermissionKind[];
  operation: DesktopOperation;
  continueAction: () => Promise<void>;
  screenOnly?: boolean;
  cancelAction?: () => Promise<void>;
};

let pending: PermissionRequest | null = null;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((listener) => listener());

export const permissionRequestSnapshot = () => pending;
export function subscribePermissionRequest(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function openPermissionRequest(request: PermissionRequest) {
  if (pending || !request.missing.length) return;
  pending = request;
  notify();
}

export function clearPermissionRequest(expected: PermissionRequest) {
  if (pending !== expected) return false;
  pending = null;
  notify();
  return true;
}

export function readSystemAccess(signal?: AbortSignal) {
  return apiJson<SystemAccess>(command("computer.permissions"), { signal });
}

export function requestSystemAccess(kind: SystemPermission) {
  return apiJson<SystemAccess>(command("computer.requestPermission", kind));
}

export async function readAccessPolicy(
  signal?: AbortSignal,
): Promise<DesktopAccessPolicy> {
  const state = await apiJson<
    ({ available: true } & ConsentState) | { available: false }
  >(command("computer.access"), { signal });
  return state.available ? state : { available: false, granted: null };
}

export function writeAccessPolicy(granted: boolean, plugin: ApplicationScope) {
  const body = plugin === "computer" ? { granted } : { granted, plugin };
  return apiJson<ConsentState>(command("computer.consent"), jsonBody(body));
}

function precheck(operation: DesktopOperation, signal?: AbortSignal) {
  return apiJson<{ missing: SystemPermission[] }>(
    command("computer.precheck"),
    {
      ...jsonBody({ operation }),
      signal,
    },
  );
}

export async function checkDesktopPermissions(
  operation: DesktopOperation,
  signal?: AbortSignal,
  screenOnly = false,
): Promise<PermissionKind[]> {
  if (screenOnly) {
    const result = await precheck("observe", signal);
    if (
      !Array.isArray(result.missing) ||
      result.missing.some((key) => key !== "screen")
    )
      throw new Error("Invalid screen permission status");
    return result.missing;
  }
  const [system, access] = await Promise.all([
    precheck(operation, signal),
    readAccessPolicy(signal),
  ]);
  if (
    !Array.isArray(system.missing) ||
    system.missing.some((key) => key !== "screen" && key !== "input") ||
    !access.available
  )
    throw new Error("Desktop permission status unavailable");
  return [
    ...(access.granted === true ? [] : (["access"] as const)),
    ...system.missing,
  ];
}

/** User-initiated operations only. Passive capture never opens a permission dialog. */
export async function withDesktopPermissions(
  operation: DesktopOperation,
  perform: () => Promise<void>,
  continueAction = perform,
  signal?: AbortSignal,
): Promise<boolean> {
  if (!desktop()) {
    await perform();
    return true;
  }
  const defer = (missing: PermissionKind[]) => {
    if (signal?.aborted || !missing.length) return false;
    openPermissionRequest({ operation, missing, continueAction });
    return true;
  };
  const missing = await checkDesktopPermissions(operation, signal);
  if (defer(missing) || signal?.aborted) return false;
  try {
    await perform();
    return true;
  } catch (error) {
    // The OS may revoke access after the precheck and before the host acts.
    const changed = await checkDesktopPermissions(operation, signal).catch(
      () => [],
    );
    if (defer(changed)) return false;
    throw error;
  }
}
