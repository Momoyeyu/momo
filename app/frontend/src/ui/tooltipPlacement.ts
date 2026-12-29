type Edges = Pick<DOMRect, "top" | "bottom" | "left" | "right">;
type Size = Pick<DOMRect, "width" | "height">;
type Space = {top: number; bottom: number};

const margin = 8;
const bridgeWidth = 14; // controls.css includes the gap between a toolbar key and its help.
const minDetailWidth = 120;
const clamp = (n: number, low: number, high: number) => Math.max(low, Math.min(n, high));

function exclude(spaces: Space[], target: Space) {
  return spaces.flatMap(space => {
    if (target.top >= space.bottom || target.bottom <= space.top) return [space];
    return [
      {top:space.top, bottom:target.top - margin},
      {top:target.bottom + margin, bottom:space.bottom},
    ].filter(part => part.bottom > part.top);
  });
}

/** Reserve the handoff button before choosing where the explanation fits.
 * If both sides are short, the text scrolls inside the larger free area.
 * No pointer target (including the transparent bridge) may cover the stop. */
export function placePetHelp({
  x, y, card, bounds, stop, row, interactive,
}: {
  x: number; y: number; card: Size; bounds: Edges; stop?: Edges; row?: Edges; interactive: boolean;
}) {
  const intersects = (rect: Edges) => x < rect.right && x + card.width + (interactive ? bridgeWidth : 0) > rect.left;
  let spaces: Space[] = [{top:bounds.top + margin, bottom:bounds.bottom - margin}];
  if (stop && intersects(stop)) spaces = exclude(spaces, stop);
  if (row && intersects(row)) {
    const besideRow = exclude(spaces, row);
    if (besideRow.length) spaces = besideRow;
  }
  // Prefer a full explanation. Break ties by distance from the trigger.
  let best = {top:bounds.top, height:0};
  for (const space of spaces) {
    const height = Math.min(card.height, space.bottom - space.top);
    const top = clamp(y, space.top, space.bottom - height);
    if (height > best.height || (height === best.height && Math.abs(top - y) < Math.abs(best.top - y))) {
      best = {top, height};
    }
  }
  return best;
}

export function positionTooltip(el: HTMLElement, anchor: HTMLElement, interactive: boolean) {
  // In pet mode the panel can occupy its own column outside the portrait stage.
  const panel = anchor.closest('[data-pet-interactive][role="dialog"]')?.getBoundingClientRect();
  const rail = !panel && anchor.closest(".chat-toolbar");
  const pet = document.documentElement.classList.contains("desktop-pet");
  const stage = document.querySelector(".app-stage")?.getBoundingClientRect();
  const viewport = {left:0, top:0, right:innerWidth, bottom:innerHeight, width:innerWidth};
  const bounds = panel ? {...viewport, left:panel.left, right:panel.right, width:panel.width} : stage ?? viewport;
  const a = anchor.getBoundingClientRect();
  // A multi-column toolbar has keys to the left of the trigger. Anchor at
  // the edge of the whole grid and keep the hit bridge off the first key.
  const keys = pet && rail ? anchor.closest(".tb-side")?.getBoundingClientRect() : undefined;
  const sideRoom = (keys?.left ?? a.left) - bounds.left - margin - bridgeWidth;
  const room = keys && interactive && sideRoom >= minDetailWidth ? sideRoom : 262;
  el.style.maxWidth = `${Math.min(262, room, bounds.width - (panel ? 0 : margin * 2))}px`;
  el.style.maxHeight = "";
  el.style.overflowY = "";
  const card = el.getBoundingClientRect();
  const {width, height} = card;

  const row = anchor.closest(".opt-row, .pet-window-follow")?.getBoundingClientRect();
  const field = anchor.matches("button.hint, [data-tip-on-activate]");
  const preferred = panel ?? (field && row ? row : a);
  const hasSpace = preferred.top - bounds.top >= height + 16 || bounds.bottom - preferred.bottom >= height + 16;
  const gap = panel && row && preferred.top < height + margin * 2
    ? row : hasSpace ? preferred : a;
  const above = gap.top - height - margin, below = gap.bottom + margin;
  // If a tall row needs the label as its anchor, its multiline editor is
  // directly below the label. Use the free space above the question mark.
  const overEditor = !hasSpace && field && anchor.closest(".opt-row")?.querySelector("textarea");
  const preferBelow = anchor.classList.contains("tip-b") && !overEditor;
  const top = preferBelow
    ? (below + height <= bounds.bottom - margin ? below : above)
    : (above >= bounds.top + margin ? above : below);
  const left = keys ? keys.left - width - bridgeWidth : rail ? a.left - width - 12 : anchor.classList.contains("tip-l") ? a.left
    : anchor.classList.contains("tip-r") ? a.right - width : a.left + (a.width - width) / 2;
  const x = panel ? panel.left + (panel.width - width) / 2
    : clamp(left, bounds.left + margin, bounds.right - width - margin);
  let y = clamp(rail ? a.top + (a.height - height) / 2 : top, bounds.top + margin, bounds.bottom - height - margin);
  if (pet) {
    const stop = document.querySelector(".desktop-pet-controls .pet-interrupt")?.getBoundingClientRect();
    const fit = placePetHelp({x, y, card, bounds, stop, row:field ? row : keys, interactive});
    y = fit.top;
    if (fit.height < height) {
      el.style.maxHeight = `${fit.height}px`;
      el.style.overflowY = "auto";
    }
  }
  el.style.left = `${x}px`;
  el.style.top = `${y}px`;
  el.dataset.side = rail ? "left" : y >= a.bottom ? "bottom" : "top";
  el.style.visibility = "visible";
}
