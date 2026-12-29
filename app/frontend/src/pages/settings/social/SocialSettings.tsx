import {lazy, Suspense, useCallback, useEffect, useRef, useState} from 'react';
import {useT} from '../../../i18n';
import {platformName} from '../../../lib/socialDisplay';
import type {InstalledMod} from '../../../services/mods';
import {settingsForMod, socialAccounts, type SocialSettingsModel} from '../../../services/socialClient';
import DialogBackButton from '../../../ui/DialogBackButton';
import Modal from '../../../ui/Modal';
import '../../../styles/social.css';

const QQSettings = lazy(() => import('../QQSettings'));
const BotSettings = lazy(() => import('./BotSettings'));

export default function SocialSettings({mod, onClose}: {mod:InstalledMod; onClose:()=>void}) {
  const t = useT();
  const [model,setModel] = useState<SocialSettingsModel | null>();
  const [error,setError] = useState(false);
  const read = useRef<AbortController | null>(null);
  const writing = useRef(false);
  const invalidate = useCallback(() => {
    read.current?.abort();
    read.current = null;
  }, []);
  const refresh = useCallback(async () => {
    invalidate();
    const controller = new AbortController();
    read.current = controller;
    try {
      const directory = await socialAccounts(controller.signal);
      if (controller.signal.aborted) return;
      setModel(settingsForMod(directory,mod.id));
      setError(false);
    } catch {
      if (!controller.signal.aborted) setError(true);
    } finally {
      if (read.current === controller) read.current = null;
    }
  }, [mod.id,invalidate]);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    let active = true;
    async function poll() {
      if (!document.hidden && !writing.current && !read.current) await refresh();
      if (active) timer = setTimeout(poll,2500);
    }
    void poll();
    return () => { active = false; invalidate(); clearTimeout(timer); };
  }, [refresh,invalidate]);
  const update = (next:SocialSettingsModel) => {
    invalidate();
    setModel(next);
    setError(false);
  };
  const busy = (value:boolean) => {
    writing.current = value;
    if (value) invalidate();
  };
  const name = model?.kind === 'bot' ? platformName(model.provider.id,t,model.provider.name) : mod.name;
  const loading = <p role="status">{t('social.loading')}</p>;
  const heading = (slot?:string) => <>
    <header className="settings-dialog-heading social-modal-heading">
      <DialogBackButton onClick={onClose}/>
      <h2 title={name}>{name}</h2>
      {slot ? <span className="muted im-current-account">{slot}</span>
        : !error && <span className="muted">{t('social.accountSettings')}</span>}
      {error && !slot && <p role="alert" className="social-error qq-load-error">{t('social.loadError')}</p>}
    </header>
    {error && slot && <p role="alert" className="social-error im-failure">{t('social.loadError')}</p>}
  </>;
  return <Modal className={'social-modal ' + (mod.id === 'momo.qq' ? 'qq-settings' : 'im-settings')}
      label={t('social.modalTitle',{provider:name})} onClose={onClose}>
    <Suspense fallback={<>{heading()}{loading}</>}>
      {model?.kind === 'bot'
        ? <BotSettings key={model.provider.id} provider={model.provider} accounts={model.accounts} heading={heading}
            update={accounts => update({...model,accounts})} refresh={refresh} busy={busy}/>
        : <>{heading()}{model?.kind === 'native'
          ? <QQSettings account={model.account} refresh={refresh} busy={busy} update={account => update({kind:'native',account})}/>
          : !error && (model === null ? <p role="status">{t('im.disabled')}</p> : loading)}</>}
    </Suspense>
  </Modal>;
}
