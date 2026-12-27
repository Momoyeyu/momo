import {useEffect, useRef, useState, useSyncExternalStore} from 'react';
import {useT} from '../i18n';
import {computerSnapshot, subscribeComputer, configureComputer, readComputer} from '../services/computerClient';
import {meetingSnapshot, subscribeMeeting} from '../services/meetingClient';
import Button from '../ui/Button';
import Icon from '../ui/Icon';
import IconButton from '../ui/IconButton';
import FieldRow from '../ui/FieldRow';
import Switch from '../ui/Switch';

/** Settings, Chat, and the desktop pet use the same stored preference. */
export default function ProactiveResponseToggle({placement = 'toolbar'}: {placement?: 'toolbar' | 'settings'}) {
  const t = useT();
  const {status} = useSyncExternalStore(subscribeComputer, computerSnapshot);
  const {attention} = useSyncExternalStore(subscribeMeeting, meetingSnapshot);
  const inSettings = placement === 'settings';
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<'read' | 'write'>();
  const notice = useRef<HTMLParagraphElement>(null);
  const enabled = !!(status?.proactive && status.reactions);
  const disabled = saving || !status || (!inSettings && attention.focus);
  const label = t('chat.proactive');
  const hint = t('chat.proactiveHint');
  const unreadable = failure === 'read' && !status;
  const error = unreadable ? t('config.unavailable') : failure === 'write' ? t('chat.proactiveError') : null;

  useEffect(() => {
    let active = true;
    void readComputer().catch(() => {if (active) setFailure('read');});
    return () => {active = false;};
  }, []);

  useEffect(() => {
    // A startup read can fail before the player even visits this section.
    // Only reveal an error for a change made in the visible row.
    const message = notice.current;
    if (failure !== 'write' || !message) return;
    const pane = message.closest('.config-scroll')?.getBoundingClientRect();
    const control = message.previousElementSibling?.getBoundingClientRect();
    if (pane && control && control.bottom > pane.top && control.top < pane.bottom) {
      message.scrollIntoView({block: 'nearest'});
    }
  }, [failure]);

  async function retryRead() {
    if (saving) return;
    setSaving(true);
    try { await readComputer(); }
    catch { setFailure('read'); }
    finally { setSaving(false); }
  }

  async function setEnabled(on: boolean) {
    if (disabled) return;
    setSaving(true);
    setFailure(undefined);
    try { await configureComputer(on, on); }
    catch { setFailure('write'); }
    finally { setSaving(false); }
  }

  if (inSettings) return <div className="proactive-setting">
    <FieldRow label={label} hint={hint}>
      {unreadable && <>
        <span className="config-read-error" role="alert">{error}</span>
        <IconButton icon="retry" label={t('meeting.retry')} tip={t('meeting.retry')}
          disabled={saving} onClick={() => void retryRead()}/>
      </>}
      <Switch title={label} on={enabled} disabled={disabled} onChange={on => void setEnabled(on)}/>
    </FieldRow>
    {failure === 'write' && <p ref={notice} role="alert">{error}</p>}
  </div>;

  return <Button className={`tb tb-proactive tip${enabled ? ' is-active' : ''}`} aria-label={label} aria-pressed={enabled}
    data-tip={label} data-tip-detail={error ?? hint} disabled={disabled} onClick={() => void setEnabled(!enabled)}>
    <Icon name="proactive"/>
  </Button>;
}
