import MessageMedia from '../components/MessageMedia';
import {useEffect,useLayoutEffect,useRef,useState} from 'react';
import {usePhoneTyping} from './usePhoneTyping';
import type {PhoneViewProps} from './registry';
import {useT} from '../i18n';
import Button from '../ui/Button';
import {qqFriend} from '../services/phoneClient';
export default function QQPhoneView({data,peer,setPeer,setApp,choosePeer,messages,loading,cursor,earlier}:PhoneViewProps){
 const t=useT();
 const scroll=useRef<HTMLDivElement>(null),follow=useRef(true),anchor=useRef({height:0,top:0});
 const identity=JSON.stringify([data?.accountKey,peer]);
 const [friend,setFriend]=useState<{identity:string;name:string}|null>(null);
 useEffect(()=>{
  if(!peer||!data?.accountKey||!/^[1-9][0-9]{0,19}$/.test(peer))return;
  const request=new AbortController();
  void qqFriend(peer,request.signal).then(profile=>{
   if(!request.signal.aborted)setFriend({identity,name:profile.remark||profile.nickname||peer});
  },()=>{});
  return()=>request.abort();
 },[identity,peer,data?.accountKey]);
 const draft=peer&&data?.draft&&!messages.some(message=>message.id===data.draft?.segmentId)?data.draft:null;
 const typing=usePhoneTyping(draft,identity);
 const composer=useRef<HTMLDivElement>(null);
 const [lastDraft,setLastDraft]=useState<{identity:string;runId:string}|null>(null);
 useEffect(()=>{if(draft)setLastDraft({identity,runId:draft.runId});},[identity,draft?.runId]);
 const operation=lastDraft?.identity===identity
  ? data?.operations.find(item=>item.runId===lastDraft.runId)?.status : undefined;
 const failed=operation==='failed';
 const uncertain=operation==='unknown'||operation==='closed_unknown';
 const announcement=draft?t(draft.phase==='sending'?'phone.sending':'phone.typing')
  :failed?t('phone.sendFailed'):uncertain?t('phone.sendUnknown'):'';
 useLayoutEffect(()=>{if(composer.current)composer.current.scrollTop=composer.current.scrollHeight;},[typing]);
 useLayoutEffect(()=>{follow.current=true;},[peer]);
 useLayoutEffect(()=>{
  const el=scroll.current;if(!el)return;
  if(follow.current)el.scrollTop=el.scrollHeight;
  else if(loading===false&&anchor.current.height){el.scrollTop=anchor.current.top+el.scrollHeight-anchor.current.height;anchor.current.height=0;}
 },[messages,typing,peer,loading]);
 return <><header className="phone-app-header"><Button variant="ghost" className="phone-nav tip" data-tip={t('phone.back')} onClick={()=>peer?setPeer(undefined):setApp(null)} aria-label={t('phone.back')}><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m14 6-6 6 6 6"/></svg></Button><span className="phone-app-title">{(friend?.identity===identity?friend.name:null)??data?.conversations.find(conversation=>conversation.id===peer)?.name??peer??'QQ'}</span></header>
  <div className="phone-scroll" ref={scroll} onScroll={()=>{const el=scroll.current;if(el)follow.current=el.scrollHeight-el.scrollTop-el.clientHeight<32;}}>{!peer?data?.conversations.map(c=><button className="phone-conversation" key={c.id} onClick={()=>choosePeer(c.id)}><strong title={c.id}>{c.name??(c.kind==='group'?t('phone.group')+' '+c.id:c.id)}{c.pending>0&&<i className="phone-dot"/>}</strong><span>{c.preview}</span></button>):<>
   {(cursor===undefined?data?.hasMore:cursor!==null)&&<Button size="sm" className="phone-earlier tip" aria-label={t('phone.earlier')} data-tip={t('phone.earlier')} disabled={loading} onClick={()=>{const el=scroll.current;if(el)anchor.current={height:el.scrollHeight,top:el.scrollTop};void earlier();}}><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 18V6m-5 5 5-5 5 5"/></svg></Button>}
   {messages.map(m=><div key={m.id} className={`phone-message ${m.direction}`}><small>{m.speakerName?<span title={m.speaker}>{m.speakerName}</span>:m.speaker} · {t(m.direction==='out'?'phone.delivered':m.status==='processing'?'phone.processing':['queued','held_focus','held_inactive','held_paused','held_interrupt'].includes(m.status)?'phone.pending':'phone.received')}</small><MessageMedia voices={m.voices} images={m.images}/>{m.text&&<p>{m.text}</p>}</div>)}


  </>}{!peer&&!data?.conversations.length&&<p className="phone-empty">{t('phone.noMessages')}</p>}</div>
  {peer&&<footer className="phone-composer" data-mode={draft?.phase??(failed||uncertain?'error':'idle')}>
   <div className="phone-composer-field" ref={composer} role="textbox" aria-readonly="true"
    aria-multiline="true" aria-label={t('phone.composer')}>
    {typing}{draft&&<i className="phone-composer-caret" aria-hidden="true"/>}
   </div>
   {(!draft&&(failed||uncertain))&&<span className="phone-composer-error" aria-hidden="true">{announcement}</span>}
   <span className="phone-composer-status" role="status">{announcement}</span>
  </footer>}
 </>;
}
