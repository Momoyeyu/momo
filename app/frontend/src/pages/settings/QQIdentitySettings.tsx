import {useEffect,useState} from 'react';
import {useT} from '../../i18n';
import {ownerBinding,ownerChallenge,qqContactProfiles,saveQQContactProfile,type QQContactProfile,type SocialAccount} from '../../services/socialClient';
import Button from '../../ui/Button';
import Select from '../../ui/Select';

const qqNumber=/^[1-9][0-9]{4,11}$/;

export function QQOwnerBinding({account,active,onOwnerChanged}:{account:SocialAccount;active:boolean;onOwnerChanged:(id:string|undefined)=>void}) {
  const t=useT();
  const [number,setNumber]=useState(account.ownerPeerId??'');
  const [challenge,setChallenge]=useState<{code:string;expiresAt:number;peer:string}|null>(null);
  const [status,setStatus]=useState<'idle'|'waiting'|'expired'|'error'>('idle');

  useEffect(()=>{
    if(!active||!challenge)return;
    const controller=new AbortController();
    let timer:ReturnType<typeof setTimeout>;
    const poll=async()=>{
      try {
        const result=await ownerBinding(controller.signal);
        if(controller.signal.aborted)return;
        if(result.ownerPeerId===challenge.peer){
          setChallenge(null);
          onOwnerChanged(challenge.peer);
          return;
        }
      } catch {
        if(controller.signal.aborted)return;
      }
      if(Date.now()>=challenge.expiresAt){
        setChallenge(null);
        setStatus('expired');
      }else{
        timer=setTimeout(()=>void poll(),1500);
      }
    };
    void poll();
    return()=>{controller.abort();clearTimeout(timer);};
  },[active,challenge,onOwnerChanged]);

  const submit=async()=>{
    if(!ready||status==='waiting'||number.trim()===account.ownerPeerId)return;
    setChallenge(null);
    setStatus('waiting');
    try {
      const result=await ownerChallenge('qq',number.trim());
      setChallenge({code:result.challenge,expiresAt:Number(result.expiresAt)*1000,peer:number.trim()});
      onOwnerChanged(undefined);
      setStatus('idle');
    } catch {
      setStatus('error');
    }
  };
  const ready=account.enabled&&account.permissions.receive&&qqNumber.test(number.trim())&&number.trim()!==account.expectedSelfId;
  return <form className="qq-identity-form" onSubmit={event=>{event.preventDefault();void submit();}}>
    <label htmlFor="qq-owner-number">{t('social.myQQ')}</label>
    <div className="social-contact-add">
      <input id="qq-owner-number" type="text" inputMode="numeric" autoComplete="off" maxLength={12}
        value={number} onChange={event=>setNumber(event.target.value)} placeholder={t('social.contactPlaceholder')}/>
      <Button size="sm" type="submit" disabled={!ready||status==='waiting'||number.trim()===account.ownerPeerId}>{t('social.generateBinding')}</Button>
    </div>
    {challenge&&<div className="qq-binding-code" role="status">
      <p>{t('social.sendBinding',{id:account.expectedSelfId,player:challenge.peer})}</p>
      <code>{challenge.code}</code>
    </div>}
    <div className="qq-identity-feedback" role="status">
      {account.ownerPeerId?t('social.ownerVerified',{id:account.ownerPeerId}):status==='expired'?t('social.bindingExpired'):status==='error'?t('social.bindingError'):null}
    </div>
  </form>;
}

export function QQContactProfiles({account}:{account:SocialAccount}) {
  const t=useT();
  const selfId=account.expectedSelfId;
  const [profiles,setProfiles]=useState<Record<string,QQContactProfile>>({});
  const [number,setNumber]=useState('');
  const [group,setGroup]=useState('');
  const [alias,setAlias]=useState('');
  const [note,setNote]=useState('');
  const [status,setStatus]=useState<'loading'|'idle'|'saving'|'saved'|'error'>('loading');

  useEffect(()=>{
    if(!selfId)return;
    const controller=new AbortController();
    void qqContactProfiles(selfId,controller.signal).then(
      result=>{if(!controller.signal.aborted){setProfiles(result.profiles);setStatus('idle');}},
      ()=>{if(!controller.signal.aborted)setStatus('error');},
    );
    return()=>controller.abort();
  },[selfId]);

  const load=(id:string,scope:string)=>{
    const contact=profiles[id];
    const profile=scope?contact?.groups?.['group:'+scope]:contact;
    setNumber(id);
    setGroup(scope);
    setAlias(profile?.alias??'');
    setNote(profile?.note??'');
    setStatus('idle');
  };
  const refresh=async(clear=false)=>{
    if(busy||!qqNumber.test(number)||number===selfId)return;
    setStatus('saving');
    try {
      await saveQQContactProfile(selfId,number,group||undefined,clear?'':alias,clear?'':note);
      setProfiles((await qqContactProfiles(selfId)).profiles);
      if(clear){setAlias('');setNote('');}
      setStatus('saved');
    } catch {
      setStatus('error');
    }
  };
  if(!selfId)return <p className="social-help">{t('social.profileNeedsLogin')}</p>;
  const groups=account.permissions.groups?(account.groupAllowlist??[]):[];
  const selected=group?profiles[number]?.groups?.['group:'+group]:profiles[number];
  const busy=status==='saving'||status==='loading';
  return <form className="qq-identity-form" onSubmit={event=>{event.preventDefault();void refresh();}}>
    {Object.keys(profiles).length>0&&<Select label={t('social.knownProfiles')} value={profiles[number]?number:''}
      options={[{value:'',label:t('social.knownProfiles')},...Object.entries(profiles).map(([id,profile])=>({value:id,label:profile.alias?`${profile.alias} · ${id}`:id}))]}
      onChange={id=>load(id,group)} disabled={busy}/>}
    <div className="qq-profile-fields">
      <div>
        <label htmlFor="qq-profile-number">{t('social.contactQQ')}</label>
        <input id="qq-profile-number" type="text" inputMode="numeric" autoComplete="off" maxLength={12}
          value={number} onChange={event=>load(event.target.value,group)} disabled={busy}/>
      </div>
      <div>
        <span>{t('social.profileScope')}</span>
        <Select value={group} options={[{value:'',label:t('social.profilePrivate')},...groups.map(row=>({value:row.peerId,label:row.label||row.peerId}))]} onChange={scope=>load(number,scope)} label={t('social.profileScope')} disabled={busy}/>
      </div>
    </div>
    <label htmlFor="qq-profile-alias">{t('social.profileAlias')}</label>
    <input id="qq-profile-alias" value={alias} maxLength={80} onChange={event=>setAlias(event.target.value)} disabled={busy}/>
    <label htmlFor="qq-profile-note">{t('social.profileNote')}</label>
    <textarea id="qq-profile-note" value={note} maxLength={1000} rows={3} onChange={event=>setNote(event.target.value)} disabled={busy}/>
    <div className="qq-profile-actions">
      <span className="qq-identity-feedback" role="status">{status==='saved'?t('social.saved'):status==='error'?t('social.saveError'):selected?.noteSource?t(`social.noteBy.${selected.noteSource}`):null}</span>
      <Button size="sm" type="button" variant="ghost" disabled={busy||!(selected?.alias||selected?.note)} onClick={()=>void refresh(true)}>{t('social.clearProfile')}</Button>
      <Button size="sm" type="submit" disabled={busy||!qqNumber.test(number)||number===selfId}>{t('social.saveProfile')}</Button>
    </div>
  </form>;
}
