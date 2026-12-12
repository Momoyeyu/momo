import { command } from "../../../contracts/commands";
/** Credentials travel in an explicit settings request, never a notification. */
import { runtimeFetch } from "./runtime";
import { apiFetch, jsonBody } from "./http";
import type { SettingsPatch } from "../../../contracts/settings";
import type { PersistedState } from "../lib/types";

const REVISION = "x-momo-settings-revision";

export interface StateSnapshot {
  state: Partial<PersistedState>;
  /** Only pre-revision HTTP servers omit this header. */
  revision: number | null;
}

function revisionOf(response: Response): number | null {
  const header = response.headers.get(REVISION);
  if (header === null) return null;
  if (!/^\d+$/.test(header) || !Number.isSafeInteger(Number(header))) {
    throw new Error("Invalid settings revision");
  }
  return Number(header);
}

export async function fetchState(
  signal?: AbortSignal,
): Promise<StateSnapshot | null> {
  try {
    const response = await apiFetch(command("settings.read"), { signal });
    const state = await response.json();
    if (!state || typeof state !== "object" || Array.isArray(state))
      return null;
    const revision = revisionOf(response);
    if (
      revision === null &&
      typeof window !== "undefined" &&
      window.momoDesktop?.onSettingsChanged
    )
      return null;
    return { state, revision };
  } catch {
    return null;
  }
}

/** A conflict is retriable after refreshing the baseline. Never blind-retry a failed write. */
export async function patchState(
  revision: number,
  patch: SettingsPatch,
  signal?: AbortSignal,
): Promise<number | "conflict" | null> {
  try {
    const response = await runtimeFetch(command("settings.apply"), {
      ...jsonBody(patch),
      headers: {
        "content-type": "application/json",
        "if-match": '"' + revision + '"',
      },
      signal,
    });
    if (response.status === 409) return "conflict";
    return response.status === 204 ? revisionOf(response) : null;
  } catch {
    return null;
  }
}

/** Compatibility with standalone servers that only support full replacements. */
export async function putState(
  state: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    await apiFetch(command("settings.replace"), { ...jsonBody(state), signal });
    return true;
  } catch {
    return false;
  }
}
