import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import {existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {once} from 'node:events';
import {NativeControl, nativeErrorCode} from '../src/core/native-control.mjs';

const target = {windowId: 2, ownerPid: 3, bundleId: 'dev.test', path: '/synthetic',
  bounds: {x:0,y:0,width:700,height:400}};
const permit = () => ({expiresAt:Date.now()+4000});
const proof = {ready:true,activity:'LOCAL-COUNTERS',context:'LOCAL-TITLE',focus:'LOCAL-FOCUS',moves:0};

test('reverse focus traversal uses one guarded key, never arbitrary chords or persistent modifiers', async t => {
  const calls=[];
  const host = new NativeControl(()=>{}, async input => {
    if(input.action==='targets') return {targets:[target],observationProtocol:1,inputProtocol:1};
    if(input.action==='observe') return {bounds:target.bounds,geometry:'monitor',inputProof:proof};
    calls.push(input);
    return {executed:true};
  });
  t.after(()=>host.stop());
  const {bindingId}=await host.start({...target,permissions:['observe','interact'],permit:permit()});
  const read=()=>host.observe(permit(),bindingId,{view:'status'});
  const seen=await read();
  const act=(key,extra={})=>host.action({action:'key',key,...extra},permit(),seen.version,bindingId);
  for(const name of ['shift','shift+tab','ShiftTab','cmd+enter','space','tab ','__proto__',48,['tab']])
    await assert.rejects(act(name),/ACTION_DENIED/);
  for(const field of ['modifiers','flags','hold','keyDown','durationMs','approval'])
    await assert.rejects(act('shiftTab',{[field]:true}),/ACTION_DENIED/);
  assert.equal(calls.length,0);
  await act('shiftTab');
  await assert.rejects(act('shiftTab'),/STALE_OBSERVATION/);
  assert.equal(calls.length,1);
  assert.equal(calls[0].key,'shiftTab');
  assert.equal(calls[0].inputLease,true);
  assert.deepEqual(calls[0].inputProof,proof);
  for(const name of ['enter','tab','escape','backspace','delete','left','right','up','down','home',
                     'end','pageUp','pageDown','address','back','forward','reload']) {
    await host.action({action:'key',key:name},permit(),(await read()).version,bindingId);
    assert.equal(calls.at(-1).key,name);
  }
});

test('private proof is scoped to the latest read, even for key input after an uncertain result', async () => {
  const calls = [];
  let next = proof;
  const host = new NativeControl(()=>{}, async input => {
    calls.push(input);
    if (input.action==='targets') return {targets:[target],observationProtocol:1,inputProtocol:1};
    if (input.action==='observe') return {bounds:target.bounds,geometry:'monitor',inputProof:next};
    throw Error('EVENT_FAILED');
  });
  const {bindingId} = await host.start({...target,permissions:['observe','interact'],permit:permit()});
  const read = () => host.observe(permit(),bindingId,{view:'status'});
  const act = (version, extra={}) => host.action({action:'key',key:'tab',...extra},permit(),version,bindingId);
  const row = await read();
  assert.doesNotMatch(JSON.stringify(row), /LOCAL|inputProof/);
  assert.equal(calls[1].guardInput,true);
  await assert.rejects(act(row.version,{inputProof:proof}),/ACTION_DENIED/);
  await assert.rejects(act(row.version),/EVENT_FAILED/);
  assert.equal(calls.length,3,'an admitted input needs no second window enumeration');
  assert.deepEqual(calls[2].inputProof,proof);
  assert.equal(calls[2].inputLease,true);
  await assert.rejects(act(row.version),/STALE/);
  next = {ready:false};
  await assert.rejects(act((await read()).version),/USER_TAKEOVER/);
  next = undefined;
  await assert.rejects(act((await read()).version),/STALE/);
  await host.stop();
  assert.equal(calls.filter(item=>item.action==='key').length,1);
  assert.equal(host.inputProof,null);
  for (const code of ['USER_TAKEOVER','FOCUS_CHANGED']) assert.equal(nativeErrorCode(Error(code)),code);
});

test('only an actual input enables a bounded wait for window changes', async t => {
  const calls=[];
  const host=new NativeControl(()=>{},async input=>{
    if (input.action==='targets') return {targets:[target],observationProtocol:1,inputProtocol:1};
    calls.push(input);
    const base={bounds:target.bounds,geometry:'monitor',inputProof:proof,signature:{tiles:['secret']}};
    if (input.action==='observe') {
      if (input.view==='changes') return {...base,changed:false};
      writeFileSync(input.output,'fixture');
      return base;
    }
    return {executed:true};
  });
  t.after(()=>host.stop());
  const {bindingId}=await host.start({...target,permissions:['observe','interact'],permit:permit()});
  const read=opts=>host.observe(permit(),bindingId,opts);
  const initial=await read({view:'overview'});
  const baseline=await read({view:'changes',base:initial.version,waitForChange:true});
  assert.equal(calls.at(-1).waitForChange,undefined);
  await host.action({action:'key',key:'tab'},permit(),baseline.version,bindingId);
  const fresh=await read({view:'changes',base:baseline.version});
  assert.equal(calls.at(-1).waitForChange,true);
  assert.equal(fresh.changed,false);
  assert.equal(fresh.data,undefined);
  await read({view:'changes',base:fresh.version});
  assert.equal(calls.at(-1).waitForChange,undefined);
});

test('input lease is closed on revoke, not killed in the middle of a key pair', {skip:process.platform==='win32'}, async t => {
  const home = mkdtempSync(join(tmpdir(),'momo-lease-test-'));
  const binary = join(home,'non-posting-helper');
  const previous = process.env.MOMO_NATIVE_CONTROL_EXECUTABLE;
  process.env.MOMO_NATIVE_CONTROL_EXECUTABLE=binary;
  t.after(()=>{
    if (previous===undefined) delete process.env.MOMO_NATIVE_CONTROL_EXECUTABLE;
    else process.env.MOMO_NATIVE_CONTROL_EXECUTABLE=previous;
    rmSync(home,{recursive:true,force:true});
  });
  writeFileSync(binary,`#!/usr/bin/env node
const {writeFileSync} = require('node:fs');
let request='';
process.stdin.on('data',data=>{
  request+=data;
  if(request.endsWith('\\n'))writeFileSync(__filename+'.armed','armed');
});
process.stdin.on('end',()=>{
 const input=JSON.parse(request);
 if (input.action==='targets') console.log(JSON.stringify({targets:[TARGET],observationProtocol:1,inputProtocol:1}));
 else if(input.action==='observe') console.log(JSON.stringify({bounds:TARGET.bounds,geometry:'monitor',inputProof:PROOF}));
 else {writeFileSync(__filename+'.released','released'); console.log('{"executed":true}');}
});
`.replaceAll('TARGET',JSON.stringify(target)).replaceAll('PROOF',JSON.stringify(proof)),{mode:0o700});
  const host=new NativeControl(()=>{});
  t.after(()=>host.stop());
  const {bindingId}=await host.start({...target,permissions:['observe','interact'],permit:permit()});
  const row=await host.observe(permit(),bindingId,{view:'status'});
  const pending=assert.rejects(host.action({action:'type',text:'test'},permit(),row.version,bindingId),/REVOKED/);
  const until=Date.now()+3000;
  while(!existsSync(binary+'.armed') && Date.now()<until) await new Promise(resolve=>setTimeout(resolve,10));
  assert.ok(existsSync(binary+'.armed'));
  assert.equal(existsSync(binary+'.released'),false);
  await host.stop();
  await pending;
  assert.ok(existsSync(binary+'.released'));
  assert.equal(host.children.size,0);
});

test('macOS controller, input proof, multilingual chunking and interruption use no live windows', {
  skip:process.platform!=='darwin', timeout:90000,
}, async t=>{
  const root=mkdtempSync(join(tmpdir(),'momo-native-control-test-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const read=name=>readFileSync(new URL('../resources/native-control/'+name,import.meta.url),'utf8');
  const source=read('main.swift');
  const common=source.slice(source.indexOf('func readNativeRequest()'),source.indexOf('// MARK: - Native command'));
  const query=source.slice(source.indexOf('func normalizedLabel('),source.indexOf('enum LabelMatch'));
  const main=join(root,'main.swift');
  writeFileSync(main,String.raw`
import AppKit
import CoreGraphics
import CryptoKit
import Foundation
import Darwin
func fail(_ reason:String)->Never {exit(90)}
`+query+common+String.raw`
let protocols = windowProtocols()
for name in ["readSession", "observation", "locate", "control", "input", "pointer", "horizontalScroll",
             "point", "guide", "guidePath", "guideAck", "actionSpeed", "textSelection"] {
    precondition(protocols[name+"Protocol"] == 1)
}
if #available(macOS 14.2, *) { precondition(protocols["liveWindowProtocol"] == 1) }
else { precondition(protocols["liveWindowProtocol"] == nil) }
precondition(protocols["gameInputProtocol"] == nil)
// Construct Quartz events only. Do not post or sample the desktop.
for delta in [-768,-31,1,768] {
    for horizontal in [false,true] {
        let kind = horizontal ? "scroll_horizontal" : "scroll"
        let event = DesktopWheel(action:kind, delta:delta)!.event(nil)!
        let x = event.getIntegerValueField(.scrollWheelEventPointDeltaAxis2)
        let y = event.getIntegerValueField(.scrollWheelEventPointDeltaAxis1)
        precondition(x == Int64(horizontal ? delta : 0) && y == Int64(horizontal ? 0 : delta))
    }
}
for raw:Any in [true,false,0,769,-769,"32",1.5,NSNull(),[10]] {
    precondition(DesktopWheel(action:"scroll_horizontal",delta:raw) == nil)
}
precondition(DesktopWheel(action:"drag",delta:2) == nil)
precondition(guideBounds(CGRect(x:-400,y:300,width:90,height:24),primaryHeight:900)
             == CGRect(x:-409,y:567,width:108,height:42))
precondition(guideBounds(CGRect(x:40,y:-200,width:60,height:20),primaryHeight:900)
             == CGRect(x:31,y:1071,width:78,height:38))
precondition(guideBounds(CGRect(x:40,y:50,width:9000,height:9000),primaryHeight:900)==nil)
let good = captureSize(CGRect(x:-100,y:10,width:350,height:430),scale:2)
precondition(good?.0==700 && good?.1==860)
for size in [CGFloat.infinity,CGFloat.nan,0,17000,5000] {
 precondition(captureSize(CGRect(x:0,y:0,width:size,height:size),scale:1)==nil)
}
var wait=ChangeWait(started:10)
precondition(wait.retry(unchanged:true,now:999))
precondition(!wait.retry(unchanged:false,now:2000))
precondition(wait.retry(unchanged:true,now:3000))
precondition(!wait.retry(unchanged:true,now:4000))
wait=ChangeWait(started:0)
precondition(!wait.retry(unchanged:true,now:280_000_000))
let before = InputSample(events:[1, 3],moves:10,held:false)
let proof = DesktopProof(activity:before,context:"input",focus:"focused")
let receipt = proof.evidence(until:before)
let wire = try! JSONSerialization.jsonObject(with:JSONSerialization.data(withJSONObject:receipt)) as! [String:Any]
precondition(proof.failure(wire,keyboard:true)==nil)
for (events,moves,held,allowed) in [([1,3],12,false,true),([1,3],13,false,false),([2,3],10,false,false),([1,3],10,true,false)] {
 let sample=InputSample(events:events.map{UInt32($0)},moves:UInt32(moves),held:held)
 precondition(before.permits(sample)==allowed)
 let next=DesktopProof(activity:sample,context:"input",focus:"focused")
 precondition(next.failure(wire,keyboard:true)==(allowed ? nil : "USER_TAKEOVER"))
}
let changed=DesktopProof(activity:before,context:"input",focus:"other")
precondition(changed.failure(wire,keyboard:true)=="FOCUS_CHANGED")
precondition(changed.failure(wire,keyboard:false)==nil)
precondition(DesktopProof(activity:before,context:"replaced",focus:"focused").failure(wire,keyboard:false)=="STALE_OBSERVATION")
let hidden=DesktopProof(activity:before,context:"input",focus:nil)
precondition(hidden.failure(hidden.evidence(until:before),keyboard:true)=="FOCUS_CHANGED")
// Pure event plans only. Never create a HID source or send a keyboard event.
let keyMap: [String:CGKeyCode] = ["enter":36,"tab":48,"shiftTab":48,"escape":53,"backspace":51,
    "delete":117,"left":123,"right":124,"up":126,"down":125,"home":115,"end":119,
    "pageUp":116,"pageDown":121,"address":37,"back":33,"forward":30,"reload":15]
for (key, code) in keyMap {
    let stroke = desktopKey(key)!
    let flags: CGEventFlags = key == "shiftTab" ? .maskShift :
        ["address","back","forward","reload"].contains(key) ? .maskCommand : []
    precondition(stroke.code == code && stroke.flags == flags)
}
for key in ["shift","shift+tab","ShiftTab","cmd+enter","space","keyDown","tab ","48"] {
    precondition(desktopKey(key) == nil)
}
let units="a中日🌒e\u{0301}きゃ👩‍💻"
let text=String(repeating:units,count:22)
let chunks=textChunks(text)!
precondition(chunks.allSatisfy{(1...16).contains($0.count)})
precondition(chunks.map{String(decoding:$0,as:UTF16.self)}.joined()==text)
precondition(textChunks(String(repeating:"x",count:500))!.count==32)
for invalid in ["", "x\n", "\u{2028}","\u{0000}","x\u{007f}",String(repeating:"x",count:501),"a"+String(repeating:"\u{0301}",count:33)] {
 precondition(textChunks(invalid)==nil)
}
if CommandLine.arguments.count>1 {
 let (msg,framed)=readNativeRequest()
 precondition(framed && msg["inputLease"] as? Bool == true)
 let lease=GameLease()
 var count=0
 let result=typeChunks(chunks,permitted:{lease.open()},post:{_ in
  count+=1
  if count==1 {print("START");fflush(stdout)}
  return true
 },pause:{_ = lease.open(2000)})
 precondition(!result && count==1)
 print("CANCELLED")
 exit(0)
}
var delivered=[UInt16]()
precondition(typeChunks(chunks,permitted:{true},post:{delivered+=$0;return true},pause:{}))
precondition(delivered==Array(text.utf16))
let token=ControlState.identity(["AXCheckBox","Grid","window#1","0/2"])
precondition(token.utf8.count==64 && token==ControlState.identity(["AXCheckBox","Grid","window#1","0/2"]))
precondition(token != ControlState.identity(["AXCheckBox","Grid","window#2","0/2"]))
precondition(ControlState.identity(["a","b:c"]) != ControlState.identity(["a:b","c"]))
func box(_ value:Bool=false,_ id:String=token,enabled:Bool=true)->ControlState {
 ControlState(role:kAXCheckBoxRole,token:id,enabled:enabled,checked:value)
}
func probe(_ values:[Int],limit:Int=256)->ControlMatch<Int> {
 findControl(root:0,limit:limit,available:{true},inspect:{n,path,capacity in
  if n==0 {return .children(Array(1...values.count))}
  precondition(path==[n-1])
  switch values[n-1] {
  case 0:return .children([])
  case 1:return .match(box())
  default:return .unavailable
  }
 })
}
precondition(probe([0,0]).evidence["match"] as? String=="missing")
precondition(probe([0,1]).evidence["match"] as? String=="unique")
precondition(probe([1,1]).evidence["match"] as? String=="ambiguous")
precondition(probe([1,2]).evidence["match"] as? String=="unavailable")
precondition(probe([1,0],limit:2).evidence["match"] as? String=="unavailable")
var budget=2
let expired=findControl(root:0,available:{budget-=1;return budget>=0},inspect:{n,_,_ in n==0 ? .children([1]):.match(box())})
precondition(expired.evidence["match"] as? String=="unavailable")
let cyclic=findControl(root:0,available:{true},inspect:{_,_,_ in .children([0])})
precondition(cyclic.evidence["match"] as? String=="unavailable")
var presses=0
func apply(_ states:[ControlState],_ operation:ControlOperation = .setChecked(true))->[String:Any]? {
 var values=states
 return applyControl(operation,token:token,read:{values.isEmpty ? nil:values.removeFirst()},
   press:{presses+=1;return true},keepWaiting:{!values.isEmpty})
}
precondition(apply([box(true)])?["executed"] as? Bool==false)
precondition(apply([box(enabled:false)])==nil && apply([box(false,"other")])==nil)
precondition(apply([box()],.press)==nil && presses==0)
precondition(apply([box(),box(),box(true)])?["verified"] as? Bool==true && presses==1)
precondition(apply([box(),box(true,"other")])?["verified"] as? Bool==false && presses==2)
precondition(apply([box(),box()])?["verified"] as? Bool==false && presses==3)
let button=ControlState(role:kAXButtonRole,token:token,enabled:true,checked:nil)
precondition(apply([button],.press)?["verified"] as? Bool==false && presses==4)
print("PASS")
`);
  const sources=['WindowControls.swift','DesktopInput.swift','WindowCapture.swift','ControlGuide.swift'];
  for(const file of sources) writeFileSync(join(root,file),read(file));
  const sdk=process.env.SDKROOT || join(execFileSync('xcode-select',['-p'],{encoding:'utf8'}).trim(),'SDKs','MacOSX.sdk');
  const binary=join(root,'mock');
  const args=existsSync(sdk)?['-sdk',sdk]:[];
  execFileSync('swiftc',[...args,main,...sources.map(file=>join(root,file)),'-o',binary],{timeout:60000,cwd:root});
  assert.equal(execFileSync(binary,[],{encoding:'utf8',timeout:3000,cwd:root}).trim(),'PASS');
  const child=spawn(binary,['cancel'],{cwd:root,timeout:5000});
  t.after(()=>{if(child.exitCode===null)child.stdin.end();});
  const exit=once(child,'exit');
  child.stdin.write(JSON.stringify({action:'type',inputLease:true})+'\n');
  const [first]=await Promise.race([once(child.stdout,'data'), exit.then(()=>[Buffer.from('EXIT')])]);
  assert.equal(first.toString().trim(),'START');
  child.stdin.end();
  assert.equal((await exit)[0],0);
});

const signature = {w:1400,h:800,tiles:['HOST-ONLY-SIGNATURE']};
const inputProof = {ready:true,activity:'PRIVATE-INPUT-PROOF'};

function pointerFixture(calls) {
  return new NativeControl(()=>{},async input=>{
    calls.push(input);
    if (input.action==='targets') return {targets:[target],observationProtocol:1,inputProtocol:1};
    if (input.action==='observe') {
      if (input.output) writeFileSync(input.output,'fixture');
      return {bounds:target.bounds,geometry:'monitor',signature,inputProof};
    }
    return {executed:true};
  });
}

test('overview click carries host pointerProof while observation hides it and rejects forgery/replay', async t => {
  const calls=[];
  const host=pointerFixture(calls);
  t.after(()=>host.stop());
  const {bindingId}=await host.start({...target,permissions:['observe','interact'],permit:permit()});
  const row=await host.observe(permit(),bindingId,{view:'overview'});
  assert.equal(calls.at(-1).guardInput,true);
  assert.equal(row.signature,undefined);
  assert.doesNotMatch(JSON.stringify(row),/HOST-ONLY-SIGNATURE|PRIVATE-INPUT-PROOF/);
  await assert.rejects(host.action({action:'click',x:10,y:20,pointerProof:signature},permit(),row.version,bindingId),/ACTION_DENIED/);
  const clicked=await host.action({action:'click',x:10,y:20},permit(),row.version,bindingId);
  const sent=calls.filter(item=>item.action==='click');
  assert.equal(sent.length,1);
  assert.deepEqual(sent[0].pointerProof,signature);
  assert.deepEqual(sent[0].inputProof,inputProof);
  await assert.rejects(host.action({action:'click',x:10,y:20},permit(),row.version,bindingId),/STALE_OBSERVATION/);
  await assert.rejects(host.action({action:'click',x:10,y:20},permit(),clicked.version,bindingId),/STALE_OBSERVATION/);
});

test('observe-only binding never passes guardInput', async t => {
  const calls=[];
  const host=pointerFixture(calls);
  t.after(()=>host.stop());
  const {bindingId}=await host.start({...target,permissions:['observe'],permit:permit()});
  await host.observe(permit(),bindingId,{view:'overview'});
  const observed=calls.find(item=>item.action==='observe');
  assert.doesNotMatch(JSON.stringify(observed), /pointerProof|inputProof/);
  assert.equal(observed.guardInput,undefined);
});
