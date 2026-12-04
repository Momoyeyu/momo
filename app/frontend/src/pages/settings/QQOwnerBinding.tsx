import {qqDisplayName} from '../../lib/qqDisplayName';
import {useEffect,useRef,useState} from 'react';
import {useT} from '../../i18n';
import {ownerBinding,ownerChallenge,type QQOwnerBindingState,type SocialAccount} from '../../services/socialClient';
import Button from '../../ui/Button';

const qqNumber=/^[1-9][0-9]{4,11}$/;
const issueErrors:Record<string,string>={
  QQ_LOGIN_REQUIRED:'bindingLoginRequired',
  QQ_LISTENER_UNAVAILABLE:'bindingUnavailable',
  QQ_BINDING_DENIED:'bindingDenied',
};

export default function QQOwnerBinding({account,ownerName,active,onOwnerChanged}:{account:SocialAccount;ownerName?:string;active:boolean;onOwnerChanged:(id:string|undefined)=>void}) {
  const t=useT();
  const [number,setNumber]=useState('');
  const [editing,setEditing]=useState(false);
  const [issued,setIssued]=useState<{code:string;peer:string;expiresAt:number}|null>(null);
  const [binding,setBinding]=useState<QQOwnerBindingState|null>(null);
  const [submitting,setSubmitting]=useState(false);
  const [issueError,setIssueError]=useState('');
  const [readError,setReadError]=useState(false);
  const [copyState,setCopyState]=useState<'idle'|'copied'|'select'>('idle');
  const requestVersion=useRef(0);
  const codeRef=useRef<HTMLElement>(null);

  useEffect(()=>()=>{requestVersion.current++;},[]);

  useEffect(()=>{
    if(!active||submitting||!account.enabled)return;
    const controller=new AbortController();
    const version=requestVersion.current;
    let timer:ReturnType<typeof setTimeout>;
    let expiresAt=issued?.expiresAt;
    const current=()=>!controller.signal.aborted && version===requestVersion.current;
    const poll=async()=>{
      try {
        const next=await ownerBinding(controller.signal);
        if(!current())return;
        setReadError(false);
        setBinding(next);
        if(next.ownerPeerId && next.ownerPeerId!==account.ownerPeerId){
          onOwnerChanged(next.ownerPeerId);
          const owner=next.ownerPeerId;
          setNumber(value=>value||owner);
        }
        if(next.challengeStatus!=='waiting' && next.challengeStatus!=='sender_mismatch')return;
        expiresAt=next.expiresAt??undefined;
        if(next.peerId)setNumber(value=>value||next.peerId||'');
      } catch {
        if(!current()||!expiresAt)return;
        setReadError(true);
      }
      if(expiresAt && Date.now()>=expiresAt*1000){
        setBinding(previous=>previous && {...previous,challengeStatus:'expired'});
        setReadError(false);
        return;
      }
      timer=setTimeout(()=>void poll(),1200);
    };
    void poll();
    return()=>{controller.abort();clearTimeout(timer);};
  },[active,submitting,issued,account.enabled,account.ownerPeerId,onOwnerChanged]);

  const peer=number.trim();
  const canVerify=(target:string)=>account.enabled&&qqNumber.test(target)&&target!==account.expectedSelfId&&target!==account.ownerPeerId;
  const submit=async(target:string)=>{
    if(!canVerify(target)||submitting)return;
    setNumber(target);
    const version=++requestVersion.current;
    setSubmitting(true);
    setIssued(null);
    setBinding(null);
    setReadError(false);
    setIssueError('');
    setCopyState('idle');
    try {
      const result=await ownerChallenge('qq',target);
      if(version!==requestVersion.current)return;
      setEditing(false);
      setIssued({code:result.challenge,expiresAt:result.expiresAt,peer:target});
      setBinding({ownerPeerId:null,peerId:target,expiresAt:result.expiresAt,challengeStatus:'waiting'});
      onOwnerChanged(undefined);
    } catch(error) {
      if(version!==requestVersion.current)return;
      setIssueError(error instanceof Error ? issueErrors[error.message]??'bindingError' : 'bindingError');
    } finally {
      if(version===requestVersion.current)setSubmitting(false);
    }
  };
  const waiting=binding?.challengeStatus==='waiting'||binding?.challengeStatus==='sender_mismatch';
  const detected=binding?.challengeStatus==='sender_mismatch' && binding.senderPeerId && canVerify(binding.senderPeerId)?binding.senderPeerId:null;
  const code=account.enabled&&binding?.challengeStatus==='waiting'&&!readError&&issued?.peer===binding?.peerId&&issued?.expiresAt===binding?.expiresAt?issued?.code:null;
  const copy=async()=>{
    if(!code)return;
    const version=requestVersion.current;
    try {
      await navigator.clipboard.writeText(code);
      if(version===requestVersion.current)setCopyState('copied');
    } catch {
      if(!codeRef.current||version!==requestVersion.current)return;
      const range=document.createRange();
      range.selectNodeContents(codeRef.current);
      const selection=window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      setCopyState('select');
    }
  };
  const targetAccount=account.selfNickname?.trim()?account.selfNickname.trim()+' ('+account.expectedSelfId+')':account.expectedSelfId;
  let feedback='';
  if(submitting)feedback=t('social.bindingPreparing');
  else if(issueError)feedback=t(`social.${issueError}`);
  else if(!account.enabled && qqNumber.test(peer))feedback=t('social.bindingLoginRequired');
  else if(readError)feedback=t('social.bindingReadFailed');
  else if(binding?.challengeStatus==='sender_mismatch')feedback=detected?t('social.bindingDetected',{id:detected}):t('social.bindingMismatch');
  else if(binding?.challengeStatus==='unavailable')feedback=t('social.bindingUnavailable');
  else if(binding?.challengeStatus==='expired')feedback=t('social.bindingExpired');
  else if(waiting && !code)feedback=t('social.bindingPending',{id:binding?.peerId??''});


  if(account.ownerPeerId && !editing && !waiting){
    const boundName=qqDisplayName(account.ownerPeerId,ownerName);
    return <section className="qq-identity-form" aria-label={t('social.myQQ')}>
      <div className="qq-owner-summary">
        <p role="status">{boundName?t('social.ownerVerified',{id:boundName}):t('social.playerVerified')}</p>
        <Button size="sm" variant="ghost" onClick={()=>{setNumber('');setIssueError('');setEditing(true);}}>
          {t('social.changeBinding')}
        </Button>
      </div>
    </section>;
  }
  return <form className="qq-identity-form" onSubmit={event=>{event.preventDefault();void submit(peer);}}>
    <label htmlFor="qq-owner-number">{t('social.myQQ')}</label>
    <div className="social-contact-add">
      <input id="qq-owner-number" type="text" inputMode="numeric" autoComplete="off" maxLength={12}
        value={number} disabled={submitting} onChange={event=>{setNumber(event.target.value);setIssueError('');}} placeholder={t('social.contactPlaceholder')}/>
      <Button size="sm" type="submit" disabled={!canVerify(peer)||submitting}>{t(waiting?'social.regenerateBinding':'social.generateBinding')}</Button>
    </div>
    {code&&issued&&<div className="qq-binding-code">
      <p>{t('social.sendBinding',{id:targetAccount,player:issued.peer})}</p>
      <div className="qq-binding-copy">
        <code ref={codeRef}>{code}</code>
        <Button size="sm" variant="ghost" onClick={()=>void copy()}>{t(copyState==='copied'?'social.bindingCopied':'social.copyBinding')}</Button>
      </div>
      {copyState==='select'&&<p>{t('social.bindingCopySelection')}</p>}
    </div>}
    {editing&&account.ownerPeerId&&<Button size="sm" className="qq-binding-retry" variant="ghost" disabled={submitting} onClick={()=>setEditing(false)}>{t('common.cancel')}</Button>}
    <div className="qq-identity-feedback" role="status">{feedback}</div>
    {detected&&!submitting&&!readError&&<Button className="qq-binding-retry" size="sm" variant="ghost" onClick={()=>void submit(detected)}>{t('social.bindingUseSender')}</Button>}
  </form>;
}
