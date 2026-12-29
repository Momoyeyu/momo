import {useEffect,useRef,useState} from 'react';
import type {SocialAccount} from '../../services/socialClient';
import {observeQQRuntime,type QQLoginErrorCode,type QQRuntimeAction,type QQRuntimeState} from '../../services/qqRuntimeClient';
import QQAccountSettings from './QQAccountSettings';

export default function QQSettings({account, refresh, update, busy}:{
  account:SocialAccount;
  refresh:()=>Promise<void>;
  update:(account:SocialAccount)=>void;
  busy:(value:boolean)=>void;
}){
  const [runtime,setRuntime]=useState<QQRuntimeState|null>(null);
  const [runtimeError,setRuntimeError]=useState<QQLoginErrorCode|null>(null);
  const [runtimeBusy,setRuntimeBusy]=useState(false);
  const [pendingAction,setPendingAction]=useState<QQRuntimeAction|null>(null);
  const observer=useRef<ReturnType<typeof observeQQRuntime>|null>(null);
  const actionLock=useRef(false);
  const alive=useRef(true);
  useEffect(()=>{alive.current=true;return()=>{alive.current=false;};},[]);
  useEffect(()=>{
    let identity:string|null=null;
    // Closing settings stops observation without ending the native login.
    const observation=observeQQRuntime({onState:state=>{
      setRuntime(state);
      if(state?.connected&&identity!==state.actualSelfId){identity=state.actualSelfId;void refresh();}
      else if(state&&!state.connected)identity=null;
    },onError:setRuntimeError,onBusy:setRuntimeBusy});
    observer.current=observation;observation.start();
    return()=>{observer.current=null;observation.dispose();setRuntimeBusy(false);};
  },[refresh]);
  const updateAccount=(next:SocialAccount)=>{
    if(alive.current && account.accountId===next.accountId && account.expectedSelfId===next.expectedSelfId
      && next.policyRevision>=account.policyRevision)update(next);
  };
  const run=async(action:'begin'|'forget')=>{
    if(actionLock.current||!observer.current||!runtime||(action==='begin'?runtime.connected:!runtime.connected))return;
    actionLock.current=true;setPendingAction(action);busy(true);
    try{await observer.current.act(action);}
    finally{
      // Forget may disable business even when credential removal fails. Read
      // actual account state; an earlier persistence failure must not look OFF.
      if(alive.current)await refresh();
      actionLock.current=false;
      if(alive.current){busy(false);setPendingAction(null);}
    }
  };
  return <QQAccountSettings key={JSON.stringify([account.accountId, account.expectedSelfId])}
    account={account} runtime={runtime} runtimeError={runtimeError}
    busy={!!pendingAction||runtimeBusy} pendingAction={pendingAction} onLogin={()=>void run('begin')}
    onLogout={()=>void run('forget')} onAccountChanged={updateAccount} refresh={refresh}/>;
}
