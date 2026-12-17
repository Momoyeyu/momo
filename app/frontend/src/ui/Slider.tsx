// The focusable strip is wider than the printed tick marks.
// 四处调用点（语音音量 / 对话框透明度 / 文字速度 / 切句速度）都是 0–100 百分比，
// 所以量程与数值格式不做成 props——真出现别的量程时再加。
import type {CSSProperties} from "react";
import "../styles/controls.css";

export default function Slider({
  label,
  value,
  disabled,
  onChange,
}: {
  label?: string;
  value: number;
  disabled?: boolean;
  onChange: (v: number) => void;
}) {
  const fill = {"--level": value + "%"} as CSSProperties;
  return (
    <>
      <input
        aria-label={label}
        type="range"
        className="ux-range"
        min={0}
        max={100}
        step={1}
        disabled={disabled}
        style={fill}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
      />
      <span className="slider-val">{value}%</span>
    </>
  );
}
