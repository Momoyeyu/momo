import {useRef,useState} from 'react';
import {useT} from '../../i18n';
import type {SocialAccount,SocialPeer} from '../../services/socialClient';
import {useQQNames} from './useQQNames';
import {addQQContacts} from '../../services/qqAllowlist';
import Hint from '../../ui/Hint';
import IconButton from '../../ui/IconButton';
import Pager from '../../ui/Pager';
import {clampPage} from '../../lib/paging';

const PAGE_SIZE = 6;

/** Explicit Add keeps partially typed numbers out of automatically saved policy. */
export default function QQScopeEditor({id,label,hint,placeholder,listLabel,removeLabel,emptyHint,value,account,active,kind='friend',disabled=false,onChange}:{
  account:SocialAccount;active:boolean;kind?:'friend'|'group';disabled?:boolean;
  id:string;label:string;hint:string;placeholder:string;listLabel:string;removeLabel:string;emptyHint:string;
  value:SocialPeer[];onChange:(value:SocialPeer[])=>void;
}){
  const t=useT();const [input,setInput]=useState('');const [error,setError]=useState<string|null>(null);
  const ref=useRef<HTMLInputElement>(null);
  const [requestedPage,setPage]=useState(0);
  const {page,pages}=clampPage(requestedPage,value.length,PAGE_SIZE);
  const add=()=>{
    if(disabled || !input.trim())return;
    try{
      const next=addQQContacts(input,value);
      onChange(next);
      setPage(Math.floor((next.length-1)/PAGE_SIZE));
      setInput('');setError(null);ref.current?.focus();
    }
    catch(cause){setError(cause instanceof Error?cause.message:'invalid');}
  };
  const remove=(peerId:string)=>{
    const next=value.filter(item=>item.peerId!==peerId);
    onChange(next);
    setPage(clampPage(page,next.length,PAGE_SIZE).page);
    setError(null);
  };
  const slice=value.slice(page*PAGE_SIZE,(page+1)*PAGE_SIZE);
  const ids=slice.map(({peerId})=>kind==='group'?'group:'+peerId:peerId);
  const names=useQQNames(account,active?ids:[]);
  const rows=slice.map(({peerId},i)=>({peerId,name:names.get(ids[i]!)}));
  return <div className="social-scope-editor qq-paged-scope">
    <div className="social-scope-heading"><label htmlFor={id}>{label}</label><Hint text={`${hint}${value.length===0?` ${emptyHint}`:''}`} side="down"/></div>
    <div className="social-contact-add"><input ref={ref} id={id} disabled={disabled} type="text" inputMode="numeric" autoComplete="off" value={input} placeholder={placeholder} aria-invalid={!!error} aria-describedby={error?`${id}-error`:undefined} onChange={event=>{setInput(event.target.value);setError(null);}} onKeyDown={event=>{if(event.key==='Enter'&&!event.nativeEvent.isComposing){event.preventDefault();add();}}} spellCheck={false}/>
      <IconButton size="sm" icon="plus" label={t('social.addContact')} tip={t('social.addContact')} disabled={disabled || !input.trim()} onClick={add}/>
    </div>
    {pages>1 && <nav className="qq-scope-pager" aria-label={listLabel}><Pager page={page} pages={pages} onChange={setPage}/></nav>}
    {error?<p id={`${id}-error`} role="alert" className="social-error">{t(`social.contactErrors.${error}`)}</p>:null}
    {rows.length>0&&<ul className={pages>1 ? 'social-contact-list is-paginated' : 'social-contact-list'} aria-label={listLabel}>
      {rows.map(({peerId,name})=>{
        return <li key={peerId}>
          <span title={name ? `${name} · ${peerId}` : peerId}>{name||t(kind==='group'?'phone.group':'phone.contact')}</span>
          <IconButton icon="close" size="sm" danger label={removeLabel.replace('{id}',peerId)} tip={t('social.removeContactButton')} disabled={disabled} onClick={()=>remove(peerId)}/>
        </li>;
      })}
    </ul>}
  </div>;
}
