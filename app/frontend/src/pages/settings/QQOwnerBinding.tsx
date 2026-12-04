import {useState} from 'react';
import {useT} from '../../i18n';
import {qqDisplayName} from '../../lib/qqDisplayName';
import {saveQQOwner,type SocialAccount} from '../../services/socialClient';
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
  const [number,setNumber] = useState('');
  const [saving,setSaving] = useState(false);
  const [error,setError] = useState('');
  const peer = number.trim();
  const ownAccount = !!peer && (peer === account.expectedSelfId || peer === account.actualSelfId);
  const valid = qqNumber.test(peer) && !ownAccount;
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
    return <section className="qq-owner" aria-label={label}>
      <FieldRow label={label}>
        <p className="qq-account-value qq-owner-name" role="status">{qqDisplayName(account.ownerPeerId,ownerName) || t('social.ownerConfigured')}</p>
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
    <FieldRow label={label} htmlFor="qq-owner-number">
      <div className="qq-owner-field">
        <input id="qq-owner-number" type="text" inputMode="numeric" autoComplete="off"
          aria-invalid={!!peer && !valid} placeholder={t('social.contactPlaceholder')}
          aria-describedby={error || ownAccount ? 'qq-owner-error' : undefined}
          value={number} disabled={saving} autoFocus={editing}
          onChange={event=>{setNumber(event.target.value);setError('');}}/>
        {(error || ownAccount) && <p id="qq-owner-error" role="alert" className="social-error">{t(error || 'social.ownerIsSelf')}</p>}
      </div>
      <div className="qq-owner-actions">
        {editing && account.ownerPeerId && <>
          <IconButton icon="trash" label={t('social.clearOwner')} tip={t('social.clearOwner')} danger disabled={saving} onClick={()=>void save(null)}/>
          <IconButton icon="close" label={t('common.cancel')} tip={t('common.cancel')} disabled={saving}
            onClick={()=>{setEditing(false);setError('');}}/>
        </>}
        <Button className="config-action" variant="ghost" size="sm" type="submit"
          disabled={saving || !valid || peer === account.ownerPeerId}>{t('common.save')}</Button>
      </div>
    </FieldRow>
  </form>;
}
