import {Select as Picker, type Choice, type SelectProps} from "@momoyeyu/momo-ui";
import {useId, useLayoutEffect} from "react";
import {ambient} from "../audio/ambient";
import "../styles/controls.css";

export type SelectOption = Choice;
const classes = {root:"sel", trigger:"sel-face", arrow:"sel-arrow", panel:"sel-list", option:"sel-opt"};

export default function Select({value, onChange, ...props}: Omit<SelectProps, "classes">) {
  const generatedId = useId();
  const id = props.id ?? generatedId;
  useLayoutEffect(() => {
    // WebKit can leave focus on the dialog after a tap. The picker handles
    // navigation on its trigger, including Escape before the outer dialog.
    const trigger = document.getElementById(id);
    if (!(trigger instanceof HTMLButtonElement)) return;
    const focus = (event: MouseEvent) => {
      if (event.button !== 0 || event.defaultPrevented || trigger.disabled) return;
      // Avoid blurring and reopening an already focused trigger on mouse down.
      if (event.type === "mousedown") event.preventDefault();
      trigger.focus({preventScroll:true});
    };
    trigger.addEventListener("mousedown", focus);
    trigger.addEventListener("click", focus);
    return () => {
      trigger.removeEventListener("mousedown", focus);
      trigger.removeEventListener("click", focus);
    };
  }, [id]);
  return <Picker {...props} id={id} classes={classes} value={value} onChange={selected => {
    onChange(selected);
    if (selected !== value) ambient.sound("tap");
  }}/>;
}
