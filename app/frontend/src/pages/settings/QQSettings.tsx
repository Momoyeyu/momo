import {lazy,Suspense,useCallback,useEffect,useRef,useState} from 'react';
import {useT} from '../../i18n';
import {connectSocialAccount,socialAccounts,type SocialAccount} from '../../services/socialClient';
import {observeQQRuntime,type QQLoginErrorCode,type QQRuntimeAction,type QQRuntimeState} from '../../services/qqRuntimeClient';
import DialogBackButton from '../../ui/DialogBackButton';
import Modal from '../../ui/Modal';
import '../../styles/social.css';

const QQAccountSettings=lazy(()=>import('./QQAccountSettings'));
export default function QQSettings({onClose}:{onClose:()=>void}){
  const t=useT();const [account,setAccount]=useState<SocialAccount|null>(null);
  const [error,setError]=useState(false);const [actionError,setActionError]=useState(false);const [pending,setPending]=useState(false);
  const [runtime,setRuntime]=useState<QQRuntimeState|null>(null);
  const [runtimeError,setRuntimeError]=useState<QQLoginErrorCode|null>(null);
  const [runtimeBusy,setRuntimeBusy]=useState(false);
  const [pendingAction,setPendingAction]=useState<QQRuntimeAction|null>(null);
  const observer=useRef<ReturnType<typeof observeQQRuntime>|null>(null);
  const alive=useRef(true);const accountRead=useRef(0);const readingAccounts=useRef(0);const actionLock=useRef(false);
  const refresh=useCallback(async()=>{
    const own=++accountRead.current;readingAccounts.current++;
    try{
      const result=await socialAccounts();
      if(alive.current&&own===accountRead.current)setAccount(result.accounts.find(account=>account.provider==='qq')??null);
    }
    finally{readingAccounts.current--;}
  },[]);
  useEffect(()=>{alive.current=true;return()=>{alive.current=false;accountRead.current++;};},[]);
  useEffect(()=>{
    const request=new AbortController();let timer:ReturnType<typeof setTimeout>|undefined;
    const poll=async()=>{
      try{
        if(document.visibilityState==='hidden'||actionLock.current||readingAccounts.current>0)return;
        await refresh();
        if(!request.signal.aborted)setError(false);
      }catch{if(!request.signal.aborted)setError(true);}
      finally{if(!request.signal.aborted)timer=setTimeout(()=>void poll(),2500);}
    };
    void poll();return()=>{request.abort();clearTimeout(timer);accountRead.current++;};
  },[refresh]);
  useEffect(()=>{
    let identity:string|null=null;
    // Closing settings stops observation without ending the native login.
    const observation=observeQQRuntime({onState:state=>{
      setRuntime(state);
      if(state?.connected&&identity!==state.actualSelfId){identity=state.actualSelfId;void refresh().catch(()=>setError(true));}
      else if(state&&!state.connected)identity=null;
    },onError:setRuntimeError,onBusy:setRuntimeBusy});
    observer.current=observation;observation.start();
    return()=>{observer.current=null;observation.dispose();setRuntimeBusy(false);};
  },[refresh]);
  const updateAccount=(next:SocialAccount)=>{
    if(alive.current){accountRead.current++;setAccount(next);}
  };
  const updatePreferences=(next:SocialAccount)=>{
    if(alive.current)setAccount(current=>current&&next.policyRevision>=current.policyRevision?{...current,permissions:next.permissions,allowlistEnabled:next.allowlistEnabled,allowlist:next.allowlist,proactivePolicy:next.proactivePolicy,groupAllowlist:next.groupAllowlist,policyRevision:next.policyRevision}:current);
  };
  const updateOwner=useCallback((ownerPeerId:string|undefined)=>{
    if(alive.current)setAccount(current=>current?{...current,ownerPeerId}:current);
  },[]);
  const run=async(action:'begin'|'forget')=>{
    if(actionLock.current||!observer.current||!runtime||(action==='begin'?runtime.connected:!runtime.connected))return;
    actionLock.current=true;setPendingAction(action);setPending(true);setError(false);setActionError(false);
    try{await observer.current.act(action);}
    finally{
      // Forget may disable business even when credential removal fails. Read
      // actual account state; an earlier persistence failure must not look OFF.
      try{await refresh();}catch{if(alive.current)setError(true);}
      actionLock.current=false;if(alive.current){setPending(false);setPendingAction(null);}
    }
  };
  const toggle=async(enabled:boolean)=>{
    if(!account||actionLock.current||(enabled&&!runtime?.connected))return;
    actionLock.current=true;setPending(true);setError(false);setActionError(false);
    try{updateAccount(await connectSocialAccount(account.provider,enabled));}
    catch{if(alive.current)setActionError(true);try{await refresh();}catch{/* Keep the operation error visible. */}}
    finally{actionLock.current=false;if(alive.current)setPending(false);}
  };
  const busy=pending||runtimeBusy;
  const provider=t('social.providers.qq');
  const loading=<p role="status">{t('social.loading')}</p>;
  return <Modal className="social-modal" label={t('social.modalTitle',{provider})} onClose={onClose}>
    <header className="settings-dialog-heading social-modal-heading">
      <DialogBackButton onClick={onClose}/>
      <h2>{provider}</h2>
      <span className="muted">{t('social.accountSettings')}</span>
    </header>
    {(error||actionError)&&<p role="alert" className="social-error">{t(actionError?'social.actionError':'social.loadError')}</p>}
    {account?<Suspense fallback={loading}>
      <QQAccountSettings account={account} runtime={runtime} runtimeError={runtimeError}
        busy={busy} pendingAction={pendingAction} onLogin={()=>void run('begin')}
        onLogout={()=>void run('forget')} onToggle={enabled=>void toggle(enabled)}
        onAccountChanged={updatePreferences} onOwnerChanged={updateOwner}/>
    </Suspense>:!error&&loading}
  </Modal>;
}
