import { app, dialog, ipcMain, screen, type BrowserWindow } from "electron";
import {
  DesktopChannel,
  type RuntimeConnection,
  type WindowState,
} from "../contracts.ts";
import { createPermissionGuide } from "./permission-guide.ts";
import { desktopIpc } from "./ipc.ts";
import { WindowModeController } from "./window-mode.ts";
import { requestSystemPermission } from "./window.ts";

export function configureWindow(
  window: BrowserWindow,
  getRuntime: () => Promise<RuntimeConnection>,
) {
  const permissionGuide = createPermissionGuide(window);
  const publish = (state: WindowState) => {
    if (!window.isDestroyed() && !window.webContents.isCrashed())
      window.webContents.send(DesktopChannel.WindowState, state);
  };
  const modes = new WindowModeController(
    window,
    () => screen.getDisplayMatching(window.getBounds()).workArea,
    publish,
    () => screen.getCursorScreenPoint(),
  );
  if (process.platform === "win32") {
    // Windows has no native fullscreen button on the hidden title bar. Keep
    // the shortcut local to this window and leave the desktop pet alone.
    window.webContents.on("before-input-event", (event, input) => {
      if (modes.toggleFullscreen(input)) event.preventDefault();
    });
  }
  const fullscreenChanged = () => publish(modes.getState());
  window.on("enter-full-screen", fullscreenChanged);
  window.on("leave-full-screen", fullscreenChanged);
  window.once("closed", () => modes.dispose());
  window.webContents.on("did-finish-load", () => modes.recover());

  const handle = desktopIpc(ipcMain, () =>
    window.isDestroyed() ? undefined : window.webContents,
  );
  handle(DesktopChannel.Quit, 0, () => app.quit());
  handle(DesktopChannel.GetRuntime, 0, getRuntime);
  handle(DesktopChannel.GetWindowState, 0, () => modes.getState());
  handle(DesktopChannel.ChooseMinecraftInstance, 0, async () => {
    const result = await dialog.showOpenDialog(window, {
      properties: ["openDirectory"],
    });
    return result.canceled ? null : (result.filePaths[0] ?? null);
  });
  handle(DesktopChannel.RequestSystemPermission, 1, requestSystemPermission);
  handle(DesktopChannel.OpenPermissionGuide, 2, permissionGuide.open);
  handle(DesktopChannel.ClosePermissionGuide, 0, permissionGuide.close);
  handle(
    DesktopChannel.SetPermissionGuideGranted,
    1,
    permissionGuide.setGranted,
  );
  handle(DesktopChannel.SetGameOverlay, 1, (value) =>
    modes.setGameOverlay(value),
  );
  handle(DesktopChannel.SetPetPanel, 1, (value) => modes.setPanel(value));
  handle(DesktopChannel.DragPetWindow, 1, (value) => modes.dragPet(value));
  handle(DesktopChannel.SetPetHitRegions, 1, (value) =>
    modes.setInteractiveRegions(value),
  );
  handle(DesktopChannel.SetWindowMode, 1, (value) => modes.setMode(value));
  handle(DesktopChannel.SetPetClickThrough, 1, (value) =>
    modes.setClickThrough(value),
  );
  return modes;
}
