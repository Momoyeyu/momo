import {useEffect, useState} from 'react';
import {useT} from '../../i18n';
import {qqDisplayName} from '../../lib/qqDisplayName';
import {visibleQQRuntime, type QQLoginErrorCode, type QQRuntimeAction, type QQRuntimeState} from '../../services/qqRuntimeClient';
import Button from '../../ui/Button';
import Hint from '../../ui/Hint';

export const QQ_LOGIN_PENDING = new Set<QQRuntimeState['status']>(['preparing', 'connecting', 'qr_pending', 'awaiting_confirmation', 'verifying']);

export default function QQLoginPanel({runtime, selfNickname, error, busy, pendingAction, messagingPaused, onLogin, onLogout}:{
  runtime:QQRuntimeState|null; selfNickname?:string; error:QQLoginErrorCode|null; busy:boolean;
  messagingPaused:boolean; pendingAction:QQRuntimeAction|null; onLogin:()=>void; onLogout:()=>void;
}) {
  const t = useT();
  const [now, setNow] = useState(Date.now);
  const expiresAt = runtime?.qr?.expiresAt;
  useEffect(() => {
    if (!expiresAt) return;
    setNow(Date.now());
    const tick = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(tick);
  }, [expiresAt]);

  const state = runtime ? visibleQQRuntime(runtime, now) : null;
  const code = error ?? state?.error;
  const connected = state?.connected === true;
  const name = connected && qqDisplayName(state?.actualSelfId, selfNickname);
  const pending = state ? QQ_LOGIN_PENDING.has(state.status) : busy && pendingAction === 'begin';
  const paused = connected && messagingPaused && !code && !busy;
  const action = connected || (!state && busy && pendingAction === 'forget') ? 'social.login.forget' : pending ? 'social.login.loggingIn' : 'social.login.begin';
  const qr = state?.qr;
  let status = t(`social.login.states.${state?.status ?? 'loading'}`);
  if (code) status = t(`social.login.errors.${code}`);
  else if (busy) status = t(pendingAction === 'forget' ? 'social.login.forgetting' : 'social.login.states.preparing');
  else if (paused) status = t('social.login.signedInPaused');

  return <section className={connected ? 'qq-login qq-signed-in' : 'qq-login'} aria-label={t('social.login.accountLabel')}>
    <div className={qr ? 'qq-login-visual has-qr' : 'qq-login-visual'}>
      {qr ? <>
        <img src={qr.dataUrl} width={176} height={176} alt={t('social.login.qrAlt')} draggable={false}/>
        <span className="qq-login-expiry">{t('social.login.expires', {seconds:String(Math.max(0, Math.ceil((qr.expiresAt - now) / 1000)))})}</span>
      </> : <svg className="qq-login-symbol" viewBox="0 0 64 64" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
        {connected ? <><circle cx="32" cy="32" r="19"/><path d="m22 32 7 7 14-15"/></> :
          <><path d="M23 12H12v11m29-11h11v11M12 41v11h11m29-11v11H41"/><rect x="23" y="18" width="18" height="28" rx="4"/><path d="M29 40h6"/></>}
      </svg>}
    </div>
    <div className="qq-login-content">
      <div className="qq-login-heading">
        <h3>{t('social.login.accountLabel')}</h3>
        <Hint text={t(paused ? 'social.login.resumeHint' : 'social.login.hint')} side="down"/>
      </div>
      <div className="qq-login-feedback" role={code ? 'alert' : 'status'}>
        {name && <p className="qq-login-identity">{name}</p>}
        {(!name || code || paused || busy) && <p className={code ? 'qq-state-error' : 'qq-login-state'}>{status}</p>}
        {qr && state?.status === 'qr_pending' && <p>{t('social.login.scan')}</p>}
      </div>
      <Button className="config-action" variant={connected ? 'ghost' : 'solid'} size="sm"
        disabled={!state || busy || (!connected && (pending || state.status === 'stopping'))}
        onClick={connected ? onLogout : onLogin}>{t(action)}</Button>
    </div>
  </section>;
}
