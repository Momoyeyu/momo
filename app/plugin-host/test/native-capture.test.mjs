import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {writeFile} from 'node:fs/promises';
import {PluginHost} from '../src/core/host.mjs';

async function captureFixture(t) {
  let now = 100000;
  const token = randomUUID(), coreInstance = 'fixture';
  const host = new PluginHost({now: () => now});
  t.after(() => host.close());
  const req = (method, params = {}) => host.request({v:1, id: randomUUID(), token, method, params});
  const {hostInstance} = await req('hello', {coreInstance, token});
  await req('heartbeat', {activityEpoch: 1});
  const target = {
    windowId: 7, ownerPid: 11, path: '/fixture/bin/java', bundleId: 'dev.momo.minecraft.java',
    name: 'java', title: 'Minecraft 26.4.1', gameInstance: Buffer.alloc(32, 1).toString('base64'),
    bounds: {x: 0, y: 0, width: 854, height: 480}
  };
  const log = [];
  const state = {delay: 0, keepAlive: true, beforeReturn: null};
  host.nativeControl.execute = async input => {
    log.push(input.action);
    if (input.action === 'targets') return {targets: [target], observationProtocol: 1, gameInputProtocol: 1};
    if (input.output) await writeFile(input.output, 'pixels');
    // Advance the simulated clock in small steps. A healthy worker still
    // renews its heartbeat while the native helper is doing OCR or capture.
    for (let left = state.delay; left > 0; left -= 1000) {
      now += Math.min(left, 1000);
      if (state.keepAlive) await req('heartbeat', {activityEpoch: 1});
    }
    if (state.beforeReturn) await state.beforeReturn();
    return {bounds: target.bounds, geometry: 'fixture', view: input.view, signature: {tiles: ['one']},
      appFrontmost: true, gameHudVisible: true, gameCursorCentered: true, gameInputIdle: true, executed: true};
  };
  const issue = () => ({coreInstance, hostInstance, activityEpoch: 1,
    runId: randomUUID(), commandId: randomUUID(), expiresAt: now+4000});
  const {bindingId} = await req('native.start', {...target, purpose:'minecraft', permissions:['observe','interact'], permit: issue()});
  log.length = 0;
  return {req, issue, host, state, log, bindingId,
    observe: (ticket=issue()) => req('native.observe', {bindingId, permit: ticket, command:{view:'overview', waitForGame:true}})};
}

test('a live slow game read can finish but never renews an expired command', async t => {
  const {issue,observe,state,log,req,bindingId} = await captureFixture(t);
  const permit = issue();
  const original = {...permit};
  state.delay = 5700;
  const scene = await observe(permit);
  assert.ok(scene.data);
  assert.deepEqual(permit, original);
  await assert.rejects(observe(permit), {code:'INVALID_PERMIT'});
  await assert.rejects(req('native.action',{permit,bindingId,version:scene.version,
    command:{action:'game',movement:'forward',dx:0,dy:0,jump:false,durationMs:280}}),{code:'INVALID_PERMIT'});
  assert.deepEqual(log, ['observe']);
});

test('desktop reads have the same bounded completion, independent of the action deadline', async t => {
  const {state,req,issue,log} = await captureFixture(t);
  await req('native.stop');
  state.delay = 4600;
  const permit = issue();
  const pixels = await req('native.screen',{permit});
  assert.equal(pixels.data,Buffer.from('pixels').toString('base64'));
  await assert.rejects(req('native.screen',{permit}),{code:'INVALID_PERMIT'});
  assert.deepEqual(log,['screen']);
});

for (const loss of ['deadline','heartbeat','revoke','stop']) {
  test('slow native reads discard pixels on '+loss, async t => {
    const {host,state,req,issue,observe} = await captureFixture(t);
    state.delay=loss==='deadline'?12000:6100;
    if (loss==='heartbeat') state.keepAlive=false;
    if (loss==='revoke') state.beforeReturn=()=>req('revoke',{activityEpoch:2});
    if (loss==='stop') state.beforeReturn=()=>req('native.stop');
    await assert.rejects(observe(), e=>['PAUSED','STALE_PERMIT','INVALID_PERMIT'].includes(e.code)||e.message==='REVOKED');
    assert.equal(host.nativeControl.version,0);
    assert.equal(host.nativeControl.baseline,null);
    assert.equal(host.nativeControl.gameReady,false);
    if (loss==='stop') await assert.rejects(req('native.screen',{permit:issue()}), /REVOKED/);
  });
}

test('a slow game action is never granted the read completion budget', async t => {
  const {issue,observe,state,log,req,bindingId} = await captureFixture(t);
  const scene = await observe();
  state.delay=4500;
  await assert.rejects(req('native.action',{bindingId,permit:issue(),version:scene.version,
    command:{action:'game',movement:'forward',dx:0,dy:0,jump:false,durationMs:240}}),{code:'INVALID_PERMIT'});
  assert.deepEqual(log,['observe','targets','game']);
});

test('binding replacement, stale epoch, and forged deadlines cannot start a capture',async t=>{
  const {host,state,issue,observe,log,req,bindingId}=await captureFixture(t);
  await assert.rejects(observe({...issue(),activityEpoch:0}),{code:'STALE_PERMIT'});
  await assert.rejects(observe({...issue(),expiresAt:host.now()+31000}),{code:'INVALID_PERMIT'});
  assert.deepEqual(log,[]);
  state.delay=4200;
  await assert.rejects(req('native.observe',{permit:issue(),bindingId,command:{view:'status'}}),
    {code:'INVALID_PERMIT'});
  assert.equal(host.nativeControl.version,0);
  state.beforeReturn=()=>req('native.stop');
  await assert.rejects(observe(),/REVOKED/);
  assert.deepEqual(log,['observe','observe']);
  assert.equal(host.nativeControl.binding,null);
});

test('a delayed capture result cannot outlive a stopped session even after regrant',async t=>{
  const {state,observe,host,req}=await captureFixture(t);
  state.delay=5700;
  state.beforeReturn=async()=>{
    await req('revoke',{activityEpoch:2});
    await req('grant',{activityEpoch:2});
  };
  await assert.rejects(observe(),e=>e.code==='STALE_PERMIT'||e.message==='REVOKED');
  assert.equal(host.nativeControl.version,0);
  assert.equal(host.nativeControl.imageVersion,null);
  assert.equal(host.nativeControl.baseline,null);
});

async function pointFixture(t) {
  const {host, req, issue, state} = await captureFixture(t);
  await req('native.stop');
  let clock = host.now();
  host.now = () => clock;
  const bounds = {x: 0, y: 0, width: 200, height: 40}, calls = [];
  host.nativeControl.execute = async input => {
    if (input.action === 'targets') return {targets: [{windowId: 7, ownerPid: 11, path: '/fixture/app', bundleId: 'dev.fixture.app', bounds}],
      observationProtocol: 1, controlProtocol: 1, inputProtocol: 1, pointProtocol: 1};
    calls.push(input.action);
    for (let left = state.delay; left > 0; left -= 1000) {
      clock += Math.min(1000, left);
      if (state.keepAlive) await req('heartbeat', {activityEpoch: 1});
    }
    if (state.beforeReturn) await state.beforeReturn();
    if (input.view === 'control') return {view: 'control', match: 'unique', bounds, role: 'AXButton', enabled: true,
      controlToken: 'a'.repeat(64), geometry: 'fixture', inputProof: {ready: true}};
    return input.action === 'point' ? {indicated: true, executed: false} : {executed: true};
  };
  const {bindingId} = await req('native.start', {windowId: 7, ownerPid: 11, permissions: ['observe', 'interact'], permit: issue()});
  const ticket = () => ({...issue(), expiresAt: clock + 4000});
  const control = () => req('native.observe', {bindingId, permit: ticket(), command: {view: 'control', query: 'Run'}});
  const send = (action, permit) => req('native.action', {bindingId, permit, version: host.nativeControl.version, command: {action}});
  const discard = e => e.message === 'REVOKED' || ['PAUSED', 'STALE_PERMIT', 'INVALID_PERMIT'].includes(e.code);
  return {req, issue, state, calls, control, send, ticket, discard};
}

test('point outlives its 4s permit within 12s but the old permit cannot redispatch', async t => {
  const {issue, state, calls, control, send} = await pointFixture(t);
  await control();
  const permit = issue();
  state.delay = 4050;
  assert.deepEqual(await send('point', permit), {indicated: true, executed: false, verified: false});
  state.delay = 0;
  await control();
  await assert.rejects(send('point', permit), {code: 'INVALID_PERMIT'});
  assert.equal(calls.filter(a => a === 'point').length, 1);
});

for (const loss of ['deadline', 'stop', 'revoke', 'heartbeat']) {
  test('a point receipt after 4s expiry is rejected on ' + loss, async t => {
    const {req, state, control, send, ticket, discard} = await pointFixture(t);
    await control();
    state.delay = loss === 'deadline' ? 12050 : 6050;
    if (loss === 'heartbeat') state.keepAlive = false;
    if (loss === 'stop') state.beforeReturn = () => req('native.stop');
    if (loss === 'revoke') state.beforeReturn = () => req('revoke', {activityEpoch: 2});
    await assert.rejects(send('point', ticket()), discard);
  });
}

test('ordinary press never uses the point completion grace', async t => {
  const {state, control, send, ticket} = await pointFixture(t);
  await control();
  state.delay = 4050;
  await assert.rejects(send('press', ticket()), {code: 'INVALID_PERMIT'});
});
