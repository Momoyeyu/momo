import {useEffect, useRef, useState, useSyncExternalStore} from 'react';
import {useT} from '../i18n';
import {computerSnapshot, subscribeComputer, configureComputer, readComputer} from '../services/computerClient';
import {meetingSnapshot, subscribeMeeting} from '../services/meetingClient';
import Button from '../ui/Button';
import Icon from '../ui/Icon';
import FieldRow from '../ui/FieldRow';
import Switch from '../ui/Switch';

/** Settings, Chat, and the desktop pet use the same stored preference. */
export default function ProactiveResponseToggle({placement = 'toolbar'}: {placement?: 'toolbar' | 'settings'}) {
  const t = useT();
  const {status} = useSyncExternalStore(subscribeComputer, computerSnapshot);
  const {attention} = useSyncExternalStore(subscribeMeeting, meetingSnapshot);
  const inSettings = placement === 'settings';
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const notice = useRef<HTMLParagraphElement>(null);
  const enabled = !!(status?.proactive && status.reactions);
  const disabled = saving || !status || (!inSettings && attention.focus);
  const label = t('chat.proactive');
  const description = t(failed ? 'chat.proactiveError' : 'chat.proactiveHint');

  useEffect(() => {
    void readComputer().catch(() => setFailed(true));
  }, []);

  useEffect(() => {
    // A startup read can fail before the player even visits this section.
    // Only reveal an error for a change made in the visible row.
    const error = notice.current;
    if (!failed || !status || !error) return;
    const pane = error.closest('.config-scroll')?.getBoundingClientRect();
    const control = error.previousElementSibling?.getBoundingClientRect();
    if (pane && control && control.bottom > pane.top && control.top < pane.bottom) {
      error.scrollIntoView({block: 'nearest'});
    }
  }, [failed, status]);

  async function setEnabled(on: boolean) {
    if (disabled) return;
    setSaving(true);
    setFailed(false);
    try { await configureComputer(on, on); }
    catch { setFailed(true); }
    finally { setSaving(false); }
  }

  if (inSettings) return <div className="proactive-setting">
    <FieldRow label={label} hint={t('chat.proactiveHint')}>
      <Switch title={label} on={enabled} disabled={disabled} onChange={on => void setEnabled(on)}/>
    </FieldRow>
    {failed && <p ref={notice} role="alert">{status ? description : t('config.unavailable')}</p>}
  </div>;

  return <Button className={`tb tb-proactive tip${enabled ? ' is-active' : ''}`} aria-label={label} aria-pressed={enabled}
    data-tip={label} data-tip-detail={description} disabled={disabled} onClick={() => void setEnabled(!enabled)}>
    <Icon name="proactive"/>
  </Button>;
}
