import {describe, expect, it} from 'vitest';
import {mergeHistory, groupTranscript, storedMessage} from './transcript';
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
    const row={...message('event','user','run',1),source:'qq',accountId:'qq-main',peerId:'group:10001'};
    const named={...row,senderId:'20002',speakerName:'小岚',conversationName:'周末联机'};
    expect(mergeHistory([named],[{...row,text:'updated'}])).toEqual([{...named,text:'updated'}]);
    expect(mergeHistory([named],[{...row,accountId:'other'}])[0]?.speakerName).toBeUndefined();
    const labelled = {...named,displayParts:[{type:'sticker'}]};
    expect(mergeHistory([labelled],[row])).toEqual([labelled]);
    expect(mergeHistory([labelled],[{...row,text:'updated'}])[0]?.displayParts).toBeUndefined();
    expect(mergeHistory([labelled],[{...row,peerId:'other'}])[0]?.displayParts).toBeUndefined();
    expect(groupTranscript([named,{...named,id:'another',senderId:'30003'}])).toHaveLength(2);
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
  });
});
