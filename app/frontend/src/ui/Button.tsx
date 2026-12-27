import {Button as UiButton} from "@momoyeyu/momo-ui";
import {ambient, type Sound} from "../audio/ambient";
// Stage typography, toolbar hints and confirmed taps stay with the game.
import type { ButtonHTMLAttributes } from "react";
import "../styles/controls.css";

export default function Button({
  sound="tap",
  onClick,
  variant = "solid",
  size = "md",
  className,
  type = "button",
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  /** solid = 实心主按钮（默认）；ghost = 描边次按钮。 */
  sound?: Sound | false;
  variant?: "solid" | "ghost";
  /** md = 默认尺寸；sm = 卡片/行内小按钮（原 `small`）。 */
  size?: "md" | "sm";
}) {
  const toolbar=className?.split(/\s+/).includes('tb');
  const tip=toolbar?rest['aria-label']??rest.title:undefined;
  if(toolbar){
    if(!('data-tip' in rest))Object.assign(rest,{'data-tip':tip});
    if(!rest['aria-label'])rest['aria-label']=rest.title;
    delete rest.title;
  }
  const cls = [
    variant === "ghost" ? "ghost" : "",
    size === "sm" ? "small" : "",
    className ?? "",
  ]
    .filter(Boolean)
    .join(" ");
  const inactive = rest.disabled || rest["aria-disabled"] === true || rest["aria-disabled"] === "true";
  return <UiButton variant="bare" type={type} className={cls || undefined} {...rest} onClick={event => {
    // A temporarily unavailable action can stay focusable for its description.
    if (inactive) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    onClick?.(event);
    if (sound && onClick && !event.defaultPrevented) ambient.sound(sound);
  }} />;
}
