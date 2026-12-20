import { useState } from "react";
import type { ReactNode } from "react";
import Modal from "./Modal";
import Button from "./Button";
import { useT } from "../i18n";
import "../styles/modal.css";

export default function AddItemModal({
  title,
  extra,
  busy,
  error,
  onSave,
  onCancel,
}: {
  /** 弹窗顶部的一行灰字标题。 */
  title: string;
  /** 输入框下方的附加选项（如记忆的 PIN 开关）。 */
  extra?: ReactNode;
  busy?: boolean;
  error?: string;
  /** 内容已 trim，非空才会回调。 */
  onSave: (text: string) => void;
  onCancel: () => void;
}) {
  const t = useT();
  const [draft, setDraft] = useState("");
  const text = draft.trim();
  const save = () => { if (text && !busy) onSave(text); };
  const close = () => { if (!busy) onCancel(); };

  return (
    <Modal label={title} onClose={close} className="add-modal">
      <div className="modal-meta muted">{title}</div>
      <textarea
        className="add-field" aria-label={title}
        rows={4} readOnly={busy}
        data-dialog-focus=""
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (!e.nativeEvent.isComposing && e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            save();
          }
        }}
      />
      {extra}
      {error && <p role="alert" className="memory-error">{error}</p>}
      <div className="modal-foot">
        <Button variant="ghost" onClick={close} disabled={busy}>
          {t("common.cancel")}
        </Button>
        <Button onClick={save} disabled={!text || busy} aria-busy={busy}>
          {t("common.save")}
        </Button>
      </div>
    </Modal>
  );
}
