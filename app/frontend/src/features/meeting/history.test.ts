import {expect, it, vi} from 'vitest';
import type {StoredMessage} from '../../lib/types';
import {synchronizeMeetingHistory} from './history';

const messages: StoredMessage[] = [{role:'assistant',text:'Restored caption.',at:'2026-01-01',runId:'run'}];

it.each(['idle','speaking','new owner','cancelled'])('hydrates only the current idle lease: %s', async state => {
  let resolve!: (page: {messages: StoredMessage[]}) => void;
  const pending = new Promise<{messages: StoredMessage[]}>(done => {resolve=done;});
  const stop = new AbortController();
  let owner='a', idle=true;
  const present = vi.fn();
  const read = vi.fn(() => pending);
  const result = synchronizeMeetingHistory('a', stop.signal, {
    read, currentLease:()=>owner, isIdle:()=>idle, present,
  });
  if (state==='speaking') idle=false;
  if (state==='new owner') owner='b';
  if (state==='cancelled') stop.abort();
  resolve({messages});
  expect(await result).toBe(state==='idle' || state==='speaking');
  expect(read).toHaveBeenCalledWith(stop.signal);
  if (state==='idle') expect(present).toHaveBeenCalledExactlyOnceWith(messages);
  else expect(present).not.toHaveBeenCalled();
});
