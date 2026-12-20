import {Select as Picker, type Choice, type SelectProps} from "@momoyeyu/momo-ui";
import {ambient} from "../audio/ambient";
import "../styles/controls.css";

export type SelectOption = Choice;
const classes = {root:"sel", trigger:"sel-face", arrow:"sel-arrow", panel:"sel-list", option:"sel-opt"};

export default function Select({value, onChange, ...props}: Omit<SelectProps, "classes">) {
  return <Picker {...props} classes={classes} value={value} onChange={selected => {
    onChange(selected);
    if (selected !== value) ambient.sound("tap");
  }}/>;
}
