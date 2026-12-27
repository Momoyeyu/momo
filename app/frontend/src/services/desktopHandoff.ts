import type { DesktopHandoff } from "../../../contracts/runtime";
import { claimDesktopHandoff, currentDesktopVisit, subscribeDesktopVisit } from "./desktopPresence";

let interrupt: (() => void) | undefined;

/** A button, a native return, and the physical shortcut may race each other. */
export function takeBackDesktop(visit = currentDesktopVisit()) {
  if (!visit || !claimDesktopHandoff(visit)) return;
  interrupt?.();
  // Do not wait behind WebView uploads. A duplicate from the core is harmless.
  void window.momoDesktop?.handBack?.(visit).catch(() => {});
}

/** In-app fallback when macOS doesn't allow background Escape checks. */
export function bindDesktopHandoff(stop: () => void) {
  const bridge = window.momoDesktop;
  if (!bridge) return;
  interrupt = stop;
  const unwatch = bridge.onDesktopHandoff?.((visit: DesktopHandoff) => {
    if (visit && claimDesktopHandoff(visit)) stop();
  });
  let first: number | undefined;
  let held = false;
  const reset = () => { first = undefined; held = false; };
  const key = (event: KeyboardEvent) => {
    if (!event.isTrusted || event.key !== "Escape") return;
    if (event.type === "keyup") {
      held = false;
      return;
    }
    if (held || event.repeat) return;
    held = true;
    if (event.altKey || event.ctrlKey || event.shiftKey || event.metaKey || event.isComposing ||
        event.getModifierState("Fn")) {
      first = undefined;
      return;
    }
    if (first !== undefined && event.timeStamp >= first && event.timeStamp - first <= 1000)
      takeBackDesktop();
    else first = event.timeStamp;
  };
  const detach = () => {
    reset();
    window.removeEventListener("keydown", key, true);
    window.removeEventListener("keyup", key, true);
    window.removeEventListener("blur", reset);
  };
  let attached: DesktopHandoff | undefined;
  const update = () => {
    const visit = currentDesktopVisit();
    // Preference acknowledgements share this subscription, but they must
    // not erase the first Escape on a still-valid desktop grant.
    if (attached === visit) return;
    attached = visit;
    detach();
    if (!visit) return;
    window.addEventListener("keydown", key, true);
    window.addEventListener("keyup", key, true);
    window.addEventListener("blur", reset);
  };
  const unsubscribe = subscribeDesktopVisit(update);
  update();
  return () => {
    detach();
    unsubscribe();
    unwatch?.();
    if (interrupt === stop) interrupt = undefined;
  };
}
