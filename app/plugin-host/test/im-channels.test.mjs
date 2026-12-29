import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';

import { PluginHost } from '../src/core/host.mjs';
import { bindingOf, descriptorOf, replyRoute } from '../src/core/im-sdk.mjs';
import { fixture } from './fixtures/echo-adapter.mjs';

const descriptor = descriptorOf({
  kind: 'bot', version: 1, modId: 'example.echo', provider: 'echo', pluginId: 'linked-echo',
  capabilities: ['receive', 'reply', 'groups', 'directMention', 'threads'],
  settings: { auth: 'none', fields: ['ownerPeerId'] },
});
const base = bindingOf(descriptor, {
  source: 'echo', pluginId: 'linked-echo', accountId: 'slot', channelId: 'epoch1',
  appId: 'app1', tenantId: 'tenant1', selfId: 'bot', policyRevision: 1,
});
const policy = {
  permissions: { receive: true, reply: true, groups: true }, ownerPeerId: 'u1',
  groupAllowlist: [{ peerId: 'g1', memberIds: ['u1','u2'] }],
};
const group = { peerId: 'g1', senderId: 'u1', senderType: 'user', externalMessageId: 'external',
  conversationKind: 'group', threadId: 'thread', directMention: true, text: '你好' };
const dm = { peerId: 'dm9', senderId: 'u1', senderType: 'user', externalMessageId: 'external',
  conversationKind: 'private', directMention: false, text: '私聊' };
const lane = ({ pluginId, accountId, channelId }) => ({ pluginId, accountId, channelId });

async function setup(t, hooks = {}, { paused = false, definition = descriptor } = {}) {
  const token = 't'.repeat(32), events = [];
  const host = new PluginHost({ emit: msg => events.push(msg) });
  t.after(() => host.close());
  const transport = fixture(definition, hooks);
  host.im.install(transport.provider);
  const request = (method, params = {}) => host.request({ v: 1, token, method, params, id: randomUUID() });
  const { hostInstance } = await request('hello', { coreInstance: 'coordinator', token, heartbeatMs: 30000 });
  if (!paused) await request('heartbeat', { activityEpoch: 1 });
  async function connect(binding = base, grants = policy) {
    await request('channels.connect', { binding, policy: grants });
    await setImmediate();
    return transport.channels.get(binding.accountId);
  }
  const ack = (row, status = 'committed') =>
    request('channels.ack', { ...lane(row), inboxId: row.inboxId, status });
  const items = () => events.filter(x => x.event === 'inbox').map(x => x.data);
  const permit = () => ({ runId: 'run', commandId: randomUUID(), hostInstance, coreInstance: 'coordinator',
    activityEpoch: host.epoch, expiresAt: Date.now() + 4000 });
  const send = (event, change = {}) => request('channels.send', {
    pluginId: event.pluginId, accountId: event.accountId, selfId: event.selfId,
    peerId: event.peerId, policyRevision: event.policyRevision, route: replyRoute(event),
    permit: permit(), text: 'ok', deliveryId: randomUUID(), ...change,
  });
  async function commit(channel, input = dm) {
    const pending = channel.receive(input);
    const event = items().at(-1);
    assert.equal((await ack(event)).acknowledged, true);
    assert.equal((await pending).status, 'committed');
    return event;
  }
  return { ...transport, request, connect, ack, commit, events, items, send, host, permit };
}

test('start only after a grant, confirm durable receipt before platform ACK and route the exact thread', async t => {
  const x = await setup(t, {}, { paused: true });
  const c = await x.connect();
  await assert.rejects(c.receive(group), { code: 'CANCELLED' });
  await x.request('heartbeat', { activityEpoch: 1 });
  await setImmediate();
  let resolved = 0;
  const attempts = Array.from({ length: 25 }, () => c.receive(group).then(result => { resolved++; return result; }));
  await setImmediate();
  assert.equal(resolved, 0);
  const [event] = x.items();
  assert.equal(x.items().length, 1);
  const outgoing = x.send(event, { deliveryId: 'first' }); // a fast consumer can beat the ACK
  await setImmediate();
  assert.equal(x.writes.length, 0);
  assert.deepEqual(await x.ack(event), { acknowledged: true });
  const outcomes = await Promise.all(attempts);
  assert.equal(outcomes.filter(row => row.status === 'committed').length, 1);
  assert.equal(outcomes.filter(row => row.status === 'duplicate').length, 24);
  const { receipt } = await outgoing;
  assert.equal(receipt.status, 'accepted');
  assert.equal(receipt.externalMessageId, 'out1');
  assert.deepEqual(x.events.filter(e => e.event === 'receipt').map(e => e.data), [receipt]);
  assert.deepEqual(x.writes[0].route, replyRoute(event));
  assert.equal(x.writes[0].route.threadId, 'thread');
  await assert.rejects(x.send(event, { deliveryId: 'first' }), { code: 'DUPLICATE_COMMAND' });
});

test('native mention, identity, group member, owner and unsupported content are independent gates', async t => {
  const x = await setup(t);
  const channel = await x.connect();
  for (const raw of [{...dm, senderId:'dm9'}, {...group, senderType:'bot'}, {...group, senderId:'bot'},
    {...group, senderId:'other', senderName:'u1'}, {...group, peerId:'g2'}, {...group, directMention:false, text:'@bot'}])
    assert.deepEqual(await channel.receive(raw), { status: 'ignored' });
  for (const field of Object.keys(base))
    await assert.rejects(channel.receive({...group, [field]:'foreign'}), {code:'IDENTITY_MISMATCH'});
  assert.equal(x.items().length, 0);
  const event = await x.commit(channel, {...dm,token:'PRIVATE',raw:'PRIVATE'});
  assert.equal((await x.send(event)).receipt.status, 'accepted');
  assert.equal(x.writes[0].route.peerId, 'dm9');
  assert.equal(JSON.stringify(x.events).includes('PRIVATE'), false);
  const media = await x.commit(channel, {...group, contentType:'audio', text:'wrong transcript'});
  assert.equal(media.text, '');
  assert.equal((await x.send(media)).receipt.status, 'failed');
  assert.equal((await x.send(event, {contentType:'audio'})).receipt.status, 'unsupported');
  assert.equal(x.writes.length, 1);
});

test('changing any route field, an invented message or duplicate with another author never permits a write', async t => {
  const x = await setup(t);
  const channel = await x.connect();
  const event = await x.commit(channel, group);
  for (const field of [...Object.keys(replyRoute(event)), 'another']) {
    const route = {...replyRoute(event), [field]:'wrong'};
    await x.send(event, { route }).then(result => assert.equal(result.receipt.status, 'failed'),
      err => assert.equal(err.code, 'STALE_CONFIG'));
  }
  const replay = channel.receive({...group, senderId:'u2'});
  const data = x.items().at(-1);
  await x.ack(data, 'duplicate');
  assert.equal((await replay).status, 'duplicate');
  assert.equal((await x.send(data)).receipt.status, 'failed');
  assert.equal(x.writes.length, 0);
  assert.equal((await x.send(event)).receipt.status, 'accepted');
});

test('text-only replies never silently drop a trailing media component in DMs or threads', async t => {
  const x = await setup(t);
  const c = await x.connect();
  for (const raw of [dm, group]) {
    const event = await x.commit(c, raw);
    for (const extra of [
      {parts:[{type:'voice',mediaId:'fake'}]},
      {attachments:[{kind:'audio',elementId:'voice'}]},
      {file_key:'fake'}, {contentType:'text',parts:[{type:'audio'}]},
      {contentType:'audio'}, {contentType:null}, {upload:{key:'fake'}},
    ]) {
      const { receipt } = await x.send(event,extra);
      assert.equal(receipt.status,'unsupported');
      assert.equal(receipt.code,'UNSUPPORTED');
    }
  }
  assert.deepEqual(x.writes,[]);
});

test('ACK loss retransmits one stable ID; a missing commit eventually fails without a route', async t => {
  const x = await setup(t);
  const channel = await x.connect();
  const pending = channel.receive(dm);
  const event = x.items()[0];
  await delay(340);
  assert.ok(x.items().length >= 2);
  assert.ok(x.items().every(e => e.inboxId === event.inboxId));
  await assert.rejects(pending, {code:'ACK_TIMEOUT'});
  assert.deepEqual(await x.ack(event), {acknowledged:false});
  assert.equal((await x.send(event)).receipt.status, 'failed');
  const retry = await x.commit(channel, dm);
  assert.notEqual(retry.inboxId, event.inboxId);
});

test('a late ACK cannot settle a new attempt or grant its changed sender a reply', async t => {
  const x = await setup(t);
  const channel = await x.connect();
  let now = 100;
  t.mock.method(performance, 'now', () => now);
  const first = channel.receive(group);
  const old = x.items().at(-1);
  now += 2100;
  const retry = channel.receive({...group, senderId:'u2', text:'different'});
  const next = x.items().at(-1);
  await assert.rejects(first,{code:'ACK_TIMEOUT'});
  const ack = await x.ack(old);
  const second = await x.ack(next,'duplicate');
  const result = await retry;
  assert.deepEqual(ack,{acknowledged:false});
  assert.notEqual(old.inboxId,next.inboxId);
  assert.deepEqual(second,{acknowledged:true});
  assert.deepEqual(result,{status:'duplicate'});
  await x.request('channels.restore',{...lane(base),events:[old]});
  assert.equal((await x.send(next)).receipt.status,'failed');
  assert.deepEqual(x.writes,[]);
  assert.equal((await x.send(old)).receipt.status,'accepted');
  assert.equal(x.writes[0].route.senderId,'u1');
});

test('a durable original route wins over a conflicting in-memory acknowledgement, in either order', async t => {
  const x = await setup(t);
  const channel = await x.connect();
  for (const first of [true,false]) {
    const original = {...group, ...base, externalMessageId:String(first),contentType:'text'};
    const pending = channel.receive({...original,senderId:'u2'});
    const retry = x.items().at(-1);
    const restore = () => x.request('channels.restore',{...lane(base),events:[original]});
    if (first) await restore();
    await x.ack(retry);
    await pending;
    if (!first) await restore();
    assert.equal((await x.send(retry)).receipt.status,'failed');
    assert.equal((await x.send(original)).receipt.status,'accepted');
  }
  assert.deepEqual(x.writes.map(x => x.route.senderId),['u1','u1']);
});

test('one full lane, an ignored batch and stale ACKs do not consume a different account', async t => {
  const x = await setup(t);
  const first = await x.connect();
  const second = await x.connect({...base,accountId:'b',appId:'other',tenantId:'t2'});
  const waiting = Array.from({ length:128 }, (_,i) => first.receive({...dm,externalMessageId:String(i)}));
  await assert.rejects(first.receive(dm), {code:'INBOX_CAPACITY'});
  const items = x.items();
  const other = await x.commit(second, dm);
  await assert.rejects(x.ack({...items[0],channelId:'old'}), {code:'STALE_CONFIG'});
  assert.deepEqual(await x.request('channels.ack',{...lane(base),inboxIds:items.map(row => row.inboxId),status:'ignored'}),
    {acknowledged:128});
  assert.ok((await Promise.all(waiting)).every(result => result.status === 'ignored'));
  assert.equal((await x.send(other)).receipt.status,'accepted');
  assert.equal((await x.send(items[0])).receipt.status,'failed');
});

test('an uncertain or thrown delivery is never resent and cannot pause unrelated work', async t => {
  const x = await setup(t, {send: ({accountId}) => {
    if (accountId === 'slot') throw Error('PRIVATE');
    return {status:'accepted', externalMessageId:'confirmed'};
  }});
  const a = await x.commit(await x.connect());
  const b = await x.commit(await x.connect({...base,accountId:'b',appId:'app2'}));
  const {receipt} = await x.send(a,{deliveryId:'out:one'});
  assert.equal(receipt.status, 'unknown');
  assert.equal(receipt.code, 'OUTCOME_UNKNOWN');
  assert.equal(JSON.stringify(x.events).includes('PRIVATE'), false);
  await assert.rejects(x.send(a,{deliveryId:'out:one'}),{code:'DUPLICATE_COMMAND'});
  assert.equal((await x.send(b,{deliveryId:'out:one'})).receipt.status,'accepted');
  assert.equal(x.host.paused,false);
  assert.equal(x.writes.length,2);
});

test('withdrawal while sending never reuses a grant or interrupts another slot', async t => {
  const gate = Promise.withResolvers(), started = Promise.withResolvers();
  const x = await setup(t,{before: async slot => {
    if (slot.accountId === 'slot') { started.resolve(); await gate.promise; }
  }});
  const a = await x.connect(), b = await x.connect({...base,accountId:'b',appId:'app2'});
  const event = await x.commit(a);
  const pending = x.send(event);
  await started.promise;
  const current = await x.connect({...base,channelId:'c2',policyRevision:2});
  assert.equal(a.signal.aborted,true);
  assert.equal((await pending).receipt.status,'cancelled');
  gate.resolve();
  await assert.rejects(x.send(event),{code:'STALE_CONFIG'});
  await assert.rejects(x.connect({...base,channelId:'retry'}),{code:'STALE_CONFIG'});
  await x.request('channels.disconnect',lane(base));
  await assert.rejects(a.receive(dm), {code:'CANCELLED'});
  assert.equal((await x.send(await x.commit(current))).receipt.status,'accepted');
  assert.equal((await x.send(await x.commit(b))).receipt.status,'accepted');
  assert.equal(x.writes.length,2);
});

test('a disconnect delivered before the matching connect cannot leave a background session', async t => {
  const x = await setup(t);
  assert.deepEqual(await x.request('channels.disconnect', lane(base)), {stopped:true});
  await assert.rejects(x.connect(), {code:'STALE_CONFIG'});
  assert.equal(x.histories.length, 0);
  const active = await x.connect({...base,channelId:'live',policyRevision:2});
  await x.request('channels.disconnect', lane(base));
  await x.commit(active);
  assert.equal(active.signal.aborted,false);
});

test('withdrawal during a previous generation shutdown also cancels a queued replacement', async t => {
  const delayed = Promise.withResolvers(), closing = Promise.withResolvers();
  const x = await setup(t,{close: async c => {
    if (c.channelId === base.channelId) { closing.resolve(); await delayed.promise; }
  }});
  await x.connect();
  const next = {...base, channelId:'next', policyRevision:2};
  const opening = x.connect(next);
  await closing.promise;
  try { assert.deepEqual(await x.request('channels.disconnect', lane(next)),{stopped:true}); }
  finally { delayed.resolve(); }
  await assert.rejects(opening,{code:'STALE_CONFIG'});
  assert.equal(x.histories.length,1);
  await x.commit(await x.connect({...next,channelId:'live',policyRevision:3}));
});

test('concurrent replacements only activate the highest pending policy revision', async t => {
  const delayed = Promise.withResolvers(), closing = Promise.withResolvers();
  const x = await setup(t,{close: async c => {
    if (c.channelId === base.channelId) { closing.resolve(); await delayed.promise; }
  }});
  await x.connect();
  const older = x.connect({...base,channelId:'older',policyRevision:2});
  await closing.promise;
  const latest = x.connect({...base,channelId:'latest',policyRevision:3});
  delayed.resolve();
  await assert.rejects(older,{code:'STALE_CONFIG'});
  const connected = await latest;
  assert.deepEqual(x.histories.map(x => x.channelId),[base.channelId,'latest']);
  assert.equal((await x.send(await x.commit(connected))).receipt.status,'accepted');
});

test('after dispatch a revoked command is unknown, not failed, and a late resolution cannot forge success', async t => {
  const gate = Promise.withResolvers(), started = Promise.withResolvers();
  const x = await setup(t,{send: () => { started.resolve(); return gate.promise; }});
  const a = await x.connect();
  const pending = x.send(await x.commit(a));
  await started.promise;
  await x.request('revoke',{activityEpoch:2});
  assert.equal((await pending).receipt.status,'unknown');
  gate.resolve({status:'accepted', externalMessageId:'late'});
  await x.request('grant',{activityEpoch:2});
  await setImmediate();
  assert.equal(x.events.filter(e => e.event === 'receipt').length,1);
});

test('identity mismatch is terminal and untrusted state fields never enter protocol events', async t => {
  const x = await setup(t);
  const c = await x.connect();
  c.report({status:'connected', actualSelfId:'wrong',raw:'PRIVATE'});
  c.report({status:'connected'});
  assert.equal((await x.request('channels.health', lane(base))).status,'identity_mismatch');
  assert.equal(c.signal.aborted,true);
  await assert.rejects(c.receive(dm),{code:'CANCELLED'});
  assert.equal(JSON.stringify(x.events).includes('PRIVATE'),false);
});

test('deadline is enforced on ACK, even if a delayed timer has not yet fired', async t => {
  const x = await setup(t);
  const channel = await x.connect();
  const pending = channel.receive(dm);
  const event = x.items()[0];
  const late = performance.now() + 2100;
  t.mock.method(performance, 'now', () => late);
  assert.deepEqual(await x.ack(event), {acknowledged:false});
  await assert.rejects(pending, {code:'ACK_TIMEOUT'});
  assert.equal((await x.send(event)).receipt.status, 'failed');
});

test('a socket reconnect invalidates both admitted and uncommitted routes', async t => {
  const x = await setup(t);
  const channel = await x.connect();
  const event = await x.commit(channel);
  const pending = channel.receive(group);
  const last = x.items().at(-1);
  channel.report({status:'connecting'});
  channel.report({status:'connected'});
  await assert.rejects(pending, {code:'CANCELLED'});
  assert.deepEqual(await x.ack(last), {acknowledged:false});
  assert.equal((await x.send(event)).receipt.status, 'failed');
  assert.equal((await x.send(await x.commit(channel, group))).receipt.status, 'accepted');
});

test('probe and startup are cancellable, a slow provider does not block revocation', async t => {
  const never = new Promise(() => {});
  const definition = {...descriptor, settings:{auth:'appSecret', fields:['appId','tenantId','selfId','ownerPeerId']}};
  const x = await setup(t,{probe:() => never, connect:() => never},{definition});
  const credential = 'PRIVATE_SECRET';
  const pending = x.request('channels.probe', {pluginId:base.pluginId,appId:'a',tenantId:'t', credential});
  assert.deepEqual(await x.request('channels.connect',{binding:base,policy,credential}), {status:'connecting'});
  assert.equal((await x.request('revoke',{activityEpoch:2})).stopped, true);
  assert.deepEqual(await pending,{code:'CANCELLED'});
  assert.equal(JSON.stringify([x.events,await x.request('status')]).includes(credential),false);
});

test('recovery only admits a current original text event already selected by the private coordinator', async t => {
  const x = await setup(t);
  await x.connect();
  const event = {...base,...group,contentType:'text'};
  const restore = item => x.request('channels.restore',{...lane(base),events:[item]});
  for (const patch of [{tenantId:'wrong'}, {senderId:'other'}, {channelId:'old'}, {directMention:false}, {contentType:'audio'}])
    await assert.rejects(restore({...event,...patch}));
  assert.equal(x.writes.length,0);
  assert.deepEqual(await restore(event),{restored:1});
  assert.equal((await x.send(event)).receipt.status,'accepted');
});
