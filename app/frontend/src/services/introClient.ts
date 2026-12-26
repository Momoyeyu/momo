import { command } from "../../../contracts/commands";
import { useSyncExternalStore } from "react";
import { apiJson, jsonBody } from "./http";
import type { LlmConfig } from "../lib/types";
import { getState, pausePersistence, refreshSettings, update, updateGeneral } from "../lib/store";
import { probeTts } from "./probe";
export interface IntroState {
  phase:
    | "setup"
    | "tts"
    | "await_boot"
    | "naming"
    | "memory"
    | "return_title"
    | "celebration"
    | "completed";
  memoryId?: string;
  nameMissing?: boolean;
  languageConfirmed: boolean;
  configurationValid: boolean;
  legacy?: boolean;
}
type Step =
  | "language"
  | "verify"
  | "finish"
  | "speech"
  | "memory"
  | "acknowledge";
interface Snapshot {
  data: IntroState | null;
  readFailed: boolean;
  busy: boolean;
  error: "model" | "voice" | "save" | "finish" | null;
}
let current: Snapshot = {
  data: null,
  readFailed: false,
  busy: false,
  error: null,
};
let serial = 0;
const listeners = new Set<() => void>();
const emit = (patch: Partial<Snapshot>) => {
  current = { ...current, ...patch };
  for (const listener of listeners) listener();
};
export const introSnapshot = () => current;
export const subscribeIntro = (fn: () => void) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};
export const useIntro = () =>
  useSyncExternalStore(subscribeIntro, introSnapshot);
export async function refreshIntro() {
  if (current.busy) return;
  const version = ++serial;
  try {
    const data = await apiJson<IntroState>(command("intro.snapshot"), {
      signal: AbortSignal.timeout(8000),
    });
    if (version !== serial) return;
    // A successful model check may have saved a new connection before its
    // response was lost. Boot must not send the old settings back.
    if (current.data?.phase === "setup" && data.phase === "tts" && data.configurationValid) {
      const restored = await refreshSettings();
      if (version !== serial) return;
      if (!restored) {
        emit({ readFailed: true });
        return;
      }
    }
    // A write can succeed even if its receipt never reaches this window.
    // Polling the same step must not dismiss an error the player still needs.
    const advanced =
      data.phase !== current.data?.phase ||
      data.languageConfirmed !== current.data.languageConfirmed ||
      data.memoryId !== current.data.memoryId;
    emit({ data, readFailed: false, error: advanced ? null : current.error });
  } catch {
    if (version === serial) emit({ readFailed: true });
  }
}
export function introRestricted() {
  return current.data?.phase !== "completed";
}
async function action(path: Step, options: { candidate?: LlmConfig; checkVoice?: boolean } = {}) {
  if (current.busy) throw new Error("Introduction step already running");
  serial++;
  emit({ busy: true, error: null });
  let resume: (() => void) | undefined;
  let failure: Snapshot["error"] = "save";
  try {
    if (path === "language") updateGeneral({ chatLang: "auto" });
    if (path === "language" || path === "verify" || options.checkVoice)
      resume = await pausePersistence();
    const { settings } = getState();
    if (options.checkVoice) {
      const result = await probeTts(settings.tts);
      if (!result.ok) {
        emit({ error: "voice" });
        return;
      }
    }
    const body = path === "language" ? { lang: settings.general.lang } :
      path === "verify" ? options.candidate ?? settings.llm : {};
    if (path === "verify") failure = "model";
    if (path === "finish") failure = "finish";
    const data = await apiJson<IntroState>(
      command(`intro.${path}`),
      jsonBody(body),
    );
    if (options.candidate)
      update({ settings: { ...getState().settings, llm: options.candidate } });
    emit({ data, readFailed: false });
    return data;
  } catch (error) {
    emit({ error: failure });
    throw error;
  } finally {
    resume?.();
    emit({ busy: false });
  }
}
export const confirmIntroLanguage = () => action("language");
export const verifyIntro = (candidate?: LlmConfig) => action("verify", { candidate });
export const finishIntro = () => action("finish");
export const completeIntroTts = () => action("speech", { checkVoice: true });
export const skipIntroTts = () => action("speech");
export const confirmIntroMemory = () => action("memory");
export const acknowledgeIntro = () => action("acknowledge");
