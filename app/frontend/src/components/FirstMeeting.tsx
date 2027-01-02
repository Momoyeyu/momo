import {useDisclosure} from "@momoyeyu/momo-ui";
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { loadTranscript, getChatEngine, subscribeTranscript, transcriptVersion } from '../chat/engineInstance';
import { getStage } from '../stage/stage';
import { getState, saveModelConnection } from '../lib/store';
import { liveTranscript } from '../services/lifeClient';
import { firstMeetingStatus, type FirstMeetingStatus } from '../services/onboardingClient';
import { probeLlm } from '../services/probe';
import { navigate } from '../router';
import { useT } from '../i18n';
import Modal from '../ui/Modal';
import Button from '../ui/Button';
import Hint, {HelpButton} from '../ui/Hint';
import '../styles/onboarding.css';

// This gate only cares about an idle transcript, never partial spoken text.
const settledTranscript = () => getChatEngine().status === 'idle' ? transcriptVersion() : null;

/** Small connection gate; the actual first meeting happens on the chat stage. */
export default function FirstMeeting({connectionFailed = false}: {connectionFailed?: boolean}) {
  const t = useT();
  const version = useSyncExternalStore(subscribeTranscript, settledTranscript);
  const [status, setStatus] = useState<FirstMeetingStatus | null>(null);
  const [setup, setSetup] = useState(false);
  const [draft, setDraft] = useState({...getState().settings.llm});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const help = useDisclosure();
  const pending = useRef<AbortController | null>(null);
  useEffect(() => {
    const leave = () => { if (!/^#\/?chat$/.test(location.hash)) pending.current?.abort(); };
    window.addEventListener('hashchange', leave);
    return () => { pending.current?.abort(); window.removeEventListener('hashchange', leave); };
  }, []);
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      const next = await firstMeetingStatus();
      if (cancelled || !next) return;
      setStatus(next);
      if (next.stage === 'new' && !next.configured) setSetup(true);
      if (['asking', 'clarifying'].includes(next.stage) && !getChatEngine().history.length) {
        const live = await liveTranscript().catch(() => null);
        if (!cancelled && live?.messages.length) loadTranscript(live.messages);
      }
      if ((next.stage !== 'new' && !next.pendingOpening) || !next.configured) return;
      // Use the actual loaded catalog, never guessed resource names.
      const deadline = Date.now() + 6000;
      const begin = () => {
        if (cancelled) return;
        if (getChatEngine().status !== 'idle') return;
        if (!getStage().getPresentation() && Date.now() < deadline) { timer = setTimeout(begin, 200); return; }
        getChatEngine().beginFirstMeeting();
      };
      begin();
    };
    // Do not fetch on every revealed character, only when the engine settles.
    if (getChatEngine().status === 'idle') void refresh();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [version, retry]);

  const save = async () => {
    if (busy) return;
    const request = new AbortController();
    pending.current?.abort();pending.current = request;
    const current = () => pending.current === request && !request.signal.aborted && /^#\/?chat$/.test(location.hash);
    help.setOpen(false);
    setBusy(true); setError('');
    try {
      const url = new URL(draft.url.trim());
      if (!['http:', 'https:'].includes(url.protocol) || !draft.model.trim()) throw new Error();
      const llm = {...draft, url: draft.url.trim(), key: draft.key.trim(), model: draft.model.trim()};
      const health = await probeLlm(llm, request.signal);
      if (!current()) return;
      if (!health.ok) {
        setError(t('meeting.modelConnectionError').replace('{detail}', /^HTTP \d{3}$/.test(health.detail) ? ` (${health.detail})` : ''));
        return;
      }
      await saveModelConnection(llm, request.signal);
      if (!current()) return;
      help.setOpen(false);
      setSetup(false); setRetry(n => n + 1);
    } catch { if (current()) setError(t('meeting.connectionError')); }
    finally { if (current()) setBusy(false); if (pending.current === request) pending.current = null; }
  };
  const close = () => {
    if (busy) return;
    help.setOpen(false);
    setSetup(false);
    if (!status?.configured) navigate('title');
  };
  const active = status && ['new', 'asking', 'clarifying'].includes(status.stage);
  return <>
    {setup && <Modal label={t('meeting.connectTitle')} className="first-meeting-setup" onClose={close}>
      <h2>{t('meeting.connectTitle')}
        <HelpButton className="first-meeting-help-toggle" aria-label={t('meeting.helpLabel')} {...help.trigger}/>
      </h2>
      <div id={help.id} className="first-meeting-help muted" hidden={!help.open}>
        <p>{t('meeting.connectBody')}</p>
        <p>{t('meeting.connectionHint')}</p>
        <p className="first-meeting-provider">{t('meeting.providerLead')}<a tabIndex={0} href="https://platform.deepseek.com/" target="_blank" rel="noopener noreferrer">{t('meeting.providerLink')}</a></p>
      </div>
      <form onSubmit={e => {e.preventDefault(); void save();}}>
        {(['url', 'key', 'model'] as const).map(field => <div key={field} className="first-meeting-field">
          <span className="first-meeting-field-label"><label htmlFor={`first-meeting-${field}`}>{t(`meeting.${field}`)}</label><Hint label={t(`meeting.${field}`)} text={t(`meeting.${field}Hint`)} /></span>
          <input id={`first-meeting-${field}`} type={field === 'key' ? 'password' : field === 'url' ? 'url' : 'text'} required={field !== 'key'}
            autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} value={draft[field]} disabled={busy}
            onChange={e => setDraft({...draft, [field]: e.target.value})} />
        </div>)}
        {error && <p role="alert" className="first-meeting-error">{error}</p>}
        <div className="modal-foot"><Button variant="ghost" disabled={busy} onClick={close}>{t("common.cancel")}</Button><Button type="submit" disabled={busy}>{busy ? t('meeting.checking') : t('meeting.begin')}</Button></div>
      </form>
    </Modal>}
    {active && (!status.configured || connectionFailed) && !setup && <Button className="first-meeting-connect" size="sm" variant="ghost" onClick={() => setSetup(true)}>{t('meeting.connectionSettings')}</Button>}
  </>;
}
