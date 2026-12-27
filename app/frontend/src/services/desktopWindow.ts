import {useEffect,useSyncExternalStore} from 'react';
import './runtime';
import {meetingIdentity, subscribeMeeting} from './meetingClient';
import {takeBackDesktop} from './desktopHandoff';
import type {DesktopHandoff} from '../../../contracts/runtime';
import {allowObservationForCurrentPet, nativeWindowModeChanged, preparePetTransition, releaseDesktopPresence, syncDesktopPresence} from './desktopPresence';
import {getSettings,updateGeneral} from '../lib/store';
import type {Lang} from '../lib/types';
export type DesktopWindowState={mode:'chat'|'pet';clickThrough:boolean;fullscreen?:boolean;panel?:{width:number;petWidth:number}};
export interface PermissionGuideCopy {
 language:Lang;
 title:string;
 instructions:string;
 manualInstructions:string;
 dragLabel:string;
 closeLabel:string;
 revealLabel:string;
}
/** Left, top, width and height relative to the game window. */
export type StageSnapshot = (rect: [number, number, number, number]) => Promise<ArrayBuffer>;
export interface DesktopWindowBridge {
 handBack?(visit: DesktopHandoff):Promise<void>;
 readonly snapshotStage: StageSnapshot | undefined;
 saveBackup?(zip: Blob):Promise<void>;
 quit?():Promise<void>;
 chooseMinecraftInstance?(): Promise<string | null>;
 requestSystemPermission?(kind:"screen"|"input"):Promise<void>;
 openPermissionGuide?(kind:"screen"|"input",copy:PermissionGuideCopy):Promise<void>;
 closePermissionGuide?():Promise<void>;
 onPermissionGuideClosed?(listener:()=>void):()=>void;
 setPermissionGuideGranted?(granted:boolean):Promise<void>;
 setGameOverlay?(enabled:boolean):Promise<void>;
 setPetPanel?(open:boolean):Promise<DesktopWindowState>;
 finishTitleDrag?(dx:number,dy:number):Promise<void>;
 dragPetWindow?(phase:"start"|"move"|"end",point?:{x:number;y:number}):Promise<void>;
 setPetHitRegions?(regions:{x:number;y:number;width:number;height:number}[]):Promise<void>;
 getWindowState():Promise<DesktopWindowState>;
 setWindowMode(mode:'chat'|'pet'):Promise<DesktopWindowState>;
 setPetClickThrough(value:boolean):Promise<DesktopWindowState>;
 onWindowStateChanged(listener:(state:DesktopWindowState)=>void):()=>void;
}
const normal:DesktopWindowState={mode:'chat',clickThrough:false};
let state=normal;
let revision=0;
let modeRequest=0;
const listeners=new Set<()=>void>();
let switching = 0;
const publish=(value:DesktopWindowState)=>{
 // A tray or recovery shortcut can return to chat before the stop event from
 // the native runtime arrives. An explicit mode switch already revoked access.
 if(!switching&&state.mode==='pet'&&value.mode==='chat')takeBackDesktop();
 revision++;state=value;
 if(!switching)void nativeWindowModeChanged(value.mode).catch(()=>{});
 listeners.forEach(fn=>fn());
};
const subscribe=(fn:()=>void)=>{listeners.add(fn);return()=>{listeners.delete(fn);};};
export const desktopWindowAvailable=()=>!!window.momoDesktop?.setWindowMode;
export function useDesktopWindow(){return useSyncExternalStore(subscribe,()=>state);}
/** One bridge subscription at the app root; no new renderer or conversation. */
export function useDesktopWindowBridge(){
 useEffect(()=>{
  const bridge=window.momoDesktop;if(!bridge?.getWindowState||!bridge.onWindowStateChanged)return;
  let live=true;
  const unwatchMeeting = subscribeMeeting(() => { void syncDesktopPresence().catch(() => {}); });
  const release = () => { void releaseDesktopPresence().catch(() => {}); };
  window.addEventListener('pagehide', release);
  const unsubscribe=bridge.onWindowStateChanged(value=>{if(live)publish(value);});
  const own=revision;void bridge.getWindowState().then(value=>{if(live&&own===revision)publish(value);}).catch(()=>{});
  return()=>{live=false;unsubscribe();unwatchMeeting();window.removeEventListener('pagehide',release);release();};
 },[]);
 const current=useDesktopWindow();
 useEffect(()=>{
  const bridge=window.momoDesktop;
  if(current.mode!=='pet'||!current.clickThrough||!bridge?.setPetHitRegions)return;
  const report=()=>{
   const regions=Array.from(document.querySelectorAll<HTMLElement>('[data-pet-interactive], .desktop-pet .dialog-box, .tooltip-bubble, .modal-overlay, .meeting-gate'))
    .filter(el=>el.checkVisibility({visibilityProperty:true,opacityProperty:true})&&!(el.matches('.dialog-box')&&el.closest('.pet-dialog-collapsed')))
    .map(el=>{
     const rect=el.getBoundingClientRect(), w=innerWidth,h=innerHeight;
     const x=Math.max(0,rect.left-8)/w,y=Math.max(0,rect.top-8)/h;
     return {x,y,width:Math.max(0,Math.min(w,rect.right+8)/w-x),height:Math.max(0,Math.min(h,rect.bottom+8)/h-y)};
    }).filter(r=>r.width>0&&r.height>0).slice(0,64);
   void bridge.setPetHitRegions!(regions).catch(()=>{});
  };
  report();
  // A renewable lease also recovers mouse input if the renderer stops responding.
  const timer=setInterval(report,100);
  window.addEventListener('resize',report);
  return()=>{clearInterval(timer);window.removeEventListener('resize',report);void bridge.setPetHitRegions!([]).catch(()=>{});};
 },[current.mode,current.clickThrough]);
 return current;
}
export async function setDesktopMode(mode:'chat'|'pet', allowObservation=false){
 const bridge=window.momoDesktop;if(!bridge?.setWindowMode)throw new Error('Desktop window unavailable');
 const request=++modeRequest;
 const requestedLease = allowObservation ? meetingIdentity()?.leaseId : undefined;
 switching=request;
 try {
  // Deny pet camera and app control before the native window can change.
  // Only a confirmed return can restore the normal chat's broader permissions.
  await preparePetTransition();
  if(request!==modeRequest)return;
  const own=revision;
  const result=await bridge.setWindowMode(mode);
  if(request!==modeRequest)return;
  if(own===revision)publish(result);
  switching=0;
  allowObservationForCurrentPet(state.mode==='pet' && mode==='pet' && !!requestedLease && requestedLease===meetingIdentity()?.leaseId);
  await nativeWindowModeChanged(state.mode);
 } catch(error) {
  if(request!==modeRequest)return;
  allowObservationForCurrentPet(false);
  // An IPC error does not establish which window the player is now seeing.
  // Keep the backend restricted unless the live shell confirms its actual mode.
  try {
   const actual=await bridge.getWindowState?.();
   if(request===modeRequest){switching=0;if(actual)publish(actual);}
  } catch { if(request===modeRequest)switching=0; }
  throw error;
 }
 if(request!==modeRequest)return;
 if(mode==='pet'&&getSettings().general.petClickThrough===true&&bridge.setPetHitRegions&&bridge.setPetClickThrough){
  const own=revision;const restored=await bridge.setPetClickThrough(true);if(request===modeRequest&&own===revision)publish(restored);
 }
}
export async function setDesktopClickThrough(value:boolean){
 const bridge=window.momoDesktop;if(!bridge?.setPetClickThrough || (value&&!bridge.setPetHitRegions))throw new Error('Desktop window unavailable');
 const own=revision;const result=await bridge.setPetClickThrough(value);if(own===revision)publish(result);
 updateGeneral({petClickThrough:value});
}

export async function setDesktopPanel(open:boolean){
 const bridge=window.momoDesktop;if(!bridge?.setPetPanel)return;
 const own=revision;const result=await bridge.setPetPanel(open);if(own===revision)publish(result);
}
