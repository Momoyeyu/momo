import { command } from "../../../contracts/commands";
import { useSyncExternalStore } from "react";
import { apiJson, jsonBody } from "./http";
import type { LlmConfig } from "../lib/types";
import {
  getState,
  pausePersistence,
  refreshSettings,
  update,
  updateGeneral,
} from "../lib/store";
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
  | { path: "language" | "finish" | "memory" | "acknowledge" }
  | { path: "verify"; candidate?: LlmConfig }
  | { path: "speech"; checkVoice: boolean };
interface Snapshot {
  data: IntroState | null;
  readFailed: boolean;
  busy: boolean;
  error: "model" | "voice" | "save" | "finish" | "connection" | "timeout" | "serviceBusy" | null;
}
let current: Snapshot = {
  data: null,
  readFailed: false,
  busy: false,
  error: null,
};
let pendingRead: AbortController | undefined;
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
  pendingRead?.abort();
  const read = new AbortController();
  pendingRead = read;
  try {
    const data = await apiJson<IntroState>(command("intro.snapshot"), {
      signal: AbortSignal.any([read.signal, AbortSignal.timeout(8000)]),
    });
    if (read.signal.aborted) return;
    // A successful model check may have saved a new connection before its
    // response was lost. Boot must not send the old settings back.
    if (
      current.data?.phase === "setup" &&
      data.phase === "tts" &&
      data.configurationValid
    ) {
      const restored = await refreshSettings(
        AbortSignal.any([read.signal, AbortSignal.timeout(5000)]),
      );
      if (read.signal.aborted) return;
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
    if (!read.signal.aborted) emit({ readFailed: true });
  } finally {
    if (pendingRead === read) pendingRead = undefined;
  }
}
export function introRestricted() {
  return current.data?.phase !== "completed";
}

function verificationError(error: unknown): NonNullable<Snapshot["error"]> {
  const status = error instanceof Error && "status" in error ? error.status : undefined;
  if (status === 409) return "model";
  if (status === 408 || status === 504) return "timeout";
  if (status === 429 || status === 503) return "serviceBusy";
  return "connection";
}

async function action(step: Step) {
  if (current.busy) throw new Error("Introduction step already running");
  pendingRead?.abort();
  emit({ busy: true, error: null });
  const { path } = step;
  const checkVoice = path === "speech" && step.checkVoice;
  let resume: (() => void) | undefined;
  try {
    if (path === "language") updateGeneral({ chatLang: "auto" });
    if (path === "language" || path === "verify" || checkVoice)
      resume = await pausePersistence();
    const { settings } = getState();
    if (checkVoice) {
      const result = await probeTts(settings.tts);
      if (!result.ok) {
        emit({ error: "voice" });
        return;
      }
    }
    const body =
      path === "language"
        ? { lang: settings.general.lang }
        : path === "verify"
          ? (step.candidate ?? settings.llm)
          : {};
    const data = await apiJson<IntroState>(
      command(`intro.${path}`),
      jsonBody(body),
    );
    if (path === "verify" && step.candidate)
      update({ settings: { ...getState().settings, llm: step.candidate } });
    emit({ data, readFailed: false });
    return data;
  } catch (error) {
    // Only a rejected model check is evidence about the model. A failed
    // settings flush, disconnected window or missing reply is not.
    let failure: Snapshot["error"] = "save";
    if (path === "finish") failure = "finish";
    if (path === "verify" && resume) failure = verificationError(error);
    emit({ error: failure });
    throw error;
  } finally {
    resume?.();
    emit({ busy: false });
  }
}
export const confirmIntroLanguage = () => action({ path: "language" });
export const verifyIntro = (candidate?: LlmConfig) =>
  action({ path: "verify", candidate });
export const finishIntro = () => action({ path: "finish" });
export const completeIntroTts = () =>
  action({ path: "speech", checkVoice: true });
export const skipIntroTts = () => action({ path: "speech", checkVoice: false });
export const confirmIntroMemory = () => action({ path: "memory" });
export const acknowledgeIntro = () => action({ path: "acknowledge" });
