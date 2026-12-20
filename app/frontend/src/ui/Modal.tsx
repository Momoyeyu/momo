import {Dialog, type DialogProps} from "@momoyeyu/momo-ui";
import {createPortal} from "react-dom";
import "../styles/modal.css";

// The game owns the 16:9 mask, the library owns dismissal, focus and nesting.
// Portal siblings stay clear of page transforms and of any inert parent.
type Props = Pick<DialogProps, "onClose" | "className" | "children" | "label" | "describedBy">;
export default function Modal({className, ...props}: Props) {
  return createPortal(
    <Dialog {...props} open mode="overlay" backdropClassName="modal-overlay"
      className={className ? "modal-box " + className : "modal-box"}/>,
    document.body,
  );
}
