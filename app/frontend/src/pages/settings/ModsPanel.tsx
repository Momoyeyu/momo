import BlankPage from '../../art/BlankPage';
import {navigate} from '../../router';
import {Cluster} from '@momoyeyu/momo-ui';
import {useEffect,useRef,useState} from 'react';
import {useT} from '../../i18n';
import {refreshActivities} from '../../services/extensionActivities';
import {
  changeMod, officialMods, refreshMods, useMods,
  type InstalledMod, type ModChange, type ModReplacement, type OfficialMod,
} from '../../services/mods';
import {retiredSocialRecords, type RetiredSocialRecord} from '../../services/socialClient';
import Confirm from '../../ui/Confirm';
import {SettingsEntry} from './ConfigAction';
import Pager from '../../ui/Pager';
import {clampPage} from '../../lib/paging';
import FieldRow from '../../ui/FieldRow';
import Button from '../../ui/Button';
import IconButton from '../../ui/IconButton';
import DialogBackButton from '../../ui/DialogBackButton';
import Modal from '../../ui/Modal';
import Switch from '../../ui/Switch';
import SocialSettings from './social/SocialSettings';
import MinecraftCompanion from '../../features/minecraft/MinecraftCompanion';
import RetiredSocialRecords from './RetiredSocialRecords';

type LibraryView = 'installed' | 'catalog';
type Selection = {id:string; mode:'configure'|'details'|'remove'|'disable'};

// The dialog restores focus without scrolling. Reveal the entire retry row
// after the warning wraps, or the message next to the file picker.
function revealIssue(message:HTMLElement|null) {
  if (message) (message.closest('.opt-row') ?? message).scrollIntoView({block:'nearest'});
}

export default function ModsPanel(){
  const t=useT(), {mods,unavailable}=useMods(), file=useRef<HTMLInputElement>(null);
  const [manager,setManager]=useState(false);
  const [history,setHistory]=useState(false);
  const [retired,setRetired]=useState<RetiredSocialRecord[]>([]);
  useEffect(() => {
    if (!manager) return;
    const controller = new AbortController();
    void retiredSocialRecords(controller.signal).then(records => {
      if (!controller.signal.aborted) setRetired(records);
    }).catch(() => {});
    return () => controller.abort();
  }, [manager]);
  const [view,setView]=useState<LibraryView>('installed');
  const [catalog,setCatalog]=useState<OfficialMod[]|null>(null);
  const [catalogFailed,setCatalogFailed]=useState(false);
  const [catalogRetry,setCatalogRetry]=useState(0);
  const [selection,select]=useState<Selection|null>(null);
  const [replacement,setReplacement]=useState<ModReplacement|null>(null);
  const [page,setPage]=useState(0);
  const [query,setQuery]=useState('');
  const [pending,setPending]=useState<ModChange|null>(null), [error,setError]=useState('');
  const [failedDownloadId,setFailedDownloadId]=useState<string|null>(null);
  const busy=pending!==null;
  const working=useRef(false), code=(key:string)=>t('modManager.'+key);
  const item=selection ? mods.find(m=>m.id===selection.id) : undefined;
  const [loading, setLoading] = useState(false);
  async function load() {
    setLoading(true);
    try { await refreshMods(); }
    catch { setError('listError'); }
    finally { setLoading(false); }
  }
  useEffect(()=>{
    if(!manager||view!=='catalog')return;
    const controller=new AbortController();
    setCatalogFailed(false);
    void officialMods(controller.signal).then(result=>{
      if(!controller.signal.aborted)setCatalog(result);
    }).catch(()=>{if(!controller.signal.aborted)setCatalogFailed(true);});
    return ()=>controller.abort();
  },[manager,view,catalogRetry]);
  function showView(next:LibraryView) {
    setError('');
    setFailedDownloadId(null);
    setView(next);
    setPage(0);
    setQuery('');
  }
  function closeLibrary(){
    if(working.current)return;
    setReplacement(null);
    setManager(false);
  }
  function open(next:Selection|null){if(!working.current){setError('');select(next);}}
  const closeSelection=()=>open(null);
  async function run(change: ModChange){
    if(working.current)return;
    working.current=true;setPending(change);setError('');setFailedDownloadId(null);
    try{
      const failure = await changeMod(change);
      if(failure && typeof failure==='object'){
        setReplacement(failure);
        return;
      }
      setReplacement(null);
      if(failure==='download' && change.action==='installOfficial'){
        // A signed package never reached installation. Keep this exact row
        // and its focus instead of reloading a different (installed) list.
        setFailedDownloadId(change.id);
        return;
      }
      if(failure){
        setError(failure);
        await Promise.allSettled([refreshMods(),refreshActivities()]);
        return;
      }
      if(change.action === 'install' || change.action === 'installOfficial')showView('installed');
      select(null);
      try{await refreshMods();}
      catch{setError('listError');return;}
      await refreshActivities().catch(()=>{});
    }catch{setReplacement(null);setError('actionError');}
    finally{working.current=false;setPending(null);}
  }
  function button(label:string,onClick:()=>void,disabled=false,loading=false){
    // Keep the import trigger focusable while the file is checked. The modal
    // can then return keyboard focus to it on cancellation, as for downloads.
    return <Button className="config-action" size="sm" variant="ghost" disabled={disabled||(busy&&!loading)}
      aria-busy={loading||undefined} aria-disabled={loading||undefined}
      onClick={onClick}>{loading?t('config.loading'):code(label)}</Button>;
  }
  function downloadAction(mod: OfficialMod) {
    const failed=failedDownloadId===mod.id;
    const loading=pending?.action==='installOfficial' && pending.id===mod.id;
    const installed=mods.some(owned=>owned.id===mod.id);
    const issue=failed?'mod-download-issue':undefined;
    return <>
      {!mod.compatible && <span className="config-value">{code('platformUnavailable')}</span>}
      {failed && <span ref={revealIssue} id={issue} className="mod-download-issue" role="alert">
        <span className="mod-name-for-reader">{mod.name} </span>{code('downloadError')}
      </span>}
      <Button className="config-action" size="sm" variant="ghost" aria-describedby={issue}
        aria-busy={loading||undefined} aria-disabled={loading||undefined}
        disabled={!mod.compatible || (busy && !loading)}
        onClick={()=>void run({action:'installOfficial',id:mod.id})}>
        {loading?t('config.loading'):code(failed?'downloadAgain':installed?'update':'install')}
      </Button>
    </>;
  }
  const clearsAccounts = (mod?:InstalledMod) => mod?.kind === 'integration' && mod.enabled && mod.capabilities?.includes('im');
  function setEnabled(mod: InstalledMod, enabled: boolean) {
    // Unlike disconnecting one account, disabling a bot revokes every slot.
    if (!enabled && clearsAccounts(mod)) open({id:mod.id,mode:'disable'});
    else void run({action:'configure',id:mod.id,enabled});
  }
  const displayName = (mod:Pick<InstalledMod,'id'|'name'>) => mod.id === 'momo.feishu' ? t('social.providers.feishu') : mod.name;
  const name=item ? displayName(item) : '';
  const entries=view==='installed' ? mods : catalog?.filter(mod=>{
    const owned=mods.find(item=>item.id===mod.id);
    return !owned || mod.version.localeCompare(owned.version,'en',{numeric:true})>0;
  })??[];
  const missing=view==='installed' && unavailable.length>0;
  const filterable=entries.length>5;
  const matches=filterable ? entries.filter(mod=>(mod.id+' '+mod.name+' '+displayName(mod)).toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())) : entries;
  const paging=clampPage(page,matches.length,5);
  const feedback = !selection && error && <p role="alert" ref={view==='catalog' ? revealIssue : undefined}>
    {code(error)} {error==='listError'&&button('retry',()=>{setError('');void load();})}
  </p>;
  return <>
    <SettingsEntry label={code('library')} icon="extensions" action={code('manageLibrary')}
      value={mods.length ? t('modManager.activeCount',{count:String(mods.filter(m=>m.enabled).length),total:String(mods.length)}) : undefined}
      disabled={busy} onClick={()=>{
      showView('installed');
      setManager(true);
      void load();
    }}/>
    {manager&&<Modal label={code('library')} onClose={closeLibrary} className="extension-modal mod-library">
      <header className="extension-detail-header settings-dialog-heading mod-dialog-heading">
        <DialogBackButton onClick={closeLibrary} disabled={busy}/>
        <h3>{code('library')}</h3>
      </header>
      <div className="mod-library-header">
        <div className="settings-view-tabs mod-library-views" role="group" aria-label={code('library')}>
          {(['installed','catalog'] as const).map(section=><Button key={section}
            aria-pressed={view===section} disabled={busy} onClick={()=>showView(section)}>{code(section)}</Button>)}
        </div>
        {view==='catalog'&&<>{button('import',()=>file.current?.click(),false,pending?.action==='install')}
          <input ref={file} type="file" hidden accept=".momomod" onChange={event=>{
            const picked=event.target.files?.[0];
            event.target.value='';
            if (!picked) return;
            void run({action:'install',file:picked});
          }}/>
        </>}
      </div>
      {view==='catalog' && feedback}
      {filterable&&<input type="search" className="list-search" value={query} aria-label={code('search')} placeholder={code('search')} onChange={e=>{setQuery(e.target.value);setPage(0);}}/>}
      {missing && <p role="status" className="config-value" title={unavailable.join(', ')}>
        {t('modManager.unavailable',{name:unavailable.length===1 ? unavailable[0] : `${unavailable[0]} (+${unavailable.length-1})`})}
      </p>}
      {view==='installed' && loading && !mods.length ? <p role="status">{t('config.loading')}</p>
      : view==='catalog' && catalogFailed ? <p role="alert">{code('catalogError')} {button('retry',()=>setCatalogRetry(n=>n+1))}</p>
      : view==='catalog' && catalog===null ? <p role="status">{t('config.loading')}</p>
      : !matches.length && !error && (!missing || entries.length>0) && <BlankPage kind={entries.length ? 'search' : 'mods'}
          title={code(entries.length ? 'noMatches' : view==='installed' ? 'empty' : 'catalogEmpty')}
          action={entries.length ? <Button size="sm" variant="ghost" onClick={()=>{setQuery('');setPage(0);}}>{t('common.clearSearch')}</Button> : null}>
          {!entries.length && view==='installed' ? code('findHint') : null}
        </BlankPage>}
      <div className="mod-library-rows" aria-busy={loading}>
        {view==='installed' && !!retired.length && <FieldRow label={t('social.retiredLibrary')}>
          <span className="config-value">{t('social.retiredCount',{count: String(retired.length)})}</span>
          <IconButton icon="backlog" label={t('social.retiredLibrary')} tip={t('social.retiredLibrary')}
            disabled={busy} onClick={() => setHistory(true)}/>
        </FieldRow>}
        {matches.slice(paging.page*5,paging.page*5+5).map(mod=><FieldRow key={mod.id} label={displayName(mod)}>
          {'enabled' in mod ? <Cluster className="mod-row-actions" wrap={false}>
            {mod.runtimeError&&<IconButton icon="warning" label={t('modManager.retryStopName',{name:displayName(mod)})}
              tip={code('runtimeError')} disabled={busy} onClick={()=>setEnabled(mod,false)}/>}
            <Switch title={displayName(mod)} on={mod.enabled} disabled={busy} onChange={enabled=>setEnabled(mod,enabled)}/>
            {mod.kind==='content' ? <IconButton icon="backlog" label={t('common.detailsName',{name:displayName(mod)})}
              tip={code('details')} disabled={busy} onClick={()=>open({id:mod.id,mode:'details'})}/>
            : <IconButton icon="gear" label={t('modManager.configureName',{name:displayName(mod)})}
              tip={code(mod.enabled?'configure':'enableToConfigure')} disabled={busy||!mod.enabled}
              onClick={()=>open({id:mod.id,mode:'configure'})}/>}
            <IconButton icon="trash" label={t('modManager.removeName',{name:displayName(mod)})}
              tip={code('removeIcon')} danger disabled={busy} onClick={()=>open({id:mod.id,mode:'remove'})}/>
          </Cluster> : downloadAction(mod)}
        </FieldRow>)}
      </div>
      {paging.pages>1&&<Pager page={paging.page} pages={paging.pages} onChange={setPage}/>}
      {view==='installed' && feedback}
    </Modal>}
    {history && <RetiredSocialRecords records={retired} onClose={() => setHistory(false)} onChanged={setRetired}/>}
    {replacement && <Confirm key={replacement.revision} title={t('im.replaceMod')} danger freshDecision busy={busy}
      subject={displayName(replacement)+' · '+replacement.version}
      message={t(replacement.change.replaceRevision ? 'im.replaceChanged' : 'im.replaceWarning')}
      confirmLabel={t('im.replaceMod')}
      onCancel={() => setReplacement(null)}
      onConfirm={() => void run({...replacement.change,replaceRevision:replacement.revision})}/>}
    {(selection?.mode === 'disable' || selection?.mode === 'remove') &&
      <Confirm title={code(selection.mode)} subject={name} danger busy={busy}
        message={clearsAccounts(item) ? t('im.revokeAll') : code('removeHint')}
        error={error ? code(error) : undefined} confirmLabel={code(selection.mode)}
        onCancel={closeSelection} onConfirm={() => void run(selection.mode === 'disable'
          ? {action:'configure',id:selection.id,enabled:false} : {action:'remove',id:selection.id})}/>}
    {selection?.mode==='configure'&&item?.enabled&&(item.id==='momo.minecraft'
      ? <MinecraftCompanion mode="settings" packageVersion={item.version} onDismiss={closeSelection} onGameplayStarted={()=>navigate('chat')}/>
      : <SocialSettings key={item.id} mod={item} onClose={closeSelection}/>)}
    {selection?.mode==='details'&&item&&<Modal label={name} onClose={closeSelection} className="extension-modal">
      <div className="extension-detail">
        <header className="settings-dialog-heading mod-dialog-heading">
          <DialogBackButton onClick={closeSelection}/>
          <h3>{name}</h3>
        </header>
        <p>{item.version}</p>
        <p>{code(item.source==='official'?'officialSource':'localSource')} · {(item.platforms??[]).map(platform=>platform==='*'?code('allPlatforms'):platform).join(', ')}</p>
        {item.resources.map(r=><p key={r.path}>{code(r.type)} · {r.path}</p>)}
      </div>
    </Modal>}
  </>;
}
