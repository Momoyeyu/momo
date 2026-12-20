import {Slider as Dial, type SliderProps} from "@momoyeyu/momo-ui";
import "../styles/controls.css";

export default function Slider(props: Pick<SliderProps, "label" | "value" | "disabled" | "onChange">) {
  return <Dial {...props} variant="paper" inputClassName="ux-range" valueClassName="slider-val"/>;
}
