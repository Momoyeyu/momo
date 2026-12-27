import {Field, type FieldProps} from "@momoyeyu/momo-ui";
import type {ReactNode} from "react";
import Hint from "./Hint";
import "../styles/controls.css";

type Props = Pick<FieldProps, "label" | "htmlFor" | "children"> & {
  hint?: string;
  extra?: ReactNode;
  required?: boolean;
  top?: boolean;
};

export default function FieldRow({label, htmlFor, hint, extra, required, top, children}: Props) {
  return <Field label={label} htmlFor={htmlFor}
    classes={{root: top ? "opt-row top" : "opt-row", label:"opt-label", control:"opt-ctl"}}
    aside={<>
      {required && <span className="req">*</span>}
      {hint && <Hint label={label} text={hint} side="down" />}
    </>}>
    {children}
    {extra && <span className="opt-extra">{extra}</span>}
  </Field>;
}
