import {useCallback, useEffect, useRef, useState} from 'react';
import type {IMAccount, IMProvider, IMRecord} from '../../../../../contracts/im';
import {useT} from '../../../i18n';
import {botRecords, changeBot, closeUnknown, IMError, imErrorKey, supportsGroups, type IMChange} from '../../../services/imClient';
import Button from '../../../ui/Button';
import IconButton from '../../../ui/IconButton';
import Select from '../../../ui/Select';
import Confirm from '../../../ui/Confirm';
import BotAccount from './BotAccount';
import BotPermissions from './BotPermissions';
import Records from './Records';
import SocialTabs, {type SocialTab} from './SocialTabs';
import '../../../styles/im.css';

interface Props {
  provider:IMProvider;
  accounts:IMAccount[];
  update:(accounts:IMAccount[])=>void;
  refresh:()=>Promise<void>;
  busy:(value:boolean)=>void;
}

function BotHistory({account, pending, finish}:{
  account:IMAccount; pending:boolean; finish:(record:IMRecord)=>Promise<boolean>;
}) {
  const t = useT();
  const [confirm,setConfirm] = useState<IMRecord>();
  const [revision,setRevision] = useState(0);
  const {provider,accountId} = account;
  const read = useCallback((signal:AbortSignal) => botRecords(provider,accountId,signal),[provider,accountId]);
  return <>
    <Records key={revision} read={read} label={() => t('social.recordActions.reply')} detail={row => <>
      {row.status === 'unknown' ? <>
        <p className="social-help">{t('im.unknown')}</p>
        {row.executorQuiescent === true
          ? <Button variant="ghost" size="sm" disabled={pending} onClick={() => setConfirm(row)}>{t('im.endWait')}</Button>
          : <p className="social-help">{t('im.endWaitHint')}</p>}
      </> : row.code && row.status !== 'closed_unknown' && <p className="social-error">{t(imErrorKey(row.code))}</p>}
    </>}/>
    {confirm && <Confirm title={t('im.endWait')} message={t('im.endWaitConfirm')} confirmLabel={t('im.endWait')}
      busy={pending} onCancel={() => setConfirm(undefined)}
      onConfirm={() => void finish(confirm).then(done => {
        setConfirm(undefined);
        if (done) setRevision(value => value+1);
      })}/>}
  </>;
}

export default function BotSettings({provider, accounts, update, refresh, busy}: Props) {
  const t = useT();
  const [selection, setSelection] = useState(accounts[0]?.accountId ?? '');
  const [tab,setTab] = useState<SocialTab>('account');
  const [pending,setPending] = useState(false);
  const [error,setError] = useState('');
  const active = useRef(true);
  const lock = useRef(false);
  const account = accounts.find(row => row.accountId === selection);
  const permissions = supportsGroups(provider) || provider.fields.includes('ownerPeerId');
  const slot = (value:string) => {
    if (lock.current) return;
    setSelection(value);
    setError('');
    setTab('account');
  };
  useEffect(() => {
    active.current = true;
    return () => {active.current = false;};
  }, []);
  const run = async (operation:()=>Promise<void>) => {
    if (lock.current) return false;
    lock.current = true;
    busy(true);
    setPending(true);
    setError('');
    try {
      await operation();
      return true;
    } catch (failure) {
      if (active.current) {
        setError(imErrorKey(failure instanceof IMError ? failure.code : undefined));
        await refresh();
      }
      return false;
    } finally {
      lock.current = false;
      if (active.current) {
        busy(false);
        setPending(false);
      }
    }
  };
  const apply = (change:IMChange) => run(async () => {
    const next = await changeBot(provider,account,change);
    if (!active.current) return;
    if (!account && accounts.some(row => row.accountId === next.accountId)) throw new IMError('STALE_CONFIG');
    update(account ? accounts.map(row => row.accountId === selection ? next : row) : [...accounts,next]);
    setSelection(next.accountId);
    if (change.action === 'register') setTab(permissions ? 'permissions' : 'account');
  });
  const slotLabel = (row:IMAccount,index:number) =>
    [t('im.slot',{n:String(index+1)}),row.appIdHint || row.selfIdHint].filter(Boolean).join(' · ');
  const key = JSON.stringify([selection,account?.policyRevision]);
  const unavailable = !!selection && !account;
  return <>
    <SocialTabs tab={tab} select={setTab} accountClass="im-account" panes={{
      account: <>
        {!!accounts.length && <div className="im-slots">
          {accounts.length > 1 || !account ?
            <Select label={t('im.selectAccount')} value={account?.accountId ?? ''} disabled={pending}
              onChange={slot} options={[
                ...accounts.map((row,index)=>({value:row.accountId,label:slotLabel(row,index)})),
                ...(!account ? [{value:'',label:t(unavailable ? 'social.status.unavailable' : 'im.addAccount')}] : []),
              ]}/>
            : <span>{slotLabel(account,0)}</span>}
          {account && <IconButton label={t('im.addAccount')} icon="plus" tip={t('im.addAccount')} disabled={pending} onClick={() => slot('')}/>}
        </div>}
        {unavailable ? <p role="alert" className="social-error">{t('im.errors.STALE_CONFIG')}</p> :
          tab === 'account' && <BotAccount key={key} account={account} provider={provider} apply={apply} busy={pending}
            cancel={!account && accounts.length ? () => slot(accounts[0].accountId) : undefined}
            permissions={() => setTab('permissions')}/>}
      </>,
      permissions: !permissions ? null : account?.configured
        ? <BotPermissions key={key} account={account} provider={provider} apply={apply} busy={pending}/>
        : <p className="social-empty-records">{t('im.needsSetup')}</p>,
      records: tab === 'records' && (account
        ? <BotHistory key={key} account={account} pending={pending}
            finish={record => run(async () => {
              await closeUnknown(account,record);
              if (active.current) await refresh();
            })}/>
        : <p className="social-empty-records">{t('im.needsSetup')}</p>),
    }}/>
    {error && <p role="alert" className="social-error im-failure">{t(error)}</p>}
  </>;
}
