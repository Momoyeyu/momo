import {Button as UiButton} from "@momoyeyu/momo-ui";
import {useEffect, useId, useState, type ComponentProps} from "react";
import {useT} from "../i18n";
import "../styles/controls.css";

/** One question mark for both inline disclosures and short floating hints. */
export function HelpButton({className, ...props}: Omit<ComponentProps<typeof UiButton>, "children" | "type" | "variant">) {
  return <UiButton {...props} variant="bare" type="button" tabIndex={0} className={className ? "hint " + className : "hint"}>
    <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor"
      strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="12" cy="12" r="10" />
      <path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3M12 17h.01" />
    </svg>
  </UiButton>;
}

/** Non-modal panels must treat their own portaled explanation as inside. */
export function ownsHelp(panel: Element | null, target: EventTarget | null) {
  const id = target instanceof Element && target.closest('[role="tooltip"]')?.id;
  return !!id && !!panel?.querySelector(`button.hint[aria-controls="${CSS.escape(id)}"]`);
}

/** Longer explanations can contain links. Keep them in the tab order and
 * dismiss the open explanation before letting Escape close its dialog. */
export function useHelpDisclosure() {
  const id = useId();
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
      const content = document.getElementById(id);
      if (!content || content.closest('[hidden],[inert],[aria-hidden="true"]')) return;
      // A modal opened from the guide has first refusal on Escape.
      // Nested overlays mark the *backdrop* inert. Ignore descendants of an
      // inert backdrop too, or Escape skips the guide and closes its dialog.
      const modal = Array.from(document.querySelectorAll('[aria-modal="true"]'))
        .find(element => !element.closest('[inert],[aria-hidden="true"],[hidden]'));
      if (modal && !modal.contains(content)) return;
      event.preventDefault();
      if (content.contains(document.activeElement)) {
        document.querySelector<HTMLElement>(`[aria-controls="${id}"]`)?.focus({preventScroll:true});
      }
      setOpen(false);
    };
    document.addEventListener("keydown", escape, true);
    return () => document.removeEventListener("keydown", escape, true);
  }, [open, id]);
  return {
    id, open, setOpen,
    trigger: {
      "aria-expanded": open,
      "aria-controls": open ? id : undefined,
      onClick: () => setOpen(value => !value),
    },
  };
}

/** TooltipLayer owns hover, keyboard focus, explicit activation and dismissal. */
export default function Hint({text, label, side = "up"}: {text: string; label?: string; side?: "up" | "down"}) {
  const t = useT();
  return <HelpButton className={`tip tip-l${side === "down" ? " tip-b" : ""}`}
    data-tip={text} aria-label={label ? t("common.detailsName", {name: label}) : t("common.help")}
    aria-description={text} aria-expanded={false} />;
}
