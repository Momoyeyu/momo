import {useEffect,useState} from 'react';
import {useT} from '../../i18n';
import {ownerBinding,ownerChallenge,type SocialAccount} from '../../services/socialClient';
import Button from '../../ui/Button';

const qqNumber=/^[1-9][0-9]{4,11}$/;

export default function QQOwnerBinding({account,active,onOwnerChanged}:{account:SocialAccount;active:boolean;onOwnerChanged:(id:string|undefined)=>void}) {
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
