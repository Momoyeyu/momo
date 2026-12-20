import { command } from "../../../contracts/commands";
import type { MinecraftDecisionWake } from "../../../contracts/runtime";
import { apiJson, jsonBody } from "./http";
import { meetingIdentity } from "./meetingClient";
import { useSyncExternalStore } from "react";
export type GameSession = {
  id: string;
  pid: number;
  world: string;
  account: string;
  playerName: string;
  worldName?: string;
  ready: boolean;
};
export type GameTask = {
  taskId: string;
  skill: string;
  state: "queued" | "running" | "paused" | "succeeded" | "failed" | "cancelled";
  reason: string;
  progress?: { skill?: string; action?: { skill?: string } };
};
export type GoalEvidence = {
  taskId: string;
  skill: string;
  partial: boolean;
  gains?: { item: string; count: number }[];
  placed?: { block: string; count: number }[];
  mined?: { block: string; count: number }[];
  defeated?: number;
};
export type GameStatus = {
  active: boolean;
  mode?: "window" | "fabric";
  windowTitle?: string;
  sessionId?: string | null;
  generation: number;
  permissions?: string[];
  paused: boolean;
  autonomous: boolean;
  decisionNeeded: boolean;
  decisionDelayMs?: number;
  wakeRevision?: number;
  tasks: GameTask[];
  goal: { title: string; status: string; next?: string } | null;
  goalEvidence?: GoalEvidence[];
};
const STATUS_TIMEOUT_MS = 5000;
type StatusRead = {
  controller: AbortController;
  promise: Promise<GameStatus>;
  readers: number;
};
let snapshot: GameStatus | null = null,
  pending: StatusRead | null = null,
  last = 0;
let sequence = 0;
const listeners = new Set<() => void>();
export const subscribeMinecraft = (fn: () => void) => {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
};
export const minecraftSnapshot = () => snapshot;
/** Native notifications carry no game data or authority. Web and older shells use status polling. */
export function subscribeMinecraftDecisions(listener: (hint: MinecraftDecisionWake) => void) {
  let latest: MinecraftDecisionWake | undefined;
  try {
    return (
      window.momoDesktop?.onMinecraftDecision?.((hint) => {
        if (
          !Number.isSafeInteger(hint?.generation) ||
          hint.generation < 0 ||
          !Number.isSafeInteger(hint.revision) ||
          hint.revision < 1 ||
          (snapshot && snapshot.generation > hint.generation) ||
          (latest &&
            (latest.generation > hint.generation ||
              (latest.generation === hint.generation && latest.revision >= hint.revision)))
        )
          return;
        latest = hint;
        listener(hint);
      }) ?? (() => {})
    );
  } catch {
    return () => {}; // A disconnect during preload registration must leave polling intact.
  }
}
export const gameWindowActive = () => snapshot?.active === true && snapshot.mode === "window";
export const useGameWindowActive = () =>
  useSyncExternalStore(subscribeMinecraft, gameWindowActive, () => false);
const controlGeneration = () =>
  snapshot?.active && snapshot.mode !== "window" && snapshot.permissions?.includes("game.modify")
    ? snapshot.generation : null;
export const useMinecraftControlGeneration = () =>
  useSyncExternalStore(subscribeMinecraft, controlGeneration, () => null);

// Bound the wait even if a stalled transport ignores its abort signal.
function waitForStatus(response: Promise<GameStatus>, signal: AbortSignal, cancel?: () => void) {
  return new Promise<GameStatus>((resolve, reject) => {
    const abort = () => {
      cancel?.();
      reject(signal.reason);
    };
    signal.addEventListener("abort", abort, { once: true });
    response.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

function startStatusRead(): StatusRead {
  const version = ++sequence;
  const controller = new AbortController();
  const { signal } = controller;
  const timeout = setTimeout(() => {
    controller.abort(new DOMException("Minecraft status timed out", "TimeoutError"));
  }, STATUS_TIMEOUT_MS);
  const promise = waitForStatus(apiJson<GameStatus>(command("minecraft.status"), { signal }), signal)
    .then((value) => {
      signal.throwIfAborted();
      if (version === sequence) {
        snapshot = value;
        last = Date.now();
        listeners.forEach((fn) => fn());
      }
      return value;
    })
    .finally(() => {
      clearTimeout(timeout);
      if (version === sequence) pending = null;
    });
  return { controller, promise, readers: 0 };
}

export function readMinecraftStatus(force = false, signal?: AbortSignal): Promise<GameStatus> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  if (force || !pending || pending.controller.signal.aborted) {
    if (!force && snapshot && Date.now() - last < 750) return Promise.resolve(snapshot);
    pending = startStatusRead();
  }
  const read = pending;
  read.readers++;
  if (!signal) return read.promise;
  // The panel and the decision watcher can be waiting for the same GET.
  return waitForStatus(read.promise, signal, () => {
    if (--read.readers === 0) read.controller.abort();
  });
}

/** Keep the stop control current when the player closes the panel or stops sharing in chat. */
export function watchSharedGameWindow() {
  const controller = new AbortController();
  const refresh = () => {
    if (!gameWindowActive()) return;
    // The open panel may have just refreshed the same state.
    const remaining = 3000 - (Date.now() - last);
    if (remaining > 0) {
      timer = setTimeout(refresh, remaining);
      return;
    }
    void readMinecraftStatus(false, controller.signal).catch(() => {}).finally(() => {
      if (!controller.signal.aborted && gameWindowActive()) timer = setTimeout(refresh, 3000);
    });
  };
  let timer = setTimeout(refresh, 3000);
  return () => { clearTimeout(timer); controller.abort(); };
}

export function readMinecraftSessions(signal?: AbortSignal) {
  return apiJson<{ sessions: GameSession[] }>(command("minecraft.sessions"), { signal });
}

export function attachMinecraft(session: GameSession, gameplay: boolean) {
  return apiJson(
    command("minecraft.attach"),
    jsonBody({
      ...meetingIdentity(),
      sessionId: session.id,
      world: session.world,
      account: session.account,
      permissions: ["game.observe", ...(gameplay ? ["game.chat", "game.move", "game.modify"] : [])],
    }),
  );
}

export function installMinecraftCompanion(instancePath: string) {
  return apiJson(command("minecraft.install"), jsonBody({ instancePath: instancePath.trim() }));
}

export function controlMinecraftTask(generation: number, action: "pause" | "resume") {
  return apiJson(command("minecraft.tasks"), jsonBody({ ...meetingIdentity(), generation, action }));
}

export function stopMinecraft() {
  return apiJson(command("minecraft.stop"), jsonBody({}));
}
