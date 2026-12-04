import {useState} from 'react';
import {useT} from '../../i18n';
import {qqDisplayName} from '../../lib/qqDisplayName';
import {saveQQOwner,type SocialAccount} from '../../services/socialClient';
import Button from '../../ui/Button';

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

  if (account.ownerPeerId && !editing) {
    return <section className="qq-identity-form" aria-label={t('social.myQQ')}>
      <span className="qq-owner-label">{t('social.myQQ')}</span>
      <div className="qq-owner-summary">
        <p role="status">{qqDisplayName(account.ownerPeerId,ownerName) || t('social.ownerConfigured')}</p>
        <Button size="sm" variant="ghost" onClick={()=>{
          setNumber(account.ownerPeerId!);
          setError('');
          setEditing(true);
        }}>{t('common.edit')}</Button>
      </div>
    </section>;
  }
  return <form className="qq-identity-form" onSubmit={event=>{
    event.preventDefault();
    if (valid && peer !== account.ownerPeerId) void save(peer);
  }}>
    <label htmlFor="qq-owner-number">{t('social.myQQ')}</label>
    <div className="social-contact-add">
      <input id="qq-owner-number" type="text" inputMode="numeric" autoComplete="off"
        aria-invalid={!!peer && !valid} placeholder={t('social.contactPlaceholder')}
        value={number} disabled={saving} onChange={event=>{setNumber(event.target.value);setError('');}}/>
      <Button size="sm" type="submit" disabled={saving || !valid || peer === account.ownerPeerId}>{t('common.save')}</Button>
    </div>
    {editing && account.ownerPeerId && <div className="qq-owner-actions">
      <Button size="sm" variant="ghost" disabled={saving} onClick={()=>void save(null)}>{t('social.clearOwner')}</Button>
      <Button size="sm" variant="ghost" disabled={saving} onClick={()=>{setEditing(false);setError('');}}>{t('common.cancel')}</Button>
    </div>}
    {(error || ownAccount) && <p role="alert" className="social-error">{t(error || 'social.ownerIsSelf')}</p>}
  </form>;
}
