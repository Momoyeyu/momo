import { app, globalShortcut, Menu, nativeImage, Tray } from "electron";
import type { createDialogTexts } from "./dialog-locale.ts";
import type { WindowModeController } from "./window-mode.ts";

export function installTray(
  modes: WindowModeController,
  getTexts: ReturnType<typeof createDialogTexts>,
) {
  const tray = new Tray(nativeImage.createEmpty());
  tray.setTitle("momo");
  tray.setToolTip("momo");
  const openMenu = () => {
    void getTexts()
      .then((texts) => {
        if (tray.isDestroyed()) return;
        tray.popUpContextMenu(
          Menu.buildFromTemplate([
            { label: texts.returnToChat, click: () => modes.recover() },
            {
              label: texts.disableClickThrough,
              click: () => modes.setClickThrough(false),
            },
            { type: "separator" },
            { label: texts.quit, click: () => app.quit() },
          ]),
        );
      })
      .catch(() => console.warn("Desktop menu unavailable"));
  };
  tray.on("click", openMenu);
  tray.on("right-click", openMenu);
  tray.on("double-click", () => modes.recover());
  const shortcut = "CommandOrControl+Shift+M";
  const registered = globalShortcut.register(shortcut, () => modes.recover());
  if (!registered)
    console.warn(
      "Desktop recovery shortcut unavailable; use the momo menu or Dock to return to chat",
    );
  return () => {
    if (registered) globalShortcut.unregister(shortcut);
    tray.destroy();
  };
}
