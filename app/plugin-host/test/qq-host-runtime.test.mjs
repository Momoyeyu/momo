import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { PluginHost, HostError } from './fixtures/installed-qq.mjs';
import { QQRuntimeError } from '../src/qq-runtime.mjs';

const token = 'managed-runtime-host-test-'.repeat(2);
const tick = () => new Promise(resolve => setImmediate(resolve));
async function until(check) { for (let index = 0; index < 100 && !check(); index++) await tick(); assert.ok(check()); }
function fixture() {
  const calls = [];
  const runtime = {
    status: params => { calls.push(['status', params]); return { provider: 'qq', status: 'qr_pending', connected: false, running: true, ...(params?.authenticatedDetail ? { qr: { dataUrl: 'private-qr' } } : {}), ...(params?.restoreDetail ? { loginRevision: 7 } : {}) }; },
    ...Object.fromEntries(['begin', 'restore', 'refreshQR', 'cancel', 'stop', 'forget'].map(method => [method, async params => { calls.push([method, params]); return { provider: 'qq', status: method === 'stop' ? 'stopped' : 'qr_pending', executorQuiescent: method === 'stop' }; }])),
  };
  return { calls, runtime };
}
async function hostFixture(t, options = {}) {
  const host = new PluginHost(options);
  const request = (method, params = {}, auth = token) => host.request({ v: 1, id: randomUUID(), method, params, token: auth });
  await request('hello', { coreInstance: 'managed-runtime-core', token });
  t.after(() => host.close());
  return { host, request };
}

test('managed QQ login can run while dormant but still requires coordinator authentication', async t => {
  const { calls, runtime } = fixture();
  const { host, request } = await hostFixture(t, { qqRuntime: runtime });
  assert.equal(host.paused, true);
  await assert.rejects(request('qq.runtime.begin', { ownerAction: true }, 'wrong'), { code: 'UNAUTHORIZED' });
  assert.equal(calls.length, 0);
  await request('qq.runtime.begin', { ownerAction: true, expectedSelfId: '123456', command: '/untrusted', env: { HOME: '/untrusted' } });
  assert.deepEqual(calls, [['begin', { ownerAction: true, expectedSelfId: '123456' }]]);
  assert.equal(host.paused, true);
  assert.equal(host.inflight.size, 0);
});

test('background restoration is an authenticated private RPC with a whitelisted ownership snapshot', async t => {
  const { calls, runtime } = fixture();
  const { request } = await hostFixture(t, { qqRuntime: runtime });
  const snapshot = { ownerAction: true, expectedSelfId: '123456', expectedAttemptId: randomUUID(), expectedLoginRevision: 7 };
  await assert.rejects(request('qq.runtime.restore', snapshot, 'wrong'), { code: 'UNAUTHORIZED' });
  assert.equal(calls.length, 0);
  assert.equal((await request('qq.runtime.status')).loginRevision, undefined);
  assert.equal((await request('qq.runtime.status', { restoreDetail: true })).loginRevision, 7);
  await request('qq.runtime.restore', { ...snapshot, command: '/untrusted', env: { HOME: '/untrusted' }, restoreSession: false });
  assert.deepEqual(calls.at(-1), ['restore', snapshot]);
  runtime.restore = async () => { throw new QQRuntimeError('ATTEMPT_CANCELLED'); };
  await assert.rejects(request('qq.runtime.restore', snapshot), error => error instanceof HostError && error.code === 'ATTEMPT_CANCELLED');
});

test('runtime survives plugin policy rebuilds and only explicit authenticated status exposes the QR', async t => {
  const { calls, runtime } = fixture();
  const { host, request } = await hostFixture(t, { qqRuntime: runtime });
  assert.equal((await request('qq.runtime.status')).qr, undefined);
  assert.equal((await request('qq.runtime.status', { authenticatedDetail: true })).qr.dataUrl, 'private-qr');
  await request('plugins.configure', { plugins: [{ id: 'virtual', type: 'virtual' }] });
  await request('plugins.configure', { plugins: [] });
  assert.equal(calls.some(([method]) => method === 'stop'), false);
  await request('qq.runtime.refresh', { ownerAction: true, expectedSelfId: '999999', args: ['untrusted'] });
  assert.deepEqual(calls.at(-1), ['refreshQR', { ownerAction: true }]);
  await request('qq.runtime.cancel');
  await request('qq.runtime.forget', { ownerAction: true });
  await request('qq.runtime.stop');
  assert.deepEqual(calls.slice(-3), [['cancel', undefined], ['forget', { ownerAction: true }], ['stop', undefined]]);
  await host.close();
  assert.equal(calls.filter(([method]) => method === 'stop').length, 2);
});

test('absent resources stay lazy and safe runtime errors retain stable codes', async t => {
  const { request } = await hostFixture(t);
  assert.equal((await request('qq.runtime.status')).running, false);
  await assert.rejects(request('qq.runtime.begin', { ownerAction: true }), error => error instanceof HostError && error.code === 'RESOURCE_UNAVAILABLE');
  const { runtime } = fixture();
  runtime.begin = async () => { throw new QQRuntimeError('ACCOUNT_MISMATCH'); };
  const other = await hostFixture(t, { qqRuntime: runtime });
  await assert.rejects(other.request('qq.runtime.begin', { ownerAction: true }), error => error instanceof HostError && error.code === 'ACCOUNT_MISMATCH');
});

test('shutdown never acknowledges a still-owned native descendant as stopped', async t => {
  const { runtime } = fixture();
  runtime.stop = async () => ({ provider: 'qq', status: 'error', executorQuiescent: false });
  const { request } = await hostFixture(t, { qqRuntime: runtime });
  assert.equal((await request('shutdown')).stopped, false);
});

test('a malformed trusted startup binding fails atomically and cannot be supplied through plugin settings', async t => {
  const host = new PluginHost(); t.after(() => host.close());
  const request = (method, params) => host.request({ v: 1, id: randomUUID(), token, method, params });
  await assert.rejects(request('hello', { coreInstance: 'managed-runtime-core', token, qqRuntime: { command: '/untrusted' } }), { code: 'RESOURCE_INVALID' });
  await request('hello', { coreInstance: 'managed-runtime-core', token });
  await request('plugins.configure', { plugins: [], qqRuntime: { command: '/untrusted' } });
  await assert.rejects(request('qq.runtime.begin', { ownerAction: true, privateRoot: '/untrusted' }), { code: 'RESOURCE_UNAVAILABLE' });
});

test('forget requires explicit owner intent before withdrawing any QQ plugin or invoking native code', async t => {
  const { calls, runtime } = fixture();
  const { host, request } = await hostFixture(t, { qqRuntime: runtime });
  const plugin = { id: 'momo-qq', config: { type: 'qq' }, enabled: true, connected: true, controllers: new Set() };
  host.plugins.set(plugin.id, plugin);
  const version = host.toolVersion;
  for (const ownerAction of [false, undefined, 'true']) {
    await assert.rejects(request('qq.runtime.forget', { ownerAction }), { code: 'OWNER_ACTION_REQUIRED' });
    assert.equal(host.plugins.get(plugin.id), plugin);
    assert.equal(plugin.enabled, true);
    assert.equal(plugin.connected, true);
    assert.equal(host.toolVersion, version);
  }
  assert.deepEqual(calls, []);
});

test('forget withdraws only QQ and starts native cleanup without waiting for blocked plugin disposal', async t => {
  const { runtime } = fixture();
  const { host, request } = await hostFixture(t, { qqRuntime: runtime });
  let release, disposals = 0, mcpClosed = 0, nativeCalls = 0;
  const blocked = new Promise(resolve => { release = resolve; });
  const controller = new AbortController();
  const plugin = { id: 'momo-qq', config: { type: 'qq' }, enabled: true, connected: true, controllers: new Set([controller]), channel: { close: () => { disposals++; return blocked; } } };
  const mcp = { id: 'slow-mcp', config: { type: 'mcp' }, enabled: true, connected: true, controllers: new Set(), client: { close: async () => { mcpClosed++; await blocked; } } };
  host.plugins.set(plugin.id, plugin); host.plugins.set(mcp.id, mcp);
  const pendingMutation = host.mutate(() => blocked);
  const version = host.toolVersion;
  runtime.forget = async () => {
    nativeCalls++;
    assert.equal(host.plugins.has(plugin.id), false);
    assert.equal(plugin.enabled, false);
    assert.equal(plugin.connected, false);
    assert.equal(controller.signal.aborted, true);
    return { provider: 'qq', status: 'idle', executorQuiescent: true };
  };
  try {
    const result = await Promise.race([request('qq.runtime.forget', { ownerAction: true }), new Promise(resolve => setTimeout(() => resolve(null), 100))]);
    assert.equal(result?.status, 'idle', 'logout must bypass the unrelated configuration queue');
    assert.equal(nativeCalls, 1);
    assert.equal(disposals, 1);
    assert.equal(host.toolVersion, version + 1);
    assert.equal(host.plugins.get(mcp.id), mcp);
    assert.equal(mcp.enabled, true);
    assert.equal(mcpClosed, 0);
  } finally { release(); await pendingMutation; }
});

test('a native forget failure never restores the withdrawn QQ business adapter', async t => {
  const { runtime } = fixture();
  const { host, request } = await hostFixture(t, { qqRuntime: runtime });
  const plugin = { id: 'momo-qq', config: { type: 'qq' }, enabled: true, connected: true, controllers: new Set() };
  host.plugins.set(plugin.id, plugin);
  runtime.forget = async () => { throw new QQRuntimeError('FORGET_FAILED'); };
  await assert.rejects(request('qq.runtime.forget', { ownerAction: true }), { code: 'FORGET_FAILED' });
  assert.equal(host.plugins.has(plugin.id), false);
  assert.equal(plugin.enabled, false);
  assert.equal(plugin.connected, false);
});

test('forget retires QQ callbacks while preserving submitted unknown sends and original late delivery facts', async t => {
  const listeners = new Set(), sent = [], events = [], pending = new Set();
  let connected = true;
  const push = value => { if (value.echo) pending.delete(value.echo); for (const listener of [...listeners]) listener(value); };
  const runtime = {
    status: () => ({ connected, actualSelfId: connected ? '123456' : null }),
    channelQuiescent: () => pending.size === 0,
    onNativeEvent: listener => { listeners.add(listener); return () => listeners.delete(listener); },
    async requestChannel(action, params, echo) {
      if (action === 'get_login_info') queueMicrotask(() => push({ echo, status: 'ok', retcode: 0, data: { user_id: '123456' } }));
      else { sent.push({ action, params, echo }); pending.add(echo); }
      return { accepted: true };
    },
    async forget() { connected = false; return { provider: 'qq', status: 'idle', executorQuiescent: true }; },
    async stop() { connected = false; pending.clear(); return { executorQuiescent: true }; },
  };
  const { host, request } = await hostFixture(t, { qqRuntime: runtime, emit: value => events.push(value) });
  await request('heartbeat', { activityEpoch: 1 });
  const config = { id: 'momo-qq', type: 'qq', transport: 'managed', accountId: 'qq-main', expectedSelfId: '123456', policyRevision: 1, permissions: { receive: true, reply: true }, allowlistEnabled: false, allowlist: [] };
  await request('plugins.configure', { plugins: [config] });
  const permit = { coreInstance: 'managed-runtime-core', hostInstance: host.hostInstance, activityEpoch: host.epoch, runId: randomUUID(), commandId: randomUUID(), expiresAt: Date.now() + 5000 };
  const sending = request('channels.send', { pluginId: config.id, accountId: config.accountId, peerId: '456789', text: 'Only one submission', policyRevision: 1, permit });
  const unknown = assert.rejects(sending, { code: 'OUTCOME_UNKNOWN' });
  await until(() => sent.length === 1);
  await request('qq.runtime.forget', { ownerAction: true });
  await unknown;
  assert.equal(host.plugins.has(config.id), false);
  assert.equal(host.unresolved.has(permit.commandId), true);
  assert.equal(host.receipts.at(-1).status, 'unknown');
  assert.equal(listeners.size, 1, 'the retired adapter still owns its submitted receipt');
  push({ post_type: 'message', message_type: 'private', sub_type: 'friend', self_id: '123456', user_id: '456789', message_id: 99, time: 1770000000, message: [{ type: 'text', data: { text: 'Must not enter after logout' } }] });
  assert.equal(events.some(value => value.event === 'inbox'), false);
  push({ echo: sent[0].echo, status: 'ok', retcode: 0, data: { message_id: 'late-provider-77' } });
  await until(() => host.receipts.some(value => value.commandId === permit.commandId && value.late));
  const fact = host.receipts.at(-1);
  assert.equal(fact.commandId, permit.commandId);
  assert.equal(fact.status, 'completed');
  assert.equal(fact.deliveryStatus, 'provider_accepted');
  assert.equal(fact.externalMessageId, 'late-provider-77');
  assert.equal(host.unresolved.size, 0);
  assert.equal(host.paused, true, 'delivery evidence cannot reactivate momo');
  assert.equal(sent.length, 1);
  assert.equal(listeners.size, 0);
});


test('a dormant proof listener accepts only an exact private text from the authenticated QQ attempt', async t => {
  let now = Date.now(), observer;
  const emitted = [], { runtime } = fixture();
  const state = { connected:true, running:true, actualSelfId:'123456', attemptId:randomUUID() };
  runtime.status = () => ({ ...state });
  runtime.onNativeEvent = callback => { observer = callback; return () => { observer = undefined; }; };
  const { host, request } = await hostFixture(t, { qqRuntime:runtime, now:()=>now, emit:event=>emitted.push(event) });
  const code = 'momo-link-' + 'x'.repeat(24);
  const proofHash = createHash('sha256').update(code).digest('hex');
  const spec = { selfId:'123456', accountId:'fixture', peerId:'7654321', proofHash, expiresAt:now+8000 };
  const message = {post_type:'message', message_type:'private', sub_type:'friend', self_id:spec.selfId,
    user_id:spec.peerId, message:[{type:'text', data:{text:code}}]};
  await assert.rejects(request('qq.runtime.watchOwnerProof', spec, 'wrong'), {code:'UNAUTHORIZED'});
  await request('qq.runtime.watchOwnerProof', spec);
  const deliver = observer;
  deliver({...message, self_id:'88888'});
  deliver({...message, message_type:'group'});
  deliver({...message, sub_type:'other'});
  deliver({...message, message:[{type:'reply',data:{text:code}}]});
  deliver({...message, message:[{type:'text',data:{text:'a guessed code'}}]});
  assert.equal(emitted.length, 0);
  deliver({...message, user_id:'555555', sender:{user_id:spec.peerId}});
  deliver(message);
  deliver(message); // The callback was already queued when the listener was removed.
  assert.equal(observer, undefined);
  assert.deepEqual(emitted.map(item=>[item.event,item.data.senderPeerId]),[
    ['qq.ownerProof','555555'], ['qq.ownerProof',spec.peerId],
  ]);
  assert.ok(emitted.every(item=>item.data.proofHash===proofHash && !JSON.stringify(item).includes(code)));
  assert.equal(host.plugins.size,0);
  assert.equal(host.paused,true);

  await request('qq.runtime.watchOwnerProof', spec);
  const stale = observer;
  state.attemptId=randomUUID();
  stale(message);
  await request('qq.runtime.watchOwnerProof', spec);
  now=spec.expiresAt+1;
  observer(message);
  assert.equal((await request('qq.runtime.ownerProofStatus',{proofHash})).listening,false);
  assert.equal(emitted.length,2);
});

test('account-only QQ names work before Boot without exposing contacts or binding a business channel', async t => {
  const {runtime} = fixture();
  const attemptId = randomUUID();
  runtime.status = () => ({connected:true,actualSelfId:'10001',attemptId});
  runtime.conversationNames = async ids => {
    assert.deepEqual(ids, []);
    return {selfId:'10001',selfNickname:'Real name',conversations:[{peerId:'20002',remark:'private'}]};
  };
  const {host, request} = await hostFixture(t, {qqRuntime:runtime});
  const options = {accountId:'qq-main',selfId:'10001',policyRevision:1,peerIds:['20002','group:30003']};
  assert.deepEqual(await request('channels.conversationNames',options),
    {selfId:'10001',selfNickname:'Real name',conversations:[]});
  await assert.rejects(request('channels.conversationNames',{...options,selfId:'40004'}),{code:'STALE_CONFIG'});
  assert.equal(host.paused,true);
  assert.equal(host.plugins.size,0);
});

test('trusted saved settings can resolve just their requested IDs while business is dormant',async t=>{
  const {runtime}=fixture(), attemptId=randomUUID();
  runtime.status=()=>({connected:true,actualSelfId:'10001',attemptId});
  runtime.conversationNames=async ids=>{
    assert.deepEqual(ids,['20002','group:30003']);
    return {selfId:'10001',conversations:[
      {peerId:'20002',remark:'Saved remark'},{peerId:'group:30003',groupName:'Saved group'},
      {peerId:'40004',nickname:'not saved'},
    ]};
  };
  const {request,host}=await hostFixture(t,{qqRuntime:runtime});
  const params={accountId:'qq-main',selfId:'10001',policyRevision:2,
    peerIds:['20002','group:30003','40004'],settingsPeerIds:['20002','group:30003']};
  const result=await request('channels.conversationNames',params);
  assert.deepEqual(result.conversations.map(row=>row.peerId),params.settingsPeerIds);
  assert.equal(host.paused,true);assert.equal(host.plugins.size,0);
  await assert.rejects(request('channels.conversationNames',{...params,settingsPeerIds:['99999']}),{code:'INPUT'});
});

test('QQ name lookups filter by current conversation policy before and after the native read', async t => {
  const {runtime} = fixture();
  let attemptId = randomUUID();
  runtime.status = () => ({connected:true,actualSelfId:'10001',attemptId});
  const {host, request} = await hostFixture(t,{qqRuntime:runtime});
  const plugin = {enabled:true,connected:true,config:{accountId:'qq-main',expectedSelfId:'10001',policyRevision:1},
    channel:{allowed:id=>id==='20002'||id==='group:30003'}};
  host.plugins.set('momo-qq',plugin);
  t.after(()=>host.plugins.delete('momo-qq'));
  const options={accountId:'qq-main',selfId:'10001',policyRevision:1,peerIds:['20002','group:30003','40004']};
  runtime.conversationNames = async ids=>{
    assert.deepEqual(ids,['20002','group:30003']);
    return {selfId:'10001',conversations:[{peerId:'20002',remark:'Friend',groupName:'foreign',privateData:true},
      {peerId:'group:30003',groupName:'Joined group',remark:'foreign'},{peerId:'40004',remark:'outside'}]};
  };
  assert.deepEqual((await request('channels.conversationNames',options)).conversations,
    [{peerId:'20002',remark:'Friend'},{peerId:'group:30003',groupName:'Joined group'}]);
  runtime.conversationNames=async()=>{attemptId=randomUUID();return{selfId:'10001',conversations:[]};};
  await assert.rejects(request('channels.conversationNames',options),{code:'STALE_CONFIG'});
  host.plugins.delete('momo-qq');
});

test('older QQ packages use one bounded page per allowed conversation type',async t=>{
  const {runtime}=fixture(),attemptId=randomUUID(),calls=[];
  runtime.status=()=>({connected:true,actualSelfId:'10001',attemptId});
  const {host,request}=await hostFixture(t,{qqRuntime:runtime});
  const channel={allowed:id=>id!=='99999',rpc:async(action,args)=>{
    calls.push([action,args]);
    if(action==='contacts.list')return{contacts:[{peerId:'20002',name:'Friend',remark:'Known remark'}]};
    return{groups:[{peerId:'group:30003',name:'Joined group'}]};
  }};
  host.plugins.set('momo-qq',{enabled:true,connected:true,channel,
    config:{accountId:'qq-main',expectedSelfId:'10001',policyRevision:3}});
  try{
    const params={accountId:'qq-main',selfId:'10001',policyRevision:3,peerIds:['20002','group:30003','99999']};
    assert.deepEqual(await request('channels.conversationNames',params),{selfId:'10001',conversations:[
      {peerId:'20002',nickname:'Friend',remark:'Known remark'},{peerId:'group:30003',groupName:'Joined group'},
    ]});
    assert.deepEqual(calls,[['contacts.list',{scopePeerIds:['20002'],limit:1}],['groups.list',{scopePeerIds:['group:30003'],limit:1}]]);
  }finally{host.plugins.delete('momo-qq');}
});
