import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
import {test} from 'node:test';
import {NativeControl, nativeErrorCode} from '../src/core/native-control.mjs';

const target = {windowId:12,ownerPid:34,bundleId:'test.app',path:'/Applications/Fixture.app',
  bounds:{x:-1100,y:-640,width:800,height:600}};
const permit = () => ({expiresAt:Date.now()+4000});
const actions = ['hover','right_click','double_click','drag'];
const command = (action) => ({action, x:72, y:105, ...(action==='drag'&&{toX:128,toY:73})});

async function fixture(t, {protocol={},permissions=['observe','interact'],obs={},effect,actionSpeed}={}) {
  const calls = [];
  const host = new NativeControl(()=>{},async input=>{
    if (input.action==='targets') return {targets:[target],observationProtocol:1,inputProtocol:1,
      pointerProtocol:1,actionSpeedProtocol:1,...protocol};
    calls.push(input);
    if (input.action==='observe') {
      if (input.output) writeFileSync(input.output,'synthetic');
      return {bounds:target.bounds,geometry:'display',signature:{w:1600,h:1200,tiles:['LOCAL']},
        inputProof:{ready:true,activity:'PRIVATE'},...obs};
    }
    if (effect) return effect(input);
    return {executed:true,verified:true,private:'SECRET'};
  });
  t.after(()=>host.stop());
  const binding = await host.start({...target,permissions,permit:permit(),actionSpeed});
  const act = (version,fields) => host.action(fields,permit(),version,binding.bindingId);
  const read = (view='overview',options={}) => host.observe(permit(),binding.bindingId,{view,...options});
  return {host,calls,binding,act,read};
}

for (const action of actions) {
  test(action+' consumes one real projection and strips internal native data',async t=>{
    const {host,calls,binding,read,act} = await fixture(t);
    assert.equal(binding.pointerProtocol,1);
    assert.equal(binding.controlProtocol,undefined);
    const seen=await read();
    assert.doesNotMatch(JSON.stringify(seen),/LOCAL|PRIVATE/);
    const sent=command(action);
    assert.deepEqual(await act(seen.version,sent),{executed:true,verified:false});
    assert.equal(calls[1].inputProof.activity,'PRIVATE');
    assert.deepEqual(calls[1].pointerProof.tiles,['LOCAL']);
    assert.equal(calls[1].inputLease,true);
    assert.equal(calls[1].expectedGeometry,'display');
    assert.equal(calls[1].guideAckProtocol,undefined);
    await assert.rejects(act(seen.version,sent),/STALE/);
    await assert.rejects(act(host.version,sent),/STALE/);
    const status=await read('status');
    await assert.rejects(act(status.version,sent),/STALE/);
    assert.deepEqual(calls.map(c=>c.action),['observe',action,'observe']);
    await host.stop();
    assert.equal(host.canPointer,false);
  });
}

test('no guest or legacy binding can request raw pointer effects',async t=>{
  for(const params of [{permissions:['observe']}, ...[{observationProtocol:0},{inputProtocol:0},
    {pointerProtocol:0},{pointerProtocol:true},{pointerProtocol:'1'},{pointerProtocol:undefined}].map(protocol=>({protocol}))]) {
    const {binding,read,act,calls}=await fixture(t,params);
    assert.equal(binding.pointerProtocol,undefined);
    const row=await read();
    for (const action of actions) await assert.rejects(act(row.version,command(action)),/DENIED/);
    assert.equal(calls.length,1);
  }
});

test('no pointer action can escape the published crop or smuggle effects',async t=>{
  const {calls,read,act}=await fixture(t,{obs:{sourceRect:{x:128,y:128,width:512,height:240},changed:true}});
  const row=await read('changes');
  const deny=async args=>assert.rejects(act(row.version,args),/DENIED|STALE|COORDINATE/);
  for(const name of [...actions,'mouseDown','mouseUp','moveBy','triple_click','doubleClick']) {
    const args=command(name);
    if (!actions.includes(name)) {await deny(args);continue;}
    for(const key of ['button','duration','events','actionSpeed','width','key','query','pointerProof','text','modifiers']) {
      await deny({...args,[key]:1});
    }
    for(const axis of name==='drag'?['x','y','toX','toY']:['x','y']) {
      for(const value of [true,-1,NaN,Infinity,'60',null,63.99,axis.endsWith('X')||axis==='x'?320:184]) {
        await deny({...args,[axis]:value});
      }
      const copy={...args};delete copy[axis];await deny(copy);
    }
  }
  await deny({...command('drag'),toX:73,toY:105});
  assert.equal(calls.length,1);
  assert.deepEqual(await act(row.version,command('drag')),{executed:true,verified:false});
});

test('horizontal scrolling never falls back to vertical, skips a lease, or borrows a stale crop',async t=>{
  const scroll = {action:'scroll',x:45,y:30,delta:-320,axis:'horizontal'};
  for(const caps of [{},{horizontalScrollProtocol:0},{horizontalScrollProtocol:'1'},
    {horizontalScrollProtocol:true},{horizontalScrollProtocol:1,inputProtocol:0}]) {
    const {read,act,binding,calls}=await fixture(t,{protocol:caps});
    assert.equal(binding.horizontalScrollProtocol,undefined);
    const row=await read();
    await assert.rejects(act(row.version,scroll),/ACTION_DENIED/);
    assert.deepEqual(calls.map(c=>c.action),['observe']);
  }
  const {host,read,act,binding,calls}=await fixture(t,{protocol:{horizontalScrollProtocol:1},
    obs:{sourceRect:{x:50,y:30,width:110,height:120},changed:true}});
  assert.equal(binding.horizontalScrollProtocol,1);
  const row=await read('changes');
  for(const invalid of [{axis:null},{axis:'x'},{axis:0},{axis:true},{axis:['horizontal']},
      {delta:0},{delta:769},{delta:false},{delta:1.5},{deltaX:10},{momentum:true},{action:'scroll_horizontal'}]) {
    await assert.rejects(act(row.version,{...scroll,...invalid}),/INVALID_SCROLL|ACTION_DENIED/);
  }
  await assert.rejects(act(row.version,{...scroll,x:80}),/INVALID_COORDINATE/);
  await act(row.version,scroll);
  assert.equal(calls[1].action,'scroll_horizontal');
  assert.equal(calls[1].delta,-320);
  assert.equal(calls[1].inputLease,true);
  assert.ok(calls[1].pointerProof);
  assert.equal(calls[1].inputProof.activity,'PRIVATE');
  await assert.rejects(act(row.version,scroll),/STALE/);
  await act((await read()).version,{...scroll,axis:'vertical'});
  assert.deepEqual(calls.map(c=>c.action),['observe','scroll_horizontal','observe','scroll']);
  await host.stop();
  assert.equal(host.canHorizontalScroll,false);
});

for (const action of ['click','scroll']) {
  test(action+' checks the delivered change crop even with a full bitmap baseline',async t=>{
    const sourceRect={x:576,y:64,width:256,height:256};
    const {read,act,calls}=await fixture(t,{obs:{sourceRect,changed:true}});
    // Nonzero screen origin, 2x scale, exclusive right and bottom edges.
    const make=(x,y)=>({action,x,y,...(action==='scroll'&&{delta:32})});
    for(const [x,y] of [[287.5,105],[416,105],[350,31.5],[350,160],[30,30],['350',105],[320,null]]) {
      const row=await read('changes');
      await assert.rejects(act(row.version,make(x,y)),/INVALID_COORDINATE/);
    }
    assert.equal(calls.filter(item=>item.action===action).length,0);
    for (const [x,y] of [[288,32],[415.5,159.5]]) {
      const row=await read('changes');
      await act(row.version,make(x,y));
      assert.equal(calls.at(-1).action,action);
      assert.deepEqual(calls.at(-1).pointerProof.tiles,['LOCAL']);
    }
  });
}

test('a mismatched crop or a malformed proof never reaches a pointer action',async t=>{
  const area={x:576,y:64,width:256,height:256};
  for (const patch of [{crop:{...area,x:575}},{crop:null},{w:0},{h:'1200'}]) {
    const {read,act,calls}=await fixture(t,{obs:{sourceRect:area,changed:true,
      signature:{w:1600,h:1200,tiles:['LOCAL'],...patch}}});
    const row=await read('changes');
    await assert.rejects(act(row.version,{action:'click',x:350,y:105}),/STALE_OBSERVATION/);
    assert.equal(calls.length,1);
  }
});

test('drag bounds are physical lengths in logical points in any direction',async t=>{
  const {read,act}=await fixture(t);
  for(const dx of [5.999,6,480,480.001]) {
    for(const direction of [1,-1]) {
      const x=direction===1?16:600;
      const args={action:'drag',x,y:44,toX:x+direction*dx,toY:44};
      const result=act((await read()).version,args);
      if(dx<6||dx>480)await assert.rejects(result,/COORDINATE/);
      else assert.equal((await result).executed,true);
    }
  }
});

test('interrupted or unconfirmed gestures never release a reusable image token',async t=>{
  assert.equal(nativeErrorCode(Error('POINTER_INTERRUPTED')),'POINTER_INTERRUPTED');
  for (const reply of [null,{}, {executed:1}, {executed:false,verified:true}, {indicated:true}]) {
    const {calls,read,act}=await fixture(t,{effect:()=>{
      if (reply===null) throw Error('POINTER_INTERRUPTED');
      return reply;
    }});
    const row=await read();
    await assert.rejects(act(row.version,command('drag')),/POINTER_INTERRUPTED|NATIVE_HELPER_FAILED/);
    await assert.rejects(act(row.version,command('drag')),/STALE/);
    assert.equal(calls.length,2);
  }
});

test('only a local binding selects speed, never a model action or observation',async t=>{
  for(const speed of [undefined,'balanced','deliberate','fast']) {
    const {read,act,calls,binding,host} = await fixture(t,{actionSpeed:speed});
    assert.equal('actionSpeed' in binding,false);
    for(const fields of [...actions.map(command),{action:'click',x:120,y:80},{action:'type',text:'レイヤー 1'}]) {
      const row = await read('overview',{actionSpeed:'fast'});
      assert.equal('actionSpeed' in calls.at(-1),false);
      assert.equal('actionSpeed' in row,false);
      await assert.rejects(act(row.version,{...fields,actionSpeed:'fast'}),/DENIED/);
      await act(row.version,fields);
      assert.equal(calls.at(-1).actionSpeed,speed??'balanced');
      assert.equal('motionBounds' in calls.at(-1),fields.action==='hover');
    }
    await host.stop();
    assert.equal(host.actionSpeed,undefined);
  }
  for (const bad of [null,0,true,{},'FAST','other']) {
    await assert.rejects(fixture(t,{actionSpeed:bad}),/INVALID_SCOPE/);
  }
});

test('only the host may choose a hover route within the latest projected crop',async t=>{
  const sourceRect={x:128,y:128,width:512,height:240};
  const {read,act,calls} = await fixture(t,{obs:{sourceRect},actionSpeed:'deliberate'});
  const seen=await read();
  await assert.rejects(act(seen.version,{...command('hover'),motionBounds:target.bounds}),/DENIED/);
  await act(seen.version,command('hover'));
  assert.deepEqual(calls.at(-1).motionBounds,{x:64,y:64,width:256,height:120});
});

test('old helpers receive no new settings or motion hints',async t=>{
  for (const version of [undefined,true,2,'1']) {
    const {read,act,calls}=await fixture(t,{protocol:{actionSpeedProtocol:version},actionSpeed:'deliberate'});
    const seen=await read();
    await act(seen.version,command('hover'));
    assert.equal('actionSpeed' in calls.at(-1),false);
    assert.equal('motionBounds' in calls.at(-1),false);
  }
});
