import {Switch as Toggle} from "@momoyeyu/momo-ui";
import {useEffect, useRef} from "react";
import {ambient} from "../audio/ambient";
import "../styles/controls.css";

// Only play feedback after the application confirms the requested value.
export default function Switch({on, onChange, disabled, title}: {
  on: boolean;
  onChange: (value: boolean) => void;
  disabled?: boolean;
  title: string;
}) {
  const pending = useRef<{value:boolean; timer:ReturnType<typeof setTimeout>} | null>(null);
  function clearPending() {
    if (pending.current) clearTimeout(pending.current.timer);
    pending.current = null;
  }
  useEffect(() => {
    if (pending.current?.value !== on) return;
    clearPending();
    ambient.sound(on ? "on" : "off");
  }, [on]);
  useEffect(() => clearPending, []);
  return <Toggle label={title} title={title} className="switch" variant="paper"
    checked={on} disabled={disabled} onClick={event=>event.stopPropagation()}
    onChange={value=>{
      clearPending();
      pending.current = {value, timer:setTimeout(clearPending, 2000)};
      try {onChange(value);}
      catch (error) {clearPending(); throw error;}
    }}/>;
}
