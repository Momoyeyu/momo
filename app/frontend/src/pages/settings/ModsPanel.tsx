import {navigate} from '../../router';
import {Cluster} from '@momoyeyu/momo-ui';
import {useEffect,useRef,useState} from 'react';
import {useT} from '../../i18n';
import {apiJson,jsonInit} from '../../services/http';
import {runtimeFetch} from '../../services/runtime';
import {refreshActivities} from '../../services/extensionActivities';
import {applyModChange,refreshMods,useMods,type InstalledMod} from '../../services/mods';
import {retiredSocialRecords, type RetiredSocialRecord} from '../../services/socialClient';
import Confirm from '../../ui/Confirm';
import Pager from '../../ui/Pager';
import {clampPage} from '../../lib/paging';
import FieldRow from '../../ui/FieldRow';
import Button from '../../ui/Button';
import IconButton from '../../ui/IconButton';
import DialogBackButton from '../../ui/DialogBackButton';
import Modal from '../../ui/Modal';
import Switch from '../../ui/Switch';
import QQSettings from './QQSettings';
import MinecraftCompanion from '../../features/minecraft/MinecraftCompanion';
import RetiredSocialRecords from './RetiredSocialRecords';

type OfficialMod = {id:string; name:string; version:string; compatible:boolean};
type LibraryView = 'installed' | 'catalog';
type Selection = {id:string; mode:'configure'|'details'|'remove'};

export default function ModsPanel(){
  const t=useT(), mods=useMods(), file=useRef<HTMLInputElement>(null);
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
  const [page,setPage]=useState(0);
  const [query,setQuery]=useState('');
  const [pending,setPending]=useState<string|null>(null), [error,setError]=useState('');
  const busy=pending!==null;
  const working=useRef(false), code=(key:string)=>t('modManager.'+key);
  const item=selection ? mods.find(m=>m.id===selection.id) : undefined;
  const load=()=>refreshMods().catch(()=>setError('listError'));
  useEffect(()=>{
    if(!manager||view!=='catalog')return;
    const controller=new AbortController();
    setCatalogFailed(false);
    void apiJson<{mods:OfficialMod[]}>('/api/mods/official',{signal:controller.signal}).then(result=>{
      if(!controller.signal.aborted)setCatalog(result.mods);
    }).catch(()=>{if(!controller.signal.aborted)setCatalogFailed(true);});
    return ()=>controller.abort();
  },[manager,view,catalogRetry]);
  function showView(next:LibraryView) {
    setError('');
    setView(next);
    setPage(0);
    setQuery('');
  }
  function closeLibrary(){if(!working.current)setManager(false);}
  function open(next:Selection|null){if(!working.current){setError('');select(next);}}
  const closeSelection=()=>open(null);
  async function run(url:string, init:RequestInit){
    if(working.current)return;
    working.current=true;setPending(url);setError('');
    try{
      const response=await runtimeFetch(url,init);
      if (!response.ok) {
        const {detail}=await response.json().catch(()=>({}));
        const reason=String(detail || '');
        const key=/incompatible platform|incompatible momo api/i.test(reason)?'incompatible'
          : /checksum|signature|digest/i.test(reason)?'integrity'
          : /download failed/i.test(reason)?'download'
          : response.status===413?'size':'actionError';
        setError(key);
        await Promise.allSettled([refreshMods(),refreshActivities()]);
        return;
      }
      if(init.method==='DELETE' && selection)applyModChange(selection.id,null);
      else{
        const record=await response.json() as InstalledMod;
        applyModChange(record.id,record);
        if(init.method==='POST')showView('installed');
      }
      select(null);
      try{await refreshMods();}
      catch{setError('listError');return;}
      await refreshActivities().catch(()=>{});
    }catch{setError('actionError');}
    finally{working.current=false;setPending(null);}
  }
  function button(label:string,onClick:()=>void,disabled=false,loading=false){
    return <Button className="config-action" size="sm" variant="ghost" disabled={disabled||busy}
      aria-busy={loading||undefined} onClick={onClick}>{loading?t('config.loading'):code(label)}</Button>;
  }
  function setEnabled(mod: InstalledMod, enabled: boolean) {
    void run('/api/mods/'+mod.id, jsonInit('PATCH', {enabled}));
  }
  const name=item?.name??'';
  const entries=view==='installed' ? mods : catalog?.filter(mod=>{
    const owned=mods.find(item=>item.id===mod.id);
    return !owned || mod.version.localeCompare(owned.version,'en',{numeric:true})>0;
  })??[];
  const filterable=entries.length>5;
  const matches=filterable ? entries.filter(mod=>(mod.id+' '+mod.name).toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())) : entries;
  const paging=clampPage(page,matches.length,5);
  return <>
    <FieldRow label={code('library')}><IconButton icon="gear" label={code('manageLibrary')} tip={code('manageLibrary')} disabled={busy} onClick={()=>{
      showView('installed');
      setManager(true);
      void load();
    }}/></FieldRow>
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
        {view==='catalog'&&<>{button('import',()=>file.current?.click(),false,pending==='/api/mods')}
          <input ref={file} type="file" hidden accept=".momomod" onChange={event=>{
            const picked=event.target.files?.[0];
            event.target.value='';
            if (!picked) return;
            const data=new FormData();
            data.append('file',picked);
            void run('/api/mods',{method:'POST',body:data});
          }}/>
        </>}
      </div>
      {filterable&&<input type="search" className="list-search" value={query} aria-label={code('search')} placeholder={code('search')} onChange={e=>{setQuery(e.target.value);setPage(0);}}/>}
      {view==='catalog' && catalogFailed ? <p role="alert">{code('catalogError')} {button('retry',()=>setCatalogRetry(n=>n+1))}</p>
      : view==='catalog' && catalog===null ? <p role="status">{t('config.loading')}</p>
      : !matches.length && <p className="muted">{code(entries.length?'noMatches':view==='installed'?'empty':'catalogEmpty')}</p>}
      <div className="mod-library-rows">
        {!!retired.length && <FieldRow label={t('social.retiredLibrary')}>
          <span className="config-value">{t('social.retiredCount',{count: String(retired.length)})}</span>
          <IconButton icon="backlog" label={t('social.retiredLibrary')} tip={t('social.retiredLibrary')}
            disabled={busy} onClick={() => setHistory(true)}/>
        </FieldRow>}
        {matches.slice(paging.page*5,paging.page*5+5).map(mod=><FieldRow key={mod.id} label={mod.name}>
          {'enabled' in mod ? <Cluster className="mod-row-actions" wrap={false}>
            {mod.runtimeError&&<IconButton icon="warning" label={t('modManager.retryStopName',{name:mod.name})}
              tip={code('runtimeError')} disabled={busy} onClick={()=>setEnabled(mod,false)}/>}
            <Switch title={mod.name} on={mod.enabled} disabled={busy} onChange={enabled=>setEnabled(mod,enabled)}/>
            {mod.kind==='content' ? <IconButton icon="backlog" label={t('modManager.detailsName',{name:mod.name})}
              tip={code('details')} disabled={busy} onClick={()=>open({id:mod.id,mode:'details'})}/>
            : <IconButton icon="gear" label={t('modManager.configureName',{name:mod.name})}
              tip={code(mod.enabled?'configure':'enableToConfigure')} disabled={busy||!mod.enabled}
              onClick={()=>open({id:mod.id,mode:'configure'})}/>}
            <IconButton icon="trash" label={t('modManager.removeName',{name:mod.name})}
              tip={code('removeIcon')} danger disabled={busy} onClick={()=>open({id:mod.id,mode:'remove'})}/>
          </Cluster> : <>
            {!mod.compatible&&<span className="config-value">{code('platformUnavailable')}</span>}
            {button(mods.some(owned=>owned.id===mod.id)?'update':'install',()=>void run('/api/mods/official/'+mod.id,{method:'POST'}),!mod.compatible,pending==='/api/mods/official/'+mod.id)}
          </>}
        </FieldRow>)}
      </div>
      {filterable&&<Pager page={paging.page} pages={paging.pages} onChange={setPage}/>}
      {!selection&&error&&<p role="alert">{code(error)} {button('retry',()=>{setError('');void load();})}</p>}
    </Modal>}
    {history && <RetiredSocialRecords records={retired} onClose={() => setHistory(false)} onChanged={setRetired}/>}
    {selection?.mode === 'remove' && <Confirm title={code('remove')} subject={name}
      message={code('removeHint')} error={error ? code(error) : undefined} danger busy={busy}
      confirmLabel={code('remove')} onCancel={closeSelection}
      onConfirm={() => void run('/api/mods/' + selection.id, {method:'DELETE'})}/>}
    {selection?.mode==='configure'&&item?.enabled&&(item.id==='momo.qq'
      ? <QQSettings onClose={closeSelection}/>
      : item.id==='momo.minecraft'&&<MinecraftCompanion mode="settings" packageVersion={item.version} onDismiss={closeSelection} onGameplayStarted={()=>navigate('chat')}/>)}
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
