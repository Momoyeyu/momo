import { command } from "../../../contracts/commands";
import { useSyncExternalStore } from "react";
import { apiJson, jsonBody } from "./http";
import type { LlmConfig } from "../lib/types";
import { getState, pausePersistence, update } from "../lib/store";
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
interface Snapshot {
  data: IntroState | null;
  failed: boolean;
  busy: boolean;
  error: boolean;
}
let current: Snapshot = {
  data: null,
  failed: false,
  busy: false,
  error: false,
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
  const version = ++serial;
  try {
    const data = await apiJson<IntroState>(command("intro.snapshot"));
    if (version === serial) emit({ data, failed: false });
  } catch {
    if (version === serial) emit({ failed: true });
  }
}
export function introRestricted() {
  return current.data?.phase !== "completed";
}
type Step =
  | "language"
  | "verify"
  | "finish"
  | "speech"
  | "memory"
  | "acknowledge";
async function action(path: Step, body: unknown) {
  serial++;
  emit({ busy: true, error: false });
  try {
    const data = await apiJson<IntroState>(
      command(`intro.${path}`),
      jsonBody(body),
    );
    emit({ data, failed: false });
    return data;
  } catch (error) {
    emit({ error: true });
    throw error;
  } finally {
    emit({ busy: false });
  }
}
export async function confirmIntroLanguage() {
  update({
    settings: {
      ...getState().settings,
      general: { ...getState().settings.general, chatLang: "auto" },
    },
  });
  const resume = await pausePersistence();
  try {
    return await action("language", { lang: getState().settings.general.lang });
  } finally {
    resume();
  }
}
export async function verifyIntro(candidate?: LlmConfig) {
  const resume = await pausePersistence();
  try {
    const result = await action("verify", candidate ?? getState().settings.llm);
    if (candidate)
      update({ settings: { ...getState().settings, llm: candidate } });
    return result;
  } finally {
    resume();
  }
}
export const finishIntro = () => action("finish", {});

export const completeIntroTts = () => action("speech", {});
export const confirmIntroMemory = () => action("memory", {});
export const acknowledgeIntro = () => action("acknowledge", {});
