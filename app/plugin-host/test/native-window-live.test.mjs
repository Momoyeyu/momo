import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
import {test} from 'node:test';
import {NativeControl} from '../src/core/native-control.mjs';

const target = {
  bundleId:'fixture.app', path:'/Applications/Fixture.app', windowId:9, ownerPid:123,
  bounds:{x:-80, y:20, width:600, height:400},
};
const id = 'a'.repeat(32);
const permit = () => ({expiresAt:Date.now()+4000});

async function select(t, {live=true, protocol={}, capture, interact=false, confirm=()=>({current:true})}={}) {
  const inputs = [];
  const host = new NativeControl(() => {}, async input => {
    if (input.action === 'targets') return {
      targets:[target], observationProtocol:1, readSessionProtocol:1, liveWindowProtocol:1, inputProtocol:1,
      ...protocol,
    };
    inputs.push(input);
    if (input.action === 'confirm_live') return confirm(input);
    if (input.action !== 'observe') return {executed:true};
    if (input.output) writeFileSync(input.output,'fixture');
    if (capture) await capture();
    return {view:input.view, bounds:target.bounds, geometry:'display',inputProof:{ready:true},
      signature:{w:1200,h:800,tiles:['SYNTHETIC']}, sourceWidth:1200, sourceHeight:800};
  });
  t.after(() => host.stop());
  const permissions = interact ? ['observe','interact'] : ['observe'];
  const binding = await host.start({...target, permit:permit(), permissions, liveWindow:live});
  const read = (view='overview', readId=id, authorization=permit()) =>
    host.observe(authorization,binding.bindingId,{view},readId);
  return {host, inputs, binding, read};
}

test('a stop between live frames fences the next input, mode switch and desktop capture', async t => {
  for (const path of ['key','type','click','status','screen']) {
    const {host, inputs, binding, read} = await select(t,{interact:true, confirm() { throw Error('REVOKED'); }});
    const seen = await read();
    const command = {key:{action:'key',key:'enter'},type:{action:'type',text:'sample'},
      click:{action:'click',x:23,y:43}}[path];
    const attempt = () => path==='status' ? read('status') : path==='screen' ? host.screen(permit()) :
      host.action(command, permit(), seen.version, binding.bindingId);
    await assert.rejects(attempt(), /USER_TAKEOVER/);
    await assert.rejects(read(), /USER_TAKEOVER/);
    assert.deepEqual(inputs.map(i=>i.action), ['observe','confirm_live']);
    assert.deepEqual(inputs[1], {action:'confirm_live'});
    assert.equal(host.inputProof, null);
  }
});

test('a pending live check cannot approve input on a replacement binding', async t => {
  const checking = Promise.withResolvers(), answer = Promise.withResolvers();
  const {host, inputs, binding, read} = await select(t,{interact:true, confirm() {
    checking.resolve(); return answer.promise;
  }});
  const seen = await read();
  const pending = host.action({action:'key',key:'tab'}, permit(), seen.version, binding.bindingId);
  await checking.promise;
  const replacement = await host.start({...target,permit:permit(),permissions:['observe','interact'],liveWindow:true});
  answer.resolve({current:true});
  await assert.rejects(pending, /REVOKED/);
  assert.deepEqual(inputs.map(i=>i.action), ['observe','confirm_live']);
  assert.equal(host.binding.bindingId,replacement.bindingId);
  assert.equal(host.liveHandoff,false);
});

test('a reservation cannot outlive its permit while checking or take data from the check',async t=>{
  for (const answer of [true, {}, {current:1}, {current:true,version:2}, {current:true}]) {
    let authorized=true;
    const {host, inputs, binding, read} = await select(t,{interact:true,confirm(){
      authorized=false;
      return answer;
    }});
    const seen=await read();
    host.checkPermit=()=>{if(!authorized)throw Error('STALE_PERMIT');};
    const expected=answer?.current===true && Object.keys(answer).length===1 ? /STALE_PERMIT/ : /USER_TAKEOVER/;
    await assert.rejects(host.action({action:'key',key:'tab'}, permit(), seen.version, binding.bindingId),expected);
    assert.deepEqual(inputs.map(i=>i.action), ['observe','confirm_live']);
  }
});

test('a lost read channel withdraws only its own outstanding input lease',async t=>{
  const {host, binding, read}=await select(t,{interact:true});
  const seen=await read();
  const current=host.binding;
  const reader=host.reader={async close(){}};
  const entered=Promise.withResolvers(), closed=Promise.withResolvers();
  const pulse={stdin:{writableEnded:false,end(){this.writableEnded=true;closed.resolve();}}};
  const invoke=host.invoke.bind(host);
  host.invoke=async input=>{
    if(input.action!=='key')return invoke(input);
    host.pulses.add(pulse);
    entered.resolve();
    await closed.promise;
    host.pulses.delete(pulse);
    throw Error('REVOKED');
  };
  const pending=host.action({action:'key',key:'enter'},permit(),seen.version,binding.bindingId);
  await entered.promise;
  host.loseLive({},reader);
  host.loseLive(current,{});
  assert.equal(pulse.stdin.writableEnded,false);
  host.loseLive(current,reader);
  assert.equal(pulse.stdin.writableEnded,true);
  await assert.rejects(pending,/USER_TAKEOVER/);
  await assert.rejects(read(),/USER_TAKEOVER/);
});

test('a clean feed expiry accepts the one-shot input check without sending pixels or reusing it', async t => {
  const {host, inputs, binding, read} = await select(t,{interact:true});
  const seen = await read();
  const press = () => host.action({action:'key',key:'tab'}, permit(), seen.version, binding.bindingId);
  assert.equal((await press()).executed,true);
  await assert.rejects(press(), /STALE_OBSERVATION/);
  assert.deepEqual(inputs.map(i=>i.action), ['observe','confirm_live','key']);
  assert.deepEqual(inputs[1], {action:'confirm_live'});
});

test('only the current, negotiated, explicitly opted-in window can stream', async t => {
  for (const live of [false, true, 1, 'true']) {
    for (const session of [1, 0]) {
      for (const version of [1, 2, true, '1', null]) {
        const {binding, read, inputs} = await select(t,{live,
          protocol:{readSessionProtocol:session,liveWindowProtocol:version}});
        const enabled = live === true && session === 1 && version === 1;
        assert.equal(binding.liveWindowProtocol === 1, enabled);
        const outcome = await read();
        assert.equal(inputs[0].liveWindow === true, enabled);
        assert.equal(Object.hasOwn(inputs[0],'liveUntil'), enabled);
        assert.ok(!JSON.stringify(outcome).includes(id));
      }
    }
  }
});

test('no command field, stale lease or unsigned owner can opt in', async t => {
  const {host, binding, inputs, read} = await select(t);
  await host.observe(permit(),binding.bindingId,
    {view:'overview',liveWindow:true,liveReadId:id,liveUntil:Number.MAX_SAFE_INTEGER});
  for (const wrong of [undefined, false, {}, 1234, '', 'a'.repeat(31), 'x'.repeat(32)]) {
    await host.observe(permit(),binding.bindingId,{view:'overview'},wrong);
  }
  assert.ok(inputs.every(input => !('liveWindow' in input || 'liveUntil' in input)));
  const count = inputs.length;
  for (const expiresAt of [Date.now()-1,0,NaN,Infinity,undefined,'4000']) {
    await assert.rejects(read('overview',id,{expiresAt}), /STALE_PERMIT/);
  }
  assert.equal(inputs.length,count);
});

test('host caps the native stream at the shorter of two seconds and the existing permit', async t => {
  const {read, inputs} = await select(t);
  for (const duration of [1200,4000]) {
    const start = Date.now();
    const expiresAt = start + duration;
    await read('window', id, {expiresAt});
    const frame = inputs.at(-1);
    assert.equal(frame.liveWindow, true);
    assert.ok(frame.liveUntil > start);
    assert.ok(frame.liveUntil <= Math.min(expiresAt, Date.now()+2000));
    if (duration < 2000) assert.equal(frame.liveUntil, expiresAt);
    assert.ok(!('liveReadId' in frame));
  }
  await read('status');
  assert.ok(!('liveWindow' in inputs.at(-1)));
});

test('a late end only retires the matching window and read session, never the next one', async t => {
  const {host, read, binding} = await select(t);
  let closed = 0;
  const reader = {async close(){closed++;}};
  await read();
  host.reader = reader;
  await host.finishReads('old-binding',id);
  await host.finishReads(binding.bindingId,'b'.repeat(32));
  assert.equal(closed,0);
  await host.finishReads(binding.bindingId,id);
  assert.equal(closed,1);
  assert.ok(!host.reader);
  assert.equal(host.binding.bindingId,binding.bindingId);
  await read('overview','b'.repeat(32));
  host.reader = reader;
  await host.finishReads(binding.bindingId,id);
  assert.equal(closed,1);
  await host.stop();
  assert.equal(closed,2);
});

test('ending a read in flight drops the late reply and never publishes an input version', async t => {
  const started = Promise.withResolvers(), resume = Promise.withResolvers();
  const {host, binding, read} = await select(t,{capture:async () => {started.resolve();await resume.promise;}});
  const before = host.version;
  const pending = read();
  await started.promise;
  await host.finishReads(binding.bindingId, id);
  resume.resolve();
  await assert.rejects(pending, /REVOKED/);
  assert.equal(host.version,before);
  assert.equal(host.observed,0);
});

test('one explicitly negotiated change wait uses the current baseline and cannot be a new grant', async t => {
  const {host, inputs, binding, read}=await select(t,{protocol:{changeWaitProtocol:1}});
  assert.equal(binding.changeWaitProtocol,1);
  const frame=await read();
  const watch=(view,waitMs,base=frame.version,owner=id)=>
    host.observe(permit(),binding.bindingId,{view,waitMs,base},owner);
  for(const view of ['window','overview','region','status','control','locate'])
    await assert.rejects(watch(view,500),/ACTION_DENIED/);
  for(const ms of [0,-1,49,1001,125.1,true,null,'500',Number.NaN])
    await assert.rejects(watch('changes',ms),/ACTION_DENIED/);
  await assert.rejects(watch('changes',500,frame.version,''),/ACTION_DENIED/);
  assert.equal(inputs.length,1);
  await watch('changes',500);
  assert.equal(inputs[1].liveWindow,true);
  assert.equal(inputs[1].waitMs,500);
  assert.equal(inputs[0].previous,undefined);
  assert.deepEqual(inputs[1].previous,{w:1200,h:800,tiles:['SYNTHETIC']});
  await assert.rejects(watch('changes',500,frame.version),/STALE_OBSERVATION/);
  assert.equal(inputs.length,2);
});

test('a live helper without change waits never receives timing fields',async t=>{
  const {host,binding,read}=await select(t);
  const frame=await read();
  await assert.rejects(host.observe(permit(),binding.bindingId,
    {view:'changes',base:frame.version,waitMs:500},id),/ACTION_DENIED/);
});
