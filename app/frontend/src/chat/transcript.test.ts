import {describe, expect, it} from 'vitest';
import {mergeHistory, groupTranscript, storedMessage, lastLocalAssistant, transcriptAttribution} from './transcript';
import type {ChatMessage} from '../lib/types';

const message = (id: string, role: 'user' | 'assistant', runId?: string, seq?: number): ChatMessage => ({id, role, text:id, at:'t', runId, seq});
describe('continuous transcript identity', () => {
  it('uses durable event identity and keeps source/run metadata after reload', () => {
    expect(storedMessage({role:'assistant',text:'hello',at:'t',eventId:'event-1',runId:'run-1',source:'virtual',externalMessageId:'remote-1',seq:4})).toEqual({id:'event-1',role:'assistant',text:'hello',at:'t',eventId:'event-1',runId:'run-1',source:'virtual',externalMessageId:'remote-1',seq:4});
  });
  it('merges overlapping history pages by event identity, never equal text', () => {
    expect(mergeHistory([message('event-2','user','run-2',2)], [message('event-1','user','run-1',1),message('event-2','user','run-2',2)])).toEqual([message('event-1','user','run-1',1),message('event-2','user','run-2',2)]);
  });
  it('preserves QQ names when the live transcript overlaps a hydrated history page',()=>{
    const row={...message('event','user','run',1),eventId:'event',source:'qq',accountId:'qq-main',peerId:'group:10001'};
    const named={...row,senderId:'20002',speakerName:'小岚',conversationName:'周末联机'};
    expect(mergeHistory([named],[{...row,text:'updated'}])).toEqual([{...named,text:'updated'}]);
    expect(mergeHistory([named],[{...row,accountId:'other'}])[0]?.speakerName).toBeUndefined();
    const labelled = {...named,displayParts:[{type:'sticker'}]};
    expect(mergeHistory([labelled],[row])).toEqual([labelled]);
    expect(mergeHistory([labelled],[{...row,text:'updated'}])[0]?.displayParts).toBeUndefined();
    expect(mergeHistory([labelled],[{...row,peerId:'other'}])[0]?.displayParts).toBeUndefined();
    expect(groupTranscript([named,{...named,id:'another',senderId:'30003'}])).toHaveLength(2);
  });
  it('does not infer a sender or a media label from a matching display id alone', () => {
    const row={...message('row','user','run',1),source:'qq',accountId:'a',peerId:'group:1'};
    const named={...row,senderId:'u1',speakerName:'Rin',displayParts:[{type:'sticker'}]};
    expect(mergeHistory([named],[row])).toEqual([row]);
    expect(mergeHistory([{...named,eventId:'event'}],[{...row,eventId:'event',senderId:'u2'}]))
      .toEqual([{...row,eventId:'event',senderId:'u2'}]);
  });
  it('retains names only for the same event in the same conversation scope', () => {
    const row: ChatMessage={...message('first','user','run',1),source:'feishu',eventId:'e1',
      accountId:'a',tenantId:'t1',conversationKind:'group',peerId:'g1',threadId:'th1',senderId:'u1',
      externalMessageId:'m1'};
    const named={...row,speakerName:'Rin',conversationName:'Study'};
    const live={...row,id:'second'};
    expect(mergeHistory([named],[live])).toEqual([{...named,id:'second'}]);
    for(const change of [{source:'other'}, {tenantId:'t2'}, {accountId:'b'}, {peerId:'g2'}, {threadId:'th2'},
      {conversationKind:'private' as const}, {senderId:'u2'}, {role:'assistant' as const}, {runId:'other'},
      {accountId:undefined}, {threadId:undefined}, {externalMessageId:'m2'}]) {
      const incoming={...live,...change};
      expect(mergeHistory([named],[incoming])).toEqual([incoming]);
    }
    const second={...live,eventId:'e2'};
    expect(mergeHistory([named],[second])).toEqual([named,second]);
    expect(groupTranscript([named,second])).toHaveLength(2);
  });
  it.each(['meeting', undefined])('keeps each displayed subtitle as a log entry, including older records (%s)', source => {
    const first = {...message('first','assistant','run-1',2), source, eventId:'first', text:'第一句有问号？'};
    const second = {...message('second','assistant','run-1',3), source, eventId:'second', text:'第二句是回答。'};
    // The boundary is already in the two events, including when they arrive from separate pages.
    const merged = mergeHistory([second], [first, second]);
    expect(groupTranscript(merged).map(group => group.messages)).toEqual([[first], [second]]);
  });
  it('keeps tool sends separate from adjacent QQ speech, even when history pages overlap', () => {
    const row={...message('in','user','run',1),source:'qq',peerId:'20002',senderId:'20002'};
    const sent={...row,id:'send',role:'assistant' as const,senderId:'10001',displayParts:[{type:'sticker'}]};
    const answer={...message('answer','assistant','run',2),source:'qq',peerId:'20002',senderId:'10001'};
    const items=mergeHistory([answer], [row, sent, answer]);
    expect(groupTranscript(items).map(group=>group.id)).toEqual(['in','send','answer']);
  });
  it('keeps QQ records grouped by run and conversation', () => {
    const rows = [message('a','assistant','run-1',1),message('b','assistant','run-1',2),message('c','assistant','run-2',3),message('d','assistant',undefined,4),message('e','assistant',undefined,5)]
      .map(row => ({...row, source:'qq', accountId:'account', peerId:'peer'}));
    expect(groupTranscript(rows).map(group => group.messages.map(m=>m.id))).toEqual([['a','b'],['c'],['d'],['e']]);
    for (const change of [{tenantId:'other'}, {threadId:'other'}, {source:'feishu'}, {senderId:'other'}, {externalMessageId:'m2'},
      {conversationKind:'group' as const}, {peerId:'other'}, {accountId:'other'}]) {
      expect(groupTranscript([rows[0],{...rows[1],...change}])).toHaveLength(2);
    }
  });
  it('keeps QQ media on consecutive fragments of the same incoming turn', () => {
    const row={...message('a','user','run',1),source:'qq',accountId:'a',peerId:'group:1',senderId:'u1'};
    const photo={...row,images:[{id:'photo',mime:'image/png',width:12,height:18}],displayParts:[{type:'image'}]};
    const voice={...row,id:'b',seq:2,voices:['voice'],displayParts:[{type:'audio'}]};
    expect(groupTranscript([photo,voice])).toEqual([{id:'a',messages:[photo,voice]}]);
  });
});

describe('history attribution', () => {
  const t=(key:string)=>key;
  const user=message('line','user');
  it('keeps local names and legacy history, without mistaking unknown or remote messages for the player', () => {
    expect(transcriptAttribution(user,'momo',t).speaker).toBe('chat.you');
    expect(transcriptAttribution({...user,source:'meeting'},'momo',t).speaker).toBe('chat.you');
    expect(transcriptAttribution({...user,source:'future'},'momo',t))
      .toEqual({speaker:'social.contact',origin:'future'});
    expect(transcriptAttribution({...user,source:''},'momo',t).speaker).toBe('social.contact');
    expect(transcriptAttribution({...user,peerId:'dm9'},'momo',t).speaker).toBe('social.contact');
    const local=message('local','assistant');
    expect(lastLocalAssistant([local,{...local,id:'external',accountId:'app'}])).toBe(local);
  });
  it('uses platform metadata and never parses labels from the message body', () => {
    const group: ChatMessage={...user,text:'[QQ] You · Test',source:'feishu',conversationKind:'group',
      peerId:'g1',conversationName:'Study'};
    expect(transcriptAttribution(group,'momo',t))
      .toEqual({speaker:'social.contact · Study',origin:'social.providers.feishu'});
    expect(transcriptAttribution({...group,role:'assistant'},'momo',t).speaker).toBe('phone.self · Study');
    expect(transcriptAttribution({...user,source:'qq',peerId:'group:42',speakerName:'Rin'},'momo',t))
      .toEqual({speaker:'Rin · phone.group',origin:'social.providers.qq'});
    expect(transcriptAttribution({...user,source:'qq',conversationName:'Rin'},'momo',t).speaker).toBe('Rin');
  });
});
