import {Grid} from '@momoyeyu/momo-ui';
import {getSettings,updateGeneral} from '../lib/store';
import {ambient} from '../audio/ambient';
import {createPortal} from 'react-dom';
import {useEffect,useRef,useState,useSyncExternalStore} from 'react';
import {phoneSnapshot,type PhoneSnapshot,type PhoneMessage} from '../services/phoneClient';
import {phoneApps,phoneRevision,subscribePhoneApps} from '../phone/registry';
import PhoneField from '../phone/PhoneField';
import BlurPresence from '../effects/BlurPresence';
import {mergePhoneMessages,phoneIdentityChanged} from '../phone/projection';
import {autoPhone} from '../phone/visibility';
import type {AttentionState} from '../services/meetingClient';
import {meetingSnapshot} from '../services/meetingClient';
import {currentLang,useT} from '../i18n';
import {formatPhoneTime,usePhoneNow,usePhoneTimeZone} from '../phone/phoneTime';
import Button from '../ui/Button';
import Icon from '../ui/Icon';
import '../styles/phone.css';
// Navigation is ephemeral; only explicit visibility choices survive a new Boot.
const preference=()=>getSettings().general.phonePresentation??'auto';
let session:{lease:string;open:boolean;suppressed:boolean;app:string|null;peer?:string}={lease:'',open:preference()==='open',suppressed:preference()==='closed',app:null};
export default function PhoneSurface({active,attention,onVisibilityChange,closeSignal=0}:{active:boolean;attention:AttentionState;onVisibilityChange?:(open:boolean)=>void;closeSignal?:number}){
 const t=useT();
useSyncExternalStore(subscribePhoneApps,phoneRevision);
 const [data,setData]=useState<PhoneSnapshot|null>(null),[failed,setFailed]=useState(false);
 const [channelApps,setChannelApps]=useState<PhoneSnapshot['apps']>([]);
 const [open,setOpen]=useState(session.open),[app,setApp]=useState<string|null>(session.app),[peer,setPeer]=useState<string|undefined>(session.peer);
 const now=usePhoneNow(active&&open);
 const zone=usePhoneTimeZone();
 useEffect(()=>{if(closeSignal){session.open=false;session.suppressed=true;setOpen(false);}},[closeSignal]);
 useEffect(()=>{if(active&&preference()==='open'){session.open=true;setOpen(true);}},[active]);
 const [older,setOlder]=useState<PhoneMessage[]>([]),[loading,setLoading]=useState(false);
 const [cursor,setCursor]=useState<number|null|undefined>();
 const peerRef=useRef(peer);peerRef.current=peer;
 const revision=useRef(0),accountRef=useRef('');
 const changePeer=(value:string|undefined)=>{revision.current++;setPeer(value);setOlder([]);setCursor(undefined);setData(old=>old?{...old,conversationName:undefined,messages:[],operations:[],draft:null}:old);};
 const changeApp=(value:string|null)=>{if(value!==app){changePeer(undefined);setData(null);}setApp(value);};
 const lease=meetingSnapshot().lease?.leaseId??'';
 const registered=phoneApps();
 const apps=registered.filter(a=>a.labelKey||channelApps.some(p=>p.id===a.id&&p.enabled));
 const builtin=Boolean(registered.find(a=>a.id===app)?.labelKey);
 const channelApp=builtin?undefined:app??undefined;
 const channelPeer=builtin?undefined:peer;
 const phoneAppFor=(activity:PhoneSnapshot['activity'])=>apps.find(a=>a.source&&a.source===(activity?.toolSource??activity?.source));
 // The fast attention feed must not be hidden by a slower, idle phone snapshot.
 const activity=phoneAppFor(attention.activity)?attention.activity:data?.activity;
 const busyApp=phoneAppFor(activity??null);
 const lastActivity=data?.lastActivity;
 const lastApp=phoneAppFor(lastActivity??null);
 const seenActivity=useRef('');
 const pendingSound=useRef<number|null>(null);
 const lastNotify=useRef(-Infinity);
 useEffect(()=>{if(data){if(active&&pendingSound.current!==null&&data.pending>pendingSound.current&&performance.now()-lastNotify.current>5000){ambient.sound('notify');lastNotify.current=performance.now();}pendingSound.current=data.pending;}},[data?.pending,active]);
 useEffect(()=>{
  if(session.lease!==lease){session={lease,open:preference()==='open',suppressed:preference()==='closed',app:null};revision.current++;accountRef.current='';seenActivity.current='';setOlder([]);setCursor(undefined);setOpen(session.open);setApp(null);setPeer(undefined);setData(null);setChannelApps([]);}
 },[lease]);
 useEffect(()=>{
  if(!active)return;
  let stopped=false,timer:ReturnType<typeof setTimeout>;let request:AbortController;
  const poll=async()=>{
   const requested=revision.current;
   request=new AbortController();
   const timeout=setTimeout(()=>request.abort(),8000);
   try{const next=await phoneSnapshot(channelPeer,undefined,request.signal,channelApp);if(stopped||revision.current!==requested)return;
    const identity=JSON.stringify([channelApp??'momo-qq',next.accountKey]);
    const changed=phoneIdentityChanged(accountRef.current,identity);
    if(changed){revision.current++;setPeer(undefined);setOlder([]);setCursor(undefined);}
    // The launcher list belongs to the session, independent of the selected app or peer.
    setChannelApps(next.apps);
    accountRef.current=identity;setData(old=>({...next,messages:changed?[]:mergePhoneMessages(old?.messages??[],next.messages)}));setFailed(false);
   }catch{if(!stopped&&revision.current===requested){setFailed(true);setData(null);}}
   clearTimeout(timeout);if(!stopped)timer=setTimeout(poll,session.open?300:1000);
  };void poll();return()=>{stopped=true;clearTimeout(timer);request?.abort();};
 },[active,channelPeer,channelApp,lease]);
 useEffect(()=>{
  if(!active)return;
  const event=lastActivity?.eventId??'';
  const fresh=!!event&&seenActivity.current!==event;
  if(event)seenActivity.current=event;
  const target=busyApp??(fresh?lastApp:undefined);
  const next=autoPhone(session.open,session.suppressed,!!target && target.source!=='qq',attention.focus);
  if(next&&!session.open){session.open=true;setOpen(true);changeApp(target?.id??null);const peerId=busyApp?activity?.peerId:lastActivity?.peerId;if(peerId)changePeer(peerId);}
 },[active,busyApp?.id,attention.focus,lastActivity?.eventId,lastApp?.id]);
 // Activity changes may select a channel, but never replace an open built-in.
 useEffect(()=>{
  if(active&&open&&!builtin&&busyApp&&busyApp.source!=='qq'){changeApp(busyApp.id);if(activity?.peerId)changePeer(activity.peerId);}
 },[active,open,activity?.runId,activity?.peerId,busyApp?.id]);
 useEffect(()=>{if(session.lease===lease){session.app=app;session.peer=peer;}},[lease,app,peer]);
 const present=(value:boolean)=>{onVisibilityChange?.(value);document.querySelector('.app-stage')?.setAttribute('data-phone-present',String(value));};
 const choosePeer=(value:string)=>changePeer(value);
 const soundOpen=useRef(open);
 useEffect(()=>{if(soundOpen.current!==open){if(active)ambient.sound(open?'phone-in':'phone-out');soundOpen.current=open;}},[open,active]);
 const toggle=()=>{session.open=!open;session.suppressed=!session.open;updateGeneral({phonePresentation:session.open?'open':'closed'});setOpen(session.open);};
 const current=apps.find(a=>a.id===app);
 const appMissing=!!app&&!!data&&!current;
 useEffect(()=>{if(appMissing)changeApp(null);},[appMissing]);
 const messages=[...new Map([...older,...(data?.messages??[])].map(m=>[m.id,m])).values()];
 const earlier=async()=>{const before=cursor===undefined?data?.nextBefore:cursor;if(before==null||loading)return;setLoading(true);const selected=peer,version=revision.current,identity=accountRef.current;
  try{const page=await phoneSnapshot(peer,before,undefined,app??undefined);if(peerRef.current!==selected||revision.current!==version||accountRef.current!==identity||JSON.stringify([app??'momo-qq',page.accountKey])!==identity)return;setOlder(old=>[...page.messages,...old]);setCursor(page.nextBefore);setData(old=>old?{...old,nextBefore:page.nextBefore,hasMore:page.hasMore}:old);}
  catch{setFailed(true);}finally{setLoading(false);}};

 return <>{createPortal(<section className={`phone-surface ${open?'is-open':'is-closed'}${active?'':' is-suspended'}`} inert={!open||!active} aria-hidden={!open||!active} aria-label={t('phone.title')}>
  <BlurPresence visible={open} initialVisible={session.open} animate={active} onTargetChange={present}>
  <div className="phone-glass"><div className="phone-top"><time className="phone-status-time" dateTime={now.toISOString()}>{formatPhoneTime(now,currentLang(),zone)}</time><span className={`phone-activity tip${busyApp?' is-busy':''}`} role="img" aria-label={attention.focus?t('phone.focus'):busyApp?t('phone.processing'):t('phone.standby')} data-tip={attention.focus?t('phone.focus'):busyApp?t('phone.processing'):t('phone.standby')}><Icon name={attention.focus?'focus':busyApp?'phone':'message'} size={14}/></span><Button variant="ghost" className="phone-nav phone-close tip" data-tip={t('phone.close')} onClick={toggle} aria-label={t('phone.close')}><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true"><path d="m7 7 10 10M17 7 7 17"/></svg></Button></div>
   {failed&&app&&!builtin?<div className="phone-empty" role="status">{t('phone.unavailable')}</div>:current?.render?(open&&active&&current.render({now,data,peer,setPeer:changePeer,setApp:changeApp,choosePeer,messages,loading,cursor,earlier})):<div className="phone-home"><div className="phone-wallpaper" aria-hidden="true"><PhoneField/></div><Grid className="phone-apps" columns={3} align="start">{apps.map(a=>{
    const channel=channelApps.find(p=>p.id===a.id);
    return <button className="phone-app" key={a.id} onClick={()=>{changeApp(a.id);}}><span className="phone-app-icon">{a.icon}{(channel?.pending??0)>0&&<i className="phone-dot"/>}</span><span>{a.labelKey?t(a.labelKey):channel?.name}</span></button>;
   })}</Grid><p className="phone-empty">{current?t('phone.standby'):apps.length?'':t('phone.empty')}</p></div>}
   <button className="phone-home-bar" aria-label={t('phone.home')} onClick={()=>{changeApp(null);}}/>
  </div></BlurPresence></section>,document.querySelector('.app-stage')??document.body)}
  <Button className={`tb phone-toggle tip${open?' is-active':''}`} data-tip={t('phone.title')} onClick={toggle} aria-label={t('phone.title')} aria-expanded={open}><Icon name="phone"/>{(data?.pending??0)>0&&<i className="phone-dot"/>}</Button></>;
}
