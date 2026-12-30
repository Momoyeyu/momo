import {useScene} from '../portraits/useScene';
import {createPortal} from 'react-dom';
import {useEffect,useLayoutEffect,useRef,useState,useSyncExternalStore} from 'react';
import {currentDesktopVisit,subscribeDesktopVisit} from '../services/desktopPresence';
import {takeBackDesktop} from '../services/desktopHandoff';
import {supportsPetInputToggle} from '../services/desktopInput';
import {useT} from '../i18n';
import {useDesktopWindow,setDesktopMode,setDesktopClickThrough} from '../services/desktopWindow';
import {useActivities} from '../services/extensionActivities';
import {readMinecraftStatus,useGameWindowActive,useMinecraftControlGeneration,watchSharedGameWindow} from '../services/minecraftClient';
import Button from '../ui/Button';
import Icon from '../ui/Icon';
import MinecraftPetActivity from '../features/minecraft/MinecraftPetActivity';
import ProactiveResponseToggle from './ProactiveResponseToggle';
import WindowCollaboration from '../features/desktop/WindowCollaboration';

type Props={active:boolean;closeUp:boolean;onFrame:()=>void;collapsed:boolean;onDialog:()=>void;micOn:boolean;onMic:()=>void;onInterrupt?:()=>void;draftNotice?:string};
export default function DesktopPetControls({active,closeUp,onFrame,collapsed,onDialog,micOn,onMic,onInterrupt,draftNotice}:Props){
 const t=useT(),state=useDesktopWindow(),enabled=useActivities();
 const visit=useSyncExternalStore(subscribeDesktopVisit,currentDesktopVisit);
 const gameGeneration=useMinecraftControlGeneration(),playing=enabled.minecraft&&gameGeneration!==null;
 const sharingWindow=useGameWindowActive();
 useEffect(()=>{
  if(!enabled.gameWindow||enabled.minecraft)return;
  if(sharingWindow)return watchSharedGameWindow();
  // A restored pet may already own a window without a Fabric decision watcher.
  if(state.mode==='pet')void readMinecraftStatus().catch(()=>{});
 },[state.mode,enabled.gameWindow,enabled.minecraft,sharingWindow]);
 useScene('game',playing && state.mode==='pet');
 const [host,setHost]=useState<HTMLElement|null>(null);
 useLayoutEffect(()=>setHost(document.getElementById('desktop-controls-host')),[]);
 const dragging=useRef(false);
 const drag=(phase:'start'|'move'|'end',point?:{x:number;y:number})=>{void window.momoDesktop?.dragPetWindow?.(phase,point).catch(()=>{dragging.current=false;});};
 useEffect(()=>{const stop=()=>{dragging.current=false;drag('end');};window.addEventListener('blur',stop);return()=>{window.removeEventListener('blur',stop);stop();};},[]);
 const [busy,setBusy]=useState(false),[error,setError]=useState(false);
 useEffect(() => {
  if (!error) return;
  const timer = window.setTimeout(() => setError(false), 3000);
  return () => window.clearTimeout(timer);
 }, [error]);
 useEffect(()=>{
  if(state.mode==='pet')void window.momoDesktop?.setGameOverlay?.(playing).catch(()=>setError(true));
 },[state.mode,playing]);
 useLayoutEffect(()=>{
  if(state.mode!=='pet')return;
  const rail=document.querySelector<HTMLElement>('.desktop-pet-controls'),dialog=document.querySelector<HTMLElement>('.dialog-box');
  if(!rail||!dialog)return;
  const keys = rail.querySelector<HTMLElement>('.tb-side');
  if (!keys) return;
  // Leave 10px below the sheet, 14px between it and the rail and 8px at the top.
  // A game or a permission can change the number of buttons independently.
  const place = () => {
   const count = keys.querySelectorAll(':scope > .tb').length;
   if (!count) return;
   const bottom = dialog.offsetHeight + 24;
   const room = innerHeight - bottom - 8;
   // Grid rows share a 3px gap. A single column also has a framing divider.
   const fit = (columns: number) => {
    const reserved = columns === 1 ? 18 : 9;
    return Math.floor((room - reserved) / Math.ceil(count / columns)) - 3;
   };
   const columns = fit(1) >= 24 ? 1 : fit(2) >= 24 ? 2 : 4;
   rail.dataset.columns = String(columns);
   rail.style.setProperty('--pet-key-height', Math.max(24, Math.min(28, fit(columns))) + 'px');
   // With no native side column, leave the sheet's footprint available
   // for the controls if the space next to the rail is too narrow or short.
   const stack = innerWidth - rail.offsetWidth < 248 || room < 182;
   const offset = Math.min(Math.max(bottom, stack ? 136 : 0), innerHeight - rail.offsetHeight - 8);
   rail.toggleAttribute('data-stack', stack);
   rail.style.setProperty('--pet-rail-bottom', Math.max(8, offset) + 'px');
  };
  // Resizing our own rail from a ResizeObserver callback creates a WebKit
  // notification loop. Observe its actual inputs instead.
  const size = new ResizeObserver(place);
  size.observe(dialog);
  const buttons = new MutationObserver(place);
  buttons.observe(keys, {childList: true});
  window.addEventListener('resize', place);
  place();
  return () => {
   size.disconnect();
   buttons.disconnect();
   window.removeEventListener('resize', place);
  };
 },[state.mode,host]);
 if(state.mode!=='pet')return null;
 const run=async(action:()=>Promise<void>)=>{if(busy)return;setBusy(true);setError(false);try{await action();}catch{setError(true);}finally{setBusy(false);}};
 return <>
  <div className={`desktop-pet-drag${closeUp?' is-close':''}`} aria-hidden="true" style={{pointerEvents:state.clickThrough?'none':undefined}}
   onPointerDown={e=>{if(e.button!==0||!window.momoDesktop?.dragPetWindow)return;e.preventDefault();dragging.current=true;e.currentTarget.setPointerCapture(e.pointerId);drag('start',{x:e.screenX,y:e.screenY});}}
   onPointerMove={e=>{if(dragging.current)drag('move',{x:e.screenX,y:e.screenY});}}
   onPointerUp={()=>{dragging.current=false;drag('end');}}
   onPointerCancel={()=>{dragging.current=false;drag('end');}}
   onLostPointerCapture={()=>{dragging.current=false;drag('end');}}/>
  {host&&createPortal(<div className="chat-toolbar desktop-pet-controls" role="toolbar" aria-label={t('desktop.controls')} data-pet-interactive
    onClickCapture={() => setError(false)}>
   {/* The portal sits outside the inert chat page. Retire its popovers
       during reconnect, keeping the emergency stop independent. */}
   <div className="tb-side" inert={!active}>
    <Button className="tb tb-framing tip" aria-label={t(closeUp?'performance.fullBody':'desktop.halfBody')} data-tip={t(closeUp?'performance.fullBody':'desktop.halfBody')} data-tip-detail={t('desktop.drag')} onClick={onFrame}><Icon name={closeUp?'frameFull':'frameClose'}/></Button>
    <ProactiveResponseToggle/>
    {active && !playing && !sharingWindow && (enabled.computer || enabled.browser) &&
      (visit ? <WindowCollaboration onError={()=>setError(true)}/> :
       <Button className="tb tip" disabled aria-label={t('windowSession.off')}><Icon name="eyeOff"/></Button>)}
    {active && <MinecraftPetActivity playing={playing || (enabled.gameWindow && sharingWindow)}/>}
    <Button className={`tb tip${micOn?' is-active':''}`} aria-pressed={micOn} aria-label={t('chat.mic')}
      aria-keyshortcuts={visit && supportsPetInputToggle()?'Meta+D':undefined}
      data-tip={visit && supportsPetInputToggle()?t('chat.mic')+' · ⌘D':t('chat.mic')} onClick={onMic}><Icon name="mic"/></Button>
    <Button className={`tb tip${!collapsed?' is-active':draftNotice?' has-warning':''}`} aria-expanded={!collapsed}
      aria-label={t(collapsed?'desktop.expandDialog':'desktop.collapseDialog')} aria-description={collapsed?draftNotice:undefined}
      data-tip-detail={collapsed?draftNotice:undefined} onClick={onDialog}><Icon name="message"/></Button>
    <Button className={`tb tip${state.clickThrough?' is-active':''}`} aria-pressed={state.clickThrough} aria-label={t('desktop.clickThrough')} data-tip={t('desktop.clickThrough')} data-tip-detail={t('desktop.clickThroughHint')} disabled={busy} onClick={()=>void run(()=>setDesktopClickThrough(!state.clickThrough))}><Icon name="pointer"/></Button>
    <Button className="tb tip" aria-label={t('desktop.return')} data-tip={t('desktop.return')} disabled={busy} onClick={()=>void run(()=>setDesktopMode('chat'))}><Icon name="home"/></Button>
   </div>
   {visit ? (
    <Button className={`pet-interrupt tip${collapsed?'':' pet-handoff-inline'}`} data-pet-interactive
     aria-label={t('desktopHandoff.stop')} aria-description={t('desktopHandoff.hint')} data-tip="Esc × 2"
     onClick={()=>takeBackDesktop(visit)}>
     <Icon name="stop" size={14}/><span>{t('desktopHandoff.stop')}</span>
    </Button>
   ) : collapsed && onInterrupt && (
    <Button className="pet-interrupt" data-pet-interactive aria-label={t('chat.stop')} onClick={onInterrupt}>
     <Icon name="stop" size={14}/><span>{t('chat.stop')}</span>
    </Button>
   )}
   {error&&<span role="alert">{t('desktop.error')}</span>}
  </div>,host)}
 </>;
}
