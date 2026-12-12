import { command } from "../../../contracts/commands";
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
  sessionId?: string | null;
  generation: number;
  permissions?: string[];
  paused: boolean;
  autonomous: boolean;
  decisionNeeded: boolean;
  tasks: GameTask[];
  goal: { title: string; status: string; next?: string } | null;
  goalEvidence?: GoalEvidence[];
};
let snapshot: GameStatus | null = null,
  pending: Promise<GameStatus> | null = null,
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
const controlGeneration = () =>
  snapshot?.active && snapshot.permissions?.includes("game.modify") ? snapshot.generation : null;
export const useMinecraftControlGeneration = () =>
  useSyncExternalStore(subscribeMinecraft, controlGeneration, () => null);
export function readMinecraftStatus(force = false): Promise<GameStatus> {
  if (!force && pending) return pending;
  if (!force && snapshot && Date.now() - last < 750) return Promise.resolve(snapshot);
  const version = ++sequence;
  pending = apiJson<GameStatus>(command("minecraft.status"))
    .then((value) => {
      if (version === sequence) {
        snapshot = value;
        last = Date.now();
        listeners.forEach((fn) => fn());
      }
      return value;
    })
    .finally(() => {
      if (version === sequence) pending = null;
    });
  return pending;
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
