import {test} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {execFileSync,spawn} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';

const source=readFileSync(new URL('../resources/native-control/main.swift',import.meta.url),'utf8');
const command={
  action:'game',purpose:'minecraft',windowId:10,ownerPid:11,bundleId:'dev.momo.minecraft.java',
  path:'/fixture/bin/java',gameInstance:'fixture-instance',expectedGeometry:'1:fixture',
  expectedBounds:{x:0,y:0,width:854,height:508},movement:'forward',jump:true,dx:120,dy:-67,durationMs:900,
};

test('game driver has no global posts, cursor warp, text input or activation path',()=>{
  const body=source.split('// MARK: - Game execution')[1].split('guard AXIsProcessTrusted() else { fail("INPUT_PERMISSION_REQUIRED") }')[0];
  assert.match(body,/postToPid/);
  assert.doesNotMatch(body,/\.post\(tap:|\.activate\(|CGWarp|CGDisplayMoveCursor|keyboardSetUnicode|AXUIElementPerformAction|CGRequest|CGAssociateMouse/);
  assert.match(body,/windowCaptureArguments\(id,path\.path\)/);
  assert.match(body,/gameCrosshair\(image,bounds:initial\)/);
  assert.match(body,/CGPreflightScreenCaptureAccess\(\)/);
  assert.match(body,/CGPreflightPostEventAccess\(\)/);
  assert.match(body,/AXIsProcessTrusted\(\)/);
  assert.match(body,/focusedWindow\(row,initial\)/);
  assert.match(body,/gameHit\(window,point\)/);
});

test('macOS game authorization, motion and cancellation with a non-posting driver',{skip:process.platform!=='darwin'},async t=>{
  // Compile the actual parser, guards and scheduler, deliberately omitting all
  // operating system event delivery, window access and screenshot dispatch.
  const part=(a,b)=>source.slice(source.indexOf(a),source.indexOf(b));
  const shared=part('func readNativeRequest()', '// MARK: - Native command');
  assert.ok(shared.includes('func playPulse('));
  assert.doesNotMatch(shared,/postToPid|\.post\(tap:|screencapture/);
  const root=mkdtempSync(join(tmpdir(),'momo-native-game-test-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const binary=join(root,'mock');
  const sdk=process.env.SDKROOT||join(execFileSync('xcode-select',['-p'],{encoding:'utf8'}).trim(),'SDKs','MacOSX.sdk');
  const args=existsSync(sdk)?['-sdk',sdk,'-']:['-'];
  const driver=String.raw`
import AppKit
import CoreGraphics
import CryptoKit
import Foundation
import Darwin
func fail(_ reason:String)->Never {exit(90)}
`+shared+String.raw`
let (row,framed)=readNativeRequest()
guard let pulse=GamePulse(row) else {print("DENIED");exit(0)}
let mode=CommandLine.arguments[1]
func message(_ text:String) {FileHandle.standardOutput.write(Data((text+"\n").utf8))}
if mode=="--release-game-keys" {
 guard framed,gameWriteByte(STDOUT_FILENO,1) else {exit(91)}
 gameWatch(pulse,receive:{gameReadByte(STDIN_FILENO,$0)},release:{
   let path=URL(fileURLWithPath:"up-"+String($0))
   try! Data("released".utf8).write(to:path)
 })
 exit(0)
}
if mode=="owner" || mode=="stall" {
 guard let watch=GameWatchChannel(row),watch.send(128|13),watch.send(128|49),watch.send(64|49) else {exit(92)}
 message("ARMED")
 if mode=="stall" {usleep(350000);watch.finish();exit(0)}
 usleep(2000000)
 exit(93)
}
final class Mock:GameDriver {
 var lease:GameLease?
 var clock:UInt64=0
 var now:UInt64 {lease==nil ? clock:DispatchTime.now().uptimeNanoseconds}
 var events=[String]()
 var times=[UInt64]()
 var sumX=0,sumY=0,stalled=false
 var fault:String?=nil
 var failureAt:UInt64=0
 var failSecond=false,failLook=false
 func blocked()->String? {
  if let lease,!lease.open() {return "GAME_INPUT_INTERRUPTED"}
  return now>=failureAt ? fault : nil
 }
 func down(_ key:CGKeyCode)->Bool {
  if key==49 && failSecond {return false}
  times.append(clock/1_000_000)
  events.append("down"+String(key))
  if key==49 && lease != nil {message("ARMED")}
  return true
 }
 func up(_ key:CGKeyCode) {times.append(clock/1_000_000);events.append("up"+String(key))}
 func look(_ x:Int,_ y:Int)->Bool {sumX+=x;sumY+=y;return !failLook}
 func wait(_ ms:Int) {
  if let lease {if !lease.open(ms){lease.stop()}}
  else {clock+=UInt64(stalled ? 100 : ms)*1000000}
 }
}
if mode=="channel" {
 guard framed else {message("CLOSED");exit(0)}
 let mock=Mock();mock.lease=GameLease()
 let outcome=playPulse(pulse,mock)
 message((outcome ?? "done")+" "+mock.events.joined(separator:","))
 exit(0)
}
if mode=="command" {
 let mock=Mock()
 let outcome=playPulse(pulse,mock)
 print(outcome ?? "OK",mock.sumX,mock.sumY,mock.events.joined(separator:","))
 exit(0)
}

let java="/fixtures/jre.bundle/Contents/Home/bin/java"
func identity(_ name:String="java",_ title:String="Minecraft 1.21.1 - Singleplayer",_ path:String=java,_ bundle:String="")->String? {
 minecraftBundle(name:name,title:title,executable:path,bundle:bundle)
}
precondition(identity()==javaGameIdentity)
// macOS names the Java 8 application after its main class.
for version in ["1.8.9", "1.12.2"] {
 let title="Minecraft "+version
 precondition(identity("Main",title,java,"net.java.openjdk.cmd")=="net.java.openjdk.cmd")
 precondition(identity("Main",title,java,"")==nil)
 precondition(identity("Main",title,java,"net.java.openjdk.cmd.other")==nil)
 precondition(identity("Main",title,"/fixture/bin/Main","net.java.openjdk.cmd")==nil)
}
precondition(identity("Main","Minecraft Launcher",java,"net.java.openjdk.cmd")==nil)
precondition(identity("Other","Minecraft 1.12.2",java,"net.java.openjdk.cmd")==nil)
precondition(identity("Minecraft","Minecraft* 1.21.4 - 单人游戏")==javaGameIdentity)
precondition(identity("Minecraft","Minecraft 1.21.1","/apps/Minecraft","com.mojang.minecraft")=="com.mojang.minecraft")
precondition(identity("java","Minecraft 1.21.1",java,"org.openjdk.java")=="org.openjdk.java")
precondition(identity("java","Minecraft 1.21.1",java,"test.not-a-jdk")==nil)
precondition(identity("Other")==nil && identity("java","Minecraft 1.21.1","/fixture/other")==nil)
precondition(identity("java","Minecraft 1.21.1","/fake/java")==nil)
let ownPath=processExecutable(getpid())!
let launch=gameInstance(12,getpid(),javaGameIdentity,ownPath)
precondition(launch != nil && launch==gameInstance(12,getpid(),javaGameIdentity,ownPath))
precondition(launch != gameInstance(13,getpid(),javaGameIdentity,ownPath))
precondition(launch != gameInstance(12,getpid(),javaGameIdentity,ownPath+"-other"))
for title in ["Minecraft Launcher","Minecraft 1.21.1 - Launcher","Minecraft 1.21.1\n","Minecraft Test","Other Minecraft 1.21.1","Minecraft 1.21 - 启动器"] {
 precondition(identity("java",title)==nil)
}
precondition(gameAllows(action:"observe",view:"changes"))
for action in ["permissions","screen","key","type","focus","click","scroll","attack","chat",
               "double_click","right_click","hover","drag","point","guide"] {
 precondition(!gameAllows(action:action,view:nil))
}
precondition(!gameAllows(action:"observe",view:"locate"))
let bounds=CGRect(x:10,y:20,width:854,height:508)
precondition(gameCursorCentered(bounds,CGPoint(x:bounds.midX,y:bounds.midY+14)))
precondition(!gameCursorCentered(bounds,CGPoint(x:bounds.midX+4,y:bounds.midY)))
precondition(!gameCursorCentered(bounds,CGPoint(x:bounds.midX,y:bounds.midY+7)))
let current=GameActivity(counters:[4,6],idle:true,centered:true,active:true)
// A delayed focus, a player still moving, and a paused menu cannot schedule a key.
func waitTicks(_ states:[GameActivity])->Int {
 var ticks=0
 waitForGameFocus(sample:{states[min(ticks,states.count-1)]},
   now:{UInt64(ticks)*60_000_000},pause:{ticks+=1})
 return ticks
}
let away=GameActivity(counters:[1],idle:true,centered:true,active:false)
let switching=GameActivity(counters:[2],idle:false,centered:true,active:true)
let freeCursor=GameActivity(counters:[3],idle:true,centered:false,active:true)
precondition(waitTicks([current])==0)
precondition(waitTicks([away,freeCursor,switching,current])==3)
for remaining in [away,switching,freeCursor] {precondition(waitTicks([remaining])==40)}
let stamp=gameStamp(3,"screen","instance","world",current.counters,true)
func block(_ activity:GameActivity,_ time:UInt64=200,_ instance:String="instance",_ shape:String="screen")->String? {
 gameObservationFailure(stamp,instant:3,now:time,geometry:shape,instance:instance,title:"world",activity:activity)
}
precondition(block(current)==nil)
precondition(block(current,15_000_000_004)=="STALE_OBSERVATION")
precondition(block(current,200,"other") != nil && block(current,200,"instance","other") != nil)
precondition(block(GameActivity(counters:[4,7],idle:true,centered:true,active:true)) != nil)
precondition(block(GameActivity(counters:[4,6],idle:false,centered:true,active:true))=="GAME_INPUT_INTERRUPTED")
precondition(block(GameActivity(counters:[4,6],idle:true,centered:false,active:true))=="GAME_CURSOR_UNLOCKED")
precondition(block(GameActivity(counters:[4,6],idle:true,centered:true,active:false))=="TARGET_NOT_FOREGROUND")
precondition(gameObservationFailure(gameStamp(3,"screen","instance","world",current.counters,false),
 instant:3,now:200,geometry:"screen",instance:"instance",title:"world",activity:current) != nil)

func fixture(_ arms:Int,_ unit:Int,_ shift:Int, light:CGFloat=0.28)->CGImage {
 let ctx=CGContext(data:nil,width:1708,height:1016,bitsPerComponent:8,bytesPerRow:0,space:CGColorSpaceCreateDeviceGray(),bitmapInfo:0)!
 ctx.setFillColor(gray:light,alpha:1);ctx.fill(CGRect(x:0,y:0,width:1708,height:1016))
 ctx.setFillColor(gray:1-light,alpha:1)
 let x=854-unit/2+shift,y=482-unit/2
 if arms>0 {ctx.fill(CGRect(x:x-4*unit,y:y,width:9*unit,height:unit))}
 if arms==2 {ctx.fill(CGRect(x:x,y:y-4*unit,width:unit,height:9*unit))}
 return ctx.makeImage()!
}
for size in [2,3,4,5,6] {precondition(gameCrosshair(fixture(2,size,0),bounds:bounds))}
precondition(!gameCrosshair(fixture(0,4,0),bounds:bounds))
precondition(!gameCrosshair(fixture(1,4,0),bounds:bounds))
precondition(!gameCrosshair(fixture(2,4,35),bounds:bounds))
precondition(!gameCrosshair(fixture(2,4,0,light:0.02),bounds:bounds))

for duration in [80,81,280,499,900] {
 let p=(0...duration).map {turnProgress(elapsed:$0,duration:duration)}
 precondition(p.first==0 && p.last==1)
 precondition(zip(p.dropFirst(),p).allSatisfy { $0.0 >= $0.1 })
 precondition(p[duration/10]<0.05 && p[duration*9/10]>0.95)
}
let happy=Mock()
precondition(playPulse(pulse,happy)==nil && happy.sumX==120 && happy.sumY == -67)
precondition(happy.events==["down13","down49","up49","up13"] && happy.clock==900000000)
precondition(happy.times == [0,60,156,900])
for duration in [80,81,100,120,156,280,689,900] {
 var cmd=row
 cmd["durationMs"]=duration
 let motion=GamePulse(cmd)!
 let driver=Mock()
 precondition(playPulse(motion,driver)==nil && driver.events==happy.events)
 let times=driver.times.map(Int.init)
 precondition(times[0]==0 && (12...60).contains(times[1]) && times[3]==duration)
 precondition((60...96).contains(times[2]-times[1]))
 precondition(driver.sumX==120 && driver.sumY == -67)
 cmd["movement"]="none"
 let stationary=Mock()
 precondition(playPulse(GamePulse(cmd)!,stationary)==nil)
 precondition(stationary.events==["down49","up49"])
 precondition(stationary.times == [0,UInt64(min(duration,96))])
}
for failure in ["GAME_INPUT_INTERRUPTED","TARGET_MOVED","TARGET_GONE","INPUT_PERMISSION_REQUIRED","TARGET_NOT_FOREGROUND","GAME_CURSOR_UNLOCKED"] {
 let refusal=Mock();refusal.fault=failure
 precondition(playPulse(pulse,refusal)==failure && refusal.events.isEmpty)
 let mock=Mock();mock.failureAt=24_000_000;mock.fault=failure
 precondition(playPulse(pulse,mock)==failure && mock.events==["down13","up13"])
 let both=Mock();both.failureAt=72_000_000;both.fault=failure
 precondition(playPulse(pulse,both)==failure && both.events==happy.events)
 let released=Mock();released.failureAt=168_000_000;released.fault=failure
 precondition(playPulse(pulse,released)==failure && released.events==happy.events)
 precondition(released.times == [0,60,156,168])
}
let failed=Mock();failed.failSecond=true
precondition(playPulse(pulse,failed)=="EVENT_FAILED" && failed.events==["down13","up13"])
let interrupted=Mock();interrupted.stalled=true
precondition(playPulse(pulse,interrupted)=="GAME_INPUT_INTERRUPTED" && interrupted.events==["down13","up13"])
let camera=Mock();camera.failLook=true
precondition(playPulse(pulse,camera)=="EVENT_FAILED" && camera.events==["down13","up13"])
var delivered=[CGKeyCode](),pending:[UInt8]=[141,177,113,77]
gameWatch(pulse,receive:{_ in pending.isEmpty ? nil:pending.removeFirst()},release:{delivered.append($0)})
precondition(delivered.isEmpty)
print("guard-tests-ok")
`;
  execFileSync('swiftc',[...args,'-o',binary],{input:driver,timeout:60000,cwd:root});
  const run=(mode,request)=>execFileSync(binary,[mode],{cwd:root,input:JSON.stringify(request),encoding:'utf8',timeout:3000}).trim();
  await t.test('identity, evidence, movement, short jump and unwind paths',()=>{
    assert.equal(run('unit',command),'guard-tests-ok');
    assert.equal(run('channel',command),'CLOSED');
    for(const [movement,key] of [['forward',13],['back',1],['left',0],['right',2]]) {
      assert.equal(run('command',{...command,movement,jump:false,dx:-240,dy:120,durationMs:80}),'OK -240 120 down'+key+',up'+key);
    }
    assert.equal(run('command',{...command,movement:'none',jump:false}),'OK 120 -67');
    assert.equal(run('command',{...command,movement:'none',jump:false,dx:-1,dy:1,durationMs:299}),'OK -1 1');
  });
  await t.test('rejects arbitrary input and malformed or unbounded pulses',()=>{
    for(const patch of [{purpose:'computer'},{movement:'attack'},{text:'test'},{key:'chat'},{query:'test'},
      {dx:241},{dy:-121},{dx:0.5},{dy:true},{jump:1},{jump:'false'},{durationMs:79},{durationMs:901},
      {durationMs:null},{ownerPid:false},{expectedGeometry:undefined},{movement:'none',jump:false,dx:0,dy:0}]) {
      assert.equal(run('command',{...command,...patch}),'DENIED');
    }
  });
  async function arm(mode) {
    const child=spawn(binary,[mode],{cwd:root,timeout:4000});
    const done=once(child,'exit');
    let log='';
    child.stdout.on('data',chunk=>{log+=chunk;});
    child.stdin.write(JSON.stringify(command)+'\n');
    await Promise.race([once(child.stdout,'data'),done]);
    assert.match(log,/ARMED/);
    return {child,done,log:()=>log};
  }
  for(const stop of ['EOF','SIGTERM','data']) {
    await t.test('releases both simulated keys upon '+stop,async()=>{
      const {child,done,log}=await arm('channel');
      if(stop==='EOF')child.stdin.end();
      if(stop==='SIGTERM')child.kill('SIGTERM');
      if(stop==='data')child.stdin.write('stop');
      assert.equal((await done)[0],0);
      assert.match(log(),/GAME_INPUT_INTERRUPTED down13,down49,up49,up13/);
    });
  }
  for(const mode of ['owner','stall']) {
    await t.test('release-only helper handles '+mode+' interruption',async()=>{
      const {child,done}=await arm(mode);
      if(mode==='owner')child.kill('SIGKILL'); // This child has no event posting code.
      await done;
      const marker=join(root,'up-13');
      for(let i=0;i<80&&!existsSync(marker);i++)await delay(10);
      assert.equal(readFileSync(marker,'utf8'),'released');
      assert.equal(existsSync(join(root,'up-49')),false,'the mock jump had already been released');
      rmSync(marker);
    });
  }
});
