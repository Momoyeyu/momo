import {test} from 'node:test';
import assert from 'node:assert/strict';
import {writeFile, mkdtemp, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {NativeControl,nativeErrorCode} from '../src/core/native-control.mjs';

const purpose='minecraft';
const target={windowId:9, ownerPid:13, name:'java', title:'Minecraft 26.3 - Singleplayer',
  path:'/private/fixture/bin/java', bundleId:'dev.momo.minecraft.java',gameInstance:Buffer.alloc(32,1).toString('base64'),
  bounds:{x:12,y:22,width:900,height:560}};
const evidence={gameHudVisible:true,gameCursorCentered:true,gameInputIdle:true,appFrontmost:true};
const pulse={action:'game',movement:'left',jump:false,dx:10,dy:-10,durationMs:280};
const params={...target,purpose,permissions:['observe','interact'],permit:{}};

function fixture(){
  const log=[];
  const state={target,ready:evidence,protocol:1,permitted:true,success:true};
  const broker=new NativeControl(()=>{if(!state.permitted) throw Error('REVOKED');},async input=>{
    log.push(input);
    if(input.action==='targets')return {observationProtocol:1,gameInputProtocol:state.protocol,targets:[state.target]};
    if(input.action==='observe'){
      const result={...state.ready,bounds:target.bounds,geometry:'test-stamp',view:input.view,
        sourceWidth:1800,sourceHeight:1120,signature:{test:true}};
      if(input.output)await writeFile(input.output,Buffer.of(1,2,3));
      if(input.view==='region')result.sourceRect=input.region;
      return result;
    }
    if(state.interrupt) throw Error('GAME_INPUT_INTERRUPTED');
    return {executed:state.success,privateDetail:'never projected'};
  });
  return {broker,log,state};
}

test('game scopes require an exact target stamp and a capable helper, and cannot leak into plain CU', async()=>{
  const {broker,log,state}=fixture();
  await assert.rejects(broker.targets({purpose:'other'}),/INVALID_SCOPE/);
  assert.deepEqual(log,[]);
  await assert.rejects(broker.start({...params,purpose:undefined}),/INVALID_SCOPE/);
  state.protocol=0;
  await assert.rejects(broker.start(params),/INVALID_SCOPE/);
  state.protocol=1;
  await assert.rejects(broker.start({...params,gameInstance:undefined}),/APP_IDENTITY_CHANGED/);
  await assert.rejects(broker.start({...params,gameInstance:'fake'}),/APP_IDENTITY_CHANGED/);
  const {gameInstance,...app}=target;
  state.target=app;
  const {bindingId}=await broker.start({...app,permissions:params.permissions});
  await broker.observe({},bindingId);
  for(const input of [pulse,{action:'key',key:'enter',purpose},{action:'focus',gameInstance}])
    await assert.rejects(broker.action(input,{},broker.version,bindingId),/ACTION_DENIED/);
  await broker.stop();
});

test('one fresh, complete, active window permits just one bounded pulse with effect verification left to the next read',async()=>{
  const {broker,log}=fixture();
  const start=await broker.start(params);
  assert.deepEqual(Object.keys(start).sort(),['active','bindingId','gameInputProtocol','observationProtocol']);
  const {bindingId}=start;
  await assert.rejects(broker.action(pulse,{},0,bindingId),/STALE/);
  const view=await broker.observe({},bindingId,{view:'overview',purpose:'other',gameInstance:'foreign'});
  assert.equal(view.geometry,undefined);
  assert.equal(view.signature,undefined);
  assert.equal(log.at(-1).purpose,purpose);
  assert.equal(log.at(-1).gameInstance,target.gameInstance);
  for(const command of [{action:'type',text:'w'},{action:'click',x:10,y:20},{action:'focus'},
    {action:'key',key:'enter'},...[
      {durationMs:901},{durationMs:79},{movement:'sprint'},{dx:241},{dy:-121},{jump:'false'},
      {dx:0.5},{text:'/command'},{expectedBounds:target.bounds},{purpose},{gameInstance:target.gameInstance},
      {movement:'none',dx:0,dy:0}
    ].map(row=>({...pulse,...row}))]){
    await assert.rejects(broker.action(command,{},view.version,bindingId),/ACTION_DENIED/);
  }
  assert.equal(log.filter(row=>row.action==='game').length,0);
  assert.deepEqual(await broker.action(pulse,{},view.version,bindingId),{executed:true,version:view.version+1});
  assert.deepEqual(log.at(-1),{...pulse,windowId:target.windowId,ownerPid:target.ownerPid,
    purpose,gameInstance:target.gameInstance,bundleId:target.bundleId,path:target.path,
    expectedBounds:target.bounds,expectedGeometry:'test-stamp'});
  await assert.rejects(broker.action(pulse,{},broker.version,bindingId),/STALE/);
  assert.equal(log.filter(row=>row.action==='game').length,1);
  await broker.stop();
});

test('missing HUD, background, idle or cursor evidence, text-only and detail reads cannot arm movement',async()=>{
  const {state,broker,log}=fixture();
  const {bindingId}=await broker.start(params);
  const read=options=>broker.observe({},bindingId,options);
  const denied=()=>assert.rejects(broker.action(pulse,{},broker.version,bindingId),/STALE/);
  for(const key in evidence){
    for(const value of [false,undefined,1]){
      state.ready={...evidence,[key]:value};
      await read({view:'window'}); await denied();
    }
  }
  state.ready=evidence;
  for(const view of ['changes','region','status']){
    const {version}=await read({view:'overview'});
    await read({view,base:version,region:{x:4,y:4,width:20,height:20}});
    await denied();
  }
  await read({view:'window'});
  await assert.rejects(read({view:'locate',query:'label'}),/ACTION_DENIED/);
  await denied();
  assert.equal(log.filter(row=>row.action==='game').length,0);
  await broker.stop();
});

test('stale identity, stop, missing grant and interrupted input cannot redispatch an earlier move',async()=>{
  const {state,broker,log}=fixture();
  const readOnly=await broker.start({...params,permissions:['observe']});
  await broker.observe({},readOnly.bindingId);
  await assert.rejects(broker.action(pulse,{},broker.version,readOnly.bindingId),/ACTION_DENIED/);
  const {bindingId}=await broker.start(params);
  await broker.observe({},bindingId);
  const act=()=>broker.action(pulse,{},broker.version,bindingId);
  state.target={...target,gameInstance:Buffer.alloc(32,2).toString('base64')};
  await assert.rejects(act(),/APP_IDENTITY_CHANGED/);
  state.target=target;
  await assert.rejects(act(),/STALE/);
  for(const interrupt of [true,false]){
    await broker.observe({},bindingId);
    state.interrupt=interrupt;state.success=false;
    await assert.rejects(act(),/GAME_INPUT_INTERRUPTED/);
    await assert.rejects(act(),/STALE/);
  }
  assert.equal(log.filter(row=>row.action==='game').length,2);
  assert.equal(nativeErrorCode(Error('GAME_CURSOR_UNLOCKED')),'GAME_CURSOR_UNLOCKED');
  await broker.stop();await assert.rejects(act(),/ACTION_DENIED/);
});

test('stop signals a running pulse via EOF and waits for the helper to release keys',async t=>{
  if(process.platform==='win32')return t.skip('POSIX executable fixture');
  const root=await mkdtemp(join(tmpdir(),'momo-game-stop-'));
  const helper=join(root,'mock');
  const prior=process.env.MOMO_NATIVE_CONTROL_EXECUTABLE;
  t.after(async()=>{
    if(prior===undefined)delete process.env.MOMO_NATIVE_CONTROL_EXECUTABLE;
    else process.env.MOMO_NATIVE_CONTROL_EXECUTABLE=prior;
    await rm(root,{recursive:true,force:true});
  });
  await writeFile(helper,'#!/bin/sh\nread -r request\ncat >/dev/null\necho \'{"error":"GAME_INPUT_INTERRUPTED"}\'\n',{mode:0o700});
  process.env.MOMO_NATIVE_CONTROL_EXECUTABLE=helper;
  const broker=new NativeControl(()=>{});
  const result=assert.rejects(broker.invoke(pulse),/GAME_INPUT_INTERRUPTED/);
  assert.equal(broker.pulses.size,1);
  await broker.stop();await result;
  assert.equal(broker.pulses.size,0);
  assert.equal(broker.children.size,0);
});

test('only a game interaction grant can wait for a handoff before a single overview',async()=>{
  const {broker,log,state}=fixture();
  const handoff={view:'overview',waitForGame:true};
  const readOnly=await broker.start({...params,permissions:['observe']});
  await assert.rejects(broker.observe({},readOnly.bindingId,handoff),/ACTION_DENIED/);
  const {bindingId}=await broker.start(params);
  for(const view of ['status','changes','region','window'])
    await assert.rejects(broker.observe({},bindingId,{...handoff,view}),/ACTION_DENIED/);
  await assert.rejects(broker.observe({},bindingId,{...handoff,waitForGame:'yes'}),/ACTION_DENIED/);
  assert.equal(log.filter(r=>r.action==='observe').length,0);
  state.ready={...evidence,appFrontmost:false};
  const frame=await broker.observe({},bindingId,handoff);
  assert.equal(log.at(-1).waitForGame,true);
  assert.equal(log.filter(r=>r.action==='observe').length,1);
  assert.equal(frame.appFrontmost,false);
  await assert.rejects(broker.action(pulse,{},frame.version,bindingId),/STALE/);
  state.ready=evidence;
  const next=await broker.observe({},bindingId,handoff);
  assert.deepEqual(await broker.action(pulse,{},next.version,bindingId),{executed:true,version:next.version+1});
  await broker.observe({},bindingId,{view:'overview'});
  assert.equal('waitForGame' in log.at(-1),false);
  const {gameInstance,...app}=target;
  state.target=app;
  const regular=await broker.start({...app,permissions:params.permissions});
  await assert.rejects(broker.observe({},regular.bindingId,handoff),/ACTION_DENIED/);
  await broker.stop();
});
