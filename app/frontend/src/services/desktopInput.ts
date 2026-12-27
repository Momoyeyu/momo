import {confirmedDesktopVisit} from "./desktopPresence";

/** Renderer-local only. Never register a system shortcut or monitor keys in other applications. */
export function supportsPetInputToggle() {
  return !!window.momoDesktop && navigator.platform.startsWith("Mac");
}

export function bindPetInputToggle(toggle: () => boolean, focusEditor: () => void) {
  if (!supportsPetInputToggle()) return;
  let pending: number | undefined;
  const clear = () => {
    if (pending !== undefined) cancelAnimationFrame(pending);
    pending = undefined;
  };
  function available() {
    if (document.hidden || !document.hasFocus()) return false;
    return !Array.from(document.querySelectorAll<HTMLElement>(
      'dialog[open], [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]',
    )).some(node => !node.closest("[inert]") && node.getClientRects().length > 0);
  }
  const press = (event: KeyboardEvent) => {
    if (!event.isTrusted || event.defaultPrevented || event.isComposing ||
        !event.metaKey || event.shiftKey || event.ctrlKey || event.altKey ||
        event.key.toLowerCase() !== "d") return;
    const visit = confirmedDesktopVisit();
    if (!visit || !available()) return;
    event.preventDefault();
    if (event.repeat) return;
    clear();
    if (toggle()) {
      pending = requestAnimationFrame(() => {
        pending = undefined;
        if (visit === confirmedDesktopVisit() && available()) focusEditor();
      });
    }
  };
  window.addEventListener("keydown", press);
  window.addEventListener("blur", clear);
  return () => {
    clear();
    window.removeEventListener("blur", clear);
    window.removeEventListener("keydown", press);
  };
}
