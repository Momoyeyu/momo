import {Button as UiButton} from "@momoyeyu/momo-ui";
import {
 attachMinecraft,controlMinecraftTask,installMinecraftCompanion,minecraftSnapshot,
 readMinecraftSessions,readMinecraftStatus,stopMinecraft,subscribeMinecraft,type GameSession,
} from '../../services/minecraftClient';
import {minecraftFailureKey,minecraftTaskVisible,minecraftTaskStateKey} from '../../services/minecraftFailure';
import {useCallback,useEffect,useRef,useState,useSyncExternalStore} from 'react';
import {getSettings,subscribe,updateGeneral} from '../../lib/store';
import {useT} from '../../i18n';
import {useActivities} from '../../services/extensionActivities';
import {meetingSnapshot,subscribeMeeting} from '../../services/meetingClient';
import {desktopWindowAvailable} from '../../services/desktopWindow';
import Button from '../../ui/Button';
import DialogBackButton from '../../ui/DialogBackButton';
import FieldRow from '../../ui/FieldRow';
import Hint from '../../ui/Hint';
import Modal from '../../ui/Modal';
import Select from '../../ui/Select';
import Switch from '../../ui/Switch';
import MinecraftWindow from './MinecraftWindow';

type CompanionProps =
 | {mode:'settings';onDismiss:()=>void;onGameplayStarted:()=>void;packageVersion:string}
 | {mode:'activity';onDismiss?:()=>void;onGameplayStarted?:never;packageVersion?:never};
export default function MinecraftCompanion({mode,onDismiss,onGameplayStarted,packageVersion}:CompanionProps){
 const t=useT(),{minecraft:enabled,gameWindow}=useActivities(),meeting=useSyncExternalStore(subscribeMeeting,meetingSnapshot);
 const [busy,setBusy]=useState(false),[error,setError]=useState(false);
 const [source,setSource]=useState<'window'|'fabric'>('window');
 const [sessions,setSessions]=useState<GameSession[]>([]),[selected,setSelected]=useState(''),[path,setPath]=useState('');
 const [installOpen,setInstallOpen]=useState(false),[choosing,setChoosing]=useState(false);
 const [installState,setInstallState]=useState<'idle'|'working'|'failed'>('idle');
 const [installed,setInstalled]=useState(false);
 const installLock=useRef(false);
 const pickFolder=window.momoDesktop?.chooseMinecraftInstance;
 const settings=useSyncExternalStore(subscribe,getSettings);
 const preferences=settings.general;
 const game=useSyncExternalStore(subscribeMinecraft,minecraftSnapshot);
 const windowActive=game?.active===true&&game.mode==='window';
 const windowMode=mode==='activity'&&gameWindow&&(game?.active?windowActive:!enabled||source==='window');
 const active=game?.active===true&&(windowMode||!windowActive);
 const gameplay=preferences.minecraftPlay===true;
 const mounted=useRef(false),operation=useRef(false),request=useRef<AbortController|null>(null);
 const read=useCallback(async(force=false)=>{
  request.current?.abort();
  const controller=new AbortController();request.current=controller;
  try{
   const [,list]=await Promise.all([
    readMinecraftStatus(force,controller.signal),
    windowMode?Promise.resolve({sessions:[]}):readMinecraftSessions(controller.signal),
   ]);
   if(!mounted.current||controller.signal.aborted)return;
   if(windowMode)setError(false);
   setSessions(list.sessions);
   setSelected(value=>list.sessions.some(s=>s.id===value&&s.ready)?value:'');
  }catch(error){if(!controller.signal.aborted)throw error;}
  finally{if(request.current===controller)request.current=null;}
 },[windowMode]);
 useEffect(()=>{
  mounted.current=true;
  const refresh=()=>{if(!operation.current&&!request.current)void read().catch(()=>{if(mounted.current)setError(true);});};
  refresh();const timer=setInterval(refresh,3000);
  return()=>{mounted.current=false;clearInterval(timer);request.current?.abort();request.current=null;};
 },[read]);
 const run=async(fn:()=>Promise<unknown>)=>{
  if(operation.current)return;operation.current=true;setBusy(true);setError(false);request.current?.abort();
  try{await fn();if(mounted.current)await read(true);}
  catch{if(mounted.current)setError(true);}
  finally{operation.current=false;if(mounted.current)setBusy(false);}
 };
 const current=active&&game?.sessionId?sessions.find(s=>s.id===game.sessionId):sessions.find(s=>s.id===selected);
 const start=async()=>{
  if(!current?.ready)return;
  await attachMinecraft(current,gameplay);
  if(!gameplay||!desktopWindowAvailable()||!mounted.current)return;
  await readMinecraftStatus(true);
  onDismiss?.();
  if(mode==='settings')onGameplayStarted();
 };
 async function openInstaller() {
  if(installLock.current)return;
  setInstallState('idle');
  if(!pickFolder){setPath('');setInstallOpen(true);return;}
  installLock.current=true;setChoosing(true);
  try {
   const selectedPath=await pickFolder();
   if(!selectedPath||!mounted.current)return;
   setPath(selectedPath);setInstallOpen(true);
  } catch {
   if(mounted.current){setPath('');setInstallState('failed');setInstallOpen(true);}
  } finally {
   installLock.current=false;
   if(mounted.current)setChoosing(false);
  }
 }
 async function installCompanion() {
  if(installLock.current||!path.trim())return;
  installLock.current=true;setInstallState('working');
  try {
   await installMinecraftCompanion(path);
   if(mounted.current){setInstallOpen(false);setInstallState('idle');setInstalled(true);}
  } catch {if(mounted.current)setInstallState('failed');}
  finally {installLock.current=false;}
 }
 function closeInstaller() {if(!installLock.current)setInstallOpen(false);}
 function closeSettings() {if(!installLock.current)onDismiss?.();}
 const evidence=game?.goalEvidence?.at(-1);
 const evidenceSkill=evidence?.placed?.length?'build':evidence?.gains?.length?(evidence.skill==='craft'?'craft':'gather'):evidence?.mined?.length?'mine':'attack';
 const evidenceRows=evidence?.placed?.length?evidence.placed:evidence?.gains?.length?evidence.gains:evidence?.mined||[];
 const evidenceCount=evidenceRows.reduce((total,item)=>total+item.count,0)||(evidence?.defeated||0);
 const body=<div className="extension-detail">
  <header className={`extension-detail-header${mode==='settings'?' settings-dialog-heading':''}`}>
   {mode==='settings'&&<DialogBackButton disabled={choosing} onClick={closeSettings}/>}
   <div><h3>{t('minecraft.title')}</h3><span className="extension-detail-status">
    {windowMode&&error?null:t(windowMode&&!game?'config.loading':active?'minecraft.running':'minecraft.stopped')}
   </span></div>
   {mode!=='settings'&&onDismiss&&<UiButton variant="bare" type="button" className="icon-btn" aria-label={t('minecraft.dismiss')} onClick={onDismiss}><svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><path d="m6 6 12 12M18 6 6 18"/></svg></UiButton>}
  </header>
  {mode==='activity'&&gameWindow&&enabled&&!active&&<div className="minecraft-modes" role="group" aria-label={t('minecraft.window.connection')}>
   {(['window','fabric'] as const).map(key=><Button key={key} variant="ghost" aria-pressed={source===key}
     disabled={busy} onClick={()=>{setError(false);setSource(key);}}>
     {t(key==='window'?'minecraft.window.mode':'minecraft.window.fabric')}
   </Button>)}
  </div>}
  {windowMode?<MinecraftWindow key={windowActive?game.sessionId:meeting.lease?.leaseId} game={game}
    enabled={!!game&&!error&&meeting.state==='active'&&!meeting.attention.focus} vision={settings.llm.vision===true}
    busy={busy} onBusy={setBusy}
    onStatusError={()=>setError(true)}/> : <>
  {mode==='settings'&&windowActive&&<p className="extension-detail-notice">{t('minecraft.window.fabricBusy')}</p>}
  <section className="extension-detail-section">
   <FieldRow label={t('minecraft.session')} hint={t('minecraft.existingHint')}>
    {busy||active?<span>{current?`${current.playerName} · ${current.worldName||current.world}`:t(active?'minecraft.running':'minecraft.selectSession')}</span>:<Select value={selected} options={[{value:'',label:t('minecraft.selectSession')},...sessions.filter(s=>s.ready).map(s=>({value:s.id,label:`${s.playerName} · ${s.worldName||s.world}`}))]} onChange={setSelected}/>}
   </FieldRow>
   {(!active||mode==='settings')&&<div className="extension-detail-actions"><Button variant="ghost" disabled={busy} onClick={()=>void run(async()=>{})}>{t('minecraft.refresh')}</Button></div>}
  </section>
  <section className="extension-detail-section">
   {(!active||mode==='settings')&&<><h4>{t('minecraft.permissions')} <Hint text={t('minecraft.permissionsHint')}/></h4>
   <FieldRow label={t('minecraft.play')}><Switch title={t('minecraft.play')} on={preferences.minecraftPlay===true} onChange={value=>updateGeneral({minecraftPlay:value})} disabled={busy||active}/></FieldRow></>}
   <div className="extension-detail-actions">
    {(!active||mode==='settings')&&<Button disabled={!enabled||busy||active||windowActive||!current?.ready||meeting.state!=='active'} onClick={()=>void run(start)}>{t('minecraft.start')}</Button>}
    {active&&game?.permissions?.includes('game.modify')&&<Button variant="ghost" disabled={busy} onClick={()=>void run(()=>controlMinecraftTask(game.generation,game.paused?'resume':'pause'))}>{t(game.paused?'minecraft.resumePlay':'minecraft.pausePlay')}</Button>}
    {(active||mode==='settings')&&<Button variant="ghost" disabled={busy||!active} onClick={()=>void run(stopMinecraft)}>{t('minecraft.stop')}</Button>}
   </div>
  </section>
  {active&&game&&<section className="extension-detail-section game-progress" aria-live="polite">
   {game.goal&&<div className="game-goal"><span>{t('minecraft.currentGoal')}</span><strong>{game.goal.title}</strong></div>}
   {evidence&&evidenceCount>0&&Number.isFinite(evidenceCount)&&<div className="game-task"><span>{t('minecraft.actualProgress')}</span><span>{t(`minecraft.skill.${evidenceSkill}`)} · {evidenceCount}</span></div>}
   {game.tasks.filter(task=>minecraftTaskVisible(task.state,task.reason,task.skill)).slice(-3).map(task=><div className="game-task" key={task.taskId}><span>{t(`minecraft.skill.${task.progress?.action?.skill||task.progress?.skill||task.skill}`)}</span><span>{t(minecraftTaskStateKey(task.state,task.reason))}</span>{['failed','cancelled'].includes(task.state)&&<Hint text={t(minecraftFailureKey(task.reason))}/>}</div>)}
  </section>}
  {mode==='settings'&&<section className="extension-detail-section minecraft-install">
   {gameWindow&&<p className="extension-detail-notice">{t('minecraft.window.fabricRequirements')}</p>}
   <FieldRow label={t('minecraft.installLabel')} hint={t('minecraft.installHint')}>
    {(installed||sessions.length>0)&&<span className="extension-detail-status" role="status">
     {t(installed?'minecraft.installDone':'minecraft.bridgeDetected')}
    </span>}
    <Button variant="ghost" disabled={busy||choosing} onClick={()=>void openInstaller()}>
     {t(sessions.length||installed?'minecraft.chooseUpdate':'minecraft.chooseInstall')}
    </Button>
   </FieldRow>
  </section>}
  </>}
  {meeting.state!=='active'&&<p className="extension-detail-notice">{t('computer.requiresBoot')}</p>}
  {windowMode&&meeting.attention.focus&&!active&&<p className="extension-detail-notice">{t('minecraft.window.focus')}</p>}
  {error&&<p role="alert" className="extension-detail-notice">{t(windowMode?'minecraft.window.statusError':'minecraft.error')}</p>}
 </div>;
 if(mode==='activity')return body;
 return <>
  <Modal className="extension-modal" label={t('minecraft.title')} onClose={closeSettings}>{body}</Modal>
  {installOpen&&<Modal className="confirm-box minecraft-install-confirm" label={t('minecraft.install')} onClose={closeInstaller}>
   <h2 className="confirm-title">{t('minecraft.install')}</h2>
   {pickFolder&&path ? <p className="confirm-subject">{path}</p> :
    <FieldRow label={t('minecraft.instancePath')}><input value={path} aria-label={t('minecraft.instancePath')}
     onChange={event=>setPath(event.target.value)} disabled={installState==='working'}/></FieldRow>}
   {packageVersion&&<p className="confirm-text">{t('minecraft.packageVersion',{version:packageVersion})}</p>}
   <p className="confirm-text">{t('minecraft.installHint')}</p>
   {installState==='failed'&&<p className="probe-err" role="alert">{t('minecraft.installError')}</p>}
   <div className="modal-foot">
    <Button variant="ghost" disabled={installState==='working'} onClick={closeInstaller}>{t('common.cancel')}</Button>
    <Button disabled={!path.trim()||installState==='working'} onClick={()=>void installCompanion()}>{t(installState==='working'?'config.loading':'minecraft.installConfirm')}</Button>
   </div>
  </Modal>}
 </>;
}
