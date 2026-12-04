import {qqDisplayName} from '../../lib/qqDisplayName';
import {useEffect,useState} from 'react';
import {qqNames,type SocialAccount} from '../../services/socialClient';

type Labels=ReadonlyMap<string,string>;
const noNames:Labels=new Map();

export function useQQNames(account:SocialAccount,ids:readonly string[]):Labels {
  const selfId=account.expectedSelfId;
  const scope=JSON.stringify([account.accountId,selfId,account.policyRevision]);
  const keys=[...new Set(ids.filter(id=>/^(?:group:)?[1-9][0-9]{0,19}$/.test(id)))].sort().join(',');
  const [result,setResult]=useState<{scope:string;labels:Labels}|null>(null);
  useEffect(()=>{
    if(!account.enabled||!selfId||!keys)return;
    const controller=new AbortController();
    const peers=keys.split(',');
    let timer:ReturnType<typeof setTimeout>;
    const refresh=async()=>{
      try{
        if(document.hidden)return;
        const resolved=new Map<string,string>();
        const failed=new Set<string>();
        for(let start=0;start<peers.length;start+=100){
          const batch=peers.slice(start,start+100);
          const response=await qqNames(selfId,batch,controller.signal).catch(()=>null);
          if(controller.signal.aborted)return;
          if(!response){
            for(const id of batch)failed.add(id);
            continue;
          }
          if(response.selfId!==selfId)return;
          for(const row of response.conversations){
            if(!batch.includes(row.peerId))continue;
            const name=row.peerId.startsWith('group:')?qqDisplayName(row.peerId,row.groupName):qqDisplayName(row.peerId,row.remark,row.nickname);
            if(name)resolved.set(row.peerId,name);
          }
        }
        setResult(previous=>{
          const labels=new Map(resolved);
          if(previous?.scope===scope){
            for(const id of failed){
              const lastName=previous.labels.get(id);
              if(lastName)labels.set(id,lastName);
            }
          }
          return {scope,labels};
        });
      }finally{if(!controller.signal.aborted)timer=setTimeout(()=>void refresh(),30000);}
    };
    void refresh();
    return()=>{controller.abort();clearTimeout(timer);};
  },[account.enabled,keys,selfId,scope]);
  return account.enabled&&result?.scope===scope?result.labels:noNames;
}
