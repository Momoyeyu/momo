import {useDisclosure} from "@momoyeyu/momo-ui";
import {HelpButton} from "../ui/Hint";
import {ambient} from '../audio/ambient';
import {useEffect,useLayoutEffect,useRef,useState} from 'react';
import {useIntro,refreshIntro,confirmIntroLanguage,finishIntro,completeIntroTts,skipIntroTts,confirmIntroMemory,acknowledgeIntro} from '../services/introClient';
import {navigate,useRoute} from '../router';
import {getChatEngine} from '../chat/engineInstance';
import {leaveMeeting,meetingSnapshot,subscribeMeeting} from '../services/meetingClient';
import {useT} from '../i18n';
import Button from '../ui/Button';
import '../styles/intro.css';

type Rect={x:number;y:number;width:number;height:number};
type Box=Rect&{stageWidth:number;stageHeight:number;dialog?:Rect;quit?:Rect;about?:Rect;namePinned?:boolean;pinPending?:boolean;pinFailed?:boolean;greeting?:'shown'|'empty'};

const errorMessages = {
 model:'intro.modelError',
 connection:'config.unreachable',
 timeout:'intro.modelTimeout',
 serviceBusy:'intro.modelBusy',
 voice:'intro.ttsError',
 save:'intro.saveError',
 finish:'intro.finishError',
} as const;

// A first-run guide restricts navigation, but leaving the app remains available.
function quitTicket(target: HTMLElement | null) {
 return target?.closest('.title-menu')?.querySelector<HTMLElement>('[data-intro="quit"]') ?? null;
}

// A first-time player can read the license before supplying a model or a name.
function aboutEntry(target: HTMLElement | null) {
 return target?.closest('.config-document')?.querySelector<HTMLElement>('[data-intro="about"]') ?? null;
}

function revealInSettings(element: HTMLElement) {
 const pane=element.closest<HTMLElement>('.config-scroll');
 if(!pane)return;
 const bounds=pane.getBoundingClientRect(),rect=element.getBoundingClientRect();
 const inset=10;
 if(rect.top<bounds.top || rect.height>bounds.height-2*inset) {
   pane.scrollTop+=rect.top-bounds.top-inset;
 }else if(rect.bottom>bounds.bottom){
   pane.scrollTop+=rect.bottom-bounds.bottom+inset;
 }
}
export default function IntroGuide({ready}:{ready:boolean}){
 const intro=useIntro(),route=useRoute(),t=useT();
 const [guideHeight,setGuideHeight]=useState(140);
 const [box,setBox]=useState<Box|null>(null);
 const {open:helpOpen, setOpen:setHelpOpen, id:helpId, trigger:helpTrigger}=useDisclosure();
 const [models,setModels]=useState(false);
 const [dataTab,setDataTab]=useState(false);
 const [retryNote,setRetryNote]=useState(false);
 const panel=useRef<HTMLDivElement>(null),target=useRef<HTMLElement|null>(null);
 const lastGuide=useRef<{box:Box;message:string;anchor:string;confirm:boolean}|null>(null);
 useLayoutEffect(()=>{if(box&&message)lastGuide.current={box,message,anchor,confirm};});
 const phase=intro.data?.phase;
 const sounded=useRef(false);
 useEffect(()=>{if(phase==='celebration'&&!sounded.current){sounded.current=true;ambient.sound('complete');}},[phase]);
 const restricted=phase!=='completed';
 useEffect(()=>subscribeMeeting(()=>{if(phase==='return_title'&&route==='chat'&&meetingSnapshot().state==='failed')navigate('title');}),[phase,route]);
 useLayoutEffect(()=>{const el=panel.current;if(!el)return;const observer=new ResizeObserver(()=>setGuideHeight(el.offsetHeight));observer.observe(el);return()=>observer.disconnect();},[restricted,ready]);
 const setup=phase==='setup'||(phase==='await_boot'||phase==='naming'||phase==='tts')&&!intro.data?.configurationValid;
 let anchor='',message='',confirm=false;
 if(setup){
   if(route==='title'){anchor='settings';message='settings';}
   else if(route==='settings'){
     if(!intro.data?.languageConfirmed){anchor='language';message='language';confirm=true;}
     else if(!models){anchor='tab-models';message='models';}
     else{anchor='llm';message='llm';}
   }
 }else if(phase==='tts'){
   if(route==='title'){anchor='settings';message='settings';}
   else if(!models){anchor='tab-models';message='models';}
   else{anchor='tts';message='tts';}
 }else if(phase==='memory'){
   if(route==='chat'){
     anchor='chat-settings';
     if(!box?.greeting)message='nameSaved';
     else message=box.greeting==='shown'?'memorySettings':'nameSavedNoReply';
   }
   else if(route==='title'){anchor='settings';message='memorySettings';}
   else if(!dataTab){anchor='tab-data';message='memoryTab';}
   else if(retryNote){anchor='name-reload';message='reloadNote';}
   else{anchor='name-pin';message=box?.namePinned?'pinned':'pin';}
 }else if(phase==='celebration'){anchor='celebration';message='celebrate';
 }else if(phase==='await_boot'||phase==='naming'){
   if(route==='settings'){anchor='settings-back';message=intro.data?.nameMissing?'nameBack':'back';}
   else if(route==='title'){anchor='boot';message='boot';}
   else if(route==='chat'){anchor='name-input';message=intro.data?.nameMissing?'nameAgain':'name';}
 }else if(phase==='return_title'){
   if(route==='settings'){anchor='settings-back';message='finish';}
   else if(route==='chat'){anchor='chat-back';message='finish';}
   else message='';
 }
 // Saving the name and displaying the greeting finish independently. Keep
 // the dialogue visible, but only point to Settings once it can be opened.
 const targetReady=!!box&&(anchor!=='chat-settings'||!!box.greeting);
 useEffect(()=>{
   if(!restricted||intro.busy)return;
   let stopped=false;
   const poll=async()=>{
     await refreshIntro();
     if(!stopped)timer=setTimeout(poll,1000);
   };
   let timer=setTimeout(poll,1000);
   return()=>{stopped=true;clearTimeout(timer);};
 },[restricted,intro.busy]);
 useEffect(()=>{
   if(!phase||!restricted)return;
   if(phase==='memory'&&route==='chat'&&meetingSnapshot().state!=='active')navigate('title');
   if(phase==='celebration'&&route!=='title')navigate('title');
   if((phase==='tts'||phase==='memory')&&!['title','settings','chat'].includes(route))navigate('title');
   if(setup && route!=='title'&&route!=='settings')navigate('title');
   if(!setup && phase==='return_title' && (!['title','chat','settings'].includes(route)||route==='chat'&&meetingSnapshot().state!=='active'))navigate('title');
   if(!setup && ['await_boot','naming'].includes(phase) && route==='backlog')navigate('title');
 },[phase,restricted,route,setup]);
 useLayoutEffect(()=>{
   if(!ready||!restricted)return;
   let previous:HTMLElement|null=null;
   let paneHeight=0;
   const fit=()=>{
     setDataTab(!!document.querySelector('.page-wrap:not([aria-hidden]) [data-intro="tab-data"].active'));
     setRetryNote(phase==='memory' && route==='settings' &&
       !!document.querySelector('.page-wrap:not([aria-hidden]) [data-intro="name-reload"]'));
     setModels(!!document.querySelector('.page-wrap:not([aria-hidden]) [data-intro="tab-models"].active'));
     const stage=document.querySelector('.app-stage')?.getBoundingClientRect();
     const el=document.querySelector<HTMLElement>(`.page-wrap:not([aria-hidden]) [data-intro="${anchor}"]`);
     if(!stage||!el||el.closest('[inert]:not([data-intro-inert])')||(anchor==='chat-back'&&getChatEngine().status!=='idle')) {target.current=null;setBox(null);return;}
     const height=el.closest<HTMLElement>('.config-scroll')?.clientHeight??0;
     // A pin can be disabled while the receipt is in flight. Keep the whole
     // note in view even if the browser scrolls while restoring focus.
     const note=anchor==='name-pin' ? el.closest<HTMLElement>('[data-intro-memory]') : null;
     if(note||anchor==='name-reload'||el!==previous||height!==paneHeight){
       revealInSettings(note??el);
       paneHeight=height;
       previous=el;
     }
     target.current=el;
     const raw=el.getBoundingClientRect(),list=el.querySelector('.sel-list')?.getBoundingClientRect();
     const r=list?{x:Math.min(raw.x,list.x),y:Math.min(raw.y,list.y),width:Math.max(raw.right,list.right)-Math.min(raw.x,list.x),height:Math.max(raw.bottom,list.bottom)-Math.min(raw.y,list.y)}:raw;
     const next:Box={x:Math.max(0,r.x-stage.x-7),y:Math.max(0,r.y-stage.y-7),width:Math.min(stage.width,r.width+14),height:Math.min(stage.height,r.height+14),stageWidth:stage.width,stageHeight:stage.height};
     const quit=quitTicket(el)?.getBoundingClientRect();
     if(quit)next.quit={x:quit.x-stage.x-2,y:quit.y-stage.y,width:quit.width+4,height:quit.height+2};
     const about=aboutEntry(el)?.getBoundingClientRect();
     if(about)next.about={x:about.x-stage.x,y:about.y-stage.y,width:about.width,height:about.height};
     if(anchor==='chat-settings'){
       const chat=getChatEngine();
       if(chat.replyTextShown)next.greeting=chat.display?'shown':'empty';
     }
     if(anchor==='name-pin'){
       // Read the confirmed state of the highlighted note, even after a reload.
       // Keep the instruction and Continue button in the same render.
       next.namePinned=el.getAttribute('aria-pressed')==='true';
       next.pinPending=el.hasAttribute('disabled');
       next.pinFailed=el.hasAttribute('data-pin-error');
       const card=note?.getBoundingClientRect();
       if(card)next.dialog={x:card.x-stage.x-4,y:card.y-stage.y-4,width:card.width+8,height:card.height+8};
     }
     if(route==='chat'){
       const dialogue=document.querySelector('.page-wrap:not([aria-hidden]) .dialog-box')?.getBoundingClientRect();
       if(dialogue)next.dialog={x:dialogue.x-stage.x-4,y:dialogue.y-stage.y-4,width:dialogue.width+8,height:dialogue.height+8};
     }
     setBox(old=>JSON.stringify(old)===JSON.stringify(next)?old:next);
   };
   fit();const timer=setInterval(fit,100);window.addEventListener('resize',fit);document.addEventListener('scroll',fit,true);
   return()=>{clearInterval(timer);window.removeEventListener('resize',fit);document.removeEventListener('scroll',fit,true);target.current=null;};
 },[ready,restricted,anchor,route,phase]);
 // Install the focus and input boundary in the same commit as the cutout.
 // An immediately clicked picker must not see the previous step's handlers.
 useLayoutEffect(()=>{
   if(!ready||!restricted)return;
   const activeTarget=targetReady?target.current:null;
   const structuralTarget=document.querySelector<HTMLElement>(`.page-wrap:not([aria-hidden]) [data-intro="${anchor}"]`);
   const quit=quitTicket(structuralTarget);
   const about=aboutEntry(structuralTarget);
   const protectedNodes=[phase==='celebration'?null:structuralTarget,quit,panel.current,about].filter((el):el is HTMLElement=>!!el);
   const allowed=[phase==='celebration'?null:activeTarget,quit,panel.current,activeTarget && about].filter((el):el is HTMLElement=>!!el);
   const changed=new Map<HTMLElement,boolean>();
   // Inert siblings at every fork, never an ancestor containing the target.
   for(const leaf of protectedNodes){for(let p=leaf.parentElement;p&&p!==document.body;p=p.parentElement){for(const child of p.children){if(child instanceof HTMLElement && !protectedNodes.some(a=>child===a||child.contains(a))&&!child.hasAttribute('inert')){changed.set(child,child.inert);child.dataset.introInert='true';child.inert=true;}}}}
   // Let the reader handle its own focus and backdrop. Other settings stay locked.
   const reading=(node:EventTarget|null)=>about && node instanceof Element &&
     node.closest('.modal-overlay')?.querySelector('.about-dialog');
   const permits=(node:EventTarget|null)=>reading(node) || (node instanceof Node && allowed.some(el=>el===node||el.contains(node)));
   const focusables=()=>allowed.flatMap(el=>Array.from(el.matches('button,input,a,[tabindex]')?[el,...el.querySelectorAll<HTMLElement>('button,input,a,[tabindex]')]:el.querySelectorAll<HTMLElement>('button,input,a,[tabindex]'))).filter(el=>!el.closest('[inert]:not([data-intro-inert])')&&!el.hasAttribute('disabled')&&el.tabIndex>=0&&el.getClientRects().length>0);
   const focus=()=>{if(!permits(document.activeElement))(focusables()[0]??panel.current)?.focus({preventScroll:true});};
   const key=(e:KeyboardEvent)=>{
     if(reading(e.target))return;
     if(e.key==='Tab'){
       e.preventDefault();
       const list=focusables(),i=list.indexOf(document.activeElement as HTMLElement);
       const next=list[(i+(e.shiftKey?-1:1)+list.length)%list.length];
       if(next){
         revealInSettings(next);
         next.focus({preventScroll:true});
       }
     }else if(!permits(e.target)){
       e.preventDefault();e.stopPropagation();
     }else if((e.ctrlKey||e.metaKey)&&!['c','v','a','x','z'].includes(e.key.toLowerCase())){
       e.stopPropagation();
     }
   };
   const click=(e:MouseEvent)=>{if(!permits(e.target)){e.preventDefault();e.stopPropagation();}};
   document.addEventListener('focusin',focus,true);document.addEventListener('keydown',key,true);document.addEventListener('click',click,true);focus();
   return()=>{for(const [el,inert]of changed){el.inert=inert;delete el.dataset.introInert;}document.removeEventListener('focusin',focus,true);document.removeEventListener('keydown',key,true);document.removeEventListener('click',click,true);};
 },[ready,restricted,anchor,route,targetReady]);
 useEffect(()=>{
   if(!ready||phase!=='return_title'||route!=='title'||intro.busy||intro.readFailed||intro.error)return;
   let cancelled=false;
   const finishOnTitle=()=>{
     const title=document.querySelector('.page-wrap:not([aria-hidden]) .title-screen');
     if(!title||title.closest('.is-front,.is-leaving')){
       timer=setTimeout(finishOnTitle,120);
       return;
     }
     void leaveMeeting(getChatEngine().finishMeeting()).then(()=>cancelled?undefined:finishIntro()).catch(()=>{});
   };
   // Progress polls must not restart this delay or replay a failed write.
   let timer=setTimeout(finishOnTitle,800);
   return()=>{cancelled=true;clearTimeout(timer);};
 },[ready,phase,route,intro.busy,intro.error,intro.readFailed]);
 useEffect(()=>{
   if(!ready||!restricted||anchor!=='llm'||intro.busy||intro.readFailed)setHelpOpen(false);
 },[ready,restricted,anchor,intro.busy,intro.readFailed,setHelpOpen]);
 if(!ready||!restricted)return null;
 const onReturn=phase==='return_title'&&route==='title';
 const shown=onReturn ? null
   : phase==='celebration' ? {box,message:'celebrate',anchor:'celebration',confirm:false}
   : box ? {box,message,anchor,confirm}
   : lastGuide.current;
 const placement=shown?.box;
 const displayedAnchor=shown?.anchor??anchor;
 const pinFailed=displayedAnchor==='name-pin' && box?.pinFailed;
 // A whole connection form is highlighted, so on a short stage its guide
 // lives in the inactive header instead of floating over editable fields.
 const formStep=displayedAnchor==='llm'||displayedAnchor==='tts';
 const inHeader=formStep && !!placement && placement.stageHeight<700;
 const showHelp=displayedAnchor==='llm'&&helpOpen&&!intro.readFailed;
 let style:React.CSSProperties={left:'50%',top:'40%',transform:'translateX(-50%)'};
 if(inHeader){
   style={};
 }else if(placement){
   const rightSpace=placement.stageWidth-placement.x-placement.width-32;
   // Leave the picker and its open list in the same cutout.
   const beside=displayedAnchor==='language'?rightSpace>=168:placement.quit&&rightSpace>=220;
   const w=Math.min(318,beside?rightSpace:placement.stageWidth-32),h=guideHeight;
   let left=placement.x,top=placement.y+placement.height+16;
   if(w<=rightSpace){left=placement.x+placement.width+16;top=placement.y;}
   else if(placement.x>=w+32){left=placement.x-w-16;top=placement.y;}
   else if(placement.quit||top+h>placement.stageHeight-16)top=placement.y-h-16;
   if(placement.dialog){left=placement.dialog.x;top=placement.dialog.y-h-16;}
   style={width:w,left:Math.max(16,Math.min(placement.stageWidth-w-16,left)),top:Math.max(16,Math.min(placement.stageHeight-h-16,top))};
 }

 if(phase==='celebration')style={left:'50%',top:'50%',transform:'translate(-50%,-50%)'};
 const rectangle=(r:Rect)=>`M${r.x} ${r.y} h${r.width} v${r.height} h-${r.width} Z`;
 let holes=targetReady&&phase!=='celebration'?rectangle(box):'';
 if(box?.quit&&phase!=='celebration')holes+=rectangle(box.quit);
 if(box?.about&&targetReady&&phase!=='celebration')holes+=rectangle(box.about);
 if(box?.dialog){
   const d=box.dialog;
   // Input is inside the dialogue: use one union hole, not overlapping XOR cuts.
   if(anchor==='name-input'||anchor==='name-pin'){
     const x=Math.min(d.x,box.x),y=Math.min(d.y,box.y);
     holes=rectangle({x,y,width:Math.max(d.x+d.width,box.x+box.width)-x,height:Math.max(d.y+d.height,box.y+box.height)-y});
   }else holes+=rectangle(d);
 }
 return <div className="intro-layer">
   <svg className="intro-shade" width="100%" height="100%" aria-hidden="true"><path fillRule="evenodd" d={box?`M0 0 H${box.stageWidth} V${box.stageHeight} H0 Z ${holes}`:'M0 0 H10000 V10000 H0 Z'}/></svg>
   {targetReady&&phase!=='celebration'&&<div className="intro-ring" style={{left:box.x,top:box.y,width:box.width,height:box.height}}/>}
   <div className={`intro-guide${phase==='celebration'?' intro-celebration':''}${inHeader?' intro-guide-banner':''}`} data-step={anchor} data-ready={targetReady} style={style} ref={panel} tabIndex={-1} role="region" aria-label={t('intro.label')} aria-live="polite">
     {phase==='celebration'&&<div className="intro-fireworks" aria-hidden="true">{Array.from({length:24},(_,i)=><i key={i} style={{'--angle':`${i*137.5}deg`,'--delay':`${i%6*.12}s`,'--distance':`${65+i%5*22}px`} as React.CSSProperties}/>)}</div>}
     <span className="intro-guide-mark" aria-hidden="true">✦</span>
     {displayedAnchor==='llm'&&!intro.readFailed&&
       <HelpButton className="intro-help" aria-label={t('meeting.helpLabel')} {...helpTrigger}/>}
     {showHelp&&<div className="intro-model-help" id={helpId}>
       <p>{t('meeting.connectBody')}</p>
       <a tabIndex={0} href="https://platform.deepseek.com/" target="_blank" rel="noopener noreferrer">{t('meeting.providerLink')}</a>
     </div>}

     {intro.readFailed ? <>
       <p role="alert" className="intro-error">{t('intro.readError')}</p>
       <Button size="sm" disabled={intro.busy} onClick={()=>void refreshIntro()}>{t('meeting.retry')}</Button>
     </> : onReturn && intro.error==='finish' ? <>
       <p role="alert" className="intro-error">{t('intro.finishError')}</p>
       <Button size="sm" disabled={intro.busy} onClick={()=>void finishIntro().catch(()=>{})}>{t('meeting.retry')}</Button>
     </> : <>
       {!(inHeader&&(showHelp||intro.error))&&<p>
         {pinFailed?<span role="alert" className="intro-error">{t('intro.pinError')}</span>:t(`intro.${shown?.message||message||'loading'}`)}
         {displayedAnchor==='name-pin'&&<><br/>{t('intro.pinHelp')}</>}
       </p>}
       {!pinFailed&&intro.error&&<p role="alert" className="intro-error">{t(errorMessages[intro.error])}</p>}
       {displayedAnchor==='tts'&&<>
         <Button size="sm" disabled={intro.busy||!box} onClick={()=>void completeIntroTts().catch(()=>{})}>{t('intro.continue')}</Button>
         <Button size="sm" variant="ghost" disabled={intro.busy||!box} onClick={()=>void skipIntroTts().catch(()=>{})}>{t('intro.skip')}</Button>
       </>}
       {displayedAnchor==='name-pin'&&<Button size="sm" disabled={intro.busy||!box?.namePinned||box.pinPending} onClick={()=>void confirmIntroMemory().catch(()=>{})}>{t('intro.continue')}</Button>}
       {phase==='celebration'&&<Button size="sm" disabled={intro.busy} onClick={()=>void acknowledgeIntro().catch(()=>{})}>{t('intro.confirm')}</Button>}
       {shown?.confirm&&<Button size="sm" disabled={intro.busy||!box} onClick={()=>void confirmIntroLanguage().catch(()=>{})}>{t(intro.busy?'intro.checking':'intro.continue')}</Button>}
     </>}
   </div>
 </div>;
}
