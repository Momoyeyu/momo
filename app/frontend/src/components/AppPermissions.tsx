import {useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore} from 'react';
import {currentLang, useT} from '../i18n';
import {DesktopPermissionAction} from '../features/desktop/DesktopPermissionAction';
import {
  readDesktopAccess, readSystemAccess, requestSystemAccess, isSystemPermissionGranted, setDesktopConsent,
  desktopAccessChanged, systemGuideEvent, type DesktopAccessPolicy, type SystemGuideRequest, type SystemAccess,
} from '../features/desktop/permissions';
import {
  checkDesktopPermissions, clearPermissionRequest, permissionRequestSnapshot, subscribePermissionRequest,
  type PermissionKind, type PermissionRequest,
} from '../services/desktopPermissionGate';
import Modal from '../ui/Modal';
import Button from '../ui/Button';
import Icon from '../ui/Icon';
import IconButton from '../ui/IconButton';
import '../styles/desktop-permissions.css';

type PermissionProgress = {request: PermissionRequest; shown: PermissionKind[]; missing: PermissionKind[]};
type AccessError = 'desktopAccess.checkError' | 'desktopAccess.choiceError' | 'desktopAccess.settingsHelp' | 'permissions.error';
const systemPermissions = ['screen', 'input'] as const;
const kinds = ['access', ...systemPermissions] as const;

export default function AppPermissions({ready, onChecked, onGuideVisibility}: {
  ready: boolean;
  onChecked: (checked: boolean) => void;
  onGuideVisibility: (visible: boolean) => void;
}) {
  const t = useT();
  const request = useSyncExternalStore(subscribePermissionRequest, permissionRequestSnapshot);
  const [progress, setProgress] = useState<PermissionProgress | null>(null);
  const [policy, setPolicy] = useState<DesktopAccessPolicy | null>(null);
  const [system, setSystem] = useState<SystemAccess | null>(null);
  const systemRead = useRef(0);
  const [checking, setChecking] = useState(false);
  const [guide, setGuide] = useState(false);
  const [follower, setFollower] = useState<SystemGuideRequest | null>(null);
  const activeFollower = useRef<SystemGuideRequest | null>(null);
  const [busy, setBusy] = useState(false);
  const working = useRef(false);
  const [error, setError] = useState<AccessError | null>(null);
  const guideVisible = ready && guide && policy?.available === true;
  const visible = guideVisible || (ready && !!request);
  // Reserve the first step before the curtain lifts, including the render
  // in which the first-run guide could otherwise grab focus.
  useLayoutEffect(() => { onGuideVisibility(guide || !!request); }, [guide, request, onGuideVisibility]);

  const refreshSystem = useCallback(async (signal?: AbortSignal) => {
    const version = ++systemRead.current;
    const isCurrent = () => version === systemRead.current && !signal?.aborted;
    try {
      const result = await readSystemAccess(signal);
      if (!isCurrent()) return;
      setSystem(result);
      setError(current => current === 'desktopAccess.checkError' ? null : current);
      return result;
    } catch (cause) {
      if (isCurrent()) throw cause;
    } finally {
      if (version === systemRead.current) setChecking(false);
    }
  }, []);

  // Reading a permission is advisory. It never owns the confirm/dismiss lock.
  const checkGuide = useCallback(() => {
    setChecking(true);
    void refreshSystem().catch(() => {
      setSystem(null);
      setError(current => current ?? 'desktopAccess.checkError');
    });
  }, [refreshSystem]);

  const refreshRequest = useCallback(async (current: PermissionRequest, signal?: AbortSignal) => {
    const missing = await checkDesktopPermissions(current.operation, signal, current.screenOnly);
    if (signal?.aborted || permissionRequestSnapshot() !== current) return false;
    setProgress(previous => {
      const shown = new Set(previous?.request === current ? previous.shown : current.missing);
      missing.forEach(kind => shown.add(kind));
      return {request: current, shown: kinds.filter(kind => shown.has(kind)), missing};
    });
    return missing.length === 0;
  }, []);

  useEffect(() => {
    if (!window.momoDesktop) return;
    // Inspect the saved choice while the title paints. A slow optional check
    // must not interrupt setup after the player has started using the app.
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(1500)]);
    async function prepare() {
      try {
        const value = await readDesktopAccess(signal);
        if (signal.aborted || !value.available || value.granted === false) return;
        setPolicy(value);
        if (value.granted === null) {
          setGuide(true);
          return;
        }
        const current = await refreshSystem(signal);
        if (current && (!current.screenPermission || !current.inputPermission)) setGuide(true);
      } catch {
        // No decision is written. Settings and an explicit operation can retry.
      } finally {
        if (!controller.signal.aborted) onChecked(true);
      }
    }
    void prepare();
    return () => controller.abort();
  }, [onChecked, refreshSystem]);

  // The first decision never waits for the macOS rows. This read may finish
  // after dismissal, but can never open a dialog or change consent.
  useEffect(() => {
    if (!guideVisible || policy?.granted !== null) return;
    checkGuide();
    return () => { systemRead.current++; };
  }, [guideVisible, policy?.granted, checkGuide]);

  useEffect(() => {
    if (!ready || !window.momoDesktop) return;
    const controller = new AbortController();
    const {signal} = controller;
    // A background check cannot replace a failed save with a request to grant access.
    const showError = () => { if (!signal.aborted) setError(current => current ?? 'desktopAccess.checkError'); };
    const refresh = () => {
      const current = permissionRequestSnapshot();
      if (current) void refreshRequest(current, signal).catch(showError);
      if (guideVisible) checkGuide();
    };
    const closeFollower = () => {
      if (!activeFollower.current) return;
      activeFollower.current = null;
      setFollower(null);
      window.dispatchEvent(new Event(desktopAccessChanged));
      refresh();
    };
    const unsubscribe = window.momoDesktop.onPermissionGuideClosed?.(closeFollower);
    window.addEventListener('focus', refresh);
    return () => {
      unsubscribe?.();
      controller.abort();
      window.removeEventListener('focus', refresh);
    };
  }, [ready, guideVisible, refreshRequest, checkGuide]);

  const openSystem = useCallback(async (entry: SystemGuideRequest) => {
    const bridge = window.momoDesktop;
    if (!bridge || activeFollower.current) return;
    const {kind} = entry;
    if (bridge.openPermissionGuide && bridge.onPermissionGuideClosed) {
      activeFollower.current = entry;
      setFollower(entry);
      try {
        await bridge.openPermissionGuide(kind, {
          language: currentLang(),
          title: t('desktopAccess.' + kind),
          instructions: t('desktopAccess.guideInstructions'),
          manualInstructions: t('desktopAccess.settingsHelp'),
          dragLabel: 'momo.app',
          closeLabel: t('desktopAccess.guideClose'),
          revealLabel: t('desktopAccess.guideReveal'),
        });
      } catch (cause) {
        if (activeFollower.current === entry) {
          activeFollower.current = null;
          setFollower(null);
          await bridge.closePermissionGuide?.().catch(() => {});
        }
        throw cause;
      }
      return;
    }
    if (bridge.requestSystemPermission) {
      await bridge.requestSystemPermission(kind);
      await refreshSystem();
    } else {
      const result = await requestSystemAccess(kind);
      systemRead.current++;
      setChecking(false);
      setSystem(result);
    }
    window.dispatchEvent(new Event(desktopAccessChanged));
    const current = permissionRequestSnapshot();
    if (current) await refreshRequest(current);
  }, [refreshRequest, refreshSystem, t]);

  useEffect(() => {
    if (!ready || !window.momoDesktop) return;
    const authorize = (event: Event) => {
      const entry = (event as CustomEvent<SystemGuideRequest>).detail;
      void openSystem(entry).catch(() => entry.onError ? entry.onError() : setError('desktopAccess.settingsHelp'));
    };
    window.addEventListener(systemGuideEvent, authorize);
    return () => window.removeEventListener(systemGuideEvent, authorize);
  }, [ready, openSystem]);

  useEffect(() => () => {
    if (activeFollower.current) {
      activeFollower.current = null;
      void window.momoDesktop?.closePermissionGuide?.().catch(() => {});
    }
  }, []);

  useEffect(() => {
    if (!follower) return;
    const controller = new AbortController();
    const {signal} = controller;
    let timer: ReturnType<typeof setTimeout>;
    let granted = false;
    async function poll() {
      try {
        const current = await refreshSystem(signal);
        if (signal.aborted || activeFollower.current !== follower) return;
        const next = isSystemPermissionGranted(current ?? null, follower!.kind);
        if (next && !granted) {
          const currentRequest = permissionRequestSnapshot();
          if (currentRequest) await refreshRequest(currentRequest, signal);
          if (signal.aborted || activeFollower.current !== follower) return;
          await window.momoDesktop?.setPermissionGuideGranted?.(true);
          granted = true;
        }
      } catch { /* Retry transient check and bridge failures while the guide is open. */ }
      if (!signal.aborted) timer = setTimeout(() => void poll(), 800);
    }
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [follower, refreshRequest, refreshSystem]);

  async function run(action: () => Promise<void>, failure: AccessError = 'permissions.error') {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setError(null);
    try { await action(); }
    catch { setError(failure); }
    finally { working.current = false; setBusy(false); }
  }

  function decide(granted: boolean) {
    return run(async () => {
      const updated = await setDesktopConsent(granted);
      setPolicy(previous => previous && {...previous, ...updated});
      setGuide(false);
    }, 'desktopAccess.choiceError');
  }

  if (!visible || follower) return null;
  const current = progress?.request === request ? progress : null;
  const missing = request ? current?.missing ?? request.missing : [];
  const shown = request ? current?.shown ?? request.missing : systemPermissions;
  const complete = !checking && system?.screenPermission && system.inputPermission;
  const title = t(request ? 'desktopAccess.requestTitle' : 'desktopAccess.title');
  const dismiss = () => {
    if (working.current) return;
    if (request) {
      setProgress(null);
      setError(null);
      if (clearPermissionRequest(request) && request.cancelAction) void run(request.cancelAction);
    } else if (policy?.granted === null) void decide(false);
    else setGuide(false);
  };
  const grantAccess = async (current: PermissionRequest) => {
    const updated = await setDesktopConsent(true);
    setPolicy(previous => previous && {...previous, ...updated});
    await refreshRequest(current);
  };
  return <Modal className="desktop-permission-modal" label={title} onClose={dismiss}>
    <header className="desktop-permission-header">
      <img src="/brand/momo-icon.svg" alt="" width="32" height="32"/>
      <h2>{title}</h2>
      <Button className="icon-btn" variant="ghost" aria-label={t('desktopAccess.close')} disabled={busy} onClick={dismiss}><Icon name="close"/></Button>
    </header>
    <section aria-label={t(request ? 'desktopAccess.accessGroup' : 'desktopAccess.system')} className="desktop-permission-rows">
      {shown.map(kind => {
        const granted = request ? !missing.includes(kind) : kind !== 'access' && isSystemPermissionGranted(system, kind);
        return <div className="desktop-permission-row" key={kind}>
          <strong>{t(kind === 'access' ? 'desktopAccess.title' : 'desktopAccess.' + kind)}</strong>
          <DesktopPermissionAction kind={kind} granted={granted} disabled={busy || (!request && !system)} onClick={() => {
            if (kind !== 'access') void run(() => openSystem({kind}), 'desktopAccess.settingsHelp');
            else if (request) void run(() => grantAccess(request));
          }}/>
        </div>;
      })}
    </section>
    {error && <div className="desktop-permission-error">
      <span role="alert">{t(request ? 'permissions.error' : error)}</span>
      {!request && error === 'desktopAccess.checkError' && <IconButton icon="retry"
        label={t('meeting.retry')} tip={t('meeting.retry')} disabled={busy || checking}
        onClick={checkGuide}/>}
    </div>}
    <footer className="desktop-permission-footer">
      {request ? <>
        <div className="desktop-permission-buttons">
          <Button variant="ghost" disabled={busy} onClick={dismiss}>{t(request.screenOnly ? 'petObservation.companion' : 'desktopAccess.cancelOperation')}</Button>
          <Button disabled={busy || missing.length > 0} onClick={() => void run(async () => {
            if (!await refreshRequest(request) || !clearPermissionRequest(request)) return;
            setProgress(null);
            setGuide(false);
            await request.continueAction();
          })}>{t('desktopAccess.continueOperation')}</Button>
        </div>
      </> : <div className="desktop-permission-buttons">
        {policy?.granted && <Button variant="ghost" disabled={busy} onClick={() => void decide(false)}>{t('desktopAccess.disable')}</Button>}
        <Button variant="ghost" disabled={busy} onClick={dismiss}>{t(policy?.granted ? 'browser.dismiss' : 'desktopAccess.later')}</Button>
        <Button disabled={!complete || busy} onClick={() => void decide(true)}>{t('desktopAccess.enable')}</Button>
      </div>}
    </footer>
  </Modal>;
}
