import {test} from 'node:test';
import assert from 'node:assert/strict';
import {NativeControl} from '../src/core/native-control.mjs';

const target = {
  windowId: 1, ownerPid: 99, bundleId: 'test.app', path: '/Applications/Test.app',
  bounds: {x: 110, y: 25, width: 620, height: 450},
};
const control = {view: 'control', query: '  显示网格  '};
const check = {action: 'set_checked', checked: true};
const token = 'a'.repeat(64);
const defaults = {
  view: 'control', match: 'unique', role: 'AXCheckBox', enabled: true,
  checked: false, controlToken: token, bounds: target.bounds, geometry: 'display',
};

async function scenario(options = {}) {
  const calls = [];
  const host = new NativeControl(() => {}, async input => {
    if (input.action === 'targets') return {
      observationProtocol: 1, controlProtocol: 1, ...options.capabilities, targets: [target],
    };
    calls.push(input);
    if (input.action === 'observe') {
      if (input.view === 'status') return {view: 'status', bounds: target.bounds, geometry: 'display'};
      if (options.observe) return options.observe(input);
      return {...defaults, title: 'PRIVATE', value: 'PRIVATE', data: 'PRIVATE', ...options.result};
    }
    if (options.act) return options.act(input);
    return {executed: true, verified: true, checked: true, value: 'PRIVATE'};
  });
  const binding = await host.start({...target, permissions: options.permissions ?? ['observe','interact'], permit: {}});
  return {
    calls, host, binding,
    read: (opts = control) => host.observe({}, binding.bindingId, opts),
    act: (version, command = check) => host.action(command, {}, version, binding.bindingId),
  };
}

test('one scoped checkbox reference stays local and cannot be used for keyboard or pointer input', async () => {
  const {calls, host, binding, read, act} = await scenario();
  assert.equal(binding.controlProtocol, 1);
  const evidence = await read({...control, output: '/not-allowed', controlToken: 'forged'});
  assert.equal(calls.length, 1);
  assert.equal(calls[0].query, '显示网格');
  assert.equal(calls[0].output, undefined);
  assert.equal(calls[0].controlToken, undefined);
  assert.deepEqual([evidence.role, evidence.checked, evidence.enabled], ['AXCheckBox', false, true]);
  assert.doesNotMatch(JSON.stringify(evidence), /PRIVATE|controlToken|显示网格|title|output|data/);
  for (const bad of [{action:'click',x:1,y:2}, {action:'key',key:'enter'}, {action:'press'},
    {...check, checked: 1}, {...check, query:'delete'}, {...check, controlToken:token}]) {
    await assert.rejects(act(evidence.version, bad), /DENIED|STALE/);
  }
  const receipt = await act(evidence.version);
  assert.deepEqual(receipt, {executed:true, verified:true, checked:true});
  assert.equal(calls[1].controlToken, token);
  assert.equal(calls[1].query, '显示网格');
  assert.equal(calls[1].expectedGeometry, 'display');
  await assert.rejects(act(evidence.version), /STALE/);
  await assert.rejects(act(host.version, {action:'key',key:'enter'}), /STALE/);
  assert.equal(calls.length, 2);
  await host.stop();
});

test('controls require a negotiated protocol and interaction grant', async () => {
  for (const options of [{permissions:['observe']}, {capabilities:{controlProtocol:0}},
    {capabilities:{controlProtocol:true}}, {capabilities:{observationProtocol:0}}]) {
    const {binding, read, calls} = await scenario(options);
    assert.notEqual(binding.controlProtocol, 1);
    await assert.rejects(read(), /DENIED/);
    assert.equal(calls.length, 0);
  }
  for (const query of [null, false, '', '  ', 'X'.repeat(65), 'Save\n', 'a\u200bb']) {
    const {read, calls} = await scenario();
    await assert.rejects(read({...control, query}), /DENIED/);
    assert.equal(calls.length, 0);
  }
});

test('no effect after a negative match, a disabled target, or untrusted helper output', async () => {
  for (const result of [{match:'missing'}, {match:'ambiguous'}, {match:'unavailable'}, {enabled:false}]) {
    const {read, act, calls} = await scenario({result});
    const evidence = await read();
    assert.equal(evidence.match, result.match ?? 'unique');
    assert.doesNotMatch(JSON.stringify(evidence), /PRIVATE|controlToken|data/);
    await assert.rejects(act(evidence.version), /STALE|DENIED/);
    await assert.rejects(act(evidence.version, {action:'key',key:'tab'}), /STALE|DENIED/);
    assert.equal(calls.length, 1);
  }
  for (const result of [{match:'maybe'}, {enabled:1}, {role:'AXTextField'}, {checked:1},
    {controlToken:null}, {controlToken:'a'.repeat(63)}, {view:'status'}, {bounds:{...target.bounds,raw:'PRIVATE'}}]) {
    const {read, act, calls} = await scenario({result});
    await assert.rejects(read(), /CAPTURE_FAILED/);
    await assert.rejects(act(1), /STALE|DENIED/);
    assert.equal(calls.length, 1);
  }
});

test('a button can be pressed once, with no unobserved success claim', async () => {
  const {read, act, calls} = await scenario({result: {role:'AXButton', checked:undefined}});
  const row = await read();
  assert.equal('checked' in row, false);
  await assert.rejects(act(row.version), /DENIED|STALE/);
  assert.deepEqual(await act(row.version, {action:'press'}), {executed:true, verified:false});
  assert.equal(calls.at(-1).action,'press');
});

test('an uncertain dispatch, a failed new read and revocation consume the old reference', async () => {
  const {host, read, act, calls} = await scenario({
    act: () => { throw new Error('NATIVE_HELPER_FAILED'); },
    observe: () => { if (calls.length === 4) throw Error('CAPTURE_FAILED'); return defaults; },
  });
  const first = await read();
  await assert.rejects(act(first.version), /HELPER_FAILED/);
  await assert.rejects(act(first.version), /STALE/);
  const second = await read();
  await assert.rejects(read(), /CAPTURE_FAILED/);
  await assert.rejects(act(second.version), /STALE/);
  await host.stop();
  await assert.rejects(act(second.version), /DENIED|UNAVAILABLE/);
  assert.equal(calls.length, 4);
});

test('checkbox success requires a matching boolean readback, an unchanged value can skip dispatch', async () => {
  for (const [result, expected] of [
    [{executed:true,verified:true,checked:false}, {executed:true,verified:false,checked:false}],
    [{executed:true,verified:true}, {executed:true,verified:false}],
    [{executed:true,verified:false,checked:true}, {executed:true,verified:false,checked:true}],
    [{executed:false,verified:true,checked:true}, {executed:false,verified:true,checked:true}],
  ]) {
    const {read, act} = await scenario({act: () => result});
    const row = await read();
    assert.deepEqual(await act(row.version), expected);
  }
});

test('point indicates a bound unique control once and rejects forged or legacy use', async () => {
  const capabilities = {pointProtocol:1, inputProtocol:1};
  const inputProof = {ready:true};
  const {host, binding, read, calls} = await scenario({
    capabilities, result: {inputProof},
    act: () => ({indicated:true, executed:false, verified:true, private:'SECRET'}),
  });
  const permit = {expiresAt:Date.now() + 10_000};
  await assert.rejects(host.action({action:'point'}, permit, host.version, binding.bindingId), /STALE|DENIED/);
  const row = await read();
  assert.doesNotMatch(JSON.stringify(row), /inputProof|controlToken/);
  for (const extra of [{x:1}, {y:2}, {query:'显示网格'}, {token}, {after:'x'}]) {
    await assert.rejects(host.action({action:'point', ...extra}, permit, row.version, binding.bindingId), /DENIED|STALE/);
  }
  assert.equal(calls.length, 1);
  const receipt = await host.action({action:'point'}, permit, row.version, binding.bindingId);
  assert.deepEqual(receipt, {indicated:true, executed:false, verified:false});
  const sent = calls.at(-1);
  assert.equal(sent.action, 'point');
  assert.equal(sent.controlToken, token);
  assert.equal(sent.query, '显示网格');
  assert.equal(sent.expiresAt, permit.expiresAt);
  await assert.rejects(host.action({action:'point'}, permit, row.version, binding.bindingId), /STALE|DENIED/);
  assert.equal(calls.length, 2);
  await host.stop();
  for (const caps of [{inputProtocol:1}, {pointProtocol:1}, {pointProtocol:0, inputProtocol:1}]) {
    const old = await scenario({capabilities:caps, result:{inputProof}});
    const seen = await old.read();
    await assert.rejects(old.host.action({action:'point'}, permit, seen.version, old.binding.bindingId), /DENIED|STALE/);
    assert.equal(old.calls.length, 1);
    await old.host.stop();
  }
  for (const result of [{match:'ambiguous'}, {match:'missing'}, {enabled:false}]) {
    const miss = await scenario({capabilities, result:{...result, inputProof}});
    const seen = await miss.read();
    await assert.rejects(miss.host.action({action:'point'}, permit, seen.version, miss.binding.bindingId), /DENIED|STALE/);
    assert.equal(miss.calls.length, 1);
    await miss.host.stop();
  }
});
