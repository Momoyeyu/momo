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

it('recovers a single transport loss without hydrating twice', async () => {
  vi.useFakeTimers();
  try {
    const read = vi.fn().mockRejectedValueOnce(new TypeError('Network')).mockResolvedValue({messages});
    const present = vi.fn();
    const result = synchronizeMeetingHistory('a', new AbortController().signal, {
      read, currentLease:()=> 'a', isIdle:()=>true, present,
    });
    const outcome = expect(result).resolves.toBe(true);
    await vi.advanceTimersByTimeAsync(1500);
    await outcome;
    expect(read).toHaveBeenCalledTimes(2);
    expect(present).toHaveBeenCalledExactlyOnceWith(messages);
  } finally {vi.useRealTimers();}
});

it.each(['abort', 'other owner'])('discards a pending retry on %s', async mode => {
  vi.useFakeTimers();
  try {
    const stop = new AbortController();
    let owner = 'a';
    const read = vi.fn().mockRejectedValueOnce(new TypeError('Network')).mockResolvedValue({messages});
    const present = vi.fn();
    const result = synchronizeMeetingHistory('a', stop.signal, {
      read, currentLease:()=>owner, isIdle:()=>true, present,
    });
    const outcome = expect(result).resolves.toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    if (mode === 'abort') stop.abort();
    else owner='b';
    await vi.advanceTimersByTimeAsync(2000);
    await outcome;
    expect(read).toHaveBeenCalledOnce();
    expect(present).not.toHaveBeenCalled();
  } finally {vi.useRealTimers();}
});
