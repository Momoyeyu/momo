import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
import {test} from 'node:test';
import {NativeControl} from '../src/core/native-control.mjs';

const app = {ownerPid:37, windowId:40, path:'/Applications/Example.app', bundleId:'fixture.app',
  bounds:{x:-400,y:100,width:320,height:620}, name:'Example', title:'PRIVATE'};
const permit = {expiresAt: Date.now()+90000};
const selection = {foreground:true, blocked:['private.app']};
const bind = {...selection, windowId:40, ownerPid:37, permissions:['observe'], permit, path:app.path, bundleId:app.bundleId};
function mock(t, response={}) {
  const calls=[];
  const host = new NativeControl(()=>{}, async cmd => {
    calls.push(cmd);
    if (cmd.action === 'foreground') return {screenPermission:true, inputPermission:true, foregroundProtocol:1,
      observationProtocol:1, readSessionProtocol:1, inputProtocol:1, controlProtocol:1,
      bogus:'PRIVATE', targets:[app], ...response};
    if (cmd.action === 'observe') {
      if (cmd.output) writeFileSync(cmd.output,'pixels');
      return {bounds:app.bounds,geometry:'two',signature:{w:640,h:1240},view:cmd.view};
    }
    throw Error('unexpected operation');
  });
  t.after(() => host.stop());
  return {calls,host};
}

test('current window uses a dedicated read with no broad listing, title or input capabilities', async t => {
  const {calls,host}=mock(t);
  const inventory = await host.targets(selection);
  assert.deepEqual(calls[0], {action:'foreground', ...selection});
  assert.ok(!JSON.stringify(inventory).includes('PRIVATE'));
  assert.equal(inventory.inputProtocol, undefined);
  const binding = await host.start(bind);
  assert.equal(binding.foregroundProtocol,1);
  assert.equal(binding.controlProtocol,undefined);
  assert.ok(!JSON.stringify(binding).includes('PRIVATE'));
  assert.deepEqual(calls[1], {action:'foreground', ...selection,windowId:40,ownerPid:37});
  const view = await host.observe(permit,binding.bindingId,{view:'overview', foreground:false});
  assert.equal(calls[2].foreground,true);
  assert.equal(calls[2].blocked,undefined);
  await assert.rejects(host.action({action:'focus'}, permit,view.version,binding.bindingId),/ACTION_DENIED/);
  assert.equal(calls.length,3);
  await host.observe(permit,binding.bindingId,{view:'status'});
  assert.equal(calls[3].foreground,true);
  assert.equal(calls[3].readFocus,false);
});

test('a current-window flag or blocklist in a model command never selects a new window',async t=>{
  const {calls,host}=mock(t);
  const binding=await host.start(bind);
  await host.observe(permit,binding.bindingId,{view:'overview',windowId:2,ownerPid:3,blocked:[],foreground:false});
  assert.equal(calls.at(-1).windowId,40);
  assert.equal(calls.at(-1).ownerPid,37);
  assert.equal(calls.at(-1).foreground,true);
});

test('mixed selectors, invalid exclusions and input requests are rejected before discovery',async t=>{
  for (const extra of [{foreground:1},{foreground:false},{purpose:'minecraft'}, {blocked:undefined},
    {blocked:[{}]},{blocked:['../data']},{blocked:[] ,windowId:0},{permissions:['observe','interact']}]) {
    const {calls,host}=mock(t);
    await assert.rejects(host.start({...bind,...extra}));
    assert.equal(calls.length,0);
  }
});

test('legacy, ambiguous, blocked and replaced targets cannot fall back to enumeration',async t=>{
  for (const reply of [{foregroundProtocol:true},{foregroundProtocol:0},{observationProtocol:0},
    {targets:[app,app]},{targets:[{...app,bundleId:'Private.App'}]},
    {targets:[{...app,ownerPid:333}]},{targets:[{...app,path:'/Other.app'}]},
    {inputPermission:false},{screenPermission:false},{targets:[]}]) {
    const {calls,host}=mock(t,reply);
    await assert.rejects(host.start(bind));
    assert.deepEqual(calls.map(c=>c.action),['foreground']);
    assert.equal(host.binding,null);
  }
});
