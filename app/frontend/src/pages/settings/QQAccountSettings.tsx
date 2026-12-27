import {Button as UiButton} from "@momoyeyu/momo-ui";
import {qqDisplayName} from '../../lib/qqDisplayName';
import {useEffect,useLayoutEffect,useRef,useState,type KeyboardEvent} from 'react';
import {useT} from '../../i18n';
import {DEFAULT_PROACTIVE_POLICY,socialPreferenceWriter,socialRecords,type SocialAccount,type SocialRecord} from '../../services/socialClient';
import type {EditableSocialPermission,SocialPreferencePatch} from '../../services/socialPreferences';
import type {QQLoginErrorCode,QQRuntimeAction,QQRuntimeState} from '../../services/qqRuntimeClient';
import FieldRow from '../../ui/FieldRow';
import Hint from '../../ui/Hint';
import Switch from '../../ui/Switch';
import Select from '../../ui/Select';
import QQScopeEditor from './QQScopeEditor';
import Button from '../../ui/Button';
import QQMediaLibrary from './QQMediaLibrary';
import QQLoginPanel from './QQLoginPanel';
import QQOwnerBinding from './QQOwnerBinding';
import {useQQNames} from './useQQNames';

const TABS=['account','permissions','records'] as const;
const HOURS=Array.from({length:24},(_,i)=>({value:String(i),label:`${String(i).padStart(2,'0')}:00`}));
function Choice({id, options, current, change}:{
  id:string; options:readonly string[]; current:string; change:(value:string)=>void;
}) {
  const t=useT();
  return <div className="qq-options" role="group" aria-labelledby={id}>
    {options.map(option=><Button variant="ghost" key={option} aria-pressed={current===option}
      onClick={()=>{if(option!==current)change(option);}}>{t('social.'+option)}</Button>)}
  </div>;
}

const RECORD_ACTIONS=new Map([
  ['contacts.list','contacts'],['contacts.get','contactProfile'],['contacts.remark','friendRemark'],['message.send','messageSend'],['history.list','history'],['private.send','privateSend'],
  ['stickers.preview','stickerPreview'],['stickers.list','stickerList'],['stickers.collect','stickerCollect'],
  ['group.send','groupSend'],['media.send','mediaSend'],['media.fetch','mediaFetch'],
  ['friends.listRequests','friendRequests'],['friends.respond','friendRespond'],
  ['groups.list','groups'],['groups.members','groupMembers'],['groups.manage','groupManage'],
  ['automatic.reply','reply'],
]);
const preferences=(account:SocialAccount)=>({ownerOnly:account.ownerOnly===true,permissions:{...account.permissions},allowlistEnabled:account.allowlistEnabled,allowlist:account.allowlist.map(peer=>({...peer})),groupAllowlist:(account.groupAllowlist??[]).map(peer=>({...peer})),proactivePolicy:{...DEFAULT_PROACTIVE_POLICY,...account.proactivePolicy}});
export default function QQAccountSettings({account,runtime,runtimeError,busy,pendingAction,onLogin,onLogout,onAccountChanged,refresh}:{
  account:SocialAccount;runtime:QQRuntimeState|null;runtimeError:QQLoginErrorCode|null;busy:boolean;pendingAction:QQRuntimeAction|null;
  onLogin:()=>void;onLogout:()=>void;onAccountChanged:(account:SocialAccount)=>void;refresh:()=>Promise<void>;
}){
  const t=useT();const provider=account.provider;
  const [draft,setDraft]=useState(()=>preferences(account));
  const [tab,setTab]=useState<(typeof TABS)[number]>('account');
  const [more,setMore]=useState(false);
  const details=useRef<HTMLDivElement>(null);
  useLayoutEffect(()=>{
    // Reveal as many whole switch rows as fit below the disclosure and its focus ring.
    const pane=details.current?.parentElement, button=details.current?.previousElementSibling;
    if(!more||!pane||!button||!details.current)return;
    const clip=pane.getBoundingClientRect();
    const room=button.getBoundingClientRect().top-clip.top-6;
    let reveal=0;
    for(const row of details.current.querySelectorAll('.social-permission-grid > .opt-row')){
      const hidden=row.getBoundingClientRect().bottom-clip.bottom;
      if(hidden>room)break;
      reveal=hidden;
    }
    if(reveal>0)pane.scrollTop+=Math.ceil(reveal);
  },[more]);
  const people=draft.ownerOnly?'onlyMe':draft.allowlistEnabled?'listed':'everyone';
  const trigger=!draft.permissions.groups?'off':draft.permissions.groupProactiveReply?'relevant':'mentions';
  const [saving,setSaving]=useState(false);const [saveError,setSaveError]=useState(false);const [saved,setSaved]=useState(false);
  const [records,setRecords]=useState<SocialRecord[]>([]);const [loadingRecords,setLoadingRecords]=useState(false);const [recordError,setRecordError]=useState(false);
  const buttons=useRef<(HTMLButtonElement|null)[]>([]);const alive=useRef(true);
  const confirmed=useRef(account);const accountChanged=useRef(onAccountChanged);accountChanged.current=onAccountChanged;
  const [writer]=useState(()=>socialPreferenceWriter(provider));
  useEffect(()=>{
    alive.current=true;
    const unsubscribe=writer.subscribe({
    onSettled:(actual,pending)=>{
      confirmed.current=actual;accountChanged.current(actual);
      if(!alive.current)return;
      const next={...preferences(actual),...pending,permissions:{...actual.permissions,...pending.permissions},proactivePolicy:{...DEFAULT_PROACTIVE_POLICY,...actual.proactivePolicy,...pending.proactivePolicy}};
      setDraft(next);setSaved(true);
    },
    onError:failed=>{if(alive.current){setSaveError(failed);if(failed){setDraft(preferences(confirmed.current));}}},
    onBusy:value=>{if(alive.current)setSaving(value);},
    });
    return()=>{alive.current=false;unsubscribe();void writer.flush();};
  },[writer]);
  useEffect(()=>{
    if(tab!=='records')return;
    const request=new AbortController();let timer:ReturnType<typeof setTimeout>|undefined;
    setLoadingRecords(true);setRecordError(false);
    const poll=async()=>{
      try{
        if(document.visibilityState==='hidden')return;
        const result=await socialRecords(provider,request.signal);
        if(!request.signal.aborted){setRecords(result);setRecordError(false);}
      }catch{if(!request.signal.aborted)setRecordError(true);}
      finally{if(!request.signal.aborted){setLoadingRecords(false);timer=setTimeout(()=>void poll(),2500);}}
    };
    void poll();return()=>{request.abort();clearTimeout(timer);};
  },[tab,provider]);
  const patch=(value:SocialPreferencePatch)=>{
    setSaved(false);setSaveError(false);setDraft(current=>({...current,...value,permissions:{...current.permissions,...value.permissions},proactivePolicy:{...current.proactivePolicy,...value.proactivePolicy}}));writer.patch(value);
  };
  const navigateTab=(event:KeyboardEvent<HTMLButtonElement>,index:number)=>{
    let next=index;
    if(event.key==='ArrowRight')next=(index+1)%TABS.length;
    else if(event.key==='ArrowLeft')next=(index+TABS.length-1)%TABS.length;
    else if(event.key==='Home')next=0;else if(event.key==='End')next=TABS.length-1;else return;
    event.preventDefault();setTab(TABS[next]!);buttons.current[next]?.focus();
  };
  const names=useQQNames(account,tab==='account'&&account.ownerPeerId?[account.ownerPeerId]:[]);
  const recordLabel=(record:SocialRecord)=>{
    const peer=record.peerId;
    const name=qqDisplayName(peer,record.peerName)||(peer?t(peer.startsWith('group:')?'phone.group':'phone.contact'):'');
    const action=RECORD_ACTIONS.get(record.action??'');
    return action?[t(`social.recordActions.${action}`),name].filter(Boolean).join(' · '):name||t('social.unknownPeer');
  };
  const permissionSwitch=(permission:EditableSocialPermission,disabled=false)=>(
    <FieldRow label={t(`social.permissions.${permission}`)} hint={t(`social.permissionHints.${permission}`)}>
      <Switch title={t(`social.permissions.${permission}`)} on={draft.permissions[permission]===true}
        disabled={disabled} onChange={value=>patch({permissions:{[permission]:value}})}/>
    </FieldRow>
  );
  const index=TABS.indexOf(tab);
  return <>
    <nav className="settings-view-tabs social-tabs" role="tablist" aria-label={t('social.accountSettings')}>{TABS.map((id,i)=><UiButton variant="bare" type="button" ref={element=>{buttons.current[i]=element;}} id={`social-tab-${id}`} key={id} role="tab" aria-selected={tab===id} aria-controls={`social-panel-${id}`} tabIndex={tab===id?0:-1} onKeyDown={event=>navigateTab(event,i)} onClick={()=>setTab(id)}>{t(`social.tabs.${id}`)}</UiButton>)}</nav>
    <div className="social-viewport"><div className="social-track" style={{transform:`translateX(${-index*100}%)`}}>
      <section id="social-panel-account" role="tabpanel" aria-labelledby="social-tab-account" aria-hidden={tab!=='account'} inert={tab!=='account'} className="social-pane qq-account-pane">
        <QQLoginPanel selfNickname={runtime?.actualSelfId===account.expectedSelfId?account.selfNickname:undefined} runtime={runtime} error={runtimeError} busy={busy} pendingAction={pendingAction}
          messagingPaused={!account.enabled && account.status!=='quarantined' && !!account.expectedSelfId && account.expectedSelfId===runtime?.actualSelfId}
          onLogin={onLogin} onLogout={onLogout}/>
        {account.error?<p className="social-error">{account.error}</p>:null}
        <QQOwnerBinding ownerName={account.ownerPeerId?names.get(account.ownerPeerId):undefined} key={JSON.stringify([account.accountId,account.expectedSelfId,account.ownerPeerId])} account={account} onAccountChanged={onAccountChanged} refresh={refresh}/>
        {account.status==='quarantined'?<p className="social-help">{t('social.unknownHold')}</p>:null}
      </section>
      <section id="social-panel-permissions" role="tabpanel" aria-labelledby="social-tab-permissions" aria-hidden={tab!=='permissions'} inert={tab!=='permissions'} className="social-pane">
        <section className="social-permission-group qq-people" aria-labelledby="qq-people-label">
          <div className="qq-choice">
            <div className="social-permission-heading">
              <h3 id="qq-people-label">{t('social.people')}</h3><Hint text={t('social.peopleHint')} side="down"/>
            </div>
            <Choice id="qq-people-label" current={people} options={['onlyMe','listed','everyone']}
              change={value=>patch({ownerOnly:value==='onlyMe',allowlistEnabled:value==='listed'})}/>
          </div>
          <div className="social-allowlist"><QQScopeEditor account={account} active={tab==='permissions'} id="social-peer-input" disabled={people!=='listed'} label={t('social.allowlistIds')} hint={t('social.contactHint')} emptyHint={t('social.allowlistEmpty')} placeholder={t('social.contactPlaceholder')} listLabel={t('social.contactList')} removeLabel={t('social.removeContact')} value={draft.allowlist} onChange={allowlist=>patch({allowlist})}/></div>
          <p className="qq-scope-note" role="status">{people==='onlyMe'&&!account.ownerPeerId?t('social.needOwner'):people==='listed'&&!draft.allowlist.length?t('social.allowlistEmpty'):null}</p>
        </section>
        <section className="social-permission-group social-group-policy" aria-labelledby="qq-groups-label">
          <div className="qq-choice">
            <div className="social-permission-heading">
              <h3 id="qq-groups-label">{t('social.when')}</h3><Hint text={t('social.whenHint')} side="down"/>
            </div>
            <Choice id="qq-groups-label" current={trigger} options={['off','mentions','relevant']}
              change={value=>patch({permissions:{groups:value!=='off',groupProactiveReply:value==='relevant'}})}/>
          </div>
          <QQScopeEditor account={account} active={tab==='permissions'} kind="group" disabled={!draft.permissions.groups} id="social-group-input" label={t('social.groupIds')} hint={t('social.groupInputHint')} emptyHint={t('social.groupsEmpty')} placeholder={t('social.groupPlaceholder')} listLabel={t('social.groupList')} removeLabel={t('social.removeGroup')} value={draft.groupAllowlist} onChange={groupAllowlist=>patch({groupAllowlist})}/>
          <p className="qq-scope-note" role="status">{trigger!=='off'&&!draft.groupAllowlist.length?t('social.groupsEmpty'):null}</p>
        </section>
        <Button variant="ghost" size="sm" className="qq-more" aria-expanded={more}
          aria-controls="qq-more" onClick={()=>setMore(!more)}>{t('social.more')}<i aria-hidden="true"/></Button>
        <div id="qq-more" ref={details} hidden={!more}>
          <div className="social-permission-group social-permission-grid">
            {permissionSwitch('friendRequests')}
            {permissionSwitch('groupManagement',!draft.permissions.groups)}
          </div>
        <section className="social-permission-group social-proactive-policy" aria-label={t('social.proactiveSettings')}>
          <div className="social-permission-heading"><h3>{t('social.proactiveSettings')}</h3><Hint text={t('social.proactiveSettingsHint')} side="down"/></div>
          <div className="social-permission-grid">{permissionSwitch('proactive')}</div>
          <QQScopeEditor account={account} active={tab==='permissions'&&more} id="social-proactive-input" disabled={!draft.permissions.proactive} label={t('social.proactiveRecipients')} hint={t('social.contactHint')} emptyHint={t('social.proactiveEmpty')} placeholder={t('social.contactPlaceholder')} listLabel={t('social.proactiveRecipientList')} removeLabel={t('social.removeProactiveRecipient')} value={draft.proactivePolicy.recipientIds.map(peerId=>({peerId}))} onChange={peers=>patch({proactivePolicy:{recipientIds:peers.map(peer=>peer.peerId)}})}/>
          <div className="social-policy-grid">
            <FieldRow label={t('social.proactiveMaxPerHour')} hint={t('social.proactiveMaxPerHourHint')}><Select label={t('social.proactiveMaxPerHour')} disabled={!draft.permissions.proactive} value={String(draft.proactivePolicy.maxPerHour)} options={[...new Set([1,3,6,12,30,60,draft.proactivePolicy.maxPerHour])].sort((a,b)=>a-b).map(value=>({value:String(value),label:t('social.perHour',{value:String(value)})}))} onChange={value=>patch({proactivePolicy:{maxPerHour:Number(value)}})}/></FieldRow>
            <FieldRow label={t('social.proactiveInterval')} hint={t('social.proactiveIntervalHint')}><Select label={t('social.proactiveInterval')} disabled={!draft.permissions.proactive} value={String(draft.proactivePolicy.minIntervalSeconds)} options={[...new Set([0,30,60,300,900,3600,draft.proactivePolicy.minIntervalSeconds])].sort((a,b)=>a-b).map(value=>({value:String(value),label:t('social.seconds',{value:String(value)})}))} onChange={value=>patch({proactivePolicy:{minIntervalSeconds:Number(value)}})}/></FieldRow>
            <FieldRow label={t('social.proactiveQuietStart')} hint={t('social.proactiveQuietHint')}><Select label={t('social.proactiveQuietStart')} disabled={!draft.permissions.proactive} value={String(draft.proactivePolicy.quietStart)} options={HOURS} onChange={value=>patch({proactivePolicy:{quietStart:Number(value)}})}/></FieldRow>
            <FieldRow label={t('social.proactiveQuietEnd')} hint={t('social.proactiveQuietHint')}><Select label={t('social.proactiveQuietEnd')} disabled={!draft.permissions.proactive} value={String(draft.proactivePolicy.quietEnd)} options={HOURS} onChange={value=>patch({proactivePolicy:{quietEnd:Number(value)}})}/></FieldRow>
          </div>
        </section>
          {more&&account.expectedSelfId&&<QQMediaLibrary key={account.expectedSelfId}/>}
        </div>
      </section>
      <section id="social-panel-records" role="tabpanel" tabIndex={0} aria-labelledby="social-tab-records" aria-hidden={tab!=='records'} inert={tab!=='records'} className="social-pane">
        <div className="social-record-heading"><h3>{t('social.operationRecords')}</h3></div>
        {recordError?<p role="alert" className="social-error">{t('social.recordsError')}</p>:null}
        {loadingRecords?<p className="muted">{t('social.loading')}</p>:records.length===0?<p className="social-empty-records">{t('social.noRecords')}</p>:records.map(record=><article className="social-record" key={record.commandId}>
          <div className="social-record-top"><strong>{recordLabel(record)}</strong><span>{t(`social.delivery.${record.status}`)===`social.delivery.${record.status}`?t('social.delivery.unknown'):t(`social.delivery.${record.status}`)}</span></div>
          <code>{record.commandId}</code>{record.createdAt?<time>{record.createdAt}</time>:null}{record.evidence?<pre className="social-record-evidence">{typeof record.evidence==='string'?record.evidence:JSON.stringify(record.evidence,null,2)}</pre>:null}{record.error?<p className="social-error">{record.error}</p>:null}
          {record.status==='unknown'?<p className="social-help">{t('social.unknownHold')}</p>:null}
        </article>)}
      </section>
    </div></div>
    {tab==='permissions'&&<footer className="social-modal-footer"><span className={`social-save-state${saveError?' is-error':''}`} role={saveError?'alert':'status'}>{t(saveError?'social.saveError':saving?'social.saving':saved?'social.saved':'social.autoSave')}</span></footer>}
  </>;
}
