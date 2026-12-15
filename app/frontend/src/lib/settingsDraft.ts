import { DEFAULT_AVATAR } from "../portraits/cast";
import type { SettingsPatch } from "../../../contracts/settings";
import type { GeneralConfig, McpExtension, PersistedState } from "./types";

/** Most edits share the unchanged sections by reference. A new remote snapshot
 * may have equivalent objects, so reuse the local references when possible. */
const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);

function mergeExtensionChanges(baseline: McpExtension[], local: McpExtension[], remote: McpExtension[]): McpExtension[] {
  if (same(baseline, local)) return remote;
  const byName = (entries: McpExtension[]) => {
    const groups = new Map<string, McpExtension[]>();
    for (const entry of entries) {
      const group = groups.get(entry.name);
      if (group) group.push(entry);
      else groups.set(entry.name, [entry]);
    }
    return groups;
  };
  const previous = byName(baseline);
  const edited = byName(local);
  const changed = new Map<string, McpExtension[]>();
  for (const [name] of previous) {
    if (!edited.has(name)) changed.set(name, []);
  }
  for (const [name, group] of edited) {
    if (!same(previous.get(name), group)) changed.set(name, group);
  }
  // Preserve unedited entries in remote order, including legacy duplicate names.
  const merged: McpExtension[] = [];
  const used = new Set<string>();
  for (const entry of remote) {
    const group = changed.get(entry.name);
    if (!group) merged.push(entry);
    else if (!used.has(entry.name)) {
      merged.push(...group);
      used.add(entry.name);
    }
  }
  for (const [name, group] of changed) {
    if (!used.has(name)) merged.push(...group);
  }
  return merged;
}

/** Only explicitly edited sections cross the process boundary. */
export function changesSince(base: PersistedState, current: PersistedState): SettingsPatch {
  const changes: SettingsPatch = {};
  const before = base.settings;
  const after = current.settings;
  const general = Object.entries(after.general).filter(([key, value]) =>
    before.general[key as keyof GeneralConfig] !== value);
  if (general.length) changes.general = Object.fromEntries(general);
  if (!same(before.llm, after.llm)) changes.llm = { ...after.llm };
  if (!same(before.tts, after.tts)) changes.tts = { ...after.tts };
  if (!same(before.extensions, after.extensions)) changes.extensions = after.extensions;
  if (!same(base.avatars, current.avatars)) changes.avatars = current.avatars;
  if (base.avatarId !== current.avatarId) changes.avatarId = current.avatarId;
  return changes;
}

/** Three-way merge. A pending slider value wins even when it was changed back
 * to the old value while a Pi tool was running. Unrelated remote edits survive. */
export function rebase(
  base: PersistedState,
  local: PersistedState,
  remote: PersistedState,
  pending: Partial<GeneralConfig>,
): PersistedState {
  const edits = changesSince(base, local);
  const settings = local.settings;
  const general = { ...remote.settings.general, ...edits.general, ...pending };
  const extensions = mergeExtensionChanges(base.settings.extensions, settings.extensions, remote.settings.extensions);
  const avatars = edits.avatars || same(local.avatars, remote.avatars) ? local.avatars : remote.avatars;
  const avatarId = edits.avatarId ?? remote.avatarId;
  const next = {
    general: same(general, settings.general) ? settings.general : general,
    llm: edits.llm || same(settings.llm, remote.settings.llm) ? settings.llm : remote.settings.llm,
    tts: edits.tts || same(settings.tts, remote.settings.tts) ? settings.tts : remote.settings.tts,
    extensions: same(settings.extensions, extensions) ? settings.extensions : extensions,
  };
  const unchanged = next.general === settings.general && next.llm === settings.llm
    && next.tts === settings.tts && next.extensions === settings.extensions;
  if (unchanged && avatars === local.avatars && avatarId === local.avatarId) return local;
  return {
    settings: unchanged ? settings : next,
    avatars,
    avatarId: avatars.some(avatar => avatar.id === avatarId) ? avatarId : DEFAULT_AVATAR,
  };
}
