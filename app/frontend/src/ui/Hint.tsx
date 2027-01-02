import {HelpButton as Mark, type HelpButtonProps} from "@momoyeyu/momo-ui";
import {useT} from "../i18n";
import "../styles/controls.css";

// Floating hints and inline guides share the same game-specific anchors.
export function HelpButton({className, ...props}: HelpButtonProps) {
  return <Mark {...props} className={className ? "hint " + className : "hint"}/>;
}

/** Non-modal panels must treat their own portaled explanation as inside. */
export function ownsHelp(panel: Element | null, target: EventTarget | null) {
  const id = target instanceof Element && target.closest('[role="tooltip"]')?.id;
  return !!id && !!panel?.querySelector(`button.hint[aria-controls="${CSS.escape(id)}"]`);
}

/** TooltipLayer owns hover, keyboard focus, explicit activation and dismissal. */
export default function Hint({text, label, side = "up"}: {text: string; label?: string; side?: "up" | "down"}) {
  const t = useT();
  return <HelpButton className={`tip tip-l${side === "down" ? " tip-b" : ""}`}
    data-tip={text} aria-label={label ? t("common.detailsName", {name: label}) : t("common.help")}
    aria-description={text} aria-expanded={false} />;
}
