import {command} from "../../../contracts/commands";
import {interrupt} from "./chatClient";
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
vi.mock('./runtime',()=>({runtimeFetch:vi.fn()}));
import {runtimeFetch} from './runtime';
import {acknowledgePresentation,controlAttention,enterMeeting,leaveMeeting,meetingIdentity,meetingSnapshot,refreshAttention,resetMeetingClient,watchAttention} from './meetingClient';
import type {PhoneChange} from '../../../contracts/phone';
const fetch=vi.mocked(runtimeFetch);
beforeEach(()=>{vi.useFakeTimers();resetMeetingClient();fetch.mockReset();});
afterEach(()=>{resetMeetingClient();vi.useRealTimers();vi.unstubAllGlobals();});
describe('meeting lease client',()=>{
  it('never lets an old status response undo a focus change', async () => {
    fetch.mockResolvedValueOnce(Response.json({leaseId:'lease-1',epoch:4,expiresIn:30}));
    await enterMeeting();
    let finish!:(response: Response) => void;
    fetch.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const earlier = refreshAttention();
    fetch.mockResolvedValueOnce(Response.json({focus:true}));
    await controlAttention('focus_on');
    finish(Response.json({focus:false}));
    await earlier;
    expect(meetingSnapshot().attention.focus).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(3);
  });
  it('coalesces attention changes, ignores drafts and cancels stale requests on suspension', async () => {
    const phoneVersion = {streamId:'core',revision:1};
    const detached = vi.fn();
    let notify!: (event: PhoneChange) => void;
    vi.stubGlobal('window', {momoDesktop:{onPhoneChanged(fn: typeof notify){notify=fn;return detached;}}});
    fetch.mockResolvedValueOnce(Response.json({leaseId:'lease-1',epoch:4,expiresIn:30,phoneVersion}));
    await enterMeeting();
    const stop = watchAttention();
    try {
      notify({...phoneVersion, kind:'reset'});
      notify({...phoneVersion, revision:2, kind:'typing'});
      await vi.advanceTimersByTimeAsync(100);
      expect(fetch).toHaveBeenCalledOnce();
      let finish!:(response: Response) => void;
      fetch.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      notify({...phoneVersion, revision:3, kind:'activity'});
      notify({...phoneVersion, revision:4, kind:'attention'});
      await vi.advanceTimersByTimeAsync(50);
      notify({...phoneVersion, revision:5, kind:'activity'});
      await vi.advanceTimersByTimeAsync(50);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(fetch.mock.calls.at(-1)?.[0]).toEqual(command('session.snapshot'));
      stop();
      expect(fetch.mock.calls.at(-1)?.[1]?.signal?.aborted).toBe(true);
      finish(Response.json({focus:true}));
      await vi.advanceTimersByTimeAsync(50);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(meetingSnapshot().attention.focus).toBe(false);
      expect(detached).toHaveBeenCalledOnce();
    } finally {
      stop();
    }
  });
  it('shares one acquisition and exposes only a confirmed lease',async()=>{
    let complete!:(response:Response)=>void;
    fetch.mockImplementation(()=>new Promise(resolve=>{complete=resolve;}));
    const first=enterMeeting(),second=enterMeeting();
    expect(meetingIdentity()).toBeUndefined();
    complete(Response.json({leaseId:'lease-1',epoch:4,expiresIn:30}));
    expect(await first).toEqual(await second);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(meetingIdentity()?.leaseId).toBe('lease-1');
  });
  it('retains the same meeting during subpages and revokes local sending on leave',async()=>{
    fetch.mockResolvedValue(Response.json({leaseId:'lease-1',epoch:4,expiresIn:30}));
    await enterMeeting();await enterMeeting();
    expect(fetch).toHaveBeenCalledTimes(1);
    fetch.mockResolvedValue(new Response(null,{status:204}));
    await leaveMeeting();
    expect(meetingIdentity()).toBeUndefined();
    expect(fetch.mock.calls.at(-1)?.[0]).toEqual(command('session.leave'));
  });
  it('fails closed when heartbeat loses ownership',async()=>{
    fetch.mockResolvedValueOnce(Response.json({leaseId:'lease-1',epoch:4,expiresIn:30}));
    await enterMeeting();
    fetch.mockResolvedValue(new Response(null,{status:409}));
    await vi.advanceTimersByTimeAsync(10000);
    expect(meetingIdentity()).toBeUndefined();
    expect(meetingSnapshot().state).toBe('failed');
  });
  it.each(['transport','body'] as const)('keeps proof for server-validated restore while disabling local sending after a heartbeat %s failure',async failure=>{
    const values=new Map<string,string>();
    vi.stubGlobal('sessionStorage',{getItem:(key:string)=>values.get(key)??null,setItem:(key:string,value:string)=>values.set(key,value),removeItem:(key:string)=>values.delete(key)});
    fetch.mockResolvedValueOnce(Response.json({leaseId:'lease-before-reload',epoch:4,expiresIn:30}));
    await enterMeeting();
    const stored=values.get('momo.meeting-owner.v1')!;
    if(failure==='transport')fetch.mockRejectedValue(new TypeError('Failed to fetch'));
    else fetch.mockImplementation(async () => new Response(new ReadableStream({start(controller){controller.error(new DOMException('Response body aborted during navigation','AbortError'));}})));
    await vi.advanceTimersByTimeAsync(6000);
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(meetingSnapshot().reason).toBe('disconnected');
    expect(meetingSnapshot().state).toBe('failed');
    expect(meetingIdentity()).toBeUndefined();
    expect(values.get('momo.meeting-owner.v1')).toBe(stored);
    fetch.mockResolvedValueOnce(Response.json({leaseId:'restored-lease',epoch:5,expiresIn:30}));
    await enterMeeting(true);
    expect(JSON.parse(String(fetch.mock.calls.at(-1)?.[1]?.body))).toEqual({...JSON.parse(stored),restore:true});
    expect(meetingIdentity()?.leaseId).toBe('restored-lease');
  });
  it('forgets persisted proof after an explicit heartbeat rejection',async()=>{
    const values=new Map<string,string>();
    vi.stubGlobal('sessionStorage',{getItem:(key:string)=>values.get(key)??null,setItem:(key:string,value:string)=>values.set(key,value),removeItem:(key:string)=>values.delete(key)});
    fetch.mockResolvedValueOnce(Response.json({leaseId:'rejected-lease',epoch:4,expiresIn:30}));
    await enterMeeting();
    expect(values.has('momo.meeting-owner.v1')).toBe(true);
    fetch.mockResolvedValueOnce(new Response(null,{status:409}));
    await vi.advanceTimersByTimeAsync(5000);
    expect(meetingSnapshot().state).toBe('failed');
    expect(meetingIdentity()).toBeUndefined();
    expect(values.has('momo.meeting-owner.v1')).toBe(false);
    await expect(enterMeeting(true)).rejects.toThrow('Meeting is unavailable');
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it('forgets persisted proof when a decoded heartbeat does not contain a valid lease',async()=>{
    const values=new Map<string,string>();
    vi.stubGlobal('sessionStorage',{getItem:(key:string)=>values.get(key)??null,setItem:(key:string,value:string)=>values.set(key,value),removeItem:(key:string)=>values.delete(key)});
    fetch.mockResolvedValueOnce(Response.json({leaseId:'malformed-lease',epoch:4,expiresIn:30}));
    await enterMeeting();
    fetch.mockResolvedValueOnce(Response.json({}));
    await vi.advanceTimersByTimeAsync(5000);
    expect(meetingSnapshot().state).toBe('failed');
    expect(meetingIdentity()).toBeUndefined();
    expect(values.has('momo.meeting-owner.v1')).toBe(false);
    await expect(enterMeeting(true)).rejects.toThrow('Meeting is unavailable');
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it('forgets persisted proof when the normal lease expires without a heartbeat response',async()=>{
    const values=new Map<string,string>();
    vi.stubGlobal('sessionStorage',{getItem:(key:string)=>values.get(key)??null,setItem:(key:string,value:string)=>values.set(key,value),removeItem:(key:string)=>values.delete(key)});
    fetch.mockResolvedValueOnce(Response.json({leaseId:'expired-lease',epoch:4,expiresIn:30}));
    await enterMeeting();
    fetch.mockImplementationOnce(()=>new Promise(()=>{}));
    await vi.advanceTimersByTimeAsync(30000);
    expect(meetingIdentity()).toBeUndefined();
    expect(meetingSnapshot().state).toBe('failed');
    expect(values.has('momo.meeting-owner.v1')).toBe(false);
  });
});

it('waits for displayed text persistence before revoking the server lease',async()=>{
  fetch.mockResolvedValueOnce(Response.json({leaseId:'lease-1',epoch:4,expiresIn:30}));
  await enterMeeting();
  let persisted!:()=>void;
  const flush=new Promise<void>(resolve=>{persisted=resolve;});
  fetch.mockResolvedValue(new Response(null,{status:204}));
  const leaving=leaveMeeting(flush);
  expect(meetingIdentity()).toBeUndefined();
  expect(fetch).toHaveBeenCalledTimes(1);
  persisted();await leaving;
  expect(fetch.mock.calls.at(-1)?.[0]).toEqual(command('session.leave'));
});

it('releases an owned persisted lease after a subpage document reload',async()=>{
  const values=new Map<string,string>([['momo.meeting-owner.v1',JSON.stringify({clientId:'stored-client',leaseId:'stored-lease'})]]);
  vi.stubGlobal('sessionStorage',{getItem:(key:string)=>values.get(key)??null,setItem:(key:string,value:string)=>values.set(key,value),removeItem:(key:string)=>values.delete(key)});
  fetch.mockResolvedValue(new Response(null,{status:204}));
  await leaveMeeting();
  expect(fetch.mock.calls.at(-1)?.[0]).toEqual(command('session.leave'));
  expect(JSON.parse(String(fetch.mock.calls.at(-1)?.[1]?.body))).toEqual({clientId:'stored-client',leaseId:'stored-lease'});
  expect(values.has('momo.meeting-owner.v1')).toBe(false);
  vi.unstubAllGlobals();
});

describe('meeting continuity', () => {
  const lease = {leaseId: 'active-meeting', epoch: 8, expiresIn: 15};
  const renewed = () => Response.json({...lease, focus: true});
  it.each(['offline', 'timeout', 408, 429, 503])('survives one transient %s on the same lease', async failure => {
    fetch.mockResolvedValueOnce(Response.json(lease));
    await enterMeeting();
    const owner = meetingIdentity();
    if (typeof failure === 'number') fetch.mockResolvedValueOnce(new Response(null, {status: failure}));
    else fetch.mockRejectedValueOnce(failure === 'timeout' ? new DOMException('Took too long', 'TimeoutError') : new Error('Application disconnected'));
    fetch.mockResolvedValueOnce(renewed());
    await vi.advanceTimersByTimeAsync(5000);
    expect(meetingIdentity()).toEqual(owner);
    await vi.advanceTimersByTimeAsync(1000);
    expect(meetingSnapshot().attention.focus).toBe(true);
    expect(meetingSnapshot().state).toBe('active');
    expect(fetch.mock.calls.slice(1).map(([address, init]) => [address, JSON.parse(String(init?.body))]))
      .toEqual([1,2].map(() => [command('session.heartbeat'), owner]));
  });

  it('never renews across a missed deadline, even when timers did not run during sleep', async () => {
    fetch.mockResolvedValueOnce(Response.json(lease));
    await enterMeeting();
    let finish!: (response: Response) => void;
    fetch.mockImplementationOnce(() => new Promise(resolve => {finish = resolve;}));
    await vi.advanceTimersByTimeAsync(5000);
    vi.setSystemTime(Date.now() + 11000);
    finish(renewed());
    await vi.advanceTimersByTimeAsync(0);
    expect(meetingIdentity()).toBeUndefined();
    expect(meetingSnapshot().state).toBe('failed');
  });

  it('rejects a heartbeat for an unrelated identity', async () => {
    fetch.mockResolvedValueOnce(Response.json(lease));
    await enterMeeting();
    fetch.mockResolvedValueOnce(Response.json({...lease, leaseId:'surprise'}));
    await vi.advanceTimersByTimeAsync(5000);
    expect(meetingIdentity()).toBeUndefined();
    expect(meetingSnapshot().state).toBe('failed');
  });

  it('cancels a scheduled retry on the way home', async () => {
    fetch.mockResolvedValueOnce(Response.json(lease));
    await enterMeeting();
    fetch.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await vi.advanceTimersByTimeAsync(5000);
    fetch.mockResolvedValueOnce(new Response(null, {status: 204}));
    await leaveMeeting();
    await vi.advanceTimersByTimeAsync(16000);
    expect(fetch.mock.calls.map(([address]) => address)).toEqual([command('session.enter'),command('session.heartbeat'),command('session.leave')]);
    expect(meetingSnapshot().state).toBe('idle');
  });

  it('checks the confirmation deadline on wake, even before the first timer fires', async () => {
    const lifecycle = new EventTarget();
    vi.stubGlobal("window", Object.assign(lifecycle, {momoDesktop: {onPhoneChanged: () => () => {}}}));
    vi.stubGlobal("document", new EventTarget());
    fetch.mockResolvedValueOnce(Response.json(lease));
    await enterMeeting();
    const unwatch = watchAttention();
    try {
      vi.setSystemTime(Date.now()+14000);
      lifecycle.dispatchEvent(new Event("focus"));
      expect(meetingSnapshot().state).toBe("active");
      vi.setSystemTime(Date.now()+1100);
      document.dispatchEvent(new Event("visibilitychange"));
      expect(meetingSnapshot().reason).toBe("expired");
      expect(meetingIdentity()).toBeUndefined();
      expect(fetch).toHaveBeenCalledOnce();
    } finally {unwatch();}
  });

  it('shares one retry after losing ownership and ignores the old client on leave', async () => {
    fetch.mockResolvedValueOnce(Response.json(lease));
    await enterMeeting();
    fetch.mockResolvedValueOnce(Response.json({detail:"meeting_owned"}, {status:409}));
    await vi.advanceTimersByTimeAsync(5000);
    expect(meetingSnapshot().reason).toBe("owned");
    expect(fetch).toHaveBeenCalledTimes(2);
    fetch.mockResolvedValueOnce(Response.json({...lease, leaseId:"explicit-retry"}));
    const a = enterMeeting(), b = enterMeeting();
    await Promise.all([a, b]);
    expect(meetingIdentity()?.leaseId).toBe("explicit-retry");
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('never replays a control mutation when the service goes away', async () => {
    fetch.mockResolvedValueOnce(Response.json(lease));
    await enterMeeting();
    fetch.mockResolvedValueOnce(new Response(null, {status:503}));
    await expect(controlAttention('focus_on')).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(2000);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});

describe("presentation recovery", () => {
  beforeEach(async () => {
    fetch.mockResolvedValueOnce(Response.json({leaseId:"presenting", epoch:2, expiresIn:15}));
    await enterMeeting();
    fetch.mockClear();
  });

  it("replays only the same acknowledgement after a lost post or response stream", async () => {
    fetch.mockRejectedValueOnce(new TypeError("connection closed"));
    fetch.mockImplementationOnce(async()=>new Response(new ReadableStream({
      start(c){c.error(new DOMException("body interrupted","AbortError"));}
    })));
    fetch.mockResolvedValueOnce(Response.json({newMarks:["journal"]}));
    const result = acknowledgePresentation("run","token",4,"completed","一条答复。");
    await vi.advanceTimersByTimeAsync(1000);
    await result;
    const bodies=fetch.mock.calls.map(([,init])=>String(init?.body));
    expect(bodies).toHaveLength(3);
    expect(new Set(bodies).size).toBe(1);
    expect(JSON.parse(bodies[0]).requestId).toBeTruthy();
    expect(meetingIdentity()?.leaseId).toBe("presenting");
  });

  it.each(["run", "before-caption"])("only retries the same stop receipt after a lost reply (%s)", async mode => {
    fetch.mockRejectedValueOnce(new TypeError("connection lost"));
    fetch.mockResolvedValueOnce(new Response(null, {status:204,headers:{"x-momo-generation":"5"}}));
    const receipt = mode === "run"
      ? interrupt("stop", "partial", 4, "run-1", meetingIdentity())
      : interrupt("stop", "", undefined, undefined, meetingIdentity(), "player-message");
    await vi.advanceTimersByTimeAsync(1000);
    await receipt;
    expect(fetch.mock.calls.map(([address])=>address)).toEqual([
      command("conversation.interrupt"),command("conversation.interrupt"),
    ]);
    expect(fetch.mock.calls[0][1]?.body).toEqual(fetch.mock.calls[1][1]?.body);
    expect(meetingIdentity()?.leaseId).toBe("presenting");
  });

  it("does not retry a rejected stop, or a stop with no stable identity", async () => {
    fetch.mockResolvedValueOnce(new Response(null,{status:409}));
    await interrupt("hello", "partial", 4, "old-run", meetingIdentity());
    fetch.mockRejectedValueOnce(new TypeError("connection lost"));
    await interrupt("", "");
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(meetingIdentity()?.leaseId).toBe("presenting");
  });

  it("does not retry a stop after the meeting has changed", async () => {
    fetch.mockRejectedValueOnce(new TypeError("offline"));
    const receipt = interrupt("stop", "partial", 4, "run-1", meetingIdentity());
    await vi.advanceTimersByTimeAsync(20);
    resetMeetingClient();
    await vi.advanceTimersByTimeAsync(1000);
    await receipt;
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("never retries stale presentation tokens", async () => {
    fetch.mockResolvedValueOnce(Response.json({detail:"Presentation capability is stale"},{status:409}));
    await expect(acknowledgePresentation("run","token",4,"resume","x")).rejects.toMatchObject({status:409});
    await vi.advanceTimersByTimeAsync(1001);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("abandons a pending retry when the player returns home", async () => {
    fetch.mockResolvedValueOnce(new Response(null,{status:503})).mockResolvedValueOnce(new Response(null,{status:204}));
    const rejection = expect(acknowledgePresentation("run","token",4,"stopped","x")).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(100);
    await leaveMeeting();
    await vi.advanceTimersByTimeAsync(1000);
    await rejection;
    expect(fetch.mock.calls.map(([address])=>address)).toEqual([command("session.presentation"),command("session.leave")]);
    expect(meetingSnapshot().state).toBe("idle");
  });

  it("offers one explicit recovery action instead of looping on a broken connection",async()=>{
    fetch.mockRejectedValue(new TypeError("offline"));
    const rejection = expect(acknowledgePresentation("run","token",4,"resume","a")).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(16000);
    await rejection;
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(meetingSnapshot().reason).toBe("disconnected");
  });
});


describe("owner and host interruptions",()=>{
  it.each([
    ["heartbeat_failed", "disconnected"],["heartbeat_expired","disconnected"],
    ["lease_expired","expired"],["disconnected","disconnected"],
  ])("requires an explicit new meeting when %s retires the old owner", async (interruption,reason)=>{
    fetch.mockResolvedValueOnce(Response.json({leaseId:"lease-1",epoch:4,expiresIn:15}));
    await enterMeeting();
    fetch.mockResolvedValueOnce(Response.json({activation:"fault",interruption}));
    await refreshAttention();
    await vi.advanceTimersByTimeAsync(16000);
    expect(meetingSnapshot().reason).toBe(reason);
    expect(meetingIdentity()).toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(2);
    fetch.mockResolvedValueOnce(Response.json({leaseId:"lease-2",epoch:6,expiresIn:15}));
    await enterMeeting();
    expect(meetingIdentity()?.leaseId).toBe("lease-2");
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("retains explicit reconciliation for unknown external actions",async()=>{
    fetch.mockResolvedValueOnce(Response.json({leaseId:"lease-1",epoch:4,expiresIn:15}));
    await enterMeeting();
    fetch.mockResolvedValueOnce(Response.json({activation:"fault",interruption:"unknown_command_outcome"}));
    await refreshAttention();
    expect(meetingSnapshot().attention.activation).toBe("fault");
    expect(meetingSnapshot().state).toBe("active");
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
