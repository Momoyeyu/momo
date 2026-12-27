import type {ReactNode} from 'react';
import Button from '../../ui/Button';
import Modal from '../../ui/Modal';
import DialogBackButton from '../../ui/DialogBackButton';
import Icon from '../../ui/Icon';
import Hint from '../../ui/Hint';
import type {IconName} from '../../ui/icons';

interface Entry {
  label: string;
  action: string;
  icon?: IconName;
  value?: string;
  model?: 'LLM' | 'TTS';
}

export function SettingsEntry({label, action, icon = 'gear', value, model, onClick, disabled}: Entry & {
  onClick: () => void; disabled?: boolean;
}) {
  return <Button className={'settings-entry' + (model ? ' config-model-row' : '')}
    data-model={model} aria-label={action} aria-description={value || undefined} aria-haspopup="dialog"
    disabled={disabled} onClick={onClick}>
    {model && <b>{model}</b>}
    <span className="opt-label">{label}</span>
    <span className="config-value" title={value}>{value}</span>
    <Icon name={icon}/>
  </Button>;
}

export default function ConfigAction({children, hint, open, onChange, ...entry}: Entry & {
  children: ReactNode;
  hint?: string;
  open: boolean;
  onChange: (open: boolean) => void;
}) {
  const close = () => onChange(false);
  return <>
    <SettingsEntry {...entry} onClick={() => onChange(true)}/>
    {open && <Modal label={entry.label} className="config-modal" onClose={close}>
      <header className="config-modal-head settings-dialog-heading">
        <DialogBackButton onClick={close}/>
        <h2>{entry.label}</h2>
        {hint && <Hint label={entry.label} text={hint} side="down"/>}
        {entry.model && <b aria-hidden="true">{entry.model}</b>}
      </header>
      <div className="config-modal-body">{children}</div>
    </Modal>}
  </>;
}
