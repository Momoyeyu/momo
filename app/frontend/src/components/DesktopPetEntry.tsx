import {useEffect, useRef, useState} from 'react';
import {useT} from '../i18n';
import {currentRoute} from '../router';
import {meetingIdentity} from '../services/meetingClient';
import {readMinecraftStatus} from '../services/minecraftClient';
import {gameWindowInUse} from '../services/minecraftWindow';
import {setDesktopMode} from '../services/desktopWindow';
import {checkDesktopPermissions, openPermissionRequest, clearPermissionRequest, type PermissionRequest} from '../services/desktopPermissionGate';
import {readDesktopAccess} from '../features/desktop/permissions';
import Modal from '../ui/Modal';
import Button from '../ui/Button';
import Icon from '../ui/Icon';

export default function DesktopPetEntry({gameWindow = false}: {gameWindow?: boolean}) {
  const t = useT();
  const [choice, setChoice] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<'screen' | 'window' | null>(null);
  const attempt = useRef(0);
  const guide = useRef<PermissionRequest | undefined>(undefined);

  useEffect(() => () => {
    attempt.current++;
    if (guide.current) clearPermissionRequest(guide.current);
  }, []);

  async function enter(selected?: 'observe' | 'companion') {
    if (busy) return;
    const id = ++attempt.current;
    const lease = meetingIdentity()?.leaseId;
    const current = () => !!lease && attempt.current === id && meetingIdentity()?.leaseId === lease && currentRoute() === 'chat';
    const switchMode = async (observe: boolean) => {
      if (!current()) return;
      setChoice(false);
      try { await setDesktopMode('pet', observe && !gameWindowInUse()); }
      catch { if (current()) setError('window'); }
    };
    setBusy(true);
    setError(null);
    try {
      if (selected === 'companion') { await switchMode(false); return; }
      if (gameWindow) {
        // Carry only the selected game window into the pet. Never extend it to the desktop.
        if (gameWindowInUse()) { await switchMode(false); return; }
        const game = await readMinecraftStatus(true);
        if (!current()) return;
        if (game.active && game.mode === 'window') { await switchMode(false); return; }
      }
      if (selected === undefined) {
        const policy = await readDesktopAccess();
        if (!current()) return;
        if (!policy.available) { await switchMode(false); return; }
        if (!policy.granted) { setChoice(true); return; }
      }
      const missing = await checkDesktopPermissions('observe', undefined, true);
      if (!current()) return;
      if (!missing.length) { await switchMode(true); return; }
      setChoice(false);
      const request: PermissionRequest = {
        operation: 'observe', screenOnly: true, missing,
        continueAction: () => switchMode(true),
        cancelAction: () => switchMode(false),
      };
      guide.current = request;
      openPermissionRequest(request);
    } catch {
      if (current()) { setError('screen'); setChoice(true); }
    } finally {
      setBusy(false);
    }
  }

  return <>
    <Button className="tb tip" data-tip={t('desktop.enter')} data-tip-detail={t('desktop.enterHint')}
      aria-label={t('desktop.enter')} disabled={busy} onClick={() => void enter()}><Icon name="desktop"/></Button>
    {error === 'window' && !choice && <div role="alert" className="desktop-action-error">{t('desktop.error')}</div>}
    {choice && <Modal label={t('petObservation.title')} className="confirm-box" onClose={() => void enter('companion')}>
      <h2 className="confirm-title">{t('petObservation.title')}</h2>
      <p className="confirm-text">{t('petObservation.description')}</p>
      {error === 'screen' && <p role="alert">{t('petObservation.error')}</p>}
      <div className="modal-foot">
        <Button variant="ghost" disabled={busy} onClick={() => void enter('companion')}>{t('petObservation.companion')}</Button>
        <Button disabled={busy} onClick={() => void enter('observe')}>{t('petObservation.allow')}</Button>
      </div>
    </Modal>}
  </>;
}
