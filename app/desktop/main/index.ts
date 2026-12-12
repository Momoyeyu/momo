import { app, dialog, Menu, protocol, type BrowserWindow } from "electron";
import path from "node:path";
import { ApplicationProcess } from "./application-process.ts";
import { createDialogTexts } from "./dialog-locale.ts";
import { createPetRecovery } from "./pet-recovery.ts";
import { registerProtocol } from "./protocol.ts";
import { resourcePaths } from "./resources.ts";
import { trustedFrame } from "./security.ts";
import { DesktopRuntime } from "./runtime.ts";
import { installTray } from "./tray.ts";
import type { WindowModeController } from "./window-mode.ts";
import { configureWindow } from "./window-session.ts";
import { createWindow } from "./window.ts";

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

if (!app.requestSingleInstanceLock()) app.quit();
else launch();

function launch() {
  let mainWindow: BrowserWindow | undefined;
  let modes: WindowModeController | undefined;
  let runtime: DesktopRuntime | undefined;
  let quitting = false;
  let readyToQuit = false;
  const active = () => !quitting && !!mainWindow && !mainWindow.isDestroyed();
  let core: ApplicationProcess | undefined;
  const textsFor = (locale: string) =>
    createDialogTexts(locale, () => core?.language);
  let getTexts = textsFor("en");

  app.on("second-instance", () => {
    modes?.recover();
    if (mainWindow?.isMinimized()) mainWindow.restore();
    mainWindow?.show();
    mainWindow?.focus();
  });
  app.on("activate", () => modes?.recover());
  app.on("window-all-closed", () => app.quit());
  app.on("before-quit", (event) => {
    if (readyToQuit || !runtime?.ownsBackend) return;
    event.preventDefault();
    if (quitting) return;
    quitting = true;
    void runtime
      .stop()
      .catch(() => console.error("Unable to stop the desktop backend"))
      .finally(() => {
        readyToQuit = true;
        app.quit();
      });
  });

  void app
    .whenReady()
    .then(async () => {
      getTexts = textsFor(app.getLocale());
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
      const window = createWindow(getTexts);
      mainWindow = window;
      const session = new DesktopRuntime({
        active,
        createBackend(onFailure) {
          const resources = resourcePaths(root);
          core = new ApplicationProcess({
            root,
            command: resources.backend,
            dataDir: path.join(dataRoot, "data"),
            resourcesDir: resources.models,
            onFailure,
          });
          return core;
        },
        loadWindow: () => window.loadURL("momo://app/index.html"),
        async present() {
          await getTexts();
        },
        async retry(error) {
          console.error(
            "momo startup failed:",
            error instanceof Error ? error.message : "Unknown startup error",
          );
          const texts = await getTexts();
          const result = await dialog.showMessageBox({
            type: "error",
            message: texts.failed,
            detail: texts.help,
            buttons: [texts.retry, texts.quit],
            defaultId: 0,
            cancelId: 1,
          });
          if (result.response === 0) return true;
          app.quit();
          return false;
        },
        failed(isCurrent) {
          void getTexts()
            .then((texts) => {
              if (!isCurrent()) return;
              return dialog.showMessageBox(window, {
                type: "error",
                message: texts.stopped,
                detail: texts.reconnect,
                buttons: [texts.quit],
              });
            })
            .finally(() => {
              if (isCurrent()) app.quit();
            });
        },
      });
      runtime = session;
      const windowModes = configureWindow(window, async () => {
        const application = core;
        const contents = window.webContents;
        const frame = contents.mainFrame;
        const info = await session.connect();
        if (
          !application ||
          core !== application ||
          !active() ||
          contents.isDestroyed() ||
          !trustedFrame(
            contents.id,
            window.webContents.id,
            frame.url,
            frame === contents.mainFrame,
          )
        )
          throw Error("Runtime unavailable");
        application.connect(frame);
        return info;
      });
      modes = windowModes;
      app.once("will-quit", installTray(windowModes, getTexts));
      registerProtocol(path.join(app.getAppPath(), "frontend/dist"));

      const recoverPet = createPetRecovery({
        active,
        isPet: () => windowModes.getState().mode === "pet",
        stop: () => session.stop(),
        reopen: async () => {
          windowModes.recover();
          await session.open();
        },
      });
      window.webContents.on("render-process-gone", (_event, details) => {
        void recoverPet(details.reason).catch(() => {
          console.error(
            "Unable to recover the desktop pet after renderer loss",
          );
          if (!quitting) app.quit();
        });
      });
      await session.open();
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
