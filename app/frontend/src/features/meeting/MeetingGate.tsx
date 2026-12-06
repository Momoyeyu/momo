import type {MeetingSnapshot} from '../../services/meetingClient';
import Button from '../../ui/Button';

interface Props {
  meeting: MeetingSnapshot;
  historyFailed: boolean;
  attentionFault: boolean;
  retry(): void;
  t(key: string): string;
}

export function MeetingGate({meeting, historyFailed, attentionFault, retry, t}: Props) {
  const failed = meeting.state === 'failed' || historyFailed;
  const message = attentionFault ? 'meeting.attentionFault' : failed
    ? (meeting.reason === 'owned' ? 'meeting.ownerUnavailable' : 'meeting.unavailable')
    : 'meeting.entering';
  return <div className="meeting-gate" role="status" aria-live="polite">
    <div className="meeting-gate-panel">
      <p>{t(message)}</p>
      {(failed || attentionFault) && <div className="meeting-gate-actions">
        {attentionFault
          ? <Button size="sm" variant="ghost" onClick={() => {location.hash = '#/settings';}}>{t('settings.title')}</Button>
          : <Button size="sm" variant="ghost" onClick={retry}>{t('meeting.retry')}</Button>}
        <Button size="sm" variant="ghost" onClick={() => {location.hash = '#/title';}}>{t('common.backTitle')}</Button>
      </div>}
    </div>
  </div>;
}
