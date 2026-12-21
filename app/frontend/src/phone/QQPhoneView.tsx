import {Button as UiButton} from "@momoyeyu/momo-ui";
import {qqDisplayName} from '../lib/qqDisplayName';
import {qqBubble, qqPreview} from '../lib/qqMessage';
import MessageMedia from '../components/MessageMedia';
import {useEffect,useLayoutEffect,useRef,useState} from 'react';
import {usePhoneTyping} from './usePhoneTyping';
import type {PhoneViewProps} from './registry';
import {useT} from '../i18n';
import Button from '../ui/Button';
export default function QQPhoneView({data,peer,setPeer,setApp,choosePeer,messages,loading,cursor,earlier}:PhoneViewProps){
 const t=useT();
 const scroll=useRef<HTMLDivElement>(null),follow=useRef(true),anchor=useRef({height:0,top:0});
 const identity=JSON.stringify([data?.accountKey,peer]);
 const peerName=qqDisplayName(peer,data?.conversationName,data?.conversations.find(row=>row.id===peer)?.name);
 const contactLabel=t('phone.contact');
 const groupLabel=t('phone.group');
 const group=peer?.startsWith('group:');
 const conversationTitle=peer?(peerName||(group?groupLabel:contactLabel)):'QQ';
 const ownName=qqDisplayName(data?.accountKey,data?.selfNickname)||t('phone.self');
 const incomingName=group?contactLabel:peerName||contactLabel;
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
 return <><header className="phone-app-header"><Button variant="ghost" className="phone-nav tip" data-tip={t('phone.back')} onClick={()=>peer?setPeer(undefined):setApp(null)} aria-label={t('phone.back')}><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m14 6-6 6 6 6"/></svg></Button><span className="phone-app-title">{conversationTitle}</span></header>
  <div className="phone-scroll" ref={scroll} onScroll={()=>{const el=scroll.current;if(el)follow.current=el.scrollHeight-el.scrollTop-el.clientHeight<32;}}>{!peer?data?.conversations.map(c=><UiButton variant="bare" className="phone-conversation" key={c.id} onClick={()=>choosePeer(c.id)}><strong>{qqDisplayName(c.id,c.name)||(c.kind==='group'?groupLabel:contactLabel)}{c.pending>0&&<i className="phone-dot"/>}</strong><span>{qqPreview(c.preview, c.previewParts, t)}</span></UiButton>):<>
   {(cursor===undefined?data?.hasMore:cursor!==null)&&<Button size="sm" className="phone-earlier tip" aria-label={t('phone.earlier')} data-tip={t('phone.earlier')} disabled={loading} onClick={()=>{const el=scroll.current;if(el)anchor.current={height:el.scrollHeight,top:el.scrollTop};void earlier();}}><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 18V6m-5 5 5-5 5 5"/></svg></Button>}
   {messages.map(m=>{
    const text = qqBubble(m, t);
    return <div key={m.id} className={`phone-message ${m.direction}`}><small><span>{qqDisplayName(m.direction==='out'?data?.accountKey:m.speaker,m.speakerName)||(m.direction==='out'?ownName:incomingName)}</span> · {t(m.direction==='out'?'phone.delivered':m.status==='processing'?'phone.processing':['queued','held_focus','held_inactive','held_paused','held_interrupt'].includes(m.status)?'phone.pending':'phone.received')}</small><MessageMedia voices={m.voices} images={m.images}/>{text&&<p>{text}</p>}</div>;
   })}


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
