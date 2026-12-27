import { Button as UiButton } from "@momoyeyu/momo-ui";
import { useEffect, useId, useLayoutEffect, useReducer, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { t } from "../i18n";
import { positionTooltip } from "./tooltipPlacement";
import "../styles/controls.css";

const hintSelector = "button.hint[data-tip]";
const feedbackSelector = "[data-tip-on-activate]";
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
      if (!bubble.current || inBubble(event.target)) return;
      const source = active.current;
      // Reflowing the chat transcript can scroll it while the pet shrinks.
      // That scroll never moved the rail or its detached controls.
      if (source?.closest(".desktop-pet") && event.target instanceof Element && !event.target.contains(source)) return;
      hide();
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
    const resize = () => {
      if (!active.current?.closest(".desktop-pet")) hide();
    };
    window.addEventListener("resize", resize);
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
      window.removeEventListener("resize", resize);
      window.removeEventListener("blur", hide);
    };
  }, [id]);

  useEffect(() => setExpanded(false), [anchor]);
  useLayoutEffect(() => {
    const el = bubble.current;
    if (!anchor || !el) return;
    const position = () => positionTooltip(el, anchor, !!detail);
    position();
    if (!anchor.closest(".desktop-pet")) return;
    // DesktopPetControls sizes the rail from the drawer in a resize callback.
    // Read its committed placement instead of observing the keys it just
    // resized, which would start another resize delivery in the same frame.
    const rail = document.querySelector(".desktop-pet-controls");
    const layout = new MutationObserver(position);
    if (rail) {
      layout.observe(rail, {childList:true, attributes:true, attributeFilter:["style", "data-stack", "data-columns"]});
      const keys = rail.querySelector(".tb-side");
      if (keys) layout.observe(keys, {childList:true});
    }
    const panel = anchor.closest('[data-pet-interactive][role="dialog"]');
    const size = panel && new ResizeObserver(position);
    if (panel && size) size.observe(panel);
    window.addEventListener("resize", position);
    document.fonts.addEventListener("loadingdone", position);
    return () => {
      size?.disconnect();
      layout.disconnect();
      window.removeEventListener("resize", position);
      document.fonts.removeEventListener("loadingdone", position);
    };
  }, [anchor, expanded, tip, detail]);
  return anchor?.isConnected && tip ? createPortal(
    <div id={anchor.matches(hintSelector) ? id : undefined} data-feedback={anchor.matches(feedbackSelector) || undefined} ref={bubble}
      role={detail ? "dialog" : "tooltip"} aria-label={tip} className="tooltip-bubble" style={{ visibility: "hidden" }}>
      <span>{tip}</span>
      {detail && <UiButton variant="bare" type="button" className="tooltip-help" aria-expanded={expanded}
        aria-label={t("common.detailsName", {name:tip})} onClick={() => {
          // Expanding may move this card away from the pointer. Keep its
          // owner until dismissal instead of hovering a key underneath.
          pinned.current = expanded ? null : anchor;
          // A collapsed card can be replaced by a plain tooltip on the next
          // hover. Return focus before removing its button so its late blur
          // cannot dismiss the new control's shortcut.
          if (expanded && bubble.current?.contains(document.activeElement)) {
            anchor.focus({preventScroll:true});
          }
          setExpanded(!expanded);
        }}>?</UiButton>}
      {expanded && detail && <p className="tooltip-detail">{detail}</p>}
    </div>, document.body,
  ) : null;
}
