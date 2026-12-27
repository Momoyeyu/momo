import { Button as UiButton } from "@momoyeyu/momo-ui";
import { useEffect, useId, useLayoutEffect, useReducer, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { t } from "../i18n";
import "../styles/controls.css";

const hintSelector = "button.hint[data-tip]";
const feedbackSelector = "[data-tip-on-activate]";
const fieldSelector = `${hintSelector},${feedbackSelector}`;
const trigger = (target: EventTarget | null) => target instanceof Element
  ? target.closest<HTMLElement>(".tip[data-tip],button[data-tip]") : null;

/** One transient layer, outside transformed pages and scroll containers. */
export default function TooltipLayer() {
  const id = useId();
  const [expanded, setExpanded] = useState(false);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const bubble = useRef<HTMLDivElement>(null);
  const active = useRef<HTMLElement | null>(null);
  const pinned = useRef<HTMLElement | null>(null);
  const [, refreshContent] = useReducer((version: number) => version + 1, 0);
  const tip = anchor?.dataset.tip;
  const detail = anchor?.dataset.tipDetail;

  useLayoutEffect(() => {
    if (!anchor) return;
    active.current = anchor;
    const hint = anchor.matches(hintSelector);
    if (hint) {
      anchor.setAttribute("aria-expanded", "true");
      anchor.setAttribute("aria-controls", id);
    }
    // A data refresh may remove a control without a blur or pointer event.
    // Watch only its ancestor chain, not the animated contents of the stage.
    const observer = new MutationObserver(records => {
      if (!anchor.isConnected || anchor.closest('[hidden],[inert],[aria-hidden="true"]')) {
        setAnchor(null);
      } else if (records.some(record => record.target === anchor)) {
        refreshContent();
      }
    });
    observer.observe(anchor, {attributes:true, attributeFilter:["data-tip", "data-tip-detail", "hidden", "inert", "aria-hidden"]});
    for (let parent = anchor.parentElement; parent; parent = parent.parentElement) {
      observer.observe(parent, {childList:true, attributes:true, attributeFilter:["hidden", "inert", "aria-hidden"]});
    }
    return () => {
      observer.disconnect();
      active.current = null;
      if (pinned.current === anchor) pinned.current = null;
      if (hint) {
        anchor.setAttribute("aria-expanded", "false");
        anchor.removeAttribute("aria-controls");
      }
    };
  }, [anchor, id]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    // Hover and keyboard focus preview the text. A tap keeps it open until
    // the next activation, an outside interaction or a change of context.
    let focusFrame = 0;
    const inBubble = (target: EventTarget | null) =>
      target instanceof Node && bubble.current?.contains(target);
    const hide = () => {
      clearTimeout(timer);
      cancelAnimationFrame(focusFrame);
      pinned.current = null;
      setAnchor(null);
    };
    const show = (next: HTMLElement) => {
      clearTimeout(timer);
      cancelAnimationFrame(focusFrame);
      setAnchor(next);
    };
    const closeSoon = () => {
      if (pinned.current || inBubble(document.activeElement)) return;
      clearTimeout(timer);
      timer = setTimeout(hide, 300);
    };
    const over = (event: MouseEvent) => {
      if (inBubble(event.target)) {
        clearTimeout(timer);
        return;
      }
      if (pinned.current) return;
      const next = trigger(event.target);
      if (next) show(next);
      else closeSoon();
    };
    const out = (event: MouseEvent) => {
      if (inBubble(event.relatedTarget) || trigger(event.relatedTarget)) return;
      closeSoon();
    };
    const focus = (event: FocusEvent) => {
      clearTimeout(timer);
      const el = trigger(event.target);
      if (inBubble(event.target) || (inBubble(event.relatedTarget) && el === active.current)) return;
      hide();
      if (el?.matches(":focus-visible")) {
        // The browser scrolls the tab stop into view before this frame.
        // Measure there so the focus-induced scroll cannot dismiss the hint.
        focusFrame = requestAnimationFrame(() => {
          if (el.isConnected && el === document.activeElement) show(el);
        });
      }
    };
    const blur = (event: FocusEvent) => {
      if (inBubble(event.target) && event.relatedTarget === active.current) return;
      if (!inBubble(event.relatedTarget)) hide();
    };
    const outside = (event: PointerEvent) => {
      if (inBubble(event.target)) {
        // A tap on the text must not blur the anchor or operate a covered slider.
        if (!active.current?.dataset.tipDetail) event.preventDefault();
        return;
      }
      if (pinned.current && trigger(event.target) !== pinned.current) hide();
    };
    const click = (event: MouseEvent) => {
      if (inBubble(event.target)) return;
      const next = trigger(event.target);
      // An activated probe updates its text in place, even without a new hover.
      if (next?.matches(feedbackSelector)) {
        pinned.current = next;
        show(next);
        return;
      }
      if (!next?.matches(hintSelector) || pinned.current === next) {
        hide();
        return;
      }
      pinned.current = next;
      show(next);
    };
    const key = (event: KeyboardEvent) => {
      const card = bubble.current, source = active.current;
      if (!card || !source || event.isComposing || event.defaultPrevented) return;
      // The toolbar's detail button lives in a portal. Give it the tab stop
      // immediately after the trigger and let the browser find the next control.
      if (event.key === "Tab" && source.dataset.tipDetail) {
        if (!event.shiftKey && event.target === source) {
          event.preventDefault();
          card.querySelector<HTMLButtonElement>(".tooltip-help")?.focus({preventScroll:true});
        } else if (inBubble(event.target)) {
          if (event.shiftKey) event.preventDefault();
          source.focus({preventScroll:true});
        }
        return;
      }
      if (event.key !== "Escape") return;
      // Dismiss the innermost explanation without also closing its dialog.
      if (card.id === id || source.matches(feedbackSelector) || inBubble(event.target)) event.preventDefault();
      if (inBubble(event.target)) source.focus({preventScroll:true});
      hide();
    };
    const scroll = (event: Event) => {
      if (bubble.current && !inBubble(event.target)) hide();
    };
    document.addEventListener("mouseover", over);
    document.addEventListener("mouseout", out);
    document.addEventListener("focusin", focus);
    document.addEventListener("focusout", blur);
    document.addEventListener("scroll", scroll, true);
    document.addEventListener("pointerdown", outside, true);
    // Modal backdrops stop bubbling clicks. Catch the hint before that boundary.
    document.addEventListener("click", click, true);
    document.addEventListener("keydown", key, true);
    window.addEventListener("resize", hide);
    window.addEventListener("blur", hide);
    return () => {
      clearTimeout(timer);
      cancelAnimationFrame(focusFrame);
      document.removeEventListener("mouseover", over);
      document.removeEventListener("mouseout", out);
      document.removeEventListener("focusin", focus);
      document.removeEventListener("focusout", blur);
      document.removeEventListener("scroll", scroll, true);
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("click", click, true);
      document.removeEventListener("keydown", key, true);
      window.removeEventListener("resize", hide);
      window.removeEventListener("blur", hide);
    };
  }, [id]);

  useEffect(() => setExpanded(false), [anchor]);
  useLayoutEffect(() => {
    const el = bubble.current;
    if (!anchor || !el) return;
    // In pet mode the controls can occupy a separate column outside the
    // portrait stage, or sit inside the rail on a narrow display.
    const panel = anchor.closest('[data-pet-interactive][role="dialog"]')?.getBoundingClientRect();
    const stage = document.querySelector(".app-stage")?.getBoundingClientRect();
    const viewport = {left: 0, top: 0, right: innerWidth, bottom: innerHeight, width: innerWidth};
    const bounds = panel ? {...viewport, left: panel.left, right: panel.right, width: panel.width} : stage ?? viewport;
    const a = anchor.getBoundingClientRect();
    el.style.maxWidth = `${Math.min(262, bounds.width - (panel ? 0 : 16))}px`;
    const b = el.getBoundingClientRect();
    // Prefer leaving the entire setting accessible, including the taller
    // switch or slider alongside its label. Fall back to the icon on short screens.
    const row = anchor.matches(fieldSelector) ? anchor.closest(".opt-row") : null;
    const rect = panel ?? row?.getBoundingClientRect() ?? a;
    // The emergency stop can sit immediately below the compact pet panel.
    // The top gap may be a few pixels short for a multi-line translation.
    // Use the follow row as a fallback before considering the area below.
    const follow = panel && anchor.closest(".pet-window-follow")?.getBoundingClientRect();
    const fitsRow = rect.top - bounds.top >= b.height + 16 || bounds.bottom - rect.bottom >= b.height + 16;
    const gap = follow && panel.top < b.height + 16 ? follow : fitsRow ? rect : a;
    const above = gap.top - b.height - 8, below = gap.bottom + 8;
    const preferBelow = anchor.classList.contains("tip-b");
    const top = preferBelow
      ? (below + b.height <= bounds.bottom - 8 ? below : above)
      : (above >= bounds.top + 8 ? above : below);
    const sideRail = !panel && !!anchor.closest(".chat-toolbar");
    const railTop = a.top + (a.height - b.height) / 2;
    const left = sideRail ? a.left - b.width - 12 : anchor.classList.contains("tip-l") ? a.left
      : anchor.classList.contains("tip-r") ? a.right - b.width : a.left + (a.width - b.width) / 2;
    el.style.left = `${panel ? panel.left + (panel.width - b.width) / 2
      : Math.max(bounds.left + 8, Math.min(left, bounds.right - b.width - 8))}px`;
    el.style.top = `${Math.max(bounds.top + 8, Math.min(sideRail ? railTop : top, bounds.bottom - b.height - 8))}px`;
    el.dataset.side = sideRail ? "left" : top >= a.bottom ? "bottom" : "top";
    el.style.visibility = "visible";
  }, [anchor, expanded, tip, detail]);
  return anchor?.isConnected && tip ? createPortal(
    <div id={anchor.matches(hintSelector) ? id : undefined} data-feedback={anchor.matches(feedbackSelector) || undefined} ref={bubble}
      role={detail ? "dialog" : "tooltip"} aria-label={tip} className="tooltip-bubble" style={{ visibility: "hidden" }}>
      <span>{tip}</span>
      {detail && <UiButton variant="bare" type="button" className="tooltip-help" aria-expanded={expanded}
        aria-label={t("common.detailsName", {name:tip})} onClick={() => setExpanded(value => !value)}>?</UiButton>}
      {expanded && detail && <p className="tooltip-detail">{detail}</p>}
    </div>, document.body,
  ) : null;
}
