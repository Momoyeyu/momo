import {useEffect, useState} from 'react';
import {useT} from '../../i18n';
import {
  authorizeSystemPermission, desktopAccessChanged, isSystemPermissionGranted,
  readDesktopAccess, readSystemAccess, setDesktopConsent, type ApplicationScope, type SystemAccess,
} from '../../features/desktop/permissions';
import {DesktopPermissionAction} from '../../features/desktop/DesktopPermissionAction';
import FieldRow from '../../ui/FieldRow';
import IconButton from '../../ui/IconButton';
import Switch from '../../ui/Switch';

export default function DesktopSettings() {
  const t = useT();
  const native = !!window.momoDesktop;
  const [policy, setPolicy] = useState<Awaited<ReturnType<typeof readDesktopAccess>>>();
  const [system, setSystem] = useState<SystemAccess | 'error'>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<'desktopAccess.choiceError' | 'desktopAccess.settingsHelp' | 'permissions.error'>();
  const [policyFailed, setPolicyFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!native) return;
    let controller: AbortController;
    const refresh = () => {
      controller?.abort();
      controller = new AbortController();
      const {signal} = controller;
      void readDesktopAccess(signal).then(value => {
        if (signal.aborted) return;
        setPolicyFailed(false);
        setPolicy(value);
        if (!value.available) {
          setSystem(undefined);
          return;
        }
        // Only the desktop capability can offer system-level access.
        void readSystemAccess(signal)
          .then(status => {if (!signal.aborted) setSystem(status);})
          .catch(() => {if (!signal.aborted) setSystem('error');});
      }).catch(() => {
        if (signal.aborted) return;
        setPolicy(undefined);
        setSystem(undefined);
        setPolicyFailed(true);
      });
    };
    refresh();
    window.addEventListener('focus', refresh);
    window.addEventListener(desktopAccessChanged, refresh);
    return () => {
      controller.abort();
      window.removeEventListener('focus', refresh);
      window.removeEventListener(desktopAccessChanged, refresh);
    };
  }, [native, attempt]);

  function retry() {
    setPolicyFailed(false);
    setSystem(undefined);
    setAttempt(value => value + 1);
  }

  async function changeAccess(plugin: ApplicationScope, granted: boolean) {
    setSaving(true);
    setError(undefined);
    try {
      const updated = await setDesktopConsent(granted, plugin);
      setPolicy(previous => previous && {...previous, ...updated});
      if (updated.stopUnconfirmed) setError('permissions.error');
    } catch { setError('desktopAccess.choiceError'); }
    finally { setSaving(false); }
  }

  const desktop = t('desktopAccess.title');
  const browser = t('desktopAccess.browserAccess');
  const disabled = !native || !policy?.available || saving;
  const unavailable = native && policy?.available === false;
  const showSystem = native && policy?.available;
  const readError = policyFailed ? t('config.unavailable')
    : system === 'error' ? t('desktopAccess.checkError') : null;
  const retryRead = readError && <div className="desktop-config-status">
    <span className="config-read-error" role="alert">{readError}</span>
    <IconButton icon="retry" label={t('meeting.retry')} tip={t('meeting.retry')} onClick={retry}/>
  </div>;
  return <div className="desktop-config">
    <div className={showSystem ? 'config-split config-split-stack' : undefined}>
      <div className="desktop-config-column" role="group" aria-label={t('desktopAccess.accessGroup')}>
        <FieldRow label={desktop} hint={t(native ? 'desktopAccess.description' : 'config.nativeOnly')}>
          <Switch title={desktop} on={policy?.granted === true} disabled={disabled} onChange={on => void changeAccess('computer', on)}/>
        </FieldRow>
        <FieldRow label={browser} hint={t(native ? 'desktopAccess.browserHint' : 'config.nativeOnly')}>
          <Switch title={browser} on={policy?.browserGranted === true} disabled={disabled} onChange={on => void changeAccess('browser', on)}/>
        </FieldRow>
        {policyFailed && retryRead}
        {error && <p className="config-read-error" role="alert">{t(error)}</p>}
      </div>
      {showSystem && <div className="desktop-config-column" role="group" aria-label={t('desktopAccess.system')}>
        {system === 'error' ? retryRead : !system
          ? <span className="config-value" role="status">{t('config.loading')}</span>
          : (['screen', 'input'] as const).map(kind => <FieldRow key={kind} label={t('desktopAccess.' + kind)}>
              <DesktopPermissionAction kind={kind} granted={isSystemPermissionGranted(system, kind)} onClick={() => {
                setError(undefined);
                authorizeSystemPermission(kind, () => setError('desktopAccess.settingsHelp'));
              }}/>
            </FieldRow>)}
      </div>}
    </div>
    {unavailable && <p className="config-value" role="status">{t('activities.platformUnsupported')}</p>}
  </div>;
}
