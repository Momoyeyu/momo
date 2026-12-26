import { invoke } from "@tauri-apps/api/core";
import type { PermissionGuideCopy } from "./desktopWindow";

type Guide = { copy: PermissionGuideCopy; arrow: string; canDrag: boolean };
const view = (window as Window & { momoGuide?: Guide }).momoGuide;
if (view) {
  const { copy, arrow, canDrag } = view;
  document.documentElement.lang =
    copy.language === "zh" ? "zh-CN" : copy.language;
  document.title = copy.title;
  document.querySelector("#title")!.textContent = copy.title;
  document.querySelector("#instructions")!.textContent = canDrag
    ? copy.instructions
    : copy.manualInstructions;
  const close = document.querySelector<HTMLButtonElement>("#close")!;
  const tile = document.querySelector<HTMLButtonElement>("#tile")!;
  close.setAttribute("aria-label", copy.closeLabel);
  if (canDrag) {
    document.querySelector("#tile-label")!.textContent = copy.dragLabel;
    document.querySelector<HTMLImageElement>("#icon")!.src = "/app-icon.png";
    tile.title = copy.revealLabel;
    tile.setAttribute("aria-label", `${copy.dragLabel} · ${copy.revealLabel}`);
    tile.setAttribute("aria-describedby", "instructions");
  }
  tile.hidden = !canDrag;
  document.body.dataset.arrow = arrow;
  document.body.hidden = false;
  const send = (action: "dismiss" | "drag" | "reveal") =>
    invoke("guide_control", { action });
  let dragged = false;
  tile.addEventListener("pointerdown", () => {
    dragged = false;
  });
  tile.addEventListener("dragstart", (event) => {
    event.preventDefault();
    if (event.isTrusted && canDrag) {
      dragged = true;
      void send("drag");
    }
  });
  tile.addEventListener("click", (event) => {
    if (canDrag && event.isTrusted && (!dragged || event.detail === 0))
      void send("reveal");
  });
  close.addEventListener("click", (event) => {
    if (event.isTrusted) void send("dismiss");
  });
  window.addEventListener("keydown", (event) => {
    if (event.isTrusted && event.key === "Escape") void send("dismiss");
  });
}
