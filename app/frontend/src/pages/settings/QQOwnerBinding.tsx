import {useEffect,useLayoutEffect,useRef,useState} from 'react';
import {useT} from '../../i18n';
import {qqDisplayName} from '../../lib/qqDisplayName';
import {qqNames,saveQQOwner,type SocialAccount} from '../../services/socialClient';
import Button from '../../ui/Button';
import FieldRow from '../../ui/FieldRow';
import IconButton from '../../ui/IconButton';

const qqNumber = /^[1-9][0-9]{4,11}$/;

export default function QQOwnerBinding({account,ownerName,onAccountChanged,refresh}:{
  account:SocialAccount;
  ownerName?:string;
  onAccountChanged:(account:SocialAccount)=>void;
  refresh:()=>Promise<void>;
}) {
  const t = useT();
  const [editing,setEditing] = useState(false);
  const ownerRow = useRef<HTMLElement>(null);
  const restoreEdit = useRef(false);
  useLayoutEffect(() => {
    if (editing || !restoreEdit.current) return;
    restoreEdit.current = false;
    ownerRow.current?.querySelector<HTMLButtonElement>('.icon-btn')?.focus();
  },[editing]);
  const [number,setNumber] = useState('');
  const [saving,setSaving] = useState(false);
  const [error,setError] = useState('');
  const peer = number.trim();
  const ownAccount = !!peer && (peer === account.expectedSelfId || peer === account.actualSelfId);
  const valid = qqNumber.test(peer) && !ownAccount;
  // Resolve a display hint only. Saving a number is a distinct local action
  // and must remain available before login or when the directory is offline.
  const online = account.enabled && account.status === 'connected'
    && !!account.expectedSelfId && account.expectedSelfId === account.actualSelfId;
  const target = online && valid && !saving && peer !== account.ownerPeerId ? peer : '';
  const [lookup,setLookup] = useState<{key:string;name?:string}>();
  const revision = account.policyRevision;
  const key = JSON.stringify([account.accountId,account.expectedSelfId,revision,target]);
  useEffect(() => {
    if (!target) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void qqNames(account.expectedSelfId,[target],controller.signal,true).then(response => {
        if (controller.signal.aborted || response.selfId !== account.expectedSelfId) return;
        const friend = response.conversations.find(item => item.peerId === target);
        setLookup({key,name:qqDisplayName(target,friend?.remark,friend?.nickname)});
      }).catch(() => { /* A failed query says nothing about the number. */ });
    },400);
    return () => { clearTimeout(timer); controller.abort(); };
  },[account.expectedSelfId,key,target]);
  const resolvedOwner = online && ownerName === '' ? t('social.ownerUnmatched') : ownerName;
  const preview = peer === account.ownerPeerId ? resolvedOwner
    : lookup?.key === key ? lookup.name || t('social.ownerUnmatched') : undefined;
  const save = async (peerId:string|null) => {
    if (saving || (peerId !== null && !valid)) return;
    setSaving(true);
    setError('');
    try {
      const next = await saveQQOwner(account,peerId);
      onAccountChanged(next);
      setEditing(false);
      setNumber('');
    } catch (e) {
      if (e instanceof Error && 'status' in e && e.status === 409) {
        setError('social.ownerChanged');
        await refresh().catch(()=>setError('social.saveError'));
      } else {
        setError('social.saveError');
      }
    } finally {
      setSaving(false);
    }
  };

  const label = t('social.myQQ');
  if (account.ownerPeerId && !editing) {
    return <section ref={ownerRow} className="qq-owner" aria-label={label}>
      <FieldRow label={label} hint={t('social.ownerHint')}>
        <p className="qq-account-value qq-owner-name" role="status">{qqDisplayName(account.ownerPeerId,resolvedOwner) || t('social.ownerConfigured')}</p>
        <IconButton icon="edit" label={t('common.edit')} tip={t('common.edit')} onClick={()=>{
          setNumber(account.ownerPeerId!);
          setError('');
          setEditing(true);
        }}/>
      </FieldRow>
    </section>;
  }
  return <form className="qq-owner qq-owner-form" onSubmit={event=>{
    event.preventDefault();
    if (valid && peer !== account.ownerPeerId) void save(peer);
  }}>
    <FieldRow label={label} htmlFor="qq-owner-number" hint={t('social.ownerHint')}>
      <div className="qq-owner-field">
        <input id="qq-owner-number" type="text" inputMode="numeric" autoComplete="off"
          className={preview?'has-preview':undefined}
          aria-invalid={!!peer && !valid} placeholder={t('social.contactPlaceholder')}
          aria-describedby={error || ownAccount ? 'qq-owner-error' : preview ? 'qq-owner-preview' : undefined}
          value={number} disabled={saving} autoFocus={editing}
          onChange={event=>{setNumber(event.target.value);setError('');}}/>
        {preview && !error && !ownAccount && <span id="qq-owner-preview" role="status"
          className="qq-owner-preview" title={preview} dir="auto">{preview}</span>}
        {(error || ownAccount) && <p id="qq-owner-error" role="alert" className="social-error">{t(error || 'social.ownerIsSelf')}</p>}
      </div>
      <div className="qq-owner-actions">
        {editing && account.ownerPeerId && <>
          <IconButton icon="trash" label={t('social.clearOwner')} tip={t('social.clearOwner')} danger disabled={saving} onClick={()=>void save(null)}/>
          <IconButton icon="close" label={t('common.cancel')} tip={t('common.cancel')} disabled={saving}
            onClick={event=>{restoreEdit.current=event.detail===0;setEditing(false);setError('');}}/>
        </>}
        <Button className="config-action" variant="ghost" size="sm" type="submit"
          disabled={saving || !valid || peer === account.ownerPeerId}>{t('common.save')}</Button>
      </div>
    </FieldRow>
  </form>;
}
