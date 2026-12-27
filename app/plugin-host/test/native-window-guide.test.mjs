import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {NativeControl} from '../src/core/native-control.mjs';

const target = {
  bundleId: 'example.window', path: '/Applications/Fixture.app', windowId: 33, ownerPid: 54,
  bounds: {x:-760, y:-200, width:640, height:480},
};
const permit = () => ({expiresAt: Date.now()+4000});
const guide = {action:'guide', shape:'circle', x:120, y:90};
const box = {...guide, shape:'box', width:96, height:24};
const indicated = {indicated:true, executed:false};
const signature = {w:1280, h:960, tiles:['HOST-ONLY']};
const proof = {ready:true, activity:'PRIVATE'};

async function fixture(t, options={}) {
  const calls = [];
  const host = new NativeControl(()=>{}, async input => {
    if (input.action === 'targets') return {
      targets:[target], observationProtocol:1, inputProtocol:1, guideProtocol:1,
      ...options.protocol,
    };
    calls.push(input);
    if (input.action === 'observe') {
      if (input.output) writeFileSync(input.output, 'synthetic');
      return {view:input.view, bounds:target.bounds, geometry:'display', inputProof:proof,
        signature, sourceWidth:1280, sourceHeight:960, ...options.observation};
    }
    if (options.dispatch) return options.dispatch();
    return {...indicated, verified:true, private:'PRIVATE'};
  });
  t.after(()=>host.stop());
  const binding = await host.start({...target, permit:permit(), permissions:options.permissions ?? ['observe','interact']});
  return {
    host, calls, binding,
    observe: (view='overview', extra={}) => host.observe(permit(),binding.bindingId,{view,...extra}),
    act: (version, command=guide) => host.action(command,permit(),version,binding.bindingId),
  };
}

test('pixel guides use one fresh image without an AX control, key, click, or private receipt', async t => {
  const {host, calls, binding, observe, act} = await fixture(t);
  assert.equal(binding.guideProtocol, 1);
  assert.equal(binding.controlProtocol, undefined);
  for (const command of [guide, {...guide, shape:'arrow'}, box]) {
    const read = await observe();
    assert.doesNotMatch(JSON.stringify(read), /PRIVATE|HOST-ONLY|inputProof|pointerProof/);
    assert.deepEqual(await act(read.version, command), {...indicated, verified:false});
    const sent = calls.at(-1);
    assert.deepEqual(sent.pointerProof, signature);
    assert.deepEqual(sent.inputProof, proof);
    assert.equal(sent.expectedGeometry, 'display');
    assert.equal(sent.inputLease, true);
    assert.ok(sent.expiresAt <= Date.now()+4000);
    assert.equal(sent.output, undefined);
    assert.equal(sent.controlToken, undefined);
    assert.equal(sent.shape,command.shape);
    assert.equal(host.inputProof,null);
    await assert.rejects(act(read.version), /STALE/);
    await assert.rejects(act(host.version,{action:'click',x:20,y:30}), /STALE/);
  }
  assert.deepEqual(calls.map(c=>c.action), ['observe','guide','observe','guide','observe','guide']);
  await host.stop();
  assert.equal(host.canGuide,false);
});

test('guides never fall back to pointer actions on unsupported helpers or read-only bindings', async t => {
  for (const options of [
    {permissions:['observe']},
    ...[{observationProtocol:0}, {inputProtocol:0}, {guideProtocol:true}, {guideProtocol:0},
      {guideProtocol:'1'}, {guideProtocol:undefined}].map(protocol=>({protocol})),
  ]) {
    const {binding, calls, observe, act} = await fixture(t,options);
    assert.equal(binding.guideProtocol,undefined);
    await assert.rejects(act((await observe()).version), /DENIED/);
    assert.equal(calls.length,1);
  }
});

test('guides reject mixed operations, helper proof injection and unbounded artwork', async t => {
  const {calls, observe, act} = await fixture(t);
  const read = await observe();
  for (const extra of [
    {text:'Allow access'}, {controlToken:'test'}, {key:'enter'}, {delta:1}, {path:[]}, {after:'status'},
    {inputProof:proof}, {pointerProof:signature}, {checked:false}, {query:'保存'}, {output:'unwanted'},
    {x:'14'}, {y:-1}, {x:NaN}, {x:Infinity}, {y:480}, {x:640}, {shape:'dialog'},
    {height:30}, {shape:'arrow',width:30}, {shape:'box'}, {...box,width:-1}, {...box,height:true},
    {...box,width:321}, {...box,height:322}, {...box,width:256,height:256},
    {...box,x:640-box.width+0.2}, {...box,y:480-box.height+0.1},
  ]) await assert.rejects(act(read.version,{...guide,...extra}), /DENIED|STALE|COORDINATE/);
  assert.equal(calls.length,1);
  await act(read.version);
  assert.equal(calls.length,2);
});

test('a change preview limits markable pixels even with a full-window digest', async t => {
  const sourceRect = {x:200, y:120, width:256, height:128};
  const {calls, observe, act} = await fixture(t,{observation:{sourceRect, changed:true}});
  const row = await observe('changes');
  for (const command of [
    {...guide,x:99}, {...guide,y:59}, {...guide,x:228}, {...guide,y:124},
    {...box,x:140}, {...box,y:110},
  ]) await assert.rejects(act(row.version,command), /STALE|COORDINATE/);
  assert.deepEqual(await act(row.version,box), {...indicated,verified:false});
  assert.equal(calls.length,2);
});

test('a status, an unchanged frame or a player takeover cannot authorize a guide', async t => {
  for (const next of [undefined,{changed:false},{inputProof:{ready:false}}]) {
    const {observe,act,calls} = await fixture(t,{observation:next});
    const initial = await observe();
    const row = await observe(next ? 'changes' : 'status', {base:initial.version});
    await assert.rejects(act(initial.version),/STALE/);
    await assert.rejects(act(row.version),/STALE|TAKEOVER/);
    assert.equal(calls.length,2);
  }
});

test('superseded in-flight guide and malformed receipts cannot manufacture a successful action', async t => {
  const stopped = await fixture(t,{dispatch:async()=>{
    await stopped.host.stop();
    return indicated;
  }});
  await assert.rejects(stopped.act((await stopped.observe()).version), /REVOKED/);
  for (const reply of [{executed:true}, {indicated:true}, {...indicated,executed:true}, {...indicated,indicated:1}]) {
    const {calls,observe,act} = await fixture(t,{dispatch:()=>reply});
    const read = await observe();
    await assert.rejects(act(read.version), /NATIVE_HELPER_FAILED/);
    await assert.rejects(act(read.version), /STALE/);
    assert.equal(calls.length,2);
  }
});

test('Swift outlines stay inside the approved window on negative-origin and scaled displays', {
  skip:process.platform!=='darwin', timeout:90000,
}, t=>{
  // Execute pure geometry and paths only. Never instantiate a window, read
  // the display or send an input event.
  const source=readFileSync(new URL('../resources/native-control/ControlGuide.swift',import.meta.url),'utf8');
  const code = source.split('private final class GuidePanel')[0] + String.raw`
let window=CGRect(x:-1040,y:-280,width:640,height:480)
func mark(_ shape:String,_ x:Double,_ y:Double,_ size:[String:Any]=[:]) -> PixelGuide? {
    let fields:[String:Any]=["shape":shape, "x":x, "y":y]
    let raw = try! JSONSerialization.data(withJSONObject:fields.merging(size){_,b in b})
    return PixelGuide(try! JSONSerialization.jsonObject(with:raw) as! [String:Any], window:window)
}
for shape in ["circle", "arrow"] {
    for x in [0.0, 1.25, 21, 319.5, 320, 622, 639.5] {
        for y in [0.0, 17.5, 240, 340.25, 479.5] {
            let guide=mark(shape,x,y)!
            let frame=guide.panelBounds(primaryHeight:900)
            let appKitWindow=CGRect(x:-1040,y:700,width:640,height:480)
            precondition(appKitWindow.contains(frame))
            precondition(frame.width <= 48 && frame.height <= 48)
            let focus=CGPoint(x:window.minX+x,y:900-window.minY-y)
            let path=guide.outline()
            precondition(!path.isEmpty)
            let point=CGPoint(x:focus.x-frame.minX,y:frame.maxY-focus.y)
            if shape=="circle" {
                precondition(abs(path.bounds.midX-point.x)<0.01 && abs(path.bounds.midY-point.y)<0.01)
            } else {
                precondition(CGRect(origin:.zero,size:frame.size).contains(path.bounds))
                precondition(!path.bounds.contains(point))
            }
        }
    }
}
for x in [0.0, 7.25, 362.5, 520] {
    for y in [0.0, 67.5, 420] {
        let guide=mark("box",x,y,["width":120,"height":60])!
        precondition(guide.local==CGRect(x:x,y:y,width:120,height:60))
        let frame=guide.panelBounds(primaryHeight:900)
        let window=CGRect(x:-1040,y:700,width:640,height:480)
        precondition(window.contains(frame))
        precondition(CGRect(origin:.zero,size:frame.size).contains(guide.outline().bounds))
        precondition(guide.visibilityPoints.count==5)
        precondition(guide.visibilityPoints.allSatisfy { point in
            CGRect(x:-1040+x,y:-280+y,width:120,height:60).contains(point)
        })
    }
}
precondition(mark("circle",640,0)==nil && mark("arrow",0,480)==nil)
precondition(mark("arrow",-1,0)==nil && mark("freehand",0,0)==nil)
precondition(mark("circle",0,0,["width":20])==nil && mark("box",10,10)==nil)
precondition(mark("box",3,3,["width":256,"height":256])==nil)
precondition(mark("box",3,3,["width":true,"height":40])==nil)
precondition(mark("box",635,3,["width":8,"height":8])==nil)
precondition(mark("box",5,5,["width":40,"height":321])==nil)
precondition(mark("arrow",5,5,["x":true])==nil)
// Drawing starts at 80 ms. Real input or occlusion before then must not
// produce a success, and there is no second receipt when the panel closes.
func simulate(stop:Int=100, paint:Int=2, accept:Bool=true) -> [Int] {
    var tick=0, calls=[Int]()
    let shown = maintainGuide(now:{ Double(tick)*0.04 }, stillCurrent:{ tick<stop },
      painted:{ tick>=paint }, onPaint:{ calls.append(tick); return accept },
      advance:{ _ in tick+=1 })
    return [shown ? 1:0, tick] + calls
}
precondition(simulate()==[1,32,2])
precondition(simulate(stop:2)==[0,2])
precondition(simulate(stop:4)==[1,4,2])
precondition(simulate(paint:100)==[0,32])
precondition(simulate(accept:false)==[0,2,2])
print("guides-ok")
`;
  const root=mkdtempSync(join(tmpdir(),'momo-guide-test-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const sdk=process.env.SDKROOT || join(execFileSync('xcode-select',['-p'],{encoding:'utf8'}).trim(),'SDKs','MacOSX.sdk');
  const binary=join(root,'geometry');
  const args=existsSync(sdk)?['-sdk',sdk]:[];
  execFileSync('swiftc',[...args,'-','-o',binary],{input:code,timeout:60000,cwd:root});
  assert.equal(execFileSync(binary,[],{encoding:'utf8',timeout:5000,cwd:root}).trim(),'guides-ok');
});
