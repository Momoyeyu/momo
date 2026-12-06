import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  protocol,
  Tray,
  nativeImage,
  screen,
  globalShortcut,
} from "electron";
import { createPetRecovery } from "./pet-recovery.ts";
import { WindowModeController } from "./window-mode.ts";
import { createDialogTexts } from "./dialog-locale.ts";
import type { RuntimeConnection, WindowState } from "../contracts.ts";
import path from "node:path";
import { BackendProcess } from "./backend.ts";
import { resourcePaths } from "./resources.ts";
import { createWindow, requestSystemPermission } from "./window.ts";
import { registerProtocol } from "./protocol.ts";
import { trustedFrame } from "./security.ts";
import { createPermissionGuide } from "./permission-guide.ts";

protocol.registerSchemesAsPrivileged([
  {
    scheme: "momo",
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
      corsEnabled: true,
    },
  },
]);
const dataRoot = process.env.MOMO_DESKTOP_DATA_DIR
  ? path.resolve(process.env.MOMO_DESKTOP_DATA_DIR)
  : path.join(
      app.getPath("appData"),
      app.isPackaged ? "momo" : "momo-development",
    );
app.setPath("userData", dataRoot);
let backend: BackendProcess | undefined;
let window: BrowserWindow | undefined;
let modes: WindowModeController | undefined;
let tray: Tray | undefined;
let quitting = false;
let endpoint = "";
let connection: RuntimeConnection | undefined;
let getTexts = createDialogTexts("en", () => connection);

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", () => {
    modes?.recover();
    if (window?.isMinimized()) window.restore();
    window?.show();
    window?.focus();
  });
  app.on("activate", () => modes?.recover());
  app.on("will-quit", () => {
    globalShortcut.unregisterAll();
    tray?.destroy();
  });
  app.on("window-all-closed", () => app.quit());
  app.on("before-quit", (event) => {
    if (quitting || !backend) return;
    event.preventDefault();
    quitting = true;
    void backend.stop().finally(() => app.quit());
  });
  void app
    .whenReady()
    .then(async () => {
      getTexts = createDialogTexts(app.getLocale(), () => connection);
      Menu.setApplicationMenu(
        Menu.buildFromTemplate([
          { role: "appMenu" },
          { role: "editMenu" },
          { role: "windowMenu" },
        ]),
      );
      const root = app.isPackaged
        ? process.resourcesPath
        : path.join(app.getAppPath(), "resources");
      window = createWindow(getTexts);
      const permissionGuide = createPermissionGuide(window);
      const mainWindow = window;
      const publishWindowState = (state: WindowState) => {
        if (!mainWindow.isDestroyed() && !mainWindow.webContents.isCrashed())
          mainWindow.webContents.send("momo:window-state", state);
      };
      modes = new WindowModeController(
        window,
        () => screen.getDisplayMatching(window!.getBounds()).workArea,
        publishWindowState,
        () => screen.getCursorScreenPoint(),
      );
      const syncFullscreen = () => publishWindowState(modes!.getState());
      window.on("enter-full-screen", syncFullscreen);
      window.on("leave-full-screen", syncFullscreen);
      window.once("closed", () => modes?.dispose());
      for (const [channel, count, handler] of [
        ["momo:get-window-state", 0, () => modes!.getState()],
        [
          "momo:choose-minecraft-instance",
          0,
          async () => {
            const result = await dialog.showOpenDialog(window!, {
              properties: ["openDirectory"],
            });
            return result.canceled ? null : (result.filePaths[0] ?? null);
          },
        ],
        [
          "momo:request-system-permission",
          1,
          (kind: unknown) => requestSystemPermission(kind),
        ],
        ["momo:open-permission-guide", 2, permissionGuide.open],
        ["momo:close-permission-guide", 0, permissionGuide.close],
        ["momo:set-permission-guide-granted", 1, permissionGuide.setGranted],
        [
          "momo:set-game-overlay",
          1,
          (value: unknown) => modes!.setGameOverlay(value),
        ],
        ["momo:set-pet-panel", 1, (value: unknown) => modes!.setPanel(value)],
        ["momo:drag-pet-window", 1, (value: unknown) => modes!.dragPet(value)],
        [
          "momo:set-pet-hit-regions",
          1,
          (value: unknown) => modes!.setInteractiveRegions(value),
        ],
        ["momo:set-window-mode", 1, (value: unknown) => modes!.setMode(value)],
        [
          "momo:set-pet-click-through",
          1,
          (value: unknown) => modes!.setClickThrough(value),
        ],
      ] as const)
        ipcMain.handle(channel, (event, ...args) => {
          if (
            !window ||
            args.length !== count ||
            !trustedFrame(
              event.sender.id,
              window.webContents.id,
              event.senderFrame?.url ?? "",
              event.senderFrame === window.webContents.mainFrame,
            )
          )
            throw Error("Window access denied");
          return handler(args[0], args[1]);
        });
      const icon = nativeImage.createEmpty();
      tray = new Tray(icon);
      tray.setTitle("momo");
      tray.setToolTip("momo");
      const openTrayMenu = () => {
        void getTexts()
          .then((texts) => {
            if (!tray || tray.isDestroyed()) return;
            tray.popUpContextMenu(
              Menu.buildFromTemplate([
                { label: texts.returnToChat, click: () => modes?.recover() },
                {
                  label: texts.disableClickThrough,
                  click: () => modes?.setClickThrough(false),
                },
                { type: "separator" },
                { label: texts.quit, click: () => app.quit() },
              ]),
            );
          })
          .catch(() => console.warn("Desktop menu unavailable"));
      };
      tray.on("click", openTrayMenu);
      tray.on("right-click", openTrayMenu);
      tray.on("double-click", () => modes?.recover());
      if (
        !globalShortcut.register("CommandOrControl+Shift+M", () =>
          modes?.recover(),
        )
      )
        console.warn(
          "Desktop recovery shortcut unavailable; use the momo menu or Dock to return to chat",
        );
      window.webContents.on("did-finish-load", () => modes?.recover());
      registerProtocol(
        path.join(app.getAppPath(), "frontend/dist"),
        () => endpoint,
      );
      ipcMain.handle("momo:get-runtime", async (event, ...args) => {
        if (
          !window ||
          args.length ||
          !trustedFrame(
            event.sender.id,
            window.webContents.id,
            event.senderFrame?.url ?? "",
            event.senderFrame === window.webContents.mainFrame,
          )
        )
          throw new Error("Runtime access denied");
        if (quitting || !connection || !backend)
          throw new Error("Backend unavailable");
        return backend.start();
      });
      const openMainWindow = async () => {
        while (!quitting && !mainWindow.isDestroyed()) {
          try {
            const resources = resourcePaths(root);
            backend = new BackendProcess({
              command: resources.backend,
              dataDir: path.join(dataRoot, "data"),
              resourcesDir: resources.models,
              onFailure: () => {
                if (!quitting && window)
                  void getTexts()
                    .then((texts) =>
                      dialog.showMessageBox(window!, {
                        type: "error",
                        message: texts.stopped,
                        detail: texts.reconnect,
                        buttons: [texts.quit],
                      }),
                    )
                    .then(() => app.quit());
              },
            });
            const runtime = await backend.start();
            if (quitting || mainWindow.isDestroyed()) return;
            endpoint = runtime.baseUrl;
            connection = runtime;
            await getTexts();
            await mainWindow.loadURL("momo://app/index.html");
            return;
          } catch (error) {
            console.error(
              "momo startup failed:",
              error instanceof Error ? error.message : "Unknown startup error",
            );
            await backend?.stop();
            backend = undefined;
            connection = undefined;
            if (quitting || mainWindow.isDestroyed()) return;
            const texts = await getTexts();
            const result = await dialog.showMessageBox({
              type: "error",
              message: texts.failed,
              detail: texts.help,
              buttons: [texts.retry, texts.quit],
              defaultId: 0,
              cancelId: 1,
            });
            if (result.response !== 0) {
              app.quit();
              return;
            }
          }
        }
      };
      const recoverPet = createPetRecovery({
        active: () => !quitting && !mainWindow.isDestroyed(),
        isPet: () => modes?.getState().mode === "pet",
        stop: async () => {
          connection = undefined;
          endpoint = "";
          await backend?.stop();
        },
        reopen: async () => {
          modes?.recover();
          await openMainWindow();
        },
      });
      mainWindow.webContents.on("render-process-gone", (_event, details) => {
        void recoverPet(details.reason).catch(() => {
          console.error(
            "Unable to recover the desktop pet after renderer loss",
          );
          if (!quitting) app.quit();
        });
      });
      await openMainWindow();
    })
    .catch(async (error) => {
      console.error(
        "momo initialization failed:",
        error instanceof Error ? error.message : "Unknown initialization error",
      );
      const texts = await getTexts();
      await dialog.showMessageBox({
        type: "error",
        message: texts.failed,
        detail: texts.help,
        buttons: [texts.quit],
      });
      app.quit();
    });
}
