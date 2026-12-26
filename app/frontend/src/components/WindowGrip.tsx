import type { PointerEvent } from "react";

// Tauri handles the native drag, including crossing displays and double-click
// zoom. WKWebView can deliver a short release before AppKit starts the drag.
// Only finish it if the pointer travelled but the window did not follow.
function begin(event: PointerEvent<HTMLDivElement>) {
  const finish = window.momoDesktop?.finishTitleDrag;
  if (!finish || !event.isTrusted || event.button !== 0 || !event.isPrimary)
    return;
  const { pointerId, screenX, screenY, clientX, clientY } = event;
  const session = new AbortController();
  const options = { capture: true, signal: session.signal };
  const cancel = () => session.abort();
  window.addEventListener("blur", cancel, options);
  window.addEventListener("resize", cancel, options);
  window.addEventListener("pointerdown", cancel, options);
  window.addEventListener("pointercancel", cancel, options);
  window.addEventListener(
    "pointerup",
    (up) => {
      if (up.pointerId !== pointerId) return;
      cancel();
      const dx = up.screenX - screenX;
      const dy = up.screenY - screenY;
      if (!up.isTrusted || Math.hypot(dx, dy) < 4) return;
      if (
        Math.abs(dx - (up.clientX - clientX)) > 1 ||
        Math.abs(dy - (up.clientY - clientY)) > 1
      )
        return;
      void finish(dx, dy).catch(() => {});
    },
    options,
  );
}

export default function WindowGrip() {
  return (
    <div
      className="desktop-window-grip"
      data-tauri-drag-region="true"
      onPointerDown={begin}
    />
  );
}
