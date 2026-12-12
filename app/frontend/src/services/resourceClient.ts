import { address, command } from "../../../contracts/commands";
import { apiFetch, apiJson } from "./http";

interface ResourceStatus {
  embedding: { state: string };
  index: { state: string };
}

export function resourceStatus(signal: AbortSignal) {
  return apiJson<ResourceStatus>(command("runtime.resources"), { signal });
}

/** Only the mod catalog can provide these references. An imported resource
 * must never turn the asset reader into a different application command. */
export async function readModAsset(url: string, signal: AbortSignal) {
  const asset = address("GET", url);
  if (asset.command !== "mods.asset") throw Error("Invalid mod resource");
  return apiFetch(asset, { signal });
}
