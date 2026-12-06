import { DesktopChannel, type PermissionGuideView } from "../contracts.ts";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import {
  escortPosition,
  escortPreferredWidth,
} from "./permission-guide-placement.ts";
import {
  app,
  BrowserWindow,
  type IpcMainEvent,
  nativeImage,
  screen,
  shell,
} from "electron";
import type { Rectangle } from "electron";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  momoAppBundle,
  permissionGuideCopy,
  permissionSettingsUrl,
} from "./permission-guide-config.ts";

const run = promisify(execFile);
async function settingsFrame(): Promise<Rectangle | undefined> {
  if (!app.isPackaged) return;
  try {
    const file = path.join(
      process.resourcesPath,
      "helpers/momo-permission-settings-frame",
    );
    const { stdout } = await run(file, [], { timeout: 550, maxBuffer: 256 });
    const [x, y, width, height] = JSON.parse(stdout);
    if (
      [x, y, width, height].every(Number.isSafeInteger) &&
      width > 0 &&
      height > 0
    )
      return { x, y, width, height };
  } catch {
    /* System Settings can still be launching. */
  }
}

export function createPermissionGuide(owner: BrowserWindow) {
  let active:
    | { window: BrowserWindow; wasVisible: boolean; throttled: boolean }
    | undefined;

  function restore(session: NonNullable<typeof active>, notify: boolean) {
    if (owner.isDestroyed() || owner.webContents.isDestroyed()) return;
    owner.webContents.setBackgroundThrottling(session.throttled);
    if (notify) owner.webContents.send(DesktopChannel.PermissionGuideClosed);
    if (session.wasVisible) {
      owner.show();
      owner.focus();
    }
  }

  function close() {
    const guide = active;
    active = undefined;
    if (guide) {
      guide.window.destroy();
      restore(guide, false);
    }
  }

  owner.once("closed", close);
  owner.webContents.on("render-process-gone", close);
  owner.webContents.on("did-start-navigation", (details) => {
    if (details.isMainFrame && !details.isSameDocument) close();
  });

  return {
    close,
    setGranted(value: unknown) {
      if (typeof value !== "boolean") throw Error("Invalid permission status");
      if (value === true) active?.window.destroy();
    },
    async open(kind: unknown, value: unknown): Promise<void> {
      if (process.platform !== "darwin") {
        throw Error("System permission setup is unavailable");
      }
      const settingsUrl = permissionSettingsUrl(kind);
      const copy = permissionGuideCopy(value);
      close();

      const height = 132;
      const area = screen.getDisplayMatching(owner.getBounds()).workArea;
      const width = Math.min(escortPreferredWidth, area.width);
      const guide = new BrowserWindow({
        width,
        height,
        x: Math.max(area.x, area.x + area.width - width - 24),
        y: Math.max(area.y, area.y + area.height - height - 24),
        show: false,
        frame: false,
        transparent: true,
        backgroundColor: "#00000000",
        title: copy.title,
        alwaysOnTop: true,
        acceptFirstMouse: true,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        resizable: false,
        skipTaskbar: true,
        webPreferences: {
          preload: path.join(__dirname, "../preload/permission-guide.js"),
          partition: "momo-permission-guide",
          contextIsolation: true,
          sandbox: true,
          nodeIntegration: false,
        },
      });
      // Follow a change of desktop without changing the owning app's Dock state.
      guide.setVisibleOnAllWorkspaces(true, { skipTransformProcessType: true });
      const session = {
        window: guide,
        wasVisible: owner.isVisible(),
        throttled: owner.webContents.getBackgroundThrottling(),
      };
      active = session;
      guide.on("closed", () => {
        if (active !== session) return;
        active = undefined;
        restore(session, true);
      });

      const contents = guide.webContents;
      const document = path.join(
        app.getAppPath(),
        "desktop/permission-guide/index.html",
      );
      const documentUrl = pathToFileURL(document).href;
      contents.on("will-frame-navigate", (event) => event.preventDefault());
      contents.setWindowOpenHandler(() => ({ action: "deny" }));
      contents.session.setPermissionCheckHandler(() => false);
      contents.session.setPermissionRequestHandler(
        (_contents, _permission, respond) => respond(false),
      );
      contents.once("render-process-gone", () => {
        if (!guide.isDestroyed()) guide.destroy();
      });

      const bundle = momoAppBundle(
        app.isPackaged,
        process.execPath,
        process.resourcesPath,
      );
      const listen = (channel: string, action: () => void) =>
        contents.ipc.on(channel, (event: IpcMainEvent, ...args: unknown[]) => {
          if (
            active === session &&
            args.length === 0 &&
            event.sender === contents &&
            event.senderFrame === contents.mainFrame &&
            event.senderFrame.url === documentUrl
          )
            action();
        });

      try {
        const [icon] = await Promise.all([
          bundle
            ? readFile(path.join(app.getAppPath(), "desktop/assets/icon.png"))
                .then((bytes) =>
                  nativeImage.createFromBuffer(bytes).resize({ width: 96 }),
                )
                .catch(() => app.getFileIcon(bundle, { size: "normal" }))
            : undefined,
          guide.loadURL(documentUrl),
        ]);
        if (active !== session) return;
        const canDrag = Boolean(bundle && icon && !icon.isEmpty());
        listen(DesktopChannel.PermissionGuideDrag, () => {
          if (bundle && icon && canDrag) {
            contents.startDrag({ file: bundle, icon });
          }
        });
        listen(DesktopChannel.PermissionGuideReveal, () => {
          if (bundle) shell.showItemInFolder(bundle);
        });
        listen(DesktopChannel.PermissionGuideDismiss, () => guide.destroy());
        owner.webContents.setBackgroundThrottling(false);
        if (session.wasVisible) owner.hide();
        await shell.openExternal(settingsUrl);
        let settings: Rectangle | undefined;
        for (
          let attempt = 0;
          attempt < 18 && active === session && !settings;
          attempt++
        ) {
          settings = await settingsFrame();
          if (!settings && app.isPackaged) await delay(120);
          if (!app.isPackaged) break;
        }
        if (active !== session) return;
        if (!settings && app.isPackaged)
          throw Error("System Settings window unavailable");
        const position = settings
          ? escortPosition(
              settings,
              screen.getDisplayMatching(settings).workArea,
              height,
            )
          : {
              x: guide.getBounds().x,
              y: guide.getBounds().y,
              width,
              arrow: "up" as const,
            };
        guide.setBounds({
          x: position.x,
          y: position.y,
          width: position.width,
          height,
        });
        const view: PermissionGuideView = {
          copy,
          canDrag,
          icon: canDrag ? icon?.toDataURL() : undefined,
          arrow: position.arrow,
        };
        contents.send(DesktopChannel.PermissionGuideInit, view);
        guide.showInactive();
      } catch (error) {
        if (active !== session) return;
        close();
        throw error;
      }
    },
  };
}
