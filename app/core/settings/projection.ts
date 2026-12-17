import { DEFAULT_AVATAR, isPortrait } from "../../contracts/portraits.ts";

/** The worker supplies its default document once. No duplicate list of
 * preference defaults belongs in the desktop transport. */
export type SettingsDocument = Record<string, unknown>;

export function isDocument(value: unknown): value is SettingsDocument {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function object(value: unknown): SettingsDocument {
  if (!isDocument(value)) throw Error("Expected a settings object");
  return value;
}

function fillDefaults(
  source: SettingsDocument,
  defaults: SettingsDocument,
): SettingsDocument {
  const result = { ...source };
  for (const [key, fallback] of Object.entries(defaults)) {
    const value = source[key];
    if (value == null) result[key] = fallback;
    else if (isDocument(fallback) && isDocument(value))
      result[key] = fillDefaults(value, fallback);
  }
  return result;
}

/** Only the selected built-in ID survives the old profile format. Leave
 * unrelated fields and sparse documents untouched until the next edit. */
export function profile(source: SettingsDocument): SettingsDocument {
  const invalid = "avatarId" in source && !isPortrait(source.avatarId);
  if (!invalid && !("avatars" in source)) return source;
  const result = { ...source };
  delete result.avatars;
  if (invalid) result.avatarId = DEFAULT_AVATAR;
  return result;
}

/** Matches the standalone web projection, including first-run and old partial profiles. */
export function project(
  raw: SettingsDocument | null,
  defaults: SettingsDocument,
): SettingsDocument {
  if (raw === null) return {};
  const result = fillDefaults(raw, defaults);
  const settings = isDocument(result.settings)
    ? { ...result.settings }
    : { ...object(defaults.settings) };
  const llm = isDocument(settings.llm)
    ? settings.llm
    : object(object(defaults.settings).llm);
  settings.llm = { ...llm, thinking: llm.thinking === true };
  delete settings.asr;
  delete settings.embedding;
  result.settings = settings;
  return profile(result);
}
