import {test} from 'node:test';
import assert from 'node:assert/strict';
import {NativeControl} from '../src/core/native-control.mjs';
const target={windowId:1,ownerPid:99,bundleId:'test.app',path:'/Applications/Test.app',bounds:{x:0,y:0,width:100,height:100}};
test('selected identity and fresh observation gate input; stop revokes',async()=>{
 let current={...target};const actions=[];let allowed=true;
 const broker=new NativeControl(()=>{if(!allowed)throw Error('REVOKED');},async input=>{if(input.action==='targets')return {targets:[current]};actions.push(input);return {executed:true};});
 const {bindingId}=await broker.start({...target,permissions:['observe','interact'],permit:{}});
 await assert.rejects(broker.action({action:'click',x:1,y:1},{},0,bindingId),/STALE/);
 broker.version=2;broker.observed=Date.now();
 // Native JSON objects may emit the same rectangle in a different key order.
 current={...target,bounds:{height:100,width:100,y:0,x:0}};
 await broker.action({action:'type',text:'hello'},{},2,bindingId);
 assert.equal(actions[0].ownerPid,99);
 current={...target,bounds:{...target.bounds,x:10}};
 await assert.rejects(broker.action({action:'click',x:1,y:1},{},3,bindingId),/MOVED/);
 current={...target,path:'/Applications/Replaced.app'};
 await assert.rejects(broker.action({action:'click',x:1,y:1},{},3,bindingId),/GONE/);
 await broker.stop();allowed=false;
 await assert.rejects(broker.observe({}),/REVOKED/);
});
test('late start after stop cannot restore a binding',async()=>{
 let release;const broker=new NativeControl(()=>{},()=>new Promise(resolve=>{release=resolve;}));
 const start=broker.start({...target,permissions:['observe'],permit:{}});
 await new Promise(resolve=>setImmediate(resolve));await broker.stop();release({targets:[target]});
 await assert.rejects(start,/REVOKED/);assert.equal(broker.binding,null);
});
test('legacy browser execution is retired and cannot start a Docker process',async()=>{
 const {PluginHost}=await import('../src/core/host.mjs');const host=new PluginHost();const token='native-regression-token'.repeat(3);
 await host.request({v:1,id:'hello',token,method:'hello',params:{coreInstance:'native-test',token}});
 await assert.rejects(host.request({v:1,id:'start',token,method:'browser.start',params:{}}),/existing browser/);
 await assert.rejects(host.request({v:1,id:'action',token,method:'browser.action',params:{}}),/existing browser/);
 assert.equal((await host.request({v:1,id:'stop',token,method:'browser.stop',params:{}})).stopped,true);
 await host.close();
});
test('native installed helper inventories current windows without input', {skip:!process.env.MOMO_NATIVE_CONTROL_EXECUTABLE},async()=>{
 const broker=new NativeControl(()=>{});const result=await broker.targets();
 assert.equal(typeof result.screenPermission,'boolean');assert.equal(typeof result.inputPermission,'boolean');assert.ok(Array.isArray(result.targets));
 for(const item of result.targets){assert.ok(Number.isInteger(item.windowId));assert.equal(typeof item.bundleId,'string');assert.equal(typeof item.path,'string');}
 await broker.stop();
});
test('a delayed old-binding action cannot target a replacement grant',async()=>{
 const calls=[];const broker=new NativeControl(()=>{},async input=>{calls.push(input);return {targets:[target]};});
 const old=await broker.start({...target,permissions:['observe','interact'],permit:{}});
 await broker.stop();const replacement=await broker.start({...target,permissions:['observe','interact'],permit:{}});
 assert.notEqual(old.bindingId,replacement.bindingId);broker.version=1;broker.observed=Date.now();
 const before=calls.length;
 await assert.rejects(broker.action({action:'type',text:'late'},{},1,old.bindingId),/UNAVAILABLE/);
 assert.equal(calls.length,before);await broker.stop();
});

test('native diagnostic allowlist never exposes helper text or paths',async()=>{
 const {nativeErrorCode}=await import('../src/core/native-control.mjs');
 assert.equal(nativeErrorCode(Error('SCREEN_PERMISSION_REQUIRED')),'SCREEN_PERMISSION_REQUIRED');
 assert.equal(nativeErrorCode(Error('STALE_OBSERVATION')),'STALE_OBSERVATION');
 assert.equal(nativeErrorCode(Error('/private/user token=secret')),'NATIVE_UNAVAILABLE');
});

test('desktop pixels do not bind an application or enable input',async()=>{
 const {writeFile}=await import('node:fs/promises');const calls=[];
 const broker=new NativeControl(()=>{},async input=>{calls.push(input.action);await writeFile(input.output,'pixels');return {source:'Desktop'};});
 const result=await broker.screen({},false);
 assert.equal(result.data,Buffer.from('pixels').toString('base64'));
 assert.deepEqual(calls,['screen']);assert.equal(broker.binding,null);assert.equal(broker.version,0);
 await assert.rejects(broker.action({action:'click'}, {},0),/ACTION_DENIED/);
});

test('status never allocates a screenshot and only an interact grant permits focused AX facts',async()=>{
 for(const permissions of [['observe'],['observe','interact']]) {
  let reads=0,lookups=0;
  const broker=new NativeControl(()=>{},async input=>{
   if(input.action==='targets'){
    lookups++;
    assert.equal(input.windowId,target.windowId);
    assert.equal(input.ownerPid,target.ownerPid);
    return {targets:[target],observationProtocol:1};
   }
   assert.equal(input.action,'observe');
   assert.equal(input.view,'status');
   assert.equal(input.output,undefined);
   assert.equal(input.previous,undefined);
   assert.equal(input.readFocus,permissions.includes('interact'));
   assert.equal(input.bundleId,target.bundleId);
   assert.equal(input.path,target.path);
   reads++;
   return {bounds:target.bounds,appFrontmost:true,view:'status',geometry:'fixture-display'};
  });
  const {bindingId,observationProtocol}=await broker.start({...target,permissions,permit:{}});
  assert.equal(observationProtocol,1);
  const result=await broker.observe({},bindingId,{view:'status',action:'type',readFocus:true,output:'bad',previous:{}});
  assert.equal(reads,1);
  assert.equal(lookups,1,'a bound read needs no second inventory call');
  assert.equal(result.data,undefined);
  assert.equal(result.geometry,undefined);
  await broker.stop();
 }
});

test('tile signatures stay internal, survive actions only for changes, and reset after window movement',async()=>{
 const {writeFile}=await import('node:fs/promises');
 let current=target;
 const inputs=[];
 const broker=new NativeControl(()=>{},async input=>{
  if(input.action==='targets')return {targets:[current]};
  inputs.push(input);
  if(input.action!=='observe')return {executed:true};
  const result={bounds:current.bounds,geometry:'display1',signature:{tiles:['private']},sourceWidth:200,sourceHeight:200};
  if(input.view==='changes'&&input.previous) {
   // Deliberately write no file. Any read or transfer would fail.
   return {...result,changed:false};
  }
  await writeFile(input.output,'synthetic pixels');
  if(input.view==='region')return {...result,sourceRect:input.region};
  return input.view==='changes'?{...result,view:'overview',baselineReset:true}:result;
 });
 const {bindingId}=await broker.start({...target,permissions:['observe','interact'],permit:{}});
 const first=await broker.observe({},bindingId,{view:'overview',previous:{tiles:['fake']}});
 assert.equal(inputs[0].previous,undefined);
 assert.ok(first.data);
 assert.equal(first.signature,undefined);
 assert.equal(first.geometry,undefined);
 const region={x:20,y:50,width:30,height:40};
 const cropped=await broker.observe({},bindingId,{view:'region',base:first.version,region});
 assert.deepEqual(inputs[1].previous.tiles,['private']);
 assert.deepEqual(cropped.sourceRect,region);
 await broker.action({action:'click',x:2,y:5},{},cropped.version,bindingId);
 assert.equal(inputs[2].expectedGeometry,'display1');
 assert.deepEqual(inputs[2].expectedBounds,current.bounds);
 await assert.rejects(broker.observe({},bindingId,{view:'region',base:cropped.version,region}),/STALE/);
 const same=await broker.observe({},bindingId,{view:'changes',base:cropped.version});
 assert.equal(same.data,undefined);
 assert.equal(same.changed,false);
 current={...target,bounds:{...target.bounds,x:12}};
 await assert.rejects(broker.observe({},bindingId,{view:'region',base:same.version,region}),/STALE/);
 const moved=await broker.observe({},bindingId,{view:'changes',base:same.version});
 assert.equal(moved.baselineReset,true);
 assert.ok(moved.data);
 assert.equal(inputs.at(-1).previous,undefined);
 await broker.stop();
 assert.equal(broker.baseline,null);
});

test('a grant revoked while reading cannot publish a version or repopulate the baseline',async()=>{
 let release,started;
 const entered=new Promise(resolve=>{started=resolve;});
 const broker=new NativeControl(()=>{},async input=>{
  if(input.action==='targets')return {targets:[target]};
  started();
  return new Promise(resolve=>{release=resolve;});
 });
 const {bindingId}=await broker.start({...target,permissions:['observe'],permit:{}});
 const work=broker.observe({},bindingId,{view:'overview'});
 await entered;
 await broker.stop();
 release({bounds:target.bounds,signature:{tiles:['secret']}});
 await assert.rejects(work,/REVOKED/);
 assert.equal(broker.baseline,null);
 assert.equal(broker.version,0);
});

test('retiring a pending read cannot stall a new binding or unlock its own in-flight read', async () => {
 const pending=[];
 const broker=new NativeControl(()=>{},async input=>{
  if(input.action==='targets')return {targets:[target],observationProtocol:1};
  return new Promise(resolve=>pending.push(()=>resolve({view:'status',bounds:target.bounds,geometry:'monitor'})));
 });
 const start=()=>broker.start({...target,permissions:['observe'],permit:{}});
 const read=({bindingId})=>broker.observe({},bindingId,{view:'status'});
 const old=read(await start());
 const replacement=await start();
 const current=read(replacement);
 assert.equal(pending.length,2);
 pending.shift()();
 await assert.rejects(old,/REVOKED/);
 await assert.rejects(read(replacement),/NATIVE_UNAVAILABLE/);
 pending.shift()();
 assert.equal((await current).version,1);
 assert.equal(broker.version,1);
 await broker.stop();
});

test('scoped window reads forward only admitted edge limits and reject misleading unchanged receipts',async()=>{
 const {writeFile}=await import('node:fs/promises');
 const reads=[];
 const broker=new NativeControl(()=>{},async input=>{
  if(input.action==='targets')return {targets:[target],observationProtocol:1};
  reads.push(input);
  const result={bounds:target.bounds,geometry:'display',signature:{tiles:['fixture']}};
  if(input.view==='changes')return {...result,bounds:{...target.bounds,x:45},changed:false};
  await writeFile(input.output,'fixture');
  return result;
 });
 const {bindingId}=await broker.start({...target,permissions:['observe'],permit:{}});
 await broker.observe({},bindingId,{view:'window',maxEdge:512});
 assert.equal(reads[0].maxEdge,512);
 const second=await broker.observe({},bindingId,{view:'window',maxEdge:99999});
 assert.equal(reads[1].maxEdge,undefined);
 await assert.rejects(broker.observe({},bindingId,{view:'changes',base:second.version}),/TARGET_MOVED/);
 await broker.stop();
});

test('an older window helper still returns pixels for the backend to downsize',async()=>{
 const {writeFile}=await import('node:fs/promises');
 const broker=new NativeControl(()=>{},async input=>{
  if(input.action==='targets')return {targets:[target]};
  await writeFile(input.output,'legacy');
  return {bounds:target.bounds};
 });
 const {bindingId,observationProtocol}=await broker.start({...target,permissions:['observe'],permit:{}});
 assert.equal(observationProtocol,0);
 const result=await broker.observe({},bindingId,{view:'overview'});
 assert.equal(result.data,Buffer.from('legacy').toString('base64'));
 await broker.stop();
});


function labelFixture({protocol=1, match='unique', override={}, rectangle={width:512,height:384}}={}) {
  const calls=[];
  const broker=new NativeControl(()=>{},async input=>{
    if(input.action==='targets')return {targets:[target],observationProtocol:1,locateProtocol:protocol};
    assert.equal(input.action,'observe');
    calls.push(input);
    const {writeFile}=await import('node:fs/promises');
    // Only an IHDR stub. The integration suite separately checks Swift and the real decoder.
    const bytes=Buffer.from('89504e470d0a1a0a0000000d494844520000000000000000','hex');
    bytes.writeUInt32BE(rectangle.width,16);
    bytes.writeUInt32BE(rectangle.height,20);
    await writeFile(input.output,bytes);
    const result={view:'locate',match,bounds:target.bounds,geometry:'fixture-display',
      rawText:'PRIVATE',observed:'PRIVATE',query:'PRIVATE',data:'PRIVATE'};
    return match==='unique'?{...result,sourceWidth:2048,sourceHeight:1536,
      sourceRect:{x:300,y:240,width:1024,height:768},labelRect:{x:900,y:480,width:120,height:40},
      signature:{tiles:[]},...override}:result;
  });
  return {calls,broker};
}

test('exact local text search is negotiated, trims inputs and projects only one verified area',async()=>{
  const {broker,calls}=labelFixture();
  const {bindingId,locateProtocol}=await broker.start({...target,permissions:['observe'],permit:{}});
  assert.equal(locateProtocol,1);
  const row=await broker.observe({},bindingId,{view:'locate',query:'  保存  ',output:'ignored',previous:{},readFocus:true});
  assert.equal(row.match,'unique');
  assert.equal(calls[0].query,'保存');
  assert.equal(calls[0].previous,undefined);
  assert.equal(calls[0].readFocus,undefined);
  assert.notEqual(calls[0].output,'ignored');
  assert.ok(row.data && row.labelRect && !row.signature && !JSON.stringify(row).includes('PRIVATE'));
  await assert.rejects(broker.action({action:'click',x:3,y:4},{},row.version,bindingId),/DENIED/);
  await broker.stop();
});

test('an unsupported locator, invalid inputs or a failed match cannot produce click evidence',async()=>{
  for (const protocol of [true,0,null,'1',2]) {
    const {broker,calls}=labelFixture({protocol});
    const {bindingId,locateProtocol}=await broker.start({...target,permissions:['observe'],permit:{}});
    assert.equal(locateProtocol,0);
    await assert.rejects(broker.observe({},bindingId,{view:'locate',query:'Open'}),/DENIED/);
    assert.equal(calls.length,0);
    await broker.stop();
  }
  for (const match of ['missing','ambiguous','unavailable']) {
    const {broker,calls}=labelFixture({match});
    const {bindingId}=await broker.start({...target,permissions:['observe','interact'],permit:{}});
    for (const query of [null,'','\t',0,'a'.repeat(65),'a\n','foo\u200bbar','\u2028','\ud800']) {
      await assert.rejects(broker.observe({},bindingId,{view:'locate',query}),/DENIED/);
    }
    assert.equal(calls.length,0);
    const row=await broker.observe({},bindingId,{view:'locate',query:'Open'});
    assert.equal(row.match,match);
    assert.equal(row.data,undefined);
    assert.equal(broker.baseline,null);
    assert.doesNotMatch(JSON.stringify(row),/PRIVATE/);
    await assert.rejects(broker.action({action:'key',key:'enter'},{},row.version,bindingId),/STALE/);
    await assert.rejects(broker.action({action:'click',x:1,y:1},{},row.version,bindingId),/STALE/);
    assert.equal(calls.length,1);
    await broker.stop();
  }
});

test('refuse a mismatched locate receipt or any unexpected full window data',async()=>{
  for(const options of [
    {rectangle:{width:2048,height:1536}},
    {override:{labelRect:{x:0,y:0,width:8,height:9}}},
    {override:{labelRect:{x:900,y:480,width:120,height:40,raw:'PRIVATE'}}},
    {override:{labelRect:{x:900,y:480,width:120,height:.5}}},
    {override:{view:'overview'}},
    {override:{match:'invalid'}},
    {override:{sourceRect:null}},
    {override:{sourceWidth:300}},
  ]){
    const {broker}=labelFixture(options);
    const {bindingId}=await broker.start({...target,permissions:['observe'],permit:{}});
    await assert.rejects(broker.observe({},bindingId,{view:'locate',query:'Open'}),/CAPTURE_FAILED/);
    assert.equal(broker.version,0);
    await broker.stop();
  }
});
