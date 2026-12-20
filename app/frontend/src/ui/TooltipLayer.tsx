import {Button as UiButton} from "@momoyeyu/momo-ui";
import { useEffect, useLayoutEffect, useReducer, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {t} from "../i18n";
import "../styles/controls.css";

/** One transient layer, outside transformed pages and scroll containers. */
export default function TooltipLayer() {
  const [expanded, setExpanded] = useState(false);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const bubble = useRef<HTMLDivElement>(null);
  const [, refreshContent] = useReducer((version: number) => version + 1, 0);
  const tip = anchor?.dataset.tip;
  const detail = anchor?.dataset.tipDetail;
  useLayoutEffect(() => {
    if (!anchor) return;
    const observer = new MutationObserver(refreshContent);
    observer.observe(anchor, {attributes: true, attributeFilter: ["data-tip", "data-tip-detail"]});
    return () => observer.disconnect();
  }, [anchor]);
  useEffect(() => {
    const trigger = (target: EventTarget | null) => target instanceof Element
      ? target.closest<HTMLElement>(".tip[data-tip],button[data-tip]") : null;
    let timer:ReturnType<typeof setTimeout>;
    // Treat the trigger, the card and its transparent bridge as one hover region.
    // A background mouseover must not bypass the delayed close on mouseout.
    const closeSoon = () => {
      clearTimeout(timer);
      timer = setTimeout(() => setAnchor(null), 300);
    };
    const over = (event: MouseEvent) => {
      if(event.target instanceof Node&&bubble.current?.contains(event.target)){
        clearTimeout(timer);
        return;
      }
      const next = trigger(event.target);
      if(next){ clearTimeout(timer); setAnchor(next); }
      else closeSoon();
    };
    const out = (event: MouseEvent) => {
      const next = trigger(event.relatedTarget);
      if(event.relatedTarget instanceof Node&&bubble.current?.contains(event.relatedTarget))return;
      if(next)return;
      closeSoon();
    };
    const focus = (event: FocusEvent) => {
      clearTimeout(timer);
      const el = trigger(event.target);
      if (el?.matches(":focus-visible")) setAnchor(el);
    };
    const hide = (event?:Event) => {
      if(event?.target instanceof Node&&bubble.current?.contains(event.target))return;
      if(event instanceof FocusEvent&&event.relatedTarget instanceof Node&&bubble.current?.contains(event.relatedTarget))return;
      clearTimeout(timer);
      setAnchor(null);
    };
    const key = (event: KeyboardEvent) => { if (event.key === "Escape") setAnchor(null); };
    document.addEventListener("mouseover", over);
    document.addEventListener("mouseout", out);
    document.addEventListener("focusin", focus);
    document.addEventListener("focusout", hide);
    document.addEventListener("scroll", hide, true);
    document.addEventListener("click", hide);
    document.addEventListener("keydown", key);
    window.addEventListener("resize", hide);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("mouseover", over);
      document.removeEventListener("mouseout", out);
      document.removeEventListener("focusin", focus);
      document.removeEventListener("focusout", hide);
      document.removeEventListener("scroll", hide, true);
      document.removeEventListener("click", hide);
      document.removeEventListener("keydown", key);
      window.removeEventListener("resize", hide);
    };
  }, []);
  useEffect(()=>setExpanded(false),[anchor]);
  useLayoutEffect(() => {
    const el = bubble.current;
    if (!anchor || !el) return;
    const stage = document.querySelector(".app-stage")?.getBoundingClientRect();
    const bounds = stage ?? { left: 0, top: 0, right: innerWidth, bottom: innerHeight, width: innerWidth };
    const a = anchor.getBoundingClientRect();
    el.style.maxWidth = `${Math.min(262, bounds.width - 16)}px`;
    const b = el.getBoundingClientRect();
    const above = a.top - b.height - 8, below = a.bottom + 8;
    const preferBelow = anchor.classList.contains("tip-b");
    const top = preferBelow
      ? (below + b.height <= bounds.bottom - 8 ? below : above)
      : (above >= bounds.top + 8 ? above : below);
    const sideRail = !!anchor.closest(".chat-toolbar");
    const railTop = a.top + (a.height - b.height) / 2;
    const left = sideRail ? a.left - b.width - 12 : anchor.classList.contains("tip-l") ? a.left
      : anchor.classList.contains("tip-r") ? a.right - b.width : a.left + (a.width - b.width) / 2;
    el.style.left = `${Math.max(bounds.left + 8, Math.min(left, bounds.right - b.width - 8))}px`;
    el.style.top = `${Math.max(bounds.top + 8, Math.min(sideRail ? railTop : top, bounds.bottom - b.height - 8))}px`;
    el.dataset.side = sideRail ? "left" : top >= a.bottom ? "bottom" : "top";
    el.style.visibility = "visible";
  }, [anchor,expanded,tip,detail]);
  return anchor?.isConnected && tip ? createPortal(
    <div key={tip} ref={bubble} role={detail?"dialog":"tooltip"} aria-label={tip} className="tooltip-bubble" style={{ visibility: "hidden" }}>
      <span>{tip}</span>
      {detail&&<UiButton variant="bare" type="button" className="tooltip-help" aria-expanded={expanded} aria-label={t("common.detailsName", {name:tip})} onClick={()=>setExpanded(v=>!v)}>?</UiButton>}
      {expanded&&detail&&<p className="tooltip-detail">{detail}</p>}
    </div>, document.body,
  ) : null;
}
