import type { IpcMain, IpcMainInvokeEvent, WebContents } from "electron";
import { DesktopChannel, type DesktopRequests } from "../contracts.ts";
import { trustedFrame } from "./security.ts";

type Command = keyof DesktopRequests;
type Handler<K extends Command> = (
  ...args: unknown[]
) => Awaited<ReturnType<DesktopRequests[K]>> | ReturnType<DesktopRequests[K]>;
type Endpoint = Pick<WebContents, "id" | "mainFrame">;

/** Bind capabilities to the same live main frame throughout window recovery. */
export function desktopIpc(
  ipc: Pick<IpcMain, "handle">,
  owner: () => Endpoint | undefined,
) {
  return function register<K extends Command>(
    channel: K,
    arity: Parameters<DesktopRequests[K]>["length"],
    handler: Handler<K>,
  ) {
    ipc.handle(channel, (event: IpcMainInvokeEvent, ...args: unknown[]) => {
      const contents = owner();
      if (
        !contents ||
        args.length !== arity ||
        !trustedFrame(
          event.sender.id,
          contents.id,
          event.senderFrame?.url ?? "",
          event.senderFrame === contents.mainFrame,
        )
      ) {
        throw Error(
          channel === DesktopChannel.GetRuntime
            ? "Runtime access denied"
            : "Window access denied",
        );
      }
      return handler(...args);
    });
  };
}
