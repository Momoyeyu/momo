import {useDisclosure} from "@momoyeyu/momo-ui";
import {useId, useState, type FormEvent} from 'react';
import type {IMAccount, IMProvider, IMRegistration} from '../../../../../contracts/im';
import {connectionKey} from '../../../lib/socialDisplay';
import {useT} from '../../../i18n';
import {imErrorKey, type IMChange} from '../../../services/imClient';
import Button from '../../../ui/Button';
import FieldRow from '../../../ui/FieldRow';
import IconButton from '../../../ui/IconButton';
import Hint, {HelpButton} from '../../../ui/Hint';
import Confirm from '../../../ui/Confirm';

export type ApplyChange = (change: IMChange) => Promise<boolean>;

function SetupGuide() {
  const t = useT();
  const {trigger, open, id} = useDisclosure();
  return <>
    <HelpButton {...trigger} aria-label={t('im.guide')}/>
    {open && <ol id={id} className="im-guide">
      <li>{t('im.prepare')}</li>
      <li>{t('im.scopes')}</li>
      <li>{t('im.local')}</li>
      <li>{t('im.events')} <code>im.message.receive_v1</code></li>
      <li>{t('im.publish')}</li>
    </ol>}
  </>;
}

const identities = ['appId','tenantId','selfId'] as const;

function Credentials({provider, replacing, busy, apply, cancel}: {
  provider:IMProvider; replacing:boolean; busy:boolean; apply:ApplyChange; cancel?:()=>void;
}) {
  const t = useT();
  const id = useId();
  const secret = provider.auth === 'appSecret';
  const fields = identities.filter(key => provider.fields.includes(key));
  const save = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    const values: Omit<IMRegistration,'accountId'|'policyRevision'> = {};
    for (const key of fields) {
      const value = form.querySelector<HTMLInputElement>('[data-field=' + key + ']')?.value.trim();
      if (value) values[key] = value;
    }
    // This is the only read of a credential. Do not put it in component state,
    // confirmation text, settings patches or a retriable request.
    const input = form.querySelector<HTMLInputElement>('input[type=password]');
    if (input) {
      values.appSecret = input.value;
      input.value = '';
    }
    void apply({action:'register',values});
  };
  return <form onSubmit={save} className="im-credentials" autoComplete="off">
    <div className="im-section-heading">
      <h3>{t(replacing ? 'im.replace' : 'im.setup')}</h3>
      {provider.id === 'feishu' && <SetupGuide/>}
    </div>
    {replacing && <p className="im-warning">{t('im.replaceInfo')}</p>}
    {fields.map(field => {
      const optional = field === 'selfId' && secret;
      const help = optional ? t('im.selfHint') : field === 'tenantId' && provider.id === 'feishu' ? t('im.tenantHint') : undefined;
      return <FieldRow key={field} label={t('im.'+field)} htmlFor={id+field} hint={help}>
        <input id={id+field} data-field={field} type="text" spellCheck={false} autoComplete="off"
          autoCapitalize="off" required={!optional} maxLength={200} disabled={busy}
          placeholder={optional ? t('im.automatic') : undefined}/>
      </FieldRow>;
    })}
    {secret && <FieldRow label={t('im.appSecret')} htmlFor={id+'secret'} hint={t('im.secretHint')}>
      <input id={id+'secret'} type="password" required autoComplete="new-password"
        autoCapitalize="off" spellCheck={false} maxLength={4096} disabled={busy}/>
    </FieldRow>}
    <div className="im-actions">
      {cancel && <Button size="sm" variant="ghost" disabled={busy} onClick={cancel}>{t('common.cancel')}</Button>}
      <Button type="submit" size="sm" disabled={busy}>{t(busy ? 'social.saving' : replacing ? 'im.replace' : 'common.save')}</Button>
    </div>
  </form>;
}

export default function BotAccount({provider, account, apply, busy, cancel, permissions}: {
  provider:IMProvider; account?:IMAccount; busy:boolean; apply:ApplyChange; cancel?:()=>void; permissions:()=>void;
}) {
  const t = useT();
  const [editing,setEditing] = useState(false);
  const [clear,setClear] = useState(false);
  if (!account?.configured || editing) return <Credentials provider={provider} busy={busy}
    replacing={!!account?.configured} apply={apply} cancel={editing ? () => setEditing(false) : cancel}/>;
  const ready = !!account.ownerPeerIdHint || (account.permissions.groups && account.groupAllowlist.length > 0);
  const canStop = account.enabled || account.status === 'connecting' || account.status === 'connected';
  const secret = provider.auth === 'appSecret';
  const missing = secret && !account.hasCredential;
  const clearLabel = t(secret ? 'im.clear' : 'im.removeAccount');
  const paused = account.status === 'paused' && account.enabled;
  return <>
    <div className="im-status">
      <div className="im-section-heading">
        <h3>{t('im.identity')}</h3>
        <Hint label={t('im.identity')} text={t('im.inactive')}/>
        <span role="status" className="im-connection" data-status={account.status}>
          {t(paused ? 'im.paused' : connectionKey(account.status))}
        </span>
      </div>
      {canStop ? <Button variant="ghost" size="sm" disabled={busy}
          onClick={() => void apply({action:'disconnect'})}>{t('im.disconnect')}</Button>
        : !ready ? <Button size="sm" disabled={busy} onClick={permissions}>
            {t(provider.fields.includes('ownerPeerId') ? 'im.link' : 'im.groupsSetup')}
          </Button>
        : <Button size="sm" disabled={busy || missing}
            onClick={() => void apply({action:'connect'})}>{t('im.connect')}</Button>}
    </div>
    {(account.code || missing) && <p className="social-error" role="alert">{t(imErrorKey(account.code ?? 'AUTH_FAILED'))}</p>}
    <dl className="im-hints">
      {identities.filter(key => provider.fields.includes(key)).map(key =>
        <div key={key}><dt>{t('im.' + key)}</dt><dd dir="ltr">{account[`${key}Hint` as const] || '–'}</dd></div>)}
      {provider.auth === 'appSecret' && <div><dt>{t('im.appSecret')}</dt><dd>{t(missing ? 'im.unconfigured' : 'im.configured')}</dd></div>}
    </dl>
    <div className="im-actions">
      {secret && <Button size="sm" variant="ghost" disabled={busy} onClick={() => setEditing(true)}>{t('im.replace')}</Button>}
      <IconButton icon="trash" danger disabled={busy} label={clearLabel} tip={clearLabel} onClick={() => setClear(true)}/>
    </div>
    {clear && <Confirm title={clearLabel} message={t(secret ? 'im.clearConfirm' : 'im.removeAccountInfo')} danger busy={busy}
      confirmLabel={clearLabel} onCancel={() => setClear(false)}
      onConfirm={() => void apply({action:'clear'}).then(() => setClear(false))}/>}
  </>;
}
