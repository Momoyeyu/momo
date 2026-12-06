import { ipcRenderer } from "electron";
import { DesktopChannel, type PermissionGuideView } from "../contracts.ts";

window.addEventListener("DOMContentLoaded", () => {
  const title = document.querySelector<HTMLHeadingElement>("#title")!;
  const instructions =
    document.querySelector<HTMLParagraphElement>("#instructions")!;
  const tile = document.querySelector<HTMLButtonElement>("#tile")!;
  const label = document.querySelector<HTMLSpanElement>("#tile-label")!;
  const icon = document.querySelector<HTMLImageElement>("#icon")!;
  const close = document.querySelector<HTMLButtonElement>("#close")!;
  let dragged = false;

  ipcRenderer.once(
    DesktopChannel.PermissionGuideInit,
    (_event, view: PermissionGuideView) => {
      const { copy } = view;
      title.textContent = copy.title;
      instructions.textContent = copy.instructions;
      label.textContent = copy.dragLabel;
      tile.setAttribute("aria-label", copy.instructions);
      close.setAttribute("aria-label", copy.closeLabel);
      if (view.icon) icon.src = view.icon;
      tile.hidden = !view.canDrag;
      document.body.dataset.arrow = view.arrow;
      document.body.hidden = false;
    },
  );
  tile.addEventListener("pointerdown", () => {
    dragged = false;
  });
  tile.addEventListener("dragstart", (event) => {
    event.preventDefault();
    if (!event.isTrusted || tile.hidden) return;
    dragged = true;
    ipcRenderer.send(DesktopChannel.PermissionGuideDrag);
  });
  tile.addEventListener("click", (event) => {
    if (event.isTrusted && (!dragged || event.detail === 0))
      ipcRenderer.send(DesktopChannel.PermissionGuideReveal);
  });
  close.addEventListener("click", (event) => {
    if (event.isTrusted)
      ipcRenderer.send(DesktopChannel.PermissionGuideDismiss);
  });
  window.addEventListener("keydown", (event) => {
    if (event.isTrusted && event.key === "Escape")
      ipcRenderer.send(DesktopChannel.PermissionGuideDismiss);
  });
});
