import { useSyncExternalStore } from "react";
import { command, withQuery } from "../../../contracts/commands";
import { apiJson, jsonBody } from "./http";
import { runtimeFetch } from "./runtime";

export type ModResource = {
  type: "background" | "bgm" | "portrait";
  path: string;
  url: string;
};
export type InstalledMod = {
  id: string;
  name: string;
  version: string;
  kind: "content" | "integration";
  source: "official" | "local";
  platforms: string[];
  enabled: boolean;
  runtimeError?: string | null;
  capabilities?: string[];
  resources: ModResource[];
};
export type OfficialMod = {
  id: string;
  name: string;
  version: string;
  compatible: boolean;
};
type Install = (
  | { action: "install"; file: File }
  | { action: "installOfficial"; id: string }
) & { replaceRevision?: string };
export type ModReplacement = Pick<OfficialMod, "id" | "name" | "version"> & {
  change: Install;
  revision: string;
};
export type ModChange =
  | Install
  | { action: "configure"; id: string; enabled: boolean }
  | { action: "remove"; id: string };
type ModFailure =
  | "incompatible"
  | "integrity"
  | "download"
  | "size"
  | "actionError";

type ModCatalog = { mods: InstalledMod[]; unavailable: string[] };
let catalog: ModCatalog = { mods: [], unavailable: [] };
let revision = 0;
const subscribers = new Set<() => void>();
let changes: BroadcastChannel | null = null;

function publish(mods: InstalledMod[], unavailable: string[]) {
  mods.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  catalog = { mods, unavailable };
  subscribers.forEach((fn) => fn());
}

// The backend acknowledges the new record before a subsequent list refresh.
// Apply it immediately so a failed refresh cannot leave a disabled asset active.
export function applyModChange(id: string, record: InstalledMod | null) {
  revision++;
  const next = catalog.mods.filter((item) => item.id !== id);
  if (record) next.push(record);
  publish(next, catalog.unavailable.filter((other) => other !== id));
  changes?.postMessage("changed");
}

export async function officialMods(
  signal: AbortSignal,
): Promise<OfficialMod[]> {
  const result = await apiJson<{ mods: OfficialMod[] }>(
    command("mods.catalog"),
    { signal },
  );
  if (!Array.isArray(result.mods)) throw Error("Invalid mod catalog");
  return result.mods;
}

const validRevision = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

function installTarget(change: Install) {
  const target =
    change.action === "install"
      ? command("mods.install")
      : command("mods.installOfficial", change.id);
  if (change.replaceRevision === undefined) return target;
  if (!validRevision(change.replaceRevision))
    throw Error("Invalid mod revision");
  return withQuery(
    target,
    new URLSearchParams({ replaceRevision: change.replaceRevision }),
  );
}

// Retain the original file or catalog choice only for this decision. A later
// 409 is a new decision, including when two signed builds have the same version.
function replacement(
  change: Install,
  detail: Record<string, unknown>,
): ModReplacement | "actionError" {
  const { id, name, version, revision } = detail;
  if (
    typeof id !== "string" ||
    id.length > 80 ||
    !/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/.test(id) ||
    (change.action === "installOfficial" && id !== change.id) ||
    typeof name !== "string" ||
    !name.trim() ||
    name.length > 100 ||
    /[\x00-\x1f\x7f]/.test(name) ||
    typeof version !== "string" ||
    !/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(version) ||
    !validRevision(revision)
  )
    return "actionError";
  return { id, name, version, revision, change };
}

function submit(change: ModChange): Promise<Response> {
  switch (change.action) {
    case "install": {
      const body = new FormData();
      body.append("file", change.file);
      return runtimeFetch(installTarget(change), { body });
    }
    case "installOfficial":
      return runtimeFetch(installTarget(change));
    case "configure":
      return runtimeFetch(
        command("mods.configure", change.id),
        jsonBody({ enabled: change.enabled }),
      );
    case "remove":
      return runtimeFetch(command("mods.remove", change.id));
  }
}

export async function changeMod(
  change: ModChange,
): Promise<ModFailure | ModReplacement | null> {
  const response = await submit(change);
  if (!response.ok) {
    const error = await response.json().catch(() => null);
    const detail = error?.detail;
    if (
      response.status === 409 &&
      detail?.code === "IM_REPLACE" &&
      (change.action === "install" || change.action === "installOfficial")
    ) {
      return replacement(change, detail);
    }
    const reason = typeof detail === "string" ? detail : "";
    if (/incompatible platform|incompatible momo api/i.test(reason))
      return "incompatible";
    if (/checksum|signature|digest/i.test(reason)) return "integrity";
    if (/download failed/i.test(reason)) return "download";
    // A streamed multipart upload has no Content-Length. Starlette reports a
    // rejected part as 400, while the preflight size check rejects with 413.
    if (
      response.status === 413 ||
      (response.status === 400 &&
        /^(Mod upload|Official release|Package) exceeds size limit$/i.test(
          reason,
        ))
    )
      return "size";
    return "actionError";
  }
  if (change.action === "remove") {
    applyModChange(change.id, null);
  } else {
    const record = (await response.json()) as InstalledMod;
    applyModChange(record.id, record);
  }
  return null;
}

export function observeMods() {
  const refresh = () => {
    void refreshMods().catch(() => {});
  };
  if (typeof BroadcastChannel !== "undefined") {
    changes = new BroadcastChannel("momo-mod-catalog");
    changes.onmessage = refresh;
  }
  window.addEventListener("focus", refresh);
  refresh();
  return () => {
    changes?.close();
    changes = null;
    window.removeEventListener("focus", refresh);
  };
}

export async function refreshMods() {
  const request = ++revision;
  const { mods, unavailable = [] } = await apiJson<{
    mods: InstalledMod[];
    unavailable?: string[];
  }>(command("mods.list"));
  if (request !== revision) return;
  if (
    !Array.isArray(mods) ||
    !Array.isArray(unavailable) ||
    unavailable.some((id) => typeof id !== "string")
  )
    throw Error("Invalid mod list");
  publish(mods, unavailable);
}
export function useMods() {
  return useSyncExternalStore(subscribeMods, () => catalog);
}
export function subscribeMods(fn: () => void) {
  subscribers.add(fn);
  return () => {
    subscribers.delete(fn);
  };
}
export function activeResource(type: "bgm" | "background"): string | null;
export function activeResource(type: "portrait", slot: string): string | null;
export function activeResource(type: ModResource["type"], slot?: string) {
  // Prefer the last enabled pack in the catalog's stable order.
  for (let index = catalog.mods.length - 1; index >= 0; index--) {
    const mod = catalog.mods[index];
    const resource = mod.enabled && mod.resources.find((r) =>
      r.type === type && (type !== "portrait" || r.path === slot + ".webp" || r.path === slot + ".png"),
    );
    if (resource) return resource.url;
  }
  return null;
}
