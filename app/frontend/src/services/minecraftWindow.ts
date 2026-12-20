import { command } from "../../../contracts/commands";
import { clearPermissionRequest, permissionRequestSnapshot, withDesktopPermissions } from "./desktopPermissionGate";
import { gameWindowAvailable } from "./extensionActivities";
import { apiJson, jsonBody } from "./http";
import { meetingIdentity, meetingSnapshot } from "./meetingClient";
import { gameWindowActive, minecraftSnapshot } from "./minecraftClient";

// The host binds the opaque selection to this window instance. Keep it in memory only.
export type GameWindow = { windowId: number; ownerPid: number; name: string; title: string; selection: string };
export const gameWindowId = (target: GameWindow) => `window-${target.windowId}-${target.ownerPid}`;

type Request =
  | { operation: "targets"; receive: (targets: GameWindow[]) => void }
  | { operation: "observe" | "control"; target: GameWindow };

const scope = { plugin: "computer", purpose: "minecraft" };
let starting = false;
export const gameWindowInUse = () => starting || gameWindowActive();

function validTarget(target: GameWindow) {
  return Number.isSafeInteger(target?.windowId) && target.windowId > 0 &&
    Number.isSafeInteger(target.ownerPid) && target.ownerPid > 0 &&
    typeof target.selection === "string" && !!target.selection &&
    typeof target.name === "string" && typeof target.title === "string" &&
    !!(target.title.trim() || target.name.trim());
}

/** Only a player click may start discovery or share an explicitly selected window. */
export async function requestGameWindow(
  request: Request,
  signal: AbortSignal,
  resume: (perform: () => Promise<void>) => Promise<void>,
) {
  const owner = meetingIdentity();
  const check = () => {
    signal.throwIfAborted();
    const current = meetingIdentity();
    if (!owner || owner.leaseId !== current?.leaseId || owner.clientId !== current.clientId ||
        !gameWindowAvailable() || meetingSnapshot().attention.focus || starting || minecraftSnapshot()?.active) {
      throw new Error("Minecraft window selection is no longer current");
    }
  };
  check();
  const perform = async () => {
    check();
    if (request.operation === "targets") {
      const result = await apiJson<{ targets: GameWindow[] }>(command("native.targets"), {
        ...jsonBody(scope), signal,
      });
      check();
      request.receive(result.targets.filter(validTarget));
      return;
    }
    if (!validTarget(request.target)) throw new Error("Invalid game window");
    const { windowId, ownerPid, selection } = request.target;
    starting = true;
    try {
      await apiJson(command("native.start"), jsonBody({
        ...owner, ...scope, windowId, ownerPid, selection,
        permissions: request.operation === "control" ? ["observe", "interact"] : ["observe"],
      }));
    } finally {
      starting = false;
    }
  };
  const continueAction = () => resume(perform);
  signal.addEventListener("abort", () => {
    const pending = permissionRequestSnapshot();
    if (pending?.continueAction === continueAction) clearPermissionRequest(pending);
  }, { once: true });
  return withDesktopPermissions(request.operation, perform, continueAction, signal);
}

export function stopGameWindow(generation: number) {
  return apiJson(command("native.stop"), jsonBody({ purpose: "minecraft", generation }));
}
