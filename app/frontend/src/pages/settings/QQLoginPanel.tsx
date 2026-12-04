import {useEffect, useState} from 'react';
import {useT} from '../../i18n';
import {qqDisplayName} from '../../lib/qqDisplayName';
import {visibleQQRuntime, type QQLoginErrorCode, type QQRuntimeAction, type QQRuntimeState} from '../../services/qqRuntimeClient';
import Button from '../../ui/Button';
import FieldRow from '../../ui/FieldRow';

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
  const action = connected ? 'social.login.forget' : pending ? 'social.login.loggingIn' : 'social.login.begin';
  const qr = state?.qr;
  let status = t(`social.login.states.${state?.status ?? 'loading'}`);
  if (code) status = t(`social.login.errors.${code}`);
  else if (busy) status = t(pendingAction === 'forget' ? 'social.login.forgetting' : 'social.login.states.preparing');
  else if (paused) status = t('social.login.signedInPaused');

  return <section className={connected ? 'qq-login qq-signed-in' : 'qq-login'} aria-label={t('social.login.accountLabel')}>
    <FieldRow label={t('social.login.accountLabel')} hint={t(paused ? 'social.login.resumeHint' : 'social.login.hint')}>
      <div className="qq-account-value" role={code ? 'alert' : 'status'}>
        {name && <p className="qq-login-identity">{name}</p>}
        {(!name || code || paused || busy) && <p className={code ? 'qq-state-error' : 'qq-login-state'}>{status}</p>}
      </div>
      {state && <Button className="config-action" variant={connected ? 'ghost' : 'solid'} size="sm"
        disabled={busy || (!connected && (pending || state.status === 'stopping'))}
        onClick={connected ? onLogout : onLogin}>{t(action)}</Button>}
    </FieldRow>
    {qr && <div className="qq-scan">
      <div className="qq-scan-content">
        <img src={qr.dataUrl} width={156} height={156} alt={t('social.login.qrAlt')} draggable={false}/>
        <div className="qq-scan-copy">
          <p>{t('social.login.scan')}</p>
          <span className="qq-login-expiry">{t('social.login.expires', {seconds:String(Math.max(0, Math.ceil((qr.expiresAt - now) / 1000)))})}</span>
        </div>
      </div>
    </div>}
  </section>;
}
